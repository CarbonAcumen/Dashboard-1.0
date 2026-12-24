"""US imports and exports of biofuels and feedstocks from the Census Bureau's
international trade API (https://www.census.gov/data/developers/data-sets/international-trade.html).

Monthly value and quantity by country, from HS10 detail (quantities are only
published at HS10). Each product is a set of HS code prefixes; the HS10 lines in
the product's main quantity unit are summed. Imports use general imports
(GEN_VAL_MO, GEN_QY1_MO); exports use total exports (ALL_VAL_MO, QTY_1_MO).

Needs a free key (https://api.census.gov/data/key_signup.html) in the
CENSUS_API_KEY environment variable (a GitHub secret in the workflow). Skipped,
keeping the last saved data, if the key is missing.
"""
from __future__ import annotations

import os
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

import requests

from common import load_config, write_json

BASE = "https://api.census.gov/data/timeseries/intltrade"
FIELDS = {
    "imports": ("I_COMMODITY", "GEN_VAL_MO", "GEN_QY1_MO"),
    "exports": ("E_COMMODITY", "ALL_VAL_MO", "QTY_1_MO"),
}
# Quantity unit -> (dashboard unit, factor)
UNITS = {"KG": ("thousand t", 1e-6), "T": ("thousand t", 1e-3), "L": ("million gal", 1 / 3.785411784 / 1e6)}


def pull(key: str, flow: str, prefix: str, start: str) -> list[list]:
    com, val, qty = FIELDS[flow]
    params = {"get": f"{com},CTY_CODE,CTY_NAME,{val},{qty},UNIT_QY1", "time": f"from {start}",
              "COMM_LVL": "HS10", com: f"{prefix}*", "key": key}
    for i in range(3):
        try:
            r = requests.get(f"{BASE}/{flow}/hs", params=params, timeout=240, allow_redirects=False)
            if r.status_code == 204 or not r.text.strip():
                return []
            if r.status_code in (301, 302):
                raise RuntimeError(f"Census refused the request (redirect to {r.headers.get('location')}); check CENSUS_API_KEY")
            r.raise_for_status()
            rows = r.json()
            head = rows[0]
            ix = {k: head.index(k) for k in (com, "CTY_CODE", "CTY_NAME", val, qty, "UNIT_QY1", "time")}
            return [[x[ix[com]], x[ix["CTY_CODE"]], x[ix["CTY_NAME"]], float(x[ix[val]] or 0), float(x[ix[qty]] or 0),
                     x[ix["UNIT_QY1"]], x[ix["time"]]] for x in rows[1:]]
        except (requests.RequestException, ValueError) as e:
            if i == 2:
                raise
            print(f"  retry {flow} {prefix}: {e}")
            time.sleep(10)
    return []


def is_country(code: str) -> bool:
    return code.isdigit() and not code.startswith("0")   # skips totals ("-"), groups (00xx) and regions (1XXX)


def month_end(ym: str) -> str:
    import calendar
    y, m = int(ym[:4]), int(ym[5:7])
    return f"{y}-{m:02d}-{calendar.monthrange(y, m)[1]:02d}"


def build(rows: list[list], top_n: int) -> dict | None:
    if not rows:
        return None
    # Main unit = the quantity unit carrying the most value; other HS10 lines are left out.
    by_unit = defaultdict(float)
    for r in rows:
        if r[5] in UNITS:
            by_unit[r[5]] += r[3]
    if not by_unit:
        return None
    unit = max(by_unit, key=by_unit.get)
    label, f = UNITS[unit]
    tot = defaultdict(lambda: [0.0, 0.0])
    cty = defaultdict(lambda: defaultdict(lambda: [0.0, 0.0]))
    for com, code, name, v, q, u, t in rows:
        if u != unit:
            continue
        if code == "-":
            a = tot[t]
        elif is_country(code):
            a = cty[name.title()][t]
        else:
            continue
        a[0] += q * f
        a[1] += v
    months = sorted(tot)
    if not months:
        return None
    recent = set(months[-24:])
    rank = sorted(cty, key=lambda n: -sum(q for t, (q, v) in cty[n].items() if t in recent))
    top = [n for n in rank[:top_n] if sum(q for t, (q, v) in cty[n].items() if t in recent) > 0]
    ser = lambda m: [[month_end(t), round(m[t][0], 3), round(m[t][1])] for t in months if t in m]
    other = {t: [tot[t][0] - sum(cty[n][t][0] for n in top if t in cty[n]), tot[t][1] - sum(cty[n][t][1] for n in top if t in cty[n])] for t in months}
    return {"unit": label, "hs_unit": unit, "total": ser(tot),
            "countries": [{"name": n, "data": ser(cty[n])} for n in top] + [{"name": "Other", "data": ser(other)}]}


def main():
    key = os.environ.get("CENSUS_API_KEY")
    if not key:
        print("  - CENSUS_API_KEY not set; skipping Census trade data")
        return
    cfg = load_config()["census"]
    start, top_n = cfg.get("start", "2019-01"), cfg.get("top_countries", 6)
    jobs = [(p["key"], flow, pre) for p in cfg["products"] for flow in ("imports", "exports") for pre in p["hs"]]
    with ThreadPoolExecutor(max_workers=4) as ex:
        results = list(ex.map(lambda j: pull(key, j[1], j[2], start), jobs))
    got = defaultdict(list)
    for (k, flow, _), rows in zip(jobs, results):
        got[(k, flow)].extend(rows)
    products, latest = [], ""
    for p in cfg["products"]:
        rec = {"key": p["key"], "name": p["name"], "hs": p["hs"], "note": p.get("note", "")}
        for flow in ("imports", "exports"):
            b = build(got[(p["key"], flow)], top_n)
            if b:
                rec[flow] = b
                latest = max(latest, b["total"][-1][0])
        products.append(rec)
        print(f"  {p['name']}: imports {len(rec.get('imports', {}).get('total', []))} months, exports {len(rec.get('exports', {}).get('total', []))} months")
    write_json("census_trade", {
        "source": "U.S. Census Bureau international trade API (general imports, total exports), HS10 detail",
        "as_of": latest, "products": products,
    })


if __name__ == "__main__":
    main()
