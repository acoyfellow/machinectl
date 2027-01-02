import assert from "node:assert/strict";
import test from "node:test";
import { collectDaemonInfo, extractReleaseId } from "../dist/daemon-info.js";

test("extractReleaseId parses release directory names without leaking full paths", () => {
  assert.equal(
    extractReleaseId("/Users/jordan/.local/share/machinectl/releases/247f70cbed75/machinectl.mjs"),
    "247f70cbed75",
  );
  assert.equal(
    extractReleaseId("/home/jordan/.local/share/machinectl/releases/9f65ab4-http/machinectl.mjs"),
    "9f65ab4-http",
  );
  assert.equal(extractReleaseId("/Users/jordan/machinectl/dist/index.js"), "dev");
  assert.equal(extractReleaseId(undefined), "dev");
});

test("collectDaemonInfo returns bounded secret-free adapter flags", () => {
  const info = collectDaemonInfo(
    {
      MACHINECTL_ENABLE_SHELL: "1",
      MACHINECTL_ENABLE_HAND: "1",
      MACHINECTL_ENABLE_GUI: "0",
      MACHINECTL_DYNAMIC_DIR: "/tmp/dyn",
      MACHINECTL_DYNAMIC_PUBKEY: "secret-pubkey-must-not-leak",
      MACHINECTL_ACCESS_TOKEN: "fake-access-token-value",
    },
    "/Users/jordan/.local/share/machinectl/releases/247f70cbed75/machinectl.mjs",
  );
  const serialized = JSON.stringify(info);
  assert.equal(info.release, "247f70cbed75");
  assert.deepEqual(info.adapters, {
    shell: true,
    gui: false,
    hand: true,
    cmux: false,
    pi: false,
    acp: false,
    vphone: false,
    dynamic: true,
  });
  assert.doesNotMatch(serialized, /secret-pubkey|fake-access-token-value|\/Users\/jordan|\/tmp\/dyn/);
});
