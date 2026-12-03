const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

function loadMainWithElectronStub(backendConfig, audioDucking) {
  const windows = [];
  const ipcHandlers = new Map();
  const appHandlers = new Map();
  class BrowserWindowStub {
    constructor(options) {
      this.options = options;
      this.loadedUrl = null;
      this.handlers = new Map();
      this.webContents = {
        mainFrame: { url: "" },
        sentMessages: [],
        handlers: new Map(),
        openDevTools() {},
        on(event, handler) {
          this.handlers.set(event, handler);
        },
        send(channel, payload) {
          this.sentMessages.push({ channel, payload });
        },
      };
      windows.push(this);
    }

    loadURL(url) {
      this.loadedUrl = url;
      this.webContents.mainFrame.url = new URL(url).href;
    }

    on(event, handler) {
      this.handlers.set(event, handler);
    }

    close() {
      this.handlers.get("closed")?.();
    }

    isDestroyed() {
      return false;
    }

    setAlwaysOnTop(value, level) {
      this.alwaysOnTop = { value, level };
    }

    show() {
      this.wasShown = true;
    }
  }
  BrowserWindowStub.getAllWindows = () => windows;

  const electronStub = {
    BrowserWindow: BrowserWindowStub,
    app: {
      whenReady: () => ({ then() {} }),
      getAppMetrics: () => [{ pid: process.pid }, { pid: process.pid + 1 }],
      on(event, handler) {
        appHandlers.set(event, handler);
      },
      quit() {},
    },
    desktopCapturer: {
      getSources: async () => [],
    },
    ipcMain: {
      handle(channel, handler) {
        ipcHandlers.set(channel, handler);
      },
    },
    session: {
      defaultSession: {
        setPermissionRequestHandler() {},
        setDisplayMediaRequestHandler() {},
      },
    },
  };

  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") {
      return electronStub;
    }
    if (request === "./backendConfig.cjs" && backendConfig) {
      return backendConfig;
    }
    if (request === "./audioDucking.cjs" && audioDucking) {
      return { createAudioDucking: () => audioDucking };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  const modulePath = require.resolve("./main.cjs");
  delete require.cache[modulePath];
  const main = require("./main.cjs");
  Module._load = originalLoad;

  return { main, windows, ipcHandlers, appHandlers };
}

test("createFloatingWindow creates an always-on-top resizable subtitle window", () => {
  const { main, windows } = loadMainWithElectronStub();

  const floatingWindow = main.createFloatingWindow();

  assert.equal(windows.length, 1);
  assert.equal(floatingWindow.options.alwaysOnTop, true);
  assert.equal(floatingWindow.options.frame, false);
  assert.equal(floatingWindow.options.resizable, true);
  assert.equal(floatingWindow.options.skipTaskbar, true);
  assert.match(floatingWindow.loadedUrl, /floating\.html$/);
});

test("configureFloatingWindowIpc registers open and close handlers", async () => {
  const { main, ipcHandlers } = loadMainWithElectronStub();

  main.configureFloatingWindowIpc();

  assert.equal(ipcHandlers.has("floating:open"), true);
  assert.equal(ipcHandlers.has("floating:close"), true);

  await ipcHandlers.get("floating:open")();
  await ipcHandlers.get("floating:close")();
});

test("configureFloatingWindowIpc forwards subtitles to the floating window", async () => {
  const { main, ipcHandlers } = loadMainWithElectronStub();
  const snapshot = {
    current: { eventId: "event-1", displayKey: "event-1", sourceText: "Hello", translatedText: "你好" },
  };

  main.configureFloatingWindowIpc();
  const floatingWindow = main.createFloatingWindow();
  await ipcHandlers.get("floating:subtitles")({}, snapshot);

  assert.deepEqual(floatingWindow.webContents.sentMessages, [
    { channel: "floating:subtitles", payload: snapshot },
  ]);
});

test("configureFloatingWindowIpc forwards control state and commands between windows", async () => {
  const { main, windows, ipcHandlers } = loadMainWithElectronStub();
  const state = { isRunning: true, ttsEnabled: true };

  main.configureFloatingWindowIpc();
  const mainWindow = main.createMainWindow();
  const floatingWindow = main.createFloatingWindow();

  await ipcHandlers.get("floating:control-state")({}, state);
  await ipcHandlers.get("floating:control-command")({}, "stop");

  assert.equal(windows[0], mainWindow);
  assert.deepEqual(floatingWindow.webContents.sentMessages, [
    { channel: "floating:control-state", payload: state },
  ]);
  assert.deepEqual(mainWindow.webContents.sentMessages, [
    { channel: "floating:control-command", payload: "stop" },
  ]);
});

test("floating window reports native and IPC closes to the main window", async () => {
  const { main, ipcHandlers, windows } = loadMainWithElectronStub();
  main.configureFloatingWindowIpc();
  const mainWindow = main.createMainWindow();
  const floating = main.createFloatingWindow();

  floating.close();
  await ipcHandlers.get("floating:open")();
  assert.notEqual(windows[2], floating);
  await ipcHandlers.get("floating:close")();

  assert.deepEqual(mainWindow.webContents.sentMessages.map(({ channel }) => channel), ["floating:closed", "floating:closed"]);
});

test("floating renderer resync receives subtitle and control data already sent by the main window", async () => {
  const { main, ipcHandlers } = loadMainWithElectronStub();
  main.configureFloatingWindowIpc();
  const snapshot = { current: null };
  const state = { isRunning: true, ttsEnabled: true };
  await ipcHandlers.get("floating:subtitles")({}, snapshot);
  await ipcHandlers.get("floating:control-state")({}, state);

  const sender = main.createFloatingWindow().webContents;
  await ipcHandlers.get("floating:sync")({ sender, senderFrame: sender.mainFrame });

  assert.deepEqual(sender.sentMessages, [
    { channel: "floating:subtitles", payload: snapshot },
    { channel: "floating:control-state", payload: state },
  ]);
});

test("backend IPC accepts only the packaged main frame and preserves HTTP responses", async (t) => {
  const backendUrl = "http://127.0.0.1:8123";
  const { main, ipcHandlers } = loadMainWithElectronStub({ backendUrl, isDev: false });
  main.configureBackendIpc();
  const mainWindow = main.createMainWindow();
  const floatingWindow = main.createFloatingWindow();
  const synthesize = ipcHandlers.get("backend:tts");
  const summarize = ipcHandlers.get("backend:meeting-minutes");
  const fetchMock = t.mock.method(globalThis, "fetch", async (url) => {
    if (url.pathname === "/api/tts/synthesize") {
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "Content-Type": "audio/mpeg", "X-Audio-Format": "mp3", "X-Sample-Rate": "24000" },
      });
    }
    return Response.json({ detail: "Provider unavailable" }, { status: 502 });
  });

  const sender = mainWindow.webContents;
  const body = { text: "字幕", session_id: "session-a" };
  await assert.rejects(
    synthesize({ sender: floatingWindow.webContents, senderFrame: floatingWindow.webContents.mainFrame }, body),
    /Untrusted/,
  );
  await assert.rejects(synthesize({ sender, senderFrame: { url: sender.mainFrame.url } }, body), /Untrusted/);
  assert.equal(fetchMock.mock.callCount(), 0);

  const event = { sender, senderFrame: sender.mainFrame };
  const audio = await synthesize(event, body);
  assert.equal(audio.status, 200);
  assert.deepEqual(new Uint8Array(audio.body), new Uint8Array([1, 2, 3]));
  assert.equal(audio.headers["x-sample-rate"], "24000");
  const result = await summarize(event, { subtitles: [] });
  assert.equal(result.status, 502);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(result.body)), { detail: "Provider unavailable" });
  const [[ttsUrl, ttsOptions], [minutesUrl, minutesOptions]] = fetchMock.mock.calls.map((call) => call.arguments);
  assert.equal(ttsUrl.origin, backendUrl);
  assert.equal(minutesUrl.origin, backendUrl);
  assert.equal(ttsUrl.pathname, "/api/tts/synthesize");
  assert.equal(minutesUrl.pathname, "/api/meeting-minutes/generate");
  assert.equal(ttsOptions.method, "POST");
  assert.equal(ttsOptions.redirect, "error");
  assert(ttsOptions.signal instanceof AbortSignal);
  assert.equal(minutesOptions.signal, undefined);
  assert.deepEqual(JSON.parse(ttsOptions.body), body);
});

test("Windows audio IPC ducks only during speech and retires the helper on renderer loss", {
  skip: process.platform !== "win32",
}, async (t) => {
  const audioDucking = {
    prepare: t.mock.fn(),
    set: t.mock.fn(),
    dispose: t.mock.fn(),
  };
  const { main, ipcHandlers, appHandlers } = loadMainWithElectronStub({
    isDev: true, devServerUrl: "http://localhost:5173", backendUrl: "http://127.0.0.1:8123",
  }, audioDucking);
  main.configureSystemPlaybackIpc();
  const window = main.createMainWindow();
  const sender = window.webContents;
  const event = { sender, senderFrame: sender.mainFrame };
  const changeVolume = ipcHandlers.get("audio:system-volume");

  assert(window.options.webPreferences.additionalArguments.includes("--flowtrans-system-volume"));
  await assert.rejects(changeVolume({ sender, senderFrame: { url: sender.mainFrame.url } }, 40, true), /Untrusted/);
  await assert.rejects(changeVolume(event, 101, true), /Invalid/);
  await changeVolume(event, 40, false);
  assert.equal(audioDucking.prepare.mock.callCount(), 1);
  await changeVolume(event, 40, true);
  await changeVolume(event, 100, false);
  assert.deepEqual(audioDucking.set.mock.calls.map(({ arguments: args }) => args), [
    [100, []],
    [40, [process.pid, process.pid + 1]],
    [100, []],
  ]);

  sender.handlers.get("did-start-navigation")({}, sender.mainFrame.url, true, true);
  assert.equal(audioDucking.dispose.mock.callCount(), 0);
  sender.handlers.get("did-start-navigation")({}, sender.mainFrame.url, false, true);
  sender.handlers.get("render-process-gone")();
  window.close();
  appHandlers.get("before-quit")();
  assert.equal(audioDucking.dispose.mock.callCount(), 4);
});

test("packaged TTS IPC returns each chunk before EOF and cancels on navigation", async (t) => {
  const backendUrl = "http://127.0.0.1:8123";
  const { main, ipcHandlers } = loadMainWithElectronStub({ backendUrl, isDev: false });
  main.configureBackendIpc();
  const window = main.createMainWindow();
  const sender = window.webContents;
  const event = { sender, senderFrame: sender.mainFrame };
  const open = ipcHandlers.get("backend:tts-stream-open");
  const read = ipcHandlers.get("backend:tts-stream-read");
  let output;
  const audio = new ReadableStream({ start(controller) { output = controller; } });
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    new Response(audio, { headers: { "Content-Type": "audio/mpeg" } }));

  await assert.rejects(open({ sender, senderFrame: { url: sender.mainFrame.url } }, "clip", { text: "你好" }), /Untrusted/);
  assert.equal(fetchMock.mock.callCount(), 0);
  const opened = await open(event, "clip", { text: "你好" });
  assert.equal(opened.contentType, "audio/mpeg");
  assert.equal(opened.hasBody, true);
  output.enqueue(new Uint8Array([1, 2]));
  assert.deepEqual(new Uint8Array(await read(event, "clip")), new Uint8Array([1, 2]));
  const [url, options] = fetchMock.mock.calls[0].arguments;
  assert.equal(url.href, backendUrl + "/api/tts/stream");
  assert.equal(options.signal.aborted, false);

  sender.handlers.get("did-start-navigation")({}, sender.mainFrame.url, false, true);
  assert.equal(options.signal.aborted, true);
  await assert.rejects(read(event, "clip"), /not ready/);
});
