import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedDocument } from "@opendeepreview/core/schemas";
import type { RlmWorkerOutgoing } from "../src/workers/protocol.js";
import {
  createRlmSandboxMessageHandler,
  installRlmNetworkSandboxLock,
} from "../src/workers/rlm-sandbox.worker.js";
import workerSourceRaw from "../src/workers/rlm-sandbox.worker.ts?raw";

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

function makeDoc(): NormalizedDocument {
  return {
    docId: "doc_rlm_iso",
    versionNumber: 1,
    sha256: "sha_rlm",
    title: "Massive Contract",
    format: "markdown",
    fileName: "contract.md",
    byteSize: 200,
    lineCount: 6,
    estimatedTokens: 60,
    rawText: "Liability cap is $100,000.",
    markdownIR: [
      "# Section 1",
      "Liability cap is $100,000.",
      "# Section 2",
      "Termination requires 30 days notice.",
    ].join("\n"),
    sourceSpanMap: [],
    sections: [
      {
        sectionId: "sec_1",
        title: "Section 1",
        level: 1,
        mdStartLine: 1,
        mdEndLine: 2,
        tokenEstimate: 15,
        densityScore: 0.1,
      },
      {
        sectionId: "sec_2",
        title: "Section 2",
        level: 1,
        mdStartLine: 3,
        mdEndLine: 4,
        tokenEstimate: 15,
        densityScore: 0.1,
      },
    ],
    tables: [],
    rawReferences: [],
    bibtexEntries: [],
    definedTerms: [],
    labels: [],
    createdAt: "2026-12-23T00:00:00.000Z",
  };
}

describe("RLM Sandbox Worker Isolation", () => {
  it("contains zero Dexie, IndexedDB, DOM, or API key references in executable worker code", () => {
    const codeOnly = workerSourceRaw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toMatch(/dexie/i);
    expect(codeOnly).not.toMatch(/indexedDB/i);
    expect(codeOnly).not.toMatch(/localStorage|sessionStorage/i);
    expect(codeOnly).not.toMatch(/\bapiKey\b/);
    expect(codeOnly).not.toMatch(/\bdocument\./);
  });

  it("shadows globalThis.fetch and XMLHttpRequest to block network access inside RLM sandbox", async () => {
    installRlmNetworkSandboxLock(globalThis);

    await expect(globalThis.fetch("https://example.com")).rejects.toThrow(
      /Network access blocked inside RLM sandbox/i,
    );

    expect(() => new globalThis.XMLHttpRequest()).toThrow(
      /Network access blocked inside RLM sandbox/i,
    );
  });

  it("executes local tools and delegates planner/sub_call/search_rag strictly via postMessage RPC", async () => {
    const outgoing: RlmWorkerOutgoing[] = [];
    const handler = createRlmSandboxMessageHandler((msg) => {
      outgoing.push(msg);
      if (msg.type === "rpc_planner_request") {
        if (msg.input.iteration === 0) {
          void handler({
            id: msg.id,
            type: "rpc_planner_result",
            rpcId: msg.rpcId,
            decision: {
              action: { tool: "grep_regex", pattern: "Liability cap", maxHits: 10 },
            },
          });
        } else {
          void handler({
            id: msg.id,
            type: "rpc_planner_result",
            rpcId: msg.rpcId,
            decision: {
              action: { tool: "finalize", summaryDraft: "Checked liability cap." },
            },
          });
        }
      }
    });

    await handler({
      id: "req_1",
      type: "run_rlm",
      runId: "run_iso_1",
      doc: makeDoc(),
      topology: "LOW",
    });

    const finalMsg = outgoing.find((m) => m.type === "run_rlm_result");
    expect(finalMsg).toBeDefined();
    if (finalMsg && finalMsg.type === "run_rlm_result") {
      expect(finalMsg.summaryDraft).toBe("Checked liability cap.");
      expect(finalMsg.state.trace).toHaveLength(2);
      expect(finalMsg.state.trace[0].resultSummary).toContain("1 hit");
    }
  });
});
