import type { Page, Route } from "@playwright/test";

export const XSS_PAYLOAD =
  '<script>window.__xssTriggered=true</script><img src=x onerror="window.__xssTriggered=true"><a href="javascript:alert(1)">bad</a>';

export const SAMPLE_V1_MARKDOWN = `# Empirical Evaluation of Sparse Routing

## 1. Introduction
Sparse routing architectures reduce inference compute by activating only top-k experts per token. However, load balancing across heterogeneous accelerators remains poorly characterized under bursty workloads.

## 2. Methodology
We evaluate all baselines using a fixed learning rate of 0.001 without warmup across 1200 steps. All accuracy numbers are reported on a single unseeded split without variance bounds.
`;

export const SAMPLE_V2_MARKDOWN = `# Empirical Evaluation of Sparse Routing

## 1. Introduction
Sparse routing architectures reduce inference compute by activating only top-k experts per token. We now formalize load balancing bounds across heterogeneous accelerators under bursty workloads.

## 2. Methodology
We evaluate all baselines using cosine warmup over 500 steps and report mean plus-or-minus standard deviation across 5 independent random seeds.

## 3. Ablation Study
We introduce a new gating temperature ablation that omits normalization in Layer 4, causing training instability at batch size 512.
`;

export const SAMPLE_XSS_HTML = `<!doctype html>
<html>
  <head><title>XSS Security Probe Document</title></head>
  <body>
    <h1>XSS Security Probe Document</h1>
    <p>This security test paragraph evaluates sanitization of untrusted markup.</p>
    ${XSS_PAYLOAD}
  </body>
</html>
`;

export interface MockApiOptions {
  xssMode?: boolean;
}

function buildOpenAICompatContent(
  promptText: string,
  hasResponseFormat: boolean,
  maxTokens: number | undefined,
  options: MockApiOptions,
): string {
  if (maxTokens === 1) {
    return "OK";
  }

  if (
    promptText.includes("Original v1 Review Comment:") ||
    promptText.includes("Revision Diff Verifier") ||
    promptText.includes(
      "Compare the v1 open review comment against the revised v2 document excerpts",
    )
  ) {
    if (
      promptText.includes("single unseeded split") ||
      promptText.includes("unseeded")
    ) {
      return JSON.stringify({
        status: "RESOLVED",
        confidence: 0.96,
        evidenceQuote:
          "report mean plus-or-minus standard deviation across 5 independent random seeds.",
        explanation:
          "v2 evaluates across 5 independent random seeds with mean and standard deviation.",
        sectionPath: "2. Methodology",
      });
    }
    if (
      promptText.includes("load balancing") ||
      promptText.includes("bursty workloads")
    ) {
      return JSON.stringify({
        status: "PARTIALLY_RESOLVED",
        confidence: 0.81,
        evidenceQuote:
          "We now formalize load balancing bounds across heterogeneous accelerators under bursty workloads.",
        explanation:
          "v2 formalizes bounds, though full burst-trace benchmarks are still concise.",
        sectionPath: "1. Introduction",
      });
    }
    return JSON.stringify({
      status: "UNRESOLVED",
      confidence: 0.85,
      evidenceQuote: "Sparse routing architectures",
      explanation: "Remaining comment was not resolved in v2.",
    });
  }

  if (promptText.includes("strictly for NEW issues introduced in v2")) {
    if (
      promptText.includes("Ablation Study") ||
      promptText.includes("gating temperature")
    ) {
      return JSON.stringify({
        newIssues: [
          {
            summary: "Unnormalized gating temperature in Layer 4",
            explanation:
              "Omitting normalization in Layer 4 causes training instability at batch size 512.",
            evidenceQuote: "causing training instability at batch size 512.",
            confidence: 0.91,
            sectionPath: "3. Ablation Study",
          },
        ],
      });
    }
    return JSON.stringify({ newIssues: [] });
  }

  if (hasResponseFormat) {
    if (options.xssMode) {
      return JSON.stringify({
        comments: [
          {
            severity: "CRITICAL",
            category: "security",
            summary: "XSS Payload Sanitization Audit",
            bodyMarkdown: `Observed unsafe HTML payload: ${XSS_PAYLOAD}`,
            suggestedEdit: `Strip executable tags and handlers: ${XSS_PAYLOAD}`,
            quoteExact:
              "This security test paragraph evaluates sanitization of untrusted markup.",
          },
        ],
      });
    }

    return JSON.stringify({
      comments: [
        {
          severity: "CRITICAL",
          category: "methodology",
          summary: "Single unseeded split invalidates significance",
          bodyMarkdown:
            "All accuracy numbers rely on a **single unseeded split** without variance bounds.",
          suggestedEdit:
            "Evaluate across at least 5 random seeds and report mean +/- std.",
          quoteExact:
            "All accuracy numbers are reported on a single unseeded split without variance bounds.",
        },
        {
          severity: "MAJOR",
          category: "clarity",
          summary: "Heterogeneous load balancing lacks formal characterization",
          bodyMarkdown:
            "Load balancing across heterogeneous accelerators is insufficiently characterized.",
          suggestedEdit:
            "Formalize tail-latency and token-skew bounds under bursty traffic.",
          quoteExact:
            "However, load balancing across heterogeneous accelerators remains poorly characterized under bursty workloads.",
        },
      ],
    });
  }

  if (options.xssMode) {
    return `# Security Sanitization Summary\n\nSanitization check complete.\n\n${XSS_PAYLOAD}`;
  }

  return [
    "# OpenDeepReview Summary",
    "",
    "- **Critical:** Single unseeded split lacks multi-seed variance bounds.",
    "- **Major:** Heterogeneous accelerator load balancing requires formal bounds.",
  ].join("\n");
}

export async function installApiMocks(
  page: Page,
  options: MockApiOptions = {},
): Promise<void> {
  const fulfillOpenAICompat = async (route: Route) => {
    const req = route.request();
    const rawBody = req.postData() ?? "{}";
    let parsed: {
      max_tokens?: number;
      messages?: Array<{ role?: string; content?: unknown }>;
      response_format?: unknown;
    } = {};
    try {
      parsed = JSON.parse(rawBody) as typeof parsed;
    } catch {
      parsed = {};
    }

    const promptText = (parsed.messages ?? [])
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : JSON.stringify(m.content ?? ""),
      )
      .join("\n");

    const text = buildOpenAICompatContent(
      promptText,
      Boolean(parsed.response_format),
      parsed.max_tokens,
      options,
    );

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "chatcmpl_mock_1",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: text },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 45,
          total_tokens: 165,
        },
      }),
    });
  };

  await page.route("https://openrouter.ai/**", fulfillOpenAICompat);
  await page.route("https://api.mistral.ai/**", fulfillOpenAICompat);
  await page.route("https://api.groq.com/**", fulfillOpenAICompat);
  await page.route("http://localhost:11434/**", fulfillOpenAICompat);

  await page.route("https://generativelanguage.googleapis.com/**", async (route) => {
    const req = route.request();
    const rawBody = req.postData() ?? "{}";
    let parsed: {
      input?: unknown;
      system_instruction?: string;
      response_format?: unknown;
      generation_config?: { max_output_tokens?: number };
    } = {};
    try {
      parsed = JSON.parse(rawBody) as typeof parsed;
    } catch {
      parsed = {};
    }

    const promptText = [
      parsed.system_instruction ?? "",
      typeof parsed.input === "string"
        ? parsed.input
        : JSON.stringify(parsed.input ?? ""),
    ].join("\n");

    const text = buildOpenAICompatContent(
      promptText,
      Boolean(parsed.response_format),
      parsed.generation_config?.max_output_tokens,
      options,
    );

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "int_mock_1",
        status: "completed",
        output_text: text,
        steps: [
          {
            type: "model_output",
            content: [{ type: "text", text }],
          },
        ],
        usage: {
          total_input_tokens: 110,
          total_output_tokens: 40,
        },
      }),
    });
  });

  await page.route("https://api.openalex.org/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ results: [] }),
    });
  });

  await page.route("https://api.crossref.org/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ message: { items: [] } }),
    });
  });

  await page.route("https://api.semanticscholar.org/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [] }),
    });
  });

  await page.route("https://export.arxiv.org/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/atom+xml",
      body: '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>',
    });
  });
}

export async function clearBrowserStorage(page: Page): Promise<void> {
  await page.goto("/");
  await page.evaluate(async () => {
    sessionStorage.clear();
    localStorage.clear();
    if (typeof indexedDB !== "undefined") {
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase("opendeepreview_db");
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    }
  });
  await page.reload();
}

