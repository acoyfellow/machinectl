import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactSensitiveOutput } from "./security-guard.js";

export interface AuditEntry {
  ts?: string;
  callId: string;
  opId?: string;
  tool: string;
  ok: boolean;
  durationMs: number;
  resultBytes: number;
  replayed?: boolean;
  aborted?: boolean;
  errorSummary?: string;
}

export interface AuditLogOptions {
  dir?: string;
  maxBytes?: number;
  enabled?: boolean;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

function defaultConfigDir(): string {
  return process.env.MACHINECTL_CONFIG_DIR?.trim() || join(homedir(), ".config", "machinectl");
}

export function isAuditLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.MACHINECTL_AUDIT_LOG?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

export function sanitizeErrorSummary(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const redacted = redactSensitiveOutput(raw).replace(/\s+/g, " ").trim();
  return redacted.length > 160 ? `${redacted.slice(0, 157)}...` : redacted;
}

export function appendAuditEntry(entry: AuditEntry, opts: AuditLogOptions = {}): void {
  if (opts.enabled === false || (opts.enabled === undefined && !isAuditLogEnabled())) return;
  try {
    const dir = opts.dir ?? defaultConfigDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "audit.jsonl");
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    if (existsSync(file)) {
      try {
        if (statSync(file).size >= maxBytes) {
          renameSync(file, `${file}.1`);
        }
      } catch {
        // best-effort rotation
      }
    }
    const record: Record<string, unknown> = {
      ts: entry.ts ?? new Date().toISOString(),
      callId: entry.callId,
      ...(entry.opId ? { opId: entry.opId } : {}),
      tool: entry.tool,
      ok: entry.ok,
      durationMs: Math.max(0, Math.round(entry.durationMs)),
      resultBytes: Math.max(0, Math.round(entry.resultBytes)),
      ...(entry.replayed ? { replayed: true } : {}),
      ...(entry.aborted ? { aborted: true } : {}),
      ...(entry.errorSummary ? { errorSummary: sanitizeErrorSummary(entry.errorSummary) } : {}),
    };
    appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
  } catch {
    // audit logging is best-effort and must never break tool execution
  }
}
