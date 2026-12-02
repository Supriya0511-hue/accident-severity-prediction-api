"""
Accident-Prone Time Detector Module (Historical Analytics)
----------------------------------------------------------
Independent FastAPI router that analyzes historical accident records from
Us_Accidents.csv for the five supported RoadWise AI states (CA, FL, TX, SC, NY)
and available historical years.

Uses historical accident records only (never ML model predictions).
"""

from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, List, Optional

import pandas as pd
from fastapi import APIRouter, Depends, HTTPException, Query

from auth import get_current_officer
from models import Officer

router = APIRouter(prefix="/time-detector", tags=["Accident-Prone Time Detector"])

BASE_DIR = Path(__file__).resolve().parent
SUMMARY_DATASET_PATH = BASE_DIR / "data" / "time_detector_summary.csv.gz"

FIVE_STATES = {
    "CA": "California",
    "FL": "Florida",
    "TX": "Texas",
    "SC": "South Carolina",
    "NY": "New York",
}

DAY_NAMES = [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
]

TIME_INTERVALS = [
    ("Late Night (00:00 – 03:59)", 0, 3),
    ("Early Morning (04:00 – 07:59)", 4, 7),
    ("Morning Rush (08:00 – 11:59)", 8, 11),
    ("Midday (12:00 – 15:59)", 12, 15),
    ("Evening Rush (16:00 – 19:59)", 16, 19),
    ("Night (20:00 – 23:59)", 20, 23),
]

VALID_DAY_TYPES = {"all", "weekdays", "weekends"}


def _format_hour_12(hour: int) -> str:
    if hour == 0:
        return "12 AM"
    if hour < 12:
        return f"{hour} AM"
    if hour == 12:
        return "12 PM"
    return f"{hour - 12} PM"


@lru_cache(maxsize=1)
def load_historical_dataset() -> pd.DataFrame:
    """
    Load and cache the pre-aggregated historical accident summary dataset once in memory,
    restricted to the five supported RoadWise AI states.
    """
    if not SUMMARY_DATASET_PATH.exists():
        raise RuntimeError(f"Historical summary dataset not found at {SUMMARY_DATASET_PATH}")

    df = pd.read_csv(SUMMARY_DATASET_PATH, compression="gzip", keep_default_na=False)

    df["State"] = df["State"].astype(str).str.strip().str.upper()
    df = df[df["State"].isin(FIVE_STATES.keys())].copy()

    df["Weather_Condition"] = df["Weather_Condition"].astype(str).str.strip()
    df.loc[df["Weather_Condition"] == "", "Weather_Condition"] = "Unknown"

    df["Sunrise_Sunset"] = df["Sunrise_Sunset"].astype(str).str.strip()
    df.loc[df["Sunrise_Sunset"] == "", "Sunrise_Sunset"] = "Unknown"

    df["year"] = df["year"].astype(int)
    df["day_of_week"] = df["day_of_week"].astype(int)  # 0=Monday .. 6=Sunday
    df["hour"] = df["hour"].astype(int)  # 0 .. 23
    df["count"] = df["count"].astype(int)
    df["first_seen_order"] = df["first_seen_order"].astype(int)
    df["is_weekend"] = df["day_of_week"] >= 5

    return df


def _build_concise_insights(
    total_accidents: int,
    filtered: pd.DataFrame,
    daily_frequency: List[Dict[str, Any]],
    peak_interval_info: Dict[str, Any],
    peak_cell: Dict[str, Any],
    weather_items: List[Dict[str, Any]],
    lighting_items: List[Dict[str, Any]],
) -> Dict[str, List[str]]:
    if total_accidents == 0:
        return {
            "insights": [
                "No historical accident records exist for the selected state and year."
            ],
            "recommendations": [
                "Select All Years or another day-type filter to inspect available historical patterns."
            ],
        }

    insights: List[str] = []
    recommendations: List[str] = []

    # 1. Peak day + hour hotspot (avoids repeating single summary card values)
    if peak_cell["count"] > 0:
        insights.append(
            f"{peak_cell['day']}s at {_format_hour_12(peak_cell['hour'])} record the single highest hourly concentration."
        )

    # 2. Peak period share
    interval_pct = round((peak_interval_info["count"] / total_accidents) * 100, 1)
    short_period = peak_interval_info["label"].split("(")[0].strip()
    insights.append(
        f"{short_period} hours account for {interval_pct}% of all recorded accidents."
    )

    # 3. Second-busiest day (if sufficient data)
    if total_accidents >= 10:
        sorted_days = sorted(daily_frequency, key=lambda d: d["count"], reverse=True)
        if len(sorted_days) >= 2 and sorted_days[1]["count"] > 0:
            insights.append(
                f"{sorted_days[1]['day']} is the second-busiest day of the week."
            )

    # 4. Top weather condition during peak hours
    top_weather = next(
        (w for w in weather_items if w["condition"] != "Unknown"),
        weather_items[0] if weather_items else None,
    )
    if top_weather and total_accidents >= 5:
        insights.append(
            f"{top_weather['condition']} weather is recorded in {top_weather['percentage']}% of peak-hour accidents."
        )

    # 5. Lighting pattern during peak hours
    known_lighting = [l for l in lighting_items if l["condition"] in ("Day", "Night")]
    if known_lighting and total_accidents >= 5:
        top_light = known_lighting[0]
        light_desc = "Daylight" if top_light["condition"] == "Day" else "Nighttime low-light"
        insights.append(
            f"{light_desc} conditions account for {top_light['percentage']}% of peak-hour accidents."
        )

    # Cap to maximum 5 concise insights
    insights = insights[:5]

    # Concise, data-supported traffic police recommendations
    if peak_cell["count"] > 0:
        recommendations.append(
            f"Prioritize patrol presence on {peak_cell['day']}s around {_format_hour_12(peak_cell['hour'])}."
        )
    recommendations.append(
        f"Increase intersection monitoring during {short_period.lower()} peak hours."
    )
    if top_weather and top_weather["condition"] not in ("Fair", "Clear", "Unknown"):
        recommendations.append(
            f"Issue targeted traffic advisories when {top_weather['condition'].lower()} conditions coincide with peak hours."
        )
    if known_lighting and known_lighting[0]["condition"] == "Night":
        recommendations.append(
            "Enhance street-lighting visibility checks and reflective signage during peak night hours."
        )
    elif known_lighting:
        recommendations.append(
            "Optimize daytime signal timing along high-volume corridors during peak hours."
        )

    return {"insights": insights, "recommendations": recommendations[:4]}


@router.get("/options")
def get_time_detector_options(
    state: str = Query(default="CA", description="One of the 5 supported states: CA, FL, TX, SC, NY"),
    current_officer: Officer = Depends(get_current_officer),
) -> Dict[str, Any]:
    """Return the 5 supported states and available historical years with records."""
    df = load_historical_dataset()

    norm_state = (state or "CA").strip().upper()
    if norm_state not in FIVE_STATES:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported state '{state}'. Supported states: {', '.join(FIVE_STATES.keys())}.",
        )

    state_counts = df.groupby("State")["count"].sum()
    states = [
        {
            "code": code,
            "name": name,
            "count": int(state_counts.get(code, 0)),
        }
        for code, name in FIVE_STATES.items()
    ]

    state_df = df[df["State"] == norm_state]
    year_counts = state_df.groupby("year")["count"].sum()
    years = [
        {"year": int(yr), "count": int(cnt)}
        for yr, cnt in sorted(year_counts.items(), key=lambda x: x[0], reverse=True)
        if int(cnt) > 0
    ]

    return {
        "states": states,
        "years": years,
        "selected_state": norm_state,
    }


@router.get("/analysis")
def get_accident_time_analysis(
    state: str = Query(default="CA", description="One of CA, FL, TX, SC, NY"),
    year: str = Query(default="ALL", description="4-digit historical year or ALL"),
    day_type: str = Query(default="all", description="all | weekdays | weekends"),
    current_officer: Officer = Depends(get_current_officer),
) -> Dict[str, Any]:
    """
    Analyze historical accident frequency by hour, day of week, 7x24 heatmap,
    and peak-hour weather/lighting conditions for the selected state and year.
    """
    norm_state = (state or "CA").strip().upper()
    if norm_state not in FIVE_STATES:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported state '{state}'. Supported states: {', '.join(FIVE_STATES.keys())}.",
        )

    norm_day_type = (day_type or "all").strip().lower()
    if norm_day_type not in VALID_DAY_TYPES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid day_type '{day_type}'. Must be one of: all, weekdays, weekends.",
        )

    norm_year = (year or "ALL").strip().upper()
    parsed_year: Optional[int] = None
    if norm_year != "ALL":
        try:
            parsed_year = int(norm_year)
        except ValueError as exc:
            raise HTTPException(
                status_code=400,
                detail=f"Invalid year '{year}'. Expected a 4-digit year or ALL.",
            ) from exc

    df = load_historical_dataset()
    mask = df["State"] == norm_state
    if parsed_year is not None:
        mask &= df["year"] == parsed_year
    if norm_day_type == "weekdays":
        mask &= ~df["is_weekend"]
    elif norm_day_type == "weekends":
        mask &= df["is_weekend"]

    filtered = df.loc[mask]
    total_accidents = int(filtered["count"].sum())

    # Hourly frequency (0..23)
    hour_counts_series = filtered.groupby("hour")["count"].sum() if total_accidents > 0 else pd.Series(dtype=int)
    hourly_frequency = [
        {
            "hour": h,
            "label": _format_hour_12(h),
            "range_label": f"{_format_hour_12(h)} ({h:02d}:00–{h:02d}:59)",
            "count": int(hour_counts_series.get(h, 0)),
        }
        for h in range(24)
    ]

    # Daily frequency (Monday..Sunday)
    day_counts_series = filtered.groupby("day_of_week")["count"].sum() if total_accidents > 0 else pd.Series(dtype=int)
    daily_frequency = [
        {
            "day_index": idx,
            "day": DAY_NAMES[idx],
            "count": int(day_counts_series.get(idx, 0)),
        }
        for idx in range(7)
    ]

    # Day vs Hour heatmap (7x24) from the exact same filtered records
    heatmap_matrix = [[0 for _ in range(24)] for _ in range(7)]
    max_cell_count = 0
    peak_cell = {"day": "N/A", "day_index": None, "hour": None, "count": 0}
    if total_accidents > 0:
        grouped = filtered.groupby(["day_of_week", "hour"])["count"].sum()
        for (d_idx, hr), cnt in grouped.items():
            c_int = int(cnt)
            d_int = int(d_idx)
            h_int = int(hr)
            heatmap_matrix[d_int][h_int] = c_int
            if c_int > max_cell_count:
                max_cell_count = c_int
                peak_cell = {
                    "day": DAY_NAMES[d_int],
                    "day_index": d_int,
                    "hour": h_int,
                    "count": c_int,
                }

    heatmap_rows = [
        {
            "day": DAY_NAMES[idx],
            "day_index": idx,
            "hours": heatmap_matrix[idx],
        }
        for idx in range(7)
    ]

    if total_accidents > 0:
        peak_hour_entry = max(hourly_frequency, key=lambda x: x["count"])
        peak_day_entry = max(daily_frequency, key=lambda x: x["count"])

        interval_counts = []
        for label, start_h, end_h in TIME_INTERVALS:
            cnt = sum(hourly_frequency[h]["count"] for h in range(start_h, end_h + 1))
            interval_counts.append(
                {
                    "label": label,
                    "start_hour": start_h,
                    "end_hour": end_h,
                    "count": cnt,
                }
            )
        peak_interval_entry = max(interval_counts, key=lambda x: x["count"])

        sorted_hours = sorted(hourly_frequency, key=lambda x: x["count"], reverse=True)
        peak_hours_list = [h["hour"] for h in sorted_hours[:3] if h["count"] > 0]
        peak_subset = filtered[filtered["hour"].isin(peak_hours_list)]
        peak_subset_total = int(peak_subset["count"].sum())

        weather_agg = (
            peak_subset.groupby("Weather_Condition")
            .agg(count=("count", "sum"), first_seen=("first_seen_order", "min"))
            .sort_values(by=["count", "first_seen"], ascending=[False, True])
            .head(5)
        )
        weather_items = [
            {
                "condition": str(cond),
                "count": int(row["count"]),
                "percentage": round((int(row["count"]) / peak_subset_total) * 100, 1)
                if peak_subset_total > 0
                else 0.0,
            }
            for cond, row in weather_agg.iterrows()
        ]

        lighting_agg = (
            peak_subset.groupby("Sunrise_Sunset")
            .agg(count=("count", "sum"), first_seen=("first_seen_order", "min"))
            .sort_values(by=["count", "first_seen"], ascending=[False, True])
        )
        lighting_items = [
            {
                "condition": str(cond),
                "count": int(row["count"]),
                "percentage": round((int(row["count"]) / peak_subset_total) * 100, 1)
                if peak_subset_total > 0
                else 0.0,
            }
            for cond, row in lighting_agg.iterrows()
        ]
    else:
        peak_hour_entry = {"hour": None, "label": "N/A", "range_label": "N/A", "count": 0}
        peak_day_entry = {"day_index": None, "day": "N/A", "count": 0}
        peak_interval_entry = {"label": "N/A", "start_hour": None, "end_hour": None, "count": 0}
        peak_hours_list = []
        peak_subset_total = 0
        weather_items = []
        lighting_items = []

    narrative = _build_concise_insights(
        total_accidents=total_accidents,
        filtered=filtered,
        daily_frequency=daily_frequency,
        peak_interval_info=peak_interval_entry,
        peak_cell=peak_cell,
        weather_items=weather_items,
        lighting_items=lighting_items,
    )

    return {
        "filters": {
            "state": norm_state,
            "state_name": FIVE_STATES[norm_state],
            "year": parsed_year if parsed_year is not None else "ALL",
            "day_type": norm_day_type,
        },
        "summary": {
            "total_accidents": total_accidents,
            "peak_hour": peak_hour_entry,
            "peak_day": peak_day_entry,
            "peak_interval": peak_interval_entry,
        },
        "hourly_frequency": hourly_frequency,
        "daily_frequency": daily_frequency,
        "heatmap": {
            "rows": heatmap_rows,
            "max_cell_count": max_cell_count,
            "peak_cell": peak_cell,
        },
        "peak_hours_analysis": {
            "peak_hours": peak_hours_list,
            "peak_hours_labels": [_format_hour_12(h) for h in peak_hours_list],
            "total_peak_hour_accidents": peak_subset_total,
            "weather_conditions": weather_items,
            "lighting_conditions": lighting_items,
        },
        "insights": narrative["insights"],
        "recommendations": narrative["recommendations"],
    }
