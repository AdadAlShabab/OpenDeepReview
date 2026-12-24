import type {
  NormalizedBoundingBox,
  NormalizedDocument,
  PageText,
  PageTextItem,
  ParsedTable,
} from "../schemas/index.js";
import { buildMarkdownIR, type MarkdownIRBlockInput } from "./markdown-ir.js";
import {
  clamp01,
  createId,
  dehyphenateText,
  estimateTokens,
  extractDefinedTerms,
  extractGfmTables,
  extractLabels,
  extractReferencesFromMarkdown,
  extractSectionsFromMarkdown,
  formatGfmTable,
  normalizeWhitespace,
  sha256Hex,
  stripFileExtension,
  toUint8Array,
} from "./utils.js";

export interface PdfTextItemInput {
  str: string;
  width?: number;
  height?: number;
  transform: readonly number[];
  hasEOL?: boolean;
}

export interface PdfPositionedItem {
  str: string;
  bbox: NormalizedBoundingBox;
  fontSize?: number;
  pageNumber?: number;
}

export interface PdfReadingLine {
  text: string;
  items: PdfPositionedItem[];
  top: number;
  bottom: number;
  left: number;
  right: number;
  fontSize: number;
  column: "full" | "left" | "right";
}

export interface TwoColumnSortResult {
  orderedItems: PdfPositionedItem[];
  lines: PdfReadingLine[];
  isTwoColumn: boolean;
  gutterX?: number;
}

export interface PdfParseOptions {
  fileName?: string;
  title?: string;
  docId?: string;
  workerSrc?: string;
  configureWorker?: (globalWorkerOptions: { workerSrc: string }) => void;
  rasterizePage?: (pageNumber: number, page: unknown) => Promise<unknown>;
  baselineTolerance?: number;
}

/**
 * Converts a PDF text item with affine transform [a, b, c, d, tx, ty]
 * and page viewBox [x0, y0, width, height] from PDF bottom-left coordinates
 * into top-left NormalizedBoundingBox in [0, 1].
 */
export function pdfItemToNormalizedBbox(
  item: PdfTextItemInput,
  viewBox: readonly [number, number, number, number],
): NormalizedBoundingBox {
  const [x0, y0, pageWidth, pageHeight] = viewBox;
  if (pageWidth <= 0 || pageHeight <= 0) {
    return { left: 0, top: 0, right: 0, bottom: 0 };
  }

  const t = item.transform;
  const a = t[0] ?? 1;
  const b = t[1] ?? 0;
  const c = t[2] ?? 0;
  const d = t[3] ?? 1;
  const tx = t[4] ?? 0;
  const ty = t[5] ?? 0;

  const lenA = Math.hypot(a, b);
  const ux = lenA > 1e-6 ? a / lenA : 1;
  const uy = lenA > 1e-6 ? b / lenA : 0;

  const lenC = Math.hypot(c, d);
  const vx = lenC > 1e-6 ? c / lenC : -uy;
  const vy = lenC > 1e-6 ? d / lenC : ux;

  const w =
    typeof item.width === "number" && Number.isFinite(item.width) && item.width >= 0
      ? item.width
      : Math.max(lenA, 6) * Math.max(1, item.str.length) * 0.5;
  const h =
    typeof item.height === "number" && Number.isFinite(item.height) && item.height > 0
      ? item.height
      : lenC > 1e-6
        ? lenC
        : lenA > 1e-6
          ? lenA
          : 10;

  const corners = [
    { x: tx, y: ty },
    { x: tx + ux * w, y: ty + uy * w },
    { x: tx + vx * h, y: ty + vy * h },
    { x: tx + ux * w + vx * h, y: ty + uy * w + vy * h },
  ];

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of corners) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }

  const left = clamp01((minX - x0) / pageWidth);
  const right = clamp01((maxX - x0) / pageWidth);
  const top = clamp01(1 - (maxY - y0) / pageHeight);
  const bottom = clamp01(1 - (minY - y0) / pageHeight);

  return {
    left: Math.min(left, right),
    top: Math.min(top, bottom),
    right: Math.max(left, right),
    bottom: Math.max(top, bottom),
  };
}

function joinLineItems(items: PdfPositionedItem[]): string {
  const sorted = [...items].sort((a, b) => a.bbox.left - b.bbox.left);
  let text = "";
  let prevRight = 0;
  for (const item of sorted) {
    const piece = item.str;
    if (!piece) continue;
    if (!text) {
      text = piece;
      prevRight = item.bbox.right;
      continue;
    }
    const gap = item.bbox.left - prevRight;
    const needsSpace =
      gap > 0.003 &&
      !/\s$/.test(text) &&
      !/^\s/.test(piece) &&
      !/^[,.;:!?)\]]/.test(piece) &&
      !/[(\[]$/.test(text);
    text += (needsSpace ? " " : "") + piece;
    prevRight = Math.max(prevRight, item.bbox.right);
  }
  return text.replace(/[ \t]+/g, " ").trim();
}

function buildLineObject(
  items: PdfPositionedItem[],
  column: "full" | "left" | "right",
): PdfReadingLine {
  const sorted = [...items].sort((a, b) => a.bbox.left - b.bbox.left);
  let top = Infinity;
  let bottom = -Infinity;
  let left = Infinity;
  let right = -Infinity;
  const fontSizes: number[] = [];

  for (const item of sorted) {
    if (item.bbox.top < top) top = item.bbox.top;
    if (item.bbox.bottom > bottom) bottom = item.bbox.bottom;
    if (item.bbox.left < left) left = item.bbox.left;
    if (item.bbox.right > right) right = item.bbox.right;
    if (typeof item.fontSize === "number" && item.fontSize > 0) {
      fontSizes.push(item.fontSize);
    }
  }

  const avgFont =
    fontSizes.length > 0
      ? fontSizes.reduce((s, v) => s + v, 0) / fontSizes.length
      : 10;

  return {
    text: joinLineItems(sorted),
    items: sorted,
    top,
    bottom,
    left,
    right,
    fontSize: avgFont,
    column,
  };
}

function detectVerticalGutter(
  items: PdfPositionedItem[],
): { isTwoColumn: boolean; gutterX?: number } {
  const narrowItems = items.filter((it) => {
    const width = it.bbox.right - it.bbox.left;
    return it.str.trim().length > 0 && width > 0 && width < 0.48;
  });
  if (narrowItems.length < 4) {
    return { isTwoColumn: false };
  }

  // X-projection histogram over [0.38, 0.62] with 24 bins (step = 0.01)
  const binStart = 0.38;
  const binEnd = 0.62;
  const numBins = 24;
  const binWidth = (binEnd - binStart) / numBins;
  const bins = new Array<number>(numBins).fill(0);

  for (const item of narrowItems) {
    for (let b = 0; b < numBins; b++) {
      const bx0 = binStart + b * binWidth;
      const bx1 = bx0 + binWidth;
      if (item.bbox.right > bx0 && item.bbox.left < bx1) {
        bins[b] += 1;
      }
    }
  }

  // Find widest contiguous minimal-density valley (preferring closest to 0.50 on ties)
  const minVal = Math.min(...bins);
  let bestBin = -1;
  let bestScore = Infinity;

  for (let b = 0; b < numBins; b++) {
    if (bins[b] === minVal) {
      const center = binStart + (b + 0.5) * binWidth;
      const distFromMid = Math.abs(center - 0.5);
      if (distFromMid < bestScore) {
        bestScore = distFromMid;
        bestBin = b;
      }
    }
  }

  if (bestBin < 0) return { isTwoColumn: false };
  // Expand contiguous minimal valley to find exact center
  let leftBin = bestBin;
  let rightBin = bestBin;
  while (leftBin > 0 && bins[leftBin - 1] === minVal) leftBin--;
  while (rightBin < numBins - 1 && bins[rightBin + 1] === minVal) rightBin++;

  const gutterX = binStart + ((leftBin + rightBin + 1) / 2) * binWidth;

  let leftCount = 0;
  let rightCount = 0;
  let crossingCount = 0;
  for (const item of narrowItems) {
    const cx = (item.bbox.left + item.bbox.right) / 2;
    if (item.bbox.right <= gutterX + 0.005) {
      leftCount++;
    } else if (item.bbox.left >= gutterX - 0.005) {
      rightCount++;
    } else {
      crossingCount++;
    }
    void cx;
  }

  const isTwoColumn =
    leftCount >= 2 &&
    rightCount >= 2 &&
    minVal <= 1 &&
    crossingCount <= Math.floor(narrowItems.length * 0.15);

  return isTwoColumn ? { isTwoColumn: true, gutterX } : { isTwoColumn: false };
}

/**
 * Sorts positioned PDF text items into human reading order:
 * - Groups items by baseline Y tolerance
 * - Detects 2-column vertical gutter via X-projection histogram over [0.38, 0.62]
 * - Keeps full-width spans (headers, abstracts, wide tables, captions) in vertical order
 * - Reads Left Column top-to-bottom before Right Column top-to-bottom inside each 2-col band
 */
export function sortTwoColumnReadingOrder(
  items: PdfPositionedItem[],
  options?: { baselineTolerance?: number },
): TwoColumnSortResult {
  const nonEmpty = items.filter((it) => it.str.length > 0 && it.str.trim().length > 0);
  if (nonEmpty.length === 0) {
    return { orderedItems: [], lines: [], isTwoColumn: false };
  }

  const baselineTolerance = options?.baselineTolerance ?? 0.008;
  const sortedByY = [...nonEmpty].sort((a, b) => a.bbox.top - b.bbox.top);

  // Group into horizontal Y-bands by baseline top proximity
  const yBands: PdfPositionedItem[][] = [];
  for (const item of sortedByY) {
    const lastBand = yBands[yBands.length - 1];
    if (!lastBand) {
      yBands.push([item]);
      continue;
    }
    const bandTop =
      lastBand.reduce((s, it) => s + it.bbox.top, 0) / lastBand.length;
    if (Math.abs(item.bbox.top - bandTop) <= baselineTolerance) {
      lastBand.push(item);
    } else {
      yBands.push([item]);
    }
  }

  const { isTwoColumn, gutterX } = detectVerticalGutter(nonEmpty);
  if (!isTwoColumn || gutterX === undefined) {
    const lines = yBands
      .map((band) => buildLineObject(band, "full"))
      .filter((l) => l.text.length > 0);
    return {
      orderedItems: lines.flatMap((l) => l.items),
      lines,
      isTwoColumn: false,
    };
  }

  // Classify each Y-band into full-width OR split left / right lines
  type BandRow =
    | { kind: "full"; line: PdfReadingLine }
    | { kind: "cols"; left?: PdfReadingLine; right?: PdfReadingLine };

  const bandRows: BandRow[] = [];

  for (const band of yBands) {
    const sortedBand = [...band].sort((a, b) => a.bbox.left - b.bbox.left);
    const hasCrossingItem = sortedBand.some(
      (it) => it.bbox.left < gutterX - 0.005 && it.bbox.right > gutterX + 0.005,
    );

    const leftItems = sortedBand.filter(
      (it) => (it.bbox.left + it.bbox.right) / 2 < gutterX,
    );
    const rightItems = sortedBand.filter(
      (it) => (it.bbox.left + it.bbox.right) / 2 >= gutterX,
    );

    const bridgesGutter = sortedBand.some((it) => {
      const cx = (it.bbox.left + it.bbox.right) / 2;
      const spansGutter =
        it.bbox.left < gutterX - 0.005 && it.bbox.right > gutterX + 0.005;
      const inGutterCenter =
        (it.bbox.left <= gutterX && it.bbox.right >= gutterX) ||
        Math.abs(cx - gutterX) <= 0.005;
      return spansGutter || inGutterCenter;
    });

    const totalWidth =
      Math.max(...sortedBand.map((it) => it.bbox.right)) -
      Math.min(...sortedBand.map((it) => it.bbox.left));
    const singleCenteredWide =
      sortedBand.length === 1 && totalWidth >= 0.42;

    // Detect wide multi-column table rows (>= 3 horizontally separated clusters spanning across gutter)
    let clusterCount = 1;
    let prevClusterRight = sortedBand[0].bbox.right;
    for (let k = 1; k < sortedBand.length; k++) {
      if (sortedBand[k].bbox.left - prevClusterRight >= 0.024) {
        clusterCount++;
      }
      prevClusterRight = Math.max(prevClusterRight, sortedBand[k].bbox.right);
    }
    const isWideTableRow =
      clusterCount >= 3 && leftItems.length > 0 && rightItems.length > 0;

    if (hasCrossingItem || bridgesGutter || singleCenteredWide || isWideTableRow) {
      const line = buildLineObject(sortedBand, "full");
      if (line.text) bandRows.push({ kind: "full", line });
    } else {
      const left =
        leftItems.length > 0 ? buildLineObject(leftItems, "left") : undefined;
      const right =
        rightItems.length > 0 ? buildLineObject(rightItems, "right") : undefined;
      if (left?.text || right?.text) {
        bandRows.push({
          kind: "cols",
          left: left?.text ? left : undefined,
          right: right?.text ? right : undefined,
        });
      }
    }
  }

  // Segment vertically by "full" bands: flush Left top-to-bottom, then Right top-to-bottom
  const orderedLines: PdfReadingLine[] = [];
  let pendingLeft: PdfReadingLine[] = [];
  let pendingRight: PdfReadingLine[] = [];

  const flushColumns = () => {
    orderedLines.push(...pendingLeft, ...pendingRight);
    pendingLeft = [];
    pendingRight = [];
  };

  for (const row of bandRows) {
    if (row.kind === "full") {
      flushColumns();
      orderedLines.push(row.line);
    } else {
      if (row.left) pendingLeft.push(row.left);
      if (row.right) pendingRight.push(row.right);
    }
  }
  flushColumns();

  return {
    orderedItems: orderedLines.flatMap((l) => l.items),
    lines: orderedLines,
    isTwoColumn: true,
    gutterX,
  };
}

interface LineCellCluster {
  text: string;
  left: number;
  right: number;
}

function clusterLineIntoCells(line: PdfReadingLine, minGap = 0.024): LineCellCluster[] {
  const sorted = [...line.items].sort((a, b) => a.bbox.left - b.bbox.left);
  if (sorted.length === 0) return [];
  const clusters: PdfPositionedItem[][] = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const prevCluster = clusters[clusters.length - 1];
    const prevRight = Math.max(...prevCluster.map((it) => it.bbox.right));
    if (sorted[i].bbox.left - prevRight >= minGap) {
      clusters.push([sorted[i]]);
    } else {
      prevCluster.push(sorted[i]);
    }
  }
  return clusters.map((c) => ({
    text: joinLineItems(c),
    left: Math.min(...c.map((it) => it.bbox.left)),
    right: Math.max(...c.map((it) => it.bbox.right)),
  }));
}

function linesToMarkdownWithTables(
  lines: PdfReadingLine[],
  pageNumber: number,
  bodyFontSize: number,
): { markdown: string; tables: ParsedTable[] } {
  const outBlocks: string[] = [];
  const tables: ParsedTable[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const cells = clusterLineIntoCells(line);

    // Try table clustering for >= 2 consecutive lines in same column with >= 2 cells
    if (cells.length >= 2) {
      const candidateRows: Array<{ line: PdfReadingLine; cells: LineCellCluster[] }> = [
        { line, cells },
      ];
      let j = i + 1;
      while (j < lines.length && lines[j].column === line.column) {
        const nextCells = clusterLineIntoCells(lines[j]);
        if (nextCells.length < 2) break;
        candidateRows.push({ line: lines[j], cells: nextCells });
        j++;
      }

      if (candidateRows.length >= 2) {
        // Cluster X-column centers across candidate rows
        const colCenters: number[] = [];
        for (const row of candidateRows) {
          for (const cell of row.cells) {
            const cx = (cell.left + cell.right) / 2;
            const existing = colCenters.find((c) => Math.abs(c - cx) <= 0.06);
            if (existing === undefined) {
              colCenters.push(cx);
            }
          }
        }
        colCenters.sort((a, b) => a - b);

        if (colCenters.length >= 2 && colCenters.length <= 12) {
          const grid = candidateRows.map((row) => {
            const rowCells = new Array<string>(colCenters.length).fill("");
            for (const cell of row.cells) {
              const cx = (cell.left + cell.right) / 2;
              let bestIdx = 0;
              let bestDist = Infinity;
              for (let c = 0; c < colCenters.length; c++) {
                const d = Math.abs(colCenters[c] - cx);
                if (d < bestDist) {
                  bestDist = d;
                  bestIdx = c;
                }
              }
              rowCells[bestIdx] = rowCells[bestIdx]
                ? `${rowCells[bestIdx]} ${cell.text}`
                : cell.text;
            }
            return rowCells;
          });

          const headers = grid[0];
          const rows = grid.slice(1);
          outBlocks.push(formatGfmTable(headers, rows));
          tables.push({
            tableId: `pdf_p${pageNumber}_t${tables.length + 1}`,
            mdStartLine: 1,
            mdEndLine: 1 + grid.length,
            headers,
            rows,
            location: {
              kind: "pdf",
              pageNumber,
              quoteSelector: { exact: headers.join(" ") },
              boundingBoxes: candidateRows
                .flatMap((r) => r.line.items.map((it) => it.bbox))
                .slice(0, 50),
            },
          });
          i = j;
          continue;
        }
      }
    }

    // Heading promotion based on font size or structural pattern
    const txt = line.text;
    const isKnownHeading =
      /^(?:Abstract|Introduction|Related Work|Methodology|Methods|Experiments|Results|Discussion|Conclusion|Conclusions|Acknowledgments|References|Bibliography|Appendix)\b/i.test(
        txt,
      ) && txt.length <= 60;
    const isNumberedHeading =
      /^(?:\d+(?:\.\d+)*\.?\s+[A-Z][^\n]{1,70})$/.test(txt) && !/[.!?]$/.test(txt);

    if (line.fontSize >= bodyFontSize * 1.35 && txt.length <= 120) {
      outBlocks.push(`# ${txt}`);
    } else if (
      (line.fontSize >= bodyFontSize * 1.15 || isKnownHeading || isNumberedHeading) &&
      txt.length <= 100
    ) {
      const dots = (txt.match(/^\d+(?:\.\d+)+/)?.[0].match(/\./g) ?? []).length;
      const level = Math.min(4, 2 + dots);
      outBlocks.push(`${"#".repeat(level)} ${txt}`);
    } else {
      outBlocks.push(txt);
    }
    i++;
  }

  return {
    markdown: dehyphenateText(outBlocks.join("\n")),
    tables,
  };
}

async function loadPdfjs(): Promise<typeof import("pdfjs-dist")> {
  const isNode =
    typeof process !== "undefined" && Boolean(process.versions?.node);
  if (isNode) {
    return (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as typeof import("pdfjs-dist");
  }
  return await import("pdfjs-dist");
}

export async function parsePdfDocument(
  input: Uint8Array | ArrayBuffer,
  options?: PdfParseOptions,
): Promise<NormalizedDocument> {
  const bytes = toUint8Array(input);
  const sha256 = await sha256Hex(bytes);
  const fileName = options?.fileName ?? "document.pdf";

  const pdfjs = await loadPdfjs();
  if (options?.configureWorker) {
    options.configureWorker(pdfjs.GlobalWorkerOptions);
  } else if (options?.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = options.workerSrc;
  }

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    verbosity: 0,
  });
  const pdfDoc = await loadingTask.promise;

  const pageTexts: PageText[] = [];
  const rawPageTexts: string[] = [];
  const allFontSizes: number[] = [];
  const pageExtracted: Array<{
    pageNumber: number;
    lines: PdfReadingLine[];
    items: PageTextItem[];
    text: string;
  }> = [];

  for (let p = 1; p <= pdfDoc.numPages; p++) {
    const page = await pdfDoc.getPage(p);
    if (options?.rasterizePage) {
      await options.rasterizePage(p, page);
    }
    const textContent = await page.getTextContent();
    const view = page.view ?? [0, 0, 612, 792];
    const viewBox: [number, number, number, number] = [
      view[0] ?? 0,
      view[1] ?? 0,
      (view[2] ?? 612) - (view[0] ?? 0),
      (view[3] ?? 792) - (view[1] ?? 0),
    ];

    const positioned: PdfPositionedItem[] = [];
    for (const rawItem of textContent.items) {
      if (!("str" in rawItem) || typeof rawItem.str !== "string") continue;
      if (!rawItem.str.trim()) continue;
      const t = rawItem.transform ?? [10, 0, 0, 10, 0, 0];
      const fontSize = Math.hypot(t[2] ?? 0, t[3] ?? 0) || Math.hypot(t[0] ?? 0, t[1] ?? 0) || 10;
      allFontSizes.push(fontSize);
      const bbox = pdfItemToNormalizedBbox(
        {
          str: rawItem.str,
          width: rawItem.width,
          height: rawItem.height,
          transform: t,
          hasEOL: rawItem.hasEOL,
        },
        viewBox,
      );
      positioned.push({
        str: rawItem.str,
        bbox,
        fontSize,
        pageNumber: p,
      });
    }

    const sorted = sortTwoColumnReadingOrder(positioned, {
      baselineTolerance: options?.baselineTolerance,
    });

    const pageItems: PageTextItem[] = sorted.orderedItems.map((it) => ({
      str: it.str,
      bbox: it.bbox,
    }));
    const pageTextStr = sorted.lines.map((l) => l.text).join("\n");

    pageTexts.push({
      pageNumber: p,
      text: pageTextStr,
      items: pageItems,
    });
    rawPageTexts.push(pageTextStr);
    pageExtracted.push({
      pageNumber: p,
      lines: sorted.lines,
      items: pageItems,
      text: pageTextStr,
    });
  }

  await pdfDoc.destroy();

  // Compute median body font size across document
  const sortedFonts = [...allFontSizes].sort((a, b) => a - b);
  const bodyFontSize =
    sortedFonts.length > 0 ? sortedFonts[Math.floor(sortedFonts.length / 2)] : 10;

  const blocks: MarkdownIRBlockInput[] = [];
  for (const page of pageExtracted) {
    const { markdown } = linesToMarkdownWithTables(
      page.lines,
      page.pageNumber,
      bodyFontSize,
    );
    const firstItemsBoxes = page.items.slice(0, 50).map((it) => it.bbox);
    blocks.push({
      content: markdown,
      marker: `<!-- page:${page.pageNumber} -->`,
      blockType: "prose",
      location: {
        kind: "pdf",
        pageNumber: page.pageNumber,
        quoteSelector: {
          exact: normalizeWhitespace(page.text.slice(0, 200)),
        },
        boundingBoxes: firstItemsBoxes,
      },
    });
  }

  // Infer title from largest heading or first non-empty line
  let inferredTitle = options?.title;
  if (!inferredTitle && pageExtracted[0]?.lines.length) {
    const topHeading = pageExtracted[0].lines.find(
      (l) => l.fontSize >= bodyFontSize * 1.25,
    );
    inferredTitle = topHeading?.text ?? pageExtracted[0].lines[0].text;
  }
  const title = inferredTitle?.trim() || stripFileExtension(fileName);

  const ir = buildMarkdownIR({
    title,
    format: "pdf",
    fileName,
    blocks,
    pageCount: Math.max(1, pageTexts.length),
  });

  const sections = extractSectionsFromMarkdown(ir.markdownIR);
  const tables = extractGfmTables(ir.markdownIR, ir.sourceSpanMap);
  const rawReferences = extractReferencesFromMarkdown(ir.markdownIR);
  const rawText = rawPageTexts.join("\n\n");

  return {
    docId: options?.docId ?? createId("doc"),
    versionNumber: 1,
    sha256,
    title,
    format: "pdf",
    fileName,
    byteSize: bytes.byteLength,
    pageCount: Math.max(1, pageTexts.length),
    lineCount: ir.markdownIR.split(/\r?\n/).length,
    estimatedTokens: estimateTokens(ir.markdownIR),
    rawText,
    markdownIR: ir.markdownIR,
    sourceSpanMap: ir.sourceSpanMap,
    sections,
    tables,
    rawReferences,
    bibtexEntries: [],
    definedTerms: extractDefinedTerms(ir.markdownIR),
    labels: extractLabels(ir.markdownIR),
    pageTexts,
    createdAt: new Date().toISOString(),
  };
}
