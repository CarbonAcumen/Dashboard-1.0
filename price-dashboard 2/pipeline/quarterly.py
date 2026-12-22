"""Parse the 'one row per item, one column per quarter' workbooks that LCFS-style
programs publish (CARB, and similar layouts elsewhere)."""
from __future__ import annotations

import re

import pandas as pd

QRE = re.compile(r"Q([1-4])\s*['’]?\s*(\d{2,4})|(\d{4})\s*Q([1-4])", re.I)


def quarter_end(label) -> str | None:
    m = QRE.search(str(label))
    if not m:
        return None
    q, y = (m.group(1), m.group(2)) if m.group(1) else (m.group(4), m.group(3))
    y = int(y) + (2000 if len(y) == 2 else 0)
    return (pd.Period(f"{y}Q{q}", "Q").end_time.normalize()).strftime("%Y-%m-%d")


def _header(raw: pd.DataFrame):
    """Find the quarter header. Handles 'Q1 2024' in one row, or a year row
    ('2024', blank, blank, blank) above a quarter row ('Q1', 'Q2', ...)."""
    for i in range(min(len(raw), 15)):
        row = raw.iloc[i]
        one = {j: quarter_end(v) for j, v in enumerate(row) if quarter_end(v)}
        if len(one) >= 4:
            return i, one
        qs = {j: str(v).strip().upper() for j, v in enumerate(row) if re.fullmatch(r"Q[1-4]", str(v).strip(), re.I)}
        if len(qs) >= 4 and i > 0:
            years = raw.iloc[i - 1].copy()
            years = pd.to_numeric(years, errors="coerce").ffill()
            cols = {j: quarter_end(f"{q} {int(years.iloc[j])}") for j, q in qs.items() if pd.notna(years.iloc[j])}
            return i, cols
    raise ValueError("no quarter header found")


def parse_sheet(raw: pd.DataFrame, header_row: int | None = None) -> dict[str, dict[str, list]]:
    """Return {section: {row label: [[date, value], ...]}}. A section starts at
    any row with a label and no numbers; rows under it with numbers are items."""
    header_row, cols = _header(raw)
    out: dict[str, dict[str, list]] = {}
    above = [str(raw.iloc[i, 0]).strip() for i in range(header_row) if pd.notna(raw.iloc[i, 0])]
    section = above[-1] if above else "Main"
    for i in range(header_row + 1, len(raw)):
        row = raw.iloc[i]
        label = str(row.iloc[0]).strip() if pd.notna(row.iloc[0]) else ""
        nums = {d: pd.to_numeric(row.iloc[j], errors="coerce") for j, d in cols.items()}
        vals = [v for v in nums.values() if pd.notna(v)]
        # a repeated year row ("2016", "2017", ...) is a header, not data
        has = bool(vals) and not all(float(v).is_integer() and 1990 <= v <= 2100 for v in vals)
        if not label:
            continue
        if not has:
            if label.lower() not in ("fuel type", "fuel application type", "fuel - feedstock"):
                section = label
            continue
        out.setdefault(section, {})[label] = [[d, float(v)] for d, v in nums.items() if pd.notna(v)]
    return out
