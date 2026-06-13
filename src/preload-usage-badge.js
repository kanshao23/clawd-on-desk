const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("usageBadgeAPI", {
  onShow: (cb) => ipcRenderer.on("usage-badge-show", (_event, data) => cb(data)),
});
