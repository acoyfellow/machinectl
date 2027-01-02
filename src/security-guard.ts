const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const BLOCKED_SHELL_PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: "ssh directory or private key", pattern: /(?:^|[\s"'`=:/])(?:\.ssh(?:\/|$)|id_(?:rsa|ed25519|ecdsa|dsa)\b)/i },
  { label: "cloudflared credentials", pattern: /(?:^|[\s"'`=:/])\.cloudflared(?:\/|$)/i },
  { label: "wrangler credentials", pattern: /(?:^|[\s"'`=:/])\.wrangler\/config/i },
  { label: "aws credentials", pattern: /(?:^|[\s"'`=:/])\.aws(?:\/|$)/i },
  { label: "gnupg keyring", pattern: /(?:^|[\s"'`=:/])\.gnupg(?:\/|$)/i },
  { label: "shell profile or netrc/npmrc", pattern: /(?:^|[\s"'`=:/])\.(?:zshrc|zprofile|bashrc|bash_profile|netrc|npmrc)\b/i },
  { label: "macOS Keychain access", pattern: /\bsecurity\s+(?:find|dump|export|unlock|show)-|\bLibrary\/Keychains\b/i },
  { label: "sentinel agent control", pattern: /\bsentinelctl\b/i },
];

const REDACTION_PATTERNS: ReadonlyArray<{ readonly replacement: string; readonly pattern: RegExp }> = [
  {
    replacement: "[REDACTED_PRIVATE_KEY]",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    replacement: "[REDACTED_JWT]",
    pattern: /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b/g,
  },
  {
    replacement: "[REDACTED_CF_TOKEN]",
    pattern: /\bcfut_[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    replacement: "[REDACTED_GH_TOKEN]",
    pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    replacement: "[REDACTED_SLACK_TOKEN]",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    replacement: "[REDACTED_API_KEY]",
    pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  },
];

export function assertSecureRelayUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid MACHINECTL_URL: ${rawUrl}`);
  }
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname)) return parsed;
  throw new Error(`Refusing insecure relay URL (${parsed.protocol}//${parsed.host}): use https://`);
}

export function assertSafeShellCommand(command: string): void {
  for (const rule of BLOCKED_SHELL_PATTERNS) {
    if (rule.pattern.test(command)) {
      throw new Error(`Blocked shell command by laptop security guard (${rule.label})`);
    }
  }
}

export function redactSensitiveOutput(text: string): string {
  let redacted = text;
  for (const rule of REDACTION_PATTERNS) {
    redacted = redacted.replace(rule.pattern, rule.replacement);
  }
  return redacted;
}
