"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const initQuotaMonitor = require("../src/quota-monitor");

const tempDirs = [];

function makeHistoryDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-quota-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

const NOW = new Date("2026-06-12T10:00:00Z");

function entry(usedPercent, capturedAt = "2026-06-12T09:45:00Z", resetsAt = "2026-06-12T14:00:00Z") {
  return { capturedAt, resetsAt, usedPercent };
}

describe("quota-monitor", () => {
  it("reads the latest entry per window from claude + codex files", () => {
    const dir = makeHistoryDir();
    fs.writeFileSync(path.join(dir, "claude.json"), JSON.stringify({
      accounts: {},
      unscoped: [
        { name: "session", windowMinutes: 300, entries: [entry(10), entry(42)] },
        { name: "weekly", windowMinutes: 10080, entries: [entry(7)] },
      ],
      version: 1,
    }));
    fs.writeFileSync(path.join(dir, "codex.json"), JSON.stringify({
      accounts: {
        "codex:v1:provider-account:abc": [
          { name: "session", windowMinutes: 300, entries: [entry(91)] },
        ],
      },
      unscoped: [],
      version: 1,
    }));

    const monitor = initQuotaMonitor({ historyDir: dir, now: () => NOW });
    const windows = monitor.getQuotaWindows();
    assert.strictEqual(windows.length, 3);
    const claudeSession = windows.find((w) => w.source === "claude" && w.name === "session");
    assert.strictEqual(claudeSession.usedPercent, 42);
    const codexSession = windows.find((w) => w.source === "codex");
    assert.strictEqual(codexSession.usedPercent, 91);
    assert.ok(Number.isFinite(codexSession.resetsAtMs));
  });

  it("drops stale snapshots (CodexBar not running)", () => {
    const dir = makeHistoryDir();
    fs.writeFileSync(path.join(dir, "claude.json"), JSON.stringify({
      unscoped: [
        { name: "session", windowMinutes: 300, entries: [entry(42, "2026-06-12T01:00:00Z")] },
      ],
    }));
    const monitor = initQuotaMonitor({ historyDir: dir, now: () => NOW });
    assert.deepStrictEqual(monitor.getQuotaWindows(), []);
  });

  it("degrades to [] on missing dir, missing files, or malformed JSON", () => {
    const missing = initQuotaMonitor({ historyDir: path.join(os.tmpdir(), "clawd-no-such-dir-xyz"), now: () => NOW });
    assert.deepStrictEqual(missing.getQuotaWindows(), []);
    assert.strictEqual(missing.isAvailable(), false);

    const dir = makeHistoryDir();
    fs.writeFileSync(path.join(dir, "claude.json"), "{broken");
    const monitor = initQuotaMonitor({ historyDir: dir, now: () => NOW });
    assert.deepStrictEqual(monitor.getQuotaWindows(), []);
    assert.strictEqual(monitor.isAvailable(), true);
  });

  it("ignores windows with malformed entries", () => {
    const dir = makeHistoryDir();
    fs.writeFileSync(path.join(dir, "claude.json"), JSON.stringify({
      unscoped: [
        { name: "session", windowMinutes: 300, entries: [{ usedPercent: "x", capturedAt: "bad" }] },
        { name: "weekly", entries: "not-an-array" },
        null,
      ],
    }));
    const monitor = initQuotaMonitor({ historyDir: dir, now: () => NOW });
    assert.deepStrictEqual(monitor.getQuotaWindows(), []);
  });
});

describe("estimateExhaustEta()", () => {
  const { estimateExhaustEta } = require("../src/quota-monitor");
  const reset = Date.parse("2026-06-12T14:00:00Z");
  function e(usedPercent, minute) {
    return { usedPercent, capturedAt: `2026-06-12T09:${String(minute).padStart(2, "0")}:00Z`, resetsAt: "2026-06-12T14:00:00Z" };
  }
  it("extrapolates linearly to 100%", () => {
    // 10% → 20% over 30min → 20%/h → 80% left = 4h after 09:30 = 13:30Z
    const eta = estimateExhaustEta([e(10, 0), e(20, 30)], reset);
    assert.strictEqual(eta, Date.parse("2026-06-12T13:30:00Z"));
    // 10% → 70% over 30min → 2%/min → 15min after 09:30
    const fast = estimateExhaustEta([e(10, 0), e(70, 30)], reset);
    assert.strictEqual(fast, Date.parse("2026-06-12T09:45:00Z"));
    // Very slow burn whose ETA lands after the reset → null
    const slow = estimateExhaustEta([e(10, 0), e(11, 30)], reset);
    assert.strictEqual(slow, null);
  });
  it("returns null for flat usage, thin span, or post-reset eta", () => {
    assert.strictEqual(estimateExhaustEta([e(20, 0), e(20, 30)], reset), null);
    assert.strictEqual(estimateExhaustEta([e(10, 0), e(20, 5)], reset), null);
    assert.strictEqual(estimateExhaustEta([e(10, 0)], reset), null);
  });
});
