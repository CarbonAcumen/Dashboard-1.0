/* Fuels & Carbon Markets dashboard. Reads JSON written by pipeline/run_all.py
   from ./data and draws it with TradingView Lightweight Charts (Apache-2.0). */
(() => {
  "use strict";
  const LWC = window.LightweightCharts;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const root = $(".viz-root");
  const D = {};                 // loaded datasets
  let rangeDays = 365;
  let activeTab = "overview";
  let charts = [];              // live chart instances, removed on re-render
  const eqSlots = new Map();    // equity symbol -> palette slot (stable while selected)
  let cotView = "net";
  let genCode = "D6";
  let rinView = "4w";           // EPA RIN prices: "4w" 4-week rolling VWAP, "wk" weekly
  const rinP = () => (rinView === "4w" && D.epa_rins?.price_4w) || D.epa_rins?.price || {};
  const COT_GROUPS = ["Managed Money", "Producer/Merchant", "Swap Dealers", "Other Reportables", "Non-Reportables"];
  const groupsOf = (m) => m.groups || COT_GROUPS;
  const specOf = (m) => (m.net["Managed Money"] ? "Managed Money" : "Leveraged Funds");
  const allMarkets = () => [...(D.cftc?.markets || []), ...(D.cftc_equity?.markets || [])];

  /* ---------- helpers ---------- */
  const css = (v) => getComputedStyle(root).getPropertyValue(v).trim();
  const series = (n) => css(`--series-${n}`);
  const fmt = (v, d = 2) => v == null || isNaN(v) ? "–" : Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtK = (v) => v == null ? "–" : (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v)));
  const signed = (v, d = 2) => v == null ? "–" : (v > 0 ? "+" : v < 0 ? "−" : "") + fmt(Math.abs(v), d);
  const cutoff = () => rangeDays ? new Date(Date.now() - rangeDays * 864e5).toISOString().slice(0, 10) : "0000";
  const inRange = (arr) => { const c = cutoff(); return (arr || []).filter((p) => p[0] >= c); };
  // Quarterly/annual data: never show less than 3 years, or the chart is 2-3 dots.
  const inRangeQ = (arr) => { const c = rangeDays && rangeDays < 1095 ? new Date(Date.now() - 1095 * 864e5).toISOString().slice(0, 10) : cutoff(); return (arr || []).filter((p) => p[0] >= c); };
  const toLine = (arr) => arr.map(([t, v]) => ({ time: t, value: v }));
  const last = (arr) => arr && arr.length ? arr[arr.length - 1] : null;
  function back(arr, days) { // value at or before `days` before the last point
    if (!arr || arr.length < 2) return null;
    const t = new Date(last(arr)[0]); t.setDate(t.getDate() - days);
    const iso = t.toISOString().slice(0, 10);
    for (let i = arr.length - 2; i >= 0; i--) if (arr[i][0] <= iso) return arr[i];
    return arr[0];
  }
  const el = (tag, attrs = {}, html = "") => { const e = document.createElement(tag); Object.assign(e, attrs); if (html) e.innerHTML = html; return e; };

  async function load(name) {
    try {
      const r = await fetch(`data/${name}.json`, { cache: "no-cache" });
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  }

  /* ---------- charts ---------- */
  function makeChart(container, opts = {}) {
    const c = LWC.createChart(container, {
      autoSize: true,
      layout: { background: { color: css("--surface-1") }, textColor: css("--text-secondary"), fontSize: 11, attributionLogo: false },
      grid: { vertLines: { visible: false }, horzLines: { color: css("--grid") } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.08 } },
      timeScale: { borderVisible: false, fixLeftEdge: true, fixRightEdge: true },
      crosshair: { mode: LWC.CrosshairMode.Normal,
        vertLine: { color: css("--text-secondary"), labelBackgroundColor: css("--text-primary") },
        horzLine: { color: css("--text-secondary"), labelBackgroundColor: css("--text-primary") } },
      handleScroll: false, handleScale: false,
      ...opts,
    });
    charts.push(c);
    return c;
  }
  // Fit after layout settles too: a chart created in a not-yet-sized box can
  // otherwise keep a zoomed-in range.
  function fit(c) { c.timeScale().fitContent(); requestAnimationFrame(() => { try { c.timeScale().fitContent(); } catch {} }); }
  function addLine(chart, data, color, extra = {}) {
    const s = chart.addSeries(LWC.LineSeries, { color, lineWidth: 2, priceLineVisible: false, lastValueVisible: true,
      crosshairMarkerRadius: 4, crosshairMarkerBorderColor: css("--surface-1"), crosshairMarkerBorderWidth: 2, ...extra });
    s.setData(data);
    return s;
  }
  function addBars(chart, data, color, extra = {}) {
    const s = chart.addSeries(LWC.HistogramSeries, { color, priceLineVisible: false, ...extra });
    s.setData(data);
    return s;
  }
  // Legend whose values follow the crosshair (falls back to last values).
  function liveLegend(chart, legendEl, items, digits = 2) {
    const draw = (param) => {
      legendEl.innerHTML = items.map(({ name, color, s, data }) => {
        let v = param && param.seriesData ? param.seriesData.get(s) : null;
        v = v ? v.value : (data.length ? data[data.length - 1].value : null);
        return `<span class="item"><span class="sw" style="background:${color}"></span>${name} <span class="v">${fmt(v, digits)}</span></span>`;
      }).join("");
    };
    draw(null);
    chart.subscribeCrosshairMove((p) => draw(p.time ? p : null));
  }
  function sparkline(arr) {
    if (!arr || arr.length < 2) return "";
    const vs = arr.map((p) => p[1]); const mn = Math.min(...vs), mx = Math.max(...vs), w = 180, h = 30;
    const pts = vs.map((v, i) => `${(i / (vs.length - 1) * w).toFixed(1)},${(h - 2 - (mx === mn ? 0.5 : (v - mn) / (mx - mn)) * (h - 4)).toFixed(1)}`).join(" ");
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${series(1)}" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>`;
  }

  // One small chart with a header (name, last value, change over range).
  function miniChart(grid, name, arr, unit = "", digits = 2) {
    const data = inRange(arr);
    const card = el("div", { className: "card" });
    const l = last(data), f = data[0];
    const chg = l && f ? l[1] - f[1] : null;
    const pct = l && f && f[1] ? (chg / Math.abs(f[1])) * 100 : null;
    card.innerHTML = `<div class="mini-head"><span class="name">${name}</span>
      <span><span class="val">${l ? fmt(l[1], digits) : "–"}</span> <span class="muted small">${unit}</span>
      <span class="chg ${chg > 0 ? "up" : chg < 0 ? "down" : ""}">${signed(chg, digits)}${pct != null ? ` (${signed(pct, 1)}%)` : ""}</span></span></div>
      <div class="chart"></div><div class="muted small">${l ? "as of " + l[0] : "no data"}</div>`;
    grid.appendChild(card);
    if (data.length) { const c = makeChart($(".chart", card)); addLine(c, toLine(data), series(1), { priceFormat: { type: "custom", minMove: digits ? Math.pow(10, -digits) : 1, formatter: (v) => fmt(v, digits) } }); fit(c); }
  }

  function noData(target, what, how) {
    target.innerHTML = `<div class="note"><strong>No ${what} data yet.</strong> ${how}</div>`;
  }

  /* ---------- overview ---------- */
  function cotMarket(match) { return allMarkets().find((m) => m.name.toLowerCase().includes(match.toLowerCase())); }
  function cotSeries(m, group = "Managed Money") { return m ? m.dates.map((d, i) => [d, m.net[group][i]]) : []; }
  function futSeries(sym) { return D.futures?.items.find((i) => i.symbol === sym)?.series; }
  // Most-traded active ICE contract for a product (by last reported volume).
  function iceFront(name) { return (D.ice?.items || []).filter((i) => i.active && i.name.includes(name)).sort((a, b) => (b.volume || 0) - (a.volume || 0))[0]; }
  function progOf(name) { return D.programs?.programs.find((p) => p.name.includes(name)); }
  function progSeries(name) { const p = progOf(name); return p?.weekly_price?.length ? p.weekly_price : p?.price; }
  // a - b on matching dates
  function diffSeries(a, b) { if (!a || !b) return []; const m = new Map(b); return a.filter(([d]) => m.has(d)).map(([d, v]) => [d, +(v - m.get(d)).toFixed(6)]); }
  function rinSpreads() {
    const P = rinP(); const tag = rinView === "4w" ? "EPA, 4-wk avg" : "EPA, weekly";
    const out = [["D4 − D6", diffSeries(P.D4, P.D6)], ["D4 − D3", diffSeries(P.D4, P.D3)], ["D5 − D6", diffSeries(P.D5, P.D6)]].map(([n, s]) => ({ name: `${n} (${tag})`, series: s, d: 3 }));
    // ICE: same contract month in both products, the most-traded D6 month.
    const ice = (D.ice?.items || []).filter((i) => i.active);
    const d6 = ice.filter((i) => i.name.includes("D6")).sort((a, b) => (b.volume || 0) - (a.volume || 0));
    for (const a of d6) {
      const b = ice.find((i) => i.name.includes("D4") && i.strip === a.strip);
      if (b) { out.push({ name: `D4 − D6 ${a.strip} (ICE)`, series: diffSeries(b.series, a.series), d: 4 }); break; }
    }
    return out.filter((x) => x.series.length);
  }
  function spreadSeries(name) { return D.futures?.spreads.find((s) => s.name.startsWith(name))?.series; }

  // Overview cards and charts share one list, in Will's order.
  function overviewItems() {
    const P = rinP(), ice = (n, lab, u, d, tab) => { const f = iceFront(n); return { k: `${lab} ${f ? f.strip : ""} (ICE)`, u, s: f?.series, d, tab }; };
    return [
      { k: "D4 RIN, current yr (EPA 4-wk)", u: "$/RIN", s: P.D4, d: 3, tab: "rfs" },
      { k: "D6 RIN, current yr (EPA 4-wk)", u: "$/RIN", s: P.D6, d: 3, tab: "rfs" },
      { k: "D3 RIN, current yr (EPA 4-wk)", u: "$/RIN", s: P.D3, d: 3, tab: "rfs" },
      { k: "D5 RIN, current yr (EPA 4-wk)", u: "$/RIN", s: P.D5, d: 3, tab: "rfs" },
      ice("D4", "D4 RIN", "$/RIN", 4, "rfs"), ice("D6", "D6 RIN", "$/RIN", 4, "rfs"),
      { k: "CA LCFS credit (CARB)", u: "$/t", s: D.lcfs?.price, tab: "programs" },
      ice("LCFS", "CA LCFS", "$/t", 2, "programs"),
      { k: "Oregon CFP credit", u: "$/t", s: progSeries("Oregon"), tab: "programs", monthly: !progOf("Oregon")?.weekly_price?.length },
      { k: "Washington CFS credit", u: "$/t", s: progSeries("Washington"), tab: "programs", monthly: !progOf("Washington")?.weekly_price?.length },
      { k: "BC LCFS credit", u: "C$/t", s: progSeries("British"), tab: "programs", monthly: true },
      { k: "Canada CFR credit", u: "C$/t", s: progSeries("Canada"), tab: "programs", monthly: true },
      { k: "D4 − D6 RIN spread (EPA 4-wk)", u: "$/RIN", s: diffSeries(P.D4, P.D6), d: 3, tab: "rfs" },
      { k: "D4 − D3 RIN spread (EPA 4-wk)", u: "$/RIN", s: diffSeries(P.D4, P.D3), d: 3, tab: "rfs" },
      { k: "D5 − D6 RIN spread (EPA 4-wk)", u: "$/RIN", s: diffSeries(P.D5, P.D6), d: 3, tab: "rfs" },
      { k: "Soybean oil", u: "¢/lb", s: futSeries("ZL=F"), daily: true },
      { k: "HOBO spread", u: "$/gal", s: spreadSeries("HOBO"), d: 3, daily: true },
      { k: "WTI crude", u: "$/bbl", s: futSeries("CL=F"), daily: true },
      { k: "NY Harbor ULSD", u: "$/gal", s: futSeries("HO=F"), d: 4, daily: true },
      { k: "RBOB gasoline", u: "$/gal", s: futSeries("RB=F"), d: 4, daily: true },
      { k: "WTI 3:2:1 crack", u: "$/bbl", s: spreadSeries("WTI 3:2:1"), daily: true },
      { k: "ULSD crack", u: "$/bbl", s: spreadSeries("ULSD crack"), daily: true },
      { k: "RBOB crack", u: "$/bbl", s: spreadSeries("RBOB crack"), daily: true },
      { k: "Mgd money net, D6 RINs", u: "contracts", s: cotSeries(cotMarket("D6 RINs")), d: 0, tab: "cot", cot: "D6 RINs" },
      { k: "Mgd money net, CA LCFS", u: "contracts", s: cotSeries(cotMarket("LCFS")), d: 0, tab: "cot", cot: "LCFS" },
      { k: "Mgd money net, soybean oil", u: "contracts", s: cotSeries(cotMarket("Soybean Oil")), d: 0, tab: "cot", cot: "Soybean Oil" },
    ].filter((t) => t.s && t.s.length);
  }
  function renderOverview() {
    const tiles = overviewItems();
    // Manual (licensed) ICE settlements, if uploaded, go first.
    (D.manual?.items || []).slice(0, 4).reverse().forEach((m) => tiles.unshift({ k: m.name, u: "", s: m.series, d: 2, tab: "rfs" }));
    const box = $("#tiles"); box.innerHTML = "";
    tiles.forEach((t, i) => {
      const data = inRange(t.s); const l = last(t.s); const monthly = !!t.monthly;
      const prev = t.cot || monthly || t.daily ? t.s[t.s.length - 2] : back(t.s, 7);
      const chg = prev ? l[1] - prev[1] : null; const d = t.d ?? 2;
      const b = el("button", { className: "tile", type: "button" });
      b.innerHTML = `<div class="k">${t.k}</div><div class="v">${fmt(l[1], d)} <span class="muted small">${t.u}</span></div>
        <div class="s"><span class="chg ${chg > 0 ? "up" : chg < 0 ? "down" : ""}">${signed(chg, d)}</span> ${t.cot ? "vs prior report" : monthly ? "vs prior month" : t.daily ? "vs prior close" : "vs 1 wk"} · ${l[0]}</div>${sparkline(data)}`;
      b.addEventListener("click", () => { if (t.cot) selectCot(t.cot); if (!t.tab) { $(`#ov-${i}`)?.scrollIntoView({ behavior: "smooth" }); return; } showTab(t.tab); });
      box.appendChild(b);
    });
    // Line charts in the same order as the cards, then the other futures.
    const g = $("#ovCharts"); g.innerHTML = "";
    tiles.forEach((t, i) => { if (t.cot) return; miniChart(g, t.k, t.s, t.u, t.d ?? 2); g.lastChild.id = `ov-${i}`; });
    const shown = new Set(["ZL=F", "CL=F", "HO=F", "RB=F"]);
    const og = $("#ovOther"); og.innerHTML = "";
    (D.futures?.items || []).filter((i) => !shown.has(i.symbol)).forEach((i) => miniChart(og, `${i.name} <span class="muted small">${i.symbol}</span>`, i.series, "", i.series.at(-1)?.[1] < 10 ? 4 : 2));
    renderScreener();
  }

  function pctile(arr, v) { if (!arr.length) return null; return arr.filter((x) => x <= v).length / arr.length; }
  function renderScreener() {
    const t = $("#cotScreener");
    const ms = allMarkets();
    if (!ms.length) { t.innerHTML = "<tr><td>No CFTC data yet.</td></tr>"; return; }
    const rows = ms.map((m) => {
      const sg = specOf(m); const n = m.net[sg]; const i = n.length - 1;
      const c3 = m.dates.findIndex((d) => d >= new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10));
      const hist = n.slice(Math.max(0, c3));
      return { name: m.name, date: m.dates[i], net: n[i], chg: i ? n[i] - n[i - 1] : null, oi: m.open_interest[i],
        pctOI: m.open_interest[i] ? (n[i] / m.open_interest[i]) * 100 : null, pct: pctile(hist, n[i]),
        hedge: m.net[m.net["Producer/Merchant"] ? "Producer/Merchant" : "Dealers"][i],
        notional: m.notional ? m.notional[sg][i] : null, sg };
    });
    const cols = [
      ["name", "Market", (r) => r.name], ["net", "Spec net", (r) => `<span title="${r.sg}">${fmt(r.net, 0)}</span>`],
      ["notional", "Spec net $bn", (r) => r.notional == null ? "–" : fmt(r.notional, 1)], ["chg", "Chg vs prior", (r) => `<span class="chg ${r.chg > 0 ? "up" : r.chg < 0 ? "down" : ""}">${signed(r.chg, 0)}</span>`],
      ["pctOI", "Spec net % OI", (r) => fmt(r.pctOI, 1) + "%"], ["pct", "3-yr percentile", (r) => r.pct == null ? "–" : `<div class="pbar" title="${Math.round(r.pct * 100)}th percentile"><i style="left:calc(${(r.pct * 100).toFixed(0)}% - 1px)"></i></div>`],
      ["pctv", "", (r) => r.pct == null ? "" : Math.round(r.pct * 100) + "th"],
      ["hedge", "Producer / dealer net", (r) => fmt(r.hedge, 0)], ["oi", "Open interest", (r) => fmt(r.oi, 0)], ["date", "As of", (r) => r.date],
    ];
    let sortKey = t.dataset.sort || "name", dir = Number(t.dataset.dir || 1);
    const draw = () => {
      const k = sortKey === "pctv" ? "pct" : sortKey;
      rows.sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * dir);
      t.innerHTML = `<thead><tr>${cols.map(([k, h]) => `<th data-k="${k}" scope="col">${h}${k === sortKey ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${cols.map(([k, , f]) => `<td class="${k === "pct" ? "bar" : ""}">${f(r)}</td>`).join("")}</tr>`).join("")}</tbody>`;
      $$("th", t).forEach((th) => th.addEventListener("click", () => {
        const k = th.dataset.k; dir = k === sortKey ? -dir : 1; sortKey = k; t.dataset.sort = k; t.dataset.dir = dir; draw();
      }));
      $$("tbody tr", t).forEach((tr, i) => { tr.style.cursor = "pointer"; tr.addEventListener("click", () => { selectCot(rows[i].name); showTab("cot"); }); });
    };
    draw();
  }

  /* ---------- futures & equities ---------- */
  function renderFutures() {
    const g = $("#futGrid"), sg = $("#spreadGrid"); g.innerHTML = ""; sg.innerHTML = "";
    if (!D.futures) return noData(g, "futures", "Run <code>python pipeline/run_all.py</code>.");
    D.futures.items.forEach((i) => miniChart(g, `${i.name} <span class="muted small">${i.symbol}</span>`, i.series, "", i.series.at(-1)?.[1] < 10 ? 4 : 2));
    D.futures.spreads.forEach((s) => miniChart(sg, s.name, s.series, "", 3));
    const rg = $("#rinSpreadGrid"); rg.innerHTML = "";
    const rs = rinSpreads();
    if (!rs.length) noData(rg, "RIN spread", "Needs the EPA RIN prices (fetch_epa_rins).");
    rs.forEach((x) => miniChart(rg, x.name, x.series, "$/RIN", x.d));
  }

  function renderEquities() {
    const g = $("#eqGrid"); g.innerHTML = "";
    if (!D.equities) return noData(g, "equity", "Run <code>python pipeline/run_all.py</code>.");
    const items = D.equities.items;
    if (!eqSlots.size) items.slice(0, 5).forEach((it, i) => eqSlots.set(it.symbol, i + 1));
    const picker = $("#eqPicker"); picker.innerHTML = "";
    items.forEach((it) => {
      const slot = eqSlots.get(it.symbol);
      const b = el("button", { type: "button", className: "chip" + (slot ? "" : " off"), title: slot ? "Hide" : "Show (max 8)" });
      b.setAttribute("aria-pressed", slot ? "true" : "false");
      b.innerHTML = `<span class="sw" style="background:${slot ? series(slot) : "transparent"};border:1px solid var(--border)"></span>${it.symbol}`;
      b.addEventListener("click", () => {
        if (eqSlots.has(it.symbol)) eqSlots.delete(it.symbol);
        else { const used = new Set(eqSlots.values()); const free = [1, 2, 3, 4, 5, 6, 7, 8].find((n) => !used.has(n)); if (!free) return; eqSlots.set(it.symbol, free); }
        renderTab("equities");
      });
      picker.appendChild(b);
    });
    const c = makeChart($("#eqIndexed"));
    const leg = [];
    items.filter((it) => eqSlots.has(it.symbol)).forEach((it) => {
      const d = inRange(it.series); if (!d.length) return;
      const base = d[0][1];
      const data = d.map(([t, v]) => ({ time: t, value: (v / base) * 100 }));
      const color = series(eqSlots.get(it.symbol));
      leg.push({ name: it.symbol, color, s: addLine(c, data, color), data });
    });
    fit(c);
    liveLegend(c, $("#eqLegend"), leg, 1);
    items.forEach((i) => miniChart(g, `${i.name} <span class="muted small">${i.symbol}</span>`, i.series, "USD"));
  }

  /* ---------- RFS & RINs ---------- */
  const M = (v) => v / 1e6;
  const mLine = (arr) => inRange(arr || []).map(([t, v]) => ({ time: t, value: M(v) }));
  const mFmt = { type: "price", precision: 0, minMove: 1 };
  function iceCards(box, filter, title) {
    const ice = (D.ice?.items || []).filter((i) => i.active && filter(i.name));
    box.innerHTML = "";
    if (!ice.length) {
      box.appendChild(el("h2", {}, title));
      box.appendChild(el("div", { className: "note" }, "ICE futures prices are licensed, so they are not shown on the public version of this page. CFTC positioning in these ICE contracts is on the Positioning tab."));
      return;
    }
    const groups = [...new Set(ice.map((i) => i.name))];
    groups.forEach((g) => {
      const items = ice.filter((i) => i.name === g);
      const w = el("div", {}, `<h2>${g} <span class="muted">ICE daily settles by contract month, ${items[0].units}</span></h2><div class="card"><div class="chart"></div><div class="legend"></div></div>`);
      box.appendChild(w);
      const c = makeChart($(".chart", w)); const leg = [];
      items.forEach((it, k) => { const data = toLine(inRange(it.series)); const color = series(k + 1); leg.push({ name: it.strip, color, s: addLine(c, data, color), data }); });
      fit(c); liveLegend(c, $(".legend", w), leg, items[0].units === "$/t" ? 2 : 4);
    });
  }
  /* ---------- RFS & RINs (layout of the Carbon Acumen RFS RIN Generation Update) ---------- */
  const ICE_RIN = [["D3", "https://www.ice.com/products/82471475/Biofuel-Outright-D3-RINs-OPIS-Current-Year-Future/data"],
    ["D4", "https://www.ice.com/products/69732298/Biofuel-Outright-D4-RINS-OPIS-Future/data"],
    ["D5", "https://www.ice.com/products/82471476/Biofuel-Outright-D5-RINs-OPIS-Current-Year-Future/data"],
    ["D6", "https://www.ice.com/products/68361253/Biofuel-Outright-D6-RINs-OPIS-Future/data"]];
  const MRIN = (v) => v / 1e6;
  const BRIN = (v) => v / 1e9;
  const mon = (d) => new Date(d + "T00:00:00Z").toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
  const DCOL = { D7: () => neutral(), D3: () => series(8), D4: () => series(6), D5: () => series(3), D6: () => series(4) };
  const SRC_COL = { "CNG/RNG": 8, LNG: 1, "Cellulosic ethanol & other": 4, "Renewable diesel": 1, Biodiesel: 6, "Jet (SAF)": 3, Imports: 2, Naphtha: 3,
    Ethanol: 4, "RD + biodiesel": 6, "Renewable gasoline": 2 };
  const srcColor = (n) => SRC_COL[n] ? series(SRC_COL[n]) : neutral();
  function sumMaps(list) { const m = new Map(); list.forEach((arr) => (arr || []).forEach(([d, v]) => m.set(d, (m.get(d) || 0) + (v || 0)))); return [...m.entries()].sort(); }
  const genTotal = (G, d) => sumMaps(Object.values(G[d] || {}));
  const sinceY = (arr, y) => (arr || []).filter(([d]) => d >= `${y}`);
  const lastN = (arr, n) => (arr || []).slice(-n);
  function byQuarterMonth(arr, fromY) {        // [[month-end, v]] -> groups 1st/2nd/3rd month of quarter, keyed by quarter end
    const g = [new Map(), new Map(), new Map()];
    sinceY(arr, fromY).forEach(([d, v]) => {
      const y = +d.slice(0, 4), m = +d.slice(5, 7), q = Math.floor((m - 1) / 3);
      const qe = new Date(Date.UTC(y, q * 3 + 3, 0)).toISOString().slice(0, 10);
      g[(m - 1) % 3].set(qe, v);
    });
    return ["1st month", "2nd month", "3rd month"].map((name, i) => ({ name, data: [...g[i].entries()].sort() }));
  }
  const QM_COLORS = () => [series(6), series(1), series(8)];
  const valAt = (arr, d) => (arr || []).find(([x]) => x === d)?.[1];
  const pctChg = (a, b) => (a != null && b ? (a / b - 1) * 100 : null);
  // Year-to-date sum through month `m` (1-12) of year y.
  const ytd = (arr, y, m) => (arr || []).filter(([d]) => +d.slice(0, 4) === y && +d.slice(5, 7) <= m).reduce((s, [, v]) => s + (v || 0), 0);
  const ttm = (arr, endD) => { const e = new Date(endD + "T00:00:00Z"); const s = new Date(Date.UTC(e.getUTCFullYear() - 1, e.getUTCMonth() + 1, 0)).toISOString().slice(0, 10); return (arr || []).filter(([d]) => d > s && d <= endD).reduce((a, [, v]) => a + (v || 0), 0); };
  // Finalized RVO (EPA "projected volume obligation") by D-code: D3 = cellulosic, D4+D5 = advanced − cellulosic, D6 = renewable − advanced.
  function rvoFor(y, d) {
    const r = D.rfs?.rvo.find((x) => x.year === +y)?.projected; if (!r || r.cellulosic == null) return null;
    if (d === "D3") return r.cellulosic;
    if (d === "D4" || d === "D5" || d === "D4+D5") return r.advanced - r.cellulosic;
    if (d === "D6") return r.renewable - r.advanced;
    if (d === "D4+D5+D6") return r.renewable - r.cellulosic;
    return null;
  }
  // Bars and a line on one axis (same units), e.g. reported vs projected.
  function barsLine(box, bars, lines, dp = 0) {
    const c = makeChart($(".chart", box)); const leg = [];
    bars.forEach((b) => { const d = toLine(b.data); leg.push({ name: b.name, color: b.color, s: addBars(c, d, b.color, { priceFormat: numFmt(dp), lastValueVisible: false }), data: d }); });
    lines.forEach((l) => { const d = toLine(l.data); leg.push({ name: l.name, color: l.color, s: addLine(c, d, l.color, { priceFormat: numFmt(dp), lastValueVisible: false, pointMarkersVisible: d.length < 40, ...(l.extra || {}) }), data: d }); });
    fit(c); liveLegend(c, $(".legend", box), leg, dp);
  }

  function renderRfs() {
    const R = D.epa_rins, F = D.epa_rin_flows, S = D.rfs;
    if (R) {
      const c = makeChart($("#rinPrice")); const leg = [];
      const P = rinP();
      ["D6", "D4", "D5", "D3"].forEach((k, i) => {
        if (!P[k]) return; const data = toLine(inRange(P[k])); const color = series(i + 1);
        leg.push({ name: k, color, s: addLine(c, data, color), data });
      });
      fit(c); liveLegend(c, $("#rinLegend"), leg, 3);
    } else {
      noData($("#rinPrice").parentElement, "EPA RIN", "Run <code>python pipeline/run_all.py fetch_epa_rins</code>.");
    }
    $("#iceRinLinks").innerHTML = `<span class="muted">ICE RIN futures:</span> ${ICE_RIN.map(([d, u]) => `<a href="${u}" target="_blank" rel="noopener">${d} RINs (OPIS) ↗</a>`).join(" · ")}`;

    const body = $("#rfsReport"); body.innerHTML = "";
    if (S && S.generation) rfsReport(body, S, F);
    else noData(body, "RFS generation and holdings", "Run <code>python pipeline/run_all.py fetch_rfs</code>.");
    if (S && S.rvo) rvoSections(body, S);
    rinTables(R, F);
    const mb = $("#manualBlock"); mb.innerHTML = "";
    const items = D.manual?.items || [];
    if (items.length) {
      mb.appendChild(el("h2", {}, `Your manual prices <span class="muted">manual/*.csv</span>`));
      const g = el("div", { className: "grid" }); mb.appendChild(g);
      items.forEach((i) => miniChart(g, i.name, i.series, "", 2));
    }
  }

  function rfsReport(body, S, F) {
    const G = S.generation;
    const tot = {}; ["D7", "D3", "D4", "D5", "D6"].forEach((d) => { tot[d] = genTotal(G, d); });
    const lastM = tot.D6.at(-1)?.[0]; if (!lastM) return;
    const Y = +lastM.slice(0, 4), M = +lastM.slice(5, 7);
    const prevM = tot.D6.at(-2)?.[0];
    const yoyM = `${Y - 1}-${lastM.slice(5)}`.replace(/-02-29$/, "-02-28");
    const all = sumMaps(Object.values(tot)), nonD6 = sumMaps(["D7", "D3", "D4", "D5"].map((d) => tot[d]));
    const partial = F?.partial_month === lastM;

    // 1. Gross RIN generation
    const from13 = lastN(tot.D6, 13)[0][0];
    const g13 = (d) => ({ name: d, data: tot[d].filter(([x]) => x >= from13) });
    let [a, b] = section(body, "Gross RIN Generation",
      `Gross RIN generation was <b>${fmt(BRIN(valAt(all, lastM)), 3)} billion RINs</b> in ${mon(lastM)}, vs ${fmt(BRIN(valAt(all, prevM)), 3)} billion in ${mon(prevM)} and ${fmt(BRIN(valAt(all, yoyM)), 3)} billion a year earlier. Non-D6 generation was ${fmt(MRIN(valAt(nonD6, lastM)), 0)} million RINs (${fmt(MRIN(valAt(nonD6, prevM)), 0)} million the month before).${partial ? ` <i>${mon(lastM)} is still being reported and will be revised up.</i>` : ""}`,
      ["Monthly RIN Generation (million RINs)", "Monthly Non-D6 RIN Generation (million RINs)"]);
    stackedBars(a, ["D6", "D4", "D5", "D3", "D7"].map(g13), ["D6", "D4", "D5", "D3", "D7"].map((d) => DCOL[d]()), MRIN);
    stackedBars(b, ["D4", "D5", "D3", "D7"].map(g13), ["D4", "D5", "D3", "D7"].map((d) => DCOL[d]()), MRIN);

    // 2-5. Each D-code: monthly by source, quarterly by month of quarter
    const startY = Y - 5;
    const ORDER = { D3: ["CNG/RNG", "LNG", "Cellulosic ethanol & other"], D4: ["Renewable diesel", "Biodiesel", "Jet (SAF)", "Imports", "Other"],
      D5: ["Naphtha", "Renewable diesel", "Ethanol", "Other"], D6: ["Ethanol", "RD + biodiesel", "Renewable gasoline", "Other"] };
    ["D3", "D4", "D5", "D6"].forEach((d) => {
      const srcs = ORDER[d].filter((n) => G[d]?.[n]).map((n) => ({ name: n, data: sinceY(G[d][n], startY) }));
      const t = tot[d];
      const cm = partial ? prevM : lastM, CM = +cm.slice(5, 7), CY = +cm.slice(0, 4);
      const q = Math.floor((CM - 1) / 3), mInQ = (CM - 1) % 3 + 1;
      // Quarter-to-date vs the same months a year earlier
      const qtd = (y) => t.filter(([x]) => +x.slice(0, 4) === y && Math.floor((+x.slice(5, 7) - 1) / 3) === q).reduce((s, [, v]) => s + v, 0);
      const now = t.filter(([x]) => +x.slice(0, 4) === CY && Math.floor((+x.slice(5, 7) - 1) / 3) === q && x <= cm).reduce((s, [, v]) => s + v, 0);
      const ago = t.filter(([x]) => +x.slice(0, 4) === CY - 1 && Math.floor((+x.slice(5, 7) - 1) / 3) === q && (+x.slice(5, 7) - 1) % 3 < mInQ).reduce((s, [, v]) => s + v, 0);
      const imp = d === "D4" ? valAt(G.D4?.Imports, lastM) : null;
      const top = srcs.map((s) => [s.name, valAt(s.data, lastM) || 0]).sort((x, y) => y[1] - x[1])[0];
      [a, b] = section(body, `${d} Monthly &amp; Quarterly RIN Generation`,
        `${d} RIN generation was <b>${fmt(MRIN(valAt(t, lastM)), 0)} million RINs</b> in ${mon(lastM)} (${fmt(MRIN(valAt(t, prevM)), 0)} million in ${mon(prevM)}), led by ${top ? top[0] : "–"}${partial ? " (still being reported)" : ""}. Q${q + 1}-${CY} through ${mon(cm)} (${mInQ} month${mInQ > 1 ? "s" : ""}) is ${fmt(MRIN(now), 0)} million RINs, ${ago ? `${signed(pctChg(now, ago), 0)}% vs the same months of Q${q + 1}-${CY - 1}` : "no prior-year comparison"}.${imp != null ? ` Imports generated ${fmt(MRIN(imp), 0)} million D4 RINs.` : ""}`,
        [`${d} Monthly RIN Generation by Source (million RINs)`, `${d} Quarterly RIN Generation by Month (million RINs)`]);
      stackedBars(a, srcs, srcs.map((s) => srcColor(s.name)), MRIN);
      stackedBars(b, byQuarterMonth(t, startY), QM_COLORS(), MRIN);
    });

    if (F) rfsRetirements(body, F, Y, M, lastM);
    if (S.holdings?.length) rfsHoldings(body, S);
  }

  function rfsRetirements(body, F, Y0, M0, lastGen) {
    // Exports & other = RINs separated on export + RINs retired for non-compliance reasons, by month.
    const ex = (d) => F.separated_export?.[d] || [], ot = (d) => F.retired_other?.[d] || [];
    const lastM = (F.separated_export?.D6 || []).at(-1)?.[0] || lastGen;
    const Y = +lastM.slice(0, 4), M = +lastM.slice(5, 7);
    const codes = ["D3", "D4", "D5", "D6", "D7"].filter((d) => F.gross?.[d]);
    const years = [...new Set((F.gross.D6 || []).map(([d]) => +d.slice(0, 4)))].filter((y) => y >= Y - 9).sort();
    const yd = (y) => `${y}-12-31`;
    const ytdRet = (d, y) => ytd(ex(d), y, M) + ytd(ot(d), y, M);
    const grpYtd = codes.map((d) => ({ name: d, data: years.map((y) => [yd(y), ytdRet(d, y)]) }));
    const totNow = codes.reduce((s, d) => s + ytdRet(d, Y), 0), totAgo = codes.reduce((s, d) => s + ytdRet(d, Y - 1), 0);
    const d45 = (y) => ytdRet("D4", y) + ytdRet("D5", y);
    const pctLines = [["Total", codes], ["D3", ["D3"]], ["D4", ["D4"]], ["D5", ["D5"]], ["D6", ["D6"]]].map(([n, cs], i) => ({
      name: n, color: n === "Total" ? series(1) : DCOL[n](),
      data: years.map((y) => { const g = cs.reduce((s, d) => s + ytd(F.gross[d], y, M), 0); return [yd(y), g ? +(cs.reduce((s, d) => s + ytdRet(d, y), 0) / g * 100).toFixed(2) : null]; }).filter(([, v]) => v != null),
    }));
    const thru = new Date(Date.UTC(2000, M - 1, 1)).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    let [a, b] = section(body, "YTD Current Year RIN Retirements",
      `Year-to-date (Jan–${thru}) RINs removed for exports and other non-compliance reasons total <b>${fmt(BRIN(totNow), 3)} billion</b> in ${Y}, ${signed(pctChg(totNow, totAgo), 0)}% YoY, with D4+D5 ${signed(pctChg(d45(Y), d45(Y - 1)), 0)}%, D3 ${signed(pctChg(ytdRet("D3", Y), ytdRet("D3", Y - 1)), 0)}% and D6 ${signed(pctChg(ytdRet("D6", Y), ytdRet("D6", Y - 1)), 0)}%. <i>Counted here: RINs separated on export (separation code 50) plus RINs retired for non-compliance reasons (exported fuel, spills, invalid RINs, volume corrections and similar), all vintages, by transaction month.</i>`,
      [`YTD (Jan–${thru}) RIN Retirements, Exports &amp; Other (million RINs)`, `Exports &amp; Other as % of YTD Generation`]);
    stackedBars(a, grpYtd, grpYtd.map((g) => DCOL[g.name]()), MRIN);
    linesChart(b, pctLines, 1, { timeScale: { borderVisible: false, fixLeftEdge: true, fixRightEdge: true, tickMarkFormatter: (t) => String(typeof t === "string" ? t.slice(0, 4) : t.year) } });

    // Monthly and YTD for D3 and for D4+D5, split exports / other.
    [["D3", ["D3"]], ["D4+D5", ["D4", "D5"]]].forEach(([name, cs]) => {
      const exS = sumMaps(cs.map(ex)), otS = sumMaps(cs.map(ot));
      const lastV = (valAt(exS, lastM) || 0) + (valAt(otS, lastM) || 0);
      const nowY = ytd(exS, Y, M) + ytd(otS, Y, M), agoY = ytd(exS, Y - 1, M) + ytd(otS, Y - 1, M);
      [a, b] = section(body, `Monthly &amp; YTD ${name} RIN Retirements`,
        `${name} RINs retired for exports and other reasons were <b>${fmt(MRIN(lastV), 1)} million</b> in ${mon(lastM)} (separated on export ${fmt(MRIN(valAt(exS, lastM) || 0), 1)} million, non-compliance retirements ${fmt(MRIN(valAt(otS, lastM) || 0), 1)} million), bringing the ${Y} YTD total to ${fmt(MRIN(nowY), 0)} million vs ${fmt(MRIN(agoY), 0)} million through ${thru} ${Y - 1} (${signed(pctChg(nowY, agoY), 0)}%).`,
        [`Monthly ${name} RIN Retirements, Exports &amp; Other (million RINs)`, `YTD (Jan–${thru}) ${name} RIN Retirements (million RINs)`]);
      stackedBars(a, [{ name: "Separated on export", data: sinceY(exS, Y - 2) }, { name: "Retired, non-compliance", data: sinceY(otS, Y - 2) }], [series(2), series(1)], MRIN, 1);
      stackedBars(b, [{ name: "Separated on export", data: years.map((y) => [yd(y), ytd(exS, y, M)]) }, { name: "Retired, non-compliance", data: years.map((y) => [yd(y), ytd(otS, y, M)]) }], [series(2), series(1)], MRIN);
    });
  }

  function rfsHoldings(body, S) {
    const H = S.holdings;
    const lastD = H.reduce((m, h) => (h.data.at(-1)?.[0] > m ? h.data.at(-1)[0] : m), "");
    const Y = +lastD.slice(0, 4);
    const from = `${Y - 1}-12-01`;
    const pick = (grp, ds, vin) => sumMaps(H.filter((h) => h.group === grp && ds.includes(h.d) && h.vintage === vin).map((h) => h.data.filter(([d]) => d >= from)));
    const block = (name, ds, rvoKey) => {
      const opNow = pick("Obligated Party", ds, Y), opPrev = pick("Obligated Party", ds, Y - 1);
      const roNow = pick("RIN Owner", ds, Y), roPrev = pick("RIN Owner", ds, Y - 1);
      const rv = rvoFor(Y, rvoKey);
      const addM = opNow.length > 1 ? opNow.at(-1)[1] - opNow.at(-2)[1] : null;
      const avgAdd = opNow.length > 1 ? (opNow.at(-1)[1] - (opNow.find(([d]) => d.startsWith(`${Y}-01`))?.[1] || 0)) / Math.max(1, opNow.filter(([d]) => d.startsWith(`${Y}`)).length - 1) : null;
      const [a, b] = section(body, `${name} RIN Holdings: Obligated Parties vs RIN Owners`,
        `Obligated parties (OPs) held <b>${fmt(BRIN(opNow.at(-1)?.[1] || 0), 2)} billion</b> ${Y} ${name} RINs at ${mon(lastD)}, adding ${fmt(MRIN(addM), 0)} million in the latest month (average ${fmt(MRIN(avgAdd), 0)} million a month this year), plus ${fmt(MRIN(opPrev.at(-1)?.[1] || 0), 0)} million ${Y - 1} RINs still held. RIN owners (non-obligated) held ${fmt(MRIN((roNow.at(-1)?.[1] || 0) + (roPrev.at(-1)?.[1] || 0)), 0)} million.${rv ? ` The ${Y} finalized RVO for ${rvoKey} is ${fmt(BRIN(rv), 2)} billion RINs.` : ""}`,
        [`Obligated Party ${name} RIN Holdings (${name === "D3" ? "million" : "billion"} RINs)`, `${name} RIN Holdings by RIN Owner (${name === "D3" ? "million" : "billion"} RINs)`]);
      const sc = name === "D3" ? MRIN : BRIN, dp = name === "D3" ? 0 : 2;
      const span = opNow.length ? [opPrev[0]?.[0] || opNow[0][0], opNow.at(-1)[0]] : [];
      const rvoLine = rv && span.length ? [{ name: `${Y} finalized RVO (${rvoKey})`, data: [[span[0], sc(rv)], [span[1], sc(rv)]], color: neutral(), extra: { lineStyle: 2, lineWidth: 2, pointMarkersVisible: false } }] : [];
      linesChart(a, [{ name: `${Y - 1} ${name}`, data: opPrev.map(([d, v]) => [d, sc(v)]), color: series(2) }, { name: `${Y} ${name}`, data: opNow.map(([d, v]) => [d, sc(v)]), color: series(4) }, ...rvoLine], dp);
      stackedBars(b, [{ name: `${Y} ${name}`, data: roNow }, { name: `${Y - 1} ${name}`, data: roPrev }], [series(4), series(2)], sc, dp);
    };
    block("D3", ["D3"], "D3");
    block("D4, D5, D6", ["D4", "D5", "D6"], "D4+D5+D6");
  }

  function rvoSections(body, S) {
    const V = S.rvo_volume.filter((r) => r.year >= 2010), Rv = S.rvo, Df = S.deficits;
    const yd = (y) => `${y}-12-31`;
    const B = (v) => v == null ? null : v / 1e9;
    const tf = { timeScale: { borderVisible: false, fixLeftEdge: true, fixRightEdge: true, tickMarkFormatter: (t) => String(typeof t === "string" ? t.slice(0, 4) : t.year) } };

    // Obligated fuel vs projected volume (EPA RVO table 1)
    const lastRep = [...V].reverse().find((r) => r.obligated != null);
    let [a, b] = section(body, "Obligated Fuel vs Projected Volume",
      `For ${lastRep.year}, refiners and importers reported <b>${fmt(B(lastRep.obligated), 1)} billion gallons</b> of obligated gasoline and diesel and ${fmt(B(lastRep.exempted), 1)} billion gallons exempted, ${fmt(B(lastRep.reported_total), 1)} billion in all, against EPA's projection of ${fmt(B(lastRep.projected_use), 1)} billion gallons. EPA projects ${V.filter((r) => r.year > lastRep.year).map((r) => `${fmt(B(r.projected_use), 1)} billion for ${r.year} (${fmt(B(r.projected_exempt), 2)} billion exempt)`).join(" and ")}.`,
      ["Gasoline &amp; Diesel: Reported Obligated vs EPA Projected (billion gal)", "Exempted Volume: Reported vs EPA Projected (billion gal)"]);
    const ch1 = makeChart($(".chart", a), tf); const l1 = [];
    const stackT = V.filter((r) => r.reported_total != null).map((r) => ({ time: yd(r.year), value: B(r.reported_total) }));
    const stackO = V.filter((r) => r.obligated != null).map((r) => ({ time: yd(r.year), value: B(r.obligated) }));
    l1.push({ name: "Reported exempted", color: series(4), s: addBars(ch1, stackT, series(4), { priceFormat: numFmt(1), lastValueVisible: false }), data: V.filter((r) => r.exempted != null).map((r) => ({ time: yd(r.year), value: B(r.exempted) })) });
    l1.push({ name: "Reported obligated", color: series(1), s: addBars(ch1, stackO, series(1), { priceFormat: numFmt(1), lastValueVisible: false }), data: stackO });
    const pj = V.map((r) => ({ time: yd(r.year), value: B(r.projected_use) }));
    l1.push({ name: "EPA projected use", color: series(2), s: addLine(ch1, pj, series(2), { priceFormat: numFmt(1), pointMarkersVisible: true, lastValueVisible: false }), data: pj });
    fit(ch1);
    // Legend values: exempted shown as its own number though drawn stacked on top of obligated.
    const exMap = new Map(V.map((r) => [yd(r.year), B(r.exempted)]));
    const drawL1 = (t) => legendStatic($(".legend", a), [{ name: "Reported obligated", color: series(1), v: B(V.find((r) => yd(r.year) === t)?.obligated) }, { name: "Reported exempted", color: series(4), v: exMap.get(t) }, { name: "EPA projected use", color: series(2), v: B(V.find((r) => yd(r.year) === t)?.projected_use) }], 1);
    drawL1(yd(lastRep.year)); ch1.subscribeCrosshairMove((p) => drawL1(p.time || yd(lastRep.year)));
    barsLine(b, [{ name: "Reported exempted", data: V.filter((r) => r.exempted != null).map((r) => [yd(r.year), B(r.exempted)]), color: series(4) }],
      [{ name: "EPA projected exempt", data: V.map((r) => [yd(r.year), B(r.projected_exempt)]), color: series(2) }], 2);
    tableIn(body, ["Compliance year", "EPA projected gasoline + diesel use", "EPA projected exempted", "Reported obligated", "Reported exempted", "Total reported"],
      [...V].reverse().filter((r) => r.year >= 2014).map((r) => [r.year, ...["projected_use", "projected_exempt", "obligated", "exempted", "reported_total"].map((k) => fmt(MRIN(r[k]), 0))]), "million gallons");

    // Projected RVO vs reported current-year obligation (EPA RVO table 2)
    const CATS = [["cellulosic", "Cellulosic (D3)"], ["bbd", "Biomass-based diesel"], ["advanced", "Advanced biofuel"], ["renewable", "Total renewable fuel"]];
    const lastR = [...Rv].reverse().find((r) => r.reported?.renewable != null);
    const boxes = section(body, "Projected RVO vs Reported Current-Year Volume Obligation",
      `In ${lastR.year} obligated parties reported a current-year obligation of <b>${fmt(B(lastR.reported.renewable), 2)} billion RINs</b> of total renewable fuel vs EPA's projected (finalized) ${fmt(B(lastR.projected.renewable), 2)} billion (${signed(pctChg(lastR.reported.renewable, lastR.projected.renewable), 1)}%); cellulosic ${fmt(B(lastR.reported.cellulosic), 2)} vs ${fmt(B(lastR.projected.cellulosic), 2)} billion and advanced ${fmt(B(lastR.reported.advanced), 2)} vs ${fmt(B(lastR.projected.advanced), 2)} billion. Finalized for ${Rv.filter((r) => r.year > lastR.year).map((r) => `${r.year}: ${fmt(B(r.projected.renewable), 2)} billion total, ${fmt(B(r.projected.advanced), 2)} advanced, ${fmt(B(r.projected.cellulosic), 2)} cellulosic`).join("; ")}. <i>Biomass-based diesel was set in gallons before 2026 (reported in RINs), so its reported figure runs above the projection.</i>`,
      CATS.map(([, n]) => `${n}: Reported vs Projected (billion RINs)`));
    boxes[0].parentElement.classList.add("two-col");
    CATS.forEach(([k], i) => barsLine(boxes[i], [{ name: "Reported current-year obligation", data: Rv.filter((r) => r.reported?.[k] != null && r.year >= 2010).map((r) => [yd(r.year), B(r.reported[k])]), color: series(1) }],
      [{ name: "Projected (finalized) RVO", data: Rv.filter((r) => r.projected?.[k] != null && r.year >= 2010).map((r) => [yd(r.year), B(r.projected[k])]), color: series(2) }], 2));
    tableIn(body, ["Compliance year", ...CATS.flatMap(([, n]) => [`${n} projected`, `${n} reported`])],
      [...Rv].reverse().filter((r) => r.year >= 2014).map((r) => [r.year, ...CATS.flatMap(([k]) => [fmt(MRIN(r.projected?.[k]), 0), fmt(MRIN(r.reported?.[k]), 0)])]), "million RINs (biomass-based diesel projected in million gallons before 2026)");

    // Reported prior-year deficit (EPA RVO table 2 row + table 6)
    const lastDf = Df.at(-1);
    const nextR = Rv.find((r) => r.year === lastDf.year);
    let dfc;
    [a, dfc, b] = section(body, "Reported Prior-Year Deficit",
      `Obligated parties carried <b>${fmt(MRIN(lastDf.renewable), 0)} million RINs</b> of total renewable fuel deficits out of ${lastDf.year} into ${lastDf.year + 1} (cellulosic ${fmt(MRIN(lastDf.cellulosic), 0)} million, BBD ${fmt(MRIN(lastDf.bbd), 0)} million, advanced ${fmt(MRIN(lastDf.advanced), 0)} million), vs ${fmt(MRIN(Df.at(-2)?.renewable), 0)} million out of ${lastDf.year - 1}. ${nextR?.reported?.renewable ? `That is ${fmt(lastDf.renewable / nextR.reported.renewable * 100, 1)}% of the ${lastDf.year} reported obligation.` : ""} <i>Deficit carried out of each compliance year (EPA table 6); it is added to the next year's obligation as the "reported prior-year deficit".</i>`,
      ["Deficit Carried Forward by Compliance Year, stacked (million RINs)", "Deficit Carried Forward by Compliance Year (million RINs)", "Deficit Carried as % of Reported Obligation"]);
    a.parentElement.classList.add("two-col");
    const dcol = [series(8), series(6), series(3), series(4)];
    stackedBars(a, CATS.map(([k, n]) => ({ name: n, data: Df.filter((r) => r.year >= 2010).map((r) => [yd(r.year), r[k] || 0]) })), dcol, MRIN);
    linesChart(dfc, CATS.map(([k, n], i) => ({ name: n, data: Df.filter((r) => r.year >= 2010).map((r) => [yd(r.year), MRIN(r[k])]), color: [series(8), series(6), series(3), series(4)][i], extra: { pointMarkersVisible: true } })), 0, tf);
    linesChart(b, CATS.map(([k, n], i) => ({ name: n, data: Df.filter((r) => r.year >= 2010).map((r) => { const o = Rv.find((x) => x.year === r.year)?.reported?.[k]; return o ? [yd(r.year), +(r[k] / o * 100).toFixed(2)] : null; }).filter(Boolean), color: [series(8), series(6), series(3), series(4)][i], extra: { pointMarkersVisible: true } })), 1, tf);
    tableIn(body, ["Compliance year", ...CATS.map(([, n]) => `${n} deficit carried`), ...CATS.map(([, n]) => `${n} prior-year deficit reported`)],
      [...Df].reverse().filter((r) => r.year >= 2014).map((r) => { const nx = Rv.find((x) => x.year === r.year)?.prior_deficit; return [r.year, ...CATS.map(([k]) => fmt(MRIN(r[k]), 0)), ...CATS.map(([k]) => fmt(MRIN(nx?.[k]), 0))]; }), "million RINs; 'carried' = deficit out of that year (EPA table 6), 'prior-year deficit reported' = deficit brought into that year from the year before (EPA table 2)");
  }
  function tableIn(body, head, rows, unit) {
    const w = el("div", { className: "table-wrap rtable" });
    w.innerHTML = `<table class="data"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>${unit ? `<p class="muted small">Units: ${unit}. Source: EPA EMTS RFS data.</p>` : ""}`;
    body.appendChild(w);
  }

  function rinTables(R, F) {
    if (!F) { noData($("#rinVintage").parentElement, "RIN generation", "Run <code>python pipeline/run_all.py fetch_rin_flows</code>."); return; }
    const codes = Object.keys(F.gross).filter((k) => k !== "D7").sort();
    if (!codes.includes(genCode)) genCode = codes.includes("D6") ? "D6" : codes[0];
    const gp = $("#genPicker"); gp.innerHTML = `<span class="muted">D-code:</span>`;
    codes.forEach((k) => {
      const b = el("button", { type: "button", className: k === genCode ? "on" : "", textContent: k });
      b.addEventListener("click", () => { genCode = k; renderTab("rfs"); }); gp.appendChild(b);
    });
    const endM = F.gross.D6.at(-1)[0], Y = +endM.slice(0, 4);
    const ttmLbl = `${Y} TTM`;
    const cell = (x) => x != null ? fmt(M(x), 0) : "–";
    const rvoLbl = (d) => (d === "D4" || d === "D5" ? "D4+D5" : d);
    const yrs = [...new Set(F.vintage.map((v) => v.year))].filter((y) => +y < Y).sort().reverse();
    const vat = (y) => F.vintage.find((v) => v.year === y && v.d === genCode) || {};
    const t = { generated: ttm(F.gross[genCode], endM), separated: ttm(F.separated[genCode], endM),
      retired: ttm(F.retired_compliance[genCode], endM) + ttm(F.retired_other[genCode], endM) };
    const row = (lbl, v, y) => { const rv = rvoFor(y, genCode); return `<tr><td>${lbl}</td><td>${cell(v.generated)}</td><td>${cell(v.separated)}</td><td>${cell(v.retired)}</td><td>${v.separated != null && v.retired != null ? cell(v.separated - v.retired) : "–"}</td><td>${v.generated != null && v.separated != null ? cell(v.generated - v.separated) : "–"}</td><td>${rv ? cell(rv) : "–"}</td><td>${rv && v.generated ? fmt(v.generated / rv * 100, 0) + "%" : "–"}</td></tr>`; };
    $("#rinVintage").innerHTML = `<thead><tr><th>${genCode}</th><th>Generated</th><th>Separated</th><th>Retired</th><th>Separated, not yet retired</th><th>Generated, not yet separated</th><th>Finalized RVO (${rvoLbl(genCode)})</th><th>Generated ÷ RVO</th></tr></thead><tbody>${row(ttmLbl, t, Y)}${yrs.map((y) => row(y, vat(y), y)).join("")}</tbody>`;
    if (R) {
      const cs = ["D3", "D4", "D5", "D6"];
      const vint = [...new Set(R.available.map((a) => a.vintage))].sort().slice(-3).reverse();
      const at = (v, d) => R.available.find((a) => String(a.vintage) === String(v) && a.d === d);
      $("#rinAvail").innerHTML = `<thead><tr><th>Vintage</th>${cs.map((d) => `<th>${d} generated</th><th>${d} available</th>`).join("")}<th>Finalized RVO D3</th><th>Finalized RVO D4+D5</th><th>Finalized RVO D6</th></tr></thead><tbody>${vint.map((v) => {
        const isNow = +v === Y;
        return `<tr><td>${isNow ? ttmLbl : v}</td>${cs.map((d) => { const a = at(v, d); const g = isNow ? ttm(F.gross[d], endM) : a?.generated; return `<td>${g != null ? fmt(g / 1e6, 0) : "–"}</td><td>${a ? fmt(a.available / 1e6, 0) : "–"}</td>`; }).join("")}${["D3", "D4+D5", "D6"].map((d) => `<td>${rvoFor(v, d) ? fmt(rvoFor(v, d) / 1e6, 0) : "–"}</td>`).join("")}</tr>`;
      }).join("")}</tbody>`;
    }
    const s = new Date(Date.UTC(Y - 1, +endM.slice(5, 7), 1)).toISOString().slice(0, 7);
    $("#rinTableNote").innerHTML = `${ttmLbl} = trailing 12 production/transaction months ${mon(s + "-01")} – ${mon(endM)} from EPA's monthly files (generation, separations and compliance + other retirements); earlier years are RIN-year (vintage) totals. Available RINs are the current EMTS balance for each vintage. Finalized RVO = EPA's projected volume obligation in RINs: D3 = cellulosic, D4+D5 = advanced − cellulosic, D6 = total renewable − advanced. Latest month is still being reported. <a href="https://www.epa.gov/fuels-registration-reporting-and-compliance-help/spreadsheet-rin-generation-and-renewable-fuel" target="_blank" rel="noopener">EPA source</a>`;
  }

  /* ---------- clean fuel programs ---------- */
  let progSel = "California LCFS";
  function programs() {
    const list = [];
    if (D.lcfs || D.lcfs_quarterly) list.push({ name: "California LCFS", units: "$/t", price: D.lcfs?.price, quarterly: D.lcfs_quarterly?.sections, quarterly_source: D.lcfs_quarterly?.source });
    (D.programs?.programs || []).forEach((p) => list.push(p));
    return list;
  }
  const pick = (sec, ...names) => { if (!sec) return null; for (const n of names) if (sec[n]) return sec[n]; return null; };
  function addSeries(a, b) { if (!b) return a; const m = new Map(b); return a.map(([d, v]) => [d, v + (m.get(d) || 0)]); }
  // Total credits, deficits and bank per quarter (or per year for BC).
  function balance(p) {
    if (p.name.startsWith("Canada") && D.cfr) {
      const { credits, deficits, bank } = D.cfr.balance;
      return { credits, deficits, bank, est: true, per: 1 };
    }
    const Q = p.quarterly;
    if (Q && Q["Deficits"]) {
      let credits = pick(Q["Project Type"], "Total Credits");
      if (!credits) { credits = pick(Q["Credits"], "Total"); if (credits && Q["Electricity Credits"]) credits = addSeries(credits, pick(Q["Electricity Credits"], "Total")); }
      const deficits = (pick(Q["Deficits"], "Total Deficits", "Total") || []).map(([d, v]) => [d, Math.abs(v)]);
      if (!credits || !deficits.length) return null;
      let bank = pick(Q["Project Type"], "Cumulative Bank"), est = false;
      if (!bank) { const dm = new Map(deficits); let run = 0; bank = credits.filter(([d]) => dm.has(d)).map(([d, v]) => [d, (run += v - dm.get(d))]); est = true; }
      return { credits, deficits, bank, est, per: 1 };
    }
    const A = p.annual && p.annual["Credit market (t CO2e)"];
    if (A && A["Surplus credits (debits)"]) {
      let run = 0; const bank = A["Surplus credits (debits)"].map(([d, v]) => [d, (run += v)]);
      const deficits = (A["Debits from fuel supply"] || []).map(([d, v]) => [d, Math.abs(v) / 4]);
      return { credits: null, deficits, bank, est: true, per: 4, annual: true };
    }
    return null;
  }
  // Bank / deficit ratio, Carbon Acumen definition: credit bank ÷ the same
  // quarter's deficit generation (BC: ÷ a quarter of the year's debits).
  function bankRatio(p) {
    const b = balance(p); if (!b) return null;
    const dm = new Map(b.deficits);
    const ratio = b.bank.filter(([d]) => dm.get(d) > 0).map(([d, v]) => [d, +(v / dm.get(d)).toFixed(2)]);
    return { ...b, ratio };
  }
  const progPrice = (p) => (p.weekly_price?.length ? p.weekly_price : p.price) || [];
  // Monthly volume-weighted price: from trades when published, else weekly price x volume, else the monthly series.
  function monthlyPrice(p) {
    const m = new Map(), add = (d, pr, v) => { const k = d.slice(0, 7); const a = m.get(k) || [0, 0]; a[0] += pr * v; a[1] += v; m.set(k, a); };
    const end = (k) => new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7), 0)).toISOString().slice(0, 10);
    if (p.weekly_price?.length && p.weekly_volume?.length) {
      const vm = new Map(p.weekly_volume); p.weekly_price.forEach(([d, pr]) => { const v = vm.get(d); if (v) add(d, pr, v); });
    } else if (p.name === "California LCFS" && D.lcfs?.price && D.lcfs?.volume) {
      const vm = new Map(D.lcfs.volume); D.lcfs.price.forEach(([d, pr]) => { const v = vm.get(d); if (v) add(d, pr, v); });
    }
    if (m.size) return [...m.entries()].sort().map(([k, [pv, v]]) => [end(k), +(pv / v).toFixed(2)]);
    return p.price || [];
  }
  /* ---------- program reports (layout of the Carbon Acumen quarterly updates) ---------- */
  const K = (v) => v / 1000;                               // t CO2e -> 1,000 MT
  const qLabel = (d) => `Q${Math.floor((+d.slice(5, 7) - 1) / 3) + 1}-${d.slice(0, 4)}`;
  const fmtKMT = (v) => v == null ? "–" : `${fmt(K(v), 0)}k MT`;
  const fmtMMT = (v) => v == null ? "–" : Math.abs(v) >= 1e6 ? `${fmt(v / 1e6, 2)} million MT` : fmtKMT(v);
  const chgWord = (a, b) => a > b ? "up" : a < b ? "down" : "flat";
  const neutral = () => css("--neutral") || "#a3a3a3";
  const numFmt = (dp = 0) => ({ type: "custom", minMove: dp ? 0.01 : 1, formatter: (v) => fmt(v, dp) });
  // Sum the rows of a section whose name matches `inc` (and not `exc`), by date.
  function sumRows(sec, inc, exc) {
    const m = new Map();
    Object.entries(sec || {}).forEach(([k, v]) => {
      if (/^total|cumulative/i.test(k) || !inc.test(k) || (exc && exc.test(k))) return;
      v.forEach(([d, x]) => m.set(d, (m.get(d) || 0) + (x || 0)));
    });
    return [...m.entries()].sort();
  }
  function groupRows(sec, groups) {           // groups: [[name, regex|null(rest)], ...]; first match wins
    const out = groups.map(([n]) => ({ name: n, m: new Map() }));
    Object.entries(sec || {}).forEach(([k, v]) => {
      if (/^total|cumulative|buffer|administrativ/i.test(k)) return;
      let i = groups.findIndex(([, re]) => re && re.test(k)); if (i < 0) i = groups.findIndex(([, re]) => !re); if (i < 0) return;
      v.forEach(([d, x]) => out[i].m.set(d, (out[i].m.get(d) || 0) + (x || 0)));
    });
    return out.map((g) => ({ name: g.name, data: [...g.m.entries()].sort() })).filter((g) => g.data.some(([, x]) => x));
  }
  const fromYear = (arr, y) => (arr || []).filter(([d]) => d >= `${y}-01-01`);
  function legendStatic(elm, items, dp = 0) {
    elm.innerHTML = items.map(({ name, color, v }) => `<span class="item"><span class="sw" style="background:${color}"></span>${name} <span class="v">${v == null ? "" : fmt(v, dp)}</span></span>`).join("");
  }
  // Stacked bars: cumulative histograms drawn largest-first so each segment shows.
  function stackedBars(box, groups, colors, scale = K, dp = 0) {
    const c = makeChart($(".chart", box), { rightPriceScale: { borderVisible: false } });
    const dates = [...new Set(groups.flatMap((g) => g.data.map(([d]) => d)))].sort();
    const maps = groups.map((g) => new Map(g.data));
    const cum = dates.map(() => 0);
    const layers = groups.map((g, gi) => dates.map((d, i) => (cum[i] += scale(Math.max(0, maps[gi].get(d) || 0)))));
    for (let gi = groups.length - 1; gi >= 0; gi--) {
      addBars(c, dates.map((d, i) => ({ time: d, value: layers[gi][i] })), colors[gi], { priceFormat: numFmt(dp), lastValueVisible: false });
    }
    fit(c);
    const legend = $(".legend", box);
    const draw = (t) => legendStatic(legend, groups.map((g, gi) => ({ name: g.name, color: colors[gi], v: scale(maps[gi].get(t ?? dates.at(-1)) || 0) })), dp);
    draw(); c.subscribeCrosshairMove((p) => draw(p.time));
  }
  function linesChart(box, items, dp = 0, opts = {}) {
    const c = makeChart($(".chart", box), opts); const leg = [];
    items.forEach(({ name, data, color, extra }) => { if (!data.length) return; const d = toLine(data); leg.push({ name, color, s: addLine(c, d, color, { priceFormat: numFmt(dp), ...extra }), data: d }); });
    fit(c); liveLegend(c, $(".legend", box), leg, dp);
    return c;
  }
  // Bars on the left axis, a line on the right axis (the reports' "x vs y" charts).
  function comboChart(box, bars, line, bdp = 0, ldp = 0) {
    const c = makeChart($(".chart", box), { leftPriceScale: { visible: true, borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.08 } } });
    const bd = bars.data.map(([t, v]) => ({ time: t, value: v, color: bars.negColor && v < 0 ? bars.negColor : bars.color }));
    const bs = addBars(c, bd, bars.color, { priceScaleId: "left", priceFormat: numFmt(bdp) });
    const ld = toLine(line.data);
    const ls = addLine(c, ld, line.color, { priceFormat: numFmt(ldp), ...(line.extra || {}) });
    fit(c);
    liveLegend(c, $(".legend", box), [{ name: bars.name + " (left)", color: bars.color, s: bs, data: bd }, { name: line.name + " (right)", color: line.color, s: ls, data: ld }], Math.max(bdp, ldp));
  }
  // Quarterly seasonality: one line per year across Q1..Q4.
  function seasonChart(box, data, years, dp = 0) {
    const qx = ["2001-02-15", "2001-05-15", "2001-08-15", "2001-11-15"];
    const ql = { "02": "Q1", "05": "Q2", "08": "Q3", "11": "Q4" };
    const tf = (t) => { const m = typeof t === "string" ? t.slice(5, 7) : String(t.month).padStart(2, "0"); return ql[m] || ""; };
    const c = makeChart($(".chart", box), { timeScale: { borderVisible: false, fixLeftEdge: true, fixRightEdge: true, tickMarkFormatter: tf }, localization: { timeFormatter: tf } });
    const leg = [];
    years.forEach((y, i) => {
      const pts = data.filter(([d]) => d.startsWith(String(y))).map(([d, v]) => ({ time: qx[Math.floor((+d.slice(5, 7) - 1) / 3)], value: v }));
      if (!pts.length) return;
      const last = i === years.length - 1;
      const color = last ? series(2) : i === years.length - 2 ? series(3) : neutral();
      leg.push({ name: String(y), color, s: addLine(c, pts, color, { lineWidth: last ? 3 : 2, priceFormat: numFmt(dp) }), data: pts });
    });
    fit(c); liveLegend(c, $(".legend", box), leg, dp);
  }
  function section(body, title, text, charts) {
    const notes = (String(text || "").match(/<i>[\s\S]*?<\/i>/g) || []).map((x) => x.slice(3, -4)).join(" ");
    const sec = el("section", { className: "rsec" }, `<h3>${title}</h3>${notes ? `<p class="muted small">${notes}</p>` : ""}<div class="rcharts"></div>`);
    body.appendChild(sec);
    const grid = $(".rcharts", sec);
    return charts.map((ct) => { const b = el("div", { className: "rchart" }, `<div class="rtitle">${ct}</div><div class="chart"></div><div class="legend"></div>`); grid.appendChild(b); return b; });
  }
  // Quarterly average price (simple mean of the weekly/monthly prices in the quarter).
  function quarterlyPrice(arr, annual) {
    const m = new Map();
    (arr || []).forEach(([d, v]) => {
      const y = +d.slice(0, 4), q = Math.floor((+d.slice(5, 7) - 1) / 3);
      const end = annual ? `${y}-12-31` : new Date(Date.UTC(y, q * 3 + 3, 0)).toISOString().slice(0, 10);
      const a = m.get(end) || [0, 0]; a[0] += v; a[1] += 1; m.set(end, a);
    });
    return [...m.entries()].sort().map(([d, [s, n]]) => [d, +(s / n).toFixed(2)]);
  }
  const CREDIT_GROUPS = [["Renewable diesel", /renewable diesel/i], ["Electricity", /electric|resid.*ev|ev .*credit/i], ["RNG", /bio-?cng|bio-?lng|biomethane|rng/i],
    ["Biodiesel", /biodiesel|^b\d+ diesel/i], ["Ethanol", /ethanol|^e\d+/i], ["Other", null]];
  const DEFICIT_GROUPS = [["Gasoline", /carbob|gasoline|^e\d+|ethanol/i], ["Diesel", /diesel/i], ["Other", null]];
  const groupColors = (gs) => gs.map((g) => ({ "Renewable diesel": series(1), Electricity: series(3), RNG: series(8), Biodiesel: series(6), Ethanol: series(4),
    Gasoline: series(2), Diesel: series(1), Other: neutral(), "Fossil CNG/LNG": neutral(), "RNG (Bio-CNG/LNG)": series(8), RD: series(1), "Petroleum diesel": neutral(),
    SAF: series(3), Naphtha: series(5), Propane: series(4), Hydrogen: series(6), Projects: series(7) }[g.name] || neutral()));

  function renderReport(p, body) {
    const Q = p.quarterly, bal = balance(p), r = bankRatio(p);
    if (!bal) return false;
    if (bal.annual) return renderAnnualReport(p, body, bal, r);
    const short = p.name.replace(/ (LCFS|CFP|CFS)$/, "");
    const start = Math.max(+bal.deficits[0][0].slice(0, 4), 2019);
    const lastD = bal.deficits.at(-1)[0];
    const at = (arr, d) => (arr || []).find(([x]) => x === d)?.[1];
    const prevD = bal.deficits.at(-2)?.[0], yoyD = bal.deficits.at(-5)?.[0];
    const net = bal.credits.filter(([d]) => at(bal.deficits, d) != null).map(([d, v]) => [d, v - at(bal.deficits, d)]);
    const cr = at(bal.credits, lastD), de = at(bal.deficits, lastD), nt = at(net, lastD), bk = at(bal.bank, lastD), rt = at(r.ratio, lastD);

    // 1. Net credit generation
    let [a, b] = section(body, "Net Credit Generation",
      `${qLabel(lastD)} net credit generation was <b>${nt >= 0 ? "+" : "−"}${fmtKMT(Math.abs(nt))}</b> (${nt >= 0 ? "added to" : "drawn from"} the bank), vs ${fmtKMT(at(net, prevD))} in ${prevD ? qLabel(prevD) : "the prior quarter"} and ${fmtKMT(at(net, yoyD))} a year earlier. Credits totaled ${fmtKMT(cr)} and deficits ${fmtKMT(de)}, bringing the credit bank to <b>${fmtMMT(bk)}</b>${bal.est ? " (estimated as cumulative credits − deficits since the program began)" : ""}.`,
      [`${short} Quarterly Net Credit Generation vs Credit Bank`, `${short} Credits vs Deficits (1,000 MT)`]);
    comboChart(a, { name: "Net credit generation (1,000 MT)", data: fromYear(net, start).map(([d, v]) => [d, K(v)]), color: neutral(), negColor: series(2) },
      { name: "Credit bank (1,000 MT)", data: fromYear(bal.bank, start).map(([d, v]) => [d, K(v)]), color: series(3) });
    linesChart(b, [{ name: "Credits", data: fromYear(bal.credits, start).map(([d, v]) => [d, K(v)]), color: series(6) }, { name: "Deficits", data: fromYear(bal.deficits, start).map(([d, v]) => [d, K(v)]), color: series(2) }]);

    // 2. Credit bank vs price
    const qp = quarterlyPrice(p.price);
    const pNow = at(qp, lastD);
    [a, b] = section(body, "Credit Bank vs Price",
      `The bank/deficit ratio was <b>${fmt(rt, 2)} quarters</b> of deficits in the credit bank in ${qLabel(lastD)}, ${chgWord(rt, at(r.ratio, prevD))} from ${fmt(at(r.ratio, prevD), 2)} the quarter before and ${fmt(at(r.ratio, yoyD), 2)} a year earlier.${pNow != null ? ` The quarterly average credit price was $${fmt(pNow, 0)}/MT; the latest price is $${fmt(last(progPrice(p))?.[1], 0)}/MT (${last(progPrice(p))?.[0]}).` : ""} <i>Ratio = credit bank ÷ that quarter's deficit generation.</i>`,
      [`${short} Quarterly Bank/Deficit Ratio vs Price`, `${short} Credit Price (${p.units ? p.units.split(" ")[0] : "$/MT"})`]);
    comboChart(a, { name: "Bank/deficits (quarters)", data: fromYear(r.ratio, start), color: neutral() }, { name: "Avg credit price", data: fromYear(qp, start), color: series(6) }, 2, 0);
    linesChart(b, [{ name: "Credit price", data: fromYear(progPrice(p), start), color: series(6) }], 2);

    // 3. Credit generation by source
    const csrc = { ...(Q["Credits"] || {}) };
    Object.entries(Q["Electricity Credits"] || {}).forEach(([k, v]) => { if (!/^total/i.test(k)) csrc["Electricity: " + k] = v; });
    Object.entries(Q["Project Type"] || {}).forEach(([k, v]) => { if (!/total|cumulative|administrat/i.test(k)) csrc["Project: " + k] = v; });
    const cg = groupRows(csrc, CREDIT_GROUPS.map(([n, re]) => [n, re]).map(([n, re]) => [n, re && new RegExp(re.source.replace(/^/, ""), "i")])).map((g) => ({ ...g, data: fromYear(g.data, start) }));
    const cgl = (n) => at(cg.find((g) => g.name === n)?.data, lastD), cgp = (n) => at(cg.find((g) => g.name === n)?.data, prevD);
    const top = cg.map((g) => [g.name, at(g.data, lastD) || 0]).sort((x, y) => y[1] - x[1]);
    [a, b] = section(body, "Credit Generation by Source",
      `Credit generation was ${fmtKMT(cr)} in ${qLabel(lastD)}, ${chgWord(cr, at(bal.credits, prevD))} ${fmtKMT(Math.abs(cr - (at(bal.credits, prevD) || 0)))} QoQ and ${chgWord(cr, at(bal.credits, yoyD))} ${fmtKMT(Math.abs(cr - (at(bal.credits, yoyD) || 0)))} YoY. The largest sources were ${top.slice(0, 3).map(([n, v]) => `${n} (${fmtKMT(v)}, ${v >= (cgp(n) || 0) ? "+" : "−"}${fmt(K(Math.abs(v - (cgp(n) || 0))), 0)}k QoQ)`).join(", ")}.`,
      [`${short} Quarterly Credit Generation (1,000 MT, stacked)`, `${short} Quarterly Credit Generation (1,000 MT, unstacked)`]);
    stackedBars(a, cg, groupColors(cg));
    linesChart(b, cg.map((g, i) => ({ name: g.name, data: g.data.map(([d, v]) => [d, K(v)]), color: groupColors(cg)[i] })));

    // 4. Deficit generation by source
    const dg = groupRows(Q["Deficits"], DEFICIT_GROUPS).map((g) => ({ ...g, data: fromYear(g.data, start) }));
    const gl = at(dg.find((g) => g.name === "Gasoline")?.data, lastD), dl = at(dg.find((g) => g.name === "Diesel")?.data, lastD);
    [a, b] = section(body, "Deficit Generation by Source",
      `Deficit generation was ${fmtKMT(de)} in ${qLabel(lastD)}, ${chgWord(de, at(bal.deficits, prevD))} ${fmt(Math.abs((de / (at(bal.deficits, prevD) || de) - 1) * 100), 1)}% QoQ and ${chgWord(de, at(bal.deficits, yoyD))} ${fmt(Math.abs((de / (at(bal.deficits, yoyD) || de) - 1) * 100), 1)}% YoY. Gasoline generated ${fmtKMT(gl)} (${fmt(gl / de * 100, 0)}% of deficits) and diesel ${fmtKMT(dl)}.`,
      [`${short} Quarterly Deficit Generation (1,000 MT, stacked)`, `${short} Quarterly Deficit Generation (1,000 MT, unstacked)`]);
    stackedBars(a, dg, groupColors(dg));
    linesChart(b, dg.map((g, i) => ({ name: g.name, data: g.data.map(([d, v]) => [d, K(v)]), color: groupColors(dg)[i] })));

    // 5. Diesel pool: biomass-based diesel blend + seasonality
    const V = Q["Total Volume by Fuel Type"] || Q["Total Volume"];
    if (V) {
      const rd = fromYear(sumRows(V, /renewable diesel/i), start), bio = fromYear(sumRows(V, /^biodiesel/i), start), dsl = fromYear(sumRows(V, /^diesel$/i), start);
      const vm = (arr) => new Map(arr);
      const [mr, mb, md] = [vm(rd), vm(bio), vm(dsl)];
      const ds = dsl.map(([d]) => d).filter((d) => mr.has(d));
      const tot = ds.map((d) => [d, (md.get(d) || 0) + (mr.get(d) || 0) + (mb.get(d) || 0)]);
      const bbd = ds.map((d, i) => [d, +(((mr.get(d) || 0) + (mb.get(d) || 0)) / tot[i][1] * 100).toFixed(1)]);
      const rdb = ds.map((d, i) => [d, +((mr.get(d) || 0) / tot[i][1] * 100).toFixed(1)]);
      const T = at(tot, lastD);
      [a, b] = section(body, "Biomass-Based Diesel Blend",
        `The diesel pool (petroleum diesel, renewable diesel and biodiesel) was ${fmt((T || 0) / 1e6, 0)} million gallons in ${qLabel(lastD)}, with a biomass-based diesel blend of <b>${fmt(at(bbd, lastD), 0)}%</b> (renewable diesel ${fmt(at(rdb, lastD), 0)}%, ${fmt((mr.get(lastD) || 0) / 1e6, 0)} million gallons). A year earlier the BBD blend was ${fmt(at(bbd, yoyD), 0)}%.`,
        [`${short} Quarterly Diesel Market (million gallons)`, `${short} Quarterly Biomass-Based Diesel Blend (% of diesel pool)`]);
      const M6 = (v) => v / 1e6;
      const dgroups = [{ name: "RD", data: rd }, { name: "Biodiesel", data: bio }, { name: "Petroleum diesel", data: dsl }];
      stackedBars(a, dgroups, groupColors(dgroups), M6, 0);
      linesChart(b, [{ name: "BBD blend", data: bbd, color: series(6) }, { name: "RD blend", data: rdb, color: series(1) }], 1);
      const yrs = [...new Set(tot.map(([d]) => +d.slice(0, 4)))].slice(-7);
      [a] = section(body, "Diesel Seasonality", "", [`${short} Total Diesel Volume (million gallons; diesel, renewable diesel, biodiesel)`]);
      seasonChart(a, tot.map(([d, v]) => [d, M6(v)]), yrs, 0);
    }

    // 6. EV credit generation by source
    const esrc = Q["Electricity Credits"] || Object.fromEntries(Object.entries(Q["Credits"] || {}).filter(([k]) => /electric|resid.*ev/i.test(k)));
    const eg = groupRows(esrc, [["HDV", /hdv/i], ["Residential", /(?<!non-?)resid/i], ["LDV/MDV (non-residential)", /on-?road|non-?resid|fast charg|infrastructure/i], ["Fixed guideway", /fixed guide/i], ["eForklifts", /forklift/i], ["Other offroad", /off-?road|eogv|eche|etru|egse/i], ["Other", null]]).map((g) => ({ ...g, data: fromYear(g.data, start) }));
    if (eg.length) {
      const ecol = eg.map((g, i) => [series(3), series(5), series(1), series(6), series(8), series(4), neutral()][["Residential", "LDV/MDV (non-residential)", "HDV", "Fixed guideway", "eForklifts", "Other offroad", "Other"].indexOf(g.name)] || neutral());
      const et = eg.reduce((s2, g) => s2 + (at(g.data, lastD) || 0), 0), ep = eg.reduce((s2, g) => s2 + (at(g.data, prevD) || 0), 0);
      [a, b] = section(body, "EV Credit Generation by Source", `Electricity generated ${fmtKMT(et)} of credits in ${qLabel(lastD)}, ${chgWord(et, ep)} from ${fmtKMT(ep)} the quarter before.`,
        [`${short} Quarterly Electricity Credit Generation (1,000 MT, stacked)`, `${short} Quarterly Electricity Credit Generation (1,000 MT, unstacked)`]);
      stackedBars(a, eg, ecol);
      linesChart(b, eg.map((g, i) => ({ name: g.name, data: g.data.map(([d, v]) => [d, K(v)]), color: ecol[i] })));
    }

    // 7. CNG/LNG and other credit-generating fuels
    const ng = groupRows(Q["Credits"], [["RNG (Bio-CNG/LNG)", /bio-?cng|bio-?lng|biomethane/i], ["Fossil CNG/LNG", /fossil (cng|lng)/i]]).filter((g) => g.name).map((g) => ({ ...g, data: fromYear(g.data, start) }));
    const ngv = V ? groupRows(V, [["RNG (Bio-CNG/LNG)", /bio-?cng|bio-?lng/i], ["Fossil CNG/LNG", /fossil (cng|lng)/i]]).map((g) => ({ ...g, data: fromYear(g.data, start) })) : [];
    if (ng.length) {
      [a, b] = section(body, "CNG/LNG Credit Generation & Volumes", "", [`${short} CNG/LNG Credit Generation (1,000 MT)`, `${short} CNG/LNG Volume by Source (millions, as reported)`]);
      stackedBars(a, ng, groupColors(ng));
      if (ngv.length) stackedBars(b, ngv, groupColors(ngv), (v) => v / 1e6, 1); else b.remove();
    }
    const og = groupRows(Q["Credits"], [["SAF", /jet/i], ["Naphtha", /naphtha/i], ["Propane", /propane|petroleum gas/i], ["Hydrogen", /hydrogen/i]]).filter((g) => ["SAF", "Naphtha", "Propane", "Hydrogen"].includes(g.name)).map((g) => ({ ...g, data: fromYear(g.data, start) }));
    const pg = groupRows(Q["Project Type"], [["Projects", null]]).map((g) => ({ ...g, data: fromYear(g.data, start) }));
    const prj = Object.entries(Q["Project Type"] || {}).filter(([k, v]) => !/total|cumulative|administrat/i.test(k) && v.some(([, x]) => x)).map(([k, v]) => ({ name: k.replace(/ Credits?$/, ""), data: fromYear(v, start) }));
    if (og.length || prj.length) {
      const titles = [og.length && `${short} Other Credit Generation (1,000 MT: SAF, naphtha, propane, hydrogen)`, prj.length && `${short} Project Credit Generation (1,000 MT)`].filter(Boolean);
      const boxes = section(body, "Other Credit Generating Fuels & Projects", "", titles);
      let i = 0;
      if (og.length) stackedBars(boxes[i++], og, groupColors(og));
      if (prj.length) stackedBars(boxes[i], prj, prj.map((_, j) => series(j + 1)));
    }

    // 8. Carbon intensity by fuel
    const ci = {};
    Object.entries(Q).filter(([k]) => /\bci\b/i.test(k)).forEach(([, sec]) => Object.entries(sec).forEach(([k, v]) => { ci[k] = v; }));
    const cik = Object.keys(ci).filter((k) => ci[k].length && /ethanol|biodiesel|renewable diesel|bio-?cng|electric/i.test(k));
    if (cik.length) {
      [a] = section(body, "Carbon Intensity by Fuel", "", [`${short} Average Fuel Carbon Intensity (gCO2e/MJ)`]);
      const cc = { Ethanol: series(4), Biodiesel: series(6), "Renewable Diesel": series(1), Electricity: series(3) };
      linesChart(a, cik.map((k, i) => ({ name: k, data: fromYear(ci[k], start), color: cc[k] || [series(8), series(5), series(7)][i % 3] })), 0);
    }
    if (p.quarterly_source) body.appendChild(el("p", { className: "muted small" }, `Source: <a href="${p.quarterly_source}" target="_blank" rel="noopener">${p.quarterly_source.split("/").pop()}</a>${p.source && p.source !== p.quarterly_source ? ` · <a href="${p.source}" target="_blank" rel="noopener">prices</a>` : ""}`));
    return true;
  }

  function renderAnnualReport(p, body, bal, r) {
    const A = p.annual["Credit market (t CO2e)"];
    const credits = addSeries(A["Credits from fuel supply"] || [], A["Credits from initiative agreements"]);
    const debits = (A["Debits from fuel supply"] || []).map(([d, v]) => [d, Math.abs(v)]);
    const net = A["Surplus credits (debits)"] || [];
    const yr = (d) => d.slice(0, 4), lastD = net.at(-1)[0], at = (arr, d) => (arr || []).find(([x]) => x === d)?.[1];
    let [a, b] = section(body, "Net Credit Generation & Bank",
      `${yr(lastD)} net credit generation was <b>${at(net, lastD) >= 0 ? "+" : "−"}${fmtKMT(Math.abs(at(net, lastD)))}</b>, bringing the bank to ${fmtMMT(at(bal.bank, lastD))}. Credits (incl. initiative agreements) were ${fmtMMT(at(credits, lastD))} and debits ${fmtMMT(at(debits, lastD))}.`,
      [`BC LCFS Credits, Deficits, Bank (1,000 MT)`, `BC LCFS Annual Net Credit Generation vs Bank (1,000 MT)`]);
    linesChart(a, [{ name: "Credits", data: credits.map(([d, v]) => [d, K(v)]), color: series(6) }, { name: "Deficits", data: debits.map(([d, v]) => [d, K(v)]), color: series(2) }, { name: "Bank", data: bal.bank.map(([d, v]) => [d, K(v)]), color: series(3) }]);
    comboChart(b, { name: "Net credits", data: net.map(([d, v]) => [d, K(v)]), color: neutral(), negColor: series(2) }, { name: "Credit bank", data: bal.bank.map(([d, v]) => [d, K(v)]), color: series(3) });
    const ap = quarterlyPrice(p.price, true);
    [a] = section(body, "Credit Bank vs Price",
      `At the end of ${yr(lastD)} the bank held <b>${fmt(at(r.ratio, lastD), 1)} quarters</b> of deficits (bank ÷ a quarter of the year's debits). The ${yr(lastD)} average credit price was C$${fmt(at(ap, lastD), 0)}/MT.`,
      [`BC LCFS Bank/Deficit Ratio vs Price (quarters; C$/MT)`]);
    comboChart(a, { name: "Bank to deficits (quarters)", data: r.ratio, color: neutral() }, { name: "Avg price (C$/MT)", data: ap, color: series(6) }, 1, 0);
    const F = p.annual["Net credits (debits) by fuel (t CO2e)"];
    if (F) {
      const pos = Object.entries(F).filter(([, v]) => v.some(([, x]) => x > 0));
      const grp = [["Renewable diesel", /hdrd|renewable diesel/i], ["Electricity", /electric/i], ["RNG", /rng|renewable natural|biomethane/i], ["Biodiesel", /biodiesel/i], ["Ethanol", /ethanol/i], ["Other", null]];
      const cg = groupRows(Object.fromEntries(pos.map(([k, v]) => [k, v.map(([d, x]) => [d, Math.max(0, x)])])), grp);
      const dg = groupRows(Object.fromEntries(Object.entries(F).filter(([k]) => /^(diesel|gasoline|jet) \(/i.test(k)).map(([k, v]) => [k, v.map(([d, x]) => [d, Math.max(0, -x)])])), DEFICIT_GROUPS);
      const boxes = section(body, "Credit & Deficit Generation by Source", "", [`BC LCFS Credit Generation by Fuel (1,000 MT, fuel supply)`, `BC LCFS Deficit Generation (1,000 MT)`]);
      stackedBars(boxes[0], cg, groupColors(cg)); stackedBars(boxes[1], dg, groupColors(dg));
    }
    if (p.annual_source) body.appendChild(el("p", { className: "muted small" }, `Source: <a href="${p.annual_source}" target="_blank" rel="noopener">BC Information Bulletin RLCF-007</a> · prices: BC credit market data`));
    return true;
  }

  /* ---------- California natural gas by feedstock (CARB "FeedStock" tab) ---------- */
  const CA_RNG = "California RNG";
  const NG_GROUPS = () => [["negative_ci", "−CI RNG (dairy and swine manure)", series(6)], ["other_rng", "Other RNG", series(8)], ["fossil", "Fossil NG", neutral()]];
  const shareOf = (groups) => { const t = new Map(sumMaps(groups.map((g) => g.data))); return groups.map((g) => ({ name: g.name, data: g.data.filter(([d]) => t.get(d)).map(([d, v]) => [d, v / t.get(d) * 100]) })); };
  function renderRng(body) {
    const N = D.lcfs_quarterly?.natural_gas;
    if (!N) return noData(body, "California RNG", "It fills in on the next full run.");
    const G = NG_GROUPS(), colors = G.map(([, , c]) => c), M6 = (v) => v / 1e6, one = (v) => v;
    const get = (k) => G.map(([g, n]) => ({ name: n, data: fromYear(N[k][g], 2019) }));
    const cr = get("credits"), vol = get("volume");
    const [a, b, c, d, e] = section(body, "RNG Credit Generation & Volume", "", ["California Natural Gas Credit Generation (1,000 MT)", "California Natural Gas Volume (million dge)",
      "Share of Natural Gas Credits (%)", "Share of Natural Gas Volume (%)", "Credits per 1,000 dge (MT)"]);
    stackedBars(a, cr, colors); stackedBars(b, vol, colors, M6, 1);
    stackedBars(c, shareOf(cr), colors, one, 1); stackedBars(d, shareOf(vol), colors, one, 1);
    const per = cr.map((g, i) => { const m = new Map(vol[i].data); return { name: g.name, color: colors[i], data: g.data.filter(([x]) => m.get(x) > 0).map(([x, v]) => [x, v / m.get(x) * 1000]) }; });
    linesChart(e, per, 1);
    const end = cr[0].data.at(-1)[0], ds = cr[0].data.map(([x]) => x), prev = ds.at(-2), ago = ds.at(-5);
    const tbl = (title, groups, f, dp) => {
      const tot = { name: "Total", data: sumMaps(groups.map((g) => g.data)) }, T = f(valAt(tot.data, end));
      return `<thead><tr><th>${title}</th><th>${qLabel(end)}</th><th>${qLabel(prev)}</th><th>${qLabel(ago)}</th><th>YoY</th><th>Share</th></tr></thead><tbody>${[...groups, tot].map((g) => {
        const [v, p, y] = [end, prev, ago].map((x) => valAt(g.data, x)), ch = pctChg(v, y);
        return `<tr><td>${g.name}</td><td>${fmt(f(v), dp)}</td><td>${fmt(f(p), dp)}</td><td>${fmt(f(y), dp)}</td><td>${ch == null ? "–" : signed(ch, 0) + "%"}</td><td>${fmt(f(v) / T * 100, 1)}%</td></tr>`; }).join("")}</tbody>`;
    };
    [["Credits (1,000 MT)", cr, K, 1], ["Volume (million dge)", vol, M6, 1]].forEach((x) => { const w = el("div", { className: "table-wrap rtable" }, `<table class="data">${tbl(...x)}</table>`); body.appendChild(w); });
    body.appendChild(el("p", { className: "muted small" }, `Natural gas used as vehicle fuel (CNG and LNG), from the FeedStock tab of CARB's quarterly summary. −CI RNG is the dairy and swine manure pathway. Other RNG is landfill gas, wastewater and food waste. Credits are gross: fossil gas now earns almost none and generated ${fmt(valAt(N.deficits.fossil, end), 0)} MT of deficits in ${qLabel(end)}. Quarters before 2021 come from CARB's archived feedstock tab. dge = diesel gallon equivalent. ${D.lcfs_quarterly.source.replace(/^.*\((https[^)]*)\).*$/, '<a href="$1" target="_blank" rel="noopener">CARB source</a>')}`));
  }

  /* ---------- New Mexico: first quarterly results and the state's fuel supply forecast ---------- */
  function renderNewMexico(p, body) {
    const Q = p.quarterly, F = p.forecast;
    const put = (head, rows) => body.appendChild(el("div", { className: "table-wrap rtable" }, `<table class="data"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((x) => `<td>${x}</td>`).join("")}</tr>`).join("")}</tbody></table>`));
    const h3 = (t) => body.appendChild(el("h2", {}, t));
    if (Q) {
      const C = Q.Credits, De = Q.Deficits.Total, ds = C.Total.map(([d]) => d).slice(-5), end = ds.at(-1), T = valAt(C.Total, end), bal = balance(p);
      h3(`Credits and deficits <span class="muted">reported by NMED, MT CO2e</span>`);
      put(["", ...ds.map(qLabel), `Share of ${qLabel(end)} credits`], [
        ...Object.entries(C).filter(([k]) => k !== "Total").map(([k, v]) => [k, ...ds.map((d) => fmt(valAt(v, d), 0)), valAt(v, end) == null ? "–" : fmt(valAt(v, end) / T * 100, 1) + "%"]),
        ["<b>Total credits</b>", ...ds.map((d) => fmt(valAt(C.Total, d), 0)), ""], ["Total deficits", ...ds.map((d) => fmt(valAt(De, d), 0)), ""],
        ["Net credits", ...ds.map((d) => signed(valAt(C.Total, d) - valAt(De, d), 0)), ""], ["Credit bank (est.)", ...ds.map((d) => fmt(valAt(bal.bank, d), 0)), ""]]);
      if (ds.length > 1) { const [a] = section(body, "", "", ["New Mexico Credits vs Deficits (1,000 MT)"]); linesChart(a, [["Credits", C.Total, 6], ["Deficits", De, 2]].map(([name, v, c]) => ({ name, data: v.map(([d, x]) => [d, K(x)]), color: series(c) }))); }
    }
    if (F) {
      const V = F.volumes, ys = Object.keys(F.years), first = Object.values(V)[0].data[0][0];
      const vs = (names) => names.filter(([k]) => V[k]).map(([k, n]) => ({ name: n, data: V[k].data }));
      h3(`Fuel supply forecast <span class="muted">New Mexico DOT, by quarter from ${qLabel(first)}</span>`);
      const grid = el("div", { className: "rcharts two-col" }); body.appendChild(grid);
      const mk = (t) => { const b = el("div", { className: "rchart" }, `<div class="rtitle">${t}</div><div class="chart"></div><div class="legend"></div>`); grid.appendChild(b); return b; };
      const one = (v) => v;
      stackedBars(mk("Gasoline Pool Forecast (million gallons)"), vs([["Clear Gasoline", "Gasoline"], ["Ethanol", "Ethanol"]]), [series(2), series(4)], one, 1);
      stackedBars(mk("Diesel Pool Forecast (million gallons)"), vs([["Renewable Diesel", "Renewable diesel"], ["Biodiesel", "Biodiesel"], ["Clear Diesel", "Petroleum diesel"]]), [series(1), series(6), neutral()], one, 1);
      const bl = vs([["Ethanol Blend Rate", "Ethanol in gasoline"], ["Renewable Diesel Blend Rate", "RD in diesel"], ["Biodiesel Blend Rate", "Biodiesel in diesel"]]);
      linesChart(mk("Blend Rate Forecast (%)"), bl.map((g, i) => ({ ...g, color: series([4, 1, 6][i]), extra: { lastValueVisible: false } })), 1);
      stackedBars(mk("Natural Gas Forecast (million gge)"), vs([["Renewable Natural Gas", "RNG"], ["Fossil Natural Gas", "Fossil NG"]]), [series(8), neutral()], one, 2);
      h3(`Forecast credits, deficits and bank <span class="muted">New Mexico DOT, MT CO2e</span>`);
      const partial = first.slice(5, 7) !== "03" ? first.slice(0, 4) : null;
      put(["", ...ys.map((y) => y === partial ? `${y} (${qLabel(first).slice(0, 2)}–Q4)` : y)], [
        ...Object.entries(F.net_by_fuel).map(([k, v]) => [k, ...ys.map((y) => signed(v[y], 0))]),
        ...[["Credits", "credits"], ["Deficits", "deficits"], ["<b>Net credits</b>", "net"], ["Bank at year end", "bank"]].map(([n, k]) => [n, ...ys.map((y) => fmt(F.years[y][k], 0))])]);
    }
    body.appendChild(el("p", { className: "muted small" }, `New Mexico's program has published no credit prices yet. The bank is estimated as credits minus deficits since the program's first reported quarter. NMED may revise a quarter as parties correct their reports. Sources: <a href="${p.source}" target="_blank" rel="noopener">NMED departmental reports</a>${F ? ` · <a href="${F.page}" target="_blank" rel="noopener">NMDOT fuel supply forecast</a>` : ""}`));
  }

  /* ---------- credit trades vs average (dot charts) ---------- */
  let trPer = "w", trSized = true;
  function trBucket(t) {
    const d = new Date(t);
    if (trPer === "m") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 15);
    return t + ((5 - d.getUTCDay() + 7) % 7) * 864e5;            // week ending Friday
  }
  function trVwap(tr) {
    const m = new Map();
    tr.forEach(([d, p, v]) => { const k = trBucket(Date.parse(d + "T00:00:00Z")); const a = m.get(k) || [0, 0]; a[0] += p * v; a[1] += v; m.set(k, a); });
    return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([k, [pv, v]]) => [k, pv / v, v]);
  }
  const trQ = (arr, f) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.floor(f * (s.length - 1))))]; };
  /* ---------- Canada CFR: the quarterly credit market report, without the price forecast ---------- */
  function correlation(a, b) {              // two [[date, value]] series, on the dates they share
    const m = new Map(b), xy = a.filter(([d]) => m.has(d)).map(([d, v]) => [v, m.get(d)]);
    if (xy.length < 6) return null;
    const mean = (i) => xy.reduce((t, r) => t + r[i], 0) / xy.length, mx = mean(0), my = mean(1);
    let sxy = 0, sxx = 0, syy = 0;
    xy.forEach(([x, y]) => { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; });
    return sxy / Math.sqrt(sxx * syy);
  }
  function monthlyMean(arr) {               // simple mean per calendar month, dated at month end
    const m = new Map();
    (arr || []).forEach(([d, v]) => { const k = d.slice(0, 7), a = m.get(k) || [0, 0]; a[0] += v; a[1] += 1; m.set(k, a); });
    return [...m.entries()].sort().map(([k, [t, n]]) => [new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7), 0)).toISOString().slice(0, 10), t / n]);
  }
  function renderCanada(p, body) {
    const C = D.cfr, B = C.balance, M = (v) => v / 1e6, asOf = `Estimate, ${C.estimates_as_of}.`;
    const put = (title, head, rows, note) => {
      const box = el("div", { className: "rtable" }, `${title ? `<h3>${title}</h3>` : ""}<div class="table-wrap"><table class="data"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((x) => `<td>${x}</td>`).join("")}</tr>`).join("")}</tbody></table></div>${note ? `<p class="muted small">${note}</p>` : ""}`);
      body.appendChild(box);
    };
    const line = (name, data, color, extra) => ({ name, data, color, extra: { lastValueVisible: false, ...extra } });
    const mt = (arr) => arr.map(([d, v]) => [d, M(v)]);
    const dash = { lineStyle: LWC.LineStyle.Dashed };

    // Price against the program's ceilings
    const CP = C.compliance_prices, step = (i) => p.price.filter(([d]) => CP[d.slice(0, 4)]).map(([d]) => [d, CP[d.slice(0, 4)][i]]);
    const [a1, a2] = section(body, "Credit price and trading volume", "<i>Volume-weighted average of all priced transfers each month (ECCC). The compliance fund price is what a supplier pays per credit into a registered fund; the clearance cap is the most a credit can sell for in ECCC's credit clearance mechanism. The highest trade in a month can be between related companies. Unpriced transfers are credits moved without a reported price.</i>",
      ["Monthly Average vs Fund Price and Clearance Cap (C$/t)", "Credits Transferred per Month (1,000 t)"]);
    linesChart(a1, [line("Average", p.price, series(2)), line("Highest trade", (p.price_range || []).map(([d, , hi]) => [d, hi]), neutral(), { lineWidth: 1 }), line("Fund price", step(0), series(1), dash), line("Clearance cap", step(1), series(4), dash)], 0);
    stackedBars(a2, [{ name: "Priced", data: p.volume || [] }, { name: "Unpriced", data: p.unpriced_volume || [] }], [series(1), series(4)]);

    // Credits created and supply
    const cc = Object.entries(C.created).map(([name, data]) => ({ name, data }));
    const [b1, b2] = section(body, "Credit creation", `<i>First chart: credits reported by ECCC in its quarterly reports (Table 3). It adds new quarters by itself when ECCC posts them. Second chart: every credit source, with 2026 estimated from Statistics Canada volumes and electricity, station fuels and carbon capture estimated for all years after 2023. ${asOf} The rollover is the credits carried in from the old Renewable Fuels Regulations.</i>`,
      ["Credits from Low-Carbon Fuels, Reported (1,000 t)", "All Credits by Source, Estimated (1,000 t)"]);
    stackedBars(b1, cc, [series(4), series(9), series(1), series(3), series(8)]);
    stackedBars(b2, [["Ethanol", "ethanol", 4], ["RD, biodiesel, SAF", "rd_bd", 1], ["RNG and biogas", "rng", 8], ["Electricity", "electricity", 3], ["Station fuels", "stations", 6], ["Carbon capture, other projects", "ccs_other", 7], ["Credit adjustments", "adjustments", 5]].map(([name, k]) => ({ name, data: B[k] })).concat([{ name: "Rollover", data: B.rfr_rollover }]),
      [4, 1, 8, 3, 6, 7, 5].map((n) => series(n)).concat([neutral()]));

    const S = C.supply.quarterly, flows = (k) => [["Used in Canada", "use", 1, { lineWidth: 3 }], ["Imports", "imports", 2], ["Produced in Canada", "production", 6], ["Exports", "exports", 4]].map(([n, f, c, x]) => line(n, S[`${k}_${f}`], series(c), x));
    const [s1, s2, s3, s4] = section(body, "Fuel supply", "<i>Statistics Canada monthly supply table, by quarter, in million litres. Used in Canada = production + imports − exports − stock build. Renewable diesel and biodiesel are reported as one line. Blend shares are 12-month rolling, by volume. Starts in 2020, when Statistics Canada began reporting renewable fuel plant output.</i>",
      ["Ethanol (million L per quarter)", "Renewable Diesel + Biodiesel (million L per quarter)", "Blend Share, 12-Month Rolling (%)", "Gasoline and Distillate Sold (million L per quarter)"]);
    linesChart(s1, flows("ethanol"), 0); linesChart(s2, flows("rd_bd"), 0);
    const bl = Object.entries(C.supply.blend); linesChart(s3, bl.map(([n, d], i) => line(n, d, series([4, 1][i]))), 1);
    linesChart(s4, [line("Gasoline", S.gasoline_sold, series(2)), line("Distillate (diesel)", S.distillate_sold, series(1))], 0);

    // Deficits, bank and ratio
    const [d1, d2, d3, d4] = section(body, "Deficits and the credit bank", `<i>ECCC does not publish deficits. They are calculated from Statistics Canada gasoline and diesel volumes less renewable fuel, times the year's required carbon intensity cut, and scaled so 2025 matches ECCC's 15.6 million t estimate. The bank adds up credits minus deficits since June 2022 and counts only credit sources that can be traced. ${asOf}</i>`,
      ["Deficits by Fuel (1,000 t)", "Credits vs Deficits (1,000 t)", "Net Credits vs Bank (1,000 t)", "Bank / Deficit Ratio vs Credit Price"]);
    stackedBars(d1, Object.entries(C.deficits).map(([name, data]) => ({ name, data })), [series(2), series(1)]);
    const k = (arr) => arr.map(([d, v]) => [d, K(v)]), since = (arr) => arr.filter(([d]) => d >= "2023-07-01");
    linesChart(d2, [line("Credits", k(since(B.credits)), series(6)), line("Deficits", k(since(B.deficits)), series(2))], 0);
    comboChart(d3, { name: "Net credits", data: k(since(B.net)), color: series(6), negColor: series(2) }, { name: "Bank", data: k(since(B.bank)), color: series(1) });
    comboChart(d4, { name: "Quarters of deficits in the bank", data: bankRatio(p).ratio, color: series(1) }, { name: "Credit price, C$/t", data: since(p.quarterly_price || []), color: series(2) }, 1, 0);

    // Annual balance
    const ys = [...new Set(B.credits.map(([d]) => d.slice(0, 4)))], end = last(B.bank)[0];
    const sum = (key, y) => B[key].filter(([d]) => d.startsWith(y)).reduce((t, [, v]) => t + v, 0), m2 = (v) => fmt(M(v), 2);
    put(`Annual credit balance <span class="muted">million t CO2e, estimated</span>`, ["Year", "Gasoline deficits", "Diesel deficits", "Total deficits", "Credits and adjustments", "Net", "Bank at year end"],
      ys.map((y) => { const lastQ = B.bank.filter(([d]) => d.startsWith(y)).at(-1); return [lastQ[0] === end && !end.endsWith("12-31") ? `${y} (to ${qLabel(end).slice(0, 2)})` : y, m2(sum("gasoline_deficits", y)), m2(sum("diesel_deficits", y)), m2(sum("deficits", y)), m2(sum("credits", y)), signed(M(sum("net", y)), 2), m2(lastQ[1])]; }),
      "2022 starts in June. Deficits start in July 2023. 2023 credits include the 2.77 million t rollover.");

    // Economics
    const V = C.cost, d4rin = monthlyMean(D.epa_rins?.price?.D4), inCfr = d4rin.filter(([d]) => d >= p.price[0][0]);
    const pre = correlation(p.price.filter(([d]) => d < "2025-01-01"), d4rin), post = correlation(p.price.filter(([d]) => d >= "2025-01-01"), d4rin);
    const corr = pre != null && post != null ? ` Monthly correlation between the two: ${fmt(pre, 2)} through 2024 and ${fmt(post, 2)} since January 2025.` : "";
    const [e1, e2, e3] = section(body, "What it costs to bring in renewable diesel", `<i>Breakeven is the credit price at which imported renewable diesel costs the same as diesel in Canada (import cost less diesel price, divided by the credits it earns and the deficits it avoids). US value is 1.7 D4 RINs plus the California LCFS credit. Those two charts: ${asOf} D4 RIN is EPA's reported price.${corr}</i>`,
      ["Renewable Diesel Breakeven vs Credit Price (C$/t)", "Value per Litre: US vs Canada CFR (C$/L)", "CFR Credit Price vs D4 RIN"]);
    linesChart(e1, [line("Breakeven credit price", V.hdrd_breakeven_cad_t, series(1)), line("CFR credit price", p.price, series(2))], 0);
    linesChart(e2, [line("US: D4 RIN + California LCFS", V.us_value_stack_cad_l, series(1)), line("Canada: CFR", V.cfr_value_cad_l, series(2))], 2);
    if (inCfr.length) {
      const c = linesChart(e3, [line("CFR, C$/t (left)", p.price, series(2), { priceScaleId: "left", priceFormat: numFmt(0) }), line("D4 RIN, US$ (right)", inCfr, series(1), { priceFormat: numFmt(2) })], 2, { leftPriceScale: { visible: true, borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.08 } } });
      c.priceScale("left").applyOptions({ visible: true });
    } else e3.remove();

    // Outlook (volumes only)
    const O = C.outlook, yr = (key, f = 1) => O.map((r) => [`${r.year}-12-31`, r[key] * f]), one = (v) => v;
    const [o1, o2, o4, o3] = section(body, `Supply outlook to ${last(O).year}`, `<i>What happens to the credit bank if blending stays at 2026 rates (ethanol 11.9% of gasoline, renewable diesel and biodiesel 9.0% of distillate) while the requirement tightens each year. A negative bank is the shortfall. The last chart is the renewable diesel and biodiesel share of distillate needed to avoid it, with ethanol rising to 15% by 2030. ${asOf} No prices are assumed or forecast here.</i>`,
      ["Credits by Source at 2026 Blend Rates (million t)", "Deficits vs Credits (million t)", "Credit Bank at Year End (million t)", "RD + Biodiesel Share Needed (% of distillate)"]);
    stackedBars(o1, [["Ethanol", "ethanol"], ["RD and biodiesel", "rd_bd"], ["Carbon capture", "ccs"], ["Renewable gas", "domestic_gas"], ["US RNG", "us_rng"], ["Other", "other"], ["Credit adjustments", "adjustments"]].map(([name, key]) => ({ name, data: yr(key) })), [4, 1, 7, 8, 6, 3, 5].map((n) => series(n)), one, 1);
    linesChart(o2, [line("Deficits", yr("deficits"), series(2)), line("Credits", yr("credits"), series(6))], 1);
    const bc = makeChart($(".chart", o4)), bd = O.map((r) => ({ time: `${r.year}-12-31`, value: r.bank_end, color: series(r.bank_end < 0 ? 2 : 1) }));
    const bs = addBars(bc, bd, series(1), { priceFormat: numFmt(1), lastValueVisible: false }); fit(bc);
    liveLegend(bc, $(".legend", o4), [{ name: "Bank (red = shortfall)", color: series(2), s: bs, data: bd }], 1);
    linesChart(o3, [line("To keep two quarters in the bank", yr("rd_share_two_quarter"), series(1)), line("To keep the bank at zero", yr("rd_share_zero_bank"), series(4)), line("2026 rate", O.map((r) => [`${r.year}-12-31`, O[0].rd_share_zero_bank]), neutral(), dash)], 1);
    put(`Shortfall vs room to cover it <span class="muted">million t CO2e, at 2026 blend rates</span>`, ["Year", "Deficits", "Credits", "Net", "Bank at year end", "Shortfall", "Fund limit (10%)", "Fund limit if raised to 15%", "Deferral room (10%)"],
      O.map((r) => [r.year, fmt(r.deficits, 1), fmt(r.credits, 1), signed(r.net, 1), signed(r.bank_end, 1), fmt(r.gap, 1), fmt(r.fund_10pct, 1), fmt(r.fund_15pct, 1), fmt(r.deferral, 1)]),
      "Suppliers can pay into a compliance fund for up to 10% of their requirement, and defer up to 10%. The shortfall is deficits not covered by that year's credits plus the bank carried in.");
    body.appendChild(el("p", { className: "muted small" }, `Source: <a href="${p.source}" target="_blank" rel="noopener">ECCC credit market reports</a>, <a href="https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=2510008101" target="_blank" rel="noopener">Statistics Canada table 25-10-0081-01</a>, EPA, and Carbon Acumen estimates.`));
  }

  function renderTrades(prog, body) {
    if (prog) { renderTrades.prog = prog; renderTrades.body = body; }
    prog = renderTrades.prog; body = renderTrades.body; if (!prog || !body) return;
    let wrap = $(".trwrap", body);
    if (!wrap) {
      wrap = el("div", { className: "trwrap" }, `<h2>Credit trades vs the average <span class="muted">each dot is one reported transfer; the line is the volume-weighted average</span></h2>
        <div class="row-controls"><span class="seg" role="group" aria-label="Average line"><button data-trper="w" class="${trPer === "w" ? "on" : ""}">Weekly average</button><button data-trper="m" class="${trPer === "m" ? "on" : ""}">Monthly average</button></span>
        <span class="seg" role="group" aria-label="Dot size"><button data-trsize="v" class="${trSized ? "on" : ""}">Dots sized by volume</button><button data-trsize="e" class="${trSized ? "" : "on"}">Equal dots</button></span></div>
        <div class="trgrid"></div><p class="muted small trnote"></p>`);
      body.insertBefore(wrap, body.firstChild?.classList?.contains("note") ? body.firstChild.nextSibling : body.firstChild);
      $$("[data-trper]", wrap).forEach((b) => b.addEventListener("click", () => { trPer = b.dataset.trper; $$("[data-trper]", wrap).forEach((x) => x.classList.toggle("on", x === b)); renderTrades(); }));
      $$("[data-trsize]", wrap).forEach((b) => b.addEventListener("click", () => { trSized = b.dataset.trsize === "v"; $$("[data-trsize]", wrap).forEach((x) => x.classList.toggle("on", x === b)); renderTrades(); }));
    }
    const grid = $(".trgrid", wrap);
    const c = cutoff();
    const P = [];
    const ca = prog.name === "California LCFS" ? (D.lcfs?.trades || []).filter(([d]) => d >= c) : [];
    if (ca.length) {
      P.push({ name: "California LCFS: Type 1 (spot)", unit: "$/t", src: "CARB LCFS Credit Transactions Log, Type 1 transfers (settle within 10 days)", trades: ca.filter((r) => r[3] === 1), ref: ca, dot: "--series-3", label: "Type 1 trade", avgOf: " of Type 1" });
      P.push({ name: "California LCFS: Type 2", unit: "$/t", src: "CARB LCFS Credit Transactions Log, Type 2 transfers (priced at an earlier agreement)", trades: ca.filter((r) => r[3] === 2), ref: ca, dot: "--neutral", label: "Type 2 trade", avgOf: " of Type 2" });
    }
    (D.programs?.programs || []).filter((p) => p.name === prog.name).forEach((p) => {
      const units = p.units?.startsWith("C$") ? "C$/t" : "$/t";
      if (p.trades?.length) P.push({ name: p.name, unit: units, src: `${p.name.startsWith("Oregon") ? "Oregon DEQ" : "WA Ecology"} Credit Transfer Details`, trades: p.trades.filter(([d]) => d >= c), dot: "--series-3", label: "Trade" });
      else if (p.price_range?.length) P.push({ name: p.name, unit: units, src: "ECCC monthly transfers: average, low and high (no individual trades published)", avg: inRange(p.price), band: inRange(p.price_range) });
      else if (p.price?.length) P.push({ name: p.name, unit: units, src: "Monthly averages only (no individual trades published)", avg: inRange(p.price) });
    });
    grid.innerHTML = P.map((p, i) => `<div class="card trcard" id="tr-${i}"><div class="trhead"><b>${p.name}</b> <span class="muted small">${p.src}, ${p.unit}</span></div><svg role="img" aria-label="${p.name} trades and average price"></svg><div class="legend"></div><div class="trtip"></div></div>`).join("");
    const notes = { "California LCFS": "California splits trades by transfer type: Type 1 settle within 10 days of agreement (spot); Type 2 are priced at an earlier agreement. The red line averages only that type; the dashed line averages all California trades. Type 3 trades are left out.",
      "British Columbia LCFS": "British Columbia publishes monthly averages only.", "Canada CFR": "Canada's CFR publishes monthly averages with the low and high price only." };
    $(".trnote", wrap).textContent = `${notes[prog.name] || ""} Transfers under $1 are left out; the price axis is cut at the 1st and 99th percentile, and trades beyond it sit on the edge as open dots. Trades are kept from January of last year.`;
    wrap.hidden = !P.length;
    const draw = () => P.forEach((p, i) => trDraw(p, $(`#tr-${i}`)));
    draw();
    renderTrades.ro?.disconnect();
    renderTrades.ro = new ResizeObserver(() => { if (activeTab === "programs") draw(); }); renderTrades.ro.observe(grid);
  }
  function trDraw(p, card) {
    const svg = $("svg", card), tip = $(".trtip", card);
    const W = svg.clientWidth || 560, H = 300, L = 8, R = 52, Tp = 10, B = 26;
    const cRed = series(2), cNavy = series(1), cGray = neutral(), cGrid = css("--grid"), cMut = css("--text-secondary");
    const T = (s) => Date.parse(s + "T00:00:00Z");
    const mid = (d) => T(d) - 15 * 864e5;                       // monthly points sit mid-month
    let pts = [], line = [], band = [];
    const refL = p.ref ? trVwap(p.ref) : [];
    if (p.trades) { pts = p.trades.map(([d, pr, v]) => ({ t: T(d), p: pr, v })); line = trVwap(p.trades); }
    if (p.avg) line = p.avg.map(([d, v]) => [mid(d), v]);
    if (p.band) band = p.band.map(([d, lo, hi]) => [mid(d), lo, hi]);
    const allT = [...pts.map((x) => x.t), ...line.map((x) => x[0])];
    if (!allT.length) { svg.outerHTML = `<p class="muted small">No trades in this range.</p>`; return; }
    const t0 = Math.min(...allT) - 3 * 864e5, t1 = Math.max(...allT) + 3 * 864e5;
    let ys = [...line.map((x) => x[1]), ...band.flatMap((b) => [b[1], b[2]])];
    if (pts.length) ys = ys.concat([trQ(pts.map((x) => x.p), 0.01), trQ(pts.map((x) => x.p), 0.99)]);
    let y0 = Math.min(...ys), y1 = Math.max(...ys); const pad = (y1 - y0) * 0.08 || 5; y0 = Math.max(0, y0 - pad); y1 += pad;
    const X = (t) => L + (t - t0) / (t1 - t0) * (W - L - R), Y = (v) => Tp + (1 - (v - y0) / (y1 - y0)) * (H - Tp - B);
    const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500].find((s) => (y1 - y0) / s <= 6) || 1000;
    let g = "";
    for (let v = Math.ceil(y0 / step) * step; v <= y1; v += step) g += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="${cGrid}"/><text x="${W - R + 6}" y="${Y(v) + 4}" font-size="11" fill="${cMut}">${fmt(v, 0)}</text>`;
    const months = Math.round((t1 - t0) / 2.6e9), every = months > 18 ? 3 : months > 9 ? 2 : 1;
    for (let d = new Date(t0); d.getTime() <= t1; d.setUTCMonth(d.getUTCMonth() + 1)) {
      const m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); if (m < t0 || d.getUTCMonth() % every) continue;
      const lab = d.getUTCMonth() === 0 ? String(d.getUTCFullYear()) : new Date(m).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
      g += `<text x="${X(m)}" y="${H - 6}" font-size="11" fill="${cMut}" text-anchor="middle">${lab}</text>`;
    }
    const vmax = Math.max(1, ...pts.map((x) => x.v)), dc = css(p.dot || "--series-3");
    const dots = pts.map((x) => { const out = x.p < y0 || x.p > y1, cy = Y(Math.min(y1, Math.max(y0, x.p)));
      const r = trSized ? 2 + 9 * Math.sqrt(x.v / vmax) : 3;
      return `<circle cx="${X(x.t).toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${out ? "none" : dc}" fill-opacity="0.35" stroke="${dc}" stroke-opacity="0.7" stroke-width="${out ? 1.5 : 0.8}"/>`; }).join("");
    const bands = band.map(([t, lo, hi]) => `<line x1="${X(t)}" x2="${X(t)}" y1="${Y(Math.min(hi, y1))}" y2="${Y(Math.max(lo, y0))}" stroke="${cGray}" stroke-width="10" stroke-linecap="round" opacity="0.45"/>`).join("");
    const pathOf = (arr) => arr.map(([t, v], i) => `${i ? "L" : "M"}${X(t).toFixed(1)},${Y(v).toFixed(1)}`).join("");
    const lc = p.trades ? cRed : cNavy;
    const marks = line.map(([t, v]) => `<circle cx="${X(t)}" cy="${Y(v)}" r="3.5" fill="${lc}" stroke="${css("--surface-1")}" stroke-width="1.5"/>`).join("");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.innerHTML = g + bands + dots + (refL.length ? `<path d="${pathOf(refL)}" fill="none" stroke="${cGray}" stroke-width="1.5" stroke-dasharray="5 4"/>` : "")
      + `<path d="${pathOf(line)}" fill="none" stroke="${lc}" stroke-width="2.5" stroke-linejoin="round"/>` + marks
      + `<rect class="hit" x="${L}" y="${Tp}" width="${W - L - R}" height="${H - Tp - B}" fill="transparent"/>`;
    const lastL = line[line.length - 1], leg = [];
    const sw = (c, ln) => `<span class="sw" style="background:${c}${ln ? ";height:3px;border-radius:2px" : ";border-radius:50%"}"></span>`;
    if (p.trades) leg.push(`<span class="item">${sw(dc)}${p.label} (${fmt(pts.length, 0)} in range)</span>`);
    if (band.length) leg.push(`<span class="item">${sw(cGray, true)}Monthly low–high</span>`);
    leg.push(`<span class="item">${sw(lc, true)}${p.trades ? (trPer === "w" ? "Weekly" : "Monthly") + " volume-weighted average" + (p.avgOf || "") : "Monthly average"} <span class="v">${lastL ? fmt(lastL[1], 2) : "–"}</span></span>`);
    if (refL.length) leg.push(`<span class="item">${sw(cGray, true)}All California trades, same average <span class="v">${fmt(refL[refL.length - 1][1], 2)}</span></span>`);
    $(".legend", card).innerHTML = leg.join("");
    const day = (t) => new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    const hit = $(".hit", svg);
    hit.onpointermove = (e) => {
      const r = svg.getBoundingClientRect(), mx = (e.clientX - r.left) * W / r.width, my = (e.clientY - r.top) * H / r.height;
      let best = null, bd = 1e9;
      pts.forEach((x) => { const dx = X(x.t) - mx, dy = Y(Math.min(y1, Math.max(y0, x.p))) - my, dd = dx * dx + dy * dy; if (dd < bd) { bd = dd; best = { k: "t", x }; } });
      line.forEach(([t, v, vol]) => { const dx = X(t) - mx, dy = Y(v) - my, dd = dx * dx + dy * dy; if (dd < bd) { bd = dd; best = { k: "l", t, v, vol }; } });
      if (!best || bd > 900) { tip.style.display = "none"; return; }
      tip.textContent = best.k === "t" ? `${day(best.x.t)} · ${fmt(best.x.p, 2)} ${p.unit} · ${fmt(best.x.v, 0)} credits`
        : `${p.trades && trPer === "w" ? "Week ending " + day(best.t) : new Date(best.t).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })} · avg ${fmt(best.v, 2)} ${p.unit}${best.vol ? " · " + fmt(best.vol, 0) + " credits" : ""}`;
      tip.style.display = "block";
      const cr = card.getBoundingClientRect(); let lx = e.clientX - cr.left + 12; if (lx > cr.width - 260) lx -= 280;
      tip.style.left = lx + "px"; tip.style.top = (e.clientY - cr.top - 34) + "px";
    };
    hit.onpointerleave = () => { tip.style.display = "none"; };
  }

  function renderPrograms() {
    const progs = programs();
    const pc = makeChart($("#progPrice")); const leg = [];
    progs.filter((p) => monthlyPrice(p).length).forEach((p, i) => {
      const data = toLine(fromYear(monthlyPrice(p), 2019)); const color = series(i + 1);
      leg.push({ name: p.name + (p.units?.startsWith("C$") ? " (C$)" : ""), color, s: addLine(pc, data, color, { priceFormat: numFmt(0) }), data });
    });
    fit(pc); liveLegend(pc, $("#progPriceLegend"), leg, 0);

    // Bank / deficit ratio, all programs on one axis (quarters of cover).
    const bc = makeChart($("#bankRatio")); const bl = [];
    progs.forEach((p, i) => {
      const r = bankRatio(p); if (!r || !r.ratio.length) return;
      const data = toLine(fromYear(r.ratio, 2019)); const color = series(i + 1);
      bl.push({ name: p.name + (r.est ? " (est.)" : ""), color, s: addLine(bc, data, color, { pointMarkersVisible: true, priceFormat: numFmt(1) }), data });
    });
    fit(bc); liveLegend(bc, $("#bankRatioLegend"), bl, 1);
    $("#bankNote").textContent = "California uses CARB's reported cumulative bank. Oregon, Washington and New Mexico (est.) build the bank from cumulative quarterly credits minus deficits since the program began. BC (est.) is annual: cumulative surplus credits ÷ a quarter of the year's debits. Canada (est.) uses deficits calculated from Statistics Canada fuel volumes, because ECCC does not publish them. Both charts start in 2019.";


    const picker = $("#progPicker"); picker.innerHTML = "";
    progs.flatMap((p) => p.name === "California LCFS" ? [p, { name: CA_RNG }] : [p]).forEach((p) => {
      const b = el("button", { type: "button", className: p.name === progSel ? "on" : "", textContent: p.name });
      b.addEventListener("click", () => { progSel = p.name; rerenderKeep("programs", picker); }); picker.appendChild(b);
    });
    const p = progs.find((x) => x.name === progSel) || progs[0];
    renderTrades.ro?.disconnect();   // its charts are about to be removed
    const body = $("#progBody"); body.innerHTML = "";
    if (progSel === CA_RNG) return renderRng(body);
    if (!p) return;
    if (p.name.startsWith("New Mexico") && (p.quarterly || p.forecast)) return renderNewMexico(p, body);
    if (p.note) body.appendChild(el("div", { className: "note" }, p.note));
    renderTrades(p, body);
    if (p.name.startsWith("Canada") && D.cfr) return renderCanada(p, body);
    if (renderReport(p, body)) return;
    // Bank ratio against price for this program: two stacked charts, same dates.
    const r = bankRatio(p);
    if (r && r.ratio.length) {
      const box = el("div", {}, `<h2>${p.name}: bank / deficit ratio vs credit price <span class="muted">quarters of deficits in the bank (top), credit price ${p.units ? p.units.split(" ")[0] : ""} (bottom)</span></h2><div class="card"><div class="chart short"></div><div class="legend"></div><div class="chart short"></div><div class="legend"></div></div>`);
      body.appendChild(box);
      const [ca, cb] = $$(".chart", box); const [la, lb] = $$(".legend", box);
      const rd = toLine(inRangeQ(r.ratio));
      const c1 = makeChart(ca); liveLegend(c1, la, [{ name: "Quarters of cover" + (r.est ? " (est.)" : ""), color: series(1), s: addLine(c1, rd, series(1), { pointMarkersVisible: true }), data: rd }], 1); fit(c1);
      // Price over the same span (from the start of the first quarter shown).
      const from = rd.length ? new Date(new Date(rd[0].time).getTime() - 92 * 864e5).toISOString().slice(0, 10) : "0000";
      const pd = toLine(progPrice(p).filter(([d]) => d >= from));
      const c2 = makeChart(cb); liveLegend(c2, lb, [{ name: "Credit price", color: series(2), s: addLine(c2, pd, series(2)), data: pd }], 2); fit(c2);
    }
    const Q = p.quarterly;
    if (Q && Object.keys(Q).length) {
      const bal = balance(p);
      const credits = bal?.credits || pick(Q["Project Type"], "Total Credits") || pick(Q["Credits"], "Total");
      const deficits = bal?.deficits || pick(Q["Deficits"], "Total Deficits", "Total");
      const two = el("div", { className: "two" }); body.appendChild(two);
      const a = el("div", {}, `<h2>Credits vs deficits <span class="muted">per quarter, t CO2e (quarterly charts show at least 3 years)</span></h2><div class="card"><div class="chart"></div><div class="legend"></div></div>`); two.appendChild(a);
      const c1 = makeChart($(".chart", a)); const l1 = [];
      [["Credits", credits, 1], ["Deficits", deficits, 2]].forEach(([n, ser, k]) => { if (!ser) return; const d = toLine(inRangeQ(ser)); l1.push({ name: n, color: series(k), s: addLine(c1, d, series(k), { priceFormat: { type: "volume" } }), data: d }); });
      fit(c1); liveLegend(c1, $(".legend", a), l1, 0);
      const bank = bal?.bank;
      const b = el("div"); two.appendChild(b);
      if (bank) {
        b.innerHTML = `<h2>Cumulative credit bank <span class="muted">t CO2e${bal.est ? ", estimated as cumulative credits − deficits" : ""}</span></h2><div class="card"><div class="chart"></div></div>`;
        const c2 = makeChart($(".chart", b)); addLine(c2, toLine(inRangeQ(bank)), series(1), { priceFormat: { type: "volume" } }); fit(c2);
      } else if (credits && deficits) {
        b.innerHTML = `<h2>Net credits (credits − deficits) <span class="muted">per quarter, t CO2e</span></h2><div class="card"><div class="chart"></div></div>`;
        const dm = new Map(deficits.map(([d, v]) => [d, v]));
        const net = inRangeQ(credits).filter(([d]) => dm.has(d)).map(([d, v]) => ({ time: d, value: v - dm.get(d) }));
        const c2 = makeChart($(".chart", b)); addBars(c2, net, series(1), { priceFormat: { type: "volume" } }); fit(c2);
      }
      // Credits by fuel: top 6 by latest quarter
      const cr = Q["Credits"] || {};
      const fuels = Object.entries(cr).filter(([k]) => !/^total/i.test(k)).map(([k, v]) => [k, v, last(v)?.[1] || 0]).sort((x, y) => y[2] - x[2]).slice(0, 6);
      if (fuels.length) {
        const f = el("div", {}, `<h2>Credits by fuel <span class="muted">top ${fuels.length} by latest quarter, t CO2e</span></h2><div class="card"><div class="chart tall"></div><div class="legend"></div></div>`); body.appendChild(f);
        const c3 = makeChart($(".chart", f)); const l3 = [];
        fuels.forEach(([k, v], i) => { const d = toLine(inRangeQ(v)); l3.push({ name: k, color: series(i + 1), s: addLine(c3, d, series(i + 1), { priceFormat: { type: "volume" } }), data: d }); });
        fit(c3); liveLegend(c3, $(".legend", f), l3, 0);
      }
      // Latest-quarter table by section
      const secs = Object.keys(Q).filter((k) => /credit|deficit|volume|ci/i.test(k)).slice(0, 6);
      secs.forEach((sec) => {
        const rows = Object.entries(Q[sec]).filter(([, v]) => v.length);
        if (!rows.length) return;
        const lq = rows.map(([, v]) => last(v)[0]).sort().at(-1);
        body.appendChild(el("h2", {}, `${sec} <span class="muted">${lq}, vs prior quarter</span>`));
        const w = el("div", { className: "table-wrap" }); body.appendChild(w);
        w.innerHTML = `<table class="data"><thead><tr><th>Item</th><th>Latest</th><th>Prior qtr</th><th>Change</th><th>Year ago</th></tr></thead><tbody>${rows.map(([k, v]) => {
          const L = v.find((x) => x[0] === lq); const P = v[v.indexOf(L) - 1]; const Y = v[v.indexOf(L) - 4];
          const dp = /ci/i.test(sec) ? 2 : 0;
          return `<tr><td>${k}</td><td>${L ? fmt(L[1], dp) : "–"}</td><td>${P ? fmt(P[1], dp) : "–"}</td><td><span class="chg ${L && P ? (L[1] - P[1] > 0 ? "up" : L[1] - P[1] < 0 ? "down" : "") : ""}">${L && P ? signed(L[1] - P[1], dp) : "–"}</span></td><td>${Y ? fmt(Y[1], dp) : "–"}</td></tr>`;
        }).join("")}</tbody></table>`;
      });
      if (p.quarterly_source) body.appendChild(el("p", { className: "muted small" }, `Source: <a href="${p.quarterly_source}" target="_blank" rel="noopener">${p.quarterly_source.split("/").pop()}</a>`));
    }
    if (p.annual) {
      Object.entries(p.annual).forEach(([sec, rows], si) => {
        const ent = Object.entries(rows);
        if (!ent.length) return;
        const box = el("div", {}, `<h2>${sec} <span class="muted">annual</span></h2><div class="card"><div class="chart"></div><div class="legend"></div></div>`); body.appendChild(box);
        const c = makeChart($(".chart", box)); const l = [];
        const show = si === 0 ? ent : ent.filter(([k]) => !/^total/i.test(k)).sort((x, y) => Math.abs(last(y[1])[1]) - Math.abs(last(x[1])[1])).slice(0, 6);
        show.forEach(([k, v], i) => { const d = toLine(v); l.push({ name: k, color: series(i + 1), s: addLine(c, d, series(i + 1), { priceFormat: { type: "volume" } }), data: d }); });
        fit(c); liveLegend(c, $(".legend", box), l, 0);
      });
      if (p.annual_source) body.appendChild(el("p", { className: "muted small" }, `Source: <a href="${p.annual_source}" target="_blank" rel="noopener">BC Information Bulletin RLCF-007</a>`));
    }
  }

  /* ---------- CFTC ---------- */
  function selectCot(name) {
    const sel = $("#cotMarket"); const opt = [...sel.options].find((o) => o.text.toLowerCase().includes(name.toLowerCase()));
    if (opt) sel.value = opt.value;
  }
  function renderCot() {
    const ms = allMarkets();
    if (!ms.length) return noData($("#cotChart").parentElement, "CFTC", "Run <code>python pipeline/run_all.py fetch_cftc</code>.");
    const m = ms[Number($("#cotMarket").value) || 0];
    const nb = $("[data-cotview=notional]"); nb.hidden = !m.notional;
    if (cotView === "notional" && !m.notional) { cotView = "net"; $$("[data-cotview]").forEach((x) => x.classList.toggle("on", x.dataset.cotview === "net")); }
    const isN = cotView === "notional";
    $("#cotTitle").innerHTML = `${{ net: "Net", long: "Long", short: "Short", notional: "Net notional" }[cotView]} positions by trader group <span class="muted">${m.cftc_name}, ${isN ? "$ billions" : "contracts"}</span>`;
    const c = makeChart($("#cotChart")); const leg = []; const cut = cutoff();
    const idx = m.dates.map((d, i) => [d, i]).filter(([d]) => d >= cut);
    groupsOf(m).forEach((g, gi) => {
      const data = idx.map(([d, i]) => ({ time: d, value: m[cotView][g][i] })).filter((p) => p.value != null);
      const color = series(gi + 1);
      leg.push({ name: g, color, s: addLine(c, data, color, { priceFormat: numFmt(0) }), data });
    });
    if (cotView === "net" || isN) leg[0].s.createPriceLine({ price: 0, color: css("--text-secondary"), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
    fit(c); liveLegend(c, $("#cotLegend"), leg, 0);
    const oc = makeChart($("#oiChart"));
    addBars(oc, idx.map(([d, i]) => ({ time: d, value: m.open_interest[i] })), series(1), { priceFormat: numFmt(0) });
    fit(oc);
    const i = m.dates.length - 1;
    $("#cotTable").innerHTML = `<thead><tr><th>Group (as of ${m.dates[i]})</th><th>Long</th><th>Short</th><th>Net</th><th>Net chg vs prior</th><th>% of OI (net)</th>${m.notional ? "<th>Net notional $bn</th>" : ""}</tr></thead><tbody>${groupsOf(m).map((g) => {
      const n = m.net[g][i], p = i ? m.net[g][i - 1] : null;
      return `<tr><td>${g}</td><td>${fmt(m.long[g][i], 0)}</td><td>${fmt(m.short[g][i], 0)}</td><td>${fmt(n, 0)}</td><td><span class="chg ${n - p > 0 ? "up" : n - p < 0 ? "down" : ""}">${p == null ? "–" : signed(n - p, 0)}</span></td><td>${fmt(m.open_interest[i] ? Math.round(n / m.open_interest[i] * 100) || 0 : null, 0)}%</td>${m.notional ? `<td>${fmt(m.notional[g][i], 0)}</td>` : ""}</tr>`;
    }).join("")}</tbody>`;
  }

  /* ---------- fundamentals & live ---------- */
  function renderFundamentals() {
    const g = $("#eiaGrid"); g.innerHTML = "";
    if (!D.eia || !D.eia.items.length) return noData(g, "EIA", "Get a free key at eia.gov/opendata, set <code>EIA_API_KEY</code>, and the next run fills this tab with weekly stocks, ethanol output and refinery utilization.");
    D.eia.items.forEach((i) => miniChart(g, i.name, i.series, "", 0));
  }
  function renderCec() {
    const g = $("#cecGrid"); g.innerHTML = "";
    if (!D.cec || !D.cec.items.length) return noData(g, "CEC", "Run <code>python pipeline/run_all.py fetch_cec</code>.");
    D.cec.items.forEach((i) => miniChart(g, i.name, i.series, "kbbl", 0));
  }
  /* ---------- US trade (Census) ---------- */
  let censusSel = "tallow";
  const KG_PER_GAL_BIO = 3.31;                                  // biodiesel, about 7.3 lb/gal
  // Feedstock imports are stored in thousand t and shown in million lb; small flows keep a decimal.
  const T_TO_LB = 2.20462;
  const lbUnits = (p) => ({ unit: "million lb", qf: (q) => q * T_TO_LB, dp: Math.max(...p.total.slice(-36).map((r) => r[1] * T_TO_LB)) < 20 ? 1 : 0 });
  function tradeBlock(grid, p, opts) {
    const mk = (t) => { const b = el("div", { className: "rchart" }, `<div class="rtitle">${t}</div><div class="chart"></div><div class="legend"></div>`); grid.appendChild(b); return b; };
    const ccol = (n, i) => n === "Other" ? neutral() : series([1, 2, 3, 4, 6, 8, 7, 5][i] || 9);
    const qf = opts.qf || ((q) => q), unit = opts.unit || p.unit, dp = opts.dp ?? 0;
    const groups = (arr) => arr.map((c) => ({ name: c.name, data: inRangeQ(c.data.map(([d, q]) => [d, qf(q)])) }));
    const g1 = groups(p.countries || []);
    stackedBars(mk(`${opts.label} by country (${unit} per month)`), g1, g1.map((g, i) => ccol(g.name, i)), (v) => v, dp);
    if (p.districts?.length) { const g2 = groups(p.districts); stackedBars(mk(`${opts.label} by ${opts.place || "customs district"} (${unit} per month)`), g2, g2.map((g, i) => ccol(g.name, i)), (v) => v, dp); }
    const px = (arr, k = 2, minQ = 0.001) => inRangeQ((arr || []).map((r) => [r[0], r[1], typeof k === "function" ? k(r) : r[k]]).filter((r) => r[1] > minQ && r[2] != null).map(([t, q, v]) => [t, +opts.price(q, v).toFixed(opts.pdp)]));   // k: column number, or a function of the row
    if (opts.noPrice) return;
    if (!opts.split) {
      const price = px(p.total);
      linesChart(mk(`Implied ${opts.label.toLowerCase()} price, value ÷ quantity (${opts.punit})`), [{ name: opts.punit, data: price, color: series(2) }], opts.pdp);
      return;
    }
    // Price by origin and by district, goods value and CIF: one line per top country/district plus the all-imports average.
    const hasCha = (p.total || []).some((r) => r[3] != null);
    const quiet = { lastValueVisible: false };   // no last-price labels: too many lines to read
    const all = opts.label === "Imports" ? "All imports" : "All exports";
    const lines = (arr, k) => [{ name: all, data: px(p.total, k), color: neutral(), extra: { lineStyle: 2, ...quiet } },
      ...(arr || []).filter((c) => c.name !== "Other").map((c, i) => ({ name: c.name, data: px(c.data, k, opts.minQ ?? 0.05), color: ccol(c.name, i), extra: quiet }))];   // skip thin months, where one cargo swings the price
    const sets = [[opts.label === "Imports" ? "origin country" : "destination country", p.countries], ["customs district", p.districts]];
    // Landed cost = goods value + tariff + freight and insurance (columns 2, 4 and 3).
    const landed = (r) => r[3] != null && r[4] != null ? r[2] + r[4] + r[3] : null;
    if ((p.total || []).some((r) => landed(r) != null)) sets.forEach(([by, arr]) => { if (arr?.length) linesChart(mk(`Landed cost by ${by}: goods + tariff + freight &amp; insurance (${opts.punit})`), lines(arr, landed), opts.pdp); });
    [[2, opts.label === "Imports" ? "goods value" : "value"], ...(hasCha ? [[3, "freight + insurance"]] : [])].forEach(([k, what]) => {
      sets.forEach(([by, arr]) => { if (arr?.length) linesChart(mk(`${opts.label.slice(0, -1)} price by ${by}, ${what} (${opts.punit})`), lines(arr, k), opts.pdp); });
    });
  }
  function renderCensus() {
    const box = $("#censusBody"), pk = $("#censusPicker"), ex = $("#censusExports"); if (!box) return;
    const C = D.census_trade;
    if (!C || !C.products?.length) { pk.innerHTML = ""; ex.innerHTML = ""; return noData(box, "Census trade", "Add a free Census API key as the GitHub secret <code>CENSUS_API_KEY</code>, then click Run workflow."); }
    const imps = C.products.filter((p) => (p.flow || "imports") === "imports" && p.total);
    pk.innerHTML = "";
    imps.forEach((p) => {
      const b = el("button", { type: "button", className: p.key === censusSel ? "on" : "", textContent: p.name.replace(/ \((HS|Schedule).*\)$/, "") });
      b.addEventListener("click", () => { censusSel = p.key; rerenderKeep("fundamentals", pk); }); pk.appendChild(b);
    });
    const p = imps.find((x) => x.key === censusSel) || imps[0];
    box.innerHTML = "";
    if (p) {
      const grid = el("div", { className: "rcharts two-col" }); box.appendChild(grid);
      tradeBlock(grid, p, { label: "Imports", split: true, ...lbUnits(p), price: (q, v) => v / (q * 1e6 * 2.20462) * 100, punit: "¢/lb", pdp: 1 });
      if (p.tariff_estimated_pct != null) {
        const est = p.tariff_estimated_pct ? `For ${p.tariff_estimated_pct}% of the latest month's goods value, Census shows a tariff was owed but not how much, so it is estimated from the published rate for that origin and date.` : "All of the latest month's tariff comes from Census.";
        box.appendChild(el("p", { className: "muted small" }, `Landed cost = goods value + tariff + freight and insurance. The tariff is the duty owed at entry, before any refunds. ${est} Months when a rate changed, and the month after, are less certain. Census reports zero freight on some bulk cargoes, such as much of the Chinese UCO, so landed cost is too low in those months.`));
      }
    }
    ex.innerHTML = "";
    C.products.filter((x) => x.flow === "exports" && x.total).forEach((x) => {
      ex.appendChild(el("h3", { className: "sub3" }, x.name));
      const grid = el("div", { className: "rcharts two-col" }); ex.appendChild(grid);
      const toGal = x.unit === "thousand t" ? (q) => q * 1e6 / KG_PER_GAL_BIO / 1e6 : (q) => q;   // thousand t -> million gal
      tradeBlock(grid, x, { label: "Exports", split: true, minQ: x.unit === "thousand t" ? 0.17 : 0.05, qf: toGal, unit: "million gal", dp: 1, price: (q, v) => v / (toGal(q) * 1e6), punit: "$/gal", pdp: 2 });
    });
    const hs = (h) => h.length === 10 ? `${h.slice(0, 4)}.${h.slice(4, 6)}.${h.slice(6)}` : h.length > 4 ? `${h.slice(0, 4)}.${h.slice(4)}` : h;
    $("#censusNote").innerHTML = `${p?.note ? p.note + " " : ""}Codes: ${C.products.map((x) => `${x.name.replace(/ \(.*\)$/, "")} ${x.hs.map(hs).join(", ")}`).join("; ")}. Imports are general imports. Goods value is the customs value (GEN_VAL_MO), which leaves out freight, insurance and duty; freight + insurance is Census's import charges (GEN_CHA_MO), so goods value + freight + insurance = CIF. Tariff is Census calculated duty (CAL_DUT_MO) plus the estimate described above. Imports are shown in million lb. Price lines skip months under 50 t, about 110,000 lb (imports), or 50,000 gal (exports) for a country or district; ethanol exports are reported in litres; exports are total exports, free alongside ship. Biodiesel exports are reported in kilograms and converted at ${KG_PER_GAL_BIO} kg/gal. Census releases each month about 5 weeks after it ends and revises recent months; data through ${new Date(C.as_of + "T00:00:00Z").toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}. Charts show at least 3 years. <a href="https://www.census.gov/foreign-trade/index.html" target="_blank" rel="noopener">Census source</a>`;
  }

  /* ---------- Renewable fuel demand (EIA) ---------- */
  let dmUnit = "kbd", dmAvg = "m", dmFuel = "ethanol";
  const PADDS = ["PADD 1", "PADD 2", "PADD 3", "PADD 4", "PADD 5"];
  const PADD_NAME = { US: "US total", "PADD 1": "PADD 1 (East Coast)", "PADD 2": "PADD 2 (Midwest)", "PADD 3": "PADD 3 (Gulf Coast)", "PADD 4": "PADD 4 (Rockies)", "PADD 5": "PADD 5 (West Coast)" };
  const DM_FUELS = [["ethanol", "Ethanol", 4], ["rd", "Renewable diesel", 1], ["biodiesel", "Biodiesel", 6], ["other", "Other biofuels", 3]];
  const DM_MODES = [["rail", "Rail", 1], ["water", "Tanker and barge", 3], ["pipeline", "Pipeline", 2]];
  const paddColor = (i) => series([1, 2, 3, 4, 6][i]);
  const daysIn = (d) => +d.slice(8, 10);                       // dates are month ends
  const yearAgo = (d) => new Date(Date.UTC(+d.slice(0, 4) - 1, +d.slice(5, 7), 0)).toISOString().slice(0, 10);
  // Monthly values, or trailing 12-month sums (only where all 12 months exist).
  function dmRoll(arr) {
    if (dmAvg === "m") return arr;
    return arr.slice(11).map(([d], i) => [d, arr.slice(i, i + 12).reduce((s, [, v]) => s + v, 0)]);
  }
  // Thousand barrels per month -> the chosen unit; 12-month sums become an average.
  function dmVol(arr) {
    const days = dmRoll(arr.map(([d]) => [d, daysIn(d)])), n = dmAvg === "m" ? 1 : 12;
    return dmRoll(arr).map(([d, v], i) => [d, dmUnit === "kbd" ? v / days[i][1] : v * 0.042 / n]);
  }
  const dmShare = (num, den) => { const m = new Map(dmRoll(den)); return dmRoll(num).filter(([d]) => m.get(d)).map(([d, v]) => [d, v / m.get(d) * 100]); };
  // Bars stacked up from zero for positive values and down from zero for negative ones.
  function signedBars(box, groups, colors, dp = 0) {
    const c = makeChart($(".chart", box)); const maps = groups.map((g) => new Map(g.data));
    const dates = [...new Set(groups.flatMap((g) => g.data.map(([d]) => d)))].sort();
    [1, -1].forEach((sign) => {
      const cum = dates.map(() => 0);
      const layers = maps.map((m) => dates.map((d, i) => { const v = m.get(d) || 0; return (cum[i] += v * sign > 0 ? v : 0); }));
      if (sign < 0 && !cum.some((v) => v < 0)) return;
      for (let gi = groups.length - 1; gi >= 0; gi--) addBars(c, dates.map((d, i) => ({ time: d, value: layers[gi][i] })), colors[gi], { priceFormat: numFmt(dp), lastValueVisible: false });
    });
    fit(c);
    const draw = (t) => legendStatic($(".legend", box), groups.map((g, gi) => ({ name: g.name, color: colors[gi], v: maps[gi].get(t ?? dates.at(-1)) || 0 })), dp);
    draw(); c.subscribeCrosshairMove((p) => draw(p.time));
  }
  function renderDemand() {
    const X = D.demand, top = $("#dmTable"), vol = $("#dmVolume"), bl = $("#dmBlend"), mv = $("#dmMoves"), fd = $("#dmFeed"), pk = $("#dmPicker");
    [vol, bl, mv, fd, pk].forEach((b) => { b.innerHTML = ""; }); $("#dmMoveTable").innerHTML = $("#dmFeedTable").innerHTML = "";
    if (!X) { top.innerHTML = ""; $$("#tab-demand .dm-note").forEach((n) => { n.innerHTML = ""; }); return noData(vol, "renewable fuel demand", "It fills in on the next full run (needs the <code>EIA_API_KEY</code> secret)."); }
    const mk = (g, t) => { const b = el("div", { className: "rchart" }, `<div class="rtitle">${t}</div><div class="chart"></div><div class="legend"></div>`); g.appendChild(b); return b; };
    const F = X.fuels, P = X.pools, unit = dmUnit === "kbd" ? "thousand b/d" : "million gal per month", dp = dmUnit === "kbd" ? 0 : 1;
    const tag = dmAvg === "m" ? "" : ", 12-month average", quiet = { lastValueVisible: false };
    const areas = ["US", ...PADDS], bio = (a) => sumMaps([F.rd[a], F.biodiesel[a]]), all = (a) => sumMaps(DM_FUELS.map(([f]) => F[f][a].filter(([d]) => d >= F.rd[a][0][0])));
    const shares = [["Ethanol % of gasoline", (a) => dmShare(F.ethanol[a], P.gasoline[a])], ["RD % of ULSD", (a) => dmShare(F.rd[a], P.diesel[a])],
      ["Biodiesel % of ULSD", (a) => dmShare(F.biodiesel[a], P.diesel[a])], ["RD + biodiesel % of ULSD", (a) => dmShare(bio(a), P.diesel[a])],
      ["Other % of all fuel", (a) => dmShare(F.other[a], P.all[a])], ["All biofuels % of all fuel", (a) => dmShare(all(a), P.all[a])]];

    top.innerHTML = `<thead><tr><th>${mon(X.as_of)}${tag}</th>${DM_FUELS.map(([, n]) => `<th>${n}</th>`).join("")}<th>Total</th>${shares.map(([n]) => `<th>${n}</th>`).join("")}</tr></thead><tbody>${areas.map((a) =>
      `<tr><td>${PADD_NAME[a]}</td>${DM_FUELS.map(([f]) => `<td>${fmt(last(dmVol(F[f][a]))?.[1], dp)}</td>`).join("")}<td>${fmt(last(dmVol(all(a)))?.[1], dp)}</td>${shares.map(([, s]) => `<td>${fmt(last(s(a))?.[1], 1)}%</td>`).join("")}</tr>`).join("")}</tbody>`;
    $("#dmUnitNote").textContent = `volumes in ${unit}`;

    const fuelGroups = (fs) => fs.map(([f, n]) => ({ name: n, data: inRangeQ(dmVol(F[f].US)) }));
    signedBars(mk(vol, `US demand by fuel (${unit}${tag})`), fuelGroups(DM_FUELS).map((g) => ({ ...g, data: g.data.filter(([d]) => d >= F.rd.US[0][0]) })), DM_FUELS.map(([, , c]) => series(c)), dp);
    signedBars(mk(vol, `US demand excluding ethanol (${unit}${tag})`), fuelGroups(DM_FUELS.slice(1)), DM_FUELS.slice(1).map(([, , c]) => series(c)), dp);
    DM_FUELS.forEach(([f, n]) => signedBars(mk(vol, `${n} demand by PADD (${unit}${tag})`), PADDS.map((a) => ({ name: a, data: inRangeQ(dmVol(F[f][a])) })), PADDS.map((_, i) => paddColor(i)), dp));

    const usCols = [4, 1, 6, 2, 3, 8];
    linesChart(mk(bl, `US blend rates (%${tag})`), shares.map(([n, s], i) => ({ name: n, data: inRangeQ(s("US")), color: series(usCols[i]), extra: quiet })), 1);
    shares.forEach(([n, s]) => linesChart(mk(bl, `${n}, by PADD (%${tag})`), [...PADDS.map((a, i) => ({ name: a, data: inRangeQ(s(a)), color: paddColor(i), extra: { ...quiet, lineStyle: 1, lineWidth: 2 } })),
      { name: "US", data: inRangeQ(s("US")), color: css("--ink"), extra: { ...quiet, lineWidth: 4 } }], 1));

    DM_FUELS.forEach(([f, n]) => { const b = el("button", { type: "button", className: f === dmFuel ? "on" : "", textContent: n }); b.addEventListener("click", () => { dmFuel = f; rerenderKeep("demand", pk); }); pk.appendChild(b); });
    dmMoves(X, mv, mk, unit, dmFuel === "ethanol" ? dp : 1, tag); dmFeed(X, fd, mk);
  }
  function dmMoves(X, grid, mk, unit, dp, tag) {
    const rows = X.movements[dmFuel], fuel = DM_FUELS.find(([f]) => f === dmFuel)[1], months = X.fuels.ethanol.US.map(([d]) => d);
    const from = months.at(-13), sum12 = (arr) => arr.filter(([d]) => d > from).reduce((s, [, v]) => s + v, 0);
    // Missing months are zero: EIA only lists a route when something moved.
    const line = (list) => { const m = new Map(sumMaps(list.map((r) => r.data))); return months.map((d) => [d, m.get(d) || 0]); };
    const show = (list) => inRangeQ(dmVol(line(list)));
    const note = $("#dmMoveNote");
    note.innerHTML = `${dmFuel === "rd" ? "EIA's rail data for renewable diesel starts in January 2022, so earlier totals are too low. " : dmFuel === "other" ? "EIA publishes almost no movements of other biofuels. " : ""}EIA has not published pipeline movements for any biofuel since 2010, so pipeline shows as zero. Rail volumes are EIA estimates. Only moves between PADDs are covered, not moves inside one. Source: EIA Petroleum Supply Monthly.`;
    signedBars(mk(grid, `${fuel} moved between PADDs, by mode (${unit}${tag})`), DM_MODES.map(([m, n]) => ({ name: n, data: show(rows.filter((r) => r.mode === m)) })), DM_MODES.map(([, , c]) => series(c)), dp);
    const routes = [...new Set(rows.map((r) => `${r.from} → ${r.to}`))].map((n) => { const rs = rows.filter((r) => `${r.from} → ${r.to}` === n); return { name: n, rs, v: sum12(line(rs)) }; }).sort((a, b) => b.v - a.v);
    const big = routes.slice(0, 6), rest = routes.slice(6);
    const rg = big.map((r) => ({ name: r.name, data: show(r.rs) })); if (rest.length) rg.push({ name: "Other routes", data: show(rest.flatMap((r) => r.rs)) });
    signedBars(mk(grid, `${fuel} moved between PADDs, by route (${unit}${tag})`), rg, rg.map((g, i) => g.name === "Other routes" ? neutral() : series([1, 2, 3, 4, 6, 8][i])), dp);
    const net = (a) => { const i = line(rows.filter((r) => r.to === a)), o = new Map(line(rows.filter((r) => r.from === a))); return i.map(([d, v]) => [d, v - o.get(d)]); };
    signedBars(mk(grid, `${fuel} net receipts by PADD, in minus out (${unit}${tag})`), PADDS.map((a) => ({ name: a, data: inRangeQ(dmVol(net(a))) })), PADDS.map((_, i) => paddColor(i)), dp);
    const prior = yearAgo(X.as_of), at = (arr, d) => dmVol(arr).find(([x]) => x === d)?.[1];
    const tr = (name, list) => { const t = at(line(list), X.as_of), y = at(line(list), prior); return `<tr><td>${name}</td>${DM_MODES.map(([m]) => `<td>${fmt(at(line(list.filter((r) => r.mode === m)), X.as_of), dp)}</td>`).join("")}<td>${fmt(t, dp)}</td><td>${fmt(y, dp)}</td><td>${signed(+(t - y).toFixed(dp), dp)}</td></tr>`; };
    const live = routes.filter((r) => at(line(r.rs), X.as_of) || at(line(r.rs), prior));
    $("#dmMoveTable").innerHTML = `<thead><tr><th>${fuel}, ${mon(X.as_of)}${tag}</th>${DM_MODES.map(([, n]) => `<th>${n}</th>`).join("")}<th>Total</th><th>Year ago</th><th>Change</th></tr></thead><tbody>${live.map((r) => tr(r.name, r.rs)).join("")}${tr("All routes", rows)}</tbody>`;
  }
  function dmFeed(X, grid, mk) {
    const oils = X.feedstocks.filter((f) => f.group === "oils"), grain = X.feedstocks.filter((f) => f.group === "grain");
    const FEED_COL = { "Soybean oil": 6, "Canola oil": 1, "Corn oil (DCO)": 3, "Yellow grease (UCO)": 4, Tallow: 2, "White grease": 8, "Poultry fat": 7 };
    const col = (f) => FEED_COL[f.name] ? series(FEED_COL[f.name]) : neutral();
    const tot = sumMaps(oils.map((f) => f.data)), tm = new Map(tot), one = (v) => v;
    stackedBars(mk(grid, "Oils and fats used for biofuels (million lb per month)"), oils.map((f) => ({ name: f.name, data: inRangeQ(f.data) })), oils.map(col), one);
    stackedBars(mk(grid, "Share of oils and fats (%)"), oils.map((f) => ({ name: f.name, data: inRangeQ(f.data.map(([d, v]) => [d, v / tm.get(d) * 100])) })), oils.map(col), one, 1);
    const split = [["rd", "Renewable diesel plants", 1], ["biodiesel", "Biodiesel plants", 6]];
    oils.filter((f) => f.rd).forEach((f) => stackedBars(mk(grid, `${f.name} by plant type (million lb per month)`), split.map(([k, n]) => ({ name: n, data: inRangeQ(f[k]) })), split.map(([, , c]) => series(c)), one));
    stackedBars(mk(grid, "Corn and grain sorghum used for biofuels (million lb per month)"), grain.map((f) => ({ name: f.name, data: inRangeQ(f.data) })), [series(4), series(8)], one);
    const end = tot.at(-1)[0], ago = yearAgo(end), prev = tot.at(-2)[0], Y = +end.slice(0, 4), M = +end.slice(5, 7);
    const row = (n, d, share) => { const v = valAt(d, end), y1 = ytd(d, Y, M), y0 = ytd(d, Y - 1, M), c = pctChg(y1, y0); return `<tr><td>${n}</td><td>${fmt(v, 0)}</td><td>${fmt(valAt(d, prev), 0)}</td><td>${fmt(valAt(d, ago), 0)}</td><td>${share ? fmt(v / tm.get(end) * 100, 1) + "%" : ""}</td><td>${fmt(y1, 0)}</td><td>${fmt(y0, 0)}</td><td>${c == null ? "–" : signed(c, 0) + "%"}</td></tr>`; };
    $("#dmFeedTable").innerHTML = `<thead><tr><th>Million lb</th><th>${mon(end)}</th><th>${mon(prev)}</th><th>${mon(ago)}</th><th>Share of oils and fats</th><th>${Y} YTD</th><th>${Y - 1} YTD</th><th>YTD change</th></tr></thead><tbody>${oils.map((f) => row(f.name, f.data, true)).join("")}${row("Total oils and fats", tot, true)}${grain.map((f) => row(f.name, f.data, false)).join("")}</tbody>`;
    const gaps = X.feedstocks.filter((f) => f.withheld.length).map((f) => `${f.name} (${f.withheld.length} months, latest ${mon(f.withheld.at(-1))})`);
    $("#dmFeedNote").innerHTML = `US total; EIA does not publish feedstock use by PADD. EIA withholds some months to protect individual companies, and those months show as zero, so totals are too low: ${gaps.join(", ")}. The plant-type splits also have withheld months. Small volumes of recycled, forestry and other feedstocks are left out. Source: EIA Monthly Biofuels Capacity and Feedstocks Update.`;
  }

  let caSel = null;
  function renderStatcan() {
    const box = $("#caImports"), pk = $("#caPicker"); if (!box) return;
    const C = D.statcan_trade;
    if (!C || !C.products?.length) { pk.innerHTML = ""; return noData(box, "Statistics Canada trade", "Run <code>python pipeline/run_all.py fetch_statcan</code>."); }
    const imps = C.products.filter((p) => p.total);
    pk.innerHTML = "";
    imps.forEach((p) => {
      const b = el("button", { type: "button", className: p.key === caSel ? "on" : "", textContent: p.name.replace(/ \(\d{4}\..*\)$/, "") });
      b.addEventListener("click", () => { caSel = p.key; rerenderKeep("fundamentals", pk); }); pk.appendChild(b);
    });
    const p = imps.find((x) => x.key === caSel) || imps[0];
    box.innerHTML = "";
    const grid = el("div", { className: "rcharts two-col" }); box.appendChild(grid);
    const cents = (q, v) => v / (q * 1e6 * 2.20462) * 100;   // thousand t and US$ -> US cents per lb
    tradeBlock(grid, p, { label: "Imports", ...lbUnits(p), place: "province of clearance", price: cents, punit: "US¢/lb", pdp: 1, noPrice: true });
    const quiet = { lastValueVisible: false };
    const px = (arr, minQ) => inRangeQ((arr || []).filter((r) => r[1] > minQ).map((r) => [r[0], +cents(r[1], r[2]).toFixed(1)]));
    const mk = (t) => { const b = el("div", { className: "rchart" }, `<div class="rtitle">${t}</div><div class="chart"></div><div class="legend"></div>`); grid.appendChild(b); return b; };
    linesChart(mk("Import price by feedstock, all origins (US¢/lb)"),
      imps.map((x, i) => ({ name: x.name.replace(/ \(\d{4}\..*\)$/, ""), data: px(x.total, 0.05), color: series([1, 2, 3, 4, 6][i] || 7), extra: quiet })), 1);
    linesChart(mk(`${p.name.replace(/ \(\d{4}\..*\)$/, "")}: import price by origin country (US¢/lb)`),
      [{ name: "All origins", data: px(p.total, 0.001), color: neutral(), extra: { lineStyle: 2, ...quiet } },
       ...(p.countries || []).filter((c) => c.name !== "Other").map((c, i) => ({ name: c.name, data: px(c.data, 0.05), color: series([1, 2, 3, 4, 6, 8, 7, 5][i] || 9), extra: quiet }))], 1);
    $("#caNote").innerHTML = `Codes: ${C.products.map((x) => x.name).join("; ")}. Imports in million lb by country of origin and province of clearance, from Statistics Canada's monthly HS10 trade files. Values are converted from Canadian dollars to US dollars at the monthly average USD/CAD rate, so prices are in US cents per lb; months under 50 t (about 110,000 lb) are left off the price lines. "Canada (re-imports)" is Canadian goods returning. Data through ${new Date(C.as_of + "T00:00:00Z").toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}. Charts show at least 3 years. <a href="https://www150.statcan.gc.ca/n1/pub/71-607-x/2021004/imp-eng.htm" target="_blank" rel="noopener">Statistics Canada source</a>`;
  }

  let newsSel = "All";
  const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function renderNews() {
    const N = D.news, t = $("#newsTable"), pk = $("#newsPicker");
    if (!N || !N.items.length) { pk.innerHTML = ""; return noData(t.parentElement, "news", "Run <code>python pipeline/run_all.py fetch_news</code>."); }
    pk.innerHTML = "";
    ["All", ...N.programs].forEach((n) => {
      const cnt = n === "All" ? N.items.length : N.items.filter((a) => a.programs.includes(n)).length;
      if (!cnt) return;
      const b = el("button", { type: "button", className: n === newsSel ? "on" : "", textContent: `${n} (${cnt})` });
      b.addEventListener("click", () => { newsSel = n; renderTab("news"); }); pk.appendChild(b);
    });
    const q = $("#newsSearch").value.trim().toLowerCase();
    const rows = N.items.filter((a) => (newsSel === "All" || a.programs.includes(newsSel)) && (!q || a.title.toLowerCase().includes(q) || a.source.toLowerCase().includes(q)));
    t.innerHTML = `<thead><tr><th>Date</th><th>Headline</th><th>Source</th></tr></thead><tbody>${rows.slice(0, 200).map((a) =>
      `<tr><td class="date">${esc(a.date)}</td><td><a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.title)}</a>${a.official ? '<span class="official">official</span>' : ""}<br>${a.programs.map((p) => `<span class="tag">${esc(p)}</span>`).join("")}</td><td class="src">${esc(a.source)}</td></tr>`).join("") || '<tr><td colspan="3">No headlines match.</td></tr>'}</tbody>`;
    $("#newsNote").textContent = `Updated ${new Date(N.updated).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}. Searches are set in pipeline/config.yaml (news:).`;
  }
  /* ---------- RD value stack: refiners' renewable diesel margin indicators ---------- */
  // Value stack, $/gal: NYMEX ULSD (front month) + 1.7 x D4 RIN (EPA current-year vintage) + BTC ($1/gal through 2024).
  function renderRacks() {
    const R = D.canada_racks, a = $("#rackChart"), b = $("#rackSpread"); if (!a) return;
    if (!R) { a.innerHTML = '<p class="muted small">Run fetch_canada_racks.</p>'; return; }
    const from = "2022-01-01", cities = ["Vancouver", "Toronto", "Montreal"], col = [series(3), series(6), series(8)];
    const ho = R.ho.filter(([d]) => d >= from), hm = new Map(ho);
    const items = cities.filter((c) => R.cities[c]).map((c, i) => ({ name: `${c} rack`, data: R.cities[c].rack_usd_gal.filter(([d]) => d >= from), color: col[i] }));
    linesChart(a.closest(".rchart") || a.parentElement, [...items, { name: "NYMEX ULSD", data: ho, color: css("--ink") || "#000000" }], 2);
    linesChart(b.closest(".rchart") || b.parentElement, items.map((it) => ({ name: it.name.replace(" rack", "") + " − NYMEX", color: it.color,
      data: it.data.filter(([d]) => hm.has(d)).map(([d, v]) => [d, +(v - hm.get(d)).toFixed(4)]) })), 2);
    $("#rackNote").textContent = `Rack (wholesale) diesel = NRCan retail price − taxes − marketing margin, weekly averages (weeks ending Tuesday), converted from cents per litre to US$/gal at the weekly USD/CAD rate. NYMEX ULSD is the 2nd-month contract from ${R.ho_second_from || "–"}; earlier weeks use the front month, because expired contracts aren't available from Yahoo. Canadian racks include the cost of the Clean Fuel Regulations and provincial programs (BC LCFS, Quebec cap-and-trade), so part of the gap is compliance cost. The latest week may be partial.`;
  }
  function renderValueStack() {
    const box = $("#vsChart"); if (!box) return;
    const ho = (futSeries("HO=F") || []).filter(([d]) => d >= "2022-01-01"), d4 = rinP().D4 || [];
    if (!ho.length || !d4.length) { box.innerHTML = '<p class="muted small">Needs futures and EPA RIN data.</p>'; return; }
    let j = 0; const rows = [];
    ho.forEach(([d, h]) => {
      while (j + 1 < d4.length && d4[j + 1][0] <= d) j++;
      if (d4[j][0] > d) return;
      const rin = 1.7 * d4[j][1], btc = d < "2025-01-01" ? 1 : 0;
      rows.push({ d, h, rin, btc, tot: h + rin + btc });
    });
    const c = makeChart(box);
    const area = (vals, col) => { const s2 = c.addSeries(LWC.AreaSeries, { lineColor: col, topColor: col, bottomColor: col, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, priceFormat: numFmt(2) }); s2.setData(vals); return s2; };
    area(rows.map((r) => ({ time: r.d, value: r.tot })), series(6));
    area(rows.map((r) => ({ time: r.d, value: r.h + r.rin })), series(4));
    area(rows.map((r) => ({ time: r.d, value: r.h })), series(1));
    const tl = toLine(rows.map((r) => [r.d, r.tot]));
    addLine(c, tl, series(2), { priceFormat: numFmt(2), lineWidth: 2 });
    fit(c);
    const map = new Map(rows.map((r) => [r.d, r]));
    const draw = (t) => { const r = map.get(t) || rows[rows.length - 1];
      legendStatic($("#vsLegend"), [{ name: "NYMEX ULSD", color: series(1), v: r.h }, { name: "1.7 × D4 RIN", color: series(4), v: r.rin }, { name: "BTC", color: series(6), v: r.btc }, { name: `Value stack (${r.d})`, color: series(2), v: r.tot }], 2); };
    draw(); c.subscribeCrosshairMove((p) => draw(p.time));
  }
  let rdView = "m";
  function renderRd() {
    const R = D.rd_margins;
    if (!R) return noData($("#rdChart").parentElement, "RD margin", "Run <code>python pipeline/run_all.py fetch_rd_margins</code>.");
    const S = R.series, keys = ["valero", "p66", "hfs"], col = { valero: series(1), p66: series(2), hfs: series(6) };
    const part = rdView === "q" ? "quarterly" : "monthly";
    const c = makeChart($("#rdChart")); const leg = [];
    keys.forEach((k) => {
      const arr = S[k]?.[part]; if (!arr?.length) return;
      const data = toLine(arr);
      leg.push({ name: S[k].name, color: col[k], s: addLine(c, data, col[k], { priceFormat: numFmt(2), pointMarkersVisible: true }), data });
    });
    leg[0]?.s.createPriceLine({ price: 0, color: css("--text-secondary"), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
    fit(c); liveLegend(c, $("#rdLegend"), leg, 2);

    renderValueStack();
    renderRacks();
    const wk = S.valero?.weekly || [];
    const cw = makeChart($("#rdWeekly"));
    const wd = toLine(wk);
    liveLegend(cw, $("#rdWeeklyLegend"), [{ name: "Valero DGD indicator", color: series(1), s: addLine(cw, wd, series(1), { priceFormat: numFmt(2) }), data: wd }], 2);
    fit(cw);

    const lastOf = (a) => a?.length ? a[a.length - 1] : null;
    const prevOf = (a) => a?.length > 1 ? a[a.length - 2] : null;
    const ml = (d) => d ? new Date(d + "T00:00:00Z").toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }) : "–";
    $("#rdTable").innerHTML = `<thead><tr><th>Company</th><th>Latest month</th><th>$/gal</th><th>Prior month</th><th>Latest quarter</th><th>File</th></tr></thead><tbody>${keys.map((k) => {
      const s = S[k] || {}, l = lastOf(s.monthly), p = prevOf(s.monthly), q = lastOf(s.quarterly);
      const qn = q ? `Q${Math.floor((+q[0].slice(5, 7) - 1) / 3) + 1}-${q[0].slice(0, 4)}: ${fmt(q[1], 2)}` : "–";
      return `<tr><td>${s.name || k}</td><td>${ml(l?.[0])}</td><td>${l ? fmt(l[1], 2) : "–"}</td><td>${p ? fmt(p[1], 2) : "–"}</td><td>${qn}</td><td>${s.url ? `<a href="${s.url}" target="_blank" rel="noopener">source ↗</a>` : "–"}</td></tr>`;
    }).join("")}</tbody>`;

    const g = $("#rdInputs"); g.innerHTML = "";
    const L = R.input_labels || {};
    Object.entries(S.valero?.inputs || {}).forEach(([k, arr]) => { if (arr?.length) miniChart(g, L[k]?.[0] || k, arr, L[k]?.[1] || "", 2); });
    $("#rdNote").innerHTML = `Each company defines its indicator differently (feedstock mix, credits included, location), so the levels are not directly comparable; the trend is the signal. Valero's DGD indicator is weekly and monthly; Phillips 66 and HF Sinclair publish monthly. HF Sinclair's index excludes the producer's tax credit (45Z); the blender's tax credit expired at the end of 2024. Files are read from each company's investor site on every evening update, and history builds up as new files are posted. Value stack inputs show the weeks in Valero's latest file.${R.errors?.length ? ` <b>Last run:</b> ${R.errors.join("; ")} (showing saved data).` : ""}`;
  }

  /* ---------- tabs & state ---------- */
  const renderers = { overview: renderOverview, equities: renderEquities, rfs: renderRfs, programs: renderPrograms, cot: renderCot, fundamentals: () => { renderFundamentals(); renderCec(); renderCensus(); renderStatcan(); }, news: renderNews, rd: renderRd, demand: renderDemand };
  // Re-render the tab without moving the page: keep the clicked control at the same spot on screen.
  function rerenderKeep(tab, anchor) {
    const y0 = anchor.getBoundingClientRect().top, sx = window.scrollX, sy = window.scrollY;
    const tabEl = $(`#tab-${tab}`); tabEl.style.minHeight = tabEl.offsetHeight + "px";
    renderTab(tab);
    window.scrollTo(sx, sy + anchor.getBoundingClientRect().top - y0);
    requestAnimationFrame(() => { tabEl.style.minHeight = ""; window.scrollTo(sx, window.scrollY + anchor.getBoundingClientRect().top - y0); });
  }
  function renderTab(tab) {
    charts.forEach((c) => c.remove()); charts = [];
    renderers[tab]();
  }
  function showTab(tab) {
    activeTab = tab;
    $$(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
    $$(".tab").forEach((s) => s.classList.toggle("on", s.id === `tab-${tab}`));
    $("#rangeBar").style.visibility = tab === "news" || tab === "rd" ? "hidden" : "visible";
    history.replaceState(null, "", `#${tab}`);
    renderTab(tab);
  }

  function wire() {
    $$(".tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
    $$("#rangeBar button").forEach((b) => b.addEventListener("click", () => {
      rangeDays = Number(b.dataset.range); $$("#rangeBar button").forEach((x) => x.classList.toggle("on", x === b)); renderTab(activeTab);
    }));
    $$("[data-rinview]").forEach((b) => b.addEventListener("click", () => {
      rinView = b.dataset.rinview; $$("[data-rinview]").forEach((x) => x.classList.toggle("on", x === b)); renderTab("rfs");
    }));
    $$("[data-cotview]").forEach((b) => b.addEventListener("click", () => {
      cotView = b.dataset.cotview; $$("[data-cotview]").forEach((x) => x.classList.toggle("on", x === b)); renderTab("cot");
    }));
    $$("[data-dmunit]").forEach((b) => b.addEventListener("click", () => {
      dmUnit = b.dataset.dmunit; $$("[data-dmunit]").forEach((x) => x.classList.toggle("on", x === b)); rerenderKeep("demand", b);
    }));
    $$("[data-dmavg]").forEach((b) => b.addEventListener("click", () => {
      dmAvg = b.dataset.dmavg; $$("[data-dmavg]").forEach((x) => x.classList.toggle("on", x === b)); rerenderKeep("demand", b);
    }));
    $("#cotMarket").addEventListener("change", () => renderTab("cot"));
    $("#newsSearch").addEventListener("input", () => renderTab("news"));
    $$("[data-rdview]").forEach((b) => b.addEventListener("click", () => {
      rdView = b.dataset.rdview; $$("[data-rdview]").forEach((x) => x.classList.toggle("on", x === b)); renderTab("rd");
    }));
    $("#themeBtn").addEventListener("click", () => {
      const cur = document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
      const next = cur === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next; try { localStorage.setItem("pd-theme", next); } catch {}
      renderTab(activeTab);
    });
  }

  async function init() {
    wire();
    const names = ["futures", "equities", "cftc", "cftc_equity", "epa_rins", "ice", "lcfs", "lcfs_quarterly", "programs", "eia", "manual", "epa_rin_flows", "cec", "news", "rfs", "rd_margins", "census_trade", "canada_racks", "statcan_trade", "demand", "cfr"];
    const got = await Promise.all(names.map(load));
    names.forEach((n, i) => { D[n] = got[i]; });
    const sel = $("#cotMarket");
    allMarkets().forEach((m, i) => sel.appendChild(el("option", { value: i, textContent: m.name })));
    const upd = names.filter((n) => D[n]).map((n) => D[n].updated).sort().at(-1);
    $("#asof").textContent = upd ? `Data refreshed ${new Date(upd).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "No data found in ./data. Run the pipeline first.";
    const srcs = [...new Set(names.filter((n) => D[n]).map((n) => D[n].source.replace(/\s*\(https?:[^)]*\)/, "")))];
    $("#sources").innerHTML = "Sources: " + srcs.join(" · ") +
      ". Charts by <a href=\"https://www.tradingview.com/\" target=\"_blank\" rel=\"noopener\">TradingView Lightweight Charts</a>. Not investment advice.";
    const [start, prog] = decodeURIComponent(location.hash.slice(1)).split("/");  // e.g. #programs/Oregon
    if (prog) { const m = [...programs(), { name: CA_RNG }].find((x) => x.name.toLowerCase().includes(prog.toLowerCase())); if (m) progSel = m.name; }
    showTab(renderers[start] ? start : start === "credits" ? "rfs" : start === "live" ? "rd" : "overview");
    if (start === "futures") requestAnimationFrame(() => $("#ovCharts").scrollIntoView());
  }
  init();
})();
