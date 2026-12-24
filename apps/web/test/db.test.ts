import { describe, expect, it, vi } from "vitest";
import type {
  NormalizedDocument,
  ProviderKeyEntry,
  ReviewResult,
  RevisionTriage,
} from "@opendeepreview/core/schemas";
import {
  APP_LOCAL_THEME_KEY,
  exportEncryptedBackup,
  importEncryptedBackup,
  loadSessionKeys,
  panicWipe,
  saveDocumentRecord,
  saveRevisionTriage,
  saveSessionKeys,
  saveVaultKeys,
  SESSION_KEYS_STORAGE_KEY,
  unlockVaultKeys,
} from "../src/db/index.js";
import { createInMemoryDb } from "./in-memory-db.js";

function makeSampleKey(): ProviderKeyEntry {
  return {
    id: "key_test_1",
    provider: "openrouter",
    label: "Test OpenRouter Key",
    apiKey: "sk-or-secret-test-123",
    model: "openrouter/free",
    capabilities: {
      jsonSchema: true,
      thinking: false,
      vision: false,
      maxContextTokens: 128000,
      maxOutputTokens: 8192,
    },
    limits: { rpm: 20, tpm: 200000, rpd: 50 },
    priority: 1,
    privacyTier: "ZERO_RETENTION",
    roleTags: ["reviewer", "synthesizer"],
    enabled: true,
    circuitState: "HEALTHY",
  };
}

function makeSampleDoc(): NormalizedDocument {
  return {
    docId: "doc_backup_1",
    versionNumber: 1,
    sha256: "abc123sha",
    title: "Test PDF Manuscript",
    format: "pdf",
    fileName: "paper.pdf",
    byteSize: 16,
    pageCount: 1,
    lineCount: 6,
    estimatedTokens: 40,
    rawText: "Introduction to bounded error.",
    markdownIR: "---\ntitle: \"Test PDF Manuscript\"\n---\n\n<!-- page:1 -->\n# Introduction\nBounded error proof.\n",
    sourceSpanMap: [
      {
        mdStartLine: 6,
        mdEndLine: 7,
        location: {
          kind: "pdf",
          pageNumber: 1,
          quoteSelector: { exact: "Bounded error proof." },
          boundingBoxes: [{ left: 0.1, top: 0.2, right: 0.5, bottom: 0.24 }],
        },
      },
    ],
    sections: [
      {
        sectionId: "sec_1",
        title: "Introduction",
        level: 1,
        mdStartLine: 6,
        mdEndLine: 7,
        tokenEstimate: 20,
        densityScore: 0.2,
      },
    ],
    tables: [],
    rawReferences: [],
    bibtexEntries: [],
    definedTerms: [],
    labels: [],
    pageTexts: [
      {
        pageNumber: 1,
        text: "Introduction Bounded error proof.",
        items: [
          {
            str: "Bounded error proof.",
            bbox: { left: 0.1, top: 0.2, right: 0.5, bottom: 0.24 },
          },
        ],
      },
    ],
    createdAt: "2026-12-23T00:00:00.000Z",
  };
}

function makeSampleReview(docId: string): ReviewResult {
  return {
    reviewId: "rev_backup_1",
    docId,
    topology: "MID",
    domainProfile: "academic-ml",
    contextModeUsed: "GLOBAL",
    status: "COMPLETED",
    reviewMarkdown: "# Summary\nGood draft with one bounded error issue.",
    anchoredComments: [
      {
        commentId: "c1",
        severity: "MAJOR",
        category: "proof",
        summary: "Missing assumption on bounded error",
        bodyMarkdown: "Clarify boundedness assumption.",
        anchorStatus: "EXACT",
        location: {
          kind: "pdf",
          pageNumber: 1,
          quoteSelector: { exact: "Bounded error proof." },
          boundingBoxes: [{ left: 0.1, top: 0.2, right: 0.5, bottom: 0.24 }],
        },
        sourceAgents: ["reviewer:seg_1"],
        skepticVerdict: "SKIPPED",
      },
    ],
    citationReports: [],
    scoutFindings: [],
    tableAudits: [],
    telemetry: {
      totalInputTokens: 100,
      totalOutputTokens: 50,
      totalCostUsd: 0,
      totalDurationMs: 250,
      callsCount: 1,
      skepticDroppedCount: 0,
      failoverEvents: [],
      nodeTraces: [],
    },
    createdAt: "2026-12-23T00:00:00.000Z",
    completedAt: "2026-12-23T00:00:01.000Z",
  };
}

describe("IndexedDB Vault, .odr-backup.json & Panic Wipe", () => {
  it("encrypts and unlocks API keys using PBKDF2 (600k iterations) + AES-GCM-256", async () => {
    const testDb = createInMemoryDb();
    const key = makeSampleKey();

    const envelope = await saveVaultKeys([key], "correct-horse-battery", testDb);
    expect(envelope.version).toBe(1);
    expect(envelope.kdf).toBe("PBKDF2-SHA256");
    expect(envelope.iterations).toBe(600_000);
    expect(envelope.ciphertextB64).not.toContain(key.apiKey);

    const unlocked = await unlockVaultKeys("correct-horse-battery", testDb);
    expect(unlocked).toHaveLength(1);
    expect(unlocked[0].apiKey).toBe(key.apiKey);

    await expect(unlockVaultKeys("wrong-passphrase", testDb)).rejects.toThrow(
      /Decryption failed/i,
    );
  });

  it("round-trips .odr-backup.json with full PDF Blob restoration and panic-wipes all stores", async () => {
    const testDb = createInMemoryDb();
    const doc = makeSampleDoc();
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]); // %PDF-1.4
    const pdfBlob = new Blob([pdfBytes], { type: "application/pdf" });
    await saveDocumentRecord(doc, pdfBlob, "application/pdf", testDb);

    const review = makeSampleReview(doc.docId);
    await testDb.reviews.put({
      reviewId: review.reviewId,
      docId: review.docId,
      result: review,
      updatedAt: "2026-12-23T00:00:01.000Z",
    });

    const triage: RevisionTriage = {
      commentId: "c1",
      reviewId: review.reviewId,
      status: "AGREE",
      note: "Will add Lemma 2 assumption.",
      owner: "Author A",
      priorityOrder: 1,
      updatedAt: "2026-12-23T00:01:00.000Z",
    };
    await saveRevisionTriage(triage, testDb);

    const key = makeSampleKey();
    saveSessionKeys([key]);
    localStorage.setItem(APP_LOCAL_THEME_KEY, "dark");

    const backupEnvelope = await exportEncryptedBackup("backup-secret-99", {
      includeKeys: true,
      targetDb: testDb,
    });

    // Mock Cache API to verify panicWipe clears caches too
    const deleteCacheSpy = vi.fn(async () => true);
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        keys: async () => ["transformers-cache"],
        delete: deleteCacheSpy,
      },
    });

    await panicWipe(testDb);

    expect(await testDb.documents.toArray()).toHaveLength(0);
    expect(await testDb.reviews.toArray()).toHaveLength(0);
    expect(await testDb.revisions.toArray()).toHaveLength(0);
    expect(loadSessionKeys()).toHaveLength(0);
    expect(sessionStorage.getItem(SESSION_KEYS_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(APP_LOCAL_THEME_KEY)).toBeNull();
    expect(deleteCacheSpy).toHaveBeenCalledWith("transformers-cache");

    // Restore into wiped DB
    const restoreSummary = await importEncryptedBackup(
      JSON.stringify(backupEnvelope),
      "backup-secret-99",
      testDb,
    );

    expect(restoreSummary.documentsRestored).toBe(1);
    expect(restoreSummary.reviewsRestored).toBe(1);
    expect(restoreSummary.revisionsRestored).toBe(1);
    expect(restoreSummary.keysRestored).toBe(1);

    const restoredDoc = await testDb.documents.get(doc.docId);
    expect(restoredDoc?.blob).toBeDefined();
    const restoredBytes = new Uint8Array(await restoredDoc!.blob!.arrayBuffer());
    expect(Array.from(restoredBytes)).toEqual(Array.from(pdfBytes));

    const restoredReview = await testDb.reviews.get(review.reviewId);
    expect(restoredReview?.result.anchoredComments[0].location?.kind).toBe("pdf");
  });
});
