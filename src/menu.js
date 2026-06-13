"use strict";

const { app, BrowserWindow, screen, Menu, Tray, nativeImage, dialog } = require("electron");
const path = require("path");
const { keepOutOfTaskbar } = require("./taskbar");

const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
const isLinux = process.platform === "linux";

// Login-item / autostart helpers and the openAtLogin write path live in
// src/login-item.js + main.js's settings-actions effect. menu.js used to
// inline them but now just renders a checkbox bound to ctx.openAtLogin.

const WIN_TOPMOST_LEVEL = "pop-up-menu"; // above taskbar-level UI

// ── Window size presets (mirrored from main.js for resizeWindow) ──
const SIZES = {
  S: { width: 200, height: 200 },
  M: { width: 280, height: 280 },
  L: { width: 360, height: 360 },
};

// i18n string pool + translator factory live in src/i18n.js so the future
// settings panel can share them. menu.js binds the translator to ctx.lang.
const { createTranslator } = require("./i18n");

module.exports = function initMenu(ctx) {
  // ── Translation helper (bound to ctx.lang via the shared i18n module) ──
  const t = createTranslator(() => ctx.lang);

  function isMiniSupported() {
    const caps = typeof ctx.getActiveThemeCapabilities === "function"
      ? ctx.getActiveThemeCapabilities()
      : null;
    if (caps && typeof caps.miniMode === "boolean") return caps.miniMode;
    return true;
  }

  function buildMiniModeMenuItem() {
    const miniSupported = isMiniSupported();
    const inMiniMode = ctx.getMiniMode();
    const miniDisabled = typeof ctx.getDisableMiniMode === "function" && ctx.getDisableMiniMode();
    return {
      label: inMiniMode ? t("exitMiniMode") : t("miniMode"),
      enabled: !ctx.getMiniTransitioning()
        && (inMiniMode || (!miniDisabled && miniSupported && !(ctx.doNotDisturb && !inMiniMode))),
      click: () => {
        if (inMiniMode) return ctx.exitMiniMode();
        if (miniDisabled) return undefined;
        return ctx.enterMiniViaMenu();
      },
    };
  }

  // DANGER "auto-pilot" quick toggle. Enabling auto-approves EVERY agent
  // permission request with no prompt, so the enable path is gated behind a
  // native modal confirm. Disabling is immediate. After either decision we
  // rebuild menus so the checkbox reflects the committed value (Electron has
  // already flipped the visual optimistically on click).
  function buildAutoApproveMenuItem() {
    return {
      label: t("menuAutoApproveAll"),
      type: "checkbox",
      checked: !!ctx.autoApproveAllPermissions,
      click: (menuItem) => {
        const wantOn = menuItem.checked;
        if (!wantOn) {
          ctx.autoApproveAllPermissions = false;
          return;
        }
        // Revert the optimistic check until the user confirms.
        menuItem.checked = false;
        // No parent window: attaching the dialog to ctx.win (the small pet
        // window) makes macOS render it as a sheet centered on the pet. A
        // parentless dialog is a standalone window centered on the screen,
        // which is what a danger confirmation should be.
        Promise.resolve(
          dialog.showMessageBox({
            type: "warning",
            buttons: [t("autoApproveAllConfirmEnable"), t("autoApproveAllConfirmCancel")],
            defaultId: 1,
            cancelId: 1,
            title: t("autoApproveAllConfirmTitle"),
            message: t("autoApproveAllConfirmTitle"),
            detail: t("autoApproveAllConfirmDetail"),
          })
        ).then((res) => {
          if (res && res.response === 0) {
            ctx.autoApproveAllPermissions = true;
          }
          rebuildAllMenus();
        }).catch((err) => {
          console.warn("Clawd: auto-pilot confirm failed:", err && err.message);
          rebuildAllMenus();
        });
      },
    };
  }

  function buildBringToPrimaryDisplayMenuItem() {
    return {
      label: t("bringPetToPrimaryDisplay"),
      enabled: typeof ctx.bringPetToPrimaryDisplay === "function"
        && !ctx.getMiniMode()
        && !ctx.getMiniTransitioning(),
      click: () => {
        if (typeof ctx.bringPetToPrimaryDisplay === "function") {
          ctx.bringPetToPrimaryDisplay();
        }
      },
    };
  }

  // ── Usage summary (tray + context menu header) ──
  // Non-interactive header lines fed by ctx.getUsageMenuInfo() (main.js).
  // When the hook is missing or returns null the section vanishes entirely,
  // leaving the menu exactly as before.
  const USAGE_AGENT_LABELS = { claude: "Claude", codex: "Codex" };

  function usageAgentLabel(source) {
    if (USAGE_AGENT_LABELS[source]) return USAGE_AGENT_LABELS[source];
    const s = String(source || "");
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  // Money format: >= $10 rounds to whole dollars, < $10 keeps one decimal.
  function formatUsageUsd(value) {
    const n = Number(value) || 0;
    return n >= 10 ? `$${Math.round(n)}` : `$${n.toFixed(1)}`;
  }

  function formatUsageTime(ms) {
    return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function buildUsageSummaryItems() {
    if (typeof ctx.getUsageMenuInfo !== "function") return [];
    let info;
    try {
      info = ctx.getUsageMenuInfo();
    } catch (err) {
      console.warn("Clawd: getUsageMenuInfo failed:", err && err.message);
      return [];
    }
    if (!info) return [];

    const items = [];

    // Line 1: spent vs goal (daily/weekly), or plain spend when no goal is set
    const pacing = info.enabled ? info.pacing : null;
    if (pacing) {
      const key = pacing.period === "weekly" ? "menuUsageWeek" : "menuUsageToday";
      items.push({
        label: t(key)
          .replace("{spent}", formatUsageUsd(pacing.spentUsd))
          .replace("{goal}", formatUsageUsd(pacing.goalUsd))
          .replace("{percent}", Math.round(pacing.percentOfGoal)),
        enabled: false,
      });
    } else {
      items.push({
        label: t("menuUsageTodayNoGoal").replace("{spent}", formatUsageUsd(info.todaySpentUsd)),
        enabled: false,
      });
    }

    // Line 2: burn-rate projection (+ goal ETA when known)
    if (info.projection) {
      const projected = formatUsageUsd(info.projection.projectedPeriodEndUsd);
      const label = info.projection.goalEtaMs != null
        ? t("menuUsageProjection")
          .replace("{projected}", projected)
          .replace("{eta}", formatUsageTime(info.projection.goalEtaMs))
        : t("menuUsageProjectionNoEta").replace("{projected}", projected);
      items.push({ label, enabled: false });
    }

    // Line 3: 5-hour-window quotas, e.g. "Claude 5h 22% (→18:40) · Codex 5h 4%"
    const fiveHour = Array.isArray(info.quotas)
      ? info.quotas.filter((q) => q && q.windowMinutes === 300)
      : [];

    // Per-agent lines: spend + 5h quota on one row each, e.g.
    // "Claude  $150 · 5h 22% (→18:40)" / "Codex  $19 · 5h 4%"
    const byAgent = info.byAgent || {};
    for (const source of ["claude", "codex"]) {
      const spent = Number(byAgent[source]) || 0;
      const quota = fiveHour.find((q) => q.source === source) || null;
      if (spent <= 0 && !quota) continue;
      const parts = [];
      if (spent > 0) parts.push(formatUsageUsd(spent));
      if (quota) {
        let part = `5h ${Math.round(quota.usedPercent)}%`;
        if (quota.exhaustEtaMs != null) part += ` (→${formatUsageTime(quota.exhaustEtaMs)})`;
        parts.push(part);
      }
      items.push({
        label: `${usageAgentLabel(source)}  ${parts.join(" · ")}`,
        enabled: false,
      });
    }

    items.push({ type: "separator" });
    return items;
  }

  // ── System tray ──
  function createTray() {
    if (ctx.tray) return;
    let icon;
    if (isMac) {
      icon = nativeImage.createFromPath(path.join(__dirname, "../assets/tray-iconTemplate.png"));
      icon.setTemplateImage(true);
    } else {
      icon = nativeImage.createFromPath(path.join(__dirname, "../assets/tray-icon.png")).resize({ width: 32, height: 32 });
    }
    ctx.tray = new Tray(icon);
    ctx.tray.setToolTip("Clawd Desktop Pet");
    buildTrayMenu();
  }

  function destroyTray() {
    if (!ctx.tray) return;
    ctx.tray.destroy();
    ctx.tray = null;
  }

  function applyDockVisibility() {
    if (!isMac) return;
    if (ctx.showDock) {
      app.setActivationPolicy("regular");
      if (app.dock) app.dock.show();
    } else {
      app.setActivationPolicy("accessory");
      if (app.dock) app.dock.hide();
    }
    // dock.hide()/show() resets NSWindowCollectionBehavior — re-apply fullscreen visibility
    ctx.reapplyMacVisibility();
  }

  function buildTrayMenu() {
    if (!ctx.tray) return;
    const items = [
      ...buildUsageSummaryItems(),
      {
        label: ctx.doNotDisturb ? t("wake") : t("sleep"),
        click: () => ctx.doNotDisturb ? ctx.disableDoNotDisturb() : ctx.enableDoNotDisturb(),
      },
      buildMiniModeMenuItem(),
      { type: "separator" },
      // Quick-toggle noise controls. Other settings (language, theme, bubble
      // follow, start-with-Claude, updates, etc.) were moved out of the tray
      // and now live only in the Settings panel / About tab.
      {
        label: t("hideBubbles"),
        type: "checkbox",
        checked: ctx.hideBubbles,
        click: (menuItem) => { ctx.hideBubbles = menuItem.checked; },
      },
      buildAutoApproveMenuItem(),
      {
        label: t("soundEffects"),
        type: "checkbox",
        checked: !ctx.soundMuted,
        click: (menuItem) => { ctx.soundMuted = !menuItem.checked; },
      },
      { type: "separator" },
      {
        label: t("startOnLogin"),
        type: "checkbox",
        // Bound to prefs via ctx.openAtLogin. The setter routes to
        // settings-controller → openAtLogin pre-commit gate, which calls the
        // OS API. Subscriber in main.js rebuilds the menu on commit, so the
        // checkbox updates without explicit buildTrayMenu/buildContextMenu().
        checked: ctx.openAtLogin,
        click: (menuItem) => { ctx.openAtLogin = menuItem.checked; },
      },
    ];
    // macOS: Dock and Menu Bar visibility toggles
    if (isMac) {
      items.push(
        { type: "separator" },
        {
          label: t("showInMenuBar"),
          type: "checkbox",
          checked: ctx.showTray,
          enabled: ctx.showTray ? ctx.showDock : true, // can't uncheck if Dock is already hidden
          click: (menuItem) => { ctx.showTray = menuItem.checked; },
        },
        {
          label: t("showInDock"),
          type: "checkbox",
          checked: ctx.showDock,
          enabled: ctx.showDock ? ctx.showTray : true, // can't uncheck if Menu Bar is already hidden
          click: (menuItem) => { ctx.showDock = menuItem.checked; },
        },
      );
    }
    items.push(
      { type: "separator" },
      {
        label: t("settings"),
        click: () => ctx.openSettingsWindow(),
      },
      {
        label: t("openDashboard"),
        click: () => {
          if (typeof ctx.openDashboard === "function") ctx.openDashboard();
        },
      },
      buildBringToPrimaryDisplayMenuItem(),
    );
    // #329: surface the update item in the tray menu. The label switches
    // to "Update available · vX" / "Update Ready" when applicable. Click
    // routes to checkForUpdates / quitAndInstall via getUpdateMenuItem.
    if (typeof ctx.getUpdateMenuItem === "function") {
      const updateItem = ctx.getUpdateMenuItem();
      if (updateItem) items.push({ type: "separator" }, updateItem);
    }
    items.push(
      { type: "separator" },
      {
        label: ctx.petHidden ? t("showPet") : t("hidePet"),
        click: () => ctx.togglePetVisibility(),
      },
      { type: "separator" },
      { label: t("quit"), click: () => requestAppQuit() },
    );
    ctx.tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  function rebuildAllMenus() {
    buildTrayMenu();
    buildContextMenu();
  }

  function requestAppQuit() {
    ctx.isQuitting = true;
    app.quit();
  }

  function ensureContextMenuOwner() {
    if (ctx.contextMenuOwner && !ctx.contextMenuOwner.isDestroyed()) return ctx.contextMenuOwner;
    if (!ctx.win || ctx.win.isDestroyed()) return null;

    ctx.contextMenuOwner = new BrowserWindow({
      parent: ctx.win,
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: true,
      focusable: true,
      closable: false,
      minimizable: false,
      maximizable: false,
      hasShadow: false,
    });

    // Chromium reclaims empty (about:blank) hidden renderers, which defeats
    // the "persistent helper window" design — every right-click ends up
    // re-spawning a renderer process. Load a minimal data: URL so the
    // renderer has a real document and stays alive across menu invocations.
    ctx.contextMenuOwner.loadURL("data:text/html,%3C!doctype%20html%3E");

    // macOS: ensure owner can appear on fullscreen Spaces
    ctx.reapplyMacVisibility();

    ctx.contextMenuOwner.on("close", (event) => {
      if (!ctx.isQuitting) {
        event.preventDefault();
        ctx.contextMenuOwner.hide();
      }
    });

    ctx.contextMenuOwner.on("closed", () => {
      ctx.contextMenuOwner = null;
    });

    return ctx.contextMenuOwner;
  }

  function popupMenuAt(menu) {
    if (ctx.menuOpen) return;
    const owner = ensureContextMenuOwner();
    if (!owner) return;

    const cursor = screen.getCursorScreenPoint();
    owner.setBounds({ x: cursor.x, y: cursor.y, width: 1, height: 1 });
    owner.show();
    keepOutOfTaskbar(owner);
    owner.focus();

    ctx.menuOpen = true;
    menu.popup({
      window: owner,
      callback: () => {
        ctx.menuOpen = false;
        if (owner && !owner.isDestroyed()) owner.hide();
        if (ctx.win && !ctx.win.isDestroyed()) {
          ctx.win.showInactive();
          keepOutOfTaskbar(ctx.win);
          if (isMac) {
            ctx.reapplyMacVisibility();
          } else if (isWin) {
            ctx.win.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
          }
        }
      },
    });
  }

  function buildDisplaySubmenu(displays = screen.getAllDisplays()) {
    if (displays.length <= 1) return [{ label: t("displayLabel").replace("{n}", 1), enabled: false }];
    const currentBounds = ctx.getPetWindowBounds ? ctx.getPetWindowBounds() : null;
    const current = currentBounds
      ? screen.getDisplayNearestPoint({
        x: Math.round(currentBounds.x + currentBounds.width / 2),
        y: Math.round(currentBounds.y + currentBounds.height / 2),
      })
      : null;
    return displays.map((d, i) => {
      const isPrimary = d.bounds.x === 0 && d.bounds.y === 0;
      const labelKey = isPrimary ? "displayLabelPrimary" : "displayLabel";
      const res = t("displayResolution").replace("{w}", d.bounds.width).replace("{h}", d.bounds.height);
      const isCurrent = current && current.id === d.id;
      return {
        label: `${t(labelKey).replace("{n}", i + 1)}  ${res}`,
        enabled: !isCurrent,
        click: () => sendToDisplay(d),
      };
    });
  }

  function sendToDisplay(display) {
    if (!ctx.win || ctx.win.isDestroyed()) return;
    if (ctx.getMiniMode()) return;
    const wa = display.workArea;
    const size = typeof ctx.getEffectiveCurrentPixelSize === "function"
      ? ctx.getEffectiveCurrentPixelSize(wa)
      : (SIZES[ctx.currentSize] || ctx.getCurrentPixelSize(wa));
    const x = Math.round(wa.x + (wa.width - size.width) / 2);
    const y = Math.round(wa.y + (wa.height - size.height) / 2);
    ctx.applyPetWindowBounds({ x, y, width: size.width, height: size.height });
    ctx.syncHitWin();
    ctx.repositionBubbles();
    ctx.flushRuntimeStateToPrefs();
  }

  function buildContextMenu() {
    const template = [
      ...buildUsageSummaryItems(),
      {
        ...buildMiniModeMenuItem(),
      },
      { type: "separator" },
      {
        label: ctx.doNotDisturb ? t("wake") : t("sleep"),
        click: () => ctx.doNotDisturb ? ctx.disableDoNotDisturb() : ctx.enableDoNotDisturb(),
      },
      { type: "separator" },
      buildAutoApproveMenuItem(),
      { type: "separator" },
      {
        label: t("openDashboard"),
        click: () => {
          if (typeof ctx.openDashboard === "function") ctx.openDashboard();
        },
      },
      { type: "separator" },
      {
        label: t("newSession"),
        submenu: [
          {
            label: t("newSessionSelectFolder"),
            click: () => {
              if (typeof ctx.newSessionWithFolder === "function") ctx.newSessionWithFolder(t);
            },
          },
          {
            label: t("newSessionHomeDir"),
            click: () => {
              if (typeof ctx.newSessionInCurrentDir === "function") ctx.newSessionInCurrentDir(t);
            },
          },
        ],
      },
    ];
    // sendToDisplay is a multi-display-only tail entry. Push dynamically
    // (rather than visible:false) — Electron leaves a phantom gap for
    // hidden separators otherwise.
    const displays = screen.getAllDisplays();
    if (displays.length > 1 && !ctx.getMiniMode()) {
      template.push(
        { type: "separator" },
        {
          label: t("sendToDisplay"),
          submenu: buildDisplaySubmenu(displays),
        },
      );
    }
    // macOS: Dock and Menu Bar visibility toggles
    if (isMac) {
      template.push(
        { type: "separator" },
        {
          label: t("showInMenuBar"),
          type: "checkbox",
          checked: ctx.showTray,
          enabled: ctx.showTray ? ctx.showDock : true, // can't uncheck if Dock is already hidden
          click: (menuItem) => { ctx.showTray = menuItem.checked; },
        },
        {
          label: t("showInDock"),
          type: "checkbox",
          checked: ctx.showDock,
          enabled: ctx.showDock ? ctx.showTray : true, // can't uncheck if Menu Bar is already hidden
          click: (menuItem) => { ctx.showDock = menuItem.checked; },
        },
      );
    }
    template.push(
      { type: "separator" },
      {
        label: t("settings"),
        click: () => ctx.openSettingsWindow(),
      },
    );
    // #329: surface the update item in the right-click context menu too.
    if (typeof ctx.getUpdateMenuItem === "function") {
      const updateItem = ctx.getUpdateMenuItem();
      if (updateItem) template.push({ type: "separator" }, updateItem);
    }
    template.push(
      { type: "separator" },
      { label: t("quit"), click: () => requestAppQuit() },
    );
    ctx.contextMenu = Menu.buildFromTemplate(template);
  }

  function showPetContextMenu() {
    if (!ctx.win || ctx.win.isDestroyed()) return;
    buildContextMenu();
    popupMenuAt(ctx.contextMenu);
  }

  function resizeWindow(sizeKey, options = {}) {
    const mode = options.mode || (options.persist === false ? "preview" : "commit");
    const persist = mode !== "preview";
    // Setter routes through controller.applyUpdate("size", ...) — subscriber
    // rebuilds menus on commit. We still need to physically resize the
    // window and capture the new bounds at the end.
    if (persist) ctx.currentSize = sizeKey;
    const size = (typeof ctx.getPixelSizeFor === "function")
      ? ctx.getPixelSizeFor(sizeKey)
      : (SIZES[sizeKey] || ctx.getCurrentPixelSize());
    if (!ctx.miniHandleResize(sizeKey)) {
      if (ctx.win && !ctx.win.isDestroyed()) {
        const { x, y } = ctx.getPetWindowBounds();
        const clamped = ctx.clampToScreenVisual(x, y, size.width, size.height);
        ctx.applyPetWindowBounds({ ...clamped, width: size.width, height: size.height });
      }
    }
    if (mode !== "preview") {
      ctx.syncHitWin();
      ctx.repositionBubbles();
      if (persist) ctx.flushRuntimeStateToPrefs();
    }
  }

  return {
    t,
    buildContextMenu,
    buildTrayMenu,
    rebuildAllMenus,
    createTray,
    destroyTray,
    getTray: () => ctx.tray,
    applyDockVisibility,
    ensureContextMenuOwner,
    popupMenuAt,
    showPetContextMenu,
    resizeWindow,
    requestAppQuit,
  };
};

