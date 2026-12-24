"""Canada vs US diesel: wholesale (rack) diesel in Vancouver, Montreal and
Toronto from Natural Resources Canada's "prices by city" pages, against the
NYMEX ULSD 2nd-month contract.

NRCan publishes retail price, taxes, marketing margin and refining margin in
cents per litre. Rack = retail price - taxes - marketing margin (NRCan's own
definition: marketing margin = retail before taxes - wholesale (rack) price).
Weekly averages (weeks ending Tuesday), converted to US$/gal at the Yahoo
USD/CAD rate.

The 2nd-month NYMEX contract is read from Yahoo's dated contracts (HO<month><yy>.NYM).
Expired contracts are not available there, so each run saves the 2nd-month
closes it sees in dashboard/data/cache/ho_2nd_month.json; weeks before that
history use the front month (HO=F), and the output says which.
"""
from __future__ import annotations

import datetime as dt
import json
import re

import pandas as pd
import requests
import yfinance as yf

from common import DATA_DIR, load_config, write_json

UA = {"User-Agent": "Mozilla/5.0 (price-dashboard)"}
CACHE = DATA_DIR / "cache" / "ho_2nd_month.json"
CODES = "FGHJKMNQUVXZ"
L_PER_GAL = 3.785411784


def nrcan(cfg, year):
    params = [("productID", cfg["product_id"]), ("frequency", "W"), ("priceYear", year)] + [("locationID", i) for i in cfg["cities"].values()]
    r = requests.get(cfg["page"], params=params, headers=UA, timeout=120)
    r.raise_for_status()
    t = re.findall(r"<table.*?</table>", r.text, re.S)
    if not t:
        return []
    rows = [[re.sub(r"\s+", " ", re.sub("<[^>]+>", "", c)).strip() for c in re.findall(r"<t[hd][^>]*>(.*?)</t[hd]>", tr, re.S)]
            for tr in re.findall(r"<tr.*?</tr>", t[0], re.S)]
    head = next(r for r in rows if r and r[0] == "" and len(r) > 1)  # city header row
    cities = head[1:]
    out = []
    for r in rows:
        if not r or not re.match(r"\d{4}-\d\d-\d\d$", r[0]):
            continue
        for i, city in enumerate(cities):
            vals = r[1 + 4 * i: 5 + 4 * i]
            try:
                price, tax, mkt = (float(v) for v in vals[:3])
            except (ValueError, TypeError):
                continue
            out.append({"date": r[0], "city": city, "retail": price, "rack": price - tax - mkt})
    return out


def second_month(d: dt.date) -> str:
    """NYMEX ULSD contract that is 2nd month on date d (front = next calendar month)."""
    m = d.month + 2
    y = d.year + (m - 1) // 12
    m = (m - 1) % 12 + 1
    return f"HO{CODES[m - 1]}{y % 100:02d}.NYM"


def closes(sym, period="2y"):
    h = yf.download(sym, period=period, progress=False, auto_adjust=False)
    if h is None or not len(h):
        return pd.Series(dtype=float)
    c = h["Close"]
    if isinstance(c, pd.DataFrame):
        c = c.iloc[:, 0]
    return c.dropna()


def main():
    cfg = load_config()["canada_racks"]
    year = dt.date.today().year
    rows = []
    for y in range(year - cfg.get("years", 4), year + 1):
        rows += nrcan(cfg, y)
    if not rows:
        raise RuntimeError("no NRCan rows")
    df = pd.DataFrame(rows)
    df["date"] = pd.to_datetime(df["date"])

    fx = closes("CAD=X", "10y")
    front = closes("HO=F", "10y")
    cache = json.loads(CACHE.read_text()) if CACHE.exists() else {}
    # Back-fill from the live dated contracts: for each day, the contract that was 2nd month then.
    today = dt.date.today()
    seen = {}
    for k in range(0, 4):
        d0 = (today.replace(day=1) - dt.timedelta(days=31 * k)).replace(day=1)
        sym = second_month(d0)
        if sym in seen:
            continue
        seen[sym] = closes(sym)
    for sym, s in seen.items():
        for t, v in s.items():
            if second_month(t.date()) == sym:
                cache[t.strftime("%Y-%m-%d")] = round(float(v), 4)
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(json.dumps(dict(sorted(cache.items())), separators=(",", ":")))
    sec = pd.Series({pd.Timestamp(k): v for k, v in cache.items()}).sort_index()

    def weekly(s, end):  # average over the NRCan week (Wednesday to Tuesday)
        w = s[(s.index > end - pd.Timedelta(days=7)) & (s.index <= end)]
        return float(w.mean()) if len(w) else None

    out_c = {}
    ho, basis = [], []
    weeks = sorted(df["date"].unique())
    for end in weeks:
        end = pd.Timestamp(end)
        f = weekly(fx, end)
        s2 = weekly(sec, end)
        h, b = (s2, "2nd") if s2 is not None else (weekly(front, end), "front")
        if h is not None:
            ho.append([end.strftime("%Y-%m-%d"), round(h, 4)])
            basis.append(b)
        for _, r in df[df["date"] == end].iterrows():
            c = out_c.setdefault(r["city"], {"rack_cpl": [], "rack_usd_gal": []})
            c["rack_cpl"].append([end.strftime("%Y-%m-%d"), round(r["rack"], 2)])
            if f:
                c["rack_usd_gal"].append([end.strftime("%Y-%m-%d"), round(r["rack"] / 100 * L_PER_GAL / f, 4)])
    first2 = next((d for (d, _), b in zip(ho, basis) if b == "2nd"), None)
    write_json("canada_racks", {
        "source": "Natural Resources Canada, prices by city (diesel); NYMEX ULSD and USD/CAD from Yahoo Finance",
        "cities": out_c, "ho": ho, "ho_second_from": first2,
        "notes": "Rack = retail price - taxes - marketing margin (NRCan). Weekly averages, weeks ending Tuesday. US$/gal at the weekly average USD/CAD rate.",
    })
    print(f"  {len(weeks)} weeks, cities {list(out_c)}, 2nd-month HO from {first2}")


if __name__ == "__main__":
    main()
