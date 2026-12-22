"""California refinery fundamentals from the California Energy Commission's
Weekly Fuels Watch (https://www.energy.ca.gov/media/6522): weekly refinery
crude input, production and stocks of gasoline, diesel and jet, in thousand
barrels. The workbook's address changes with each upload, so it is found on
the CEC page each run.
"""
from __future__ import annotations

import io
import re
from urllib.parse import urljoin

import pandas as pd
import requests

from common import load_config, series_from_df, start_date, write_json

UA = {"User-Agent": "Mozilla/5.0 (price-dashboard)"}

# (name, product category, product type or None for all types, "Throughput"/"Stocks")
ITEMS = [
    ("Refinery crude input", "Crude Oil", "Crude Oil", "Throughput"),
    ("Crude oil stocks", "Crude Oil", "Crude Oil", "Stocks"),
    ("CARB gasoline production", "Gasoline", "CARB Reformulated Gasoline", "Throughput"),
    ("CARB gasoline stocks", "Gasoline", "CARB Reformulated Gasoline", "Stocks"),
    ("Gasoline blending component stocks", "Gasoline", "Gasoline Blending Components", "Stocks"),
    ("CARB diesel production", "Diesel", "CARB Diesel", "Throughput"),
    ("CARB diesel stocks", "Diesel", "CARB Diesel", "Stocks"),
    ("Other diesel production (incl. renewable diesel)", "Diesel", "Other Diesel Fuel", "Throughput"),
    ("Other diesel stocks (incl. renewable diesel)", "Diesel", "Other Diesel Fuel", "Stocks"),
    ("Jet fuel production", "Jet Fuel", "Jet Fuel", "Throughput"),
    ("Jet fuel stocks", "Jet Fuel", "Jet Fuel", "Stocks"),
]


def main():
    cfg = load_config()["cec"]
    page = cfg["page"]
    html = requests.get(page, headers=UA, timeout=120).text
    hrefs = [urljoin(page, h) for h in re.findall(r'href="([^"]+\.xlsx)"', html, re.I)]
    url = next((h for h in hrefs if re.search(r"wfw", h, re.I)), hrefs[0] if hrefs else None)
    if not url:
        raise ValueError("Weekly Fuels Watch workbook not found on the CEC page")
    df = pd.read_excel(io.BytesIO(requests.get(url, headers=UA, timeout=120).content), sheet_name="Data")
    df["Date"] = pd.to_datetime(df["Date"])
    df = df[df["Date"].dt.date >= start_date({"lookback_years": 10})]
    # Statewide: the "(All)" rows where CEC publishes them (recent weeks only),
    # otherwise Northern + Southern California.
    all_dates = set(df.loc[df["Region"] == "(All)", "Date"])
    df = df[(df["Region"] == "(All)") | (~df["Date"].isin(all_dates) & df["Region"].isin(["Northern California", "Southern California"]))]
    items = []
    for name, cat, typ, col in ITEMS:
        sub = df[(df["Product Category"] == cat) & (df["Product Type"] == typ)]
        s = sub.groupby("Date")[col].sum().reset_index()
        if s.empty:
            continue
        items.append({"name": name, "units": "thousand bbl" + (" per week" if col == "Throughput" else ""),
                      "kind": "production" if col == "Throughput" else "stocks", "series": series_from_df(s, "Date", col)})
    write_json("cec", {"source": f"California Energy Commission Weekly Fuels Watch ({url})", "items": items})


if __name__ == "__main__":
    main()
