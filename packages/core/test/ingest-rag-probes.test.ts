import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
  cleanMarkdownWithLlm,
  ingestDocument,
  pdfItemToNormalizedBbox,
  promoteTxtToMarkdown,
  sortTwoColumnReadingOrder,
  verifyMarkdownFidelity,
  type PdfPositionedItem,
} from "../src/ingest/index.js";
import { chunkDocumentHierarchically } from "../src/rag/index.js";
import {
  NormalizedBoundingBoxSchema,
  NormalizedDocumentSchema,
  type NormalizedDocument,
} from "../src/schemas/index.js";

describe("Gate 2 Ingestion & RAG Boundary Probes", () => {
  it("rejects \\input{../../etc/passwd} and traversal variants inside LaTeX .zip archives", async () => {
    // 1. Direct \input{../../etc/passwd} in main.tex inside .zip
    const zip1 = new JSZip();
    zip1.file(
      "main.tex",
      "\\documentclass{article}\\begin{document}\n\\input{../../etc/passwd}\n\\end{document}",
    );
    await expect(
      ingestDocument({
        data: await zip1.generateAsync({ type: "uint8array" }),
        fileName: "traversal-main.zip",
      }),
    ).rejects.toThrow(/traversal/i);

    // 2. Nested \input{../../etc/passwd} inside included subfile sections/sub.tex
    const zip2 = new JSZip();
    zip2.file(
      "main.tex",
      "\\documentclass{article}\\begin{document}\n\\input{sections/sub}\n\\end{document}",
    );
    zip2.file("sections/sub.tex", "Some text.\n\\input{../../etc/passwd}\n");
    await expect(
      ingestDocument({
        data: await zip2.generateAsync({ type: "uint8array" }),
        fileName: "traversal-nested.zip",
      }),
    ).rejects.toThrow(/traversal/i);

    // 3. Inline mid-line \input{../../etc/passwd} and Windows backslash variant
    const zip3 = new JSZip();
    zip3.file(
      "main.tex",
      "\\documentclass{article}\\begin{document}\nPrefix \\input{..\\..\\etc\\passwd} suffix\n\\end{document}",
    );
    await expect(
      ingestDocument({
        data: await zip3.generateAsync({ type: "uint8array" }),
        fileName: "traversal-inline-win.zip",
      }),
    ).rejects.toThrow(/traversal/i);
  });

  it("strips <script>, <iframe>, on* handlers, and dangerous URLs in worker HTML parser without swallowing post-meta content", async () => {
    expect((globalThis as { DOMParser?: unknown }).DOMParser).toBeUndefined();

    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <link rel="stylesheet" href="https://evil.example/steal.css">
          <base href="https://evil.example/">
          <title>Security Audit Memo</title>
          <SCRIPT>alert('upper')</SCRIPT>
        </head>
        <body onload="steal()" onpointerover="track()">
          <meta name="viewport" content="width=device-width">
          <h1>Security Audit Memo</h1>
          <p>Post-meta visible paragraph with $4.5M budget.</p>
          <iframe src="https://evil.example/embed" srcdoc="<script>alert(1)</script>">fallback text</iframe>
          <svg onload="alert('svg')"><script>alert('nested')</script></svg>
          <details open ontoggle="alert('toggle')"><summary>Note</summary></details>
          <a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)">Entity Link</a>
          <a href="data:text/html,<script>alert(1)</script>">Data URL</a>
        </body>
      </html>
    `;

    const doc = await ingestDocument({
      data: html,
      fileName: "audit-memo.html",
    });

    expect(NormalizedDocumentSchema.parse(doc)).toBeTruthy();
    // Void dangerous tags (<meta>, <link>, <base>) must not swallow subsequent content
    expect(doc.markdownIR).toContain("Post-meta visible paragraph with $4.5M budget.");
    expect(doc.sanitizedHtmlPreview).toContain("Post-meta visible paragraph with $4.5M budget.");

    // All active payloads stripped from both markdownIR and sanitizedHtmlPreview
    for (const output of [doc.markdownIR, doc.sanitizedHtmlPreview ?? ""]) {
      expect(output).not.toMatch(/<script/i);
      expect(output).not.toMatch(/<iframe/i);
      expect(output).not.toMatch(/<base/i);
      expect(output).not.toMatch(/\bon(?:load|pointerover|toggle|click|error)\s*=/i);
      expect(output).not.toMatch(/javascript:/i);
      expect(output).not.toMatch(/data:text\/html/i);
      expect(output).not.toContain("fallback text");
    }
  });

  it("preserves negative numbers in txt -> Markdown and rejects $1.2M -> $1.3M and sign-flip mutations", async () => {
    const rawTxt = [
      "FINANCIAL SUMMARY",
      "Operating cash flow was -$1.2M (-12.4% YoY) after multi-",
      "year restructuring charges of $-0.8M and delta -42 bps.",
      "– Bullet item with en-dash",
      "-500",
    ].join("\n");

    const md = promoteTxtToMarkdown(rawTxt);
    expect(md).toContain("-$1.2M");
    expect(md).toContain("-12.4%");
    expect(md).toContain("$-0.8M");
    expect(md).toContain("-42 bps");
    expect(md).toContain("-500");
    expect(md).toContain("- Bullet item with en-dash");
    expect(md).toContain("multiyear");

    // $1.2M -> $1.3M mutation rejected by verifyMarkdownFidelity and cleanMarkdownWithLlm
    const baseDoc = "Revenue reached $1.2M in Q4 with -12.4% churn.";
    const mutatedAmount = verifyMarkdownFidelity(
      baseDoc,
      "Revenue reached $1.3M in Q4 with -12.4% churn.",
    );
    expect(mutatedAmount.passed).toBe(false);
    expect(mutatedAmount.numericTokenMatch).toBeLessThan(1);

    const llmRes = await cleanMarkdownWithLlm(baseDoc, async () => {
      return "Revenue reached $1.3M in Q4 with -12.4% churn.";
    });
    expect(llmRes.cleanedByLlm).toBe(false);
    expect(llmRes.fidelityCheck.passed).toBe(false);
    expect(llmRes.fidelityCheck.fallbackUsed).toBe(true);
    expect(llmRes.markdown).toContain("$1.2M");

    // Sign flip on negative percentage (-12.4% -> 12.4%) rejected
    const signDropPct = verifyMarkdownFidelity(
      "Margin delta was -12.4%.",
      "Margin delta was 12.4%.",
    );
    expect(signDropPct.passed).toBe(false);

    // PROBE: Sign flip when minus precedes currency symbol (-$1.2M -> $1.2M)
    const signDropCurrency = verifyMarkdownFidelity(
      "Net impact: -$1.2M.",
      "Net impact: $1.2M.",
    );
    expect(signDropCurrency.passed).toBe(false);
  });

  it("handles rotated/inverted PDF affine transforms and realistic narrow-gutter 2-column reading order", () => {
    // 90-degree rotated text item [0, 12, -12, 0, tx, ty]
    const rotated = pdfItemToNormalizedBbox(
      {
        str: "Y-Axis",
        width: 48,
        height: 12,
        transform: [0, 12, -12, 0, 50, 300],
      },
      [0, 0, 612, 792],
    );
    expect(NormalizedBoundingBoxSchema.parse(rotated)).toEqual(rotated);
    expect(rotated.left).toBeLessThan(rotated.right);
    expect(rotated.top).toBeLessThan(rotated.bottom);

    // Negative Y scale [12, 0, 0, -12, 72, 700]
    const negY = pdfItemToNormalizedBbox(
      {
        str: "Flipped",
        width: 40,
        height: 12,
        transform: [12, 0, 0, -12, 72, 700],
      },
      [0, 0, 612, 792],
    );
    expect(NormalizedBoundingBoxSchema.parse(negY)).toEqual(negY);

    // Zero viewBox safety
    expect(
      pdfItemToNormalizedBbox(
        { str: "Zero", transform: [12, 0, 0, 12, 10, 10] },
        [0, 0, 0, 0],
      ),
    ).toEqual({ left: 0, top: 0, right: 0, bottom: 0 });

    // PROBE: Realistic dense 2-column academic PDF with 15pt gutter (15/612 = 0.0245 normalized width)
    // Left col: [0.080, 0.488], Right col: [0.512, 0.920] -> gutter gap = 0.024
    const narrowGutterItems: PdfPositionedItem[] = [
      { str: "Left A1", bbox: { left: 0.08, top: 0.20, right: 0.488, bottom: 0.22 }, fontSize: 10 },
      { str: "Right B1", bbox: { left: 0.512, top: 0.20, right: 0.92, bottom: 0.22 }, fontSize: 10 },
      { str: "Left A2", bbox: { left: 0.08, top: 0.24, right: 0.488, bottom: 0.26 }, fontSize: 10 },
      { str: "Right B2", bbox: { left: 0.512, top: 0.24, right: 0.92, bottom: 0.26 }, fontSize: 10 },
      { str: "Left A3", bbox: { left: 0.08, top: 0.28, right: 0.488, bottom: 0.30 }, fontSize: 10 },
      { str: "Right B3", bbox: { left: 0.512, top: 0.28, right: 0.92, bottom: 0.30 }, fontSize: 10 },
    ];
    const sorted = sortTwoColumnReadingOrder(narrowGutterItems);
    expect(sorted.isTwoColumn).toBe(true);
    expect(sorted.lines.map((l) => l.text)).toEqual([
      "Left A1",
      "Left A2",
      "Left A3",
      "Right B1",
      "Right B2",
      "Right B3",
    ]);
  });

  it("keeps <=1200-token GFM tables atomic and slices >1200-token alignment tables with repeated header+separator", () => {
    // 1. Table ~850 tokens (> childMaxTokens 500, <= maxTableTokens 1200) must NOT split
    const mediumHeader = "| ID | Component | Description | Owner |";
    const mediumSep = "| :--- | :---: | --- | ---: |";
    const mediumRows = Array.from({ length: 24 }, (_, idx) =>
      `| M-${idx + 1} | Module-${idx + 1} | Deterministic validation subsystem check number ${idx + 1} | Team-${idx % 4} |`,
    );
    const mediumMd = ["# Medium Table", "", mediumHeader, mediumSep, ...mediumRows].join("\n");
    const mediumDoc: NormalizedDocument = {
      docId: "doc_med_tbl",
      versionNumber: 1,
      sha256: "medsha",
      title: "Medium Table",
      format: "markdown",
      fileName: "med.md",
      byteSize: mediumMd.length,
      lineCount: mediumMd.split("\n").length,
      estimatedTokens: Math.ceil(mediumMd.length / 4),
      rawText: mediumMd,
      markdownIR: mediumMd,
      sourceSpanMap: [],
      sections: [],
      tables: [],
      rawReferences: [],
      bibtexEntries: [],
      definedTerms: [],
      labels: [],
      createdAt: new Date().toISOString(),
    };
    expect(mediumDoc.estimatedTokens).toBeGreaterThan(500);
    expect(mediumDoc.estimatedTokens).toBeLessThan(1200);

    const medResult = chunkDocumentHierarchically(mediumDoc);
    const medTableChunks = medResult.chunks.filter(
      (c) => !c.isParent && c.blockType === "table",
    );
    expect(medTableChunks).toHaveLength(1);
    expect(medTableChunks[0].text.split("\n")).toHaveLength(26);

    // 2. Large GFM table (> 1200 tokens) with alignment colons must slice cleanly preserving header + alignment separator
    const largeRows = Array.from({ length: 65 }, (_, idx) =>
      `| L-${String(idx + 1).padStart(3, "0")} | Subsystem-${idx + 1} | Comprehensive boundary verification record for shard item ${idx + 1} | $${(idx + 1) * 1000} |`,
    );
    const largeMd = ["# Large Table", "", mediumHeader, mediumSep, ...largeRows].join("\n");
    const largeDoc: NormalizedDocument = {
      ...mediumDoc,
      docId: "doc_large_tbl",
      byteSize: largeMd.length,
      lineCount: largeMd.split("\n").length,
      estimatedTokens: Math.ceil(largeMd.length / 4),
      rawText: largeMd,
      markdownIR: largeMd,
    };
    expect(largeDoc.estimatedTokens).toBeGreaterThan(1200);

    const largeResult = chunkDocumentHierarchically(largeDoc);
    const largeTableSlices = largeResult.chunks.filter(
      (c) => !c.isParent && c.blockType === "table",
    );
    expect(largeTableSlices.length).toBeGreaterThan(1);
    for (const slice of largeTableSlices) {
      const lines = slice.text.split("\n");
      expect(lines[0]).toBe(mediumHeader);
      expect(lines[1]).toBe(mediumSep);
      expect(slice.tokenEstimate).toBeLessThanOrEqual(1200);
    }
    const allRows = largeTableSlices.flatMap((s) => s.text.split("\n").slice(2));
    expect(allRows).toHaveLength(65);
  });
});
