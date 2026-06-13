"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  buildCatalogPricing,
  resolvePricing,
  computeCostUsd,
  extractClaudeUsage,
  extractCodexUsage,
  dayKeyFor,
  startOfDayMs,
  computeBurnRate,
  weekStartDayKey,
} = require("./usage-cost");

const SCAN_INTERVAL_MS = 5 * 60 * 1000;
const HISTORY_WRITE_MIN_INTERVAL_MS = 5 * 60 * 1000;
const HISTORY_KEEP_DAYS = 120;
const BURN_SAMPLE_WINDOW_MS = 65 * 60 * 1000;
const PRICING_RELOAD_MS = 6 * 60 * 60 * 1000;
// CodexBar caches the public models.dev catalog here; we reuse it for
// fresh pricing and fall back to the static table when absent.
const MODELS_DEV_CACHE = path.join(
  os.homedir(),
  "Library", "Caches", "CodexBar", "model-pricing", "models-dev-v1.json"
);

// Incrementally aggregates today's AI usage cost from Claude Code
// transcripts (~/.claude/projects/**/*.jsonl) and Codex rollout logs
// (~/.codex/sessions/**/*.jsonl). Files are tailed by byte offset so
// steady-state scans only read appended lines.
//
// ctx: {
//   claudeProjectsDir?, codexSessionsDir?, modelsDevCachePath?,  // test seams
//   log?(msg), onUpdate?(summary), now?() => Date,
// }
module.exports = function initUsageCostAggregator(ctx = {}) {
  const log = typeof ctx.log === "function" ? ctx.log : () => {};
  const now = typeof ctx.now === "function" ? ctx.now : () => new Date();
  const claudeDir = ctx.claudeProjectsDir || path.join(os.homedir(), ".claude", "projects");
  const codexDir = ctx.codexSessionsDir || path.join(os.homedir(), ".codex", "sessions");
  const pricingPath = ctx.modelsDevCachePath || MODELS_DEV_CACHE;
  const historyPath = ctx.historyPath || path.join(os.homedir(), ".clawd", "usage-history.json");

  let catalogPricing = null;
  let pricingLoadedAt = 0;
  let timer = null;
  let scanning = false;

  // dayKey the running totals belong to; rolls over at local midnight.
  let dayKey = null;
  let dayStartMs = 0;
  let totals = null;
  // path -> { offset, model, carry } ; carry holds a trailing partial line.
  let fileCursors = new Map();
  let seenKeys = new Set();
  // Rolling spend samples for burn-rate estimation: [{tMs, spentUsd}].
  let burnSamples = [];
  // Persistent per-day history: {days: {"2026-06-12": {spentUsd, byAgent}}}.
  let history = null;
  let lastHistoryWriteMs = 0;

  function loadHistory() {
    if (history) return history;
    try {
      const parsed = JSON.parse(fs.readFileSync(historyPath, "utf8"));
      history = parsed && typeof parsed === "object" && parsed.days && typeof parsed.days === "object"
        ? parsed
        : { days: {} };
    } catch (_err) {
      history = { days: {} };
    }
    return history;
  }

  function persistHistory(force = false) {
    if (!totals || !dayKey) return;
    const nowMs = now().getTime();
    if (!force && nowMs - lastHistoryWriteMs < HISTORY_WRITE_MIN_INTERVAL_MS) return;
    const h = loadHistory();
    h.days[dayKey] = {
      spentUsd: round2(totals.spentUsd),
      byAgent: { claude: round2(totals.byAgent.claude), codex: round2(totals.byAgent.codex) },
    };
    // Prune entries beyond the retention horizon (lexicographic dayKeys sort).
    const keys = Object.keys(h.days).sort();
    while (keys.length > HISTORY_KEEP_DAYS) delete h.days[keys.shift()];
    try {
      fs.mkdirSync(path.dirname(historyPath), { recursive: true });
      fs.writeFileSync(historyPath, JSON.stringify(h));
      lastHistoryWriteMs = nowMs;
    } catch (err) {
      log(`usage: history write failed: ${err && err.message}`);
    }
  }

  // Sum of spend for the current week (Monday-based), today included.
  function getWeekToDateUsd() {
    if (!totals) return 0;
    const today = now();
    const fromKey = weekStartDayKey(today);
    const h = loadHistory();
    let sum = 0;
    for (const [key, entry] of Object.entries(h.days)) {
      if (key >= fromKey && key < dayKey && entry && Number.isFinite(Number(entry.spentUsd))) {
        sum += Number(entry.spentUsd);
      }
    }
    return round2(sum + totals.spentUsd);
  }

  function recordBurnSample() {
    if (!totals) return;
    const tMs = now().getTime();
    burnSamples.push({ tMs, spentUsd: totals.spentUsd });
    while (burnSamples.length && tMs - burnSamples[0].tMs > BURN_SAMPLE_WINDOW_MS) {
      burnSamples.shift();
    }
  }

  function getBurnRatePerHour() {
    return computeBurnRate(burnSamples);
  }

  function resetDay(date) {
    dayKey = dayKeyFor(date);
    dayStartMs = startOfDayMs(date);
    totals = { spentUsd: 0, byAgent: { claude: 0, codex: 0 }, entries: 0, unpricedModels: [] };
    fileCursors = new Map();
    seenKeys = new Set();
  }

  function ensurePricing() {
    const nowMs = now().getTime();
    if (catalogPricing && nowMs - pricingLoadedAt < PRICING_RELOAD_MS) return;
    pricingLoadedAt = nowMs;
    try {
      const parsed = JSON.parse(fs.readFileSync(pricingPath, "utf8"));
      catalogPricing = buildCatalogPricing(parsed);
      if (catalogPricing) log(`usage: pricing catalog loaded (${Object.keys(catalogPricing).length} models)`);
    } catch (_err) {
      catalogPricing = null; // static fallback in resolvePricing
    }
  }

  function listJsonlFiles(rootDir, sinceMs) {
    const out = [];
    const stack = [rootDir];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_err) {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          let stat;
          try {
            stat = fs.statSync(full);
          } catch (_err) {
            continue;
          }
          // A file whose last write predates today cannot contain
          // today's entries; skip it entirely.
          if (stat.mtimeMs >= sinceMs) out.push({ path: full, size: stat.size });
        }
      }
    }
    return out;
  }

  function readAppended(file) {
    let cursor = fileCursors.get(file.path);
    if (!cursor || file.size < cursor.offset) {
      cursor = { offset: 0, model: "", carry: "" };
      fileCursors.set(file.path, cursor);
    }
    if (file.size === cursor.offset) return null;
    let fd = null;
    try {
      fd = fs.openSync(file.path, "r");
      const length = file.size - cursor.offset;
      const buf = Buffer.alloc(length);
      const bytesRead = fs.readSync(fd, buf, 0, length, cursor.offset);
      cursor.offset += bytesRead;
      return cursor.carry + buf.toString("utf8", 0, bytesRead);
    } catch (_err) {
      return null;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_e) {}
      }
    }
  }

  function consumeRecord(record, agentKey) {
    if (!record || record.timestampMs < dayStartMs) return;
    if (record.dedupKey) {
      if (seenKeys.has(record.dedupKey)) return;
      seenKeys.add(record.dedupKey);
    }
    const pricing = resolvePricing(record.model, catalogPricing);
    if (!pricing) {
      if (!totals.unpricedModels.includes(record.model)) {
        totals.unpricedModels.push(record.model);
        log(`usage: no pricing for model "${record.model}", entries skipped`);
      }
      return;
    }
    const cost = computeCostUsd(record.tokens, pricing);
    totals.spentUsd += cost;
    totals.byAgent[agentKey] += cost;
    totals.entries += 1;
  }

  function scanClaudeFile(file) {
    const text = readAppended(file);
    if (text === null) return;
    const cursor = fileCursors.get(file.path);
    const lastNewline = text.lastIndexOf("\n");
    cursor.carry = lastNewline === -1 ? text : text.slice(lastNewline + 1);
    const body = lastNewline === -1 ? "" : text.slice(0, lastNewline);
    for (const line of body.split("\n")) {
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (_err) {
        continue;
      }
      consumeRecord(extractClaudeUsage(entry), "claude");
    }
  }

  function scanCodexFile(file) {
    const text = readAppended(file);
    if (text === null) return;
    const cursor = fileCursors.get(file.path);
    const lastNewline = text.lastIndexOf("\n");
    cursor.carry = lastNewline === -1 ? text : text.slice(lastNewline + 1);
    const body = lastNewline === -1 ? "" : text.slice(0, lastNewline);
    for (const line of body.split("\n")) {
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (_err) {
        continue;
      }
      // Track the active model from turn_context lines as they stream by.
      const payload = entry && entry.payload;
      if (payload && typeof payload === "object" && typeof payload.model === "string" && payload.model) {
        cursor.model = payload.model;
      }
      consumeRecord(extractCodexUsage(entry, cursor.model), "codex");
    }
  }

  function scanOnce() {
    if (scanning) return getSummary();
    scanning = true;
    try {
      const today = now();
      if (dayKeyFor(today) !== dayKey) {
        // Finalize the closing day in history before totals reset.
        persistHistory(true);
        resetDay(today);
        burnSamples = [];
      }
      ensurePricing();
      for (const file of listJsonlFiles(claudeDir, dayStartMs)) scanClaudeFile(file);
      for (const file of listJsonlFiles(codexDir, dayStartMs)) scanCodexFile(file);
      recordBurnSample();
      persistHistory();
    } catch (err) {
      log(`usage: scan failed: ${err && err.message}`);
    } finally {
      scanning = false;
    }
    const summary = getSummary();
    if (typeof ctx.onUpdate === "function") {
      try { ctx.onUpdate(summary); } catch (_err) {}
    }
    return summary;
  }

  function getSummary() {
    if (!totals) return null;
    return {
      dayKey,
      spentUsd: round2(totals.spentUsd),
      byAgent: {
        claude: round2(totals.byAgent.claude),
        codex: round2(totals.byAgent.codex),
      },
      entries: totals.entries,
      unpricedModels: totals.unpricedModels.slice(),
      updatedAt: now().getTime(),
    };
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  function start() {
    if (timer) return;
    scanOnce();
    timer = setInterval(scanOnce, SCAN_INTERVAL_MS);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    persistHistory(true);
  }

  // Last N days of history (today included), oldest first:
  // [{dayKey, spentUsd, byAgent}].
  function getRecentDays(count = 7) {
    const h = loadHistory();
    const merged = { ...h.days };
    if (totals && dayKey) {
      merged[dayKey] = {
        spentUsd: round2(totals.spentUsd),
        byAgent: { claude: round2(totals.byAgent.claude), codex: round2(totals.byAgent.codex) },
      };
    }
    return Object.keys(merged).sort().slice(-count)
      .map((key) => ({ dayKey: key, ...merged[key] }));
  }

  resetDay(now());

  return { start, stop, scanOnce, getSummary, getWeekToDateUsd, getBurnRatePerHour, getRecentDays };
};
