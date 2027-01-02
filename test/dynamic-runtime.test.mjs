import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalog } from "../dist/catalog.js";
import { compile } from "../dist/manifest.js";
import { project, proposal } from "../dist/projection.js";
import { startDynamicRuntime } from "../dist/dynamic-runtime.js";

function makeGrant({ priv, owner, machine, policyHash, name, operation, epoch, expires, status = "enabled" }) {
  const manifest = JSON.stringify({ version: 1, name, operation });
  const spec = compile(manifest);
  const row = {
    id: `rec_${name}`,
    owner_email: owner,
    name: spec.name,
    description: spec.description,
    input_schema_json: JSON.stringify({ type: "object", properties: {}, additionalProperties: false }),
    code: spec.code,
    capabilities_json: JSON.stringify([spec.capability]),
    status,
    updated_at: "2026-12-19T00:00:00Z",
  };
  const p = proposal(manifest, row, machine, policyHash, epoch, expires);
  const signature = sign(null, Buffer.from(p.bytes), priv).toString("hex");
  return { toolName: p.descriptor.name, digest: p.digest, snap: { manifest, row, epoch, expires, signature } };
}

test("dynamic runtime installs, invokes, updates with reapproval, rejects tamper, and revokes on same connection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-dyn-"));
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const owner = "owner@example.com";
    const machine = "work";
    const policyHash = "a".repeat(64);
    const published = [];
    const cat = catalog([], (tools) => published.push(tools.map((t) => t.name)));
    let boundProj;
    const rt = startDynamicRuntime(
      { dir, owner, machine, policyHash, publicKeyPem: pubPem, pollMs: 60000 },
      (host) => {
        boundProj = project(cat, host);
        return { install: boundProj.install, revoke: boundProj.revoke };
      },
    );

    const g1 = makeGrant({ priv: privateKey, owner, machine, policyHash, name: "uptime", operation: "host_uptime", epoch: 1, expires: Date.now() + 60000 });
    writeFileSync(join(dir, "grants.json"), JSON.stringify({ grants: { [g1.toolName]: g1.snap } }));
    rt.reconcile();
    assert.deepEqual(published.at(-1), ["dyn_uptime"]);

    // Real os.uptime() invoke succeeds
    const out = JSON.parse(await boundProj.invoke("dyn_uptime", {}, new AbortController().signal));
    assert.equal(typeof out.seconds, "number");
    assert.ok(out.seconds >= 0);

    // Invalid args rejected
    await assert.rejects(() => boundProj.invoke("dyn_uptime", { extra: 1 }, new AbortController().signal));

    // Tampered update (epoch 2 with epoch 1 signature) revokes tool
    const tampered = { ...g1.snap, epoch: 2 };
    writeFileSync(join(dir, "grants.json"), JSON.stringify({ grants: { [g1.toolName]: tampered } }));
    rt.reconcile();
    assert.deepEqual(published.at(-1), []);
    await assert.rejects(() => boundProj.invoke("dyn_uptime", {}, new AbortController().signal));

    // Fresh signed epoch 2 re-installs cleanly
    const g2 = makeGrant({ priv: privateKey, owner, machine, policyHash, name: "uptime", operation: "host_uptime", epoch: 2, expires: Date.now() + 60000 });
    writeFileSync(join(dir, "grants.json"), JSON.stringify({ grants: { [g2.toolName]: g2.snap } }));
    rt.reconcile();
    assert.deepEqual(published.at(-1), ["dyn_uptime"]);

    // Revocation (disabled) removes from catalog and denies invoke
    const disabled = { ...g2.snap, row: { ...g2.snap.row, status: "disabled" } };
    writeFileSync(join(dir, "grants.json"), JSON.stringify({ grants: { [g2.toolName]: disabled } }));
    rt.reconcile();
    assert.deepEqual(published.at(-1), []);
    await assert.rejects(() => boundProj.invoke("dyn_uptime", {}, new AbortController().signal));

    rt.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
