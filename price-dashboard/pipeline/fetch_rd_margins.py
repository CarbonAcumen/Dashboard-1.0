"""Renewable diesel margin indicators that refiners publish for investors:

  Valero       "Key Commodity Prices" workbook, DGD Indicator ($/gal), weekly,
               monthly and quarterly, plus the value-stack inputs on the same
               sheet (ULSD, D4/D6 RINs, LCFS, feedstocks)
  Phillips 66  "Market Indicators" workbook, Renewable Diesel Indicator ($/gal),
               monthly
  HF Sinclair  "HFC Index" PDF, Renewable Diesel Index ($/gal), monthly

The files are posted on the companies' q4cdn file hosts under names that carry
the date. Valero's investor home page links the latest workbook; the other two
are found by trying the names for recent months. Each run merges what it reads
into dashboard/data/cache/rd_margins.json, so history builds up past the window
that each file covers.
"""
from __future__ import annotations

import calendar
import datetime as dt
import io
import json
import re

import pandas as pd
import requests

from common import DATA_DIR, load_config, write_json

UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"}
CACHE = DATA_DIR / "cache" / "rd_margins.json"


def get(url: str) -> requests.Response | None:
    try:
        r = requests.get(url, headers=UA, timeout=60)
        return r if r.status_code == 200 and len(r.content) > 1000 else None
    except requests.RequestException:
        return None


def month_starts(n: int) -> list[dt.date]:
    d = dt.date.today().replace(day=1)
    out = []
    for _ in range(n):
        out.append(d)
        d = (d - dt.timedelta(days=1)).replace(day=1)
    return out


def num(v):
    try:
        f = float(v)
        return None if pd.isna(f) else f
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------- Valero
def valero(cfg: dict) -> dict:
    url = None
    for page in cfg.get("valero_pages", []):
        r = get(page)
        if r:
            m = re.findall(r'(?:https?:)?//s23\.q4cdn\.com/[^"\']*Key-Commodity-Prices[^"\']*\.xlsx', r.text, re.I)
            if m:
                url = m[0] if m[0].startswith("http") else "https:" + m[0]
                break
    if not url:  # weekly file, dated on a weekday: try the last five weeks
        base = cfg["valero_base"]
        today = dt.date.today()
        for back in range(0, 36):
            d = today - dt.timedelta(days=back)
            cand = f"{base}/{d:%Y/%m/%d}/Key-Commodity-Prices-{d.month}-{d.day}-{d:%y}.xlsx"
            if get(cand):
                url = cand
                break
    if not url:
        raise RuntimeError("Valero Key Commodity Prices workbook not found")
    raw = pd.read_excel(io.BytesIO(get(url).content), header=None)
    # Column headers sit in rows 3-4 (group, indicator); find the columns we want by name.
    names = {}
    for c in range(raw.shape[1]):
        h = " ".join(str(x) for x in raw.iloc[3:5, c] if str(x) != "nan")
        h = re.sub(r"\s+", " ", h)
        for key, pat in INPUTS:
            if key not in names and re.search(pat, h, re.I):
                names[key] = c
    if "dgd" not in names:
        raise RuntimeError("DGD Indicator column not found in Valero workbook")
    weekly, monthly, quarterly, inputs = [], [], [], {k: [] for k, _ in INPUTS if k != "dgd"}
    block = "week"
    for i in range(5, raw.shape[0]):
        lab = raw.iloc[i, 0]
        s = str(lab).strip()
        if s in ("Month", "Quarter", "Year"):
            block = s.lower()
            continue
        v = num(raw.iloc[i, names["dgd"]])
        if block in ("week", "month") and isinstance(lab, (dt.datetime, pd.Timestamp)):
            d = pd.Timestamp(lab).strftime("%Y-%m-%d")
            if v is not None and v != 0:
                (weekly if block == "week" else monthly).append([d, round(v, 4)])
            if block == "week":
                for k in inputs:
                    x = num(raw.iloc[i, names[k]]) if k in names else None
                    if x is not None:
                        inputs[k].append([d, round(x, 4)])
        elif block == "quarter" and re.match(r"[1-4]Q\d{4}$", s) and v is not None:
            q, y = int(s[0]), int(s[2:])
            quarterly.append([f"{y}-{3 * q - 2:02d}-01", round(v, 4)])
    return {"url": url, "weekly": weekly, "monthly": monthly, "quarterly": quarterly, "inputs": inputs}


# (key, header regex) for the Valero sheet's renewable-diesel value-stack inputs
INPUTS = [
    ("dgd", r"DGD Indicator"),
    ("ulsd", r"NYMEX ULSD"),
    ("d4", r"Biodiesel \(cents per RIN"),
    ("d6", r"RINs Ethanol|^Ethanol \(cents per RIN|Ethanol\s*\(cents per RIN"),
    ("lcfs", r"LCFS"),
    ("uco", r"UCO"),
    ("tallow", r"Tallow"),
    ("dco", r"Distillers corn"),
    ("sbo", r"Soybean Oil"),
]
INPUT_LABELS = {
    "ulsd": ("NYMEX ULSD", "$/gal"), "d4": ("D4 RIN", "¢/RIN"), "d6": ("D6 RIN", "¢/RIN"),
    "lcfs": ("California LCFS credit", "$/t"), "uco": ("Argus UCO", "¢/lb"), "tallow": ("Argus tallow", "¢/lb"),
    "dco": ("Argus distillers corn oil", "¢/lb"), "sbo": ("CBOT soybean oil", "¢/lb"),
}


# ---------------------------------------------------------------- Phillips 66
def p66(cfg: dict) -> dict:
    base = cfg["p66_base"]
    for d in month_starts(5):
        for mon in (calendar.month_name[d.month], calendar.month_abbr[d.month]):
            url = f"{base}/Phillips-66-Market-Indicators-{mon}-{d.year}.xlsx"
            r = get(url)
            if r:
                return {"url": url, **p66_parse(r.content)}
    raise RuntimeError("Phillips 66 Market Indicators workbook not found")


def p66_parse(content: bytes) -> dict:
    raw = pd.read_excel(io.BytesIO(content), header=None)
    col = None
    for r in range(min(10, raw.shape[0])):
        for c in range(raw.shape[1]):
            if re.search(r"Renewable Diesel", str(raw.iloc[r, c]), re.I):
                col = c
                break
        if col is not None:
            break
    if col is None:
        raise RuntimeError("Renewable Diesel Indicator column not found in P66 workbook")
    monthly, quarterly = [], []
    for i in range(raw.shape[0]):
        lab, v = raw.iloc[i, 1], num(raw.iloc[i, col])
        if v is None:
            continue
        if isinstance(lab, (dt.datetime, pd.Timestamp)):
            if v != 0:
                monthly.append([pd.Timestamp(lab).strftime("%Y-%m-01"), round(v, 4)])
        elif re.match(r"[1-4]Q\d\d$", str(lab).strip()):
            s = str(lab).strip()
            quarterly.append([f"20{s[2:]}-{3 * int(s[0]) - 2:02d}-01", round(v, 4)])
    return {"monthly": monthly, "quarterly": quarterly}


# ---------------------------------------------------------------- HF Sinclair
def hfs(cfg: dict) -> dict:
    import pdfplumber

    base = cfg["hfs_base"]
    for d in month_starts(4):
        for day in range(1, 8):
            for suffix in ("_new-index", ""):
                url = f"{base}/HFC-Index-{d.month}-{day}-{d:%y}{suffix}.pdf"
                r = get(url)
                if r:
                    with pdfplumber.open(io.BytesIO(r.content)) as pdf:
                        text = "\n".join((pg.extract_text() or "") for pg in pdf.pages[:2])
                    return {"url": url, **hfs_parse(text)}
    raise RuntimeError("HF Sinclair index PDF not found")


MONTHS = {m: i for i, m in enumerate(calendar.month_abbr) if m}


def hfs_parse(text: str) -> dict:
    """Read the Renewable Diesel Index block: a year header ("1Q 2026 ...") then
    a month header row (Jan Feb Mar 1Q26 ...) then "$/Gallon" values."""
    part = text[text.find("Renewable Diesel Index"):]
    lines = part.splitlines()
    monthly, quarterly = [], []
    year, header = None, None
    for ln in lines:
        m = re.search(r"[1-4]Q\s?(20\d\d)", ln)
        if m and "$/Gallon" not in ln and re.search(r"Jan|Feb|Mar", ln) is None:
            year = int(m.group(1))
            continue
        if re.search(r"\bJan\d?\b", ln):
            header = re.findall(r"\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|[1-4]Q\d\d)\d?\b", ln)
            continue
        if ln.strip().startswith("$/Gallon") and header and year:
            vals = re.findall(r"\(?\$-?[\d.]+\)?", ln)
            for lab, v in zip(header, vals):
                x = float(v.strip("()$"))
                if v.startswith("("):
                    x = -x
                if lab in MONTHS:
                    monthly.append([f"{year}-{MONTHS[lab]:02d}-01", x])
                else:
                    quarterly.append([f"{year}-{3 * int(lab[0]) - 2:02d}-01", x])
            header = None
        if re.match(r"\s*1\.\s", ln):
            break
    return {"monthly": sorted(monthly), "quarterly": sorted(quarterly)}


# ---------------------------------------------------------------- merge + write
def merge(old: list, new: list) -> list:
    m = {d: v for d, v in old or []}
    m.update({d: v for d, v in new or []})
    return sorted([d, v] for d, v in m.items())


def main():
    cfg = load_config()["rd_margins"]
    cache = json.loads(CACHE.read_text()) if CACHE.exists() else {}
    out, errors = {}, []
    for key, fn in (("valero", valero), ("p66", p66), ("hfs", hfs)):
        try:
            got = fn(cfg)
            print(f"  {key}: {got['url']} ({len(got['monthly'])} months)")
        except Exception as e:  # keep the cached series if one source fails
            errors.append(f"{key}: {e}")
            print(f"  {key}: {e}")
            got = {}
        old = cache.get(key, {})
        rec = {"url": got.get("url", old.get("url"))}
        for part in ("weekly", "monthly", "quarterly"):
            if part in got or part in old:
                rec[part] = merge(old.get(part), got.get(part))
        if key == "valero":
            rec["inputs"] = {k: merge((old.get("inputs") or {}).get(k), (got.get("inputs") or {}).get(k)) for k in INPUT_LABELS}
        out[key] = rec
    if not any(out[k].get("monthly") for k in out):
        raise RuntimeError("; ".join(errors) or "no RD margin data")
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(json.dumps(out, separators=(",", ":")))
    write_json("rd_margins", {
        "source": "Company investor-relations files (Valero Key Commodity Prices, Phillips 66 Market Indicators, HF Sinclair HFC Index)",
        "series": {
            "valero": {"name": "Valero (DGD indicator)", **out["valero"]},
            "p66": {"name": "Phillips 66 (RD indicator)", **out["p66"]},
            "hfs": {"name": "HF Sinclair (RD index)", **out["hfs"]},
        },
        "input_labels": INPUT_LABELS,
        "errors": errors,
    })


if __name__ == "__main__":
    main()
