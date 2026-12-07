import os
import sys
import joblib
import pandas as pd
from contextlib import asynccontextmanager
from typing import List, Dict, Any
from fastapi import FastAPI
from pydantic import BaseModel

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from shared.consul_helper import register_service, deregister_service

SERVICE_NAME = "traffic-service"
SERVICE_PORT = int(os.getenv("SERVICE_PORT", "8002"))
SERVICE_ID = f"{SERVICE_NAME}-{SERVICE_PORT}"

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS_DIR = os.path.join(ROOT_DIR, "ml_pipeline", "models")

SIGNAL_MODEL_PATH = os.path.join(MODELS_DIR, "signal_optimizer_model.joblib")
CONGESTION_MODEL_PATH = os.path.join(MODELS_DIR, "congestion_classifier.joblib")

signal_regressor = None
congestion_classifier = None


def load_ml_models():
    global signal_regressor, congestion_classifier
    if os.path.exists(SIGNAL_MODEL_PATH):
        signal_regressor = joblib.load(SIGNAL_MODEL_PATH)
        print(f"[ML] Loaded Signal Optimizer from {SIGNAL_MODEL_PATH}")
    if os.path.exists(CONGESTION_MODEL_PATH):
        congestion_classifier = joblib.load(CONGESTION_MODEL_PATH)
        print(f"[ML] Loaded Congestion Classifier from {CONGESTION_MODEL_PATH}")


class TrafficAnalyzeRequest(BaseModel):
    virtual_time: str = "07:00"
    day_period: str = "MORNING_RUSH"
    segments: List[Dict[str, Any]] = []
    signals: List[Dict[str, Any]] = []


@asynccontextmanager
async def lifespan(app: FastAPI):
    load_ml_models()
    register_service(SERVICE_NAME, SERVICE_ID, SERVICE_PORT, tags=["roadpulse", "traffic", "ml"])
    yield
    deregister_service(SERVICE_ID)


app = FastAPI(title="RoadPulse ML Traffic & Signal Service", version="2.0.0", lifespan=lifespan)


@app.get("/health")
def health_check():
    return {
        "status": "healthy",
        "service": SERVICE_NAME,
        "port": SERVICE_PORT,
        "ml_models_loaded": signal_regressor is not None and congestion_classifier is not None,
    }


@app.post("/analyze")
def analyze_traffic(req: TrafficAnalyzeRequest):
    hour = int(req.virtual_time.split(":")[0]) if ":" in req.virtual_time else 8
    is_rush = 1 if hour in [7, 8, 9, 16, 17, 18, 19] else 0

    if req.segments:
        ratios = [
            min(1.0, s.get("current_speed_kmh", 40) / max(1.0, s.get("free_flow_speed_kmh", 50)))
            for s in req.segments
        ]
        mobility_index = round((sum(ratios) / len(ratios)) * 100, 1)
    else:
        mobility_index = 100.0

    segments_by_to_node: Dict[str, List[dict]] = {}
    for seg in req.segments:
        segments_by_to_node.setdefault(seg.get("to_node", ""), []).append(seg)

    recommendations = []
    class_names = ["LOW", "MODERATE", "HIGH", "CRITICAL"]

    for sig in req.signals:
        inter_id = sig.get("intersection_id")
        inter_name = sig.get("name", inter_id)
        q_ns = int(sig.get("queue_ns", 0))
        q_ew = int(sig.get("queue_ew", 0))
        q_diff = abs(q_ns - q_ew)

        approaching = segments_by_to_node.get(inter_id, [])
        total_vehicles = q_ns + q_ew + sum(int(s.get("vehicle_count", 0)) for s in approaching)
        avg_speed = (
            sum(float(s.get("current_speed_kmh", 45.0)) for s in approaching) / len(approaching)
            if approaching
            else 45.0
        )

        features_df = pd.DataFrame([{
            "hour": hour,
            "is_rush_hour": is_rush,
            "queue_ns": q_ns,
            "queue_ew": q_ew,
            "queue_diff": q_diff,
            "total_approaching_vehicles": total_vehicles,
            "avg_approach_speed_kmh": avg_speed,
        }])

        if signal_regressor is not None and congestion_classifier is not None:
            pred_extra = int(round(float(signal_regressor.predict(features_df)[0])))
            probs = congestion_classifier.predict_proba(features_df)[0]
            pred_cls_idx = int(probs.argmax())
            confidence = round(float(probs[pred_cls_idx]) * 100, 1)
            risk_label = class_names[pred_cls_idx]
        else:
            pred_extra = max(0, (q_diff - 1) * 3) if max(q_ns, q_ew) >= 3 else 0
            confidence = 85.0
            risk_label = "HIGH" if max(q_ns, q_ew) >= 5 else "LOW"

        if pred_extra >= 4 and max(q_ns, q_ew) >= 3:
            dominant_dir = "NS" if q_ns >= q_ew else "EW"
            recommendations.append({
                "intersection_id": inter_id,
                "intersection_name": inter_name,
                "action_type": "EXTEND_GREEN",
                "direction": dominant_dir,
                "extra_green_seconds": min(25, pred_extra),
                "confidence_percent": confidence,
                "predicted_congestion": risk_label,
                "reason": (
                    f"[ML RandomForest • {confidence}% conf] Risk={risk_label}. "
                    f"Optimal +{min(25, pred_extra)}s {dominant_dir} green (NS={q_ns}, EW={q_ew})."
                ),
            })

    return {
        "service": SERVICE_NAME,
        "ml_active": signal_regressor is not None,
        "mobility_index_percent": mobility_index,
        "signal_recommendations": recommendations,
    }


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("traffic_service.main:app", host="0.0.0.0", port=SERVICE_PORT, reload=False)