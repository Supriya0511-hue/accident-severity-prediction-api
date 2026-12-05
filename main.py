
import os
import re
from contextlib import asynccontextmanager
from datetime import time as dt_time
from pathlib import Path
from typing import Optional

import joblib
import pandas as pd
import numpy as np
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException, Query, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, EmailStr
from sqlalchemy import func, inspect, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from auth import (
    create_access_token,
    get_current_officer,
    seed_preassigned_officers,
    verify_password,
)
from database import Base, SessionLocal, engine, get_db
from models import Officer, Prediction

load_dotenv()

# Evaluation Mode Configuration (defaults to false for production)
EVALUATION_MODE = os.getenv("EVALUATION_MODE", "false").strip().lower() == "true"

try:
    import shap
    HAS_SHAP = True
except ImportError:
    HAS_SHAP = False


# ==========================================
# 1. LOAD MODEL AND PREPROCESSING INFORMATION
# ==========================================

BASE_DIR = Path(__file__).resolve().parent
MODEL_DIR = BASE_DIR / "model"
FRONTEND_DIR = BASE_DIR / "f1"

try:
    model_path = MODEL_DIR / "accident_severity_rf_compressed.joblib"
    if not model_path.exists():
        model_path = BASE_DIR / "model" / "accident_severity_rf.joblib"

    model = joblib.load(model_path)

    preprocessing_info = joblib.load(
        MODEL_DIR / "preprocessing_info.joblib"
    )

    # Initialize SHAP TreeExplainer once at startup
    if HAS_SHAP:
        try:
            explainer = shap.TreeExplainer(model)
        except Exception as e:
            print(f"Warning: TreeExplainer initialization warning: {e}")
            explainer = None
    else:
        explainer = None

except Exception as e:
    raise RuntimeError(
        f"Unable to load model or preprocessing files: {e}"
    )


# Extract preprocessing information
feature_columns = preprocessing_info["feature_columns"]

top_weather = preprocessing_info["top_weather"]
top_states = preprocessing_info["top_states"]

numeric_weather_cols = preprocessing_info["numeric_weather_cols"]
road_features = preprocessing_info["road_features"]
twilight_cols = preprocessing_info["twilight_cols"]

numeric_medians = preprocessing_info["numeric_medians"]


# ==========================================
# 2. CUSTOM SEVERITY MESSAGES
# ==========================================

severity_messages = {
    1: (
        "Minor accident - Low predicted severity. "
        "Follow normal safety and reporting procedures."
    ),

    2: (
        "Moderate accident - Exercise caution and "
        "assess the situation carefully."
    ),

    3: (
        "Serious accident - Seek emergency assistance "
        "and medical evaluation."
    ),

    4: (
        "Severe accident - Contact emergency services "
        "immediately."
    )
}


# ==========================================
# 3. CREATE FASTAPI APPLICATION
# ==========================================

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Ensure MySQL tables exist, migrate missing columns safely, and seed preassigned officers."""
    try:
        Base.metadata.create_all(bind=engine)
        inspector = inspect(engine)
        if "predictions" in inspector.get_table_names():
            existing_cols = {col["name"] for col in inspector.get_columns("predictions")}
            if "accident_time" not in existing_cols:
                with engine.begin() as conn:
                    conn.execute(
                        text("ALTER TABLE predictions ADD COLUMN accident_time TIME NULL AFTER accident_date")
                    )
            if "is_archived" not in existing_cols:
                with engine.begin() as conn:
                    conn.execute(
                        text("ALTER TABLE predictions ADD COLUMN is_archived BOOLEAN NOT NULL DEFAULT FALSE AFTER is_test")
                    )
            for prob_col in ("prob_severity_1", "prob_severity_2", "prob_severity_3", "prob_severity_4"):
                if prob_col not in existing_cols:
                    with engine.begin() as conn:
                        conn.execute(
                            text(f"ALTER TABLE predictions ADD COLUMN {prob_col} FLOAT NULL")
                        )
        db = SessionLocal()
        try:
            seed_preassigned_officers(db)
        finally:
            db.close()
    except Exception as exc:
        print(f"[RoadWise AI] Database startup initialization warning: {exc}")
    yield


app = FastAPI(
    title="Accident Severity Prediction API",
    description=(
        "An API that predicts accident severity "
        "using a trained Random Forest model."
    ),
    version="1.0",
    lifespan=lifespan,
)

cors_origins = [
    "http://127.0.0.1:5500",
    "http://localhost:5500",
]
extra_origin = os.getenv("FRONTEND_ORIGIN", "").strip()
if extra_origin and extra_origin not in cors_origins:
    cors_origins.append(extra_origin)

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PATCH", "OPTIONS"],
    allow_headers=["*"],
)

# Register independent Accident-Prone Time Detector module
from accident_time_detector import router as time_detector_router
app.include_router(time_detector_router)


# ==========================================
# 4. BOOLEAN CONVERSION FUNCTION
# ==========================================

def convert_boolean(value):

    if pd.isna(value):
        return 0

    if isinstance(value, (bool, np.bool_)):
        return int(value)

    if isinstance(value, str):

        value = value.strip().lower()

        if value in ["true", "yes", "1"]:
            return 1

        elif value in ["false", "no", "0", ""]:
            return 0

        else:
            raise ValueError(
                f"Invalid boolean value: {value}"
            )

    return int(bool(value))


# ==========================================
# 5. PREPROCESS INPUT DATA
# ==========================================

TIME_PATTERN = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$")


def parse_and_validate_accident_time(data: dict) -> dt_time:
    """Validate and parse accident_time (HH:MM or HH:MM:SS) or time component from Start_Time."""
    if "accident_time" in data:
        raw_time = data.get("accident_time")
        if raw_time is None or not isinstance(raw_time, str) or not raw_time.strip():
            raise ValueError("Missing required input: accident_time (expected HH:MM in 24-hour format).")
        match = TIME_PATTERN.match(raw_time.strip())
        if not match:
            raise ValueError("Invalid accident_time format. Expected HH:MM in 24-hour format (00:00 to 23:59).")
        hour, minute, second = int(match.group(1)), int(match.group(2)), int(match.group(3) or 0)
        return dt_time(hour=hour, minute=minute, second=second)

    # Backward-compatible fallback for callers passing time inside Start_Time
    raw_start = data.get("Start_Time")
    if isinstance(raw_start, str) and ":" in raw_start:
        ts = pd.to_datetime(raw_start, format="mixed", errors="coerce")
        if not pd.isna(ts):
            return ts.time().replace(microsecond=0)

    raise ValueError("Missing required input: accident_time (expected HH:MM in 24-hour format).")


def preprocess_accident(data):

    df = pd.DataFrame([data])

    # Check required columns
    required_columns = [
        "Start_Time",
        "Start_Lat",
        "Start_Lng"
    ]

    for col in required_columns:

        if col not in df.columns or pd.isna(df[col].iloc[0]):
            raise ValueError(
                f"Missing required input: {col}"
            )

    # Validate Time of Accident
    parsed_time = parse_and_validate_accident_time(data)

    # --------------------------------------
    # Timestamp processing
    # --------------------------------------

    timestamp = pd.to_datetime(
        df["Start_Time"].iloc[0],
        format="mixed",
        errors="coerce"
    )

    if pd.isna(timestamp):
        raise ValueError(
            "Invalid Start_Time format."
        )

    # Ensure timestamp uses the validated accident time
    timestamp = pd.Timestamp.combine(timestamp.date(), parsed_time)

    # Match exact feature names used during model training (RF_Model.ipynb)
    df["Hour"] = timestamp.hour
    df["Month"] = timestamp.month
    df["DayOfWeek"] = timestamp.dayofweek

    # Weekend indicator
    df["Is_Weekend"] = int(
        timestamp.dayofweek in [5, 6]
    )

    # Rush hour indicator (Morning: 7-9 AM, Evening: 4-7 PM)
    df["Is_Rush_Hour"] = int(
        timestamp.hour in [7, 8, 9, 16, 17, 18, 19]
    )

    # --------------------------------------
    # Numeric weather feature processing
    # --------------------------------------

    for col in numeric_weather_cols:

        if col not in df.columns:
            df[col] = np.nan

        df[col] = pd.to_numeric(
            df[col],
            errors="coerce"
        )

        if col == "Precipitation(in)":
            df[col] = df[col].fillna(0)

        elif col == "Wind_Chill(F)":

            if "Temperature(F)" in df.columns:
                df[col] = df[col].fillna(
                    df["Temperature(F)"]
                )

            df[col] = df[col].fillna(
                numeric_medians.get(col, 0)
            )

        else:
            df[col] = df[col].fillna(
                numeric_medians.get(col, 0)
            )

    # --------------------------------------
    # Road feature processing
    # --------------------------------------

    for col in road_features:

        if col not in df.columns:
            df[col] = 0

        df[col] = df[col].apply(
            convert_boolean
        )

    # --------------------------------------
    # Twilight feature processing
    # --------------------------------------

    for col in twilight_cols:

        if col not in df.columns:
            df[col] = "DAY"

        df[col] = (
            df[col]
            .fillna("DAY")
            .astype(str)
            .str.strip()
            .str.upper()
            .apply(lambda x: 1 if x == "NIGHT" else 0)
        )

    # --------------------------------------
    # Weather condition processing
    # --------------------------------------

    weather = str(
        data.get("Weather_Condition", "Other")
    ).strip()

    if weather not in top_weather:
        weather = "Other"

    # --------------------------------------
    # State processing
    # --------------------------------------

    state = str(
        data.get("State", "Other")
    ).strip().upper()

    if state not in top_states:
        state = "Other"

    # --------------------------------------
    # Construct final feature dataframe
    # --------------------------------------

    input_features = {}

    for col in feature_columns:

        if col.startswith("Weather_Condition_"):

            category = col.replace(
                "Weather_Condition_", ""
            )

            input_features[col] = int(
                category == weather
            )

        elif col.startswith("State_Grouped_"):

            category = col.replace(
                "State_Grouped_", ""
            )

            input_features[col] = int(
                category == state
            )

        elif col in df.columns:

            input_features[col] = df[col].iloc[0]

        else:

            input_features[col] = numeric_medians.get(
                col, 0
            )

    # Create dataframe in exact training feature order
    input_df = pd.DataFrame(
        [input_features],
        columns=feature_columns
    )

    input_df = input_df.apply(
        pd.to_numeric,
        errors="coerce"
    ).fillna(0)

    # Validate feature count
    if input_df.shape[1] != model.n_features_in_:
        raise ValueError(
            f"Feature mismatch: expected "
            f"{model.n_features_in_}, got {input_df.shape[1]}"
        )

    return input_df


# ==========================================
# 6. EXPLAINABLE AI (SHAP) MODULE
# ==========================================

FEATURE_DISPLAY_NAMES = {
    "Start_Lat": "Latitude Coordinate",
    "Start_Lng": "Longitude Coordinate",
    "Hour": "Time of Accident (Hour)",
    "Month": "Month of Year",
    "DayOfWeek": "Day of Week",
    "Accident_Hour": "Time of Day (Hour)",
    "Accident_Day": "Day of Week",
    "Accident_Month": "Month of Year",
    "Accident_Year": "Year",
    "Is_Weekend": "Weekend Indicator",
    "Is_Rush_Hour": "Rush Hour Indicator",
    "Distance(mi)": "Accident Extent / Distance (mi)",
    "Temperature(F)": "Temperature (°F)",
    "Wind_Chill(F)": "Wind Chill (°F)",
    "Humidity(%)": "Relative Humidity (%)",
    "Pressure(in)": "Atmospheric Pressure (in)",
    "Visibility(mi)": "Visibility Range (mi)",
    "Wind_Speed(mph)": "Wind Speed (mph)",
    "Precipitation(in)": "Precipitation Level (in)",
    "Amenity": "Nearby Amenity",
    "Bump": "Speed Bump",
    "Crossing": "Pedestrian Crossing",
    "Give_Way": "Give Way Sign",
    "Junction": "Highway / Road Junction",
    "No_Exit": "Dead End / No Exit",
    "Railway": "Railway Crossing",
    "Roundabout": "Traffic Roundabout",
    "Station": "Transit Station",
    "Stop": "Stop Sign",
    "Traffic_Calming": "Traffic Calming Measure",
    "Traffic_Signal": "Traffic Signal",
    "Turning_Loop": "Turning Loop",
    "Sunrise_Sunset": "Sunrise / Sunset (Twilight)",
    "Civil_Twilight": "Civil Twilight",
    "Nautical_Twilight": "Nautical Twilight",
    "Astronomical_Twilight": "Astronomical Twilight",
}

def get_feature_display_name(raw_name: str) -> str:
    if raw_name in FEATURE_DISPLAY_NAMES:
        return FEATURE_DISPLAY_NAMES[raw_name]
    if raw_name.startswith("Weather_Condition_"):
        cond = raw_name.replace("Weather_Condition_", "")
        return f"Weather: {cond}"
    if raw_name.startswith("State_Grouped_"):
        st = raw_name.replace("State_Grouped_", "")
        state_names = {
            "CA": "California",
            "FL": "Florida",
            "TX": "Texas",
            "SC": "South Carolina",
            "NY": "New York"
        }
        full_st = state_names.get(st, st)
        return f"State Jurisdiction: {full_st} ({st})"
    return raw_name.replace("_", " ")

def generate_explanation(input_df: pd.DataFrame, predicted_severity: int):
    """
    Generate an individual SHAP TreeExplainer explanation for the predicted class.
    Identifies top 5 influencing factors, contribution magnitudes, and direction (towards/away).
    """
    if explainer is None:
        return {
            "status": "unavailable",
            "message": "Explanation is temporarily unavailable. The severity prediction was completed successfully."
        }

    try:
        classes_list = list(model.classes_)
        if predicted_severity in classes_list:
            pred_idx = classes_list.index(predicted_severity)
        else:
            pred_idx = 0

        # Calculate SHAP values for the input sample
        shap_vals = explainer.shap_values(input_df)

        if isinstance(shap_vals, np.ndarray) and len(shap_vals.shape) == 3:
            class_shap = shap_vals[0, :, pred_idx]
        elif isinstance(shap_vals, list):
            class_shap = shap_vals[pred_idx][0]
        else:
            class_shap = shap_vals[:, pred_idx]

        feature_names = list(input_df.columns)
        row_values = input_df.iloc[0]

        records = []
        for name, val in zip(feature_names, class_shap):
            contribution = round(float(val), 4)
            direction = "towards" if contribution > 0 else "away"
            raw_val = row_values[name]
            if isinstance(raw_val, (np.integer, np.floating)):
                raw_val = round(float(raw_val), 4)

            records.append({
                "feature": name,
                "display_name": get_feature_display_name(name),
                "contribution": contribution,
                "abs_contribution": abs(contribution),
                "feature_value": raw_val,
                "direction": direction
            })

        # Rank features strictly by absolute SHAP contribution descending
        records.sort(key=lambda x: x["abs_contribution"], reverse=True)
        top_5 = records[:5]

        # Base / expected value for the predicted class
        base_val = 0.0
        if hasattr(explainer, "expected_value"):
            exp_val = explainer.expected_value
            if isinstance(exp_val, (list, np.ndarray)) and len(exp_val) > pred_idx:
                base_val = round(float(exp_val[pred_idx]), 4)
            elif isinstance(exp_val, (int, float, np.floating)):
                base_val = round(float(exp_val), 4)

        # Dynamic human-readable narrative explanation
        class_labels = {
            1: "Class 1 (Minor Accident)",
            2: "Class 2 (Moderate Accident)",
            3: "Class 3 (Serious Accident)",
            4: "Class 4 (Severe Accident)"
        }
        class_label = class_labels.get(predicted_severity, f"Class {predicted_severity}")

        towards_feats = [f for f in top_5 if f["direction"] == "towards"]
        away_feats = [f for f in top_5 if f["direction"] == "away"]

        if towards_feats and away_feats:
            t_names = " and ".join([f"'{f['display_name']}' (+{f['contribution']})" for f in towards_feats[:2]])
            a_names = " and ".join([f"'{f['display_name']}' ({f['contribution']})" for f in away_feats[:2]])
            narrative = (
                f"The model's {class_label} prediction was primarily driven by {t_names}, which increased "
                f"the likelihood of this severity category. Conversely, {a_names} acted as mitigating factors "
                f"pushing away from this class."
            )
        elif towards_feats:
            t_names = ", ".join([f"'{f['display_name']}' (+{f['contribution']})" for f in towards_feats[:3]])
            narrative = (
                f"The model's {class_label} prediction was predominantly driven by {t_names}, "
                f"all contributing positively towards this predicted severity level."
            )
        else:
            a_names = ", ".join([f"'{f['display_name']}' ({f['contribution']})" for f in away_feats[:3]])
            narrative = (
                f"The prediction reflects strong boundary interactions where {a_names} "
                f"mitigated higher severity probabilities to arrive at {class_label}."
            )

        return {
            "status": "success",
            "target_class": predicted_severity,
            "target_class_label": class_label,
            "base_value": base_val,
            "top_features": top_5,
            "summary_text": narrative,
            "disclaimer": "These explanations describe how the machine learning model arrived at its prediction. They do not establish real-world causation."
        }
    except Exception as exc:
        print(f"[XAI] Explanation generation error: {exc}")
        return {
            "status": "unavailable",
            "message": "Explanation is temporarily unavailable. The severity prediction was completed successfully."
        }


# ==========================================
# 7. AUTHENTICATION SCHEMAS & HELPERS
# ==========================================

class LoginRequest(BaseModel):
    email: EmailStr
    password: str


def extract_road_feature_label(data: dict) -> str:
    """Derive human-readable road feature label from incoming boolean payload fields."""
    mapping = [
        ("Junction", "Junction"),
        ("Traffic_Signal", "Traffic Signal"),
        ("Crossing", "Crossing"),
        ("Stop", "Stop"),
        ("Railway", "Railway"),
    ]
    for key, label in mapping:
        if convert_boolean(data.get(key, False)) == 1:
            return label
    return "None"


def extract_accident_date(data: dict):
    """Extract Python date from Start_Time string."""
    ts = pd.to_datetime(data.get("Start_Time"), format="mixed", errors="coerce")
    if pd.isna(ts):
        raise ValueError("Invalid Start_Time format.")
    return ts.date()


def serialize_prediction(rec: Prediction, officer: Officer) -> dict:
    has_probabilities = (
        rec.prob_severity_1 is not None
        and rec.prob_severity_2 is not None
        and rec.prob_severity_3 is not None
        and rec.prob_severity_4 is not None
    )
    class_probabilities = (
        {
            "1": float(rec.prob_severity_1),
            "2": float(rec.prob_severity_2),
            "3": float(rec.prob_severity_3),
            "4": float(rec.prob_severity_4),
        }
        if has_probabilities
        else None
    )
    return {
        "prediction_id": rec.prediction_id,
        "display_id": f"RW-{rec.accident_date.strftime('%Y%m%d')}-{rec.prediction_id:04d}",
        "officer_id": rec.officer_id,
        "officer_name": officer.name,
        "officer_email": officer.email,
        "assigned_state": officer.assigned_state,
        "state": rec.state,
        "accident_date": rec.accident_date.isoformat(),
        "accident_time": rec.accident_time.strftime("%H:%M") if rec.accident_time else None,
        "latitude": rec.latitude,
        "longitude": rec.longitude,
        "weather_condition": rec.weather,
        "additional_road_feature": rec.road_feature,
        "predicted_severity": rec.predicted_severity,
        "severity_message": severity_messages.get(rec.predicted_severity, ""),
        "class_probabilities": class_probabilities,
        "is_test": rec.is_test,
        "is_archived": bool(getattr(rec, "is_archived", False)),
        "timestamp": rec.created_at.isoformat() if rec.created_at else None,
    }


# ==========================================
# 8. HOME & AUTHENTICATION ENDPOINTS
# ==========================================

@app.get("/", include_in_schema=False)
def home():
    """Serve the RoadWise AI frontend application."""
    return FileResponse(FRONTEND_DIR / "index.html")


@app.post("/auth/login")
def login(payload: LoginRequest, db: Session = Depends(get_db)):
    """Authenticate one of the three preassigned police officers and issue a JWT token."""
    clean_email = payload.email.strip().lower()
    try:
        officer = db.query(Officer).filter(func.lower(Officer.email) == clean_email).first()
    except SQLAlchemyError:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication database is temporarily unavailable.",
        )

    if not officer or not verify_password(payload.password, officer.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid officer email or password.",
        )

    token = create_access_token(officer)
    return {
        "access_token": token,
        "token_type": "bearer",
        "officer": {
            "officer_id": officer.officer_id,
            "name": officer.name,
            "email": officer.email,
            "assigned_state": officer.assigned_state,
        },
        "evaluation_mode": EVALUATION_MODE,
    }


@app.get("/auth/me")
def get_me(current_officer: Officer = Depends(get_current_officer)):
    """Return the currently authenticated officer profile from the verified JWT."""
    return {
        "officer_id": current_officer.officer_id,
        "name": current_officer.name,
        "email": current_officer.email,
        "assigned_state": current_officer.assigned_state,
        "evaluation_mode": EVALUATION_MODE,
    }


# ==========================================
# 9. ACCIDENT SEVERITY PREDICTION ENDPOINT
# ==========================================

@app.post("/predict")
def predict(
    data: dict,
    current_officer: Officer = Depends(get_current_officer),
    db: Session = Depends(get_db),
):

    try:

        # Preprocess incoming data (preserved unchanged)
        input_df = preprocess_accident(data)

        # Generate prediction (preserved unchanged)
        prediction = model.predict(input_df)[0]

        severity = int(prediction)

        # Generate class probabilities (preserved unchanged)
        probabilities = model.predict_proba(input_df)[0]

        # Get custom severity message
        severity_message = severity_messages.get(
            severity,
            "Unknown accident severity."
        )

        # Prepare probability output mapped via model.classes_
        raw_class_probs = {
            str(int(cls)): round(float(prob), 4)
            for cls, prob in zip(
                model.classes_,
                probabilities
            )
        }
        class_probabilities = {
            str(c): raw_class_probs.get(str(c), 0.0)
            for c in (1, 2, 3, 4)
        }

        # Generate SHAP explanation without modifying prediction outcome
        explanation = generate_explanation(input_df, severity)

        # Determine Evaluation Mode vs Normal Mode vs Explicit Test Record
        is_eval_request = EVALUATION_MODE or bool(data.get("evaluation_mode", False))
        is_test_flag = bool(data.get("is_test", False))

        saved_to_db = False
        saved_prediction_id = None
        created_at_iso = None

        if not is_eval_request:
            accident_dt = extract_accident_date(data)
            accident_tm = parse_and_validate_accident_time(data)
            state_val = str(data.get("State", "Other")).strip().upper()
            weather_val = str(data.get("Weather_Condition", "Other")).strip()
            road_feat_val = extract_road_feature_label(data)

            db_record = Prediction(
                officer_id=current_officer.officer_id,
                state=state_val,
                accident_date=accident_dt,
                accident_time=accident_tm,
                latitude=float(data["Start_Lat"]),
                longitude=float(data["Start_Lng"]),
                weather=weather_val,
                road_feature=road_feat_val,
                predicted_severity=severity,
                prob_severity_1=class_probabilities["1"],
                prob_severity_2=class_probabilities["2"],
                prob_severity_3=class_probabilities["3"],
                prob_severity_4=class_probabilities["4"],
                is_test=is_test_flag,
            )
            db.add(db_record)
            db.commit()
            db.refresh(db_record)

            saved_to_db = True
            saved_prediction_id = db_record.prediction_id
            created_at_iso = db_record.created_at.isoformat() if db_record.created_at else None

        parsed_time_str = parse_and_validate_accident_time(data).strftime("%H:%M")

        # Return API response (original fields preserved + explanation & DB metadata added)
        return {
            "predicted_severity": severity,
            "severity_message": severity_message,
            "class_probabilities": class_probabilities,
            "explanation": explanation,
            "accident_time": parsed_time_str,
            "prediction_id": saved_prediction_id,
            "saved_to_db": saved_to_db,
            "is_test": is_eval_request or is_test_flag,
            "created_at": created_at_iso,
            "message": "Accident severity predicted successfully"
        }

    except HTTPException:
        raise
    except Exception as e:

        raise HTTPException(
            status_code=400,
            detail=str(e)
        )


# ==========================================
# 10. DEDICATED EXPLAINABLE AI ENDPOINT
# ==========================================

@app.post("/explain")
def explain(
    data: dict,
    current_officer: Officer = Depends(get_current_officer),
):
    """
    Dedicated endpoint returning SHAP feature attribution explanation.
    """
    try:
        input_df = preprocess_accident(data)
        prediction = int(model.predict(input_df)[0])
        probabilities = model.predict_proba(input_df)[0]
        explanation = generate_explanation(input_df, prediction)

        return {
            "predicted_severity": prediction,
            "class_probabilities": {
                str(cls): round(float(prob), 4)
                for cls, prob in zip(model.classes_, probabilities)
            },
            "explanation": explanation
        }
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


# ==========================================
# 11. OFFICER-SCOPED HISTORY & ANALYTICS
# ==========================================

@app.get("/predictions/history")
def get_prediction_history(
    state: str = Query("ALL"),
    severity: str = Query("ALL"),
    accident_date: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    sort: str = Query("newest"),
    archived: bool = Query(False),
    current_officer: Officer = Depends(get_current_officer),
    db: Session = Depends(get_db),
):
    """Retrieve prediction history strictly belonging to the authenticated officer (is_test = FALSE)."""
    query = db.query(Prediction).filter(
        Prediction.officer_id == current_officer.officer_id,
        Prediction.is_test == False,  # noqa: E712
        Prediction.is_archived == archived,
    )

    clean_state = (state or "ALL").strip().upper()
    if clean_state != "ALL":
        query = query.filter(Prediction.state == clean_state)

    if severity and severity.strip().upper() != "ALL":
        try:
            query = query.filter(Prediction.predicted_severity == int(severity))
        except ValueError:
            pass

    if accident_date and accident_date.strip():
        query = query.filter(Prediction.accident_date == accident_date.strip())

    if sort == "oldest":
        query = query.order_by(Prediction.created_at.asc(), Prediction.prediction_id.asc())
    else:
        query = query.order_by(Prediction.created_at.desc(), Prediction.prediction_id.desc())

    rows = query.all()
    serialized = [serialize_prediction(r, current_officer) for r in rows]

    if search and search.strip():
        q = search.strip().lower()
        serialized = [
            r for r in serialized
            if q in r["display_id"].lower() or q in str(r["prediction_id"])
        ]

    return {
        "officer_id": current_officer.officer_id,
        "total": len(serialized),
        "records": serialized,
    }


@app.get("/predictions/analytics")
def get_prediction_analytics(
    state: str = Query("ALL"),
    current_officer: Officer = Depends(get_current_officer),
    db: Session = Depends(get_db),
):
    """Retrieve officer-specific dashboard counts and state-wise analytics (is_test = FALSE)."""
    all_officer_rows = (
        db.query(Prediction)
        .filter(
            Prediction.officer_id == current_officer.officer_id,
            Prediction.is_test == False,  # noqa: E712
            Prediction.is_archived == False,  # noqa: E712
        )
        .all()
    )

    def summarize_rows(rows):
        counts = {"total": len(rows), "c1": 0, "c2": 0, "c3": 0, "c4": 0}
        for r in rows:
            if r.predicted_severity in (1, 2, 3, 4):
                counts[f"c{r.predicted_severity}"] += 1
        return counts

    dashboard_stats = summarize_rows(all_officer_rows)

    clean_state = (state or "ALL").strip().upper()
    if clean_state == "ALL":
        filtered_rows = all_officer_rows
    else:
        filtered_rows = [r for r in all_officer_rows if r.state.upper() == clean_state]

    state_stats = summarize_rows(filtered_rows)

    state_keys = ["CA", "FL", "TX", "SC", "NY"]
    by_state = {
        k: summarize_rows([r for r in all_officer_rows if r.state.upper() == k])
        for k in state_keys
    }

    timeline_map = {}
    weather_map = {}
    for r in filtered_rows:
        d_str = r.accident_date.isoformat()
        timeline_map[d_str] = timeline_map.get(d_str, 0) + 1
        w = r.weather or "Other"
        weather_map[w] = weather_map.get(w, 0) + 1

    timeline = [{"date": d, "count": timeline_map[d]} for d in sorted(timeline_map.keys())]
    weather_distribution = [{"weather": w, "count": c} for w, c in weather_map.items()]

    return {
        "officer_id": current_officer.officer_id,
        "selected_state": clean_state,
        "dashboard_stats": dashboard_stats,
        "state_stats": state_stats,
        "by_state": by_state,
        "timeline": timeline,
        "weather_distribution": weather_distribution,
    }


@app.get("/predictions/analytics/weekdays")
def get_weekday_weekend_analytics(
    state: str = Query("ALL"),
    current_officer: Officer = Depends(get_current_officer),
    db: Session = Depends(get_db),
):
    """
    Weekday vs Weekend Accident Severity Analysis using actual stored accident_date.
    Monday-Friday -> Weekdays; Saturday-Sunday -> Weekends.
    Scoped strictly to authenticated officer and normal predictions (is_test = FALSE).
    """
    query = db.query(Prediction).filter(
        Prediction.officer_id == current_officer.officer_id,
        Prediction.is_test == False,  # noqa: E712
        Prediction.is_archived == False,  # noqa: E712
    )

    clean_state = (state or "ALL").strip().upper()
    if clean_state != "ALL":
        query = query.filter(Prediction.state == clean_state)

    rows = query.all()

    if not rows:
        return {
            "officer_id": current_officer.officer_id,
            "selected_state": clean_state,
            "has_sufficient_data": False,
            "total_records": 0,
            "weekdays": {"1": 0, "2": 0, "3": 0, "4": 0, "total": 0},
            "weekends": {"1": 0, "2": 0, "3": 0, "4": 0, "total": 0},
            "insight": "No sufficient prediction records available for weekday/weekend analysis.",
        }

    weekdays = {"1": 0, "2": 0, "3": 0, "4": 0, "total": 0}
    weekends = {"1": 0, "2": 0, "3": 0, "4": 0, "total": 0}

    for r in rows:
        sev_key = str(r.predicted_severity)
        if sev_key not in ("1", "2", "3", "4"):
            continue
        # Python date.weekday(): Monday=0 .. Friday=4, Saturday=5, Sunday=6
        if r.accident_date.weekday() < 5:
            weekdays[sev_key] += 1
            weekdays["total"] += 1
        else:
            weekends[sev_key] += 1
            weekends["total"] += 1

    # Generate dynamic insight strictly from actual counts
    total = weekdays["total"] + weekends["total"]
    if total == 0:
        return {
            "officer_id": current_officer.officer_id,
            "selected_state": clean_state,
            "has_sufficient_data": False,
            "total_records": 0,
            "weekdays": weekdays,
            "weekends": weekends,
            "insight": "No sufficient prediction records available for weekday/weekend analysis.",
        }

    def top_class_label(bucket):
        if bucket["total"] == 0:
            return None
        best_cls = max(("1", "2", "3", "4"), key=lambda c: bucket[c])
        return f"Class {best_cls} ({bucket[best_cls]})"

    if weekdays["total"] > weekends["total"]:
        comparison = f"Weekdays account for more recorded predictions ({weekdays['total']}) than weekends ({weekends['total']})."
    elif weekends["total"] > weekdays["total"]:
        comparison = f"Weekends account for more recorded predictions ({weekends['total']}) than weekdays ({weekdays['total']})."
    else:
        comparison = f"Weekdays and weekends have an equal number of recorded predictions ({weekdays['total']} each)."

    wd_top = top_class_label(weekdays)
    we_top = top_class_label(weekends)
    parts = [comparison]
    if wd_top:
        parts.append(f"On weekdays, {wd_top} is the most frequent severity.")
    if we_top:
        parts.append(f"On weekends, {we_top} is the most frequent severity.")

    return {
        "officer_id": current_officer.officer_id,
        "selected_state": clean_state,
        "has_sufficient_data": True,
        "total_records": total,
        "weekdays": weekdays,
        "weekends": weekends,
        "insight": " ".join(parts),
    }


# ==========================================
# 12. TEMPORARY_EVALUATION_RESET ENDPOINT
# ==========================================
# TEMPORARY_EVALUATION_RESET: Remove this endpoint after final evaluation.
@app.post("/predictions/reset-test")
def reset_test_predictions(
    current_officer: Officer = Depends(get_current_officer),
    db: Session = Depends(get_db),
):
    """
    TEMPORARY_EVALUATION_RESET:
    Delete all prediction records belonging to the authenticated officer.
    Never deletes other officers' records or officer accounts.
    """
    try:
        deleted_count = (
            db.query(Prediction)
            .filter(
                Prediction.officer_id == current_officer.officer_id,
            )
            .delete(synchronize_session=False)
        )
        db.commit()
        return {
            "status": "success",
            "deleted_count": deleted_count,
            "officer_id": current_officer.officer_id,
            "message": f"Reset complete: {deleted_count} prediction record(s) removed for {current_officer.name}.",
        }
    except Exception as e:
        db.rollback()
        raise HTTPException(
            status_code=500,
            detail=f"Failed to reset test predictions: {str(e)}",
        )


# ==========================================
# 13. ARCHIVE & RESTORE PREDICTION ENDPOINTS
# ==========================================

def _set_prediction_archive_state(
    prediction_id: int,
    archived: bool,
    current_officer: Officer,
    db: Session,
) -> dict:
    record = (
        db.query(Prediction)
        .filter(
            Prediction.prediction_id == prediction_id,
            Prediction.officer_id == current_officer.officer_id,
            Prediction.is_test == False,  # noqa: E712
        )
        .first()
    )
    if not record:
        raise HTTPException(
            status_code=404,
            detail="Prediction record not found or you do not have permission to modify it.",
        )

    record.is_archived = archived
    db.commit()
    db.refresh(record)

    action_word = "archived" if archived else "restored"
    return {
        "status": "success",
        "message": f"Prediction {action_word} successfully.",
        "record": serialize_prediction(record, current_officer),
    }


@app.patch("/predictions/{prediction_id}/archive")
def archive_prediction(
    prediction_id: int,
    current_officer: Officer = Depends(get_current_officer),
    db: Session = Depends(get_db),
):
    """Archive a prediction belonging to the authenticated officer without deleting it."""
    return _set_prediction_archive_state(prediction_id, True, current_officer, db)


@app.patch("/predictions/{prediction_id}/restore")
def restore_prediction(
    prediction_id: int,
    current_officer: Officer = Depends(get_current_officer),
    db: Session = Depends(get_db),
):
    """Restore an archived prediction belonging to the authenticated officer."""
    return _set_prediction_archive_state(prediction_id, False, current_officer, db)


# ==========================================
# 11. SERVE FRONTEND STATIC ASSETS
# ==========================================
# Mounted after all API routes so API endpoints and /docs always take precedence.
if FRONTEND_DIR.is_dir():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR)), name="frontend")




