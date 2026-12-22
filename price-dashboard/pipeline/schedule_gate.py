"""Decide what a scheduled GitHub Actions run should do.

GitHub cron runs in UTC, ignores daylight saving and can start late, so the
workflow fires on a wide UTC grid and this script picks the real job using
New York / Los Angeles local time:

  intraday  futures + spreads every 15 min, 8:45am-3:15pm New York time on
            weekdays (NYMEX energy settles 2:30pm ET, CBOT soybean oil 2:20pm ET;
            the 3:00-3:15pm run is the post-close pull)
  weekly    CARB LCFS, Oregon CFP, Washington CFS on Tuesdays at 4pm Pacific
  full      everything (evening run, Friday COT run, manual "Run workflow")
  skip      a grid slot outside those windows

Prints mode=<mode> (for $GITHUB_OUTPUT) and the fetchers to run.
"""
from __future__ import annotations

import datetime as dt
import os
import sys
from zoneinfo import ZoneInfo

NY, LA = ZoneInfo("America/New_York"), ZoneInfo("America/Los_Angeles")
INTRADAY_CRON = "*/15 13-20 * * 1-5"
WEEKLY_CRONS = {"0 23 * * 2", "0 0 * * 3"}
FETCHERS = {
    "intraday": "fetch_market",
    "weekly": "fetch_lcfs fetch_programs fetch_news",
    "full": "",  # run_all.py with no arguments runs every fetcher
}


def nominal(cron: str, now: dt.datetime) -> dt.datetime:
    """The scheduled UTC time a (late) run belongs to: latest HH:MM <= now."""
    minute, hour = (int(x) for x in cron.split()[:2])
    t = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    return t if t <= now else t - dt.timedelta(days=1)


def mode(event: str, cron: str, now: dt.datetime) -> str:
    if event != "schedule":
        return "full"
    if cron == INTRADAY_CRON:
        ny = now.astimezone(NY)
        t = ny.hour * 60 + ny.minute
        return "intraday" if ny.weekday() < 5 and 8 * 60 + 45 <= t <= 15 * 60 + 15 else "skip"
    if cron in WEEKLY_CRONS:
        # Two UTC slots cover 4pm Pacific in both PST and PDT; keep the one that is 4pm.
        pt = nominal(cron, now).astimezone(LA)
        return "weekly" if pt.weekday() == 1 and pt.hour == 16 else "skip"
    return "full"


if __name__ == "__main__":
    now = dt.datetime.now(dt.timezone.utc)
    m = mode(os.environ.get("EVENT", "workflow_dispatch"), os.environ.get("SCHEDULE", ""), now)
    print(f"mode={m}")
    print(f"fetchers={FETCHERS.get(m, '')}")
    print(f"[{now:%Y-%m-%d %H:%M} UTC] mode {m}", file=sys.stderr)
