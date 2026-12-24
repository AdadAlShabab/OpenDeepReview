import { z } from "zod";
import { AnchoredReviewCommentSchema } from "./review.js";

export const RlmToolNameSchema = z.enum([
  "list_sections",
  "read_span",
  "grep_regex",
  "search_rag",
  "get_table",
  "calc_table_audit",
  "sub_call",
  "map_sub_calls",
  "scratchpad_set",
  "emit_comment",
  "finalize",
]);
export type RlmToolName = z.infer<typeof RlmToolNameSchema>;

export const RlmSliceRefSchema = z.object({
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
});
export type RlmSliceRef = z.infer<typeof RlmSliceRefSchema>;

export const RlmSubCallItemSchema = z.object({
  id: z.string().min(1),
  role: z.string().min(1),
  instruction: z.string().min(1),
  sliceRef: RlmSliceRefSchema,
  reasoningTier: z.enum(["fast", "standard", "reasoning"]).default("standard"),
});
export type RlmSubCallItem = z.infer<typeof RlmSubCallItemSchema>;

export const RlmActionSchema = z.discriminatedUnion("tool", [
  z.object({
    tool: z.literal("list_sections"),
    maxDepth: z.number().int().min(1).max(6).default(3),
  }),
  z.object({
    tool: z.literal("read_span"),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
  }),
  z.object({
    tool: z.literal("grep_regex"),
    pattern: z.string().min(1),
    flags: z.string().max(6).optional(),
    scopeSection: z.string().optional(),
    maxHits: z.number().int().min(1).max(50).default(25),
  }),
  z.object({
    tool: z.literal("search_rag"),
    query: z.string().min(1),
    topK: z.number().int().min(1).max(20).default(6),
    blockTypes: z
      .array(
        z.enum([
          "prose",
          "theorem",
          "proof",
          "table",
          "clause",
          "footnote",
          "reference",
          "slide",
          "code",
        ]),
      )
      .optional(),
  }),
  z.object({
    tool: z.literal("get_table"),
    tableId: z.string().min(1),
  }),
  z.object({
    tool: z.literal("calc_table_audit"),
    tableId: z.string().min(1),
  }),
  z.object({
    tool: z.literal("sub_call"),
    role: z.string().min(1),
    instruction: z.string().min(1),
    sliceRef: RlmSliceRefSchema,
    reasoningTier: z.enum(["fast", "standard", "reasoning"]).default("standard"),
  }),
  z.object({
    tool: z.literal("map_sub_calls"),
    items: z.array(RlmSubCallItemSchema).min(1).max(30),
    maxConcurrency: z.number().int().min(1).max(6).default(3),
  }),
  z.object({
    tool: z.literal("scratchpad_set"),
    key: z.string().min(1),
    value: z.string(),
  }),
  z.object({
    tool: z.literal("emit_comment"),
    comment: AnchoredReviewCommentSchema,
  }),
  z.object({
    tool: z.literal("finalize"),
    summaryDraft: z.string(),
  }),
]);
export type RlmAction = z.infer<typeof RlmActionSchema>;

export const RlmTraceEntrySchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  depth: z.number().int().nonnegative(),
  action: RlmActionSchema,
  resultSummary: z.string(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  latencyMs: z.number().nonnegative(),
  modelUsed: z.string().optional(),
  parentStepIndex: z.number().int().nonnegative().optional(),
  blockedReason: z.string().optional(),
});
export type RlmTraceEntry = z.infer<typeof RlmTraceEntrySchema>;

export const RlmSessionStateSchema = z.object({
  runId: z.string().min(1),
  iteration: z.number().int().nonnegative(),
  depth: z.number().int().nonnegative(),
  maxDepth: z.number().int().min(1).max(3),
  maxIterations: z.number().int().min(1),
  maxSubCalls: z.number().int().nonnegative(),
  subCallsUsed: z.number().int().nonnegative(),
  visitedSpans: z.array(z.tuple([z.number().int().min(1), z.number().int().min(1)])),
  actionHistoryHashes: z.array(z.string()),
  scratchpad: z.record(z.string(), z.string()),
  emittedComments: z.array(AnchoredReviewCommentSchema),
  trace: z.array(RlmTraceEntrySchema),
  summaryDraft: z.string().optional(),
  completed: z.boolean(),
});
export type RlmSessionState = z.infer<typeof RlmSessionStateSchema>;
