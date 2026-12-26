"""Run every fetcher. One failing source doesn't stop the others; the dashboard
keeps showing the last good file for that source."""
from __future__ import annotations

import importlib
import sys
import traceback

FETCHERS = ["fetch_market", "fetch_cftc", "fetch_cftc_equity", "fetch_epa_rins", "fetch_rin_flows", "fetch_rfs", "fetch_ice", "fetch_lcfs", "fetch_programs", "fetch_cfr", "fetch_cec", "fetch_news", "fetch_rd_margins", "fetch_census", "fetch_canada_racks", "fetch_statcan", "fetch_eia", "fetch_demand", "fetch_manual"]


def main() -> int:
    only = sys.argv[1:] or FETCHERS
    failed = []
    for name in only:
        print(f"> {name}")
        try:
            importlib.import_module(name).main()
        except Exception:
            traceback.print_exc()
            failed.append(name)
    if failed:
        print(f"FAILED: {', '.join(failed)}")
    return 1 if len(failed) == len(only) else 0


if __name__ == "__main__":
    sys.exit(main())
