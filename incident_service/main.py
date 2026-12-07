import os
import sys
import math
import joblib
import pandas as pd
from collections import deque
from contextlib import asynccontextmanager
from typing import List, Dict, Any, Optional
from fastapi import FastAPI
from pydantic import BaseModel

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from shared.consul_helper import register_service, deregister_service

SERVICE_NAME = "incident-service"
SERVICE_PORT = int(os.getenv("SERVICE_PORT", "8003"))
SERVICE_ID = f"{SERVICE_NAME}-{SERVICE_PORT}"

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INCIDENT_MODEL_PATH = os.path.join(ROOT_DIR, "ml_pipeline", "models", "incident_detector_model.joblib")

incident_classifier = None


def load_ml_model():
    global incident_classifier
    if os.path.exists(INCIDENT_MODEL_PATH):
        incident_classifier = joblib.load(INCIDENT_MODEL_PATH)
        print(f"[ML] Loaded Incident Detector from {INCIDENT_MODEL_PATH}")


class IncidentEvaluateRequest(BaseModel):
    virtual_time: str = "07:00"
    nodes: List[Dict[str, Any]] = []
    segments: List[Dict[str, Any]] = []
    incidents: List[Dict[str, Any]] = []
    vehicles: List[Dict[str, Any]] = []


@asynccontextmanager
async def lifespan(app: FastAPI):
    load_ml_model()
    register_service(SERVICE_NAME, SERVICE_ID, SERVICE_PORT, tags=["roadpulse", "incident", "ml"])
    yield
    deregister_service(SERVICE_ID)


app = FastAPI(title="RoadPulse ML Incident & Detour Service", version="2.0.0", lifespan=lifespan)


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def find_detour_path(
    start_node: str,
    end_node: str,
    nodes_map: Dict[str, dict],
    segments: List[dict],
    blocked_segment_ids: set,
) -> Optional[dict]:
    adj: Dict[str, List[dict]] = {}
    for seg in segments:
        sid = seg.get("segment_id") or seg.get("id")
        if sid in blocked_segment_ids:
            continue
        u = seg.get("from_node") or seg.get("from")
        if u:
            adj.setdefault(u, []).append(seg)

    queue = deque([(start_node, [start_node], [])])
    visited = {start_node}

    while queue:
        curr, node_path, seg_path = queue.popleft()
        if curr == end_node and seg_path:
            coords = [[nodes_map[n]["lat"], nodes_map[n]["lon"]] for n in node_path if n in nodes_map]
            names = " -> ".join(nodes_map[n].get("name", n) for n in node_path if n in nodes_map)
            dist = sum(
                haversine_km(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1])
                for i in range(len(coords) - 1)
            )
            return {
                "detour_route_names": names,
                "total_distance_km": round(dist, 2),
                "detour_coordinates": coords,
            }

        for edge in adj.get(curr, []):
            nxt = edge.get("to_node") or edge.get("to")
            if nxt and nxt not in visited:
                visited.add(nxt)
                queue.append((nxt, node_path + [nxt], seg_path + [edge]))
    return None


@app.get("/health")
def health_check():
    return {
        "status": "healthy",
        "service": SERVICE_NAME,
        "port": SERVICE_PORT,
        "ml_model_loaded": incident_classifier is not None,
    }


@app.post("/evaluate")
def evaluate_incidents(req: IncidentEvaluateRequest):
    hour = int(req.virtual_time.split(":")[0]) if ":" in req.virtual_time else 8

    nodes_map = {}
    for n in req.nodes:
        nid = n.get("node_id") or n.get("id")
        if nid:
            nodes_map[nid] = n

    segments_map = {}
    for s in req.segments:
        sid = s.get("segment_id") or s.get("id")
        if sid:
            segments_map[sid] = s

    alerts = []
    detour_plans = []
    blocked_ids = {
        inc.get("segment_id") or inc.get("id")
        for inc in req.incidents
        if (inc.get("segment_id") or inc.get("id"))
    }

    for inc in req.incidents:
        seg_id = inc.get("segment_id") or inc.get("id")
        seg = segments_map.get(seg_id)
        road_name = inc.get("road_name") or (seg.get("name") if seg else seg_id)
        detour = None

        if seg:
            u = seg.get("from_node") or seg.get("from")
            v = seg.get("to_node") or seg.get("to")
            if u and v:
                detour = find_detour_path(u, v, nodes_map, req.segments, blocked_ids)
                if detour:
                    detour_plans.append({
                        "incident_id": inc.get("incident_id") or inc.get("id"),
                        "blocked_road_name": road_name,
                        **detour,
                    })

        detour_text = (
            f"Rerouting via {detour['detour_route_names']} ({detour['total_distance_km']} km)."
            if detour
            else "Monitoring alternate corridors."
        )
        alerts.append({
            "alert_id": inc.get("incident_id") or inc.get("id"),
            "category": "CONFIRMED_INCIDENT",
            "title": f"{inc.get('type', 'ACCIDENT')} on {road_name}",
            "description": f"Severe obstruction detected at {inc.get('reported_at', req.virtual_time)}. {detour_text}",
        })

    if incident_classifier is not None:
        for seg in req.segments:
            seg_id = seg.get("segment_id") or seg.get("id")
            if seg_id in blocked_ids:
                continue

            v_count = int(seg.get("vehicle_count", 0))
            if v_count < 3:
                continue

            ff_speed = float(seg.get("free_flow_speed_kmh", 50.0))
            cur_speed = float(seg.get("current_speed_kmh", ff_speed))
            speed_ratio = cur_speed / max(1.0, ff_speed)
            speed_drop = max(0.0, ff_speed - cur_speed)
            q_count = int(seg.get("queue_count", 0))

            feat_df = pd.DataFrame([{
                "hour": hour,
                "free_flow_speed_kmh": ff_speed,
                "current_speed_kmh": cur_speed,
                "speed_ratio": speed_ratio,
                "speed_drop_kmh": speed_drop,
                "vehicle_count": v_count,
                "queue_count": q_count,
            }])

            prob_incident = float(incident_classifier.predict_proba(feat_df)[0][1])
            if prob_incident >= 0.72:
                conf_pct = round(prob_incident * 100, 1)
                alerts.append({
                    "alert_id": f"ml-{seg_id}",
                    "category": "ML_ANOMALY_DETECTED",
                    "title": f"ML Anomaly on {seg.get('name', seg_id)} ({conf_pct}% Conf)",
                    "description": (
                        f"[GradientBoosting ML • {conf_pct}% conf] Abnormal speed drop "
                        f"({cur_speed:.1f} vs {ff_speed:.0f} km/h) with {v_count} vehicles."
                    ),
                })

    for veh in req.vehicles:
        if veh.get("type") == "AMBULANCE":
            veh_id = veh.get("vehicle_id") or veh.get("id")
            alerts.append({
                "alert_id": veh_id,
                "category": "EMERGENCY_VEHICLE",
                "title": f"Priority Green Wave: {veh_id}",
                "description": f"Emergency dispatch en route to {veh.get('final_destination')} at {veh.get('speed_kmh')} km/h.",
            })

    return {
        "service": SERVICE_NAME,
        "ml_active": incident_classifier is not None,
        "alerts": alerts,
        "detour_plans": detour_plans,
    }


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("incident_service.main:app", host="0.0.0.0", port=SERVICE_PORT, reload=False)