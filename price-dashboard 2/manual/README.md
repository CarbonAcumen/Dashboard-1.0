# Manual / licensed prices

ICE D4/D6 RIN futures and ICE California LCFS futures are licensed ICE data, so
they can't be pulled for free. Paste end-of-day settlements here from your
broker, ICE Connect, or the ICE Report Center, one row per date per contract:

```
date,contract,price
2026-12-18,D6 RIN 2026 (ICE),1.12
2026-12-18,D4 RIN 2026 (ICE),1.05
2026-12-18,CA LCFS Dec-26 (ICE),68.50
```

Any `*.csv` in this folder is picked up on the next run. Keep the dashboard
behind a login if you show licensed data, because ICE's terms don't allow
public redistribution.
