import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
  anchorQuoteToDocument,
  auditTablesAndProse,
  cleanMarkdownWithLlm,
  ingestDocument,
  ingestDocumentBundle,
  mergeNormalizedDocuments,
  parsePdfDocument,
  pdfItemToNormalizedBbox,
  promoteTxtToMarkdown,
  sortTwoColumnReadingOrder,
  verifyMarkdownFidelity,
  type PdfPositionedItem,
} from "../src/ingest/index.js";
import {
  NormalizedBoundingBoxSchema,
  NormalizedDocumentSchema,
} from "../src/schemas/index.js";

function buildSyntheticPdfBytes(pages: Array<string[]>): Uint8Array {
  // Builds a valid multi-page PDF 1.4 with proper xref byte offsets
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Helvetica Font
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(""); // placeholder for Pages
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  let nextObjNum = 4;
  for (const ops of pages) {
    const contentStream = ops.join("\n");
    const contentObjNum = nextObjNum++;
    const pageObjNum = nextObjNum++;
    pageObjNums.push(pageObjNum);

    objects.push(
      `<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream`,
    );
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjNum} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
    );
  }

  objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageObjNums.length} >>`;

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

async function buildMinimalDocxBytes(options: {
  paragraphs: string[];
  table?: string[][];
  comments?: Array<{ id: string; author: string; text: string }>;
  footnotes?: Array<{ id: string; text: string }>;
}): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    </Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`,
  );

  const pXml = options.paragraphs
    .map((p, idx) =>
      idx === 0
        ? `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${p}</w:t></w:r></w:p>`
        : `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`,
    )
    .join("");

  const tblXml = options.table
    ? `<w:tbl>${options.table
        .map(
          (row) =>
            `<w:tr>${row
              .map((cell) => `<w:tc><w:p><w:r><w:t>${cell}</w:t></w:r></w:p></w:tc>`)
              .join("")}</w:tr>`,
        )
        .join("")}</w:tbl>`
    : "";

  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>${pXml}${tblXml}</w:body>
    </w:document>`,
  );

  if (options.comments?.length) {
    zip.file(
      "word/comments.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        ${options.comments
          .map(
            (c) =>
              `<w:comment w:id="${c.id}" w:author="${c.author}"><w:p><w:r><w:t>${c.text}</w:t></w:r></w:p></w:comment>`,
          )
          .join("")}
      </w:comments>`,
    );
  }

  if (options.footnotes?.length) {
    zip.file(
      "word/footnotes.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:footnote w:type="separator" w:id="0"><w:p/></w:footnote>
        ${options.footnotes
          .map(
            (f) =>
              `<w:footnote w:id="${f.id}"><w:p><w:r><w:t>${f.text}</w:t></w:r></w:p></w:footnote>`,
          )
          .join("")}
      </w:footnotes>`,
    );
  }

  return zip.generateAsync({ type: "uint8array" });
}

async function buildMinimalPptxBytes(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
    </Types>`,
  );

  // Slide 1: title + bullets + chart + speaker notes
  zip.file(
    "ppt/slides/slide1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
          <p:txBody><a:p><a:r><a:t>Q4 Revenue Review</a:t></a:r></a:p></p:txBody>
        </p:sp>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
          <p:txBody>
            <a:p><a:r><a:t>Annual recurring revenue reached $48.5M across enterprise accounts.</a:t></a:r></a:p>
            <a:p><a:r><a:t>Net dollar retention improved to 118%.</a:t></a:r></a:p>
          </p:txBody>
        </p:sp>
      </p:spTree></p:cSld>
    </p:sld>`,
  );

  zip.file(
    "ppt/slides/_rels/slide1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>
    </Relationships>`,
  );

  zip.file(
    "ppt/notesSlides/notesSlide1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree><p:sp><p:txBody>
        <a:p><a:r><a:t>Emphasize EMEA expansion during board Q&amp;A.</a:t></a:r></a:p>
      </p:txBody></p:sp></p:spTree></p:cSld>
    </p:notes>`,
  );

  zip.file(
    "ppt/charts/chart1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <c:chart>
        <c:title><c:tx><c:rich><a:p><a:r><a:t>Quarterly ARR Growth</a:t></a:r></a:p></c:rich></c:tx></c:title>
        <c:plotArea><c:barChart>
          <c:ser>
            <c:tx><c:v>ARR ($M)</c:v></c:tx>
            <c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt></c:strCache></c:strRef></c:cat>
            <c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>39.0</c:v></c:pt><c:pt idx="1"><c:v>48.5</c:v></c:pt></c:numCache></c:numRef></c:val>
          </c:ser>
        </c:barChart></c:plotArea>
      </c:chart>
    </c:chartSpace>`,
  );

  // Slide 2: table
  zip.file(
    "ppt/slides/slide2.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
          <p:txBody><a:p><a:r><a:t>Regional Breakdown</a:t></a:r></a:p></p:txBody>
        </p:sp>
        <p:graphicFrame><a:graphic><a:graphicData><a:tbl>
          <a:tr>
            <a:tc><a:txBody><a:p><a:r><a:t>Region</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>Q3</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>Q4</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>Total</a:t></a:r></a:p></a:txBody></a:tc>
          </a:tr>
          <a:tr>
            <a:tc><a:txBody><a:p><a:r><a:t>Americas</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>12</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>15</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>27</a:t></a:r></a:p></a:txBody></a:tc>
          </a:tr>
        </a:tbl></a:graphicData></a:graphic></p:graphicFrame>
      </p:spTree></p:cSld>
    </p:sld>`,
  );

  // Slide 10 (to verify numeric sorting: slide1, slide2, slide10)
  zip.file(
    "ppt/slides/slide10.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
          <p:txBody><a:p><a:r><a:t>Appendix Risks</a:t></a:r></a:p></p:txBody>
        </p:sp>
        <p:sp>
          <p:txBody><a:p><a:r><a:t>Customer concentration remains below 12% of total bookings.</a:t></a:r></a:p></p:txBody>
        </p:sp>
      </p:spTree></p:cSld>
    </p:sld>`,
  );

  return zip.generateAsync({ type: "uint8array" });
}

describe("M2-Ingest: PDF affine transform, reading order, and parser", () => {
  it("converts PDF affine transform & viewBox to clamped [0,1] top-left NormalizedBoundingBox", () => {
    const bbox = pdfItemToNormalizedBbox(
      {
        str: "Attention",
        width: 61.2,
        height: 12,
        transform: [12, 0, 0, 12, 72, 700],
      },
      [0, 0, 612, 792],
    );
    expect(NormalizedBoundingBoxSchema.parse(bbox)).toEqual(bbox);
    expect(bbox.left).toBeCloseTo(72 / 612, 4);
    expect(bbox.right).toBeCloseTo((72 + 61.2) / 612, 4);
    expect(bbox.top).toBeCloseTo(1 - 712 / 792, 4);
    expect(bbox.bottom).toBeCloseTo(1 - 700 / 792, 4);

    // Non-zero viewBox origin and out-of-bounds clamping
    const clamped = pdfItemToNormalizedBbox(
      {
        str: "Margin",
        width: 120,
        height: 20,
        transform: [12, 0, 0, 12, -10, 810],
      },
      [10, 20, 600, 800],
    );
    expect(NormalizedBoundingBoxSchema.parse(clamped)).toEqual(clamped);
    expect(clamped.left).toBe(0);
    expect(clamped.top).toBe(0);
    expect(clamped.left).toBeLessThanOrEqual(clamped.right);
    expect(clamped.top).toBeLessThanOrEqual(clamped.bottom);
  });

  it("sorts 2-column academic page with full-width header and wide table in true reading order", () => {
    const items: PdfPositionedItem[] = [
      // Full-width Title & Abstract
      {
        str: "A Study on Sparse Transformers",
        bbox: { left: 0.15, top: 0.08, right: 0.85, bottom: 0.11 },
        fontSize: 18,
      },
      {
        str: "Abstract: We study sparse routing across long sequences.",
        bbox: { left: 0.12, top: 0.14, right: 0.88, bottom: 0.16 },
        fontSize: 10,
      },
      // Interleaved Y-positions in Left and Right columns (Right col intentionally pushed earlier in input!)
      {
        str: "Right Col Top Line",
        bbox: { left: 0.55, top: 0.24, right: 0.90, bottom: 0.26 },
        fontSize: 10,
      },
      {
        str: "Left Col Line 1",
        bbox: { left: 0.08, top: 0.24, right: 0.44, bottom: 0.26 },
        fontSize: 10,
      },
      {
        str: "Right Col Second Line",
        bbox: { left: 0.55, top: 0.28, right: 0.90, bottom: 0.30 },
        fontSize: 10,
      },
      {
        str: "Left Col Line 2",
        bbox: { left: 0.08, top: 0.28, right: 0.44, bottom: 0.30 },
        fontSize: 10,
      },
      {
        str: "Left Col Line 3",
        bbox: { left: 0.08, top: 0.32, right: 0.44, bottom: 0.34 },
        fontSize: 10,
      },
      // Full-width wide caption across gutter
      {
        str: "Table 1: Benchmark results across all evaluated sequence lengths.",
        bbox: { left: 0.12, top: 0.45, right: 0.88, bottom: 0.47 },
        fontSize: 10,
      },
      // Second 2-column region below table
      {
        str: "Lower Right Col",
        bbox: { left: 0.55, top: 0.55, right: 0.90, bottom: 0.57 },
        fontSize: 10,
      },
      {
        str: "Lower Left Col",
        bbox: { left: 0.08, top: 0.55, right: 0.44, bottom: 0.57 },
        fontSize: 10,
      },
    ];

    const result = sortTwoColumnReadingOrder(items);
    expect(result.isTwoColumn).toBe(true);
    expect(result.gutterX).toBeGreaterThanOrEqual(0.38);
    expect(result.gutterX).toBeLessThanOrEqual(0.62);

    const texts = result.lines.map((l) => l.text);
    expect(texts).toEqual([
      "A Study on Sparse Transformers",
      "Abstract: We study sparse routing across long sequences.",
      "Left Col Line 1",
      "Left Col Line 2",
      "Left Col Line 3",
      "Right Col Top Line",
      "Right Col Second Line",
      "Table 1: Benchmark results across all evaluated sequence lengths.",
      "Lower Left Col",
      "Lower Right Col",
    ]);
  });

  it("parses real synthetic 2-column PDF via pdfjs-dist with worker hook, rasterize hook, table & References", async () => {
    const page1Ops = [
      "BT /F1 16 Tf 160 740 Td (Scaling Laws in Practice) Tj ET",
      // Left column
      "BT /F1 10 Tf 50 660 Td (1. Introduction) Tj ET",
      "BT /F1 10 Tf 50 640 Td (Left column claim about efficiency.) Tj ET",
      // Right column at same Y
      "BT /F1 10 Tf 330 660 Td (2. Method) Tj ET",
      "BT /F1 10 Tf 330 640 Td (Right column details of routing.) Tj ET",
      // Lower left & right to strengthen column detection
      "BT /F1 10 Tf 50 610 Td (Left column multi-token proof.) Tj ET",
      "BT /F1 10 Tf 330 610 Td (Right column ablation study.) Tj ET",
      // Wide table at bottom
      "BT /F1 10 Tf 60 520 Td (Model) Tj ET",
      "BT /F1 10 Tf 220 520 Td (Accuracy) Tj ET",
      "BT /F1 10 Tf 380 520 Td (Latency) Tj ET",
      "BT /F1 10 Tf 60 500 Td (Base) Tj ET",
      "BT /F1 10 Tf 220 500 Td (88.5%) Tj ET",
      "BT /F1 10 Tf 380 500 Td (12ms) Tj ET",
    ];
    const page2Ops = [
      "BT /F1 12 Tf 50 720 Td (References) Tj ET",
      "BT /F1 10 Tf 50 695 Td ([1] Vaswani et al. Attention Is All You Need. 2017.) Tj ET",
      "BT /F1 10 Tf 50 675 Td ([2] Brown et al. Language Models are Few-Shot Learners. 2020.) Tj ET",
    ];

    const pdfBytes = buildSyntheticPdfBytes([page1Ops, page2Ops]);
    const rasterizedPages: number[] = [];
    let workerConfigured = false;

    const doc = await parsePdfDocument(pdfBytes, {
      fileName: "scaling.pdf",
      configureWorker: () => {
        workerConfigured = true;
      },
      rasterizePage: async (pageNum) => {
        rasterizedPages.push(pageNum);
      },
    });

    expect(workerConfigured).toBe(true);
    expect(rasterizedPages).toEqual([1, 2]);
    expect(NormalizedDocumentSchema.parse(doc)).toBeTruthy();
    expect(doc.pageCount).toBe(2);
    expect(doc.tables.length).toBeGreaterThanOrEqual(1);
    expect(doc.tables[0].headers).toEqual(["Model", "Accuracy", "Latency"]);
    expect(doc.rawReferences.length).toBe(2);
    // Left column text must appear before Right column text in markdownIR
    expect(doc.markdownIR.indexOf("Left column claim")).toBeLessThan(
      doc.markdownIR.indexOf("Right column details"),
    );
  });
});

describe("M2-Ingest: txt -> Markdown promotion & fidelity guard", () => {
  it("strips running headers/page numbers, de-hyphenates, and promotes headings/lists/tables", () => {
    const rawTxt = [
      "ACME QUARTERLY REPORT",
      "1. Executive Summary",
      "Our multi-",
      "modal platform achieved -12.4% cost reduction and state-of-the-art latency.",
      "• First key milestone achieved",
      "(a) Sub-clause compliance verified",
      "",
      "Page 1",
      "",
      "ACME QUARTERLY REPORT",
      "2.1 Financial Results",
      "Region,Q3,Q4,Total",
      "North America,100,120,220",
      "Europe,80,90,170",
      "",
      "2",
      "",
      "ACME QUARTERLY REPORT",
      "Theorem 1: Convergence holds under bounded variance.",
      "Metric    2024    2025",
      "Users     1000    1450",
      "Revenue   2500    3100",
    ].join("\n");

    const md = promoteTxtToMarkdown(rawTxt);
    expect(md).not.toContain("ACME QUARTERLY REPORT");
    expect(md).not.toMatch(/^Page 1$/m);
    expect(md).toContain("multimodal platform achieved -12.4% cost reduction");
    expect(md).toContain("state-of-the-art");
    expect(md).toContain("## 1. Executive Summary");
    expect(md).toContain("### 2.1 Financial Results");
    expect(md).toContain("### Theorem 1: Convergence holds under bounded variance.");
    expect(md).toContain("- First key milestone achieved");
    expect(md).toContain("- (a) Sub-clause compliance verified");
    expect(md).toContain("| Region | Q3 | Q4 | Total |");
    expect(md).toContain("| Metric | 2024 | 2025 |");
  });

  it("rejects numeric mutation (12.4% -> 14.2%) and citation drops, falling back in LLM cleaner", async () => {
    const source =
      "Summary\nRevenue grew 12.4% year-over-year as cited in [12] and \\cite{smith2024}.";

    const okCheck = verifyMarkdownFidelity(
      source,
      "## Summary\n\nRevenue grew 12.4% year-over-year as cited in [12] and \\cite{smith2024}.",
    );
    expect(okCheck.passed).toBe(true);
    expect(okCheck.numericTokenMatch).toBe(1);
    expect(okCheck.citationKeyMatch).toBe(1);
    expect(okCheck.alnumTokenMatch).toBeGreaterThanOrEqual(0.99);

    const badNumCheck = verifyMarkdownFidelity(
      source,
      "## Summary\n\nRevenue grew 14.2% year-over-year as cited in [12] and \\cite{smith2024}.",
    );
    expect(badNumCheck.passed).toBe(false);
    expect(badNumCheck.numericTokenMatch).toBeLessThan(1);

    const badCiteCheck = verifyMarkdownFidelity(
      source,
      "## Summary\n\nRevenue grew 12.4% year-over-year as cited in [12].",
    );
    expect(badCiteCheck.passed).toBe(false);
    expect(badCiteCheck.citationKeyMatch).toBeLessThan(1);

    const llmFallback = await cleanMarkdownWithLlm(source, async () => {
      return "## Summary\n\nRevenue grew 14.2% year-over-year as cited in [12] and \\cite{smith2024}.";
    });
    expect(llmFallback.cleanedByLlm).toBe(false);
    expect(llmFallback.fidelityCheck.passed).toBe(false);
    expect(llmFallback.fidelityCheck.fallbackUsed).toBe(true);
    expect(llmFallback.markdown).toContain("12.4%");

    // Sign flip on negative currency (-$1.2M and $-1.2M vs $1.2M) and date preservation
    expect(
      verifyMarkdownFidelity("Net impact: -$1.2M on 2025-12-23.", "Net impact: $1.2M on 2025-12-23.").passed,
    ).toBe(false);
    expect(
      verifyMarkdownFidelity("Net impact: $-1.2M on 12/23/2025.", "Net impact: $1.2M on 12/23/2025.").passed,
    ).toBe(false);
    expect(
      verifyMarkdownFidelity("Effective 2025-12-23 (12/23/2025).", "Effective 2025-12-24 (12/23/2025).").passed,
    ).toBe(false);
    expect(
      verifyMarkdownFidelity("Net impact: -$1.2M on 2025-12-23.", "Net impact: -$1.2M on 2025-12-23.").passed,
    ).toBe(true);
  });
});

describe("M2-Ingest: LaTeX .tex and .zip parser", () => {
  it("parses .zip multi-file LaTeX project with \\input, .bib, comments, environments, and rejects path traversal", async () => {
    const zip = new JSZip();
    zip.file(
      "main.tex",
      [
        "\\documentclass{article}",
        "\\title{Provable Convergence}",
        "\\begin{document}",
        "\\section{Introduction} % secret comment with 99%",
        "We achieve 95\\% accuracy \\cite{vaswani2017} as proved in Theorem~\\ref{thm:conv}.",
        "\\input{sections/theory}",
        "\\end{document}",
      ].join("\n"),
    );
    zip.file(
      "sections/theory.tex",
      [
        "\\subsection{Main Theorem}",
        "\\begin{theorem}[Main]\\label{thm:conv}",
        "Convergence rate is $O(1/T)$.",
        "\\end{theorem}",
        "\\begin{tabular}{lc}",
        "Method & Score \\\\",
        "\\hline",
        "Ours & 94.2 \\\\",
        "\\end{tabular}",
      ].join("\n"),
    );
    zip.file(
      "refs.bib",
      `@inproceedings{vaswani2017,
        title={Attention Is All You Need},
        author={Vaswani, Ashish and Shazeer, Noam},
        booktitle={NeurIPS},
        year={2017}
      }`,
    );

    const zipBytes = await zip.generateAsync({ type: "uint8array" });
    const doc = await ingestDocument({
      data: zipBytes,
      fileName: "paper.zip",
    });

    expect(NormalizedDocumentSchema.parse(doc)).toBeTruthy();
    expect(doc.title).toBe("Provable Convergence");
    expect(doc.markdownIR).not.toContain("secret comment");
    expect(doc.markdownIR).toContain("95% accuracy");
    expect(doc.markdownIR).toContain("Theorem (Main).");
    expect(doc.tables.length).toBe(1);
    expect(doc.tables[0].headers).toEqual(["Method", "Score"]);
    expect(doc.bibtexEntries.length).toBe(1);
    expect(doc.bibtexEntries[0].key).toBe("vaswani2017");
    expect(doc.labels).toContain("thm:conv");
    expect(doc.rawReferences.some((r) => r.includes("Attention Is All You Need"))).toBe(true);

    // Path traversal rejection in \input
    await expect(
      ingestDocument({
        data: "\\documentclass{article}\\begin{document}\\input{../etc/passwd}\\end{document}",
        fileName: "evil.tex",
      }),
    ).rejects.toThrow(/traversal/i);

    // Path traversal rejection in zip entry name
    const evilZip = new JSZip();
    evilZip.file("../escape.tex", "\\section{Evil}");
    const evilBytes = await evilZip.generateAsync({ type: "uint8array" });
    await expect(
      ingestDocument({ data: evilBytes, fileName: "evil.zip" }),
    ).rejects.toThrow(/traversal/i);
  });
});

describe("M2-Ingest: PPTX, DOCX, HTML (Worker-safe, zero DOMParser, XSS stripping)", () => {
  it("parses PPTX slides in numeric order with tables, charts, and speaker notes", async () => {
    const pptxBytes = await buildMinimalPptxBytes();
    const doc = await ingestDocument({
      data: pptxBytes,
      fileName: "board-deck.pptx",
    });

    expect(NormalizedDocumentSchema.parse(doc)).toBeTruthy();
    expect(doc.slideCount).toBe(3);
    expect(doc.slideTexts?.map((s) => s.slideNumber)).toEqual([1, 2, 10]);
    expect(doc.slideTexts?.[0].speakerNotes).toContain("Emphasize EMEA expansion");
    expect(doc.slideTexts?.[0].text).toContain("Quarterly ARR Growth");
    expect(doc.slideTexts?.[1].tables.length).toBe(1);
    expect(doc.markdownIR).toContain("<!-- slide:1 -->");
    expect(doc.markdownIR).toContain("<!-- slide:10 -->");
    expect(doc.sourceSpanMap.some((s) => s.location.kind === "slide")).toBe(true);
  });

  it("parses DOCX with mammoth + comments + footnotes + GFM tables without DOMParser", async () => {
    const docxBytes = await buildMinimalDocxBytes({
      paragraphs: [
        "Master Services Agreement",
        "Vendor shall indemnify Client up to $5,000,000 for data breaches.",
      ],
      table: [
        ["Deliverable", "Fee"],
        ["Phase 1", "$250,000"],
      ],
      comments: [{ id: "1", author: "Counsel", text: "Cap should be 2x fees." }],
      footnotes: [{ id: "1", text: "Excludes consequential damages." }],
    });

    const doc = await ingestDocument({
      data: docxBytes,
      fileName: "msa.docx",
    });

    expect(NormalizedDocumentSchema.parse(doc)).toBeTruthy();
    expect(doc.markdownIR).toContain("# Master Services Agreement");
    expect(doc.markdownIR).toContain("$5,000,000");
    expect(doc.markdownIR).toContain("Cap should be 2x fees.");
    expect(doc.markdownIR).toContain("Excludes consequential damages.");
    expect(doc.tables.length).toBe(1);
    expect(doc.tables[0].headers).toEqual(["Deliverable", "Fee"]);
  });

  it("strips XSS payloads from HTML via AST without touching DOMParser", async () => {
    expect((globalThis as { DOMParser?: unknown }).DOMParser).toBeUndefined();

    const dirtyHtml = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Quarterly Memo</title>
          <style>body { background: red; }</style>
          <script>window.__xss = true; alert(1);</script>
        </head>
        <body onload="evil()">
          <h1 onclick="steal()">Quarterly Memo</h1>
          <p>Revenue reached $10.5M in Q4.</p>
          <img src="x" onerror="alert('xss')" alt="Chart"/>
          <a href="javascript:alert(1)">Bad Link</a>
          <iframe src="https://evil.example/frame"></iframe>
          <object data="evil.swf"></object>
          <table>
            <thead><tr><th>Item</th><th>Amount</th></tr></thead>
            <tbody><tr><td>Cloud</td><td>$4.2M</td></tr></tbody>
          </table>
        </body>
      </html>
    `;

    const doc = await ingestDocument({
      data: dirtyHtml,
      fileName: "memo.html",
    });

    expect(NormalizedDocumentSchema.parse(doc)).toBeTruthy();
    expect(doc.title).toBe("Quarterly Memo");
    expect(doc.markdownIR).toContain("Revenue reached $10.5M in Q4.");
    expect(doc.markdownIR).toContain("| Item | Amount |");
    expect(doc.markdownIR).not.toContain("alert(");
    expect(doc.markdownIR).not.toContain("javascript:");
    expect(doc.markdownIR).not.toContain("<script");
    expect(doc.sanitizedHtmlPreview).toBeDefined();
    expect(doc.sanitizedHtmlPreview).not.toMatch(/<script|<iframe|<object|<style/i);
    expect(doc.sanitizedHtmlPreview).not.toMatch(/\bonerror=|\bonclick=|\bonload=/i);
    expect(doc.sanitizedHtmlPreview).not.toMatch(/javascript:/i);
  });
});

describe("M2-Ingest: Multi-file bundle merge", () => {
  it("merges multiple documents recording sourceFiles[] and offset sourceSpanMap", async () => {
    const mainDoc = await ingestDocument({
      data: "# Main Paper\n\nPrimary contribution achieves 91.5% F1.",
      fileName: "main.md",
    });
    const suppDoc = await ingestDocument({
      data: "## Appendix A\n\nHyperparameter table and additional proofs.",
      fileName: "appendix.txt",
    });

    const merged = await mergeNormalizedDocuments([mainDoc, suppDoc], {
      title: "Full Submission",
    });

    expect(NormalizedDocumentSchema.parse(merged)).toBeTruthy();
    expect(merged.sourceFiles?.length).toBe(2);
    expect(merged.sourceFiles?.map((f) => f.fileName)).toEqual([
      "main.md",
      "appendix.txt",
    ]);
    expect(merged.markdownIR).toContain("<!-- src:main.md#line:1 -->");
    expect(merged.markdownIR).toContain("<!-- src:appendix.txt#line:1 -->");

    const bundle = await ingestDocumentBundle([
      { data: "# Doc A\n\nFirst file text.", fileName: "a.md" },
      { data: "# Doc B\n\nSecond file text.", fileName: "b.md" },
    ]);
    expect(bundle.sourceFiles?.length).toBe(2);
    expect(bundle.sourceSpanMap.some((s) => s.sourceFileId === "file_2")).toBe(true);
  });
});

describe("M2-Ingest: TextQuoteSelector anchoring (>= 95% hit rate across formats)", () => {
  it("anchors >= 95% of quotes across 1-col PDF, 2-col PDF, .tex, .docx, and .pptx fixtures", async () => {
    // 1. 1-col PDF
    const pdf1 = await parsePdfDocument(
      buildSyntheticPdfBytes([
        [
          "BT /F1 14 Tf 60 720 Td (Single Column Technical Report) Tj ET",
          "BT /F1 10 Tf 60 690 Td (Gradient clipping prevents divergence during early warmup.) Tj ET",
          "BT /F1 10 Tf 60 670 Td (We evaluate on multi-) Tj ET",
          "BT /F1 10 Tf 60 655 Td (modal retrieval benchmarks across four languages.) Tj ET",
          "BT /F1 10 Tf 60 635 Td (Batch size 2048 stabilized optimization on large clusters.) Tj ET",
          "BT /F1 10 Tf 60 615 Td (Ablation experiments confirm linear scaling with compute.) Tj ET",
        ],
      ]),
      { fileName: "one-col.pdf" },
    );

    // 2. 2-col PDF
    const pdf2 = await parsePdfDocument(
      buildSyntheticPdfBytes([
        [
          "BT /F1 14 Tf 140 740 Td (Two Column Research Paper) Tj ET",
          "BT /F1 10 Tf 50 670 Td (Left column establishes the lower bound.) Tj ET",
          "BT /F1 10 Tf 50 650 Td (Sparse attention reduces quadratic memory.) Tj ET",
          "BT /F1 10 Tf 330 670 Td (Right column describes empirical evaluation.) Tj ET",
          "BT /F1 10 Tf 330 650 Td (Token pruning preserves accuracy within 0.2%.) Tj ET",
        ],
      ]),
      { fileName: "two-col.pdf" },
    );

    // 3. LaTeX .tex
    const texDoc = await ingestDocument({
      data: [
        "\\documentclass{article}",
        "\\title{Theory Paper}",
        "\\begin{document}",
        "\\section{Assumptions}",
        "Assume bounded stochastic gradients with variance sigma squared.",
        "\\begin{lemma}\\label{lem:bound}",
        "Expected regret scales as square root of horizon T.",
        "\\end{lemma}",
        "\\section{Conclusion}",
        "Future work will extend analysis to non-convex landscapes.",
        "\\end{document}",
      ].join("\n"),
      fileName: "theory.tex",
    });

    // 4. DOCX
    const docxDoc = await ingestDocument({
      data: await buildMinimalDocxBytes({
        paragraphs: [
          "Security Policy",
          "All customer encryption keys must rotate every ninety days.",
          "Audit logs are retained in immutable storage for seven years.",
          "Incident response teams trigger triage within fifteen minutes.",
          "Third-party processors require annual SOC2 certification.",
        ],
      }),
      fileName: "policy.docx",
    });

    // 5. PPTX
    const pptxDoc = await ingestDocument({
      data: await buildMinimalPptxBytes(),
      fileName: "deck.pptx",
    });

    const queries = [
      // 1-col PDF (4 quotes, including de-hyphenated & fuzzy noisy quote)
      { doc: pdf1, q: { pageHint: 1, exact: "Gradient clipping prevents divergence during early warmup." } },
      { doc: pdf1, q: { pageHint: 1, exact: "multimodal retrieval benchmarks across four languages." } },
      { doc: pdf1, q: { pageHint: 1, exact: "Batch size 2048 stabilized optimizaton on large clusters." } }, // fuzzy 1-char typo
      { doc: pdf1, q: { pageHint: 1, exact: "Ablation experiments confirm linear scaling with compute." } },
      // 2-col PDF (4 quotes)
      { doc: pdf2, q: { pageHint: 1, exact: "Left column establishes the lower bound." } },
      { doc: pdf2, q: { pageHint: 1, exact: "Sparse attention reduces quadratic memory." } },
      { doc: pdf2, q: { pageHint: 1, exact: "Right column describes empirical evaluation." } },
      { doc: pdf2, q: { pageHint: 1, exact: "Token pruning preserves accuracy within 0.2%." } },
      // LaTeX (4 quotes)
      { doc: texDoc, q: { exact: "Assume bounded stochastic gradients with variance sigma squared." } },
      { doc: texDoc, q: { exact: "Expected regret scales as square root of horizon T." } },
      { doc: texDoc, q: { exact: "Future work will extend analysis to non-convex landscapes." } },
      { doc: texDoc, q: { exact: "Future work will extend analisys to non-convex landscapes." } }, // fuzzy
      // DOCX (4 quotes)
      { doc: docxDoc, q: { exact: "All customer encryption keys must rotate every ninety days." } },
      { doc: docxDoc, q: { exact: "Audit logs are retained in immutable storage for seven years." } },
      { doc: docxDoc, q: { exact: "Incident response teams trigger triage within fifteen minutes." } },
      { doc: docxDoc, q: { exact: "Third-party processors require annual SOC2 certification." } },
      // PPTX (4 quotes)
      { doc: pptxDoc, q: { slideHint: 1, exact: "Annual recurring revenue reached $48.5M across enterprise accounts." } },
      { doc: pptxDoc, q: { slideHint: 1, exact: "Net dollar retention improved to 118%." } },
      { doc: pptxDoc, q: { slideHint: 1, exact: "Emphasize EMEA expansion during board Q&A." } },
      { doc: pptxDoc, q: { slideHint: 10, exact: "Customer concentration remains below 12% of total bookings." } },
    ];

    let hits = 0;
    for (const item of queries) {
      const res = anchorQuoteToDocument(item.doc, item.q);
      if (res.anchorStatus === "EXACT" || res.anchorStatus === "FUZZY") {
        hits++;
        expect(res.location).toBeDefined();
        if (res.location?.kind === "pdf") {
          expect(res.location.boundingBoxes.length).toBeGreaterThan(0);
          expect(res.location.boundingBoxes.length).toBeLessThanOrEqual(50);
        }
      }
    }

    const hitRate = hits / queries.length;
    expect(hitRate).toBeGreaterThanOrEqual(0.95);

    // Completely unrelated quote must stay UNANCHORED
    const miss = anchorQuoteToDocument(pdf1, {
      pageHint: 1,
      exact: "Nonexistent quantum teleportation protocol citation xyzzy",
    });
    expect(miss.anchorStatus).toBe("UNANCHORED");
  });
});

describe("M2-Ingest: Corporate Table Math Auditor", () => {
  it("detects row sum, column sum, YoY drift, and prose-vs-table mismatches", async () => {
    const mdWithErrors = [
      "# FY25 Financial Review",
      "",
      "| Segment | 2024 | 2025 | YoY % | Total |",
      "| --- | --- | --- | --- | --- |",
      "| Cloud | 100 | 125 | 25.0% | 225 |",
      "| Enterprise | 80 | 100 | 40.0% | 190 |", // YoY should be 25.0% (not 40%), Row Total should be 180 (not 190)
      "| Total | 180 | 235 | 25.0% | 415 |", // 2025 Col sum should be 225 (not 235)
      "",
      "Cloud generated $140 in 2025 according to preliminary regional bookings.", // Prose mismatch vs 125
    ].join("\n");

    const doc = await ingestDocument({
      data: mdWithErrors,
      fileName: "financials.md",
    });

    const findings = auditTablesAndProse(doc);
    const kinds = new Set(findings.map((f) => f.kind));

    expect(kinds.has("ROW_SUM_MISMATCH")).toBe(true);
    expect(kinds.has("COL_SUM_MISMATCH")).toBe(true);
    expect(kinds.has("YOY_DRIFT")).toBe(true);
    expect(kinds.has("PROSE_TABLE_MISMATCH")).toBe(true);

    // Consistent table should yield zero findings
    const cleanMd = [
      "# Clean Financials",
      "",
      "| Segment | 2024 | 2025 | YoY % | Total |",
      "| --- | --- | --- | --- | --- |",
      "| Cloud | 100 | 125 | 25.0% | 225 |",
      "| Enterprise | 80 | 100 | 25.0% | 180 |",
      "| Total | 180 | 225 | 25.0% | 405 |",
      "",
      "Cloud generated 125 in 2025 with strong execution.",
    ].join("\n");

    const cleanDoc = await ingestDocument({
      data: cleanMd,
      fileName: "clean.md",
    });
    expect(auditTablesAndProse(cleanDoc)).toEqual([]);
  });

  it("rejects scale-unit mismatches ($150K vs $150M) while allowing equivalent forms (150 million, $150.0M, ($M) header)", async () => {
    const okMd = [
      "# Scale Equivalents",
      "",
      "| Segment | 2024 ($M) | 2025 |",
      "| --- | --- | --- |",
      "| Cloud | 100 | $150M |",
      "| Retail | 50 | $80M |",
      "",
      "Cloud generated $100M in 2024 and 150 million in 2025.",
      "Retail generated $80.0M in 2025.",
    ].join("\n");
    const okDoc = await ingestDocument({ data: okMd, fileName: "scale-ok.md" });
    expect(auditTablesAndProse(okDoc)).toEqual([]);

    const mismatchMd = [
      "# Scale Mismatch",
      "",
      "| Segment | 2024 ($M) | 2025 |",
      "| --- | --- | --- |",
      "| Cloud | 100 | $150M |",
      "",
      "Cloud generated $100K in 2024.",
      "Cloud generated $150K in 2025.",
    ].join("\n");
    const mismatchDoc = await ingestDocument({ data: mismatchMd, fileName: "scale-bad.md" });
    const findings = auditTablesAndProse(mismatchDoc);
    expect(findings.filter((f) => f.kind === "PROSE_TABLE_MISMATCH")).toHaveLength(2);
    expect(findings.some((f) => f.actualValue === "$100K")).toBe(true);
    expect(findings.some((f) => f.actualValue === "$150K")).toBe(true);
  });
});
