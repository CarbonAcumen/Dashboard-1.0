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


def trade_log(content: bytes) -> list:
    """Individual transfers from the 'LCFS Credit Transactions Log' sheet:
    [date completed, $/t, credits, transfer type 1/2/3 (0 if not given)],
    from January 1 of last year, $1+ only."""
    sheets = pd.read_excel(io.BytesIO(content), sheet_name=None, header=None)
    name = next(n for n in sheets if "transactions log" in n.lower())
    raw = sheets[name]
    hdr = next(i for i in range(10) if any("price" in str(v).lower() for v in raw.iloc[i]))
    cols = [str(c).strip().lower() for c in raw.iloc[hdr]]
    df = raw.iloc[hdr + 1:].copy()
    df.columns = cols
    find = lambda *keys: next(c for c in cols if all(k in c for k in keys))
    date = pd.to_datetime(df[find("date", "completed")], errors="coerce")
    price = pd.to_numeric(df[find("price")], errors="coerce")
    vol = pd.to_numeric(df[find("volume")], errors="coerce")
    typ = df[find("type")].astype(str).str.extract(r"(\d)")[0].fillna("0").astype(int)
    t = pd.DataFrame({"date": date, "price": price, "volume": vol, "type": typ}).dropna(subset=["date", "price", "volume"])
    t = t[(t["price"] >= 1) & (t["volume"] > 0) & (t["date"] >= pd.Timestamp(pd.Timestamp.today().year - 1, 1, 1))].sort_values("date")
    return [[d.strftime("%Y-%m-%d"), round(float(p), 2), int(v), int(k)] for d, p, v, k in zip(t["date"], t["price"], t["volume"], t["type"])]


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
    try:
        payload["trades"] = trade_log(content)
    except Exception as e:  # keep the weekly averages if the log sheet changes
        print(f"  ! CARB transactions log: {e}")
    write_json("lcfs", payload)
    quarterly(cfg)


NG_GROUPS = [("negative_ci", r"dairy|swine|manure|animal"), ("fossil", r"fossil"),
             ("other_rng", r"landfill|digestion|waste ?water|sludge")]


def natural_gas(content: bytes) -> dict:
    """Natural gas used as vehicle fuel, by feedstock: negative-CI RNG (dairy and
    swine manure), other RNG (landfill, wastewater, food waste) and fossil gas.
    {volume|credits|deficits: {group: [[quarter end, value], ...]}}. Volumes in dge.

    The 'FeedStock' tab starts in 2021; the archive tab fills in 2011-2020."""
    sheets = pd.read_excel(io.BytesIO(content), sheet_name=None, header=None)
    current = next(n for n in sheets if n.strip().lower() == "feedstock")
    archive = next((n for n in sheets if re.match(r"feedstock\s*2011", n.strip(), re.I)), None)
    out = {k: {g: {} for g, _ in NG_GROUPS} for k in ("volume", "credits", "deficits")}
    for name in filter(None, (archive, current)):
        sections = parse_sheet(sheets[name])
        for key, title in (("volume", "Total Volume"), ("credits", "Credits"), ("deficits", "Deficits")):
            tab = {g: {} for g, _ in NG_GROUPS}
            for label, rows in sections[title].items():
                if not re.match(r"NG\b|North American|High-Solids|Dairy", label):
                    continue
                group = next((g for g, pat in NG_GROUPS if re.search(pat, label, re.I)), None)
                if group is None:
                    raise ValueError(f"unknown natural gas feedstock: {label}")
                for d, v in rows:
                    tab[group][d] = tab[group].get(d, 0) + v
            for g in tab:
                out[key][g].update(tab[g])   # the current tab wins where both cover a quarter
    return {k: {g: sorted([d, v] for d, v in m.items()) for g, m in groups.items()} for k, groups in out.items()}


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
    try:
        ng = natural_gas(content)
    except Exception as e:  # keep the fuel totals if the feedstock tabs change
        print(f"  ! CARB feedstock tab: {e}")
        ng = None
    write_json("lcfs_quarterly", {"source": f"CARB LCFS Reporting Tool quarterly summary ({links[0]})",
                                  "program": "California LCFS", "units": "credits/deficits in t CO2e; volumes in gal, dge, gge or kWh",
                                  "sections": sec, "natural_gas": ng})


if __name__ == "__main__":
    main()
