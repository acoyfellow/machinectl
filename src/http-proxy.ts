import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import tls from "node:tls";

export function configuredHttpsProxy(): string | null {
  const value = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? "";
  return value.trim() || null;
}

class ConnectHttpsAgent extends https.Agent {
  private readonly proxyUrl: URL;

  constructor(proxyUrl: string) {
    super({ keepAlive: false });
    this.proxyUrl = new URL(proxyUrl);
  }

  override createConnection(
    options: https.RequestOptions & { host?: string; hostname?: string; port?: number | string; servername?: string },
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null {
    const targetHost = options.hostname ?? options.host ?? "localhost";
    const targetPort = Number(options.port ?? 443);
    const proxyPort = Number(this.proxyUrl.port || (this.proxyUrl.protocol === "https:" ? 443 : 80));
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (this.proxyUrl.username || this.proxyUrl.password) {
      const credentials = Buffer.from(
        `${decodeURIComponent(this.proxyUrl.username)}:${decodeURIComponent(this.proxyUrl.password)}`,
      ).toString("base64");
      headers["Proxy-Authorization"] = `Basic ${credentials}`;
    }

    const req = http.request({
      host: this.proxyUrl.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
    });

    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        callback?.(new Error(`HTTPS proxy CONNECT failed with HTTP ${res.statusCode ?? 0}`), socket);
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: options.servername ?? targetHost,
      });
      callback?.(null, tlsSocket);
    });

    req.once("error", (err) => {
      callback?.(err, undefined as unknown as Duplex);
    });

    req.end();
    return null;
  }
}

export function createProxyAgent(): https.Agent | undefined {
  const proxy = configuredHttpsProxy();
  if (!proxy) return undefined;
  return new ConnectHttpsAgent(proxy);
}

export async function proxyAwareFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const proxy = configuredHttpsProxy();
  const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (!proxy || !urlString.startsWith("https://")) {
    return fetch(input, init);
  }

  const parsed = new URL(urlString);
  const agent = new ConnectHttpsAgent(proxy);
  const method = init?.method ?? "GET";
  const headers: Record<string, string> = {};
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
  }

  let bodyBuffer: Buffer | undefined;
  if (typeof init?.body === "string") {
    bodyBuffer = Buffer.from(init.body, "utf8");
  } else if (init?.body instanceof URLSearchParams) {
    bodyBuffer = Buffer.from(init.body.toString(), "utf8");
  } else if (init?.body instanceof Uint8Array) {
    bodyBuffer = Buffer.from(init.body);
  }
  if (bodyBuffer && !headers["content-length"]) {
    headers["content-length"] = String(bodyBuffer.byteLength);
  }

  return new Promise<Response>((resolve, reject) => {
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        agent,
        timeout: 15_000,
      } satisfies https.RequestOptions,
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(key, item);
            } else if (typeof value === "string") {
              responseHeaders.set(key, value);
            }
          }
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 500,
              headers: responseHeaders,
            }),
          );
        });
      },
    );
    req.once("timeout", () => {
      req.destroy(new Error("HTTPS proxy request timed out"));
    });
    req.once("error", reject);
    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}
