const { BrowserWindow, app, desktopCapturer, ipcMain, session } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createAudioDucking } = require("./audioDucking.cjs");
const { backendUrl, isDev, devServerUrl, openDevTools } = require("./backendConfig.cjs");

const audioDucking = process.platform === "win32" ? createAudioDucking() : null;
let mainWindow = null;
let floatingWindow = null;
let floatingSubtitles;
let floatingControlState;
const ttsStreams = new Map();
const MAX_TTS_STREAMS = 4;

function appUrl() {
  if (isDev) {
    return devServerUrl;
  }
  return pathToFileURL(path.join(__dirname, "../dist/index.html")).href;
}

function floatingWindowUrl() {
  if (isDev) {
    return new URL("/floating.html", devServerUrl).toString();
  }
  return pathToFileURL(path.join(__dirname, "../dist/floating.html")).href;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 640,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [
        `--flowtrans-backend-url=${backendUrl}`,
        ...(audioDucking ? ["--flowtrans-system-volume"] : []),
      ],
    },
  });

  attachWindowDiagnostics(mainWindow);
  mainWindow.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) disposeMainWindowResources();
  });
  mainWindow.webContents.on("render-process-gone", disposeMainWindowResources);
  const url = appUrl();
  console.log(`[main] loading ${url}`);
  mainWindow.loadURL(url);
  if (openDevTools) {
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }
  mainWindow.on("closed", () => {
    disposeMainWindowResources();
    mainWindow = null;
    floatingSubtitles = undefined;
    floatingControlState = undefined;
    closeFloatingWindow();
  });
  return mainWindow;
}

function createFloatingWindow() {
  if (floatingWindow && !floatingWindow.isDestroyed()) {
    floatingWindow.show();
    return floatingWindow;
  }

  const window = new BrowserWindow({
    width: 720,
    height: 220,
    minWidth: 360,
    minHeight: 120,
    frame: false,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    transparent: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  floatingWindow = window;
  window.setAlwaysOnTop(true, "screen-saver");
  attachWindowDiagnostics(window);
  const url = floatingWindowUrl();
  console.log(`[main] loading floating ${url}`);
  window.loadURL(url);
  window.on("closed", () => {
    if (floatingWindow && floatingWindow !== window) return;
    floatingWindow = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("floating:closed");
    }
  });
  return window;
}

function closeFloatingWindow() {
  const window = floatingWindow;
  floatingWindow = null;
  if (window && !window.isDestroyed()) window.close();
}

function configureFloatingWindowIpc() {
  ipcMain.handle("floating:open", () => {
    createFloatingWindow();
  });
  ipcMain.handle("floating:close", () => {
    closeFloatingWindow();
  });
  ipcMain.handle("floating:subtitles", (_event, snapshot) => {
    floatingSubtitles = snapshot;
    if (floatingWindow && !floatingWindow.isDestroyed()) {
      floatingWindow.webContents.send("floating:subtitles", snapshot);
    }
  });
  ipcMain.handle("floating:control-state", (_event, state) => {
    floatingControlState = state;
    if (floatingWindow && !floatingWindow.isDestroyed()) {
      floatingWindow.webContents.send("floating:control-state", state);
    }
  });
  ipcMain.handle("floating:sync", ({ sender, senderFrame }) => {
    if (!floatingWindow || floatingWindow.isDestroyed() || sender !== floatingWindow.webContents ||
        !senderFrame || senderFrame !== sender.mainFrame || senderFrame.url !== floatingWindowUrl()) return;
    if (floatingSubtitles) sender.send("floating:subtitles", floatingSubtitles);
    if (floatingControlState) sender.send("floating:control-state", floatingControlState);
  });
  ipcMain.handle("floating:control-command", (_event, command) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("floating:control-command", command);
    }
  });
}

function checkBackendSender({ sender, senderFrame }) {
  if (isDev || !mainWindow || !senderFrame || sender !== mainWindow.webContents ||
      senderFrame !== sender.mainFrame || senderFrame.url !== appUrl()) {
    throw new Error("Untrusted sender for backend request");
  }
}

function fetchBackend(endpoint, body, signal) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Invalid backend request body");
  }
  return fetch(new URL(endpoint, backendUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal,
  });
}

async function postBackend(event, endpoint, body) {
  checkBackendSender(event);
  const response = await fetchBackend(endpoint, body, endpoint === "/api/tts/synthesize" ? AbortSignal.timeout(9000) : undefined);
  const headers = {};
  for (const name of ["content-type", "x-audio-format", "x-sample-rate"]) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return {
    status: response.status,
    statusText: response.statusText,
    headers,
    body: await response.arrayBuffer(),
  };
}

function cancelTtsStream(id) {
  const stream = ttsStreams.get(id);
  if (!stream) return;
  ttsStreams.delete(id);
  stream.controller.abort();
  if (stream.reader) void stream.reader.cancel().catch(() => undefined);
}

function disposeMainWindowResources() {
  audioDucking?.dispose();
  for (const id of ttsStreams.keys()) cancelTtsStream(id);
}

function configureBackendIpc() {
  ipcMain.handle("backend:tts", (event, body) => postBackend(event, "/api/tts/synthesize", body));
  ipcMain.handle("backend:meeting-minutes", (event, body) => postBackend(event, "/api/meeting-minutes/generate", body));
  ipcMain.handle("backend:tts-stream-open", async (event, id, body) => {
    checkBackendSender(event);
    if (typeof id !== "string" || !id || id.length > 64 || ttsStreams.has(id) || ttsStreams.size >= MAX_TTS_STREAMS) {
      throw new Error("Invalid or unavailable TTS stream");
    }
    const stream = { controller: new AbortController(), reader: null, reading: false };
    ttsStreams.set(id, stream);
    try {
      const response = await fetchBackend("/api/tts/stream", body, stream.controller.signal);
      stream.controller.signal.throwIfAborted();
      const hasBody = response.ok && response.body !== null;
      if (hasBody) stream.reader = response.body.getReader();
      else cancelTtsStream(id);
      return {
        status: response.status, statusText: response.statusText,
        contentType: response.headers.get("content-type"), hasBody,
      };
    } catch (error) {
      if (ttsStreams.get(id) === stream) cancelTtsStream(id);
      throw error;
    }
  });
  ipcMain.handle("backend:tts-stream-read", async (event, id) => {
    checkBackendSender(event);
    const stream = ttsStreams.get(id);
    if (!stream?.reader || stream.reading) throw new Error("TTS stream is not ready to read");
    stream.reading = true;
    try {
      const { done, value } = await stream.reader.read();
      if (done && ttsStreams.get(id) === stream) ttsStreams.delete(id);
      return done ? null : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    } catch (error) {
      if (ttsStreams.get(id) === stream) cancelTtsStream(id);
      throw error;
    } finally {
      stream.reading = false;
    }
  });
  ipcMain.handle("backend:tts-stream-cancel", (event, id) => {
    checkBackendSender(event);
    cancelTtsStream(id);
  });
}

function configureSystemPlaybackIpc() {
  if (!audioDucking) return;
  ipcMain.handle("audio:system-volume", async ({ sender, senderFrame }, percent, playing) => {
    if (!senderFrame || sender !== mainWindow?.webContents ||
        senderFrame !== sender.mainFrame || senderFrame.url !== new URL(appUrl()).href) {
      throw new Error("Untrusted sender for system audio request");
    }
    if (!Number.isInteger(percent) || percent < 0 || percent > 100 || typeof playing !== "boolean") {
      throw new Error("Invalid system audio request");
    }
    if (playing && percent < 100) {
      const excludePids = [...new Set([process.pid, ...app.getAppMetrics().map(({ pid }) => pid)])];
      await audioDucking.set(percent, excludePids);
    } else {
      await Promise.all([audioDucking.set(100, []), percent < 100 && audioDucking.prepare()]);
    }
  });
}

function attachWindowDiagnostics(window) {
  window.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl) => {
    console.error(`[main] failed to load ${validatedUrl}: ${errorCode} ${errorDescription}`);
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    console.error("[main] render process gone", details);
  });
  window.webContents.on("console-message", (_event, level, message) => {
    if (level >= 2) {
      console.error(`[main] renderer console: ${message}`);
    }
  });
}

app.whenReady().then(() => {
  configureMediaPermissions();
  configureFloatingWindowIpc();
  configureBackendIpc();
  configureSystemPlaybackIpc();
  createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

function configureMediaPermissions() {
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === "media" || permission === "display-capture");
  });
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ["screen"] });
      const screen = sources[0];
      if (!screen) {
        callback({});
        return;
      }

      callback({
        video: screen,
        audio: process.platform === "win32" ? "loopback" : undefined,
      });
    } catch (error) {
      console.error("[main] failed to resolve display media", error);
      callback({});
    }
  });
}

app.on("before-quit", disposeMainWindowResources);
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

module.exports = {
  appUrl,
  closeFloatingWindow,
  configureBackendIpc,
  configureMediaPermissions,
  configureFloatingWindowIpc,
  configureSystemPlaybackIpc,
  createMainWindow,
  createFloatingWindow,
  floatingWindowUrl,
};
