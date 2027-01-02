export const ACCESS_TOKEN_TTL_MS = 60_000;

export type AccessTokenCache = {
  token: string | null;
  cachedAt: number;
};

type ResolveAccessTokenOptions = {
  explicit: string | null;
  cache: AccessTokenCache;
  now: number;
  readToken: () => string | null;
};

export type AccessTokenResolution = {
  token: string | null;
  cache: AccessTokenCache;
};

export function resolveAccessToken({ explicit, cache, now, readToken }: ResolveAccessTokenOptions): AccessTokenResolution {
  if (explicit) return { token: explicit, cache };
  if (cache.token && now - cache.cachedAt < ACCESS_TOKEN_TTL_MS) {
    return { token: cache.token, cache };
  }
  const token = readToken();
  return {
    token,
    cache: token ? { token, cachedAt: now } : { token: null, cachedAt: 0 },
  };
}
