import type {
  BibtexEntry,
  DocumentLocation,
  FidelityCheckResult,
  InputFormat,
  MarkdownIRResult,
  NormalizedDocument,
  NormalizedSection,
  NormalizedSourceFile,
  PageText,
  ParsedTable,
  SlideText,
  SourceSpanMapEntry,
} from "../schemas/index.js";
import {
  createId,
  dehyphenateText,
  estimateTokens,
  extractDefinedTerms,
  extractGfmTables,
  extractLabels,
  extractReferencesFromMarkdown,
  extractSectionsFromMarkdown,
  formatGfmTable,
  sha256Hex,
  stripFrontmatterAndMarkers,
} from "./utils.js";

function parseCsvLine(line: string, delimiter: string): string[] {
  if (delimiter === "\t") {
    return line.split("\t").map((c) => c.trim());
  }
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function splitWhitespaceColumns(line: string): Array<{ text: string; start: number }> {
  const cols: Array<{ text: string; start: number }> = [];
  const trimmedEnd = line.replace(/\s+$/, "");
  if (!trimmedEnd) return cols;

  let idx = 0;
  while (idx < trimmedEnd.length) {
    while (idx < trimmedEnd.length && trimmedEnd[idx] === " ") idx++;
    if (idx >= trimmedEnd.length) break;
    const start = idx;
    let end = idx;
    while (end < trimmedEnd.length) {
      if (trimmedEnd[end] === " " && trimmedEnd[end + 1] === " ") {
        break;
      }
      end++;
    }
    cols.push({ text: trimmedEnd.slice(start, end).trim(), start });
    idx = end;
  }
  return cols;
}

function isStandalonePageNumber(line: string, prevBlank: boolean, nextBlank: boolean): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^page\s+\d+(?:\s+of\s+\d+)?$/i.test(trimmed)) return true;
  if (/^-\s*\d{1,4}\s*-$/.test(trimmed)) return true;
  if (/^\d{1,4}$/.test(trimmed) && (prevBlank || nextBlank)) return true;
  return false;
}

function detectRepeatedHeadersFooters(lines: string[]): Set<string> {
  const counts = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (trimmed.length > 100 || trimmed.length < 3) continue;
    if (/^[#|>-]/.test(trimmed)) continue;
    // Ignore numeric-only or bullet lines
    if (/^\d+$/.test(trimmed)) continue;
    const prevBlank = i === 0 || lines[i - 1].trim() === "" || lines[i - 1].includes("\f");
    const nextBlank =
      i === lines.length - 1 || lines[i + 1].trim() === "" || lines[i + 1].includes("\f");
    if (prevBlank || nextBlank) {
      counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
    }
  }
  const repeated = new Set<string>();
  for (const [text, count] of counts.entries()) {
    if (count >= 3) {
      repeated.add(text);
    }
  }
  return repeated;
}

function convertTableBlocks(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Skip already-valid GFM tables or fences
    if (trimmed.startsWith("|") || trimmed.startsWith("```")) {
      out.push(line);
      i++;
      continue;
    }

    // 1. Check TSV block (>= 3 lines with consistent tab count >= 1)
    if (trimmed.includes("\t")) {
      const block: string[][] = [];
      let j = i;
      const firstCols = parseCsvLine(lines[j], "\t");
      if (firstCols.length >= 2) {
        while (j < lines.length && lines[j].trim().includes("\t")) {
          const cols = parseCsvLine(lines[j], "\t");
          if (cols.length !== firstCols.length) break;
          block.push(cols);
          j++;
        }
        if (block.length >= 3) {
          out.push(formatGfmTable(block[0], block.slice(1)));
          i = j;
          continue;
        }
      }
    }

    // 2. Check CSV block (>= 3 lines with consistent comma columns >= 2)
    if (trimmed.includes(",") && !/[.!?]$/.test(trimmed)) {
      const firstCols = parseCsvLine(trimmed, ",");
      if (firstCols.length >= 2 && firstCols.every((c) => c.length <= 64)) {
        const block: string[][] = [firstCols];
        let j = i + 1;
        while (j < lines.length && lines[j].trim().includes(",")) {
          const rowTrimmed = lines[j].trim();
          const cols = parseCsvLine(rowTrimmed, ",");
          if (cols.length !== firstCols.length) break;
          block.push(cols);
          j++;
        }
        if (block.length >= 3) {
          out.push(formatGfmTable(block[0], block.slice(1)));
          i = j;
          continue;
        }
      }
    }

    // 3. Check whitespace-aligned columnar table (>= 3 rows, >= 2 columns per row)
    const firstWsCols = splitWhitespaceColumns(line);
    if (firstWsCols.length >= 2) {
      const blockRows: Array<Array<{ text: string; start: number }>> = [firstWsCols];
      let j = i + 1;
      while (j < lines.length) {
        const cand = lines[j];
        if (!cand.trim()) break;
        const cols = splitWhitespaceColumns(cand);
        if (cols.length !== firstWsCols.length) break;
        // Check column alignment against first row within +-6 chars
        const aligned = cols.every((c, idx) => {
          const expectedStart = firstWsCols[idx].start;
          return idx === 0
            ? Math.abs(c.start - expectedStart) <= 4
            : Math.abs(c.start - expectedStart) <= 12;
        });
        if (!aligned) break;
        blockRows.push(cols);
        j++;
      }
      if (blockRows.length >= 3) {
        const headers = blockRows[0].map((c) => c.text);
        const rows = blockRows.slice(1).map((r) => r.map((c) => c.text));
        out.push(formatGfmTable(headers, rows));
        i = j;
        continue;
      }
    }

    out.push(line);
    i++;
  }

  return out;
}

function promoteHeadingLine(line: string, prevBlank: boolean, nextBlank: boolean): string {
  const trimmed = line.trim();
  if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^[-*|>]/.test(trimmed)) {
    return line;
  }

  // Theorem / Lemma / Article / Section headings
  const keywordMatch = trimmed.match(
    /^((?:Theorem|Lemma|Corollary|Proposition|Definition|Remark|Proof|Article|Section|Chapter|Appendix)\s+[A-Z0-9]+(?:\.[A-Z0-9]+)*(?:[:.\s].*)?)$/i,
  );
  if (keywordMatch && trimmed.length <= 100) {
    return `### ${trimmed}`;
  }

  // Multi-level numbered outline headings: 1. Introduction, 2.3 Method, 2.3.1 Setup
  const numberedMulti = trimmed.match(/^(\d+(?:\.\d+)+)\s+([A-Z][^\n]{1,80})$/);
  if (numberedMulti && !/[;]$/.test(trimmed)) {
    const dots = (numberedMulti[1].match(/\./g) ?? []).length;
    const level = Math.min(6, 2 + dots);
    return `${"#".repeat(level)} ${trimmed}`;
  }

  const numberedSingle = trimmed.match(/^(\d+)\.\s+([A-Z][^\n]{1,70})$/);
  if (numberedSingle && (prevBlank || nextBlank) && !/[.!?]$/.test(trimmed)) {
    return `## ${trimmed}`;
  }

  // ALL CAPS standalone heading
  if (
    (prevBlank || nextBlank) &&
    trimmed.length >= 3 &&
    trimmed.length <= 80 &&
    /[A-Z]{3}/.test(trimmed) &&
    !/[a-z]/.test(trimmed) &&
    !/^\d+(?:[.,\s-]\d+)*$/.test(trimmed)
  ) {
    return `## ${trimmed}`;
  }

  return line;
}

function promoteBulletLine(line: string): string {
  const match = line.match(/^(\s*)(?:[•◦▪‣]|–|—)\s+(.*)$/);
  if (match) {
    return `${match[1]}- ${match[2]}`;
  }
  const alphaBullet = line.match(/^(\s*)(\([a-zivxlcdm]{1,4}\))\s+(.*)$/i);
  if (alphaBullet) {
    return `${alphaBullet[1]}- ${alphaBullet[2]} ${alphaBullet[3]}`;
  }
  return line;
}

export function promoteTxtToMarkdown(rawText: string): string {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\f/g, "\n\n");
  const rawLines = normalized.split("\n");

  const repeatedHeaders = detectRepeatedHeadersFooters(rawLines);
  const filteredLines: string[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trim();
    const prevBlank = i === 0 || rawLines[i - 1].trim() === "";
    const nextBlank = i === rawLines.length - 1 || rawLines[i + 1].trim() === "";

    if (repeatedHeaders.has(trimmed)) continue;
    if (isStandalonePageNumber(trimmed, prevBlank, nextBlank)) continue;
    filteredLines.push(line);
  }

  // De-hyphenate wrapped words while preserving numeric minus signs and inline hyphens
  const dehyphenated = dehyphenateText(filteredLines.join("\n"));
  const tableConverted = convertTableBlocks(dehyphenated.split("\n"));

  const promotedLines: string[] = [];
  let inTable = false;
  for (let i = 0; i < tableConverted.length; i++) {
    const line = tableConverted[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("|")) {
      inTable = true;
      promotedLines.push(line);
      continue;
    }
    if (inTable && trimmed === "") {
      inTable = false;
    }
    if (inTable) {
      promotedLines.push(line);
      continue;
    }

    const prevBlank = i === 0 || tableConverted[i - 1].trim() === "";
    const nextBlank = i === tableConverted.length - 1 || tableConverted[i + 1].trim() === "";

    const bulletPromoted = promoteBulletLine(line);
    if (bulletPromoted !== line) {
      promotedLines.push(bulletPromoted);
      continue;
    }
    promotedLines.push(promoteHeadingLine(line, prevBlank, nextBlank));
  }

  return promotedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function extractNumericTokens(text: string): string[] {
  const tokens: string[] = [];
  // Match dates first so numeric branch does not shadow them, then currencies/percentages/signed numbers
  const regex =
    /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|(?:-[$€£¥]\s*|[$€£¥]\s*-?|-)?\d+(?:,\d{3})*(?:\.\d+)?(?:\s*%|[MBKTmbkt]\b)?/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    let norm = m[0].replace(/\s+/g, "").replace(/,/g, "").toLowerCase();
    // Canonicalize "$-1.2m" -> "-$1.2m" so leading/trailing negative signs compare identically
    const postCurrencyNeg = norm.match(/^([$€£¥])-(.+)$/);
    if (postCurrencyNeg) {
      norm = `-${postCurrencyNeg[1]}${postCurrencyNeg[2]}`;
    }
    if (norm) tokens.push(norm);
  }
  return tokens;
}

function extractCitationKeys(text: string): string[] {
  const keys: string[] = [];
  const latexCite = /\\cite[a-zA-Z*]*\{([^}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = latexCite.exec(text)) !== null) {
    for (const k of m[1].split(",")) {
      const cleaned = k.trim();
      if (cleaned) keys.push(`cite:${cleaned}`);
    }
  }
  const bracketCite = /\[(\d+(?:\s*[-–,]\s*\d+)*)\]/g;
  while ((m = bracketCite.exec(text)) !== null) {
    // Skip markdown link syntax `[1](url)` or checkbox `[ ]`
    const after = text[m.index + m[0].length];
    if (after === "(" || after === ":") continue;
    keys.push(`ref:[${m[1].replace(/\s+/g, "")}]`);
  }
  return keys;
}

function extractAlnumTokens(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function compareMultisets(
  expected: string[],
  actual: string[],
): { matchRatio: number; mismatched: string[] } {
  if (expected.length === 0 && actual.length === 0) {
    return { matchRatio: 1, mismatched: [] };
  }
  const expectedCounts = new Map<string, number>();
  for (const t of expected) {
    expectedCounts.set(t, (expectedCounts.get(t) ?? 0) + 1);
  }
  const actualCounts = new Map<string, number>();
  for (const t of actual) {
    actualCounts.set(t, (actualCounts.get(t) ?? 0) + 1);
  }

  let matched = 0;
  const mismatched: string[] = [];
  const allKeys = new Set([...expectedCounts.keys(), ...actualCounts.keys()]);
  for (const key of allKeys) {
    const exp = expectedCounts.get(key) ?? 0;
    const act = actualCounts.get(key) ?? 0;
    matched += Math.min(exp, act);
    if (exp !== act && mismatched.length < 25) {
      mismatched.push(exp > act ? `-${key}` : `+${key}`);
    }
  }
  const denom = Math.max(expected.length, actual.length, 1);
  return {
    matchRatio: Number((matched / denom).toFixed(6)),
    mismatched,
  };
}

export function verifyMarkdownFidelity(
  rawText: string,
  cleanedMd: string,
): FidelityCheckResult {
  const cleanRaw = dehyphenateText(stripFrontmatterAndMarkers(rawText));
  const cleanMdBody = dehyphenateText(stripFrontmatterAndMarkers(cleanedMd));

  const rawNums = extractNumericTokens(cleanRaw);
  const mdNums = extractNumericTokens(cleanMdBody);
  const numCmp = compareMultisets(rawNums, mdNums);

  const rawCites = extractCitationKeys(cleanRaw);
  const mdCites = extractCitationKeys(cleanMdBody);
  const citeCmp = compareMultisets(rawCites, mdCites);

  const rawAlnum = extractAlnumTokens(cleanRaw);
  const mdAlnum = extractAlnumTokens(cleanMdBody);
  const alnumCmp = compareMultisets(rawAlnum, mdAlnum);

  const mismatchedTokens = Array.from(
    new Set([...numCmp.mismatched, ...citeCmp.mismatched, ...alnumCmp.mismatched]),
  ).slice(0, 25);

  const passed =
    numCmp.matchRatio === 1 &&
    citeCmp.matchRatio === 1 &&
    alnumCmp.matchRatio >= 0.99;

  const score = Number(
    ((numCmp.matchRatio + citeCmp.matchRatio + alnumCmp.matchRatio) / 3).toFixed(4),
  );

  return {
    passed,
    score,
    numericTokenMatch: numCmp.matchRatio,
    citationKeyMatch: citeCmp.matchRatio,
    alnumTokenMatch: alnumCmp.matchRatio,
    mismatchedTokens,
    fallbackUsed: false,
  };
}

export type LlmMarkdownCleaner = (
  chunk: string,
  chunkIndex: number,
) => Promise<string>;

export async function cleanMarkdownWithLlm(
  deterministicMd: string,
  llmCleaner: LlmMarkdownCleaner,
  options?: { maxChunkTokens?: number },
): Promise<{
  markdown: string;
  cleanedByLlm: boolean;
  fidelityCheck: FidelityCheckResult;
}> {
  const maxChars = (options?.maxChunkTokens ?? 2500) * 4;
  const paragraphs = deterministicMd.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";

  for (const para of paragraphs) {
    if (current && current.length + para.length + 2 > maxChars) {
      chunks.push(current);
      current = para;
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  if (current) chunks.push(current);
  if (chunks.length === 0) chunks.push(deterministicMd);

  const cleanedChunks: string[] = [];
  let fallbackUsed = false;
  let allCleaned = true;
  let failedResult: FidelityCheckResult | undefined;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    try {
      const candidate = await llmCleaner(chunk, i);
      const check = verifyMarkdownFidelity(chunk, candidate);
      if (!check.passed) {
        fallbackUsed = true;
        allCleaned = false;
        failedResult = failedResult ?? { ...check, fallbackUsed: true };
        cleanedChunks.push(chunk);
      } else {
        cleanedChunks.push(candidate.trim());
      }
    } catch {
      fallbackUsed = true;
      allCleaned = false;
      cleanedChunks.push(chunk);
    }
  }

  const finalMarkdown = cleanedChunks.join("\n\n");
  if (fallbackUsed && failedResult) {
    return {
      markdown: finalMarkdown,
      cleanedByLlm: false,
      fidelityCheck: { ...failedResult, fallbackUsed: true },
    };
  }

  const overall = verifyMarkdownFidelity(deterministicMd, finalMarkdown);
  return {
    markdown: finalMarkdown,
    cleanedByLlm: allCleaned && overall.passed,
    fidelityCheck: {
      ...overall,
      fallbackUsed: !overall.passed || fallbackUsed,
    },
  };
}

export interface MarkdownIRBlockInput {
  content: string;
  location: DocumentLocation;
  marker?: string;
  sectionPath?: string;
  blockType?: string;
  sourceFileId?: string;
}

export interface BuildMarkdownIRInput {
  title: string;
  format: InputFormat;
  fileName: string;
  blocks: MarkdownIRBlockInput[];
  pageCount?: number;
  slideCount?: number;
  extraFrontmatter?: Record<string, string | number | boolean>;
  cleanedByLlm?: boolean;
  fidelityCheck?: FidelityCheckResult;
}

function escapeYamlString(val: string): string {
  return JSON.stringify(val);
}

export function buildMarkdownIR(input: BuildMarkdownIRInput): MarkdownIRResult {
  const frontmatter: Record<string, string | number | boolean> = {
    title: input.title,
    format: input.format,
    fileName: input.fileName,
    ...(input.pageCount ? { pageCount: input.pageCount } : {}),
    ...(input.slideCount ? { slideCount: input.slideCount } : {}),
    ...(input.extraFrontmatter ?? {}),
  };

  const lines: string[] = ["---"];
  for (const [k, v] of Object.entries(frontmatter)) {
    lines.push(`${k}: ${typeof v === "string" ? escapeYamlString(v) : String(v)}`);
  }
  lines.push("---", "");

  const sourceSpanMap: SourceSpanMapEntry[] = [];

  for (const block of input.blocks) {
    if (block.marker) {
      lines.push(block.marker);
    }
    const blockStartLine = lines.length + 1;
    const blockLines = block.content.replace(/\r\n/g, "\n").split("\n");
    for (const l of blockLines) {
      lines.push(l);
    }
    const blockEndLine = Math.max(blockStartLine, lines.length);
    sourceSpanMap.push({
      mdStartLine: blockStartLine,
      mdEndLine: blockEndLine,
      location: block.location,
      sectionPath: block.sectionPath,
      blockType: block.blockType,
      sourceFileId: block.sourceFileId,
    });
    lines.push("");
  }

  const markdownIR = lines.join("\n").trimEnd() + "\n";
  const sections = extractSectionsFromMarkdown(markdownIR);
  const tables = extractGfmTables(markdownIR, sourceSpanMap);
  const citations = extractCitationKeys(markdownIR);

  const headingsCount = sections.filter((s) => s.title !== "Document").length;
  const qualityScore = Number(
    Math.min(
      1,
      0.5 +
        (headingsCount > 0 ? 0.25 : 0) +
        (tables.length > 0 ? 0.15 : 0.1) +
        (sourceSpanMap.length > 0 ? 0.1 : 0),
    ).toFixed(3),
  );

  return {
    markdownIR,
    frontmatter,
    sourceSpanMap,
    qualityScore,
    headingsCount,
    tablesCount: tables.length,
    citationsCount: citations.length,
    cleanedByLlm: input.cleanedByLlm ?? false,
    fidelityCheck: input.fidelityCheck,
  };
}

export async function mergeNormalizedDocuments(
  docs: NormalizedDocument[],
  options?: { title?: string; fileName?: string; docId?: string },
): Promise<NormalizedDocument> {
  if (docs.length === 0) {
    throw new Error("mergeNormalizedDocuments requires at least one document");
  }
  if (docs.length === 1 && !options?.title && !options?.fileName) {
    return docs[0];
  }

  const bundleTitle = options?.title ?? docs[0].title;
  const bundleFileName = options?.fileName ?? `bundle-${docs.length}-files.md`;

  const lines: string[] = [
    "---",
    `title: ${escapeYamlString(bundleTitle)}`,
    `format: "markdown"`,
    `bundleCount: ${docs.length}`,
    "---",
    "",
  ];

  const sourceFiles: NormalizedSourceFile[] = [];
  const mergedSpanMap: SourceSpanMapEntry[] = [];
  const mergedRawTexts: string[] = [];
  const mergedRawRefs = new Set<string>();
  const mergedBibtexMap = new Map<string, BibtexEntry>();
  const mergedDefinedTerms = new Set<string>();
  const mergedLabels = new Set<string>();
  const mergedPageTexts: PageText[] = [];
  const mergedSlideTexts: SlideText[] = [];

  let totalBytes = 0;
  let pageOffset = 0;
  let slideOffset = 0;

  for (let idx = 0; idx < docs.length; idx++) {
    const doc = docs[idx];
    const fileId = `file_${idx + 1}`;
    totalBytes += doc.byteSize;
    mergedRawTexts.push(`<!-- src:${doc.fileName} -->\n${doc.rawText}`);

    const body = stripFrontmatterAndMarkers(doc.markdownIR).trim();
    const docLines = doc.markdownIR.replace(/\r\n/g, "\n").split("\n");
    const hasFrontmatter =
      docLines[0]?.trim() === "---" &&
      docLines.slice(1).some((l) => l.trim() === "---");
    let frontmatterLinesCount = 0;
    if (hasFrontmatter) {
      const endIdx = docLines.findIndex((l, i) => i > 0 && l.trim() === "---");
      frontmatterLinesCount = endIdx + 1;
      if (docLines[endIdx + 1]?.trim() === "") {
        frontmatterLinesCount++;
      }
    }

    const fileHeaderLine = lines.length + 1;
    lines.push(`<!-- src:${doc.fileName}#line:1 -->`);
    lines.push(`# ${doc.fileName}`);
    lines.push("");

    const contentStartLine = lines.length + 1;
    const bodyLines = docLines.slice(frontmatterLinesCount);
    const spanLineOffset = contentStartLine - 1 - frontmatterLinesCount;

    for (const line of bodyLines) {
      // Rewrite <!-- page:N --> and <!-- slide:N --> into <!-- src:<file>#page:N -->
      const pageMarker = line.match(/^<!--\s*page:(\d+)\s*-->$/);
      if (pageMarker) {
        lines.push(`<!-- src:${doc.fileName}#page:${pageMarker[1]} -->`);
        continue;
      }
      const slideMarker = line.match(/^<!--\s*slide:(\d+)\s*-->$/);
      if (slideMarker) {
        lines.push(`<!-- src:${doc.fileName}#slide:${slideMarker[1]} -->`);
        continue;
      }
      lines.push(line);
    }

    const fileEndLine = lines.length;
    lines.push("");

    sourceFiles.push({
      fileId,
      fileName: doc.fileName,
      format: doc.format,
      sha256: doc.sha256,
      byteSize: doc.byteSize,
      mdStartLine: fileHeaderLine,
      mdEndLine: fileEndLine,
    });

    for (const entry of doc.sourceSpanMap) {
      const shiftedStart = Math.max(1, entry.mdStartLine + spanLineOffset);
      const shiftedEnd = Math.max(shiftedStart, entry.mdEndLine + spanLineOffset);
      let adjustedLocation = entry.location;
      if (entry.location.kind === "pdf") {
        adjustedLocation = {
          ...entry.location,
          pageNumber: entry.location.pageNumber + pageOffset,
        };
      } else if (entry.location.kind === "slide") {
        adjustedLocation = {
          ...entry.location,
          slideNumber: entry.location.slideNumber + slideOffset,
        };
      }
      mergedSpanMap.push({
        mdStartLine: shiftedStart,
        mdEndLine: shiftedEnd,
        location: adjustedLocation,
        sectionPath: entry.sectionPath,
        blockType: entry.blockType,
        sourceFileId: fileId,
      });
    }

    if (doc.pageTexts?.length) {
      for (const p of doc.pageTexts) {
        mergedPageTexts.push({
          ...p,
          pageNumber: p.pageNumber + pageOffset,
        });
      }
      pageOffset += doc.pageCount ?? doc.pageTexts.length;
    }

    if (doc.slideTexts?.length) {
      for (const s of doc.slideTexts) {
        mergedSlideTexts.push({
          ...s,
          slideNumber: s.slideNumber + slideOffset,
        });
      }
      slideOffset += doc.slideCount ?? doc.slideTexts.length;
    }

    for (const ref of doc.rawReferences) mergedRawRefs.add(ref);
    for (const bib of doc.bibtexEntries) mergedBibtexMap.set(bib.key, bib);
    for (const term of doc.definedTerms) mergedDefinedTerms.add(term);
    for (const lbl of doc.labels) mergedLabels.add(lbl);
    if (!body && doc.sections.length === 0) {
      // ensure non-empty
    }
  }

  const markdownIR = lines.join("\n").trimEnd() + "\n";
  const rawText = mergedRawTexts.join("\n\n");
  const sha256 = await sha256Hex(markdownIR);
  const sections: NormalizedSection[] = extractSectionsFromMarkdown(markdownIR);
  const tables: ParsedTable[] = extractGfmTables(markdownIR, mergedSpanMap);
  const fallbackRefs = extractReferencesFromMarkdown(markdownIR);
  for (const r of fallbackRefs) mergedRawRefs.add(r);
  for (const t of extractDefinedTerms(markdownIR)) mergedDefinedTerms.add(t);
  for (const l of extractLabels(markdownIR)) mergedLabels.add(l);

  return {
    docId: options?.docId ?? createId("doc"),
    versionNumber: 1,
    sha256,
    title: bundleTitle,
    format: docs[0].format,
    fileName: bundleFileName,
    byteSize: totalBytes,
    ...(mergedPageTexts.length > 0 ? { pageCount: mergedPageTexts.length } : {}),
    ...(mergedSlideTexts.length > 0 ? { slideCount: mergedSlideTexts.length } : {}),
    lineCount: markdownIR.split(/\r?\n/).length,
    estimatedTokens: estimateTokens(markdownIR),
    rawText,
    markdownIR,
    sourceSpanMap: mergedSpanMap,
    sourceFiles,
    sections,
    tables,
    rawReferences: Array.from(mergedRawRefs),
    bibtexEntries: Array.from(mergedBibtexMap.values()),
    definedTerms: Array.from(mergedDefinedTerms),
    labels: Array.from(mergedLabels),
    ...(mergedPageTexts.length > 0 ? { pageTexts: mergedPageTexts } : {}),
    ...(mergedSlideTexts.length > 0 ? { slideTexts: mergedSlideTexts } : {}),
    createdAt: new Date().toISOString(),
  };
}
