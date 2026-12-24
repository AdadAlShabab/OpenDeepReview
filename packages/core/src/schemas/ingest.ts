import { z } from "zod";
import { DocumentLocationSchema, NormalizedBoundingBoxSchema } from "./review.js";

export const InputFormatSchema = z.enum([
  "pdf",
  "latex",
  "markdown",
  "txt",
  "docx",
  "pptx",
  "html",
]);
export type InputFormat = z.infer<typeof InputFormatSchema>;

export const SourceSpanMapEntrySchema = z.object({
  mdStartLine: z.number().int().min(1),
  mdEndLine: z.number().int().min(1),
  location: DocumentLocationSchema,
  sectionPath: z.string().optional(),
  blockType: z.string().optional(),
  sourceFileId: z.string().optional(),
});
export type SourceSpanMapEntry = z.infer<typeof SourceSpanMapEntrySchema>;

export const FidelityCheckResultSchema = z.object({
  passed: z.boolean(),
  score: z.number().min(0).max(1),
  numericTokenMatch: z.number().min(0).max(1),
  citationKeyMatch: z.number().min(0).max(1),
  alnumTokenMatch: z.number().min(0).max(1),
  mismatchedTokens: z.array(z.string()),
  fallbackUsed: z.boolean(),
});
export type FidelityCheckResult = z.infer<typeof FidelityCheckResultSchema>;

export const MarkdownIRResultSchema = z.object({
  markdownIR: z.string(),
  frontmatter: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  sourceSpanMap: z.array(SourceSpanMapEntrySchema),
  qualityScore: z.number().min(0).max(1),
  headingsCount: z.number().int().nonnegative(),
  tablesCount: z.number().int().nonnegative(),
  citationsCount: z.number().int().nonnegative(),
  cleanedByLlm: z.boolean(),
  fidelityCheck: FidelityCheckResultSchema.optional(),
});
export type MarkdownIRResult = z.infer<typeof MarkdownIRResultSchema>;

export const ParsedTableSchema = z.object({
  tableId: z.string().min(1),
  caption: z.string().optional(),
  mdStartLine: z.number().int().min(1),
  mdEndLine: z.number().int().min(1),
  headers: z.array(z.string()),
  rows: z.array(z.array(z.string())),
  location: DocumentLocationSchema.optional(),
});
export type ParsedTable = z.infer<typeof ParsedTableSchema>;

export const TableAuditFindingSchema = z.object({
  findingId: z.string().min(1),
  tableId: z.string().min(1),
  kind: z.enum([
    "ROW_SUM_MISMATCH",
    "COL_SUM_MISMATCH",
    "YOY_DRIFT",
    "PROSE_TABLE_MISMATCH",
    "UNIT_MISMATCH",
  ]),
  expectedValue: z.string(),
  actualValue: z.string(),
  delta: z.number(),
  summary: z.string(),
  mdLine: z.number().int().min(1),
  location: DocumentLocationSchema.optional(),
});
export type TableAuditFinding = z.infer<typeof TableAuditFindingSchema>;

export const NormalizedSourceFileSchema = z.object({
  fileId: z.string().min(1),
  fileName: z.string().min(1),
  format: InputFormatSchema,
  sha256: z.string(),
  byteSize: z.number().int().nonnegative(),
  mdStartLine: z.number().int().min(1),
  mdEndLine: z.number().int().min(1),
});
export type NormalizedSourceFile = z.infer<typeof NormalizedSourceFileSchema>;

export const NormalizedSectionSchema = z.object({
  sectionId: z.string().min(1),
  title: z.string(),
  level: z.number().int().min(1),
  mdStartLine: z.number().int().min(1),
  mdEndLine: z.number().int().min(1),
  tokenEstimate: z.number().int().nonnegative(),
  densityScore: z.number().nonnegative(),
});
export type NormalizedSection = z.infer<typeof NormalizedSectionSchema>;

export const BibtexEntrySchema = z.object({
  key: z.string(),
  raw: z.string(),
  fields: z.record(z.string(), z.string()),
});
export type BibtexEntry = z.infer<typeof BibtexEntrySchema>;

export const PageTextItemSchema = z.object({
  str: z.string(),
  bbox: NormalizedBoundingBoxSchema,
});
export type PageTextItem = z.infer<typeof PageTextItemSchema>;

export const PageTextSchema = z.object({
  pageNumber: z.number().int().min(1),
  text: z.string(),
  items: z.array(PageTextItemSchema),
});
export type PageText = z.infer<typeof PageTextSchema>;

export const SlideTextSchema = z.object({
  slideNumber: z.number().int().min(1),
  title: z.string(),
  text: z.string(),
  speakerNotes: z.string(),
  tables: z.array(ParsedTableSchema),
});
export type SlideText = z.infer<typeof SlideTextSchema>;

export const NormalizedDocumentSchema = z.object({
  docId: z.string().min(1),
  parentDocId: z.string().optional(),
  versionNumber: z.number().int().min(1),
  sha256: z.string(),
  title: z.string(),
  format: InputFormatSchema,
  fileName: z.string(),
  byteSize: z.number().int().nonnegative(),
  pageCount: z.number().int().min(1).optional(),
  slideCount: z.number().int().min(1).optional(),
  lineCount: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
  rawText: z.string(),
  markdownIR: z.string(),
  sourceSpanMap: z.array(SourceSpanMapEntrySchema),
  sourceFiles: z.array(NormalizedSourceFileSchema).optional(),
  sections: z.array(NormalizedSectionSchema),
  tables: z.array(ParsedTableSchema),
  rawReferences: z.array(z.string()),
  bibtexEntries: z.array(BibtexEntrySchema),
  definedTerms: z.array(z.string()),
  labels: z.array(z.string()),
  pageTexts: z.array(PageTextSchema).optional(),
  slideTexts: z.array(SlideTextSchema).optional(),
  sanitizedHtmlPreview: z.string().optional(),
  createdAt: z.string(),
});
export type NormalizedDocument = z.infer<typeof NormalizedDocumentSchema>;
