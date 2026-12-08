#!/usr/bin/env python3
"""Deterministic generator for the New Mansoura data-driven 3D city.

The generator reads frontend/city_config.json and writes frontend/city_layout.json.
Both the browser renderer and city_simulator consume the generated layout so the
visual city, the registered cars, the dashboard totals and the traffic network
stay in sync.
"""
from __future__ import annotations

import json
import math
import os
import random
import time
from collections import defaultdict
from typing import Dict, List, Optional, Tuple

ROOT = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(ROOT, "frontend", "city_config.json")
OUTPUT_PATH = os.path.join(ROOT, "frontend", "city_layout.json")

CURVE_MARGIN = 2.4
DISTRICT_NAMES = {
    "city_center": ("Downtown New Mansoura", "وسط مدينة المنصورة الجديدة"),
    "dense_residential": ("El-Nasr Residential", "حي النصر السكني"),
    "villas": ("Al-Yasmin Villas", "حي الياسمين للفيلات"),
    "compounds": ("Al-Andalus Compound", "كمبوند الأندلس"),
    "commercial": ("Tahrir Commercial", "المنطقة التجارية"),
    "services": ("Government Services", "منطقة الخدمات الحكومية"),
    "education": ("University District", "الحي الجامعي"),
    "industrial": ("East Industrial Zone", "المنطقة الصناعية"),
    "utilities": ("Utility Corridor", "ممر المرافق"),
    "power": ("Power District", "منطقة الطاقة"),
    "water": ("Water Treatment District", "منطقة محطة المياه"),
    "airport": ("Airport District", "منطقة المطار"),
    "nuclear": ("Nuclear Plant Reserve", "محمية المحطة النووية"),
}

COLORS_RESIDENTIAL = [
    "#e4d3bd", "#dcc7ae", "#efdfc8", "#d6c1a7", "#e9d8c4",
    "#cdb79b", "#f0e2cf", "#d9c8b2", "#c8b49a",
]
ROOF_COLORS = ["#7c5c3e", "#475569", "#8a6a4b", "#5b6673", "#334155"]

FACILITY_SIZES = {
    "police_hq": (34, 30), "police_substation": (20, 26), "mosque": (30, 32),
    "contracting": (38, 34), "airport": (140, 90), "nuclear": (150, 120),
    "electricity_company": (40, 34), "governorate": (42, 34),
    "hospital": (58, 38), "clinic": (22, 26), "nursery": (20, 24),
    "primary_school": (26, 28), "prep_school": (28, 28), "secondary_school": (30, 30),
    "university": (68, 44), "fire_station": (30, 30), "post_office": (18, 24),
    "bank": (20, 26), "gas_station": (30, 26), "mall": (52, 38),
    "supermarket": (24, 26), "restaurant": (18, 24), "park": (30, 28),
    "playground": (24, 24), "metro_station": (32, 26), "bus_station": (36, 30),
    "factory": (34, 34), "warehouse": (30, 30), "water_treatment": (54, 42),
}

FACILITY_FLOORS = {
    "police_hq": 5, "police_substation": 3, "mosque": 2, "contracting": 4,
    "electricity_company": 5, "governorate": 7, "hospital": 9, "clinic": 4,
    "nursery": 2, "primary_school": 4, "prep_school": 5, "secondary_school": 5,
    "university": 6, "fire_station": 3, "post_office": 3, "bank": 4,
    "gas_station": 1, "mall": 5, "supermarket": 2, "restaurant": 2,
    "metro_station": 2, "bus_station": 2, "factory": 3, "warehouse": 2,
    "water_treatment": 2,
}

FACILITY_LABELS = {
    "police_hq": "POLICE HQ", "police_substation": "POLICE", "mosque": "MOSQUE",
    "contracting": "CONTRACTING", "electricity_company": "ELECTRICITY",
    "governorate": "GOVERNORATE", "hospital": "HOSPITAL", "clinic": "CLINIC",
    "nursery": "NURSERY", "primary_school": "PRIMARY SCHOOL",
    "prep_school": "PREPARATORY SCHOOL", "secondary_school": "SECONDARY SCHOOL",
    "university": "UNIVERSITY", "fire_station": "FIRE STATION",
    "post_office": "POST OFFICE", "bank": "BANK", "gas_station": "GAS STATION",
    "mall": "MALL", "supermarket": "SUPERMARKET", "restaurant": "RESTAURANT",
    "metro_station": "METRO / BUS", "bus_station": "BUS TERMINAL",
    "factory": "FACTORY", "warehouse": "WAREHOUSE",
    "water_treatment": "WATER TREATMENT", "park": "PARK",
    "playground": "PLAYGROUND",
}

RESIDENTIAL_ZONES = {"city_center", "dense_residential", "villas", "compounds", "commercial"}
WORK_ZONES = {"city_center", "commercial", "industrial", "utilities", "power", "services", "education"}


def load_config() -> dict:
    with open(CONFIG_PATH, "r", encoding="utf-8") as fh:
        return json.load(fh)


def rects_overlap(a, b, pad=0.0):
    return not (a["x1"] + pad <= b["x0"] or a["x0"] - pad >= b["x1"] or
                a["z1"] + pad <= b["z0"] or a["z0"] - pad >= b["z1"])


def point_seg_dist(px, pz, ax, az, bx, bz):
    dx, dz = bx - ax, bz - az
    l2 = dx * dx + dz * dz
    if l2 <= 1e-9:
        return math.hypot(px - ax, pz - az)
    t = max(0.0, min(1.0, ((px - ax) * dx + (pz - az) * dz) / l2))
    return math.hypot(px - (ax + dx * t), pz - (az + dz * t))


def seg_rect_intersects(ax, az, bx, bz, rect):
    # Liang-Barsky clipping against the rectangle.
    x0, z0, x1, z1 = rect["x0"], rect["z0"], rect["x1"], rect["z1"]
    dx, dz = bx - ax, bz - az
    t0, t1 = 0.0, 1.0
    for p, q in ((-dx, ax - x0), (dx, x1 - ax), (-dz, az - z0), (dz, z1 - az)):
        if abs(p) < 1e-9:
            if q < 0:
                return False
            continue
        r = q / p
        if p < 0:
            if r > t1:
                return False
            if r > t0:
                t0 = r
        else:
            if r < t0:
                return False
            if r < t1:
                t1 = r
    return True


def rect_circle_hit(rect, cx, cz, radius):
    nx = max(rect["x0"], min(cx, rect["x1"]))
    nz = max(rect["z0"], min(cz, rect["z1"]))
    return math.hypot(nx - cx, nz - cz) < radius


def center_of(rect):
    return (rect["x0"] + rect["x1"]) / 2.0, (rect["z0"] + rect["z1"]) / 2.0


def rect_from_center(x, z, w, d):
    return {"x0": x - w / 2.0, "z0": z - d / 2.0, "x1": x + w / 2.0, "z1": z + d / 2.0}


class Generator:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.seed = int(cfg["seed"])
        self.rng = random.Random(self.seed)
        self.nodes: List[dict] = []
        self.node_by_id: Dict[str, dict] = {}
        self.edges: List[dict] = []
        self.segments: List[dict] = []
        self.blocks: List[dict] = []
        self.lots: List[dict] = []
        self.buildings: List[dict] = []
        self.facilities: List[dict] = []
        self.parks: List[dict] = []
        self.walls: List[dict] = []
        self.trees: List[dict] = []
        self.lamps: List[dict] = []
        self.pylons: List[dict] = []
        self.signals: List[dict] = []
        self.warnings: List[str] = []
        self.neighbour_nodes = defaultdict(set)
        self.used_sides: Dict[Tuple[int, int, str], List[Tuple[float, float]]] = defaultdict(list)
        self.facility_placed: Dict[str, int] = defaultdict(int)
        self.facility_nodes: Dict[str, str] = {}
        self.road_edges = []
        self.roundabouts = []
        self.counts = defaultdict(int)
        self.max_buildings = 760
        self._seen_lot_keys = set()

    # ------------------------------------------------------------------
    # Network
    # ------------------------------------------------------------------
    def build_network(self):
        cfg = self.cfg
        cols, rows = cfg["grid"]["cols"], cfg["grid"]["rows"]
        spacing = cfg["grid"]["spacing"]
        ox, oz = cfg["grid"]["origin_x"], cfg["grid"]["origin_z"]
        for gz in range(rows):
            for gx in range(cols):
                jx = jz = 0.0
                if 0 < gx < cols - 1 and 0 < gz < rows - 1:
                    jx = self.rng.uniform(-cfg["grid"]["jitter"], cfg["grid"]["jitter"])
                    jz = self.rng.uniform(-cfg["grid"]["jitter"], cfg["grid"]["jitter"])
                x = ox + gx * spacing + jx
                z = oz + gz * spacing + jz
                nid = f"N{gz:02d}{gx:02d}"
                node = {
                    "id": nid, "gx": gx, "gz": gz, "x": round(x, 2), "z": round(z, 2),
                    "lat": round(self._lat(z), 6), "lon": round(self._lon(x), 6),
                    "name": f"{cfg['col_names'][gx]} & {cfg['row_names'][gz]}",
                    "type": "INTERSECTION", "district": self.zone_at(gz, gx),
                    "roundabout": False, "external": False,
                }
                self.nodes.append(node)
                self.node_by_id[nid] = node

        # External airport and nuclear sites, connected with real spur roads.
        externals = [
            ("AP1", 640, -448, "Airport Gate", "airport"),
            ("AP2", 840, -448, "Airport Terminal", "airport"),
            ("NP1", 640, 448, "Nuclear Plant Gate", "nuclear"),
            ("NP2", 840, 448, "Nuclear Plant Entrance", "nuclear"),
        ]
        for nid, x, z, name, zone in externals:
            node = {
                "id": nid, "gx": -1, "gz": -1, "x": x, "z": z,
                "lat": round(self._lat(z), 6), "lon": round(self._lon(x), 6),
                "name": name, "type": "EXTERNAL", "district": zone,
                "roundabout": False, "external": True,
            }
            self.nodes.append(node)
            self.node_by_id[nid] = node

        pairs = []
        for gz in range(rows):
            for gx in range(cols):
                nid = f"N{gz:02d}{gx:02d}"
                if gx + 1 < cols:
                    pairs.append((nid, f"N{gz:02d}{gx + 1:02d}", "EW"))
                if gz + 1 < rows:
                    pairs.append((nid, f"N{gz + 1:02d}{gx:02d}", "NS"))
        pairs += [
            ("N0008", "AP1", "EW"), ("AP1", "AP2", "EW"),
            ("N0808", "NP1", "EW"), ("NP1", "NP2", "EW"),
        ]
        for a, b, axis in pairs:
            na, nb = self.node_by_id[a], self.node_by_id[b]
            if a.startswith("N") and b.startswith("N"):
                r = na["gz"] if axis == "EW" else na["gz"]
                c = na["gx"]
                road_class = cfg["row_classes"][r] if axis == "EW" else cfg["col_classes"][c]
                street = cfg["row_names"][r] if axis == "EW" else cfg["col_names"][c]
            else:
                road_class = "spur"
                street = "Airport Spur" if "AP" in a + b else "Nuclear Plant Road"
            rc = cfg["road_classes"][road_class]
            length = math.hypot(nb["x"] - na["x"], nb["z"] - na["z"])
            edge = {
                "id": f"E_{a}_{b}", "a": a, "b": b, "axis": axis,
                "road_class": road_class, "width": rc["width"],
                "sidewalk": rc["sidewalk"], "median": rc["median"],
                "lanes": rc["lanes"], "speed": rc["speed"],
                "name": street, "length": round(length, 2),
            }
            self.edges.append(edge)
            self.road_edges.append(edge)
            for start, end in ((a, b), (b, a)):
                n1, n2 = self.node_by_id[start], self.node_by_id[end]
                self.segments.append({
                    "segment_id": f"SEG_{start}_{end}",
                    "from_node": start, "to_node": end, "axis": axis,
                    "road_class": road_class, "road_name": street,
                    "name": f"{street} ({start}->{end})",
                    "width": rc["width"], "sidewalk": rc["sidewalk"],
                    "lanes": rc["lanes"],
                    "coordinates": [[n1["lat"], n1["lon"]], [n2["lat"], n2["lon"]]],
                    "length_km": round(self._haversine(n1["lat"], n1["lon"], n2["lat"], n2["lon"]), 4),
                    "free_flow_speed_kmh": rc["speed"],
                })

        self.roundabouts = {f"N{rz:02d}{rx:02d}": r for r in cfg["signals"]["roundabouts"] for rz, rx in [(r["gz"], r["gx"])]}
        for nid, r in self.roundabouts.items():
            if nid in self.node_by_id:
                self.node_by_id[nid]["roundabout"] = True

        # Signals on the major arterial grid, excluding the roundabouts.
        cycle = cfg["signals"]["green_ns"] + cfg["signals"]["green_ew"] + 2 * cfg["signals"]["yellow"]
        speed_ms = cfg["signals"]["green_wave_speed"] / 3.6
        for node in self.nodes:
            if node["external"] or node["roundabout"]:
                continue
            if node["gx"] not in cfg["signals"]["major_cols"] or node["gz"] not in cfg["signals"]["major_rows"]:
                continue
            travel = (node["gx"] * cfg["grid"]["spacing"]) / max(1.0, speed_ms)
            offset = round(travel % cycle, 2)
            self.signals.append({
                "intersection_id": node["id"],
                "name": f"{cfg['col_names'][node['gx']]} & {cfg['row_names'][node['gz']]}",
                "street_ns": cfg["col_names"][node["gx"]],
                "street_ew": cfg["row_names"][node["gz"]],
                "green_ns": cfg["signals"]["green_ns"] + (2 if node["gx"] % 2 else 0),
                "green_ew": cfg["signals"]["green_ew"] + (2 if node["gz"] % 2 else 0),
                "yellow": cfg["signals"]["yellow"],
                "offset": offset,
                "lat": node["lat"], "lon": node["lon"],
                "major": True,
            })

    def _lat(self, z):
        return self.cfg["geo"]["center_lat"] - z / self.cfg["geo"]["scale_z"]

    def _lon(self, x):
        return self.cfg["geo"]["center_lon"] + x / self.cfg["geo"]["scale_x"]

    @staticmethod
    def _haversine(lat1, lon1, lat2, lon2):
        r = 6371.0
        p1, p2 = math.radians(lat1), math.radians(lat2)
        dp, dl = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
        a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
        return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))

    def zone_at(self, r, c):
        matrix = self.cfg["zones"]["matrix"]
        return matrix[max(0, min(len(matrix) - 1, r))][max(0, min(len(matrix[0]) - 1, c))]

    # ------------------------------------------------------------------
    # Blocks
    # ------------------------------------------------------------------
    def build_blocks(self):
        cfg = self.cfg
        rows, cols = len(cfg["row_classes"]) - 1, len(cfg["col_classes"]) - 1
        for r in range(rows):
            for c in range(cols):
                n00 = self.node_by_id[f"N{r:02d}{c:02d}"]
                n01 = self.node_by_id[f"N{r:02d}{c + 1:02d}"]
                n10 = self.node_by_id[f"N{r + 1:02d}{c:02d}"]
                n11 = self.node_by_id[f"N{r + 1:02d}{c + 1:02d}"]
                left = (n00["x"] + n10["x"]) / 2
                right = (n01["x"] + n11["x"]) / 2
                north = (n00["z"] + n01["z"]) / 2
                south = (n10["z"] + n11["z"]) / 2
                lc = cfg["road_classes"][cfg["col_classes"][c]]
                rc = cfg["road_classes"][cfg["col_classes"][c + 1]]
                tc = cfg["road_classes"][cfg["row_classes"][r]]
                bc = cfg["road_classes"][cfg["row_classes"][r + 1]]
                x0 = left + lc["width"] / 2 + lc["sidewalk"] + cfg["rules"]["setback_min"] + CURVE_MARGIN
                x1 = right - rc["width"] / 2 - rc["sidewalk"] - cfg["rules"]["setback_min"] - CURVE_MARGIN
                z0 = north + tc["width"] / 2 + tc["sidewalk"] + cfg["rules"]["setback_min"] + CURVE_MARGIN
                z1 = south - bc["width"] / 2 - bc["sidewalk"] - cfg["rules"]["setback_min"] - CURVE_MARGIN
                zone = self.zone_at(r, c)
                wall_margin = 0.0
                if zone == "compounds":
                    wall_margin = cfg["rules"]["compound_internal_street"] + 1.2
                x0 += wall_margin
                x1 -= wall_margin
                z0 += wall_margin
                z1 -= wall_margin
                block = {
                    "id": f"B_{r}_{c}", "r": r, "c": c, "zone": zone,
                    "x0": round(x0, 2), "z0": round(z0, 2),
                    "x1": round(x1, 2), "z1": round(z1, 2),
                    "left_class": cfg["col_classes"][c],
                    "right_class": cfg["col_classes"][c + 1],
                    "top_class": cfg["row_classes"][r],
                    "bottom_class": cfg["row_classes"][r + 1],
                }
                self.blocks.append(block)

    def side_info(self, block, side):
        if side == "N":
            return {"start": block["x0"], "end": block["x1"], "bound": block["z0"], "axis": "x", "inward": 1, "rot": 180}
        if side == "S":
            return {"start": block["x0"], "end": block["x1"], "bound": block["z1"], "axis": "x", "inward": -1, "rot": 0}
        if side == "W":
            return {"start": block["z0"], "end": block["z1"], "bound": block["x0"], "axis": "z", "inward": 1, "rot": -90}
        return {"start": block["z0"], "end": block["z1"], "bound": block["x1"], "axis": "z", "inward": -1, "rot": 90}

    def lot_rect(self, block, side, a, width, depth):
        s = self.side_info(block, side)
        if side == "N":
            return {"x0": a, "x1": a + width, "z0": s["bound"], "z1": s["bound"] + depth}
        if side == "S":
            return {"x0": a, "x1": a + width, "z0": s["bound"] - depth, "z1": s["bound"]}
        if side == "W":
            return {"x0": s["bound"], "x1": s["bound"] + depth, "z0": a, "z1": a + width}
        return {"x0": s["bound"] - depth, "x1": s["bound"], "z0": a, "z1": a + width}

    def lot_inside_block(self, block, rect):
        return (rect["x0"] >= block["x0"] - 0.2 and rect["x1"] <= block["x1"] + 0.2 and
                rect["z0"] >= block["z0"] - 0.2 and rect["z1"] <= block["z1"] + 0.2)

    def road_conflict(self, rect, margin=0.35):
        for edge in self.road_edges:
            a, b = self.node_by_id[edge["a"]], self.node_by_id[edge["b"]]
            half = edge["width"] / 2 + edge["sidewalk"] + margin + CURVE_MARGIN
            expanded = {"x0": rect["x0"] - half, "z0": rect["z0"] - half,
                        "x1": rect["x1"] + half, "z1": rect["z1"] + half}
            if seg_rect_intersects(a["x"], a["z"], b["x"], b["z"], expanded):
                return edge["name"]
        for rb in self.roundabouts.values():
            node = self.node_by_id[f"N{rb['gz']:02d}{rb['gx']:02d}"]
            if rect_circle_hit(rect, node["x"], node["z"], rb["radius"] + 5.5 + margin + CURVE_MARGIN):
                return "roundabout"
        return None

    def find_lot(self, block, side, width, depth, prefer="center"):
        s = self.side_info(block, side)
        span = s["end"] - s["start"]
        if width > span:
            return None
        candidates = []
        if prefer == "center":
            candidates.append(s["start"] + (span - width) / 2)
        elif prefer == "end":
            candidates.append(s["end"] - width)
        else:
            candidates.append(s["start"])
        step = 0.8
        cursor = s["start"]
        while cursor + width <= s["end"] + 0.01:
            candidates.append(cursor)
            cursor += step
        for a in candidates:
            a = round(max(s["start"], min(a, s["end"] - width)), 2)
            rect = self.lot_rect(block, side, a, width, depth)
            if not self.lot_inside_block(block, rect):
                continue
            if any(rects_overlap(rect, lot, 0.4) for lot in self.lots):
                continue
            if self.road_conflict(rect):
                continue
            return a, rect
        return None

    def add_lot(self, block, side, a, width, depth, data):
        rect = data["lot"]
        self.used_sides[(block["r"], block["c"], side)].append((a, a + width))
        self.lots.append(rect)
        data["side"] = side
        data["block"] = block["id"]
        data["zone"] = block["zone"]
        data["district"] = DISTRICT_NAMES.get(block["zone"], (block["zone"], block["zone"]))[0]
        data["street"] = self.street_for_side(block, side)
        if data.get("kind") == "park":
            self.parks.append(data)
        else:
            self.buildings.append(data)
            if data.get("kind") == "facility":
                self.facilities.append(data)
        return data

    def street_for_side(self, block, side):
        cfg = self.cfg
        if side == "N":
            return cfg["row_names"][block["r"]]
        if side == "S":
            return cfg["row_names"][block["r"] + 1]
        if side == "W":
            return cfg["col_names"][block["c"]]
        return cfg["col_names"][block["c"] + 1]

    def side_is_arterial(self, block, side):
        if side in ("N", "S"):
            cls = block["top_class"] if side == "N" else block["bottom_class"]
        else:
            cls = block["left_class"] if side == "W" else block["right_class"]
        return cls == "arterial"

    # ------------------------------------------------------------------
    # Buildings
    # ------------------------------------------------------------------
    def make_regular(self, block, side, a, width, depth, gap):
        profile = self.cfg["zones"]["profiles"][block["zone"]]
        kind_roll = self.rng.random()
        if block["zone"] in ("industrial", "utilities", "power", "water"):
            kind = "industrial"
        elif block["zone"] in ("services", "education"):
            kind = "facility" if "facility" in profile["kind_mix"] and kind_roll < 0.42 else "office"
        elif kind_roll < profile.get("residential_ratio", 0.8):
            kind = "residential"
        elif block["zone"] == "commercial":
            kind = "commercial" if kind_roll < 0.82 else "office"
        else:
            kind = "commercial"
        if kind == "facility":
            # Small infill service buildings keep their own distinctive shell.
            choices = ["clinic", "bank", "post_office", "supermarket", "restaurant", "pharmacy"]
            facility = self.rng.choice(choices)
            return self._place_facility(block, side, a, width, depth, facility, None)

        floors = self.rng.randint(profile["floors"][0], profile["floors"][1])
        if kind == "residential":
            floors = max(self.cfg["rules"]["floors_min"], min(self.cfg["rules"]["floors_max"], floors))
        elif kind in ("industrial",):
            floors = self.rng.randint(1, 3)
        arch = self.rng.choice(profile["arches"])
        if kind == "industrial":
            arch = self.rng.choice(["factory", "warehouse", "sawtooth"])
        color = self.rng.choice(profile["palette"])
        roof = self.rng.choice(profile["roof_palette"])
        return self._commit_regular(block, side, a, width, depth, gap, kind, floors, arch, color, roof, None)

    def _build_lot_parts(self, block, side, lot, building_depth, parking_depth, front_setback):
        s = self.side_info(block, side)
        b_w = max(4.0, (lot["x1"] - lot["x0"]) if s["axis"] == "x" else (lot["z1"] - lot["z0"]))
        b_w = max(4.0, b_w - 0.7)
        if side == "N":
            building = {"x0": lot["x0"] + 0.35, "x1": lot["x1"] - 0.35,
                        "z0": lot["z0"] + front_setback, "z1": lot["z1"] - parking_depth - 0.3}
            parking = {"x0": lot["x0"] + 0.25, "x1": lot["x1"] - 0.25,
                       "z0": lot["z1"] - parking_depth, "z1": lot["z1"]}
        elif side == "S":
            building = {"x0": lot["x0"] + 0.35, "x1": lot["x1"] - 0.35,
                        "z0": lot["z0"] + parking_depth + 0.3, "z1": lot["z1"] - front_setback}
            parking = {"x0": lot["x0"] + 0.25, "x1": lot["x1"] - 0.25,
                       "z0": lot["z0"], "z1": lot["z0"] + parking_depth}
        elif side == "W":
            building = {"x0": lot["x0"] + front_setback, "x1": lot["x1"] - parking_depth - 0.3,
                        "z0": lot["z0"] + 0.35, "z1": lot["z1"] - 0.35}
            parking = {"x0": lot["x1"] - parking_depth, "x1": lot["x1"],
                       "z0": lot["z0"] + 0.25, "z1": lot["z1"] - 0.25}
        else:
            building = {"x0": lot["x0"] + parking_depth + 0.3, "x1": lot["x1"] - front_setback,
                        "z0": lot["z0"] + 0.35, "z1": lot["z1"] - 0.35}
            parking = {"x0": lot["x0"], "x1": lot["x0"] + parking_depth,
                       "z0": lot["z0"] + 0.25, "z1": lot["z1"] - 0.25}
        # Guard against degenerate geometry on very narrow frontages.
        if building["x1"] <= building["x0"] + 3 or building["z1"] <= building["z0"] + 3:
            building = dict(lot)
        return building, parking

    def _commit_regular(self, block, side, a, width, depth, gap, kind, floors, arch, color, roof, facility):
        cfg = self.cfg
        rules = cfg["rules"]
        parking_depth = min(rules["parking_surface_depth"], max(6.0, depth * 0.38))
        total_depth = depth + (0.0 if kind == "park" else parking_depth + 0.4)
        lot = self.lot_rect(block, side, a, width, total_depth)
        building, parking = self._build_lot_parts(block, side, lot, depth, parking_depth, self.rng.uniform(0.25, 0.7))
        if any(rects_overlap(lot, other, 0.35) for other in self.lots):
            return None
        if self.road_conflict(lot):
            return None
        if not self.lot_inside_block(block, lot):
            return None
        population = floors * rules["residents_per_floor"] if kind == "residential" else 0
        cars = math.ceil(population / rules["residents_per_car"]) if population else 0
        if kind == "residential" and population <= 0:
            return None
        parking_width = (parking["x1"] - parking["x0"]) if side in ("N", "S") else (parking["z1"] - parking["z0"])
        parking_depth_real = (parking["z1"] - parking["z0"]) if side in ("N", "S") else (parking["x1"] - parking["x0"])
        per_row = max(1, int(parking_width // rules["parking_slot_width"]))
        rows = max(1, int(parking_depth_real // rules["parking_slot_depth"]))
        capacity = min(rules["max_surface_slots"], per_row * rows)
        if cars == 0 and kind in ("commercial", "office", "industrial"):
            cars = max(2, int((building["x1"] - building["x0"]) * (building["z1"] - building["z0"]) / 170))
        levels = max(1, math.ceil(cars / max(1, capacity))) if cars else 1
        height = floors * (3.15 if kind == "residential" else 3.7) + 1.5
        if kind == "industrial":
            height = floors * 5.2 + 2.5
        bid = f"B{len(self.buildings):04d}"
        door = self._door_for(block, side, lot)
        data = {
            "id": bid, "kind": kind, "facility": facility, "arch": arch,
            "x": round((building["x0"] + building["x1"]) / 2, 2),
            "z": round((building["z0"] + building["z1"]) / 2, 2),
            "w": round(building["x1"] - building["x0"], 2),
            "d": round(building["z1"] - building["z0"], 2),
            "rotation": self.side_info(block, side)["rot"],
            "floors": floors, "height": round(height, 2),
            "population": population, "cars": cars,
            "color": color, "roofColor": roof,
            "building": building, "lot": lot, "parking": parking,
            "parking": {
                **parking, "slots": cars,
                "visible_slots": min(cars, capacity), "levels": levels,
                "capacity_per_level": capacity,
                "rotation": self.side_info(block, side)["rot"],
            },
            "door": door,
            "name": self._building_name(block, side, kind, arch, bid),
        }
        if kind == "residential":
            self.counts["residential_buildings"] += 1
            self.counts["population"] += population
            self.counts["registered_cars"] += cars
            self.counts["parking_slots"] += cars
        elif kind in ("commercial", "office", "industrial"):
            self.counts["non_residential"] += 1
        return self.add_lot(block, side, a, width, total_depth, data) if (self.counts["buildings_total"] < self.max_buildings) else None

    def _place_facility(self, block, side, width, depth, facility, explicit):
        cfg = self.cfg
        fw, fd = FACILITY_SIZES.get(facility, (width, 26))
        width = max(12, min(width, fw))
        depth = max(14, fd)
        if facility in ("park", "playground"):
            depth = max(depth, 24)
        floors = FACILITY_FLOORS.get(facility, 3) if facility not in ("park", "playground") else 0
        parking_depth = 0 if facility in ("park", "playground") else min(cfg["rules"]["parking_surface_depth"] + 1.0, max(6.0, depth * 0.28))
        total_depth = depth + parking_depth + 0.4
        found = self.find_lot(block, side, width, total_depth, prefer="center" if explicit else "start")
        if not found:
            return None
        a, lot = found
        building, parking = self._build_lot_parts(block, side, lot, depth, parking_depth, 1.0 if facility not in ("park", "playground") else 0.0)
        if facility in ("park", "playground"):
            building = None
            parking = None
        area = max(1.0, width * depth)
        slots = 0 if not parking else max(4, int(area / 62))
        if facility in ("mall", "hospital", "university", "airport", "nuclear", "metro_station", "bus_station", "governorate"):
            slots = max(slots, int(area / 38))
        capacity = 0
        levels = 1
        visible = 0
        if parking:
            pw = (parking["x1"] - parking["x0"]) if side in ("N", "S") else (parking["z1"] - parking["z0"])
            pd = (parking["z1"] - parking["z0"]) if side in ("N", "S") else (parking["x1"] - parking["x0"])
            capacity = max(1, int(pw // cfg["rules"]["parking_slot_width"]) * max(1, int(pd // cfg["rules"]["parking_slot_depth"])))
            capacity = min(cfg["rules"]["max_surface_slots"], capacity)
            levels = max(1, math.ceil(slots / max(1, capacity)))
            visible = min(slots, capacity)
        height = 0 if facility in ("park", "playground") else floors * (4.0 if facility not in ("mosque", "hospital") else 5.0) + 5
        if facility == "mosque":
            height = max(22, floors * 5 + 14)
        elif facility == "hospital":
            height = max(30, floors * 4 + 4)
        elif facility in ("factory", "warehouse"):
            height = max(8, floors * 5 + 3)
        bid = f"F{len(self.facilities):04d}"
        name_map = {
            "police_hq": "New Mansoura Police HQ", "police_substation": "District Police Station",
            "mosque": "District Mosque", "contracting": "Delta Contracting Company",
            "electricity_company": "Delta Electricity Company", "governorate": "New Mansoura Governorate",
            "hospital": "General Hospital", "clinic": "Neighborhood Clinic", "nursery": "Little Nile Nursery",
            "primary_school": "El-Nasr Primary School", "prep_school": "El-Nasr Preparatory School",
            "secondary_school": "New Mansoura Secondary School", "university": "New Mansoura University",
            "fire_station": "Civil Protection Fire Station", "post_office": "Egypt Post Office",
            "bank": "Nile Bank", "gas_station": "Wataniya Gas Station", "mall": "Nile Mall",
            "supermarket": "Family Supermarket", "restaurant": "Nile View Restaurant",
            "metro_station": "Republic Metro Hub", "bus_station": "Tahrir Bus Terminal",
            "factory": "Delta Factory", "warehouse": "Logistics Warehouse",
            "water_treatment": "Water Treatment Plant", "park": "Neighborhood Park",
            "playground": "Children Playground",
        }
        data = {
            "id": bid, "kind": "park" if facility in ("park", "playground") else "facility",
            "facility": facility, "arch": facility,
            "x": round((building["x0"] + building["x1"]) / 2, 2) if building else round((lot["x0"] + lot["x1"]) / 2, 2),
            "z": round((building["z0"] + building["z1"]) / 2, 2) if building else round((lot["z0"] + lot["z1"]) / 2, 2),
            "w": round(building["x1"] - building["x0"], 2) if building else round(lot["x1"] - lot["x0"], 2),
            "d": round(building["z1"] - building["z0"], 2) if building else round(lot["z1"] - lot["z0"], 2),
            "rotation": self.side_info(block, side)["rot"],
            "floors": floors, "height": round(height, 2),
            "population": 0, "cars": 0,
            "color": self._facility_color(facility), "roofColor": "#475569",
            "building": building, "lot": lot, "parking": {
                **(parking or lot), "slots": slots, "visible_slots": visible,
                "levels": levels, "capacity_per_level": capacity,
                "rotation": self.side_info(block, side)["rot"],
            } if parking else None,
            "door": self._door_for(block, side, lot),
            "name": (explicit or {}).get("name") or name_map.get(facility, facility.replace("_", " ").title()),
            "sign": FACILITY_LABELS.get(facility, facility.upper()),
        }
        if facility in ("park", "playground"):
            data["parking"] = None
            self.counts["parks"] += 1
        else:
            self.counts["facilities"] += 1
        self.counts["facilities_" + facility] += 1
        self.facility_placed[facility] += 1
        node = self.nearest_node((lot["x0"] + lot["x1"]) / 2, (lot["z0"] + lot["z1"]) / 2)
        self.facility_nodes.setdefault(facility, node["id"])
        return self.add_lot(block, side, a, width, total_depth, data)

    def _door_for(self, block, side, lot):
        s = self.side_info(block, side)
        if side == "N":
            return {"x": round((lot["x0"] + lot["x1"]) / 2, 2), "z": round(lot["z0"], 2), "rotation": 180}
        if side == "S":
            return {"x": round((lot["x0"] + lot["x1"]) / 2, 2), "z": round(lot["z1"], 2), "rotation": 0}
        if side == "W":
            return {"x": round(lot["x0"], 2), "z": round((lot["z0"] + lot["z1"]) / 2, 2), "rotation": -90}
        return {"x": round(lot["x1"], 2), "z": round((lot["z0"] + lot["z1"]) / 2, 2), "rotation": 90}

    def _facility_color(self, facility):
        return {
            "police_hq": "#dbe7f3", "police_substation": "#e2e8f0",
            "mosque": "#f5ead6", "contracting": "#d8c7a8",
            "electricity_company": "#cbd5e1", "governorate": "#efe2ca",
            "hospital": "#eef5f8", "clinic": "#e7f1f5",
            "nursery": "#f8e6c8", "primary_school": "#e9ddc6",
            "prep_school": "#e4d7c0", "secondary_school": "#ded1b9",
            "university": "#e7e0cf", "fire_station": "#e6d8cf",
            "post_office": "#e0e8ef", "bank": "#d9e3ec",
            "gas_station": "#e9e3d2", "mall": "#d8dce8",
            "supermarket": "#e8ddc7", "restaurant": "#f0ddc4",
            "metro_station": "#cfdae6", "bus_station": "#d5dfe8",
            "factory": "#b9c2c9", "warehouse": "#c3ccd2",
            "water_treatment": "#c7d8de", "park": "#4f8a4f",
        }.get(facility, "#e3d7c2")

    def _building_name(self, block, side, kind, arch, bid):
        street = self.street_for_side(block, side)
        if kind == "residential":
            return f"{street} Residence {bid[-3:]}"
        if kind == "commercial":
            return f"{street} Commercial Center"
        if kind == "office":
            return f"{street} Office Tower"
        if kind == "industrial":
            return f"{street} Industrial Unit"
        return f"{street} Building"

    def nearest_node(self, x, z):
        best = None
        bestd = 1e18
        for node in self.nodes:
            if node["external"]:
                continue
            d = (node["x"] - x) ** 2 + (node["z"] - z) ** 2
            if d < bestd:
                bestd, best = d, node
        return best

    # ------------------------------------------------------------------
    # Placement passes
    # ------------------------------------------------------------------
    def place_explicit_landmarks(self):
        for lm in self.cfg["landmarks"]:
            r, c = lm["block"]
            block = next((b for b in self.blocks if b["r"] == r and b["c"] == c), None)
            if not block:
                self.warnings.append(f"Landmark {lm.get('name')} references missing block {r},{c}")
                continue
            got = None
            for side in [lm["side"]] + [s for s in ("N", "S", "W", "E") if s != lm["side"]]:
                got = self._place_facility(block, side, lm.get("width", 24), lm.get("depth", 26), lm["facility"], lm)
                if got:
                    if side != lm["side"]:
                        self.warnings.append(f"Landmark {lm.get('name')} moved from {lm['side']} to {side} to avoid overlap")
                    break
            if not got:
                self.warnings.append(f"Could not place landmark {lm.get('name')} in block {r},{c}")

    def place_auto_facilities(self):
        for req in self.cfg["auto_facilities"]:
            for _ in range(req["count"]):
                candidates = []
                for block in self.blocks:
                    for side in ("N", "S", "W", "E"):
                        if block["zone"] not in req["zones"]:
                            continue
                        if req.get("require_arterial") and not self.side_is_arterial(block, side):
                            continue
                        s = self.side_info(block, side)
                        if s["end"] - s["start"] < req["width"] + 2:
                            continue
                        mx = (block["x0"] + block["x1"]) / 2
                        mz = (block["z0"] + block["z1"]) / 2
                        spread = min([math.hypot(mx - b["x"], mz - b["z"]) for b in self.facilities if b.get("facility") == req["facility"]] or [9999])
                        candidates.append((spread + self.rng.uniform(0, 90), block, side))
                self.rng.shuffle(candidates)
                candidates.sort(key=lambda c: -c[0])
                placed = False
                for _, block, side in candidates:
                    obj = self._place_facility(block, side, req["width"], req["depth"], req["facility"], None)
                    if obj:
                        placed = True
                        break
                if not placed:
                    # Relax the zone preference: public facilities may spill into a neighbour district.
                    for block in self.blocks:
                        for side in ("N", "S", "W", "E"):
                            if req.get("require_arterial") and not self.side_is_arterial(block, side):
                                continue
                            obj = self._place_facility(block, side, max(14, req["width"] - 4), req["depth"], req["facility"], None)
                            if obj:
                                placed = True
                                break
                        if placed:
                            break
                if not placed:
                    self.warnings.append(f"Auto facility {req['facility']} could not be placed (all matching frontages full)")

    def fill_regular_buildings(self):
        for block in self.blocks:
            profile = self.cfg["zones"]["profiles"][block["zone"]]
            for side in ("N", "S", "W", "E"):
                s = self.side_info(block, side)
                cursor = s["start"]
                guard = 0
                while cursor < s["end"] - 8 and guard < 80:
                    guard += 1
                    remaining = s["end"] - cursor
                    if remaining < 10:
                        break
                    desired = self.rng.uniform(profile["width"][0], profile["width"][1])
                    width = min(desired, remaining - 0.2)
                    if width < 9:
                        break
                    gap = self.rng.uniform(self.cfg["rules"]["gap_min"], self.cfg["rules"]["gap_max"])
                    depth = self.rng.uniform(profile["depth"][0], profile["depth"][1])
                    placed = None
                    # Try a couple of nearby slots before moving on.
                    for shift in (0, 1.2, 2.6, 4.2):
                        a = round(cursor + shift, 2)
                        if a + width > s["end"]:
                            continue
                        if any(rects_overlap(self.lot_rect(block, side, a, width, depth + 10.4), lot, 0.35) for lot in self.lots):
                            continue
                        placed = self.make_regular(block, side, a, width, depth, gap)
                        if placed:
                            break
                    if placed:
                        cursor = placed["lot"]["x1"] if side in ("N", "S") else placed["lot"]["z1"]
                        cursor += gap
                    else:
                        cursor += 2.6
            # End side loop

    # ------------------------------------------------------------------
    # Compound walls, pylons, environment props
    # ------------------------------------------------------------------
    def build_walls(self):
        cfg = self.cfg
        for block in self.blocks:
            if block["zone"] != "compounds":
                continue
            wall = cfg["rules"]["compound_wall_height"]
            inset = 0.45
            x0, x1 = block["x0"] - 0.8, block["x1"] + 0.8
            z0, z1 = block["z0"] - 0.8, block["z1"] + 0.8
            sides = [
                ("N", x0, z0, x1, z0), ("S", x0, z1, x1, z1),
                ("W", x0, z0, x0, z1), ("E", x1, z0, x1, z1),
            ]
            for side, ax, az, bx, bz in sides:
                length = math.hypot(bx - ax, bz - az)
                if length < 16:
                    continue
                gate = 4.5
                mid = 0.5
                half = gate / 2
                if side in ("N", "S"):
                    cx = (ax + bx) / 2
                    segs = [(ax, az, cx - half, bz), (cx + half, az, bx, bz)]
                    gate_pos = (cx, az)
                else:
                    cz = (az + bz) / 2
                    segs = [(ax, az, bx, cz - half), (ax, cz + half, bx, bz)]
                    gate_pos = (ax, cz)
                for sx0, sz0, sx1, sz1 in segs:
                    length_seg = math.hypot(sx1 - sx0, sz1 - sz0)
                    if length_seg < 1:
                        continue
                    self.walls.append({
                        "x": round((sx0 + sx1) / 2, 2), "z": round((sz0 + sz1) / 2, 2),
                        "w": round(length_seg, 2), "d": 0.55, "h": wall,
                        "rotation": 90 if side in ("W", "E") else 0,
                    })
                self.walls.append({
                    "type": "gate", "x": round(gate_pos[0], 2), "z": round(gate_pos[1], 2),
                    "rotation": 90 if side in ("W", "E") else 0,
                })

    def build_pylons(self):
        # A utility corridor east of the city: towers stay far from every asphalt lane.
        x = 548
        zs = [-300, -190, -80, 30, 140, 250, 360, 470]
        for i, z in enumerate(zs):
            self.pylons.append({"x": x + (12 if i % 2 else 0), "z": z, "h": 42, "rotation": 0})
        self.pylons.append({"x": 500, "z": 470, "h": 38, "rotation": 0})
        self.pylons.append({"x": 650, "z": 545, "h": 38, "rotation": 0})

    def build_environment(self):
        cfg = self.cfg
        rng = self.rng
        # Lamps follow both sidewalks and the median of major boulevards.
        for edge in self.edges:
            a, b = self.node_by_id[edge["a"]], self.node_by_id[edge["b"]]
            length = edge["length"]
            dx, dz = b["x"] - a["x"], b["z"] - a["z"]
            ux, uz = dx / max(1e-6, length), dz / max(1e-6, length)
            side_off = edge["width"] / 2 + edge["sidewalk"] * 0.55
            count = max(2, int(length // cfg["environment"]["lamp_spacing"]))
            for i in range(1, count):
                t = i / count
                cx, cz = a["x"] + dx * t, a["z"] + dz * t
                if any(math.hypot(cx - n["x"], cz - n["z"]) < max(17, edge["width"] + edge["sidewalk"]) for n in self.nodes):
                    continue
                for side in (-1, 1):
                    x = cx - uz * side_off * side
                    z = cz + ux * side_off * side
                    if self._point_in_lot(x, z):
                        continue
                    kind = "highway" if edge["road_class"] == "arterial" and (i % 3 == 0) else ("single" if edge["road_class"] != "secondary" else "dual")
                    self.lamps.append({"x": round(x, 2), "z": round(z, 2), "type": kind, "road": edge["name"]})
            if edge["median"] > 0:
                mcount = max(1, int(length // cfg["environment"]["median_lamp_spacing"]))
                for i in range(1, mcount):
                    t = i / mcount
                    cx, cz = a["x"] + dx * t, a["z"] + dz * t
                    if any(math.hypot(cx - n["x"], cz - n["z"]) < max(18, edge["width"] + edge["sidewalk"]) for n in self.nodes):
                        continue
                    self.lamps.append({"x": round(cx, 2), "z": round(cz, 2), "type": "median", "road": edge["name"]})
            # Trees alternate sides on the outer sidewalk strip.
            tcount = max(1, int(length // cfg["environment"]["tree_spacing"]))
            for i in range(1, tcount):
                t = i / tcount
                if i % 3 == 0:
                    continue
                cx, cz = a["x"] + dx * t, a["z"] + dz * t
                if any(math.hypot(cx - n["x"], cz - n["z"]) < 19 for n in self.nodes):
                    continue
                side = 1 if i % 2 else -1
                off = edge["width"] / 2 + edge["sidewalk"] * 0.82
                x = cx - uz * off * side
                z = cz + ux * off * side
                if self._point_in_lot(x, z):
                    continue
                self.trees.append({
                    "x": round(x, 2), "z": round(z, 2),
                    "type": "palm" if rng.random() < 0.24 else ("conifer" if rng.random() < 0.22 else "round"),
                    "scale": round(rng.uniform(0.75, 1.2), 2),
                })
        # Trees inside parks and villa gardens.
        for park in self.parks:
            lot = park["lot"]
            count = max(4, int((lot["x1"] - lot["x0"]) * (lot["z1"] - lot["z0"]) / 120))
            for _ in range(count):
                x = rng.uniform(lot["x0"] + 2, lot["x1"] - 2)
                z = rng.uniform(lot["z0"] + 2, lot["z1"] - 2)
                self.trees.append({"x": round(x, 2), "z": round(z, 2), "type": "palm" if rng.random() < 0.35 else "round", "scale": round(rng.uniform(0.8, 1.25), 2)})
        for b in self.buildings:
            if b["kind"] == "residential" and b["zone"] in ("villas", "compounds") and rng.random() < 0.45:
                lot = b["lot"]
                for _ in range(2):
                    x = rng.uniform(lot["x0"] + 1.2, lot["x1"] - 1.2)
                    z = rng.uniform(lot["z0"] + 1.2, lot["z1"] - 1.2)
                    if b.get("building") and x > b["building"]["x0"] and x < b["building"]["x1"] and z > b["building"]["z0"] and z < b["building"]["z1"]:
                        continue
                    self.trees.append({"x": round(x, 2), "z": round(z, 2), "type": "palm" if rng.random() < 0.45 else "round", "scale": round(rng.uniform(0.7, 1.05), 2)})
        # Nile palm line (visual landmark on the western edge).
        nile_x = cfg["environment"]["nile_x"]
        for z in range(-820, 820, 34):
            for side in (-1, 1):
                x = nile_x + side * (cfg["environment"]["nile_width"] / 2 + 8)
                self.trees.append({"x": round(x + rng.uniform(-2, 2), 2), "z": z, "type": "palm", "scale": round(rng.uniform(0.9, 1.35), 2)})

    def _point_in_lot(self, x, z):
        for lot in self.lots:
            if lot["x0"] - 0.5 <= x <= lot["x1"] + 0.5 and lot["z0"] - 0.5 <= z <= lot["z1"] + 0.5:
                return True
        return False

    # ------------------------------------------------------------------
    # Districts, POIs, validation, stats
    # ------------------------------------------------------------------
    def build_districts(self):
        points = {
            "city_center": ("Downtown New Mansoura", "وسط مدينة المنصورة الجديدة", 0, 0),
            "dense_north": ("El-Nasr Residential", "حي النصر السكني", -112, -224),
            "compounds": ("Al-Andalus Compound", "كمبوند الأندلس", -280, -280),
            "villas_north": ("Al-Yasmin Villas", "حي الياسمين للفيلات", -392, -336),
            "villas_south": ("Nile Villas", "فيلات النيل", -280, 224),
            "services_north": ("North Services", "خدمات الشمال", 168, -336),
            "industrial": ("East Industrial Zone", "المنطقة الصناعية", 280, -224),
            "commercial": ("Tahrir Commercial", "المنطقة التجارية", 168, -56),
            "education": ("University District", "الحي الجامعي", 168, 224),
            "utilities": ("Utility Corridor", "ممر المرافق", 392, -168),
            "government": ("Government Services", "الخدمات الحكومية", 280, 0),
            "power": ("Power District", "منطقة الطاقة", 392, 112),
            "water": ("Water Treatment District", "منطقة محطة المياه", 336, 336),
            "dense_south": ("El-Salam Residential", "حي السلام السكني", -56, 224),
            "airport": ("New Mansoura Airport", "مطار المنصورة الجديدة", 980, -560),
            "nuclear": ("Nuclear Plant Reserve", "محمية المحطة النووية", 940, 620),
        }
        self.districts = [
            {"id": k, "name": v[0], "name_ar": v[1], "x": v[2], "z": v[3],
             "type": "external" if k in ("airport", "nuclear") else "district"}
            for k, v in points.items()
        ]

    def build_pois(self):
        poi = defaultdict(set)
        for block in self.blocks:
            if block["zone"] in RESIDENTIAL_ZONES:
                for r, c in ((block["r"], block["c"]), (block["r"], block["c"] + 1),
                             (block["r"] + 1, block["c"]), (block["r"] + 1, block["c"] + 1)):
                    poi["home"].add(f"N{r:02d}{c:02d}")
            if block["zone"] in WORK_ZONES:
                for r, c in ((block["r"], block["c"]), (block["r"], block["c"] + 1),
                             (block["r"] + 1, block["c"]), (block["r"] + 1, block["c"] + 1)):
                    poi["work"].add(f"N{r:02d}{c:02d}")
        for b in self.facilities:
            node = self.facility_nodes.get(b["facility"])
            if not node:
                continue
            if b["facility"] in ("nursery", "primary_school", "prep_school", "secondary_school"):
                poi["school"].add(node)
            elif b["facility"] == "university":
                poi["university"].add(node)
            elif b["facility"] in ("hospital", "clinic"):
                poi["hospital"].add(node)
            elif b["facility"] in ("mall", "supermarket"):
                poi["mall"].add(node)
            elif b["facility"] in ("metro_station", "bus_station"):
                poi["transit"].add(node)
            elif b["facility"] in ("police_hq", "police_substation"):
                poi["police"].add(node)
            elif b["facility"] == "fire_station":
                poi["fire"].add(node)
            elif b["facility"] in ("factory", "warehouse"):
                poi["industrial"].add(node)
        poi["airport"].add("AP2")
        poi["nuclear"].add("NP2")
        for key in ("home", "work", "school", "university", "hospital", "mall", "transit", "police", "fire", "industrial"):
            if not poi[key]:
                poi[key].add("N0404")
        self.poi = {k: sorted(v) for k, v in poi.items()}

    def validate(self):
        warnings = []
        # Road corridor checks for every lot (buildings, parking, parks and compounds).
        for lot in self.lots:
            road = self.road_conflict(lot, margin=0.15)
            if road:
                warnings.append(f"Lot overlaps road corridor: {road} at {center_of(lot)}")
        # Pairwise lot overlaps.
        for i in range(len(self.lots)):
            for j in range(i + 1, len(self.lots)):
                if rects_overlap(self.lots[i], self.lots[j], 0.05):
                    warnings.append(f"Overlapping lots at {center_of(self.lots[i])} and {center_of(self.lots[j])}")
                    break
        # Buildings must sit fully inside their lot and touch a street (directly or via compound gate).
        for b in self.buildings:
            br = b["building"]
            if br and not (br["x0"] >= b["lot"]["x0"] - 0.1 and br["x1"] <= b["lot"]["x1"] + 0.1 and
                           br["z0"] >= b["lot"]["z0"] - 0.1 and br["z1"] <= b["lot"]["z1"] + 0.1):
                warnings.append(f"Building {b['id']} is outside its lot")
            access = self._distance_to_road(b["door"]["x"], b["door"]["z"])
            threshold = self.cfg["rules"]["setback_max"] + 2.0
            if b.get("zone") == "compounds":
                threshold += self.cfg["rules"]["compound_internal_street"] + 2.5
            if access > threshold:
                warnings.append(f"Building {b['id']} has no street access (distance {access:.1f})")
        # Props must stay on sidewalks/parks, never on asphalt or inside plots.
        for lamp in self.lamps:
            d = self._distance_to_road(lamp["x"], lamp["z"])
            if d < 0:
                continue
            if self._point_in_lot(lamp["x"], lamp["z"]):
                warnings.append(f"Lamp inside plot at {lamp['x']},{lamp['z']}")
        for tree in self.trees:
            if self._point_in_lot(tree["x"], tree["z"]):
                # Trees inside parks/gardens are intentional; only warn if they are on asphalt.
                d = self._distance_to_road(tree["x"], tree["z"])
                if d < 0:
                    warnings.append(f"Tree on asphalt at {tree['x']},{tree['z']}")
        if len(warnings) > 60:
            warnings = warnings[:60] + [f"... {len(warnings) - 60} more validation warnings"]
        self.validation = {
            "warnings": warnings,
            "warning_count": len(warnings),
            "checks": {
                "lots_checked": len(self.lots), "buildings_checked": len(self.buildings),
                "roads_checked": len(self.edges), "props_checked": len(self.lamps) + len(self.trees),
            },
        }

    def _distance_to_road(self, x, z):
        best = 1e18
        for edge in self.road_edges:
            a, b = self.node_by_id[edge["a"]], self.node_by_id[edge["b"]]
            d = point_seg_dist(x, z, a["x"], a["z"], b["x"], b["z"])
            d -= edge["width"] / 2 + edge["sidewalk"]
            if d < best:
                best = d
        return best

    def build_stats(self):
        facility_counts = {k: v for k, v in sorted(self.counts.items()) if k.startswith("facilities_")}
        self.stats = {
            "population": self.counts["population"],
            "registered_cars": self.counts["registered_cars"],
            "residential_buildings": self.counts["residential_buildings"],
            "non_residential_buildings": self.counts["non_residential"],
            "total_buildings": len(self.buildings),
            "parking_slots": self.counts["parking_slots"],
            "facilities": self.counts["facilities"],
            "parks": self.counts["parks"],
            "facility_counts": facility_counts,
            "signals": len(self.signals),
            "intersections": len([n for n in self.nodes if not n["external"]]),
            "roundabouts": len(self.roundabouts),
            "streetlights": len(self.lamps),
            "trees": len(self.trees),
            "pylons": len(self.pylons),
            "segments": len(self.segments),
            "roads": len(self.edges),
        }

    # ------------------------------------------------------------------
    def generate(self):
        t0 = time.time()
        self.build_network()
        self.build_blocks()
        self.place_explicit_landmarks()
        self.place_auto_facilities()
        self.fill_regular_buildings()
        self.build_walls()
        self.build_pylons()
        self.build_environment()
        self.build_districts()
        self.build_pois()
        self.validate()
        self.build_stats()
        layout = {
            "meta": {
                "name": self.cfg["city_name"], "seed": self.seed,
                "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "grid": self.cfg["grid"], "geo": self.cfg["geo"],
                "bounds": {"minX": -620, "maxX": 1300, "minZ": -820, "maxZ": 820},
                "rules": self.cfg["rules"], "road_classes": self.cfg["road_classes"],
                "config_version": self.cfg["version"],
            },
            "districts": self.districts,
            "nodes": self.nodes,
            "edges": self.edges,
            "segments": self.segments,
            "signals": self.signals,
            "buildings": self.buildings,
            "parks": self.parks,
            "walls": self.walls,
            "trees": self.trees,
            "lamps": self.lamps,
            "pylons": self.pylons,
            "external_sites": self.cfg["external_sites"],
            "poi": self.poi,
            "validation": self.validation,
            "stats": self.stats,
        }
        with open(OUTPUT_PATH, "w", encoding="utf-8") as fh:
            json.dump(layout, fh, ensure_ascii=False, separators=(",", ":"))
        size_mb = os.path.getsize(OUTPUT_PATH) / (1024 * 1024)
        print(f"[city] wrote {OUTPUT_PATH} ({size_mb:.2f} MB) in {time.time() - t0:.1f}s")
        print(f"[city] population={self.stats['population']:,} cars={self.stats['registered_cars']:,} "
              f"buildings={self.stats['total_buildings']} facilities={self.stats['facilities']} "
              f"parks={self.stats['parks']} signals={self.stats['signals']} lamps={self.stats['streetlights']} "
              f"trees={self.stats['trees']}")
        if self.validation["warning_count"]:
            print(f"[city] VALIDATION: {self.validation['warning_count']} warning(s)")
            for w in self.validation["warnings"][:20]:
                print("  -", w)
        else:
            print("[city] validation clean: no building/road/plot overlaps")
        return layout


def main():
    cfg = load_config()
    gen = Generator(cfg)
    layout = gen.generate()
    # Keep the layout deterministic and cheap to inspect.
    assert layout["stats"]["signals"] > 0
    assert layout["stats"]["registered_cars"] > 0
    assert len(layout["nodes"]) >= 81


if __name__ == "__main__":
    main()
