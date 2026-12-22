"""Futures, equities and spreads from Yahoo Finance via yfinance (free, end of day).

Why not TradingView: TradingView has no data API for subscribers, and its terms
forbid scraping, so its data can't feed your own database. The dashboard embeds
TradingView's official chart widgets for the live view instead, and this file
stores the history the dashboard charts and spreads are built from.
"""
from __future__ import annotations

import re

import pandas as pd
import yfinance as yf

from common import load_config, series_from_df, start_date, write_json


def download(symbols: list[str], start) -> pd.DataFrame:
    """Daily closes, one column per symbol."""
    raw = yf.download(symbols, start=start.isoformat(), interval="1d", auto_adjust=False,
                      progress=False, group_by="column", threads=True)
    close = raw["Close"] if isinstance(raw.columns, pd.MultiIndex) else raw[["Close"]].rename(columns={"Close": symbols[0]})
    return close.dropna(how="all")


def pack(close: pd.DataFrame, items: list[dict]) -> list[dict]:
    out = []
    for it in items:
        s = it["symbol"]
        if s not in close or close[s].dropna().empty:
            print(f"  ! no data for {s}")
            continue
        df = close[s].dropna().reset_index()
        df.columns = ["date", "close"]
        out.append({**it, "series": series_from_df(df, "date", "close")})
    return out


def eval_spread(expr: str, close: pd.DataFrame) -> pd.Series:
    """Evaluate e.g. 'HO=F - ZL=F*7.5/100' against the close table."""
    names = sorted(set(re.findall(r"[A-Z0-9]+=F|[A-Z]{1,5}", expr)), key=len, reverse=True)
    env, py = {}, expr
    for i, n in enumerate(names):
        if n in close:
            env[f"s{i}"] = close[n]
            py = py.replace(n, f"s{i}")
    return eval(py, {"__builtins__": {}}, env)  # expr comes from your own config.yaml


def main():
    cfg = load_config()
    start = start_date(cfg)
    fut_syms = [f["symbol"] for f in cfg["futures"]]
    eq_syms = [e["symbol"] for e in cfg["equities"]]

    fut = download(fut_syms, start)
    eq = download(eq_syms, start)

    spreads = []
    for sp in cfg.get("spreads", []):
        s = eval_spread(sp["expr"], fut).dropna().reset_index()
        s.columns = ["date", "value"]
        spreads.append({"name": sp["name"], "expr": sp["expr"], "series": series_from_df(s, "date", "value")})

    write_json("futures", {"source": "Yahoo Finance (delayed, end of day)", "items": pack(fut, cfg["futures"]), "spreads": spreads})
    write_json("equities", {"source": "Yahoo Finance (delayed, end of day)", "items": pack(eq, cfg["equities"])})


if __name__ == "__main__":
    main()
