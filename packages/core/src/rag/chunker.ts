import type {
  BlockType,
  CrossRefGraph,
  HierarchicalChunk,
  NormalizedDocument,
  SourceSpanMapEntry,
} from "../schemas/index.js";
import {
  estimateTokens,
  extractDefinedTerms,
  extractLabels,
  normalizeWhitespace,
} from "../ingest/index.js";

export interface ChunkDocumentOptions {
  parentMinTokens?: number;
  parentMaxTokens?: number;
  childMinTokens?: number;
  childMaxTokens?: number;
  childOverlapRatio?: number;
  maxTableTokens?: number;
}

interface RawBlock {
  blockType: BlockType;
  text: string;
  mdStartLine: number;
  mdEndLine: number;
  sectionPath: string;
  topSectionKey: string;
  pageRange?: [number, number];
  slideRange?: [number, number];
  atomic: boolean;
}

const DEFAULT_OPTIONS: Required<ChunkDocumentOptions> = {
  parentMinTokens: 1500,
  parentMaxTokens: 3000,
  childMinTokens: 350,
  childMaxTokens: 500,
  childOverlapRatio: 0.15,
  maxTableTokens: 1200,
};

function isGfmSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|")) inner = inner.slice(0, -1);
  const cells = inner.split("|").map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isGfmTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  return lines[idx].trim().includes("|") && isGfmSeparatorLine(lines[idx + 1]);
}

function isFenceOpen(line: string): { char: string; len: number } | null {
  const match = line.match(/^\s*(`{3,}|~{3,})/);
  if (!match) return null;
  return { char: match[1][0], len: match[1].length };
}

function isFenceClose(line: string, fence: { char: string; len: number }): boolean {
  const trimmed = line.trim();
  const re = new RegExp(`^${fence.char === "`" ? "`" : "~"}{${fence.len},}\\s*$`);
  return re.test(trimmed);
}

const LATEX_BLOCK_START_RE =
  /^\s*\\begin\{(theorem|lemma|corollary|proposition|definition|remark|proof)\}/i;
const BRACKET_BLOCK_START_RE =
  /^\s*\[(THEOREM|LEMMA|COROLLARY|PROPOSITION|DEFINITION|REMARK|PROOF)\](?:\s|$)/i;
const BOLD_THEOREM_START_RE =
  /^\s*(?:>\s*(?:\*\*|__)(?:Theorem|Lemma|Corollary|Proposition|Definition|Remark|Proof)\b|(?:\*\*|__)(?:Theorem|Lemma|Corollary|Proposition|Definition|Remark|Proof)(?:\s+[A-Z0-9]+(?:\.[A-Z0-9]+)*)?(?:\s*\([^)]+\))?(?:\.|[:—-])?(?:\*\*|__)(?:\s|$)|(?:Theorem|Lemma|Corollary|Proposition|Definition|Remark)\s+[A-Z0-9]+(?:\.[A-Z0-9]+)*(?:\s*\([^)]+\))?\s*[:.\-—]|Proof\s*(?:\([^)]+\))?\s*[:.])/;
const FOOTNOTE_START_RE =
  /^(?:\[\^[^\]]+\]:|\s*(?:Footnote|Note)\s+\d+(?:\s*[:.\-—]|\s))/i;
const CLAUSE_START_RE =
  /^(?:(?:Section|Article|Clause|Subclause|Paragraph)\s+[A-Z0-9]+(?:\.[A-Z0-9]+)*(?:[:.\s]|$)|\d+(?:\.\d+)+\.?(?:\s+|$)|\(\d+\)\s+|\([a-z]{1,3}\)\s+|\d+\.\s+(?=[A-Z]))/i;

function classifyTheoremOrProof(header: string): BlockType {
  return /\bproof\b/i.test(header) ? "proof" : "theorem";
}

function splitLargeGfmTable(
  tableLines: string[],
  startLine: number,
  sectionPath: string,
  topSectionKey: string,
  maxTableTokens: number,
  pageRange?: [number, number],
  slideRange?: [number, number],
): RawBlock[] {
  const headerLine = tableLines[0];
  const sepLine = tableLines[1];
  const fullText = tableLines.join("\n");
  if (estimateTokens(fullText) <= maxTableTokens || tableLines.length <= 3) {
    return [
      {
        blockType: "table",
        text: fullText,
        mdStartLine: startLine,
        mdEndLine: startLine + tableLines.length - 1,
        sectionPath,
        topSectionKey,
        pageRange,
        slideRange,
        atomic: true,
      },
    ];
  }

  const headerTokens = estimateTokens(`${headerLine}\n${sepLine}`);
  const slices: RawBlock[] = [];
  let currentRows: string[] = [];
  let currentStartDataIdx = 2;

  for (let r = 2; r < tableLines.length; r++) {
    const row = tableLines[r];
    const candidateRows = [...currentRows, row];
    const candidateText = [headerLine, sepLine, ...candidateRows].join("\n");
    if (
      currentRows.length > 0 &&
      estimateTokens(candidateText) > maxTableTokens &&
      headerTokens < maxTableTokens
    ) {
      const sliceText = [headerLine, sepLine, ...currentRows].join("\n");
      const mdStart = slices.length === 0 ? startLine : startLine + currentStartDataIdx;
      const mdEnd = startLine + r - 1;
      slices.push({
        blockType: "table",
        text: sliceText,
        mdStartLine: mdStart,
        mdEndLine: mdEnd,
        sectionPath,
        topSectionKey,
        pageRange,
        slideRange,
        atomic: true,
      });
      currentRows = [row];
      currentStartDataIdx = r;
    } else {
      currentRows.push(row);
    }
  }

  if (currentRows.length > 0) {
    const sliceText = [headerLine, sepLine, ...currentRows].join("\n");
    const mdStart = slices.length === 0 ? startLine : startLine + currentStartDataIdx;
    const mdEnd = startLine + tableLines.length - 1;
    slices.push({
      blockType: "table",
      text: sliceText,
      mdStartLine: mdStart,
      mdEndLine: mdEnd,
      sectionPath,
      topSectionKey,
      pageRange,
      slideRange,
      atomic: true,
    });
  }

  return slices;
}

function resolvePageAndSlideRanges(
  mdStartLine: number,
  mdEndLine: number,
  markerPage: number | undefined,
  markerSlide: number | undefined,
  spanMap: SourceSpanMapEntry[],
): { pageRange?: [number, number]; slideRange?: [number, number] } {
  let minPage: number | undefined;
  let maxPage: number | undefined;
  let minSlide: number | undefined;
  let maxSlide: number | undefined;

  for (const entry of spanMap) {
    if (entry.mdEndLine < mdStartLine || entry.mdStartLine > mdEndLine) continue;
    if (entry.location.kind === "pdf") {
      const p = entry.location.pageNumber;
      minPage = minPage === undefined ? p : Math.min(minPage, p);
      maxPage = maxPage === undefined ? p : Math.max(maxPage, p);
    } else if (entry.location.kind === "slide") {
      const s = entry.location.slideNumber;
      minSlide = minSlide === undefined ? s : Math.min(minSlide, s);
      maxSlide = maxSlide === undefined ? s : Math.max(maxSlide, s);
    }
  }

  if (minPage === undefined && markerPage !== undefined) {
    minPage = markerPage;
    maxPage = markerPage;
  }
  if (minSlide === undefined && markerSlide !== undefined) {
    minSlide = markerSlide;
    maxSlide = markerSlide;
  }

  return {
    ...(minPage !== undefined && maxPage !== undefined
      ? { pageRange: [minPage, maxPage] as [number, number] }
      : {}),
    ...(minSlide !== undefined && maxSlide !== undefined
      ? { slideRange: [minSlide, maxSlide] as [number, number] }
      : {}),
  };
}

function extractCitationsFromText(text: string): string[] {
  const cites = new Set<string>();
  const latexRe = /\\cite[a-zA-Z*]*\{([^}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = latexRe.exec(text)) !== null) {
    for (const part of m[1].split(",")) {
      const cleaned = part.trim();
      if (cleaned) cites.add(cleaned);
    }
  }

  const bracketRe = /\[(\d+(?:\s*[-–,]\s*\d+)*)\]/g;
  while ((m = bracketRe.exec(text)) !== null) {
    const after = text[m.index + m[0].length];
    if (after === "(" || after === ":") continue;
    cites.add(`[${m[1].replace(/\s+/g, "")}]`);
  }

  const authorYearRe = /\(([A-Z][a-zA-Z-]+(?:\s+et\s+al\.?)?,\s*(?:19|20)\d{2}[a-z]?)\)/g;
  while ((m = authorYearRe.exec(text)) !== null) {
    cites.add(m[1].trim());
  }

  return Array.from(cites);
}

function splitProseIntoOverlappingSlices(
  text: string,
  targetMinTokens: number,
  targetMaxTokens: number,
  overlapRatio: number,
): string[] {
  if (estimateTokens(text) <= targetMaxTokens) {
    return [text];
  }

  // Split by sentences first, preserving trailing whitespace
  const sentenceParts = text.match(/[^.!?\n]+(?:[.!?]+(?:\s+|$)|\n+|$)/g) ?? [text];
  const segments: string[] = [];
  for (const part of sentenceParts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (estimateTokens(trimmed) <= targetMaxTokens) {
      segments.push(trimmed);
    } else {
      // Split oversized single sentence along word boundaries
      const words = trimmed.split(/\s+/);
      let buf = "";
      for (const word of words) {
        const cand = buf ? `${buf} ${word}` : word;
        if (buf && estimateTokens(cand) > targetMaxTokens) {
          segments.push(buf);
          buf = word;
        } else {
          buf = cand;
        }
      }
      if (buf) segments.push(buf);
    }
  }

  if (segments.length <= 1) {
    return [text];
  }

  const slices: string[] = [];
  const overlapTokens = Math.max(
    20,
    Math.round(((targetMinTokens + targetMaxTokens) / 2) * overlapRatio),
  );
  let idx = 0;

  while (idx < segments.length) {
    let end = idx;
    let combined = "";
    while (end < segments.length) {
      const next = combined ? `${combined} ${segments[end]}` : segments[end];
      if (combined && estimateTokens(next) > targetMaxTokens) {
        break;
      }
      combined = next;
      end++;
    }
    if (end === idx) {
      combined = segments[idx];
      end = idx + 1;
    }
    slices.push(combined);
    if (end >= segments.length) break;

    // Backtrack by overlapTokens for next slice
    let backTokens = 0;
    let nextIdx = end;
    while (nextIdx > idx + 1 && backTokens < overlapTokens) {
      nextIdx--;
      backTokens += estimateTokens(segments[nextIdx]);
    }
    idx = nextIdx;
  }

  return slices;
}

function parseMarkdownToBlocks(
  doc: NormalizedDocument,
  opts: Required<ChunkDocumentOptions>,
): RawBlock[] {
  const lines = doc.markdownIR.replace(/\r\n/g, "\n").split("\n");
  const spanMap = doc.sourceSpanMap ?? [];
  const blocks: RawBlock[] = [];

  let i = 0;
  // Skip YAML frontmatter
  if (lines[0]?.trim() === "---") {
    const closeIdx = lines.findIndex((l, idx) => idx > 0 && l.trim() === "---");
    if (closeIdx > 0) {
      i = closeIdx + 1;
    }
  }

  const headingStack: Array<{ level: number; title: string }> = [];
  let inReferenceSection = false;
  let currentPage: number | undefined;
  let currentSlide: number | undefined;

  const getSectionPath = () =>
    headingStack.length > 0
      ? headingStack.map((h) => h.title).join(" > ")
      : doc.title || "Document";

  const getTopSectionKey = () =>
    headingStack.length > 0 ? headingStack[0].title : "Document";

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Track HTML page/slide/src markers
    const markerMatch = trimmed.match(
      /^<!--\s*(?:src:[^#]+#)?(page|slide):(\d+)\s*-->$/i,
    );
    if (markerMatch) {
      const kind = markerMatch[1].toLowerCase();
      const num = Number.parseInt(markerMatch[2], 10);
      if (kind === "page") currentPage = num;
      else if (kind === "slide") currentSlide = num;
      i++;
      continue;
    }
    if (/^<!--[\s\S]*-->$/.test(trimmed)) {
      i++;
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      while (
        headingStack.length > 0 &&
        headingStack[headingStack.length - 1].level >= level
      ) {
        headingStack.pop();
      }
      headingStack.push({ level, title });
      inReferenceSection = /^(?:references|bibliography|works cited|literature cited)\b/i.test(
        title,
      );
      const locRange = resolvePageAndSlideRanges(
        i + 1,
        i + 1,
        currentPage,
        currentSlide,
        spanMap,
      );
      blocks.push({
        blockType:
          inReferenceSection
            ? "reference"
            : doc.format === "pptx"
              ? "slide"
              : "prose",
        text: line,
        mdStartLine: i + 1,
        mdEndLine: i + 1,
        sectionPath: getSectionPath(),
        topSectionKey: getTopSectionKey(),
        ...locRange,
        atomic: false,
      });
      i++;
      continue;
    }

    // 1. Fenced code block (atomic)
    const fence = isFenceOpen(line);
    if (fence) {
      const startLine = i + 1;
      let j = i + 1;
      while (j < lines.length && !isFenceClose(lines[j], fence)) {
        j++;
      }
      const endIdx = j < lines.length ? j : lines.length - 1;
      const text = lines.slice(i, endIdx + 1).join("\n");
      const locRange = resolvePageAndSlideRanges(
        startLine,
        endIdx + 1,
        currentPage,
        currentSlide,
        spanMap,
      );
      blocks.push({
        blockType: "code",
        text,
        mdStartLine: startLine,
        mdEndLine: endIdx + 1,
        sectionPath: getSectionPath(),
        topSectionKey: getTopSectionKey(),
        ...locRange,
        atomic: true,
      });
      i = endIdx + 1;
      continue;
    }

    // 2. GFM Table (atomic, except > maxTableTokens splits by rows repeating header+separator)
    if (isGfmTableStart(lines, i)) {
      const startLine = i + 1;
      let j = i + 2;
      while (
        j < lines.length &&
        lines[j].trim().includes("|") &&
        !isGfmSeparatorLine(lines[j])
      ) {
        j++;
      }
      const tableLines = lines.slice(i, j);
      const locRange = resolvePageAndSlideRanges(
        startLine,
        startLine + tableLines.length - 1,
        currentPage,
        currentSlide,
        spanMap,
      );
      blocks.push(
        ...splitLargeGfmTable(
          tableLines,
          startLine,
          getSectionPath(),
          getTopSectionKey(),
          opts.maxTableTokens,
          locRange.pageRange,
          locRange.slideRange,
        ),
      );
      i = j;
      continue;
    }

    // 3a. LaTeX \begin{theorem|lemma|corollary|proposition|definition|remark|proof}
    const latexEnv = trimmed.match(LATEX_BLOCK_START_RE);
    if (latexEnv) {
      const envName = latexEnv[1].toLowerCase();
      const endRe = new RegExp(`\\\\end\\{${envName}\\}`, "i");
      const startLine = i + 1;
      let j = i;
      if (!endRe.test(lines[i])) {
        j = i + 1;
        while (j < lines.length && !endRe.test(lines[j])) {
          j++;
        }
      }
      const endIdx = j < lines.length ? j : lines.length - 1;
      const locRange = resolvePageAndSlideRanges(
        startLine,
        endIdx + 1,
        currentPage,
        currentSlide,
        spanMap,
      );
      blocks.push({
        blockType: envName === "proof" ? "proof" : "theorem",
        text: lines.slice(i, endIdx + 1).join("\n"),
        mdStartLine: startLine,
        mdEndLine: endIdx + 1,
        sectionPath: getSectionPath(),
        topSectionKey: getTopSectionKey(),
        ...locRange,
        atomic: true,
      });
      i = endIdx + 1;
      continue;
    }

    // 3b. [THEOREM] / [PROOF] bracketed blocks
    const bracketEnv = trimmed.match(BRACKET_BLOCK_START_RE);
    if (bracketEnv) {
      const tag = bracketEnv[1].toUpperCase();
      const endRe = new RegExp(`\\[\\/${tag}\\]`, "i");
      const startLine = i + 1;
      let j = i;
      const hasExplicitClose = lines.slice(i, Math.min(lines.length, i + 80)).some((l) => endRe.test(l));
      if (hasExplicitClose) {
        if (!endRe.test(lines[i])) {
          j = i + 1;
          while (j < lines.length && !endRe.test(lines[j])) {
            j++;
          }
        }
      } else {
        j = i + 1;
        while (
          j < lines.length &&
          lines[j].trim() !== "" &&
          !/^#{1,6}\s/.test(lines[j]) &&
          !BRACKET_BLOCK_START_RE.test(lines[j]) &&
          !isGfmTableStart(lines, j) &&
          !isFenceOpen(lines[j])
        ) {
          j++;
        }
        j = j - 1;
      }
      const endIdx = Math.min(j, lines.length - 1);
      const locRange = resolvePageAndSlideRanges(
        startLine,
        endIdx + 1,
        currentPage,
        currentSlide,
        spanMap,
      );
      blocks.push({
        blockType: tag === "PROOF" ? "proof" : "theorem",
        text: lines.slice(i, endIdx + 1).join("\n"),
        mdStartLine: startLine,
        mdEndLine: endIdx + 1,
        sectionPath: getSectionPath(),
        topSectionKey: getTopSectionKey(),
        ...locRange,
        atomic: true,
      });
      i = endIdx + 1;
      continue;
    }

    // 3c. Markdown blockquote or bold Theorem/Lemma/Proof blocks
    if (BOLD_THEOREM_START_RE.test(trimmed)) {
      const startLine = i + 1;
      const isBlockquote = trimmed.startsWith(">");
      let j = i + 1;
      while (j < lines.length) {
        const nextTrimmed = lines[j].trim();
        if (!nextTrimmed) break;
        if (/^#{1,6}\s/.test(nextTrimmed) || isFenceOpen(lines[j]) || isGfmTableStart(lines, j)) {
          break;
        }
        if (isBlockquote && !nextTrimmed.startsWith(">")) break;
        if (
          !isBlockquote &&
          (BOLD_THEOREM_START_RE.test(nextTrimmed) ||
            LATEX_BLOCK_START_RE.test(nextTrimmed) ||
            BRACKET_BLOCK_START_RE.test(nextTrimmed))
        ) {
          break;
        }
        j++;
      }
      const endIdx = j - 1;
      const locRange = resolvePageAndSlideRanges(
        startLine,
        endIdx + 1,
        currentPage,
        currentSlide,
        spanMap,
      );
      blocks.push({
        blockType: classifyTheoremOrProof(trimmed),
        text: lines.slice(i, endIdx + 1).join("\n"),
        mdStartLine: startLine,
        mdEndLine: endIdx + 1,
        sectionPath: getSectionPath(),
        topSectionKey: getTopSectionKey(),
        ...locRange,
        atomic: true,
      });
      i = endIdx + 1;
      continue;
    }

    // 4. Reference section items
    if (inReferenceSection) {
      const startLine = i + 1;
      let j = i + 1;
      while (
        j < lines.length &&
        lines[j].trim() !== "" &&
        !/^#{1,6}\s/.test(lines[j]) &&
        !/^(?:\[\d+\]|\d+\.|[-*])\s+/.test(lines[j].trim())
      ) {
        j++;
      }
      const endIdx = j - 1;
      const locRange = resolvePageAndSlideRanges(
        startLine,
        endIdx + 1,
        currentPage,
        currentSlide,
        spanMap,
      );
      blocks.push({
        blockType: "reference",
        text: lines.slice(i, endIdx + 1).join("\n"),
        mdStartLine: startLine,
        mdEndLine: endIdx + 1,
        sectionPath: getSectionPath(),
        topSectionKey: getTopSectionKey(),
        ...locRange,
        atomic: true,
      });
      i = endIdx + 1;
      continue;
    }

    // 5. Footnotes
    if (FOOTNOTE_START_RE.test(trimmed)) {
      const startLine = i + 1;
      let j = i + 1;
      while (
        j < lines.length &&
        lines[j].trim() !== "" &&
        !/^#{1,6}\s/.test(lines[j]) &&
        !FOOTNOTE_START_RE.test(lines[j].trim())
      ) {
        j++;
      }
      const endIdx = j - 1;
      const locRange = resolvePageAndSlideRanges(
        startLine,
        endIdx + 1,
        currentPage,
        currentSlide,
        spanMap,
      );
      blocks.push({
        blockType: "footnote",
        text: lines.slice(i, endIdx + 1).join("\n"),
        mdStartLine: startLine,
        mdEndLine: endIdx + 1,
        sectionPath: getSectionPath(),
        topSectionKey: getTopSectionKey(),
        ...locRange,
        atomic: true,
      });
      i = endIdx + 1;
      continue;
    }

    // 6. Numbered Contract Clauses (atomic)
    if (CLAUSE_START_RE.test(trimmed)) {
      const startLine = i + 1;
      let j = i + 1;
      while (j < lines.length) {
        const nextTrimmed = lines[j].trim();
        if (!nextTrimmed) break;
        if (
          /^#{1,6}\s/.test(nextTrimmed) ||
          isFenceOpen(lines[j]) ||
          isGfmTableStart(lines, j) ||
          CLAUSE_START_RE.test(nextTrimmed) ||
          FOOTNOTE_START_RE.test(nextTrimmed) ||
          LATEX_BLOCK_START_RE.test(nextTrimmed) ||
          BRACKET_BLOCK_START_RE.test(nextTrimmed)
        ) {
          break;
        }
        j++;
      }
      const endIdx = j - 1;
      const locRange = resolvePageAndSlideRanges(
        startLine,
        endIdx + 1,
        currentPage,
        currentSlide,
        spanMap,
      );
      blocks.push({
        blockType: "clause",
        text: lines.slice(i, endIdx + 1).join("\n"),
        mdStartLine: startLine,
        mdEndLine: endIdx + 1,
        sectionPath: getSectionPath(),
        topSectionKey: getTopSectionKey(),
        ...locRange,
        atomic: true,
      });
      i = endIdx + 1;
      continue;
    }

    // 7. Standard Prose / Slide paragraph
    const startLine = i + 1;
    let j = i + 1;
    while (j < lines.length) {
      const nextTrimmed = lines[j].trim();
      if (!nextTrimmed) break;
      if (
        /^#{1,6}\s/.test(nextTrimmed) ||
        /^<!--.*-->$/.test(nextTrimmed) ||
        isFenceOpen(lines[j]) ||
        isGfmTableStart(lines, j) ||
        LATEX_BLOCK_START_RE.test(nextTrimmed) ||
        BRACKET_BLOCK_START_RE.test(nextTrimmed) ||
        BOLD_THEOREM_START_RE.test(nextTrimmed) ||
        FOOTNOTE_START_RE.test(nextTrimmed) ||
        CLAUSE_START_RE.test(nextTrimmed)
      ) {
        break;
      }
      j++;
    }
    const endIdx = j - 1;
    const locRange = resolvePageAndSlideRanges(
      startLine,
      endIdx + 1,
      currentPage,
      currentSlide,
      spanMap,
    );
    blocks.push({
      blockType: doc.format === "pptx" || currentSlide !== undefined ? "slide" : "prose",
      text: lines.slice(i, endIdx + 1).join("\n"),
      mdStartLine: startLine,
      mdEndLine: endIdx + 1,
      sectionPath: getSectionPath(),
      topSectionKey: getTopSectionKey(),
      ...locRange,
      atomic: false,
    });
    i = endIdx + 1;
  }

  if (blocks.length === 0) {
    const fallbackText = doc.markdownIR.trim() || doc.rawText.trim() || doc.title;
    blocks.push({
      blockType: "prose",
      text: fallbackText,
      mdStartLine: 1,
      mdEndLine: Math.max(1, lines.length),
      sectionPath: doc.title || "Document",
      topSectionKey: doc.title || "Document",
      atomic: false,
    });
  }

  return blocks;
}

function mergeRanges(
  a: [number, number] | undefined,
  b: [number, number] | undefined,
): [number, number] | undefined {
  if (!a) return b;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
}

function pickDominantBlockType(blocks: Array<{ blockType: BlockType }>): BlockType {
  if (blocks.length === 0) return "prose";
  const nonProse = blocks.find((b) => b.blockType !== "prose");
  return nonProse ? nonProse.blockType : "prose";
}

function createChildChunksForGroup(
  groupBlocks: RawBlock[],
  parentId: string,
  docId: string,
  opts: Required<ChunkDocumentOptions>,
  childCounter: { value: number },
): HierarchicalChunk[] {
  const children: HierarchicalChunk[] = [];
  let pendingNonAtomic: RawBlock[] = [];

  const emitChild = (
    text: string,
    blockType: BlockType,
    sectionPath: string,
    mdStartLine: number,
    mdEndLine: number,
    pageRange?: [number, number],
    slideRange?: [number, number],
  ) => {
    const id = `c_${childCounter.value++}`;
    children.push({
      chunkId: id,
      parentId,
      isParent: false,
      docId,
      sectionPath,
      mdStartLine,
      mdEndLine: Math.max(mdStartLine, mdEndLine),
      ...(pageRange ? { pageRange } : {}),
      ...(slideRange ? { slideRange } : {}),
      blockType,
      text,
      tokenEstimate: estimateTokens(text),
      labels: extractLabels(text),
      definedTerms: extractDefinedTerms(text),
      citations: extractCitationsFromText(text),
    });
  };

  const flushProseBuffer = () => {
    if (pendingNonAtomic.length === 0) return;

    // Pack pending prose blocks up to childMaxTokens, splitting any oversized prose block
    let accText = "";
    let accStart = pendingNonAtomic[0].mdStartLine;
    let accEnd = pendingNonAtomic[0].mdEndLine;
    let accSection = pendingNonAtomic[0].sectionPath;
    let accBlockType = pendingNonAtomic[0].blockType;
    let accPage = pendingNonAtomic[0].pageRange;
    let accSlide = pendingNonAtomic[0].slideRange;
    let lastProseTail = "";

    const flushAcc = () => {
      if (!accText.trim()) return;
      emitChild(
        accText.trim(),
        accBlockType,
        accSection,
        accStart,
        accEnd,
        accPage,
        accSlide,
      );
      const overlapChars = Math.round(
        ((opts.childMinTokens + opts.childMaxTokens) / 2) * 4 * opts.childOverlapRatio,
      );
      if (accText.length > overlapChars) {
        const rawTail = accText.slice(accText.length - overlapChars);
        const firstSpace = rawTail.indexOf(" ");
        lastProseTail = firstSpace >= 0 ? rawTail.slice(firstSpace + 1).trim() : rawTail.trim();
      } else {
        lastProseTail = "";
      }
      accText = "";
    };

    for (const blk of pendingNonAtomic) {
      const blkTokens = estimateTokens(blk.text);
      if (blkTokens > opts.childMaxTokens) {
        // Flush existing accumulator first
        flushAcc();
        const slices = splitProseIntoOverlappingSlices(
          blk.text,
          opts.childMinTokens,
          opts.childMaxTokens,
          opts.childOverlapRatio,
        );
        for (const slice of slices) {
          emitChild(
            slice,
            blk.blockType,
            blk.sectionPath,
            blk.mdStartLine,
            blk.mdEndLine,
            blk.pageRange,
            blk.slideRange,
          );
        }
        lastProseTail = "";
        continue;
      }

      if (!accText) {
        const withOverlap =
          lastProseTail &&
          estimateTokens(`${lastProseTail}\n\n${blk.text}`) <= opts.childMaxTokens
            ? `${lastProseTail}\n\n${blk.text}`
            : blk.text;
        accText = withOverlap;
        accStart = blk.mdStartLine;
        accEnd = blk.mdEndLine;
        accSection = blk.sectionPath;
        accBlockType = blk.blockType;
        accPage = blk.pageRange;
        accSlide = blk.slideRange;
      } else {
        const cand = `${accText}\n\n${blk.text}`;
        if (estimateTokens(cand) > opts.childMaxTokens) {
          flushAcc();
          const withOverlap =
            lastProseTail &&
            estimateTokens(`${lastProseTail}\n\n${blk.text}`) <= opts.childMaxTokens
              ? `${lastProseTail}\n\n${blk.text}`
              : blk.text;
          accText = withOverlap;
          accStart = blk.mdStartLine;
          accEnd = blk.mdEndLine;
          accSection = blk.sectionPath;
          accBlockType = blk.blockType;
          accPage = blk.pageRange;
          accSlide = blk.slideRange;
        } else {
          accText = cand;
          accEnd = blk.mdEndLine;
          accPage = mergeRanges(accPage, blk.pageRange);
          accSlide = mergeRanges(accSlide, blk.slideRange);
          if (blk.sectionPath) accSection = blk.sectionPath;
        }
      }
    }
    flushAcc();
    pendingNonAtomic = [];
  };

  for (const blk of groupBlocks) {
    if (blk.atomic) {
      flushProseBuffer();
      emitChild(
        blk.text,
        blk.blockType,
        blk.sectionPath,
        blk.mdStartLine,
        blk.mdEndLine,
        blk.pageRange,
        blk.slideRange,
      );
    } else {
      pendingNonAtomic.push(blk);
    }
  }
  flushProseBuffer();

  return children;
}

function normalizeCrossRefKey(raw: string): string {
  return normalizeWhitespace(raw)
    .toLowerCase()
    .replace(/^fig\.\s+/i, "figure ")
    .replace(/^sec\.\s+/i, "section ")
    .replace(/^§\s*/i, "section ")
    .replace(/^art\.\s+/i, "article ");
}

function isPrecededByRefWord(text: string, matchIndex: number): boolean {
  const before = text.slice(Math.max(0, matchIndex - 32), matchIndex).toLowerCase();
  return /\b(?:see|by|under|pursuant to|per|in|from|cf\.|compare|of|against|to|exceeds?|violates?|contradicts?|shown in|listed in|defined in|according to|as in|described in|referenced in)\s*$/.test(
    before,
  );
}

function buildCrossRefGraph(childChunks: HierarchicalChunk[]): CrossRefGraph {
  const definitions: Record<string, string> = {};
  const normalizedDefMap = new Map<string, string>(); // normalizedKey -> chunkId

  const registerDef = (canonicalName: string, chunkId: string, overwrite = false) => {
    const clean = normalizeWhitespace(canonicalName);
    if (!clean) return;
    const norm = normalizeCrossRefKey(clean);
    if (overwrite || !normalizedDefMap.has(norm)) {
      definitions[clean] = chunkId;
      normalizedDefMap.set(norm, chunkId);
    }
  };

  // Pass 1: Extract definitions
  for (const chunk of childChunks) {
    const text = chunk.text;

    // 1a. Explicit \label{...}
    const latexLabels = /\\label\{([^}\s]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = latexLabels.exec(text)) !== null) {
      registerDef(m[1], chunk.chunkId, true);
    }

    // 1b. Markdown headings that identify Section / Article / Appendix / Clause
    const lines = text.split("\n");
    for (const line of lines) {
      const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
      if (headingMatch) {
        const hTitle = headingMatch[1].trim();
        const secNumMatch = hTitle.match(/^(\d+(?:\.\d+)+)\b/);
        if (secNumMatch) {
          registerDef(`Section ${secNumMatch[1]}`, chunk.chunkId, true);
        }
        const namedHeadingMatch = hTitle.match(
          /^(Section|Article|Appendix|Exhibit|Clause|Table|Figure|Theorem|Lemma)\s+([A-Z0-9]+(?:\.[A-Z0-9]+)*)\b/i,
        );
        if (namedHeadingMatch) {
          const kind =
            namedHeadingMatch[1][0].toUpperCase() +
            namedHeadingMatch[1].slice(1).toLowerCase();
          registerDef(`${kind} ${namedHeadingMatch[2]}`, chunk.chunkId, true);
        }
      }

      // Clause start lines: "8.3 Indemnity Cap..." or "Section 8.3: ..." or "Article IV..."
      if (chunk.blockType === "clause") {
        const numStart = line.trim().match(/^(\d+(?:\.\d+)+)\.?\s+/);
        if (numStart) {
          registerDef(`Section ${numStart[1]}`, chunk.chunkId, true);
          registerDef(`Clause ${numStart[1]}`, chunk.chunkId, false);
        }
      }

      // Footnote definitions: "[^14]: ..." or "Footnote 14: ..."
      if (chunk.blockType === "footnote") {
        const fnBracket = line.trim().match(/^\[\^([^\]]+)\]:/);
        if (fnBracket) {
          registerDef(`[^${fnBracket[1]}]`, chunk.chunkId, true);
          if (/^\d+$/.test(fnBracket[1])) {
            registerDef(`Footnote ${fnBracket[1]}`, chunk.chunkId, true);
          }
        }
        const fnWord = line.trim().match(/^(?:Footnote|Note)\s+(\d+)/i);
        if (fnWord) {
          registerDef(`Footnote ${fnWord[1]}`, chunk.chunkId, true);
        }
      }
    }

    // 1c. Structural captions / declarations (Table N, Figure N, Theorem N, Lemma N, Section X.Y, Article N)
    const structRe =
      /(?:^|\n|\*\*|\[(?:THEOREM|LEMMA|COROLLARY|PROPOSITION|DEFINITION|PROOF)\]\s*|\b)(Table|Figure|Fig\.|Theorem|Lemma|Corollary|Proposition|Definition|Section|Article|Appendix|Exhibit|Clause|Footnote)\s+([A-Z0-9]+(?:\.[A-Z0-9]+)*)\b(\s*[:.\-—(]|\s*\*\*|\s*\n|$)/gi;
    while ((m = structRe.exec(text)) !== null) {
      const matchStart = m.index;
      if (isPrecededByRefWord(text, matchStart)) continue;
      let kind = m[1];
      if (/^fig\.?$/i.test(kind)) kind = "Figure";
      else kind = kind[0].toUpperCase() + kind.slice(1).toLowerCase();
      const canonical = `${kind} ${m[2]}`;
      // Prefer blocks whose type matches or where term is at line start / bold
      const atLineStart =
        matchStart === 0 || text[matchStart - 1] === "\n" || text.slice(Math.max(0, matchStart - 4), matchStart).includes("**");
      const typeMatch =
        (kind === "Table" && chunk.blockType === "table") ||
        ((kind === "Theorem" || kind === "Lemma" || kind === "Corollary" || kind === "Proposition" || kind === "Definition") &&
          chunk.blockType === "theorem") ||
        ((kind === "Section" || kind === "Article" || kind === "Clause") &&
          chunk.blockType === "clause") ||
        (kind === "Footnote" && chunk.blockType === "footnote");

      if (atLineStart || typeMatch || Boolean(m[3].trim())) {
        registerDef(canonical, chunk.chunkId, typeMatch || atLineStart);
      }
    }

    // 1d. Defined terms: "Term" means ... / ("Term") / **Term** means ...
    for (const term of chunk.definedTerms) {
      registerDef(term, chunk.chunkId, true);
    }
    const boldDefRe = /\*\*([A-Z][A-Za-z0-9\s-]{2,45})\*\*\s+(?:means|shall mean|refers to|is defined as)/g;
    while ((m = boldDefRe.exec(text)) !== null) {
      registerDef(m[1].trim(), chunk.chunkId, true);
    }
  }

  // Pass 2: Extract references and build directed edges chunkId -> referencedTargetChunkIds[]
  const edges: Record<string, string[]> = {};
  const definedTermList = Array.from(normalizedDefMap.entries()).filter(
    ([normKey]) =>
      !/^(?:table|figure|theorem|lemma|corollary|proposition|definition|section|article|appendix|exhibit|clause|footnote)\s+/i.test(
        normKey,
      ) && !normKey.startsWith("[^"),
  );

  for (const chunk of childChunks) {
    const targets = new Set<string>();
    const text = chunk.text;

    const addTarget = (rawKey: string) => {
      const targetId = normalizedDefMap.get(normalizeCrossRefKey(rawKey));
      if (targetId && targetId !== chunk.chunkId) {
        targets.add(targetId);
      }
    };

    // 2a. LaTeX \ref{...}, \eqref{...}, \autoref{...}, \cref{...}
    const latexRefRe = /\\(?:eq|auto|c|C)?ref\{([^}]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = latexRefRe.exec(text)) !== null) {
      for (const k of m[1].split(",")) {
        addTarget(k.trim());
      }
    }

    // 2b. Markdown footnote references [^fn] not followed by :
    const fnRefRe = /\[\^([^\]]+)\](?!:)/g;
    while ((m = fnRefRe.exec(text)) !== null) {
      addTarget(`[^${m[1]}]`);
      if (/^\d+$/.test(m[1])) {
        addTarget(`Footnote ${m[1]}`);
      }
    }

    // 2c. Structural references: Table 4, Lemma 2.1, Section 8.3, § 8.3, Fig. 2, Footnote 14
    const refStructRe =
      /\b(Table|Figure|Fig\.|Theorem|Lemma|Corollary|Proposition|Definition|Section|Sec\.|Article|Art\.|Appendix|Exhibit|Clause|Footnote)\s+([A-Z0-9]+(?:\.[A-Z0-9]+)*)\b/gi;
    while ((m = refStructRe.exec(text)) !== null) {
      addTarget(`${m[1]} ${m[2]}`);
    }

    const sectionSymbolRe = /§\s*([A-Z0-9]+(?:\.[A-Z0-9]+)*)\b/g;
    while ((m = sectionSymbolRe.exec(text)) !== null) {
      addTarget(`Section ${m[1]}`);
    }

    // 2d. Defined term usages
    const lowerText = text.toLowerCase();
    for (const [normTerm, targetChunkId] of definedTermList) {
      if (targetChunkId === chunk.chunkId || normTerm.length < 3) continue;
      if (!lowerText.includes(normTerm)) continue;
      const escaped = normTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`\\b${escaped}\\b`, "i").test(text)) {
        targets.add(targetChunkId);
      }
    }

    if (targets.size > 0) {
      edges[chunk.chunkId] = Array.from(targets);
    }
  }

  return { definitions, edges };
}

export function chunkDocumentHierarchically(
  doc: NormalizedDocument,
  options?: ChunkDocumentOptions,
): { chunks: HierarchicalChunk[]; crossRefGraph: CrossRefGraph } {
  const opts: Required<ChunkDocumentOptions> = {
    ...DEFAULT_OPTIONS,
    ...options,
  };

  const rawBlocks = parseMarkdownToBlocks(doc, opts);

  // Group blocks into Parent Sections targeting ~1,500–3,000 tokens
  const parentGroups: RawBlock[][] = [];
  let currentGroup: RawBlock[] = [];
  let currentTokens = 0;

  for (const blk of rawBlocks) {
    const blkTokens = estimateTokens(blk.text);
    const sameTopSection =
      currentGroup.length === 0 ||
      currentGroup[currentGroup.length - 1].topSectionKey === blk.topSectionKey;

    if (
      currentGroup.length > 0 &&
      ((!sameTopSection && currentTokens >= opts.parentMinTokens) ||
        currentTokens + blkTokens > opts.parentMaxTokens)
    ) {
      parentGroups.push(currentGroup);
      currentGroup = [blk];
      currentTokens = blkTokens;
    } else {
      currentGroup.push(blk);
      currentTokens += blkTokens;
    }
  }
  if (currentGroup.length > 0) {
    parentGroups.push(currentGroup);
  }

  const parentChunks: HierarchicalChunk[] = [];
  const childChunks: HierarchicalChunk[] = [];
  const childCounter = { value: 0 };

  for (let pIdx = 0; pIdx < parentGroups.length; pIdx++) {
    const group = parentGroups[pIdx];
    const parentId = `p_${pIdx}`;
    const children = createChildChunksForGroup(
      group,
      parentId,
      doc.docId,
      opts,
      childCounter,
    );
    childChunks.push(...children);

    const parentText = group.map((b) => b.text).join("\n\n");
    const mdStartLine = group[0].mdStartLine;
    const mdEndLine = Math.max(mdStartLine, group[group.length - 1].mdEndLine);
    let pageRange: [number, number] | undefined;
    let slideRange: [number, number] | undefined;
    for (const b of group) {
      pageRange = mergeRanges(pageRange, b.pageRange);
      slideRange = mergeRanges(slideRange, b.slideRange);
    }

    const sectionPaths = Array.from(new Set(group.map((b) => b.sectionPath).filter(Boolean)));
    const sectionPath = sectionPaths[0] ?? doc.title ?? "Document";

    parentChunks.push({
      chunkId: parentId,
      isParent: true,
      docId: doc.docId,
      sectionPath,
      mdStartLine,
      mdEndLine,
      ...(pageRange ? { pageRange } : {}),
      ...(slideRange ? { slideRange } : {}),
      blockType: pickDominantBlockType(group),
      text: parentText,
      tokenEstimate: estimateTokens(parentText),
      labels: Array.from(new Set(children.flatMap((c) => c.labels))),
      definedTerms: Array.from(new Set(children.flatMap((c) => c.definedTerms))),
      citations: Array.from(new Set(children.flatMap((c) => c.citations))),
    });
  }

  const crossRefGraph = buildCrossRefGraph(childChunks);
  const chunks = [...parentChunks, ...childChunks];

  return { chunks, crossRefGraph };
}
