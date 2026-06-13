"use strict";

// Pure logic for daily usage cost tracking: model pricing resolution,
// per-entry cost computation, and daily-goal pacing math. No fs/Electron
// dependencies so the whole module is unit-testable.

// Static fallback pricing (USD per million tokens). Used when the
// models.dev catalog cache is unavailable. Update alongside notable
// model releases; resolvePricing prefers the live catalog when present.
const STATIC_PRICING = {
  "claude-fable-5": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-7": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "gpt-5.5": { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
  "gpt-5.4": { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
};

function normalizeModelId(model) {
  if (typeof model !== "string") return "";
  return model.trim().toLowerCase();
}

// Convert a models.dev catalog cost object ({input, output, cache_read,
// cache_write} per MTok) into our internal shape.
function fromCatalogCost(cost) {
  if (!cost || typeof cost !== "object") return null;
  const input = Number(cost.input);
  const output = Number(cost.output);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return {
    input,
    output,
    cacheRead: Number.isFinite(Number(cost.cache_read)) ? Number(cost.cache_read) : 0,
    cacheWrite: Number.isFinite(Number(cost.cache_write)) ? Number(cost.cache_write) : 0,
  };
}

// Build a flat {modelId -> pricing} map from a parsed models.dev catalog
// (the shape CodexBar caches: {catalog: {providers: {<p>: {models: {...}}}}}).
// Returns null when the structure does not match.
function buildCatalogPricing(catalogJson) {
  const providers = catalogJson
    && catalogJson.catalog
    && typeof catalogJson.catalog === "object"
    && catalogJson.catalog.providers;
  if (!providers || typeof providers !== "object") return null;
  const out = {};
  for (const providerKey of ["anthropic", "openai"]) {
    const models = providers[providerKey] && providers[providerKey].models;
    if (!models || typeof models !== "object") continue;
    for (const [modelId, modelInfo] of Object.entries(models)) {
      const pricing = fromCatalogCost(modelInfo && modelInfo.cost);
      if (pricing) out[normalizeModelId(modelId)] = pricing;
    }
  }
  return Object.keys(out).length ? out : null;
}

// Resolve pricing for a model id, preferring exact match, then prefix
// match (date-suffixed ids like claude-opus-4-5-20251101), then null.
function resolvePricing(model, catalogPricing) {
  const id = normalizeModelId(model);
  if (!id) return null;
  for (const table of [catalogPricing, STATIC_PRICING]) {
    if (!table) continue;
    if (table[id]) return table[id];
    for (const [key, value] of Object.entries(table)) {
      if (id.startsWith(key) || key.startsWith(id)) return value;
    }
  }
  return null;
}

// Cost in USD for one usage record. tokens: {input, output, cacheRead, cacheWrite}.
function computeCostUsd(tokens, pricing) {
  if (!tokens || !pricing) return 0;
  const n = (v) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? x : 0;
  };
  return (
    n(tokens.input) * pricing.input
    + n(tokens.output) * pricing.output
    + n(tokens.cacheRead) * pricing.cacheRead
    + n(tokens.cacheWrite) * pricing.cacheWrite
  ) / 1e6;
}

// Extract a usage record from one Claude transcript JSONL entry.
// Returns {dedupKey, model, tokens, timestampMs} or null.
function extractClaudeUsage(entry) {
  if (!entry || typeof entry !== "object") return null;
  const message = entry.message && typeof entry.message === "object" ? entry.message : null;
  const usage = message && message.usage && typeof message.usage === "object" ? message.usage : null;
  if (!usage) return null;
  const tokens = {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
  };
  const timestampMs = Date.parse(entry.timestamp || "");
  if (!Number.isFinite(timestampMs)) return null;
  const model = (message && typeof message.model === "string" && message.model) || "";
  // Synthetic/error entries carry no model and no real usage.
  if (!model) return null;
  const messageId = (message && message.id) || "";
  const requestId = entry.requestId || "";
  const dedupKey = messageId || requestId
    ? `${messageId}:${requestId}`
    : null;
  return { dedupKey, model, tokens, timestampMs };
}

// Extract a usage record from one Codex rollout JSONL line object.
// Codex emits cumulative + per-turn usage in event_msg/token_count;
// we use last_token_usage (per turn) so summing events is correct.
function extractCodexUsage(entry, fallbackModel) {
  if (!entry || typeof entry !== "object" || entry.type !== "event_msg") return null;
  const payload = entry.payload;
  if (!payload || payload.type !== "token_count") return null;
  const info = payload.info && typeof payload.info === "object" ? payload.info : null;
  const last = info && info.last_token_usage && typeof info.last_token_usage === "object"
    ? info.last_token_usage
    : null;
  if (!last) return null;
  const timestampMs = Date.parse(entry.timestamp || "");
  if (!Number.isFinite(timestampMs)) return null;
  const input = Number(last.input_tokens) || 0;
  const cached = Number(last.cached_input_tokens) || 0;
  return {
    dedupKey: null,
    model: fallbackModel || "gpt-5.5",
    tokens: {
      // cached_input_tokens is a subset of input_tokens in Codex events.
      input: Math.max(0, input - cached),
      output: Number(last.output_tokens) || 0,
      cacheRead: cached,
      cacheWrite: 0,
    },
    timestampMs,
  };
}

// Local-date day key, e.g. "2026-06-12".
function dayKeyFor(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function startOfDayMs(date) {
  const d = date instanceof Date ? new Date(date) : new Date(date);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// Pacing math for the usage goal. goal: {amountUsd, activeStartHour,
// activeEndHour, period?: "daily"|"weekly"}; spentUsd: spend within the
// current period (today, or Monday-to-now for weekly); now: Date.
// Returns {goalUsd, spentUsd, expectedUsd, percentOfGoal, paceDeltaUsd,
// inActiveWindow, period}. paceDeltaUsd > 0 means ahead of schedule.
function computePacing(goal, spentUsd, now) {
  const goalUsd = Number(goal && goal.amountUsd);
  if (!Number.isFinite(goalUsd) || goalUsd <= 0) return null;
  const spent = Number.isFinite(Number(spentUsd)) ? Math.max(0, Number(spentUsd)) : 0;
  const startHour = clampHour(goal.activeStartHour, 0);
  const endHour = clampHour(goal.activeEndHour, 24);
  const period = goal && goal.period === "weekly" ? "weekly" : "daily";
  const d = now instanceof Date ? now : new Date(now);
  const hourNow = d.getHours() + d.getMinutes() / 60;
  const span = Math.max(0.001, endHour - startHour);
  const dayProgress = Math.max(0, Math.min(1, (hourNow - startHour) / span));
  let progress = dayProgress;
  if (period === "weekly") {
    // Monday-based week; each calendar day contributes 1/7 of the goal.
    const daysCompleted = (d.getDay() + 6) % 7;
    progress = Math.max(0, Math.min(1, (daysCompleted + dayProgress) / 7));
  }
  const expectedUsd = goalUsd * progress;
  return {
    goalUsd,
    spentUsd: spent,
    expectedUsd,
    percentOfGoal: Math.round((spent / goalUsd) * 100),
    paceDeltaUsd: spent - expectedUsd,
    inActiveWindow: hourNow >= startHour && hourNow < endHour,
    period,
  };
}

// Linear burn rate (USD/hour) from spend samples [{tMs, spentUsd}].
// Uses the span of samples within windowMs of the newest; needs at least
// minSpanMs of history and two samples, else null.
function computeBurnRate(samples, { windowMs = 60 * 60 * 1000, minSpanMs = 10 * 60 * 1000 } = {}) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const newest = samples[samples.length - 1];
  const inWindow = samples.filter((s) => s && newest.tMs - s.tMs <= windowMs);
  if (inWindow.length < 2) return null;
  const oldest = inWindow[0];
  const spanMs = newest.tMs - oldest.tMs;
  if (spanMs < minSpanMs) return null;
  const deltaUsd = Math.max(0, newest.spentUsd - oldest.spentUsd);
  return (deltaUsd / spanMs) * 3600 * 1000;
}

// Forward projections from the current burn rate.
// Returns {ratePerHour, projectedPeriodEndUsd, goalEtaMs} (eta null when
// the goal will not be hit at this rate before the active window ends).
function computeProjection({ pacing, ratePerHour, now }) {
  if (!pacing || !Number.isFinite(Number(ratePerHour)) || ratePerHour < 0) return null;
  const d = now instanceof Date ? now : new Date(now);
  const hourNow = d.getHours() + d.getMinutes() / 60;
  // Hours of active time left today (clamped to the active window).
  const endHour = 24; // projections run on wall-clock to stay intuitive
  const hoursLeftToday = Math.max(0, endHour - hourNow);
  const projectedPeriodEndUsd = pacing.spentUsd + ratePerHour * hoursLeftToday;
  let goalEtaMs = null;
  const remainingUsd = pacing.goalUsd - pacing.spentUsd;
  if (remainingUsd > 0 && ratePerHour > 0.0001) {
    const etaMs = d.getTime() + (remainingUsd / ratePerHour) * 3600 * 1000;
    const endOfDay = new Date(d);
    endOfDay.setHours(23, 59, 59, 999);
    if (etaMs <= endOfDay.getTime()) goalEtaMs = etaMs;
  }
  return {
    ratePerHour,
    projectedPeriodEndUsd,
    goalEtaMs,
  };
}

// ISO-ish Monday-based week key helper: returns the dayKey (local) of the
// Monday of the week containing `date`.
function weekStartDayKey(date) {
  const d = date instanceof Date ? new Date(date) : new Date(date);
  const back = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - back);
  return dayKeyFor(d);
}

function clampHour(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(24, n));
}

module.exports = {
  STATIC_PRICING,
  buildCatalogPricing,
  resolvePricing,
  computeCostUsd,
  extractClaudeUsage,
  extractCodexUsage,
  dayKeyFor,
  startOfDayMs,
  computePacing,
  computeBurnRate,
  computeProjection,
  weekStartDayKey,
};
