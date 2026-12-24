import { z } from "zod";

export const SeveritySchema = z.enum(["CRITICAL", "MAJOR", "MINOR", "SUGGESTION"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const TopologySchema = z.enum(["LOW", "MID", "HIGH", "EXTRA_HIGH"]);
export type Topology = z.infer<typeof TopologySchema>;

export const ContextModeSchema = z.enum(["AUTO", "GLOBAL", "RAG", "RLM"]);
export type ContextMode = z.infer<typeof ContextModeSchema>;

export const DomainProfileSchema = z.enum([
  "academic-ml",
  "academic-theory",
  "academic-empirical",
  "corporate-legal",
  "corporate-finance",
  "corporate-rfc",
  "corporate-deck",
]);
export type DomainProfile = z.infer<typeof DomainProfileSchema>;

export const DomainProfileOrCustomSchema = DomainProfileSchema.or(z.string().min(1));
export type DomainProfileOrCustom = z.infer<typeof DomainProfileOrCustomSchema>;

export const NormalizedBoundingBoxSchema = z
  .object({
    left: z.number().min(0).max(1),
    top: z.number().min(0).max(1),
    right: z.number().min(0).max(1),
    bottom: z.number().min(0).max(1),
  })
  .refine((box) => box.left <= box.right, {
    message: "NormalizedBoundingBox requires left <= right",
    path: ["left"],
  })
  .refine((box) => box.top <= box.bottom, {
    message: "NormalizedBoundingBox requires top <= bottom",
    path: ["top"],
  });
export type NormalizedBoundingBox = z.infer<typeof NormalizedBoundingBoxSchema>;

export const TextQuoteSelectorSchema = z.object({
  exact: z.string(),
  prefix: z.string().optional(),
  suffix: z.string().optional(),
});
export type TextQuoteSelector = z.infer<typeof TextQuoteSelectorSchema>;

export const PdfLocationSchema = z.object({
  kind: z.literal("pdf"),
  pageNumber: z.number().int().min(1),
  quoteSelector: TextQuoteSelectorSchema,
  boundingBoxes: z.array(NormalizedBoundingBoxSchema).max(50),
});
export type PdfLocation = z.infer<typeof PdfLocationSchema>;

export const TextLocationSchema = z.object({
  kind: z.literal("text"),
  firstLine: z.number().int().min(1),
  lastLine: z.number().int().min(1),
  firstColumn: z.number().int().min(1).optional(),
  lastColumn: z.number().int().min(1).optional(),
  quotedLinePreview: z.string(),
});
export type TextLocation = z.infer<typeof TextLocationSchema>;

export const SlideLocationSchema = z.object({
  kind: z.literal("slide"),
  slideNumber: z.number().int().min(1),
  elementIndex: z.number().int().min(0).optional(),
  quoteSelector: TextQuoteSelectorSchema,
});
export type SlideLocation = z.infer<typeof SlideLocationSchema>;

export const DocumentLocationSchema = z.discriminatedUnion("kind", [
  PdfLocationSchema,
  TextLocationSchema,
  SlideLocationSchema,
]);
export type DocumentLocation = z.infer<typeof DocumentLocationSchema>;

export const CitationVerdictSchema = z.enum([
  "OK",
  "MINOR_MISMATCH",
  "MAJOR_MISMATCH",
  "VERIFIED_BY_SEARCH",
  "NOT_FOUND",
  "HALLUCINATED",
  "SKIPPED",
]);
export type CitationVerdict = z.infer<typeof CitationVerdictSchema>;

export const CitationFieldComparisonSchema = z.object({
  field: z.enum(["title", "authors", "year", "venue", "doi", "pages"]),
  extracted: z.string().optional(),
  retrieved: z.string().optional(),
  matches: z.boolean(),
  note: z.string().optional(),
});
export type CitationFieldComparison = z.infer<typeof CitationFieldComparisonSchema>;

export const CitationReportSchema = z.object({
  refNum: z.number().int().min(1),
  rawReference: z.string(),
  citationKey: z.string().optional(),
  entryType: z.enum(["paper", "non_paper"]),
  finalVerdict: CitationVerdictSchema,
  retrievedBibtex: z.string().optional(),
  sourceUrls: z.array(z.url()).default([]),
  firstAuthorFamilyNameMatch: z.boolean().optional(),
  fieldComparisons: z.array(CitationFieldComparisonSchema),
  faithfulnessNote: z.string().optional(),
  faithfulnessStatus: z
    .enum(["SUPPORTED", "OVERSTATED", "CONTRADICTED", "NOT_CHECKED"])
    .optional(),
});
export type CitationReport = z.infer<typeof CitationReportSchema>;

export const AnchoredReviewCommentSchema = z.object({
  commentId: z.string(),
  severity: SeveritySchema,
  category: z.string(),
  summary: z.string(),
  bodyMarkdown: z.string(),
  suggestedEdit: z.string().optional(),
  anchorStatus: z.enum(["EXACT", "FUZZY", "UNANCHORED"]),
  location: DocumentLocationSchema.optional(),
  pageHint: z.number().int().min(1).optional(),
  quoteHint: TextQuoteSelectorSchema.optional(),
  citationReport: CitationReportSchema.optional(),
  sourceAgents: z.array(z.string()),
  skepticVerdict: z.enum(["CONFIRMED", "DOWNGRADED", "SKIPPED"]).default("SKIPPED"),
});
export type AnchoredReviewComment = z.infer<typeof AnchoredReviewCommentSchema>;

export const ScoutFindingSchema = z.object({
  findingId: z.string(),
  kind: z.enum([
    "HISTORIAN_WORK",
    "MISSING_BASELINE",
    "NOVELTY_OVERLAP",
    "CORPORATE_RISK",
    "CLAUSE_CONFLICT",
    "SLIDE_ALIGNMENT",
  ]),
  title: z.string(),
  summary: z.string(),
  authors: z.array(z.string()).optional(),
  year: z.number().int().optional(),
  venue: z.string().optional(),
  doi: z.string().optional(),
  arxivId: z.string().optional(),
  url: z.url().optional(),
  verifiedSource: z.enum([
    "OPENALEX",
    "ARXIV",
    "CROSSREF",
    "SEMANTIC_SCHOLAR",
    "INTERNAL_RAG",
  ]),
  relevanceNote: z.string(),
  affectedSections: z.array(z.string()),
});
export type ScoutFinding = z.infer<typeof ScoutFindingSchema>;

export const RevisionTriageStatusSchema = z.enum([
  "UNTRIAGED",
  "AGREE",
  "DISCUSS",
  "CLARIFY",
  "FIXED",
  "WONT_FIX",
]);
export type RevisionTriageStatus = z.infer<typeof RevisionTriageStatusSchema>;

export const RevisionTriageSchema = z.object({
  commentId: z.string(),
  reviewId: z.string(),
  status: RevisionTriageStatusSchema,
  note: z.string(),
  owner: z.string().optional(),
  priorityOrder: z.number().int().optional(),
  updatedAt: z.string(),
});
export type RevisionTriage = z.infer<typeof RevisionTriageSchema>;

export const VersionDiffStatusSchema = z.enum([
  "RESOLVED",
  "PARTIALLY_RESOLVED",
  "UNRESOLVED",
  "REGRESSED",
  "NEW_ISSUE",
]);
export type VersionDiffStatus = z.infer<typeof VersionDiffStatusSchema>;

export const VersionDiffItemSchema = z.object({
  diffId: z.string(),
  v1ReviewId: z.string(),
  v2ReviewId: z.string().optional(),
  v1CommentId: z.string().optional(),
  v2CommentId: z.string().optional(),
  status: VersionDiffStatusSchema,
  confidence: z.number().min(0).max(1),
  evidenceQuote: z.string(),
  v2Location: DocumentLocationSchema.optional(),
  explanation: z.string(),
  sectionPath: z.string().optional(),
});
export type VersionDiffItem = z.infer<typeof VersionDiffItemSchema>;

export const PipelineNodeTraceSchema = z.object({
  nodeId: z.string(),
  stage: z.string(),
  provider: z.string(),
  model: z.string(),
  keyId: z.string(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  latencyMs: z.number().nonnegative(),
  status: z.enum(["OK", "RETRIED", "FAILED_OVER", "ERROR"]),
  startedAt: z.string(),
});
export type PipelineNodeTrace = z.infer<typeof PipelineNodeTraceSchema>;
