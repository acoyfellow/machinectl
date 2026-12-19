import { compile } from "./manifest.js";
import { createHash, verify, type KeyObject } from "node:crypto";
import type { catalog } from "./catalog.js";
type Row = { id: string; owner_email: string; name: string; description: string; input_schema_json: string; code: string; capabilities_json: string; status: string; updated_at: string };
type Snapshot = { manifest: string; row: Row; epoch: number; expires: number; signature: string };
type Host = { owner: string; machine: string; policyHash: string; key: KeyObject; current: (name: string) => Snapshot; uptime: () => number; inventory: (signal: AbortSignal) => Promise<{ count: number; match: boolean }> };
const schema = { type: "object", properties: {}, additionalProperties: false };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function check(ok: unknown) { if (!ok) throw Error("not authorized"); }
export function proposal(manifest: string, row: Row, machine: string, policyHash: string, epoch: number, expires: number) {
  const { owner_email: owner, id, name, description, code, input_schema_json, capabilities_json, updated_at } = row;
  const spec = compile(manifest), capability = spec.capability;
  for (const s of [owner, machine, id, policyHash, updated_at]) check(typeof s === "string" && s.length > 0 && s.length <= 256);
  check(/^[a-f0-9]{64}$/.test(policyHash) && Number.isSafeInteger(epoch) && epoch > 0 && Number.isSafeInteger(expires) && expires > 0);
  check(name === spec.name && description === spec.description);
  check(input_schema_json === JSON.stringify(schema) && capabilities_json === JSON.stringify([capability]));
  check(code === spec.code);
  const revision = sha(JSON.stringify([manifest, name, description, input_schema_json, sha(code), updated_at, policyHash]));
  const bytes = JSON.stringify(["machinectl/v1", owner, machine, id, revision, capability, epoch, expires]);
  return { operation: spec.operation, bytes, digest: sha(bytes), descriptor: { name: `dyn_${name}`, description, inputSchema: structuredClone(schema) } };
}
export function project(c: ReturnType<typeof catalog>, host: Host) {
  function authorized(name: string) {
    const { manifest, row, epoch, expires, signature } = host.current(name);
    check(row.status === "enabled" && row.owner_email === host.owner && expires > Date.now());
    const p = proposal(manifest, row, host.machine, host.policyHash, epoch, expires);
    check(name === p.descriptor.name && host.key.type === "public" && host.key.asymmetricKeyType === "ed25519");
    check(typeof signature === "string" && /^[0-9a-f]{128}$/.test(signature) && verify(null, Buffer.from(p.bytes), host.key, Buffer.from(signature, "hex")));
    return p;
  }
  function install(name: string) { const p = authorized(name); c.install(p.descriptor, p.digest); return p.digest; }
  async function invoke(name: string, args: unknown, signal: AbortSignal) {
    return c.invoke(name, args, signal, async (digest) => {
      const binding = authorized(name); check(binding.digest === digest);
      if (binding.operation === "host_uptime") {
        const seconds = Math.floor(host.uptime());
        check(Number.isSafeInteger(seconds) && seconds >= 0 && authorized(name).digest === digest);
        return JSON.stringify({ seconds });
      }
      check(binding.operation === "spore_metadata");
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      const { count, match } = await host.inventory(deadline);
      check(!deadline.aborted && authorized(name).digest === digest);
      check(Number.isSafeInteger(count) && count >= 0 && count <= 10000 && typeof match === "boolean" && (!match || count > 0));
      return JSON.stringify({ service: "spore", hostname: "spore.customer0.dev", namespaces: count, stageTitleMatch: match });
    });
  }
  return { install, invoke, revoke: c.revoke, snapshot: c.snapshot };
}
