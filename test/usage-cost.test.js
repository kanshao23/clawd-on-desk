"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  STATIC_PRICING,
  buildCatalogPricing,
  resolvePricing,
  computeCostUsd,
  extractClaudeUsage,
  extractCodexUsage,
  dayKeyFor,
  computePacing,
} = require("../src/usage-cost");

describe("buildCatalogPricing()", () => {
  it("flattens anthropic + openai models from a models.dev catalog", () => {
    const catalog = {
      catalog: {
        providers: {
          anthropic: {
            models: {
              "claude-fable-5": { cost: { input: 10, output: 50, cache_read: 1, cache_write: 12.5 } },
            },
          },
          openai: {
            models: {
              "gpt-5.5": { cost: { input: 2.5, output: 15, cache_read: 0.25 } },
            },
          },
          other: { models: { x: { cost: { input: 1, output: 1 } } } },
        },
      },
    };
    const pricing = buildCatalogPricing(catalog);
    assert.deepStrictEqual(pricing["claude-fable-5"], { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 });
    assert.strictEqual(pricing["gpt-5.5"].cacheWrite, 0);
    assert.strictEqual(pricing.x, undefined);
  });

  it("returns null for malformed input", () => {
    assert.strictEqual(buildCatalogPricing(null), null);
    assert.strictEqual(buildCatalogPricing({}), null);
    assert.strictEqual(buildCatalogPricing({ catalog: { providers: {} } }), null);
  });
});

describe("resolvePricing()", () => {
  it("prefers catalog over static table", () => {
    const catalog = { "claude-fable-5": { input: 99, output: 99, cacheRead: 9, cacheWrite: 9 } };
    assert.strictEqual(resolvePricing("claude-fable-5", catalog).input, 99);
  });

  it("falls back to static table and matches date-suffixed ids by prefix", () => {
    const p = resolvePricing("claude-opus-4-8-20260101", null);
    assert.strictEqual(p, STATIC_PRICING["claude-opus-4-8"]);
  });

  it("returns null for unknown models and empty input", () => {
    assert.strictEqual(resolvePricing("totally-unknown-model", null), null);
    assert.strictEqual(resolvePricing("", null), null);
    assert.strictEqual(resolvePricing(null, null), null);
  });
});

describe("computeCostUsd()", () => {
  it("computes per-MTok cost across all four buckets", () => {
    const pricing = { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 };
    const cost = computeCostUsd(
      { input: 1000000, output: 100000, cacheRead: 2000000, cacheWrite: 400000 },
      pricing
    );
    assert.strictEqual(cost, 10 + 5 + 2 + 5);
  });

  it("treats missing/negative token counts as zero", () => {
    const pricing = { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 };
    assert.strictEqual(computeCostUsd({ input: -5, output: null }, pricing), 0);
    assert.strictEqual(computeCostUsd(null, pricing), 0);
  });
});

describe("extractClaudeUsage()", () => {
  const entry = {
    timestamp: "2026-06-12T03:00:00.000Z",
    requestId: "req_1",
    message: {
      id: "msg_1",
      model: "claude-fable-5",
      usage: {
        input_tokens: 2,
        output_tokens: 325,
        cache_read_input_tokens: 204268,
        cache_creation_input_tokens: 2178,
      },
    },
  };

  it("extracts tokens, model, dedup key and timestamp", () => {
    const rec = extractClaudeUsage(entry);
    assert.strictEqual(rec.model, "claude-fable-5");
    assert.strictEqual(rec.dedupKey, "msg_1:req_1");
    assert.strictEqual(rec.tokens.cacheRead, 204268);
    assert.strictEqual(rec.timestampMs, Date.parse(entry.timestamp));
  });

  it("rejects entries without usage, model, or timestamp", () => {
    assert.strictEqual(extractClaudeUsage({ timestamp: entry.timestamp, message: { model: "m" } }), null);
    assert.strictEqual(
      extractClaudeUsage({ timestamp: entry.timestamp, message: { usage: { input_tokens: 1 } } }),
      null
    );
    assert.strictEqual(extractClaudeUsage({ message: entry.message }), null);
    assert.strictEqual(extractClaudeUsage(null), null);
  });
});

describe("extractCodexUsage()", () => {
  const entry = {
    timestamp: "2026-06-11T13:42:48.103Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: { input_tokens: 99999, output_tokens: 9999, total_tokens: 109998 },
        last_token_usage: {
          input_tokens: 22220,
          cached_input_tokens: 2432,
          output_tokens: 705,
          reasoning_output_tokens: 86,
          total_tokens: 22925,
        },
      },
    },
  };

  it("uses last_token_usage (per turn) and splits cached input out", () => {
    const rec = extractCodexUsage(entry, "gpt-5.5");
    assert.strictEqual(rec.model, "gpt-5.5");
    assert.strictEqual(rec.tokens.input, 22220 - 2432);
    assert.strictEqual(rec.tokens.cacheRead, 2432);
    assert.strictEqual(rec.tokens.output, 705);
  });

  it("ignores non-token_count lines", () => {
    assert.strictEqual(extractCodexUsage({ type: "event_msg", payload: { type: "agent_message" } }), null);
    assert.strictEqual(extractCodexUsage({ type: "response_item", payload: {} }), null);
    assert.strictEqual(extractCodexUsage(null), null);
  });
});

describe("computePacing()", () => {
  const goal = { amountUsd: 200, activeStartHour: 9, activeEndHour: 23 };

  function at(hour, minute = 0) {
    return new Date(2026, 5, 12, hour, minute, 0, 0);
  }

  it("computes expected spend linearly across the active window", () => {
    const pacing = computePacing(goal, 43, at(16)); // 7h of 14h window
    assert.strictEqual(pacing.expectedUsd, 100);
    assert.strictEqual(pacing.percentOfGoal, 22);
    assert.strictEqual(pacing.paceDeltaUsd, -57);
    assert.strictEqual(pacing.inActiveWindow, true);
  });

  it("clamps before/after the window and flags inActiveWindow", () => {
    const before = computePacing(goal, 0, at(8));
    assert.strictEqual(before.expectedUsd, 0);
    assert.strictEqual(before.inActiveWindow, false);
    const after = computePacing(goal, 150, at(23, 30));
    assert.strictEqual(after.expectedUsd, 200);
    assert.strictEqual(after.inActiveWindow, false);
  });

  it("returns null without a positive goal", () => {
    assert.strictEqual(computePacing({ amountUsd: 0 }, 10, at(12)), null);
    assert.strictEqual(computePacing(null, 10, at(12)), null);
  });
});

describe("dayKeyFor()", () => {
  it("uses local date components", () => {
    assert.strictEqual(dayKeyFor(new Date(2026, 5, 12, 0, 5)), "2026-06-12");
    assert.strictEqual(dayKeyFor(new Date(2026, 0, 1)), "2026-01-01");
  });
});

describe("computeBurnRate()", () => {
  const { computeBurnRate } = require("../src/usage-cost");
  it("estimates USD/hour from samples in the window", () => {
    const samples = [
      { tMs: 0, spentUsd: 10 },
      { tMs: 30 * 60 * 1000, spentUsd: 16 },
    ];
    assert.strictEqual(computeBurnRate(samples), 12);
  });
  it("returns null with thin data or flat history", () => {
    assert.strictEqual(computeBurnRate([{ tMs: 0, spentUsd: 1 }]), null);
    assert.strictEqual(computeBurnRate([
      { tMs: 0, spentUsd: 1 }, { tMs: 5 * 60 * 1000, spentUsd: 2 },
    ]), null); // span below 10min
    assert.strictEqual(computeBurnRate(null), null);
  });
});

describe("computeProjection()", () => {
  const { computeProjection } = require("../src/usage-cost");
  const pacing = { goalUsd: 500, spentUsd: 100, expectedUsd: 200 };
  it("projects end-of-day spend and goal ETA", () => {
    const now = new Date(2026, 5, 12, 12, 0, 0); // noon → 12h left
    const p = computeProjection({ pacing, ratePerHour: 20, now });
    assert.strictEqual(p.projectedPeriodEndUsd, 100 + 20 * 12);
    // (500-100)/20 = 20h → past midnight → no ETA today
    assert.strictEqual(p.goalEtaMs, null);
    const fast = computeProjection({ pacing, ratePerHour: 100, now });
    assert.strictEqual(fast.goalEtaMs, now.getTime() + 4 * 3600 * 1000);
  });
  it("returns null without pacing or rate", () => {
    assert.strictEqual(computeProjection({ pacing: null, ratePerHour: 10, now: new Date() }), null);
    assert.strictEqual(computeProjection({ pacing, ratePerHour: NaN, now: new Date() }), null);
  });
});

describe("weekly pacing & weekStartDayKey()", () => {
  const { weekStartDayKey } = require("../src/usage-cost");
  it("computes Monday-based week start", () => {
    assert.strictEqual(weekStartDayKey(new Date(2026, 5, 12)), "2026-06-08"); // Fri → Mon
    assert.strictEqual(weekStartDayKey(new Date(2026, 5, 8)), "2026-06-08"); // Mon → itself
    assert.strictEqual(weekStartDayKey(new Date(2026, 5, 14)), "2026-06-08"); // Sun → prev Mon
  });
  it("computePacing spreads a weekly goal across 7 days", () => {
    const goal = { amountUsd: 700, activeStartHour: 0, activeEndHour: 24, period: "weekly" };
    // Friday 12:00 → 4 full days + 0.5 → expected 450
    const p = computePacing(goal, 300, new Date(2026, 5, 12, 12, 0, 0));
    assert.strictEqual(p.period, "weekly");
    assert.strictEqual(Math.round(p.expectedUsd), 450);
  });
});
