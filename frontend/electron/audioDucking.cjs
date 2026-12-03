const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const REPLY_TIMEOUT_MS = 10_000;

function launchHelper() {
  const source = fs.readFileSync(path.join(__dirname, "windowsAudioDucking.ps1"), "utf8");
  const encoded = Buffer.from(source, "utf16le").toString("base64");
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = childProcess.spawn(
    powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-EncodedCommand", encoded],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
  );

  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  let reply = null;

  function waitFor(expected) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reply?.fail(new Error("Windows 音量控制超时")), REPLY_TIMEOUT_MS);
      const settle = (error) => {
        clearTimeout(timer);
        reply = null;
        if (error) reject(error);
        else resolve();
      };
      reply = { expected, succeed: () => settle(), fail: settle };
    });
  }

  const ready = waitFor("ready");
  const closed = new Promise((resolve) => child.once("close", () => {
    reply?.fail(new Error("Windows 音量控制进程已退出"));
    resolve();
  }));
  child.on("error", () => reply?.fail(new Error("无法启动 Windows 音量控制")));
  child.stdin.on("error", () => reply?.fail(new Error("Windows 音量控制通信失败")));
  lines.on("error", () => reply?.fail(new Error("Windows 音量控制通信失败")));
  lines.on("line", (line) => {
    if (line === reply?.expected) reply.succeed();
    else reply?.fail(new Error("Windows 音量控制失败"));
  });

  return {
    ready,
    closed,
    set(percent, excludePids) {
      const acknowledged = waitFor("ok");
      child.stdin.write(`${JSON.stringify({ percent, excludePids })}\n`, (error) => {
        if (error) reply?.fail(new Error("Windows 音量控制通信失败"));
      });
      return acknowledged;
    },
    end() {
      reply?.fail(new Error("Windows 音量控制已结束"));
      child.stdin.end();
    },
  };
}

function createAudioDucking() {
  let helper = null;
  let closing = Promise.resolve();
  let queued = Promise.resolve();
  let generation = 0;

  function dispose() {
    generation += 1;
    if (helper) {
      const retiring = helper;
      helper = null;
      closing = retiring.closed;
      retiring.end();
    }
  }

  function ensureActive(expected) {
    if (expected !== generation) throw new Error("Windows 音量控制已结束");
  }

  async function getHelper(expected) {
    // Wait for the previous helper to restore its volumes before taking a new snapshot.
    await closing;
    ensureActive(expected);
    if (!helper) {
      const started = launchHelper();
      helper = started;
      void started.closed.then(() => { if (helper === started) helper = null; });
    }
    const current = helper;
    try {
      await current.ready;
      ensureActive(expected);
      return current;
    } catch (error) {
      if (helper === current) dispose();
      throw error;
    }
  }

  return {
    async prepare() {
      await getHelper(generation);
    },
    set(percent, excludePids) {
      const expected = generation;
      const result = queued.then(async () => {
        ensureActive(expected);
        if (percent === 100 && !helper) {
          await closing;
          return;
        }

        const current = await getHelper(expected);
        ensureActive(expected);
        try {
          await current.set(percent, excludePids);
        } catch (error) {
          if (helper === current) dispose();
          throw error;
        }
      });
      queued = result.catch(() => {});
      return result;
    },
    dispose,
  };
}

module.exports = { createAudioDucking };
