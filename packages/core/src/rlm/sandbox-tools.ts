import {
  anchorQuoteToDocument,
  auditTablesAndProse,
  estimateTokens,
  extractGfmTables,
  formatGfmTable,
} from "../ingest/index.js";
import {
  AnchoredReviewCommentSchema,
  RlmActionSchema,
  type AnchoredReviewComment,
  type BlockType,
  type NormalizedDocument,
  type ParsedTable,
  type RagEvidenceCard,
  type RlmAction,
  type TableAuditFinding,
} from "../schemas/index.js";

export const RLM_READ_SPAN_MAX_LINES = 400;
export const RLM_READ_SPAN_MAX_TOKENS = 4000;
export const RLM_GREP_MAX_HITS = 50;
const MAX_REGEX_PATTERN_LENGTH = 200;

export type RlmSearchRagCallback = (params: {
  query: string;
  topK: number;
  blockTypes?: BlockType[];
}) => Promise<RagEvidenceCard[]>;

export interface RlmSandboxEnvironmentOptions {
  doc: NormalizedDocument;
  searchRag?: RlmSearchRagCallback;
  initialScratchpad?: Record<string, string>;
  initialComments?: AnchoredReviewComment[];
  initialVisitedSpans?: Array<[number, number]>;
}

export interface RlmToolExecutionResult {
  ok: boolean;
  tool: RlmAction["tool"];
  data: unknown;
  summary: string;
  tokensEstimated: number;
}

/**
 * Guards against catastrophic backtracking (ReDoS) and overly complex regex patterns
 * inside the isolated RLM sandbox.
 */
export function validateSafeRegexPattern(
  pattern: string,
  flags?: string,
): { ok: true; regex: RegExp } | { ok: false; error: string } {
  if (!pattern || pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return {
      ok: false,
      error: `Regex pattern must be 1..${MAX_REGEX_PATTERN_LENGTH} characters.`,
    };
  }

  // Reject nested quantifiers such as (a+)+, (a*)*, (a|aa)+, ([a-z]+){2,}
  const nestedQuantifier =
    /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*(?:[+*?]|\{\d+,?\d*\})/;
  if (nestedQuantifier.test(pattern)) {
    return {
      ok: false,
      error: "Unsafe nested quantifier regex rejected by sandbox guard.",
    };
  }

  // Reject backreferences which can induce exponential backtracking
  if (/\\[1-9]/.test(pattern)) {
    return {
      ok: false,
      error: "Regex backreferences are not allowed in sandbox grep.",
    };
  }

  const sanitizedFlags = (flags ?? "i")
    .replace(/[^gimsu]/g, "")
    .replace(/g/g, ""); // line-by-line search does not need sticky/global state

  try {
    const regex = new RegExp(pattern, sanitizedFlags);
    return { ok: true, regex };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Isolated RLM sandbox environment operating strictly on a read-only NormalizedDocument.
 * Contains zero API keys, zero IndexedDB handles, zero DOM references, and zero direct fetch calls.
 */
export class RlmSandboxEnvironment {
  readonly doc: NormalizedDocument;
  private readonly lines: string[];
  private readonly tables: ParsedTable[];
  private readonly searchRagCb?: RlmSearchRagCallback;
  private readonly scratchpad: Record<string, string>;
  private readonly emittedComments: AnchoredReviewComment[];
  private readonly visitedSpans: Array<[number, number]>;
  private summaryDraft?: string;
  private finalized = false;

  constructor(options: RlmSandboxEnvironmentOptions) {
    this.doc = options.doc;
    this.lines = options.doc.markdownIR.split(/\r?\n/);
    this.tables =
      options.doc.tables.length > 0
        ? options.doc.tables
        : extractGfmTables(options.doc.markdownIR, options.doc.sourceSpanMap);
    this.searchRagCb = options.searchRag;
    this.scratchpad = { ...(options.initialScratchpad ?? {}) };
    this.emittedComments = [...(options.initialComments ?? [])];
    this.visitedSpans = [...(options.initialVisitedSpans ?? [])];
  }

  getScratchpad(): Record<string, string> {
    return { ...this.scratchpad };
  }

  getEmittedComments(): AnchoredReviewComment[] {
    return [...this.emittedComments];
  }

  getVisitedSpans(): Array<[number, number]> {
    return this.visitedSpans.map(([s, e]) => [s, e]);
  }

  getSummaryDraft(): string | undefined {
    return this.summaryDraft;
  }

  isFinalized(): boolean {
    return this.finalized;
  }

  listSections(maxDepth = 3): RlmToolExecutionResult {
    const depth = Math.max(1, Math.min(6, Math.floor(maxDepth)));
    const filtered = this.doc.sections
      .filter((sec) => sec.level <= depth)
      .map((sec) => ({
        sectionId: sec.sectionId,
        title: sec.title,
        level: sec.level,
        mdStartLine: sec.mdStartLine,
        mdEndLine: sec.mdEndLine,
        tokenEstimate: sec.tokenEstimate,
        densityScore: sec.densityScore,
      }));
    const text = JSON.stringify(filtered);
    return {
      ok: true,
      tool: "list_sections",
      data: { sections: filtered, totalSections: this.doc.sections.length },
      summary: `Listed ${filtered.length} sections (maxDepth=${depth}).`,
      tokensEstimated: estimateTokens(text),
    };
  }

  readSpan(startLine: number, endLine: number): RlmToolExecutionResult {
    const totalLines = Math.max(1, this.lines.length);
    const clampedStart = Math.max(1, Math.min(totalLines, Math.floor(startLine)));
    const requestedEnd = Math.max(
      clampedStart,
      Math.min(totalLines, Math.floor(endLine)),
    );
    const lineCappedEnd = Math.min(
      requestedEnd,
      clampedStart + RLM_READ_SPAN_MAX_LINES - 1,
    );

    const selected: string[] = [];
    let tokenCount = 0;
    let actualEnd = clampedStart - 1;
    let truncatedByTokens = false;

    for (let lineNum = clampedStart; lineNum <= lineCappedEnd; lineNum++) {
      const lineStr = `${lineNum}: ${this.lines[lineNum - 1] ?? ""}`;
      const lineTokens = estimateTokens(`${lineStr}\n`);
      if (
        selected.length > 0 &&
        tokenCount + lineTokens > RLM_READ_SPAN_MAX_TOKENS
      ) {
        truncatedByTokens = true;
        break;
      }
      if (selected.length === 0 && lineTokens > RLM_READ_SPAN_MAX_TOKENS) {
        const maxChars = RLM_READ_SPAN_MAX_TOKENS * 4;
        selected.push(`${lineStr.slice(0, maxChars)}... [truncated]`);
        tokenCount = RLM_READ_SPAN_MAX_TOKENS;
        actualEnd = lineNum;
        truncatedByTokens = true;
        break;
      }
      selected.push(lineStr);
      tokenCount += lineTokens;
      actualEnd = lineNum;
    }

    if (actualEnd < clampedStart) actualEnd = clampedStart;
    this.visitedSpans.push([clampedStart, actualEnd]);

    const truncated = actualEnd < requestedEnd || truncatedByTokens;
    const content = selected.join("\n");
    return {
      ok: true,
      tool: "read_span",
      data: {
        startLine: clampedStart,
        endLine: actualEnd,
        requestedEndLine: requestedEnd,
        truncated,
        ...(truncated && actualEnd < requestedEnd
          ? { nextStartLine: actualEnd + 1 }
          : {}),
        tokenEstimate: tokenCount,
        content,
      },
      summary: `Read lines ${clampedStart}-${actualEnd} (~${tokenCount} tokens${truncated ? ", truncated to sandbox cap" : ""}).`,
      tokensEstimated: tokenCount,
    };
  }

  grepRegex(params: {
    pattern: string;
    flags?: string;
    scopeSection?: string;
    maxHits?: number;
  }): RlmToolExecutionResult {
    const check = validateSafeRegexPattern(params.pattern, params.flags);
    if (!check.ok) {
      return {
        ok: false,
        tool: "grep_regex",
        data: { error: check.error, hits: [] },
        summary: `Regex rejected: ${check.error}`,
        tokensEstimated: 16,
      };
    }

    const maxHits = Math.max(
      1,
      Math.min(RLM_GREP_MAX_HITS, Math.floor(params.maxHits ?? 25)),
    );

    let searchStartLine = 1;
    let searchEndLine = this.lines.length;
    if (params.scopeSection) {
      const target = params.scopeSection.toLowerCase();
      const matchedSec = this.doc.sections.find(
        (s) =>
          s.sectionId.toLowerCase() === target ||
          s.title.toLowerCase().includes(target),
      );
      if (matchedSec) {
        searchStartLine = matchedSec.mdStartLine;
        searchEndLine = matchedSec.mdEndLine;
      }
    }

    const hits: Array<{ line: number; text: string; section?: string }> = [];
    for (let lineNum = searchStartLine; lineNum <= searchEndLine; lineNum++) {
      const rawLine = this.lines[lineNum - 1] ?? "";
      if (check.regex.test(rawLine)) {
        const sec = this.doc.sections.find(
          (s) => s.mdStartLine <= lineNum && s.mdEndLine >= lineNum,
        );
        hits.push({
          line: lineNum,
          text: rawLine.slice(0, 320),
          ...(sec ? { section: sec.title } : {}),
        });
        if (hits.length >= maxHits) break;
      }
    }

    const serialized = JSON.stringify(hits);
    return {
      ok: true,
      tool: "grep_regex",
      data: {
        pattern: params.pattern,
        hitsCount: hits.length,
        cappedAt: maxHits,
        hits,
      },
      summary: `grep_regex("${params.pattern}") found ${hits.length} hit(s).`,
      tokensEstimated: estimateTokens(serialized),
    };
  }

  getTable(tableId: string): RlmToolExecutionResult {
    const tbl = this.tables.find(
      (t) =>
        t.tableId === tableId ||
        (t.caption && t.caption.toLowerCase().includes(tableId.toLowerCase())),
    );
    if (!tbl) {
      return {
        ok: false,
        tool: "get_table",
        data: {
          error: `Table "${tableId}" not found.`,
          availableTableIds: this.tables.map((t) => t.tableId),
        },
        summary: `Table "${tableId}" not found.`,
        tokensEstimated: 32,
      };
    }

    const gfm = formatGfmTable(tbl.headers, tbl.rows);
    return {
      ok: true,
      tool: "get_table",
      data: {
        tableId: tbl.tableId,
        caption: tbl.caption,
        mdStartLine: tbl.mdStartLine,
        mdEndLine: tbl.mdEndLine,
        headers: tbl.headers,
        rows: tbl.rows,
        markdown: gfm,
      },
      summary: `Retrieved table ${tbl.tableId} (${tbl.rows.length} rows, lines ${tbl.mdStartLine}-${tbl.mdEndLine}).`,
      tokensEstimated: estimateTokens(gfm),
    };
  }

  calcTableAudit(tableId: string): RlmToolExecutionResult {
    const allFindings: TableAuditFinding[] = auditTablesAndProse(this.doc);
    const matching =
      tableId === "*"
        ? allFindings
        : allFindings.filter((f) => f.tableId === tableId);
    const serialized = JSON.stringify(matching);
    return {
      ok: true,
      tool: "calc_table_audit",
      data: {
        tableId,
        findingsCount: matching.length,
        findings: matching,
      },
      summary: `calc_table_audit(${tableId}) returned ${matching.length} deterministic finding(s).`,
      tokensEstimated: estimateTokens(serialized),
    };
  }

  async searchRag(params: {
    query: string;
    topK?: number;
    blockTypes?: BlockType[];
  }): Promise<RlmToolExecutionResult> {
    const topK = Math.max(1, Math.min(20, Math.floor(params.topK ?? 6)));
    if (!this.searchRagCb) {
      return {
        ok: false,
        tool: "search_rag",
        data: {
          error: "RAG bridge is not attached in this sandbox session.",
          cards: [],
        },
        summary: "search_rag unavailable (no RAG bridge attached).",
        tokensEstimated: 24,
      };
    }

    const cards = await this.searchRagCb({
      query: params.query,
      topK,
      blockTypes: params.blockTypes,
    });
    const serialized = JSON.stringify(cards);
    return {
      ok: true,
      tool: "search_rag",
      data: {
        query: params.query,
        cardsCount: cards.length,
        cards,
      },
      summary: `search_rag("${params.query}") returned ${cards.length} evidence card(s).`,
      tokensEstimated: estimateTokens(serialized),
    };
  }

  scratchpadSet(key: string, value: string): RlmToolExecutionResult {
    this.scratchpad[key] = value;
    return {
      ok: true,
      tool: "scratchpad_set",
      data: { key, length: value.length },
      summary: `Updated scratchpad["${key}"] (${value.length} chars).`,
      tokensEstimated: estimateTokens(value),
    };
  }

  emitComment(comment: AnchoredReviewComment): RlmToolExecutionResult {
    const parsed = AnchoredReviewCommentSchema.parse(comment);
    let resolved = parsed;
    if (
      (!resolved.location || resolved.anchorStatus === "UNANCHORED") &&
      resolved.quoteHint?.exact
    ) {
      const anchor = anchorQuoteToDocument(this.doc, {
        exact: resolved.quoteHint.exact,
        prefix: resolved.quoteHint.prefix,
        suffix: resolved.quoteHint.suffix,
        pageHint: resolved.pageHint,
      });
      resolved = {
        ...resolved,
        anchorStatus: anchor.anchorStatus,
        ...(anchor.location ? { location: anchor.location } : {}),
      };
    }
    this.emittedComments.push(resolved);
    return {
      ok: true,
      tool: "emit_comment",
      data: { commentId: resolved.commentId, anchorStatus: resolved.anchorStatus },
      summary: `Emitted ${resolved.severity} comment "${resolved.summary}" (${resolved.anchorStatus}).`,
      tokensEstimated: estimateTokens(resolved.bodyMarkdown),
    };
  }

  finalize(summaryDraft: string): RlmToolExecutionResult {
    this.summaryDraft = summaryDraft;
    this.finalized = true;
    return {
      ok: true,
      tool: "finalize",
      data: { finalized: true, commentCount: this.emittedComments.length },
      summary: `Finalized RLM session with ${this.emittedComments.length} emitted comment(s).`,
      tokensEstimated: estimateTokens(summaryDraft),
    };
  }

  async executeLocalTool(action: RlmAction): Promise<RlmToolExecutionResult> {
    const validated = RlmActionSchema.parse(action);
    switch (validated.tool) {
      case "list_sections":
        return this.listSections(validated.maxDepth);
      case "read_span":
        return this.readSpan(validated.startLine, validated.endLine);
      case "grep_regex":
        return this.grepRegex({
          pattern: validated.pattern,
          flags: validated.flags,
          scopeSection: validated.scopeSection,
          maxHits: validated.maxHits,
        });
      case "get_table":
        return this.getTable(validated.tableId);
      case "calc_table_audit":
        return this.calcTableAudit(validated.tableId);
      case "search_rag":
        return this.searchRag({
          query: validated.query,
          topK: validated.topK,
          blockTypes: validated.blockTypes,
        });
      case "scratchpad_set":
        return this.scratchpadSet(validated.key, validated.value);
      case "emit_comment":
        return this.emitComment(validated.comment);
      case "finalize":
        return this.finalize(validated.summaryDraft);
      case "sub_call":
      case "map_sub_calls":
        throw new Error(
          `Tool "${validated.tool}" cannot execute inside local sandbox; it must be delegated via the RLM engine sub-call bridge.`,
        );
    }
  }
}
