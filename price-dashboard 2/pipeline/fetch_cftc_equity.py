"""CFTC Traders in Financial Futures for equity index futures, with notional value.

Groups: dealers, asset managers (pensions, mutual funds), leveraged funds
(hedge funds, CTAs) and other reportables. Notional value is net contracts x the
contract multiplier x the futures settle on the report date (from Yahoo), so you
can compare positioning across contracts in dollars.
"""
from __future__ import annotations

import pandas as pd
import requests
import yfinance as yf

from common import load_config, start_date, write_json

API = "https://publicreporting.cftc.gov/resource/gpe5-46if.json"
GROUPS = {
    "Asset Managers": ("asset_mgr_positions_long", "asset_mgr_positions_short"),
    "Leveraged Funds": ("lev_money_positions_long", "lev_money_positions_short"),
    "Dealers": ("dealer_positions_long_all", "dealer_positions_short_all"),
    "Other Reportables": ("other_rept_positions_long", "other_rept_positions_short"),
    "Non-Reportables": ("nonrept_positions_long_all", "nonrept_positions_short_all"),
}


def main():
    cfg = load_config()
    since = start_date(cfg).isoformat()
    items = cfg["cftc_equity"]
    px = yf.download([i["price"] for i in items], start=since, interval="1d", progress=False, auto_adjust=False)["Close"]
    px.index = pd.to_datetime(px.index).tz_localize(None)
    markets = []
    for it in items:
        r = requests.get(API, params={"$where": f"cftc_contract_market_code = '{it['code']}' AND report_date_as_yyyy_mm_dd >= '{since}'",
                                      "$order": "report_date_as_yyyy_mm_dd", "$limit": 5000}, timeout=120)
        r.raise_for_status()
        df = pd.DataFrame(r.json())
        if df.empty:
            print(f"  ! no CFTC rows for {it['name']}")
            continue
        df["date"] = pd.to_datetime(df["report_date_as_yyyy_mm_dd"].str[:10])
        df = df.sort_values("date").drop_duplicates("date", keep="last")
        price = px[it["price"]].dropna().sort_index() if it["price"] in px else pd.Series(dtype=float)
        # settle on (or just before) each Tuesday report date
        if len(price):
            right = pd.DataFrame({"date": price.index.astype("datetime64[ns]"), "p": price.values})
            left = pd.DataFrame({"date": df["date"].astype("datetime64[ns]").values})
            p = pd.merge_asof(left, right, on="date", direction="backward")["p"]
        else:
            p = pd.Series([None] * len(df))
        block = {"name": it["name"], "cftc_name": df["market_and_exchange_names"].iloc[-1], "code": it["code"],
                 "env": False, "kind": "financial", "groups": list(GROUPS), "multiplier": it["multiplier"],
                 "dates": df["date"].dt.strftime("%Y-%m-%d").tolist(),
                 "open_interest": pd.to_numeric(df["open_interest_all"], errors="coerce").fillna(0).astype(int).tolist(),
                 "price": [None if pd.isna(v) else round(float(v), 2) for v in p],
                 "net": {}, "long": {}, "short": {}, "notional": {}}
        for label, (lc, sc) in GROUPS.items():
            lo = pd.to_numeric(df.get(lc, 0), errors="coerce").fillna(0).astype(int)
            sh = pd.to_numeric(df.get(sc, 0), errors="coerce").fillna(0).astype(int)
            net = lo - sh
            block["long"][label], block["short"][label], block["net"][label] = lo.tolist(), sh.tolist(), net.tolist()
            block["notional"][label] = [None if pd.isna(pp) else round(n * it["multiplier"] * float(pp) / 1e9, 3)
                                        for n, pp in zip(net.tolist(), p.tolist())]
        markets.append(block)
    write_json("cftc_equity", {"source": "CFTC Traders in Financial Futures; notional uses Yahoo settles",
                               "units": {"notional": "$ billions, net"}, "markets": markets})


if __name__ == "__main__":
    main()
