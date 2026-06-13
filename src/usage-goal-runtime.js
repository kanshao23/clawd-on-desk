"use strict";

const { computePacing, weekStartDayKey } = require("./usage-cost");

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const PACE_REMINDER_COOLDOWN_MS = 60 * 60 * 1000;
// Trigger a "behind schedule" nudge when the shortfall exceeds this
// fraction of the daily goal.
const BEHIND_TRIGGER_RATIO = 0.15;

function formatUsd(value) {
  const n = Number(value) || 0;
  return `$${n >= 100 ? Math.round(n) : n.toFixed(n >= 10 ? 1 : 2)}`;
}

// Decide whether a pacing reminder should fire. Pure, for tests.
// Returns null or {kind: 'pace-behind'|'pace-ahead', pacing}.
function evaluatePace(goal, spentUsd, now) {
  if (!goal || goal.enabled !== true || goal.remindersEnabled !== true) return null;
  const pacing = computePacing(goal, spentUsd, now);
  if (!pacing || !pacing.inActiveWindow) return null;
  const behindUsd = pacing.expectedUsd - pacing.spentUsd;
  if (behindUsd > pacing.goalUsd * BEHIND_TRIGGER_RATIO) {
    return { kind: "pace-behind", pacing };
  }
  if (pacing.spentUsd >= pacing.goalUsd) {
    return { kind: "pace-ahead", pacing };
  }
  return null;
}

// Decide which quota windows cross the warning threshold. Pure.
// Each fired warning is keyed by source+name+resetsAt so one window
// only warns once per reset period.
function evaluateQuota(quotaSettings, windows, firedKeys) {
  if (!quotaSettings || quotaSettings.enabled !== true) return [];
  const threshold = Number(quotaSettings.thresholdPercent);
  if (!Number.isFinite(threshold)) return [];
  const out = [];
  for (const win of windows || []) {
    if (!win || !Number.isFinite(Number(win.usedPercent))) continue;
    if (win.usedPercent < threshold) continue;
    const key = `${win.source}:${win.name}:${win.resetsAtMs || ""}`;
    if (firedKeys.has(key)) continue;
    out.push({ key, window: win });
  }
  return out;
}

// Periodically checks daily-goal pacing and account quota, and surfaces
// reminders through the notice bubble.
//
// ctx: {
//   t(key) — translator bound to current lang,
//   getDailyUsageGoal() — prefs object,
//   getQuotaWarning() — prefs object,
//   getUsageSummary() — aggregator summary or null,
//   getQuotaWindows() — quota-monitor windows,
//   showNoticeBubble(payload),
//   now?() => Date,
// }
module.exports = function initUsageGoalRuntime(ctx) {
  const now = typeof ctx.now === "function" ? ctx.now : () => new Date();
  let timer = null;
  let lastPaceReminderAt = 0;
  let lastPaceKind = "";
  let firedQuotaKeys = new Set();
  let firedDayKey = "";

  function t(key) {
    return typeof ctx.t === "function" ? ctx.t(key) : key;
  }

  function fill(template, vars) {
    let out = String(template);
    for (const [name, value] of Object.entries(vars)) {
      out = out.split(`{${name}}`).join(String(value));
    }
    return out;
  }

  function checkPace(nowDate) {
    const goal = typeof ctx.getDailyUsageGoal === "function" ? ctx.getDailyUsageGoal() : null;
    const summary = typeof ctx.getUsageSummary === "function" ? ctx.getUsageSummary() : null;
    if (!goal || !summary) return;
    const verdict = evaluatePace(goal, summary.spentUsd, nowDate);
    if (!verdict) {
      lastPaceKind = "";
      return;
    }
    const nowMs = nowDate.getTime();
    // Same-kind reminders respect the cooldown; a kind change (e.g.
    // behind → goal reached) may fire immediately.
    if (verdict.kind === lastPaceKind && nowMs - lastPaceReminderAt < PACE_REMINDER_COOLDOWN_MS) return;
    // "Goal reached" congratulation fires once per day.
    if (verdict.kind === "pace-ahead" && lastPaceKind === "pace-ahead") return;
    const pacing = verdict.pacing;
    const vars = {
      spent: formatUsd(pacing.spentUsd),
      goal: formatUsd(pacing.goalUsd),
      expected: formatUsd(pacing.expectedUsd),
      percent: pacing.percentOfGoal,
    };
    const shown = ctx.showNoticeBubble({
      kind: verdict.kind,
      title: t("usageNoticeTitle"),
      message: verdict.kind === "pace-behind"
        ? fill(t("usageNoticeBehind"), vars)
        : fill(t("usageNoticeGoalReached"), vars),
    });
    if (shown) {
      // Goal reached for the first time this period: let the pet celebrate.
      if (verdict.kind === "pace-ahead" && lastPaceKind !== "pace-ahead"
        && typeof ctx.celebrateGoal === "function") {
        try { ctx.celebrateGoal(); } catch (_err) {}
      }
      lastPaceReminderAt = nowMs;
      lastPaceKind = verdict.kind;
    }
  }

  function checkQuota(nowDate) {
    const settings = typeof ctx.getQuotaWarning === "function" ? ctx.getQuotaWarning() : null;
    const windows = typeof ctx.getQuotaWindows === "function" ? ctx.getQuotaWindows() : [];
    const fired = evaluateQuota(settings, windows, firedQuotaKeys);
    if (!fired.length) return;
    // Show the most urgent window only; mark all crossed windows as
    // fired so the next reset is required before they warn again.
    fired.sort((a, b) => b.window.usedPercent - a.window.usedPercent);
    const top = fired[0].window;
    const sourceLabel = top.source === "claude" ? "Claude" : "Codex";
    const windowLabel = top.windowMinutes === 300
      ? t("usageQuotaWindow5h")
      : (top.windowMinutes === 10080 ? t("usageQuotaWindowWeekly") : (top.name || ""));
    const resetLabel = top.resetsAtMs
      ? new Date(top.resetsAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";
    const shown = ctx.showNoticeBubble({
      kind: "quota",
      title: t("usageQuotaTitle"),
      message: fill(t("usageQuotaMessage"), {
        source: sourceLabel,
        window: windowLabel,
        percent: Math.round(top.usedPercent),
        reset: resetLabel,
      }),
    });
    if (shown) {
      for (const item of fired) firedQuotaKeys.add(item.key);
    }
  }

  function checkOnce() {
    const nowDate = now();
    const goal = typeof ctx.getDailyUsageGoal === "function" ? ctx.getDailyUsageGoal() : null;
    // Pace state resets per goal period (day or Monday-based week);
    // quota fired-keys still reset daily (they are also keyed by resetsAt).
    const periodKey = goal && goal.period === "weekly"
      ? `w:${weekStartDayKey(nowDate)}`
      : nowDate.toDateString();
    if (periodKey !== firedDayKey) {
      firedDayKey = periodKey;
      lastPaceKind = "";
      lastPaceReminderAt = 0;
      firedQuotaKeys = new Set();
    }
    try {
      checkPace(nowDate);
    } catch (_err) {}
    try {
      checkQuota(nowDate);
    } catch (_err) {}
  }

  function start() {
    if (timer) return;
    timer = setInterval(checkOnce, CHECK_INTERVAL_MS);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, checkOnce };
};

module.exports.__test = { evaluatePace, evaluateQuota, formatUsd };
