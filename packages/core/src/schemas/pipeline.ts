import { z } from "zod";
import {
  AnchoredReviewCommentSchema,
  CitationReportSchema,
  ContextModeSchema,
  DomainProfileOrCustomSchema,
  PipelineNodeTraceSchema,
  ScoutFindingSchema,
  TopologySchema,
} from "./review.js";
import { RlmSessionStateSchema } from "./rlm.js";
import { TableAuditFindingSchema } from "./ingest.js";
import { FailoverEventSchema } from "./provider.js";

export const PipelineStageSchema = z.enum([
  "INTAKE",
  "SEGMENTATION",
  "SEGMENT_REVIEWS",
  "RLM_LOOP",
  "CITATIONS",
  "SCOUT",
  "SKEPTIC",
  "SYNTHESIS",
  "COMPLETED",
  "PAUSED_QUOTA",
  "FAILED",
]);
export type PipelineStage = z.infer<typeof PipelineStageSchema>;

export const PipelineSegmentSchema = z.object({
  segmentId: z.string().min(1),
  title: z.string(),
  mdStartLine: z.number().int().min(1),
  mdEndLine: z.number().int().min(1),
  computeTier: z.enum(["LIGHT", "MEDIUM", "HIGH"]),
  tokenEstimate: z.number().int().nonnegative(),
});
export type PipelineSegment = z.infer<typeof PipelineSegmentSchema>;

export const SkepticDroppedEntrySchema = z.object({
  comment: AnchoredReviewCommentSchema,
  refutationReason: z.string(),
});
export type SkepticDroppedEntry = z.infer<typeof SkepticDroppedEntrySchema>;

export const PipelineCheckpointSchema = z.object({
  runId: z.string().min(1),
  reviewId: z.string().min(1),
  docId: z.string().min(1),
  docSha256: z.string(),
  topology: TopologySchema,
  contextMode: ContextModeSchema,
  domainProfile: DomainProfileOrCustomSchema,
  stage: PipelineStageSchema,
  completedNodeIds: z.array(z.string()),
  segments: z.array(PipelineSegmentSchema),
  segmentReviews: z.record(z.string(), z.array(AnchoredReviewCommentSchema)),
  rlmState: RlmSessionStateSchema.optional(),
  citationReports: z.array(CitationReportSchema),
  scoutFindings: z.array(ScoutFindingSchema),
  skepticDropped: z.array(SkepticDroppedEntrySchema),
  nodeTraces: z.array(PipelineNodeTraceSchema),
  failoverEvents: z.array(FailoverEventSchema),
  nextResumeAfter: z.string().optional(),
  errorMessage: z.string().optional(),
  updatedAt: z.string(),
});
export type PipelineCheckpoint = z.infer<typeof PipelineCheckpointSchema>;

export const ReviewTelemetrySchema = z.object({
  totalInputTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  totalDurationMs: z.number().nonnegative(),
  callsCount: z.number().int().nonnegative(),
  skepticDroppedCount: z.number().int().nonnegative(),
  failoverEvents: z.array(FailoverEventSchema),
  nodeTraces: z.array(PipelineNodeTraceSchema),
});
export type ReviewTelemetry = z.infer<typeof ReviewTelemetrySchema>;

export const ReviewResultSchema = z.object({
  reviewId: z.string().min(1),
  docId: z.string().min(1),
  parentReviewId: z.string().optional(),
  topology: TopologySchema,
  domainProfile: DomainProfileOrCustomSchema,
  contextModeUsed: z.enum(["GLOBAL", "RAG", "RLM"]),
  status: z.enum(["RUNNING", "PAUSED", "COMPLETED", "PARTIAL", "FAILED"]),
  reviewMarkdown: z.string(),
  anchoredComments: z.array(AnchoredReviewCommentSchema).max(300),
  citationReports: z.array(CitationReportSchema),
  scoutFindings: z.array(ScoutFindingSchema),
  tableAudits: z.array(TableAuditFindingSchema),
  telemetry: ReviewTelemetrySchema,
  createdAt: z.string(),
  completedAt: z.string().optional(),
});
export type ReviewResult = z.infer<typeof ReviewResultSchema>;
