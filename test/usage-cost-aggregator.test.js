"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const initUsageCostAggregator = require("../src/usage-cost-aggregator");

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function claudeLine({ id, requestId, ts, model = "claude-fable-5", output = 100 }) {
  return JSON.stringify({
    timestamp: ts,
    requestId,
    message: {
      id,
      model,
      usage: { input_tokens: 1000, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }) + "\n";
}

function codexTokenLine({ ts, input = 10000, cached = 0, output = 1000 }) {
  return JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
      },
    },
  }) + "\n";
}

function makeAggregator(overrides = {}) {
  const claudeDir = overrides.claudeProjectsDir || makeTempDir("clawd-usage-claude-");
  const codexDir = overrides.codexSessionsDir || makeTempDir("clawd-usage-codex-");
  const aggregator = initUsageCostAggregator({
    claudeProjectsDir: claudeDir,
    codexSessionsDir: codexDir,
    // Point at a nonexistent file so the static pricing table is used.
    modelsDevCachePath: path.join(claudeDir, "no-such-pricing.json"),
    now: overrides.now || (() => new Date()),
    log: () => {},
  });
  return { aggregator, claudeDir, codexDir };
}

describe("usage-cost-aggregator", () => {
  it("sums today's Claude and Codex usage with static pricing", () => {
    const { aggregator, claudeDir, codexDir } = makeAggregator();
    const nowIso = new Date().toISOString();
    const projDir = path.join(claudeDir, "-proj");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, "s1.jsonl"),
      claudeLine({ id: "m1", requestId: "r1", ts: nowIso }) + claudeLine({ id: "m2", requestId: "r2", ts: nowIso })
    );
    fs.writeFileSync(path.join(codexDir, "rollout-a.jsonl"), codexTokenLine({ ts: nowIso }));

    const summary = aggregator.scanOnce();
    // Claude: 2 × (1000×$10 + 100×$50)/1e6 = 2 × $0.015 = $0.03
    assert.strictEqual(summary.byAgent.claude, 0.03);
    // Codex (gpt-5.5 fallback): (10000×$2.5 + 1000×$15)/1e6 = $0.04
    assert.strictEqual(summary.byAgent.codex, 0.04);
    assert.strictEqual(summary.spentUsd, 0.07);
    assert.strictEqual(summary.entries, 3);
  });

  it("dedups Claude entries by messageId:requestId across rescans and files", () => {
    const { aggregator, claudeDir } = makeAggregator();
    const nowIso = new Date().toISOString();
    const projDir = path.join(claudeDir, "-proj");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, "s1.jsonl"), claudeLine({ id: "m1", requestId: "r1", ts: nowIso }));
    fs.writeFileSync(path.join(projDir, "s2.jsonl"), claudeLine({ id: "m1", requestId: "r1", ts: nowIso }));
    const summary = aggregator.scanOnce();
    assert.strictEqual(summary.entries, 1);
  });

  it("tails files incrementally and survives partial trailing lines", () => {
    const { aggregator, claudeDir } = makeAggregator();
    const nowIso = new Date().toISOString();
    const projDir = path.join(claudeDir, "-proj");
    fs.mkdirSync(projDir, { recursive: true });
    const file = path.join(projDir, "s1.jsonl");

    fs.writeFileSync(file, claudeLine({ id: "m1", requestId: "r1", ts: nowIso }));
    assert.strictEqual(aggregator.scanOnce().entries, 1);

    // Append half a line, scan, then complete it: must count exactly once.
    const full = claudeLine({ id: "m2", requestId: "r2", ts: nowIso });
    fs.appendFileSync(file, full.slice(0, 40));
    assert.strictEqual(aggregator.scanOnce().entries, 1);
    fs.appendFileSync(file, full.slice(40));
    assert.strictEqual(aggregator.scanOnce().entries, 2);
  });

  it("ignores entries from before today and rolls totals at midnight", () => {
    let fakeNow = new Date(2026, 5, 12, 10, 0, 0);
    const { aggregator, claudeDir } = makeAggregator({ now: () => fakeNow });
    const projDir = path.join(claudeDir, "-proj");
    fs.mkdirSync(projDir, { recursive: true });
    const yesterday = new Date(2026, 5, 11, 22, 0, 0).toISOString();
    const today = new Date(2026, 5, 12, 9, 0, 0).toISOString();
    fs.writeFileSync(
      path.join(projDir, "s1.jsonl"),
      claudeLine({ id: "m1", requestId: "r1", ts: yesterday }) + claudeLine({ id: "m2", requestId: "r2", ts: today })
    );
    assert.strictEqual(aggregator.scanOnce().entries, 1);

    // Next day: totals reset, the same file is rescanned from zero and
    // yields nothing for the new day.
    fakeNow = new Date(2026, 5, 13, 0, 10, 0);
    const summary = aggregator.scanOnce();
    assert.strictEqual(summary.entries, 0);
    assert.strictEqual(summary.spentUsd, 0);
    assert.strictEqual(summary.dayKey, "2026-06-13");
  });

  it("skips malformed lines and missing directories without throwing", () => {
    const { aggregator, claudeDir } = makeAggregator();
    const projDir = path.join(claudeDir, "-proj");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, "s1.jsonl"), "not-json\n{}\n");
    const summary = aggregator.scanOnce();
    assert.strictEqual(summary.entries, 0);
  });

  it("loads catalog pricing from a models.dev cache when present", () => {
    const claudeDir = makeTempDir("clawd-usage-claude-");
    const pricingPath = path.join(claudeDir, "pricing.json");
    fs.writeFileSync(pricingPath, JSON.stringify({
      catalog: {
        providers: {
          anthropic: {
            models: { "test-model-x": { cost: { input: 1000000, output: 0, cache_read: 0, cache_write: 0 } } },
          },
        },
      },
    }));
    const aggregator = initUsageCostAggregator({
      claudeProjectsDir: claudeDir,
      codexSessionsDir: makeTempDir("clawd-usage-codex-"),
      modelsDevCachePath: pricingPath,
      log: () => {},
    });
    const projDir = path.join(claudeDir, "-proj");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, "s1.jsonl"),
      claudeLine({ id: "m1", requestId: "r1", ts: new Date().toISOString(), model: "test-model-x", output: 0 })
    );
    // 1000 input tokens × $1,000,000/MTok = $1000
    assert.strictEqual(aggregator.scanOnce().spentUsd, 1000);
  });
});
