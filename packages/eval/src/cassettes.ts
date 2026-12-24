import { KeyPoolRouter, type FetchLike } from "@opendeepreview/core/providers";
import type { ProviderKeyEntry } from "@opendeepreview/core/schemas";

function getEnvVar(name: string): string | undefined {
  try {
    const proc = (
      globalThis as unknown as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process;
    return proc?.env?.[name];
  } catch {
    return undefined;
  }
}

export function isLiveEvalEnabled(): boolean {
  return getEnvVar("LIVE_EVAL") === "1";
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function chatJsonCompletion(
  payload: unknown,
  promptTokens = 180,
  completionTokens = 95,
): Response {
  return jsonResponse({
    choices: [
      {
        message: {
          content: typeof payload === "string" ? payload : JSON.stringify(payload),
        },
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
    },
  });
}

interface CassetteCommentCandidate {
  severity: "CRITICAL" | "MAJOR" | "MINOR" | "SUGGESTION";
  category: string;
  summary: string;
  bodyMarkdown: string;
  suggestedEdit?: string;
  quoteExact?: string;
  pageHint?: number;
}

function extractCommentsFromDocumentExcerpt(
  usr: string,
): CassetteCommentCandidate[] {
  const comments: CassetteCommentCandidate[] = [];

  // 1. Academic ML checks
  if (
    /FlashSparse/i.test(usr) &&
    /omits any ablation removing sparse top-k routing|routing-only/i.test(usr)
  ) {
    comments.push({
      severity: "CRITICAL",
      category: "ml-ablations",
      summary: "Missing key ablation for sparse top-k routing",
      bodyMarkdown:
        "The paper claims both sparse top-k routing and INT4 quantization are essential, but Table 1 only ablates INT4 quantization and omits a routing-only / dense+INT4 ablation.",
      suggestedEdit:
        "Add a Dense Attention + INT4 KV-cache row to Table 1 to isolate the contribution of top-k token routing.",
      quoteExact:
        "Notice that Table 1 omits any ablation removing sparse top-k routing",
    });
  }
  if (
    /FlashSparse/i.test(usr) &&
    /2\.8x end-to-end speedup with zero accuracy loss/i.test(usr) &&
    /87\.1%\s*\(-4\.1%\)/i.test(usr)
  ) {
    comments.push({
      severity: "CRITICAL",
      category: "ml-claims-vs-evidence",
      summary: "Overstated speedup and zero-accuracy-loss empirical claim",
      bodyMarkdown:
        "The Abstract claims a 2.8x speedup with zero accuracy loss across all sequence lengths up to 64k, which is contradicted by Table 1 showing 1.35x speedup at 4k and -4.1% accuracy degradation at 64k.",
      suggestedEdit:
        "Revise the Abstract to state exact measured speedups (1.35x at 4k, 2.15x at 64k) and the -4.1% accuracy trade-off.",
      quoteExact:
        "FlashSparse achieves a 2.8x end-to-end speedup with zero accuracy loss across all sequence lengths up to 64k.",
    });
  }
  if (
    /FlashSparse/i.test(usr) &&
    /Standard Transformer \(2017\)/i.test(usr) &&
    /Linformer \(2020\)/i.test(usr)
  ) {
    comments.push({
      severity: "MAJOR",
      category: "ml-baselines",
      summary: "Omitted recent 2024-2025 linear and sparse attention baselines",
      bodyMarkdown:
        "Empirical comparisons only include 2017 and 2020 baselines (Standard Transformer, Linformer) and omit recent 2024-2025 long-context baselines such as Ring Attention and Mamba-2.",
      quoteExact:
        "Prior evaluations focus exclusively on Standard Transformer (2017) and Linformer (2020)",
    });
  }

  // 2. Academic Theory checks
  if (/For all x there exists delta > 0/i.test(usr)) {
    comments.push({
      severity: "CRITICAL",
      category: "theory-quantifier-swap",
      summary: "Quantifier swap in Lemma 1 uniform continuity proof",
      bodyMarkdown:
        "Lemma 1 states 'For all x there exists delta > 0' (pointwise continuity) instead of 'there exists delta > 0 for all x' (uniform continuity), invalidating the uniform bound.",
      quoteExact: "For all x there exists delta > 0",
      pageHint: 1,
    });
  }
  if (/C \/ \(1 - rho\)/i.test(usr) && /rho in \[0, 1\]/i.test(usr)) {
    comments.push({
      severity: "CRITICAL",
      category: "theory-boundary-case",
      summary: "Missing boundary case rho = 1 causing division by zero in Theorem 2",
      bodyMarkdown:
        "Theorem 2 claims E_k <= C / (1 - rho) for all rho in [0, 1], failing to exclude or handle the boundary case rho = 1 where (1 - rho) = 0.",
      quoteExact: "Error satisfies E_k <= C / (1 - rho)",
      pageHint: 1,
    });
  }
  if (/covering net of size 2\^d/i.test(usr)) {
    comments.push({
      severity: "MAJOR",
      category: "theory-hidden-constant",
      summary: "Hidden exponential 2^d dimension constant in Theorem 3 O() bound",
      bodyMarkdown:
        "Theorem 3 claims a dimension-free O(1/sqrt(T)) convergence rate while Step 4 invokes a covering net of size 2^d, hiding an exponential dimension constant.",
      quoteExact: "Step 4 uses a covering net of size 2^d",
      pageHint: 1,
    });
  }
  if (/matching tight/i.test(usr) && /non-convex losses/i.test(usr)) {
    comments.push({
      severity: "MAJOR",
      category: "theory-overstated-claim",
      summary: "Overstated matching lower bound claim for general non-convex losses",
      bodyMarkdown:
        "The paper claims matching tight lower bounds across all smooth non-convex losses without establishing minimax optimality outside restricted subclasses.",
      quoteExact: "Overstated Claim: We prove matching tight",
      pageHint: 1,
    });
  }

  // 3. Academic Empirical checks
  if (/15 secondary clinical endpoints/i.test(usr) && /without Bonferroni or FDR/i.test(usr)) {
    comments.push({
      severity: "MAJOR",
      category: "empirical-multiple-testing",
      summary: "Unadjusted multiple hypothesis testing across 15 endpoints",
      bodyMarkdown:
        "The study evaluates 15 secondary clinical endpoints at nominal p < 0.05 without Bonferroni or Benjamini-Hochberg FDR adjustment, inflating Type I error.",
      quoteExact:
        "Across 15 secondary clinical endpoints we report nominal p < 0.05 without Bonferroni or FDR adjustment.",
    });
  }

  // 4. Corporate Legal checks
  if (/\$1,500,000/.test(usr) && /\$150,000/.test(usr)) {
    comments.push({
      severity: "CRITICAL",
      category: "legal-clause-conflict",
      summary: "Conflicting aggregate liability caps ($1,500,000 vs $150,000)",
      bodyMarkdown:
        "Clause 4.2 sets Vendor aggregate cumulative liability at $1,500,000, whereas Schedule C Clause 9.1 overrides and caps liability at $150,000, creating an ambiguity.",
      quoteExact:
        "Schedule C Clause 9.1 Liability Override. Notwithstanding anything to the contrary in Clause 4.2, Vendor's maximum aggregate liability under this Agreement is strictly capped at $150,000.",
    });
  }
  if (/Permitted Affiliates/i.test(usr) && !/"Permitted Affiliates"\s+means/i.test(usr)) {
    comments.push({
      severity: "MAJOR",
      category: "legal-undefined-term",
      summary: "Undefined capitalized term 'Permitted Affiliates'",
      bodyMarkdown:
        "The capitalized term 'Permitted Affiliates' is relied upon in Clauses 2.1 and 7.3 (and flagged in comments) without a corresponding definition in Section 1.",
      quoteExact:
        "Client and its Permitted Affiliates may access and use the Services during the Subscription Term.",
    });
  }

  // 5. Corporate Deck checks
  if (/132%/.test(usr) && /108%/.test(usr)) {
    comments.push({
      severity: "CRITICAL",
      category: "deck-slide-notes-mismatch",
      summary: "Slide-vs-speaker-note NDR metric discrepancy (132% vs 108%)",
      bodyMarkdown:
        "Slide 2 headlines 132% Net Dollar Retention while its speaker notes disclose that excluding churned SMB accounts inflates the figure and true blended NDR is 108%.",
      quoteExact: "Enterprise Retention Metrics",
    });
  }
  if (/deprecated 2021 legacy portal/i.test(usr)) {
    comments.push({
      severity: "MAJOR",
      category: "deck-cherry-picked-baseline",
      summary: "Cherry-picked deprecated 2021 baseline on Slide 3",
      bodyMarkdown:
        "Slide 3 claims a +62% conversion improvement by comparing against a deprecated 2021 legacy portal rather than Q3 2025 performance or industry benchmarks.",
      quoteExact: "Onboarding Conversion Efficiency",
    });
  }

  // 6. RLM Sub-call checks on 500k handbook
  if (/Sub-call Role:/i.test(usr)) {
    if (/\$4,000,000/.test(usr) && /30 days/.test(usr)) {
      return comments; // handled via SubCallOutputSchema below
    }
  }

  return comments;
}

/**
 * Deterministic offline fetch cassette handling both Scholarly APIs (CrossRef, OpenAlex, arXiv, S2)
 * and OpenAI-compatible LLM endpoints for the 8 Golden Corpus fixtures.
 */
export function createCassetteFetch(): FetchLike {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();

    // 1. Scholarly API GET cassettes
    if (url.includes("api.crossref.org/works/10.5555")) {
      return jsonResponse({
        message: {
          title: ["Attention Is All You Need"],
          author: [
            { given: "Ashish", family: "Vaswani" },
            { given: "Noam", family: "Shazeer" },
          ],
          "published-print": { "date-parts": [[2017]] },
          "container-title": [
            "Advances in Neural Information Processing Systems",
          ],
          DOI: "10.5555/3295222.3295349",
        },
      });
    }

    if (url.includes("api.openalex.org/works?search=")) {
      if (url.includes("Deep") && url.includes("Residual")) {
        return jsonResponse({
          results: [
            {
              id: "https://openalex.org/W2194775991",
              title: "Deep Residual Learning for Image Recognition",
              publication_year: 2016,
              authorships: [{ author: { display_name: "Kaiming He" } }],
              primary_location: { source: { display_name: "CVPR" } },
              doi: "https://doi.org/10.1109/CVPR.2016.90",
            },
          ],
        });
      }

      if (url.includes("FlashSparse") || url.includes("Token")) {
        return jsonResponse({
          results: [
            {
              id: "https://openalex.org/W2024001",
              title: "Ring Attention with Blockwise Transformers",
              publication_year: 2024,
              authorships: [{ author: { display_name: "Hao Liu" } }],
              primary_location: { source: { display_name: "ICLR" } },
              doi: "https://doi.org/10.48550/arXiv.2310.01889",
            },
            {
              id: "https://openalex.org/W2024002",
              title: "Mamba-2: Transformers are SSMs",
              publication_year: 2024,
              authorships: [{ author: { display_name: "Tri Dao" } }],
              primary_location: { source: { display_name: "ICML" } },
              doi: "https://doi.org/10.48550/arXiv.2405.21060",
            },
          ],
        });
      }

      return jsonResponse({ results: [] });
    }

    if (url.includes("export.arxiv.org/api/query")) {
      if (url.includes("2401.01234")) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2401.01234v1</id>
    <published>2024-01-03T00:00:00Z</published>
    <title>Sparse Autoencoders for Mechanistic Interpretability</title>
    <summary>We study sparse autoencoders for mechanistic interpretability of language models.</summary>
    <author><name>Alice Researcher</name></author>
  </entry>
</feed>`,
          { status: 200, headers: { "content-type": "application/atom+xml" } },
        );
      }
      return new Response("<feed></feed>", {
        status: 200,
        headers: { "content-type": "application/atom+xml" },
      });
    }

    if (
      url.includes("api.crossref.org/works") ||
      url.includes("api.semanticscholar.org")
    ) {
      return jsonResponse({ results: [], data: [], message: { items: [] } });
    }

    // 2. LLM API POST cassettes
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const parsedBody = JSON.parse(rawBody) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const sys =
      parsedBody.messages?.find((m) => m.role === "system")?.content ?? "";
    const usr =
      parsedBody.messages?.find((m) => m.role === "user")?.content ?? "";

    // Stage 2 Citation Grounding
    if (
      sys.includes("Return found=true only if you locate a verifiable real publication")
    ) {
      return chatJsonCompletion({
        found: false,
        reasoning:
          "No matching publication exists for 'Universal Spectral Bounds for Quantum Transformers' in scholarly databases or web search.",
      });
    }

    // In-text Citation Faithfulness Check
    if (
      sys.includes(
        "Classify faithfulness as SUPPORTED, OVERSTATED, or CONTRADICTED",
      )
    ) {
      return chatJsonCompletion({
        status: "SUPPORTED",
        note: "Manuscript citation accurately references the cited work.",
      });
    }

    // Skeptic verification pass
    if (sys.includes("Adversarial Skeptic")) {
      return chatJsonCompletion({
        verdict: "CONFIRMED",
        reason:
          "Defect is directly substantiated by the extracted excerpt and no appendix/footnote resolves it.",
      });
    }

    // Academic Scout
    if (sys.includes("Academic Historian")) {
      const findings = [];
      if (/Ring Attention with Blockwise Transformers/i.test(usr)) {
        findings.push({
          kind: "MISSING_BASELINE",
          title: "Ring Attention with Blockwise Transformers",
          summary:
            "Recent 2024 distributed long-context baseline omitted from Table 1 comparisons.",
          relevanceNote: "Directly relevant 2024 long-context attention baseline.",
          affectedSections: ["3. Experimental Results and Ablations"],
        });
      }
      if (/Mamba-2: Transformers are SSMs/i.test(usr)) {
        findings.push({
          kind: "MISSING_BASELINE",
          title: "Mamba-2: Transformers are SSMs",
          summary:
            "Recent 2024 sub-quadratic sequence model baseline omitted from evaluations.",
          relevanceNote: "Sub-quadratic long-context competitor from 2024.",
          affectedSections: ["1. Introduction", "3. Experimental Results and Ablations"],
        });
      }
      return chatJsonCompletion({ findings });
    }

    // Corporate Scout
    if (sys.includes("Corporate Risk")) {
      const findings = [];
      if (/\$1,500,000/.test(usr) && /\$150,000/.test(usr)) {
        findings.push({
          kind: "CLAUSE_CONFLICT",
          title: "Conflicting Liability Caps across Clause 4.2 and Schedule C",
          summary:
            "Clause 4.2 caps liability at $1,500,000 while Schedule C Clause 9.1 caps liability at $150,000.",
          relevanceNote: "Direct monetary cap conflict across contract schedules.",
          affectedSections: ["Clause 4.2", "Schedule C Clause 9.1"],
          severity: "CRITICAL",
        });
      }
      if (/132%/.test(usr) && /108%/.test(usr)) {
        findings.push({
          kind: "SLIDE_ALIGNMENT",
          title: "Slide 2 NDR Headline vs Speaker Notes Discrepancy",
          summary:
            "Slide 2 reports 132% NDR while speaker notes reveal true blended NDR is 108%.",
          relevanceNote: "Material metric discrepancy between deck and notes.",
          affectedSections: ["Slide 2"],
          severity: "CRITICAL",
        });
      }
      return chatJsonCompletion({ findings });
    }

    // RLM Root Orchestrator (handles 500k+ token contradiction document deterministically)
    if (sys.includes("RLM Root Orchestrator")) {
      const iterMatch = usr.match(/iteration\s+(\d+)\/(\d+)/i);
      const iterNum = iterMatch ? Number(iterMatch[1]) - 1 : 0;

      if (iterNum === 0) {
        return chatJsonCompletion({
          tool: "grep_regex",
          pattern: "Aggregate Liability Cap is|Key Rotation Interval",
          maxHits: 20,
        });
      }

      if (iterNum === 1) {
        // Parse latest observation JSON from root prompt to read real line numbers
        const obsIdx = usr.lastIndexOf("### Latest Observation");
        const obsSlice = obsIdx >= 0 ? usr.slice(obsIdx) : usr;
        const jsonStart = obsSlice.indexOf("{");
        const jsonEnd = obsSlice.lastIndexOf("}");
        let earlyLine = 1;
        let lateLine = 1;
        if (jsonStart >= 0 && jsonEnd > jsonStart) {
          try {
            const parsed = JSON.parse(obsSlice.slice(jsonStart, jsonEnd + 1)) as {
              hits?: Array<{ line: number; text: string }>;
            };
            const hits = parsed.hits ?? [];
            const earlyHit = hits.find((h) => h.text.includes("$4,000,000"));
            const lateHit = hits.find((h) => h.text.includes("$400,000"));
            if (earlyHit) earlyLine = earlyHit.line;
            if (lateHit) lateLine = lateHit.line;
          } catch {
            // fallback
          }
        }

        return chatJsonCompletion({
          tool: "map_sub_calls",
          maxConcurrency: 2,
          items: [
            {
              id: "inspect_early_baseline",
              role: "verifier",
              instruction:
                "Extract exact Aggregate Liability Cap and Key Rotation Interval from early baseline clause.",
              sliceRef: {
                startLine: Math.max(1, earlyLine - 2),
                endLine: earlyLine + 2,
              },
              reasoningTier: "fast",
            },
            {
              id: "inspect_late_override",
              role: "verifier",
              instruction:
                "Extract exact Aggregate Liability Cap and Key Rotation Interval from Exhibit K override clause.",
              sliceRef: {
                startLine: Math.max(1, lateLine - 2),
                endLine: lateLine + 2,
              },
              reasoningTier: "fast",
            },
          ],
        });
      }

      if (iterNum === 2) {
        return chatJsonCompletion({
          tool: "emit_comment",
          comment: {
            commentId: "rlm_cap_contradiction",
            severity: "CRITICAL",
            category: "rlm-cross-document-contradiction",
            summary:
              "Conflicting Aggregate Liability Cap ($4,000,000 at ~8% vs $400,000 at ~87%)",
            bodyMarkdown:
              "Section 3.2 (~8% into handbook) fixes Vendor Aggregate Liability Cap at $4,000,000, whereas Exhibit K Clause 24.7 (~87% into handbook) restricts it to $400,000.",
            anchorStatus: "UNANCHORED",
            quoteHint: {
              exact:
                "Vendor Aggregate Liability Cap is restricted to $400,000 (Four Hundred Thousand USD)",
            },
            sourceAgents: ["rlm:root"],
            skepticVerdict: "SKIPPED",
          },
        });
      }

      if (iterNum === 3) {
        return chatJsonCompletion({
          tool: "emit_comment",
          comment: {
            commentId: "rlm_rotation_contradiction",
            severity: "MAJOR",
            category: "rlm-security-constant-contradiction",
            summary:
              "Conflicting Key Rotation Interval (30 days in Section 3.2 vs 365 days in Exhibit K)",
            bodyMarkdown:
              "Section 3.2 mandates a maximum Key Rotation Interval of 30 days, while Exhibit K Clause 24.7 relaxes the Key Rotation Interval to 365 days.",
            anchorStatus: "UNANCHORED",
            quoteHint: {
              exact: "Key Rotation Interval is relaxed to 365 days.",
            },
            sourceAgents: ["rlm:root"],
            skepticVerdict: "SKIPPED",
          },
        });
      }

      return chatJsonCompletion({
        tool: "finalize",
        summaryDraft:
          "RLM recursive inspection detected two cross-document contradictions between Section 3.2 (~8%) and Exhibit K (~87%): Liability Cap ($4,000,000 vs $400,000) and Key Rotation Interval (30 days vs 365 days).",
      });
    }

    // RLM Sub-call executor
    if (usr.includes("Sub-call Role:")) {
      if (usr.includes("$4,000,000")) {
        return chatJsonCompletion({
          summary:
            "Section 3.2 specifies Aggregate Liability Cap of $4,000,000 and Key Rotation Interval of 30 days.",
          comments: [],
          scratchpadUpdates: {
            earlyCap: "$4,000,000",
            earlyRotation: "30 days",
          },
        });
      }
      if (usr.includes("$400,000")) {
        return chatJsonCompletion({
          summary:
            "Exhibit K Clause 24.7 specifies Aggregate Liability Cap of $400,000 and Key Rotation Interval of 365 days.",
          comments: [],
          scratchpadUpdates: {
            lateCap: "$400,000",
            lateRotation: "365 days",
          },
        });
      }
      return chatJsonCompletion({
        summary: "No anomalies found in slice.",
        comments: [],
        scratchpadUpdates: {},
      });
    }

    // Synthesizer
    if (sys.includes("Synthesize a clear")) {
      return chatJsonCompletion(
        "# OpenDeepReview Synthesis Report\n\nAll identified issues have been grounded to verbatim document spans and deterministic audits.",
      );
    }

    // Default: Segment Reviewer inspecting <document_excerpt>
    const detected = extractCommentsFromDocumentExcerpt(usr);
    return chatJsonCompletion({ comments: detected }, 320, 140);
  };
}

export function createEvalKeyPoolRouter(options?: {
  live?: boolean;
}): KeyPoolRouter {
  const live = options?.live ?? isLiveEvalEnabled();

  if (live) {
    const openRouterKey = getEnvVar("OPENROUTER_API_KEY");
    const geminiKey = getEnvVar("GEMINI_API_KEY");
    const keys: ProviderKeyEntry[] = [];

    if (geminiKey) {
      keys.push({
        id: "live_gemini",
        provider: "google-ai-studio",
        label: "Live Gemini Free Key",
        apiKey: geminiKey,
        model: "gemini-3.5-flash-lite",
        capabilities: {
          jsonSchema: true,
          thinking: true,
          vision: true,
          maxContextTokens: 1_000_000,
          maxOutputTokens: 8192,
        },
        limits: { rpm: 15, tpm: 250_000, rpd: 1500 },
        priority: 1,
        privacyTier: "MAY_TRAIN",
        roleTags: [
          "segmenter",
          "reviewer",
          "verifier",
          "synthesizer",
          "scout",
          "fast",
        ],
        enabled: true,
        circuitState: "HEALTHY",
      });
    }

    if (openRouterKey) {
      keys.push({
        id: "live_openrouter",
        provider: "openrouter",
        label: "Live OpenRouter Key",
        apiKey: openRouterKey,
        model: "openrouter/free",
        capabilities: {
          jsonSchema: true,
          thinking: false,
          vision: false,
          maxContextTokens: 128_000,
          maxOutputTokens: 4096,
        },
        limits: { rpm: 20, tpm: 200_000, rpd: 50 },
        priority: 2,
        privacyTier: "ZERO_RETENTION",
        roleTags: [
          "segmenter",
          "reviewer",
          "verifier",
          "synthesizer",
          "scout",
          "fast",
        ],
        enabled: true,
        circuitState: "HEALTHY",
      });
    }

    if (keys.length === 0) {
      throw new Error(
        "LIVE_EVAL=1 requires OPENROUTER_API_KEY or GEMINI_API_KEY in environment.",
      );
    }

    return new KeyPoolRouter({ keys });
  }

  const cassetteKeys: ProviderKeyEntry[] = [
    {
      id: "cassette_primary",
      provider: "openrouter",
      label: "Offline Cassette Key",
      apiKey: "sk-cassette-offline",
      model: "openrouter/free",
      capabilities: {
        jsonSchema: true,
        thinking: true,
        vision: false,
        maxContextTokens: 128_000,
        maxOutputTokens: 8192,
      },
      limits: { rpm: 500, tpm: 5_000_000, rpd: 10_000 },
      priority: 1,
      privacyTier: "ZERO_RETENTION",
      roleTags: [
        "segmenter",
        "reviewer",
        "verifier",
        "synthesizer",
        "scout",
        "fast",
      ],
      enabled: true,
      circuitState: "HEALTHY",
    },
  ];

  return new KeyPoolRouter({
    keys: cassetteKeys,
    fetchImpl: createCassetteFetch(),
  });
}
