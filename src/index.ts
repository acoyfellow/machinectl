#!/usr/bin/env node
// index.ts — machinectl laptop daemon.
//
// Connects (outbound) to the Worker-side MachineHost DO via WebSocket,
// publishes its tool catalog on `hello`, and serves `call` frames by
// dispatching to local tools defined in tools.ts.
//
// No inbound port. No public tunnel. No bearer-token-as-URL.
//
// ─── auth model ──────────────────────────────────────────────────────────
//
// When the configured /machinectl/connect endpoint is protected by
// Cloudflare Access, the daemon authenticates using a JWT acquired with
// `cloudflared access login` for MACHINECTL_URL. Specifically:
//
//   1. User runs `cloudflared access login "$MACHINECTL_URL"` once and gets
//      an Access JWT cached in ~/.cloudflared/.
//   2. The daemon calls `cloudflared access token --app=$MACHINECTL_URL` at
//      startup (and on reconnect) to obtain that JWT.
//   3. The JWT is sent as the `cf-access-token` header on the WS upgrade.
//      Access at the edge validates it and forwards the upgrade.
//
// If cloudflared isn't installed or the user hasn't logged in, the daemon
// emits a clear error pointing them at the right `cloudflared access login`
// invocation and exits.
//
// ─── reconnect policy ────────────────────────────────────────────────────
//
// Exponential backoff starting at 1s, capping at 30s. Reset to 1s after
// 60s of stable connection. Ctrl-C cleanly drains.

import WebSocket from "ws";
import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { buildToolRegistry, shutdownTools } from "./tools.js";
import { catalog } from "./catalog.js";
import { project } from "./projection.js";
import { loadDynamicRuntimeConfig, startDynamicRuntime } from "./dynamic-runtime.js";
import { shutdownAgentSessions } from "./agent-sessions.js";
import { resolveAccessToken, type AccessTokenCache } from "./access-token.js";
import { acquireInstanceLock, InstanceLockedError, type InstanceLock } from "./single-instance.js";
import { appendAuditEntry } from "./audit-log.js";
import { parseWorkerFrame, type LaptopFrame, type PublishedTool, type RegisteredTool } from "./protocol.js";
import { buildHandTools, type HandClient } from "./hand-adapter.js";
import { MACHINE_LOGGED_OUT_CLOSE_CODE, machineConnectUrl, readMachineConfig, refusalIsFinal, type MachineConfig } from "./pairing.js";
import { runCommand } from "./commands.js";
import { createProxyAgent } from "./http-proxy.js";
import { OpLedger } from "./op-ledger.js";
import { resolveOAuthBearer } from "./oauth-device.js";
import { assertSecureRelayUrl, redactSensitiveOutput } from "./security-guard.js";

const opLedger = new OpLedger();
const MAX_CONCURRENT_CALLS = 4;
let inFlightCalls = 0;

// ─── config ──────────────────────────────────────────────────────────────
const COMMAND_EXIT = await runCommand(process.argv.slice(2));
if (COMMAND_EXIT !== null) process.exit(COMMAND_EXIT);
const MACHINE_CONFIG: MachineConfig | null = process.env.MACHINECTL_URL ? null : readMachineConfig();
const URL_BASE = process.env.MACHINECTL_URL ?? MACHINE_CONFIG?.url ?? "";
const MACHINE_NAME = MACHINE_CONFIG?.name ?? process.env.MACHINECTL_NAME ?? hostname();
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const APPROVAL_POLL_MS = 3_000;
let holdBackoff = false;
const STABLE_CONNECTION_MS = 60_000;
const PING_INTERVAL_MS = 20_000;
const LOG_TIMESTAMP = process.env.MACHINECTL_LOG_TIMESTAMP === "1";
const LOG_KEEPALIVE = process.env.MACHINECTL_LOG_KEEPALIVE === "1";

function log(...args: unknown[]) {
  // Prefix every line so it's obvious in mixed logs.
  console.log("[machinectl]", ...(LOG_TIMESTAMP ? [new Date().toISOString()] : []), ...args);
}

function logErr(...args: unknown[]) {
  console.error("[machinectl]", ...(LOG_TIMESTAMP ? [new Date().toISOString()] : []), ...args);
}

// ─── access token retrieval ──────────────────────────────────────────────

/** Pull the cached Cloudflare Access JWT for URL_BASE via cloudflared.
 *  Returns null if cloudflared isn't installed or the user hasn't
 *  logged in yet (so the caller can emit a friendly error). */
let explicitAccessToken: string | null = null;
let accessTokenCache: AccessTokenCache = { token: null, cachedAt: 0 };

function invalidateAccessTokenCache() {
  accessTokenCache = { token: null, cachedAt: 0 };
}

function readAccessTokenFromCloudflared(): string | null {
  try {
    const tok = execFileSync("cloudflared", ["access", "token", `--app=${URL_BASE}`], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return tok || null;
  } catch {
    return null;
  }
}

function getAccessToken(): string | null {
  const explicit = process.env.MACHINECTL_ACCESS_TOKEN;
  if (explicit) {
    explicitAccessToken = explicit;
    delete process.env.MACHINECTL_ACCESS_TOKEN;
  }
  const resolution = resolveAccessToken({
    explicit: explicitAccessToken,
    cache: accessTokenCache,
    now: Date.now(),
    readToken: readAccessTokenFromCloudflared,
  });
  accessTokenCache = resolution.cache;
  return resolution.token;
}

// ─── tool dispatch ───────────────────────────────────────────────────────

function buildRegistryOrExit(): RegisteredTool[] {
  try {
    return buildToolRegistry();
  } catch (err) {
    logErr("refusing to start: the configured capabilities are unsafe");
    logErr((err as Error).message);
    process.exit(1);
  }
}

const HAND = await buildHandTools();
const HAND_CLIENT: HandClient | null = HAND.client;
const REGISTRY: RegisteredTool[] = [...buildRegistryOrExit(), ...HAND.tools];

function publishedToolsFor(reg: RegisteredTool[]): PublishedTool[] {
  return reg.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchemaJson,
  }));
}

async function dispatchCall(
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  const t = REGISTRY.find((r) => r.name === toolName);
  if (!t) {
    return { ok: false, error: `Unknown tool: ${toolName}` };
  }
  const parsed = t.validator.safeParse(args);
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid args for ${toolName}: ${parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    };
  }
  try {
    const raw = await t.handler(parsed.data, signal);
    const content = redactSensitiveOutput(typeof raw === "string" ? raw : String(raw));
    return { ok: true, content };
  } catch (err) {
    return {
      ok: false,
      error: redactSensitiveOutput(`${toolName}: ${(err as Error).message || String(err)}`),
    };
  }
}

// ─── connection loop ─────────────────────────────────────────────────────

let shuttingDown = false;
let currentBackoff = RECONNECT_MIN_MS;
let connectionStableTimer: NodeJS.Timeout | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectWaiter: (() => void) | null = null;
let reconnectImmediately = false;
let activeSocket: WebSocket | null = null;
let activeCallControllers: Map<string, AbortController> | null = null;
const dynamic = catalog(publishedToolsFor(REGISTRY), (tools) => {
  const socket = activeSocket;
  if (!socket || socket.readyState !== WebSocket.OPEN) throw Error("offline");
  socket.send(JSON.stringify({ type: "hello", machineName: MACHINE_NAME, tools }));
});
let approved: ReturnType<typeof project> | undefined;
let dynamicRuntime: ReturnType<typeof startDynamicRuntime> | null = null;
export function bindApprovedTools(host: Parameters<typeof project>[1]) {
  if (approved) throw Error("already bound");
  const bound = project(dynamic, host);
  approved = bound;
  return { install: bound.install, revoke: bound.revoke };
}
async function dynamicCall(name: string, args: unknown, signal: AbortSignal) {
  try {
    if (!approved) throw Error("broker unavailable");
    const content = await approved.invoke(name, args, signal);
    return { ok: true as const, content };
  } catch {
    return { ok: false as const, error: "dynamic tool unavailable" };
  }
}

function cancelReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectWaiter = null;
}

function wakeReconnectTimer(): boolean {
  const wake = reconnectWaiter;
  if (!wake) return false;
  wake();
  return true;
}

function waitForReconnect(delay: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      reconnectWaiter = null;
      resolve();
    };
    reconnectWaiter = settle;
    reconnectTimer = setTimeout(settle, delay);
  });
}

function closeActiveSocket(code = 1001, reason = "machinectl shutting down", force = false) {
  const socket = activeSocket;
  activeSocket = null;
  if (!socket) return;
  try {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      if (force) socket.terminate();
      else socket.close(code, reason);
    }
  } catch {
    try { socket.terminate(); } catch {}
  }
}

function requestReconnect() {
  if (shuttingDown) return;
  log("received SIGHUP; reconnecting");
  invalidateAccessTokenCache();
  currentBackoff = RECONNECT_MIN_MS;
  if (wakeReconnectTimer()) return;
  reconnectImmediately = true;
  closeActiveSocket(1012, "machinectl reconnect requested", true);
}

function requestShutdown(reason: string) {
  log(`received ${reason}`);
  shuttingDown = true;
  cancelReconnectTimer();
  closeActiveSocket();
  shutdownTools();
  HAND_CLIENT?.stop();
  shutdownAgentSessions(`machinectl received ${reason}`);
  releaseInstanceLock();
}

let instanceLock: InstanceLock | undefined;

function releaseInstanceLock() {
  instanceLock?.release();
  instanceLock = undefined;
}

async function resolveConnectAuthHeaders(): Promise<{ headers: Record<string, string>; mode: "oauth" | "access" }> {
  try {
    const oauth = await resolveOAuthBearer(URL_BASE);
    if (oauth) {
      return { headers: { authorization: `Bearer ${oauth.token}` }, mode: "oauth" };
    }
  } catch (err) {
    logErr(`managed oauth refresh failed, trying cloudflared fallback: ${(err as Error).message}`);
  }
  const accessToken = getAccessToken();
  if (accessToken) {
    return { headers: { "cf-access-token": accessToken }, mode: "access" };
  }
  throw new Error(
    `No Managed OAuth grant or Cloudflare Access token found for ${URL_BASE}.\n` +
      `Run:  machinectl login --url ${URL_BASE}\n` +
      `Or:   cloudflared access login ${URL_BASE}`,
  );
}

async function connectOnce(): Promise<void> {
  if (!URL_BASE) {
    throw new Error("MACHINECTL_URL is required. Set it to your trusted compatible Worker endpoint, e.g. https://machinectl.example.com.");
  }
  assertSecureRelayUrl(URL_BASE);
  const auth = await resolveConnectAuthHeaders();
  log(`auth mode: ${auth.mode}`);
  const wsUrl = MACHINE_CONFIG ? machineConnectUrl(URL_BASE, MACHINE_CONFIG.name) : URL_BASE.replace(/^http(s?):/, "ws$1:") + "/machinectl/connect";
  return connectWith(wsUrl, auth.headers, auth.mode);
}

async function connectWith(wsUrl: string, authHeaders: Record<string, string>, authMode: "oauth" | "access"): Promise<void> {
  log(`connecting to ${wsUrl} as "${MACHINE_NAME}"`);
  const agent = createProxyAgent();

  const ws = new WebSocket(wsUrl, {
    ...(agent ? { agent } : {}),
    headers: authHeaders,
    handshakeTimeout: 10_000,
  });
  activeSocket = ws;

  return await new Promise<void>((resolve, reject) => {
    let resolved = false;
    function done(err?: Error) {
      if (resolved) return;
      resolved = true;
      if (err) reject(err);
      else resolve();
    }

    ws.on("open", () => {
      log("connected; publishing tool catalog");
      const hello: LaptopFrame = {
        type: "hello",
        machineName: MACHINE_NAME,
        tools: dynamic.snapshot(),
      };
      ws.send(JSON.stringify(hello));
      dynamicRuntime?.reconcile();
      // Mark the connection stable after STABLE_CONNECTION_MS without
      // a drop; that resets the backoff for next time.
      if (connectionStableTimer) clearTimeout(connectionStableTimer);
      connectionStableTimer = setTimeout(() => {
        currentBackoff = RECONNECT_MIN_MS;
      }, STABLE_CONNECTION_MS);
    });

    // Keep the Durable Object WebSocket awake using application frames.
    // Native WebSocket control-frame ping/pong is not reliably surfaced
    // through a hibernating Workers WebSocket attachment.
    const pingTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ type: "ping" }));
        if (LOG_KEEPALIVE) log("keepalive ping sent");
      } catch (err) {
        logErr("failed to send keepalive ping:", err);
      }
    }, PING_INTERVAL_MS);

    const refreshTimer = authMode === "oauth"
      ? setInterval(() => {
          void resolveOAuthBearer(URL_BASE).catch((err) => {
            logErr(`background oauth refresh error: ${(err as Error).message}`);
          });
        }, 5 * 60_000)
      : null;

    const activeCalls = new Map<string, AbortController>();
    activeCallControllers = activeCalls;

    ws.on("message", async (data) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(data.toString());
      } catch {
        return;
      }
      const frame = parseWorkerFrame(parsedJson);
      if (!frame) {
        logErr("dropped malformed relay frame");
        return;
      }
      switch (frame.type) {
        case "call": {
          if (activeCalls.has(frame.id)) return;
          if (inFlightCalls >= MAX_CONCURRENT_CALLS) {
            const busyError = `machinectl busy: max ${MAX_CONCURRENT_CALLS} concurrent calls reached`;
            const busyFrame: LaptopFrame = {
              type: "result",
              id: frame.id,
              ok: false,
              error: busyError,
            };
            appendAuditEntry({
              callId: frame.id,
              opId: frame.opId,
              tool: frame.tool,
              ok: false,
              durationMs: 0,
              resultBytes: Buffer.byteLength(busyError),
              errorSummary: busyError,
            });
            try { ws.send(JSON.stringify(busyFrame)); } catch {}
            return;
          }
          inFlightCalls += 1;
          const controller = new AbortController();
          activeCalls.set(frame.id, controller);
          const startedAt = Date.now();
          let replayed = false;
          let result: { ok: true; content: string } | { ok: false; error: string };
          try {
            const run = opLedger.run(frame.opId, () =>
              frame.tool.startsWith("dyn_")
                ? dynamicCall(frame.tool, frame.args, controller.signal)
                : dispatchCall(frame.tool, frame.args, controller.signal),
            );
            replayed = run.replayed;
            if (run.replayed) log(`call ${frame.tool} opId ${frame.opId} already ran; replaying its result`);
            result = await run.promise;
          } finally {
            inFlightCalls -= 1;
            if (activeCalls.get(frame.id) === controller) activeCalls.delete(frame.id);
          }
          const durationMs = Date.now() - startedAt;
          if (controller.signal.aborted) {
            appendAuditEntry({
              callId: frame.id,
              opId: frame.opId,
              tool: frame.tool,
              ok: false,
              durationMs,
              resultBytes: 0,
              replayed,
              aborted: true,
            });
            return;
          }
          const resultBytes = Buffer.byteLength(result.ok ? result.content : result.error);
          appendAuditEntry({
            callId: frame.id,
            opId: frame.opId,
            tool: frame.tool,
            ok: result.ok,
            durationMs,
            resultBytes,
            replayed,
            ...(result.ok ? {} : { errorSummary: result.error }),
          });
          const out: LaptopFrame = result.ok
            ? { type: "result", id: frame.id, ok: true, content: result.content, metrics: { toolExecMs: durationMs, resultBytes } }
            : { type: "result", id: frame.id, ok: false, error: result.error, metrics: { toolExecMs: durationMs, resultBytes } };
          try {
            ws.send(JSON.stringify(out));
          } catch (err) {
            logErr("failed to send result:", err);
          }
          log(
            `call ${frame.tool} → ${result.ok ? "ok" : "err"} (${
              result.ok ? resultBytes + "b" : result.error.slice(0, 60)
            }, ${durationMs}ms)`,
          );
          return;
        }
        case "cancel": {
          const controller = activeCalls.get(frame.id);
          if (controller) controller.abort();
          return;
        }
        case "ping": {
          try { ws.send(JSON.stringify({ type: "pong" })); } catch {}
          return;
        }
        case "pong": {
          if (LOG_KEEPALIVE) log("keepalive pong received");
          return;
        }
      }
    });

    ws.on("close", (code, reason) => {
      clearInterval(pingTimer);
      if (refreshTimer) clearInterval(refreshTimer);
      if (activeSocket === ws) activeSocket = null;
      if (connectionStableTimer) {
        clearTimeout(connectionStableTimer);
        connectionStableTimer = null;
      }
      log(`disconnected (code ${code}, reason: ${reason?.toString() || "—"})`);
      if (code === MACHINE_LOGGED_OUT_CLOSE_CODE) {
        logErr("this machine was logged out in my-ax; it stays off until you allow it again there");
        shuttingDown = true;
      }
      done();
    });

    ws.on("unexpected-response", (_request, response) => {
      const stateHeader = response.headers["x-machine-state"];
      const machineState = Array.isArray(stateHeader) ? stateHeader[0] : stateHeader;
      if (refusalIsFinal(response.statusCode ?? 0, machineState)) {
        if (machineState === "logged_out") {
          logErr("this machine was logged out in my-ax; it stays off until you allow it again there");
          shuttingDown = true;
        } else {
          logErr("waiting for approval in my-ax under Settings > Connections");
          currentBackoff = APPROVAL_POLL_MS;
          holdBackoff = true;
        }
      }
      ws.terminate();
      done(new Error(`connect refused with HTTP ${response.statusCode}`));
    });

    ws.on("error", (err) => {
      // Don't log noisy stack traces for routine failures; the surrounding
      // loop will reconnect with backoff.
      logErr(`socket error: ${err.message}`);
      // Don't done() here — the 'close' handler will fire right after.
    });
  });
}

async function runForever(): Promise<void> {
  while (!shuttingDown) {
    try {
      await connectOnce();
    } catch (err) {
      logErr((err as Error).message);
    }
    if (shuttingDown) break;
    const reconnectDelay = reconnectImmediately ? 0 : currentBackoff;
    reconnectImmediately = false;
    log(`reconnecting in ${Math.round(reconnectDelay / 1000)}s`);
    await waitForReconnect(reconnectDelay);
    if (shuttingDown) break;
    if (holdBackoff) holdBackoff = false;
    else currentBackoff = Math.min(currentBackoff * 2, RECONNECT_MAX_MS);
  }
  log("shutting down");
}

// ─── startup ─────────────────────────────────────────────────────────────

function banner() {
  log(`machinectl daemon — machine: "${MACHINE_NAME}"`);
  log(`worker: ${URL_BASE}`);
  log(`tools registered: ${REGISTRY.map((t) => t.name).join(", ")}`);
  log(HAND.note);
  if (MACHINE_CONFIG) log(`signed in as machine "${MACHINE_CONFIG.name}" with your my-ax login`);
  if (!REGISTRY.some((t) => t.name === "shell")) {
    log("[!] shell is terminal-equivalent and stays disabled until MACHINECTL_ENABLE_SHELL=1");
  }
  if (!REGISTRY.some((t) => t.name === "keyboard")) {
    log("[!] GUI input (mouse/keyboard/accessibility_action) stays disabled until MACHINECTL_ENABLE_GUI=1");
  }
  if ((process.env.MACHINECTL_ENABLE_PI === "1" || process.env.MACHINECTL_ENABLE_PI === "true") && !process.env.MACHINECTL_ALLOWED_PATHS) {
    log("[!] pi RPC tools require MACHINECTL_ALLOWED_PATHS and were not enabled");
  }
}

function panicDisconnect() {
  log("received SIGUSR1 — panic disconnect: aborting in-flight calls and severing relay");
  if (activeCallControllers) {
    for (const controller of activeCallControllers.values()) {
      try { controller.abort(); } catch {}
    }
    activeCallControllers.clear();
  }
  requestShutdown("SIGUSR1");
}

process.on("SIGINT", () => requestShutdown("SIGINT"));
process.on("SIGTERM", () => requestShutdown("SIGTERM"));
process.on("SIGHUP", requestReconnect);
process.on("SIGUSR1", panicDisconnect);

try {
  instanceLock = acquireInstanceLock(MACHINE_NAME, URL_BASE);
} catch (err) {
  if (err instanceof InstanceLockedError) {
    logErr(err.message);
    process.exit(1);
  }
  throw err;
}

process.on("exit", releaseInstanceLock);

banner();
const dynCfg = loadDynamicRuntimeConfig(MACHINE_NAME);
if (dynCfg) {
  dynamicRuntime = startDynamicRuntime({ ...dynCfg, log }, bindApprovedTools);
  log(`dynamic tool runtime active (dir=${dynCfg.dir}, owner=${dynCfg.owner})`);
}

runForever().then(() => {
  HAND_CLIENT?.stop();
  shutdownTools();
  releaseInstanceLock();
  process.exit(0);
}).catch((err) => {
  logErr("fatal:", err);
  process.exit(1);
});
