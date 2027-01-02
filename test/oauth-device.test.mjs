import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverOAuthMetadata,
  pollDeviceToken,
  readStoredOAuthGrant,
  registerDeviceClient,
  resolveOAuthBearer,
  startDeviceAuthorization,
  writeStoredOAuthGrant,
} from "../dist/oauth-device.js";

describe("Managed OAuth device flow", () => {
  it("discovers metadata, registers client, starts device flow, and polls through pending/slow_down", async () => {
    const calls = [];
    let tokenCalls = 0;
    const mockFetch = async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer: "https://org.cloudflareaccess.com",
          device_authorization_endpoint: "https://org.cloudflareaccess.com/device",
          token_endpoint: "https://org.cloudflareaccess.com/token",
          registration_endpoint: "https://org.cloudflareaccess.com/register",
        });
      }
      if (url.endsWith("/register")) {
        const body = JSON.parse(String(init.body));
        assert.equal(body.token_endpoint_auth_method, "none");
        return Response.json({ client_id: "cid-123" });
      }
      if (url.endsWith("/device")) {
        return Response.json({
          device_code: "dev-code-1",
          user_code: "ABC-DEF",
          verification_uri: "https://org.cloudflareaccess.com/verify",
          verification_uri_complete: "https://org.cloudflareaccess.com/verify?user_code=ABC-DEF",
          expires_in: 600,
          interval: 2,
        });
      }
      if (url.endsWith("/token")) {
        tokenCalls += 1;
        if (tokenCalls === 1) return Response.json({ error: "authorization_pending" }, { status: 400 });
        if (tokenCalls === 2) return Response.json({ error: "slow_down" }, { status: 400 });
        return Response.json({
          access_token: "oauth:test-access-1",
          refresh_token: "oauth:test-refresh-1",
          expires_in: 900,
        });
      }
      throw new Error(`unexpected url ${url}`);
    };

    const meta = await discoverOAuthMetadata("https://machinectl.example.com", mockFetch);
    const clientId = await registerDeviceClient(meta.registration_endpoint, "imac", mockFetch);
    const device = await startDeviceAuthorization(meta.device_authorization_endpoint, clientId, "https://machinectl.example.com", mockFetch);
    assert.equal(device.user_code, "ABC-DEF");

    const slept = [];
    const grant = await pollDeviceToken({
      tokenEndpoint: meta.token_endpoint,
      clientId,
      deviceCode: device.device_code,
      resourceUrl: "https://machinectl.example.com",
      intervalSeconds: 2,
      expiresInSeconds: 600,
      fetcher: mockFetch,
      sleep: async (ms) => { slept.push(ms); },
      now: () => 1_000_000,
    });
    assert.equal(grant.accessToken, "oauth:test-access-1");
    assert.equal(grant.refreshToken, "oauth:test-refresh-1");
    assert.deepEqual(slept, [2000, 2000, 7000]);
  });

  it("silently refreshes expiring stored grants and writes updated grant atomically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-oauth-test-"));
    const prev = process.env.MACHINECTL_CONFIG_DIR;
    process.env.MACHINECTL_CONFIG_DIR = dir;
    try {
      writeStoredOAuthGrant({
        url: "https://machinectl.example.com",
        clientId: "cid-1",
        tokenEndpoint: "https://org.cloudflareaccess.com/token",
        accessToken: "oauth:stale",
        refreshToken: "oauth:ref-1",
        expiresAt: 1_050_000,
      });

      const mockFetch = async () =>
        Response.json({
          access_token: "oauth:fresh",
          refresh_token: "oauth:ref-2",
          expires_in: 900,
        });

      const resolved = await resolveOAuthBearer("https://machinectl.example.com", mockFetch, () => 1_000_000);
      assert.equal(resolved.token, "oauth:fresh");
      const saved = readStoredOAuthGrant();
      assert.equal(saved.accessToken, "oauth:fresh");
      assert.equal(saved.refreshToken, "oauth:ref-2");
    } finally {
      if (prev === undefined) delete process.env.MACHINECTL_CONFIG_DIR;
      else process.env.MACHINECTL_CONFIG_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries transient fetch errors and 5xx/429 responses during device polling", async () => {
    let attempts = 0;
    const mockFetch = async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("fetch failed");
      if (attempts === 2) return new Response("bad gateway", { status: 502 });
      if (attempts === 3) return new Response("rate limited", { status: 429 });
      return Response.json({
        access_token: "oauth:recovered",
        refresh_token: "oauth:ref-recovered",
        expires_in: 600,
      });
    };

    const grant = await pollDeviceToken({
      tokenEndpoint: "https://org.cloudflareaccess.com/token",
      clientId: "cid-retry",
      deviceCode: "dev-retry",
      resourceUrl: "https://machinectl.example.com",
      intervalSeconds: 2,
      expiresInSeconds: 60,
      fetcher: mockFetch,
      sleep: async () => {},
      now: () => 1_000_000,
    });
    assert.equal(attempts, 4);
    assert.equal(grant.accessToken, "oauth:recovered");
  });

  it("fails immediately on terminal OAuth errors and times out when transient errors exceed deadline", async () => {
    let terminalAttempts = 0;
    await assert.rejects(
      () =>
        pollDeviceToken({
          tokenEndpoint: "https://org.cloudflareaccess.com/token",
          clientId: "cid-deny",
          deviceCode: "dev-deny",
          resourceUrl: "https://machinectl.example.com",
          intervalSeconds: 2,
          expiresInSeconds: 60,
          fetcher: async () => {
            terminalAttempts += 1;
            return Response.json({ error: "access_denied" }, { status: 400 });
          },
          sleep: async () => {},
          now: () => 1_000_000,
        }),
      /access_denied/,
    );
    assert.equal(terminalAttempts, 1);

    let clock = 1_000_000;
    await assert.rejects(
      () =>
        pollDeviceToken({
          tokenEndpoint: "https://org.cloudflareaccess.com/token",
          clientId: "cid-timeout",
          deviceCode: "dev-timeout",
          resourceUrl: "https://machinectl.example.com",
          intervalSeconds: 5,
          expiresInSeconds: 10,
          fetcher: async () => {
            throw new TypeError("fetch failed");
          },
          sleep: async (ms) => { clock += ms; },
          now: () => clock,
        }),
      /timed out/,
    );
  });
});
