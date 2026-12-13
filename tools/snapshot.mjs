#!/usr/bin/env node
/* tools/snapshot.mjs — fetch Yahoo bars server-side (no CORS) and write
   data/<slug>.json (daily) or data/<slug>_<interval>.json (intraday) plus a merged
   data/index.json, so the static site can import without a proxy.

   Run locally: node tools/snapshot.mjs "GC=F,XAUUSD=X" 5y
                node tools/snapshot.mjs "GC=F" 1y 60m
   Env: SYMBOLS (comma list), RANGE (1d|5d|1mo|...|10y|max), INTERVAL (1d|60m|30m|...), OUT_DIR */
"use strict";
import { mkdir, writeFile, readdir, unlink } from "node:fs/promises";
import { buildYahooUrl, parseYahooChart } from "../js/adapters/yahoo-adapter.js";

const DEFAULT_SYMBOLS = ["GC=F", "MGC=F", "GLD", "SI=F", "CL=F", "ES=F", "BTC-USD", "EURUSD=X"];
const symbols = String(process.env.SYMBOLS || process.argv[2] || "")
  .split(",").map(s => s.trim()).filter(Boolean);
const list = symbols.length ? symbols : DEFAULT_SYMBOLS;
const range = String(process.env.RANGE || process.argv[3] || "10y").trim();
const interval = String(process.env.INTERVAL || process.argv[4] || "1d").trim();
const outDir = process.env.OUT_DIR || "data";
const slug = s => String(s).replace(/[^A-Za-z0-9._-]/g, "_");
const fileFor = symbol => slug(symbol) + (interval === "1d" ? "" : "_" + interval) + ".json";

const entries = [];
await mkdir(outDir, { recursive: true });

for (const symbol of list) {
  const url = buildYahooUrl(symbol, range, interval);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; StrategyLab snapshot)" },
      signal: AbortSignal.timeout(30000)
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const parsed = parseYahooChart(await r.json(), interval);
    if (!parsed.ok) throw new Error(parsed.msg);
    const file = fileFor(symbol);
    const payload = {
      symbol, interval, fetchedAt: new Date().toISOString(), range,
      source: "Yahoo Finance chart API (server-side snapshot)",
      count: parsed.bars.length,
      first: parsed.bars[0].d, last: parsed.bars[parsed.bars.length - 1].d,
      bars: parsed.bars
    };
    await writeFile(outDir + "/" + file, JSON.stringify(payload));
    entries.push({ symbol, file, interval, count: payload.count, first: payload.first, last: payload.last });
    console.log("ok   " + symbol + " " + interval + "  " + payload.count + " bars  " + payload.first + " -> " + payload.last);
  } catch (e) {
    console.error("fail " + symbol + "  " + (e.message || e));
  }
}

if (!entries.length) {
  console.error("No symbol could be snapshotted — leaving the previous data/ untouched.");
  process.exit(1);
}

/* drop files for symbols we no longer snapshot, but keep anything hand-added */
const keep = new Set(entries.map(e => e.file));
const { readFile } = await import("node:fs/promises");
for (const f of await readdir(outDir)) {
  if (!f.endsWith(".json") || f === "index.json" || keep.has(f)) continue;
  const raw = await readFile(outDir + "/" + f, "utf8").catch(() => null);
  let old = null;
  try { old = JSON.parse(raw); } catch (e) { old = null; }
  if (!old || !old.symbol) continue;
  /* only drop stale files from the same interval and the same symbol set */
  if ((old.interval || "1d") !== interval) continue;
  if (list.some(s => fileFor(s) === f)) await unlink(outDir + "/" + f);
}

/* merge with whatever other intervals are already published */
let prev = { symbols: [] };
try { prev = JSON.parse(await readFile(outDir + "/index.json", "utf8")); } catch (e) { prev = { symbols: [] }; }
const merged = (prev.symbols || []).filter(x => x && x.symbol && (x.interval || "1d") !== interval).concat(entries);
merged.sort((a, b) => (a.symbol + (a.interval || "1d")).localeCompare(b.symbol + (b.interval || "1d")));

await writeFile(outDir + "/index.json", JSON.stringify({
  generatedAt: new Date().toISOString(),
  range,
  symbols: merged
}, null, 2));
console.log("wrote " + outDir + "/index.json with " + merged.length + " entr" + (merged.length === 1 ? "y" : "ies"));
