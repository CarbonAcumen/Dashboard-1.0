"""Shared helpers: config loading and JSON output for the dashboard."""
from __future__ import annotations

import datetime as dt
import json
import math
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "dashboard" / "data"
MANUAL_DIR = ROOT / "manual"


def load_config() -> dict:
    with open(Path(__file__).with_name("config.yaml")) as f:
        return yaml.safe_load(f)


def _clean(v):
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return None
    if isinstance(v, (dt.date, dt.datetime)):
        return v.strftime("%Y-%m-%d")
    return v


def series_from_df(df, date_col: str, value_col: str) -> list[list]:
    """[[YYYY-MM-DD, value], ...] sorted by date, NaNs dropped."""
    out = []
    for d, v in zip(df[date_col], df[value_col]):
        v = _clean(float(v)) if v is not None else None
        if v is None:
            continue
        out.append([_clean(d) if not isinstance(d, str) else d[:10], round(v, 6)])
    out.sort(key=lambda r: r[0])
    return out


def write_json(name: str, payload: dict) -> Path:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    payload = {"updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), **payload}
    path = DATA_DIR / f"{name}.json"
    path.write_text(json.dumps(payload, separators=(",", ":"), default=_clean))
    print(f"  wrote {path.relative_to(ROOT)} ({path.stat().st_size/1024:.0f} KB)")
    return path


def start_date(cfg: dict) -> dt.date:
    return dt.date.today() - dt.timedelta(days=int(365.25 * cfg.get("lookback_years", 5)))
