import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendAuditEntry, isAuditLogEnabled } from "../dist/audit-log.js";

test("appendAuditEntry writes 0600 JSONL, redacts errorSummary, and rotates at maxBytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-audit-test-"));
  try {
    appendAuditEntry(
      {
        callId: "c1",
        opId: "op1",
        tool: "shell",
        ok: false,
        durationMs: 42.6,
        resultBytes: 120,
        errorSummary: `failed with ${["ghp", "b".repeat(28)].join("_")} value`,
      },
      { dir, maxBytes: 200, enabled: true },
    );
    const file = join(dir, "audit.jsonl");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const first = JSON.parse(readFileSync(file, "utf8").trim());
    assert.equal(first.callId, "c1");
    assert.equal(first.opId, "op1");
    assert.equal(first.tool, "shell");
    assert.equal(first.ok, false);
    assert.equal(first.durationMs, 43);
    assert.doesNotMatch(first.errorSummary, /bbbbbbbb/);
    assert.match(first.errorSummary, /\[REDACTED_GH_TOKEN\]/);

    // Trigger rotation by exceeding maxBytes
    appendAuditEntry(
      { callId: "c2", tool: "daemon_info", ok: true, durationMs: 2, resultBytes: 80 },
      { dir, maxBytes: 50, enabled: true },
    );
    assert.equal(existsSync(`${file}.1`), true);
    const second = JSON.parse(readFileSync(file, "utf8").trim());
    assert.equal(second.callId, "c2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isAuditLogEnabled honors MACHINECTL_AUDIT_LOG=0", () => {
  assert.equal(isAuditLogEnabled({}), true);
  assert.equal(isAuditLogEnabled({ MACHINECTL_AUDIT_LOG: "0" }), false);
  assert.equal(isAuditLogEnabled({ MACHINECTL_AUDIT_LOG: "false" }), false);
});
