"""Other clean fuel programs: Oregon CFP, British Columbia LCFS, Washington CFS
(and New Mexico CTFP once it publishes data). Credit prices and, where the
regulator publishes them, quarterly credits / deficits / volumes by fuel.
"""
from __future__ import annotations

import io
import re
from urllib.parse import urljoin

import pandas as pd
import requests

from common import load_config, series_from_df, write_json
from quarterly import parse_sheet

UA = {"User-Agent": "Mozilla/5.0 (price-dashboard)"}
MONTHS = {m: i for i, m in enumerate(["january", "february", "march", "april", "may", "june", "july",
                                      "august", "september", "october", "november", "december"], 1)}


def get(url):
    r = requests.get(url, headers=UA, timeout=120)
    r.raise_for_status()
    return r


def links(page, pattern):
    html = get(page).text
    return [urljoin(page, h) for h in re.findall(r'href="([^"]+)"', html) if re.search(pattern, h, re.I)]


def newest_quarter_link(urls):
    def key(u):
        m = re.search(r"q([1-4])[^0-9]*?(20\d\d|\d\d)(?!\d)", u.rsplit("/", 1)[-1], re.I)
        if not m:
            return (0, 0)
        y = int(m.group(2)); y += 2000 if y < 100 else 0
        return (y, int(m.group(1)))
    return max(urls, key=key) if urls else None


def month_end(year, month):
    return pd.Period(f"{int(year)}-{int(month):02d}", "M").end_time.normalize()


def keep(sections, names):
    return {k: v for k, v in sections.items() if not names or k in names}


def transfer_report(content: bytes) -> pd.DataFrame:
    """Oregon DEQ and WA Ecology share a layout: sheet 'Monthly Credit Transfer
    Summary' with Year | Month | Total Credits | Total Value | Avg Price."""
    raw = pd.read_excel(io.BytesIO(content), sheet_name="Monthly Credit Transfer Summary", header=None)
    rows, year = [], None
    for _, r in raw.iloc[1:].iterrows():
        if pd.notna(r[0]) and str(r[0]).strip().isdigit():
            year = int(r[0])
        m = MONTHS.get(str(r[1]).strip().lower())
        if year and m:
            rows.append({"date": month_end(year, m), "price": pd.to_numeric(r[4], errors="coerce"),
                         "volume": pd.to_numeric(r[2], errors="coerce")})
    df = pd.DataFrame(rows)
    return df[(df["volume"] > 0) & (df["price"] > 0)]


# ---------------- Oregon ----------------
def oregon(cfg):
    out = {"name": "Oregon CFP", "units": "$/credit (t CO2e)"}
    df = transfer_report(get(cfg["monthly_xlsx"]).content)
    out["price"] = series_from_df(df, "date", "price")
    out["volume"] = series_from_df(df, "date", "volume")
    q = newest_quarter_link(links(cfg["quarterly_page"], r"cfp.*q.*\.xlsx$|cfpq.*\.xlsx$"))
    if q:
        raw = pd.read_excel(io.BytesIO(get(q).content), sheet_name="Data Summary", header=None)
        out["quarterly"] = keep(parse_sheet(raw), cfg.get("sections"))
        out["quarterly_source"] = q
    return out


# ---------------- British Columbia ----------------
def bc(cfg):
    out = {"name": "British Columbia LCFS", "units": "C$/credit (t CO2e)"}
    x = links(cfg["credit_market_page"], r"credit_market_data.*\.xlsx$")
    if not x:
        raise ValueError("BC credit market workbook not found")
    raw = pd.read_excel(io.BytesIO(get(x[0]).content), sheet_name=0, header=None)
    rows = []
    for _, r in raw.iterrows():
        d = pd.to_datetime(str(r[0]).strip(), format="%B-%Y", errors="coerce")
        if pd.notna(d):
            rows.append({"date": month_end(d.year, d.month), "price": pd.to_numeric(r[3], errors="coerce"),
                         "volume": pd.to_numeric(r[2], errors="coerce")})
    df = pd.DataFrame(rows).dropna()
    df = df[(df["volume"] > 0) & (df["price"] > 0)]
    out["price"] = series_from_df(df, "date", "price")
    out["volume"] = series_from_df(df, "date", "volume")
    out["source"] = x[0]
    try:
        out.update(bc_annual(cfg))
    except Exception as e:
        print(f"  ! BC annual summary: {e}")
    return out


def _num(tok: str):
    tok = tok.replace(",", "")
    if tok in ("-", "–"):
        return 0.0
    neg = tok.startswith("(") and tok.endswith(")")
    try:
        v = float(tok.strip("()"))
    except ValueError:
        return None
    return -v if neg else v


def bc_annual(cfg):
    """BC's annual compliance summary (Information Bulletin RLCF-007, PDF):
    Table 11 credit market summary and Table 9 net credits by fuel."""
    import pdfplumber
    pdfs = links(cfg["bulletin_page"], r"rlcf0?07.*\.pdf")
    if not pdfs:
        raise ValueError("RLCF-007 PDF not found")
    with pdfplumber.open(io.BytesIO(get(pdfs[0]).content)) as pdf:
        text = "\n".join((pg.extract_text() or "") for pg in pdf.pages)
    annual: dict[str, dict[str, list]] = {"Credit market (t CO2e)": {}, "Net credits (debits) by fuel (t CO2e)": {}}
    # Table 11: "2024 (3,785,624) 4,069,263 440,224 723,863"
    t11 = text[text.find("Table 11"):]
    cols = ["Debits from fuel supply", "Credits from fuel supply", "Credits from initiative agreements", "Surplus credits (debits)"]
    for m in re.finditer(r"^(20\d\d)(?: [A-Z])? (\S+) (\S+) (\S+) (\S+)$", t11, re.M):
        d = f"{m.group(1)}-12-31"
        for c, tok in zip(cols, m.groups()[1:]):
            v = _num(tok)
            if v is not None:
                annual["Credit market (t CO2e)"].setdefault(c, []).append([d, v])
    # Table 9: header "Class 2016 ... 2025", rows "<Fuel> <Class> n n n ..."
    t9 = text[text.find("Table 9"):text.find("Table 10")]
    years = re.search(r"Class((?: 20\d\d)+)", t9)
    if years:
        ys = years.group(1).split()
        for line in t9.splitlines():
            toks = line.split()
            if len(toks) < len(ys) + 1:
                continue
            vals = [_num(t) for t in toks[-len(ys):]]
            if any(v is None for v in vals):
                continue
            label = " ".join(toks[:-len(ys)])
            if not label or label.startswith("Class"):
                continue
            label = re.sub(r"\s+[A-Z]\s+", " ", f" {label} ").strip()  # drop footnote letters
            if label in ("Diesel", "Gasoline", "Jet"):
                continue  # sub-rows of multi-class fuels (CNG, hydrogen, propane): ambiguous in text
            m2 = re.match(r"(.+) (Diesel|Gasoline|Jet)$", label)
            if m2:
                label = f"{m2.group(1)} ({m2.group(2).lower()} class)"
            annual["Net credits (debits) by fuel (t CO2e)"][label] = [[f"{y}-12-31", v] for y, v in zip(ys, vals)]
    return {"annual": annual, "annual_source": pdfs[0]}


# ---------------- Washington ----------------
def washington(cfg):
    out = {"name": "Washington CFS", "units": "$/credit (t CO2e)"}
    files = links(cfg["library_page"], r"\.xlsx?$")

    def month_key(u):
        m = re.search(r"_([A-Za-z]+)(20\d\d)\.xlsx", u)
        return (int(m.group(2)), MONTHS.get(m.group(1).lower(), 0)) if m else (0, 0)

    monthly = [f for f in files if "CreditTransferActivityReport" in f]
    if monthly:
        newest = max(monthly, key=month_key)
        df = transfer_report(get(newest).content)
        out["price"] = series_from_df(df, "date", "price")
        out["volume"] = series_from_df(df, "date", "volume")
        out["source"] = newest
    q = newest_quarter_link([f for f in files if re.search(r"quarterlysummary_Q[1-4]20\d\d\.xlsx$", f, re.I)])
    if q:
        raw = pd.read_excel(io.BytesIO(get(q).content), sheet_name="Data Summary", header=None)
        out["quarterly"] = keep(parse_sheet(raw), cfg.get("sections"))
        out["quarterly_source"] = q
    if "price" not in out and "quarterly" not in out:
        raise ValueError("no Washington data files found on the library page")
    return out


# ---------------- New Mexico ----------------
def new_mexico(cfg):
    files = links(cfg["reports_page"], r"\.xlsx?$")
    data = [f for f in files if re.search(r"credit|transfer|quarter|summary|data", f, re.I) and not re.search(r"CI-Calc", f, re.I)]
    if not data:
        return {"name": "New Mexico CTFP", "note": "NMED has not published credit price or quarterly data yet; this source is checked on every run."}
    raw = pd.read_excel(io.BytesIO(get(data[0]).content), sheet_name=0, header=None)
    try:
        return {"name": "New Mexico CTFP", "quarterly": parse_sheet(raw), "quarterly_source": data[0]}
    except ValueError:
        return {"name": "New Mexico CTFP", "note": f"New file found but not parsed yet: {data[0]}"}


def main():
    cfg = load_config()["programs"]
    progs = []
    for fn, key in ((oregon, "oregon"), (washington, "washington"), (bc, "british_columbia"), (new_mexico, "new_mexico")):
        try:
            p = fn(cfg[key])
            progs.append(p)
            print(f"  {p['name']}: price pts {len(p.get('price', []))}, quarterly sections {list(p.get('quarterly', {}))}{' — ' + p['note'] if p.get('note') else ''}")
        except Exception as e:  # one program failing shouldn't drop the others
            print(f"  ! {key}: {e}")
            progs.append({"name": key.replace('_', ' ').title(), "note": f"Fetch failed on last run: {e}"})
    write_json("programs", {"source": "Oregon DEQ, WA Ecology, BC Ministry of Energy, NMED", "programs": progs})


if __name__ == "__main__":
    main()
