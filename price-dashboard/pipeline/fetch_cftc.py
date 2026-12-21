"""CFTC Commitments of Traders, from the CFTC's public reporting API (free, no key).

Disaggregated futures-only report (dataset 72hh-3qpy): net positions for
producers/merchants, swap dealers, managed money and other reportables.
Released Fridays 3:30pm ET for positions as of the prior Tuesday.
"""
from __future__ import annotations

import datetime as dt

import pandas as pd
import requests

from common import load_config, start_date, write_json

API = "https://publicreporting.cftc.gov/resource/72hh-3qpy.json"
GROUPS = {  # label -> (long column, short column) in the CFTC dataset
    "Producer/Merchant": ("prod_merc_positions_long", "prod_merc_positions_short"),
    "Swap Dealers": ("swap_positions_long_all", "swap__positions_short_all"),
    "Managed Money": ("m_money_positions_long_all", "m_money_positions_short_all"),
    "Other Reportables": ("other_rept_positions_long", "other_rept_positions_short"),
    "Non-Reportables": ("nonrept_positions_long_all", "nonrept_positions_short_all"),
}


def query(where: str, select: str = "*", limit: int = 50000) -> pd.DataFrame:
    r = requests.get(API, params={"$where": where, "$select": select, "$limit": limit,
                                  "$order": "report_date_as_yyyy_mm_dd"}, timeout=120)
    r.raise_for_status()
    return pd.DataFrame(r.json())


def find_markets(terms: list[str], since: str) -> pd.DataFrame:
    """Markets whose name contains any of the terms and reported recently."""
    ors = " OR ".join(f"upper(market_and_exchange_names) like '%{t.upper()}%'" for t in terms)
    return query(f"({ors}) AND report_date_as_yyyy_mm_dd >= '{since}'",
                 select="market_and_exchange_names, cftc_contract_market_code",
                 limit=5000).drop_duplicates()


def num(df, col):
    return pd.to_numeric(df[col], errors="coerce") if col in df else pd.Series(0, index=df.index)


def market_block(df: pd.DataFrame, name: str, env: bool = False) -> dict:
    df = df.sort_values("report_date_as_yyyy_mm_dd")
    dates = df["report_date_as_yyyy_mm_dd"].str[:10].tolist()
    block = {"name": name, "cftc_name": df["market_and_exchange_names"].iloc[-1],
             "code": df["cftc_contract_market_code"].iloc[-1], "env": env, "groups": list(GROUPS), "dates": dates,
             "open_interest": num(df, "open_interest_all").fillna(0).astype(int).tolist(), "net": {}, "long": {}, "short": {}}
    for label, (lc, sc) in GROUPS.items():
        lo, sh = num(df, lc).fillna(0), num(df, sc).fillna(0)
        block["long"][label] = lo.astype(int).tolist()
        block["short"][label] = sh.astype(int).tolist()
        block["net"][label] = (lo - sh).astype(int).tolist()
    return block


def main():
    cfg = load_config()["cftc"]
    since = start_date(load_config()).isoformat()
    markets = []
    for m in cfg["disaggregated"]:
        if m.get("code"):
            where = f"cftc_contract_market_code = '{m['code']}'"
        else:
            where = f"upper(market_and_exchange_names) like '%{m['match'].upper()}%'"
        df = query(f"{where} AND report_date_as_yyyy_mm_dd >= '{since}'")
        if df.empty:
            print(f"  ! no CFTC rows for {m['name']}")
            continue
        markets.append(market_block(df, m["name"], m.get("env", False)))

    # Environmental markets (RINs, LCFS, CCA): include whatever the CFTC reports.
    recent = (dt.date.today() - dt.timedelta(days=cfg.get("search_max_age_days", 60))).isoformat()
    found = find_markets(cfg.get("search_terms", []), recent) if cfg.get("search_terms") else pd.DataFrame()
    have = {b["code"] for b in markets}
    for _, row in found.iterrows():
        code = row["cftc_contract_market_code"]
        if code in have:
            continue
        df = query(f"cftc_contract_market_code = '{code}' AND report_date_as_yyyy_mm_dd >= '{since}'")
        if not df.empty:
            markets.append(market_block(df, row["market_and_exchange_names"].title(), env=True))
            have.add(code)

    write_json("cftc", {"source": "CFTC Commitments of Traders, disaggregated futures only",
                        "markets": markets})


if __name__ == "__main__":
    main()
