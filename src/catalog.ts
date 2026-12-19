import type { PublishedTool } from "./protocol.js";
export function merge(base: PublishedTool[], extra: PublishedTool[]) {
  if (!Array.isArray(base) || !Array.isArray(extra) || base.length + extra.length > 64) throw Error("capacity");
  const tools = structuredClone([...base, ...extra]);
  const names = new Set<string>();
  for (const t of tools) {
    if (typeof t?.name !== "string" || !/^[a-zA-Z0-9_.-]{1,80}$/.test(t.name) || names.has(t.name)) throw Error("invalid name");
    if (typeof t.description !== "string" || t.description.length > 2000 || !t.inputSchema || typeof t.inputSchema !== "object" || Array.isArray(t.inputSchema)) {
      throw Error("invalid descriptor");
    }
    names.add(t.name);
  }
  if (Buffer.byteLength(JSON.stringify(tools)) > 131072) throw Error("capacity");
  return tools;
}
export function catalog(base: PublishedTool[], publish: (tools: PublishedTool[]) => void) {
  const fixed = merge(base, []);
  const live = new Map<string, { descriptor: PublishedTool; digest: string }>();
  const snapshot = () => merge(fixed, Array.from(live.values(), (e) => e.descriptor));
  function install(descriptor: PublishedTool, digest: string) {
    if (!/^dyn_[a-z][a-z0-9_]{0,73}$/.test(descriptor.name) || !/^[0-9a-f]{64}$/.test(digest)) throw Error("invalid identity");
    if (live.has(descriptor.name)) throw Error("revoke first");
    const tools = merge(snapshot(), [descriptor]);
    live.set(descriptor.name, { descriptor: structuredClone(descriptor), digest });
    try {
      publish(tools);
    } catch (e) {
      live.delete(descriptor.name);
      throw e;
    }
  }
  function revoke(name: string) {
    if (!live.delete(name)) return false;
    publish(snapshot());
    return true;
  }
  async function invoke(name: string, args: unknown, signal: AbortSignal, run: (digest: string, signal: AbortSignal) => Promise<string>) {
    const entry = live.get(name);
    if (!entry || signal.aborted || !args || Object.getPrototypeOf(args) !== Object.prototype || Reflect.ownKeys(args).length) {
      throw Error("denied");
    }
    const out = await run(entry.digest, signal);
    if (entry !== live.get(name) || signal.aborted || typeof out !== "string" || Buffer.byteLength(out) > 4096) {
      throw Error("denied");
    }
    return out;
  }
  return { install, revoke, snapshot, invoke };
}
