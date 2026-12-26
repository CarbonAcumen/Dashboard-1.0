"""Other clean fuel programs: Oregon CFP, British Columbia LCFS, Washington CFS
and New Mexico CTFP. Credit prices and, where the
regulator publishes them, quarterly credits / deficits / volumes by fuel.
"""
from __future__ import annotations

import html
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
    text = get(page).text
    return [urljoin(page, h) for h in re.findall(r'href="([^"]+)"', text) if re.search(pattern, h, re.I)]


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


def trades_from() -> pd.Timestamp:
    """Individual trades are kept from January 1 of last year (dashboard dot charts)."""
    return pd.Timestamp(pd.Timestamp.today().year - 1, 1, 1)


def transfer_rows(content: bytes) -> pd.DataFrame:
    """One row per transfer from the 'Credit Transfer Details' sheet, $1+ only."""
    raw = pd.read_excel(io.BytesIO(content), sheet_name="Credit Transfer Details", header=None)
    hdr = next(i for i in range(10) if any("credit price" in str(v).lower() for v in raw.iloc[i]))
    df = raw.iloc[hdr + 1:].copy()
    df.columns = [str(c).strip().lower() for c in raw.iloc[hdr]]
    date = pd.to_datetime(df["proposed date"], errors="coerce").fillna(pd.to_datetime(df["accepted date"], errors="coerce"))
    price = pd.to_numeric(df["average credit price"], errors="coerce")
    vol = pd.to_numeric(df["credits transferred"], errors="coerce")
    t = pd.DataFrame({"date": date, "price": price, "volume": vol}).dropna()
    return t[(t["price"] >= 1) & (t["volume"] > 0)]


def transfer_details(content: bytes) -> pd.DataFrame:
    """Weekly volume-weighted price from the 'Credit Transfer Details' sheet
    (one row per transfer: Accepted Date | Proposed Date | Average Credit Price |
    Credits Transferred). Dated by the proposed (trade) date, since recent
    transfers have no accepted date yet; weeks end on Friday. Transfers below
    $1 (zero-price and internal transfers) are left out."""
    t = transfer_rows(content)
    t["value"] = t["price"] * t["volume"]
    w = t.set_index("date")[["value", "volume"]].resample("W-FRI").sum()
    w = w[w["volume"] > 0]
    w["price"] = w["value"] / w["volume"]
    return w.reset_index()


def add_weekly(out, content):
    try:
        w = transfer_details(content)
        out["weekly_price"] = series_from_df(w, "date", "price")
        out["weekly_volume"] = series_from_df(w, "date", "volume")
        t = transfer_rows(content)
        t = t[t["date"] >= trades_from()].sort_values("date")
        out["trades"] = [[d.strftime("%Y-%m-%d"), round(float(p), 2), int(v)] for d, p, v in zip(t["date"], t["price"], t["volume"])]
    except Exception as e:  # keep the monthly series if the details sheet changes
        print(f"  ! {out['name']} weekly transfer details: {e}")


# ---------------- Oregon ----------------
def oregon(cfg):
    out = {"name": "Oregon CFP", "units": "$/credit (t CO2e)"}
    content = get(cfg["monthly_xlsx"]).content
    df = transfer_report(content)
    out["price"] = series_from_df(df, "date", "price")
    out["volume"] = series_from_df(df, "date", "volume")
    add_weekly(out, content)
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
        content = get(newest).content
        df = transfer_report(content)
        out["price"] = series_from_df(df, "date", "price")
        out["volume"] = series_from_df(df, "date", "volume")
        add_weekly(out, content)
        out["source"] = newest
    q = newest_quarter_link([f for f in files if re.search(r"quarterlysummary_Q[1-4]20\d\d\.xlsx$", f, re.I)])
    if q:
        raw = pd.read_excel(io.BytesIO(get(q).content), sheet_name="Data Summary", header=None)
        out["quarterly"] = keep(parse_sheet(raw), cfg.get("sections"))
        out["quarterly_source"] = q
    if "price" not in out and "quarterly" not in out:
        raise ValueError("no Washington data files found on the library page")
    return out


# ---------------- Canada CFR ----------------
def eccc_list(cfg, folder, dirs=False):
    r = requests.get(cfg["api"] + "/path_contents", params={"path": f"{cfg['root']}/{folder}".rstrip("/")}, headers=UA, timeout=120)
    r.raise_for_status()
    return [x["name" if dirs else "path"] for x in r.json()["path_contents"] if bool(x["is_directory"]) == dirs]


def eccc_file(cfg, path):
    r = requests.get(cfg["api"] + "/file", params={"path": "/" + path.lstrip("/")}, headers=UA, timeout=180)
    r.raise_for_status()  # follows the redirect to the signed download address
    return r.content


def cfr_table(raw, period_col):
    """Rows after the two header rows: Year | Month or 'Qtr n' | n transfers | credits | avg | min | max | n unpriced | unpriced credits.
    Footnote digits stuck to labels ('October5', 'Qtr 24') are stripped."""
    rows, year = [], None
    for _, r in raw.iterrows():
        y = pd.to_numeric(r[0], errors="coerce")
        if pd.notna(y) and 2000 < y < 2100:
            year = int(y)
        lab = str(r[1]).strip()
        if year is None or lab == "nan":
            continue
        if period_col == "month":
            m = MONTHS.get(re.sub(r"\d+$", "", lab).lower())
            if not m:
                continue
            date = month_end(year, m)
        else:
            q = re.match(r"Q(?:tr|uarter)?\s*([1-4])", lab, re.I)
            if not q:
                continue
            date = pd.Period(f"{year}Q{q.group(1)}", "Q").end_time.normalize()
        rows.append({"date": date, "price": pd.to_numeric(r[4], errors="coerce"), "volume": pd.to_numeric(r[3], errors="coerce"),
                     "unpriced": pd.to_numeric(r[8], errors="coerce"),
                     "low": pd.to_numeric(r[5], errors="coerce"), "high": pd.to_numeric(r[6], errors="coerce")})
    return pd.DataFrame(rows)


def canada_cfr(cfg):
    out = {"name": "Canada CFR", "units": "C$/credit (t CO2e)",
           "note": "ECCC publishes CFR credit prices and credits created, but not deficits, so there is no bank / deficit ratio for Canada yet."}
    x = [p for p in eccc_list(cfg, "monthly-quarterly-credit-transfer-datasets") if p.lower().endswith(".xlsx")]
    if not x:
        raise ValueError("CFR credit transfer workbook not found")
    newest = max(x, key=lambda p: (int((re.search(r"(20\d\d)", p) or [0, 0])[1]),
                                   MONTHS.get((re.search(r"(" + "|".join(MONTHS) + r")", p, re.I) or [0, ""])[1].lower(), 0)))
    content = eccc_file(cfg, newest)
    m = cfr_table(pd.read_excel(io.BytesIO(content), sheet_name="Monthly transfers", header=None), "month").dropna(subset=["price"])
    q = cfr_table(pd.read_excel(io.BytesIO(content), sheet_name="Quarterly transfers", header=None), "quarter").dropna(subset=["price"])
    out["price"] = series_from_df(m, "date", "price")
    out["volume"] = series_from_df(m, "date", "volume")
    out["unpriced_volume"] = series_from_df(m.dropna(subset=["unpriced"]), "date", "unpriced")
    out["quarterly_price"] = series_from_df(q, "date", "price")
    r = m.dropna(subset=["low", "high"])
    out["price_range"] = [[d.strftime("%Y-%m-%d"), float(lo), float(hi)] for d, lo, hi in zip(r["date"], r["low"], r["high"])]
    out["source"] = cfg["catalogue"]
    # Credits created from low-CI fuels (compliance category 2, liquids), from the quarterly PDF reports.
    created = []
    try:
        import pdfplumber
        for folder in sorted(f for f in eccc_list(cfg, "", dirs=True) if re.fullmatch(r"20\d\d", f)):  # one folder per year of quarterly reports
            for p in eccc_list(cfg, folder):
                mq = re.search(r"(20\d\d) Quarterly .*Q([1-4])", p)
                if not (mq and p.lower().endswith(".pdf")):
                    continue
                with pdfplumber.open(io.BytesIO(eccc_file(cfg, p))) as pdf:
                    text = "\n".join(pg.extract_text() or "" for pg in pdf.pages[:8])
                t = re.search(r"^Total Liquid ([\d,]+) ([\d,]+) ([\d,]+) ([\d,]+)", text, re.M)
                if t:
                    v = [int(g.replace(",", "")) for g in t.groups()]
                    created.append([pd.Period(f"{mq.group(1)}Q{mq.group(2)}", "Q").end_time.strftime("%Y-%m-%d"), v[1] + v[3]])
    except Exception as e:
        print(f"  ! CFR quarterly reports: {e}")
    if created:
        out["quarterly"] = {"Credits": {"Low-CI liquid fuels (category 2)": sorted(created)}}
        out["quarterly_source"] = cfg["catalogue"]
    return out


# ---------------- New Mexico ----------------
def anchors(page: str) -> list[tuple[str, str]]:
    """[(absolute link, link text)] on a page."""
    found = re.findall(r'<a\b[^>]*href="([^"]+)"[^>]*>(.*?)</a>', get(page).text, re.S)
    return [(urljoin(page, html.unescape(h)), html.unescape(re.sub(r"<[^>]+>", "", t)).strip()) for h, t in found]


def quarter_date(year, q) -> str:
    return pd.Period(f"{int(year)}Q{int(q)}", "Q").end_time.strftime("%Y-%m-%d")


def nm_quarters(cfg, reports) -> dict:
    """Credits and deficits from NMED's quarterly PDF summaries. Credits by fuel
    are only published as a picture of a chart, so they are typed into config.yaml
    and used only while they still add up to the total in the PDF."""
    import pdfplumber
    credits, deficits, fuels, parties = {}, {}, {}, None
    for url, label in reports:
        m = re.search(r"Q([1-4])\D*(20\d\d)", label)
        with pdfplumber.open(io.BytesIO(get(url).content)) as pdf:
            text = "\n".join(pg.extract_text() or "" for pg in pdf.pages)
        num = lambda what: int(re.search(what + r"[^:\n]*:\s*([\d,]+)", text)[1].replace(",", ""))
        d = quarter_date(m[2], m[1])
        credits[d], deficits[d] = num("Credits generated"), num("Deficits generated")
        parties = parties or num("Total registered parties")
        by_fuel = (cfg.get("credits_by_fuel") or {}).get(f"{m[2]}Q{m[1]}")
        if by_fuel and sum(by_fuel.values()) == credits[d]:
            for f, v in by_fuel.items():
                fuels.setdefault(f, []).append([d, v])
        else:
            print(f"  ! New Mexico {label}: no matching credits by fuel in config.yaml")
    ser = lambda x: sorted([d, v] for d, v in x.items())
    return {"quarterly": {"Credits": {"Total": ser(credits), **{f: sorted(v) for f, v in fuels.items()}},
                          "Deficits": {"Total": ser(deficits)}},
            "quarterly_source": reports[0][0], "registered_parties": parties}


def nm_forecast(page: str) -> dict:
    """NMDOT's annual fuel supply forecast workbook: credits, deficits and bank by
    year, net credits by fuel, and fuel volumes and blend rates by quarter."""
    files = [u for u, _ in anchors(page) if re.search(r"\.xlsx(\?|$)", u, re.I)]
    book = pd.read_excel(io.BytesIO(get(files[0]).content), sheet_name=["Credit Deficit Summary", "Demand Forecast"], header=None)
    is_year = lambda v: isinstance(v, (int, float)) and 2020 <= v <= 2100
    s = book["Credit Deficit Summary"]
    years, net, cols, names = {}, {}, {}, s[1].astype(str).str.strip()
    for i, r in s.iterrows():
        if is_year(r[1]):
            years[int(r[1])] = {"credits": float(r[2]), "deficits": abs(float(r[3])), "net": float(r[4]), "bank": float(r[6])}
        elif names[i] == "Year" and is_year(r[2]):
            cols = {c: int(v) for c, v in r.items() if is_year(v)}
        elif cols and names[i] not in ("nan", "Total", "Bank Ending Balance"):
            net[names[i]] = {str(y): float(r[c]) for c, y in cols.items()}
    q = book["Demand Forecast"]
    first = next(i for i, v in q[1].items() if str(v).strip() == "Quarter")
    when = {c: quarter_date(q.loc[first - 1, c], v) for c, v in q.loc[first].items() if c > 3 and pd.notna(v)}
    volumes = {}
    for _, r in q.loc[first + 1:].iterrows():
        if pd.isna(r[1]) or pd.isna(r[2]):
            break
        pct = str(r[2]).strip() == "%"
        volumes[str(r[1]).strip()] = {"unit": str(r[2]).strip(), "data": [[d, round(float(r[c]) * (100 if pct else 1), 4)] for c, d in when.items()]}
    return {"page": page, "file": files[0], "years": {str(y): v for y, v in years.items()}, "net_by_fuel": net, "volumes": volumes}


def new_mexico(cfg):
    out = {"name": "New Mexico CTFP", "units": "$/credit (t CO2e)", "source": cfg["reports_page"]}
    found = anchors(cfg["reports_page"])
    reports = [(u, t) for u, t in found if re.fullmatch(r"Calendar Q[1-4],? 20\d\d", t)]
    forecasts = [(int(t), u) for u, t in found if re.fullmatch(r"20\d\d", t)]
    for part, key in ((lambda: nm_quarters(cfg, reports), "quarterly summaries"), (lambda: {"forecast": nm_forecast(max(forecasts)[1])}, "fuel supply forecast")):
        try:
            out.update(part())
        except Exception as e:  # keep whichever part still works
            print(f"  ! New Mexico {key}: {e}")
    if "quarterly" not in out and "forecast" not in out:
        out["note"] = "New Mexico's reports could not be read on the last run."
    return out


def main():
    cfg = load_config()["programs"]
    progs = []
    for fn, key in ((oregon, "oregon"), (washington, "washington"), (bc, "british_columbia"), (canada_cfr, "canada_cfr"), (new_mexico, "new_mexico")):
        try:
            p = fn(cfg[key])
            progs.append(p)
            print(f"  {p['name']}: price pts {len(p.get('price', []))}, quarterly sections {list(p.get('quarterly', {}))}{' — ' + p['note'] if p.get('note') else ''}")
        except Exception as e:  # one program failing shouldn't drop the others
            print(f"  ! {key}: {e}")
            progs.append({"name": key.replace('_', ' ').title(), "note": f"Fetch failed on last run: {e}"})
    write_json("programs", {"source": "Oregon DEQ, WA Ecology, BC Ministry of Energy, ECCC, NMED, NMDOT", "programs": progs})


if __name__ == "__main__":
    main()
