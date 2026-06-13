const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("noticeBubbleAPI", {
  onShow: (cb) => ipcRenderer.on("notice-bubble-show", (_event, data) => cb(data)),
  onHide: (cb) => ipcRenderer.on("notice-bubble-hide", () => cb()),
  dismiss: () => ipcRenderer.send("notice-bubble-dismiss"),
  reportHeight: (height) => ipcRenderer.send("notice-bubble-height", height),
});
