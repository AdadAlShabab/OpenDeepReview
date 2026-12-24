import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
  extractCitations,
  synthesizeBibtexPatch,
  verifyCitations,
} from "../src/citations/index.js";
import { ingestDocument } from "../src/ingest/index.js";
import { KeyPoolRouter, type FetchLike } from "../src/providers/index.js";
import type { ProviderKeyEntry } from "../src/schemas/index.js";

function makeMockRouter(
  responses: Array<unknown>,
  provider: ProviderKeyEntry["provider"] = "google-ai-studio",
): KeyPoolRouter {
  let idx = 0;
  const keys: ProviderKeyEntry[] = [
    {
      id: "k_verifier",
      provider,
      label: "Mock Verifier",
      apiKey: "sk-test",
      model:
        provider === "google-ai-studio" ? "gemini-3.8-flash" : "openrouter/free",
      capabilities: {
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 4096,
      },
      limits: { rpm: 60, tpm: 500000, rpd: 1000 },
      priority: 1,
      privacyTier: "ZERO_RETENTION",
      roleTags: ["verifier", "fast"],
      enabled: true,
      circuitState: "HEALTHY",
    },
  ];

  const fetchImpl: FetchLike = async () => {
    const body = responses[idx++] ?? { found: false, reasoning: "Not found" };
    if (provider === "google-ai-studio") {
      return new Response(
        JSON.stringify({
          id: `int_${idx}`,
          status: "completed",
          steps: [
            {
              type: "model_output",
              content: [
                {
                  type: "text",
                  text: JSON.stringify(body),
                },
              ],
            },
          ],
          usage: { total_input_tokens: 40, total_output_tokens: 25 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(body) } }],
        usage: { prompt_tokens: 40, completion_tokens: 25 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  return new KeyPoolRouter({ keys, fetchImpl });
}

describe("Two-Stage Citation Extractor & Verifier", () => {
  it("extracts from BibTeX and classifies Valid, Year-off-by-1, Wrong Author/Venue, arXiv, Software URL, and NOT_FOUND", async () => {
    const texInput = `
\\documentclass{article}
\\begin{document}
\\section{Introduction}
Transformers \\cite{vaswani2017attention} revolutionized sequence modeling.
Recent scaling laws \\cite{kaplan2021scaling} and fabricated proofs \\cite{ghost2025hallucinated}.
Code uses PyTorch \\cite{pytorch2024repo}.
\\end{document}
`;
    const bibInput = `
@inproceedings{vaswani2017attention,
  title = {Attention Is All You Need},
  author = {Ashish Vaswani and Noam Shazeer},
  year = {2017},
  booktitle = {NeurIPS},
  doi = {10.5555/3295222.3295349}
}

@article{kaplan2021scaling,
  title = {Scaling Laws for Neural Language Models},
  author = {Jared Kaplan and Sam McCandlish},
  year = {2021},
  journal = {arXiv preprint}
}

@inproceedings{wrongmeta2020bad,
  title = {Deep Residual Learning for Image Recognition},
  author = {Jane Doe and John Smith},
  year = {2016},
  booktitle = {ICML}
}

@article{arxivonly2024new,
  title = {Sparse Autoencoders for Mechanistic Interpretability},
  author = {Alice Researcher},
  year = {2024},
  eprint = {2401.01234},
  archivePrefix = {arXiv}
}

@misc{pytorch2024repo,
  title = {PyTorch Repository},
  author = {PyTorch Team},
  year = {2024},
  url = {https://github.com/pytorch/pytorch}
}

@article{ghost2025hallucinated,
  title = {Completely Nonexistent Quantum Paper on Imaginary Benchmarks},
  author = {Nobody Fictional},
  year = {2025},
  journal = {FakeConf}
}
`;

    const doc = await ingestDocument({
      data: texInput,
      fileName: "paper.tex",
    });

    const zip = new JSZip();
    zip.file("main.tex", texInput);
    zip.file("refs.bib", bibInput);
    const zipBytes = await zip.generateAsync({ type: "uint8array" });

    const bibDoc = await ingestDocument({
      data: zipBytes,
      fileName: "paper.zip",
    });
    expect(bibDoc.bibtexEntries.length).toBe(6);

    const extracted = await extractCitations(bibDoc);
    expect(extracted).toHaveLength(6);
    expect(extracted.find((c) => c.citationKey === "pytorch2024repo")?.entryType).toBe(
      "non_paper",
    );

    const requestedUrls: string[] = [];
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);

      // 1. CrossRef DOI lookup for Vaswani 2017 -> exact OK
      if (url.includes("/crossref/works/10.5555")) {
        return new Response(
          JSON.stringify({
            message: {
              title: ["Attention Is All You Need"],
              author: [
                { given: "Ashish", family: "Vaswani" },
                { given: "Noam", family: "Shazeer" },
              ],
              "published-print": { "date-parts": [[2017]] },
              "container-title": ["Advances in Neural Information Processing Systems"],
              DOI: "10.5555/3295222.3295349",
            },
          }),
          { status: 200 },
        );
      }

      // 2. OpenAlex search for Kaplan -> year 2020 (off by 1 from 2021) -> MINOR_MISMATCH
      if (url.includes("openalex.org/works?search=") && url.includes("Scaling")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "https://openalex.org/W123",
                title: "Scaling Laws for Neural Language Models",
                publication_year: 2020,
                authorships: [{ author: { display_name: "Jared Kaplan" } }],
                primary_location: { source: { display_name: "arXiv" } },
              },
            ],
          }),
          { status: 200 },
        );
      }

      // 3. OpenAlex search for ResNet with wrong author & venue -> MAJOR_MISMATCH
      if (url.includes("openalex.org/works?search=") && url.includes("Residual")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "https://openalex.org/W456",
                title: "Deep Residual Learning for Image Recognition",
                publication_year: 2016,
                authorships: [{ author: { display_name: "Kaiming He" } }],
                primary_location: { source: { display_name: "CVPR" } },
                doi: "https://doi.org/10.1109/CVPR.2016.90",
              },
            ],
          }),
          { status: 200 },
        );
      }

      // 4. arXiv lookup for 2401.01234 -> OK
      if (url.includes("/arxiv/api/query?id_list=2401.01234")) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2401.01234v1</id>
    <published>2024-01-03T00:00:00Z</published>
    <title>Sparse Autoencoders for Mechanistic Interpretability</title>
    <summary>We study sparse autoencoders for mechanistic interpretability.</summary>
    <author><name>Alice Researcher</name></author>
  </entry>
</feed>`,
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ results: [], data: [] }), { status: 200 });
    };

    const reports = await verifyCitations(extracted, {
      fetchImpl: mockFetch,
      proxyBaseUrl: "https://proxy.example.dev",
      sleepMs: async () => {},
    });

    expect(reports).toHaveLength(6);
    expect(reports[0].finalVerdict).toBe("OK");
    expect(reports[0].firstAuthorFamilyNameMatch).toBe(true);
    expect(reports[0].retrievedBibtex).toContain("@inproceedings{vaswani2017attention");

    expect(reports[1].finalVerdict).toBe("MINOR_MISMATCH");
    expect(reports[2].finalVerdict).toBe("MAJOR_MISMATCH");
    expect(reports[2].firstAuthorFamilyNameMatch).toBe(false);

    expect(reports[3].finalVerdict).toBe("OK");
    expect(reports[3].sourceUrls.some((u) => u.includes("arxiv.org"))).toBe(true);

    expect(reports[4].entryType).toBe("non_paper");
    expect(reports[4].finalVerdict).toBe("SKIPPED");

    expect(reports[5].finalVerdict).toBe("NOT_FOUND");

    // Verify proxy routing for crossref/s2/arxiv
    expect(
      requestedUrls.some((u) =>
        u.startsWith("https://proxy.example.dev/v1/proxy/scholar/crossref/"),
      ),
    ).toBe(true);
    expect(
      requestedUrls.some((u) =>
        u.startsWith("https://proxy.example.dev/v1/proxy/scholar/arxiv/"),
      ),
    ).toBe(true);

    const bibPatch = synthesizeBibtexPatch(reports);
    expect(bibPatch).toContain("@inproceedings{vaswani2017attention");
    expect(bibPatch).toContain("@article{kaplan2021scaling");
    expect(doc.docId).toBeTruthy();
  });

  it("runs Stage 2 Search Grounding (VERIFIED_BY_SEARCH vs HALLUCINATED) and in-text faithfulness check", async () => {
    const md = [
      "# Related Work",
      "",
      "Prior work [1] proved that linear models always outperform deep transformers on ImageNet.",
      "Workshop notes [2] exist only on a lab website.",
      "",
      "## References",
      "[1] J. Smith. \"Linear Models Rule Vision.\" In NeurIPS, 2022.",
      "[2] A. Ghost. \"Fabricated Paper That Does Not Exist.\" In ICML, 2025.",
    ].join("\n");

    const doc = await ingestDocument({ data: md, fileName: "faith.md" });
    const extracted = await extractCitations(doc);
    expect(extracted).toHaveLength(2);

    // Stage 1 finds paper [1] on OpenAlex; paper [2] unresolved -> Stage 2 marks HALLUCINATED
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("openalex.org/works?search=") && url.includes("Linear")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "https://openalex.org/W999",
                title: "Linear Models Rule Vision",
                publication_year: 2022,
                authorships: [{ author: { display_name: "J. Smith" } }],
                primary_location: {
                  source: { display_name: "NeurIPS" },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [], data: [], message: { items: [] } }), {
        status: 200,
      });
    };

    const router = makeMockRouter([
      // Faithfulness check for [1] -> CONTRADICTED
      {
        status: "CONTRADICTED",
        note: "Paper [1] only studies tabular benchmarks, not ImageNet superiority.",
      },
      // Stage 2 search grounding for [2] -> HALLUCINATED
      {
        found: false,
        reasoning: "No matching publication found across scholarly indexes or web.",
      },
    ]);

    const reports = await verifyCitations(extracted, {
      fetchImpl: mockFetch,
      router,
      enableSearchGrounding: true,
      checkFaithfulness: true,
      doc,
      sleepMs: async () => {},
    });

    expect(reports[0].finalVerdict).toBe("OK");
    expect(reports[0].faithfulnessStatus).toBe("CONTRADICTED");
    expect(reports[0].faithfulnessNote).toContain("tabular benchmarks");

    expect(reports[1].finalVerdict).toBe("HALLUCINATED");

    // Also test VERIFIED_BY_SEARCH when Stage 2 finds an entry
    const doc2 = await ingestDocument({
      data: "# Intro\nSee [1].\n\n## References\n[1] M. Doe. \"Unindexed Technical Report.\" 2023.",
      fileName: "stage2-found.md",
    });
    const ext2 = await extractCitations(doc2);
    const routerFound = makeMockRouter([
      {
        found: true,
        title: "Unindexed Technical Report",
        authors: ["M. Doe"],
        year: 2023,
        venue: "Technical Report",
        url: "https://example.org/tech-report",
        reasoning: "Found on institutional technical report archive.",
      },
    ]);

    const reports2 = await verifyCitations(ext2, {
      fetchImpl: async () =>
        new Response(JSON.stringify({ results: [], data: [], message: { items: [] } }), {
          status: 200,
        }),
      router: routerFound,
      enableSearchGrounding: true,
      sleepMs: async () => {},
    });

    expect(reports2[0].finalVerdict).toBe("VERIFIED_BY_SEARCH");
    expect(reports2[0].sourceUrls).toContain("https://example.org/tech-report");
    expect(reports2[0].retrievedBibtex).toContain("Unindexed Technical Report");
  });

  it("returns NOT_FOUND instead of HALLUCINATED when enableSearchGrounding=true but no enabled Gemini key exists", async () => {
    const doc = await ingestDocument({
      data: '# Intro\nSee [1].\n\n## References\n[1] A. Ghost. "Unmatched Without Gemini." 2025.',
      fileName: "no-gemini-guard.md",
    });
    const extracted = await extractCitations(doc);

    let llmCalls = 0;
    const openRouterRouter = new KeyPoolRouter({
      keys: [
        {
          id: "k_or_only",
          provider: "openrouter",
          label: "OpenRouter Only",
          apiKey: "sk-or",
          model: "openrouter/free",
          capabilities: {
            jsonSchema: true,
            thinking: false,
            vision: false,
            maxContextTokens: 128000,
            maxOutputTokens: 4096,
          },
          limits: { rpm: 60, tpm: 500000, rpd: 1000 },
          priority: 1,
          privacyTier: "ZERO_RETENTION",
          roleTags: ["verifier", "fast"],
          enabled: true,
          circuitState: "HEALTHY",
        },
      ],
      fetchImpl: async () => {
        llmCalls += 1;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    found: false,
                    reasoning: "Cannot search web.",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }),
          { status: 200 },
        );
      },
    });

    const reports = await verifyCitations(extracted, {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ results: [], data: [], message: { items: [] } }),
          { status: 200 },
        ),
      router: openRouterRouter,
      enableSearchGrounding: true,
      sleepMs: async () => {},
    });

    expect(reports).toHaveLength(1);
    expect(reports[0].finalVerdict).toBe("NOT_FOUND");
    expect(llmCalls).toBe(0);
  });
});
