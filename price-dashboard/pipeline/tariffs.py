"""Tariff in US$ for Census import lines.

Census calculates duty (CAL_DUT_MO) on most shipments but leaves it blank where a
tariff is owed under duty code 79 or 70, which makes its published total too low
(https://www.census.gov/foreign-trade/guide/sec2.html). For those lines the duty is
estimated: goods value x the origin's rate on those dates (tariffs.yaml).

Around a rate change, cargo already at sea often pays the old rate, so in the month
of a change, the month after, and any month newer than verified_through, the rate
Census calculated on the same origin's other shipments is used first.
"""
from __future__ import annotations

import calendar
import datetime as dt
from collections import defaultdict
from functools import lru_cache
from pathlib import Path

import yaml

BLANK = {"70", "79"}
CALCULATED = {"61", "62", "64", "69"}
MIN_OBSERVED = 250_000        # US$ of goods with a calculated duty needed to trust its rate


class Tariffs:
    def __init__(self, path: Path | None = None):
        self.t = yaml.safe_load((path or Path(__file__).with_name("tariffs.yaml")).read_text())
        self.group = {o: g for g, os_ in self.t["members"].items() for o in os_}
        self.free = set(self.t["free_standard"])
        self.steps = lru_cache(maxsize=None)(self._steps)
        self.month_rate = lru_cache(maxsize=None)(self._month_rate)

    def _steps(self, hs: str, origin: str) -> list:
        for prefix, steps in (self.t.get("products", {}).get(origin) or {}).items():
            if hs.startswith(prefix):
                return steps
        return self.t["origins"].get(origin) or self.t["groups"][self.group.get(origin, "default_10")]

    def standard(self, hs: str, origin: str) -> tuple[float, float]:
        if origin in self.free:
            return 0.0, 0.0
        best = max((p for p in self.t["standard"] if hs.startswith(p)), key=len, default=None)
        s = self.t["standard"].get(best, {})
        return s.get("pct", 0.0), s.get("per_kg", 0.0)

    def _month_rate(self, hs: str, origin: str, ym: str) -> tuple[float, float]:
        """(% of goods value, US$ per kg), averaged over the days of the month."""
        y, m = int(ym[:4]), int(ym[5:7])
        base, per_kg = self.standard(hs, origin)
        days, total = calendar.monthrange(y, m)[1], 0.0
        for d in range(1, days + 1):
            extra = 0.0
            for start, r in self.steps(hs, origin):
                if dt.date(y, m, d) >= start:
                    extra = max(0.0, float(r[1:]) - base) if isinstance(r, str) else float(r)
            total += base + extra
        return total / days, per_kg

    def unsettled(self, hs: str, origin: str, ym: str) -> bool:
        if ym > str(self.t["verified_through"]):
            return True
        y, m = int(ym[:4]), int(ym[5:7])
        prev = f"{y - (m == 1)}-{(m - 2) % 12 + 1:02d}"
        return any(start.strftime("%Y-%m") in (ym, prev) for start, _ in self.steps(hs, origin))


def blank_rates(rows: list[dict], tariffs: Tariffs) -> dict:
    """{(hs, origin, month): (% of value, US$/kg)} for origin rows that carry a duty code."""
    seen = defaultdict(lambda: [0.0, 0.0, False])
    for r in rows:
        a = seen[(r["hs"], r["origin"], r["month"])]
        if r["rp"] in CALCULATED:
            a[0] += r["value"]
            a[1] += r["duty"]
        elif r["rp"] in BLANK and r["value"] > 0:
            a[2] = True
    out = {}
    for (hs, origin, ym), (value, duty, blank) in seen.items():
        if not blank:
            continue
        if value >= MIN_OBSERVED and tariffs.unsettled(hs, origin, ym):
            out[(hs, origin, ym)] = (100 * duty / value, 0.0)
        else:
            out[(hs, origin, ym)] = tariffs.month_rate(hs, origin, ym)
    return out


def blank_duty(r: dict, rates: dict) -> float:
    pct, per_kg = rates.get((r["hs"], r["origin"], r["month"]), (0.0, 0.0))
    return r["value"] * pct / 100 + r["kg"] * per_kg
