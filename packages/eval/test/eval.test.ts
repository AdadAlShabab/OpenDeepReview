import { describe, expect, it } from "vitest";
import { ingestDocument } from "@opendeepreview/core/ingest";
import {
  GOLDEN_CORPUS_MANIFEST,
  loadGoldenCorpus,
  materializeGoldenFixtures,
  runGoldenEvalSuite,
} from "../src/index.js";

describe("M5-Eval: SOP-8 Golden Evaluation Corpus", () => {
  it("materializes all 8 golden fixtures in packages/eval/fixtures/ and validates ingestion", async () => {
    const written = materializeGoldenFixtures();
    expect(written).toHaveLength(8);
    expect(GOLDEN_CORPUS_MANIFEST).toHaveLength(8);

    const corpus = loadGoldenCorpus();
    expect(corpus.filter((f) => f.category === "Academic")).toHaveLength(3);
    expect(corpus.filter((f) => f.category === "Corporate")).toHaveLength(3);
    expect(
      corpus.filter((f) => f.category === "Long-Doc / Format Stress"),
    ).toHaveLength(2);

    // Verify 2-column reading order on academic-theory-2col.pdf
    const theoryFixture = corpus.find((f) => f.id === "academic-theory-2col");
    expect(theoryFixture).toBeDefined();
    const theoryDoc = await ingestDocument({
      data: theoryFixture!.data,
      fileName: theoryFixture!.fileName,
      format: theoryFixture!.format,
    });
    expect(theoryDoc.pageCount).toBe(2);
    expect(theoryDoc.markdownIR.indexOf("Lemma 1")).toBeLessThan(
      theoryDoc.markdownIR.indexOf("Theorem 2"),
    );
    expect(theoryDoc.rawReferences).toHaveLength(4);
  });

  it("achieves >= 85% overall and per-category recall, zero fidelity regressions, RLM < 16k root prompt, and citation accuracy", async () => {
    const report = await runGoldenEvalSuite();

    console.info(
      `[GoldenEval:${report.mode}] Overall Recall: ${(report.overallRecall * 100).toFixed(1)}% (${report.totalMatched}/${report.totalPlanted}) in ${report.totalDurationMs}ms`,
    );
    for (const f of report.fixtures) {
      console.info(
        `  - ${f.fixtureId} (${f.category}, ${f.contextModeUsed}, ${f.estimatedTokens} tok): ${(f.recall * 100).toFixed(1)}% (${f.matchedCount}/${f.totalPlanted})`,
      );
      for (const ir of f.issueResults) {
        if (!ir.matched) {
          console.info(`      [MISSED] ${ir.issueId}: ${ir.evidence}`);
        }
      }
    }

    expect(report.overallRecall).toBeGreaterThanOrEqual(0.85);
    expect(report.categoryRecalls["Academic"].recall).toBeGreaterThanOrEqual(
      0.85,
    );
    expect(report.categoryRecalls["Corporate"].recall).toBeGreaterThanOrEqual(
      0.85,
    );
    expect(
      report.categoryRecalls["Long-Doc / Format Stress"].recall,
    ).toBeGreaterThanOrEqual(0.85);

    expect(report.fidelityGuardPassed).toBe(true);
    expect(report.rlmMaxRootPromptTokens).toBeGreaterThan(0);
    expect(report.rlmMaxRootPromptTokens).toBeLessThan(16_000);

    expect(report.citationVerdictSummary.passed).toBe(true);
    expect(report.citationVerdictSummary.validOkCount).toBeGreaterThanOrEqual(1);
    expect(report.citationVerdictSummary.arxivOkCount).toBeGreaterThanOrEqual(1);
    expect(
      report.citationVerdictSummary.majorMismatchCount,
    ).toBeGreaterThanOrEqual(1);
    expect(
      report.citationVerdictSummary.hallucinatedOrNotFoundCount,
    ).toBeGreaterThanOrEqual(1);

    const long500k = report.fixtures.find(
      (f) => f.fixtureId === "long-500k-contradiction",
    );
    expect(long500k?.estimatedTokens).toBeGreaterThan(500_000);
    expect(long500k?.contextModeUsed).toBe("RLM");
  });
});
