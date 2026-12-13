/* js/tests/selftests.js — unit assertions over domain/services (pure; no DOM).
   runAll(container) — container built with MemoryStore for headless runs, or the
   live browser container when launched from the Admin panel. */
"use strict";
import { sha256Hex, pwPolicy } from "../core/sha256.js";
import { sma, ema, rsi, macd, bollinger, atr, linregLine } from "../domain/indicators.js";
import { parseCSV } from "../domain/series.js";
import { regimes } from "../domain/regime.js";
import { computeMetrics, periodsPerYear } from "../domain/metrics.js";
import { U } from "../core/utils.js";
import { createStrategy } from "../domain/entities.js";
import { parseLLMJSON } from "../services/ai-provider.js";
import { parseYahooChart, buildYahooUrl, parseYahooQuotes, parseSnapshot, snapshotPath, sliceRange, YahooFinanceAdapter, FALLBACK_SYMBOLS, clampRange, rangesFor, maxRangeFor, normRange, RANGES } from "../adapters/yahoo-adapter.js";
import { SymbolRefreshService } from "../services/symbol-refresh.js";
import { toTwelveSymbol, toTwelveInterval, outputSize, parseTwelveSeries, TwelveDataAdapter } from "../adapters/twelvedata-adapter.js";
import { MarketDataAdapter } from "../adapters/market-data-adapter.js";
import { renderMarkdown } from "../ui/md.js";
import { composeStrategyHelp } from "../domain/help.js";

function mkBars(closes, opts) {
  opts = opts || {};
  const bars = [];
  for (let i = 0; i < closes.length; i++) {
    const c = closes[i], o = i === 0 ? c * 0.999 : closes[i - 1];
    const h = Math.max(o, c) * (1 + (opts.hw || 0.004));
    const l = Math.min(o, c) * (1 - (opts.lw || 0.004));
    bars.push({ d: opts.dates ? opts.dates[i] : ("2026-01-" + String((i % 28) + 1).padStart(2, "0")), o: U.round(o, 3), h: U.round(h, 3), l: U.round(l, 3), c: U.round(c, 3), v: 100000 + (i % 7) * 1000 });
  }
  return bars;
}
function simpleStrategy(container, over) {
  const s = createStrategy("T", "MA_CROSS", () => container.ids.next());
  return Object.assign(s, over || {});
}
const eq = (a, b, eps) => Math.abs(a - b) <= (eps || 1e-6);

export function runAll(container) {
  const results = [];
  const run = (name, fn) => {
    try {
      const d = fn();
      if (d && typeof d.then === "function") {
        d.then(() => results.push({ name, ok: true, detail: "" }))
          .catch(e => results.push({ name, ok: false, detail: e.message }));
      } else results.push({ name, ok: true, detail: d || "" });
    } catch (e) { results.push({ name, ok: false, detail: e.message }); }
  };

  /* crypto */
  run("SHA-256 vector: abc", () => {
    const h = sha256Hex("abc");
    if (h !== "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") throw new Error("got " + h);
  });
  run("SHA-256 vector: empty", () => {
    const h = sha256Hex("");
    if (h !== "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855") throw new Error("got " + h);
  });
  run("SHA-256: UTF-8 input", () => {
    const h = sha256Hex("héllo世界");
    if (h.length !== 64) throw new Error("not hex64");
  });
  run("Password policy", () => {
    if (pwPolicy("short").ok) throw new Error("short accepted");
    if (!pwPolicy("Strong#123").ok) throw new Error("strong rejected");
  });

  /* indicators */
  run("SMA correctness", () => {
    const v = sma([1, 2, 3, 4, 5], 3);
    if (!(isNaN(v[0]) && isNaN(v[1]) && eq(v[2], 2) && eq(v[3], 3) && eq(v[4], 4))) throw new Error(JSON.stringify(v));
  });
  run("EMA increasing series", () => {
    const v = ema([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3);
    const last = v[v.length - 1];
    if (!(last > 8 && last < 10)) throw new Error("last=" + last);
    for (let i = 4; i < v.length; i++) if (v[i] < v[i - 1]) throw new Error("not monotonic at " + i);
  });
  run("RSI all-gains ≈ high", () => {
    const cs = []; for (let i = 1; i <= 30; i++) cs.push(100 + i);
    const r = rsi(cs, 14);
    if (!(r[r.length - 1] > 90)) throw new Error("rsi=" + r[r.length - 1]);
  });
  run("RSI all-losses ≈ low", () => {
    const cs = []; for (let i = 1; i <= 30; i++) cs.push(200 - i);
    const r = rsi(cs, 14);
    if (!(r[r.length - 1] < 10)) throw new Error("rsi=" + r[r.length - 1]);
  });
  run("MACD finite after warmup", () => {
    const cs = []; for (let i = 1; i <= 200; i++) cs.push(1000 + Math.sin(i / 5) * 10 + i * 0.2);
    const m = macd(cs, 12, 26, 9);
    for (let i = 40; i < 200; i++) if (isNaN(m.macd[i]) || isNaN(m.signal[i]) || isNaN(m.hist[i])) throw new Error("NaN at " + i);
  });
  run("Bollinger: mid=SMA, upper>lower", () => {
    const cs = []; for (let i = 1; i <= 60; i++) cs.push(1000 + Math.sin(i / 3) * 20);
    const bb = bollinger(cs, 20, 2);
    const sm = sma(cs, 20);
    if (!eq(bb.mid[59], sm[59], 1e-9)) throw new Error("mid mismatch");
    if (!(bb.upper[59] > bb.lower[59])) throw new Error("band order");
  });
  run("ATR positive", () => {
    const b = mkBars(Array.from({ length: 40 }, (_, i) => 1000 + i));
    const a = atr(b, 14);
    if (!(a[39] > 0 && isFinite(a[39]))) throw new Error("atr=" + a[39]);
  });

  /* engine */
  const capital = {
    initialCapital: 10000, positionSizing: "risk", positionSize: 10, fixedUnits: 10,
    maxPositionPct: 90, compounding: true, maxDrawdown: 90, feePct: 0
  };
  const runSim = (s, bars) => {
    const evaluator = container.strategies.evaluator();
    const ctx = evaluator.makeContext(bars);
    const cfg = {
      strategy: s, ctx, rm: s.riskManagement, cm: s.capitalManagement,
      warmup: evaluator.maxWarmupFor(s),
      evaluate: (st, c, i, cs) => evaluator.evaluate(st, c, i, cs)
    };
    const st = {};
    container.backtest.engine.simulate(cfg, st, 0, bars.length - 1);
    return st;
  };

  run("Engine: take-profit win", () => {
    const cs = []; let p = 1000;
    for (let i = 0; i < 60; i++) { p *= 1.012; cs.push(p); }
    const bars = mkBars(cs, { hw: 0.01, lw: 0.004 });
    const s = simpleStrategy(container, {
      strategyLogic: { type: "MA_CROSS", params: { fastMA: 3, slowMA: 8, fastType: "sma", slowType: "sma", signalType: "above" } },
      riskManagement: { stopType: "pct", stopLoss: 2, tpType: "pct", takeProfit: 1.5, riskPerTrade: 1, maxDailyLoss: 20, maxConsecLosses: 9, pauseBars: 1 },
      capitalManagement: Object.assign({}, capital, { maxPositionPct: 50 })
    });
    const st = runSim(s, bars);
    if (!st.trades.length) throw new Error("no trades");
    const tp = st.trades.filter(t => t.reason === "take-profit");
    if (!tp.length) throw new Error("no TP exits");
    if (!(tp[0].pnl > 0)) throw new Error("TP trade lost money");
    if (!(st.cash > 10000)) throw new Error("equity not up: " + st.cash);
  });
  run("Engine: stop-loss & conservative both-touch", () => {
    const cs = []; let p = 1000;
    for (let i = 0; i < 15; i++) { p *= 1.01; cs.push(p); }
    const bars = mkBars(cs, { hw: 0.006, lw: 0.006 });
    const entryP = cs[cs.length - 1];
    bars.push({ d: "2026-02-01", o: entryP, h: entryP * 1.08, l: entryP * 0.92, c: entryP * 0.985 });
    const s = simpleStrategy(container, {
      strategyLogic: { type: "MA_CROSS", params: { fastMA: 2, slowMA: 5, fastType: "sma", slowType: "sma", signalType: "above" } },
      riskManagement: { stopType: "pct", stopLoss: 2, tpType: "pct", takeProfit: 4, riskPerTrade: 1, maxDailyLoss: 20, maxConsecLosses: 9, pauseBars: 1 },
      capitalManagement: Object.assign({}, capital, { maxPositionPct: 50 })
    });
    const st = runSim(s, bars);
    const stops = st.trades.filter(t => t.reason === "stop-loss");
    if (!stops.length) throw new Error("no stop exits; reasons=" + st.trades.map(t => t.reason).join(","));
    if (!(stops[0].pnl < 0)) throw new Error("stop exit not a loss");
  });
  run("Engine: zero-trade edge (short data)", () => {
    const bars = mkBars(Array.from({ length: 8 }, (_, i) => 1000 + i));
    const s = simpleStrategy(container, {
      strategyLogic: { type: "MA_CROSS", params: { fastMA: 100, slowMA: 250, fastType: "sma", slowType: "sma", signalType: "cross" } }
    });
    const st = runSim(s, bars);
    if (st.trades.length !== 0) throw new Error("expected 0 trades");
  });
  run("Engine: daily loss limit blocks re-entry same day", () => {
    const cs = []; let p = 1000;
    for (let i = 0; i < 25; i++) { p *= 1.002; cs.push(p); }
    const bars = mkBars(cs, { hw: 0.002, lw: 0.001 });
    bars.push({ d: "2026-03-01", o: U.round(p, 3), h: U.round(p * 1.002, 3), l: U.round(p * 0.94, 3), c: U.round(p * 0.945, 3) });
    bars.push({ d: "2026-03-01", o: U.round(p * 0.945, 3), h: U.round(p * 0.95, 3), l: U.round(p * 0.89, 3), c: U.round(p * 0.895, 3) });
    const s = simpleStrategy(container, {
      strategyLogic: { type: "MA_CROSS", params: { fastMA: 3, slowMA: 6, fastType: "sma", slowType: "sma", signalType: "above" } },
      riskManagement: { stopType: "pct", stopLoss: 2, tpType: "none", takeProfit: 4, riskPerTrade: 2, maxDailyLoss: 1.2, maxConsecLosses: 99, pauseBars: 1 },
      capitalManagement: capital
    });
    const st = runSim(s, bars);
    if (!st.trades.length) throw new Error("no trades at all");
    const stops = st.trades.filter(t => t.reason === "stop-loss" && t.exitDate === "2026-03-01");
    if (!stops.length) throw new Error("expected stop-loss on crash day");
    const shorts = st.trades.filter(t => t.dir === -1 && t.entryDate === "2026-03-01");
    if (shorts.length) throw new Error("re-entered short on crash day despite daily loss limit");
  });
  run("Engine: all-losing metrics", () => {
    const curve = []; let e2 = 10000;
    for (let i = 0; i < 30; i++) { e2 *= 0.98; curve.push(["2026-06-" + String((i % 28) + 1).padStart(2, "0"), e2]); }
    const trades = [];
    for (let t = 0; t < 5; t++) trades.push({ pnl: -50 - t, pnlPct: -1, qty: 1, entry: 1000, holdBars: 3 });
    const m = computeMetrics(curve, trades, 10000);
    if (m.winRate !== 0) throw new Error("winRate=" + m.winRate);
    if (m.totalTrades !== 5) throw new Error("count");
    if (m.avgWinLoss !== 0) throw new Error("avgWinLoss=" + m.avgWinLoss);
  });
  run("Engine: compounding changes outcome", () => {
    const cs = []; let p = 1000;
    for (let i = 0; i < 120; i++) { p *= 1.006; cs.push(p); }
    const bars = mkBars(cs, { hw: 0.004, lw: 0.002 });
    const runC = comp => {
      const s = simpleStrategy(container, {
        strategyLogic: { type: "MA_CROSS", params: { fastMA: 5, slowMA: 15, fastType: "sma", slowType: "sma", signalType: "above" } },
        riskManagement: { stopType: "pct", stopLoss: 1.5, tpType: "trail", takeProfit: 3, trailActivate: 1, trailDist: 0.8, riskPerTrade: 1.5, maxDailyLoss: 20, maxConsecLosses: 9, pauseBars: 1 },
        capitalManagement: Object.assign({}, capital, { positionSizing: "percentage", positionSize: 30, maxPositionPct: 50, compounding: comp })
      });
      const st = runSim(s, bars);
      return st.cash;
    };
    const c1 = runC(true), c2 = runC(false);
    if (Math.abs(c1 - c2) < 1) throw new Error("compounding had no effect: " + c1 + " vs " + c2);
  });

  /* regime + parsing */
  run("Regime detector labels", () => {
    const up = []; let p = 1000;
    for (let i = 0; i < 200; i++) { p *= 1.004; up.push(p); }
    const rg = regimes(mkBars(up), 60);
    const bulls = rg.filter(r => r === "bull").length;
    if (bulls < rg.length * 0.6) throw new Error("bulls=" + bulls + "/" + rg.length);
  });
  run("CSV parser: headers + duplicates", () => {
    const csv = "Date,Open,High,Low,Close,Volume\n2026-01-02,100,101,99,100.5,1000\n2026-01-03,100.5,102,100,101,1200\n2026-01-03,1,1,1,1,1\n";
    const r = parseCSV(csv);
    if (!r.ok) throw new Error(r.msg);
    if (r.bars.length !== 2) throw new Error("bars=" + r.bars.length);
    if (r.warnings.length < 1) throw new Error("dup not warned");
  });
  run("XSS escaping", () => {
    const s1 = "<scr" + "ipt>alert(1)</scr" + "ipt>";
    if (U.esc(s1) !== "&lt;script&gt;alert(1)&lt;/script&gt;") throw new Error("not escaped: " + U.esc(s1));
    if (U.esc('"onclick="x') !== "&quot;onclick=&quot;x") throw new Error("attr escape failed");
  });
  run("Combination engine: AND consensus", () => {
    const A = createStrategy("A", "MA_CROSS", () => container.ids.next());
    A.strategyLogic.params = { fastMA: 5, slowMA: 10, fastType: "sma", slowType: "sma", signalType: "above" };
    const B = createStrategy("B", "RSI", () => container.ids.next());
    B.strategyLogic.params = { period: 14, overbought: 80, oversold: 20, mode: "reversion" };
    const combo = createStrategy("C", "MA_CROSS", () => container.ids.next());
    combo.combine = { enabled: true, memberIds: [A.id, B.id], weights: {}, logic: "AND", threshold: 0, seqWindow: 5 };
    const list = container.strategies.all();
    const len = list.length;
    list.push(A, B);
    container.strategies.repo.save(list);
    try {
      const cs = []; let p = 1000;
      for (let i = 0; i < 80; i++) { p *= 1.004; cs.push(p); }
      const bars = mkBars(cs);
      const evaluator = container.strategies.evaluator();
      const ctx = evaluator.makeContext(bars);
      const st = {};
      const sig = evaluator.evaluate(combo, ctx, 79, st);
      if (sig.dir !== 0) throw new Error("AND fired with neutral member");
    } finally {
      container.strategies.repo.save(list.slice(0, len));
    }
  });
  /* --- AI strategy: RSI level bands + bracket rules --- */
  const mkSeries = steps => { const cs = []; let p = 1000; steps.forEach(r => { p *= r; cs.push(p); }); return cs; };
  const neutralChop = n => { const a = []; for (let i = 0; i < n; i++) a.push(i % 2 ? 0.9984 : 1.0016); return a; };
  const bandBars = () => mkBars(mkSeries(neutralChop(40).concat(
    Array(12).fill(0.975),   // sell-off -> RSI < 30
    Array(20).fill(1.02)     // rally -> RSI > 70
  )), { hw: 0.006, lw: 0.006 });
  const reverseBandBars = () => mkBars(mkSeries(neutralChop(40).concat(
    Array(15).fill(1.02),    // rally -> RSI > 70
    Array(22).fill(0.978)    // drop -> RSI < 30
  )), { hw: 0.006, lw: 0.006 });
  const bandStrategy = (longOnly, side) => simpleStrategy(container, {
    name: "RSI band test",
    strategyLogic: { type: "RSI", params: { period: 14, overbought: 70, oversold: 30, mode: "bands", side: side || "long", longOnly: longOnly } },
    riskManagement: { stopType: "none", stopLoss: 2, stopATR: 2, tpType: "none", takeProfit: 4, trailActivate: 2, trailDist: 1.5, riskPerTrade: 1, maxDailyLoss: 99, maxConsecLosses: 99, pauseBars: 1 },
    capitalManagement: Object.assign({}, capital, { maxDrawdown: 99 })
  });

  run("RSI bands: buys below 30, sells above 70 (long only)", () => {
    const st = runSim(bandStrategy(true), bandBars());
    if (!st.trades.length) throw new Error("no trades taken");
    const t = st.trades[0];
    if (t.dir !== 1) throw new Error("first trade must be a long, dir=" + t.dir);
    if (String(t.src).indexOf("RSI<30") !== 0) throw new Error("entry src=" + t.src + " (expected RSI<30 buy)");
    if (t.reason !== "signal exit") throw new Error("exit reason=" + t.reason);
    if (String(t.exitSrc).indexOf("RSI>70") !== 0) throw new Error("exit src=" + t.exitSrc + " (expected RSI>70 sell/exit)");
    if (st.trades.some(x => x.dir === -1)) throw new Error("long-only mode opened a short");
  });
  run("RSI bands: longOnly off also shorts overbought", () => {
    const st = runSim(bandStrategy(false), bandBars());
    if (!st.trades.some(x => x.dir === -1)) throw new Error("expected a short entry on the overbought reading");
    if (!st.trades.some(x => x.reason === "signal reversal")) throw new Error("overbought should reverse into a short");
  });
  run("RSI bands reverse: shorts above 70, covers below 30", () => {
    const st = runSim(bandStrategy(true, "short"), reverseBandBars());
    if (!st.trades.length) throw new Error("no trades taken");
    const t = st.trades[0];
    if (t.dir !== -1) throw new Error("first trade must be a short, dir=" + t.dir);
    if (String(t.src).indexOf("RSI>70 short") !== 0) throw new Error("entry src=" + t.src);
    if (t.reason !== "signal exit") throw new Error("exit reason=" + t.reason);
    if (String(t.exitSrc).indexOf("RSI<30 cover/exit") !== 0) throw new Error("exit src=" + t.exitSrc);
    if (st.trades.some(x => x.dir === 1)) throw new Error("reverse mode opened a long");
  });
  run("RSI bands reverse: flipping off also goes long on oversold", () => {
    const st = runSim(bandStrategy(false, "short"), reverseBandBars());
    if (!st.trades.some(x => x.dir === 1)) throw new Error("expected a long flip on the oversold reading");
    if (!st.trades.some(x => x.reason === "signal reversal")) throw new Error("oversold should reverse into a long");
  });

  /* bracket helpers: stop the series on the bar that first reaches the band, so the
     next bars are the bounce we want to trade */
  const toBand = dir => {
    const cs = mkSeries(neutralChop(40));
    let p = cs[cs.length - 1];
    for (let i = 0; i < 60; i++) { p *= dir === "buy" ? 0.975 : 1.025; cs.push(p); }
    const R = rsi(cs, 14);
    const k = R.findIndex((v, i) => i > 20 && (dir === "buy" ? v < 30 : v > 70));
    if (k < 0) throw new Error("series never reached the " + dir + " band");
    return cs.slice(0, k + 1);
  };
  const extend = (cs, mult, n) => {
    let p = cs[cs.length - 1];
    for (let i = 0; i < n; i++) { p *= mult; cs.push(p); }
    return cs;
  };
  const bracketBars = (dir, after, n) => mkBars(extend(toBand(dir), after, n), { hw: 0.006, lw: 0.006 });
  const bracketStrategy = (over) => simpleStrategy(container, {
    name: "RSI bracket test",
    strategyLogic: { type: "RSI", params: { period: 14, overbought: 70, oversold: 30, mode: "bands", side: "both", longOnly: true, signalExit: false } },
    riskManagement: Object.assign({
      pipSize: 0.1, stopType: "pips", stopPips: 100, stopLoss: 2, stopATR: 2,
      tpType: "pct", takeProfit: 0.5, takeProfitPips: 500,
      shortTpType: "pips", shortTakeProfit: 4, shortTakeProfitPips: 500,
      trailActivate: 2, trailDist: 1.5, riskPerTrade: 1, maxDailyLoss: 99, maxConsecLosses: 99, pauseBars: 1
    }, over || {}),
    capitalManagement: Object.assign({}, capital, { maxDrawdown: 99 })
  });

  run("Bracket: long takes profit at +0.5%", () => {
    const st = runSim(bracketStrategy(), bracketBars("buy", 1.02, 4));
    const t = st.trades[0];
    if (!t) throw new Error("no trades");
    if (t.dir !== 1 || String(t.src).indexOf("RSI<30") !== 0) throw new Error("wrong entry: " + t.dir + " " + t.src);
    if (t.reason !== "take-profit") throw new Error("exit reason=" + t.reason);
    const want = t.entry * 1.005;
    if (Math.abs(t.exit - want) > 0.01) throw new Error("exit " + t.exit + " (expected ~" + want.toFixed(3) + ")");
  });
  run("Bracket: 100-pip stop fills 10 price units under a long", () => {
    const st = runSim(bracketStrategy(), bracketBars("buy", 0.98, 4));
    const t = st.trades[0];
    if (!t) throw new Error("no trades");
    if (t.dir !== 1) throw new Error("expected a long, dir=" + t.dir);
    if (t.reason !== "stop-loss") throw new Error("exit reason=" + t.reason);
    if (Math.abs((t.entry - t.exit) - 10) > 0.02) throw new Error("stop distance=" + (t.entry - t.exit).toFixed(3) + " (expected 10)");
  });
  run("Bracket: short uses its own 500-pip target, not the 0.5% long target", () => {
    const st = runSim(bracketStrategy(), bracketBars("sell", 0.94, 6));
    const t = st.trades.find(x => x.dir === -1);
    if (!t) throw new Error("no short taken");
    if (String(t.src).indexOf("RSI>70") !== 0) throw new Error("entry src=" + t.src);
    if (t.reason !== "take-profit") throw new Error("exit reason=" + t.reason);
    if (Math.abs((t.entry - t.exit) - 50) > 0.02) throw new Error("short target=" + (t.entry - t.exit).toFixed(3) + " (expected 50 = 500 pips of profit)");
    if (t.pnl <= 0) throw new Error("short target did not produce a profit: " + t.pnl);
  });
  run("Bracket: band signals never close a trade", () => {
    const bars = bracketBars("buy", 1.02, 8);
    const st = runSim(bracketStrategy({ tpType: "none", stopType: "none" }), bars);
    const t = st.trades[0];
    if (!t) throw new Error("no trades");
    if (t.reason !== "end of data") throw new Error("position closed by " + t.reason + " (expected it to run to the end)");
    const R = rsi(bars.map(b => b.c), 14);
    if (!R.slice(t.entryBar).some(v => v > 70)) throw new Error("series never went overbought — test proves nothing");
  });

  run("AI strategy 'RSI 30/70 Bracketed' carries the bracket rules", () => {
    const s = container.strategies.all().find(x => x.name === "RSI 30/70 Bracketed (AI)");
    if (!s) throw new Error("seeded bracket strategy missing");
    const p = s.strategyLogic.params, k = s.riskManagement;
    if (p.mode !== "bands" || p.side !== "both" || p.signalExit !== false) throw new Error("logic: " + JSON.stringify(p));
    if (p.oversold !== 30 || p.overbought !== 70) throw new Error("levels: " + JSON.stringify(p));
    if (k.stopType !== "pips" || k.stopPips !== 100 || k.pipSize !== 0.1) throw new Error("stop: " + JSON.stringify(k));
    if (k.tpType !== "pct" || k.takeProfit !== 0.5) throw new Error("long TP: " + JSON.stringify(k));
    if (k.shortTpType !== "pips" || k.shortTakeProfitPips !== 500) throw new Error("short TP: " + JSON.stringify(k));
    if (container.strategies.validate(s).length) throw new Error("seeded strategy invalid");
    if (!/pip|RSI|0\.5/i.test(composeStrategyHelp(s))) throw new Error("generated help does not describe the bracket");
    const legacy = container.strategies.all().filter(x => /Dip Buyer|Rally Fader/.test(x.name));
    if (legacy.length) throw new Error("superseded presets still present: " + legacy.map(x => x.name).join(", "));
  });
  run("Advisor offers the RSI bracket recommendation", () => {
    const recs = container.advisor.localRecommendations();
    const r = recs.find(x => (x.draft.strategyLogic.params || {}).mode === "bands");
    if (!r) throw new Error("no bracket recommendation");
    const p = r.draft.strategyLogic.params, k = r.draft.riskManagement;
    if (p.side !== "both" || p.signalExit !== false) throw new Error("logic: " + JSON.stringify(p));
    if (k.stopType !== "pips" || k.stopPips !== 100 || k.takeProfit !== 0.5 || k.shortTakeProfitPips !== 500) throw new Error("risk: " + JSON.stringify(k));
    if (container.strategies.validate(r.draft).length) throw new Error("draft invalid");
  });
  run("LLM JSON parser: fenced + trailing prose", () => {
    const txt = "Sure! Here you go:\n```json\n{\"name\":\"A\",\"strategyLogic\":{\"type\":\"RSI\",\"params\":{}}}\n```\nGood luck!";
    const p = parseLLMJSON(txt);
    if (!p.ok) throw new Error(p.error);
    if (p.value.name !== "A" || p.value.strategyLogic.type !== "RSI") throw new Error("wrong parse");
  });
  run("LLM JSON parser: nested strings with braces", () => {
    const p = parseLLMJSON('{"name":"x","desc":"weird } brace","params":{"a":1}}');
    if (!p.ok || p.value.params.a !== 1 || p.value.desc.indexOf("}") < 0) throw new Error("nested parse fail");
  });
  run("LLM JSON parser: garbage rejected", () => {
    const p = parseLLMJSON("Sorry, I cannot do that.");
    if (p.ok) throw new Error("should have failed");
  });
  run("Advisor: deterministic local recommendations", () => {
    const recs1 = container.advisor.localRecommendations();
    const recs2 = container.advisor.localRecommendations();
    if (recs1.length < 2) throw new Error("too few recs: " + recs1.length);
    if (JSON.stringify(recs1.map(r => r.draft.name)) !== JSON.stringify(recs2.map(r => r.draft.name))) throw new Error("not deterministic");
    recs1.forEach(r => {
      const errs = container.strategies.validate(r.draft);
      if (errs.length) throw new Error(r.draft.name + ": " + errs.join(";"));
    });
  });
  run("Advisor: tweak suggestions handle no-result", () => {
    const s = container.strategies.all()[0];
    const res = container.advisor.suggestTweaks(s.id);
    if (!res.ok) throw new Error(res.msg);
  });
  run("Yahoo parser: bars, null rows, duplicates", () => {
    const day = 86400;
    const fixture = {
      chart: { result: [{
        timestamp: [1000 + day, 1000 + day, 1000 + 2 * day],
        indicators: { quote: [{ open: [10, null, 12], high: [11, null, 13], low: [9, null, 11], close: [10.5, null, 12.5], volume: [100, null, 150] }] }
      }] }
    };
    const p = parseYahooChart(fixture);
    if (!p.ok) throw new Error(p.msg);
    if (p.bars.length !== 2) throw new Error("bars=" + p.bars.length + " (null/dup rows must be dropped)");
    if (p.bars[0].d > p.bars[1].d) throw new Error("not sorted");
    if (p.bars[0].c !== 10.5) throw new Error("close mismatch");
  });
  run("Yahoo parser: error envelope", () => {
    const p = parseYahooChart({ chart: { error: { description: "No data found" } } });
    if (p.ok) throw new Error("should fail");
    if (!/No data/.test(p.msg)) throw new Error("msg wrong: " + p.msg);
  });
  run("Yahoo url builder", () => {
    const u = buildYahooUrl("GC=F", "2y", "1d");
    if (u.indexOf("/chart/GC=F?") < 0 || u.indexOf("range=730d") < 0) throw new Error(u);
    if (u.indexOf("%3D") >= 0) throw new Error("symbol must not be percent-encoded: " + u);
    if (buildYahooUrl("^GSPC", "2y", "1d").indexOf("/chart/^GSPC?") < 0) throw new Error("caret symbol encoding");
    if (buildYahooUrl("X", "bogus", "1d").indexOf("range=730d") < 0) throw new Error("bad range fallback");
  });
  run("Yahoo timeframe: url, range clamp and dropdown options", () => {
    const u = buildYahooUrl("GC=F", "30d", "15m");
    if (u.indexOf("interval=15m") < 0 || u.indexOf("range=30d") < 0) throw new Error(u);
    if (buildYahooUrl("GC=F", "2y", "bogus").indexOf("interval=1d") < 0) throw new Error("bad interval fallback");
    if (buildYahooUrl("GC=F", "2y", "1d").indexOf("range=730d") < 0) throw new Error("legacy range not normalised");
    const cl = clampRange("1825d", "15m");
    if (!cl.clamped || cl.range !== "60d") throw new Error("5y+15m should clamp to 60d, got " + JSON.stringify(cl));
    if (clampRange("180d", "1d").clamped) throw new Error("daily 6 months must not clamp");
    if (maxRangeFor("60m") !== "730d") throw new Error("60m max range=" + maxRangeFor("60m"));
    const opts = rangesFor("1m").map(r => r.value);
    if (opts.indexOf("30d") >= 0 || opts.indexOf("7d") < 0) throw new Error("1m options: " + opts.join(","));
    if (rangesFor("1d").length !== RANGES.length) throw new Error("daily should offer every range");
    if (RANGES[0].value !== "1d" || RANGES[RANGES.length - 1].value !== "max") throw new Error("range list must span 1 day .. all time");
    if (normRange("5y") !== "1825d" || normRange("nonsense") !== "730d") throw new Error("normRange failed");
  });
  run("Yahoo parser: intraday keeps every bar, daily collapses the day", () => {
    const ts = [1792000000, 1792000900, 1792001800];
    const q = { open: [10, 11, 12], high: [11, 12, 13], low: [9, 10, 11], close: [10.5, 11.5, 12.5], volume: [1, 2, 3] };
    const fixture = { chart: { result: [{ meta: {}, timestamp: ts, indicators: { quote: [q] } }] } };
    const m15 = parseYahooChart(fixture, "15m");
    if (!m15.ok || m15.bars.length !== 3) throw new Error("intraday bars=" + (m15.bars && m15.bars.length));
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(m15.bars[0].d)) throw new Error("intraday label=" + m15.bars[0].d);
    if (!(m15.bars[0].d < m15.bars[2].d)) throw new Error("bars not time-sorted");
    const d1 = parseYahooChart(fixture, "1d");
    if (!d1.ok || d1.bars.length !== 1) throw new Error("daily should collapse to 1 bar, got " + (d1.bars && d1.bars.length));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d1.bars[0].d)) throw new Error("daily label=" + d1.bars[0].d);
  });
  run("Metrics: bars-per-year follows the timeframe", () => {
    if (periodsPerYear(["2026-01-02", "2026-01-05", "2026-01-06"]) !== 252) throw new Error("daily should be 252");
    const intra = periodsPerYear(["2026-10-16 14:00", "2026-10-16 14:15", "2026-10-16 14:30"]);
    if (intra !== 6552) throw new Error("15m bars/year=" + intra);
    if (periodsPerYear(["2026-01-31", "2026-03-31", "2026-05-31"]) !== 12) throw new Error("monthly should be 12");
  });
  run("Import: timeframe is stored with the dataset", () => {
    const bars = [
      { d: "2026-10-16 14:00", o: 10, h: 11, l: 9, c: 10.5, v: 100 },
      { d: "2026-10-16 14:15", o: 10.5, h: 11.5, l: 10, c: 11.2, v: 120 }
    ];
    const sym = container.market.importSymbol("GC=F", bars, { name: "t", source: "test", interval: "15m", symbol: "GC=F" });
    container.settings.set("symbol", sym);
    if (container.market.meta().interval !== "15m") throw new Error("interval not stored");
    if (container.market.count() !== 2) throw new Error("bars=" + container.market.count());
    const b = container.market.rangeBounds();
    if (!b || b.start !== "2026-10-16 14:00") throw new Error("range start=" + (b && b.start));
  });
  run("Markdown: structure & escaping", () => {
    const h = renderMarkdown("# Title\n\n- a\n- **b**\n\n| K | V |\n|---|---|\n| x | `1` |\n\n<script>alert(1)</scr" + "ipt>");
    if (h.indexOf("<h1>Title</h1>") < 0) throw new Error("heading missing: " + h.slice(0, 80));
    if (h.indexOf("<li><strong>b</strong></li>") < 0) throw new Error("bold list missing");
    if (h.indexOf("<table>") < 0 || h.indexOf("<code>1</code>") < 0) throw new Error("table/code missing");
    if (h.indexOf("<script>") >= 0) throw new Error("not escaped");
  });
  run("Markdown: fenced code block preserved", () => {
    const h = renderMarkdown("```js\nconst x = 1 < 2;\n```");
    if (h.indexOf("<pre><code>") < 0 || h.indexOf("&lt;") < 0) throw new Error(h.slice(0, 100));
  });
  run("Strategy help composer: default docs", () => {
    const s = container.strategies.create("Doc Test", "MA_CROSS");
    s.strategyLogic.params = { fastMA: 10, slowMA: 30, fastType: "sma", slowType: "sma", signalType: "cross" };
    const md = composeStrategyHelp(s, () => null);
    if (md.indexOf("# Doc Test") < 0) throw new Error("no title");
    if (md.indexOf("| Fast MA period | `10` |") < 0) throw new Error("param table missing");
    if (md.indexOf("## Risk management") < 0 || md.indexOf("## Capital management") < 0) throw new Error("sections missing");
  });
  run("Strategy save auto-writes help", () => {
    const s = container.strategies.create("Auto Help", "MACD");
    s.strategyLogic.params = { fast: 12, slow: 26, signal: 9, mode: "cross" };
    const saved = container.strategies.save(s);
    if (!saved.ok) throw new Error(saved.errors.join(";"));
    if (!s.helpMd || s.helpMd.indexOf("# Auto Help") < 0) throw new Error("helpMd not generated on save");
    container.strategies.remove(s.id);
  });
  run("Trendline: linear regression fit", () => {
    const vals = [];
    for (let i = 0; i < 120; i++) vals.push(1000 + i * 1.5);
    const lr = linregLine(vals, 60);
    const last = lr.line[lr.line.length - 1];
    if (Math.abs(last - vals[vals.length - 1]) > 1e-6) throw new Error("line end mismatch " + last);
    if (!(lr.slope[lr.slope.length - 1] > 1.49 && lr.slope[lr.slope.length - 1] < 1.51)) throw new Error("slope wrong");
  });
  run("Engine: buy above bullish trendline (rising market)", () => {
    const cs = [];
    let p = 1000;
    for (let i = 0; i < 220; i++) { p *= 1.0025; cs.push(p); }
    const bars = mkBars(cs, { hw: 0.003, lw: 0.003 });
    const s = simpleStrategy(container, {
      strategyLogic: { type: "TRENDLINE", params: { lookback: 40, mode: "dual", minSlopePct: 0.005, bufferPct: 0 } },
      riskManagement: { stopType: "pct", stopLoss: 1.5, tpType: "none", takeProfit: 4, riskPerTrade: 1, maxDailyLoss: 20, maxConsecLosses: 9, pauseBars: 1 },
      capitalManagement: Object.assign({}, capital, { maxPositionPct: 50 })
    });
    const st = runSim(s, bars);
    const longs = st.trades.filter(t => t.dir === 1);
    const shorts = st.trades.filter(t => t.dir === -1);
    if (!longs.length) throw new Error("no long trades in uptrend");
    if (shorts.length) throw new Error("unexpected shorts in uptrend");
  });
  run("Engine: sell below bearish trendline (falling market)", () => {
    const cs = [];
    let p = 2000;
    for (let i = 0; i < 220; i++) { p *= 0.9975; cs.push(p); }
    const bars = mkBars(cs, { hw: 0.003, lw: 0.003 });
    const s = simpleStrategy(container, {
      strategyLogic: { type: "TRENDLINE", params: { lookback: 40, mode: "dual", minSlopePct: 0.005, bufferPct: 0 } },
      riskManagement: { stopType: "pct", stopLoss: 1.5, tpType: "none", takeProfit: 4, riskPerTrade: 1, maxDailyLoss: 20, maxConsecLosses: 9, pauseBars: 1 },
      capitalManagement: Object.assign({}, capital, { maxPositionPct: 50 })
    });
    const st = runSim(s, bars);
    const shorts = st.trades.filter(t => t.dir === -1);
    const longs = st.trades.filter(t => t.dir === 1);
    if (!shorts.length) throw new Error("no short trades in downtrend");
    if (longs.length) throw new Error("unexpected longs in downtrend");
  });
  run("Seeded Trendline Follower (AI) exists", () => {
    const list = container.strategies.all();
    const tl = list.filter(s => s.strategyLogic && s.strategyLogic.type === "TRENDLINE");
    if (!tl.length) throw new Error("no TRENDLINE strategy seeded");
    const byName = list.filter(s => s.name === "Trendline Follower (AI)");
    if (!byName.length) throw new Error("named AI trendline missing");
  });
  run("Advisor recommends the trendline strategy", () => {
    const recs = container.advisor.localRecommendations();
    const hasTL = recs.some(r => r.draft.strategyLogic.type === "TRENDLINE");
    if (!hasTL) throw new Error("trendline rec missing");
  });
  run("Market: datasets stored per symbol (separate files)", () => {
    const m = container.market;
    const active = m.symbol();
    const beforeCount = m.count();
    const fake = [{ d: "2026-09-01", o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }];
    const saved = m.importSymbol("XAUUSD=X", fake, { name: "spot test" });
    if (saved !== "XAUUSD=X") throw new Error("importSymbol wrong");
    if (m.symbol() !== active) throw new Error("import changed active symbol");
    if (m.count() !== beforeCount) throw new Error("active dataset touched");
    container.settings.set("symbol", "XAUUSD=X");
    if (m.count() !== 1 || m.bars()[0].c !== 1.5) throw new Error("switched dataset not read");
    container.settings.set("symbol", active);
    if (m.count() !== beforeCount) throw new Error("active dataset lost after switch back");
    const files = m.datasetList();
    if (files.length < 2 || !files.some(f => f.symbol === "XAUUSD=X")) throw new Error("symbol files missing");
  });
  run("Backtest result records active symbol", () => {
    const sym = container.settings.get("symbol");
    const s = container.strategies.byId(container.strategies.all()[0].id);
    const bars = container.market.bars();
    return container.backtest.runAsync(s, bars, 0, Math.min(bars.length - 1, 600), { capital: 10000 })
      .then(r => { if (r.symbol !== sym) throw new Error("result symbol " + r.symbol + " != " + sym); });
  });
  run("Yahoo symbol list parser", () => {
    const fixture = { quotes: [
      { symbol: "GC=F", shortname: "Gold", exchange: "CMX" },
      { symbol: "GC=F", shortname: "dup" },
      { symbol: "BAD SYM" },
      { symbol: "XAUUSD=X", shortname: "Gold Spot" }
    ] };
    const p = parseYahooQuotes(fixture);
    if (!p.ok) throw new Error(p.msg);
    if (p.quotes.length !== 2) throw new Error("quotes=" + p.quotes.length);
    if (p.quotes[0].symbol !== "GC=F" || p.quotes[1].symbol !== "XAUUSD=X") throw new Error("order/symbol wrong");
  });
  run("Yahoo fallback list is usable", () => {
    if (FALLBACK_SYMBOLS.length < 20) throw new Error("too few: " + FALLBACK_SYMBOLS.length);
    const seen = {};
    FALLBACK_SYMBOLS.forEach(q => {
      if (!/^[A-Z0-9.\^=_-]+$/.test(q.symbol)) throw new Error("bad symbol: " + q.symbol);
      if (seen[q.symbol]) throw new Error("dup: " + q.symbol);
      seen[q.symbol] = 1;
    });
    if (!seen["GC=F"]) throw new Error("GC=F missing");
  });
  run("Yahoo search: proxy retry + fallback on total failure", () => {
    const fixture = { quotes: [{ symbol: "GC=F", shortname: "Gold", exchange: "CMX" }] };
    let n = 0;
    const okAdapter = new YahooFinanceAdapter({
      settings: { get: () => null }, timeoutMs: 50,
      fetchFn: async (url) => {
        n++;
        if (n < 3) throw new Error("HTTP 401");           // first routes fail
        if (String(url).indexOf("/get?url=") >= 0)         // wrapper route succeeds
          return { ok: true, json: async () => ({ contents: JSON.stringify(fixture) }) };
        return { ok: true, json: async () => fixture };
      }
    });
    return okAdapter.fetchSymbols("gold").then(res => {
      if (!res.ok || res.fallback) throw new Error("expected live result, got " + JSON.stringify(res).slice(0, 80));
      if (res.quotes[0].symbol !== "GC=F") throw new Error("wrong quotes");
    });
  });
  run("Yahoo search: built-in list when every route fails", () => {
    const bad = new YahooFinanceAdapter({
      settings: { get: () => null }, timeoutMs: 50,
      fetchFn: async () => { throw new Error("HTTP 401"); }
    });
    return bad.fetchSymbols("gold").then(res => {
      if (!res.ok || !res.fallback) throw new Error("expected fallback");
      if (res.quotes.length < 20) throw new Error("fallback too small");
      if (!/built-in/.test(res.msg)) throw new Error("missing notice: " + res.msg);
    });
  });
  run("Yahoo adapter: caches last live symbol list", async () => {
    const storeMap = {};
    const settingsStub = { get: k => (k in storeMap ? storeMap[k] : null), set: (k, v) => { storeMap[k] = v; } };
    const liveFetch = async () => ({ ok: true, status: 200, json: async () => ({ quotes: [{ symbol: "GC=F", shortname: "Gold", exchange: "CMX" }] }) });
    const a1 = new YahooFinanceAdapter({ settings: settingsStub, fetchFn: liveFetch, timeoutMs: 5000 });
    const r1 = await a1.fetchSymbols("gold");
    if (r1.source !== "live") throw new Error("expected live, got " + r1.source);
    if (!storeMap.yahoo_symbols_cache) throw new Error("live list was not cached");
    const a2 = new YahooFinanceAdapter({ settings: settingsStub, fetchFn: async () => { throw new Error("offline"); }, timeoutMs: 300 });
    const r2 = await a2.fetchSymbols("gold");
    if (r2.source !== "cache") throw new Error("expected cache, got " + r2.source);
    if (!r2.quotes.length || r2.quotes[0].symbol !== "GC=F") throw new Error("cached quotes wrong");
  });
  /* --- market data providers (Yahoo needs a relay; Twelve Data is direct) --- */
  run("Twelve Data: symbol mapping", () => {
    const cases = { "GC=F": "XAU/USD", "XAUUSD=X": "XAU/USD", "EURUSD=X": "EUR/USD", "BTC-USD": "BTC/USD", "^GSPC": "SPX", "AUDUSD=X": "AUD/USD" };
    Object.keys(cases).forEach(k => {
      const got = toTwelveSymbol(k);
      if (got !== cases[k]) throw new Error(k + " -> " + got + " (expected " + cases[k] + ")");
    });
    if (toTwelveInterval("60m") !== "1h") throw new Error("60m should map to 1h");
    if (toTwelveInterval("1wk") !== "1week") throw new Error("1wk should map to 1week");
    if (outputSize("1mo", "1m") !== 5000) throw new Error("intraday range should cap at 5000 bars");
    if (outputSize("5y", "1d") !== 1300) throw new Error("5y daily should ask for 1300 bars");
  });
  run("Twelve Data: parses, sorts and de-duplicates bars", () => {
    const r = parseTwelveSeries({ meta: { symbol: "XAU/USD" }, values: [
      { datetime: "2026-01-03", open: "4100.5", high: "4120", low: "4090", close: "4110.25" },
      { datetime: "2026-01-02", open: "4080", high: "4105", low: "4075", close: "4100.5" },
      { datetime: "2026-01-02", open: "1", high: "1", low: "1", close: "1" }
    ] });
    if (!r.ok || r.count !== 2) throw new Error("count=" + r.count + " " + (r.msg || ""));
    if (r.bars[0].d !== "2026-01-02") throw new Error("bars not sorted ascending");
    if (r.bars[1].c !== 4110.25) throw new Error("bad close " + r.bars[1].c);
  });
  run("Twelve Data: API errors surface the provider message", () => {
    const r = parseTwelveSeries({ code: 401, message: "bad key", status: "error" });
    if (r.ok || !/bad key/.test(r.msg)) throw new Error("expected the provider message, got " + JSON.stringify(r));
  });
  run("Yahoo routes: distinct, relay first, corsproxy only when keyed", () => {
    const mk = map => new YahooFinanceAdapter({ settings: { get: k => (k in map ? map[k] : null) }, fetchFn: async () => { throw new Error("x"); } });
    const plain = mk({})._attemptUrls("https://example.test/x").map(a => a.note);
    if (new Set(plain).size !== plain.length) throw new Error("duplicate routes: " + plain.join(", "));
    if (plain.some(n => /corsproxy/.test(n))) throw new Error("corsproxy must not run without a key");
    if (!/direct/.test(plain[0])) throw new Error("direct should be first without a relay");
    const relay = mk({ yahoo_proxy: "https://w.example/?url={url}" })._attemptUrls("https://example.test/x");
    if (relay[0].note !== "custom relay") throw new Error("relay must be attempted first");
    const keyed = mk({ yahoo_proxy_key: "abc" })._attemptUrls("https://example.test/x").map(a => a.note);
    if (!keyed.some(n => /corsproxy/.test(n))) throw new Error("keyed corsproxy missing: " + keyed.join(", "));
  });
  run("Yahoo: one download is capped by the total time budget", async () => {
    const slow = new YahooFinanceAdapter({
      settings: { get: () => null }, timeoutMs: 200, totalBudgetMs: 900,
      fetchFn: () => new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 500))
    });
    const t0 = Date.now();
    const r = await slow.fetchChart("GC=F", "5y", "1d");
    const ms = Date.now() - t0;
    if (r.ok) throw new Error("expected failure");
    if (ms > 4000) throw new Error("budget not enforced: " + ms + "ms");
    if (!r.detail) throw new Error("no route detail");
  });
  run("Download failure gives actionable advice", async () => {
    const a = new YahooFinanceAdapter({ settings: { get: () => null }, timeoutMs: 1000, fetchFn: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
    const r = await a.fetchChart("GC=F", "1mo");
    if (r.ok) throw new Error("download should have failed");
    if (!/Settings/.test(r.msg)) throw new Error("message is not actionable: " + r.msg);
    if (!r.detail) throw new Error("route detail missing");
  });
  run("Market data: routes to the selected provider, falls back, warns on missing key", async () => {
    const s1 = { get: k => ({ data_provider: "twelvedata", twelvedata_key: "k" })[k] || null };
    const yahooFail = { fetchChart: async () => ({ ok: false, msg: "yahoo down" }) };
    const twelveOk = { fetchChart: async () => ({ ok: true, count: 1, bars: [{ d: "2026-01-02", o: 1, h: 1, l: 1, c: 1, v: 0 }], source: "Twelve Data", provider: "twelvedata" }) };
    const r1 = await new MarketDataAdapter({ settings: s1, yahoo: yahooFail, twelve: twelveOk }).fetchChart("GC=F", "1mo");
    if (!r1.ok || r1.provider !== "twelvedata") throw new Error("did not route to Twelve Data");

    const s2 = { get: k => ({ data_provider: "yahoo" })[k] || null };
    const yahooOk = { fetchChart: async () => ({ ok: true, count: 2, bars: [], provider: "yahoo" }) };
    const r2 = await new MarketDataAdapter({ settings: s2, yahoo: yahooOk, twelve: twelveOk }).fetchChart("GC=F", "1mo");
    if (!r2.ok || r2.provider !== "yahoo") throw new Error("did not route to Yahoo");

    const s2b = { get: k => ({ data_provider: "yahoo", twelvedata_key: "k" })[k] || null };
    const r2b = await new MarketDataAdapter({ settings: s2b, yahoo: yahooFail, twelve: twelveOk }).fetchChart("GC=F", "1mo");
    if (!r2b.ok || r2b.provider !== "twelvedata") throw new Error("Yahoo failure should fall back to a saved Twelve Data key");

    const s3 = { get: k => ({ data_provider: "twelvedata" })[k] || null };
    const noKey = new TwelveDataAdapter({ settings: { get: () => "" }, fetchFn: async () => { throw new Error("must not call the network"); } });
    const r3 = await new MarketDataAdapter({ settings: s3, yahoo: yahooFail, twelve: noKey }).fetchChart("GC=F", "1mo");
    if (r3.ok || !/API key/.test(r3.msg)) throw new Error("missing-key message wrong: " + r3.msg);
  });
  run("Symbol refresh: stale triggers once, fresh skips", async () => {
    let calls = 0;
    const map = { yahoo_symbols_cache: { at: Date.now() - 25 * 3600000, quotes: ["old"] } };
    const settings = { get: k => (k in map ? map[k] : null), set: (k, v) => { map[k] = v; } };
    const yahoo = {
      fetchSymbols: async () => {
        calls++;
        map.yahoo_symbols_cache = { at: Date.now(), quotes: ["GC=F"] };
        return { ok: true, source: "live", quotes: ["GC=F"] };
      }
    };
    const svc = new SymbolRefreshService({ yahoo, settings, log: { add: () => {} } });
    const r1 = await svc.maybeRefresh(24);
    if (!r1.ok || calls !== 1) throw new Error("stale cache should refresh once (calls=" + calls + ")");
    const r2 = await svc.maybeRefresh(24);
    if (!r2.skipped || calls !== 1) throw new Error("fresh cache must skip (calls=" + calls + ")");
  });
  run("Snapshot: reads the committed daily file", () => {
    const p = parseSnapshot({ symbol: "GC=F", fetchedAt: "2026-10-20T05:17:00Z",
      bars: [{ d: "2026-10-19", o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }, { d: "2026-10-18", o: 1, h: 2, l: 0.5, c: 1.2, v: 9 }] });
    if (!p.ok || p.count !== 2) throw new Error("parse failed: " + (p.msg || ""));
    if (p.bars[0].d !== "2026-10-18") throw new Error("bars not sorted");
    if (p.meta.snapshotAt !== "2026-10-20T05:17:00Z") throw new Error("snapshot timestamp lost");
    if (parseSnapshot({ bars: [] }).ok) throw new Error("empty snapshot accepted");
    if (parseSnapshot(null).ok) throw new Error("null snapshot accepted");
    if (parseSnapshot({ bars: [{ d: "x", o: "a" }] }).ok) throw new Error("invalid bars accepted");
    if (snapshotPath("GC=F") !== "data/GC_F.json") throw new Error(snapshotPath("GC=F"));
    if (snapshotPath("^GSPC") !== "data/_GSPC.json") throw new Error(snapshotPath("^GSPC"));
  });
  run("Snapshot: daily import uses the same-origin file, no proxy", async () => {
    const calls = [];
    const y = new YahooFinanceAdapter({ settings: { get: () => null, set() {} }, fetchFn: async (url) => {
      calls.push(url);
      if (String(url).indexOf("data/") >= 0) {
        return { ok: true, status: 200, json: async () => ({ symbol: "GC=F", fetchedAt: "2026-10-20T05:17:00Z", bars: [{ d: "2026-10-19", o: 1, h: 2, l: 0.5, c: 1.5, v: 1 }] }) };
      }
      throw new Error("network blocked");
    } });
    const r = await y.fetchChart("GC=F", "5y", "1d");
    if (!r.ok) throw new Error(r.msg);
    if (calls.length !== 1) throw new Error("made " + calls.length + " requests, expected 1 (snapshot only)");
    if (!/snapshot/.test(r.source)) throw new Error("source=" + r.source);
    if (!r.snapshotAt) throw new Error("snapshot time missing");
  });
  run("Snapshot: intraday checks its own file, then goes live", async () => {
    const calls = [];
    const y = new YahooFinanceAdapter({ settings: { get: () => null, set() {} }, fetchFn: async (url) => {
      calls.push(String(url));
      if (String(url).indexOf("data/") >= 0) return { ok: false, status: 404, json: async () => ({}) };
      if (String(url).indexOf("/v8/finance/chart/") >= 0 && String(url).indexOf("interval=15m") >= 0) {
        return { ok: true, status: 200, json: async () => ({ chart: { result: [{ meta: {}, timestamp: [1700000000], indicators: { quote: [{ open: [1], high: [2], low: [0.5], close: [1.5], volume: [3] }] } }] } }) };
      }
      throw new Error("blocked");
    } });
    const r = await y.fetchChart("GC=F", "30d", "15m");
    if (!r.ok) throw new Error(r.msg);
    if (!/_15m\.json/.test(calls[0] || "")) throw new Error("first call was " + calls[0] + " (expected the 15m snapshot)");
    if (calls.some(c => /GC_F\.json$/.test(c))) throw new Error("intraday must not read the daily snapshot");
  });
  run("Snapshot: failure names CORS, the snapshot and the fallbacks", async () => {
    const y = new YahooFinanceAdapter({ settings: { get: () => null, set() {} }, fetchFn: async () => { throw new TypeError("Failed to fetch"); } });
    const r = await y.fetchChart("GC=F", "5y", "1d");
    if (r.ok) throw new Error("should fail");
    if (!/CORS/.test(r.msg)) throw new Error("message not actionable: " + r.msg);
    if (!/snapshot/i.test(r.msg)) throw new Error("message should mention the snapshot: " + r.msg);
    if (!r.detail) throw new Error("no route detail for debugging");
  });
  const snapPayload = n => {
    const bars = []; const end = Date.UTC(2026, 9, 20);
    for (let i = n - 1; i >= 0; i--) bars.push({ d: new Date(end - i * 864e5).toISOString().slice(0, 10), o: 1000 + i, h: 1002 + i, l: 998 + i, c: 1001 + i, v: 10 });
    return { symbol: "GC=F", fetchedAt: "2026-10-20T05:17:00Z", range: "10y", bars };
  };
  run("Snapshot: history is trimmed to the requested range", async () => {
    const y = new YahooFinanceAdapter({ settings: { get: () => null, set() {} }, fetchFn: async url => {
      if (String(url).indexOf("data/") >= 0) return { ok: true, status: 200, json: async () => snapPayload(400) };
      throw new Error("blocked");
    } });
    const d30 = await y.fetchChart("GC=F", "30d", "1d");
    if (!d30.ok) throw new Error(d30.msg);
    if (d30.count !== 30) throw new Error("30d returned " + d30.count + " bars");
    if (d30.fullCount !== 400) throw new Error("fullCount=" + d30.fullCount);
    if (d30.bars[d30.bars.length - 1].d !== "2026-10-20") throw new Error("last bar=" + d30.bars[d30.bars.length - 1].d);
    if (d30.range !== "30d") throw new Error("range=" + d30.range);
    const d1 = await y.fetchChart("GC=F", "1d", "1d");
    if (d1.count !== 1) throw new Error("1d returned " + d1.count + " bars");
    const all = await y.fetchChart("GC=F", "max", "1d");
    if (all.count !== 400) throw new Error("max returned " + all.count + " bars");
    const ytd = await y.fetchChart("GC=F", "ytd", "1d");
    if (!ytd.ok || ytd.bars[0].d.slice(0, 4) !== "2026" || ytd.count >= 400) throw new Error("ytd bars=" + ytd.count + " first=" + (ytd.bars[0] || {}).d);
  });
  run("Snapshot: a symbol with no snapshot says so and names the fix", async () => {
    const y = new YahooFinanceAdapter({ settings: { get: () => null, set() {} }, fetchFn: async url => {
      if (String(url).indexOf("data/") >= 0) return { ok: false, status: 404, json: async () => ({}) };
      throw new TypeError("Failed to fetch");
    } });
    const r = await y.fetchChart("NQ=F", "1y", "1d");
    if (r.ok) throw new Error("should fail");
    if (!/no bundled snapshot/i.test(r.msg)) throw new Error("message should name the missing snapshot: " + r.msg);
    if (!/relay|Twelve Data/i.test(r.msg)) throw new Error("message should name the fix: " + r.msg);
    if (!/NQ=F/.test(r.msg)) throw new Error("message should name the symbol: " + r.msg);
    if (!/no snapshot/i.test(r.detail || "")) throw new Error("detail should record the 404: " + r.detail);
  });
  run("Snapshot: intraday files are per interval and honour the window", async () => {
    if (snapshotPath("GC=F", "60m") !== "data/GC_F_60m.json") throw new Error("path=" + snapshotPath("GC=F", "60m"));
    if (snapshotPath("GC=F", "1d") !== "data/GC_F.json") throw new Error("daily path=" + snapshotPath("GC=F", "1d"));
    const mkHourly = n => {
      const bars = []; const end = Date.UTC(2026, 9, 20, 21);
      for (let i = n - 1; i >= 0; i--) {
        const t = new Date(end - i * 3600e3).toISOString().slice(0, 16).replace("T", " ");
        bars.push({ d: t, o: 4000 + i, h: 4002 + i, l: 3998 + i, c: 4001 + i, v: 5 });
      }
      return { symbol: "GC=F", interval: "60m", fetchedAt: "2026-10-20T21:30:00Z", bars };
    };
    const seen = [];
    const y = new YahooFinanceAdapter({ settings: { get: () => null, set() {} }, fetchFn: async url => {
      seen.push(String(url));
      if (String(url).indexOf("GC_F_60m.json") >= 0) return { ok: true, status: 200, json: async () => mkHourly(24 * 30) };
      return { ok: false, status: 404, json: async () => ({}) };
    } });
    const r = await y.fetchChart("GC=F", "5d", "60m");
    if (!r.ok) throw new Error(r.msg);
    if (r.interval !== "60m") throw new Error("interval=" + r.interval);
    if (!/GC_F_60m\.json/.test(seen[0] || "")) throw new Error("first request was " + seen[0]);
    /* "5d" is a 7-calendar-day window, so ~168 hourly bars */
    if (r.count < 160 || r.count > 172) throw new Error("5d of hourly bars = " + r.count + " (expected ~168)");
    if (r.bars[0].d.length < 16) throw new Error("intraday label lost its time: " + r.bars[0].d);
  });
  run("Snapshot: a missing intraday snapshot names the interval and the fix", async () => {
    const y = new YahooFinanceAdapter({ settings: { get: () => null, set() {} }, fetchFn: async url => {
      if (String(url).indexOf("data/") >= 0) return { ok: false, status: 404, json: async () => ({}) };
      throw new TypeError("Failed to fetch");
    } });
    const r = await y.fetchChart("GC=F", "5d", "15m");
    if (r.ok) throw new Error("should fail");
    if (!/no bundled 15m snapshot/i.test(r.msg)) throw new Error("msg=" + r.msg);
    if (!/relay|Twelve Data/i.test(r.msg)) throw new Error("msg should name the fix: " + r.msg);
    if (!/Yahoo data snapshot/i.test(r.msg)) throw new Error("msg should name the workflow: " + r.msg);
  });
  run("Adapter: an aborted route reads as a timeout, not a raw abort", async () => {
    const y = new YahooFinanceAdapter({ settings: { get: () => null, set() {} }, timeoutMs: 2000, fetchFn: async url => {
      if (String(url).indexOf("data/") >= 0) return { ok: false, status: 404, json: async () => ({}) };
      const e = new Error("signal is aborted without reason"); e.name = "AbortError"; throw e;
    } });
    const r = await y.fetchChart("NQ=F", "1y", "1d");
    if (r.ok) throw new Error("should fail");
    if (!/timed out after 2s/.test(r.detail || "")) throw new Error("detail=" + r.detail);
    if (/without reason/.test(r.detail || "")) throw new Error("raw abort leaked: " + r.detail);
  });
  run("Rate limiting: lock after 5 fails", () => {
    for (let i = 0; i < 5; i++) container.auth.login("viewer", "wrongpass1");
    const sixth = container.auth.login("viewer", "wrongpass1");
    if (sixth.locked !== true) throw new Error("not locked after 5 fails");
  });
  return results;
}
