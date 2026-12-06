import os
import sys
import heapq
import requests
from contextlib import asynccontextmanager
from typing import Dict, List, Optional
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# Add parent directory to sys.path to import shared modules
sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from shared.consul_helper import register_service, deregister_service, discover_service

SERVICE_NAME = "incident-service"
SERVICE_PORT = int(os.getenv("SERVICE_PORT", "8003"))
SERVICE_ID = f"{SERVICE_NAME}-{SERVICE_PORT}"


# ---------------------------------------------------------------------------
# Data Models
# ---------------------------------------------------------------------------
class IncidentAnalysisPayload(BaseModel):
    virtual_time: str = "07:00"
    nodes: List[dict]
    segments: List[dict]
    incidents: List[dict] = []
    vehicles: List[dict] = []


# ---------------------------------------------------------------------------
# Detour Routing & Incident Detection Engine
# ---------------------------------------------------------------------------
def compute_alternative_route(
    start_node: str,
    end_node: str,
    nodes_map: Dict[str, dict],
    segments: List[dict],
    blocked_segments: set
) -> Optional[dict]:
    """Compute shortest detour path avoiding blocked/incident segments using Dijkstra."""
    if start_node == end_node or start_node not in nodes_map or end_node not in nodes_map:
        return None

    distances = {nid: float("inf") for nid in nodes_map}
    previous = {nid: None for nid in nodes_map}
    distances[start_node] = 0.0
    pq = [(0.0, start_node)]

    while pq:
        curr_dist, u = heapq.heappop(pq)
        if u == end_node:
            break
        if curr_dist > distances[u]:
            continue

        for seg in segments:
            if seg.get("from_node") == u:
                seg_id = seg.get("segment_id")
                if seg_id in blocked_segments:
                    continue

                v = seg.get("to_node")
                weight = float(seg.get("length_km", 0.5))
                # Penalize congested alternative segments slightly to prefer clear roads
                level = seg.get("congestion_level", "LOW")
                if level == "HIGH":
                    weight *= 1.8
                elif level == "CRITICAL":
                    weight *= 3.5

                if distances[u] + weight < distances[v]:
                    distances[v] = distances[u] + weight
                    previous[v] = u
                    heapq.heappush(pq, (distances[v], v))

    path_nodes = []
    curr = end_node
    while curr is not None:
        path_nodes.append(curr)
        curr = previous[curr]
    path_nodes.reverse()

    if not path_nodes or path_nodes[0] != start_node or len(path_nodes) < 2:
        return None

    coordinates = [[nodes_map[n]["lat"], nodes_map[n]["lon"]] for n in path_nodes]
    node_names = [nodes_map[n]["name"] for n in path_nodes]

    return {
        "from_node": start_node,
        "to_node": end_node,
        "detour_nodes": path_nodes,
        "detour_route_names": " -> ".join(node_names),
        "detour_coordinates": coordinates,
        "total_distance_km": round(distances[end_node], 2)
    }


def analyze_incidents_and_routing(payload: IncidentAnalysisPayload) -> dict:
    nodes_map = {n["id"]: n for n in payload.nodes}
    segments_map = {s["segment_id"]: s for s in payload.segments}
    blocked_segments = {inc["segment_id"] for inc in payload.incidents if "segment_id" in inc}

    alerts = []
    detour_plans = []

    # 1. Process confirmed incidents & compute alternative routes
    for inc in payload.incidents:
        seg_id = inc.get("segment_id")
        seg = segments_map.get(seg_id)
        road_name = inc.get("road_name") or (seg.get("name") if seg else seg_id)

        detour = None
        if seg:
            detour = compute_alternative_route(
                start_node=seg["from_node"],
                end_node=seg["to_node"],
                nodes_map=nodes_map,
                segments=payload.segments,
                blocked_segments=blocked_segments
            )
            if detour:
                detour["incident_id"] = inc.get("incident_id")
                detour["blocked_segment_id"] = seg_id
                detour["blocked_road_name"] = road_name
                detour_plans.append(detour)

        alerts.append({
            "alert_id": inc.get("incident_id"),
            "category": "CONFIRMED_INCIDENT",
            "severity": inc.get("severity", "HIGH"),
            "title": f"{inc.get('type', 'INCIDENT')} on {road_name}",
            "description": (
                f"Severe obstruction detected at {inc.get('reported_at', payload.virtual_time)}. "
                + (f"Rerouting via {detour['detour_route_names']}." if detour else "Seek alternate corridor.")
            ),
            "segment_id": seg_id,
            "lat": inc.get("lat"),
            "lon": inc.get("lon"),
            "has_detour": detour is not None
        })

    # 2. Detect unreported speed anomalies (sudden bottlenecks without formal incident)
    for seg in payload.segments:
        seg_id = seg.get("segment_id")
        if seg_id in blocked_segments:
            continue

        free_speed = float(seg.get("free_flow_speed_kmh", 50))
        curr_speed = float(seg.get("current_speed_kmh", free_speed))
        veh_count = int(seg.get("vehicle_count", 0))

        if veh_count >= 3 and curr_speed <= (free_speed * 0.28):
            coords = seg.get("coordinates", [[0, 0], [0, 0]])
            mid_lat = round((coords[0][0] + coords[1][0]) / 2, 6)
            mid_lon = round((coords[0][1] + coords[1][1]) / 2, 6)
            alerts.append({
                "alert_id": f"ANOM_{seg_id}",
                "category": "SPEED_ANOMALY",
                "severity": "MEDIUM",
                "title": f"Unusual Bottleneck on {seg.get('name')}",
                "description": f"Speed dropped to {curr_speed} km/h with {veh_count} vehicles queued.",
                "segment_id": seg_id,
                "lat": mid_lat,
                "lon": mid_lon,
                "has_detour": False
            })

    # 3. Track active emergency vehicles (Ambulances)
    emergency_units = []
    for veh in payload.vehicles:
        if veh.get("type") == "AMBULANCE":
            emergency_units.append({
                "vehicle_id": veh.get("vehicle_id"),
                "current_segment": veh.get("current_segment"),
                "destination": veh.get("final_destination"),
                "speed_kmh": veh.get("speed_kmh"),
                "lat": veh.get("lat"),
                "lon": veh.get("lon")
            })
            alerts.insert(0, {
                "alert_id": f"EMERG_{veh.get('vehicle_id')}",
                "category": "EMERGENCY_VEHICLE",
                "severity": "CRITICAL",
                "title": f"Ambulance {veh.get('vehicle_id')} En Route",
                "description": f"Green wave preemption active on {veh.get('current_segment')} toward {veh.get('final_destination')}.",
                "segment_id": veh.get("current_segment"),
                "lat": veh.get("lat"),
                "lon": veh.get("lon"),
                "has_detour": False
            })

    return {
        "virtual_time": payload.virtual_time,
        "active_incidents_count": len(payload.incidents),
        "emergency_units_count": len(emergency_units),
        "emergency_units": emergency_units,
        "detour_plans": detour_plans,
        "alerts": alerts
    }


# ---------------------------------------------------------------------------
# FastAPI Application
# ---------------------------------------------------------------------------
@asynccontextmanager
async def lifespan(app: FastAPI):
    register_service(SERVICE_NAME, SERVICE_ID, SERVICE_PORT, tags=["roadpulse", "incidents"])
    yield
    deregister_service(SERVICE_ID)


app = FastAPI(title="RoadPulse Incident & Detour Routing Service", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health_check():
    return {"status": "healthy", "service": SERVICE_NAME, "port": SERVICE_PORT}


@app.post("/evaluate")
def evaluate_incidents(payload: IncidentAnalysisPayload):
    return analyze_incidents_and_routing(payload)


@app.get("/evaluate/live")
def evaluate_from_simulator():
    """Discover city-simulator via Consul, fetch live state, and evaluate incidents & detours."""
    sim_url = discover_service("city-simulator")
    if not sim_url:
        raise HTTPException(status_code=503, detail="city-simulator service is unavailable in Consul")
    try:
        resp = requests.get(f"{sim_url}/state", timeout=3)
        resp.raise_for_status()
        state = resp.json()
        payload = IncidentAnalysisPayload(
            virtual_time=state.get("virtual_time", "07:00"),
            nodes=state.get("nodes", []),
            segments=state.get("segments", []),
            incidents=state.get("incidents", []),
            vehicles=state.get("vehicles", [])
        )
        return analyze_incidents_and_routing(payload)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Failed to fetch data from city-simulator: {e}")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("incident_service.main:app", host="0.0.0.0", port=SERVICE_PORT, reload=False)