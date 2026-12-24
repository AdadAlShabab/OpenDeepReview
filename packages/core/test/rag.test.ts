import { describe, expect, it, vi } from "vitest";
import { ingestDocument } from "../src/ingest/index.js";
import {
  HybridRagStore,
  chunkDocumentHierarchically,
  createBm25OnlyEmbedder,
  createByokApiEmbedder,
  createCallbackEmbedder,
} from "../src/rag/index.js";
import {
  CrossRefGraphSchema,
  HierarchicalChunkSchema,
  RagEvidenceCardSchema,
  RagSnapshotSchema,
  type NormalizedDocument,
} from "../src/schemas/index.js";

/**
 * Deterministic semantic-hash bag-of-concepts embedder for testing Hybrid RAG
 * (BM25 + vector cosine + RRF) completely offline with realistic synonym/topic vectors.
 */
const CONCEPT_GROUPS: RegExp[][] = [
  [/indemnity|cap|ceiling|liability|uncapped|breach|damages/i],
  [/footnote|exception|notwithstanding|carve-out|carveout|override/i],
  [/latency|throughput|p99|benchmark|table\s+4|ms/i],
  [/convergence|lemma|theorem|bound|eigenvalue|lipschitz|proof/i],
  [/termination|notice|cure|breach|remedy|section\s+8\.3/i],
  [/retention|audit|logging|encryption|aes-gcm|pbkdf2/i],
  [/confidential|proprietary|nda|disclosure|defined\s+term/i],
  [/pricing|revenue|ebitda|margin|quarter|yoy|fiscal/i],
  [/governance|board|approval|quorum|voting/i],
  [/subprocessor|gdpr|dpa|transfer|scc|eu/i],
  [/transformer|attention|kv-cache|quantization|fp8/i],
  [/citation|bibtex|reference|hallucinated|doi/i],
];

function deterministicConceptEmbed(text: string): number[] {
  const dim = 32;
  const vec = new Array<number>(dim).fill(0);

  // Concept dimensions (0..11)
  for (let c = 0; c < CONCEPT_GROUPS.length; c++) {
    for (const re of CONCEPT_GROUPS[c]) {
      if (re.test(text)) {
        vec[c] += 2.0;
      }
    }
  }

  // Character trigram hashing into remaining dimensions (12..31)
  const clean = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
  const words = clean.split(/\s+/).filter((w) => w.length >= 3);
  for (const word of words) {
    let h = 2166136261;
    for (let i = 0; i < word.length; i++) {
      h ^= word.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const bucket = 12 + (Math.abs(h) % (dim - 12));
    vec[bucket] += 0.4;
  }

  const norm = Math.sqrt(vec.reduce((sum, x) => sum + x * x, 0)) || 1;
  return vec.map((x) => x / norm);
}

function makeDocFromMarkdown(
  markdown: string,
  overrides: Partial<NormalizedDocument> = {},
): NormalizedDocument {
  const lines = markdown.split("\n");
  return {
    docId: "doc_test_1",
    versionNumber: 1,
    sha256: "abc123def456",
    title: "Test Document",
    format: "markdown",
    fileName: "test-doc.md",
    byteSize: Buffer.byteLength(markdown, "utf8"),
    lineCount: lines.length,
    estimatedTokens: Math.ceil(markdown.length / 4),
    rawText: markdown,
    markdownIR: markdown,
    sourceSpanMap: [
      {
        mdStartLine: 1,
        mdEndLine: lines.length,
        location: {
          kind: "text",
          firstLine: 1,
          lastLine: lines.length,
          quotedLinePreview: lines.slice(0, 2).join(" ").slice(0, 120),
        },
      },
    ],
    sections: [],
    tables: [],
    rawReferences: [],
    bibtexEntries: [],
    definedTerms: [],
    labels: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("M3a-RAG Chunker & Cross-Reference Graph", () => {
  it("keeps atomic GFM tables, theorems/proofs, fenced code, and numbered clauses unsplit", () => {
    const markdown = [
      "---",
      'title: "Atomic Blocks Spec"',
      'format: "markdown"',
      "---",
      "",
      "# 1. Analysis",
      "",
      "Introductory discussion referencing Table 1 and Theorem 1.",
      "",
      "| Model | Accuracy | Latency (ms) | Parameters |",
      "| --- | --- | --- | --- |",
      "| Baseline-A | 81.2% | 42.1 | 7B |",
      "| Proposed-B | 92.7% | 19.4 | 7B |",
      "| Ablation-C | 88.5% | 23.0 | 7B |",
      "",
      "\\begin{theorem}[Stability Bound]",
      "Let $L$ be the Lipschitz constant of the residual operator.",
      "Then every iterate satisfies $\\|x_{k+1} - x^*\\| \\le \\rho^k \\|x_0 - x^*\\|$ with $\\rho < 1$.",
      "\\end{theorem}",
      "",
      "\\begin{proof}",
      "Applying Cauchy-Schwarz and the contraction mapping step across all $k \\ge 0$ yields the bound.",
      "Summing the geometric tail completes the proof.",
      "\\end{proof}",
      "",
      "[THEOREM]",
      "Every bounded monotone sequence in R converges to its supremum.",
      "[/THEOREM]",
      "",
      "```typescript",
      "export function verifyInvariant(values: number[]): boolean {",
      "  const total = values.reduce((a, b) => a + b, 0);",
      "  return Number.isFinite(total) && total >= 0;",
      "}",
      "```",
      "",
      "8.3 Limitation of Liability. Provider's aggregate liability under this Agreement shall not exceed the Indemnity Cap, except for breaches of confidentiality obligations or willful misconduct.",
      "",
      "8.4 Survival. Sections 8.1 through 8.3 shall survive termination for a period of three (3) years.",
    ].join("\n");

    const doc = makeDocFromMarkdown(markdown);
    const { chunks } = chunkDocumentHierarchically(doc, {
      childMinTokens: 40,
      childMaxTokens: 70,
    });

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(() => HierarchicalChunkSchema.parse(chunk)).not.toThrow();
    }

    const children = chunks.filter((c) => !c.isParent);
    const parents = chunks.filter((c) => c.isParent);
    expect(parents.length).toBeGreaterThanOrEqual(1);
    for (const child of children) {
      expect(parents.some((p) => p.chunkId === child.parentId)).toBe(true);
    }

    const tableChunk = children.find((c) => c.blockType === "table");
    expect(tableChunk).toBeDefined();
    expect(tableChunk?.text).toContain("| Baseline-A | 81.2% | 42.1 | 7B |");
    expect(tableChunk?.text).toContain("| Ablation-C | 88.5% | 23.0 | 7B |");

    const theoremChunks = children.filter((c) => c.blockType === "theorem");
    expect(theoremChunks.length).toBe(2);
    expect(theoremChunks[0].text).toContain("\\begin{theorem}");
    expect(theoremChunks[0].text).toContain("\\end{theorem}");
    expect(theoremChunks[1].text).toContain("[THEOREM]");
    expect(theoremChunks[1].text).toContain("[/THEOREM]");

    const proofChunk = children.find((c) => c.blockType === "proof");
    expect(proofChunk).toBeDefined();
    expect(proofChunk?.text).toContain("\\begin{proof}");
    expect(proofChunk?.text).toContain("\\end{proof}");

    const codeChunk = children.find((c) => c.blockType === "code");
    expect(codeChunk).toBeDefined();
    expect(codeChunk?.text).toContain("export function verifyInvariant");
    expect(codeChunk?.text).toContain("```");

    const clauseChunks = children.filter((c) => c.blockType === "clause");
    expect(clauseChunks.length).toBe(2);
    expect(clauseChunks[0].text).toContain("8.3 Limitation of Liability.");
    expect(clauseChunks[0].text).toContain("willful misconduct.");
  });

  it("handles blockquote theorems/proofs from LaTeX IR without misclassifying prose starting with 'Definition'", () => {
    const markdown = [
      "# 1. Formalism",
      "",
      "Definition of throughput in distributed queues depends on arrival rate.",
      "",
      "> **Theorem 1 (Convergence).** Under bounded variance,",
      "> the iterates converge almost surely.",
      "",
      "> **Proof.** Follows from Robbins-Monro.",
      "> QED.",
    ].join("\n");

    const doc = makeDocFromMarkdown(markdown);
    const { chunks } = chunkDocumentHierarchically(doc, {
      childMinTokens: 20,
      childMaxTokens: 40,
    });
    const children = chunks.filter((c) => !c.isParent);
    expect(children.some((c) => c.blockType === "prose" && c.text.includes("Definition of throughput"))).toBe(true);
    expect(children.some((c) => c.blockType === "theorem" && c.text.includes("Robbins-Monro") === false && c.text.includes("Theorem 1 (Convergence)"))).toBe(true);
    expect(children.some((c) => c.blockType === "proof" && c.text.includes("Robbins-Monro") && c.text.includes("QED."))).toBe(true);
  });

  it("splits > 1,200-token GFM tables by data rows while repeating header + separator rows in every slice", () => {
    const header = "| RowID | MetricName | Region | RevenueUSD | Notes |";
    const separator = "| --- | --- | --- | --- | --- |";
    const rows: string[] = [];
    for (let i = 1; i <= 75; i++) {
      rows.push(
        `| R-${String(i).padStart(3, "0")} | Enterprise Cloud Subscription Tier ${i} | EMEA-North-${i % 5} | $${(i * 12500).toLocaleString("en-US")} | Verified quarterly billing settlement line item ${i} |`,
      );
    }
    const markdown = ["# Financial Appendix", "", header, separator, ...rows].join(
      "\n",
    );
    const doc = makeDocFromMarkdown(markdown);
    expect(doc.estimatedTokens).toBeGreaterThan(1200);

    const { chunks } = chunkDocumentHierarchically(doc);
    const tableSlices = chunks.filter(
      (c) => !c.isParent && c.blockType === "table",
    );

    expect(tableSlices.length).toBeGreaterThan(1);
    for (const slice of tableSlices) {
      const sliceLines = slice.text.split("\n");
      expect(sliceLines[0]).toBe(header);
      expect(sliceLines[1]).toBe(separator);
      expect(sliceLines.length).toBeGreaterThan(2);
      expect(slice.tokenEstimate).toBeLessThanOrEqual(1200);
    }

    // Ensure all 75 rows are preserved across slices without loss or mid-row splitting
    const combinedDataRows = tableSlices.flatMap((s) =>
      s.text.split("\n").slice(2),
    );
    expect(combinedDataRows.length).toBe(75);
    expect(combinedDataRows[0]).toContain("R-001");
    expect(combinedDataRows[74]).toContain("R-075");
  });

  it("produces ~1,500–3,000 token parent sections and ~350–500 token overlapping child chunks", () => {
    const paragraphs: string[] = ["# 1. Overview"];
    for (let s = 1; s <= 4; s++) {
      paragraphs.push(`## 1.${s} Subsystem ${s}`);
      for (let p = 0; p < 12; p++) {
        paragraphs.push(
          `Sentence one of paragraph ${s}.${p} explains architectural telemetry and deterministic ingestion guarantees for large academic manuscripts. Sentence two elaborates on memory bounds, zero-server retention, and reproducible verification checks across multi-page artifacts.`,
        );
      }
    }
    const markdown = paragraphs.join("\n\n");
    const doc = makeDocFromMarkdown(markdown);

    const { chunks } = chunkDocumentHierarchically(doc);
    const parents = chunks.filter((c) => c.isParent);
    const children = chunks.filter((c) => !c.isParent);

    expect(parents.length).toBeGreaterThanOrEqual(2);
    for (const p of parents.slice(0, -1)) {
      expect(p.tokenEstimate).toBeGreaterThanOrEqual(1200);
      expect(p.tokenEstimate).toBeLessThanOrEqual(3100);
    }

    expect(children.length).toBeGreaterThan(6);
    for (const c of children) {
      expect(c.tokenEstimate).toBeLessThanOrEqual(520);
    }

    // Verify overlap between consecutive prose children within the same parent
    const proseInFirstParent = children.filter(
      (c) => c.parentId === parents[0].chunkId && c.blockType === "prose",
    );
    expect(proseInFirstParent.length).toBeGreaterThan(2);
    const firstWords = proseInFirstParent[0].text.split(/\s+/);
    const tailSnippet = firstWords.slice(-6).join(" ");
    expect(proseInFirstParent[1].text).toContain(tailSnippet);
  });

  it("builds CrossRefGraph linking Table 4, Lemma 2.1, Section 8.3, and defined terms", async () => {
    const filler = Array.from(
      { length: 24 },
      (_, idx) =>
        `Background narrative paragraph ${idx + 1} discussing standard system invariants and baseline evaluation methodology without naming specific cross-referenced entities.`,
    ).join("\n\n");

    const markdown = [
      "# 1. Definitions",
      "",
      '"Indemnity Cap" means an aggregate monetary limit equal to two times (2x) the annual subscription fees paid during the preceding twelve months.',
      "",
      filler,
      "",
      "# 2. Theoretical Analysis",
      "",
      "\\begin{lemma}[Contraction Property]",
      "\\label{lem:contraction}",
      "Lemma 2.1: Under step size $\\eta < 1/L$, the gradient norm decays geometrically.",
      "\\end{lemma}",
      "",
      filler,
      "",
      "# 4. Empirical Evaluation",
      "",
      "**Table 4.** Ablation results comparing sparse and dense retrieval pipelines.",
      "",
      "| Pipeline | Recall@5 | Latency |",
      "| --- | --- | --- |",
      "| BM25-only | 0.72 | 3 ms |",
      "| Hybrid+XRef | 0.96 | 9 ms |",
      "",
      filler,
      "",
      "# 8. Legal Terms",
      "",
      "## 8.3 Indemnification and Remedies",
      "",
      "8.3 Customer recovery for third-party IP claims is governed exclusively by the Indemnity Cap unless waived in writing.",
      "",
      filler,
      "",
      "# 9. Summary of Claims",
      "",
      "As shown in Table 4 and proved by Lemma 2.1 (see \\ref{lem:contraction}), our hybrid engine meets latency SLOs; furthermore, pursuant to Section 8.3, maximum exposure is bounded by the Indemnity Cap.",
    ].join("\n");

    const doc = await ingestDocument({
      data: markdown,
      fileName: "crossref-fixture.md",
      format: "markdown",
    });

    const { chunks, crossRefGraph } = chunkDocumentHierarchically(doc);
    expect(() => CrossRefGraphSchema.parse(crossRefGraph)).not.toThrow();

    const children = chunks.filter((c) => !c.isParent);

    expect(crossRefGraph.definitions["Table 4"]).toBeDefined();
    expect(crossRefGraph.definitions["Lemma 2.1"]).toBeDefined();
    expect(crossRefGraph.definitions["lem:contraction"]).toBeDefined();
    expect(crossRefGraph.definitions["Section 8.3"]).toBeDefined();
    expect(crossRefGraph.definitions["Indemnity Cap"]).toBeDefined();

    const summaryChunk = children.find((c) =>
      c.text.includes("As shown in Table 4 and proved by Lemma 2.1"),
    );
    expect(summaryChunk).toBeDefined();
    const targets = crossRefGraph.edges[summaryChunk!.chunkId] ?? [];

    expect(targets).toContain(crossRefGraph.definitions["Table 4"]);
    expect(targets).toContain(crossRefGraph.definitions["Lemma 2.1"]);
    expect(targets).toContain(crossRefGraph.definitions["Section 8.3"]);
    expect(targets).toContain(crossRefGraph.definitions["Indemnity Cap"]);
  });
});

describe("M3a-RAG Embedders", () => {
  it("createBm25OnlyEmbedder returns null without network calls", async () => {
    const embedder = createBm25OnlyEmbedder();
    expect(embedder.mode).toBe("bm25-only");
    expect(await embedder.embed(["hello", "world"])).toBeNull();
  });

  it("createCallbackEmbedder supports batching and custom WebGPU/WASM callbacks", async () => {
    const calls: string[][] = [];
    const embedder = createCallbackEmbedder({
      mode: "local-transformers",
      model: "Xenova/all-MiniLM-L6-v2",
      dimensions: 32,
      batchSize: 2,
      embed: async (batch) => {
        calls.push(batch);
        return batch.map((t) => deterministicConceptEmbed(t));
      },
    });

    const vecs = await embedder.embed(["one", "two", "three"]);
    expect(calls).toEqual([["one", "two"], ["three"]]);
    expect(vecs?.length).toBe(3);
    expect(vecs?.[0].length).toBe(32);
  });

  it("createByokApiEmbedder calls Gemini and OpenAI-compatible embedding APIs", async () => {
    const geminiFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          embeddings: [{ values: [0.1, 0.2, 0.3] }, { values: [0.4, 0.5, 0.6] }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const geminiEmbedder = createByokApiEmbedder({
      provider: "google-ai-studio",
      apiKey: "AIza-test",
      model: "gemini-embedding-001",
      useProxy: false,
      fetchImpl: geminiFetch,
    });
    const gVecs = await geminiEmbedder.embed(["alpha", "beta"]);
    expect(gVecs).toEqual([
      [0.1, 0.2, 0.3],
      [0.4, 0.5, 0.6],
    ]);
    expect(geminiFetch).toHaveBeenCalledTimes(1);

    const openaiFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0.9, 0.8] },
            { index: 0, embedding: [0.1, 0.2] },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const openaiEmbedder = createByokApiEmbedder({
      provider: "custom",
      apiKey: "sk-custom",
      baseUrl: "https://embeddings.example.com/v1",
      model: "text-embedding-3-small",
      useProxy: false,
      fetchImpl: openaiFetch,
    });
    const oVecs = await openaiEmbedder.embed(["first", "second"]);
    expect(oVecs).toEqual([
      [0.1, 0.2],
      [0.9, 0.8],
    ]);
    expect(openaiFetch).toHaveBeenCalledTimes(1);
  });
});

describe("M3a-RAG HybridRagStore Recall & Snapshot Round-Trip", () => {
  function buildLongCrossRefFixture(): NormalizedDocument {
    const lines: string[] = [
      "---",
      'title: "Enterprise Master Services & Architecture Specification"',
      'format: "pdf"',
      "---",
      "",
    ];
    const sourceSpanMap: NormalizedDocument["sourceSpanMap"] = [];

    const addPageBlock = (pageNum: number, blockLines: string[], blockType = "prose") => {
      lines.push(`<!-- page:${pageNum} -->`);
      const start = lines.length + 1;
      lines.push(...blockLines);
      const end = lines.length;
      lines.push("");
      sourceSpanMap.push({
        mdStartLine: start,
        mdEndLine: end,
        blockType,
        location: {
          kind: "pdf",
          pageNumber: pageNum,
          quoteSelector: { exact: blockLines[0].slice(0, 80) },
          boundingBoxes: [{ left: 0.1, top: 0.2, right: 0.9, bottom: 0.3 }],
        },
      });
    };

    // Page 2-5: Early claims & definitions
    addPageBlock(2, [
      "# 1. Commercial Liability Overview",
      "",
      "1.1 General Warranty Ceiling. Standard vendor liability for service interruptions is limited to $500,000, subject to Footnote 14.",
    ]);
    addPageBlock(4, [
      "# 2. Key Defined Terms",
      "",
      '"Indemnity Cap" means an amount equal to fees paid in the prior 12 months, subject to Exhibit B.',
    ]);
    addPageBlock(6, [
      "# 3. Data Security Warranty",
      "",
      "3.2 Cyber Incident Coverage. Vendor guarantees encrypted storage in Section 8.3 and caps breach exposure unless Footnote 14 applies.",
    ]);

    // Pages 7..79: Dense distractor pages
    for (let p = 7; p <= 79; p++) {
      addPageBlock(p, [
        `# ${p}. Operational Appendix ${p}`,
        "",
        `Routine quarterly compliance procedure ${p} covers workspace provisioning, standard UI state transitions, and regional backup schedules without modifying liability caps, benchmark tables, or cryptographic proofs.`,
      ]);
    }

    // Pages 80..85: Cross-referenced needles
    addPageBlock(80, [
      "# 8. Security Controls & Theorems",
      "",
      "## 8.3 Audit Logging & Key Rotation",
      "",
      "8.3 All customer encryption keys must rotate every 90 days using PBKDF2-SHA256 with 600,000 iterations and AES-GCM 256-bit wrapping.",
    ], "clause");

    addPageBlock(81, [
      "**Table 4.** Production RAG Latency and Recall Benchmarks.",
      "",
      "| Mode | Recall@5 | P99 Latency |",
      "| --- | --- | --- |",
      "| BM25 | 0.74 | 4.2 ms |",
      "| Hybrid-XRef | 0.95 | 11.8 ms |",
    ], "table");

    addPageBlock(82, [
      "\\begin{lemma}[Error Decay]",
      "Lemma 2.1: Provided spectral radius $\\rho(A) < 1$, residual error decays exponentially at rate $O(\\rho^k)$.",
      "\\end{lemma}",
    ], "theorem");

    addPageBlock(83, [
      "Exhibit B: Notwithstanding the standard Indemnity Cap, third-party intellectual property infringement claims carry an elevated $10,000,000 super-cap.",
    ]);

    addPageBlock(84, [
      "Footnote 14: Notwithstanding Section 1.1 or Section 3.2, unauthorized disclosure of unencrypted PII or ransomware data breach is completely uncapped and excluded from any ceiling.",
    ], "footnote");

    addPageBlock(85, [
      "# 9. Governance & Subprocessors",
      "",
      "9.1 EU Subprocessor Transfers. Standard Contractual Clauses (SCCs) in Section 9.2 apply whenever telemetry leaves EEA regions, see Table 4 for latency.",
    ], "clause");

    const markdownIR = lines.join("\n");
    return makeDocFromMarkdown(markdownIR, {
      docId: "doc_85p_needle",
      format: "pdf",
      pageCount: 85,
      sourceSpanMap,
    });
  }

  it("achieves >= 90% recall@5 with Hybrid BM25+Vector + 1-hop cross-ref expansion and supports filters/promotion", async () => {
    const doc = buildLongCrossRefFixture();
    const embedder = createCallbackEmbedder({
      mode: "local-transformers",
      model: "mock-concept-32d",
      dimensions: 32,
      embed: async (texts) => texts.map(deterministicConceptEmbed),
    });

    const store = await HybridRagStore.build({
      doc,
      embedder,
      chunkOptions: { childMinTokens: 60, childMaxTokens: 160 },
    });

    const evalSet: Array<{
      queries: string | string[];
      expectedNeedleSubstring: string;
      expectCrossRef?: boolean;
    }> = [
      {
        // Multi-query targeting page 6 claim -> 1-hop to page 84 Footnote 14!
        queries: [
          "Data Security Warranty breach exposure Section 3.2",
          "unauthorized disclosure PII uncapped ceiling",
        ],
        expectedNeedleSubstring: "Footnote 14:",
      },
      {
        // Query mentioning only page 2 claim -> must 1-hop expand to Footnote 14 on page 84!
        queries: "General Warranty Ceiling $500,000 service interruptions",
        expectedNeedleSubstring: "Footnote 14:",
        expectCrossRef: true,
      },
      {
        // Query on Indemnity Cap (page 4) -> 1-hop expand to Exhibit B on page 83
        queries: "Indemnity Cap prior 12 months fees paid",
        expectedNeedleSubstring: "Exhibit B:",
        expectCrossRef: true,
      },
      {
        // Query on Section 3.2 -> 1-hop expand to Section 8.3 key rotation on page 80
        queries: "Cyber Incident Coverage Vendor guarantees encrypted storage",
        expectedNeedleSubstring: "PBKDF2-SHA256",
        expectCrossRef: true,
      },
      {
        queries: ["Table 4", "Production RAG Latency P99"],
        expectedNeedleSubstring: "11.8 ms",
      },
      {
        queries: "Lemma 2.1 spectral radius residual error exponential decay",
        expectedNeedleSubstring: "Lemma 2.1:",
      },
      {
        queries: "90 days key rotation AES-GCM 256-bit wrapping",
        expectedNeedleSubstring: "600,000 iterations",
      },
      {
        queries: "third-party IP infringement super-cap $10,000,000",
        expectedNeedleSubstring: "Exhibit B:",
      },
      {
        queries: "EU Subprocessor Transfers Standard Contractual Clauses EEA",
        expectedNeedleSubstring: "9.1 EU Subprocessor Transfers",
      },
      {
        queries: ["Section 9.1 telemetry EEA", "latency benchmark Table 4"],
        expectedNeedleSubstring: "Hybrid-XRef",
      },
    ];

    let hits = 0;
    for (const testCase of evalSet) {
      const cards = await store.retrieveEvidence(testCase.queries, {
        topK: 5,
        expandCrossRef: true,
        mode: "hybrid",
      });
      expect(cards.length).toBeGreaterThan(0);
      expect(cards.length).toBeLessThanOrEqual(5);
      for (const card of cards) {
        expect(() => RagEvidenceCardSchema.parse(card)).not.toThrow();
      }

      const matched = cards.find((c) =>
        c.excerpt.includes(testCase.expectedNeedleSubstring),
      );
      if (matched) {
        hits++;
        if (testCase.expectCrossRef) {
          // Verify either expanded via cross-ref or directly retrieved from page 80-84
          expect(matched.location?.kind).toBe("pdf");
        }
      }
    }

    const recallAt5 = hits / evalSet.length;
    expect(recallAt5).toBeGreaterThanOrEqual(0.9);

    // Check explicit blockTypes filter & parent promotion & maxEvidenceTokens
    const tableOnly = await store.retrieveEvidence("Latency Recall", {
      topK: 5,
      blockTypes: ["table"],
      expandCrossRef: false,
    });
    expect(tableOnly.length).toBeGreaterThanOrEqual(1);
    expect(tableOnly.every((c) => c.blockType === "table")).toBe(true);

    const promoted = await store.retrieveEvidence("Footnote 14 PII uncapped", {
      topK: 3,
      promoteToParent: true,
      maxEvidenceTokens: 4000,
    });
    expect(promoted.length).toBeGreaterThanOrEqual(1);
    expect(promoted[0].parentChunkId).toBeDefined();
    expect(promoted[0].location?.kind).toBe("pdf");
  });

  it("serializes and restores snapshot in < 200 ms without calling embedder.embed again", async () => {
    const doc = buildLongCrossRefFixture();
    const embedSpy = vi.fn(async (texts: string[]) =>
      texts.map(deterministicConceptEmbed),
    );
    const buildEmbedder = createCallbackEmbedder({
      mode: "local-transformers",
      model: "mock-concept-32d",
      dimensions: 32,
      embed: embedSpy,
    });

    const store = await HybridRagStore.build({
      doc,
      embedder: buildEmbedder,
      chunkOptions: { childMinTokens: 80, childMaxTokens: 180 },
    });

    const buildCalls = embedSpy.mock.calls.length;
    expect(buildCalls).toBeGreaterThan(0);

    const snapshot = store.serializeSnapshot();
    expect(() => RagSnapshotSchema.parse(snapshot)).not.toThrow();

    // Restore using a fresh embedder spy and verify embedder.embed is NOT invoked during restoreSnapshot
    const restoreSpy = vi.fn(async (texts: string[]) =>
      texts.map(deterministicConceptEmbed),
    );
    const restoreEmbedder = createCallbackEmbedder({
      mode: "local-transformers",
      model: "mock-concept-32d",
      dimensions: 32,
      embed: restoreSpy,
    });

    const t0 = performance.now();
    const restored = await HybridRagStore.restoreSnapshot(snapshot, {
      embedder: restoreEmbedder,
      sourceSpanMap: doc.sourceSpanMap,
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(200);
    expect(restoreSpy).not.toHaveBeenCalled();

    // Querying restored store only embeds the query (1 call), never the document chunks
    const results = await restored.retrieveEvidence("PBKDF2-SHA256 AES-GCM", {
      topK: 3,
      mode: "hybrid",
    });
    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(restoreSpy.mock.calls[0][0]).toEqual(["PBKDF2-SHA256 AES-GCM"]);
    expect(results.some((r) => r.excerpt.includes("600,000 iterations"))).toBe(
      true,
    );
    expect(results[0].location?.kind).toBe("pdf");
  });

  it("supports BM25-only build and snapshot restore with zero embeddings", async () => {
    const doc = makeDocFromMarkdown(
      [
        "# 1. Architecture",
        "",
        "Our zero-log Cloudflare Worker proxy validates X-Target-URL against strict allowlists.",
        "",
        "# 2. Storage",
        "",
        "Client vault uses PBKDF2 with 600,000 iterations and AES-GCM encryption.",
      ].join("\n"),
    );

    const bm25Store = await HybridRagStore.build({
      doc,
      embedder: createBm25OnlyEmbedder(),
    });
    expect(bm25Store.getEmbeddingInfo().mode).toBe("bm25-only");

    const snapshot = bm25Store.serializeSnapshot();
    expect(snapshot.embeddingMode).toBe("bm25-only");
    expect(snapshot.dimensions).toBeUndefined();

    const restored = await HybridRagStore.restoreSnapshot(snapshot);
    const hits = await restored.retrieveEvidence("PBKDF2 AES-GCM iterations", {
      topK: 2,
      mode: "bm25",
    });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0].excerpt).toContain("600,000 iterations");
  });
});
