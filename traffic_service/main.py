import os
import sys
import requests
from contextlib import asynccontextmanager
from typing import Dict, List, Optional
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# Add parent directory to sys.path to import shared modules
sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from shared.consul_helper import register_service, deregister_service, discover_service

SERVICE_NAME = "traffic-service"
SERVICE_PORT = int(os.getenv("SERVICE_PORT", "8002"))
SERVICE_ID = f"{SERVICE_NAME}-{SERVICE_PORT}"


# ---------------------------------------------------------------------------
# Data Models
# ---------------------------------------------------------------------------
class TrafficAnalysisPayload(BaseModel):
    virtual_time: str = "07:00"
    day_period: str = "MORNING_RUSH"
    segments: List[dict]
    signals: List[dict]


# ---------------------------------------------------------------------------
# Traffic & Signal Analytics Engine
# ---------------------------------------------------------------------------
def analyze_traffic_data(payload: TrafficAnalysisPayload) -> dict:
    segments = payload.segments
    signals = payload.signals

    if not segments:
        return {
            "virtual_time": payload.virtual_time,
            "mobility_index_percent": 100.0,
            "congested_segments": [],
            "signal_recommendations": [],
            "summary": "No road segment data available."
        }

    total_free_speed = 0.0
    total_current_speed = 0.0
    congested_segments = []

    for seg in segments:
        free_speed = max(float(seg.get("free_flow_speed_kmh", 50)), 1.0)
        curr_speed = float(seg.get("current_speed_kmh", free_speed))
        total_free_speed += free_speed
        total_current_speed += curr_speed

        level = seg.get("congestion_level", "LOW")
        if level in ("MODERATE", "HIGH", "CRITICAL"):
            speed_drop_pct = round(((free_speed - curr_speed) / free_speed) * 100, 1)
            congested_segments.append({
                "segment_id": seg.get("segment_id"),
                "road_name": seg.get("name"),
                "from_node": seg.get("from_node"),
                "to_node": seg.get("to_node"),
                "congestion_level": level,
                "current_speed_kmh": curr_speed,
                "free_flow_speed_kmh": free_speed,
                "speed_drop_percent": max(0.0, speed_drop_pct),
                "vehicle_count": seg.get("vehicle_count", 0),
                "queue_count": seg.get("queue_count", 0)
            })

    # Sort congested roads by severity and speed drop
    severity_rank = {"CRITICAL": 3, "HIGH": 2, "MODERATE": 1}
    congested_segments.sort(
        key=lambda x: (severity_rank.get(x["congestion_level"], 0), x["speed_drop_percent"]),
        reverse=True
    )

    mobility_index = round((total_current_speed / total_free_speed) * 100, 1)
    mobility_index = max(0.0, min(100.0, mobility_index))

    # Adaptive Traffic Signal Optimization
    signal_recommendations = []
    for sig in signals:
        inter_id = sig.get("intersection_id")
        inter_name = sig.get("name", inter_id)
        q_ns = int(sig.get("queue_ns", 0))
        q_ew = int(sig.get("queue_ew", 0))
        emergency = bool(sig.get("emergency_active", False))

        if emergency:
            signal_recommendations.append({
                "intersection_id": inter_id,
                "intersection_name": inter_name,
                "action_type": "EMERGENCY_PREEMPTION",
                "direction": "PRIORITY_CORRIDOR",
                "extra_green_seconds": 12,
                "queue_ns": q_ns,
                "queue_ew": q_ew,
                "reason": "Ambulance detected approaching intersection; green wave activated."
            })
            continue

        # Recommend green extension if one axis has heavy queue buildup
        if q_ns >= 3 and q_ns > q_ew + 1:
            extra_sec = min(20, 8 + (q_ns * 2))
            signal_recommendations.append({
                "intersection_id": inter_id,
                "intersection_name": inter_name,
                "action_type": "EXTEND_GREEN",
                "direction": "NS",
                "extra_green_seconds": extra_sec,
                "queue_ns": q_ns,
                "queue_ew": q_ew,
                "reason": f"North-South queue buildup ({q_ns} vehicles waiting vs {q_ew} EW)."
            })
        elif q_ew >= 3 and q_ew > q_ns + 1:
            extra_sec = min(20, 8 + (q_ew * 2))
            signal_recommendations.append({
                "intersection_id": inter_id,
                "intersection_name": inter_name,
                "action_type": "EXTEND_GREEN",
                "direction": "EW",
                "extra_green_seconds": extra_sec,
                "queue_ns": q_ns,
                "queue_ew": q_ew,
                "reason": f"East-West queue buildup ({q_ew} vehicles waiting vs {q_ns} NS)."
            })

    return {
        "virtual_time": payload.virtual_time,
        "day_period": payload.day_period,
        "mobility_index_percent": mobility_index,
        "total_segments_monitored": len(segments),
        "congested_count": len(congested_segments),
        "congested_segments": congested_segments[:8],
        "signal_recommendations": signal_recommendations,
    }


# ---------------------------------------------------------------------------
# FastAPI Application
# ---------------------------------------------------------------------------
@asynccontextmanager
async def lifespan(app: FastAPI):
    register_service(SERVICE_NAME, SERVICE_ID, SERVICE_PORT, tags=["roadpulse", "analytics"])
    yield
    deregister_service(SERVICE_ID)


app = FastAPI(title="RoadPulse Traffic & Signal Analysis Service", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health_check():
    return {"status": "healthy", "service": SERVICE_NAME, "port": SERVICE_PORT}


@app.post("/analyze")
def analyze_traffic(payload: TrafficAnalysisPayload):
    return analyze_traffic_data(payload)


@app.get("/analyze/live")
def analyze_from_simulator():
    """Discover city-simulator via Consul, fetch live state, and return traffic analysis."""
    sim_url = discover_service("city-simulator")
    if not sim_url:
        raise HTTPException(status_code=503, detail="city-simulator service is unavailable in Consul")
    try:
        resp = requests.get(f"{sim_url}/state", timeout=3)
        resp.raise_for_status()
        state = resp.json()
        payload = TrafficAnalysisPayload(
            virtual_time=state.get("virtual_time", "07:00"),
            day_period=state.get("day_period", "MORNING_RUSH"),
            segments=state.get("segments", []),
            signals=state.get("signals", [])
        )
        return analyze_traffic_data(payload)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch data from city-simulator: {e}")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("traffic_service.main:app", host="0.0.0.0", port=SERVICE_PORT, reload=False)