"""Canadian imports of biofuel feedstocks from Statistics Canada's Canadian
International Merchandise Trade (CIMT) open data
(https://www150.statcan.gc.ca/n1/pub/71-607-x/2021004/imp-eng.htm).

StatCan publishes one zip per year with every HS10 import line by month,
country of origin and province of clearance (value in Canadian dollars,
quantity in the line's unit). The zips are large (70-90 MB), so the rows for the
configured HS10 codes are kept in dashboard/data/cache/statcan_trade.json and a
year's zip is downloaded again only when StatCan changes it (ETag check).

Values are converted to US dollars at the monthly average USD/CAD rate (Yahoo),
so implied prices compare with the US Census series.
"""
from __future__ import annotations

import calendar
import csv
import datetime as dt
import io
import json
import re
import tempfile
import zipfile
from collections import defaultdict

import requests
import yfinance as yf

from common import DATA_DIR, load_config, write_json

ZIP = "https://www150.statcan.gc.ca/n1/pub/71-607-x/2021004/zip/CIMT-CICM_Imp_{y}.zip"
UA = {"User-Agent": "Mozilla/5.0 (price-dashboard)"}
CACHE = DATA_DIR / "cache" / "statcan_trade.json"
UNITS = {"KGM": ("thousand t", 1e-6), "TNE": ("thousand t", 1e-3), "LTR": ("million gal", 1 / 3.785411784 / 1e6)}
PROV = {"NL": "Newfoundland and Labrador", "NF": "Newfoundland and Labrador", "PE": "Prince Edward Island", "NS": "Nova Scotia",
        "NB": "New Brunswick", "QC": "Quebec", "ON": "Ontario", "MB": "Manitoba", "SK": "Saskatchewan", "AB": "Alberta",
        "BC": "British Columbia", "YT": "Yukon", "NT": "Northwest Territories", "NU": "Nunavut"}


def read_year(y: int, codes: set[str], cache: dict) -> None:
    url = ZIP.format(y=y)
    h = requests.head(url, headers=UA, timeout=60, allow_redirects=True)
    if h.status_code == 404:
        return
    h.raise_for_status()
    tag = h.headers.get("ETag") or h.headers.get("Last-Modified") or ""
    old = cache["years"].get(str(y))
    need_names = not cache.get("countries") and y == dt.date.today().year
    if old and old.get("etag") == tag and set(old.get("codes", [])) >= codes and not need_names:
        return
    print(f"  downloading StatCan imports {y}")
    with tempfile.TemporaryFile() as tmp:
        with requests.get(url, headers=UA, timeout=600, stream=True) as r:
            r.raise_for_status()
            for chunk in r.iter_content(1 << 20):
                tmp.write(chunk)
        tmp.seek(0)
        z = zipfile.ZipFile(tmp)
        rows, names = [], {}
        for n in z.namelist():
            base = n.rsplit("/", 1)[-1]
            if base.startswith("ODPF_6_CtyDesc"):
                for line in io.TextIOWrapper(z.open(n), encoding="latin-1"):
                    m = re.match(r"(\w\w)\s+\d+\s+\d{6}\s+999912\s+(.+?)\s{2,}", line)
                    if m:
                        names[m.group(1)] = m.group(2)
            if base.startswith("ODPFN014_"):     # HS10 detail
                f = io.TextIOWrapper(z.open(n), encoding="latin-1")
                next(f)
                for line in f:
                    if line[10:20] not in codes:
                        continue
                    ym, hs, cty, prov, _st, val, qty, uom = next(csv.reader([line]))
                    rows.append([ym, hs, cty, prov, float(val or 0), float(qty or 0), uom])
        old_names = cache.setdefault("countries", {})
        old_names.update(names)
    cache["years"][str(y)] = {"etag": tag, "codes": sorted(codes), "rows": rows}
    print(f"  {y}: {len(rows)} rows")


def month_end(ym: str) -> str:
    y, m = int(ym[:4]), int(ym[4:6])
    return f"{y}-{m:02d}-{calendar.monthrange(y, m)[1]:02d}"


def build(rows, fx, names, top_n):
    by_unit = defaultdict(float)
    for r in rows:
        if r[6] in UNITS:
            by_unit[r[6]] += r[4]
    if not by_unit:
        return None
    unit = max(by_unit, key=by_unit.get)
    label, f = UNITS[unit]
    tot = defaultdict(lambda: [0.0, 0.0, 0.0])
    grp = {"cty": defaultdict(lambda: defaultdict(lambda: [0.0, 0.0, 0.0])), "prov": defaultdict(lambda: defaultdict(lambda: [0.0, 0.0, 0.0]))}
    for ym, hs, cty, prov, v, q, u in rows:
        if u != unit:
            continue
        usd = v / fx[ym] if fx.get(ym) else None
        for a in (tot[ym], grp["cty"][names.get(cty, cty)][ym], grp["prov"][PROV.get(prov, prov)][ym]):
            a[0] += q * f
            a[1] += usd or 0
            a[2] += v
    months = sorted(tot)
    recent = set(months[-24:])
    ser = lambda m: [[month_end(t), round(m[t][0], 3), round(m[t][1]), round(m[t][2])] for t in months if t in m]

    def groups(g):
        vol = lambda n: sum(x[0] for t, x in g[n].items() if t in recent)
        top = [n for n in sorted(g, key=lambda n: -vol(n))[:top_n] if vol(n) > 0]
        other = {t: [tot[t][i] - sum(g[n][t][i] for n in top if t in g[n]) for i in range(3)] for t in months}
        return [{"name": n, "data": ser(g[n])} for n in top] + [{"name": "Other", "data": ser(other)}]

    return {"unit": label, "hs_unit": unit, "total": ser(tot), "countries": groups(grp["cty"]), "districts": groups(grp["prov"])}


def main():
    cfg = load_config()["statcan"]
    codes = {c for p in cfg["products"] for c in p["hs"]}
    cache = json.loads(CACHE.read_text()) if CACHE.exists() else {}
    cache.setdefault("years", {})
    this = dt.date.today().year
    for y in range(cfg.get("start_year", 2019), this + 1):
        read_year(y, codes, cache)
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(json.dumps(cache, separators=(",", ":")))

    h = yf.download("CAD=X", start=f"{cfg.get('start_year', 2019)}-01-01", progress=False, auto_adjust=False)["Close"]
    if hasattr(h, "columns"):
        h = h.iloc[:, 0]
    fx = {k.strftime("%Y%m"): float(v) for k, v in h.dropna().groupby(h.dropna().index.to_period("M")).mean().items()}
    if fx:  # months with no rate yet use the last one
        last = fx[max(fx)]
        fx = defaultdict(lambda: last, fx)
    rows = [r for y in cache["years"].values() for r in y["rows"]]
    names = {k: v.title() for k, v in cache.get("countries", {}).items()}
    names.update({"US": "United States", "CA": "Canada (re-imports)", "KR": "South Korea", "GB": "United Kingdom", "NL": "Netherlands"})
    products, latest = [], ""
    for p in cfg["products"]:
        rec = {"key": p["key"], "name": p["name"], "flow": "imports", "hs": p["hs"], "note": p.get("note", "")}
        b = build([r for r in rows if r[1] in p["hs"]], fx, names, cfg.get("top_countries", 6))
        if b:
            rec.update(b)
            latest = max(latest, b["total"][-1][0])
        products.append(rec)
        print(f"  {p['name']}: {len(rec.get('total', []))} months")
    write_json("statcan_trade", {"source": "Statistics Canada, Canadian International Merchandise Trade (CIMT), imports by HS10",
                                 "as_of": latest, "products": products,
                                 "notes": "Value in US$ at the monthly average USD/CAD rate (Canadian $ kept as the 4th number)."})


if __name__ == "__main__":
    main()
