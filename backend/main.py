from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from fastapi import Depends, FastAPI, HTTPException, Query, status
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
import pandas as pd
import joblib
from datetime import datetime, timedelta, timezone
import zoneinfo
import json
import urllib.request
from sqlalchemy import text
from sqlalchemy.orm import Session, joinedload

from db import Base, SessionLocal, engine, get_db
from models import (
    ACTIVE_ASSIGNMENT_STATUSES,
    Incident,
    IncidentAuditLog,
    ResponseUnit,
    Role,
    SeverityAssessment,
    UnitAssignment,
    User,
    VALID_LANE_BLOCKAGES,
    VALID_REPORTING_CHANNELS,
    VALID_STATUSES,
    VALID_UNIT_STATUSES,
    utcnow,
)
from auth import (
    NO_LOGIN_PASSWORD_MARKER,
    get_current_user,
    require_roles,
    seed_initial_data,
)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    Base.metadata.create_all(bind=engine)
    db = SessionLocal()
    try:
        seed_initial_data(db)
    finally:
        db.close()
    yield


app = FastAPI(
    title="Traffic Incident Command & Severity Advisory API",
    description="Operational Decision-Support System for Traffic Operations Centers (TOC). Predicts traffic disruption severity levels (1 to 4) using a Random Forest classifier, persists incident lifecycles in a normalized relational database, and enforces role-based stakeholder workflows.",
    version="2.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)

BASE_DIR = Path(__file__).resolve().parent
model = joblib.load(BASE_DIR / "final_severity_model.pkl")
columns = joblib.load(BASE_DIR / "model_columns.pkl")
fill_values = joblib.load(BASE_DIR / "fill_values.pkl")

# Extract known weather categories from training columns, plus the dropped reference category ('Blowing Dust')
known_weather_conditions = {
    col.replace("Weather_Condition_", "") for col in columns if col.startswith("Weather_Condition_")
}
known_weather_conditions.add("Blowing Dust")


class IncidentReport(BaseModel):
    # Mandatory temporal context: an incident cannot occur without an observed time
    month: int = Field(..., ge=1, le=12, description="Month of incident (1-12, required)")
    hour: int = Field(..., ge=0, le=23, description="Hour of incident (0-23 in local solar time, required)")

    # Optional environmental telemetry: missing values default to None and are imputed with dataset medians
    temperature: float | None = Field(default=None, ge=-80.0, le=140.0, description="Ambient Temperature in Fahrenheit (-80 to 140°F, based on observed US extremes and sensor outlier filtering)")
    humidity: float | None = Field(default=None, ge=1.0, le=100.0, description="Relative Humidity Percentage (1 to 100%)")
    visibility: float | None = Field(default=None, ge=0.0, le=50.0, description="Surface Visibility in Statute Miles (0 to 50 mi, covers 99.98% of US METAR reports)")
    wind_speed: float | None = Field(default=None, ge=0.0, le=150.0, description="Sustained Wind Speed in MPH (0 to 150 mph)")
    precipitation: float | None = Field(default=None, ge=0.0, le=15.0, description="Precipitation accumulation in Inches (0 to 15 in)")

    # Infrastructure indicators: default to False indicating absence unless confirmed by dispatcher
    crossing: bool = Field(False, description="Accident at Pedestrian Crossing (default: False)")
    junction: bool = Field(False, description="Accident at Highway Junction/Interchange (default: False)")
    traffic_signal: bool = Field(False, description="Accident at Traffic Signal (default: False)")

    # Categorical context: unrecognized values are mapped to Unknown during preprocessing
    weather_condition: str = Field("Fair", description="Observed Weather (e.g. Fair, Rain, Snow, Blowing Dust; unrecognized categories mapped to Unknown)")
    sunrise_sunset: str = Field("Day", description="Solar Phase: Day or Night (unrecognized values mapped to Unknown)")


@app.get("/")
def root():
    return {
        "system": "Traffic Incident Advisory System",
        "stakeholder": "Department of Transportation / Traffic Operations Center",
        "documentation": "/docs",
        "health": "/health",
    }


@app.get("/health")
def health_check(db: Session = Depends(get_db)):
    db_ok = False
    try:
        db.execute(text("SELECT 1"))
        db_ok = True
    except Exception:
        db_ok = False
    return {"status": "operational", "model_loaded": True, "database_connected": db_ok}


ADVISORY_PROTOCOLS = {
    1: {
        "tier": "Minor Delay",
        "clearance_window": "10 - 25 minutes",
        "dispatch_priority": "LOW",
        "recommended_action": "Routine shoulder clearance. No mainline lane closures required.",
    },
    2: {
        "tier": "Moderate Traffic Disruption",
        "clearance_window": "25 - 45 minutes",
        "dispatch_priority": "MEDIUM",
        "recommended_action": "Dispatch standard traffic patrol unit. Monitor corridor camera feeds.",
    },
    3: {
        "tier": "Significant Traffic Backlog",
        "clearance_window": "45 - 90 minutes",
        "dispatch_priority": "HIGH",
        "recommended_action": "Activate digital Variable Message Signs (VMS) on corridor. Reroute upcoming transit.",
    },
    4: {
        "tier": "Critical Corridor Shutdown",
        "clearance_window": "90+ minutes (Severe Gridlock)",
        "dispatch_priority": "CRITICAL",
        "recommended_action": "Dispatch heavy-duty recovery cranes & emergency teams. Trigger regional detour alerts.",
    },
}


# Precomputed global feature importances from the trained Random Forest (read-only)
FEATURE_IMPORTANCES = {
    col: float(imp) for col, imp in zip(columns, getattr(model, "feature_importances_", []))
}


def _severe_prob_pct(probs, classes_list) -> float:
    total = sum(float(p) for c, p in zip(classes_list, probs) if int(c) in (3, 4))
    return round(total * 100, 1)


def _encode_features(raw_df: pd.DataFrame) -> pd.DataFrame:
    df = raw_df.copy()
    for col, median_val in fill_values.items():
        if col in df.columns:
            df[col] = df[col].fillna(median_val)
    encoded = pd.get_dummies(df, columns=["Weather_Condition", "Sunrise_Sunset"])
    return encoded.reindex(columns=columns, fill_value=0)


def analyze_incident_risk(
    incident: IncidentReport,
    weather: str,
    solar: str,
    probabilities,
    classes: list,
) -> dict:
    """Compute active risk drivers and baseline severe-impact shift without modifying the model."""
    baseline_df = pd.DataFrame([{
        "Temperature(F)": fill_values.get("Temperature(F)", 64.0),
        "Humidity(%)": fill_values.get("Humidity(%)", 68.0),
        "Visibility(mi)": 10.0,
        "Wind_Speed(mph)": 5.0,
        "Precipitation(in)": 0.0,
        "Crossing": False,
        "Junction": False,
        "Traffic_Signal": False,
        "Month": incident.month,
        "Hour": 14,
        "Weather_Condition": "Fair",
        "Sunrise_Sunset": "Day",
    }])
    baseline_probs = model.predict_proba(_encode_features(baseline_df))[0]

    severe_pct = _severe_prob_pct(probabilities, classes)
    baseline_severe_pct = _severe_prob_pct(baseline_probs, classes)
    shift_pct = round(severe_pct - baseline_severe_pct, 1)

    factors = []
    if incident.junction:
        factors.append({
            "factor": "Highway Junction / Interchange",
            "detail": "Junction = Yes",
            "model_importance_percent": round(FEATURE_IMPORTANCES.get("Junction", 0.0) * 100, 2),
        })
    if incident.traffic_signal:
        factors.append({
            "factor": "Traffic Signal",
            "detail": "Traffic Signal = Yes",
            "model_importance_percent": round(FEATURE_IMPORTANCES.get("Traffic_Signal", 0.0) * 100, 2),
        })
    if incident.crossing:
        factors.append({
            "factor": "Pedestrian Crossing",
            "detail": "Crossing = Yes",
            "model_importance_percent": round(FEATURE_IMPORTANCES.get("Crossing", 0.0) * 100, 2),
        })
    if solar == "Night":
        factors.append({
            "factor": "Nighttime / Low Light",
            "detail": "Solar phase = Night",
            "model_importance_percent": round(FEATURE_IMPORTANCES.get("Sunrise_Sunset_Night", 0.0) * 100, 2),
        })
    if incident.visibility is not None and incident.visibility < 5.0:
        factors.append({
            "factor": f"Reduced Visibility ({incident.visibility} mi)",
            "detail": "Below 5.0 mi threshold",
            "model_importance_percent": round(FEATURE_IMPORTANCES.get("Visibility(mi)", 0.0) * 100, 2),
        })
    if incident.precipitation is not None and incident.precipitation > 0.0:
        factors.append({
            "factor": f"Precipitation ({incident.precipitation} in)",
            "detail": "Wet / hazardous roadway surface",
            "model_importance_percent": round(FEATURE_IMPORTANCES.get("Precipitation(in)", 0.0) * 100, 2),
        })
    if incident.wind_speed is not None and incident.wind_speed >= 20.0:
        factors.append({
            "factor": f"High Wind ({incident.wind_speed} mph)",
            "detail": "Sustained wind >= 20 mph",
            "model_importance_percent": round(FEATURE_IMPORTANCES.get("Wind_Speed(mph)", 0.0) * 100, 2),
        })
    if weather not in ("Fair", "Clear", "Unknown"):
        factors.append({
            "factor": f"Weather: {weather}",
            "detail": "Adverse / non-clear atmospheric condition",
            "model_importance_percent": round(FEATURE_IMPORTANCES.get(f"Weather_Condition_{weather}", 0.0) * 100, 2),
        })
    if incident.hour in (7, 8, 9, 17, 18, 19):
        factors.append({
            "factor": f"Peak Traffic Hour ({incident.hour:02d}:00)",
            "detail": "Morning/evening commute window",
            "model_importance_percent": round(FEATURE_IMPORTANCES.get("Hour", 0.0) * 100, 2),
        })

    factors.sort(key=lambda item: item["model_importance_percent"], reverse=True)
    return {
        "severe_probability_percent": severe_pct,
        "baseline_severe_probability_percent": baseline_severe_pct,
        "severe_risk_shift_percent": shift_pct,
        "active_factors": factors[:5],
    }


def run_severity_model(incident: IncidentReport) -> dict:
    """Run preprocessing, median imputation, Random Forest inference, and SOP tier mapping."""
    weather = incident.weather_condition if incident.weather_condition in known_weather_conditions else "Unknown"
    solar = incident.sunrise_sunset if incident.sunrise_sunset in ["Day", "Night", "Unknown"] else "Unknown"

    raw_data = pd.DataFrame([{
        "Temperature(F)": incident.temperature,
        "Humidity(%)": incident.humidity,
        "Visibility(mi)": incident.visibility,
        "Wind_Speed(mph)": incident.wind_speed,
        "Precipitation(in)": incident.precipitation,
        "Crossing": incident.crossing,
        "Junction": incident.junction,
        "Traffic_Signal": incident.traffic_signal,
        "Month": incident.month,
        "Hour": incident.hour,
        "Weather_Condition": weather,
        "Sunrise_Sunset": solar,
    }])

    ready_features = _encode_features(raw_data)

    pred_severity = int(model.predict(ready_features)[0])
    probabilities = model.predict_proba(ready_features)[0]
    classes = list(model.classes_)

    advisory = ADVISORY_PROTOCOLS.get(pred_severity, ADVISORY_PROTOCOLS[2])
    return {
        "predicted_severity_level": pred_severity,
        "impact_tier": advisory["tier"],
        "estimated_clearance_time": advisory["clearance_window"],
        "dispatch_priority": advisory["dispatch_priority"],
        "recommended_action": advisory["recommended_action"],
        "confidence_distribution_percent": {
            f"Severity_{c}": round(float(prob) * 100, 2)
            for c, prob in zip(classes, probabilities)
        },
        "risk_analysis": analyze_incident_risk(incident, weather, solar, probabilities, classes),
    }


@app.post("/predict")
def generate_incident_advisory(incident: IncidentReport):
    """
    Stateless prediction endpoint for quick previews and API testing.
    Persisted operational assessments use POST /api/incidents.
    """
    return run_severity_model(incident)


# =====================================================================
# AUTOMATIC INCIDENT CONTEXT POPULATION (OPEN-METEO INTEGRATION)
# =====================================================================

class LocationQuery(BaseModel):
    latitude: float = Field(..., ge=-90.0, le=90.0, description="Accident Latitude coordinate")
    longitude: float = Field(..., ge=-180.0, le=180.0, description="Accident Longitude coordinate")
    timestamp: str | None = Field(None, description="ISO timestamp (e.g. '2026-11-21T14:30:00'). Defaults to current time.")


WMO_CODE_MAP = {
    0: "Clear",
    1: "Fair",
    2: "Partly Cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Fog",
    51: "Light Drizzle",
    53: "Drizzle",
    55: "Heavy Drizzle",
    61: "Light Rain",
    63: "Rain",
    65: "Heavy Rain",
    71: "Light Snow",
    73: "Snow",
    75: "Heavy Snow",
    80: "Light Rain",
    81: "Rain",
    82: "Heavy Rain",
    85: "Light Snow",
    86: "Snow",
    95: "Thunderstorm",
    96: "Thunderstorm with Hail",
    99: "Thunderstorm with Hail"
}


@app.post("/auto-populate")
def auto_populate_incident_data(query: LocationQuery):
    """
    Given (latitude, longitude, timestamp), automatically retrieves:
    - 5 Weather numerical metrics (Open-Meteo API in Imperial units)
    - Categorical Weather Condition (mapped from WMO code)
    - Sunrise/Sunset status (calculated from daily solar times matching the incident date)
    - Month and Hour (calculated from timestamp in coordinates' local timezone)
    - Infrastructure flags (defaults awaiting operator confirmation)

    Honesty rules (v1.1):
    - Weather is only returned if the incident hour is present in the Open-Meteo response
      (past 7 days up to the API's forecast horizon). Older incidents are NOT given the
      nearest/latest hour; their values are reported as imputed/unavailable instead.
    - `field_status` reports, per field, whether the value was "retrieved", "imputed"
      (replaced by a training-set median) or "unavailable" (categorical -> "Unknown").
    """
    if query.timestamp:
        try:
            dt = datetime.fromisoformat(query.timestamp.replace("Z", "+00:00"))
        except ValueError:
            raise HTTPException(
                status_code=422,
                detail="timestamp must be an ISO 8601 date-time, e.g. 2026-11-21T14:30:00",
            )
    else:
        dt = datetime.now(timezone.utc)

    url = (
        f"https://api.open-meteo.com/v1/forecast?"
        f"latitude={query.latitude}&longitude={query.longitude}&"
        f"hourly=temperature_2m,relative_humidity_2m,visibility,wind_speed_10m,precipitation,weather_code&"
        f"daily=sunrise,sunset&"
        f"temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch&"
        f"past_days=7&timezone=auto"
    )

    weather_data = None

    try:
        req = urllib.request.Request(url, headers={"User-Agent": "TrafficIncidentAdvisory/1.0"})
        with urllib.request.urlopen(req, timeout=10) as response:
            if response.status == 200:
                weather_data = json.loads(response.read().decode("utf-8"))
    except Exception:
        weather_data = None

    # Resolve local timezone and local timestamp
    local_tz = None
    if weather_data and "timezone" in weather_data:
        try:
            local_tz = zoneinfo.ZoneInfo(weather_data["timezone"])
        except Exception:
            local_tz = None

    if local_tz is None:
        local_tz = dt.tzinfo if dt.tzinfo is not None else timezone.utc

    if dt.tzinfo is not None:
        local_dt = dt.astimezone(local_tz)
    else:
        local_dt = dt.replace(tzinfo=local_tz)

    month = local_dt.month
    hour = local_dt.hour

    field_status = {}
    messages = []

    # Locate the incident hour. There is deliberately NO fallback to another hour:
    # using the latest hour for an old incident would silently return the wrong weather.
    hourly = (weather_data or {}).get("hourly") or {}
    times = hourly.get("time", [])
    target_prefix = local_dt.strftime("%Y-%m-%dT%H:00")
    target_idx = -1
    for idx, t in enumerate(times):
        if t.startswith(target_prefix):
            target_idx = idx
            break
    hour_matched = target_idx != -1

    if weather_data is None:
        messages.append("The weather service could not be reached, so no environmental data was retrieved.")
    elif not hour_matched:
        messages.append(
            "The weather source has no data for the incident hour. It covers roughly the past 7 days "
            "up to its forecast horizon, so older or far-future incidents cannot be retrieved."
        )

    def _numeric(field: str, key: str, fallback_key: str, default_val: float, convert=None) -> float:
        arr = hourly.get(key, [])
        if hour_matched and 0 <= target_idx < len(arr) and arr[target_idx] is not None:
            field_status[field] = "retrieved"
            raw = float(arr[target_idx])
            return convert(raw) if convert else raw
        field_status[field] = "imputed"
        return float(fill_values.get(fallback_key, default_val))

    temp = _numeric("temperature", "temperature_2m", "Temperature(F)", 64.0)
    humidity = _numeric("humidity", "relative_humidity_2m", "Humidity(%)", 68.0)
    vis = _numeric("visibility", "visibility", "Visibility(mi)", 10.0,
                   convert=lambda m: round(min(m / 1609.34, 10.0), 1))
    wind = _numeric("wind_speed", "wind_speed_10m", "Wind_Speed(mph)", 7.0)
    precip = _numeric("precipitation", "precipitation", "Precipitation(in)", 0.0)

    # Weather condition: Unknown (not Fair) when it cannot be determined or mapped
    weather_cond = "Unknown"
    field_status["weather_condition"] = "unavailable"
    codes_arr = hourly.get("weather_code", [])
    if hour_matched and 0 <= target_idx < len(codes_arr) and codes_arr[target_idx] is not None:
        mapped = WMO_CODE_MAP.get(codes_arr[target_idx])
        if mapped:
            weather_cond = mapped
            field_status["weather_condition"] = "retrieved"
        else:
            messages.append(f"Weather code {codes_arr[target_idx]} has no mapping to a model category; reported as Unknown.")

    # Solar phase: only from the retrieved sunrise/sunset for the incident date; otherwise Unknown
    sunrise_sunset = "Unknown"
    field_status["sunrise_sunset"] = "unavailable"
    solar_source = "Unavailable (no sunrise/sunset data for the incident date)"
    daily = (weather_data or {}).get("daily") or {}
    daily_times = daily.get("time", [])
    daily_sunrises = daily.get("sunrise", [])
    daily_sunsets = daily.get("sunset", [])
    target_date = local_dt.strftime("%Y-%m-%d")
    if target_date in daily_times:
        day_idx = daily_times.index(target_date)
        if day_idx < len(daily_sunrises) and day_idx < len(daily_sunsets):
            sunrise_str = daily_sunrises[day_idx]
            sunset_str = daily_sunsets[day_idx]
            if sunrise_str and sunset_str:
                current_iso = local_dt.strftime("%Y-%m-%dT%H:%M")
                sunrise_sunset = "Day" if sunrise_str <= current_iso <= sunset_str else "Night"
                field_status["sunrise_sunset"] = "retrieved"
                solar_source = "Calculated (Daily Sunrise/Sunset at Location)"

    if weather_data is None:
        source_tag = "Unavailable (weather service unreachable)"
    elif hour_matched:
        source_tag = "Open-Meteo Weather API"
    else:
        source_tag = "Unavailable (incident hour outside weather data window)"

    populated_payload = {
        "temperature": temp,
        "humidity": humidity,
        "visibility": vis,
        "wind_speed": wind,
        "precipitation": precip,
        "crossing": False,
        "junction": False,
        "traffic_signal": False,
        "month": month,
        "hour": hour,
        "weather_condition": weather_cond,
        "sunrise_sunset": sunrise_sunset
    }

    provenance_metadata = {
        "coordinates": {"latitude": query.latitude, "longitude": query.longitude},
        "resolved_timestamp": local_dt.isoformat(),
        "resolved_timezone": str(local_tz),
        "sources": {
            "environmental_metrics": source_tag,
            "weather_condition": f"{source_tag} (Mapped via WMO)",
            "solar_phase": solar_source,
            "time_metrics": "Calculated (Incident Timestamp)",
            "road_infrastructure": "Default (Operator Review Required)"
        }
    }

    env_fields = ["temperature", "humidity", "visibility", "wind_speed", "precipitation",
                  "weather_condition", "sunrise_sunset"]
    retrieved_count = sum(1 for f in env_fields if field_status[f] == "retrieved")
    if retrieved_count == len(env_fields):
        overall = "success"
    elif retrieved_count == 0:
        overall = "unavailable"
    else:
        overall = "partial"

    return {
        "status": overall,
        "prefilled_incident_report": populated_payload,
        "field_status": field_status,
        "messages": messages,
        "provenance": provenance_metadata
    }


# =====================================================================
# STAKEHOLDER ROLE DIRECTORY & ACCOUNT GOVERNANCE (NO LOGIN GATE)
# =====================================================================

class UserCreateRequest(BaseModel):
    full_name: str = Field(..., min_length=2, max_length=120)
    email: str = Field(..., min_length=5, max_length=180, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    role: str = Field(default="responder", description="responder, dispatcher, or supervisor")


class UserUpdateRequest(BaseModel):
    role: str | None = Field(default=None, description="responder, dispatcher, or supervisor")
    is_active: bool | None = None


def _serialize_user(user: User) -> dict:
    return {
        "id": user.id,
        "full_name": user.full_name,
        "email": user.email,
        "role": user.role.name if user.role else "responder",
        "role_description": user.role.description if user.role else "",
        "is_active": user.is_active,
        "created_at": user.created_at.isoformat() if user.created_at else None,
    }


@app.get("/api/roles/directory")
def get_role_directory(db: Session = Depends(get_db)):
    """List active stakeholder profiles by role for instant 1-click role switching."""
    users = (
        db.query(User)
        .join(Role)
        .options(joinedload(User.role))
        .filter(User.is_active.is_(True))
        .order_by(User.id.asc())
        .all()
    )
    return [
        {
            "id": u.id,
            "full_name": u.full_name,
            "role": u.role.name if u.role else "responder",
            "role_description": u.role.description if u.role else "",
        }
        for u in users
    ]


@app.get("/api/users/staff")
def list_assignable_staff(
    role: str | None = Query(default=None, description="Optional filter: responder, dispatcher, or supervisor"),
    _current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    allowed = ["dispatcher", "supervisor"] if role is None else [role.strip().lower()]
    users = (
        db.query(User)
        .join(Role)
        .options(joinedload(User.role))
        .filter(User.is_active.is_(True), Role.name.in_(allowed))
        .order_by(User.full_name.asc())
        .all()
    )
    return [_serialize_user(u) for u in users]


@app.get("/api/users")
def list_all_users(
    _supervisor: User = Depends(require_roles("supervisor")),
    db: Session = Depends(get_db),
):
    users = db.query(User).options(joinedload(User.role)).order_by(User.id.asc()).all()
    return [_serialize_user(u) for u in users]


@app.post("/api/users", status_code=status.HTTP_201_CREATED)
def create_user_account(
    payload: UserCreateRequest,
    _supervisor: User = Depends(require_roles("supervisor")),
    db: Session = Depends(get_db),
):
    role_name = payload.role.strip().lower()
    role_obj = db.query(Role).filter(Role.name == role_name).first()
    if not role_obj:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Invalid role name.")

    email_norm = payload.email.strip().lower()
    if db.query(User).filter(User.email == email_norm).first():
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="An account with this email already exists.")

    user = User(
        full_name=payload.full_name.strip(),
        email=email_norm,
        password_hash=NO_LOGIN_PASSWORD_MARKER,
        role_id=role_obj.id,
        is_active=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    user = db.query(User).options(joinedload(User.role)).filter(User.id == user.id).first()
    return _serialize_user(user)


@app.patch("/api/users/{user_id}")
def update_user_account(
    user_id: int,
    payload: UserUpdateRequest,
    supervisor: User = Depends(require_roles("supervisor")),
    db: Session = Depends(get_db),
):
    user = db.query(User).options(joinedload(User.role)).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found.")

    if payload.role is not None:
        role_name = payload.role.strip().lower()
        role_obj = db.query(Role).filter(Role.name == role_name).first()
        if not role_obj:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Invalid role name.")
        user.role_id = role_obj.id

    if payload.is_active is not None:
        if user.id == supervisor.id and not payload.is_active:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="You cannot deactivate your own account.")
        user.is_active = payload.is_active

    db.commit()
    db.refresh(user)
    user = db.query(User).options(joinedload(User.role)).filter(User.id == user.id).first()
    return _serialize_user(user)


# =====================================================================
# PERSISTED HIGHWAY INCIDENT COMMAND, UNITS, VERIFICATION & OVERRIDES
# =====================================================================

class IncidentCreateRequest(IncidentReport):
    location_label: str = Field(..., min_length=1, max_length=300)
    latitude: float = Field(..., ge=-90.0, le=90.0)
    longitude: float = Field(..., ge=-180.0, le=180.0)
    occurred_at: str = Field(..., min_length=4, max_length=64)
    reporting_channel: str = Field(default="caller")
    assigned_responder_id: int | None = None
    telemetry_provenance: dict[str, str] = Field(default_factory=dict)
    notes: str = Field(default="", max_length=2000)


class IncidentUpdateRequest(BaseModel):
    assigned_responder_id: int | None = None
    clear_responder: bool = False
    status: str | None = None
    notes: str | None = Field(default=None, max_length=2000)
    crossing: bool | None = None
    junction: bool | None = None
    traffic_signal: bool | None = None
    temperature: float | None = Field(default=None, ge=-80.0, le=140.0)
    humidity: float | None = Field(default=None, ge=1.0, le=100.0)
    visibility: float | None = Field(default=None, ge=0.0, le=50.0)
    wind_speed: float | None = Field(default=None, ge=0.0, le=150.0)
    precipitation: float | None = Field(default=None, ge=0.0, le=15.0)
    weather_condition: str | None = None
    sunrise_sunset: str | None = None
    reassess: bool = False


class IncidentVerifyRequest(BaseModel):
    vehicles_involved: int = Field(..., ge=0, le=200)
    lane_blockage: str = Field(..., description="none, shoulder, partial_lane, or full_carriageway")
    obstruction_summary: str = Field(default="", max_length=300)
    traffic_control_required: bool = False
    notes: str | None = Field(default=None, max_length=2000)


class ResponderProgressRequest(BaseModel):
    report_responder_arrival: bool = False
    arrived_unit_assignment_id: int | None = None
    start_clearance: bool = False
    report_roadway_cleared: bool = False
    notes: str | None = Field(default=None, max_length=2000)


class AssignUnitsRequest(BaseModel):
    unit_ids: list[int] = Field(..., min_length=1)
    dispatch_immediately: bool = True
    notes: str = Field(default="", max_length=500)


class UnitAssignmentActionRequest(BaseModel):
    action: Literal["dispatch", "release"]
    notes: str | None = Field(default=None, max_length=500)


class UnitStatusUpdateRequest(BaseModel):
    operational_status: Literal["standby", "out_of_service"]


class SupervisorOverrideRequest(BaseModel):
    action: Literal["reassign_responder", "reassign_unit", "correct_status", "set_escalation"]
    reason: str = Field(..., min_length=5, max_length=500)
    assigned_responder_id: int | None = None
    old_assignment_id: int | None = None
    new_unit_id: int | None = None
    status: str | None = None
    release_active_units: bool = False
    is_escalated: bool | None = None


def _as_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt


def _is_incident_delayed(inc: Incident, now_utc: datetime) -> bool:
    if inc.status == "cleared":
        return False
    created = _as_utc(inc.created_at)
    if created is None:
        return False
    if inc.status == "open" and (now_utc - created) > timedelta(minutes=15):
        return True
    disp = _as_utc(inc.dispatched_at)
    if inc.status == "dispatched" and disp and (now_utc - disp) > timedelta(minutes=30):
        return True
    return False


def _serialize_assessment(a: SeverityAssessment) -> dict:
    return {
        "id": a.id,
        "predicted_severity_level": a.predicted_severity,
        "impact_tier": a.impact_tier,
        "estimated_clearance_time": a.estimated_clearance_time,
        "dispatch_priority": a.dispatch_priority,
        "recommended_action": a.recommended_action,
        "confidence_distribution_percent": json.loads(a.confidence_json),
        "assessed_by": a.assessed_by.full_name if a.assessed_by else None,
        "created_at": a.created_at.isoformat() if a.created_at else None,
    }


def _serialize_audit(log: IncidentAuditLog) -> dict:
    return {
        "id": log.id,
        "incident_id": log.incident_id,
        "action": log.action,
        "from_status": log.from_status,
        "to_status": log.to_status,
        "detail": log.detail,
        "is_override": bool(log.is_override),
        "previous_value": log.previous_value,
        "new_value": log.new_value,
        "actor_name": log.actor.full_name if log.actor else "System",
        "created_at": log.created_at.isoformat() if log.created_at else None,
    }


def _serialize_unit(unit: ResponseUnit, active_ref: str | None = None) -> dict:
    return {
        "id": unit.id,
        "unit_code": unit.unit_code,
        "unit_type": unit.unit_type,
        "corridor_zone": unit.corridor_zone,
        "operational_status": unit.operational_status,
        "is_demo": bool(unit.is_demo),
        "active_incident_ref": active_ref,
        "created_at": unit.created_at.isoformat() if unit.created_at else None,
    }


def _serialize_unit_assignment(ua: UnitAssignment) -> dict:
    return {
        "id": ua.id,
        "incident_id": ua.incident_id,
        "unit_id": ua.unit_id,
        "unit_code": ua.unit.unit_code if ua.unit else None,
        "unit_type": ua.unit.unit_type if ua.unit else None,
        "corridor_zone": ua.unit.corridor_zone if ua.unit else None,
        "unit_operational_status": ua.unit.operational_status if ua.unit else None,
        "assignment_status": ua.assignment_status,
        "assigned_by": ua.assigned_by.full_name if ua.assigned_by else None,
        "assigned_at": ua.assigned_at.isoformat() if ua.assigned_at else None,
        "dispatched_at": ua.dispatched_at.isoformat() if ua.dispatched_at else None,
        "arrived_at": ua.arrived_at.isoformat() if ua.arrived_at else None,
        "released_at": ua.released_at.isoformat() if ua.released_at else None,
        "notes": ua.notes,
    }


def _serialize_user_ref(user: User | None) -> dict | None:
    if not user:
        return None
    return {
        "id": user.id,
        "full_name": user.full_name,
        "role": user.role.name if user.role else "",
    }


def _serialize_incident(inc: Incident, include_history: bool = False) -> dict:
    latest = inc.assessments[0] if inc.assessments else None
    try:
        provenance = json.loads(inc.telemetry_provenance or "{}")
    except Exception:
        provenance = {}

    now_utc = utcnow()
    active_units = [ua for ua in inc.unit_assignments if ua.assignment_status in ACTIVE_ASSIGNMENT_STATUSES]

    data = {
        "id": inc.id,
        "reference_code": inc.reference_code,
        "status": inc.status,
        "reporting_channel": inc.reporting_channel,
        "location_label": inc.location_label,
        "latitude": inc.latitude,
        "longitude": inc.longitude,
        "occurred_at": inc.occurred_at,
        "month": inc.month,
        "hour": inc.hour,
        "temperature": inc.temperature,
        "humidity": inc.humidity,
        "visibility": inc.visibility,
        "wind_speed": inc.wind_speed,
        "precipitation": inc.precipitation,
        "crossing": inc.crossing,
        "junction": inc.junction,
        "traffic_signal": inc.traffic_signal,
        "weather_condition": inc.weather_condition,
        "sunrise_sunset": inc.sunrise_sunset,
        "telemetry_provenance": provenance,
        "is_verified": bool(inc.is_verified),
        "verified_at": inc.verified_at.isoformat() if inc.verified_at else None,
        "responder_arrived_at": inc.responder_arrived_at.isoformat() if inc.responder_arrived_at else None,
        "vehicles_involved": inc.vehicles_involved,
        "lane_blockage": inc.lane_blockage,
        "obstruction_summary": inc.obstruction_summary,
        "traffic_control_required": bool(inc.traffic_control_required),
        "roadway_cleared_reported": bool(inc.roadway_cleared_reported),
        "is_escalated": bool(inc.is_escalated),
        "escalation_reason": inc.escalation_reason,
        "is_delayed": _is_incident_delayed(inc, now_utc),
        "notes": inc.notes,
        "reported_by": _serialize_user_ref(inc.reported_by),
        "assigned_to": _serialize_user_ref(inc.assigned_to),
        "assigned_responder": _serialize_user_ref(inc.assigned_responder),
        "active_unit_count": len(active_units),
        "unit_assignments": [_serialize_unit_assignment(ua) for ua in inc.unit_assignments],
        "latest_assessment": _serialize_assessment(latest) if latest else None,
        "dispatched_at": inc.dispatched_at.isoformat() if inc.dispatched_at else None,
        "in_clearance_at": inc.in_clearance_at.isoformat() if inc.in_clearance_at else None,
        "cleared_at": inc.cleared_at.isoformat() if inc.cleared_at else None,
        "created_at": inc.created_at.isoformat() if inc.created_at else None,
        "updated_at": inc.updated_at.isoformat() if inc.updated_at else None,
    }
    if include_history:
        data["assessments"] = [_serialize_assessment(a) for a in inc.assessments]
        data["audit_logs"] = [_serialize_audit(l) for l in inc.audit_logs]
        if latest:
            conf = json.loads(latest.confidence_json)
            classes_list = list(model.classes_)
            probs = [conf.get(f"Severity_{c}", 0.0) / 100.0 for c in classes_list]
            weather = inc.weather_condition if inc.weather_condition in known_weather_conditions else "Unknown"
            solar = inc.sunrise_sunset if inc.sunrise_sunset in ["Day", "Night", "Unknown"] else "Unknown"
            rep = IncidentReport(
                month=inc.month,
                hour=inc.hour,
                temperature=inc.temperature,
                humidity=inc.humidity,
                visibility=inc.visibility,
                wind_speed=inc.wind_speed,
                precipitation=inc.precipitation,
                crossing=inc.crossing,
                junction=inc.junction,
                traffic_signal=inc.traffic_signal,
                weather_condition=weather,
                sunrise_sunset=solar,
            )
            data["risk_analysis"] = analyze_incident_risk(rep, weather, solar, probs, classes_list)
    return data


def _load_incident_or_404(db: Session, incident_id: int) -> Incident:
    inc = (
        db.query(Incident)
        .options(
            joinedload(Incident.reported_by).joinedload(User.role),
            joinedload(Incident.assigned_to).joinedload(User.role),
            joinedload(Incident.assigned_responder).joinedload(User.role),
            joinedload(Incident.assessments).joinedload(SeverityAssessment.assessed_by),
            joinedload(Incident.audit_logs).joinedload(IncidentAuditLog.actor),
            joinedload(Incident.unit_assignments).joinedload(UnitAssignment.unit),
            joinedload(Incident.unit_assignments).joinedload(UnitAssignment.assigned_by),
        )
        .filter(Incident.id == incident_id)
        .first()
    )
    if not inc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident record not found.")
    return inc


def _validate_active_responder(db: Session, user_id: int) -> User:
    responder = (
        db.query(User)
        .join(Role)
        .options(joinedload(User.role))
        .filter(User.id == user_id, User.is_active.is_(True), Role.name == "responder")
        .first()
    )
    if not responder:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Assigned responder must be an active user with the 'responder' role.",
        )
    return responder


@app.post("/api/incidents", status_code=status.HTTP_201_CREATED)
def create_incident(
    payload: IncidentCreateRequest,
    dispatcher: User = Depends(require_roles("dispatcher")),
    db: Session = Depends(get_db),
):
    channel = payload.reporting_channel.strip().lower()
    if channel not in VALID_REPORTING_CHANNELS:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"reporting_channel must be one of: {', '.join(VALID_REPORTING_CHANNELS)}.",
        )

    responder = None
    if payload.assigned_responder_id is not None:
        responder = _validate_active_responder(db, payload.assigned_responder_id)

    prediction = run_severity_model(payload)
    now = utcnow()
    date_tag = now.strftime("%Y%m%d")

    inc = Incident(
        reference_code=f"TMP-{date_tag}-{int(now.timestamp() * 1000)}",
        reported_by_id=dispatcher.id,
        assigned_to_id=dispatcher.id,
        assigned_responder_id=responder.id if responder else None,
        reporting_channel=channel,
        location_label=payload.location_label.strip(),
        latitude=payload.latitude,
        longitude=payload.longitude,
        occurred_at=payload.occurred_at.strip(),
        month=payload.month,
        hour=payload.hour,
        temperature=payload.temperature,
        humidity=payload.humidity,
        visibility=payload.visibility,
        wind_speed=payload.wind_speed,
        precipitation=payload.precipitation,
        crossing=payload.crossing,
        junction=payload.junction,
        traffic_signal=payload.traffic_signal,
        weather_condition=payload.weather_condition,
        sunrise_sunset=payload.sunrise_sunset,
        telemetry_provenance=json.dumps(payload.telemetry_provenance),
        status="open",
        notes=payload.notes.strip(),
    )
    db.add(inc)
    db.flush()
    inc.reference_code = f"INC-{date_tag}-{inc.id:04d}"

    db.add(
        SeverityAssessment(
            incident_id=inc.id,
            assessed_by_id=dispatcher.id,
            predicted_severity=prediction["predicted_severity_level"],
            impact_tier=prediction["impact_tier"],
            estimated_clearance_time=prediction["estimated_clearance_time"],
            dispatch_priority=prediction["dispatch_priority"],
            recommended_action=prediction["recommended_action"],
            confidence_json=json.dumps(prediction["confidence_distribution_percent"]),
        )
    )

    resp_note = f" Assigned responder: {responder.full_name}." if responder else ""
    db.add(
        IncidentAuditLog(
            incident_id=inc.id,
            actor_id=dispatcher.id,
            action="CREATED",
            from_status=None,
            to_status="open",
            detail=f"Registered via {channel} with ML severity Level {prediction['predicted_severity_level']} ({prediction['dispatch_priority']}).{resp_note}",
        )
    )
    db.commit()
    db.expire_all()
    return _serialize_incident(_load_incident_or_404(db, inc.id), include_history=True)


@app.get("/api/incidents")
def list_incidents(
    status_filter: str | None = Query(default=None, alias="status"),
    severity: int | None = Query(default=None, ge=1, le=4),
    q: str | None = Query(default=None, max_length=120),
    escalated_only: bool = Query(default=False),
    delayed_only: bool = Query(default=False),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    query = (
        db.query(Incident)
        .options(
            joinedload(Incident.reported_by).joinedload(User.role),
            joinedload(Incident.assigned_to).joinedload(User.role),
            joinedload(Incident.assigned_responder).joinedload(User.role),
            joinedload(Incident.assessments).joinedload(SeverityAssessment.assessed_by),
            joinedload(Incident.unit_assignments).joinedload(UnitAssignment.unit),
            joinedload(Incident.unit_assignments).joinedload(UnitAssignment.assigned_by),
        )
        .order_by(Incident.created_at.desc(), Incident.id.desc())
    )

    role_name = current_user.role.name if current_user.role else "responder"
    if role_name == "responder":
        query = query.filter(Incident.assigned_responder_id == current_user.id)

    if status_filter and status_filter in VALID_STATUSES:
        query = query.filter(Incident.status == status_filter)
    if escalated_only:
        query = query.filter(Incident.is_escalated.is_(True))
    if q:
        pattern = f"%{q.strip()}%"
        query = query.filter(
            (Incident.location_label.ilike(pattern)) | (Incident.reference_code.ilike(pattern))
        )

    incidents = query.all()
    serialized = [_serialize_incident(inc, include_history=False) for inc in incidents]
    if severity is not None:
        serialized = [
            item for item in serialized
            if item["latest_assessment"] and item["latest_assessment"]["predicted_severity_level"] == severity
        ]
    if delayed_only:
        serialized = [item for item in serialized if item["is_delayed"]]
    return serialized


@app.get("/api/incidents/{incident_id}")
def get_incident(
    incident_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    inc = _load_incident_or_404(db, incident_id)
    role_name = current_user.role.name if current_user.role else "responder"
    if role_name == "responder" and inc.assigned_responder_id != current_user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Field Responders can only view incidents assigned to them.",
        )
    return _serialize_incident(inc, include_history=True)


@app.post("/api/incidents/{incident_id}/verify")
def verify_incident_at_scene(
    incident_id: int,
    payload: IncidentVerifyRequest,
    responder: User = Depends(require_roles("responder")),
    db: Session = Depends(get_db),
):
    inc = _load_incident_or_404(db, incident_id)
    if inc.assigned_responder_id != responder.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the assigned Field Responder can verify this incident.",
        )
    if inc.status == "cleared":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Cannot verify a cleared incident.")

    blockage = payload.lane_blockage.strip().lower()
    if blockage not in VALID_LANE_BLOCKAGES or blockage == "unverified":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="lane_blockage must be one of: none, shoulder, partial_lane, full_carriageway.",
        )

    now = utcnow()
    inc.is_verified = True
    if inc.verified_at is None:
        inc.verified_at = now
    inc.vehicles_involved = payload.vehicles_involved
    inc.lane_blockage = blockage
    inc.obstruction_summary = payload.obstruction_summary.strip()
    inc.traffic_control_required = payload.traffic_control_required
    if payload.notes is not None and payload.notes.strip():
        inc.notes = payload.notes.strip()

    db.add(
        IncidentAuditLog(
            incident_id=inc.id,
            actor_id=responder.id,
            action="VERIFIED",
            detail=(
                f"Scene verified: {payload.vehicles_involved} vehicle(s), "
                f"lane blockage='{blockage}', traffic_control={payload.traffic_control_required}."
            ),
        )
    )
    db.commit()
    db.expire_all()
    return _serialize_incident(_load_incident_or_404(db, inc.id), include_history=True)


@app.post("/api/incidents/{incident_id}/progress")
def report_responder_progress(
    incident_id: int,
    payload: ResponderProgressRequest,
    responder: User = Depends(require_roles("responder")),
    db: Session = Depends(get_db),
):
    inc = _load_incident_or_404(db, incident_id)
    if inc.assigned_responder_id != responder.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the assigned Field Responder can submit scene progress.",
        )
    if inc.status == "cleared":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Incident is already closed.")

    now = utcnow()
    old_status = inc.status
    events = []

    if payload.report_responder_arrival:
        if inc.responder_arrived_at is None:
            inc.responder_arrived_at = now
        events.append("Field Responder arrived at scene")

    if payload.arrived_unit_assignment_id is not None:
        ua = (
            db.query(UnitAssignment)
            .filter(
                UnitAssignment.id == payload.arrived_unit_assignment_id,
                UnitAssignment.incident_id == inc.id,
            )
            .first()
        )
        if not ua:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unit assignment not found for this incident.")
        if ua.assignment_status not in ("assigned", "dispatched"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Unit assignment is '{ua.assignment_status}' and cannot be marked arrived.",
            )
        unit = db.query(ResponseUnit).filter(ResponseUnit.id == ua.unit_id).with_for_update().first()
        ua.assignment_status = "arrived"
        ua.arrived_at = now
        if ua.dispatched_at is None:
            ua.dispatched_at = now
        unit.operational_status = "on_scene"
        events.append(f"Unit {unit.unit_code} arrived on scene")
        if inc.status == "dispatched":
            inc.status = "in_clearance"
            if inc.in_clearance_at is None:
                inc.in_clearance_at = now

    if payload.start_clearance:
        if inc.status == "open":
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Units must be dispatched before starting roadway clearance.",
            )
        if inc.status == "dispatched":
            inc.status = "in_clearance"
            if inc.in_clearance_at is None:
                inc.in_clearance_at = now
            events.append("Clearance operations started")

    if payload.report_roadway_cleared:
        if not inc.is_verified:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Verify the incident at the scene before reporting roadway clearance.",
            )
        inc.roadway_cleared_reported = True
        if inc.status == "dispatched":
            inc.status = "in_clearance"
            if inc.in_clearance_at is None:
                inc.in_clearance_at = now
        events.append("Roadway clearance reported (awaiting Dispatcher closure)")

    if payload.notes is not None and payload.notes.strip() and payload.notes.strip() != inc.notes:
        inc.notes = payload.notes.strip()
        events.append("Updated field progress notes")

    if not events:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="No progress update provided.")

    action_name = (
        "ROADWAY_CLEARED_REPORTED"
        if payload.report_roadway_cleared
        else ("UNIT_ARRIVED" if payload.arrived_unit_assignment_id else "FIELD_PROGRESS")
    )
    db.add(
        IncidentAuditLog(
            incident_id=inc.id,
            actor_id=responder.id,
            action=action_name,
            from_status=old_status if old_status != inc.status else None,
            to_status=inc.status if old_status != inc.status else None,
            detail="; ".join(events) + ".",
        )
    )
    db.commit()
    db.expire_all()
    return _serialize_incident(_load_incident_or_404(db, inc.id), include_history=True)


@app.patch("/api/incidents/{incident_id}")
def update_incident_by_dispatcher(
    incident_id: int,
    payload: IncidentUpdateRequest,
    dispatcher: User = Depends(require_roles("dispatcher")),
    db: Session = Depends(get_db),
):
    inc = _load_incident_or_404(db, incident_id)
    if inc.status == "cleared":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Closed incidents cannot be modified routinely; Supervisor override is required.",
        )

    changes = []
    old_status = inc.status

    if payload.clear_responder:
        if inc.assigned_responder_id is not None:
            inc.assigned_responder_id = None
            changes.append("Cleared assigned Field Responder")
    elif payload.assigned_responder_id is not None:
        resp_user = _validate_active_responder(db, payload.assigned_responder_id)
        if inc.assigned_responder_id != resp_user.id:
            inc.assigned_responder_id = resp_user.id
            changes.append(f"Assigned Field Responder: {resp_user.full_name}")

    if payload.notes is not None and payload.notes.strip() != inc.notes:
        inc.notes = payload.notes.strip()
        changes.append("Updated operational notes")

    condition_fields = (
        "crossing",
        "junction",
        "traffic_signal",
        "temperature",
        "humidity",
        "visibility",
        "wind_speed",
        "precipitation",
        "weather_condition",
        "sunrise_sunset",
    )
    condition_changed = False
    for field in condition_fields:
        val = getattr(payload, field)
        if val is not None and val != getattr(inc, field):
            setattr(inc, field, val)
            condition_changed = True

    if condition_changed:
        changes.append("Updated roadway/environmental conditions")

    if condition_changed or payload.reassess:
        report = IncidentReport(
            month=inc.month,
            hour=inc.hour,
            temperature=inc.temperature,
            humidity=inc.humidity,
            visibility=inc.visibility,
            wind_speed=inc.wind_speed,
            precipitation=inc.precipitation,
            crossing=inc.crossing,
            junction=inc.junction,
            traffic_signal=inc.traffic_signal,
            weather_condition=inc.weather_condition,
            sunrise_sunset=inc.sunrise_sunset,
        )
        prediction = run_severity_model(report)
        db.add(
            SeverityAssessment(
                incident_id=inc.id,
                assessed_by_id=dispatcher.id,
                predicted_severity=prediction["predicted_severity_level"],
                impact_tier=prediction["impact_tier"],
                estimated_clearance_time=prediction["estimated_clearance_time"],
                dispatch_priority=prediction["dispatch_priority"],
                recommended_action=prediction["recommended_action"],
                confidence_json=json.dumps(prediction["confidence_distribution_percent"]),
            )
        )
        changes.append(f"ML reassessment: Level {prediction['predicted_severity_level']} ({prediction['dispatch_priority']})")

    if payload.status is not None:
        next_status = payload.status.strip().lower()
        if next_status not in VALID_STATUSES:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Status must be one of: {', '.join(VALID_STATUSES)}.",
            )
        if next_status != inc.status:
            if next_status == "cleared":
                if inc.status not in ("in_clearance",) and not inc.roadway_cleared_reported:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        detail="Incident can only be closed after clearance operations / roadway clearance report.",
                    )
                active_units = [
                    ua for ua in inc.unit_assignments if ua.assignment_status in ACTIVE_ASSIGNMENT_STATUSES
                ]
                if active_units:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Release all active response units before closing the incident.",
                    )
                inc.status = "cleared"
                inc.cleared_at = utcnow()
                changes.append("Officially closed incident")
            elif next_status == "in_clearance" and inc.status == "dispatched":
                inc.status = "in_clearance"
                if inc.in_clearance_at is None:
                    inc.in_clearance_at = utcnow()
                changes.append("Moved status from dispatched to in_clearance")
            else:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail=f"Invalid status transition from '{inc.status}' to '{next_status}'.",
                )

    if changes:
        db.add(
            IncidentAuditLog(
                incident_id=inc.id,
                actor_id=dispatcher.id,
                action="INCIDENT_CLOSED" if (old_status != inc.status and inc.status == "cleared") else (
                    "REASSESSED" if (condition_changed or payload.reassess) else "DISPATCHER_UPDATED"
                ),
                from_status=old_status if old_status != inc.status else None,
                to_status=inc.status if old_status != inc.status else None,
                detail="; ".join(changes) + ".",
            )
        )

    db.commit()
    db.expire_all()
    return _serialize_incident(_load_incident_or_404(db, inc.id), include_history=True)


@app.delete("/api/incidents/{incident_id}")
def delete_incident_by_supervisor(
    incident_id: int,
    _supervisor: User = Depends(require_roles("supervisor")),
    db: Session = Depends(get_db),
):
    try:
        inc = db.query(Incident).filter(Incident.id == incident_id).with_for_update().first()
        if not inc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident record not found.")

        ref_code = inc.reference_code
        assignments = (
            db.query(UnitAssignment)
            .filter(UnitAssignment.incident_id == inc.id)
            .with_for_update()
            .all()
        )
        unit_ids = sorted({ua.unit_id for ua in assignments})
        locked_units = []
        if unit_ids:
            locked_units = (
                db.query(ResponseUnit)
                .filter(ResponseUnit.id.in_(unit_ids))
                .order_by(ResponseUnit.id.asc())
                .with_for_update()
                .all()
            )

        for ua in assignments:
            db.delete(ua)
        db.flush()

        for unit in locked_units:
            other_active = (
                db.query(UnitAssignment)
                .filter(
                    UnitAssignment.unit_id == unit.id,
                    UnitAssignment.assignment_status.in_(ACTIVE_ASSIGNMENT_STATUSES),
                )
                .first()
            )
            if not other_active and unit.operational_status != "out_of_service":
                unit.operational_status = "standby"

        db.delete(inc)
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise

    return {"deleted": True, "id": incident_id, "reference_code": ref_code}


# =====================================================================
# RESPONSE UNITS & ATOMIC ASSIGNMENT LIFECYCLE
# =====================================================================

@app.get("/api/units")
def list_response_units(
    _staff: User = Depends(require_roles("dispatcher", "supervisor")),
    db: Session = Depends(get_db),
):
    units = db.query(ResponseUnit).order_by(ResponseUnit.unit_type.asc(), ResponseUnit.unit_code.asc()).all()
    active_rows = (
        db.query(UnitAssignment)
        .options(joinedload(UnitAssignment.incident))
        .filter(UnitAssignment.assignment_status.in_(ACTIVE_ASSIGNMENT_STATUSES))
        .all()
    )
    active_map = {ua.unit_id: (ua.incident.reference_code if ua.incident else None) for ua in active_rows}
    return [_serialize_unit(u, active_map.get(u.id)) for u in units]


@app.patch("/api/units/{unit_id}")
def update_unit_operational_status(
    unit_id: int,
    payload: UnitStatusUpdateRequest,
    _supervisor: User = Depends(require_roles("supervisor")),
    db: Session = Depends(get_db),
):
    unit = db.query(ResponseUnit).filter(ResponseUnit.id == unit_id).with_for_update().first()
    if not unit:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Response unit not found.")
    active = (
        db.query(UnitAssignment)
        .filter(UnitAssignment.unit_id == unit.id, UnitAssignment.assignment_status.in_(ACTIVE_ASSIGNMENT_STATUSES))
        .first()
    )
    if active:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot change unit service status while it has an active incident assignment.",
        )
    unit.operational_status = payload.operational_status
    db.commit()
    db.refresh(unit)
    return _serialize_unit(unit)


@app.post("/api/incidents/{incident_id}/units")
def assign_units_to_incident(
    incident_id: int,
    payload: AssignUnitsRequest,
    dispatcher: User = Depends(require_roles("dispatcher")),
    db: Session = Depends(get_db),
):
    unique_ids = sorted(set(payload.unit_ids))
    try:
        inc = db.query(Incident).filter(Incident.id == incident_id).with_for_update().first()
        if not inc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident record not found.")
        if inc.status == "cleared":
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Cannot assign units to a closed incident.")

        # Lock units in ascending ID order to prevent deadlocks
        units = (
            db.query(ResponseUnit)
            .filter(ResponseUnit.id.in_(unique_ids))
            .order_by(ResponseUnit.id.asc())
            .with_for_update()
            .all()
        )
        if len(units) != len(unique_ids):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="One or more response units not found.")

        existing_active = (
            db.query(UnitAssignment)
            .filter(
                UnitAssignment.unit_id.in_(unique_ids),
                UnitAssignment.assignment_status.in_(ACTIVE_ASSIGNMENT_STATUSES),
            )
            .all()
        )
        busy_unit_ids = {ua.unit_id for ua in existing_active}

        for unit in units:
            if unit.operational_status != "standby" or unit.id in busy_unit_ids:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Unit {unit.unit_code} is unavailable (status: {unit.operational_status}).",
                )

        now = utcnow()
        old_status = inc.status
        assigned_codes = []
        for unit in units:
            assign_status = "dispatched" if payload.dispatch_immediately else "assigned"
            unit.operational_status = "dispatched" if payload.dispatch_immediately else "assigned"
            db.add(
                UnitAssignment(
                    incident_id=inc.id,
                    unit_id=unit.id,
                    assigned_by_id=dispatcher.id,
                    assignment_status=assign_status,
                    assigned_at=now,
                    dispatched_at=now if payload.dispatch_immediately else None,
                    notes=payload.notes.strip(),
                )
            )
            assigned_codes.append(unit.unit_code)

        if payload.dispatch_immediately and inc.status == "open":
            inc.status = "dispatched"
            if inc.dispatched_at is None:
                inc.dispatched_at = now

        db.add(
            IncidentAuditLog(
                incident_id=inc.id,
                actor_id=dispatcher.id,
                action="UNITS_DISPATCHED" if payload.dispatch_immediately else "UNITS_ASSIGNED",
                from_status=old_status if old_status != inc.status else None,
                to_status=inc.status if old_status != inc.status else None,
                detail=f"{'Dispatched' if payload.dispatch_immediately else 'Assigned'} units: {', '.join(assigned_codes)}.",
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise

    db.expire_all()
    return _serialize_incident(_load_incident_or_404(db, incident_id), include_history=True)


@app.patch("/api/unit-assignments/{assignment_id}")
def update_unit_assignment(
    assignment_id: int,
    payload: UnitAssignmentActionRequest,
    dispatcher: User = Depends(require_roles("dispatcher")),
    db: Session = Depends(get_db),
):
    try:
        ua = db.query(UnitAssignment).filter(UnitAssignment.id == assignment_id).with_for_update().first()
        if not ua:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unit assignment not found.")
        unit = db.query(ResponseUnit).filter(ResponseUnit.id == ua.unit_id).with_for_update().first()
        inc = db.query(Incident).filter(Incident.id == ua.incident_id).with_for_update().first()

        now = utcnow()
        old_inc_status = inc.status

        if payload.action == "dispatch":
            if ua.assignment_status != "assigned":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Can only dispatch an 'assigned' unit (current: {ua.assignment_status}).",
                )
            ua.assignment_status = "dispatched"
            ua.dispatched_at = now
            unit.operational_status = "dispatched"
            if inc.status == "open":
                inc.status = "dispatched"
                if inc.dispatched_at is None:
                    inc.dispatched_at = now
            detail = f"Dispatched unit {unit.unit_code}."
            audit_action = "UNIT_DISPATCHED"
        else:  # release
            if ua.assignment_status not in ACTIVE_ASSIGNMENT_STATUSES:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Unit assignment is already '{ua.assignment_status}'.",
                )
            ua.assignment_status = "released"
            ua.released_at = now
            other_active = (
                db.query(UnitAssignment)
                .filter(
                    UnitAssignment.unit_id == unit.id,
                    UnitAssignment.id != ua.id,
                    UnitAssignment.assignment_status.in_(ACTIVE_ASSIGNMENT_STATUSES),
                )
                .first()
            )
            if not other_active and unit.operational_status != "out_of_service":
                unit.operational_status = "standby"
            detail = f"Released unit {unit.unit_code} back to standby."
            audit_action = "UNIT_RELEASED"

        if payload.notes is not None and payload.notes.strip():
            ua.notes = payload.notes.strip()

        db.add(
            IncidentAuditLog(
                incident_id=inc.id,
                actor_id=dispatcher.id,
                action=audit_action,
                from_status=old_inc_status if old_inc_status != inc.status else None,
                to_status=inc.status if old_inc_status != inc.status else None,
                detail=detail,
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise

    db.expire_all()
    return _serialize_incident(_load_incident_or_404(db, ua.incident_id), include_history=True)


# =====================================================================
# SUPERVISOR EXPLICIT OVERRIDES, OVERSIGHT ANALYTICS & AUDIT LOGS
# =====================================================================

@app.post("/api/incidents/{incident_id}/override")
def supervisor_override(
    incident_id: int,
    payload: SupervisorOverrideRequest,
    supervisor: User = Depends(require_roles("supervisor")),
    db: Session = Depends(get_db),
):
    reason = payload.reason.strip()
    if len(reason) < 5:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="A meaningful override reason (at least 5 characters) is required.",
        )

    now = utcnow()
    try:
        inc = db.query(Incident).filter(Incident.id == incident_id).with_for_update().first()
        if not inc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Incident record not found.")

        old_status = inc.status
        prev_val = ""
        new_val = ""
        detail = ""

        if payload.action == "reassign_responder":
            if payload.assigned_responder_id is None:
                raise HTTPException(status_code=422, detail="assigned_responder_id is required.")
            new_resp = _validate_active_responder(db, payload.assigned_responder_id)
            old_resp = db.query(User).filter(User.id == inc.assigned_responder_id).first() if inc.assigned_responder_id else None
            prev_val = old_resp.full_name if old_resp else "Unassigned"
            new_val = new_resp.full_name
            inc.assigned_responder_id = new_resp.id
            detail = f"Supervisor reassigned Field Responder from {prev_val} to {new_val}. Reason: {reason}"

        elif payload.action == "reassign_unit":
            if payload.old_assignment_id is None or payload.new_unit_id is None:
                raise HTTPException(status_code=422, detail="old_assignment_id and new_unit_id are required.")
            old_ua = (
                db.query(UnitAssignment)
                .filter(UnitAssignment.id == payload.old_assignment_id, UnitAssignment.incident_id == inc.id)
                .with_for_update()
                .first()
            )
            if not old_ua or old_ua.assignment_status not in ACTIVE_ASSIGNMENT_STATUSES:
                raise HTTPException(status_code=409, detail="Old unit assignment is not active.")
            if old_ua.unit_id == payload.new_unit_id:
                raise HTTPException(status_code=422, detail="New unit must differ from the existing unit.")

            # Lock both units in ascending ID order to prevent deadlocks
            unit_ids_sorted = sorted([old_ua.unit_id, payload.new_unit_id])
            locked_units = (
                db.query(ResponseUnit)
                .filter(ResponseUnit.id.in_(unit_ids_sorted))
                .order_by(ResponseUnit.id.asc())
                .with_for_update()
                .all()
            )
            units_by_id = {u.id: u for u in locked_units}
            old_unit = units_by_id.get(old_ua.unit_id)
            new_unit = units_by_id.get(payload.new_unit_id)
            if not new_unit:
                raise HTTPException(status_code=404, detail="Replacement response unit not found.")

            new_unit_busy = (
                db.query(UnitAssignment)
                .filter(
                    UnitAssignment.unit_id == new_unit.id,
                    UnitAssignment.assignment_status.in_(ACTIVE_ASSIGNMENT_STATUSES),
                )
                .first()
            )
            if new_unit.operational_status != "standby" or new_unit_busy:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Replacement unit {new_unit.unit_code} is unavailable ({new_unit.operational_status}).",
                )

            # Atomic swap: preserve old assignment row, free old unit, assign new unit
            old_ua.assignment_status = "reassigned"
            old_ua.released_at = now
            old_unit.operational_status = "standby"

            db.add(
                UnitAssignment(
                    incident_id=inc.id,
                    unit_id=new_unit.id,
                    assigned_by_id=supervisor.id,
                    assignment_status="assigned",
                    assigned_at=now,
                    notes=f"Supervisor override reassignment: {reason}",
                )
            )
            new_unit.operational_status = "assigned"

            prev_val = f"Unit {old_unit.unit_code} (assignment #{old_ua.id})"
            new_val = f"Unit {new_unit.unit_code}"
            detail = f"Supervisor reassigned response unit from {old_unit.unit_code} to {new_unit.unit_code}. Reason: {reason}"

        elif payload.action == "correct_status":
            if not payload.status or payload.status.strip().lower() not in VALID_STATUSES:
                raise HTTPException(status_code=422, detail=f"status must be one of: {', '.join(VALID_STATUSES)}.")
            next_status = payload.status.strip().lower()
            if next_status == inc.status:
                raise HTTPException(status_code=422, detail=f"Incident is already in '{next_status}' status.")

            released_codes = []
            if next_status == "cleared":
                active_uas = (
                    db.query(UnitAssignment)
                    .filter(
                        UnitAssignment.incident_id == inc.id,
                        UnitAssignment.assignment_status.in_(ACTIVE_ASSIGNMENT_STATUSES),
                    )
                    .with_for_update()
                    .all()
                )
                if active_uas and not payload.release_active_units:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Active response units remain assigned. Explicitly confirm release_active_units=true to close.",
                    )
                if active_uas:
                    u_ids = sorted({ua.unit_id for ua in active_uas})
                    locked_units = (
                        db.query(ResponseUnit)
                        .filter(ResponseUnit.id.in_(u_ids))
                        .order_by(ResponseUnit.id.asc())
                        .with_for_update()
                        .all()
                    )
                    u_map = {u.id: u for u in locked_units}
                    for ua in active_uas:
                        ua.assignment_status = "released"
                        ua.released_at = now
                        u = u_map[ua.unit_id]
                        if u.operational_status != "out_of_service":
                            u.operational_status = "standby"
                        released_codes.append(u.unit_code)
                inc.cleared_at = now
            elif next_status == "dispatched" and inc.dispatched_at is None:
                inc.dispatched_at = now
            elif next_status == "in_clearance" and inc.in_clearance_at is None:
                inc.in_clearance_at = now

            prev_val = f"status={old_status}" + (f", active_units={released_codes}" if released_codes else "")
            new_val = f"status={next_status}" + (", released_units=" + ",".join(released_codes) if released_codes else "")
            inc.status = next_status
            release_note = f" Released active units: {', '.join(released_codes)}." if released_codes else ""
            detail = f"Supervisor status correction ({old_status} -> {next_status}).{release_note} Reason: {reason}"

        elif payload.action == "set_escalation":
            if payload.is_escalated is None:
                raise HTTPException(status_code=422, detail="is_escalated boolean is required.")
            prev_val = f"is_escalated={bool(inc.is_escalated)}"
            new_val = f"is_escalated={bool(payload.is_escalated)}"
            inc.is_escalated = payload.is_escalated
            inc.escalation_reason = reason if payload.is_escalated else ""
            verb = "Escalated" if payload.is_escalated else "De-escalated"
            detail = f"Supervisor {verb.lower()} incident. Reason: {reason}"

        db.add(
            IncidentAuditLog(
                incident_id=inc.id,
                actor_id=supervisor.id,
                action="SUPERVISOR_OVERRIDE",
                from_status=old_status if old_status != inc.status else None,
                to_status=inc.status if old_status != inc.status else None,
                detail=detail,
                is_override=True,
                previous_value=prev_val,
                new_value=new_val,
            )
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise

    db.expire_all()
    return _serialize_incident(_load_incident_or_404(db, incident_id), include_history=True)


@app.get("/api/analytics/summary")
def analytics_summary(
    _supervisor: User = Depends(require_roles("supervisor")),
    db: Session = Depends(get_db),
):
    incidents = (
        db.query(Incident)
        .options(
            joinedload(Incident.assessments),
            joinedload(Incident.assigned_to).joinedload(User.role),
        )
        .all()
    )
    by_status = {s: 0 for s in VALID_STATUSES}
    by_severity = {"1": 0, "2": 0, "3": 0, "4": 0}
    now_utc = utcnow()
    delayed_count = 0
    escalated_count = 0

    for inc in incidents:
        by_status[inc.status] = by_status.get(inc.status, 0) + 1
        if _is_incident_delayed(inc, now_utc):
            delayed_count += 1
        if inc.is_escalated:
            escalated_count += 1
        if inc.assessments:
            sev = str(inc.assessments[0].predicted_severity)
            by_severity[sev] = by_severity.get(sev, 0) + 1

    units = db.query(ResponseUnit).all()
    unit_by_status = {s: 0 for s in VALID_UNIT_STATUSES}
    unit_by_type = {}
    for u in units:
        unit_by_status[u.operational_status] = unit_by_status.get(u.operational_status, 0) + 1
        t_bucket = unit_by_type.setdefault(u.unit_type, {"total": 0, "standby": 0, "deployed": 0, "out_of_service": 0})
        t_bucket["total"] += 1
        if u.operational_status == "standby":
            t_bucket["standby"] += 1
        elif u.operational_status == "out_of_service":
            t_bucket["out_of_service"] += 1
        else:
            t_bucket["deployed"] += 1

    dispatchers = (
        db.query(User)
        .join(Role)
        .options(joinedload(User.role))
        .filter(Role.name == "dispatcher")
        .order_by(User.full_name.asc())
        .all()
    )
    dispatcher_workload = []
    for d in dispatchers:
        owned = [i for i in incidents if i.assigned_to_id == d.id]
        dispatcher_workload.append({
            "user_id": d.id,
            "full_name": d.full_name,
            "is_active": d.is_active,
            "active_incidents": sum(1 for i in owned if i.status != "cleared"),
            "total_incidents": len(owned),
        })

    high_sev_incidents = [
        inc for inc in incidents
        if inc.assessments and inc.assessments[0].predicted_severity in (3, 4)
    ]
    risk_trends = {
        "high_severity_total": len(high_sev_incidents),
        "junction_count": sum(1 for i in high_sev_incidents if i.junction),
        "nighttime_count": sum(1 for i in high_sev_incidents if i.sunrise_sunset == "Night"),
        "adverse_weather_count": sum(
            1 for i in high_sev_incidents
            if i.weather_condition not in ("Fair", "Clear", "Unknown")
            or (i.precipitation is not None and i.precipitation > 0)
        ),
        "low_visibility_count": sum(
            1 for i in high_sev_incidents if i.visibility is not None and i.visibility < 5.0
        ),
        "lane_blockage_count": sum(
            1 for i in high_sev_incidents if i.lane_blockage in ("partial_lane", "full_carriageway")
        ),
    }

    return {
        "total_incidents": len(incidents),
        "active_incidents": sum(1 for i in incidents if i.status != "cleared"),
        "delayed_incidents": delayed_count,
        "escalated_incidents": escalated_count,
        "total_assessments": db.query(SeverityAssessment).count(),
        "active_users": db.query(User).filter(User.is_active.is_(True)).count(),
        "by_status": by_status,
        "by_severity": by_severity,
        "risk_trends": risk_trends,
        "unit_utilization": {
            "total_units": len(units),
            "by_status": unit_by_status,
            "by_type": unit_by_type,
        },
        "dispatcher_workload": dispatcher_workload,
    }


@app.get("/api/audit-logs")
def list_audit_logs(
    overrides_only: bool = Query(default=False),
    limit: int = Query(default=100, ge=1, le=500),
    _supervisor: User = Depends(require_roles("supervisor")),
    db: Session = Depends(get_db),
):
    query = (
        db.query(IncidentAuditLog)
        .options(
            joinedload(IncidentAuditLog.actor),
            joinedload(IncidentAuditLog.incident),
        )
        .order_by(IncidentAuditLog.created_at.desc(), IncidentAuditLog.id.desc())
    )
    if overrides_only:
        query = query.filter(IncidentAuditLog.is_override.is_(True))
    logs = query.limit(limit).all()
    out = []
    for l in logs:
        item = _serialize_audit(l)
        item["incident_ref"] = l.incident.reference_code if l.incident else None
        out.append(item)
    return out