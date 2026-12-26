"""Renewable fuel demand, blend rates, movements between PADDs and biofuel
feedstock use, from EIA's monthly petroleum data (Petroleum Supply Monthly and
Monthly Biofuels Capacity and Feedstocks Update). Needs EIA_API_KEY.

Demand = product supplied + refinery and blender net inputs, which is how EIA
defines biofuel consumption. Blended biofuel is already inside the gasoline and
ULSD product supplied figures, so a fuel pool is the petroleum product's
product supplied plus only the biofuel's own product supplied."""
from __future__ import annotations

import calendar
import os
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

import requests

from common import load_config, write_json

API = "https://api.eia.gov/v2/petroleum"
PAGE = 5000
AREAS = {"NUS": "US", "R10": "PADD 1", "R20": "PADD 2", "R30": "PADD 3", "R40": "PADD 4", "R50": "PADD 5"}
FUELS = {"ethanol": "EPOOXE", "rd": "EPOORDO", "biodiesel": "EPOORDB", "other": "EPOORO"}
GASOLINE, ULSD, JET = "EPM0F", "EPDXL0", "EPJK"   # ULSD: distillate with 0 to 15 ppm sulfur
MODES = {"rail": ("move/rail", "RAIL"), "water": ("move/tb", "BMV"), "pipeline": ("move/pipe", "LMV")}
# EIA only counts biodiesel, renewable diesel and other biofuels as product
# supplied from January 2021 (US) and January 2023 (by PADD).
BIO_START = {"US": "2021-01", "PADD": "2023-01"}


def month_end(period: str) -> str:
    y, m = int(period[:4]), int(period[5:7])
    return f"{period}-{calendar.monthrange(y, m)[1]:02d}"


def fetch(route: str, start: str, **facets) -> list[dict]:
    params = [("api_key", os.environ["EIA_API_KEY"]), ("frequency", "monthly"), ("data[0]", "value"),
              ("start", start), ("length", PAGE), ("sort[0][column]", "period"), ("sort[0][direction]", "asc"),
              ("sort[1][column]", "series"), ("sort[1][direction]", "asc")]
    params += [(f"facets[{k}][]", v) for k, vs in facets.items() for v in vs]
    rows: list[dict] = []
    while True:
        for attempt in range(4):
            r = requests.get(f"{API}/{route}/data/", params=params + [("offset", len(rows))], timeout=90)
            if r.status_code != 429 and r.status_code < 500:
                break
            time.sleep(5 * (attempt + 1))
        if not r.ok:   # not raise_for_status: its message would print the key
            raise RuntimeError(f"EIA {route}: HTTP {r.status_code}")
        page = r.json()["response"]["data"]
        rows += page
        if len(page) < PAGE:
            return rows


def values(rows: list[dict], units: str) -> dict:
    """{(product, process, area): {period: value}}; withheld values are left out."""
    out = defaultdict(dict)
    for x in rows:
        if x["units"] == units and x["value"] is not None:
            out[x["product"], x["process"], x["duoarea"]][x["period"]] = float(x["value"])
    return out


def pts(d: dict) -> list[list]:
    return [[month_end(p), round(v, 3)] for p, v in sorted(d.items())]


def demand(rows: list[dict]) -> dict:
    v = values(rows, "MBBL")
    get = lambda prod, proc, area: v.get((prod, proc, area), {})
    months = sorted(get(GASOLINE, "VPP", "NUS").keys() & get(ULSD, "VPP", "NUS").keys())
    out = {"fuels": {f: {} for f in FUELS}, "pools": {p: {} for p in ("gasoline", "diesel", "all")}}
    for code, area in AREAS.items():
        bio_start = BIO_START["US" if area == "US" else "PADD"]
        bio_months = [m for m in months if m >= bio_start]
        vpp = {f: get(p, "VPP", code) for f, p in FUELS.items()}
        for f, p in FUELS.items():
            net_input = get(p, "YIR", code)
            out["fuels"][f][area] = pts({m: vpp[f].get(m, 0) + net_input.get(m, 0) for m in (months if f == "ethanol" else bio_months)})
        gas = {m: get(GASOLINE, "VPP", code)[m] + vpp["ethanol"].get(m, 0) for m in months}
        diesel = {m: get(ULSD, "VPP", code)[m] + vpp["rd"].get(m, 0) + vpp["biodiesel"].get(m, 0) for m in bio_months}
        out["pools"]["gasoline"][area] = pts(gas)
        out["pools"]["diesel"][area] = pts(diesel)
        out["pools"]["all"][area] = pts({m: gas[m] + diesel[m] + get(JET, "VPP", code)[m] + vpp["other"].get(m, 0) for m in bio_months})
    return out


def movements(by_mode: dict[str, list[dict]]) -> dict:
    """{fuel: [{from, to, mode, data}]}. EIA's area code is receiver-shipper: R10-R20 = PADD 1 receipts from PADD 2."""
    names = {p: f for f, p in FUELS.items()}
    out = {f: [] for f in FUELS}
    for mode, rows in by_mode.items():
        for (prod, _, duo), d in sorted(values(rows, "MBBL").items()):
            to, _, frm = duo.partition("-")
            if to not in AREAS or frm not in AREAS or not any(d.values()):   # skips sub-PADD detail and empty routes
                continue
            out[names[prod]].append({"from": AREAS[frm], "to": AREAS[to], "mode": mode, "data": pts({m: x for m, x in d.items() if x})})
    return out


def feedstocks(rows: list[dict], cfg: list[dict]) -> list[dict]:
    v = {k[0]: d for k, d in values(rows, "MMLB").items()}
    months = sorted({m for d in v.values() for m in d})
    items = []
    for c in cfg:
        total = defaultdict(float)
        for code in c["codes"]:
            for m, x in v.get(code, {}).items():
                total[m] += x
        item = {"name": c["name"], "group": c["group"], "data": pts(total),
                "withheld": [month_end(m) for m in months if m not in total]}
        for plant in ("biodiesel", "rd"):
            if c.get(plant):
                item[plant] = pts(v.get(c[plant], {}))
        items.append(item)
    return items


def main():
    if not os.environ.get("EIA_API_KEY"):
        print("  - EIA_API_KEY not set; skipping renewable fuel demand")
        return
    cfg = load_config()["demand"]
    start, fuels, areas = cfg["start"], list(FUELS.values()), list(AREAS)
    with ThreadPoolExecutor(4) as ex:
        supplied = ex.submit(fetch, "cons/psup", start, process=["VPP"], duoarea=areas, product=fuels + [GASOLINE, ULSD, JET])
        inputs = ex.submit(fetch, "pnp/inpt", start, process=["YIR"], duoarea=areas, product=fuels)
        moves = {m: ex.submit(fetch, route, start, process=[proc], product=fuels) for m, (route, proc) in MODES.items()}
        feed = ex.submit(fetch, "pnp/feedbiofuel", cfg["feedstock_start"], duoarea=["NUS"])
        d = demand(supplied.result() + inputs.result())
        mv = movements({m: f.result() for m, f in moves.items()})
        fs = feedstocks(feed.result(), cfg["feedstocks"])
    write_json("demand", {"source": "U.S. Energy Information Administration", "as_of": d["fuels"]["ethanol"]["US"][-1][0],
                          "units": "thousand barrels per month", **d, "movements": mv, "feedstocks": fs})


if __name__ == "__main__":
    main()
