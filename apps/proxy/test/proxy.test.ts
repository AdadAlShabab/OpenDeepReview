/// <reference types="@cloudflare/vitest-plugin/types" />
import { describe, it, expect, afterEach, vi } from "vitest";
import { env, exports } from "cloudflare:workers";
import {
  ALLOWED_LLM_HOSTS,
  MAX_BODY_BYTES,
  handleProxyRequest,
  sanitizeLogPayload,
  validateTargetUrl,
} from "../src/index.ts";

type MockFetchHandler = (
  url: URL,
  init: RequestInit | undefined
) => Response | Promise<Response>;

function mockUpstreamFetch(handler: MockFetchHandler) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);

    if (init?.signal?.aborted) {
      throw init.signal.reason ?? new Error("Aborted");
    }

    // Simulate real HTTP transport draining the request body stream and respecting abort signals.
    if (init?.body instanceof ReadableStream) {
      const reader = init.body.getReader();
      try {
        while (true) {
          if (init.signal?.aborted) {
            throw init.signal.reason ?? new Error("Aborted");
          }
          const { done } = await reader.read();
          if (done) break;
        }
      } finally {
        reader.releaseLock();
      }
    }

    return handler(url, init);
  });
}

describe("validateTargetUrl", () => {
  it("accepts all allowed LLM HTTPS hosts", () => {
    for (const host of ALLOWED_LLM_HOSTS) {
      const res = validateTargetUrl(`https://${host}/v1/chat/completions`);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.url.hostname).toBe(host);
      }
    }
  });

  it("rejects non-HTTPS, IP literals, disallowed hosts, ports, userinfo, and traversal", () => {
    const blocked: Array<[string, number]> = [
      ["http://generativelanguage.googleapis.com/v1beta/interactions", 403],
      ["https://169.254.169.254/latest/meta-data", 403],
      ["https://127.0.0.1/v1", 403],
      ["https://10.0.0.1/v1", 403],
      ["https://[::1]/v1", 403],
      ["https://evil.example/v1/chat/completions", 403],
      ["https://api.groq.com:8443/openai/v1", 403],
      ["https://api.groq.com:443/openai/v1", 403],
      ["https://user:pass@api.groq.com/openai/v1", 403],
      ["https://generativelanguage.googleapis.com/v1beta/../secret", 400],
      ["https://generativelanguage.googleapis.com/v1beta/%2e%2e/secret", 400],
      ["https://generativelanguage.googleapis.com/v1beta/%252e%252e/secret", 400],
      ["https://generativelanguage.googleapis.com/v1beta\\secret", 400],
      ["", 400],
    ];

    for (const [url, expectedStatus] of blocked) {
      const res = validateTargetUrl(url);
      expect(res.ok, `Expected rejection for ${url}`).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(expectedStatus);
      }
    }
  });
});

describe("sanitizeLogPayload", () => {
  it("extracts only targetHost and omits query string secrets", () => {
    const payload = sanitizeLogPayload({
      route: "/v1/proxy/llm/v1beta/interactions",
      targetUrl:
        "https://generativelanguage.googleapis.com/v1beta/interactions?key=AIzaSecret123&token=xyz",
      status: 200,
      durationMs: 42.7,
      bytesOut: 1024,
    });

    expect(payload).toEqual({
      event: "proxy_request",
      route: "/v1/proxy/llm/v1beta/interactions",
      targetHost: "generativelanguage.googleapis.com",
      status: 200,
      durationMs: 43,
      bytesOut: 1024,
    });
    expect(JSON.stringify(payload)).not.toContain("AIzaSecret123");
    expect(JSON.stringify(payload)).not.toContain("xyz");
  });
});

describe("Cloudflare Worker Proxy Integration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serves GET /v1/proxy/health with allowed hosts and scholar providers", async () => {
    const res = await exports.default.fetch("https://proxy.example/v1/proxy/health", {
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      ok: boolean;
      allowedLlmHosts: string[];
      scholarProviders: string[];
    };
    expect(data.ok).toBe(true);
    expect(data.allowedLlmHosts).toEqual([...ALLOWED_LLM_HOSTS]);
    expect(data.scholarProviders).toEqual(["openalex", "crossref", "s2", "arxiv"]);
  });

  it("rejects SSRF targets on POST /v1/proxy/llm", async () => {
    const fetchSpy = mockUpstreamFetch(() => new Response("should-not-call", { status: 200 }));
    const ssrfTargets = [
      "http://generativelanguage.googleapis.com/v1beta/interactions",
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.1/v1",
      "https://10.0.0.1/v1",
      "https://[::1]/v1",
      "https://evil.example/v1",
      "https://api.groq.com:8443/openai/v1",
      "https://user:secret@api.groq.com/openai/v1",
    ];

    for (const target of ssrfTargets) {
      const res = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.2",
          "X-Target-URL": target,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(res.status, `SSRF target ${target} should be rejected`).toBe(403);
    }

    const traversalTargets = [
      "https://proxy.example/v1/proxy/llm/v1beta/..%2fsecret",
      "https://proxy.example/v1/proxy/llm/v1beta/%252e%252e/secret",
    ];
    for (const url of traversalTargets) {
      const traversalRes = await exports.default.fetch(url, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.2",
          "X-Target-URL": "https://generativelanguage.googleapis.com",
        },
        body: "{}",
      });
      expect(traversalRes.status).toBe(400);
    }

    const headerTraversalRes = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "198.51.100.2",
        "X-Target-URL": "https://generativelanguage.googleapis.com/v1beta/../secret",
      },
      body: "{}",
    });
    expect(headerTraversalRes.status).toBe(400);

    const escapedPrefixRes = await exports.default.fetch(
      "https://proxy.example/v1/proxy/llm/../../etc/passwd",
      {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.2",
          "X-Target-URL": "https://generativelanguage.googleapis.com",
        },
        body: "{}",
      }
    );
    expect(escapedPrefixRes.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects 3xx redirects from upstream LLM and scholar endpoints", async () => {
    const fetchSpy = mockUpstreamFetch((url, init) => {
      expect(init?.redirect).toBe("manual");
      if (url.hostname === "api.groq.com") {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://169.254.169.254/latest" },
        });
      }
      return new Response(null, {
        status: 301,
        headers: { Location: "https://evil.example/" },
      });
    });

    const llmRes = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "198.51.100.3",
        "X-Target-URL": "https://api.groq.com/openai/v1/chat/completions",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(llmRes.status).toBe(502);

    const scholarRes = await exports.default.fetch(
      "https://proxy.example/v1/proxy/scholar/openalex/works",
      {
        headers: { "cf-connecting-ip": "198.51.100.3" },
      }
    );
    expect(scholarRes.status).toBe(502);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("enforces request header allowlist (forwards auth/keys, drops cookies/custom secrets)", async () => {
    let seenHeaders: Record<string, string> = {};

    mockUpstreamFetch((_url, init) => {
      const normalized: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        normalized[k.toLowerCase()] = v;
      });
      seenHeaders = normalized;
      return new Response(JSON.stringify({ id: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const res = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "198.51.100.4",
        "X-Target-URL": "https://openrouter.ai/api/v1/chat/completions",
        Authorization: "Bearer sk-or-test-123",
        "X-API-Key": "api-key-456",
        "X-Goog-API-Key": "goog-key-789",
        "Content-Type": "application/json",
        Accept: "application/json",
        "HTTP-Referer": "https://opendeepreview.pages.dev",
        "X-Title": "OpenDeepReview",
        Cookie: "session=secret-cookie",
        "X-Custom-Secret": "leak-me-not",
      },
      body: JSON.stringify({ model: "test" }),
    });

    expect(res.status).toBe(200);
    expect(seenHeaders["authorization"]).toBe("Bearer sk-or-test-123");
    expect(seenHeaders["x-api-key"]).toBe("api-key-456");
    expect(seenHeaders["x-goog-api-key"]).toBe("goog-key-789");
    expect(seenHeaders["content-type"]).toBe("application/json");
    expect(seenHeaders["accept"]).toBe("application/json");
    expect(seenHeaders["http-referer"]).toBe("https://opendeepreview.pages.dev");
    expect(seenHeaders["x-title"]).toBe("OpenDeepReview");
    expect(seenHeaders["cookie"]).toBeUndefined();
    expect(seenHeaders["x-custom-secret"]).toBeUndefined();
    expect(seenHeaders["x-target-url"]).toBeUndefined();
  });

  it("enforces CORS allowlist and preflight headers", async () => {
    // Disallowed evil origin -> 403
    const evilReq = await exports.default.fetch("https://proxy.example/v1/proxy/health", {
      headers: {
        Origin: "https://evil.example",
        "cf-connecting-ip": "198.51.100.5",
      },
    });
    expect(evilReq.status).toBe(403);

    const evilPreflight = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "POST",
        "cf-connecting-ip": "198.51.100.5",
      },
    });
    expect(evilPreflight.status).toBe(403);

    // Allowed localhost preflight when ALLOW_LOCALHOST_CORS=true -> 204
    const localPreflight = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "POST",
        "cf-connecting-ip": "198.51.100.5",
      },
    });
    expect(localPreflight.status).toBe(204);
    expect(localPreflight.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
    const allowHeaders = localPreflight.headers.get("Access-Control-Allow-Headers") ?? "";
    expect(allowHeaders).toContain("X-Target-URL");
    expect(allowHeaders).toContain("X-Goog-API-Key");
    expect(allowHeaders).toContain("Authorization");

    // Disabled localhost CORS and explicit ALLOWED_ORIGINS
    const strictEnv = {
      ...env,
      ALLOW_LOCALHOST_CORS: "false",
      ALLOWED_ORIGINS: "https://opendeepreview.pages.dev",
    };

    const blockedLocalRes = await handleProxyRequest(
      new Request("https://proxy.example/v1/proxy/health", {
        headers: { Origin: "http://localhost:5173", "cf-connecting-ip": "198.51.100.5" },
      }),
      strictEnv
    );
    expect(blockedLocalRes.status).toBe(403);

    const allowedProdRes = await handleProxyRequest(
      new Request("https://proxy.example/v1/proxy/health", {
        headers: {
          Origin: "https://opendeepreview.pages.dev",
          "cf-connecting-ip": "198.51.100.5",
        },
      }),
      strictEnv
    );
    expect(allowedProdRes.status).toBe(200);
    expect(allowedProdRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://opendeepreview.pages.dev"
    );
  });

  it("enforces 4 MB body size cap via Content-Length and streamed byte counting", async () => {
    const oversizeBytes = MAX_BODY_BYTES + 1;
    const clRes = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "198.51.100.6",
        "X-Target-URL": "https://api.groq.com/openai/v1/chat/completions",
        "Content-Length": String(oversizeBytes),
        "Content-Type": "application/json",
      },
      body: "a",
    });
    expect(clRes.status).toBe(413);

    // Streamed >4MB body without Content-Length header
    const chunkSize = 1024 * 1024;
    const totalChunks = 5; // 5 MB > 4 MB
    let emitted = 0;
    const streamBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted < totalChunks) {
          controller.enqueue(new Uint8Array(chunkSize));
          emitted += 1;
        } else {
          controller.close();
        }
      },
    });

    mockUpstreamFetch(() => new Response("should-not-succeed", { status: 200 }));

    const streamRes = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "198.51.100.6",
        "X-Target-URL": "https://api.groq.com/openai/v1/chat/completions",
        "Content-Type": "application/octet-stream",
      },
      body: streamBody,
    });
    expect(streamRes.status).toBe(413);
  });

  it("streams SSE responses and forwards wildcard /v1/proxy/llm/v1beta/interactions cleanly", async () => {
    const ssePayload = 'data: {"delta":"hello"}\n\ndata: [DONE]\n\n';
    let forwardedUrl = "";

    mockUpstreamFetch((url) => {
      forwardedUrl = url.toString();
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(ssePayload));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      });
    });

    const res = await exports.default.fetch(
      "https://proxy.example/v1/proxy/llm/v1beta/interactions?alt=sse",
      {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.7",
          Origin: "http://localhost:5173",
          "X-Target-URL": "https://generativelanguage.googleapis.com",
          "X-Goog-API-Key": "AIza-fake-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "gemini-4-carbon", input: "hi" }),
      }
    );

    expect(res.status).toBe(200);
    expect(forwardedUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse"
    );
    expect(res.headers.get("Content-Type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
    const text = await res.text();
    expect(text).toBe(ssePayload);
  });

  it("routes scholar providers, injects CrossRef mailto, and enforces GET + header rules", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};

    mockUpstreamFetch((url, init) => {
      seenUrl = url.toString();
      const normalized: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        normalized[k.toLowerCase()] = v;
      });
      seenHeaders = normalized;
      return new Response(JSON.stringify({ status: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const crossrefRes = await handleProxyRequest(
      new Request("https://proxy.example/v1/proxy/scholar/crossref/works?query=attention", {
        headers: { "cf-connecting-ip": "198.51.100.8", Accept: "application/json" },
      }),
      { ...env, CROSSREF_MAILTO: "ops@opendeepreview.org" }
    );
    expect(crossrefRes.status).toBe(200);
    expect(seenUrl).toBe(
      "https://api.crossref.org/works?query=attention&mailto=ops%40opendeepreview.org"
    );

    // Preserves caller-provided mailto without duplicating
    const crossrefExplicitMailto = await handleProxyRequest(
      new Request(
        "https://proxy.example/v1/proxy/scholar/crossref/works?query=attention&mailto=user@edu.org",
        { headers: { "cf-connecting-ip": "198.51.100.8" } }
      ),
      { ...env, CROSSREF_MAILTO: "ops@opendeepreview.org" }
    );
    expect(crossrefExplicitMailto.status).toBe(200);
    expect(seenUrl).toBe(
      "https://api.crossref.org/works?query=attention&mailto=user%40edu.org"
    );

    // OpenAlex & arXiv routing
    const openalexRes = await exports.default.fetch(
      "https://proxy.example/v1/proxy/scholar/openalex/works?search=llm",
      { headers: { "cf-connecting-ip": "198.51.100.8" } }
    );
    expect(openalexRes.status).toBe(200);
    expect(seenUrl).toBe("https://api.openalex.org/works?search=llm");

    const arxivRes = await exports.default.fetch(
      "https://proxy.example/v1/proxy/scholar/arxiv/api/query?search_query=all:transformer",
      { headers: { "cf-connecting-ip": "198.51.100.8" } }
    );
    expect(arxivRes.status).toBe(200);
    expect(seenUrl).toBe("https://export.arxiv.org/api/query?search_query=all%3Atransformer");

    const s2Res = await exports.default.fetch(
      "https://proxy.example/v1/proxy/scholar/s2/graph/v1/paper/search?query=rlm",
      {
        headers: {
          "cf-connecting-ip": "198.51.100.8",
          Accept: "application/json",
          "X-API-Key": "s2-secret-key",
          Authorization: "Bearer should-be-dropped",
        },
      }
    );
    expect(s2Res.status).toBe(200);
    expect(seenUrl).toBe(
      "https://api.semanticscholar.org/graph/v1/paper/search?query=rlm"
    );
    expect(seenHeaders["x-api-key"]).toBe("s2-secret-key");
    expect(seenHeaders["authorization"]).toBeUndefined();

    // Unknown provider -> 400
    const badProvider = await exports.default.fetch(
      "https://proxy.example/v1/proxy/scholar/unknown/works",
      { headers: { "cf-connecting-ip": "198.51.100.8" } }
    );
    expect(badProvider.status).toBe(400);

    // Non-GET -> 405
    const postScholar = await exports.default.fetch(
      "https://proxy.example/v1/proxy/scholar/openalex/works",
      {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.8" },
      }
    );
    expect(postScholar.status).toBe(405);

    // Traversal -> 400
    const scholarTraversal = await exports.default.fetch(
      "https://proxy.example/v1/proxy/scholar/arxiv/..%2fsecret",
      { headers: { "cf-connecting-ip": "198.51.100.8" } }
    );
    expect(scholarTraversal.status).toBe(400);
  });

  it("enforces per-IP soft rate limit via cf-connecting-ip and returns 429 with Retry-After", async () => {
    const limitedEnv = { ...env, PROXY_RATE_LIMIT_RPM: "3" };
    const ip = "203.0.113.42";

    for (let i = 0; i < 3; i += 1) {
      const okRes = await handleProxyRequest(
        new Request("https://proxy.example/v1/proxy/health", {
          headers: { "cf-connecting-ip": ip },
        }),
        limitedEnv
      );
      expect(okRes.status).toBe(200);
    }

    const blockedRes = await handleProxyRequest(
      new Request("https://proxy.example/v1/proxy/health", {
        headers: { "cf-connecting-ip": ip },
      }),
      limitedEnv
    );
    expect(blockedRes.status).toBe(429);
    const retryAfter = Number(blockedRes.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);

    // Different IP is unaffected
    const otherIpRes = await handleProxyRequest(
      new Request("https://proxy.example/v1/proxy/health", {
        headers: { "cf-connecting-ip": "203.0.113.99" },
      }),
      limitedEnv
    );
    expect(otherIpRes.status).toBe(200);

    // "0" disables rate limiting
    const disabledEnv = { ...env, PROXY_RATE_LIMIT_RPM: "0" };
    for (let i = 0; i < 5; i += 1) {
      const unlimitedRes = await handleProxyRequest(
        new Request("https://proxy.example/v1/proxy/health", {
          headers: { "cf-connecting-ip": ip },
        }),
        disabledEnv
      );
      expect(unlimitedRes.status).toBe(200);
    }
  });

  it("logs zero secrets in structured console.log output", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockUpstreamFetch(
      () =>
        new Response(JSON.stringify({ output: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Content-Length": "15" },
        })
    );

    const res = await exports.default.fetch(
      "https://proxy.example/v1/proxy/llm/v1beta/interactions?key=AIzaQuerySecretToken",
      {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.9",
          "X-Target-URL": "https://generativelanguage.googleapis.com",
          Authorization: "Bearer sk-top-secret-bearer",
          "X-API-Key": "secret-x-api-key",
          "X-Goog-API-Key": "AIzaHeaderSecretKey",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: "BODY_SECRET_PAYLOAD" }),
      }
    );
    expect(res.status).toBe(200);

    expect(logSpy).toHaveBeenCalled();
    const allLogs = logSpy.mock.calls.map((args) => String(args[0])).join("\n");
    const parsed = JSON.parse(String(logSpy.mock.calls[logSpy.mock.calls.length - 1]?.[0]));
    expect(parsed).toMatchObject({
      event: "proxy_request",
      route: "/v1/proxy/llm/v1beta/interactions",
      targetHost: "generativelanguage.googleapis.com",
      status: 200,
      bytesOut: 15,
    });
    expect(allLogs).not.toContain("AIzaQuerySecretToken");
    expect(allLogs).not.toContain("sk-top-secret-bearer");
    expect(allLogs).not.toContain("secret-x-api-key");
    expect(allLogs).not.toContain("AIzaHeaderSecretKey");
    expect(allLogs).not.toContain("BODY_SECRET_PAYLOAD");
  });
});
