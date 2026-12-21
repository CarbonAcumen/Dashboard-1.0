"""California LCFS credit prices from CARB's weekly credit transfer reports (free).

CARB posts an Excel/PDF each week with the volume-weighted average credit price.
This scrapes the report list, reads the newest workbook, and keeps the full
history it contains. If CARB changes its page layout, drop a CSV in
manual/ instead (see manual/README.md) and the dashboard will use that.
"""
from __future__ import annotations

import io
import re
from urllib.parse import urljoin

import pandas as pd
import requests

from common import load_config, series_from_df, write_json
from quarterly import parse_sheet

UA = {"User-Agent": "Mozilla/5.0 (price-dashboard)"}


def find_workbooks(page_url: str) -> list[str]:
    html = requests.get(page_url, headers=UA, timeout=60).text
    links = re.findall(r'href="([^"]+\.xlsx?)"', html, flags=re.I)
    return [urljoin(page_url, l) for l in links]


def parse_workbook(content: bytes) -> pd.DataFrame:
    """Read the 'Weekly Average Credit Price' sheet: week, all-transfer average,
    Type 1 average (trades done within 10 days, closest to spot), and volume."""
    sheets = pd.read_excel(io.BytesIO(content), sheet_name=None, header=None)
    name = next((n for n in sheets if "weekly average" in n.lower()), None)
    if name is None:
        raise ValueError(f"no 'Weekly Average Credit Price' sheet in {list(sheets)}")
    raw = sheets[name]
    hdr = next(i for i in range(min(len(raw), 20)) if "week" in str(raw.iloc[i, 0]).lower())
    df = raw.iloc[hdr + 1:].copy()
    df.columns = [re.sub(r"\s+", " ", str(c)).strip().lower() for c in raw.iloc[hdr]]

    def col(*pats):
        return next((c for c in df.columns if all(re.search(p, c) for p in pats)), None)

    out = pd.DataFrame({"date": pd.to_datetime(df[df.columns[0]], errors="coerce")})
    out["price"] = pd.to_numeric(df[col("^weekly average")], errors="coerce")
    if col("type 1", "average"):
        out["type1"] = pd.to_numeric(df[col("type 1", "average")], errors="coerce")
    if col("^total volume"):
        out["volume"] = pd.to_numeric(df[col("^total volume")], errors="coerce")
    return out.dropna(subset=["date", "price"])


def main():
    cfg = load_config()["lcfs"]
    workbooks = find_workbooks(cfg["carb_reports_page"])
    if not workbooks:
        raise SystemExit("No CARB workbook links found; use manual/lcfs_prices.csv instead.")
    content = requests.get(workbooks[0], headers=UA, timeout=120).content
    df = parse_workbook(content)
    payload = {"source": f"CARB LCFS credit transfer reports ({workbooks[0]})",
               "units": "$/credit (1 credit = 1 tonne CO2e), weekly average; week starts Monday",
               "price": series_from_df(df, "date", "price")}
    for k in ("type1", "volume"):
        if k in df:
            payload[k] = series_from_df(df.dropna(subset=[k]), "date", k)
    write_json("lcfs", payload)
    quarterly(cfg)


def quarterly(cfg):
    """CARB LRT quarterly summary: credits and deficits by fuel, bank, volumes, CI."""
    links = find_workbooks(cfg["carb_quarterly_page"])
    links = [l for l in links if "quarterlysummary" in l.lower()]
    if not links:
        print("  ! no CARB quarterly workbook found")
        return
    content = requests.get(links[0], headers=UA, timeout=120).content
    raw = pd.read_excel(io.BytesIO(content), sheet_name="Fuels", header=None)
    sec = parse_sheet(raw)
    write_json("lcfs_quarterly", {"source": f"CARB LCFS Reporting Tool quarterly summary ({links[0]})",
                                  "program": "California LCFS", "units": "credits/deficits in t CO2e; volumes in gal, dge, gge or kWh",
                                  "sections": sec})


if __name__ == "__main__":
    main()
