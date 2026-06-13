"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

// ── Mock electron before requiring usage-badge.js ──
// usage-badge.js destructures BrowserWindow from electron at load; under
// plain node require("electron") returns the binary path string, so mock
// it (same pattern as permission-plan-feedback.test.js). Only the pure
// __test helpers are exercised here.
const Module = require("node:module");
const __origModuleLoad = Module._load;
Module._load = function (request) {
  if (request === "electron") return { BrowserWindow: function () {} };
  return __origModuleLoad.apply(this, arguments);
};
const { formatBadgeText, badgeTone, computeUsageBadgeBounds } = require("../src/usage-badge").__test;
Module._load = __origModuleLoad;

describe("computeUsageBadgeBounds()", () => {
  const workArea = { x: 0, y: 0, width: 1000, height: 800 };
  const base = { width: 140, height: 22, gapBelow: -10, gapAbove: 4, edgeMargin: 4, workArea };

  it("centers under the pet when there is room below", () => {
    const followRect = { left: 400, right: 500, top: 600, bottom: 700 };
    const b = computeUsageBadgeBounds({ ...base, followRect });
    assert.strictEqual(b.x, 450 - 70);
    assert.strictEqual(b.y, 700 - 10);
  });

  it("clamps x at the right screen edge instead of side-stepping", () => {
    const followRect = { left: 920, right: 1000, top: 600, bottom: 700 };
    const b = computeUsageBadgeBounds({ ...base, followRect });
    assert.strictEqual(b.x, 1000 - 140 - 4);
    assert.strictEqual(b.y, 700 - 10);
  });

  it("flips above the pet when the bottom does not fit", () => {
    const followRect = { left: 400, right: 500, top: 690, bottom: 800 };
    const b = computeUsageBadgeBounds({ ...base, followRect });
    assert.strictEqual(b.y, 690 - 4 - 22);
  });

  it("reserves space below for HUD/permission surfaces", () => {
    const followRect = { left: 400, right: 500, top: 500, bottom: 600 };
    const b = computeUsageBadgeBounds({ ...base, followRect, reservedBelow: 120 });
    assert.strictEqual(b.y, 600 - 10 + 120);
  });

  it("returns null without inputs", () => {
    assert.strictEqual(computeUsageBadgeBounds({ ...base, followRect: null }), null);
  });

  it("stays fully inside the given display work area near a seam", () => {
    // macOS "separate Spaces" forbids windows spanning displays, so the
    // badge clamps inside whichever display hosts the anchor center.
    const main = { x: 56, y: 30, width: 1864, height: 1050 };
    const followRect = { left: 1830, right: 1923, top: 683, bottom: 783 };
    const b = computeUsageBadgeBounds({ ...base, workArea: main, followRect });
    assert.strictEqual(b.x, 56 + 1864 - 140 - 4);
    assert.strictEqual(b.y, 773);
  });

  it("clamps inside the neighboring display once the anchor crosses over", () => {
    const portrait = { x: 1920, y: -89, width: 1080, height: 1890 };
    const followRect = { left: 1900, right: 1993, top: 683, bottom: 783 };
    const b = computeUsageBadgeBounds({ ...base, workArea: portrait, followRect });
    assert.strictEqual(b.x, 1920 + 4);
    assert.strictEqual(b.y, 773);
  });
});

describe("formatBadgeText()", () => {
  it("formats spent/goal/percent compactly", () => {
    assert.strictEqual(
      formatBadgeText({ enabled: true, spentUsd: 96.22, goalUsd: 500, percentOfGoal: 19 }),
      "$96 / $500 (19%)"
    );
    assert.strictEqual(
      formatBadgeText({ enabled: true, spentUsd: 1.234, goalUsd: 200 }),
      "$1.2 / $200 (1%)"
    );
  });

  it("returns null when disabled or malformed", () => {
    assert.strictEqual(formatBadgeText(null), null);
    assert.strictEqual(formatBadgeText({ enabled: false, spentUsd: 1, goalUsd: 2 }), null);
    assert.strictEqual(formatBadgeText({ enabled: true, spentUsd: NaN, goalUsd: 2 }), null);
    assert.strictEqual(formatBadgeText({ enabled: true, spentUsd: 1, goalUsd: 0 }), null);
  });
});

describe("badgeTone()", () => {
  it("flags goal reached, behind pace, and neutral", () => {
    assert.strictEqual(badgeTone({ spentUsd: 210, goalUsd: 200, percentOfGoal: 105, expectedUsd: 100 }), "goal");
    assert.strictEqual(badgeTone({ spentUsd: 10, goalUsd: 200, percentOfGoal: 5, expectedUsd: 100 }), "behind");
    assert.strictEqual(badgeTone({ spentUsd: 95, goalUsd: 200, percentOfGoal: 48, expectedUsd: 100 }), "neutral");
    assert.strictEqual(badgeTone(null), "neutral");
  });
});
