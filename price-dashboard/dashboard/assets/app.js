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
    if (data.length) { const c = makeChart($(".chart", card)); addLine(c, toLine(data), series(1)); fit(c); }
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

  function renderOverview() {
    const tiles = [
      { k: "WTI crude", u: "$/bbl", s: futSeries("CL=F"), tab: "futures" },
      { k: "NY Harbor ULSD", u: "$/gal", s: futSeries("HO=F"), d: 4, tab: "futures" },
      { k: "RBOB gasoline", u: "$/gal", s: futSeries("RB=F"), d: 4, tab: "futures" },
      { k: "Soybean oil", u: "¢/lb", s: futSeries("ZL=F"), tab: "futures" },
      { k: "HOBO spread", u: "$/gal", s: spreadSeries("HOBO"), d: 3, tab: "futures" },
      { k: "ULSD crack", u: "$/bbl", s: spreadSeries("ULSD crack"), tab: "futures" },
      { k: "RBOB crack", u: "$/bbl", s: spreadSeries("RBOB crack"), tab: "futures" },
      { k: "D6 RIN, current yr (EPA 4-wk)", u: "$/RIN", s: rinP().D6, d: 3, tab: "rfs" },
      { k: "D4 RIN, current yr (EPA 4-wk)", u: "$/RIN", s: rinP().D4, d: 3, tab: "rfs" },
      { k: "D4 − D6 RIN spread (EPA 4-wk)", u: "$/RIN", s: diffSeries(rinP().D4, rinP().D6), d: 3, tab: "futures" },
      ...[["D6", "D6 RIN", "$/RIN", 4, "rfs"], ["D4", "D4 RIN", "$/RIN", 4, "rfs"], ["LCFS", "CA LCFS", "$/t", 2, "programs"]].map(([n, lab, u, d, tab]) => {
        const f = iceFront(n); return { k: `${lab} ${f ? f.strip : ""} (ICE)`, u, s: f?.series, d, tab };
      }),
      { k: "CA LCFS credit (CARB)", u: "$/t", s: D.lcfs?.price, tab: "programs" },
      { k: "Oregon CFP credit", u: "$/t", s: progSeries("Oregon"), tab: "programs", monthly: !progOf("Oregon")?.weekly_price?.length },
      { k: "Washington CFS credit", u: "$/t", s: progSeries("Washington"), tab: "programs", monthly: !progOf("Washington")?.weekly_price?.length },
      { k: "BC LCFS credit", u: "C$/t", s: progSeries("British"), tab: "programs", monthly: true },
      { k: "Canada CFR credit", u: "C$/t", s: progSeries("Canada"), tab: "programs", monthly: true },
      { k: "Mgd money net, D6 RINs", u: "contracts", s: cotSeries(cotMarket("D6 RINs")), d: 0, tab: "cot", cot: "D6 RINs" },
      { k: "Mgd money net, CA LCFS", u: "contracts", s: cotSeries(cotMarket("LCFS")), d: 0, tab: "cot", cot: "LCFS" },
      { k: "Mgd money net, soybean oil", u: "contracts", s: cotSeries(cotMarket("Soybean Oil")), d: 0, tab: "cot", cot: "Soybean Oil" },
    ];
    // Manual (licensed) ICE settlements, if uploaded, go first.
    (D.manual?.items || []).slice(0, 4).reverse().forEach((m) => tiles.unshift({ k: m.name, u: "", s: m.series, d: 2, tab: "rfs" }));
    const box = $("#tiles"); box.innerHTML = "";
    tiles.forEach((t) => {
      if (!t.s || !t.s.length) return;
      const data = inRange(t.s); const l = last(t.s); const monthly = !!t.monthly;
      const wk = t.cot || monthly ? t.s[t.s.length - 2] : back(t.s, 7);
      const chg = wk ? l[1] - wk[1] : null; const d = t.d ?? 2;
      const b = el("button", { className: "tile", type: "button" });
      b.innerHTML = `<div class="k">${t.k}</div><div class="v">${fmt(l[1], d)} <span class="muted small">${t.u}</span></div>
        <div class="s"><span class="chg ${chg > 0 ? "up" : chg < 0 ? "down" : ""}">${signed(chg, d)}</span> ${t.cot ? "vs prior report" : monthly ? "vs prior month" : "vs 1 wk"} · ${l[0]}</div>${sparkline(data)}`;
      b.addEventListener("click", () => { if (t.cot) selectCot(t.cot); showTab(t.tab); });
      box.appendChild(b);
    });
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
  function renderRfs() {
    const R = D.epa_rins, F = D.epa_rin_flows;
    if (R) {
      const c = makeChart($("#rinPrice")); const leg = [];
      const P = rinP();
      ["D6", "D4", "D5", "D3"].forEach((k, i) => {
        if (!P[k]) return; const data = toLine(inRange(P[k])); const color = series(i + 1);
        leg.push({ name: k, color, s: addLine(c, data, color), data });
      });
      fit(c); liveLegend(c, $("#rinLegend"), leg, 3);
      const vint = [...new Set(R.available.map((a) => a.vintage))].sort().slice(-3).reverse();
      const codes = ["D3", "D4", "D5", "D6"];
      const at = (v, d) => R.available.find((a) => a.vintage === v && a.d === d);
      $("#rinAvail").innerHTML = `<thead><tr><th>Vintage</th>${codes.map((d) => `<th>${d} generated</th><th>${d} available</th>`).join("")}</tr></thead><tbody>${vint.map((v) =>
        `<tr><td>${v}</td>${codes.map((d) => { const a = at(v, d); return `<td>${a ? fmt(a.generated / 1e6, 0) : "–"}</td><td>${a ? fmt(a.available / 1e6, 0) : "–"}</td>`; }).join("")}</tr>`).join("")}</tbody>`;
    } else {
      noData($("#rinPrice").parentElement, "EPA RIN", "Run <code>python pipeline/run_all.py fetch_epa_rins</code>.");
    }
    if (F) {
      const codes = Object.keys(F.gross).sort();
      if (!codes.includes(genCode)) genCode = codes.includes("D6") ? "D6" : codes[0];
      const gp = $("#genPicker"); gp.innerHTML = `<span class="muted">D-code:</span>`;
      codes.forEach((k) => {
        const b = el("button", { type: "button", className: k === genCode ? "on" : "", textContent: k });
        b.addEventListener("click", () => { genCode = k; renderTab("rfs"); }); gp.appendChild(b);
      });
      const pair = (id, legId, defs) => {
        const c = makeChart($(id)); const leg = [];
        defs.forEach(([name, arr, color, bars]) => {
          const data = mLine(arr); if (!data.length) return;
          const s = bars ? addBars(c, data, color, { priceFormat: mFmt }) : addLine(c, data, color, { priceFormat: mFmt });
          leg.push({ name, color, s, data });
        });
        fit(c); liveLegend(c, $(legId), leg, 0);
      };
      pair("#rinGen", "#rinGenLegend", [["Gross generation", F.gross[genCode], series(1), true], ["Net generation", F.net[genCode], series(2)]]);
      pair("#rinSep", "#rinSepLegend", [["All separations", F.separated[genCode], series(3), true], ["of which exports", F.separated_export[genCode], series(4)]]);
      pair("#rinRet", "#rinRetLegend", [["Retired for compliance", F.retired_compliance[genCode], series(5), true], ["Other retirements", F.retired_other[genCode], series(2)]]);
      $("#rinFlowNote").innerHTML = `Net generation = gross generation − RINs separated on export − RINs retired for non-compliance reasons (spills, invalid RINs, non-transport use, volume corrections). Separations and retirements are published as running totals per RIN year, so each month here is that month's file minus the previous month's. Latest production month (${F.partial_month}) is still being reported and will be revised up. Files as of ${F.as_of.generation}. <a href="https://www.epa.gov/fuels-registration-reporting-and-compliance-help/spreadsheet-rin-generation-and-renewable-fuel" target="_blank" rel="noopener">EPA source</a>`;
      const yrs = [...new Set(F.vintage.map((v) => v.year))].sort().reverse();
      const vat = (y) => F.vintage.find((v) => v.year === y && v.d === genCode) || {};
      const cell = (x) => x != null ? fmt(M(x), 0) : "–";
      $("#rinVintage").innerHTML = `<thead><tr><th>${genCode} by RIN year</th><th>Generated</th><th>Separated</th><th>Retired</th><th>Separated, not yet retired</th><th>Generated, not yet separated</th></tr></thead><tbody>${yrs.map((y) => {
        const v = vat(y); return `<tr><td>${y}</td><td>${cell(v.generated)}</td><td>${cell(v.separated)}</td><td>${cell(v.retired)}</td><td>${v.separated != null && v.retired != null ? cell(v.separated - v.retired) : "–"}</td><td>${v.generated != null && v.separated != null ? cell(v.generated - v.separated) : "–"}</td></tr>`; }).join("")}</tbody>`;
    } else {
      noData($("#rinGen").parentElement, "RIN generation", "Run <code>python pipeline/run_all.py fetch_rin_flows</code>.");
    }
    iceCards($("#iceRinBlock"), (n) => /RIN/.test(n), "ICE RIN futures");
    const mb = $("#manualBlock"); mb.innerHTML = "";
    const items = D.manual?.items || [];
    if (items.length) {
      mb.appendChild(el("h2", {}, `Your manual prices <span class="muted">manual/*.csv</span>`));
      const g = el("div", { className: "grid" }); mb.appendChild(g);
      items.forEach((i) => miniChart(g, i.name, i.series, "", 2));
    }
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
  function bankRatio(p) {
    const b = balance(p); if (!b) return null;
    const dd = b.deficits; const idx = new Map(dd.map(([d], i) => [d, i]));
    const ratio = b.bank.filter(([d]) => idx.has(d)).map(([d, v]) => {
      const i = idx.get(d); const w = dd.slice(Math.max(0, i - (b.annual ? 0 : 3)), i + 1).map((x) => x[1]);
      const avg = w.reduce((x, y) => x + y, 0) / w.length;
      return avg > 0 && (b.annual || w.length === 4) ? [d, +(v / avg).toFixed(2)] : null;
    }).filter(Boolean);
    return { ...b, ratio };
  }
  const progPrice = (p) => (p.weekly_price?.length ? p.weekly_price : p.price) || [];
  function renderPrograms() {
    const progs = programs();
    const pc = makeChart($("#progPrice")); const leg = [];
    progs.filter((p) => progPrice(p).length).forEach((p, i) => {
      const data = toLine(inRange(progPrice(p))); const color = series(i + 1);
      leg.push({ name: p.name + (p.units?.startsWith("C$") ? " (C$)" : ""), color, s: addLine(pc, data, color), data });
    });
    fit(pc); liveLegend(pc, $("#progPriceLegend"), leg, 2);

    // Bank / deficit ratio, all programs on one axis (quarters of cover).
    const bc = makeChart($("#bankRatio")); const bl = [];
    progs.forEach((p, i) => {
      const r = bankRatio(p); if (!r || !r.ratio.length) return;
      const data = toLine(inRangeQ(r.ratio)); const color = series(i + 1);
      bl.push({ name: p.name + (r.est ? " (est.)" : ""), color, s: addLine(bc, data, color, { pointMarkersVisible: true }), data });
    });
    fit(bc); liveLegend(bc, $("#bankRatioLegend"), bl, 1);
    $("#bankNote").textContent = "California uses CARB's reported cumulative bank. Oregon and Washington (est.) build the bank from cumulative quarterly credits minus deficits since the program began. BC (est.) is annual: cumulative surplus credits ÷ a quarter of the year's debits. Canada's CFR has no published deficit data yet; New Mexico has no data yet. Quarterly charts show at least 3 years.";

    if (D.lcfs) {
      const c = makeChart($("#lcfsPrice")); const lg = [];
      const a = toLine(inRange(D.lcfs.price)); lg.push({ name: "All transfers", color: series(1), s: addLine(c, a, series(1)), data: a });
      if (D.lcfs.type1) { const b = toLine(inRange(D.lcfs.type1)); lg.push({ name: "Type 1 (spot, ≤10 days)", color: series(2), s: addLine(c, b, series(2)), data: b }); }
      fit(c); liveLegend(c, $("#lcfsLegend"), lg, 2);
    }
    iceCards($("#iceLcfsBlock"), (n) => /LCFS/.test(n), "ICE CA LCFS futures");

    const picker = $("#progPicker"); picker.innerHTML = "";
    progs.forEach((p) => {
      const b = el("button", { type: "button", className: p.name === progSel ? "on" : "", textContent: p.name });
      b.addEventListener("click", () => { progSel = p.name; renderTab("programs"); }); picker.appendChild(b);
    });
    const p = progs.find((x) => x.name === progSel) || progs[0];
    const body = $("#progBody"); body.innerHTML = "";
    if (!p) return;
    if (p.note) body.appendChild(el("div", { className: "note" }, p.note));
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
      leg.push({ name: g, color, s: addLine(c, data, color, { priceFormat: isN ? { type: "price", precision: 1, minMove: 0.1 } : { type: "volume" } }), data });
    });
    if (cotView === "net" || isN) leg[0].s.createPriceLine({ price: 0, color: css("--text-secondary"), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
    fit(c); liveLegend(c, $("#cotLegend"), leg, isN ? 1 : 0);
    const oc = makeChart($("#oiChart"));
    addBars(oc, idx.map(([d, i]) => ({ time: d, value: m.open_interest[i] })), series(1), { priceFormat: { type: "volume" } });
    fit(oc);
    const i = m.dates.length - 1;
    $("#cotTable").innerHTML = `<thead><tr><th>Group (as of ${m.dates[i]})</th><th>Long</th><th>Short</th><th>Net</th><th>Net chg vs prior</th><th>% of OI (net)</th>${m.notional ? "<th>Net notional $bn</th>" : ""}</tr></thead><tbody>${groupsOf(m).map((g) => {
      const n = m.net[g][i], p = i ? m.net[g][i - 1] : null;
      return `<tr><td>${g}</td><td>${fmt(m.long[g][i], 0)}</td><td>${fmt(m.short[g][i], 0)}</td><td>${fmt(n, 0)}</td><td><span class="chg ${n - p > 0 ? "up" : n - p < 0 ? "down" : ""}">${p == null ? "–" : signed(n - p, 0)}</span></td><td>${fmt(m.open_interest[i] ? n / m.open_interest[i] * 100 : null, 1)}%</td>${m.notional ? `<td>${fmt(m.notional[g][i], 1)}</td>` : ""}</tr>`;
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
  let tvLoaded = "";
  function renderLive(force) {
    const sym = $("#tvSymbol").value.trim() || "TVC:USOIL";
    const theme = document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    if (!force && tvLoaded === sym + theme) return;
    tvLoaded = sym + theme;
    const holder = $("#tvChart"); holder.innerHTML = "";
    const wrap = el("div", { className: "tradingview-widget-container" }); wrap.style.height = "100%";
    const inner = el("div", { className: "tradingview-widget-container__widget" }); inner.style.height = "100%";
    const s = el("script", { type: "text/javascript", async: true, src: "https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js" });
    s.textContent = JSON.stringify({ autosize: true, symbol: sym, interval: "D", timezone: "America/Chicago", theme, style: "1", locale: "en",
      allow_symbol_change: true, calendar: false, support_host: "https://www.tradingview.com" });
    wrap.append(inner, s); holder.appendChild(wrap);
  }

  /* ---------- tabs & state ---------- */
  const renderers = { overview: renderOverview, futures: renderFutures, equities: renderEquities, rfs: renderRfs, programs: renderPrograms, cot: renderCot, fundamentals: () => { renderFundamentals(); renderCec(); }, news: renderNews, live: () => renderLive(false) };
  function renderTab(tab) {
    charts.forEach((c) => c.remove()); charts = [];
    renderers[tab]();
  }
  function showTab(tab) {
    activeTab = tab;
    $$(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
    $$(".tab").forEach((s) => s.classList.toggle("on", s.id === `tab-${tab}`));
    $("#rangeBar").style.visibility = tab === "live" || tab === "news" ? "hidden" : "visible";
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
    $("#cotMarket").addEventListener("change", () => renderTab("cot"));
    $("#newsSearch").addEventListener("input", () => renderTab("news"));
    $("#tvGo").addEventListener("click", () => renderLive(true));
    $("#tvSymbol").addEventListener("keydown", (e) => { if (e.key === "Enter") renderLive(true); });
    $("#themeBtn").addEventListener("click", () => {
      const cur = document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
      const next = cur === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next; try { localStorage.setItem("pd-theme", next); } catch {}
      renderTab(activeTab);
    });
  }

  async function init() {
    wire();
    const names = ["futures", "equities", "cftc", "cftc_equity", "epa_rins", "ice", "lcfs", "lcfs_quarterly", "programs", "eia", "manual", "epa_rin_flows", "cec", "news"];
    const got = await Promise.all(names.map(load));
    names.forEach((n, i) => { D[n] = got[i]; });
    const sel = $("#cotMarket");
    allMarkets().forEach((m, i) => sel.appendChild(el("option", { value: i, textContent: m.name })));
    const upd = names.filter((n) => D[n]).map((n) => D[n].updated).sort().at(-1);
    $("#asof").textContent = upd ? `Data refreshed ${new Date(upd).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "No data found in ./data. Run the pipeline first.";
    const srcs = [...new Set(names.filter((n) => D[n]).map((n) => D[n].source.replace(/\s*\(https?:[^)]*\)/, "")))];
    $("#sources").innerHTML = "Sources: " + srcs.join(" · ") +
      ". Charts by <a href=\"https://www.tradingview.com/\" target=\"_blank\" rel=\"noopener\">TradingView Lightweight Charts</a>. Not investment advice.";
    const start = location.hash.slice(1);
    showTab(renderers[start] ? start : start === "credits" ? "rfs" : "overview");
  }
  init();
})();
