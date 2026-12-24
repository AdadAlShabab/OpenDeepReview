/// <reference types="@cloudflare/vitest-plugin/types" />
import { describe, it, expect, afterEach, vi } from "vitest";
import { exports } from "cloudflare:workers";
import {
  MAX_BODY_BYTES,
  sanitizeLogPayload,
  validateTargetUrl,
} from "../src/index.ts";

function mockUpstreamFetch(
  handler: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>
) {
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

describe("Gate 2 Proxy SSRF & Secret-Scrubbing Boundary Probes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks IPv4-mapped IPv6, decimal/octal/hex IP literals, userinfo @ bypasses, and port overrides", async () => {
    const fetchSpy = mockUpstreamFetch(() => new Response("unexpected", { status: 200 }));

    const bypassTargets = [
      // IPv4-mapped IPv6
      "https://[::ffff:127.0.0.1]/v1/chat/completions",
      "https://[::ffff:7f00:1]/v1/chat/completions",
      "https://[0:0:0:0:0:ffff:127.0.0.1]/v1/chat/completions",
      "https://[::ffff:169.254.169.254]/latest/meta-data",
      // Decimal / octal / hex / shorthand IP literals
      "http://2130706433/v1",
      "https://2130706433/v1",
      "https://0x7f000001/v1",
      "https://0177.0.0.1/v1",
      "https://017700000001/v1",
      "https://127.1/v1",
      // Userinfo @ bypasses
      "https://api.groq.com@127.0.0.1/openai/v1",
      "https://127.0.0.1@api.groq.com/openai/v1",
      "https://api.groq.com:443@127.0.0.1/openai/v1",
      "https://api.groq.com\\@127.0.0.1/openai/v1",
      // Port overrides
      "https://api.groq.com:8443/openai/v1",
      "https://api.groq.com:443/openai/v1",
      "https://api.groq.com:80/openai/v1",
      "https://api.groq.com:/openai/v1",
    ];

    for (const target of bypassTargets) {
      const unitCheck = validateTargetUrl(target);
      expect(unitCheck.ok, `validateTargetUrl must reject ${target}`).toBe(false);
      if (!unitCheck.ok) {
        expect(unitCheck.status).toBe(403);
      }

      const res = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.21",
          "X-Target-URL": target,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(res.status, `Worker must reject ${target} with 403`).toBe(403);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks encoded .. path traversal across X-Target-URL, LLM wildcard path, and Scholar routes", async () => {
    const fetchSpy = mockUpstreamFetch(() => new Response("unexpected", { status: 200 }));

    const traversalHeaderTargets = [
      "https://generativelanguage.googleapis.com/v1beta/%2e%2e/secret",
      "https://generativelanguage.googleapis.com/v1beta/%2E%2E/secret",
      "https://generativelanguage.googleapis.com/v1beta/%252e%252e/secret",
      "https://generativelanguage.googleapis.com/v1beta/..%2fsecret",
      "https://generativelanguage.googleapis.com/v1beta/%2e%2e%5csecret",
    ];

    for (const target of traversalHeaderTargets) {
      const res = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.22",
          "X-Target-URL": target,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(res.status, `Traversal in X-Target-URL ${target}`).toBe(400);
    }

    const traversalRequestUrls = [
      "https://proxy.example/v1/proxy/llm/v1beta/%252e%252e/secret",
      "https://proxy.example/v1/proxy/llm/v1beta/..%2fsecret",
      "https://proxy.example/v1/proxy/llm/v1beta/%2e%2e%5csecret",
    ];

    for (const reqUrl of traversalRequestUrls) {
      const res = await exports.default.fetch(reqUrl, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.22",
          "X-Target-URL": "https://generativelanguage.googleapis.com",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(res.status, `Traversal in LLM request URL ${reqUrl}`).toBe(400);
    }

    // %2e%2e escaping /v1/proxy/llm prefix is normalized by Request to /v1/proxy/secret -> 404 (cannot escape X-Target-URL base path)
    const escapedLlmPrefix = await exports.default.fetch(
      "https://proxy.example/v1/proxy/llm/%2e%2e/secret",
      {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.22",
          "X-Target-URL": "https://generativelanguage.googleapis.com/v1beta",
          "Content-Type": "application/json",
        },
        body: "{}",
      }
    );
    expect(escapedLlmPrefix.status).toBe(404);

    const scholarTraversalUrls = [
      "https://proxy.example/v1/proxy/scholar/crossref/%2e%2e/works",
      "https://proxy.example/v1/proxy/scholar/openalex/%252e%252e/works",
      "https://proxy.example/v1/proxy/scholar/s2/%2e%2e%5csecret",
    ];

    for (const reqUrl of scholarTraversalUrls) {
      const res = await exports.default.fetch(reqUrl, {
        headers: { "cf-connecting-ip": "198.51.100.22" },
      });
      expect(res.status, `Traversal in scholar URL ${reqUrl}`).toBe(400);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects all 3xx upstream redirect statuses (301, 302, 303, 307, 308)", async () => {
    const redirectStatuses = [301, 302, 303, 307, 308] as const;

    for (const status of redirectStatuses) {
      mockUpstreamFetch((_url, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status,
          headers: { Location: "https://169.254.169.254/latest/meta-data" },
        });
      });

      const llmRes = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.23",
          "X-Target-URL": "https://api.groq.com/openai/v1/chat/completions",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(llmRes.status, `LLM upstream ${status} must return 502`).toBe(502);

      const scholarRes = await exports.default.fetch(
        "https://proxy.example/v1/proxy/scholar/crossref/works?query=test",
        { headers: { "cf-connecting-ip": "198.51.100.23" } }
      );
      expect(scholarRes.status, `Scholar upstream ${status} must return 502`).toBe(502);

      vi.restoreAllMocks();
    }
  });

  it("strips Cookie, X-Forwarded-For, X-Real-IP, Forwarded from upstream requests and Set-Cookie from responses", async () => {
    let forwardedHeaders: Record<string, string> = {};

    mockUpstreamFetch((_url, init) => {
      const normalized: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        normalized[k.toLowerCase()] = v;
      });
      forwardedHeaders = normalized;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Set-Cookie": "upstream_session=secret_cookie; HttpOnly",
        },
      });
    });

    const llmRes = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "198.51.100.24",
        "X-Target-URL": "https://api.mistral.ai/v1/chat/completions",
        Authorization: "Bearer mistral-secret",
        "Content-Type": "application/json",
        Cookie: "browser_session=do-not-forward",
        "X-Forwarded-For": "10.0.0.99",
        "X-Real-IP": "10.0.0.99",
        Forwarded: "for=10.0.0.99",
      },
      body: "{}",
    });

    expect(llmRes.status).toBe(200);
    expect(forwardedHeaders["authorization"]).toBe("Bearer mistral-secret");
    expect(forwardedHeaders["cookie"]).toBeUndefined();
    expect(forwardedHeaders["x-forwarded-for"]).toBeUndefined();
    expect(forwardedHeaders["x-real-ip"]).toBeUndefined();
    expect(forwardedHeaders["forwarded"]).toBeUndefined();
    expect(llmRes.headers.get("set-cookie")).toBeNull();

    // Scholar route must also drop Cookie and X-Forwarded-For
    const scholarRes = await exports.default.fetch(
      "https://proxy.example/v1/proxy/scholar/openalex/works?search=test",
      {
        headers: {
          "cf-connecting-ip": "198.51.100.24",
          Accept: "application/json",
          Cookie: "browser_session=do-not-forward",
          "X-Forwarded-For": "10.0.0.99",
          "X-API-Key": "only-for-s2",
        },
      }
    );
    expect(scholarRes.status).toBe(200);
    expect(forwardedHeaders["cookie"]).toBeUndefined();
    expect(forwardedHeaders["x-forwarded-for"]).toBeUndefined();
    expect(forwardedHeaders["x-api-key"]).toBeUndefined();
  });

  it("allows exact 4 MB chunked stream without Content-Length and rejects > 4 MB with 413", async () => {
    mockUpstreamFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    // Exact MAX_BODY_BYTES (4 MB) via chunked stream (no Content-Length) -> 200
    const exactChunks = 4;
    const oneMb = 1024 * 1024;
    let sentExact = 0;
    const exactStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sentExact < exactChunks) {
          controller.enqueue(new Uint8Array(oneMb));
          sentExact += 1;
        } else {
          controller.close();
        }
      },
    });

    const exactRes = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "198.51.100.25",
        "X-Target-URL": "https://api.groq.com/openai/v1/chat/completions",
        "Content-Type": "application/octet-stream",
      },
      body: exactStream,
    });
    expect(exactRes.status).toBe(200);

    // MAX_BODY_BYTES + 1 byte via chunked stream without Content-Length -> 413
    const overChunks = [new Uint8Array(MAX_BODY_BYTES), new Uint8Array([0x41])];
    let idx = 0;
    const overStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx < overChunks.length) {
          controller.enqueue(overChunks[idx++]);
        } else {
          controller.close();
        }
      },
    });

    const overRes = await exports.default.fetch("https://proxy.example/v1/proxy/llm", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "198.51.100.25",
        "X-Target-URL": "https://api.groq.com/openai/v1/chat/completions",
        "Content-Type": "application/octet-stream",
      },
      body: overStream,
    });
    expect(overRes.status).toBe(413);
  });

  it("scrubs ?key=SECRET&apiKey=SECRET&token=SECRET from all structured proxy logs", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mockUpstreamFetch(() => new Response("{}", { status: 200 }));

    const scrubbed = sanitizeLogPayload({
      route: "/v1/proxy/llm/v1beta/interactions",
      targetUrl:
        "https://generativelanguage.googleapis.com/v1beta/interactions?key=SECRET_KEY_1&apiKey=SECRET_API_2&token=SECRET_TOK_3",
      status: 200,
      durationMs: 12,
      bytesOut: 2,
    });
    const serializedUnit = JSON.stringify(scrubbed);
    expect(serializedUnit).not.toContain("SECRET_KEY_1");
    expect(serializedUnit).not.toContain("SECRET_API_2");
    expect(serializedUnit).not.toContain("SECRET_TOK_3");

    const res = await exports.default.fetch(
      "https://proxy.example/v1/proxy/llm/v1beta/interactions?key=QS_KEY_SECRET&apiKey=QS_APIKEY_SECRET&token=QS_TOKEN_SECRET",
      {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.26",
          "X-Target-URL":
            "https://generativelanguage.googleapis.com?key=TARGET_KEY_SECRET&apiKey=TARGET_APIKEY_SECRET&token=TARGET_TOKEN_SECRET",
          Authorization: "Bearer HEADER_BEARER_SECRET",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ secretBody: "BODY_SECRET_999" }),
      }
    );
    expect(res.status).toBe(200);

    // Also verify error path (rejected host with secrets in query string) scrubs secrets
    const errRes = await exports.default.fetch(
      "https://proxy.example/v1/proxy/llm?key=ERR_KEY_SECRET&apiKey=ERR_APIKEY_SECRET&token=ERR_TOKEN_SECRET",
      {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.26",
          "X-Target-URL":
            "https://evil.example/leak?key=EVIL_KEY_SECRET&apiKey=EVIL_APIKEY_SECRET&token=EVIL_TOKEN_SECRET",
        },
        body: "{}",
      }
    );
    expect(errRes.status).toBe(403);

    const allLogs = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    for (const secret of [
      "QS_KEY_SECRET",
      "QS_APIKEY_SECRET",
      "QS_TOKEN_SECRET",
      "TARGET_KEY_SECRET",
      "TARGET_APIKEY_SECRET",
      "TARGET_TOKEN_SECRET",
      "HEADER_BEARER_SECRET",
      "BODY_SECRET_999",
      "ERR_KEY_SECRET",
      "ERR_APIKEY_SECRET",
      "ERR_TOKEN_SECRET",
      "EVIL_KEY_SECRET",
      "EVIL_APIKEY_SECRET",
      "EVIL_TOKEN_SECRET",
    ]) {
      expect(allLogs).not.toContain(secret);
    }
  });
});
