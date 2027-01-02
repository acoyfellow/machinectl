import { z } from "zod";
import type { RegisteredTool } from "./protocol.js";

export interface DaemonInfoSnapshot {
  release: string;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  pid: number;
  uptimeSec: number;
  adapters: {
    shell: boolean;
    gui: boolean;
    hand: boolean;
    cmux: boolean;
    pi: boolean;
    acp: boolean;
    vphone: boolean;
    dynamic: boolean;
  };
}

export function extractReleaseId(argv1: string | undefined): string {
  if (!argv1) return "dev";
  const match = argv1.replace(/\\/g, "/").match(/\/releases\/([A-Za-z0-9._-]+)\//);
  return match?.[1] ?? "dev";
}

function isEnabled(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

export function collectDaemonInfo(
  env: NodeJS.ProcessEnv = process.env,
  argv1: string | undefined = process.argv[1],
): DaemonInfoSnapshot {
  return {
    release: extractReleaseId(argv1),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    pid: process.pid,
    uptimeSec: Math.floor(process.uptime()),
    adapters: {
      shell: isEnabled(env.MACHINECTL_ENABLE_SHELL),
      gui: isEnabled(env.MACHINECTL_ENABLE_GUI),
      hand: isEnabled(env.MACHINECTL_ENABLE_HAND),
      cmux: isEnabled(env.MACHINECTL_ENABLE_CMUX),
      pi: isEnabled(env.MACHINECTL_ENABLE_PI),
      acp: isEnabled(env.MACHINECTL_ENABLE_ACP),
      vphone: isEnabled(env.MACHINECTL_ENABLE_VPHONE),
      dynamic: Boolean(env.MACHINECTL_DYNAMIC_DIR && env.MACHINECTL_DYNAMIC_PUBKEY),
    },
  };
}

export const daemonInfoTool: RegisteredTool = {
  name: "daemon_info",
  description:
    "Return a bounded, secret-free diagnostic summary of this machinectl daemon (release id, platform, Node version, uptime, and enabled adapters) for fleet drift checks.",
  inputSchemaJson: { type: "object", properties: {}, additionalProperties: false },
  validator: z.object({}).strict(),
  handler: () => JSON.stringify(collectDaemonInfo(), null, 2),
};
