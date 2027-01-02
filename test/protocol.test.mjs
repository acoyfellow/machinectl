import assert from "node:assert/strict";
import test from "node:test";
import { parseWorkerFrame } from "../dist/protocol.js";

test("parseWorkerFrame accepts valid call, cancel, ping, and pong frames", () => {
  assert.deepEqual(
    parseWorkerFrame({ type: "call", id: "c1", opId: "op1", tool: "shell", args: { command: "ls" } }),
    { type: "call", id: "c1", opId: "op1", tool: "shell", args: { command: "ls" } },
  );
  assert.deepEqual(parseWorkerFrame({ type: "cancel", id: "c1" }), { type: "cancel", id: "c1" });
  assert.deepEqual(parseWorkerFrame({ type: "ping" }), { type: "ping" });
  assert.deepEqual(parseWorkerFrame({ type: "pong" }), { type: "pong" });
});

test("parseWorkerFrame rejects malformed frames and extra properties", () => {
  assert.equal(parseWorkerFrame(null), null);
  assert.equal(parseWorkerFrame({ type: "unknown" }), null);
  assert.equal(parseWorkerFrame({ type: "call", id: "", tool: "shell", args: {} }), null);
  assert.equal(parseWorkerFrame({ type: "call", id: "c1", tool: "../etc/passwd", args: {} }), null);
  assert.equal(parseWorkerFrame({ type: "call", id: "c1", tool: "shell", args: {}, extra: 1 }), null);
  assert.equal(parseWorkerFrame({ type: "ping", sneaky: true }), null);
});

test("parseWorkerFrame strips prototype-pollution keys from call args", () => {
  const payload = JSON.parse('{"type":"call","id":"c2","tool":"shell","args":{"command":"pwd","__proto__":{"polluted":true},"constructor":"x","prototype":"y"}}');
  const frame = parseWorkerFrame(payload);
  assert.ok(frame && frame.type === "call");
  assert.deepEqual(Object.keys(frame.args), ["command"]);
  assert.equal(({}).polluted, undefined);
});
