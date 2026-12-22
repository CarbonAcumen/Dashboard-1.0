"""Monthly RIN flows from EPA's public EMTS spreadsheets:

  * gross generation by production month (rindata_<mon><yyyy>.csv)
  * separations (separatetransaction_<mon><yyyy>.csv)
  * retirements (retiretransaction_<mon><yyyy>.csv)

EPA publishes separations and retirements as running totals per RIN year, as
of each monthly file. A month's flow is therefore this month's file minus last
month's file (summed over all RIN years, per D-code and reason). Generation is
already monthly (by production month) in the latest file.

Net generation (our definition, shown on the dashboard):
    gross generation
  - RINs separated on export (separation reason 50)
  - RINs retired for reasons other than compliance (spills, invalid RINs,
    non-transport use, volume corrections, ...)

Old monthly files never change, so their totals are cached in
dashboard/data/cache/rin_snapshots.json and only new files are downloaded.
"""
from __future__ import annotations

import io
import json
import re

import pandas as pd
import requests

from common import DATA_DIR, write_json

PAGES = {
    "gen": "https://www.epa.gov/fuels-registration-reporting-and-compliance-help/spreadsheet-rin-generation-and-renewable-fuel",
    "sep": "https://www.epa.gov/fuels-registration-reporting-and-compliance-help/spreadsheet-rin-separation-data-renewable-fuel",
    "ret": "https://www.epa.gov/fuels-registration-reporting-and-compliance-help/spreadsheet-rin-retirement-data-renewable-fuel",
}
PREFIX = {"gen": "rindata", "sep": "separatetransaction", "ret": "retiretransaction"}
UA = {"User-Agent": "Mozilla/5.0 (price-dashboard)"}
MON = {m: i for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}
D_CODES = {3: "D3", 4: "D4", 5: "D5", 6: "D6", 7: "D7"}
EXPORT_SEP = {50}
# Retirements that meet an obligation (annual compliance, remedial compliance, SRE alt. compliance, enforcement).
COMPLIANCE_RET = {70, 80, 110, 120, 130, 150}
CACHE = DATA_DIR / "cache" / "rin_snapshots.json"
START_YEAR = 2019  # monthly flows from here on


def get(url):
    r = requests.get(url, headers=UA, timeout=120)
    r.raise_for_status()
    return r


def file_month(url):
    m = re.search(r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[-_]?(20\d\d)", url.rsplit("/", 1)[-1], re.I)
    return f"{m.group(2)}-{MON[m.group(1).lower()]:02d}" if m else None


def csv_links(kind):
    html = get(PAGES[kind]).text
    out = {}
    for u in sorted(set(re.findall(r'href="(https://www\.epa\.gov/[^"]+\.csv)"', html))):
        name = u.rsplit("/", 1)[-1].lower()
        if not name.startswith(PREFIX[kind]):
            continue
        mo = file_month(u)
        if mo:
            out.setdefault(mo, u)  # first link per month wins (the page lists newest first)
    return out


def norm(df):
    df.columns = [re.sub(r"[^a-z]", "", c.lower()) for c in df.columns]
    return df


def totals(kind, url):
    """{D-code: {reason: qty}} summed over all RIN years, plus per-RIN-year totals by D-code."""
    df = norm(pd.read_csv(io.BytesIO(get(url).content)))
    fuel = "fuelcd" if "fuelcd" in df else "fuelcode"
    reason = next(c for c in df.columns if c.endswith("reasoncd"))
    qty = "rinquantity"
    df = df[df[fuel].isin(D_CODES)]
    tot = {}
    for (f, r), v in df.groupby([fuel, reason])[qty].sum().items():
        tot.setdefault(D_CODES[int(f)], {})[str(int(r))] = int(v)
    by_year = {}
    for (y, f), v in df.groupby(["rinyear", fuel])[qty].sum().items():
        by_year.setdefault(str(int(y)), {})[D_CODES[int(f)]] = int(v)
    return {"totals": tot, "by_year": by_year}


def month_end(ym):
    return pd.Period(ym, "M").end_time.strftime("%Y-%m-%d")


def diff_flows(snaps, pick):
    """Monthly change of the running totals between consecutive monthly files."""
    months = sorted(snaps)
    out = {}
    for a, b in zip(months, months[1:]):
        if (pd.Period(b, "M") - pd.Period(a, "M")).n != 1:
            continue  # a month is missing: don't lump two months into one bar
        if int(b[:4]) < START_YEAR:
            continue
        for d in D_CODES.values():
            va = sum(q for r, q in snaps[a]["totals"].get(d, {}).items() if pick(int(r)))
            vb = sum(q for r, q in snaps[b]["totals"].get(d, {}).items() if pick(int(r)))
            out.setdefault(d, []).append([month_end(b), vb - va])
    return out


def main():
    cache = json.loads(CACHE.read_text()) if CACHE.exists() else {}
    snaps = {"sep": {}, "ret": {}}
    for kind in ("sep", "ret"):
        for mo, url in csv_links(kind).items():
            if int(mo[:4]) < START_YEAR - 1:
                continue
            key = url.rsplit("/", 1)[-1]
            if key not in cache:
                print(f"  downloading {key}")
                cache[key] = {"month": mo, **totals(kind, url)}
            snaps[kind][mo] = cache[key]
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(json.dumps(cache, separators=(",", ":")))

    # Gross generation by production month, from the newest generation file.
    gl = csv_links("gen")
    latest = max(gl)
    g = norm(pd.read_csv(io.BytesIO(get(gl[latest]).content)))
    g = g[g["fuelcode"].isin(D_CODES) & (g["rinyear"] >= START_YEAR)]
    gross = {}
    for (f, y, m), v in g.groupby(["fuelcode", "rinyear", "productionmonth"])["rinquantity"].sum().items():
        gross.setdefault(D_CODES[int(f)], []).append([month_end(f"{int(y)}-{int(m):02d}"), int(v)])
    for v in gross.values():
        v.sort()

    sep_all = diff_flows(snaps["sep"], lambda r: True)
    sep_exp = diff_flows(snaps["sep"], lambda r: r in EXPORT_SEP)
    ret_comp = diff_flows(snaps["ret"], lambda r: r in COMPLIANCE_RET)
    ret_other = diff_flows(snaps["ret"], lambda r: r not in COMPLIANCE_RET)

    net = {}
    for d, ser in gross.items():
        ex = dict(map(tuple, sep_exp.get(d, []))); ot = dict(map(tuple, ret_other.get(d, [])))
        net[d] = [[t, v - ex[t] - ot[t]] for t, v in ser if t in ex and t in ot]

    # Running totals by RIN year from the newest files (current-year picture).
    ls, lr = snaps["sep"][max(snaps["sep"])], snaps["ret"][max(snaps["ret"])]
    gen_year = {}
    for (f, y), v in g.groupby(["fuelcode", "rinyear"])["rinquantity"].sum().items():
        gen_year.setdefault(str(int(y)), {})[D_CODES[int(f)]] = int(v)
    years = sorted(gen_year)[-3:]
    vintage = [{"year": y, "d": d, "generated": gen_year[y].get(d), "separated": ls["by_year"].get(y, {}).get(d),
                "retired": lr["by_year"].get(y, {}).get(d)} for y in years for d in D_CODES.values()]

    write_json("epa_rin_flows", {
        "source": "EPA EMTS public RIN spreadsheets (https://www.epa.gov/fuels-registration-reporting-and-compliance-help/spreadsheet-rin-generation-and-renewable-fuel)",
        "as_of": {"generation": latest, "separation": max(snaps["sep"]), "retirement": max(snaps["ret"])},
        "partial_month": month_end(latest),  # newest production month is still being reported
        "gross": gross, "net": net, "separated": sep_all, "separated_export": sep_exp,
        "retired_compliance": ret_comp, "retired_other": ret_other, "vintage": vintage,
        "definitions": {
            "net": "Gross generation minus RINs separated on export (reason 50) minus RINs retired for non-compliance reasons (spills, invalid RINs, non-transport use, volume corrections, voluntary, etc.).",
            "compliance_retire_codes": sorted(COMPLIANCE_RET),
        },
    })


if __name__ == "__main__":
    main()
