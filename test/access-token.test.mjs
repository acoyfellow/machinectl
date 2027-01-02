import assert from "node:assert/strict";
import test from "node:test";

const { ACCESS_TOKEN_TTL_MS, resolveAccessToken } = await import("../dist/access-token.js");

const emptyCache = { token: null, cachedAt: 0 };

test("an unavailable token is not cached and a later read recovers", () => {
  const reads = [null, "fresh-token"];
  let calls = 0;
  const readToken = () => {
    calls += 1;
    return reads.shift() ?? null;
  };

  const unavailable = resolveAccessToken({ explicit: null, cache: emptyCache, now: 1_000, readToken });
  const recovered = resolveAccessToken({ explicit: null, cache: unavailable.cache, now: 1_001, readToken });

  assert.equal(unavailable.token, null);
  assert.equal(unavailable.cache.token, null);
  assert.equal(recovered.token, "fresh-token");
  assert.equal(calls, 2);
});

test("a non-empty token is cached within its TTL", () => {
  let calls = 0;
  const readToken = () => {
    calls += 1;
    return "cached-token";
  };

  const first = resolveAccessToken({ explicit: null, cache: emptyCache, now: 1_000, readToken });
  const cached = resolveAccessToken({
    explicit: null,
    cache: first.cache,
    now: 1_000 + ACCESS_TOKEN_TTL_MS - 1,
    readToken,
  });

  assert.equal(cached.token, "cached-token");
  assert.equal(calls, 1);
});

test("a cached token is refreshed after its TTL expires", () => {
  const reads = ["first-token", "refreshed-token"];
  let calls = 0;
  const readToken = () => {
    calls += 1;
    return reads.shift() ?? null;
  };

  const first = resolveAccessToken({ explicit: null, cache: emptyCache, now: 1_000, readToken });
  const refreshed = resolveAccessToken({
    explicit: null,
    cache: first.cache,
    now: 1_000 + ACCESS_TOKEN_TTL_MS,
    readToken,
  });

  assert.equal(refreshed.token, "refreshed-token");
  assert.equal(calls, 2);
});

test("an explicit access token takes precedence over cached and read tokens", () => {
  let calls = 0;
  const resolution = resolveAccessToken({
    explicit: "explicit-token",
    cache: { token: "cached-token", cachedAt: 1_000 },
    now: 2_000,
    readToken: () => {
      calls += 1;
      return "read-token";
    },
  });

  assert.equal(resolution.token, "explicit-token");
  assert.equal(calls, 0);
});
