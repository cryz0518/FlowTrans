const { contextBridge, ipcRenderer } = require("electron");
const backendUrlArgument = "--flowtrans-backend-url=";
const backendUrl = process.argv.findLast((argument) => argument.startsWith(backendUrlArgument))?.slice(backendUrlArgument.length);

contextBridge.exposeInMainWorld("flowtransDesktop", {
  backendUrl,
  ...(process.argv.includes("--flowtrans-system-volume") && {
    setSystemPlaybackVolume: (percent, playing) => ipcRenderer.invoke("audio:system-volume", percent, playing),
  }),
  openFloatingWindow: () => ipcRenderer.invoke("floating:open"),
  closeFloatingWindow: () => ipcRenderer.invoke("floating:close"),
  sendFloatingSubtitles: (snapshot) => ipcRenderer.invoke("floating:subtitles", snapshot),
  sendFloatingControlState: (state) => ipcRenderer.invoke("floating:control-state", state),
  sendFloatingControlCommand: (command) => ipcRenderer.invoke("floating:control-command", command),
  requestFloatingState: () => ipcRenderer.invoke("floating:sync"),
  onFloatingWindowClosed: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("floating:closed", handler);
    return () => ipcRenderer.off("floating:closed", handler);
  },
  onFloatingSubtitles: (listener) => {
    const handler = (_event, snapshot) => listener(snapshot);
    ipcRenderer.on("floating:subtitles", handler);
    return () => ipcRenderer.off("floating:subtitles", handler);
  },
  onFloatingControlState: (listener) => {
    const handler = (_event, state) => listener(state);
    ipcRenderer.on("floating:control-state", handler);
    return () => ipcRenderer.off("floating:control-state", handler);
  },
  onFloatingControlCommand: (listener) => {
    const handler = (_event, command) => listener(command);
    ipcRenderer.on("floating:control-command", handler);
    return () => ipcRenderer.off("floating:control-command", handler);
  },
});

contextBridge.exposeInMainWorld("flowtransBackend", {
  synthesizeTts: (body) => ipcRenderer.invoke("backend:tts", body),
  openTtsStream: (id, body) => ipcRenderer.invoke("backend:tts-stream-open", id, body),
  readTtsStream: (id) => ipcRenderer.invoke("backend:tts-stream-read", id),
  cancelTtsStream: (id) => ipcRenderer.invoke("backend:tts-stream-cancel", id),
  generateMeetingMinutes: (body) => ipcRenderer.invoke("backend:meeting-minutes", body),
});
