import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configDir } from "./pairing.js";
import { proxyAwareFetch } from "./http-proxy.js";
import { assertSecureRelayUrl } from "./security-guard.js";

export interface OAuthMetadata {
  readonly issuer: string;
  readonly device_authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly registration_endpoint?: string;
}

export interface DeviceAuthorizationResponse {
  readonly device_code: string;
  readonly user_code: string;
  readonly verification_uri: string;
  readonly verification_uri_complete?: string;
  readonly expires_in: number;
  readonly interval?: number;
}

export interface StoredOAuthGrant {
  readonly url: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
}

interface TokenResponse {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly error?: string;
  readonly error_description?: string;
}

const REFRESH_BUFFER_MS = 120_000;

export function oauthGrantPath(): string {
  return join(configDir(), "oauth.json");
}

function normalizeUrl(rawUrl: string): string {
  return assertSecureRelayUrl(rawUrl).origin;
}

export function readStoredOAuthGrant(): StoredOAuthGrant | null {
  const path = oauthGrantPath();
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredOAuthGrant>;
    if (
      typeof parsed.url !== "string" ||
      typeof parsed.clientId !== "string" ||
      typeof parsed.tokenEndpoint !== "string" ||
      typeof parsed.accessToken !== "string" ||
      typeof parsed.expiresAt !== "number"
    ) {
      return null;
    }
    return {
      url: parsed.url,
      clientId: parsed.clientId,
      tokenEndpoint: parsed.tokenEndpoint,
      accessToken: parsed.accessToken,
      refreshToken: typeof parsed.refreshToken === "string" ? parsed.refreshToken : "",
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

export function writeStoredOAuthGrant(grant: StoredOAuthGrant): string {
  const path = oauthGrantPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, JSON.stringify(grant, null, 2), { mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, path);
  return path;
}

export async function discoverOAuthMetadata(
  baseUrl: string,
  fetcher: typeof fetch = proxyAwareFetch,
): Promise<OAuthMetadata> {
  const origin = normalizeUrl(baseUrl);
  const response = await fetcher(`${origin}/.well-known/oauth-authorization-server`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Managed OAuth metadata unavailable at ${origin} (HTTP ${response.status})`);
  }
  const body = (await response.json()) as Partial<OAuthMetadata>;
  if (!body.device_authorization_endpoint || !body.token_endpoint || !body.issuer) {
    throw new Error(`Managed OAuth metadata at ${origin} is missing device_authorization_endpoint or token_endpoint`);
  }
  return {
    issuer: body.issuer,
    device_authorization_endpoint: body.device_authorization_endpoint,
    token_endpoint: body.token_endpoint,
    ...(body.registration_endpoint ? { registration_endpoint: body.registration_endpoint } : {}),
  };
}

export async function registerDeviceClient(
  registrationEndpoint: string,
  machineName: string,
  fetcher: typeof fetch = proxyAwareFetch,
): Promise<string> {
  const response = await fetcher(registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: `machinectl-${machineName}`,
      grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
      token_endpoint_auth_method: "none",
      redirect_uris: ["http://127.0.0.1/callback"],
    }),
  });
  const body = (await response.json().catch(() => ({}))) as { client_id?: string; error?: string };
  if (!response.ok || !body.client_id) {
    throw new Error(`Dynamic OAuth client registration failed (${response.status} ${body.error ?? "unknown"})`);
  }
  return body.client_id;
}

export async function startDeviceAuthorization(
  deviceAuthEndpoint: string,
  clientId: string,
  resourceUrl: string,
  fetcher: typeof fetch = proxyAwareFetch,
): Promise<DeviceAuthorizationResponse> {
  const origin = normalizeUrl(resourceUrl);
  const response = await fetcher(deviceAuthEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      client_id: clientId,
      resource: origin,
    }),
  });
  const body = (await response.json().catch(() => ({}))) as Partial<DeviceAuthorizationResponse> & { error?: string };
  if (!response.ok || !body.device_code || !body.user_code || !body.verification_uri) {
    throw new Error(`Device authorization start failed (${response.status} ${body.error ?? "unknown"})`);
  }
  return {
    device_code: body.device_code,
    user_code: body.user_code,
    verification_uri: body.verification_uri,
    ...(body.verification_uri_complete ? { verification_uri_complete: body.verification_uri_complete } : {}),
    expires_in: typeof body.expires_in === "number" ? body.expires_in : 600,
    ...(typeof body.interval === "number" ? { interval: body.interval } : {}),
  };
}

export async function pollDeviceToken(params: {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly deviceCode: string;
  readonly resourceUrl: string;
  readonly intervalSeconds?: number;
  readonly expiresInSeconds?: number;
  readonly fetcher?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}): Promise<StoredOAuthGrant> {
  const fetcher = params.fetcher ?? proxyAwareFetch;
  const sleep = params.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = params.now ?? (() => Date.now());
  const origin = normalizeUrl(params.resourceUrl);
  const deadline = now() + (params.expiresInSeconds ?? 600) * 1000;
  let intervalMs = Math.max(2, params.intervalSeconds ?? 5) * 1000;

  while (now() < deadline) {
    await sleep(intervalMs);
    let response: Response;
    try {
      response = await fetcher(params.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          client_id: params.clientId,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: params.deviceCode,
        }),
      });
    } catch {
      // Transient network / DNS / TLS hiccup — keep polling until deadline.
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      continue;
    }
    const body = (await response.json().catch(() => ({}))) as TokenResponse;
    if (response.ok && body.access_token) {
      const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 900;
      return {
        url: origin,
        clientId: params.clientId,
        tokenEndpoint: params.tokenEndpoint,
        accessToken: body.access_token,
        refreshToken: body.refresh_token ?? "",
        expiresAt: now() + expiresIn * 1000,
      };
    }
    if (body.error === "authorization_pending") continue;
    if (body.error === "slow_down") {
      intervalMs += 5_000;
      continue;
    }
    throw new Error(`Device sign-in failed: ${body.error ?? `HTTP ${response.status}`}${body.error_description ? ` (${body.error_description})` : ""}`);
  }
  throw new Error("Device sign-in timed out before approval.");
}

export async function refreshOAuthGrant(
  grant: StoredOAuthGrant,
  fetcher: typeof fetch = proxyAwareFetch,
  now: () => number = () => Date.now(),
): Promise<StoredOAuthGrant> {
  if (!grant.refreshToken) {
    throw new Error("Stored OAuth grant has no refresh_token; run machinectl login again.");
  }
  const response = await fetcher(grant.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      client_id: grant.clientId,
      grant_type: "refresh_token",
      refresh_token: grant.refreshToken,
      resource: grant.url,
    }),
  });
  const body = (await response.json().catch(() => ({}))) as TokenResponse;
  if (!response.ok || !body.access_token) {
    throw new Error(`OAuth refresh failed (${response.status} ${body.error ?? "unknown"})`);
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 900;
  const updated: StoredOAuthGrant = {
    ...grant,
    accessToken: body.access_token,
    refreshToken: body.refresh_token || grant.refreshToken,
    expiresAt: now() + expiresIn * 1000,
  };
  writeStoredOAuthGrant(updated);
  return updated;
}

export async function resolveOAuthBearer(
  baseUrl: string,
  fetcher: typeof fetch = proxyAwareFetch,
  now: () => number = () => Date.now(),
): Promise<{ readonly token: string; readonly expiresAt: number } | null> {
  const origin = normalizeUrl(baseUrl);
  const stored = readStoredOAuthGrant();
  if (!stored || stored.url !== origin) return null;
  if (now() + REFRESH_BUFFER_MS < stored.expiresAt) {
    return { token: stored.accessToken, expiresAt: stored.expiresAt };
  }
  const refreshed = await refreshOAuthGrant(stored, fetcher, now);
  return { token: refreshed.accessToken, expiresAt: refreshed.expiresAt };
}
