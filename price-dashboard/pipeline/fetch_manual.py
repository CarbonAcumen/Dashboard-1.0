"""Licensed prices you can't pull for free (ICE RIN futures, ICE LCFS futures,
broker quotes, assessments) go in manual/*.csv. This turns them into JSON.

CSV format (one row per date per contract):
    date,contract,price
    2026-12-18,D6 RIN 2026 (ICE),1.12
    2026-12-18,LCFS Dec26 (ICE),68.50
"""
from __future__ import annotations

import pandas as pd

from common import MANUAL_DIR, series_from_df, write_json


def main():
    frames = []
    for p in sorted(MANUAL_DIR.glob("*.csv")):
        df = pd.read_csv(p)
        df.columns = [c.strip().lower() for c in df.columns]
        if not {"date", "contract", "price"} <= set(df.columns):
            print(f"  ! skipping {p.name}: needs date,contract,price columns")
            continue
        df["date"] = pd.to_datetime(df["date"], errors="coerce")
        df["price"] = pd.to_numeric(df["price"], errors="coerce")
        frames.append(df.dropna(subset=["date", "price"]))
    items = []
    if frames:
        all_ = pd.concat(frames).drop_duplicates(["date", "contract"], keep="last")
        for name, g in all_.groupby("contract"):
            items.append({"name": name, "series": series_from_df(g, "date", "price")})
    write_json("manual", {"source": "Your uploads in manual/*.csv", "items": items})


if __name__ == "__main__":
    main()
