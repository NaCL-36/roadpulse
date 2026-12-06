import os
import sys
import math
import time
import uuid
import heapq
import random
import asyncio
from contextlib import asynccontextmanager
from typing import Dict, List, Optional, Tuple
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# Add parent directory to sys.path to import shared modules
sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from shared.consul_helper import register_service, deregister_service

SERVICE_NAME = "city-simulator"
SERVICE_PORT = int(os.getenv("SERVICE_PORT", "8001"))
SERVICE_ID = f"{SERVICE_NAME}-{SERVICE_PORT}"


# ---------------------------------------------------------------------------
# Data Models
# ---------------------------------------------------------------------------
class SpeedControlRequest(BaseModel):
    multiplier: float  # 0 = pause, 1 = normal, 2, 5, 10


class TimeControlRequest(BaseModel):
    hour: int  # 0 to 23
    minute: int = 0


class IncidentRequest(BaseModel):
    segment_id: Optional[str] = None
    incident_type: str = "ACCIDENT"  # ACCIDENT, ROADWORK, STALLED_VEHICLE
    severity: str = "HIGH"


class SignalOverrideRequest(BaseModel):
    intersection_id: str
    direction: str  # "NS" or "EW"
    extra_green_seconds: int = 15
    reason: str = "Adaptive congestion relief"


class ReroutePenaltyRequest(BaseModel):
    segment_id: str
    penalty_multiplier: float = 5.0


# ---------------------------------------------------------------------------
# City Simulation Engine
# ---------------------------------------------------------------------------
class CitySimulationEngine:
    def __init__(self):
        self.city_name = "Mansoura Smart District"
        self.virtual_minutes = 7 * 60  # Start at 07:00 AM
        self.speed_multiplier = 1.0
        self.tick_interval = 0.5  # Real seconds per simulation tick
        self.spawn_accumulator = 0.0

        # 3x3 Urban Grid mapped to real district coordinates
        self.nodes: Dict[str, dict] = {
            "N1": {"id": "N1", "name": "North-West Residences", "type": "RESIDENTIAL", "lat": 31.0465, "lon": 31.3670},
            "N2": {"id": "N2", "name": "Artisan Morning Cafe", "type": "CAFE", "lat": 31.0465, "lon": 31.3735},
            "N3": {"id": "N3", "name": "North-East Tech Hub", "type": "OFFICE", "lat": 31.0465, "lon": 31.3800},
            "N4": {"id": "N4", "name": "West Garden Homes", "type": "RESIDENTIAL", "lat": 31.0430, "lon": 31.3670},
            "N5": {"id": "N5", "name": "Central Republic Square", "type": "INTERSECTION", "lat": 31.0430, "lon": 31.3735},
            "N6": {"id": "N6", "name": "University & General Hospital", "type": "OFFICE", "lat": 31.0430, "lon": 31.3800},
            "N7": {"id": "N7", "name": "South Suburb Villas", "type": "RESIDENTIAL", "lat": 31.0395, "lon": 31.3670},
            "N8": {"id": "N8", "name": "Downtown Mall & Plaza", "type": "COMMERCIAL", "lat": 31.0395, "lon": 31.3735},
            "N9": {"id": "N9", "name": "Financial Tower District", "type": "OFFICE", "lat": 31.0395, "lon": 31.3800},
        }

        # Directed road segments (two-way streets represented as paired directed edges)
        self.segments: Dict[str, dict] = {}
        self._build_road_network()

        # Smart Traffic Signals at key intersections
        self.signals: Dict[str, dict] = {
            "N2": self._create_signal("N2", "Cafe Avenue Crossing", green_ns=16, green_ew=20),
            "N5": self._create_signal("N5", "Central Square Signal", green_ns=22, green_ew=22),
            "N6": self._create_signal("N6", "Hospital Main Gate Signal", green_ns=20, green_ew=18),
            "N8": self._create_signal("N8", "Downtown Plaza Signal", green_ns=18, green_ew=20),
        }

        self.vehicles: Dict[str, dict] = {}
        self.incidents: Dict[str, dict] = {}
        self.ai_actions_log: List[dict] = []

        # Seed initial morning vehicles
        for _ in range(18):
            self._spawn_agent_vehicle(initial=True)

    def _build_road_network(self):
        connections = [
            ("N1", "N2", "Northern Blvd West", "EW", 50),
            ("N2", "N3", "Northern Blvd East", "EW", 50),
            ("N4", "N5", "Republic St West", "EW", 60),
            ("N5", "N6", "Republic St East", "EW", 60),
            ("N7", "N8", "Southern Corniche West", "EW", 50),
            ("N8", "N9", "Southern Corniche East", "EW", 50),
            ("N1", "N4", "West Ring North", "NS", 50),
            ("N4", "N7", "West Ring South", "NS", 50),
            ("N2", "N5", "Central Axis North", "NS", 60),
            ("N5", "N8", "Central Axis South", "NS", 60),
            ("N3", "N6", "East Tech Ave North", "NS", 50),
            ("N6", "N9", "East Tech Ave South", "NS", 50),
        ]
        for u, v, name, axis, speed_limit in connections:
            for start, end, suffix in [(u, v, "FWD"), (v, u, "REV")]:
                seg_id = f"SEG_{start}_{end}"
                n1, n2 = self.nodes[start], self.nodes[end]
                dist_km = self._haversine_km(n1["lat"], n1["lon"], n2["lat"], n2["lon"])
                self.segments[seg_id] = {
                    "segment_id": seg_id,
                    "name": f"{name} ({start}->{end})",
                    "from_node": start,
                    "to_node": end,
                    "axis": axis,  # "NS" or "EW"
                    "coordinates": [[n1["lat"], n1["lon"]], [n2["lat"], n2["lon"]]],
                    "length_km": round(dist_km, 3),
                    "free_flow_speed_kmh": speed_limit,
                    "current_speed_kmh": float(speed_limit),
                    "vehicle_count": 0,
                    "queue_count": 0,
                    "congestion_level": "LOW",  # LOW, MODERATE, HIGH, CRITICAL
                    "routing_penalty": 1.0,
                }

    def _create_signal(self, node_id: str, name: str, green_ns: int = 20, green_ew: int = 20) -> dict:
        return {
            "intersection_id": node_id,
            "name": name,
            "lat": self.nodes[node_id]["lat"],
            "lon": self.nodes[node_id]["lon"],
            "ns_state": "GREEN",
            "ew_state": "RED",
            "phase": "NS_GREEN",  # NS_GREEN, NS_YELLOW, EW_GREEN, EW_YELLOW
            "timer": float(green_ns),
            "base_green_ns": green_ns,
            "base_green_ew": green_ew,
            "extra_green_ns": 0,
            "extra_green_ew": 0,
            "yellow_duration": 3,
            "queue_ns": 0,
            "queue_ew": 0,
            "emergency_active": False,
            "last_ai_adjustment": None,
        }

    @staticmethod
    def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
        r = 6371.0
        p1, p2 = math.radians(lat1), math.radians(lat2)
        dp = math.radians(lat2 - lat1)
        dl = math.radians(lon2 - lon1)
        a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
        return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))

    def get_formatted_time(self) -> Tuple[str, str]:
        total_mins = int(self.virtual_minutes) % (24 * 60)
        hours = total_mins // 60
        mins = total_mins % 60
        time_str = f"{hours:02d}:{mins:02d}"

        if 6 <= hours < 10:
            period = "MORNING_RUSH"
        elif 10 <= hours < 15:
            period = "MIDDAY_FLOW"
        elif 15 <= hours < 19:
            period = "EVENING_RUSH"
        else:
            period = "NIGHT_LIGHT"
        return time_str, period

    def find_shortest_path(self, start_node: str, end_node: str, ignore_penalties: bool = False) -> List[str]:
        """Compute optimal node path using Dijkstra weighted by live congestion and incidents."""
        if start_node == end_node:
            return [start_node]

        distances = {node: float("inf") for node in self.nodes}
        previous = {node: None for node in self.nodes}
        distances[start_node] = 0.0
        pq = [(0.0, start_node)]

        while pq:
            curr_dist, u = heapq.heappop(pq)
            if u == end_node:
                break
            if curr_dist > distances[u]:
                continue

            for seg in self.segments.values():
                if seg["from_node"] == u:
                    v = seg["to_node"]
                    weight = seg["length_km"]
                    if not ignore_penalties:
                        weight *= seg["routing_penalty"]
                        if seg["congestion_level"] == "HIGH":
                            weight *= 2.0
                        elif seg["congestion_level"] == "CRITICAL":
                            weight *= 4.0
                    if distances[u] + weight < distances[v]:
                        distances[v] = distances[u] + weight
                        previous[v] = u
                        heapq.heappush(pq, (distances[v], v))

        path = []
        curr = end_node
        while curr is not None:
            path.append(curr)
            curr = previous[curr]
        path.reverse()
        return path if path and path[0] == start_node else [start_node]

    def _spawn_agent_vehicle(self, initial: bool = False, force_type: Optional[str] = None):
        _, period = self.get_formatted_time()
        residential = ["N1", "N4", "N7"]
        offices = ["N3", "N6", "N9"]
        cafe = "N2"
        mall = "N8"

        v_type = force_type or "CAR"
        stopover = None

        if v_type == "AMBULANCE":
            origin = random.choice(["N1", "N7", "N8"])
            destination = "N6"  # Hospital
        elif period == "MORNING_RUSH":
            origin = random.choice(residential)
            destination = random.choice(offices)
            # 35% of morning commuters stop by the cafe first
            if random.random() < 0.35 and origin != cafe:
                stopover = cafe
        elif period == "EVENING_RUSH":
            origin = random.choice(offices)
            destination = random.choice(residential + [mall])
        elif period == "MIDDAY_FLOW":
            origin = random.choice(offices + residential)
            destination = random.choice([cafe, mall, "N5"])
            if origin == destination:
                destination = "N8"
        else:
            origin = random.choice(list(self.nodes.keys()))
            destination = random.choice([n for n in self.nodes.keys() if n != origin])

        first_target = stopover if stopover else destination
        path = self.find_shortest_path(origin, first_target, ignore_penalties=(v_type == "AMBULANCE"))
        if len(path) < 2:
            return

        seg_id = f"SEG_{path[0]}_{path[1]}"
        if seg_id not in self.segments:
            return

        veh_id = f"VEH_{uuid.uuid4().hex[:6].upper()}"
        progress = random.uniform(0.05, 0.7) if initial else 0.0
        lat, lon = self._interpolate_coords(seg_id, progress)

        self.vehicles[veh_id] = {
            "vehicle_id": veh_id,
            "type": v_type,  # CAR, AMBULANCE
            "origin": origin,
            "stopover": stopover,
            "final_destination": destination,
            "path": path,
            "path_index": 0,
            "current_segment": seg_id,
            "progress": progress,
            "speed_kmh": 45.0 if v_type == "CAR" else 75.0,
            "status": "MOVING",  # MOVING, WAITING_SIGNAL, AT_CAFE, IN_CONGESTION
            "wait_ticks": 0,
            "lat": lat,
            "lon": lon,
        }

    def _interpolate_coords(self, seg_id: str, progress: float) -> Tuple[float, float]:
        coords = self.segments[seg_id]["coordinates"]
        lat = coords[0][0] + (coords[1][0] - coords[0][0]) * progress
        lon = coords[0][1] + (coords[1][1] - coords[0][1]) * progress
        return round(lat, 6), round(lon, 6)

    def _update_signals(self, dt: float):
        # Reset queue counters before recalculating
        for sig in self.signals.values():
            sig["queue_ns"] = 0
            sig["queue_ew"] = 0
            sig["emergency_active"] = False

        # Count queued cars at signals & check for approaching ambulances
        for veh in self.vehicles.values():
            seg = self.segments.get(veh["current_segment"])
            if not seg:
                continue
            target_node = seg["to_node"]
            if target_node in self.signals:
                sig = self.signals[target_node]
                if veh["type"] == "AMBULANCE" and veh["progress"] > 0.35:
                    sig["emergency_active"] = True
                    # Preempt signal to GREEN for ambulance axis
                    if seg["axis"] == "NS" and sig["ns_state"] != "GREEN":
                        sig["phase"] = "NS_GREEN"
                        sig["ns_state"] = "GREEN"
                        sig["ew_state"] = "RED"
                        sig["timer"] = 12.0
                    elif seg["axis"] == "EW" and sig["ew_state"] != "GREEN":
                        sig["phase"] = "EW_GREEN"
                        sig["ew_state"] = "GREEN"
                        sig["ns_state"] = "RED"
                        sig["timer"] = 12.0

                if veh["status"] == "WAITING_SIGNAL":
                    if seg["axis"] == "NS":
                        sig["queue_ns"] += 1
                    else:
                        sig["queue_ew"] += 1

        # Advance signal timers
        for sig in self.signals.values():
            if sig["emergency_active"]:
                continue
            sig["timer"] -= dt
            if sig["timer"] <= 0:
                if sig["phase"] == "NS_GREEN":
                    sig["phase"] = "NS_YELLOW"
                    sig["ns_state"] = "YELLOW"
                    sig["ew_state"] = "RED"
                    sig["timer"] = float(sig["yellow_duration"])
                elif sig["phase"] == "NS_YELLOW":
                    sig["phase"] = "EW_GREEN"
                    sig["ns_state"] = "RED"
                    sig["ew_state"] = "GREEN"
                    sig["timer"] = float(sig["base_green_ew"] + sig["extra_green_ew"])
                    sig["extra_green_ew"] = 0
                elif sig["phase"] == "EW_GREEN":
                    sig["phase"] = "EW_YELLOW"
                    sig["ns_state"] = "RED"
                    sig["ew_state"] = "YELLOW"
                    sig["timer"] = float(sig["yellow_duration"])
                elif sig["phase"] == "EW_YELLOW":
                    sig["phase"] = "NS_GREEN"
                    sig["ns_state"] = "GREEN"
                    sig["ew_state"] = "RED"
                    sig["timer"] = float(sig["base_green_ns"] + sig["extra_green_ns"])
                    sig["extra_green_ns"] = 0

    def step(self):
        if self.speed_multiplier <= 0:
            return

        dt = self.tick_interval * self.speed_multiplier
        # Advance virtual clock: 1 real second at 1x speed = 1 virtual minute
        self.virtual_minutes = (self.virtual_minutes + dt) % (24 * 60)

        # Spawn vehicles based on time-of-day demand
        _, period = self.get_formatted_time()
        target_fleet = {
            "MORNING_RUSH": 48,
            "EVENING_RUSH": 46,
            "MIDDAY_FLOW": 26,
            "NIGHT_LIGHT": 12,
        }[period]

        if len(self.vehicles) < target_fleet:
            self.spawn_accumulator += dt
            if self.spawn_accumulator >= 0.8:
                self._spawn_agent_vehicle()
                self.spawn_accumulator = 0.0

        self._update_signals(dt)

        # Map active incidents per segment
        incident_segments = {inc["segment_id"]: inc for inc in self.incidents.values()}

        completed_vehicles = []

        for veh_id, veh in self.vehicles.items():
            # Handle coffee stopover behavior
            if veh["status"] == "AT_CAFE":
                veh["wait_ticks"] -= 1
                veh["speed_kmh"] = 0.0
                if veh["wait_ticks"] <= 0:
                    veh["stopover"] = None
                    new_path = self.find_shortest_path("N2", veh["final_destination"])
                    if len(new_path) >= 2:
                        veh["path"] = new_path
                        veh["path_index"] = 0
                        veh["current_segment"] = f"SEG_{new_path[0]}_{new_path[1]}"
                        veh["progress"] = 0.0
                        veh["status"] = "MOVING"
                    else:
                        completed_vehicles.append(veh_id)
                continue

            seg_id = veh["current_segment"]
            seg = self.segments[seg_id]
            target_node = seg["to_node"]

            # Determine desired speed
            desired_speed = seg["free_flow_speed_kmh"] if veh["type"] == "CAR" else 80.0

            # Slow down if incident is present on this segment
            if seg_id in incident_segments and veh["type"] != "AMBULANCE":
                desired_speed = 8.0
                veh["status"] = "IN_CONGESTION"
            else:
                veh["status"] = "MOVING"

            # Check traffic signal at the end of the segment
            if target_node in self.signals and veh["progress"] >= 0.78 and veh["type"] != "AMBULANCE":
                sig = self.signals[target_node]
                light_state = sig["ns_state"] if seg["axis"] == "NS" else sig["ew_state"]
                if light_state in ("RED", "YELLOW"):
                    desired_speed = 0.0
                    veh["status"] = "WAITING_SIGNAL"

            veh["speed_kmh"] = round(desired_speed, 1)

            if desired_speed > 0:
                # Move vehicle along segment (scaled for visual clarity on city grid)
                step_distance = (desired_speed / 3600.0) * dt * 18.0
                seg_len = max(seg["length_km"], 0.2)
                veh["progress"] += step_distance / seg_len

            if veh["progress"] >= 1.0:
                # Arrived at target_node
                veh["path_index"] += 1
                if veh["path_index"] >= len(veh["path"]) - 1:
                    # Reached stopover or final destination
                    if veh["stopover"] == target_node:
                        veh["status"] = "AT_CAFE"
                        veh["wait_ticks"] = 6
                        veh["speed_kmh"] = 0.0
                    else:
                        completed_vehicles.append(veh_id)
                else:
                    curr_n = veh["path"][veh["path_index"]]
                    next_n = veh["path"][veh["path_index"] + 1]
                    next_seg_id = f"SEG_{curr_n}_{next_n}"
                    if next_seg_id in self.segments:
                        veh["current_segment"] = next_seg_id
                        veh["progress"] = 0.0
                    else:
                        completed_vehicles.append(veh_id)

            if veh_id not in completed_vehicles:
                veh["lat"], veh["lon"] = self._interpolate_coords(veh["current_segment"], min(veh["progress"], 1.0))

        for vid in completed_vehicles:
            del self.vehicles[vid]

        self._recalculate_segment_metrics()

    def _recalculate_segment_metrics(self):
        incident_segments = set(inc["segment_id"] for inc in self.incidents.values())

        for seg in self.segments.values():
            seg["vehicle_count"] = 0
            seg["queue_count"] = 0
            seg["_speed_sum"] = 0.0

        for veh in self.vehicles.values():
            seg = self.segments.get(veh["current_segment"])
            if seg:
                seg["vehicle_count"] += 1
                seg["_speed_sum"] += veh["speed_kmh"]
                if veh["status"] == "WAITING_SIGNAL":
                    seg["queue_count"] += 1

        for seg_id, seg in self.segments.items():
            count = seg["vehicle_count"]
            free_speed = seg["free_flow_speed_kmh"]

            if seg_id in incident_segments:
                avg_speed = 7.5
            elif count == 0:
                avg_speed = float(free_speed)
            else:
                raw_avg = seg["_speed_sum"] / count
                density_factor = max(0.25, 1.0 - (count * 0.06))
                avg_speed = min(raw_avg, free_speed * density_factor)

            seg["current_speed_kmh"] = round(avg_speed, 1)
            ratio = avg_speed / free_speed

            if seg_id in incident_segments or ratio < 0.30:
                seg["congestion_level"] = "CRITICAL"
            elif ratio < 0.55:
                seg["congestion_level"] = "HIGH"
            elif ratio < 0.80:
                seg["congestion_level"] = "MODERATE"
            else:
                seg["congestion_level"] = "LOW"

            del seg["_speed_sum"]

    def inject_incident(self, segment_id: Optional[str], incident_type: str, severity: str) -> dict:
        if not segment_id:
            # Pick a busy segment if none specified
            busy = sorted(self.segments.values(), key=lambda s: s["vehicle_count"], reverse=True)
            segment_id = busy[0]["segment_id"] if busy else "SEG_N4_N5"

        if segment_id not in self.segments:
            raise ValueError(f"Unknown segment_id: {segment_id}")

        seg = self.segments[segment_id]
        mid_lat = round((seg["coordinates"][0][0] + seg["coordinates"][1][0]) / 2, 6)
        mid_lon = round((seg["coordinates"][0][1] + seg["coordinates"][1][1]) / 2, 6)

        inc_id = f"INC_{uuid.uuid4().hex[:5].upper()}"
        time_str, _ = self.get_formatted_time()
        incident = {
            "incident_id": inc_id,
            "segment_id": segment_id,
            "road_name": seg["name"],
            "type": incident_type,
            "severity": severity,
            "lat": mid_lat,
            "lon": mid_lon,
            "reported_at": time_str,
        }
        self.incidents[inc_id] = incident
        seg["routing_penalty"] = 6.0
        return incident

    def clear_incident(self, incident_id: str) -> bool:
        inc = self.incidents.pop(incident_id, None)
        if not inc:
            return False
        seg = self.segments.get(inc["segment_id"])
        if seg:
            seg["routing_penalty"] = 1.0
        return True

    def apply_signal_override(self, req: SignalOverrideRequest) -> dict:
        sig = self.signals.get(req.intersection_id)
        if not sig:
            raise ValueError(f"Unknown intersection_id: {req.intersection_id}")

        if req.direction.upper() == "NS":
            sig["extra_green_ns"] = req.extra_green_seconds
            if sig["ns_state"] == "GREEN":
                sig["timer"] += req.extra_green_seconds
        else:
            sig["extra_green_ew"] = req.extra_green_seconds
            if sig["ew_state"] == "GREEN":
                sig["timer"] += req.extra_green_seconds

        time_str, _ = self.get_formatted_time()
        action = {
            "time": time_str,
            "intersection_id": req.intersection_id,
            "direction": req.direction.upper(),
            "extra_seconds": req.extra_green_seconds,
            "reason": req.reason,
        }
        sig["last_ai_adjustment"] = action
        self.ai_actions_log.insert(0, action)
        self.ai_actions_log = self.ai_actions_log[:15]
        return action

    def get_snapshot(self) -> dict:
        time_str, period = self.get_formatted_time()
        all_speeds = [s["current_speed_kmh"] for s in self.segments.values()]
        avg_city_speed = round(sum(all_speeds) / len(all_speeds), 1) if all_speeds else 0.0

        return {
            "city": self.city_name,
            "virtual_time": time_str,
            "day_period": period,
            "speed_multiplier": self.speed_multiplier,
            "metrics": {
                "active_vehicles": len(self.vehicles),
                "average_speed_kmh": avg_city_speed,
                "active_incidents": len(self.incidents),
            },
            "nodes": list(self.nodes.values()),
            "segments": list(self.segments.values()),
            "signals": list(self.signals.values()),
            "vehicles": list(self.vehicles.values()),
            "incidents": list(self.incidents.values()),
            "ai_actions_log": self.ai_actions_log,
        }


# ---------------------------------------------------------------------------
# FastAPI Application & Background Loop
# ---------------------------------------------------------------------------
engine = CitySimulationEngine()


async def simulation_loop():
    while True:
        engine.step()
        await asyncio.sleep(engine.tick_interval)


@asynccontextmanager
async def lifespan(app: FastAPI):
    register_service(SERVICE_NAME, SERVICE_ID, SERVICE_PORT, tags=["roadpulse", "simulator"])
    task = asyncio.create_task(simulation_loop())
    yield
    task.cancel()
    deregister_service(SERVICE_ID)


app = FastAPI(title="RoadPulse City Simulation Engine", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health_check():
    return {"status": "healthy", "service": SERVICE_NAME, "port": SERVICE_PORT}


@app.get("/state")
def get_city_state():
    return engine.get_snapshot()


@app.post("/control/speed")
def set_simulation_speed(req: SpeedControlRequest):
    engine.speed_multiplier = max(0.0, min(req.multiplier, 20.0))
    return {"message": "Simulation speed updated", "speed_multiplier": engine.speed_multiplier}


@app.post("/control/time")
def set_virtual_time(req: TimeControlRequest):
    if not (0 <= req.hour <= 23 and 0 <= req.minute <= 59):
        raise HTTPException(status_code=400, detail="Invalid hour or minute")
    engine.virtual_minutes = req.hour * 60 + req.minute
    time_str, period = engine.get_formatted_time()
    return {"message": "Virtual clock updated", "virtual_time": time_str, "day_period": period}


@app.post("/control/incident")
def trigger_incident(req: IncidentRequest):
    try:
        incident = engine.inject_incident(req.segment_id, req.incident_type, req.severity)
        return {"message": "Incident injected", "incident": incident}
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.delete("/control/incident/{incident_id}")
def resolve_incident(incident_id: str):
    if not engine.clear_incident(incident_id):
        raise HTTPException(status_code=404, detail="Incident not found")
    return {"message": "Incident cleared", "incident_id": incident_id}


@app.post("/control/emergency")
def dispatch_ambulance():
    engine._spawn_agent_vehicle(initial=False, force_type="AMBULANCE")
    return {"message": "Emergency ambulance dispatched with signal preemption enabled"}


@app.post("/control/signal-override")
def override_traffic_signal(req: SignalOverrideRequest):
    try:
        action = engine.apply_signal_override(req)
        return {"message": "Signal timing updated", "action": action}
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.post("/control/reroute")
def apply_reroute_penalty(req: ReroutePenaltyRequest):
    seg = engine.segments.get(req.segment_id)
    if not seg:
        raise HTTPException(status_code=404, detail="Segment not found")
    seg["routing_penalty"] = req.penalty_multiplier
    return {"message": "Reroute penalty applied", "segment_id": req.segment_id, "penalty": req.penalty_multiplier}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("city_simulator.main:app", host="0.0.0.0", port=SERVICE_PORT, reload=False)