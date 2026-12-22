# Fuels & Carbon Markets dashboard

A self-hosted price and fundamentals dashboard: futures, spreads, equities,
RIN and LCFS credit prices, RIN supply, and CFTC positioning (including ICE
D4/D6 RIN, California LCFS and CCA futures). A Python pipeline writes JSON
files; a static web page (no server, no database) draws them.

```
pipeline/            Python fetchers  ->  dashboard/data/*.json
  config.yaml        what to track (symbols, CFTC markets, spreads)
  run_all.py         runs every fetcher; one failure doesn't stop the rest
dashboard/           the website: index.html + assets/ + data/
manual/              CSVs you paste in (licensed ICE settlements)
.github/workflows/   scheduled refresh + publish
embed-snippet.html   iframe snippet for your existing site
```

## Data sources

| Tab | Source | Cost | Freshness |
|---|---|---|---|
| Futures & spreads | Yahoo Finance via `yfinance` (CL, BZ, HO, RB, NG, ZC, ZS, ZL, ZM); RIN spreads D4−D6, D4−D3, D5−D6 from EPA prices and ICE | Free | Every 15 min, 8:45am–3:15pm ET weekdays (Yahoo is ~10 min delayed) |
| Equities | Yahoo Finance via `yfinance` | Free | End of day |
| Positioning | CFTC public reporting API, disaggregated futures-only | Free | Weekly (Fri 3:30pm ET) |
| RFS & RINs | EPA EMTS public data: weekly VWAP by D-code, RINs available; EPA monthly spreadsheets for gross/net generation, separations, retirements | Free | Monthly, ~2-3 week lag |
| LCFS | CARB weekly LCFS credit transfer report | Free | Tuesdays 4pm PT + every evening |
| ICE D4/D6 RIN and CA LCFS futures | ice.com product pages (daily settles by contract) | Free to view; licensed data | End of day |
| Other clean fuel programs | Oregon DEQ and WA Ecology (weekly prices from the Credit Transfer Details tab, Tuesdays 4pm PT; quarterly data), Canada CFR (ECCC monthly/quarterly credit transfers, quarterly credit creation reports), BC (monthly prices, annual compliance summary), New Mexico (no market data published yet) | Free | Monthly / quarterly |
| CA LCFS fundamentals | CARB LRT quarterly summary (credits, deficits, bank, volumes, CI by fuel) | Free | Quarterly |
| Equity index positioning | CFTC Traders in Financial Futures, with notional value | Free | Weekly |
| Manual prices | `manual/*.csv` | — | Whenever you paste |
| Fundamentals | EIA API (stocks, ethanol output, refinery runs); CEC Weekly Fuels Watch (California refinery production and stocks) | Free key | Weekly |
| Live charts | TradingView embedded widget | Free | TradingView's feed |

### Why TradingView and ICE are handled the way they are

* **TradingView** has no data API for subscribers, and its terms forbid
  scraping, so your subscription can't feed this database. The Live charts tab
  embeds TradingView's official widget instead. For the stored history the same
  contracts come from Yahoo. If you later want exchange-grade data in code,
  the clean options are Databento or Barchart OnDemand for CME, or ICE Connect
  for ICE.
* **ICE D4/D6 RIN and LCFS futures** are pulled from the public charts on the
  ice.com product pages (add more ICE products in `config.yaml` by pasting the
  product page URL). This is licensed ICE data: the workflow keeps it off the
  public site unless you deploy privately. Anything else you have (broker
  quotes, assessments) can go in `manual/*.csv` as `date,contract,price`.

## Run it locally

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r pipeline/requirements.txt
python pipeline/run_all.py                 # all sources (~1 minute)
python pipeline/run_all.py fetch_cftc      # or just one
cd dashboard && python -m http.server 8000 # open http://localhost:8000
```

Optional: `export EIA_API_KEY=...` (free at https://www.eia.gov/opendata/).

## Put it on your website (Wix)

Wix can't host a folder of files, so the dashboard lives on GitHub Pages (free)
and shows up on your Wix site in one of two ways.

**1. Put the code on GitHub and turn on Pages (one time, ~10 minutes)**
1. Create a GitHub repository (e.g. `markets-dashboard`) and upload this folder.
2. Repo **Settings > Pages**: set Source to **GitHub Actions**.
3. Repo **Settings > Secrets and variables > Actions > New repository secret**:
   name `EIA_API_KEY`, value your EIA key. (Never put the key in the code.)
4. **Actions** tab > "Update dashboard data" > **Run workflow**. In ~2 minutes
   the dashboard is live at `https://<your-github-name>.github.io/markets-dashboard/`.
   After that it refreshes itself: futures and spreads every 15 minutes in trading hours, CA LCFS / Oregon / Washington on Tuesdays at 4pm Pacific, everything every weekday evening and after the Friday COT release (see `pipeline/schedule_gate.py`).

**2a. Embed it in a Wix page (easiest)**
In the Wix Editor: **Add (+) > Embed Code > Embed a Site**, paste the Pages URL,
then stretch the box to full width and about 1,400 px tall. Use a blank page
(or a full-width strip) so it has room. On Wix Studio the element is under
**Add > Embed & Social > Embed a site**.

**2b. Or give it its own address (cleanest)**
Use a subdomain like `markets.yoursite.com`:
1. Wix **Domains > your domain > Manage DNS Records > CNAME**: host `markets`,
   value `<your-github-name>.github.io`.
2. GitHub repo **Settings > Pages > Custom domain**: `markets.yoursite.com`,
   then tick **Enforce HTTPS** once it's offered.
3. Link to it from your Wix menu.

**Licensed ICE prices.** The ICE RIN/LCFS futures settles are licensed ICE
data, so the workflow leaves them off the public site. To show them, deploy
privately (for example Cloudflare Pages with Cloudflare Access in front, or
just run it locally) and set the repository variable `PUBLISH_ICE` to `true`.
Everything else on the dashboard comes from free public sources.

## Customize

Edit `pipeline/config.yaml`: add futures (`SYMBOL=F` on Yahoo), stocks, spreads
(`expr` can combine any futures symbols), and CFTC markets (by contract market
code). CFTC codes for ICE environmental contracts change with vintages; the
fetcher also auto-adds any RIN / LCFS / California carbon market reported in the
last 60 days.
