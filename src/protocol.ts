// protocol.ts — wire format shared between the laptop daemon and a
// compatible Worker-side MachineHost Durable Object.
//
// Keep this file in dependency-free sync with your Worker implementation.
// If you change a frame shape there, change it here too.

import { z, type ZodSchema } from "zod";

/** A single tool the daemon publishes on `hello`. Mirrors MCP's
 *  tools/list response item shape so the Worker echoes them through to
 *  MCP clients without translation. */
export interface PublishedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Tool handler signature on the daemon side. Receives parsed args
 *  (Zod-validated against inputSchema), returns a string the Worker
 *  forwards back as `content[0].text`. Throw to send an error result. */
export type ToolHandler<Args = Record<string, unknown>> = (
  args: Args,
  signal?: AbortSignal,
) => Promise<string> | string;

/** Daemon-side tool registry entry. `inputSchemaJson` is the JSON-Schema
 *  the Worker sends to MCP clients; `validator` is the Zod schema we
 *  use locally to parse the args before invoking `handler`. */
export interface RegisteredTool<S extends ZodSchema = ZodSchema> {
  name: string;
  description: string;
  inputSchemaJson: Record<string, unknown>;
  validator: S;
  handler: ToolHandler;
}

// ─── frames ───────────────────────────────────────────────────────────────

/** UP: daemon → Worker. */
export interface ResultMetrics {
  toolExecMs: number;
  resultBytes: number;
}

export type LaptopFrame =
  | { type: "hello"; machineName: string; tools: PublishedTool[] }
  | { type: "result"; id: string; ok: true; content: string; metrics?: ResultMetrics }
  | { type: "result"; id: string; ok: false; error: string; metrics?: ResultMetrics }
  | { type: "pong" };

/** DOWN: Worker → daemon. */
export type WorkerFrame =
  | { type: "call"; id: string; opId?: string; tool: string; args: Record<string, unknown> }
  | { type: "cancel"; id: string }
  | { type: "ping" }
  | { type: "pong" };

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function stripDangerousKeys(value: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    clean[k] = v;
  }
  return { ...clean };
}

const WorkerCallFrameSchema = z
  .object({
    type: z.literal("call"),
    id: z.string().min(1).max(256),
    opId: z.string().min(1).max(256).optional(),
    tool: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
    args: z.record(z.unknown()),
  })
  .strict();

const WorkerCancelFrameSchema = z
  .object({
    type: z.literal("cancel"),
    id: z.string().min(1).max(256),
  })
  .strict();

const WorkerPingFrameSchema = z.object({ type: z.literal("ping") }).strict();
const WorkerPongFrameSchema = z.object({ type: z.literal("pong") }).strict();

const WorkerFrameSchema = z.discriminatedUnion("type", [
  WorkerCallFrameSchema,
  WorkerCancelFrameSchema,
  WorkerPingFrameSchema,
  WorkerPongFrameSchema,
]);

/** Strictly validate an untrusted inbound JSON frame from the relay. */
export function parseWorkerFrame(raw: unknown): WorkerFrame | null {
  const parsed = WorkerFrameSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (parsed.data.type === "call") {
    return {
      ...parsed.data,
      args: stripDangerousKeys(parsed.data.args),
    };
  }
  return parsed.data;
}
