"""EIA weekly fundamentals (stocks, ethanol output, refinery runs). Free key:
https://www.eia.gov/opendata/ -> set EIA_API_KEY. Skipped if the key is missing."""
from __future__ import annotations

import os

import pandas as pd
import requests

from common import load_config, series_from_df, start_date, write_json


def main():
    key = os.environ.get("EIA_API_KEY")
    if not key:
        print("  - EIA_API_KEY not set; skipping EIA fundamentals")
        return
    cfg = load_config()
    start = start_date(cfg).isoformat()
    items = []
    for s in cfg["eia"]["series"]:
        r = requests.get(f"https://api.eia.gov/v2/seriesid/{s['id']}",
                         params={"api_key": key, "start": start}, timeout=60)
        r.raise_for_status()
        data = r.json()["response"]["data"]
        df = pd.DataFrame(data)
        if df.empty:
            print(f"  ! no EIA data for {s['id']}")
            continue
        df["date"] = pd.to_datetime(df["period"])
        df["value"] = pd.to_numeric(df["value"], errors="coerce")
        df = df[df["date"] >= pd.Timestamp(start)]
        items.append({**s, "series": series_from_df(df, "date", "value")})
    write_json("eia", {"source": "U.S. Energy Information Administration", "items": items})


if __name__ == "__main__":
    main()
