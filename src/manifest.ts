const ID = /^[a-z][a-z0-9_]{0,31}$/;
const labels = new Map([
  ["spore_metadata", "Read Spore domain and staging KV metadata"],
  ["host_uptime", "Read host uptime in seconds"],
]);
export function compile(raw: string) {
  if (typeof raw !== "string" || raw.length > 256) throw Error("invalid manifest");
  const m = JSON.parse(raw);
  if (!m || typeof m !== "object" || Object.getPrototypeOf(m) !== Object.prototype || Object.keys(m).length !== 3 || m.version !== 1) {
    throw Error("invalid manifest");
  }
  const { name, operation } = m;
  if (typeof name !== "string" || !ID.test(name) || typeof operation !== "string" || !ID.test(operation)) {
    throw Error("invalid identifier");
  }
  const description = labels.get(operation);
  if (!description || raw !== JSON.stringify({ version: 1, name, operation })) {
    throw Error("unsupported manifest");
  }
  const capability = `machine.dyn_${name}`;
  return { name, operation, description, capability, code: `async ({machine}) => ${capability}({})` };
}
