import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedDocument, ReviewResult } from "@opendeepreview/core/schemas";
import {
  exportEncryptedBackup,
  importEncryptedBackup,
  saveDocumentRecord,
  saveVaultKeys,
  unlockVaultKeys,
} from "../src/db/index.js";
import { exportStandaloneHtml } from "../src/state/exports.js";
import { renderSafeMarkdownWithKatex, sanitizeHtml } from "../src/state/sanitize.js";
import {
  createRlmSandboxMessageHandler,
  installRlmNetworkSandboxLock,
} from "../src/workers/rlm-sandbox.worker.js";
import workerSourceRaw from "../src/workers/rlm-sandbox.worker.ts?raw";
import { createInMemoryDb } from "./in-memory-db.js";

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;

afterEach(() => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: originalFetch,
  });
  Object.defineProperty(globalThis, "XMLHttpRequest", {
    configurable: true,
    writable: true,
    value: originalXhr,
  });
});

function flipFirstBase64Char(b64: string): string {
  const first = b64[0];
  const replacement = first === "A" ? "B" : "A";
  return `${replacement}${b64.slice(1)}`;
}

describe("Gate 2 Regression: Web Crypto Vault & .odr-backup.json Tamper/Wrong-Passphrase Rejection", () => {
  it("rejects wrong passphrase and tampered ciphertext/IV/iterations on both Dexie vault and .odr-backup.json", async () => {
    const testDb = createInMemoryDb();
    const doc: NormalizedDocument = {
      docId: "doc_vault_probe",
      versionNumber: 1,
      sha256: "sha_vault_probe",
      title: "Confidential Memo",
      format: "markdown",
      fileName: "memo.md",
      byteSize: 42,
      lineCount: 2,
      estimatedTokens: 10,
      rawText: "Secret text",
      markdownIR: "# Memo\nSecret text",
      sourceSpanMap: [],
      sections: [],
      tables: [],
      rawReferences: [],
      bibtexEntries: [],
      definedTerms: [],
      labels: [],
      createdAt: "2026-12-23T00:00:00.000Z",
    };

    await saveDocumentRecord(doc, new Blob(["Secret text"]), "text/markdown", testDb);
    await saveVaultKeys(
      [
        {
          id: "k_vault",
          provider: "openrouter",
          label: "Vault Key",
          apiKey: "sk-secret-vault-999",
          model: "openrouter/free",
          capabilities: {
            jsonSchema: true,
            thinking: false,
            vision: false,
            maxContextTokens: 128000,
            maxOutputTokens: 4096,
          },
          limits: { rpm: 10, tpm: 10000, rpd: 100 },
          priority: 1,
          privacyTier: "ZERO_RETENTION",
          roleTags: ["reviewer"],
          enabled: true,
          circuitState: "HEALTHY",
        },
      ],
      "vault-pass-123",
      testDb,
      100_000,
    );

    const backupEnvelope = await exportEncryptedBackup("backup-pass-456", {
      includeKeys: true,
      targetDb: testDb,
      iterations: 100_000,
    });

    // 1. Wrong passphrase on .odr-backup.json must fail and leave target DB empty
    const targetDb = createInMemoryDb();
    await expect(
      importEncryptedBackup(JSON.stringify(backupEnvelope), "wrong-backup-pass", targetDb),
    ).rejects.toThrow(/Decryption failed/i);
    expect(await targetDb.documents.toArray()).toHaveLength(0);

    // 2. Tampered ciphertext on .odr-backup.json (AES-GCM auth tag rejection)
    const tamperedCipher = {
      ...backupEnvelope,
      ciphertextB64: flipFirstBase64Char(backupEnvelope.ciphertextB64),
    };
    await expect(
      importEncryptedBackup(tamperedCipher, "backup-pass-456", targetDb),
    ).rejects.toThrow(/Decryption failed/i);

    // 3. Tampered IV on .odr-backup.json
    const tamperedIv = {
      ...backupEnvelope,
      ivB64: flipFirstBase64Char(backupEnvelope.ivB64),
    };
    await expect(
      importEncryptedBackup(tamperedIv, "backup-pass-456", targetDb),
    ).rejects.toThrow(/Decryption failed/i);

    // 4. Downgraded KDF iterations (< 100_000) rejected
    const lowIter = { ...backupEnvelope, iterations: 1000 };
    await expect(
      importEncryptedBackup(lowIter, "backup-pass-456", targetDb),
    ).rejects.toThrow(/iterations/i);

    // 5. Tampered ciphertext in Dexie vault rejected by unlockVaultKeys
    const vaultRecord = await testDb.keyPool.get("__encrypted_key_vault__");
    expect(vaultRecord?.encryptedVault).toBeDefined();
    await testDb.keyPool.put({
      ...vaultRecord!,
      encryptedVault: {
        ...vaultRecord!.encryptedVault!,
        ciphertextB64: flipFirstBase64Char(vaultRecord!.encryptedVault!.ciphertextB64),
      },
    });
    await expect(unlockVaultKeys("vault-pass-123", testDb)).rejects.toThrow(
      /Decryption failed/i,
    );
  });
});

describe("Gate 2 Regression: XSS & HTML Export Sanitization", () => {
  it("neutralizes <svg onload=...>, mixed-case/entity-encoded javascript: URIs, mXSS, and unescaped entities", () => {
    const payloads = [
      `<svg onload="alert(1)"><circle r="10"/></svg>`,
      `<svg><animate onbegin="alert(2)" attributeName="x" dur="1s"/></svg>`,
      `<a href="JaVaScRiPt:alert(3)">mixed</a>`,
      `<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(4)">entity</a>`,
      `<form><math><mtext></form><form><mglyph><style></math><img src=x onerror=alert(5)>`,
    ];

    for (const p of payloads) {
      const cleaned = sanitizeHtml(p);
      expect(cleaned.toLowerCase()).not.toContain("onload");
      expect(cleaned.toLowerCase()).not.toContain("onbegin");
      expect(cleaned.toLowerCase()).not.toContain("onerror");
      expect(cleaned.toLowerCase()).not.toContain("javascript:");
      expect(cleaned.toLowerCase()).not.toContain("<script");
    }

    const mdWithKatexHref = `Click $\\href{javascript:alert(6)}{here}$ and [link](javascript:alert(7))`;
    const rendered = renderSafeMarkdownWithKatex(mdWithKatexHref);
    expect(rendered.toLowerCase()).not.toMatch(/\bhref\s*=\s*["']?\s*javascript:/);
    expect(rendered.toLowerCase()).not.toContain("<a href=\"javascript:");

    const doc: NormalizedDocument = {
      docId: "doc_xss_2",
      versionNumber: 1,
      sha256: "sha_xss_2",
      title: `Report <svg onload=alert(1)> & "Quotes" 'Single'`,
      format: "markdown",
      fileName: "xss2.md",
      byteSize: 100,
      lineCount: 2,
      estimatedTokens: 20,
      rawText: "x",
      markdownIR: "# x\n",
      sourceSpanMap: [],
      sections: [],
      tables: [],
      rawReferences: [],
      bibtexEntries: [],
      definedTerms: [],
      labels: [],
      createdAt: "2026-12-23T00:00:00.000Z",
    };

    const review: ReviewResult = {
      reviewId: "rev_xss_2",
      docId: doc.docId,
      topology: "LOW",
      domainProfile: "academic-ml",
      contextModeUsed: "GLOBAL",
      status: "COMPLETED",
      reviewMarkdown: `Summary <svg onload="alert(8)">\n\n[click](&#106;avascript:alert(9))`,
      anchoredComments: [
        {
          commentId: "c1",
          severity: "CRITICAL",
          category: `sec<script>alert(10)</script>`,
          summary: `Bad & <img src=x onerror=alert(11)>`,
          bodyMarkdown: `<svg onload=alert(12)><a href="javascript:alert(13)">bad</a>`,
          anchorStatus: "EXACT",
          location: {
            kind: "pdf",
            pageNumber: 1,
            quoteSelector: { exact: `<svg onload=alert(14)> & "quote"` },
            boundingBoxes: [{ left: 0.1, top: 0.1, right: 0.4, bottom: 0.2 }],
          },
          sourceAgents: ["reviewer"],
          skepticVerdict: "SKIPPED",
        },
      ],
      citationReports: [
        {
          refNum: 1,
          rawReference: `Ref <svg onload=alert(15)> & "title"`,
          entryType: "paper",
          finalVerdict: "NOT_FOUND",
          sourceUrls: [],
          fieldComparisons: [],
        },
      ],
      scoutFindings: [],
      tableAudits: [],
      telemetry: {
        totalInputTokens: 1,
        totalOutputTokens: 1,
        totalCostUsd: 0,
        totalDurationMs: 1,
        callsCount: 1,
        skepticDroppedCount: 0,
        failoverEvents: [],
        nodeTraces: [],
      },
      createdAt: "2026-12-23T00:00:00.000Z",
    };

    const html = exportStandaloneHtml(review, doc);
    const parsed = new DOMParser().parseFromString(html, "text/html");
    expect(parsed.querySelectorAll("script, iframe, object, embed")).toHaveLength(0);
    for (const el of Array.from(parsed.querySelectorAll("*"))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.toLowerCase()).not.toMatch(/^on/);
        if (attr.name.toLowerCase() === "href" || attr.name.toLowerCase() === "src") {
          expect(attr.value.toLowerCase()).not.toContain("javascript:");
        }
      }
    }
    expect(html).toContain("&lt;svg onload=alert(1)&gt; &amp; &quot;Quotes&quot; &#39;Single&#39;");
    expect(html).toContain("&lt;svg onload=alert(14)&gt; &amp; &quot;quote&quot;");
    expect(html).toContain("&lt;svg onload=alert(15)&gt; &amp; &quot;title&quot;");
  });

  it("blocks fetch and XMLHttpRequest even via indirect eval inside RLM sandbox global", async () => {
    const codeOnly = workerSourceRaw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toMatch(/dexie|indexedDB|localStorage|sessionStorage|\bapiKey\b/i);

    installRlmNetworkSandboxLock(globalThis);
    const indirectEval = eval;
    await expect(
      indirectEval('fetch("https://exfil.example.com")') as Promise<unknown>,
    ).rejects.toThrow(/Network access blocked/i);
    expect(() => indirectEval("new XMLHttpRequest()")).toThrow(
      /Network access blocked/i,
    );

    // Ensure handler remains functional without global fetch/XHR
    const messages: unknown[] = [];
    const handler = createRlmSandboxMessageHandler((m) => messages.push(m));
    await handler({ type: "cancel", id: "c1" });
    expect(messages).toHaveLength(0);
  });
});
