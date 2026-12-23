"""RFS fundamentals from EPA's public EMTS Qlik app (the app behind EPA's RFS
data pages), for the RFS & RINs tab:

  generation  monthly RIN generation by D-code and fuel source (D4 imports kept
              apart), from the Generation table
  holdings    month-end RIN holdings of obligated parties vs RIN owners by
              D-code and RIN year, from the RIN Holding table (daily balances;
              the last balance date in each month is used)
  rvo         EPA's annual compliance tables: obligated fuel vs projected volume
              (RVO table 1), projected RVO vs reported obligation and prior-year
              deficits (table 2), and deficits carried forward (table 6)
"""
from __future__ import annotations

import re
import time

import pandas as pd

from common import write_json
from fetch_epa_rins import Qlik, qdate

CATS = {"AB": "advanced", "BD": "bbd", "CB": "cellulosic", "RF": "renewable"}


def source(d: int, cat: str, producer: str) -> str:
    c = cat.lower()
    if d == 3:
        if "liquefied" in c:
            return "LNG"
        if "natural gas" in c:
            return "CNG/RNG"
        return "Cellulosic ethanol & other"
    if d == 4:
        if producer == "Importer":
            return "Imports"
        if "renewable diesel" in c:
            return "Renewable diesel"
        if "biodiesel" in c:
            return "Biodiesel"
        if "jet" in c:
            return "Jet (SAF)"
        return "Other"
    if d == 5:
        if "naphtha" in c:
            return "Naphtha"
        if "renewable diesel" in c:
            return "Renewable diesel"
        if "ethanol" in c:
            return "Ethanol"
        return "Other"
    if d == 6:
        if "ethanol" in c:
            return "Ethanol"
        if "diesel" in c or "biodiesel" in c:
            return "RD + biodiesel"
        if "gasoline" in c:
            return "Renewable gasoline"
        return "Other"
    return "Other"


def with_retry(fn, tries=3):
    for i in range(tries):
        try:
            return fn()
        except Exception as e:  # EPA's server resets connections now and then
            if i == tries - 1:
                raise
            print(f"  retrying after: {e}")
            time.sleep(20)


def pull():
    q = Qlik()
    try:
        gen = q.table(["Generation_RIN_YEAR", "Generation_PRODUCTION_MONTH", "Generation_FUEL_CODE",
                       "Generation_PRODUCER_TYPE", "Generation_FUEL_CATEGORY", "Generation_TOTAL_RINS",
                       "Generation_TOTAL_VOLUME"])
        hold = q.table(["Holding_Reg Group", "Holding_BALANCE_Date", "Holding_RIN_YEAR", "Holding_FUEL_CD",
                        "Holding_Sum of TOTAL_RINS", "Holding_ASSIGNMENT_CD"])
        t1 = q.table(["RVO_T1_year", "RVO_T1_projected_gasoline_diesel_use", "RVO_T1_projected_exempted",
                      "RVO_T1_obligated_volume", "RVO_T1_exempted_volume", "RVO_T1_all_reported_volume"])
        t2 = q.table(["RVO_T2_parameter", "RVO_T2_year", "RVO_T2_AB", "RVO_T2_BD", "RVO_T2_CB", "RVO_T2_RF"])
        t6 = q.table(["RVO_T6_year", "RVO_T6_AB", "RVO_T6_BD", "RVO_T6_CB", "RVO_T6_RF"])
    finally:
        q.close()
    return gen, hold, t1, t2, t6


def n(v):
    v = pd.to_numeric(v, errors="coerce")
    return None if pd.isna(v) else float(v)


def main():
    gen, hold, t1, t2, t6 = with_retry(pull)

    # ---- generation by source, monthly
    gen.columns = ["y", "m", "d", "producer", "cat", "rins", "vol"]
    for c in ("y", "m", "d", "rins"):
        gen[c] = pd.to_numeric(gen[c], errors="coerce")
    gen = gen.dropna(subset=["y", "m", "d", "rins"])
    gen = gen[gen["y"] >= 2019]
    gen["date"] = pd.to_datetime(dict(year=gen["y"].astype(int), month=gen["m"].astype(int), day=1)) + pd.offsets.MonthEnd(0)
    gen["src"] = [source(int(d), str(c), str(p)) for d, c, p in zip(gen["d"], gen["cat"], gen["producer"])]
    generation = {}
    for d in (3, 4, 5, 6, 7):
        g = gen[gen["d"] == d].groupby(["src", "date"])["rins"].sum()
        if g.empty:
            continue
        generation[f"D{d}"] = {src: [[t.strftime("%Y-%m-%d"), int(v)] for t, v in s.droplevel(0).items()]
                               for src, s in g.groupby(level=0)}

    # ---- holdings: month-end balance by group, D-code and RIN year
    hold.columns = ["group", "date", "vintage", "d", "rins", "assign"]
    hold["date"] = hold["date"].map(qdate)
    for c in ("vintage", "d", "rins"):
        hold[c] = pd.to_numeric(hold[c], errors="coerce")
    hold = hold.dropna(subset=["date", "vintage", "d", "rins"])
    hold = hold[(hold["date"] >= "2023-12-01") & hold["group"].isin(["Obligated Party", "RIN Owner"])]
    hold["month"] = hold["date"].dt.to_period("M")
    last = hold.groupby("month")["date"].transform("max")
    hold = hold[hold["date"] == last]
    h = hold.groupby(["group", "d", "vintage", "date"])["rins"].sum()
    holdings = []
    for (grp, d, vin), s in h.groupby(level=[0, 1, 2]):
        if vin < 2023:
            continue
        holdings.append({"group": grp, "d": f"D{int(d)}", "vintage": int(vin),
                         "data": [[t.strftime("%Y-%m-%d"), int(v)] for t, v in s.droplevel([0, 1, 2]).items()]})

    # ---- RVO tables
    t1.columns = ["year", "projected_use", "projected_exempt", "obligated", "exempted", "reported_total"]
    rvo_volume = [{k: (int(r["year"]) if k == "year" else n(r[k])) for k in t1.columns} for _, r in t1.iterrows()]
    rvo_volume.sort(key=lambda r: r["year"])
    t2.columns = ["param", "year", "AB", "BD", "CB", "RF"]
    key = {"Projected Volume Obligation": "projected", "Reported Current-Year Volume Obligation": "reported",
           "Reported Prior-Year Deficit": "prior_deficit", "Total RVO": "total"}
    rvo = {}
    for _, r in t2.iterrows():
        k = key.get(str(r["param"]).strip())
        if not k:
            continue
        row = rvo.setdefault(int(r["year"]), {"year": int(r["year"])})
        row[k] = {CATS[c]: n(r[c]) for c in CATS}
    t6.columns = ["year", "AB", "BD", "CB", "RF"]
    deficits = sorted(({"year": int(r["year"]), **{CATS[c]: n(r[c]) for c in CATS}} for _, r in t6.iterrows()),
                      key=lambda r: r["year"])

    write_json("rfs", {
        "source": "EPA EMTS public RFS data (https://www.epa.gov/fuels-registration-reporting-and-compliance-help/public-data-renewable-fuel-standard)",
        "generation": generation,
        "holdings": holdings,
        "rvo_volume": rvo_volume,
        "rvo": sorted(rvo.values(), key=lambda r: r["year"]),
        "deficits": deficits,
        "notes": {
            "categories": "cellulosic = D3; bbd = biomass-based diesel (D4); advanced = D3+D4+D5 (+D7); renewable = all D-codes. D4+D5 need = advanced − cellulosic; D6 need = renewable − advanced.",
            "deficits": "Deficit carried forward out of each compliance year (EPA RVO table 6); it is added to the next year's obligation (the next year's 'reported prior-year deficit').",
        },
    })


if __name__ == "__main__":
    main()
