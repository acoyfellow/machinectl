import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";

const TOOL_NAMES = ["vphone_status", "vphone_screenshot", "vphone_tap", "vphone_swipe", "vphone_open_url"];
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

// /tmp keeps the path below the sun_path limit; the macOS TMPDIR is too long.
async function withRoot(run) {
  const root = await mkdtemp("/tmp/mc-vphone-");
  await mkdir(join(root, "tmp"));
  try { return await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

/** A real Unix socket server that records each request line and answers it. */
async function withPhone(respond, run) {
  await withRoot(async (root) => {
    const path = join(root, "vphone.sock");
    const requests = [];
    const phone = await listen(path, requests, respond);
    try { await run({ root, path, requests }); } finally { await phone.close(); }
  });
}

async function listen(path, requests, respond) {
  await mkdir(dirname(path), { recursive: true });
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", async (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      requests.push(request);
      await respond(socket, request);
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
  return { close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }) };
}

const reply = (value) => (socket) => { socket.end(JSON.stringify(value) + "\n"); };

/** Run one tool in a new process, with the same validation as the daemon. */
function invoke(root, env, name, args = {}, abortAfterMs) {
  const tools = new URL("../dist/tools.js", import.meta.url).href;
  const source = `import { buildToolRegistry } from ${JSON.stringify(tools)};
    const tool = buildToolRegistry().find((t) => t.name === ${JSON.stringify(name)});
    const parsed = tool.validator.safeParse(${JSON.stringify(args)});
    if (!parsed.success) console.log(JSON.stringify({ ok: false, invalid: true }));
    else {
      const controller = new AbortController();
      ${abortAfterMs === undefined ? "" : `setTimeout(() => controller.abort(), ${abortAfterMs});`}
      try { console.log(JSON.stringify({ ok: true, content: await tool.handler(parsed.data, controller.signal) })); }
      catch (error) { console.log(JSON.stringify({ ok: false, error: error.message })); }
    }`;
  const childEnv = { ...process.env, HOME: root, TMPDIR: join(root, "tmp"), MACHINECTL_ENABLE_VPHONE: "1", ...env };
  if (!("VPHONE_SOCK" in env)) delete childEnv.VPHONE_SOCK;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "--eval", source], { cwd: root, env: childEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", () => { try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`tool process failed: ${stderr || stdout}`)); } });
  });
}

function published(enabled) {
  const source = `import { buildToolRegistry } from './dist/tools.js'; console.log(JSON.stringify(buildToolRegistry().map(t => t.name).filter(n => n.startsWith('vphone_'))));`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", source], { cwd: process.cwd(), env: { ...process.env, MACHINECTL_ENABLE_VPHONE: enabled }, encoding: "utf8" }));
}

test("vphone tools are opt-in", () => {
  assert.deepEqual(published("0"), []);
  assert.deepEqual(published("1"), TOOL_NAMES);
});

test("vphone_status pings the guest", async () => {
  await withPhone(reply({ ok: true }), async ({ root, path, requests }) => {
    const result = await invoke(root, { VPHONE_SOCK: path }, "vphone_status");
    assert.deepEqual(JSON.parse(result.content), { ok: true, running: true, guestConnected: true, socketPath: path });
    assert.deepEqual(requests, [{ t: "ping" }]);
  });
});

test("vphone_status fails when the VM runs but its guest does not answer", async () => {
  await withPhone(reply({ ok: false, error: "guest not connected" }), async ({ root, path }) => {
    const result = await invoke(root, { VPHONE_SOCK: path }, "vphone_status");
    assert.deepEqual(result, { ok: false, error: "VPHONE_REQUEST_FAILED: guest not connected" });
  });
});

test("vphone_screenshot returns the full capture and removes its file", async () => {
  const phone = async (socket, request) => {
    await writeFile(request.path, request.format === "png" ? PNG : JPEG);
    socket.end(JSON.stringify({ ok: true, path: request.path, image: "cHJldmlldw==" }) + "\n");
  };
  await withPhone(phone, async ({ root, path, requests }) => {
    const jpeg = await invoke(root, { VPHONE_SOCK: path }, "vphone_screenshot");
    assert.equal(jpeg.content, `data:image/jpeg;base64,${JPEG.toString("base64")}`);
    const png = await invoke(root, { VPHONE_SOCK: path }, "vphone_screenshot", { format: "png" });
    assert.equal(png.content, `data:image/png;base64,${PNG.toString("base64")}`);
    assert.deepEqual(requests.map(({ t, format }) => ({ t, format })), [{ t: "screenshot", format: "jpeg" }, { t: "screenshot", format: "png" }]);
    assert.deepEqual(await readdir(join(root, "tmp")), []);
  });
});

test("vphone_screenshot rejects a success reply without a usable image", async () => {
  await withPhone(reply({ ok: true }), async ({ root, path }) => {
    const result = await invoke(root, { VPHONE_SOCK: path }, "vphone_screenshot");
    assert.match(result.error, /^VPHONE_BAD_REPLY: .*no file/);
  });
  const notAnImage = async (socket, request) => { await writeFile(request.path, "text"); reply({ ok: true })(socket); };
  await withPhone(notAnImage, async ({ root, path }) => {
    const result = await invoke(root, { VPHONE_SOCK: path }, "vphone_screenshot");
    assert.match(result.error, /^VPHONE_BAD_REPLY: .*not a jpeg/);
    assert.deepEqual(await readdir(join(root, "tmp")), []);
  });
});

test("vphone_tap and vphone_swipe send pixel coordinates", async () => {
  await withPhone(reply({ ok: true }), async ({ root, path, requests }) => {
    const tap = await invoke(root, { VPHONE_SOCK: path }, "vphone_tap", { x: 645, y: 1398 });
    assert.deepEqual(JSON.parse(tap.content), { ok: true, action: "tap", x: 645, y: 1398 });
    const swipe = await invoke(root, { VPHONE_SOCK: path }, "vphone_swipe", { x1: 645, y1: 2600, x2: 645, y2: 1400 });
    assert.equal(JSON.parse(swipe.content).durationMs, 300);
    assert.deepEqual(requests, [
      { t: "tap", x: 645, y: 1398, screen: false },
      { t: "swipe", x1: 645, y1: 2600, x2: 645, y2: 1400, ms: 300, screen: false },
    ]);
  });
});

test("vphone_open_url calls the guest URL method and reports a guest refusal", async () => {
  const phone = (socket, request) => reply(request.params.url.startsWith("nope:") ? { ok: false, error: "no handler" } : { ok: true, result: { url: request.params.url } })(socket);
  await withPhone(phone, async ({ root, path, requests }) => {
    const opened = await invoke(root, { VPHONE_SOCK: path }, "vphone_open_url", { url: "https://example.com/a?b=c" });
    assert.equal(JSON.parse(opened.content).ok, true);
    assert.deepEqual(requests, [{ t: "rpc", method: "apps.open_url", params: { url: "https://example.com/a?b=c" } }]);
    const refused = await invoke(root, { VPHONE_SOCK: path }, "vphone_open_url", { url: "nope://x" });
    assert.deepEqual(refused, { ok: false, error: "VPHONE_REQUEST_FAILED: no handler" });
  });
});

test("invalid arguments never reach the socket", async () => {
  await withPhone(reply({ ok: true }), async ({ root, path, requests }) => {
    for (const [name, args] of [
      ["vphone_tap", { x: -1, y: 5 }],
      ["vphone_tap", { x: 1 }],
      ["vphone_tap", { x: 1, y: 2, t: "shell" }],
      ["vphone_swipe", { x1: 1, y1: 1, x2: 2, y2: 2, durationMs: 60_000 }],
      ["vphone_open_url", { url: "example.com" }],
      ["vphone_open_url", { url: "https://example.com/\n{}" }],
    ]) assert.deepEqual(await invoke(root, { VPHONE_SOCK: path }, name, args), { ok: false, invalid: true }, `${name} ${JSON.stringify(args)}`);
    assert.deepEqual(requests, []);
  });
});

test("every vphone tool fails closed when the socket is missing", async () => {
  await withRoot(async (root) => {
    const args = { vphone_tap: { x: 1, y: 1 }, vphone_swipe: { x1: 1, y1: 1, x2: 2, y2: 2 }, vphone_open_url: { url: "https://example.com" } };
    for (const name of TOOL_NAMES) {
      const result = await invoke(root, { VPHONE_SOCK: join(root, "absent.sock") }, name, args[name]);
      assert.equal(result.ok, false);
      assert.match(result.error, /^VPHONE_SOCK_MISSING: /);
    }
    const discovered = await invoke(root, {}, "vphone_status");
    assert.match(discovered.error, /^VPHONE_SOCK_MISSING: /);
    assert.deepEqual(await readdir(join(root, "tmp")), []);
  });
});

test("a stale socket is not running and a regular file is invalid", async () => {
  await withRoot(async (root) => {
    const stale = join(root, "stale.sock");
    // SIGKILL leaves the socket file behind, as a crashed VM does.
    const owner = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(stale)}, () => console.log("ready"))`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve) => owner.stdout.once("data", resolve));
    await new Promise((resolve) => { owner.once("close", resolve); owner.kill("SIGKILL"); });
    assert.equal(existsSync(stale), true);
    assert.match((await invoke(root, { VPHONE_SOCK: stale }, "vphone_status")).error, /^VPHONE_NOT_RUNNING: .*ECONNREFUSED/);
    const file = join(root, "file.sock");
    await writeFile(file, "");
    assert.match((await invoke(root, { VPHONE_SOCK: file }, "vphone_status")).error, /^VPHONE_SOCK_INVALID: /);
  });
});

test("socket discovery uses the documented order and refuses to guess", async () => {
  await withRoot(async (root) => {
    const open = [];
    const start = async (...parts) => { const path = join(root, ...parts); open.push(await listen(path, [], reply({ ok: true }))); return path; };
    const status = async (env = {}) => invoke(root, env, "vphone_status");
    const socketPath = async () => JSON.parse((await status()).content).socketPath;
    try {
      const machine = await start(".vphone", "machines", "a", "vphone.sock");
      assert.equal(await socketPath(), machine);
      await start(".vphone", "machines", "b", "vphone.sock");
      assert.match((await status()).error, /^VPHONE_SOCK_AMBIGUOUS: /);
      const local = await start("vm", "vphone.sock");
      // macOS reports /tmp as /private/tmp for the working directory.
      assert.ok((await socketPath()).endsWith(local));
      const home = await start(".vphone", "vm", "vphone.sock");
      assert.equal(await socketPath(), home);
      assert.match((await status({ VPHONE_SOCK: join(root, "absent.sock") })).error, /^VPHONE_SOCK_MISSING: /);
    } finally { for (const phone of open) await phone.close(); }
  });
});

test("a silent phone times out and a cancelled call stops, without success", async () => {
  await withPhone(() => {}, async ({ root, path, requests }) => {
    const timedOut = await invoke(root, { VPHONE_SOCK: path, MACHINECTL_VPHONE_TIMEOUT_MS: "200" }, "vphone_tap", { x: 1, y: 1 });
    assert.match(timedOut.error, /^VPHONE_TIMEOUT: .*may have taken effect/);
    const cancelled = await invoke(root, { VPHONE_SOCK: path }, "vphone_tap", { x: 1, y: 1 }, 300);
    assert.match(cancelled.error, /^VPHONE_CANCELLED: /);
    assert.equal(requests.length, 2);
  });
});

test("malformed replies are errors and split replies are joined", async () => {
  for (const [bytes, expected] of [["not json\n", /invalid JSON/], ["{\"ok\":tr", /invalid JSON/], ["{}\n", /without a status/], ["{\"ok\":\"true\"}\n", /without a status/], ["null\n", /without a status/], ["", /without a reply/]]) {
    await withPhone((socket) => { socket.end(bytes); }, async ({ root, path }) => {
      const result = await invoke(root, { VPHONE_SOCK: path }, "vphone_status");
      assert.equal(result.ok, false);
      assert.match(result.error, /^VPHONE_BAD_REPLY: /);
      assert.match(result.error, expected);
    });
  }
  await withPhone((socket) => { socket.write('{"ok":'); setTimeout(() => socket.write("true}\n"), 50); }, async ({ root, path }) => {
    assert.equal((await invoke(root, { VPHONE_SOCK: path }, "vphone_status")).ok, true);
  });
});
