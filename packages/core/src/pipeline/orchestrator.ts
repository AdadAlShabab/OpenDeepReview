import { XMLParser } from "fast-xml-parser";
import { z } from "zod";
import {
  extractCitations,
  verifyCitations,
  type ExtractedCitation,
} from "../citations/index.js";
import {
  anchorQuoteToDocument,
  auditTablesAndProse,
  estimateTokens,
  normalizeWhitespace,
} from "../ingest/index.js";
import {
  AllKeysExhaustedError,
  getProviderCatalogEntry,
  resolveContextMode,
  type FetchLike,
  type KeyPoolRouter,
} from "../providers/index.js";
import {
  createBm25OnlyEmbedder,
  HybridRagStore,
} from "../rag/index.js";
import {
  createRouterRlmPlanner,
  createRouterSubCallExecutor,
  runRlmLoop,
  type RlmRootPlanner,
  type RlmSubCallExecutor,
} from "../rlm/index.js";
import { getRubricPack } from "../rubrics/index.js";
import {
  PipelineCheckpointSchema,
  ReviewResultSchema,
  ScoutFindingSchema,
  type AnchoredReviewComment,
  type ContextMode,
  type DomainProfileOrCustom,
  type DomainRubricPack,
  type FailoverEvent,
  type NormalizedDocument,
  type PipelineCheckpoint,
  type PipelineNodeTrace,
  type PipelineSegment,
  type ProviderId,
  type ProviderKeyEntry,
  type RagEvidenceCard,
  type ReviewResult,
  type RlmSessionState,
  type ScoutFinding,
  type Severity,
  type TableAuditFinding,
  type Topology,
} from "../schemas/index.js";
import {
  buildAcademicScoutPrompt,
  buildCorporateScoutPrompt,
  buildDomainReviewerPrompt,
  buildSkepticPrompt,
  buildSynthesizerPrompt,
  type LiveScholarWorkInput,
} from "./prompts/index.js";

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
});

const SEVERITY_ORDER: Record<Severity, number> = {
  CRITICAL: 0,
  MAJOR: 1,
  MINOR: 2,
  SUGGESTION: 3,
};

const MAX_COMMENTS_CAP = 300;
const SEGMENT_REVIEW_CONCURRENCY = 3;
const CITATIONS_SKEPTIC_KEY = "__citations_skeptic";

export type RagRetrieverLike = Pick<HybridRagStore, "retrieveEvidence">;

export interface SelectContextModeInput {
  doc: NormalizedDocument;
  requestedMode: ContextMode;
  keys: readonly ProviderKeyEntry[];
}

export function selectContextMode(
  input: SelectContextModeInput,
): "GLOBAL" | "RAG" | "RLM" {
  const isMultiFile = (input.doc.sourceFiles?.length ?? 0) > 1;
  return resolveContextMode(
    input.requestedMode,
    input.doc.estimatedTokens,
    input.keys,
    isMultiFile,
  );
}

export interface RunReviewPipelineInput {
  doc: NormalizedDocument;
  router: KeyPoolRouter;
  topology: Topology;
  domainProfile: DomainProfileOrCustom;
  requestedContextMode?: ContextMode;
  customRubrics?: readonly DomainRubricPack[];
  ragStore?: HybridRagStore | RagRetrieverLike;
  checkpoint?: PipelineCheckpoint;
  onCheckpoint?: (checkpoint: PipelineCheckpoint) => Promise<void> | void;
  fetchImpl?: FetchLike;
  proxyBaseUrl?: string;
  useProxyForOpenAlex?: boolean;
  s2ApiKey?: string;
  crossrefMailto?: string;
  rlmPlanner?: RlmRootPlanner;
  rlmSubCallExecutor?: RlmSubCallExecutor;
  runId?: string;
  reviewId?: string;
  parentReviewId?: string;
  signal?: AbortSignal;
}

export interface ResumeFromCheckpointInput
  extends Omit<RunReviewPipelineInput, "topology" | "domainProfile" | "checkpoint"> {
  checkpoint: PipelineCheckpoint;
  topology?: Topology;
  domainProfile?: DomainProfileOrCustom;
}

const ReviewerCommentItemSchema = z.object({
  severity: z.enum(["CRITICAL", "MAJOR", "MINOR", "SUGGESTION"]),
  category: z.string(),
  summary: z.string(),
  bodyMarkdown: z.string(),
  suggestedEdit: z.string().optional(),
  quoteExact: z.string().optional(),
  pageHint: z.number().int().min(1).optional(),
});

const ReviewerOutputSchema = z.object({
  comments: z.array(ReviewerCommentItemSchema).default([]),
});

const AcademicScoutOutputSchema = z.object({
  findings: z
    .array(
      z.object({
        kind: z.enum(["HISTORIAN_WORK", "MISSING_BASELINE", "NOVELTY_OVERLAP"]),
        title: z.string(),
        summary: z.string(),
        relevanceNote: z.string(),
        affectedSections: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

const CorporateScoutOutputSchema = z.object({
  findings: z
    .array(
      z.object({
        kind: z.enum(["CORPORATE_RISK", "CLAUSE_CONFLICT", "SLIDE_ALIGNMENT"]),
        title: z.string(),
        summary: z.string(),
        relevanceNote: z.string(),
        affectedSections: z.array(z.string()).default([]),
        quoteExact: z.string().optional(),
        severity: z.enum(["CRITICAL", "MAJOR", "MINOR", "SUGGESTION"]).default("MAJOR"),
      }),
    )
    .default([]),
});

const SkepticDecisionSchema = z.object({
  verdict: z.enum(["CONFIRMED", "DOWNGRADED", "DROPPED"]),
  reason: z.string(),
});

function createPipelineId(prefix: string): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${rand}`;
}

function buildDeterministicSegments(
  doc: NormalizedDocument,
  topology: Topology,
): PipelineSegment[] {
  const lines = doc.markdownIR.split(/\r?\n/);
  const totalLines = Math.max(1, lines.length);

  if (doc.sections.length === 0) {
    return [
      {
        segmentId: "seg_1",
        title: doc.title || "Document",
        mdStartLine: 1,
        mdEndLine: totalLines,
        computeTier: topology === "LOW" ? "LIGHT" : "MEDIUM",
        tokenEstimate: doc.estimatedTokens,
      },
    ];
  }

  const maxTargetTokens =
    topology === "LOW"
      ? 12_000
      : topology === "MID"
        ? 8_000
        : 5_000;

  const segments: PipelineSegment[] = [];
  let batchTitleParts: string[] = [];
  let batchStart = doc.sections[0].mdStartLine;
  let batchEnd = doc.sections[0].mdEndLine;
  let batchTokens = 0;
  let maxDensity = 0;

  const flush = () => {
    if (batchTitleParts.length === 0) return;
    const computeTier: PipelineSegment["computeTier"] =
      maxDensity >= 0.25 || batchTokens > 4000
        ? "HIGH"
        : topology === "LOW"
          ? "LIGHT"
          : "MEDIUM";
    segments.push({
      segmentId: `seg_${segments.length + 1}`,
      title: batchTitleParts.slice(0, 3).join(" / "),
      mdStartLine: batchStart,
      mdEndLine: batchEnd,
      computeTier,
      tokenEstimate: Math.max(1, batchTokens),
    });
    batchTitleParts = [];
    batchTokens = 0;
    maxDensity = 0;
  };

  for (const sec of doc.sections) {
    if (
      batchTitleParts.length > 0 &&
      batchTokens + sec.tokenEstimate > maxTargetTokens
    ) {
      flush();
      batchStart = sec.mdStartLine;
    }
    if (batchTitleParts.length === 0) {
      batchStart = sec.mdStartLine;
    }
    batchTitleParts.push(sec.title);
    batchEnd = Math.max(batchEnd, sec.mdEndLine);
    batchTokens += sec.tokenEstimate;
    maxDensity = Math.max(maxDensity, sec.densityScore);
  }
  flush();

  return segments;
}

function stripNumericalOverallScores(markdown: string): string {
  // Guard against any stray overall numerical score lines (e.g. "Overall Score: 7/10")
  return markdown
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*(?:#{1,4}\s*)?(?:\*\*)?(?:overall\s+(?:score|rating)|score|rating|recommendation)\s*(?:\*\*)?:\s*(?:\d+(?:\.\d+)?\s*\/\s*\d+|accept|reject)\b/i.test(
          line,
        ),
    )
    .join("\n")
    .trim();
}

function downgradeSeverity(severity: Severity): Severity {
  switch (severity) {
    case "CRITICAL":
      return "MAJOR";
    case "MAJOR":
      return "MINOR";
    case "MINOR":
      return "SUGGESTION";
    case "SUGGESTION":
      return "SUGGESTION";
  }
}

function deduplicateAndRankComments(
  doc: NormalizedDocument,
  rawComments: AnchoredReviewComment[],
): AnchoredReviewComment[] {
  const seen = new Map<string, AnchoredReviewComment>();

  for (const comment of rawComments) {
    let anchored = comment;
    if (comment.quoteHint?.exact) {
      const anchor = anchorQuoteToDocument(doc, {
        exact: comment.quoteHint.exact,
        prefix: comment.quoteHint.prefix,
        suffix: comment.quoteHint.suffix,
        pageHint: comment.pageHint,
      });
      if (anchor.anchorStatus !== "UNANCHORED" && anchor.location) {
        anchored = {
          ...comment,
          anchorStatus: anchor.anchorStatus,
          location: anchor.location,
        };
      }
    }

    const dedupKey = [
      anchored.category.toLowerCase().trim(),
      normalizeWhitespace(anchored.summary).toLowerCase().slice(0, 80),
    ].join("|");

    const existing = seen.get(dedupKey);
    if (!existing) {
      seen.set(dedupKey, anchored);
    } else {
      const keepNew =
        SEVERITY_ORDER[anchored.severity] < SEVERITY_ORDER[existing.severity];
      const winner = keepNew ? anchored : existing;
      const mergedAgents = Array.from(
        new Set([...existing.sourceAgents, ...anchored.sourceAgents]),
      );
      seen.set(dedupKey, {
        ...winner,
        sourceAgents: mergedAgents,
      });
    }
  }

  return Array.from(seen.values())
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, MAX_COMMENTS_CAP);
}

async function fetchLiveScholarWorks(params: {
  doc: NormalizedDocument;
  fetchImpl: FetchLike;
  proxyBaseUrl?: string;
  useProxyForOpenAlex?: boolean;
}): Promise<LiveScholarWorkInput[]> {
  const works: LiveScholarWorkInput[] = [];
  const query = normalizeWhitespace(params.doc.title || "machine learning").slice(0, 120);
  const encodedQuery = encodeURIComponent(query);

  const openAlexUrl =
    params.proxyBaseUrl && params.useProxyForOpenAlex
      ? `${params.proxyBaseUrl.replace(/\/+$/, "")}/v1/proxy/scholar/openalex/works?search=${encodedQuery}&per-page=8`
      : `https://api.openalex.org/works?search=${encodedQuery}&per-page=8`;

  try {
    const oaRes = await params.fetchImpl(openAlexUrl, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (oaRes.ok) {
      const json = (await oaRes.json()) as {
        results?: Array<Record<string, unknown>>;
      };
      for (const w of json.results ?? []) {
        const title = typeof w.title === "string" ? w.title : "";
        if (!title) continue;
        const authorships = Array.isArray(w.authorships) ? w.authorships : [];
        const authors = authorships
          .map((a) => {
            const auth =
              typeof a === "object" && a !== null
                ? (a as Record<string, unknown>).author
                : undefined;
            return typeof auth === "object" && auth !== null && typeof (auth as Record<string, unknown>).display_name === "string"
              ? String((auth as Record<string, unknown>).display_name)
              : "";
          })
          .filter(Boolean);
        const year =
          typeof w.publication_year === "number" ? w.publication_year : undefined;
        const rawDoi = typeof w.doi === "string" ? w.doi : undefined;
        const doi = rawDoi?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
        const url =
          rawDoi ?? (typeof w.id === "string" ? w.id : undefined);
        works.push({
          source: "OPENALEX",
          title,
          authors,
          ...(year !== undefined ? { year } : {}),
          ...(doi ? { doi } : {}),
          ...(url ? { url } : {}),
        });
      }
    }
  } catch {
    // Graceful network fallback
  }

  const arxivUrl = params.proxyBaseUrl
    ? `${params.proxyBaseUrl.replace(/\/+$/, "")}/v1/proxy/scholar/arxiv/api/query?search_query=all:${encodedQuery}&max_results=6`
    : `https://export.arxiv.org/api/query?search_query=all:${encodedQuery}&max_results=6`;

  try {
    const arRes = await params.fetchImpl(arxivUrl, {
      method: "GET",
      headers: { accept: "application/atom+xml, text/xml" },
    });
    if (arRes.ok) {
      const xml = await arRes.text();
      const parsed = xmlParser.parse(xml) as {
        feed?: { entry?: unknown[] | unknown };
      };
      const rawEntries = parsed?.feed?.entry
        ? Array.isArray(parsed.feed.entry)
          ? parsed.feed.entry
          : [parsed.feed.entry]
        : [];
      for (const raw of rawEntries) {
        if (typeof raw !== "object" || raw === null) continue;
        const entry = raw as Record<string, unknown>;
        const title =
          typeof entry.title === "string"
            ? normalizeWhitespace(entry.title)
            : "";
        if (!title) continue;
        const rawAuth = Array.isArray(entry.author)
          ? entry.author
          : entry.author
            ? [entry.author]
            : [];
        const authors = rawAuth
          .map((a) =>
            typeof a === "object" && a !== null && typeof (a as Record<string, unknown>).name === "string"
              ? String((a as Record<string, unknown>).name)
              : "",
          )
          .filter(Boolean);
        const published =
          typeof entry.published === "string" ? entry.published : undefined;
        const yr = published?.match(/\b(19\d{2}|20\d{2})\b/);
        const idUrl = typeof entry.id === "string" ? entry.id : undefined;
        const arxivId = idUrl?.match(/arxiv\.org\/abs\/([^\s/]+)$/i)?.[1];
        works.push({
          source: "ARXIV",
          title,
          authors,
          ...(yr ? { year: Number.parseInt(yr[1], 10) } : {}),
          venue: "arXiv",
          ...(arxivId ? { arxivId } : {}),
          ...(idUrl ? { url: idUrl } : {}),
        });
      }
    }
  } catch {
    // Graceful network fallback
  }

  return works;
}

function matchLiveWork(
  candidateTitle: string,
  liveWorks: LiveScholarWorkInput[],
): LiveScholarWorkInput | undefined {
  const normCand = normalizeWhitespace(candidateTitle).toLowerCase();
  return liveWorks.find((w) => {
    const normLive = normalizeWhitespace(w.title).toLowerCase();
    return (
      normLive === normCand ||
      normLive.includes(normCand) ||
      normCand.includes(normLive)
    );
  });
}

function buildDeterministicSummaryMarkdown(params: {
  doc: NormalizedDocument;
  rubric: DomainRubricPack;
  comments: AnchoredReviewComment[];
  tableAudits: TableAuditFinding[];
  scoutFindings: ScoutFinding[];
}): string {
  const counts = {
    CRITICAL: params.comments.filter((c) => c.severity === "CRITICAL").length,
    MAJOR: params.comments.filter((c) => c.severity === "MAJOR").length,
    MINOR: params.comments.filter((c) => c.severity === "MINOR").length,
    SUGGESTION: params.comments.filter((c) => c.severity === "SUGGESTION").length,
  };

  const lines: string[] = [
    `# OpenDeepReview Report — ${params.doc.title}`,
    "",
    `**Domain Profile:** ${params.rubric.name}`,
    `**Findings Summary:** ${counts.CRITICAL} Critical, ${counts.MAJOR} Major, ${counts.MINOR} Minor, ${counts.SUGGESTION} Suggestion (${params.tableAudits.length} deterministic table audit finding(s), ${params.scoutFindings.length} scout finding(s))`,
    "",
    "## Key Issues",
    "",
  ];

  if (params.comments.length === 0) {
    lines.push("No critical or major issues were identified under the active rubric.");
  } else {
    for (const c of params.comments.slice(0, 25)) {
      lines.push(`### [${c.severity}] ${c.summary}`);
      lines.push(`*Category:* ${c.category} | *Anchor:* ${c.anchorStatus}`);
      lines.push("");
      lines.push(c.bodyMarkdown);
      lines.push("");
    }
  }

  return lines.join("\n");
}

function cloneCheckpoint(cp: PipelineCheckpoint): PipelineCheckpoint {
  return PipelineCheckpointSchema.parse({
    ...cp,
    completedNodeIds: [...cp.completedNodeIds],
    segments: cp.segments.map((s) => ({ ...s })),
    segmentReviews: Object.fromEntries(
      Object.entries(cp.segmentReviews).map(([k, v]) => [k, v.map((c) => ({ ...c }))]),
    ),
    citationReports: cp.citationReports.map((c) => ({ ...c })),
    scoutFindings: cp.scoutFindings.map((s) => ({ ...s })),
    skepticDropped: cp.skepticDropped.map((d) => ({ ...d })),
    nodeTraces: cp.nodeTraces.map((t) => ({ ...t })),
    failoverEvents: cp.failoverEvents.map((e) => ({ ...e })),
  });
}

function estimateTelemetryTotals(
  traces: readonly PipelineNodeTrace[],
  failoverEvents: readonly FailoverEvent[],
  skepticDroppedCount: number,
  startedAtMs: number,
  keyPrivacyMap?: ReadonlyMap<string, ProviderKeyEntry["privacyTier"]>,
) {
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalDurationMs = 0;
  let totalCostUsd = 0;

  for (const t of traces) {
    totalInputTokens += t.tokensIn;
    totalOutputTokens += t.tokensOut;
    totalDurationMs += t.latencyMs;

    if (keyPrivacyMap?.get(t.keyId) !== "LOCAL_PRIVATE") {
      const catalogEntry = getProviderCatalogEntry(t.provider as ProviderId);
      const modelMeta = catalogEntry?.defaultModels.find(
        (m) => m.id === t.model,
      );
      if (modelMeta) {
        totalCostUsd +=
          (t.tokensIn / 1_000_000) * modelMeta.inputUsdPer1M +
          (t.tokensOut / 1_000_000) * modelMeta.outputUsdPer1M;
      }
    }
  }

  return {
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
    totalDurationMs: Math.max(totalDurationMs, Date.now() - startedAtMs),
    callsCount: traces.length,
    skepticDroppedCount,
    failoverEvents: [...failoverEvents],
    nodeTraces: [...traces],
  };
}

/**
 * Runs the 6-stage checkpointed review DAG:
 * INTAKE -> SEGMENTATION -> SEGMENT_REVIEWS (or RLM_LOOP) -> CITATIONS & SCOUT -> SKEPTIC -> SYNTHESIS
 */
export async function runReviewPipeline(
  input: RunReviewPipelineInput,
): Promise<ReviewResult> {
  const startedAtMs = Date.now();
  const createdAt = new Date().toISOString();
  const rubric = getRubricPack(input.domainProfile, input.customRubrics);
  if (!rubric) {
    throw new Error(`Unknown domain rubric profile: "${input.domainProfile}"`);
  }

  const keys = input.router.getKeys();
  const keyPrivacyMap = new Map(keys.map((k) => [k.id, k.privacyTier]));
  const hasEnabledGeminiKey = keys.some(
    (k) =>
      k.provider === "google-ai-studio" &&
      k.enabled &&
      k.circuitState !== "DISABLED_AUTH",
  );
  const contextModeUsed = selectContextMode({
    doc: input.doc,
    requestedMode:
      input.requestedContextMode ??
      input.checkpoint?.contextMode ??
      "AUTO",
    keys,
  });

  const checkpoint: PipelineCheckpoint = input.checkpoint
    ? cloneCheckpoint(input.checkpoint)
    : {
        runId: input.runId ?? createPipelineId("run"),
        reviewId: input.reviewId ?? createPipelineId("rev"),
        docId: input.doc.docId,
        docSha256: input.doc.sha256,
        topology: input.topology,
        contextMode: input.requestedContextMode ?? "AUTO",
        domainProfile: input.domainProfile,
        stage: "INTAKE",
        completedNodeIds: [],
        segments: [],
        segmentReviews: {},
        citationReports: [],
        scoutFindings: [],
        skepticDropped: [],
        nodeTraces: [],
        failoverEvents: [],
        updatedAt: createdAt,
      };

  let persistQueue: Promise<void> = Promise.resolve();
  const persist = (
    stage: PipelineCheckpoint["stage"],
    nodeId?: string,
  ): Promise<void> => {
    const run = persistQueue.then(async () => {
      checkpoint.stage = stage;
      if (nodeId && !checkpoint.completedNodeIds.includes(nodeId)) {
        checkpoint.completedNodeIds.push(nodeId);
      }
      checkpoint.updatedAt = new Date().toISOString();
      if (input.onCheckpoint) {
        await input.onCheckpoint(cloneCheckpoint(checkpoint));
      }
    });
    persistQueue = run.catch(() => {});
    return run;
  };

  const isCompleted = (nodeId: string) =>
    checkpoint.completedNodeIds.includes(nodeId);

  const mdLines = input.doc.markdownIR.split(/\r?\n/);
  const tableAudits: TableAuditFinding[] = auditTablesAndProse(input.doc);
  let activeRagStore: RagRetrieverLike | undefined = input.ragStore;

  const ensureRagStore = async (): Promise<RagRetrieverLike> => {
    if (!activeRagStore) {
      activeRagStore = await HybridRagStore.build({
        doc: input.doc,
        embedder: createBm25OnlyEmbedder(),
      });
    }
    return activeRagStore;
  };

  const thinkingLevel =
    input.topology === "LOW"
      ? "low"
      : input.topology === "MID"
        ? "medium"
        : input.topology === "HIGH"
          ? "high"
          : "xhigh";

  try {
    // Stage 1: INTAKE
    if (!isCompleted("intake")) {
      await persist("INTAKE", "intake");
    }

    // Stage 2: SEGMENTATION
    if (!isCompleted("segmentation")) {
      checkpoint.segments = buildDeterministicSegments(input.doc, input.topology);
      await persist("SEGMENTATION", "segmentation");
    }

    // Stage 3: SEGMENT_REVIEWS or RLM_LOOP
    if (contextModeUsed === "RLM") {
      if (!isCompleted("rlm_loop")) {
        const store = await ensureRagStore();

        const planner =
          input.rlmPlanner ??
          createRouterRlmPlanner({
            router: input.router,
            rubric,
            initialStepSeq: checkpoint.rlmState?.trace.length ?? 0,
            onNodeTrace: (t) => checkpoint.nodeTraces.push(t),
            onFailover: (evs) => checkpoint.failoverEvents.push(...evs),
          });

        const subExecutor =
          input.rlmSubCallExecutor ??
          createRouterSubCallExecutor({
            router: input.router,
            doc: input.doc,
            rubric,
            initialSubSeq: checkpoint.rlmState?.subCallsUsed ?? 0,
            onNodeTrace: (t) => checkpoint.nodeTraces.push(t),
            onFailover: (evs) => checkpoint.failoverEvents.push(...evs),
          });

        const rlmRes = await runRlmLoop({
          runId: checkpoint.runId,
          doc: input.doc,
          topology: input.topology,
          initialState: checkpoint.rlmState,
          searchRag: async ({ query, topK, blockTypes }) =>
            store.retrieveEvidence(query, { topK, blockTypes }),
          decideNextAction: planner,
          executeSubCall: subExecutor,
          signal: input.signal,
          onCheckpoint: async (rlmState: RlmSessionState) => {
            checkpoint.rlmState = rlmState;
            checkpoint.segmentReviews["rlm"] = rlmState.emittedComments;
            await persist("RLM_LOOP");
          },
        });

        checkpoint.rlmState = rlmRes.state;
        checkpoint.segmentReviews["rlm"] = rlmRes.emittedComments;
        await persist("RLM_LOOP", "rlm_loop");
      }
    } else {
      const store =
        contextModeUsed === "RAG" ? await ensureRagStore() : input.ragStore;

      const pendingSegments = checkpoint.segments.filter(
        (seg) => !isCompleted(`seg_review:${seg.segmentId}`),
      );

      if (pendingSegments.length > 0) {
        if (input.signal?.aborted) {
          throw new Error("Pipeline aborted by signal.");
        }

        const stageAbort = new AbortController();
        const onParentAbort = () => stageAbort.abort();
        input.signal?.addEventListener("abort", onParentAbort, { once: true });

        let quotaError: AllKeysExhaustedError | undefined;
        let firstError: unknown;
        let cursor = 0;

        const runSegmentWorker = async () => {
          while (cursor < pendingSegments.length) {
            if (stageAbort.signal.aborted) {
              return;
            }
            const seg = pendingSegments[cursor++];
            const nodeId = `seg_review:${seg.segmentId}`;

            try {
              const sliceText = mdLines
                .slice(seg.mdStartLine - 1, seg.mdEndLine)
                .join("\n");

              let ragEvidence: RagEvidenceCard[] | undefined;
              if (contextModeUsed === "RAG" && store) {
                ragEvidence = await store.retrieveEvidence(
                  `${seg.title} ${sliceText.slice(0, 300)}`,
                  { topK: 4, expandCrossRef: true },
                );
              }

              const passes = input.topology === "EXTRA_HIGH" ? 2 : 1;
              const segComments: AnchoredReviewComment[] = [];

              for (let pass = 0; pass < passes; pass++) {
                if (stageAbort.signal.aborted) {
                  throw new Error("Pipeline aborted by signal.");
                }
                const focusInstructions =
                  pass === 1
                    ? "Second-pass deep adversarial verification: focus on subtle methodological flaws, unstated assumptions, edge cases, and quantitative inconsistencies."
                    : undefined;

                const { systemInstruction, prompt } = buildDomainReviewerPrompt({
                  docTitle: input.doc.title,
                  segmentTitle: seg.title,
                  excerpt: sliceText,
                  rubric,
                  ragEvidence,
                  focusInstructions,
                });

                const res = await input.router.generateStructured({
                  role: "reviewer",
                  prompt,
                  systemInstruction,
                  thinkingLevel,
                  signal: stageAbort.signal,
                  outputSchema: ReviewerOutputSchema,
                });

                checkpoint.failoverEvents.push(...res.failoverEvents);
                checkpoint.nodeTraces.push({
                  nodeId: passes > 1 ? `${nodeId}:pass${pass + 1}` : nodeId,
                  stage: "SEGMENT_REVIEWS",
                  provider: res.provider,
                  model: res.model,
                  keyId: res.keyId,
                  tokensIn: res.inputTokens,
                  tokensOut: res.outputTokens,
                  latencyMs: res.latencyMs,
                  status: res.failoverEvents.length > 0 ? "FAILED_OVER" : "OK",
                  startedAt: new Date().toISOString(),
                });

                if (res.ok) {
                  for (let idx = 0; idx < res.data.comments.length; idx++) {
                    const c = res.data.comments[idx];
                    segComments.push({
                      commentId: `${seg.segmentId}_p${pass + 1}_c${idx + 1}`,
                      severity: c.severity,
                      category: c.category,
                      summary: c.summary,
                      bodyMarkdown: c.bodyMarkdown,
                      ...(c.suggestedEdit
                        ? { suggestedEdit: c.suggestedEdit }
                        : {}),
                      anchorStatus: "UNANCHORED",
                      ...(c.pageHint ? { pageHint: c.pageHint } : {}),
                      ...(c.quoteExact
                        ? { quoteHint: { exact: c.quoteExact } }
                        : {}),
                      sourceAgents: [`reviewer:${seg.segmentId}`],
                      skepticVerdict: "SKIPPED",
                    });
                  }
                }
              }

              checkpoint.segmentReviews[seg.segmentId] = segComments;
              await persist("SEGMENT_REVIEWS", nodeId);
            } catch (err) {
              if (err instanceof AllKeysExhaustedError) {
                if (!quotaError) {
                  quotaError = err;
                } else {
                  checkpoint.failoverEvents.push(...err.failoverEvents);
                }
                stageAbort.abort();
                return;
              }
              if (!firstError) {
                firstError = err;
              }
              stageAbort.abort();
              return;
            }
          }
        };

        try {
          const workerCount = Math.min(
            SEGMENT_REVIEW_CONCURRENCY,
            pendingSegments.length,
          );
          await Promise.allSettled(
            Array.from({ length: workerCount }, () => runSegmentWorker()),
          );
        } finally {
          input.signal?.removeEventListener("abort", onParentAbort);
        }

        if (quotaError) {
          throw quotaError;
        }
        if (firstError !== undefined) {
          throw firstError;
        }
      }
    }

    // Stage 4A & 4B: Run CITATIONS and SCOUT concurrently when pending
    {
      const stage4Tasks: Array<Promise<void>> = [];

      if (!isCompleted("citations")) {
        stage4Tasks.push(
          (async () => {
            const extracted: ExtractedCitation[] = await extractCitations(
              input.doc,
              {
                router: input.router,
                useLlmFallback: input.topology !== "LOW",
              },
            );

            if (extracted.length > 0) {
              const isDeepTopology =
                input.topology === "HIGH" || input.topology === "EXTRA_HIGH";
              checkpoint.citationReports = await verifyCitations(extracted, {
                fetchImpl: input.fetchImpl,
                proxyBaseUrl: input.proxyBaseUrl,
                useProxyForOpenAlex: input.useProxyForOpenAlex,
                s2ApiKey: input.s2ApiKey,
                crossrefMailto: input.crossrefMailto,
                router: input.router,
                enableSearchGrounding: isDeepTopology && hasEnabledGeminiKey,
                checkFaithfulness: isDeepTopology,
                doc: input.doc,
              });
            }
            await persist("CITATIONS", "citations");
          })(),
        );
      }

      if (!isCompleted("scout")) {
        stage4Tasks.push(
          (async () => {
            if (input.topology !== "LOW") {
              if (rubric.defaultScoutKind === "academic") {
                const fetchImpl =
                  input.fetchImpl ?? globalThis.fetch.bind(globalThis);
                const liveWorks = await fetchLiveScholarWorks({
                  doc: input.doc,
                  fetchImpl,
                  proxyBaseUrl: input.proxyBaseUrl,
                  useProxyForOpenAlex: input.useProxyForOpenAlex,
                });

                if (liveWorks.length > 0) {
                  const { systemInstruction, prompt } =
                    buildAcademicScoutPrompt({
                      doc: input.doc,
                      liveWorks,
                      rubric,
                    });
                  const res = await input.router.generateStructured({
                    role: "scout",
                    prompt,
                    systemInstruction,
                    thinkingLevel: "medium",
                    signal: input.signal,
                    outputSchema: AcademicScoutOutputSchema,
                  });

                  checkpoint.failoverEvents.push(...res.failoverEvents);
                  checkpoint.nodeTraces.push({
                    nodeId: "scout",
                    stage: "SCOUT",
                    provider: res.provider,
                    model: res.model,
                    keyId: res.keyId,
                    tokensIn: res.inputTokens,
                    tokensOut: res.outputTokens,
                    latencyMs: res.latencyMs,
                    status:
                      res.failoverEvents.length > 0 ? "FAILED_OVER" : "OK",
                    startedAt: new Date().toISOString(),
                  });

                  if (res.ok) {
                    const verifiedFindings: ScoutFinding[] = [];
                    for (let idx = 0; idx < res.data.findings.length; idx++) {
                      const f = res.data.findings[idx];
                      const matchedWork = matchLiveWork(f.title, liveWorks);
                      if (!matchedWork) continue;
                      verifiedFindings.push(
                        ScoutFindingSchema.parse({
                          findingId: `scout_${idx + 1}`,
                          kind: f.kind,
                          title: matchedWork.title,
                          summary: f.summary,
                          authors: matchedWork.authors,
                          ...(matchedWork.year !== undefined
                            ? { year: matchedWork.year }
                            : {}),
                          ...(matchedWork.venue
                            ? { venue: matchedWork.venue }
                            : {}),
                          ...(matchedWork.doi ? { doi: matchedWork.doi } : {}),
                          ...(matchedWork.arxivId
                            ? { arxivId: matchedWork.arxivId }
                            : {}),
                          ...(matchedWork.url ? { url: matchedWork.url } : {}),
                          verifiedSource: matchedWork.source,
                          relevanceNote: f.relevanceNote,
                          affectedSections: f.affectedSections,
                        }),
                      );
                    }
                    checkpoint.scoutFindings = verifiedFindings;
                  }
                }
              } else {
                // Corporate scout: deterministic table audits + clause/risk/slide LLM scout
                const corpFindings: ScoutFinding[] = tableAudits.map(
                  (ta, idx) =>
                    ScoutFindingSchema.parse({
                      findingId: `scout_math_${idx + 1}`,
                      kind: "CORPORATE_RISK",
                      title: `${ta.kind} in ${ta.tableId}`,
                      summary: ta.summary,
                      verifiedSource: "INTERNAL_RAG",
                      relevanceNote: `Expected ${ta.expectedValue}, found ${ta.actualValue} (line ${ta.mdLine}).`,
                      affectedSections: [ta.tableId],
                    }),
                );

                const { systemInstruction, prompt } = buildCorporateScoutPrompt(
                  {
                    doc: input.doc,
                    tableAudits,
                    rubric,
                    excerpt: input.doc.markdownIR.slice(0, 12_000),
                  },
                );
                const res = await input.router.generateStructured({
                  role: "scout",
                  prompt,
                  systemInstruction,
                  thinkingLevel: "medium",
                  signal: input.signal,
                  outputSchema: CorporateScoutOutputSchema,
                });

                checkpoint.failoverEvents.push(...res.failoverEvents);
                checkpoint.nodeTraces.push({
                  nodeId: "scout",
                  stage: "SCOUT",
                  provider: res.provider,
                  model: res.model,
                  keyId: res.keyId,
                  tokensIn: res.inputTokens,
                  tokensOut: res.outputTokens,
                  latencyMs: res.latencyMs,
                  status: res.failoverEvents.length > 0 ? "FAILED_OVER" : "OK",
                  startedAt: new Date().toISOString(),
                });

                if (res.ok) {
                  for (let idx = 0; idx < res.data.findings.length; idx++) {
                    const f = res.data.findings[idx];
                    corpFindings.push(
                      ScoutFindingSchema.parse({
                        findingId: `scout_corp_${idx + 1}`,
                        kind: f.kind,
                        title: f.title,
                        summary: f.summary,
                        verifiedSource: "INTERNAL_RAG",
                        relevanceNote: f.relevanceNote,
                        affectedSections: f.affectedSections,
                      }),
                    );
                  }
                }
                checkpoint.scoutFindings = corpFindings;
              }
            }
            await persist("SCOUT", "scout");
          })(),
        );
      }

      if (stage4Tasks.length > 0) {
        const settled = await Promise.allSettled(stage4Tasks);
        let quotaErr: AllKeysExhaustedError | undefined;
        let otherErr: unknown;
        for (const r of settled) {
          if (r.status === "rejected") {
            if (r.reason instanceof AllKeysExhaustedError) {
              if (!quotaErr) {
                quotaErr = r.reason;
              } else {
                checkpoint.failoverEvents.push(...r.reason.failoverEvents);
              }
            } else if (otherErr === undefined) {
              otherErr = r.reason;
            }
          }
        }
        if (quotaErr) throw quotaErr;
        if (otherErr !== undefined) throw otherErr;
      }
    }

    // Collect candidate comments from segments + deterministic table audits + critical citation issues
    const candidateComments: AnchoredReviewComment[] = [];
    const seenSegKeys = new Set<string>();
    for (const seg of checkpoint.segments) {
      const arr = checkpoint.segmentReviews[seg.segmentId];
      if (arr) {
        candidateComments.push(...arr);
        seenSegKeys.add(seg.segmentId);
      }
    }
    for (const [segId, arr] of Object.entries(checkpoint.segmentReviews)) {
      if (segId === CITATIONS_SKEPTIC_KEY || seenSegKeys.has(segId)) {
        continue;
      }
      candidateComments.push(...arr);
    }
    for (const ta of tableAudits) {
      candidateComments.push({
        commentId: `tbl_${ta.findingId}`,
        severity: "CRITICAL",
        category: "table-arithmetic",
        summary: `Deterministic ${ta.kind} (${ta.tableId})`,
        bodyMarkdown: ta.summary,
        anchorStatus: ta.location ? "EXACT" : "UNANCHORED",
        ...(ta.location ? { location: ta.location } : {}),
        sourceAgents: ["corporate-math-auditor"],
        skepticVerdict: "SKIPPED",
      });
    }

    const citSkepticMap = new Map(
      (checkpoint.segmentReviews[CITATIONS_SKEPTIC_KEY] ?? []).map((c) => [
        c.commentId,
        c,
      ]),
    );
    for (const cr of checkpoint.citationReports) {
      if (
        cr.finalVerdict === "HALLUCINATED" ||
        cr.finalVerdict === "MAJOR_MISMATCH" ||
        cr.faithfulnessStatus === "CONTRADICTED"
      ) {
        const citCommentId = `cit_${cr.refNum}`;
        const savedSkepticCit = citSkepticMap.get(citCommentId);
        if (savedSkepticCit) {
          candidateComments.push(savedSkepticCit);
        } else {
          candidateComments.push({
            commentId: citCommentId,
            severity: cr.finalVerdict === "HALLUCINATED" ? "CRITICAL" : "MAJOR",
            category: "citations",
            summary: `Citation [${cr.refNum}] ${cr.finalVerdict}${cr.faithfulnessStatus === "CONTRADICTED" ? " / CONTRADICTED" : ""}`,
            bodyMarkdown: `Reference [${cr.refNum}]: ${cr.rawReference}${cr.faithfulnessNote ? `\n\nFaithfulness note: ${cr.faithfulnessNote}` : ""}`,
            anchorStatus: "UNANCHORED",
            citationReport: cr,
            sourceAgents: ["citation-verifier"],
            skepticVerdict: "SKIPPED",
          });
        }
      }
    }

    // Stage 5: SKEPTIC REFUTATION PASS (HIGH / EXTRA_HIGH)
    const runSkeptic =
      input.topology === "HIGH" || input.topology === "EXTRA_HIGH";
    const postSkepticComments: AnchoredReviewComment[] = [];

    if (runSkeptic) {
      const store = await ensureRagStore();
      const droppedIds = new Set(
        checkpoint.skepticDropped.map((d) => d.comment.commentId),
      );

      for (const comment of candidateComments) {
        if (droppedIds.has(comment.commentId)) {
          continue;
        }
        const needsSkeptic =
          (comment.severity === "CRITICAL" || comment.severity === "MAJOR") &&
          !comment.sourceAgents.includes("corporate-math-auditor");

        const nodeId = `skeptic:${comment.commentId}`;
        if (!needsSkeptic || isCompleted(nodeId)) {
          postSkepticComments.push(comment);
          continue;
        }

        const evidenceCards = await store.retrieveEvidence(
          [
            `${comment.summary} ${comment.quoteHint?.exact ?? ""}`,
            `Appendix footnote limitation exception ${comment.category}`,
          ],
          { topK: 4, expandCrossRef: true, promoteToParent: true },
        );

        const { systemInstruction, prompt } = buildSkepticPrompt({
          comment,
          evidenceCards,
          rubric,
        });

        const res = await input.router.generateStructured({
          role: "verifier",
          prompt,
          systemInstruction,
          thinkingLevel: "high",
          signal: input.signal,
          outputSchema: SkepticDecisionSchema,
        });

        checkpoint.failoverEvents.push(...res.failoverEvents);
        checkpoint.nodeTraces.push({
          nodeId,
          stage: "SKEPTIC",
          provider: res.provider,
          model: res.model,
          keyId: res.keyId,
          tokensIn: res.inputTokens,
          tokensOut: res.outputTokens,
          latencyMs: res.latencyMs,
          status: res.failoverEvents.length > 0 ? "FAILED_OVER" : "OK",
          startedAt: new Date().toISOString(),
        });

        if (res.ok) {
          if (res.data.verdict === "DROPPED") {
            checkpoint.skepticDropped.push({
              comment,
              refutationReason: res.data.reason,
            });
            await persist("SKEPTIC", nodeId);
            continue;
          }

          const updatedComment: AnchoredReviewComment =
            res.data.verdict === "DOWNGRADED"
              ? {
                  ...comment,
                  severity: downgradeSeverity(comment.severity),
                  skepticVerdict: "DOWNGRADED",
                  bodyMarkdown: `${comment.bodyMarkdown}\n\n> *Skeptic adjustment:* ${res.data.reason}`,
                }
              : {
                  ...comment,
                  skepticVerdict: "CONFIRMED",
                };

          // Persist skeptic adjustment back into checkpoint.segmentReviews for clean resume
          let updatedInSegment = false;
          for (const segId of Object.keys(checkpoint.segmentReviews)) {
            if (segId === CITATIONS_SKEPTIC_KEY) continue;
            const list = checkpoint.segmentReviews[segId];
            const idx = list.findIndex((c) => c.commentId === comment.commentId);
            if (idx >= 0) {
              list[idx] = updatedComment;
              updatedInSegment = true;
            }
          }
          if (!updatedInSegment && comment.commentId.startsWith("cit_")) {
            const citList =
              checkpoint.segmentReviews[CITATIONS_SKEPTIC_KEY] ?? [];
            const idx = citList.findIndex(
              (c) => c.commentId === comment.commentId,
            );
            if (idx >= 0) {
              citList[idx] = updatedComment;
            } else {
              citList.push(updatedComment);
            }
            checkpoint.segmentReviews[CITATIONS_SKEPTIC_KEY] = citList;
          }
          postSkepticComments.push(updatedComment);
        } else {
          postSkepticComments.push(comment);
        }

        await persist("SKEPTIC", nodeId);
      }

      if (!isCompleted("skeptic")) {
        await persist("SKEPTIC", "skeptic");
      }
    } else {
      postSkepticComments.push(...candidateComments);
    }

    // Stage 6: SYNTHESIS
    const finalComments = deduplicateAndRankComments(
      input.doc,
      postSkepticComments,
    );

    let reviewMarkdown = buildDeterministicSummaryMarkdown({
      doc: input.doc,
      rubric,
      comments: finalComments,
      tableAudits,
      scoutFindings: checkpoint.scoutFindings,
    });

    if (!isCompleted("synthesis")) {
      const { systemInstruction, prompt } = buildSynthesizerPrompt({
        doc: input.doc,
        comments: finalComments,
        citationReports: checkpoint.citationReports,
        scoutFindings: checkpoint.scoutFindings,
        tableAudits,
        rubric,
      });

      const synthRes = await input.router.generateText({
        role: "synthesizer",
        prompt,
        systemInstruction,
        thinkingLevel: input.topology === "LOW" ? "low" : "medium",
        signal: input.signal,
      });

      checkpoint.failoverEvents.push(...synthRes.failoverEvents);
      checkpoint.nodeTraces.push({
        nodeId: "synthesis",
        stage: "SYNTHESIS",
        provider: synthRes.provider,
        model: synthRes.model,
        keyId: synthRes.keyId,
        tokensIn: synthRes.inputTokens,
        tokensOut: synthRes.outputTokens,
        latencyMs: synthRes.latencyMs,
        status: synthRes.failoverEvents.length > 0 ? "FAILED_OVER" : "OK",
        startedAt: new Date().toISOString(),
      });

      const cleaned = stripNumericalOverallScores(synthRes.text);
      if (cleaned.length > 0) {
        reviewMarkdown = cleaned;
      }

      await persist("COMPLETED", "synthesis");
    }

    const telemetry = estimateTelemetryTotals(
      checkpoint.nodeTraces,
      checkpoint.failoverEvents,
      checkpoint.skepticDropped.length,
      startedAtMs,
      keyPrivacyMap,
    );

    return ReviewResultSchema.parse({
      reviewId: checkpoint.reviewId,
      docId: input.doc.docId,
      ...(input.parentReviewId ? { parentReviewId: input.parentReviewId } : {}),
      topology: input.topology,
      domainProfile: input.domainProfile,
      contextModeUsed,
      status: "COMPLETED",
      reviewMarkdown,
      anchoredComments: finalComments,
      citationReports: checkpoint.citationReports,
      scoutFindings: checkpoint.scoutFindings,
      tableAudits,
      telemetry,
      createdAt,
      completedAt: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof AllKeysExhaustedError) {
      checkpoint.failoverEvents.push(...err.failoverEvents);
      checkpoint.nextResumeAfter =
        err.earliestCooldownUntilMs !== undefined
          ? new Date(err.earliestCooldownUntilMs).toISOString()
          : undefined;
      checkpoint.errorMessage = err.message;
      await persist("PAUSED_QUOTA");

      const partialComments = deduplicateAndRankComments(
        input.doc,
        Object.values(checkpoint.segmentReviews).flat(),
      );
      const telemetry = estimateTelemetryTotals(
        checkpoint.nodeTraces,
        checkpoint.failoverEvents,
        checkpoint.skepticDropped.length,
        startedAtMs,
        keyPrivacyMap,
      );

      return ReviewResultSchema.parse({
        reviewId: checkpoint.reviewId,
        docId: input.doc.docId,
        ...(input.parentReviewId
          ? { parentReviewId: input.parentReviewId }
          : {}),
        topology: input.topology,
        domainProfile: input.domainProfile,
        contextModeUsed,
        status: "PAUSED",
        reviewMarkdown: `Review paused due to provider quota exhaustion (${err.message}). Resume from checkpoint after ${checkpoint.nextResumeAfter ?? "cooldown"}.`,
        anchoredComments: partialComments,
        citationReports: checkpoint.citationReports,
        scoutFindings: checkpoint.scoutFindings,
        tableAudits,
        telemetry,
        createdAt,
      });
    }

    checkpoint.errorMessage =
      err instanceof Error ? err.message : String(err);
    await persist("FAILED");
    throw err;
  }
}

export async function resumeFromCheckpoint(
  input: ResumeFromCheckpointInput,
): Promise<ReviewResult> {
  return runReviewPipeline({
    ...input,
    checkpoint: input.checkpoint,
    topology: input.topology ?? input.checkpoint.topology,
    domainProfile: input.domainProfile ?? input.checkpoint.domainProfile,
    requestedContextMode:
      input.requestedContextMode ?? input.checkpoint.contextMode,
  });
}
