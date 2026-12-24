import type {
  DocumentLocation,
  NormalizedBoundingBox,
  NormalizedDocument,
  PageText,
  SlideText,
  TextQuoteSelector,
} from "../schemas/index.js";
import {
  canonicalAlnum,
  dehyphenateText,
  normalizeWhitespace,
} from "./utils.js";

export interface AnchorQuery {
  pageHint?: number;
  slideHint?: number;
  exact: string;
  prefix?: string;
  suffix?: string;
}

export interface AnchorResult {
  anchorStatus: "EXACT" | "FUZZY" | "UNANCHORED";
  location?: DocumentLocation;
  mdStartLine?: number;
  mdEndLine?: number;
  score?: number;
}

function buildTrigrams(s: string): Set<string> {
  const padded = `  ${s} `;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
}

function trigramJaccard(a: string, b: string): number {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const ta = buildTrigrams(a);
  const tb = buildTrigrams(b);
  let inter = 0;
  for (const g of ta) {
    if (tb.has(g)) inter++;
  }
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function levenshteinSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0 || lenB === 0) return 0;
  if (Math.abs(lenA - lenB) / Math.max(lenA, lenB) > 0.5) {
    return 0;
  }

  let prev = new Uint16Array(lenB + 1);
  let curr = new Uint16Array(lenB + 1);
  for (let j = 0; j <= lenB; j++) prev[j] = j;

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j++) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  const dist = prev[lenB];
  return 1 - dist / Math.max(lenA, lenB);
}

function combinedFuzzyScore(queryNorm: string, candidateNorm: string): number {
  const qLower = queryNorm.toLowerCase();
  const cLower = candidateNorm.toLowerCase();
  if (qLower === cLower) return 1;
  const tri = trigramJaccard(qLower, cLower);
  if (tri < 0.35 && Math.min(qLower.length, cLower.length) >= 10) {
    return tri;
  }
  const lev = levenshteinSimilarity(qLower, cLower);
  return Math.max(lev, 0.35 * tri + 0.65 * lev);
}

function mergeBaselineBoxes(boxes: NormalizedBoundingBox[]): NormalizedBoundingBox[] {
  if (boxes.length === 0) return [];
  const sorted = [...boxes].sort((a, b) =>
    Math.abs(a.top - b.top) <= 0.004 ? a.left - b.left : a.top - b.top,
  );
  const merged: NormalizedBoundingBox[] = [{ ...sorted[0] }];

  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    const sameBaseline =
      Math.abs(prev.top - curr.top) <= 0.004 &&
      Math.abs(prev.bottom - curr.bottom) <= 0.008;

    if (sameBaseline) {
      merged[merged.length - 1] = {
        left: Math.min(prev.left, curr.left),
        top: Math.min(prev.top, curr.top),
        right: Math.max(prev.right, curr.right),
        bottom: Math.max(prev.bottom, curr.bottom),
      };
    } else {
      merged.push({ ...curr });
    }
  }

  return merged.slice(0, 50);
}

function pickBestOccurrence(
  haystack: string,
  needle: string,
  prefix?: string,
  suffix?: string,
): number {
  const firstIdx = haystack.indexOf(needle);
  if (firstIdx < 0) return -1;
  if (!prefix && !suffix) return firstIdx;

  const normPrefix = prefix ? normalizeWhitespace(prefix).toLowerCase() : "";
  const normSuffix = suffix ? normalizeWhitespace(suffix).toLowerCase() : "";

  let bestIdx = firstIdx;
  let bestScore = -1;
  let searchFrom = 0;

  while (searchFrom <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, searchFrom);
    if (idx < 0) break;

    let score = 0;
    if (normPrefix) {
      const before = haystack
        .slice(Math.max(0, idx - normPrefix.length - 24), idx)
        .toLowerCase();
      if (before.endsWith(normPrefix) || before.includes(normPrefix)) score += 2;
      else score += trigramJaccard(normPrefix, before.slice(-normPrefix.length));
    }
    if (normSuffix) {
      const after = haystack
        .slice(idx + needle.length, idx + needle.length + normSuffix.length + 24)
        .toLowerCase();
      if (after.startsWith(normSuffix) || after.includes(normSuffix)) score += 2;
      else score += trigramJaccard(normSuffix, after.slice(0, normSuffix.length));
    }

    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
    searchFrom = idx + 1;
  }

  return bestIdx;
}

function orderCandidateIndices<T extends { pageNumber?: number; slideNumber?: number }>(
  items: T[],
  hint: number | undefined,
  getNum: (x: T) => number,
): T[] {
  if (!hint) return items;
  const preferredNums = new Set([hint, hint - 1, hint + 1].filter((n) => n >= 1));
  const preferred = items.filter((it) => preferredNums.has(getNum(it)));
  preferred.sort((a, b) => {
    const da = Math.abs(getNum(a) - hint);
    const db = Math.abs(getNum(b) - hint);
    return da - db;
  });
  const rest = items.filter((it) => !preferredNums.has(getNum(it)));
  return [...preferred, ...rest];
}

function findMarkdownLinesForQuote(
  doc: NormalizedDocument,
  query: string,
  pageOrSlideHint?: { kind: "pdf" | "slide"; num: number },
): { mdStartLine?: number; mdEndLine?: number } {
  if (pageOrSlideHint) {
    const span = doc.sourceSpanMap.find(
      (s) =>
        (pageOrSlideHint.kind === "pdf" &&
          s.location.kind === "pdf" &&
          s.location.pageNumber === pageOrSlideHint.num) ||
        (pageOrSlideHint.kind === "slide" &&
          s.location.kind === "slide" &&
          s.location.slideNumber === pageOrSlideHint.num),
    );
    if (span) {
      return { mdStartLine: span.mdStartLine, mdEndLine: span.mdEndLine };
    }
  }

  const lines = doc.markdownIR.split(/\r?\n/);
  const normQuery = normalizeWhitespace(dehyphenateText(query)).toLowerCase();
  const canonQuery = canonicalAlnum(dehyphenateText(query));
  for (let i = 0; i < lines.length; i++) {
    const normLine = normalizeWhitespace(lines[i]).toLowerCase();
    if (normQuery && normLine.includes(normQuery)) {
      return { mdStartLine: i + 1, mdEndLine: i + 1 };
    }
    if (canonQuery.length >= 8 && canonicalAlnum(lines[i]).includes(canonQuery)) {
      return { mdStartLine: i + 1, mdEndLine: i + 1 };
    }
  }
  return {};
}

function anchorToPdfPages(
  doc: NormalizedDocument,
  pages: PageText[],
  query: AnchorQuery,
): AnchorResult {
  const orderedPages = orderCandidateIndices(
    pages,
    query.pageHint,
    (p) => p.pageNumber,
  );
  const normQuery = normalizeWhitespace(dehyphenateText(query.exact));
  const canonQuery = canonicalAlnum(dehyphenateText(query.exact));
  if (!normQuery && !canonQuery) return { anchorStatus: "UNANCHORED" };

  // Tier 1: Exact normalized-whitespace match
  for (const page of orderedPages) {
    if (page.items.length === 0) continue;
    const itemSpans: Array<{ start: number; end: number; idx: number }> = [];
    let pageNorm = "";
    for (let idx = 0; idx < page.items.length; idx++) {
      const part = normalizeWhitespace(page.items[idx].str);
      if (!part) continue;
      if (pageNorm.length > 0) pageNorm += " ";
      const start = pageNorm.length;
      pageNorm += part;
      itemSpans.push({ start, end: pageNorm.length, idx });
    }

    const matchIdx = pickBestOccurrence(
      pageNorm.toLowerCase(),
      normQuery.toLowerCase(),
      query.prefix,
      query.suffix,
    );
    if (matchIdx >= 0) {
      const matchEnd = matchIdx + normQuery.length;
      const matchedBoxes = itemSpans
        .filter((sp) => sp.end > matchIdx && sp.start < matchEnd)
        .map((sp) => page.items[sp.idx].bbox);
      const boundingBoxes = mergeBaselineBoxes(matchedBoxes);
      const mdLines = findMarkdownLinesForQuote(doc, query.exact, {
        kind: "pdf",
        num: page.pageNumber,
      });
      return {
        anchorStatus: "EXACT",
        score: 1,
        ...mdLines,
        location: {
          kind: "pdf",
          pageNumber: page.pageNumber,
          quoteSelector: buildQuoteSelector(query),
          boundingBoxes,
        },
      };
    }
  }

  // Tier 2: De-hyphenated canonical alphanumeric match
  if (canonQuery.length > 0) {
    for (const page of orderedPages) {
      if (page.items.length === 0) continue;
      let canonPage = "";
      const charToItem: number[] = [];
      for (let idx = 0; idx < page.items.length; idx++) {
        const cPart = canonicalAlnum(page.items[idx].str);
        for (let k = 0; k < cPart.length; k++) {
          canonPage += cPart[k];
          charToItem.push(idx);
        }
      }

      const matchIdx = pickBestOccurrence(
        canonPage,
        canonQuery,
        query.prefix ? canonicalAlnum(query.prefix) : undefined,
        query.suffix ? canonicalAlnum(query.suffix) : undefined,
      );
      if (matchIdx >= 0) {
        const matchEnd = matchIdx + canonQuery.length;
        const hitIndices = new Set<number>();
        for (let c = matchIdx; c < matchEnd && c < charToItem.length; c++) {
          hitIndices.add(charToItem[c]);
        }
        const boundingBoxes = mergeBaselineBoxes(
          Array.from(hitIndices).map((idx) => page.items[idx].bbox),
        );
        const mdLines = findMarkdownLinesForQuote(doc, query.exact, {
          kind: "pdf",
          num: page.pageNumber,
        });
        return {
          anchorStatus: "EXACT",
          score: 0.99,
          ...mdLines,
          location: {
            kind: "pdf",
            pageNumber: page.pageNumber,
            quoteSelector: buildQuoteSelector(query),
            boundingBoxes,
          },
        };
      }
    }
  }

  // Tier 3: Bounded trigram / Levenshtein sliding window (score >= 0.80)
  const queryWords = normQuery.split(/\s+/).filter(Boolean);
  let bestHit: {
    pageNumber: number;
    score: number;
    boxes: NormalizedBoundingBox[];
  } | null = null;

  for (const page of orderedPages) {
    if (page.items.length === 0) continue;
    const pageTokens: Array<{ word: string; itemIdx: number }> = [];
    for (let idx = 0; idx < page.items.length; idx++) {
      const words = normalizeWhitespace(page.items[idx].str).split(/\s+/).filter(Boolean);
      for (const w of words) {
        pageTokens.push({ word: w, itemIdx: idx });
      }
    }
    if (pageTokens.length === 0) continue;

    const minWin = Math.max(1, queryWords.length - 3);
    const maxWin = Math.min(pageTokens.length, queryWords.length + 3);

    for (let start = 0; start < pageTokens.length; start++) {
      for (let win = minWin; win <= maxWin && start + win <= pageTokens.length; win++) {
        const candidateStr = pageTokens
          .slice(start, start + win)
          .map((t) => t.word)
          .join(" ")
          .replace(/([a-zA-Z])- ([a-zA-Z])/g, "$1$2");

        const score = combinedFuzzyScore(normQuery, candidateStr);
        if (score >= 0.80 && (!bestHit || score > bestHit.score)) {
          const hitIndices = new Set<number>();
          for (let k = start; k < start + win; k++) {
            hitIndices.add(pageTokens[k].itemIdx);
          }
          bestHit = {
            pageNumber: page.pageNumber,
            score,
            boxes: mergeBaselineBoxes(
              Array.from(hitIndices).map((idx) => page.items[idx].bbox),
            ),
          };
          if (score >= 0.96) break;
        }
      }
      if (bestHit && bestHit.score >= 0.96) break;
    }
    if (bestHit && bestHit.score >= 0.96) break;
  }

  if (bestHit) {
    const mdLines = findMarkdownLinesForQuote(doc, query.exact, {
      kind: "pdf",
      num: bestHit.pageNumber,
    });
    return {
      anchorStatus: "FUZZY",
      score: Number(bestHit.score.toFixed(4)),
      ...mdLines,
      location: {
        kind: "pdf",
        pageNumber: bestHit.pageNumber,
        quoteSelector: buildQuoteSelector(query),
        boundingBoxes: bestHit.boxes,
      },
    };
  }

  return { anchorStatus: "UNANCHORED" };
}

function anchorToSlides(
  doc: NormalizedDocument,
  slides: SlideText[],
  query: AnchorQuery,
): AnchorResult {
  const orderedSlides = orderCandidateIndices(
    slides,
    query.slideHint,
    (s) => s.slideNumber,
  );
  const normQuery = normalizeWhitespace(dehyphenateText(query.exact));
  const canonQuery = canonicalAlnum(dehyphenateText(query.exact));
  if (!normQuery && !canonQuery) return { anchorStatus: "UNANCHORED" };

  const slideCombinedText = (s: SlideText) =>
    [
      s.title,
      s.text,
      s.speakerNotes,
      ...s.tables.flatMap((t) => [t.headers.join(" "), ...t.rows.map((r) => r.join(" "))]),
    ]
      .filter(Boolean)
      .join(" ");

  // Tier 1: Exact normalized whitespace
  for (const slide of orderedSlides) {
    const normSlide = normalizeWhitespace(slideCombinedText(slide));
    if (normSlide.toLowerCase().includes(normQuery.toLowerCase())) {
      const mdLines = findMarkdownLinesForQuote(doc, query.exact, {
        kind: "slide",
        num: slide.slideNumber,
      });
      return {
        anchorStatus: "EXACT",
        score: 1,
        ...mdLines,
        location: {
          kind: "slide",
          slideNumber: slide.slideNumber,
          elementIndex: 0,
          quoteSelector: buildQuoteSelector(query),
        },
      };
    }
  }

  // Tier 2: De-hyphenated canonical alphanumeric
  if (canonQuery.length > 0) {
    for (const slide of orderedSlides) {
      const canonSlide = canonicalAlnum(slideCombinedText(slide));
      if (canonSlide.includes(canonQuery)) {
        const mdLines = findMarkdownLinesForQuote(doc, query.exact, {
          kind: "slide",
          num: slide.slideNumber,
        });
        return {
          anchorStatus: "EXACT",
          score: 0.99,
          ...mdLines,
          location: {
            kind: "slide",
            slideNumber: slide.slideNumber,
            elementIndex: 0,
            quoteSelector: buildQuoteSelector(query),
          },
        };
      }
    }
  }

  // Tier 3: Fuzzy sliding window
  const queryWords = normQuery.split(/\s+/).filter(Boolean);
  let best: { slideNumber: number; score: number } | null = null;

  for (const slide of orderedSlides) {
    const words = normalizeWhitespace(slideCombinedText(slide))
      .split(/\s+/)
      .filter(Boolean);
    const minWin = Math.max(1, queryWords.length - 3);
    const maxWin = Math.min(words.length, queryWords.length + 3);
    for (let start = 0; start < words.length; start++) {
      for (let win = minWin; win <= maxWin && start + win <= words.length; win++) {
        const cand = words.slice(start, start + win).join(" ");
        const score = combinedFuzzyScore(normQuery, cand);
        if (score >= 0.80 && (!best || score > best.score)) {
          best = { slideNumber: slide.slideNumber, score };
        }
      }
    }
  }

  if (best) {
    const mdLines = findMarkdownLinesForQuote(doc, query.exact, {
      kind: "slide",
      num: best.slideNumber,
    });
    return {
      anchorStatus: "FUZZY",
      score: Number(best.score.toFixed(4)),
      ...mdLines,
      location: {
        kind: "slide",
        slideNumber: best.slideNumber,
        elementIndex: 0,
        quoteSelector: buildQuoteSelector(query),
      },
    };
  }

  return { anchorStatus: "UNANCHORED" };
}

function anchorToMarkdownLines(
  doc: NormalizedDocument,
  query: AnchorQuery,
): AnchorResult {
  const lines = doc.markdownIR.split(/\r?\n/);
  const normQuery = normalizeWhitespace(dehyphenateText(query.exact));
  const canonQuery = canonicalAlnum(dehyphenateText(query.exact));
  if (!normQuery && !canonQuery) return { anchorStatus: "UNANCHORED" };

  // Build line-indexed normalized text
  const lineSpans: Array<{ start: number; end: number; lineNum: number }> = [];
  let normDoc = "";
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^<!--.*-->$/.test(trimmed) || trimmed === "---") continue;
    const part = normalizeWhitespace(trimmed);
    if (!part) continue;
    if (normDoc.length > 0) normDoc += " ";
    const start = normDoc.length;
    normDoc += part;
    lineSpans.push({ start, end: normDoc.length, lineNum: i + 1 });
  }

  const resolveSpanLocation = (
    mdStartLine: number,
    mdEndLine: number,
    status: "EXACT" | "FUZZY",
    score: number,
  ): AnchorResult => {
    const entry = doc.sourceSpanMap.find(
      (s) => s.mdStartLine <= mdEndLine && s.mdEndLine >= mdStartLine,
    );
    const preview = normalizeWhitespace(
      lines.slice(mdStartLine - 1, mdEndLine).join(" "),
    ).slice(0, 160);

    let location: DocumentLocation = {
      kind: "text",
      firstLine: mdStartLine,
      lastLine: mdEndLine,
      quotedLinePreview: preview || normQuery.slice(0, 160),
    };

    if (entry) {
      if (entry.location.kind === "text") {
        location = {
          kind: "text",
          firstLine: entry.location.firstLine,
          lastLine: entry.location.lastLine,
          quotedLinePreview: preview || entry.location.quotedLinePreview,
        };
      } else if (entry.location.kind === "pdf") {
        location = {
          ...entry.location,
          quoteSelector: buildQuoteSelector(query),
        };
      } else if (entry.location.kind === "slide") {
        location = {
          ...entry.location,
          quoteSelector: buildQuoteSelector(query),
        };
      }
    }

    return {
      anchorStatus: status,
      score: Number(score.toFixed(4)),
      mdStartLine,
      mdEndLine,
      location,
    };
  };

  // Tier 1: Exact normalized whitespace
  const matchIdx = pickBestOccurrence(
    normDoc.toLowerCase(),
    normQuery.toLowerCase(),
    query.prefix,
    query.suffix,
  );
  if (matchIdx >= 0) {
    const matchEnd = matchIdx + normQuery.length;
    const hitLines = lineSpans
      .filter((sp) => sp.end > matchIdx && sp.start < matchEnd)
      .map((sp) => sp.lineNum);
    const mdStartLine = hitLines[0] ?? 1;
    const mdEndLine = hitLines[hitLines.length - 1] ?? mdStartLine;
    return resolveSpanLocation(mdStartLine, mdEndLine, "EXACT", 1);
  }

  // Tier 2: De-hyphenated canonical alphanumeric match
  if (canonQuery.length > 0) {
    let canonDoc = "";
    const charToLine: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^<!--.*-->$/.test(trimmed) || trimmed === "---") continue;
      const cPart = canonicalAlnum(trimmed);
      for (let k = 0; k < cPart.length; k++) {
        canonDoc += cPart[k];
        charToLine.push(i + 1);
      }
    }

    const cIdx = pickBestOccurrence(
      canonDoc,
      canonQuery,
      query.prefix ? canonicalAlnum(query.prefix) : undefined,
      query.suffix ? canonicalAlnum(query.suffix) : undefined,
    );
    if (cIdx >= 0) {
      const cEnd = cIdx + canonQuery.length;
      const hitLines = new Set<number>();
      for (let k = cIdx; k < cEnd && k < charToLine.length; k++) {
        hitLines.add(charToLine[k]);
      }
      const arr = Array.from(hitLines).sort((a, b) => a - b);
      return resolveSpanLocation(arr[0] ?? 1, arr[arr.length - 1] ?? 1, "EXACT", 0.99);
    }
  }

  // Tier 3: Bounded trigram / Levenshtein sliding window (score >= 0.80)
  const docWords: Array<{ word: string; lineNum: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^<!--.*-->$/.test(trimmed) || trimmed === "---") continue;
    const words = normalizeWhitespace(trimmed).split(/\s+/).filter(Boolean);
    for (const w of words) {
      docWords.push({ word: w, lineNum: i + 1 });
    }
  }

  const queryWords = normQuery.split(/\s+/).filter(Boolean);
  const minWin = Math.max(1, queryWords.length - 3);
  const maxWin = Math.min(docWords.length, queryWords.length + 3);
  let best: { startLine: number; endLine: number; score: number } | null = null;

  for (let start = 0; start < docWords.length; start++) {
    for (let win = minWin; win <= maxWin && start + win <= docWords.length; win++) {
      const cand = docWords
        .slice(start, start + win)
        .map((t) => t.word)
        .join(" ");
      const score = combinedFuzzyScore(normQuery, cand);
      if (score >= 0.80 && (!best || score > best.score)) {
        best = {
          startLine: docWords[start].lineNum,
          endLine: docWords[start + win - 1].lineNum,
          score,
        };
        if (score >= 0.96) break;
      }
    }
    if (best && best.score >= 0.96) break;
  }

  if (best) {
    return resolveSpanLocation(best.startLine, best.endLine, "FUZZY", best.score);
  }

  return { anchorStatus: "UNANCHORED" };
}

function buildQuoteSelector(query: AnchorQuery): TextQuoteSelector {
  return {
    exact: query.exact,
    ...(query.prefix ? { prefix: query.prefix } : {}),
    ...(query.suffix ? { suffix: query.suffix } : {}),
  };
}

/**
 * Anchors a quote selector to a NormalizedDocument across PDF bounding boxes,
 * PPTX slides, or Markdown/LaTeX/DOCX/HTML source spans.
 */
export function anchorQuoteToDocument(
  doc: NormalizedDocument,
  query: AnchorQuery,
): AnchorResult {
  if (!query.exact || !query.exact.trim()) {
    return { anchorStatus: "UNANCHORED" };
  }

  if (doc.pageTexts && doc.pageTexts.length > 0) {
    const pdfRes = anchorToPdfPages(doc, doc.pageTexts, query);
    if (pdfRes.anchorStatus !== "UNANCHORED") {
      return pdfRes;
    }
  }

  if (doc.slideTexts && doc.slideTexts.length > 0) {
    const slideRes = anchorToSlides(doc, doc.slideTexts, query);
    if (slideRes.anchorStatus !== "UNANCHORED") {
      return slideRes;
    }
  }

  return anchorToMarkdownLines(doc, query);
}
