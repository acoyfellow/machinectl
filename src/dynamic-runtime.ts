import { createPublicKey, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { uptime as osUptime } from "node:os";
import { join } from "node:path";

type Row = {
  id: string;
  owner_email: string;
  name: string;
  description: string;
  input_schema_json: string;
  code: string;
  capabilities_json: string;
  status: string;
  updated_at: string;
};
type Snapshot = {
  manifest: string;
  row: Row;
  epoch: number;
  expires: number;
  signature: string;
};
type BoundTools = {
  install: (name: string) => string;
  revoke: (name: string) => boolean;
};

export interface DynamicRuntimeConfig {
  dir: string;
  owner: string;
  machine: string;
  policyHash: string;
  publicKeyPem: string;
  cfAccountId?: string;
  cfApiToken?: string;
  stageNamespaceTitle?: string;
  pollMs?: number;
  log?: (msg: string) => void;
}

export function loadDynamicRuntimeConfig(machine: string, env: NodeJS.ProcessEnv = process.env): DynamicRuntimeConfig | null {
  const dir = env.MACHINECTL_DYNAMIC_DIR?.trim();
  const owner = env.MACHINECTL_DYNAMIC_OWNER?.trim();
  const policyHash = env.MACHINECTL_DYNAMIC_POLICY_HASH?.trim();
  const pubkeyPath = env.MACHINECTL_DYNAMIC_PUBKEY?.trim();
  if (!dir || !owner || !policyHash || !pubkeyPath) return null;
  if (!/^[a-f0-9]{64}$/.test(policyHash)) throw Error("invalid MACHINECTL_DYNAMIC_POLICY_HASH");
  if (!existsSync(pubkeyPath)) throw Error("MACHINECTL_DYNAMIC_PUBKEY missing");
  const publicKeyPem = readFileSync(pubkeyPath, "utf8");
  return {
    dir,
    owner,
    machine,
    policyHash,
    publicKeyPem,
    cfAccountId: env.MACHINECTL_CF_ACCOUNT_ID?.trim() || undefined,
    cfApiToken: env.MACHINECTL_CF_API_TOKEN?.trim() || undefined,
    stageNamespaceTitle: env.MACHINECTL_SPORE_KV_TITLE?.trim() || "spore-staging",
  };
}

export function startDynamicRuntime(
  cfg: DynamicRuntimeConfig,
  bind: (host: {
    owner: string;
    machine: string;
    policyHash: string;
    key: KeyObject;
    current: (name: string) => Snapshot;
    uptime: () => number;
    inventory: (signal: AbortSignal) => Promise<{ count: number; match: boolean }>;
  }) => BoundTools,
) {
  const key = createPublicKey(cfg.publicKeyPem);
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    throw Error("dynamic runtime requires ed25519 public key");
  }
  const grantsPath = join(cfg.dir, "grants.json");
  const installed = new Map<string, string>(); // toolName -> digest
  let cache: Record<string, Snapshot> = {};
  const log = cfg.log ?? (() => {});

  function readGrants(): Record<string, Snapshot> {
    if (!existsSync(grantsPath)) return {};
    const st = statSync(grantsPath);
    if (!st.isFile() || st.size > 262144) return {};
    const raw = JSON.parse(readFileSync(grantsPath, "utf8"));
    if (!raw || typeof raw !== "object" || !raw.grants || typeof raw.grants !== "object") return {};
    return raw.grants as Record<string, Snapshot>;
  }

  async function inventory(signal: AbortSignal): Promise<{ count: number; match: boolean }> {
    if (!cfg.cfAccountId || !cfg.cfApiToken || !/^[a-f0-9]{32}$/i.test(cfg.cfAccountId)) {
      throw Error("cloudflare metadata credentials not configured");
    }
    const url = `https://api.cloudflare.com/client/v4/accounts/${cfg.cfAccountId}/storage/kv/namespaces?per_page=100`;
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${cfg.cfApiToken}`, Accept: "application/json" },
      signal,
    });
    if (!res.ok) throw Error(`cloudflare status ${res.status}`);
    const body = (await res.json()) as { success?: boolean; result?: Array<{ title?: string }> };
    if (!body?.success || !Array.isArray(body.result)) throw Error("cloudflare invalid payload");
    const want = cfg.stageNamespaceTitle || "spore-staging";
    const count = body.result.length;
    const match = body.result.some((ns) => typeof ns?.title === "string" && ns.title.toLowerCase().includes(want.toLowerCase()));
    return { count, match };
  }

  const bound = bind({
    owner: cfg.owner,
    machine: cfg.machine,
    policyHash: cfg.policyHash,
    key,
    current(name: string) {
      cache = readGrants();
      const snap = cache[name];
      if (!snap) throw Error("grant missing");
      return snap;
    },
    uptime: () => Math.floor(osUptime()),
    inventory,
  });

  function reconcile() {
    let next: Record<string, Snapshot>;
    try {
      next = readGrants();
    } catch {
      next = {};
    }
    cache = next;

    // 1. Revoke any installed tool missing or disabled/expired/changed
    for (const [name, prevDigest] of Array.from(installed.entries())) {
      const snap = next[name];
      if (!snap || snap.row?.status !== "enabled" || !(snap.expires > Date.now())) {
        try { bound.revoke(name); } catch {}
        installed.delete(name);
        log(`dynamic revoke ${name} (removed/disabled/expired)`);
        continue;
      }
      // Re-verify signature & digest on update; revoke first if changed or invalid
      try {
        // Test if signature/digest still valid by checking via install after revoke only when signature changed
        const sigKey = `${snap.epoch}:${snap.expires}:${snap.signature}`;
        if (prevDigest !== sigKey) {
          try { bound.revoke(name); } catch {}
          installed.delete(name);
          const digest = bound.install(name);
          installed.set(name, sigKey);
          log(`dynamic updated ${name} digest=${digest.slice(0, 12)}`);
        }
      } catch (err) {
        try { bound.revoke(name); } catch {}
        installed.delete(name);
        log(`dynamic revoked ${name} on invalid update: ${(err as Error).message}`);
      }
    }

    // 2. Install newly enabled valid grants
    for (const [name, snap] of Object.entries(next)) {
      if (installed.has(name)) continue;
      if (!snap || snap.row?.status !== "enabled" || !(snap.expires > Date.now())) continue;
      try {
        const digest = bound.install(name);
        installed.set(name, `${snap.epoch}:${snap.expires}:${snap.signature}`);
        log(`dynamic installed ${name} digest=${digest.slice(0, 12)}`);
      } catch (err) {
        log(`dynamic skipped ${name}: ${(err as Error).message}`);
      }
    }
  }

  let watcher: FSWatcher | null = null;
  try {
    if (existsSync(cfg.dir)) {
      watcher = watch(cfg.dir, () => { reconcile(); });
    }
  } catch {}
  const timer = setInterval(reconcile, cfg.pollMs ?? 1500);
  timer.unref();

  return {
    reconcile,
    stop() {
      clearInterval(timer);
      watcher?.close();
    },
  };
}
