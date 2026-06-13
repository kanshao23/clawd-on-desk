"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const initUsageGoalRuntime = require("../src/usage-goal-runtime");
const { evaluatePace, evaluateQuota, formatUsd } = initUsageGoalRuntime.__test;

const GOAL = {
  enabled: true,
  amountUsd: 200,
  activeStartHour: 9,
  activeEndHour: 23,
  remindersEnabled: true,
};

function at(hour, minute = 0) {
  return new Date(2026, 5, 12, hour, minute, 0, 0);
}

describe("evaluatePace()", () => {
  it("fires pace-behind when shortfall exceeds 15% of goal", () => {
    // At 16:00 expected = $100; spent $43 → behind by $57 (28.5%).
    const verdict = evaluatePace(GOAL, 43, at(16));
    assert.strictEqual(verdict.kind, "pace-behind");
    assert.strictEqual(verdict.pacing.expectedUsd, 100);
  });

  it("stays quiet when roughly on pace", () => {
    assert.strictEqual(evaluatePace(GOAL, 95, at(16)), null);
  });

  it("fires pace-ahead when the goal is reached", () => {
    const verdict = evaluatePace(GOAL, 210, at(16));
    assert.strictEqual(verdict.kind, "pace-ahead");
  });

  it("respects enabled/remindersEnabled flags and the active window", () => {
    assert.strictEqual(evaluatePace({ ...GOAL, enabled: false }, 0, at(16)), null);
    assert.strictEqual(evaluatePace({ ...GOAL, remindersEnabled: false }, 0, at(16)), null);
    assert.strictEqual(evaluatePace(GOAL, 0, at(8)), null);
    assert.strictEqual(evaluatePace(GOAL, 0, at(23, 30)), null);
  });
});

describe("evaluateQuota()", () => {
  const windows = [
    { source: "claude", name: "session", windowMinutes: 300, usedPercent: 92, resetsAtMs: 1000 },
    { source: "claude", name: "weekly", windowMinutes: 10080, usedPercent: 12, resetsAtMs: 2000 },
    { source: "codex", name: "session", windowMinutes: 300, usedPercent: 95, resetsAtMs: 3000 },
  ];

  it("returns only windows at/over the threshold", () => {
    const fired = evaluateQuota({ enabled: true, thresholdPercent: 90 }, windows, new Set());
    assert.strictEqual(fired.length, 2);
  });

  it("skips already-fired keys until the window resets", () => {
    const firedKeys = new Set(["claude:session:1000"]);
    const fired = evaluateQuota({ enabled: true, thresholdPercent: 90 }, windows, firedKeys);
    assert.strictEqual(fired.length, 1);
    assert.strictEqual(fired[0].window.source, "codex");
    // A new resetsAt produces a new key → warns again next period.
    const nextPeriod = [{ ...windows[0], resetsAtMs: 9999 }];
    assert.strictEqual(evaluateQuota({ enabled: true, thresholdPercent: 90 }, nextPeriod, firedKeys).length, 1);
  });

  it("is silent when disabled or threshold invalid", () => {
    assert.deepStrictEqual(evaluateQuota({ enabled: false, thresholdPercent: 90 }, windows, new Set()), []);
    assert.deepStrictEqual(evaluateQuota({ enabled: true, thresholdPercent: NaN }, windows, new Set()), []);
    assert.deepStrictEqual(evaluateQuota(null, windows, new Set()), []);
  });
});

describe("checkOnce() integration", () => {
  function makeRuntime(overrides = {}) {
    const shown = [];
    let nowDate = overrides.now || at(16);
    // Return templates with placeholders for message keys so fill() has
    // something to substitute, mirroring real i18n strings.
    const templates = {
      usageNoticeBehind: "{spent} of {goal} ({percent}%), expected {expected}",
      usageNoticeGoalReached: "reached {spent}/{goal}",
      usageQuotaMessage: "{source} {window} at {percent}%, resets {reset}",
    };
    const runtime = initUsageGoalRuntime({
      t: (key) => templates[key] || key,
      getDailyUsageGoal: () => overrides.goal !== undefined ? overrides.goal : GOAL,
      getQuotaWarning: () => overrides.quota !== undefined ? overrides.quota : { enabled: false, thresholdPercent: 90 },
      getUsageSummary: () => overrides.summary !== undefined ? overrides.summary : { spentUsd: 43 },
      getQuotaWindows: () => overrides.windows || [],
      showNoticeBubble: (payload) => {
        shown.push(payload);
        return overrides.bubbleResult !== undefined ? overrides.bubbleResult : true;
      },
      now: () => nowDate,
    });
    return { runtime, shown, setNow: (d) => { nowDate = d; } };
  }

  it("shows a behind-pace bubble with filled template vars", () => {
    const { runtime, shown } = makeRuntime();
    runtime.checkOnce();
    assert.strictEqual(shown.length, 1);
    assert.strictEqual(shown[0].kind, "pace-behind");
    assert.strictEqual(shown[0].title, "usageNoticeTitle");
    assert.ok(shown[0].message.includes("$43"));
    assert.ok(shown[0].message.includes("$200"));
  });

  it("applies the 1h cooldown for same-kind reminders", () => {
    const { runtime, shown, setNow } = makeRuntime();
    runtime.checkOnce();
    setNow(at(16, 30));
    runtime.checkOnce();
    assert.strictEqual(shown.length, 1);
    setNow(at(17, 31));
    runtime.checkOnce();
    assert.strictEqual(shown.length, 2);
  });

  it("does not start the cooldown when the bubble was suppressed (DND)", () => {
    const { runtime, shown, setNow } = makeRuntime({ bubbleResult: false });
    runtime.checkOnce();
    assert.strictEqual(shown.length, 1);
    setNow(at(16, 10));
    runtime.checkOnce();
    assert.strictEqual(shown.length, 2);
  });

  it("congratulates once when the goal is reached", () => {
    const { runtime, shown, setNow } = makeRuntime({ summary: { spentUsd: 250 } });
    runtime.checkOnce();
    assert.strictEqual(shown.length, 1);
    assert.strictEqual(shown[0].kind, "pace-ahead");
    setNow(at(18));
    runtime.checkOnce();
    assert.strictEqual(shown.length, 1);
  });

  it("shows the most urgent quota window and fires once per reset period", () => {
    const windows = [
      { source: "claude", name: "session", windowMinutes: 300, usedPercent: 92, resetsAtMs: Date.UTC(2026, 5, 12, 14) },
      { source: "codex", name: "session", windowMinutes: 300, usedPercent: 95, resetsAtMs: Date.UTC(2026, 5, 12, 15) },
    ];
    const { runtime, shown } = makeRuntime({
      goal: { ...GOAL, enabled: false },
      quota: { enabled: true, thresholdPercent: 90 },
      windows,
    });
    runtime.checkOnce();
    assert.strictEqual(shown.length, 1);
    assert.strictEqual(shown[0].kind, "quota");
    assert.ok(shown[0].message.includes("Codex"));
    assert.ok(shown[0].message.includes("95"));
    runtime.checkOnce();
    assert.strictEqual(shown.length, 1);
  });

  it("survives null summary and missing callbacks", () => {
    const { runtime, shown } = makeRuntime({ summary: null });
    runtime.checkOnce();
    assert.strictEqual(shown.length, 0);
  });
});

describe("formatUsd()", () => {
  it("scales precision with magnitude", () => {
    assert.strictEqual(formatUsd(0.07), "$0.07");
    assert.strictEqual(formatUsd(43.21), "$43.2");
    assert.strictEqual(formatUsd(200), "$200");
  });
});
