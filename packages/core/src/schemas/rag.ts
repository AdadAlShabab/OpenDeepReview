import { z } from "zod";
import { DocumentLocationSchema } from "./review.js";

export const BlockTypeSchema = z.enum([
  "prose",
  "theorem",
  "proof",
  "table",
  "clause",
  "footnote",
  "reference",
  "slide",
  "code",
]);
export type BlockType = z.infer<typeof BlockTypeSchema>;

export const HierarchicalChunkSchema = z.object({
  chunkId: z.string().min(1),
  parentId: z.string().optional(),
  isParent: z.boolean(),
  docId: z.string().min(1),
  sectionPath: z.string(),
  mdStartLine: z.number().int().min(1),
  mdEndLine: z.number().int().min(1),
  pageRange: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
  slideRange: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
  blockType: BlockTypeSchema,
  text: z.string(),
  tokenEstimate: z.number().int().nonnegative(),
  labels: z.array(z.string()),
  definedTerms: z.array(z.string()),
  citations: z.array(z.string()),
});
export type HierarchicalChunk = z.infer<typeof HierarchicalChunkSchema>;

export const CrossRefGraphSchema = z.object({
  definitions: z.record(z.string(), z.string()),
  edges: z.record(z.string(), z.array(z.string())),
});
export type CrossRefGraph = z.infer<typeof CrossRefGraphSchema>;

export const RagEvidenceCardSchema = z.object({
  chunkId: z.string().min(1),
  parentChunkId: z.string().optional(),
  score: z.number(),
  bm25Score: z.number().optional(),
  vectorScore: z.number().optional(),
  expandedViaCrossRef: z.boolean(),
  sectionPath: z.string(),
  blockType: BlockTypeSchema,
  excerpt: z.string(),
  mdStartLine: z.number().int().min(1),
  mdEndLine: z.number().int().min(1),
  location: DocumentLocationSchema.optional(),
});
export type RagEvidenceCard = z.infer<typeof RagEvidenceCardSchema>;

export const RagSnapshotSchema = z.object({
  version: z.literal(1),
  docSha256: z.string(),
  embeddingMode: z.enum(["local-transformers", "byok-api", "bm25-only"]),
  embeddingModel: z.string().optional(),
  dimensions: z.number().int().positive().optional(),
  oramaSerializedJson: z.string(),
  chunks: z.array(HierarchicalChunkSchema),
  crossRefGraph: CrossRefGraphSchema,
  createdAt: z.string(),
});
export type RagSnapshot = z.infer<typeof RagSnapshotSchema>;
