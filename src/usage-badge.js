"use strict";

const { BrowserWindow } = require("electron");
const path = require("path");
const { keepOutOfTaskbar } = require("./taskbar");
const { clampTextScale, scaleWidth, scaleHeight, applyZoomToWindow } = require("./text-scale");
const { applyStationaryCollectionBehavior } = require("./mac-window");

const isLinux = process.platform === "linux";
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
const WIN_TOPMOST_LEVEL = "pop-up-menu";
const LINUX_WINDOW_TYPE = "toolbar";
// CSS px (multiple of 20 → integral DIP width at every 5% textScale step).
const WIDTH = 140;
const HEIGHT = 22;
const EDGE_MARGIN = 4;
// Negative: tuck the badge up against the character's feet — the theme
// anchor rect includes a few px of empty art/shadow below the sprite.
const GAP_BELOW = -10;
const GAP_ABOVE = 4;

// Badge-specific placement: centered on the pet horizontally, below the
// pet when there is room, otherwise above. The badge always stays fully
// inside ONE display's work area — macOS with "Displays have separate
// Spaces" (the default) refuses windows that span displays, so the
// caller picks the work area of the display hosting the pet's anchor
// center and the badge jumps displays together with the pet.
// reservedBelow accounts for the HUD / permission stack / update bubble
// that also sit below the pet.
function computeUsageBadgeBounds({ width, height, gapBelow, gapAbove, edgeMargin, workArea, followRect, reservedBelow = 0 }) {
  if (!workArea || !followRect) return null;
  const cx = Math.round((followRect.left + followRect.right) / 2);
  const x = Math.max(
    workArea.x + edgeMargin,
    Math.min(cx - Math.round(width / 2), workArea.x + workArea.width - width - edgeMargin)
  );
  const belowY = Math.round(followRect.bottom) + gapBelow + Math.max(0, reservedBelow);
  let y;
  if (belowY + height <= workArea.y + workArea.height - edgeMargin) {
    y = belowY;
  } else {
    y = Math.max(workArea.y + edgeMargin, Math.round(followRect.top) - gapAbove - height);
  }
  return { x, y, width, height };
}

// Percent of the daily goal spent (0+, uncapped), or null when unusable.
function badgePercent(usage) {
  if (!usage || usage.enabled !== true) return null;
  const spent = Number(usage.spentUsd);
  const goal = Number(usage.goalUsd);
  if (!Number.isFinite(spent) || !Number.isFinite(goal) || goal <= 0) return null;
  return Number.isFinite(Number(usage.percentOfGoal))
    ? Math.max(0, Math.round(Number(usage.percentOfGoal)))
    : Math.max(0, Math.round((spent / goal) * 100));
}

// Compact pill text for the badge: "$96 / $500 (19%)".
function formatBadgeText(usage) {
  const percent = badgePercent(usage);
  if (percent == null) return null;
  const fmt = (n) => {
    if (n >= 10) return `$${Math.round(n)}`;
    return `$${Number(n.toFixed(n >= 1 ? 1 : 2))}`;
  };
  return `${fmt(Number(usage.spentUsd))} / ${fmt(Number(usage.goalUsd))} (${percent}%)`;
}

// Tone for the badge accent: 'goal' (reached), 'behind' (under 80% of
// expected pace), 'neutral' otherwise.
function badgeTone(usage) {
  if (!usage) return "neutral";
  const spent = Number(usage.spentUsd);
  const expected = Number(usage.expectedUsd);
  const percent = Number(usage.percentOfGoal);
  if (Number.isFinite(percent) && percent >= 100) return "goal";
  if (Number.isFinite(expected) && Number.isFinite(spent) && spent < expected * 0.8) return "behind";
  return "neutral";
}

// Always-on tiny pill anchored to the pet showing today's usage versus
// the daily goal. Fully click-through; visible whenever the daily goal
// is enabled and the pet is shown (independent of live sessions).
module.exports = function initUsageBadge(ctx) {
  let badge = null;
  let activePayload = null;

  function getTextScale() {
    return clampTextScale(typeof ctx.getTextScale === "function" ? ctx.getTextScale() : 1);
  }

  function ensureBadge() {
    if (badge && !badge.isDestroyed()) return badge;
    const scale = getTextScale();
    badge = new BrowserWindow({
      width: scaleWidth(WIDTH, scale),
      height: scaleHeight(HEIGHT, scale),
      // Child of the pet window: macOS window management (Stage Manager
      // screen-edge reservation) snaps top-level windows that are
      // positioned programmatically, but leaves child windows alone —
      // they move as a unit with their (user-draggable, exempt) parent.
      ...(isMac && ctx.win && !ctx.win.isDestroyed() ? { parent: ctx.win } : {}),
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: !isMac,
      resizable: false,
      skipTaskbar: true,
      hasShadow: false,
      focusable: false,
      ...(isLinux ? { type: LINUX_WINDOW_TYPE } : {}),
      ...(isMac ? { type: "panel" } : {}),
      webPreferences: {
        preload: path.join(__dirname, "preload-usage-badge.js"),
        nodeIntegration: false,
        contextIsolation: true,
        // Never-focused tiny window: without this Chromium decides it is
        // occluded and stops repainting, freezing the displayed numbers.
        backgroundThrottling: false,
      },
    });
    if (isWin) badge.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
    // Pure display surface: never intercept mouse events near the pet.
    badge.setIgnoreMouseEvents(true);
    badge.loadFile(path.join(__dirname, "usage-badge.html"));
    badge.on("closed", () => {
      badge = null;
    });
    badge.webContents.once("did-finish-load", () => {
      applyZoomToWindow(badge, getTextScale());
      if (activePayload) badge.webContents.send("usage-badge-show", activePayload);
    });
    if (typeof ctx.guardAlwaysOnTop === "function") ctx.guardAlwaysOnTop(badge);
    return badge;
  }

  // Stack clear of the session HUD, permission bubbles, and the update
  // bubble by reserving their combined height below the pet.
  function getReservedHeight() {
    const scale = getTextScale();
    let total = 0;
    const pending = typeof ctx.getPendingPermissions === "function" ? ctx.getPendingPermissions() : [];
    for (const perm of pending) {
      if (!perm || !perm.bubble || perm.bubble.isDestroyed() || !perm.bubble.isVisible()) continue;
      total += scaleHeight(perm.measuredHeight || 200, scale) + Math.round(GAP_ABOVE * scale);
    }
    if (typeof ctx.getUpdateBubbleWindow === "function") {
      let win = null;
      try { win = ctx.getUpdateBubbleWindow(); } catch (_err) {}
      if (win && !win.isDestroyed() && win.isVisible()) {
        try { total += win.getBounds().height + Math.round(GAP_ABOVE * scale); } catch (_err) {}
      }
    }
    return total;
  }

  function computeBounds(scale = getTextScale()) {
    if (!ctx.win || ctx.win.isDestroyed()) return null;
    const petBounds = ctx.getPetWindowBounds();
    const anchorRect = typeof ctx.getUpdateBubbleAnchorRect === "function"
      ? ctx.getUpdateBubbleAnchorRect(petBounds)
      : null;
    const followRect = anchorRect || ctx.getHitRectScreen(petBounds);
    // Pick the display by the ANCHOR center (the visible character), not
    // the window center: the pet window has generous margins, and at a
    // display seam the wrong pick parks the badge on the wrong screen.
    const cx = followRect
      ? (followRect.left + followRect.right) / 2
      : petBounds.x + petBounds.width / 2;
    const cy = followRect
      ? (followRect.top + followRect.bottom) / 2
      : petBounds.y + petBounds.height / 2;
    const wa = ctx.getNearestWorkArea(cx, cy);
    const hudReserved = typeof ctx.getHudReservedOffset === "function" ? ctx.getHudReservedOffset() : 0;
    return computeUsageBadgeBounds({
      width: scaleWidth(WIDTH, scale),
      height: scaleHeight(HEIGHT, scale),
      gapBelow: Math.round(GAP_BELOW * scale),
      gapAbove: Math.round(GAP_ABOVE * scale),
      edgeMargin: Math.round(EDGE_MARGIN * scale),
      workArea: wa,
      followRect,
      reservedBelow: getReservedHeight() + Math.max(0, hudReserved),
    });
  }

  function repositionUsageBadge() {
    if (!badge || badge.isDestroyed()) return;
    const scale = getTextScale();
    applyZoomToWindow(badge, scale);
    const bounds = computeBounds(scale);
    if (bounds) badge.setBounds(bounds);
  }

  function syncVisibility() {
    if (!badge || badge.isDestroyed()) return;
    if (!activePayload || ctx.petHidden) {
      badge.hide();
      return;
    }
    badge.showInactive();
    keepOutOfTaskbar(badge);
    // Exempt the badge from macOS window management (Stage Manager etc.)
    // the same way the pet/HUD/bubbles are: stationary collection
    // behavior + private SkyLight space. Must run after show.
    if (isMac) applyStationaryCollectionBehavior(badge);
    if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
  }

  // payload: output of getDailyUsageForHud() (or null to hide).
  function updateUsageBadge(usage) {
    const text = formatBadgeText(usage);
    if (!text) {
      activePayload = null;
      if (badge && !badge.isDestroyed()) badge.hide();
      return;
    }
    activePayload = {
      text,
      tone: badgeTone(usage),
      percent: Math.min(100, badgePercent(usage) || 0),
      // Thin top line: hottest fresh 5h quota window (Claude/Codex).
      quotaPercent: Number.isFinite(Number(usage.quotaPercent))
        ? Math.max(0, Math.min(100, Math.round(Number(usage.quotaPercent))))
        : null,
    };
    if (!ctx.win || ctx.win.isDestroyed()) return; // before app windows exist
    const win = ensureBadge();
    const send = () => {
      if (!win || win.isDestroyed()) return;
      win.webContents.send("usage-badge-show", activePayload);
      repositionUsageBadge();
      syncVisibility();
    };
    if (win.webContents.isLoading()) {
      win.webContents.once("did-finish-load", send);
    } else {
      send();
    }
  }

  function hideUsageBadge() {
    if (badge && !badge.isDestroyed()) badge.hide();
  }

  function cleanup() {
    if (badge && !badge.isDestroyed()) badge.destroy();
    badge = null;
  }

  return {
    updateUsageBadge,
    repositionUsageBadge,
    syncVisibility,
    hideUsageBadge,
    cleanup,
    getBadgeWindow: () => badge,
  };
};

module.exports.__test = { formatBadgeText, badgeTone, badgePercent, computeUsageBadgeBounds };
