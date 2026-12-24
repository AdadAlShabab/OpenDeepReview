import {
  auditTablesAndProse,
  cleanMarkdownWithLlm,
  ingestDocument,
  promoteTxtToMarkdown,
  verifyMarkdownFidelity,
} from "@opendeepreview/core/ingest";
import type { FetchLike } from "@opendeepreview/core/providers";
import { createBm25OnlyEmbedder, HybridRagStore } from "@opendeepreview/core/rag";
import { createRouterRlmPlanner, type RlmRootPlanner } from "@opendeepreview/core/rlm";
import { getRubricPack } from "@opendeepreview/core/rubrics";
import {
  runReviewPipeline,
  selectContextMode,
} from "@opendeepreview/core/pipeline";
import type {
  CitationReport,
  NormalizedDocument,
  PipelineCheckpoint,
  ReviewResult,
} from "@opendeepreview/core/schemas";
import {
  createCassetteFetch,
  createEvalKeyPoolRouter,
  isLiveEvalEnabled,
} from "./cassettes.js";
import {
  loadGoldenCorpus,
  type EvalCategory,
  type LoadedGoldenFixture,
  type PlantedIssue,
} from "./corpus.js";

export interface IssueMatchResult {
  issueId: string;
  severity: "CRITICAL" | "MAJOR";
  mustMatchEngine: PlantedIssue["mustMatchEngine"];
  matched: boolean;
  evidence: string;
}

export interface FixtureEvalResult {
  fixtureId: string;
  category: EvalCategory;
  fileName: string;
  estimatedTokens: number;
  contextModeUsed: "GLOBAL" | "RAG" | "RLM";
  recall: number;
  matchedCount: number;
  totalPlanted: number;
  issueResults: IssueMatchResult[];
  tableAuditsCount: number;
  citationReports: CitationReport[];
  rlmRootPromptTokens: number[];
  durationMs: number;
}

export interface CategoryRecallSummary {
  category: EvalCategory;
  matched: number;
  total: number;
  recall: number;
}

export interface CitationVerdictSummary {
  totalChecked: number;
  validOkCount: number;
  arxivOkCount: number;
  majorMismatchCount: number;
  hallucinatedOrNotFoundCount: number;
  passed: boolean;
}

export interface GoldenEvalReport {
  mode: "cassette" | "live";
  overallRecall: number;
  totalMatched: number;
  totalPlanted: number;
  categoryRecalls: Record<EvalCategory, CategoryRecallSummary>;
  fidelityGuardPassed: boolean;
  rlmMaxRootPromptTokens: number;
  citationVerdictSummary: CitationVerdictSummary;
  fixtures: FixtureEvalResult[];
  totalDurationMs: number;
}

export interface GoldenEvalOptions {
  live?: boolean;
}

function matchesAllKeywords(haystack: string, keywords: readonly string[]): boolean {
  const lower = haystack.toLowerCase();
  return keywords.every((kw) => lower.includes(kw.toLowerCase()));
}

function evaluatePlantedIssue(params: {
  issue: PlantedIssue;
  doc: NormalizedDocument;
  review: ReviewResult;
  ingestFidelityPassed: boolean;
  rlmMaxRootTokens: number;
}): IssueMatchResult {
  const { issue, doc, review, ingestFidelityPassed, rlmMaxRootTokens } = params;

  switch (issue.mustMatchEngine) {
    case "pipeline": {
      const commentPool = review.anchoredComments.map(
        (c) => `${c.category} ${c.summary} ${c.bodyMarkdown}`,
      );
      const scoutPool = review.scoutFindings.map(
        (s) => `${s.kind} ${s.title} ${s.summary} ${s.relevanceNote}`,
      );
      const hit =
        commentPool.find((txt) => matchesAllKeywords(txt, issue.keywords)) ??
        scoutPool.find((txt) => matchesAllKeywords(txt, issue.keywords));
      return {
        issueId: issue.id,
        severity: issue.severity,
        mustMatchEngine: issue.mustMatchEngine,
        matched: Boolean(hit),
        evidence: hit ? hit.slice(0, 160) : "No matching pipeline comment/scout finding",
      };
    }

    case "corporate-math": {
      const mathAudits =
        review.tableAudits.length > 0
          ? review.tableAudits
          : auditTablesAndProse(doc);
      const auditHit = mathAudits.find((ta) =>
        matchesAllKeywords(
          `${ta.kind} ${ta.tableId} ${ta.summary} ${ta.expectedValue} ${ta.actualValue}`,
          issue.keywords,
        ),
      );
      const commentHit = review.anchoredComments.find(
        (c) =>
          c.category === "table-arithmetic" &&
          matchesAllKeywords(`${c.summary} ${c.bodyMarkdown}`, issue.keywords),
      );
      const matched = Boolean(auditHit && commentHit);
      return {
        issueId: issue.id,
        severity: issue.severity,
        mustMatchEngine: issue.mustMatchEngine,
        matched,
        evidence: auditHit
          ? auditHit.summary.slice(0, 160)
          : "No matching deterministic table audit finding",
      };
    }

    case "citations": {
      const citHit = review.citationReports.find((cr) =>
        matchesAllKeywords(
          `${cr.finalVerdict} ${cr.rawReference} ${cr.retrievedBibtex ?? ""} ${cr.fieldComparisons.map((f) => `${f.field}:${f.matches}`).join(" ")}`,
          issue.keywords,
        ),
      );
      return {
        issueId: issue.id,
        severity: issue.severity,
        mustMatchEngine: issue.mustMatchEngine,
        matched: Boolean(citHit),
        evidence: citHit
          ? `[${citHit.refNum}] ${citHit.finalVerdict}: ${citHit.rawReference.slice(0, 120)}`
          : "No matching citation report",
      };
    }

    case "rlm": {
      const rlmUsed = review.contextModeUsed === "RLM";
      const boundedRoot = rlmMaxRootTokens > 0 && rlmMaxRootTokens < 16_000;
      const commentHit = review.anchoredComments.find((c) =>
        matchesAllKeywords(`${c.category} ${c.summary} ${c.bodyMarkdown}`, issue.keywords),
      );
      return {
        issueId: issue.id,
        severity: issue.severity,
        mustMatchEngine: issue.mustMatchEngine,
        matched: Boolean(rlmUsed && boundedRoot && commentHit),
        evidence: commentHit
          ? `RLM (root=${rlmMaxRootTokens} tok): ${commentHit.summary}`
          : `RLM=${rlmUsed}, root=${rlmMaxRootTokens}, no matching comment`,
      };
    }

    case "ingest": {
      const promotedOk = matchesAllKeywords(doc.markdownIR, issue.keywords) ||
        (doc.markdownIR.includes("-12.4%") && !doc.markdownIR.includes("ACME HOLDINGS CONFIDENTIAL DRAFT"));
      return {
        issueId: issue.id,
        severity: issue.severity,
        mustMatchEngine: issue.mustMatchEngine,
        matched: ingestFidelityPassed && promotedOk,
        evidence: ingestFidelityPassed
          ? "txt->MD promoted & fidelity guard passed + blocked numeric mutation"
          : "Ingest promotion or fidelity guard failed",
      };
    }
  }
}

async function verifyIngestAndFidelityGuard(
  fixture: LoadedGoldenFixture,
  doc: NormalizedDocument,
): Promise<boolean> {
  if (fixture.id !== "long-txt-ocr") {
    return true;
  }

  const rawText = typeof fixture.data === "string" ? fixture.data : doc.rawText;
  const promoted = promoteTxtToMarkdown(rawText);

  // Must strip repeated headers & page numbers, de-hyphenate, promote headings & GFM tables
  const structuralOk =
    !promoted.includes("ACME HOLDINGS CONFIDENTIAL DRAFT") &&
    !/^Page \d+$/m.test(promoted) &&
    promoted.includes("automated international") &&
    promoted.includes("-12.4%") &&
    promoted.includes("## 1. Executive Summary") &&
    promoted.includes("| Region | Q3 | Q4 | Total |");

  if (!structuralOk) {
    return false;
  }

  // Deterministic promotion passes fidelity guard (no numbers/citations dropped or mutated)
  const cleanCheck = verifyMarkdownFidelity(
    promoted,
    doc.markdownIR,
  );
  if (!cleanCheck.passed) {
    return false;
  }

  // Adversarial numeric mutation (12.4% -> 14.2%) MUST be rejected by fidelity guard & fall back
  const mutatedResult = await cleanMarkdownWithLlm(promoted, async (chunk) =>
    chunk.replace("12.4%", "14.2%"),
  );
  if (
    mutatedResult.cleanedByLlm !== false ||
    mutatedResult.fidelityCheck.passed !== false ||
    mutatedResult.fidelityCheck.fallbackUsed !== true ||
    !mutatedResult.markdown.includes("12.4%")
  ) {
    return false;
  }

  return true;
}

/**
 * Runs the full 8-fixture Golden Evaluation Corpus end-to-end across
 * ingest, corporate-math, citations, HybridRagStore, RLM loop, and 6-stage review pipeline.
 */
export async function runGoldenEvalSuite(
  options?: GoldenEvalOptions,
): Promise<GoldenEvalReport> {
  const suiteStart = Date.now();
  const live = options?.live ?? isLiveEvalEnabled();
  const fixtures = loadGoldenCorpus();
  const cassetteFetch: FetchLike | undefined = live
    ? undefined
    : createCassetteFetch();

  const fixtureResults: FixtureEvalResult[] = [];
  let fidelityGuardPassed = true;
  let rlmMaxRootPromptTokens = 0;

  const allCitations: CitationReport[] = [];

  for (const fixture of fixtures) {
    const startMs = Date.now();
    const router = createEvalKeyPoolRouter({ live });

    const doc = await ingestDocument({
      data: fixture.data,
      fileName: fixture.fileName,
      format: fixture.format,
    });

    const ingestFidelityOk = await verifyIngestAndFidelityGuard(fixture, doc);
    if (!ingestFidelityOk) {
      fidelityGuardPassed = false;
    }

    const ragStore = await HybridRagStore.build({
      doc,
      embedder: createBm25OnlyEmbedder(),
    });

    const expectedMode = selectContextMode({
      doc,
      requestedMode: "AUTO",
      keys: router.getKeys(),
    });

    const rlmRootPromptTokens: number[] = [];
    let rlmPlanner: RlmRootPlanner | undefined;

    if (expectedMode === "RLM") {
      const rubric = getRubricPack(fixture.domainProfile);
      if (!rubric) {
        throw new Error(`Missing rubric for ${fixture.domainProfile}`);
      }
      const checkpoints: PipelineCheckpoint[] = [];
      void checkpoints;
      const basePlanner = createRouterRlmPlanner({
        router,
        rubric,
      });
      rlmPlanner = async (plannerInput) => {
        rlmRootPromptTokens.push(plannerInput.rootPromptTokens);
        if (plannerInput.rootPromptTokens > rlmMaxRootPromptTokens) {
          rlmMaxRootPromptTokens = plannerInput.rootPromptTokens;
        }
        return basePlanner(plannerInput);
      };
    }

    const review = await runReviewPipeline({
      doc,
      router,
      topology: fixture.topology,
      domainProfile: fixture.domainProfile,
      requestedContextMode: "AUTO",
      ragStore,
      fetchImpl: cassetteFetch,
      rlmPlanner,
    });

    allCitations.push(...review.citationReports);

    const maxLocalRootTokens =
      rlmRootPromptTokens.length > 0 ? Math.max(...rlmRootPromptTokens) : 0;

    const issueResults = fixture.plantedIssues.map((issue) =>
      evaluatePlantedIssue({
        issue,
        doc,
        review,
        ingestFidelityPassed: ingestFidelityOk,
        rlmMaxRootTokens: maxLocalRootTokens,
      }),
    );

    const matchedCount = issueResults.filter((r) => r.matched).length;
    const totalPlanted = issueResults.length;

    fixtureResults.push({
      fixtureId: fixture.id,
      category: fixture.category,
      fileName: fixture.fileName,
      estimatedTokens: doc.estimatedTokens,
      contextModeUsed: review.contextModeUsed,
      recall: totalPlanted > 0 ? matchedCount / totalPlanted : 1,
      matchedCount,
      totalPlanted,
      issueResults,
      tableAuditsCount: review.tableAudits.length,
      citationReports: review.citationReports,
      rlmRootPromptTokens,
      durationMs: Date.now() - startMs,
    });
  }

  const categories: EvalCategory[] = [
    "Academic",
    "Corporate",
    "Long-Doc / Format Stress",
  ];
  const categoryRecalls = {} as Record<EvalCategory, CategoryRecallSummary>;

  for (const cat of categories) {
    const subset = fixtureResults.filter((f) => f.category === cat);
    const matched = subset.reduce((s, f) => s + f.matchedCount, 0);
    const total = subset.reduce((s, f) => s + f.totalPlanted, 0);
    categoryRecalls[cat] = {
      category: cat,
      matched,
      total,
      recall: total > 0 ? matched / total : 1,
    };
  }

  const totalMatched = fixtureResults.reduce((s, f) => s + f.matchedCount, 0);
  const totalPlanted = fixtureResults.reduce((s, f) => s + f.totalPlanted, 0);
  const overallRecall = totalPlanted > 0 ? totalMatched / totalPlanted : 1;

  // Citation verdict summary across academic-theory-2col & academic-empirical
  const theoryFixture = fixtureResults.find(
    (f) => f.fixtureId === "academic-theory-2col",
  );
  const theoryCitations = theoryFixture?.citationReports ?? [];
  const validOkCount = theoryCitations.filter(
    (c) => c.finalVerdict === "OK" && /Attention Is All You Need/i.test(c.rawReference),
  ).length;
  const arxivOkCount = theoryCitations.filter(
    (c) => c.finalVerdict === "OK" && /2401\.01234/i.test(c.rawReference),
  ).length;
  const majorMismatchCount = theoryCitations.filter(
    (c) =>
      c.finalVerdict === "MAJOR_MISMATCH" &&
      /Deep Residual Learning/i.test(c.rawReference),
  ).length;
  const hallucinatedOrNotFoundCount = theoryCitations.filter(
    (c) =>
      (c.finalVerdict === "HALLUCINATED" || c.finalVerdict === "NOT_FOUND") &&
      /Quantum Transformers/i.test(c.rawReference),
  ).length;

  const citationPassed =
    validOkCount >= 1 &&
    arxivOkCount >= 1 &&
    majorMismatchCount >= 1 &&
    hallucinatedOrNotFoundCount >= 1;

  return {
    mode: live ? "live" : "cassette",
    overallRecall,
    totalMatched,
    totalPlanted,
    categoryRecalls,
    fidelityGuardPassed,
    rlmMaxRootPromptTokens,
    citationVerdictSummary: {
      totalChecked: allCitations.length,
      validOkCount,
      arxivOkCount,
      majorMismatchCount,
      hallucinatedOrNotFoundCount,
      passed: citationPassed,
    },
    fixtures: fixtureResults,
    totalDurationMs: Date.now() - suiteStart,
  };
}
