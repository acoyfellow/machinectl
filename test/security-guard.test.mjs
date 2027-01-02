import { accessibilityAction } from "../dist/accessibility.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertSafeShellCommand,
  assertSecureRelayUrl,
  redactSensitiveOutput,
} from "../dist/security-guard.js";
import { buildToolRegistry } from "../dist/tools.js";

describe("assertSecureRelayUrl", () => {
  it("allows https relays and localhost dev", () => {
    assert.equal(assertSecureRelayUrl("https://my.ax.cloudflare.dev").protocol, "https:");
    assert.equal(assertSecureRelayUrl("http://127.0.0.1:8787").hostname, "127.0.0.1");
    assert.equal(assertSecureRelayUrl("http://localhost:8787").hostname, "localhost");
  });

  it("refuses plaintext remote relays and non-http schemes", () => {
    assert.throws(() => assertSecureRelayUrl("http://my.ax.cloudflare.dev"), /insecure/i);
    assert.throws(() => assertSecureRelayUrl("ftp://example.com"), /insecure/i);
    assert.throws(() => assertSecureRelayUrl("not-a-url"), /Invalid/);
  });

  it("fails closed on accessibilityAction instead of dereferencing cross-process AXUIElement pointers", async () => {
    await assert.rejects(() => accessibilityAction({ elementId: "fake", op: "press" }), /disabled for safety/i);
  });
});

describe("assertSafeShellCommand", () => {
  it("allows normal repo commands", () => {
    assert.doesNotThrow(() => assertSafeShellCommand("git status --short"));
    assert.doesNotThrow(() => assertSafeShellCommand("npm test"));
    assert.doesNotThrow(() => assertSafeShellCommand("ls -la /Users/jcoeyman/cloudflare"));
  });

  it("blocks credential paths, shell profiles, keychain, and sentinelctl", () => {
    const blocked = [
      "cat ~/.ssh/id_ed25519",
      "ls /Users/jcoeyman/.cloudflared/",
      "cat ~/.wrangler/config/default.toml",
      "cat ~/.aws/credentials",
      "cat ~/.zshrc",
      "security find-generic-password -s foo",
      "ls ~/Library/Keychains",
      "sentinelctl status",
    ];
    for (const cmd of blocked) {
      assert.throws(() => assertSafeShellCommand(cmd), /Blocked shell command/, `should block: ${cmd}`);
    }
  });
});

describe("redactSensitiveOutput", () => {
  it("redacts Cloudflare, GitHub, Slack, API keys, JWTs, and PEM private keys", () => {
    const fakeCf = ["cfut", "a".repeat(28)].join("_");
    const fakeGh = ["ghp", "b".repeat(28)].join("_");
    const fakeSlack = ["xoxb", "1".repeat(12), "abcdef"].join("-");
    const fakeJwt = ["eyJ" + "a".repeat(20), "b".repeat(20), "c".repeat(20)].join(".");
    const fakePem = [
      "-----BEGIN " + "OPENSSH PRIVATE KEY-----",
      "SYNTHETIC_TEST_PAYLOAD",
      "-----END " + "OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const sample = [fakeCf, fakeGh, fakeSlack, fakeJwt, fakePem].join("\n");
    const out = redactSensitiveOutput(sample);
    assert.ok(out.includes("[REDACTED_CF_TOKEN]"));
    assert.ok(out.includes("[REDACTED_GH_TOKEN]"));
    assert.ok(out.includes("[REDACTED_SLACK_TOKEN]"));
    assert.ok(out.includes("[REDACTED_JWT]"));
    assert.ok(out.includes("[REDACTED_PRIVATE_KEY]"));
    assert.ok(!out.includes(fakeCf));
    assert.ok(!out.includes("SYNTHETIC_TEST_PAYLOAD"));
  });
});

describe("GUI opt-in gate", () => {
  it("disables mouse/keyboard/input_sequence/accessibility_action by default", () => {
    const names = new Set(buildToolRegistry().map((t) => t.name));
    assert.equal(names.has("mouse"), false);
    assert.equal(names.has("keyboard"), false);
    assert.equal(names.has("input_sequence"), false);
    assert.equal(names.has("accessibility_action"), false);
    assert.equal(names.has("screenshot"), true);
    assert.equal(names.has("accessibility_query"), true);
  });
});
