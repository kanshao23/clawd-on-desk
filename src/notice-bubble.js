"use strict";

const { BrowserWindow } = require("electron");
const path = require("path");
const { keepOutOfTaskbar } = require("./taskbar");
const { clampTextScale, scaleWidth, scaleHeight, applyZoomToWindow } = require("./text-scale");
const { computeUpdateBubbleBounds } = require("./update-bubble");

const isLinux = process.platform === "linux";
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
const WIN_TOPMOST_LEVEL = "pop-up-menu";
const LINUX_WINDOW_TYPE = "toolbar";
// CSS px (multiple of 20 → integral DIP width at every 5% textScale step).
const WIDTH = 300;
const EDGE_MARGIN = 8;
const GAP = 6;
const MAX_WORK_AREA_WIDTH_RATIO = 0.9;
const MAC_FLOATING_TOPMOST_DELAY_MS = 120;
const DEFAULT_AUTO_CLOSE_MS = 12000;

function requiredDependency(value, name, owner) {
  if (!value) throw new Error(`${owner} requires ${name}`);
  return value;
}

function registerNoticeBubbleIpc(options = {}) {
  const ipcMain = requiredDependency(options.ipcMain, "ipcMain", "registerNoticeBubbleIpc");
  const noticeBubble = requiredDependency(options.noticeBubble, "noticeBubble", "registerNoticeBubbleIpc");
  const disposers = [];

  function on(channel, listener) {
    ipcMain.on(channel, listener);
    disposers.push(() => ipcMain.removeListener(channel, listener));
  }

  on("notice-bubble-height", (event, height) => noticeBubble.handleNoticeBubbleHeight(event, height));
  on("notice-bubble-dismiss", (event) => noticeBubble.handleNoticeBubbleDismiss(event));

  return {
    dispose() {
      while (disposers.length) {
        const dispose = disposers.pop();
        dispose();
      }
    },
  };
}

function deferMacFloatingVisibility(ctx, win) {
  if (!isMac || !win || win.isDestroyed()) return;
  const deferUntil = Date.now() + MAC_FLOATING_TOPMOST_DELAY_MS;
  win.__clawdMacDeferredVisibilityUntil = deferUntil;
  setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    if (win.__clawdMacDeferredVisibilityUntil === deferUntil) {
      delete win.__clawdMacDeferredVisibilityUntil;
    }
    if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
  }, MAC_FLOATING_TOPMOST_DELAY_MS);
}

function estimateHeight(payload) {
  let height = 64;
  if (payload && payload.message) {
    const text = String(payload.message);
    const lines = text.split(/\r?\n/).length + Math.floor(text.length / 36);
    height += Math.max(0, lines - 1) * 18;
  }
  return height;
}

// Transient text notice anchored to the pet, sharing positioning with
// the update bubble. Suppressed entirely under DND and while the pet is
// hidden (mini mode / hidden pet). payload: {title, message, kind, lang,
// autoCloseMs}. kind ∈ 'pace-behind' | 'pace-ahead' | 'quota'.
module.exports = function initNoticeBubble(ctx) {
  let bubble = null;
  // CSS px, as reported by the renderer; converted to DIP where consumed.
  let measuredHeight = 0;
  let activePayload = null;
  let hideTimer = null;
  let autoCloseTimer = null;

  function getTextScale() {
    return clampTextScale(typeof ctx.getTextScale === "function" ? ctx.getTextScale() : 1);
  }

  function getPermissionStackHeight() {
    const pending = typeof ctx.getPendingPermissions === "function" ? ctx.getPendingPermissions() : [];
    const scale = getTextScale();
    let total = 0;
    for (const perm of pending) {
      if (!perm || !perm.bubble || perm.bubble.isDestroyed() || !perm.bubble.isVisible()) continue;
      total += scaleHeight(perm.measuredHeight || 200, scale);
      total += Math.round(GAP * scale);
    }
    return total;
  }

  // The notice bubble must also avoid the update bubble when both are
  // visible; stack below it by reserving its height.
  function getUpdateBubbleOffset() {
    if (typeof ctx.getUpdateBubbleWindow !== "function") return 0;
    let win = null;
    try { win = ctx.getUpdateBubbleWindow(); } catch (_err) {}
    if (!win || win.isDestroyed() || !win.isVisible()) return 0;
    try {
      return win.getBounds().height + Math.round(GAP * getTextScale());
    } catch (_err) {
      return 0;
    }
  }

  function ensureBubble() {
    if (bubble && !bubble.isDestroyed()) return bubble;

    const scale = getTextScale();
    bubble = new BrowserWindow({
      width: scaleWidth(WIDTH, scale),
      height: scaleHeight(estimateHeight(activePayload), scale),
      // Child of the pet window: exempts the bubble from macOS window
      // management (Stage Manager snaps programmatically-positioned
      // top-level windows away from its reserved screen edge).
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
        preload: path.join(__dirname, "preload-notice-bubble.js"),
        nodeIntegration: false,
        contextIsolation: true,
        // Same as usage-badge: keep the never-focused window painting.
        backgroundThrottling: false,
      },
    });

    if (isWin) bubble.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);

    bubble.loadFile(path.join(__dirname, "notice-bubble.html"));
    bubble.on("closed", () => {
      bubble = null;
      measuredHeight = 0;
    });

    bubble.webContents.once("did-finish-load", () => {
      applyZoomToWindow(bubble, getTextScale());
      if (activePayload) bubble.webContents.send("notice-bubble-show", activePayload);
    });

    if (typeof ctx.guardAlwaysOnTop === "function") ctx.guardAlwaysOnTop(bubble);
    return bubble;
  }

  function computeBounds(scale = getTextScale()) {
    if (!ctx.win || ctx.win.isDestroyed()) return null;
    const petBounds = ctx.getPetWindowBounds();
    const cx = petBounds.x + petBounds.width / 2;
    const cy = petBounds.y + petBounds.height / 2;
    const wa = ctx.getNearestWorkArea(cx, cy);
    const height = scaleHeight(measuredHeight || estimateHeight(activePayload), scale);
    const reservedHeight = getPermissionStackHeight() + getUpdateBubbleOffset();
    const anchorRect = ctx.bubbleFollowPet && typeof ctx.getUpdateBubbleAnchorRect === "function"
      ? ctx.getUpdateBubbleAnchorRect(petBounds)
      : null;
    const hitRect = ctx.bubbleFollowPet ? ctx.getHitRectScreen(petBounds) : null;

    return computeUpdateBubbleBounds({
      bubbleFollowPet: ctx.bubbleFollowPet,
      width: Math.min(scaleWidth(WIDTH, scale), Math.floor(wa.width * MAX_WORK_AREA_WIDTH_RATIO)),
      edgeMargin: Math.round(EDGE_MARGIN * scale),
      gap: Math.round(GAP * scale),
      height,
      reservedHeight,
      hudReservedOffset: typeof ctx.getHudReservedOffset === "function" ? ctx.getHudReservedOffset() : 0,
      workArea: wa,
      petBounds,
      anchorRect,
      hitRect,
    });
  }

  function repositionNoticeBubble() {
    if (!bubble || bubble.isDestroyed()) return;
    const scale = getTextScale();
    applyZoomToWindow(bubble, scale);
    const bounds = computeBounds(scale);
    if (bounds) bubble.setBounds(bounds);
  }

  function syncVisibility() {
    if (!bubble || bubble.isDestroyed() || !activePayload) return;
    if (ctx.petHidden || ctx.doNotDisturb) {
      bubble.hide();
      return;
    }
    bubble.showInactive();
    keepOutOfTaskbar(bubble);
    if (isMac) deferMacFloatingVisibility(ctx, bubble);
    else if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
  }

  function clearAutoCloseTimer() {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
  }

  function showNoticeBubble(payload) {
    if (!payload || ctx.doNotDisturb || ctx.petHidden) return false;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    clearAutoCloseTimer();
    activePayload = payload;
    const win = ensureBubble();

    const send = () => {
      measuredHeight = 0;
      repositionNoticeBubble();
      if (win && !win.isDestroyed()) {
        win.webContents.send("notice-bubble-show", payload);
        syncVisibility();
        const autoCloseMs = Number(payload.autoCloseMs) > 0 ? Number(payload.autoCloseMs) : DEFAULT_AUTO_CLOSE_MS;
        autoCloseTimer = setTimeout(() => {
          autoCloseTimer = null;
          hideNoticeBubble();
        }, autoCloseMs);
      }
    };

    if (win.webContents.isLoading()) {
      win.webContents.once("did-finish-load", send);
    } else {
      send();
    }
    return true;
  }

  function hideNoticeBubble() {
    activePayload = null;
    if (!bubble || bubble.isDestroyed()) return;
    bubble.webContents.send("notice-bubble-hide");
    clearAutoCloseTimer();
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (bubble && !bubble.isDestroyed()) bubble.hide();
    }, 250);
  }

  function handleNoticeBubbleDismiss(event) {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (!bubble || senderWin !== bubble) return;
    hideNoticeBubble();
  }

  function handleNoticeBubbleHeight(event, height) {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (!bubble || senderWin !== bubble) return;
    if (typeof height === "number" && height > 0) {
      measuredHeight = Math.ceil(height);
      repositionNoticeBubble();
    }
  }

  function cleanup() {
    if (hideTimer) clearTimeout(hideTimer);
    clearAutoCloseTimer();
    if (bubble && !bubble.isDestroyed()) bubble.destroy();
    bubble = null;
  }

  return {
    showNoticeBubble,
    hideNoticeBubble,
    repositionNoticeBubble,
    handleNoticeBubbleDismiss,
    handleNoticeBubbleHeight,
    syncVisibility,
    cleanup,
    getBubbleWindow: () => bubble,
    isVisible: () => !!(bubble && !bubble.isDestroyed() && bubble.isVisible()),
  };
};

module.exports.registerNoticeBubbleIpc = registerNoticeBubbleIpc;
module.exports.__test = { estimateHeight };
