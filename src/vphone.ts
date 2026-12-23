// vphone.ts — opt-in, bounded control of a local virtual iPhone.
//
// This adapter speaks the host control protocol of Lakr233/vphone-cli over its
// private Unix socket: one JSON line in, one JSON line out, one request per
// connection. It never exposes that socket or accepts arbitrary vphone
// requests. Every tool fails closed: a missing socket, a dead listener, a
// timeout, or a reply without `"ok":true` is an error, never a success.

import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve as pathResolve } from "node:path";
import { z } from "zod";
import type { RegisteredTool, ToolHandler } from "./protocol.js";

const ENABLED = process.env.MACHINECTL_ENABLE_VPHONE === "1" || process.env.MACHINECTL_ENABLE_VPHONE === "true";
const REQUEST_TIMEOUT_MS = boundedInt("MACHINECTL_VPHONE_TIMEOUT_MS", 15_000, 100, 120_000);
const SCREENSHOT_MAX_BYTES = boundedInt("MACHINECTL_SCREENSHOT_MAX_BYTES", 8 * 1024 * 1024, 1024, 64 * 1024 * 1024);
const REPLY_CAP = 4 * 1024 * 1024;
const MAX_COORDINATE = 10_000;
const MAX_SWIPE_MS = 10_000;
const MAX_URL_LENGTH = 4_096;

type VphoneErrorCode =
  | "VPHONE_SOCK_MISSING"
  | "VPHONE_SOCK_INVALID"
  | "VPHONE_SOCK_AMBIGUOUS"
  | "VPHONE_NOT_RUNNING"
  | "VPHONE_TIMEOUT"
  | "VPHONE_CANCELLED"
  | "VPHONE_BAD_REPLY"
  | "VPHONE_REQUEST_FAILED";
type VphoneReply = { ok: true; result?: unknown };

function boundedInt(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Math.max(min, Math.min(max, Number.isFinite(parsed) ? parsed : fallback));
}
function json(value: unknown): string { return JSON.stringify(value); }
function tool<S extends z.ZodTypeAny>(name: string, description: string, schema: Record<string, unknown>, validator: S, handler: ToolHandler<z.infer<S>>): RegisteredTool<S> {
  return { name, description, inputSchemaJson: schema, validator, handler: handler as ToolHandler };
}
// The relay carries only the error message, so the code leads the message.
function vphoneError(code: VphoneErrorCode, message: string): Error { return new Error(`${code}: ${message}`); }

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw vphoneError("VPHONE_SOCK_INVALID", `cannot inspect ${path} (${error.code ?? "unknown"})`);
  });
}

// Resolved on every call, because a VM can start or stop while the daemon runs.
async function findSocket(): Promise<string> {
  const explicit = process.env.VPHONE_SOCK?.trim();
  if (explicit) {
    const path = pathResolve(explicit);
    if (!(await exists(path))) throw vphoneError("VPHONE_SOCK_MISSING", `VPHONE_SOCK points to ${path}, which does not exist. Start the vphone VM first.`);
    return path;
  }
  const defaults = [join(homedir(), ".vphone", "vm", "vphone.sock"), pathResolve("vm", "vphone.sock")];
  for (const path of defaults) if (await exists(path)) return path;
  // Current vphone-cli releases keep one socket per named machine. Use it only
  // when there is no doubt about which phone the caller means.
  const library = join(homedir(), ".vphone", "machines");
  const names = await readdir(library).catch(() => [] as string[]);
  const found: string[] = [];
  for (const name of names.sort()) {
    const path = join(library, name, "vphone.sock");
    if (await exists(path)) found.push(path);
  }
  if (found.length === 1) return found[0];
  if (found.length > 1) throw vphoneError("VPHONE_SOCK_AMBIGUOUS", `${found.length} vphone sockets exist. Set VPHONE_SOCK to one of: ${found.slice(0, 8).join(", ")}`);
  throw vphoneError("VPHONE_SOCK_MISSING", `no vphone socket at ${[...defaults, join(library, "<name>", "vphone.sock")].join(", ")}. Start the vphone VM, or set VPHONE_SOCK.`);
}

async function requireSocket(): Promise<string> {
  const path = await findSocket();
  const info = await stat(path).catch(() => { throw vphoneError("VPHONE_NOT_RUNNING", `the vphone socket at ${path} disappeared`); });
  if (!info.isSocket()) throw vphoneError("VPHONE_SOCK_INVALID", `${path} is not a Unix socket`);
  // Another local user must not be able to stand in for the phone.
  if (process.getuid && info.uid !== process.getuid()) throw vphoneError("VPHONE_SOCK_INVALID", `${path} belongs to a different user`);
  return path;
}

function parseReply(line: string): VphoneReply {
  let reply: { ok?: unknown; error?: unknown; result?: unknown } | null;
  try { reply = JSON.parse(line); } catch { throw vphoneError("VPHONE_BAD_REPLY", "vphone returned invalid JSON"); }
  if (reply?.ok === true) return { ok: true, result: reply.result };
  if (reply?.ok === false) throw vphoneError("VPHONE_REQUEST_FAILED", typeof reply.error === "string" && reply.error ? reply.error.slice(0, 500) : "vphone refused the request without a reason");
  throw vphoneError("VPHONE_BAD_REPLY", "vphone returned a reply without a status");
}

function exchange(path: string, request: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<VphoneReply> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(vphoneError("VPHONE_CANCELLED", "the call was cancelled before it was sent")); return; }
    const socket = createConnection({ path });
    const chunks: Buffer[] = [];
    let size = 0; let sent = false; let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      fn();
    };
    const fail = (code: VphoneErrorCode, message: string) => finish(() => reject(vphoneError(code, message)));
    const complete = (line: string) => finish(() => { try { resolve(parseReply(line)); } catch (error) { reject(error); } });
    // Once the line is written, vphone may have acted on it. Say so, because a
    // blind retry of a tap or swipe would then act twice.
    const outcome = () => sent ? "The request was sent, so it may have taken effect; check with vphone_screenshot before a retry." : "The request was not sent.";
    const onAbort = () => fail("VPHONE_CANCELLED", `the call was cancelled. ${outcome()}`);
    const timeout = setTimeout(() => fail("VPHONE_TIMEOUT", `no reply from vphone after ${timeoutMs}ms. ${outcome()}`), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("connect", () => { sent = true; socket.write(JSON.stringify(request) + "\n"); });
    socket.on("data", (chunk: Buffer) => {
      const newline = chunk.indexOf(0x0a);
      const part = newline < 0 ? chunk : chunk.subarray(0, newline);
      size += part.length;
      if (size > REPLY_CAP) { fail("VPHONE_BAD_REPLY", `the vphone reply exceeds ${REPLY_CAP} bytes`); return; }
      chunks.push(part);
      if (newline >= 0) complete(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("end", () => {
      if (size > 0) complete(Buffer.concat(chunks).toString("utf8"));
      else fail("VPHONE_BAD_REPLY", `vphone closed the connection without a reply. ${outcome()}`);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!sent) fail("VPHONE_NOT_RUNNING", `cannot connect to ${path} (${error.code ?? error.message}). The VM is not running, or the socket is stale.`);
      else fail("VPHONE_BAD_REPLY", `the vphone connection failed (${error.code ?? error.message}). ${outcome()}`);
    });
  });
}

async function vphone(request: Record<string, unknown>, signal?: AbortSignal, extraMs = 0): Promise<{ socketPath: string; result: unknown }> {
  const socketPath = await requireSocket();
  const reply = await exchange(socketPath, request, REQUEST_TIMEOUT_MS + extraMs, signal);
  return { socketPath, result: reply.result };
}

function isImage(bytes: Buffer, format: "jpeg" | "png"): boolean {
  return bytes.subarray(0, format === "png" ? 4 : 3).equals(format === "png" ? Buffer.from([0x89, 0x50, 0x4e, 0x47]) : Buffer.from([0xff, 0xd8, 0xff]));
}

// The `image` field of a reply is a small preview at a third of the size, so a
// caller could not read tap coordinates from it. vphone writes the full capture
// to a private directory instead, and that directory is always removed.
async function screenshot(format: "jpeg" | "png", signal?: AbortSignal): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "machinectl-vphone-"));
  try {
    const path = join(directory, `${randomUUID()}.${format === "jpeg" ? "jpg" : "png"}`);
    await vphone({ t: "screenshot", path, format }, signal);
    const info = await stat(path).catch(() => { throw vphoneError("VPHONE_BAD_REPLY", "vphone reported a screenshot but produced no file"); });
    if (info.size > SCREENSHOT_MAX_BYTES) throw new Error(`screenshot exceeds ${SCREENSHOT_MAX_BYTES} byte limit`);
    const bytes = await readFile(path);
    if (!isImage(bytes, format)) throw vphoneError("VPHONE_BAD_REPLY", `the vphone screenshot is not a ${format} image`);
    return `data:image/${format};base64,${bytes.toString("base64")}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const coordinate = z.number().finite().min(0).max(MAX_COORDINATE);
const coordinateSchema = { type: "number", minimum: 0, maximum: MAX_COORDINATE };
const urlValidator = z.string().min(1).max(MAX_URL_LENGTH)
  .refine((value) => !/[\s\u0000-\u001f\u007f]/.test(value), "must not contain spaces or control characters")
  .refine((value) => /^[a-z][a-z0-9+.-]*:/i.test(value) && URL.canParse(value), "must be an absolute URL");

export function buildVphoneTools(): RegisteredTool[] {
  if (!ENABLED) return [];
  return [
    tool("vphone_status", "Check that the local virtual iPhone is running and that its guest answers. Fails with VPHONE_SOCK_MISSING or VPHONE_NOT_RUNNING when no VM is available.", { type: "object", properties: {} }, z.object({}).strict(), async (_args, signal) => {
      const { socketPath } = await vphone({ t: "ping" }, signal);
      return json({ ok: true, running: true, guestConnected: true, socketPath });
    }),
    tool("vphone_screenshot", "Capture the virtual iPhone screen at full resolution and return an image data URL. Pixel positions in this image are the coordinates for vphone_tap and vphone_swipe. May reveal sensitive on-screen information.", { type: "object", properties: { format: { type: "string", enum: ["jpeg", "png"] } } }, z.object({ format: z.enum(["jpeg", "png"]).optional().default("jpeg") }).strict(), async ({ format }, signal) => screenshot(format ?? "jpeg", signal)),
    tool("vphone_tap", "Tap the virtual iPhone at screen pixel coordinates from vphone_screenshot. Success means that vphone accepted the tap; take a screenshot to verify its effect.", { type: "object", properties: { x: coordinateSchema, y: coordinateSchema }, required: ["x", "y"] }, z.object({ x: coordinate, y: coordinate }).strict(), async ({ x, y }, signal) => {
      await vphone({ t: "tap", x, y, screen: false }, signal);
      return json({ ok: true, action: "tap", x, y });
    }),
    tool("vphone_swipe", "Swipe on the virtual iPhone between two screen pixel coordinates from vphone_screenshot. Success means that vphone accepted the swipe; take a screenshot to verify its effect.", { type: "object", properties: { x1: coordinateSchema, y1: coordinateSchema, x2: coordinateSchema, y2: coordinateSchema, durationMs: { type: "number", minimum: 1, maximum: MAX_SWIPE_MS } }, required: ["x1", "y1", "x2", "y2"] }, z.object({ x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate, durationMs: z.number().int().min(1).max(MAX_SWIPE_MS).optional().default(300) }).strict(), async ({ x1, y1, x2, y2, durationMs = 300 }, signal) => {
      // vphone replies only after the swipe has finished.
      await vphone({ t: "swipe", x1, y1, x2, y2, ms: durationMs, screen: false }, signal, durationMs);
      return json({ ok: true, action: "swipe", x1, y1, x2, y2, durationMs });
    }),
    tool("vphone_open_url", "Open one absolute URL on the virtual iPhone with its default handler. Custom app schemes are permitted. Success means that the guest accepted the URL; take a screenshot to verify its effect.", { type: "object", properties: { url: { type: "string", minLength: 1, maxLength: MAX_URL_LENGTH } }, required: ["url"] }, z.object({ url: urlValidator }).strict(), async ({ url }, signal) => {
      await vphone({ t: "rpc", method: "apps.open_url", params: { url } }, signal);
      return json({ ok: true, action: "open_url", url });
    }),
  ];
}
