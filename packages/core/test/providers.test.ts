import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AllKeysExhaustedError,
  KeyPoolRouter,
  PROVIDER_CATALOG,
  callGeminiInteraction,
  callOpenAICompat,
  embedWithGemini,
  embedWithOpenAICompat,
  estimateReviewBudget,
  getProviderCatalogEntry,
  mergeProviderCatalog,
  parseRetryAfterMs,
  probeGeminiKey,
  probeOpenAICompatKey,
  stripMarkdownCodeFences,
  type FetchLike,
} from "../src/providers/index.js";
import {
  BudgetEstimateSchema,
  ProviderCatalogEntrySchema,
  type FailoverEvent,
  type ProviderKeyEntry,
} from "../src/schemas/index.js";

function makeKey(overrides: Partial<ProviderKeyEntry> = {}): ProviderKeyEntry {
  return {
    id: "key-1",
    provider: "openrouter",
    label: "Test Key 1",
    apiKey: "sk-test-1",
    model: "openrouter/free",
    capabilities: {
      jsonSchema: true,
      thinking: false,
      vision: false,
      maxContextTokens: 128_000,
      maxOutputTokens: 8192,
    },
    limits: { rpm: 20, tpm: 200_000, rpd: 50 },
    priority: 1,
    privacyTier: "ZERO_RETENTION",
    roleTags: ["reviewer", "segmenter", "synthesizer"],
    enabled: true,
    useProxy: false,
    circuitState: "HEALTHY",
    ...overrides,
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Provider Catalog Registry", () => {
  it("contains all 10 supported providers, excludes GitHub Models, and excludes deprecated Gemini 2.5/2.0/1.5 models", () => {
    expect(PROVIDER_CATALOG).toHaveLength(10);
    const ids = PROVIDER_CATALOG.map((p) => p.provider);
    expect(ids).toEqual([
      "google-ai-studio",
      "openrouter",
      "groq",
      "cerebras",
      "mistral",
      "nvidia-nim",
      "sambanova",
      "ollama",
      "lm-studio",
      "custom",
    ]);

    for (const entry of PROVIDER_CATALOG) {
      expect(ProviderCatalogEntrySchema.parse(entry)).toEqual(entry);
      expect(entry.provider).not.toBe("github-models");
      expect(entry.displayName.toLowerCase()).not.toContain("github");
    }

    const gemini = getProviderCatalogEntry("google-ai-studio");
    expect(gemini).toBeDefined();
    expect(gemini?.adapter).toBe("gemini");
    expect(gemini?.defaultPrivacyTier).toBe("MAY_TRAIN");
    const geminiModels = gemini?.defaultModels.map((m) => m.id) ?? [];
    expect(geminiModels).toContain("gemini-4-carbon");
    expect(geminiModels).toContain("gemini-4-neon");
    expect(geminiModels).toContain("gemini-4-hydrogen");
    expect(geminiModels).toContain("gemini-3.8-flash");
    expect(geminiModels).toContain("gemini-3.6-flash");
    expect(geminiModels).toContain("gemini-3.5-flash-lite");
    expect(geminiModels).toContain("gemini-embedding-001");

    for (const modelId of geminiModels) {
      expect(modelId).not.toMatch(/gemini-(2\.5|2\.0|1\.5)/);
    }

    expect(getProviderCatalogEntry("ollama")?.defaultPrivacyTier).toBe(
      "LOCAL_PRIVATE",
    );
    expect(getProviderCatalogEntry("lm-studio")?.defaultPrivacyTier).toBe(
      "LOCAL_PRIVATE",
    );
    expect(getProviderCatalogEntry("mistral")?.defaultPrivacyTier).toBe(
      "MAY_TRAIN",
    );
    expect(getProviderCatalogEntry("groq")?.requiresProxyByDefault).toBe(true);
    expect(getProviderCatalogEntry("openrouter")?.supportsBrowserCors).toBe(
      true,
    );
  });

  it("merges JSON catalog overrides cleanly and validates schemas", () => {
    const merged = mergeProviderCatalog(
      JSON.stringify([
        {
          provider: "ollama",
          defaultModels: [
            {
              id: "deepseek-r1:32b",
              label: "DeepSeek R1 32B Local",
              jsonSchema: true,
              thinking: true,
              vision: false,
              maxContextTokens: 65536,
              maxOutputTokens: 8192,
              defaultLimits: { rpm: 1000, tpm: 10000000, rpd: 100000 },
              inputUsdPer1M: 0,
              outputUsdPer1M: 0,
            },
          ],
        },
      ]),
    );
    const ollama = getProviderCatalogEntry("ollama", merged);
    expect(ollama?.defaultModels.some((m) => m.id === "deepseek-r1:32b")).toBe(
      true,
    );
    expect(ollama?.defaultModels.some((m) => m.id === "llama3.3:70b")).toBe(
      true,
    );
  });
});

describe("Gemini Adapter (@google/genai Interactions API)", () => {
  it("routes via proxy X-Target-URL, passes Zod JSON schema, thinking_level, google_search, and extracts steps & grounding URLs", async () => {
    let capturedUrl = "";
    let capturedHeaders: Headers | undefined;
    let capturedBody: Record<string, unknown> | undefined;

    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      capturedUrl = req.url;
      capturedHeaders = req.headers;
      capturedBody = (await req.json()) as Record<string, unknown>;

      return jsonResponse({
        id: "int-123",
        status: "completed",
        steps: [
          {
            type: "google_search_result",
            call_id: "gs-1",
            result: [{ search_suggestions: "<div>Grounded</div>" }],
          },
          {
            type: "model_output",
            content: [
              {
                type: "text",
                text: '{"verdict":"OK"}',
                annotations: [
                  {
                    type: "url_citation",
                    url: "https://arxiv.org/abs/2512.24601",
                    title: "Recursive Language Models",
                  },
                ],
              },
            ],
          },
        ],
        usage: {
          total_input_tokens: 120,
          total_output_tokens: 14,
        },
      });
    };

    const OutputSchema = z.object({ verdict: z.string() });
    const res = await callGeminiInteraction(
      {
        apiKey: "AIza-test",
        proxyBaseUrl: "https://proxy.example.workers.dev",
        useProxy: true,
        fetchImpl: mockFetch,
      },
      "gemini-3.8-flash",
      {
        prompt: "Verify claim.",
        systemInstruction: "Be concise.",
        thinkingLevel: "medium",
        enableSearchGrounding: true,
        outputSchema: OutputSchema,
      },
    );

    expect(capturedUrl).toMatch(
      /^https:\/\/proxy\.example\.workers\.dev\/v1\/proxy\/llm\/v1\/interactions/,
    );
    expect(capturedHeaders?.get("x-target-url")).toBe(
      "https://generativelanguage.googleapis.com",
    );
    expect(capturedHeaders?.get("x-goog-api-key")).toBe("AIza-test");
    expect(capturedBody?.model).toBe("gemini-3.8-flash");
    expect(capturedBody?.system_instruction).toBe("Be concise.");
    expect(capturedBody?.generation_config).toEqual({
      thinking_level: "medium",
    });
    expect(capturedBody?.tools).toEqual([{ type: "google_search" }]);
    expect(
      (capturedBody?.response_format as Record<string, unknown>)?.mime_type,
    ).toBe("application/json");
    expect(res.text).toBe('{"verdict":"OK"}');
    expect(res.inputTokens).toBe(120);
    expect(res.outputTokens).toBe(14);
    expect(res.groundingUrls).toEqual(["https://arxiv.org/abs/2512.24601"]);
  });

  it("embeds texts via ai.models.embedContent and probes keys cleanly", async () => {
    const mockFetch: FetchLike = async (input) => {
      const req = input instanceof Request ? input : new Request(input);
      if (req.url.includes("embedContent") || req.url.includes("batchEmbedContents")) {
        return jsonResponse({
          embeddings: [{ values: [0.1, 0.2, 0.3] }],
        });
      }
      return jsonResponse({
        id: "int-probe",
        status: "completed",
        output_text: "OK",
      });
    };

    const vectors = await embedWithGemini(
      { apiKey: "AIza-test", fetchImpl: mockFetch, useProxy: false },
      "gemini-embedding-001",
      ["hello"],
    );
    expect(vectors).toEqual([[0.1, 0.2, 0.3]]);

    const probe = await probeGeminiKey(
      { apiKey: "AIza-test", fetchImpl: mockFetch, useProxy: false },
      "gemini-3.5-flash-lite",
      "k-gem",
    );
    expect(probe.ok).toBe(true);
    expect(probe.provider).toBe("google-ai-studio");
  });
});

describe("OpenAI-Compatible Adapter", () => {
  it("wires proxy X-Target-URL header when useProxy is true and supports SSE streaming + embeddings + probes", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, headers });

      if (url.endsWith("/embeddings")) {
        return jsonResponse({
          data: [
            { index: 1, embedding: [0.4, 0.5] },
            { index: 0, embedding: [0.1, 0.2] },
          ],
        });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as {
        stream?: boolean;
      };
      if (body.stream) {
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"lo!"}}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
          "data: [DONE]\n\n",
        ]);
      }

      return jsonResponse({
        choices: [{ message: { content: "OK" } }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      });
    };

    const deltas: string[] = [];
    const streamRes = await callOpenAICompat(
      {
        provider: "groq",
        apiKey: "gsk-secret",
        baseUrl: "https://api.groq.com/openai/v1",
        proxyBaseUrl: "https://edge.opendeepreview.workers.dev",
        useProxy: true,
        fetchImpl: mockFetch,
      },
      "llama-3.3-70b-versatile",
      {
        prompt: "Say hello",
        stream: true,
        onTextDelta: (d) => deltas.push(d),
      },
    );

    expect(calls[0]?.url).toBe(
      "https://edge.opendeepreview.workers.dev/v1/proxy/llm/chat/completions",
    );
    expect(calls[0]?.headers["X-Target-URL"]).toBe(
      "https://api.groq.com/openai/v1",
    );
    expect(calls[0]?.headers["Authorization"]).toBe("Bearer gsk-secret");
    expect(deltas).toEqual(["Hel", "lo!"]);
    expect(streamRes.text).toBe("Hello!");
    expect(streamRes.inputTokens).toBe(10);
    expect(streamRes.outputTokens).toBe(2);

    const emb = await embedWithOpenAICompat(
      {
        provider: "ollama",
        apiKey: "",
        baseUrl: "http://localhost:11434/v1",
        fetchImpl: mockFetch,
      },
      "nomic-embed-text",
      ["a", "b"],
    );
    expect(emb).toEqual([
      [0.1, 0.2],
      [0.4, 0.5],
    ]);

    const probe = await probeOpenAICompatKey(
      {
        provider: "openrouter",
        apiKey: "or-key",
        baseUrl: "https://openrouter.ai/api/v1",
        fetchImpl: mockFetch,
      },
      "openrouter/free",
      "k-or",
    );
    expect(probe.ok).toBe(true);
    expect(probe.jsonSchemaSupported).toBe(true);
  });
});

describe("KeyPoolRouter Failover, Backoff, Circuit Breaker & JSON Repair", () => {
  it("parses Retry-After seconds, HTTP dates, and defaults to 30s", () => {
    const now = Date.UTC(2026, 11, 23, 6, 0, 0);
    expect(parseRetryAfterMs("45", now)).toBe(45_000);
    expect(parseRetryAfterMs("Wed, 23 Dec 2026 06:01:30 GMT", now)).toBe(
      90_000,
    );
    expect(parseRetryAfterMs(undefined, now)).toBe(30_000);
    expect(parseRetryAfterMs("invalid-value", now)).toBe(30_000);
  });

  it("handles 429 + Retry-After by putting primary key in COOLDOWN and failing over immediately", async () => {
    const now = 1_700_000_000_000;
    const events: FailoverEvent[] = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const auth = (init?.headers as Record<string, string> | undefined)?.[
        "Authorization"
      ];
      if (auth === "Bearer sk-1" && url.includes("groq")) {
        return jsonResponse({ error: "rate limited" }, 429, {
          "retry-after": "45",
        });
      }
      return jsonResponse({
        choices: [{ message: { content: "Recovered on key 2" } }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      });
    };

    const router = new KeyPoolRouter({
      keys: [
        makeKey({
          id: "k1",
          provider: "groq",
          apiKey: "sk-1",
          baseUrl: "https://api.groq.com/openai/v1",
          priority: 1,
          roleTags: ["reviewer"],
        }),
        makeKey({
          id: "k2",
          provider: "openrouter",
          apiKey: "sk-2",
          priority: 2,
          roleTags: ["reviewer"],
        }),
      ],
      fetchImpl: mockFetch,
      nowMs: () => now,
      onFailover: (e) => events.push(e),
    });

    const result = await router.generateText({
      role: "reviewer",
      prompt: "Review this section.",
    });

    expect(result.keyId).toBe("k2");
    expect(result.text).toBe("Recovered on key 2");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      fromKeyId: "k1",
      toKeyId: "k2",
      reason: "RATE_LIMIT_429",
      httpStatus: 429,
      retryAfterMs: 45_000,
    });

    const k1State = router.getKeys().find((k) => k.id === "k1");
    expect(k1State?.circuitState).toBe("COOLDOWN");
    expect(k1State?.cooldownUntil).toBe(now + 45_000);
  });

  it("retries 503 with exponential backoff (1000ms, 2000ms) and fails over after 2 retries", async () => {
    const sleepSpy = vi.fn(async (_ms: number) => {});
    let k1Calls = 0;

    const mockFetch: FetchLike = async (_input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.[
        "Authorization"
      ];
      if (auth === "Bearer sk-1") {
        k1Calls += 1;
        return jsonResponse({ error: "unavailable" }, 503);
      }
      return jsonResponse({
        choices: [{ message: { content: "Backup OK" } }],
        usage: { prompt_tokens: 15, completion_tokens: 3 },
      });
    };

    const router = new KeyPoolRouter({
      keys: [
        makeKey({ id: "k1", apiKey: "sk-1", priority: 1 }),
        makeKey({ id: "k2", apiKey: "sk-2", priority: 2 }),
      ],
      fetchImpl: mockFetch,
      sleepMs: sleepSpy,
      random: () => 0,
    });

    const result = await router.generateText({
      role: "reviewer",
      prompt: "Check reliability",
    });

    expect(k1Calls).toBe(3); // 1 initial + 2 retries
    expect(sleepSpy.mock.calls.map((c) => c[0])).toEqual([1000, 2000]);
    expect(result.keyId).toBe("k2");
    expect(result.failoverEvents[0]?.reason).toBe("SERVER_ERROR_5XX");
    expect(result.failoverEvents[0]?.httpStatus).toBe(503);
  });

  it("opens circuit (DISABLED_AUTH) immediately on 401 and fails over", async () => {
    const mockFetch: FetchLike = async (_input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.[
        "Authorization"
      ];
      if (auth === "Bearer bad-key") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      return jsonResponse({
        choices: [{ message: { content: "Good key worked" } }],
      });
    };

    const router = new KeyPoolRouter({
      keys: [
        makeKey({ id: "k-bad", apiKey: "bad-key", priority: 1 }),
        makeKey({ id: "k-good", apiKey: "good-key", priority: 2 }),
      ],
      fetchImpl: mockFetch,
    });

    const res = await router.generateText({
      role: "reviewer",
      prompt: "Test auth circuit",
    });

    expect(res.keyId).toBe("k-good");
    expect(
      router.getKeys().find((k) => k.id === "k-bad")?.circuitState,
    ).toBe("DISABLED_AUTH");
    expect(res.failoverEvents[0]?.reason).toBe("AUTH_ERROR_401");
  });

  it("strips markdown fences and repairs malformed JSON via a fast key with Zod errors inline", async () => {
    const Schema = z.object({
      severity: z.enum(["CRITICAL", "MAJOR"]),
      summary: z.string().min(3),
    });

    const promptsSeen: string[] = [];
    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        messages?: Array<{ role?: string; content?: string }>;
      };
      const userMsg =
        body.messages?.find((m) => m.role === "user")?.content ?? "";
      promptsSeen.push(userMsg);

      if (body.model === "reviewer-model") {
        // Malformed: invalid enum + wrapped in markdown fences
        return jsonResponse({
          choices: [
            {
              message: {
                content: '```json\n{"severity":"HIGH_BAD","summary":"Bug"}\n```',
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 15 },
        });
      }

      // Repair call on fast model
      return jsonResponse({
        choices: [
          {
            message: {
              content: '{"severity":"CRITICAL","summary":"Bug fixed in JSON"}',
            },
          },
        ],
        usage: { prompt_tokens: 80, completion_tokens: 12 },
      });
    };

    expect(
      stripMarkdownCodeFences('```json\n{"a":1}\n```'),
    ).toBe('{"a":1}');

    const router = new KeyPoolRouter({
      keys: [
        makeKey({
          id: "k-rev",
          model: "reviewer-model",
          roleTags: ["reviewer"],
          priority: 1,
        }),
        makeKey({
          id: "k-fast",
          model: "fast-repair-model",
          roleTags: ["fast"],
          priority: 2,
        }),
      ],
      fetchImpl: mockFetch,
    });

    const result = await router.generateStructured({
      role: "reviewer",
      prompt: "Analyze claim",
      outputSchema: Schema,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toEqual({
        severity: "CRITICAL",
        summary: "Bug fixed in JSON",
      });
      expect(result.repairAttempted).toBe(true);
      expect(result.keyId).toBe("k-fast");
    }
    expect(promptsSeen[1]).toContain("severity");
  });

  it("returns typed JsonRepairFailure without crashing when repair output is still invalid", async () => {
    const Schema = z.object({ count: z.number().int().positive() });

    const mockFetch: FetchLike = async () =>
      jsonResponse({
        choices: [{ message: { content: "Not JSON at all" } }],
      });

    const router = new KeyPoolRouter({
      keys: [makeKey({ id: "k-1", roleTags: ["reviewer", "fast"] })],
      fetchImpl: mockFetch,
    });

    const result = await router.generateStructured({
      role: "reviewer",
      prompt: "Extract count",
      outputSchema: Schema,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("JSON_REPAIR_FAILED");
      expect(result.repairAttempted).toBe(true);
      expect(result.extractedMarkdownFallback).toBe("Not JSON at all");
      expect(result.warning.length).toBeGreaterThan(0);
    }
  });

  it("throws AllKeysExhaustedError with earliestCooldownUntilMs when all keys are exhausted", async () => {
    const now = 1_700_000_000_000;
    const mockFetch: FetchLike = async (_input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.[
        "Authorization"
      ];
      if (auth === "Bearer sk-1") {
        return jsonResponse({}, 429, { "retry-after": "60" });
      }
      return jsonResponse({}, 429, { "retry-after": "20" });
    };

    const router = new KeyPoolRouter({
      keys: [
        makeKey({ id: "k1", apiKey: "sk-1", priority: 1 }),
        makeKey({ id: "k2", apiKey: "sk-2", priority: 2 }),
      ],
      fetchImpl: mockFetch,
      nowMs: () => now,
    });

    await expect(
      router.generateText({ role: "reviewer", prompt: "Run" }),
    ).rejects.toMatchObject({
      name: "AllKeysExhaustedError",
      earliestCooldownUntilMs: now + 20_000,
    });

    try {
      await router.generateText({ role: "reviewer", prompt: "Run again" });
    } catch (err) {
      expect(err).toBeInstanceOf(AllKeysExhaustedError);
      expect((err as AllKeysExhaustedError).earliestCooldownUntilMs).toBe(
        now + 20_000,
      );
    }
  });

  it("respects context guard (<= 85% maxContextTokens) and rolling 60s RPM limits", async () => {
    let now = 1_700_000_000_000;
    const mockFetch: FetchLike = async () =>
      jsonResponse({
        choices: [{ message: { content: "OK" } }],
      });

    const router = new KeyPoolRouter({
      keys: [
        makeKey({
          id: "k-small",
          capabilities: {
            jsonSchema: true,
            thinking: false,
            vision: false,
            maxContextTokens: 10_000,
            maxOutputTokens: 2048,
          },
          limits: { rpm: 1, tpm: 100_000, rpd: 10 },
          priority: 1,
        }),
        makeKey({
          id: "k-large",
          capabilities: {
            jsonSchema: true,
            thinking: false,
            vision: false,
            maxContextTokens: 128_000,
            maxOutputTokens: 8192,
          },
          limits: { rpm: 10, tpm: 500_000, rpd: 100 },
          priority: 2,
        }),
      ],
      fetchImpl: mockFetch,
      nowMs: () => now,
    });

    // 9,000 tokens > 8,500 (85% of 10k) -> skips k-small, picks k-large
    const largeCtxRes = await router.generateText({
      role: "reviewer",
      prompt: "Long prompt",
      estimatedContextTokens: 9_000,
    });
    expect(largeCtxRes.keyId).toBe("k-large");

    // 1,000 tokens fits k-small (priority 1)
    const firstSmall = await router.generateText({
      role: "reviewer",
      prompt: "Short prompt",
      estimatedContextTokens: 1_000,
    });
    expect(firstSmall.keyId).toBe("k-small");

    // Second call within 60s -> k-small RPM=1 saturated, routes to k-large
    const secondSmall = await router.generateText({
      role: "reviewer",
      prompt: "Short prompt 2",
      estimatedContextTokens: 1_000,
    });
    expect(secondSmall.keyId).toBe("k-large");

    // Advance 61s -> k-small minute bucket resets
    now += 61_000;
    const afterMinute = await router.generateText({
      role: "reviewer",
      prompt: "Short prompt 3",
      estimatedContextTokens: 1_000,
    });
    expect(afterMinute.keyId).toBe("k-small");
  });

  it("handles Gemini 429/401 failover, 538/timeout retries, and UTC daily RPD reset", async () => {
    let now = Date.UTC(2026, 11, 23, 23, 59, 0);
    const sleepSpy = vi.fn(async (_ms: number) => {});
    let s2Attempts = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const googKey = req.headers.get("x-goog-api-key");
      const auth = req.headers.get("authorization");

      if (googKey === "gem-rate-limited") {
        return jsonResponse({ error: { message: "Quota exceeded" } }, 429, {
          "retry-after": "15",
        });
      }
      if (auth === "Bearer sk-538") {
        s2Attempts += 1;
        if (s2Attempts === 1) {
          return jsonResponse({ error: "model loading" }, 538);
        }
        throw Object.assign(new Error("Request timed out"), {
          name: "TimeoutError",
        });
      }
      return jsonResponse({
        choices: [{ message: { content: "Day-limited OK" } }],
      });
    };

    const router = new KeyPoolRouter({
      keys: [
        makeKey({
          id: "gem-1",
          provider: "google-ai-studio",
          apiKey: "gem-rate-limited",
          model: "gemini-3.8-flash",
          priority: 1,
          roleTags: ["reviewer"],
        }),
        makeKey({
          id: "or-538",
          provider: "openrouter",
          apiKey: "sk-538",
          priority: 2,
          roleTags: ["reviewer"],
        }),
        makeKey({
          id: "or-rpd",
          provider: "openrouter",
          apiKey: "sk-rpd",
          priority: 3,
          limits: { rpm: 10, tpm: 100_000, rpd: 1 },
          roleTags: ["reviewer"],
        }),
      ],
      fetchImpl: mockFetch,
      nowMs: () => now,
      sleepMs: sleepSpy,
      random: () => 0,
    });

    const res1 = await router.generateText({
      role: "reviewer",
      prompt: "Check 429 + 538/timeout",
    });

    expect(res1.keyId).toBe("or-rpd");
    expect(res1.text).toBe("Day-limited OK");
    expect(s2Attempts).toBe(3);
    expect(sleepSpy.mock.calls.map((c) => c[0])).toEqual([1000, 2000]);
    expect(res1.failoverEvents.map((e) => e.reason)).toEqual([
      "RATE_LIMIT_429",
      "TIMEOUT",
    ]);

    // or-rpd has rpd=1 so another call on the same UTC day exhausts pool
    await expect(
      router.generateText({ role: "reviewer", prompt: "Second call same day" }),
    ).rejects.toBeInstanceOf(AllKeysExhaustedError);

    // Advance past UTC midnight (2 minutes -> 00:01 next day) -> RPD resets & gem-1 cooldown expired
    now += 120_000;
    const nextDayRouter = new KeyPoolRouter({
      keys: [
        makeKey({
          id: "or-rpd-only",
          provider: "openrouter",
          apiKey: "sk-rpd",
          limits: { rpm: 10, tpm: 100_000, rpd: 1 },
        }),
      ],
      initialBuckets: [
        {
          keyId: "or-rpd-only",
          minuteWindowStartMs: now - 120_000,
          requestsInMinute: 1,
          tokensInMinute: 100,
          dayKeyUtc: "2026-12-23",
          requestsToday: 1,
          tokensToday: 100,
        },
      ],
      fetchImpl: mockFetch,
      nowMs: () => now,
    });
    const resNextDay = await nextDayRouter.generateText({
      role: "reviewer",
      prompt: "Next UTC day",
    });
    expect(resNextDay.keyId).toBe("or-rpd-only");
  });
});

describe("estimateReviewBudget", () => {
  it("computes BudgetEstimate, sets requiresPrivacyConsent for MAY_TRAIN, and resolves AUTO context mode", () => {
    const geminiMayTrain = makeKey({
      id: "gem-1",
      provider: "google-ai-studio",
      model: "gemini-3.8-flash",
      privacyTier: "MAY_TRAIN",
      capabilities: {
        jsonSchema: true,
        thinking: true,
        vision: true,
        maxContextTokens: 1_048_576,
        maxOutputTokens: 65536,
      },
      limits: { rpm: 15, tpm: 1_000_000, rpd: 1500 },
    });

    const estGlobal = estimateReviewBudget({
      docTokens: 12_000,
      topology: "MID",
      contextMode: "AUTO",
      keys: [geminiMayTrain],
    });
    expect(BudgetEstimateSchema.parse(estGlobal)).toEqual(estGlobal);
    expect(estGlobal.contextMode).toBe("GLOBAL");
    expect(estGlobal.requiresPrivacyConsent).toBe(true);
    expect(estGlobal.fitsRemainingDailyQuota).toBe(true);
    expect(estGlobal.medianCostUsd).toBeGreaterThan(0);

    const ollamaPrivate = makeKey({
      id: "oll-1",
      provider: "ollama",
      model: "llama3.3:70b",
      privacyTier: "LOCAL_PRIVATE",
      limits: { rpm: 1000, tpm: 10_000_000, rpd: 5 },
    });

    const estRlm = estimateReviewBudget({
      docTokens: 400_000,
      topology: "HIGH",
      contextMode: "AUTO",
      keys: [ollamaPrivate],
    });
    expect(estRlm.contextMode).toBe("RLM");
    expect(estRlm.requiresPrivacyConsent).toBe(false);
    expect(estRlm.lowCostUsd).toBe(0);
    expect(estRlm.medianCostUsd).toBe(0);
    expect(estRlm.highCostUsd).toBe(0);
    expect(estRlm.fitsRemainingDailyQuota).toBe(false);
    expect(estRlm.warnings.length).toBeGreaterThan(0);
  });
});

describe("KeyPoolRouter.embed() Rate Limiting, Failover, Circuit Breaker & Retries", () => {
  it("enforces pre-dispatch RPM/TPM/RPD token-bucket checks and throws AllKeysExhaustedError when exhausted", async () => {
    let now = 1_700_000_000_000;
    const dispatchedAuths: string[] = [];

    const mockFetch: FetchLike = async (_input, init) => {
      const auth =
        (init?.headers as Record<string, string> | undefined)?.["Authorization"] ??
        "";
      dispatchedAuths.push(auth);
      return jsonResponse({
        data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
      });
    };

    const router = new KeyPoolRouter({
      keys: [
        makeKey({
          id: "emb-1",
          apiKey: "sk-emb-1",
          priority: 1,
          limits: { rpm: 1, tpm: 50, rpd: 2 },
        }),
        makeKey({
          id: "emb-2",
          apiKey: "sk-emb-2",
          priority: 2,
          limits: { rpm: 2, tpm: 1000, rpd: 2 },
        }),
      ],
      fetchImpl: mockFetch,
      nowMs: () => now,
    });

    // Request with ~288 estTokens (> emb-1's tpm=50) skips emb-1 pre-dispatch and goes straight to emb-2
    const bigText = "a".repeat(1000);
    const tpmSkipRes = await router.embed([bigText]);
    expect(tpmSkipRes.keyId).toBe("emb-2");
    expect(dispatchedAuths).toEqual(["Bearer sk-emb-2"]);

    // Short text fits emb-1 (rpm=1, tpm=50)
    const firstShort = await router.embed(["hello"]);
    expect(firstShort.keyId).toBe("emb-1");

    // Second short call within 60s -> emb-1 RPM=1 saturated, routes to emb-2 (rpd=2 -> now 2/2 used)
    const secondShort = await router.embed(["world"]);
    expect(secondShort.keyId).toBe("emb-2");

    // Third call within 60s -> emb-1 is RPM saturated and emb-2 is RPD saturated -> AllKeysExhaustedError
    await expect(router.embed(["blocked"])).rejects.toMatchObject({
      name: "AllKeysExhaustedError",
      earliestCooldownUntilMs: now + 60_000,
    });

    // Advance 61s -> emb-1 minute window resets (rpd=1/2 remaining), emb-2 still at rpd=2/2
    now += 61_000;
    const afterMinute = await router.embed(["recovered"]);
    expect(afterMinute.keyId).toBe("emb-1");
    expect(dispatchedAuths).toEqual([
      "Bearer sk-emb-2",
      "Bearer sk-emb-1",
      "Bearer sk-emb-2",
      "Bearer sk-emb-1",
    ]);
  });

  it("handles 429 + Retry-After by setting key COOLDOWN & bucket cooldownUntilMs, recording FailoverEvent, and failing over", async () => {
    const now = 1_700_000_000_000;
    const events: FailoverEvent[] = [];

    const mockFetch: FetchLike = async (_input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.[
        "Authorization"
      ];
      if (auth === "Bearer sk-1") {
        return jsonResponse({ error: "rate limited" }, 429, {
          "retry-after": "45",
        });
      }
      return jsonResponse({
        data: [{ index: 0, embedding: [0.9, 0.8] }],
      });
    };

    const router = new KeyPoolRouter({
      keys: [
        makeKey({
          id: "emb-k1",
          apiKey: "sk-1",
          priority: 1,
          roleTags: ["verifier"],
        }),
        makeKey({
          id: "emb-k2",
          apiKey: "sk-2",
          priority: 2,
          roleTags: ["verifier"],
        }),
      ],
      fetchImpl: mockFetch,
      nowMs: () => now,
      onFailover: (e) => events.push(e),
    });

    const result = await router.embed(["embed this text"]);

    expect(result.keyId).toBe("emb-k2");
    expect(result.embeddings).toEqual([[0.9, 0.8]]);
    expect(result.failoverEvents).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(router.getFailoverEvents()).toHaveLength(1);
    expect(events[0]).toMatchObject({
      fromKeyId: "emb-k1",
      toKeyId: "emb-k2",
      reason: "RATE_LIMIT_429",
      httpStatus: 429,
      retryAfterMs: 45_000,
      role: "verifier",
    });

    const k1State = router.getKeys().find((k) => k.id === "emb-k1");
    expect(k1State?.circuitState).toBe("COOLDOWN");
    expect(k1State?.cooldownUntil).toBe(now + 45_000);

    const k1Bucket = router
      .getBucketStates()
      .find((b) => b.keyId === "emb-k1");
    expect(k1Bucket?.cooldownUntilMs).toBe(now + 45_000);
  });

  it("opens circuit (DISABLED_AUTH) on 401/403 during embed(), records FailoverEvent, and fails over", async () => {
    const events: FailoverEvent[] = [];

    const mockFetch: FetchLike = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const googKey = req.headers.get("x-goog-api-key");
      if (googKey === "bad-gem") {
        return jsonResponse({ error: { message: "API key invalid" } }, 401);
      }
      return jsonResponse({
        data: [{ index: 0, embedding: [0.25, 0.75] }],
      });
    };

    const router = new KeyPoolRouter({
      keys: [
        makeKey({
          id: "gem-bad",
          provider: "google-ai-studio",
          apiKey: "bad-gem",
          model: "gemini-embedding-001",
          priority: 1,
          roleTags: [],
        }),
        makeKey({
          id: "oll-good",
          provider: "ollama",
          apiKey: "",
          model: "nomic-embed-text",
          priority: 2,
          roleTags: ["reviewer"],
        }),
      ],
      fetchImpl: mockFetch,
      onFailover: (e) => events.push(e),
    });

    const res = await router.embed(["hello"]);
    expect(res.keyId).toBe("oll-good");
    expect(res.model).toBe("nomic-embed-text");
    expect(res.embeddings).toEqual([[0.25, 0.75]]);

    expect(
      router.getKeys().find((k) => k.id === "gem-bad")?.circuitState,
    ).toBe("DISABLED_AUTH");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      fromKeyId: "gem-bad",
      toKeyId: "oll-good",
      reason: "AUTH_ERROR_401",
      httpStatus: 401,
      role: "fast",
    });

    // Subsequent embed call should skip gem-bad directly
    const res2 = await router.embed(["second"]);
    expect(res2.keyId).toBe("oll-good");
    expect(events).toHaveLength(1);
  });

  it("retries 5xx and timeouts with exponential backoff (1000ms, 2000ms) before failing over, and throws AllKeysExhaustedError if all fail", async () => {
    const now = 1_700_000_000_000;
    const sleepSpy = vi.fn(async (_ms: number) => {});
    let k1Attempts = 0;
    let k2Attempts = 0;

    const mockFetch: FetchLike = async (_input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.[
        "Authorization"
      ];
      if (auth === "Bearer sk-503") {
        k1Attempts += 1;
        return jsonResponse({ error: "service unavailable" }, 503);
      }
      if (auth === "Bearer sk-transient") {
        k2Attempts += 1;
        if (k2Attempts === 1) {
          throw Object.assign(new Error("Request timed out"), {
            name: "TimeoutError",
          });
        }
        return jsonResponse({
          data: [{ index: 0, embedding: [0.5, 0.5] }],
        });
      }
      return jsonResponse({ error: "all limited" }, 429, { "retry-after": "30" });
    };

    const router = new KeyPoolRouter({
      keys: [
        makeKey({
          id: "k-503",
          apiKey: "sk-503",
          priority: 1,
          roleTags: ["reviewer"],
        }),
        makeKey({
          id: "k-transient",
          apiKey: "sk-transient",
          priority: 2,
          roleTags: ["reviewer"],
        }),
      ],
      fetchImpl: mockFetch,
      nowMs: () => now,
      sleepMs: sleepSpy,
      random: () => 0,
    });

    const res = await router.embed(["retry test"]);
    expect(k1Attempts).toBe(3); // 1 initial + 2 retries
    expect(k2Attempts).toBe(2); // 1 timeout + 1 successful retry on same key
    expect(sleepSpy.mock.calls.map((c) => c[0])).toEqual([1000, 2000, 1000]);
    expect(res.keyId).toBe("k-transient");
    expect(res.embeddings).toEqual([[0.5, 0.5]]);
    expect(res.failoverEvents).toHaveLength(1);
    expect(res.failoverEvents?.[0]).toMatchObject({
      fromKeyId: "k-503",
      toKeyId: "k-transient",
      reason: "SERVER_ERROR_5XX",
      httpStatus: 503,
    });

    // When all keys exhaust via 429/5xx, throws AllKeysExhaustedError carrying failoverEvents
    const allFailRouter = new KeyPoolRouter({
      keys: [
        makeKey({ id: "k-a", apiKey: "sk-503", priority: 1 }),
        makeKey({ id: "k-b", apiKey: "sk-429", priority: 2 }),
      ],
      fetchImpl: mockFetch,
      nowMs: () => now,
      sleepMs: sleepSpy,
      random: () => 0,
    });

    try {
      await allFailRouter.embed(["exhaust"]);
      expect.unreachable("Expected AllKeysExhaustedError");
    } catch (err) {
      expect(err).toBeInstanceOf(AllKeysExhaustedError);
      const exhausted = err as AllKeysExhaustedError;
      expect(exhausted.earliestCooldownUntilMs).toBe(now + 30_000);
      expect(exhausted.failoverEvents.map((e) => e.reason)).toEqual([
        "SERVER_ERROR_5XX",
        "RATE_LIMIT_429",
      ]);
    }
  });
});
