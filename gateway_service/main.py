import os
import sys
import time
import requests
from contextlib import asynccontextmanager
from typing import Dict, Optional
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# Add parent directory to sys.path to import shared modules
sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from shared.consul_helper import (
    register_service,
    deregister_service,
    discover_service,
    get_all_services_status,
)

SERVICE_NAME = "gateway-service"
SERVICE_PORT = int(os.getenv("SERVICE_PORT", "8000"))
SERVICE_ID = f"{SERVICE_NAME}-{SERVICE_PORT}"


# ---------------------------------------------------------------------------
# Data Models
# ---------------------------------------------------------------------------
class SpeedControlRequest(BaseModel):
    multiplier: float


class TimeControlRequest(BaseModel):
    hour: int
    minute: int = 0


class IncidentRequest(BaseModel):
    segment_id: Optional[str] = None
    incident_type: str = "ACCIDENT"
    severity: str = "HIGH"


class SignalOverrideRequest(BaseModel):
    intersection_id: str
    direction: str
    extra_green_seconds: int = 15
    reason: str = "Manual operator override"


class AutoPilotRequest(BaseModel):
    enabled: bool


# ---------------------------------------------------------------------------
# Gateway Orchestrator State
# ---------------------------------------------------------------------------
class GatewayState:
    def __init__(self):
        self.auto_pilot_enabled: bool = True
        # Track last auto-adjustment timestamp per intersection to avoid spamming
        self.last_signal_override_ts: Dict[str, float] = {}


gateway_state = GatewayState()


def apply_closed_loop_actions(sim_url: str, traffic_data: dict):
    """Automatically execute high-priority signal optimizations in city-simulator."""
    if not gateway_state.auto_pilot_enabled or not traffic_data:
        return

    now = time.time()
    recommendations = traffic_data.get("signal_recommendations", [])
    for rec in recommendations:
        if rec.get("action_type") != "EXTEND_GREEN":
            continue
        inter_id = rec.get("intersection_id")
        last_ts = gateway_state.last_signal_override_ts.get(inter_id, 0.0)
        # Apply at most once every 10 real seconds per intersection
        if now - last_ts >= 10.0:
            try:
                requests.post(
                    f"{sim_url}/control/signal-override",
                    json={
                        "intersection_id": inter_id,
                        "direction": rec.get("direction", "NS"),
                        "extra_green_seconds": rec.get("extra_green_seconds", 12),
                        "reason": f"[Auto-Pilot] {rec.get('reason', 'Queue relief')}",
                    },
                    timeout=1.5,
                )
                gateway_state.last_signal_override_ts[inter_id] = now
            except Exception:
                pass


# ---------------------------------------------------------------------------
# FastAPI Application
# ---------------------------------------------------------------------------
@asynccontextmanager
async def lifespan(app: FastAPI):
    register_service(SERVICE_NAME, SERVICE_ID, SERVICE_PORT, tags=["roadpulse", "gateway"])
    yield
    deregister_service(SERVICE_ID)


app = FastAPI(title="RoadPulse Unified API Gateway", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health_check():
    return {"status": "healthy", "service": SERVICE_NAME, "port": SERVICE_PORT}


@app.get("/api/dashboard")
def get_aggregated_dashboard():
    """
    Discover all microservices via Consul, aggregate city state, traffic analytics,
    incident detours, and microservice health statuses into one unified payload.
    """
    services_health = get_all_services_status()

    # 1. Discover and fetch live state from city-simulator
    sim_url = discover_service("city-simulator")
    if not sim_url:
        raise HTTPException(
            status_code=503,
            detail="city-simulator is unreachable via Consul service discovery.",
        )

    try:
        sim_resp = requests.get(f"{sim_url}/state", timeout=2.5)
        sim_resp.raise_for_status()
        city_state = sim_resp.json()
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Error reading city-simulator: {e}")

    # 2. Discover and call traffic-service (with graceful degradation)
    traffic_analysis = None
    traffic_url = discover_service("traffic-service")
    if traffic_url:
        try:
            t_resp = requests.post(
                f"{traffic_url}/analyze",
                json={
                    "virtual_time": city_state.get("virtual_time", "07:00"),
                    "day_period": city_state.get("day_period", "MORNING_RUSH"),
                    "segments": city_state.get("segments", []),
                    "signals": city_state.get("signals", []),
                },
                timeout=2.5,
            )
            if t_resp.status_code == 200:
                traffic_analysis = t_resp.json()
                apply_closed_loop_actions(sim_url, traffic_analysis)
        except Exception:
            traffic_analysis = None

    # 3. Discover and call incident-service (with graceful degradation)
    incident_analysis = None
    incident_url = discover_service("incident-service")
    if incident_url:
        try:
            i_resp = requests.post(
                f"{incident_url}/evaluate",
                json={
                    "virtual_time": city_state.get("virtual_time", "07:00"),
                    "nodes": city_state.get("nodes", []),
                    "segments": city_state.get("segments", []),
                    "incidents": city_state.get("incidents", []),
                    "vehicles": city_state.get("vehicles", []),
                },
                timeout=2.5,
            )
            if i_resp.status_code == 200:
                incident_analysis = i_resp.json()
        except Exception:
            incident_analysis = None

    return {
        "auto_pilot_enabled": gateway_state.auto_pilot_enabled,
        "services_health": services_health,
        "city": city_state,
        "traffic_analysis": traffic_analysis,
        "incident_analysis": incident_analysis,
    }


# ---------------------------------------------------------------------------
# Proxy Control Endpoints for Frontend UI
# ---------------------------------------------------------------------------
def _forward_to_simulator(method: str, path: str, json_body: dict = None):
    sim_url = discover_service("city-simulator")
    if not sim_url:
        raise HTTPException(status_code=503, detail="city-simulator unavailable in Consul")
    try:
        url = f"{sim_url}{path}"
        if method == "POST":
            resp = requests.post(url, json=json_body, timeout=3)
        elif method == "DELETE":
            resp = requests.delete(url, timeout=3)
        else:
            resp = requests.get(url, timeout=3)
        resp.raise_for_status()
        return resp.json()
    except requests.HTTPError as e:
        raise HTTPException(status_code=e.response.status_code, detail=e.response.text)
    except Exception as e:
        raise HTTPException(status_code=502, detail=str(e))


@app.post("/api/control/autopilot")
def toggle_autopilot(req: AutoPilotRequest):
    gateway_state.auto_pilot_enabled = req.enabled
    return {"auto_pilot_enabled": gateway_state.auto_pilot_enabled}


@app.post("/api/control/speed")
def control_speed(req: SpeedControlRequest):
    return _forward_to_simulator("POST", "/control/speed", req.model_dump())


@app.post("/api/control/time")
def control_time(req: TimeControlRequest):
    return _forward_to_simulator("POST", "/control/time", req.model_dump())


@app.post("/api/control/incident")
def control_incident(req: IncidentRequest):
    return _forward_to_simulator("POST", "/control/incident", req.model_dump())


@app.delete("/api/control/incident/{incident_id}")
def control_clear_incident(incident_id: str):
    return _forward_to_simulator("DELETE", f"/control/incident/{incident_id}")


@app.post("/api/control/emergency")
def control_emergency():
    return _forward_to_simulator("POST", "/control/emergency")


@app.post("/api/control/signal-override")
def control_signal_override(req: SignalOverrideRequest):
    return _forward_to_simulator("POST", "/control/signal-override", req.model_dump())


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("gateway_service.main:app", host="0.0.0.0", port=SERVICE_PORT, reload=False)