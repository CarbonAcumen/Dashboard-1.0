"""Canada Clean Fuel Regulations page: supply, credits created, deficits and bank.

Updated automatically:
- Statistics Canada table 25-10-0081-01: monthly ethanol, renewable diesel +
  biodiesel, gasoline and distillate volumes. Deficits are calculated from these
  (ECCC does not publish them): fossil litres x that year's CI step x energy
  density, scaled so that 2025 matches ECCC's 15.6 Mt estimate.
- ECCC quarterly credit market reports (PDF, Table 3): credits created by fuel.

Carbon Acumen estimates, from pipeline/cfr_estimates/*.csv (edit by hand):
  balance.csv            credits by source, deficits and bank, t CO2e per quarter
  outlook.csv            supply outlook to 2030, million t
  marginal_cost.csv      renewable diesel breakeven and value per litre
  compliance_prices.csv  compliance fund price and clearance cap, C$/t
  credits_created.csv    ECCC Table 3 for quarters no longer posted by ECCC
"""
from __future__ import annotations

import csv
import io
import re
import zipfile
from pathlib import Path

import pandas as pd
import requests

from common import load_config, write_json
from fetch_programs import eccc_file, eccc_list, quarter_date

UA = {"User-Agent": "Mozilla/5.0 (price-dashboard)"}
EST = Path(__file__).with_name("cfr_estimates")
FUELS = {"ethanol": "Fuel ethanol", "rd_bd": "Renewable fuels except fuel ethanol",
         "gasoline": "Finished motor gasoline", "distillate": "Distillate fuel oil"}
FLOWS = {"production": "Renewable fuel plant net production, supply", "imports": "Imports, supply",
         "exports": "Exports, disposition", "stock_change": "Stock change, disposition"}
SOLD = "Products supplied, disposition"


def estimates(name: str) -> list[dict]:
    """Rows of a cfr_estimates file; numbers as floats, blanks as None."""
    with open(EST / f"{name}.csv", newline="", encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    return [{k: v if k in ("quarter", "month") else (float(v) if v.strip() else None) for k, v in r.items()} for r in rows]


def by_quarter(rows: list[dict]) -> dict:
    """{column: [[quarter end, value], ...]}"""
    date = lambda r: quarter_date(r["quarter"][:4], r["quarter"][-1])
    return {k: [[date(r), r[k]] for r in rows if r[k] is not None] for k in rows[0] if k != "quarter"}


# ---------------- Statistics Canada volumes and deficits ----------------
def statcan_supply(cfg) -> pd.DataFrame:
    """Monthly volumes for Canada in million litres, one column per fuel and flow."""
    r = requests.get(cfg["statcan_zip"], headers=UA, timeout=180)
    r.raise_for_status()
    z = zipfile.ZipFile(io.BytesIO(r.content))
    name = next(n for n in z.namelist() if n.endswith(".csv") and "MetaData" not in n)
    d = pd.read_csv(z.open(name), usecols=["REF_DATE", "GEO", "Supply and disposition", "Products", "VALUE"], encoding="utf-8-sig")
    d = d[(d["GEO"] == "Canada") & d["Products"].isin(FUELS.values())]
    p = d.pivot_table(index="REF_DATE", columns=["Products", "Supply and disposition"], values="VALUE", aggfunc="first") / 1000
    out = pd.DataFrame(index=pd.PeriodIndex(p.index, freq="M"))
    for key in ("ethanol", "rd_bd"):
        for flow, label in FLOWS.items():
            out[f"{key}_{flow}"] = p[(FUELS[key], label)].fillna(0).values
        out[f"{key}_use"] = out[f"{key}_production"] + out[f"{key}_imports"] - out[f"{key}_exports"] - out[f"{key}_stock_change"]
    for key in ("gasoline", "distillate"):
        out[f"{key}_sold"] = p[(FUELS[key], SOLD)].values
    # Renewable fuel plant output is reported only from 2020; before that it reads as zero.
    return out.dropna(subset=["gasoline_sold", "distillate_sold"]).loc["2020-01":]


def full_quarters(m: pd.DataFrame) -> pd.DataFrame:
    g = m.groupby(m.index.asfreq("Q"))
    return g.sum()[g.size() == 3]


def deficits(q: pd.DataFrame, cfg) -> dict:
    out = {"Gasoline": [], "Diesel": []}
    for per, r in q.iterrows():
        step = cfg["ci_step"].get(per.year)
        if step is None or per < pd.Period("2023Q3", "Q"):   # the requirement began in July 2023
            continue
        for name, sold, bio, mj in (("Gasoline", "gasoline_sold", "ethanol_use", cfg["mj_per_litre"]["gasoline"]),
                                    ("Diesel", "distillate_sold", "rd_bd_use", cfg["mj_per_litre"]["diesel"])):
            out[name].append([per.end_time.strftime("%Y-%m-%d"), round(step * (r[sold] - r[bio]) * mj * cfg["deficit_scale"])])
    return out


def supply_series(m: pd.DataFrame, q: pd.DataFrame) -> dict:
    rows = lambda s: [[p.end_time.strftime("%Y-%m-%d"), round(float(v), 2)] for p, v in s.dropna().items()]
    roll = m.rolling(12).sum()
    return {"quarterly": {c: rows(q[c]) for c in q.columns if not c.endswith("stock_change")},
            "blend": {"Ethanol share of gasoline": rows(roll["ethanol_use"] / roll["gasoline_sold"] * 100),
                      "RD + biodiesel share of distillate": rows(roll["rd_bd_use"] / roll["distillate_sold"] * 100)}}


# ---------------- ECCC quarterly reports ----------------
def number(token: str) -> int:
    """'693,359' -> 693359; '-' (withheld) and anything else -> 0"""
    return int(token.replace(",", "")) if re.fullmatch(r"[\d,]+", token) else 0


def table3(text: str) -> dict | None:
    """Credits created by group, from the text of Table 3. Each row reads: produced m3, credits, imported m3, credits, CI..."""
    def credits(label):
        t = re.search(rf"^{label} (\S+) (\S+) (\S+) (\S+)", text, re.M)
        return (number(t[2]), number(t[4])) if t else None
    total, ethanol = credits("Total Liquid"), credits("Ethanol")
    if not total or not ethanol or not all(total) or not any(ethanol):
        return None
    gas = 0
    for line in text.split("Total Liquid", 1)[1].split("Notes:")[0].splitlines()[1:]:
        t = re.match(r"(?:Biogas\w? |Renewable Natural Gas\w? )?(\d[\d,]*|-|–) (\S+) (\S+) (\S+)", line)
        if t:
            gas += number(t[2]) + number(t[4])
    return {"domestic_liquid": total[0], "imported_liquid": total[1], "gaseous": gas,
            "ethanol_domestic": ethanol[0], "ethanol_imported": ethanol[1]}


def created_credits(eccc) -> dict:
    """ECCC Table 3 by quarter: the saved quarters plus every report ECCC has posted."""
    import pdfplumber
    keep = ("domestic_liquid", "imported_liquid", "gaseous", "ethanol_domestic", "ethanol_imported")
    rows = {r["quarter"]: {k: r[k] for k in keep} for r in estimates("credits_created")}
    try:
        for folder in sorted(f for f in eccc_list(eccc, "", dirs=True) if re.fullmatch(r"20\d\d", f)):
            for p in eccc_list(eccc, folder):
                m = re.search(r"(20\d\d) Quarterly .*Q([1-4])", p)
                if not (m and p.lower().endswith(".pdf")):
                    continue
                with pdfplumber.open(io.BytesIO(eccc_file(eccc, p))) as pdf:
                    pages = [pg.extract_text() or "" for pg in pdf.pages[:8]]
                got = next((t for t in map(table3, pages) if t), None)
                if got:
                    rows[f"{m[1]} Q{m[2]}"] = got
                else:
                    print(f"  ! no Table 3 read from {p}")
    except Exception as e:
        print(f"  ! ECCC quarterly reports: {e}; using the quarters read so far")
    out = {"Domestic ethanol": [], "Imported ethanol": [], "Domestic RD, biodiesel, other": [],
           "Imported RD, biodiesel, other": [], "Renewable gas": []}
    for q, r in sorted(rows.items()):
        d = quarter_date(q[:4], q[-1])
        for name, v in zip(out, (r["ethanol_domestic"], r["ethanol_imported"], r["domestic_liquid"] - r["ethanol_domestic"],
                                 r["imported_liquid"] - r["ethanol_imported"], r["gaseous"])):
            out[name].append([d, round(v)])
    return out


def main():
    cfg = load_config()["programs"]
    c = cfg["canada_cfr"]
    m = statcan_supply(c)
    q = full_quarters(m)
    month_end = lambda s: pd.Period(s, "M").end_time.strftime("%Y-%m-%d")
    cost = estimates("marginal_cost")
    write_json("cfr", {
        "source": "Statistics Canada table 25-10-0081-01; ECCC Clean Fuel Regulations credit market reports; Carbon Acumen estimates",
        "estimates_as_of": c["estimates_as_of"],
        "supply": supply_series(m, q),
        "deficits": deficits(q, c),
        "created": created_credits(c),
        "balance": by_quarter(estimates("balance")),
        "outlook": estimates("outlook"),
        "cost": {k: [[month_end(r["month"]), r[k]] for r in cost if r[k] is not None] for k in cost[0] if k != "month"},
        "compliance_prices": {str(int(r["year"])): [r["fund_price"], r["clearance_cap"]] for r in estimates("compliance_prices")},
    })


if __name__ == "__main__":
    main()
