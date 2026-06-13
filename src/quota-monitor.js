"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

// Reads account quota (rate-limit window) snapshots that CodexBar
// persists to disk. This is an optional data source: when CodexBar is
// not installed (or its private format changes) every read degrades to
// null and the quota-warning feature silently disappears.
//
// File shape (CodexBar history v1, observed 2026-06):
//   { accounts: {<key>: [window...]}, unscoped: [window...], version }
//   window = { name, windowMinutes, entries: [{capturedAt, resetsAt, usedPercent}] }

const CODEXBAR_HISTORY_DIR = path.join(
  os.homedir(),
  "Library", "Application Support", "com.steipete.codexbar", "history"
);

// Snapshots older than this are treated as stale (CodexBar not running).
const MAX_AGE_MS = 3 * 60 * 60 * 1000;

function parseWindows(raw) {
  const out = [];
  const groups = [];
  if (Array.isArray(raw && raw.unscoped)) groups.push(raw.unscoped);
  if (raw && raw.accounts && typeof raw.accounts === "object") {
    for (const value of Object.values(raw.accounts)) {
      if (Array.isArray(value)) groups.push(value);
    }
  }
  for (const windows of groups) {
    for (const win of windows) {
      if (!win || typeof win !== "object" || !Array.isArray(win.entries)) continue;
      const last = win.entries[win.entries.length - 1];
      if (!last || typeof last !== "object") continue;
      const usedPercent = Number(last.usedPercent);
      const capturedAtMs = Date.parse(last.capturedAt || "");
      if (!Number.isFinite(usedPercent) || !Number.isFinite(capturedAtMs)) continue;
      const resetsAtMs = Number.isFinite(Date.parse(last.resetsAt || "")) ? Date.parse(last.resetsAt) : null;
      out.push({
        name: typeof win.name === "string" ? win.name : "",
        windowMinutes: Number(win.windowMinutes) || null,
        usedPercent: Math.max(0, Math.min(100, usedPercent)),
        capturedAtMs,
        resetsAtMs,
        exhaustEtaMs: estimateExhaustEta(win.entries, resetsAtMs),
      });
    }
  }
  return out;
}

// Linear estimate of when a quota window hits 100%, from the slope of
// the most recent snapshots belonging to the SAME reset period. Returns
// null when usage is flat, data is too thin, or the window resets first.
function estimateExhaustEta(entries, resetsAtMs) {
  if (!Array.isArray(entries) || entries.length < 2) return null;
  const last = entries[entries.length - 1];
  const lastUsed = Number(last.usedPercent);
  const lastAtMs = Date.parse(last.capturedAt || "");
  if (!Number.isFinite(lastUsed) || !Number.isFinite(lastAtMs) || lastUsed >= 100) return null;
  // Walk back through entries from the same reset period (tolerate small
  // resetsAt jitter) with non-increasing usage discontinuities excluded.
  let baseline = null;
  for (let i = entries.length - 2; i >= 0; i--) {
    const e = entries[i];
    const used = Number(e && e.usedPercent);
    const atMs = Date.parse((e && e.capturedAt) || "");
    const reset = Date.parse((e && e.resetsAt) || "");
    if (!Number.isFinite(used) || !Number.isFinite(atMs)) break;
    if (resetsAtMs && Number.isFinite(reset) && Math.abs(reset - resetsAtMs) > 5 * 60 * 1000) break;
    if (used > lastUsed) break; // reset happened mid-series
    baseline = { used, atMs };
    if (lastAtMs - atMs >= 30 * 60 * 1000) break; // enough span
  }
  if (!baseline || lastAtMs - baseline.atMs < 10 * 60 * 1000) return null;
  const slopePerMs = (lastUsed - baseline.used) / (lastAtMs - baseline.atMs);
  if (slopePerMs <= 0) return null;
  const eta = lastAtMs + (100 - lastUsed) / slopePerMs;
  if (resetsAtMs && eta >= resetsAtMs) return null; // resets before exhausting
  return Math.round(eta);
}

// ctx: { historyDir?, now?() => Date, log?(msg) }  (test seams)
module.exports = function initQuotaMonitor(ctx = {}) {
  const historyDir = ctx.historyDir || CODEXBAR_HISTORY_DIR;
  const now = typeof ctx.now === "function" ? ctx.now : () => new Date();
  const log = typeof ctx.log === "function" ? ctx.log : () => {};

  function readSource(source) {
    const file = path.join(historyDir, `${source}.json`);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (_err) {
      return [];
    }
    let windows;
    try {
      windows = parseWindows(raw);
    } catch (err) {
      log(`quota: failed to parse ${source}.json: ${err && err.message}`);
      return [];
    }
    const nowMs = now().getTime();
    return windows
      .filter((w) => nowMs - w.capturedAtMs <= MAX_AGE_MS)
      .map((w) => ({ ...w, source }));
  }

  // Returns [{source, name, windowMinutes, usedPercent, capturedAtMs,
  // resetsAtMs}] across claude + codex; [] when nothing usable exists.
  function getQuotaWindows() {
    return [...readSource("claude"), ...readSource("codex")];
  }

  function isAvailable() {
    try {
      return fs.existsSync(historyDir);
    } catch (_err) {
      return false;
    }
  }

  return { getQuotaWindows, isAvailable };
};

module.exports.parseWindows = parseWindows;
module.exports.estimateExhaustEta = estimateExhaustEta;
