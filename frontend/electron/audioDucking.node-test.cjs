const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const { PassThrough } = require("node:stream");
const { setImmediate } = require("node:timers/promises");
const test = require("node:test");

const { createAudioDucking } = require("./audioDucking.cjs");

function stubPowerShell(t) {
  const children = [];
  const originalRead = fs.readFileSync;
  const script = '[Console]::WriteLine("ready")';
  t.mock.method(fs, "readFileSync", (filename, encoding) => {
    return String(filename).endsWith("windowsAudioDucking.ps1") ? script : originalRead(filename, encoding);
  });
  t.mock.method(childProcess, "spawn", (file, args, options) => {
    assert.match(file, /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
    assert.deepEqual(args.slice(0, -1), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-EncodedCommand"]);
    assert.equal(Buffer.from(args.at(-1), "base64").toString("utf16le"), script);
    assert.equal(options.windowsHide, true);

    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.commands = [];
    child.stdin.on("data", (chunk) => child.commands.push(JSON.parse(chunk.toString())));
    child.ack = (response) => child.stdout.write(`${response}\r\n`);
    child.exit = () => {
      child.stdout.end();
      child.emit("close", 0);
    };
    children.push(child);
    return child;
  });
  return children;
}

test("starts lazily and sends restore only after the previous command is acknowledged", async (t) => {
  const children = stubPowerShell(t);
  const audio = createAudioDucking();
  await audio.set(100, [10]);
  assert.equal(children.length, 0);

  const first = audio.set(25, [10]);
  const restore = audio.set(100, [10]);
  await setImmediate();
  const [child] = children;
  assert.deepEqual(child.commands, []);

  child.ack("ready");
  await setImmediate();
  assert.deepEqual(child.commands, [{ percent: 25, excludePids: [10] }]);
  child.ack("ok");
  await first;
  await setImmediate();
  assert.deepEqual(child.commands, [{ percent: 25, excludePids: [10] }, { percent: 100, excludePids: [10] }]);
  child.ack("ok");
  await restore;
  audio.dispose();
  assert.equal(child.stdin.writableEnded, true);
  child.exit();
});

test("retires a failed helper with EOF and waits for it to exit before restarting", async (t) => {
  const children = stubPowerShell(t);
  const audio = createAudioDucking();
  const prepared = audio.prepare();
  const sharedPreparation = audio.prepare();
  await setImmediate();
  assert.equal(children.length, 1);
  children[0].ack("ready");
  await Promise.all([prepared, sharedPreparation]);

  const rejected = assert.rejects(audio.set(25, [10]), /音量控制失败/);
  await setImmediate();
  children[0].ack("error");
  await rejected;
  assert.equal(children[0].stdin.writableEnded, true);

  const update = audio.set(60, [10, 11]);
  await setImmediate();
  assert.equal(children.length, 1);
  children[0].exit();
  await setImmediate();
  assert.equal(children.length, 2);
  children[1].ack("ready");
  await setImmediate();
  assert.deepEqual(children[1].commands, [{ percent: 60, excludePids: [10, 11] }]);
  children[1].ack("ok");
  await update;

  audio.dispose();
  assert.equal(children[1].stdin.writableEnded, true);
  children[1].exit();
});

test("dispose cancels pending updates and permits a fresh helper later", async (t) => {
  const children = stubPowerShell(t);
  const audio = createAudioDucking();
  const pending = assert.rejects(audio.set(25, [10]), /音量控制已结束/);
  await setImmediate();
  audio.dispose();
  await pending;
  assert.equal(children[0].stdin.writableEnded, true);
  assert.deepEqual(children[0].commands, []);

  const restored = audio.set(100, []);
  children[0].exit();
  await restored;
  assert.equal(children.length, 1);
});
