"""ICE futures settlements from the public charts on ice.com product pages
(end-of-day history per contract month, ~2 years back). Used for ICE D4/D6 RIN
and other ICE products without a free API.

ICE's market data is licensed: fine for your own analysis, but keep the
dashboard private (behind a login) if it shows these prices.
"""
from __future__ import annotations

import datetime as dt
import json
import re

import requests

from common import DATA_DIR, load_config, write_json

BASE = "https://www.ice.com"
UA = {"User-Agent": "Mozilla/5.0 (price-dashboard)", "Accept": "application/json"}


def page_ids(page_url: str) -> tuple[str, str]:
    html = requests.get(page_url, headers={"User-Agent": UA["User-Agent"]}, timeout=60).text
    pid = re.search(r'"productId":"(\d+)"', html)
    hub = re.search(r'"hubId":"(\d+)"', html)
    if not (pid and hub):
        raise ValueError(f"productId/hubId not found on {page_url}")
    return pid.group(1), hub.group(1)


def contracts(pid: str, hub: str) -> list[dict]:
    r = requests.get(f"{BASE}/marketdata/api/productguide/charting/contract-data",
                     params={"productId": pid, "hubId": hub}, headers=UA, timeout=60)
    r.raise_for_status()
    return r.json()


def history(market_id: int) -> list[list]:
    r = requests.get(f"{BASE}/marketdata/api/productguide/charting/data/historical",
                     params={"marketId": market_id, "historicalSpan": 3}, headers=UA, timeout=60)
    r.raise_for_status()
    out = []
    for t, v in r.json().get("bars", []):
        d = dt.datetime.strptime(t, "%a %b %d %H:%M:%S %Y").strftime("%Y-%m-%d")
        out.append([d, float(v)])
    return out


def main():
    cfg = load_config().get("ice", [])
    prev_path = DATA_DIR / "ice.json"
    prev = {i["key"]: i for i in json.loads(prev_path.read_text()).get("items", [])} if prev_path.exists() else {}
    items: dict[str, dict] = {}
    for p in cfg:
        pid, hub = page_ids(p["page"])
        live = sorted(contracts(pid, hub), key=lambda c: c["endDate"])[: p.get("max_contracts", 99)]
        markets = {c["marketId"]: c["marketStrip"] for c in live}
        for mid, strip in (p.get("extra_markets") or {}).items():
            markets.setdefault(int(mid), strip)
        for mid, strip in markets.items():
            key = f"{p['name']} {strip}"
            hist = history(mid)
            old = prev.get(key, {}).get("series", [])
            merged = dict((d, v) for d, v in old)
            merged.update((d, v) for d, v in hist)  # keep expired history, refresh recent
            last = next((c for c in live if c["marketId"] == mid), None)
            items[key] = {"key": key, "name": p["name"], "strip": strip, "market_id": mid,
                          "group": p.get("group", "ICE"), "units": p.get("units", ""),
                          "active": last is not None, "volume": last and last.get("volume"),
                          "series": sorted([d, v] for d, v in merged.items())}
            print(f"  {key}: {len(items[key]['series'])} days, last {items[key]['series'][-1] if items[key]['series'] else None}")
    for k, v in prev.items():  # contracts that dropped off ICE's list
        if k not in items:
            items[k] = {**v, "active": False}
    write_json("ice", {"source": "ICE Futures (ice.com product pages, end of day)",
                       "items": sorted(items.values(), key=lambda i: (i["name"], i["series"][-1][0] if i["series"] else ""))})


if __name__ == "__main__":
    main()
