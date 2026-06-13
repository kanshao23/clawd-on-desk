"use strict";

const assert = require("node:assert");
const Module = require("node:module");
const { describe, it } = require("node:test");

const MENU_MODULE_PATH = require.resolve("../src/menu");

function loadMenuWithElectron(fakeElectron, fakeTaskbar = null) {
  delete require.cache[MENU_MODULE_PATH];
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") return fakeElectron;
    if (fakeTaskbar && request === "./taskbar") return fakeTaskbar;
    return originalLoad.apply(this, arguments);
  };
  try {
    return require("../src/menu");
  } finally {
    Module._load = originalLoad;
  }
}

function buildFakeElectron() {
  return {
    app: { quit: () => {}, setActivationPolicy: () => {}, dock: { show: () => {}, hide: () => {} } },
    BrowserWindow: function BrowserWindow() {},
    Menu: {
      buildFromTemplate(template) {
        return { template };
      },
    },
    Tray: function Tray() {},
    nativeImage: {
      createFromPath() {
        return { setTemplateImage() {}, resize() { return this; } };
      },
    },
    dialog: { showMessageBox: () => Promise.resolve({ response: 1 }) },
    screen: {
      getAllDisplays: () => [
        { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
      ],
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => null,
    },
  };
}

function buildBaseCtx(overrides = {}) {
  return {
    win: { isDestroyed: () => false },
    sessions: new Map(),
    currentSize: "P:15",
    doNotDisturb: false,
    lang: "en",
    showTray: true,
    showDock: true,
    openAtLogin: false,
    bubbleFollowPet: false,
    hideBubbles: false,
    soundMuted: false,
    menuOpen: false,
    tray: null,
    contextMenuOwner: null,
    contextMenu: null,
    isQuitting: false,
    getMiniMode: () => false,
    getMiniTransitioning: () => false,
    getDisableMiniMode: () => false,
    getActiveThemeCapabilities: () => ({ miniMode: true }),
    openDashboard: () => {},
    openSettingsWindow: () => {},
    togglePetVisibility: () => {},
    bringPetToPrimaryDisplay: () => {},
    enableDoNotDisturb: () => {},
    disableDoNotDisturb: () => {},
    enterMiniViaMenu: () => {},
    exitMiniMode: () => {},
    miniHandleResize: () => false,
    getPetWindowBounds: () => ({ x: 10, y: 20, width: 120, height: 120 }),
    applyPetWindowBounds: () => {},
    getCurrentPixelSize: () => ({ width: 200, height: 200 }),
    isProportionalMode: () => true,
    repositionBubbles: () => {},
    syncHitWin: () => {},
    flushRuntimeStateToPrefs: () => {},
    reapplyMacVisibility: () => {},
    clampToScreenVisual: (x, y) => ({ x, y }),
    ...overrides,
  };
}

function contextTemplate(ctx) {
  const menu = loadMenuWithElectron(buildFakeElectron())(ctx);
  menu.buildContextMenu();
  return ctx.contextMenu.template;
}

function shortTime(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

const GOAL_ETA_MS = 1781240000000;
const EXHAUST_ETA_MS = 1781238000000;

function fullUsageInfo(overrides = {}) {
  return {
    enabled: true,
    todaySpentUsd: 169.2,
    byAgent: { claude: 150.1, codex: 19.1 },
    pacing: {
      goalUsd: 500,
      spentUsd: 169.2,
      expectedUsd: 87,
      percentOfGoal: 34,
      paceDeltaUsd: 82,
      inActiveWindow: true,
      period: "daily",
    },
    projection: {
      ratePerHour: 12.5,
      projectedPeriodEndUsd: 430,
      goalEtaMs: GOAL_ETA_MS,
    },
    quotas: [
      { source: "claude", name: "session", windowMinutes: 300, usedPercent: 22, resetsAtMs: 0, exhaustEtaMs: null },
      { source: "claude", name: "weekly", windowMinutes: 10080, usedPercent: 9, resetsAtMs: 0, exhaustEtaMs: null },
      { source: "codex", name: "session", windowMinutes: 300, usedPercent: 4, resetsAtMs: 0, exhaustEtaMs: null },
    ],
    recentDays: [],
    ...overrides,
  };
}

describe("menu usage summary", () => {
  it("renders the full four-line summary with a trailing separator", () => {
    const ctx = buildBaseCtx({ getUsageMenuInfo: () => fullUsageInfo() });
    const template = contextTemplate(ctx);

    assert.strictEqual(template[0].label, "Today $169 / $500 (34%)");
    assert.strictEqual(template[0].enabled, false);
    assert.strictEqual(template[1].label, `Pace: $430 · goal ~${shortTime(GOAL_ETA_MS)}`);
    assert.strictEqual(template[1].enabled, false);
    assert.strictEqual(template[2].label, "Claude  $150 · 5h 22%");
    assert.strictEqual(template[2].enabled, false);
    assert.strictEqual(template[3].label, "Codex  $19 · 5h 4%");
    assert.strictEqual(template[3].enabled, false);
    assert.strictEqual(template[4].type, "separator");
  });

  it("falls back to a no-goal line when the usage goal is disabled", () => {
    const ctx = buildBaseCtx({
      getUsageMenuInfo: () => fullUsageInfo({ enabled: false, pacing: null }),
    });
    const template = contextTemplate(ctx);
    assert.strictEqual(template[0].label, "Today: $169");
    assert.strictEqual(template[0].enabled, false);
  });

  it("uses the weekly wording for weekly pacing periods", () => {
    const info = fullUsageInfo();
    info.pacing.period = "weekly";
    info.pacing.spentUsd = 312;
    info.pacing.goalUsd = 2000;
    info.pacing.percentOfGoal = 16;
    const ctx = buildBaseCtx({ getUsageMenuInfo: () => info });
    const template = contextTemplate(ctx);
    assert.strictEqual(template[0].label, "This week $312 / $2000 (16%)");
  });

  it("omits the goal ETA when goalEtaMs is null and skips quota/agent lines without data", () => {
    const ctx = buildBaseCtx({
      getUsageMenuInfo: () => fullUsageInfo({
        projection: { ratePerHour: 1, projectedPeriodEndUsd: 430, goalEtaMs: null },
        quotas: [],
        byAgent: { claude: 169.2, codex: 0 },
      }),
    });
    const template = contextTemplate(ctx);
    assert.strictEqual(template[0].label, "Today $169 / $500 (34%)");
    assert.strictEqual(template[1].label, "Pace: $430");
    assert.strictEqual(template[2].label, "Claude  $169");
    assert.strictEqual(template[3].type, "separator");
  });

  it("appends the exhaust ETA to a 5h quota that is projected to top out", () => {
    const info = fullUsageInfo();
    info.quotas[0].exhaustEtaMs = EXHAUST_ETA_MS;
    const ctx = buildBaseCtx({ getUsageMenuInfo: () => info });
    const template = contextTemplate(ctx);
    assert.strictEqual(template[2].label, `Claude  $150 · 5h 22% (→${shortTime(EXHAUST_ETA_MS)})`);
  });

  it("formats sub-$10 amounts with one decimal place", () => {
    const ctx = buildBaseCtx({
      getUsageMenuInfo: () => fullUsageInfo({
        enabled: false,
        pacing: null,
        todaySpentUsd: 9.55,
        projection: null,
        quotas: [],
        byAgent: { claude: 5.25, codex: 4.3 },
      }),
    });
    const template = contextTemplate(ctx);
    assert.strictEqual(template[0].label, "Today: $9.6");
    assert.strictEqual(template[1].label, "Claude  $5.3");
    assert.strictEqual(template[2].label, "Codex  $4.3");
  });

  it("renders zh wording when ctx.lang is zh", () => {
    const ctx = buildBaseCtx({ lang: "zh", getUsageMenuInfo: () => fullUsageInfo() });
    const template = contextTemplate(ctx);
    assert.strictEqual(template[0].label, "今日 $169 / $500(34%)");
    assert.strictEqual(template[1].label, `预计 $430 · 约 ${shortTime(GOAL_ETA_MS)} 达标`);
  });

  it("leaves the context menu unchanged when getUsageMenuInfo is absent", () => {
    const withoutHook = contextTemplate(buildBaseCtx());
    assert.strictEqual(withoutHook[0].label, "Mini Mode");
    assert.notStrictEqual(withoutHook[0].enabled, false);
  });

  it("leaves the context menu unchanged when getUsageMenuInfo returns null", () => {
    const withoutHook = contextTemplate(buildBaseCtx());
    const withNull = contextTemplate(buildBaseCtx({ getUsageMenuInfo: () => null }));
    assert.deepStrictEqual(
      withNull.map((item) => item.label || item.type),
      withoutHook.map((item) => item.label || item.type),
    );
  });

  it("prepends the same summary to the tray menu", () => {
    let trayTemplate = null;
    const ctx = buildBaseCtx({
      tray: { setContextMenu(menu) { trayTemplate = menu.template; } },
      getUsageMenuInfo: () => fullUsageInfo(),
    });
    const menu = loadMenuWithElectron(buildFakeElectron())(ctx);
    menu.buildTrayMenu();
    assert.ok(trayTemplate, "tray menu should be built");
    assert.strictEqual(trayTemplate[0].label, "Today $169 / $500 (34%)");
    assert.strictEqual(trayTemplate[0].enabled, false);
    assert.strictEqual(trayTemplate[4].type, "separator");
  });
});
