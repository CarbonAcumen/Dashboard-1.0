"""EPA EMTS RIN data: weekly volume-weighted RIN prices, monthly RIN generation,
and RINs available, straight from EPA's public Qlik app (the same data behind
https://www.epa.gov/fuels-registration-reporting-and-compliance-help/rin-trades-and-price-information).

No key needed. EPA publishes prices with a lag (roughly monthly), so this is a
fundamentals / reference series, not a live market price.
"""
from __future__ import annotations

import json
import re
import ssl
import os

import pandas as pd
import requests
import websocket

from common import load_config, series_from_df, write_json

HOST = "edap.epa.gov"
APP_ID = "73b2b6a5-70c6-4820-b3fa-186ac094f10d"  # EPA "RFS Data" app


class Qlik:
    def __init__(self):
        s = requests.Session()
        s.get(f"https://{HOST}/public/single/?appid={APP_ID}", timeout=60)
        s.get(f"https://{HOST}/public/qps/user", timeout=60)  # sets the anonymous session cookie
        cookie = "; ".join(f"{k}={v}" for k, v in s.cookies.get_dict().items())
        sslopt = {}
        ca = os.environ.get("REQUESTS_CA_BUNDLE") or os.environ.get("SSL_CERT_FILE")
        if ca:
            sslopt["ca_certs"] = ca
        self.ws = websocket.create_connection(
            f"wss://{HOST}/public/app/{APP_ID}", timeout=120, cookie=cookie,
            header=[f"Origin: https://{HOST}"], sslopt=sslopt)
        self._id = 0
        self.doc = self.call("OpenDoc", -1, [APP_ID])["qReturn"]["qHandle"]

    def call(self, method, handle, params):
        self._id += 1
        self.ws.send(json.dumps({"jsonrpc": "2.0", "id": self._id, "method": method,
                                 "handle": handle, "params": params}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == self._id:
                if "error" in msg:
                    raise RuntimeError(f"Qlik {method}: {msg['error']}")
                return msg["result"]

    def table(self, fields: list[str]) -> pd.DataFrame:
        """Pull every distinct combination of the given fields."""
        dims = [{"qDef": {"qFieldDefs": [f]}, "qNullSuppression": False} for f in fields]
        obj = self.call("CreateSessionObject", self.doc, [{
            "qInfo": {"qType": "rows"},
            "qHyperCubeDef": {"qDimensions": dims, "qMeasures": [],
                              "qSuppressZero": False, "qSuppressMissing": False,
                              "qInitialDataFetch": []}}])["qReturn"]["qHandle"]
        layout = self.call("GetLayout", obj, [])["qLayout"]["qHyperCube"]
        total, width = layout["qSize"]["qcy"], len(fields)
        step = max(1, 10000 // width)
        rows = []
        for top in range(0, total, step):
            pages = self.call("GetHyperCubeData", obj, ["/qHyperCubeDef", [
                {"qTop": top, "qLeft": 0, "qWidth": width, "qHeight": step}]])["qDataPages"]
            for r in pages[0]["qMatrix"]:
                rows.append([c["qNum"] if c.get("qNum") not in (None, "NaN") else c.get("qText") for c in r])
        return pd.DataFrame(rows, columns=fields)

    def close(self):
        self.ws.close()


def qdate(v):
    """Qlik serial date (days since 1899-12-30) or text to Timestamp."""
    if isinstance(v, (int, float)):
        return pd.Timestamp("1899-12-30") + pd.Timedelta(days=float(v))
    return pd.to_datetime(v, errors="coerce")


def dcode(v) -> str:
    s = str(v).strip()
    m = re.search(r"\(D(\d)\)", s)  # "Renewable Fuel (D6)"
    if m:
        return f"D{m.group(1)}"
    try:
        return f"D{int(float(s))}"
    except ValueError:
        return s if s.upper().startswith("D") else f"D{s}"


def main():
    cfg = load_config()
    want = set(cfg["epa_rins"]["d_codes"])
    q = Qlik()
    try:
        price = q.table(["Price_Transfer_date", "Price_FUEL_CD", "Price_RIN_YEAR",
                         "Price_QAP_SERVICE_TYPE_CD", "Price_VWA_PRICE", "Price_TOTAL_RINS"])
        gen = q.table(["Generation_RIN_YEAR", "Generation_PRODUCTION_MONTH", "Generation_FUEL_CODE",
                       "Generation_PRODUCER_TYPE", "Generation_FUEL_CATEGORY",
                       "Generation_TOTAL_RINS", "Generation_TOTAL_VOLUME"])
        avail = q.table(["Available_RIN Year", "Available_Fuel (D Code)", "Available_Assignment",
                         "Available_Total Generated", "Available_Total Retired",
                         "Available_Total Locked", "Available_Total Unlocked"])
    finally:
        q.close()

    # Current-year vintage only: a trade dated in 2026 counts only if it is a
    # 2026 RIN (prior-year RINs trade at a different price). Volume-weighted
    # across QAP types, by week ending Friday, plus a 4-week rolling VWAP
    # (sum of value / sum of RINs over the last 4 weeks) to damp thin weeks.
    price["date"] = price["Price_Transfer_date"].map(qdate)
    price["d"] = price["Price_FUEL_CD"].map(dcode)
    for c in ("Price_VWA_PRICE", "Price_TOTAL_RINS", "Price_RIN_YEAR"):
        price[c] = pd.to_numeric(price[c], errors="coerce")
    price = price.dropna(subset=["date", "Price_VWA_PRICE", "Price_TOTAL_RINS", "Price_RIN_YEAR"])
    price = price[(price["Price_TOTAL_RINS"] > 0) & (price["Price_RIN_YEAR"] == price["date"].dt.year)]
    price["pv"] = price["Price_VWA_PRICE"] * price["Price_TOTAL_RINS"]
    price["date"] = price["date"].dt.to_period("W-FRI").dt.end_time.dt.normalize()  # week ending Friday
    prices, prices_4w, volumes = {}, {}, {}
    for d, g in price.groupby("d"):
        if d not in want:
            continue
        w = g.groupby("date")[["pv", "Price_TOTAL_RINS"]].sum()
        w = w.reindex(pd.date_range(w.index.min(), w.index.max(), freq="W-FRI"), fill_value=0)
        # Restart the 4-week window each January so it never mixes vintages.
        r = w.groupby(w.index.year).transform(lambda x: x.rolling(4, min_periods=1).sum())
        w["vwap"] = w["pv"] / w["Price_TOTAL_RINS"].where(w["Price_TOTAL_RINS"] > 0)
        w["vwap4"] = r["pv"] / r["Price_TOTAL_RINS"].where(r["Price_TOTAL_RINS"] > 0)
        w = w.reset_index().rename(columns={"index": "date"})
        prices[d] = series_from_df(w, "date", "vwap")
        prices_4w[d] = series_from_df(w, "date", "vwap4")
        volumes[d] = series_from_df(w[w["Price_TOTAL_RINS"] > 0], "date", "Price_TOTAL_RINS")

    # Monthly RIN generation by D-code.
    gen["d"] = gen["Generation_FUEL_CODE"].map(dcode)
    gen["year"] = pd.to_numeric(gen["Generation_RIN_YEAR"], errors="coerce")
    gen["month"] = pd.to_numeric(gen["Generation_PRODUCTION_MONTH"], errors="coerce")
    gen["rins"] = pd.to_numeric(gen["Generation_TOTAL_RINS"], errors="coerce")
    gen = gen.dropna(subset=["year", "month", "rins"])
    gen["date"] = pd.to_datetime(dict(year=gen["year"].astype(int), month=gen["month"].astype(int), day=1))
    gm = gen.groupby(["d", "date"], as_index=False)["rins"].sum()
    generation = {d: series_from_df(g, "date", "rins") for d, g in gm.groupby("d") if d in want}

    # RINs available (generated - retired) by vintage and D-code.
    avail["d"] = avail["Available_Fuel (D Code)"].map(dcode)
    for c in ("Available_Total Generated", "Available_Total Retired", "Available_Total Locked", "Available_Total Unlocked"):
        avail[c] = pd.to_numeric(avail[c], errors="coerce").fillna(0)
    av = avail.groupby(["Available_RIN Year", "d"], as_index=False)[
        ["Available_Total Generated", "Available_Total Retired", "Available_Total Unlocked"]].sum()
    available = [
        {"vintage": int(float(r["Available_RIN Year"])), "d": r["d"],
         "generated": r["Available_Total Generated"], "retired": r["Available_Total Retired"],
         "available": r["Available_Total Unlocked"]}
        for _, r in av.iterrows() if r["d"] in want and str(r["Available_RIN Year"]).replace(".", "").isdigit()]

    write_json("epa_rins", {
        "source": "EPA EMTS public data (edap.epa.gov)",
        "units": {"price": "$/RIN, current-year vintage, volume-weighted, week ending Friday; price_4w = 4-week rolling VWAP", "volume": "RINs traded/week",
                  "generation": "RINs generated/month"},
        "price": prices, "price_4w": prices_4w, "volume": volumes, "generation": generation, "available": available,
    })


if __name__ == "__main__":
    main()
