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
UNITS = {"KG": ("thousand t", 1e-6), "T": ("thousand t", 1e-3), "L": ("million gal", 1 / 3.785411784 / 1e6),
         "BBL": ("million gal", 42 / 1e6)}


def pull(key: str, flow: str, prefix: str, start: str, by: str = "CTY") -> list[list]:
    """HS10 rows for a code (10 digits) or prefix: [code, place code, place name, value, qty, unit, month].
    by="CTY" gives countries; by="DIST" gives customs districts (all countries)."""
    com, val, qty = FIELDS[flow]
    place = ("CTY_CODE", "CTY_NAME") if by == "CTY" else ("DISTRICT", "DIST_NAME")
    cif = ",GEN_CIF_MO" if flow == "imports" else ""   # CIF = customs value + freight + insurance (imports only)
    params = {"get": f"{com},{place[0]},{place[1]},{val},{qty},UNIT_QY1{cif}", "time": f"from {start}",
              "COMM_LVL": "HS10", com: prefix if len(prefix) == 10 else f"{prefix}*", "key": key}
    if by == "DIST":
        params["DISTRICT"] = "*"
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
            ix = {k: head.index(k) for k in (com, place[0], place[1], val, qty, "UNIT_QY1", "time")}
            ci = head.index("GEN_CIF_MO") if cif else None
            return [[x[ix[com]], x[ix[place[0]]], x[ix[place[1]]], float(x[ix[val]] or 0), float(x[ix[qty]] or 0),
                     x[ix["UNIT_QY1"]], x[ix["time"]], float(x[ci] or 0) if ci is not None else None] for x in rows[1:]]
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


def build(rows: list[list], top_n: int, places: str = "CTY") -> dict | None:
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
    has_cif = any(r[7] is not None for r in rows)
    tot = defaultdict(lambda: [0.0, 0.0, 0.0])
    cty = defaultdict(lambda: defaultdict(lambda: [0.0, 0.0, 0.0]))
    for com, code, name, v, q, u, t, c in rows:
        if u != unit:
            continue
        if code == "-":
            a = tot[t]
        elif (is_country(code) if places == "CTY" else code.isdigit()):
            a = cty[name.title()][t]
        else:
            continue
        a[0] += q * f
        a[1] += v
        a[2] += c or 0
    months = sorted(tot)
    if not months:
        return None
    recent = set(months[-24:])
    rank = sorted(cty, key=lambda n: -sum(q for t, (q, *_) in cty[n].items() if t in recent))
    top = [n for n in rank[:top_n] if sum(q for t, (q, *_) in cty[n].items() if t in recent) > 0]
    # [date, quantity, value, CIF value (imports only)]
    ser = lambda m: [[month_end(t), round(m[t][0], 3), round(m[t][1])] + ([round(m[t][2])] if has_cif else []) for t in months if t in m]
    other = {t: [tot[t][i] - sum(cty[n][t][i] for n in top if t in cty[n]) for i in range(3)] for t in months}
    return {"unit": label, "hs_unit": unit, "total": ser(tot),
            "countries": [{"name": n, "data": ser(cty[n])} for n in top] + [{"name": "Other", "data": ser(other)}]}


def main():
    key = os.environ.get("CENSUS_API_KEY")
    if not key:
        print("  - CENSUS_API_KEY not set; skipping Census trade data")
        return
    cfg = load_config()["census"]
    start, top_n = cfg.get("start", "2019-01"), cfg.get("top_countries", 6)
    jobs = []
    for p in cfg["products"]:
        for pre in p["hs"]:
            jobs.append((p["key"], p["flow"], pre, "CTY"))
            if p["flow"] == "imports" and p.get("districts", True):
                jobs.append((p["key"], p["flow"], pre, "DIST"))
    with ThreadPoolExecutor(max_workers=4) as ex:
        results = list(ex.map(lambda j: pull(key, j[1], j[2], start, j[3]), jobs))
    got = defaultdict(list)
    for (k, flow, _, by), rows in zip(jobs, results):
        got[(k, by)].extend(rows)
    products, latest = [], ""
    for p in cfg["products"]:
        rec = {"key": p["key"], "name": p["name"], "flow": p["flow"], "hs": p["hs"], "note": p.get("note", "")}
        b = build(got[(p["key"], "CTY")], top_n)
        if b:
            rec.update(b)
            latest = max(latest, b["total"][-1][0])
            d = build(got[(p["key"], "DIST")], top_n, "DIST")
            if d:
                rec["districts"] = d["countries"]
        products.append(rec)
        print(f"  {p['name']} ({p['flow']}): {len(rec.get('total', []))} months, {len(rec.get('districts', []))} districts")
    write_json("census_trade", {
        "source": "U.S. Census Bureau international trade API (general imports, total exports), HS10 detail",
        "as_of": latest, "products": products,
    })


if __name__ == "__main__":
    main()
