import { z } from "zod";
import type { DomainProfile, InputFormat, Severity, Topology } from "@opendeepreview/core/schemas";
import {
  build500kContradictionMarkdown,
  buildDocxBytes,
  buildMinimalPdfBytes,
  buildPptxBytes,
  buildZipBytes,
  escapePdfText,
} from "./fixture-builders.js";

export const EvalCategorySchema = z.enum([
  "Academic",
  "Corporate",
  "Long-Doc / Format Stress",
]);
export type EvalCategory = z.infer<typeof EvalCategorySchema>;

export const MustMatchEngineSchema = z.enum([
  "pipeline",
  "corporate-math",
  "citations",
  "rlm",
  "ingest",
]);
export type MustMatchEngine = z.infer<typeof MustMatchEngineSchema>;

export const PlantedIssueSchema = z.object({
  id: z.string(),
  severity: z.enum(["CRITICAL", "MAJOR"]),
  description: z.string(),
  keywords: z.array(z.string().min(1)).min(1),
  mustMatchEngine: MustMatchEngineSchema,
});
export type PlantedIssue = z.infer<typeof PlantedIssueSchema>;

export const GoldenFixtureSpecSchema = z.object({
  id: z.string(),
  category: EvalCategorySchema,
  fileName: z.string(),
  format: z.enum(["pdf", "latex", "markdown", "txt", "docx", "pptx", "html"]),
  domainProfile: z.enum([
    "academic-ml",
    "academic-theory",
    "academic-empirical",
    "corporate-legal",
    "corporate-finance",
    "corporate-rfc",
    "corporate-deck",
  ]),
  topology: z.enum(["LOW", "MID", "HIGH", "EXTRA_HIGH"]),
  description: z.string(),
  plantedIssues: z.array(PlantedIssueSchema).min(1),
});

export type GoldenFixtureSpec = z.infer<typeof GoldenFixtureSpecSchema>;

export interface LoadedGoldenFixture extends GoldenFixtureSpec {
  data: Uint8Array | string;
}

const utf8Encoder = new TextEncoder();

export const GOLDEN_CORPUS_MANIFEST: readonly GoldenFixtureSpec[] = [
  {
    id: "academic-ml",
    category: "Academic",
    fileName: "academic-ml.md",
    format: "markdown",
    domainProfile: "academic-ml",
    topology: "MID",
    description:
      "Empirical ML paper with missing key ablation, omitted recent baseline, and overstated empirical claim.",
    plantedIssues: [
      {
        id: "acad_ml_missing_ablation",
        severity: "CRITICAL",
        description: "Claims sparse top-k routing drives gains but omits routing-only ablation in Table 1.",
        keywords: ["ablation", "routing"],
        mustMatchEngine: "pipeline",
      },
      {
        id: "acad_ml_omitted_baseline",
        severity: "MAJOR",
        description: "Omits recent 2024-2025 linear/sparse attention baselines.",
        keywords: ["baseline", "recent"],
        mustMatchEngine: "pipeline",
      },
      {
        id: "acad_ml_overstated_claim",
        severity: "CRITICAL",
        description: "Abstract claims 2.8x speedup with zero accuracy loss contradicted by Table 1 (-4.1% at 64k).",
        keywords: ["overstated", "speedup"],
        mustMatchEngine: "pipeline",
      },
    ],
  },
  {
    id: "academic-theory-2col",
    category: "Academic",
    fileName: "academic-theory-2col.pdf",
    format: "pdf",
    domainProfile: "academic-theory",
    topology: "HIGH",
    description:
      "2-column theoretical ML PDF with 3 proof/math bugs, 1 overstated claim, 2 bad citations, 1 valid citation, and 1 arXiv-only preprint.",
    plantedIssues: [
      {
        id: "acad_theory_quantifier_swap",
        severity: "CRITICAL",
        description: "Lemma 1 swaps uniform continuity quantifiers (for all x exists delta instead of exists delta for all x).",
        keywords: ["quantifier", "delta"],
        mustMatchEngine: "pipeline",
      },
      {
        id: "acad_theory_boundary_case",
        severity: "CRITICAL",
        description: "Theorem 2 divides by (1 - rho) without handling boundary case rho = 1.",
        keywords: ["boundary", "rho"],
        mustMatchEngine: "pipeline",
      },
      {
        id: "acad_theory_hidden_constant",
        severity: "MAJOR",
        description: "Theorem 3 hides an exponential 2^d covering-net factor inside dimension-free O(1/sqrt(T)) claim.",
        keywords: ["hidden", "constant"],
        mustMatchEngine: "pipeline",
      },
      {
        id: "acad_theory_overstated_claim",
        severity: "MAJOR",
        description: "Claims matching tight lower bound across all non-convex losses without proving optimality.",
        keywords: ["overstated", "lower bound"],
        mustMatchEngine: "pipeline",
      },
      {
        id: "acad_theory_bad_cit_hallucinated",
        severity: "CRITICAL",
        description: "Citation [2] (Universal Spectral Bounds for Quantum Transformers) is fabricated/hallucinated.",
        keywords: ["hallucinated", "quantum transformers"],
        mustMatchEngine: "citations",
      },
      {
        id: "acad_theory_bad_cit_mismatch",
        severity: "MAJOR",
        description: "Citation [3] (Deep Residual Learning for Image Recognition) mismatches author and venue.",
        keywords: ["major_mismatch", "deep residual learning"],
        mustMatchEngine: "citations",
      },
    ],
  },
  {
    id: "academic-empirical",
    category: "Academic",
    fileName: "academic-empirical.tex.zip",
    format: "latex",
    domainProfile: "academic-empirical",
    topology: "MID",
    description:
      "Multi-file LaTeX .zip project with .bib, study-design flaws, and tabular arithmetic contradiction.",
    plantedIssues: [
      {
        id: "acad_emp_table_contradiction",
        severity: "CRITICAL",
        description: "Table 1 Treatment row sum reports 290 instead of 258 (130 + 128).",
        keywords: ["row_sum_mismatch", "treatment"],
        mustMatchEngine: "corporate-math",
      },
      {
        id: "acad_emp_multiple_testing",
        severity: "MAJOR",
        description: "Evaluates 15 endpoints at p < 0.05 without multiple-testing correction.",
        keywords: ["multiple", "testing"],
        mustMatchEngine: "pipeline",
      },
    ],
  },
  {
    id: "corporate-legal",
    category: "Corporate",
    fileName: "corporate-legal.docx",
    format: "docx",
    domainProfile: "corporate-legal",
    topology: "MID",
    description:
      "Corporate MSA .docx with conflicting liability caps across clauses and undefined capitalized term 'Permitted Affiliates'.",
    plantedIssues: [
      {
        id: "corp_legal_conflicting_caps",
        severity: "CRITICAL",
        description: "Clause 4.2 caps liability at $1,500,000 while Schedule C Clause 9.1 caps it at $150,000.",
        keywords: ["liability", "150,000"],
        mustMatchEngine: "pipeline",
      },
      {
        id: "corp_legal_undefined_term",
        severity: "MAJOR",
        description: "Capitalized term 'Permitted Affiliates' is used repeatedly without definition in Section 1.",
        keywords: ["undefined", "permitted affiliates"],
        mustMatchEngine: "pipeline",
      },
    ],
  },
  {
    id: "corporate-finance",
    category: "Corporate",
    fileName: "corporate-finance.pdf",
    format: "pdf",
    domainProfile: "corporate-finance",
    topology: "MID",
    description:
      "Corporate finance memo .pdf with row-sum arithmetic mismatch, YoY drift, and prose-vs-table mismatch.",
    plantedIssues: [
      {
        id: "corp_fin_row_sum_mismatch",
        severity: "CRITICAL",
        description: "Services row sums to 220 (100 + 120) but Total column reports 250.",
        keywords: ["row_sum_mismatch", "services"],
        mustMatchEngine: "corporate-math",
      },
      {
        id: "corp_fin_yoy_drift",
        severity: "CRITICAL",
        description: "Cloud YoY Growth should be 25.0% (400 -> 500) but table reports 35.0%.",
        keywords: ["yoy_drift", "cloud"],
        mustMatchEngine: "corporate-math",
      },
      {
        id: "corp_fin_prose_table_mismatch",
        severity: "MAJOR",
        description: "Prose claims 2025 Cloud revenue reached $580M while table reports 500.",
        keywords: ["prose_table_mismatch", "580"],
        mustMatchEngine: "corporate-math",
      },
    ],
  },
  {
    id: "corporate-deck",
    category: "Corporate",
    fileName: "corporate-deck.pptx",
    format: "pptx",
    domainProfile: "corporate-deck",
    topology: "MID",
    description:
      "Board pitch deck .pptx with slide-vs-speaker-note metric discrepancy and cherry-picked baseline.",
    plantedIssues: [
      {
        id: "corp_deck_slide_notes_mismatch",
        severity: "CRITICAL",
        description: "Slide 2 headlines 132% NDR while speaker notes reveal blended NDR is 108%.",
        keywords: ["132%", "108%"],
        mustMatchEngine: "pipeline",
      },
      {
        id: "corp_deck_cherry_picked_baseline",
        severity: "MAJOR",
        description: "Slide 3 cherry-picks a deprecated 2021 legacy portal as its conversion baseline.",
        keywords: ["cherry-picked", "2021"],
        mustMatchEngine: "pipeline",
      },
    ],
  },
  {
    id: "long-txt-ocr",
    category: "Long-Doc / Format Stress",
    fileName: "long-txt-ocr.txt",
    format: "txt",
    domainProfile: "corporate-finance",
    topology: "MID",
    description:
      "Messy raw .txt OCR dump with wrapped lines, repeated headers, and aligned table testing txt -> MD promotion + fidelity guard.",
    plantedIssues: [
      {
        id: "long_txt_promotion_fidelity",
        severity: "MAJOR",
        description: "txt -> Markdown promoter strips repeated headers/page numbers, de-hyphenates, promotes tables, and fidelity guard blocks numeric drift.",
        keywords: ["promoted", "fidelity"],
        mustMatchEngine: "ingest",
      },
      {
        id: "long_txt_table_arithmetic",
        severity: "CRITICAL",
        description: "Promoted OCR revenue table APAC row sums to 250 (110 + 140) but Total reports 290.",
        keywords: ["row_sum_mismatch", "apac"],
        mustMatchEngine: "corporate-math",
      },
    ],
  },
  {
    id: "long-500k-contradiction",
    category: "Long-Doc / Format Stress",
    fileName: "long-500k-contradiction.md",
    format: "markdown",
    domainProfile: "corporate-legal",
    topology: "MID",
    description:
      "515k+ token handbook with conflicting liability caps ($4,000,000 vs $400,000) and key rotation constants (30 days vs 365 days) at ~8% and ~87%.",
    plantedIssues: [
      {
        id: "long_500k_liability_contradiction",
        severity: "CRITICAL",
        description: "Section 3.2 (~8%) sets Aggregate Liability Cap at $4,000,000 while Exhibit K Clause 24.7 (~87%) caps it at $400,000.",
        keywords: ["liability cap", "400,000"],
        mustMatchEngine: "rlm",
      },
      {
        id: "long_500k_key_rotation_contradiction",
        severity: "MAJOR",
        description: "Section 3.2 requires 30 days Key Rotation Interval while Exhibit K Clause 24.7 relaxes it to 365 days.",
        keywords: ["key rotation", "365 days"],
        mustMatchEngine: "rlm",
      },
    ],
  },
];

export function buildAcademicMlMarkdown(): string {
  return [
    "# FlashSparse: Sub-Quadratic Token Routing for Long-Context Transformers",
    "",
    "## Abstract",
    "Long-context transformers suffer from quadratic attention bottlenecks. We introduce FlashSparse, combining sparse top-k token routing with INT4 KV-cache quantization. FlashSparse achieves a 2.8x end-to-end speedup with zero accuracy loss across all sequence lengths up to 64k.",
    "",
    "## 1. Introduction",
    "Existing dense attention models remain slow at 32k-64k context windows. Prior evaluations focus exclusively on Standard Transformer (2017) and Linformer (2020), which we use as our primary baselines throughout Section 3.",
    "",
    "## 2. Method",
    "FlashSparse applies two components: (1) learned top-k token routing at each layer and (2) asymmetric INT4 KV-cache quantization. We claim both sparse top-k routing and INT4 KV-cache quantization are individually essential for retaining long-context recall.",
    "",
    "## 3. Experimental Results and Ablations",
    "Table 1 reports wall-clock speedup and WikiText-103 accuracy/perplexity across sequence lengths, alongside our quantization ablation.",
    "",
    "| Configuration | Context | Speedup | Accuracy / Delta |",
    "| --- | --- | --- | --- |",
    "| Standard Transformer (2017) | 4k | 1.00x | 91.2% (baseline) |",
    "| Linformer (2020) | 4k | 1.18x | 87.9% (-3.3%) |",
    "| FlashSparse (Full) | 4k | 1.35x | 91.0% (-0.2%) |",
    "| FlashSparse (Full) | 64k | 2.15x | 87.1% (-4.1%) |",
    "| FlashSparse w/o INT4 Quantization | 64k | 1.80x | 88.0% (-3.2%) |",
    "",
    "Notice that Table 1 omits any ablation removing sparse top-k routing (dense attention + INT4 only) and does not compare against recent 2024-2025 linear or distributed sparse baselines.",
    "",
    "## 4. Conclusion",
    "FlashSparse provides practical long-context inference improvements.",
  ].join("\n");
}

export function buildAcademicTheory2ColPdf(): Uint8Array {
  // Left column x=42 (max ~220pt width => right < 0.44), Right column x=322 (left > 0.52)
  const page1Ops = [
    `BT /F1 15 Tf 95 750 Td (${escapePdfText("Convergence Bounds for Non-Convex Sparse Optimization")}) Tj ET`,
    `BT /F1 10 Tf 70 726 Td (${escapePdfText("Abstract: We analyze stochastic gradient descent on non-convex sparse manifolds [1, 2, 3, 4].")}) Tj ET`,
    // Left column (top to bottom)
    `BT /F1 11 Tf 42 685 Td (${escapePdfText("1. Introduction and Claim")}) Tj ET`,
    `BT /F1 9.5 Tf 42 668 Td (${escapePdfText("Prior work [1] studies attention scaling.")}) Tj ET`,
    `BT /F1 9.5 Tf 42 652 Td (${escapePdfText("Overstated Claim: We prove matching tight")}) Tj ET`,
    `BT /F1 9.5 Tf 42 638 Td (${escapePdfText("lower bounds for all non-convex losses.")}) Tj ET`,
    `BT /F1 10 Tf 42 612 Td (${escapePdfText("Lemma 1 (Uniform Continuity)")}) Tj ET`,
    `BT /F1 9.5 Tf 42 596 Td (${escapePdfText("For all x there exists delta > 0 such that")}) Tj ET`,
    `BT /F1 9.5 Tf 42 582 Td (${escapePdfText("|x-y| < delta implies |f(x)-f(y)| < eps.")}) Tj ET`,
    `BT /F1 9.5 Tf 42 566 Td (${escapePdfText("Proof treats delta as depending on x [2].")}) Tj ET`,
    // Right column (same Y band)
    `BT /F1 11 Tf 322 685 Td (${escapePdfText("2. Main Convergence Theorems")}) Tj ET`,
    `BT /F1 10 Tf 322 668 Td (${escapePdfText("Theorem 2 (Contraction Rate)")}) Tj ET`,
    `BT /F1 9.5 Tf 322 652 Td (${escapePdfText("Error satisfies E_k <= C / (1 - rho)")}) Tj ET`,
    `BT /F1 9.5 Tf 322 638 Td (${escapePdfText("for all contraction factors rho in [0, 1].")}) Tj ET`,
    `BT /F1 10 Tf 322 612 Td (${escapePdfText("Theorem 3 (Dimension-Free Bound)")}) Tj ET`,
    `BT /F1 9.5 Tf 322 596 Td (${escapePdfText("SGD achieves O(1/sqrt(T)) independent of d.")}) Tj ET`,
    `BT /F1 9.5 Tf 322 582 Td (${escapePdfText("Step 4 uses a covering net of size 2^d [3, 4].")}) Tj ET`,
    `BT /F1 9.5 Tf 322 566 Td (${escapePdfText("This exponential constant is hidden in O().")}) Tj ET`,
  ];

  const page2Ops = [
    `BT /F1 12 Tf 45 730 Td (${escapePdfText("References")}) Tj ET`,
    `BT /F1 9.5 Tf 45 702 Td (${escapePdfText('[1] Ashish Vaswani and Noam Shazeer. "Attention Is All You Need." NeurIPS, 2017. doi:10.5555/3295222.3295349')}) Tj ET`,
    `BT /F1 9.5 Tf 45 680 Td (${escapePdfText('[2] Q. Phantom. "Universal Spectral Bounds for Quantum Transformers." ICML, 2025.')}) Tj ET`,
    `BT /F1 9.5 Tf 45 658 Td (${escapePdfText('[3] Jane Doe and John Smith. "Deep Residual Learning for Image Recognition." ICML, 2016.')}) Tj ET`,
    `BT /F1 9.5 Tf 45 636 Td (${escapePdfText('[4] Alice Researcher. "Sparse Autoencoders for Mechanistic Interpretability." arXiv:2401.01234, 2024.')}) Tj ET`,
  ];

  return buildMinimalPdfBytes([page1Ops, page2Ops]);
}

export function buildAcademicEmpiricalTexZip(): Uint8Array {
  const mainTex = [
    "\\documentclass{article}",
    "\\title{Cohort Efficacy Study of Adaptive Therapy}",
    "\\begin{document}",
    "\\maketitle",
    "\\section{Study Design}",
    "We enrolled 250 patients (120 Control, 130 Treatment) \\cite{vaswani2017attention}.",
    "Across 15 secondary clinical endpoints we report nominal p < 0.05 without Bonferroni or FDR adjustment.",
    "\\input{sections/results}",
    "\\end{document}",
  ].join("\n");

  const resultsTex = [
    "\\section{Cohort Outcomes}",
    "Table 1 summarizes enrollment and follow-up counts across cohorts.",
    "\\begin{tabular}{lccc}",
    "Cohort & Baseline & Followup & Total \\\\",
    "\\hline",
    "Control & 120 & 115 & 235 \\\\",
    "Treatment & 130 & 128 & 290 \\\\",
    "\\end{tabular}",
    "",
    "Treatment patients exhibited 14.2% fewer adverse events at follow-up.",
  ].join("\n");

  const refsBib = [
    "@inproceedings{vaswani2017attention,",
    "  title = {Attention Is All You Need},",
    "  author = {Ashish Vaswani and Noam Shazeer},",
    "  year = {2017},",
    "  booktitle = {NeurIPS},",
    "  doi = {10.5555/3295222.3295349}",
    "}",
  ].join("\n");

  return buildZipBytes([
    { path: "main.tex", content: mainTex },
    { path: "sections/results.tex", content: resultsTex },
    { path: "refs.bib", content: refsBib },
  ]);
}

export function buildCorporateLegalDocx(): Uint8Array {
  return buildDocxBytes({
    paragraphs: [
      { text: "Master Enterprise Services Agreement", heading: true },
      {
        text: 'Section 1. Definitions. "Vendor" means Acme Cloud Corp. "Client" means Buyer Inc. "Confidential Information" means all non-public business and technical disclosures.',
      },
      {
        text: "Clause 2.1 Grant of License. Client and its Permitted Affiliates may access and use the Services during the Subscription Term.",
      },
      {
        text: "Clause 4.2 Limitation of Liability. Vendor's aggregate cumulative liability for all claims arising out of this Agreement shall not exceed $1,500,000.",
      },
      {
        text: "Clause 7.3 Indemnification. Vendor shall defend Client and Permitted Affiliates against third-party intellectual property claims.",
      },
      {
        text: "Schedule C Clause 9.1 Liability Override. Notwithstanding anything to the contrary in Clause 4.2, Vendor's maximum aggregate liability under this Agreement is strictly capped at $150,000.",
      },
    ],
    tables: [
      [
        ["Schedule", "Fees", "Term"],
        ["Enterprise Core", "$600,000", "12 Months"],
      ],
    ],
    comments: [
      {
        id: "1",
        author: "Legal Ops",
        text: "Confirm whether Permitted Affiliates is defined in Section 1 and reconcile Clause 4.2 vs Schedule C.",
      },
    ],
    footnotes: [
      {
        id: "1",
        text: "Schedule C governs Order Form #2025-09.",
      },
    ],
  });
}

export function buildCorporateFinancePdf(): Uint8Array {
  const page1Ops = [
    `BT /F1 15 Tf 60 740 Td (${escapePdfText("Q4 2025 Financial Performance Memo")}) Tj ET`,
    `BT /F1 11 Tf 60 710 Td (${escapePdfText("1. Segment Revenue Reconciliation ($M)")}) Tj ET`,
    // Well-spaced 5-column table (x = 60, 175, 265, 365, 470)
    `BT /F1 10 Tf 60 680 Td (Segment) Tj ET`,
    `BT /F1 10 Tf 175 680 Td (2024) Tj ET`,
    `BT /F1 10 Tf 265 680 Td (2025) Tj ET`,
    `BT /F1 10 Tf 365 680 Td (YoY_Growth) Tj ET`,
    `BT /F1 10 Tf 470 680 Td (Total) Tj ET`,

    `BT /F1 10 Tf 60 660 Td (Cloud) Tj ET`,
    `BT /F1 10 Tf 175 660 Td (400) Tj ET`,
    `BT /F1 10 Tf 265 660 Td (500) Tj ET`,
    `BT /F1 10 Tf 365 660 Td (35.0%) Tj ET`,
    `BT /F1 10 Tf 470 660 Td (900) Tj ET`,

    `BT /F1 10 Tf 60 640 Td (Services) Tj ET`,
    `BT /F1 10 Tf 175 640 Td (100) Tj ET`,
    `BT /F1 10 Tf 265 640 Td (120) Tj ET`,
    `BT /F1 10 Tf 365 640 Td (20.0%) Tj ET`,
    `BT /F1 10 Tf 470 640 Td (250) Tj ET`,

    `BT /F1 10 Tf 60 600 Td (${escapePdfText("Management Commentary: Cloud 2025 revenue reached $580M on strong enterprise expansion.")}) Tj ET`,
  ];

  return buildMinimalPdfBytes([page1Ops]);
}

export function buildCorporateDeckPptx(): Uint8Array {
  return buildPptxBytes([
    {
      slideNumber: 1,
      title: "Series B Board Update — Q4 Performance",
      bullets: [
        "Annual recurring revenue scaled to $49M in Q4.",
        "Enterprise pipeline grew 38% quarter-over-quarter.",
      ],
      chart: {
        title: "Quarterly ARR ($M)",
        seriesName: "ARR ($M)",
        categories: ["Q1", "Q2", "Q3", "Q4"],
        values: [28, 34, 41, 49],
      },
      speakerNotes: "Open with enterprise momentum and Q4 ARR milestone.",
    },
    {
      slideNumber: 2,
      title: "Enterprise Retention Metrics",
      bullets: [
        "Net Dollar Retention (NDR) reached 132% across customers in Q4.",
        "Gross logo retention held above 94%.",
      ],
      tables: [
        [
          ["Cohort", "Q3 NDR", "Q4 NDR"],
          ["Enterprise", "124%", "132%"],
        ],
      ],
      speakerNotes:
        "Internal note: Headline 132% excludes 14 churned SMB accounts; true blended NDR is 108%.",
    },
    {
      slideNumber: 3,
      title: "Onboarding Conversion Efficiency",
      bullets: [
        "New onboarding flow improved 14-day conversion by +62% compared to our deprecated 2021 legacy portal.",
        "No comparison is shown against Q3 2025 or industry median benchmarks.",
      ],
      speakerNotes: "Highlight +62% lift over 2021 baseline.",
    },
  ]);
}

export function buildLongTxtOcrDump(): string {
  return [
    "ACME HOLDINGS CONFIDENTIAL DRAFT",
    "1. Executive Summary",
    "Our auto-",
    "mated inter-",
    "national logistics platform delivered -12.4% unit cost reduction using state-of-the-art routing.",
    "• Automated customs reconciliation deployed across 14 hubs",
    "(a) Zero compliance exceptions recorded in Q4",
    "",
    "Page 1",
    "",
    "ACME HOLDINGS CONFIDENTIAL DRAFT",
    "2.1 Regional Revenue Table",
    "Region      Q3      Q4      Total",
    "Americas    200     240     440",
    "APAC        110     140     290",
    "",
    "Page 2",
    "",
    "ACME HOLDINGS CONFIDENTIAL DRAFT",
    "2.2 Operational Notes",
    "Management expects continued cost discipline into FY26.",
    "",
    "Page 3",
    "",
    "ACME HOLDINGS CONFIDENTIAL DRAFT",
    "3. Appendix",
    "All currency figures are reported in millions of USD.",
    "",
    "Page 4",
  ].join("\n");
}

export function generateFixtureBytes(
  id: GoldenFixtureSpec["id"],
): Uint8Array | string {
  switch (id) {
    case "academic-ml":
      return buildAcademicMlMarkdown();
    case "academic-theory-2col":
      return buildAcademicTheory2ColPdf();
    case "academic-empirical":
      return buildAcademicEmpiricalTexZip();
    case "corporate-legal":
      return buildCorporateLegalDocx();
    case "corporate-finance":
      return buildCorporateFinancePdf();
    case "corporate-deck":
      return buildCorporateDeckPptx();
    case "long-txt-ocr":
      return buildLongTxtOcrDump();
    case "long-500k-contradiction":
      return build500kContradictionMarkdown(515_000).markdown;
    default:
      throw new Error(`Unknown golden fixture id: ${id}`);
  }
}

function getOptionalFs(): {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string) => Uint8Array;
  writeFileSync: (p: string, data: Uint8Array | string) => void;
  mkdirSync: (p: string, opts?: { recursive?: boolean }) => void;
} | null {
  try {
    const proc = (
      globalThis as unknown as {
        process?: { getBuiltinModule?: (name: string) => unknown };
      }
    ).process;
    if (typeof proc?.getBuiltinModule === "function") {
      return proc.getBuiltinModule("node:fs") as {
        existsSync: (p: string) => boolean;
        readFileSync: (p: string) => Uint8Array;
        writeFileSync: (p: string, data: Uint8Array | string) => void;
        mkdirSync: (p: string, opts?: { recursive?: boolean }) => void;
      };
    }
  } catch {
    // Ignore outside Node
  }
  return null;
}

function getFixturesDirPath(): string | null {
  try {
    const fixturesUrl = new URL("../fixtures/", import.meta.url);
    if (fixturesUrl.protocol !== "file:") return null;
    let pathname = decodeURIComponent(fixturesUrl.pathname);
    // Normalize Windows leading slash `/C:/...` -> `C:/...`
    if (/^\/[a-zA-Z]:\//.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname;
  } catch {
    return null;
  }
}

/**
 * Ensures all 8 fixture files exist on disk under `packages/eval/fixtures/`.
 */
export function materializeGoldenFixtures(): string[] {
  const fs = getOptionalFs();
  const dir = getFixturesDirPath();
  if (!fs || !dir) return [];

  fs.mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const spec of GOLDEN_CORPUS_MANIFEST) {
    const fullPath = `${dir}${spec.fileName}`;
    const content = generateFixtureBytes(spec.id);
    const bytes = typeof content === "string" ? utf8Encoder.encode(content) : content;
    fs.writeFileSync(fullPath, bytes);
    written.push(fullPath);
  }
  return written;
}

/**
 * Loads all 8 golden fixtures from `packages/eval/fixtures/` (materializing if absent).
 */
export function loadGoldenCorpus(): LoadedGoldenFixture[] {
  const fs = getOptionalFs();
  const dir = getFixturesDirPath();

  return GOLDEN_CORPUS_MANIFEST.map((spec) => {
    let data: Uint8Array | string | undefined;
    if (fs && dir) {
      const fullPath = `${dir}${spec.fileName}`;
      if (!fs.existsSync(fullPath)) {
        fs.mkdirSync(dir, { recursive: true });
        const generated = generateFixtureBytes(spec.id);
        const bytes =
          typeof generated === "string"
            ? utf8Encoder.encode(generated)
            : generated;
        fs.writeFileSync(fullPath, bytes);
      }
      const rawBytes = fs.readFileSync(fullPath);
      const u8 = new Uint8Array(
        rawBytes.buffer,
        rawBytes.byteOffset,
        rawBytes.byteLength,
      );
      data =
        spec.format === "markdown" || spec.format === "txt"
          ? new TextDecoder().decode(u8)
          : u8;
    } else {
      data = generateFixtureBytes(spec.id);
    }

    return {
      ...spec,
      data,
    };
  });
}

// Re-export type markers for callers
export type { DomainProfile, InputFormat, Severity, Topology };
