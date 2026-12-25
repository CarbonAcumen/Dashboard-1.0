"""US imports and exports of biofuels and feedstocks from the Census Bureau's
international trade API (https://www.census.gov/data/developers/data-sets/international-trade.html).

Monthly value and quantity by country, from HS10 detail (quantities are only
published at HS10). Each product is a set of HS code prefixes; the HS10 lines in
the product's main quantity unit are summed. Imports use general imports
(GEN_VAL_MO, GEN_QY1_MO); exports use total exports (ALL_VAL_MO, QTY_1_MO).

Imports also carry freight + insurance (GEN_CHA_MO) and the tariff in US$: the duty
Census calculated (CAL_DUT_MO) plus an estimate where Census left it blank (tariffs.py).
Duty is published for imports for consumption, so it is scaled by general / consumption
quantity (the two are nearly the same for these products).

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
from tariffs import BLANK, Tariffs, blank_duty, blank_rates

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
    # import charges: freight + insurance (CIF - customs value); calculated duty and the quantity it applies to
    extra = ["GEN_CHA_MO", "CAL_DUT_MO", "CON_QY1_MO"] if flow == "imports" else []
    params = {"get": f"{com},{place[0]},{place[1]},{val},{qty},UNIT_QY1{''.join(',' + f for f in extra)}", "time": f"from {start}",
              "COMM_LVL": "HS10", com: prefix if len(prefix) == 10 else f"{prefix}*", "key": key}
    if by == "DIST":
        params["DISTRICT"] = "*"
    num = lambda v: float(v or 0)
    return [[x[com], x[place[0]], x[place[1]], num(x[val]), num(x[qty]), x["UNIT_QY1"], x["time"],
             *([num(x[f]) for f in extra] if extra else [None, None, None])]
            for x in get(flow, params, prefix)]


def pull_duty(key: str, prefix: str, start: str, by: str = "CTY") -> list[dict]:
    """Import lines by duty code (rate provision). by="CTY": every code, by origin.
    by="DIST": only the lines whose duty Census left blank, by district and origin."""
    base = {"time": f"from {start}", "COMM_LVL": "HS10", "I_COMMODITY": prefix if len(prefix) == 10 else f"{prefix}*", "key": key}
    fields = "I_COMMODITY,CTY_CODE,CTY_NAME,CON_VAL_MO,CON_QY1_MO,CAL_DUT_MO"
    if by == "CTY":
        rows = get("imports", {**base, "get": fields, "RP": "*"}, prefix)
    else:
        rows = [x for rp in sorted(BLANK) for x in
                get("imports", {**base, "get": f"DIST_NAME,{fields}", "DISTRICT": "*", "CTY_CODE": "*", "RP": rp}, prefix)]
    return [{"hs": x["I_COMMODITY"], "origin": x["CTY_NAME"], "month": x["time"], "rp": x["RP"],
             "code": x.get("DISTRICT"), "district": x.get("DIST_NAME"),
             "value": float(x["CON_VAL_MO"] or 0), "kg": float(x["CON_QY1_MO"] or 0), "duty": float(x["CAL_DUT_MO"] or 0)}
            for x in rows if is_country(x["CTY_CODE"]) and x["RP"] != "-" and (by == "CTY" or x["DISTRICT"].isdigit())]


def add_tariff(rows: list[list], est: dict) -> None:
    """Turn each import row's calculated duty into the full tariff, on the row's general-import quantity."""
    for r in rows:
        duty = r[8] + est.get((r[0], r[1] if r[1] == "-" else r[2], r[6]), 0.0)
        r[8] = duty * r[4] / r[9] if r[9] else duty


def estimates(origin_rows: list[dict], district_rows: list[dict], rates: dict) -> dict:
    """US$ of estimated duty: {"CTY"|"DIST": {(hs, place name or "-", month): US$}}."""
    out = {"CTY": defaultdict(float), "DIST": defaultdict(float)}
    for r in origin_rows:
        if r["rp"] in BLANK:
            d = blank_duty(r, rates)
            for place in (r["origin"], "-"):
                out["CTY"][(r["hs"], place, r["month"])] += d
    for r in district_rows:
        d = blank_duty(r, rates)
        for place in (r["district"], "-"):
            out["DIST"][(r["hs"], place, r["month"])] += d
    return out


def get(flow: str, params: dict, what: str) -> list[dict]:
    """Rows of one API call as dicts ([] if Census has none)."""
    for i in range(3):
        try:
            r = requests.get(f"{BASE}/{flow}/hs", params=params, timeout=240, allow_redirects=False)
            if r.status_code == 204 or not r.text.strip():
                return []
            if r.status_code in (301, 302):
                raise RuntimeError(f"Census refused the request (redirect to {r.headers.get('location')}); check CENSUS_API_KEY")
            r.raise_for_status()
            rows = r.json()
            return [dict(zip(rows[0], x)) for x in rows[1:]]
        except (requests.RequestException, ValueError) as e:
            if i == 2:
                raise RuntimeError(f"Census request failed for {flow} {what}: {type(e).__name__}") from None   # the URL holds the key
            print(f"  retry {flow} {what}: {type(e).__name__}")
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
    is_import = any(r[7] is not None for r in rows)
    tot = defaultdict(lambda: [0.0] * 4)
    cty = defaultdict(lambda: defaultdict(lambda: [0.0] * 4))
    for com, code, name, v, q, u, t, c, duty, _ in rows:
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
        a[3] += duty or 0
    months = sorted(tot)
    if not months:
        return None
    recent = set(months[-24:])
    rank = sorted(cty, key=lambda n: -sum(q for t, (q, *_) in cty[n].items() if t in recent))
    top = [n for n in rank[:top_n] if sum(q for t, (q, *_) in cty[n].items() if t in recent) > 0]
    # [date, quantity, value] + [freight + insurance, tariff] for imports
    ser = lambda m: [[month_end(t), round(m[t][0], 3), round(m[t][1])] + ([round(m[t][2]), round(m[t][3])] if is_import else []) for t in months if t in m]
    other = {t: [tot[t][i] - sum(cty[n][t][i] for n in top if t in cty[n]) for i in range(4)] for t in months}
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
            if p.get("districts", True):
                jobs.append((p["key"], p["flow"], pre, "DIST"))
    with ThreadPoolExecutor(max_workers=4) as ex:
        results = list(ex.map(lambda j: pull(key, j[1], j[2], start, j[3]), jobs))
    got = defaultdict(list)
    for (k, flow, _, by), rows in zip(jobs, results):
        got[(k, by)].extend(rows)
    # Tariff on imports: add an estimate where Census left the duty blank
    codes = {p["key"]: p["hs"] for p in cfg["products"] if p["flow"] == "imports"}
    djobs = [(k, pre, by) for k, pres in codes.items() for pre in pres for by in ("CTY", "DIST")]
    with ThreadPoolExecutor(max_workers=4) as ex:
        dres = list(ex.map(lambda j: pull_duty(key, j[1], start, j[2]), djobs))
    lines = defaultdict(list)
    for (k, _, by), rows in zip(djobs, dres):
        lines[(k, by)].extend(rows)
    tariffs, blank_share = Tariffs(), {}
    for k in codes:
        origin_rows = lines[(k, "CTY")]
        est = estimates(origin_rows, lines[(k, "DIST")], blank_rates(origin_rows, tariffs))
        for by in ("CTY", "DIST"):
            add_tariff(got[(k, by)], est[by])
        last = max((r["month"] for r in origin_rows), default="")
        value = lambda codes_=None: sum(r["value"] for r in origin_rows if r["month"] == last and (codes_ is None or r["rp"] in codes_))
        blank_share[k] = round(100 * value(BLANK) / value()) if value() else 0
    products, latest = [], ""
    for p in cfg["products"]:
        rec = {"key": p["key"], "name": p["name"], "flow": p["flow"], "hs": p["hs"], "note": p.get("note", "")}
        if p["key"] in blank_share:
            rec["tariff_estimated_pct"] = blank_share[p["key"]]   # % of the latest month's value whose duty Census left blank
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
        "as_of": latest, "tariffs_verified_through": str(tariffs.t["verified_through"]), "products": products,
    })


if __name__ == "__main__":
    main()
