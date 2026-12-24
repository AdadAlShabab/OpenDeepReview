import type {
  NormalizedDocument,
  ParsedTable,
  TableAuditFinding,
} from "../schemas/index.js";
import { extractGfmTables, normalizeWhitespace } from "./utils.js";

interface ParsedNumericCell {
  value: number;
  isPercent: boolean;
  hasExplicitScale: boolean;
  scaleMultiplier: number;
  raw: string;
}

const SCALE_MAP: Record<string, number> = {
  K: 1e3,
  THOUSAND: 1e3,
  M: 1e6,
  MN: 1e6,
  MILLION: 1e6,
  B: 1e9,
  BN: 1e9,
  BILLION: 1e9,
  T: 1e12,
  TN: 1e12,
  TRILLION: 1e12,
};

function parseNumericCell(raw: string): ParsedNumericCell | null {
  const trimmed = raw.trim();
  if (!trimmed || /^[-–—]+$/.test(trimmed) || /^(?:n\/?a|null|none)$/i.test(trimmed)) {
    return null;
  }
  const isPercent = trimmed.includes("%");
  const isNegativeParens = /^\([^)]*\)$/.test(trimmed);
  let cleaned = trimmed
    .replace(/^\((.*)\)$/, "$1")
    .replace(/[$€£¥,%]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\+\s*/, "");

  // Handle optional K/M/B/T or word scale suffix (thousand/million/billion/trillion)
  let multiplier = 1;
  let hasExplicitScale = false;
  const suffixMatch = cleaned.match(
    /^(-?\s*\d+(?:\.\d+)?)\s*(thousand|million|billion|trillion|[KMBTkmbt]n?)$/i,
  );
  if (suffixMatch) {
    cleaned = suffixMatch[1].replace(/\s+/g, "");
    const key = suffixMatch[2].toUpperCase();
    const mapped = SCALE_MAP[key];
    if (mapped !== undefined) {
      multiplier = mapped;
      hasExplicitScale = true;
    }
  } else {
    cleaned = cleaned.replace(/\s+/g, "");
  }

  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    return null;
  }

  let value = Number(cleaned) * multiplier;
  if (!Number.isFinite(value)) return null;
  if (isNegativeParens && value > 0) value = -value;

  return {
    value,
    isPercent,
    hasExplicitScale,
    scaleMultiplier: multiplier,
    raw: trimmed,
  };
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function isPercentOrRatioHeader(header: string): boolean {
  return /%|yoy|qoq|growth|margin|change|ratio|rate|bps/i.test(header);
}

function isTotalHeader(header: string): boolean {
  return /^(?:total|sum|subtotal|grand\s*total)\b/i.test(header.trim());
}

function isGrowthHeader(header: string): boolean {
  return /(?:yoy|qoq|growth|%\s*change|change\s*%)/i.test(header.trim());
}

function extractPeriodKey(header: string): number | null {
  const yearMatch = header.match(/\b(19\d{2}|20\d{2})\b/);
  if (yearMatch) {
    const qMatch = header.match(/\bQ([1-4])\b/i);
    return Number(yearMatch[1]) * 10 + (qMatch ? Number(qMatch[1]) : 0);
  }
  const fyMatch = header.match(/\bFY\s*'?(\d{2,4})\b/i);
  if (fyMatch) {
    const yr = fyMatch[1].length === 2 ? 2000 + Number(fyMatch[1]) : Number(fyMatch[1]);
    return yr * 10;
  }
  const qOnly = header.match(/\bQ([1-4])\b/i);
  if (qOnly) return Number(qOnly[1]);
  return null;
}

function extractProseNumbers(sentence: string): ParsedNumericCell[] {
  const results: ParsedNumericCell[] = [];
  const regex =
    /(?:\((?:-[$€£¥]\s*|[$€£¥]\s*-?|-)?\d[\d,]*(?:\.\d+)?(?:\s*%|\s+(?:thousand|million|billion|trillion)\b|[KMBTkmbt]n?\b)?\)|(?:-[$€£¥]\s*|[$€£¥]\s*-?|-)?\d[\d,]*(?:\.\d+)?(?:\s*%|\s+(?:thousand|million|billion|trillion)\b|[KMBTkmbt]n?\b)?)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(sentence)) !== null) {
    const parsed = parseNumericCell(m[0]);
    if (!parsed) continue;
    // Skip calendar years unless marked as currency/percent/scale
    if (
      !parsed.isPercent &&
      !parsed.hasExplicitScale &&
      !/[$€£¥]/.test(parsed.raw) &&
      Number.isInteger(parsed.value) &&
      parsed.value >= 1900 &&
      parsed.value <= 2099
    ) {
      continue;
    }
    results.push(parsed);
  }
  return results;
}

function extractDeclaredScale(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const wordMatch = text.match(/\b(thousands|millions|billions|trillions)\b/i);
  if (wordMatch) {
    const w = wordMatch[1].toUpperCase();
    if (w === "THOUSANDS") return 1e3;
    if (w === "MILLIONS") return 1e6;
    if (w === "BILLIONS") return 1e9;
    if (w === "TRILLIONS") return 1e12;
  }
  const currScaleMatch = text.match(/[$€£¥]\s*([KMBT])\b/i);
  if (currScaleMatch) {
    return SCALE_MAP[currScaleMatch[1].toUpperCase()];
  }
  const parenScaleMatch = text.match(/\(\s*(?:in\s+)?(?:[$€£¥]\s*)?([KMBT])\s*\)/i);
  if (parenScaleMatch) {
    return SCALE_MAP[parenScaleMatch[1].toUpperCase()];
  }
  return undefined;
}

function getScaleAdjustedNumeric(raw: string, fallbackScale?: number): number | null {
  const parsed = parseNumericCell(raw);
  if (!parsed) return null;
  if (!parsed.hasExplicitScale && !parsed.isPercent && fallbackScale !== undefined) {
    return parsed.value * fallbackScale;
  }
  return parsed.value;
}

function valuesMatch(
  a: number,
  b: number,
  rawA?: string,
  rawB?: string,
  tableScale?: number,
): boolean {
  const tol = Math.max(0.02, Math.abs(b) * 0.005);
  if (Math.abs(a - b) <= tol) return true;

  // Allow matching unscaled table cell when table header/caption declares scale (e.g. "150" in "($M)" table vs "$150M" in prose),
  // while NEVER suppressing explicit scale units (e.g. "$150K" vs "$150M" must NEVER match).
  if (rawA && rawB && tableScale !== undefined) {
    const parsedA = parseNumericCell(rawA);
    const parsedB = parseNumericCell(rawB);
    if (
      parsedA &&
      parsedB &&
      parsedA.hasExplicitScale &&
      !parsedB.hasExplicitScale &&
      !parsedA.isPercent &&
      !parsedB.isPercent
    ) {
      const scaledB = getScaleAdjustedNumeric(rawB, tableScale);
      if (scaledB !== null) {
        const stol = Math.max(0.02, Math.abs(scaledB) * 0.005);
        if (Math.abs(parsedA.value - scaledB) <= stol) return true;
      }
    }
  }
  return false;
}

/**
 * Deterministically audits parsed tables and surrounding prose for:
 * - Row sums vs Total column
 * - Column sums vs Total row
 * - YoY / QoQ percentage drift
 * - Prose-vs-table numeric mismatches
 */
export function auditTablesAndProse(doc: NormalizedDocument): TableAuditFinding[] {
  const findings: TableAuditFinding[] = [];
  const tables: ParsedTable[] =
    doc.tables.length > 0
      ? doc.tables
      : extractGfmTables(doc.markdownIR, doc.sourceSpanMap);

  if (tables.length === 0) return findings;

  const mdLines = doc.markdownIR.split(/\r?\n/);

  for (const tbl of tables) {
    const headers = tbl.headers;
    const rows = tbl.rows;
    if (headers.length < 2 || rows.length === 0) continue;

    // 1. Row sum vs Total column
    const totalColIdx = headers.findIndex((h) => isTotalHeader(h));
    if (totalColIdx > 0) {
      const summableColIndices: number[] = [];
      for (let c = 1; c < headers.length; c++) {
        if (c === totalColIdx) continue;
        if (isPercentOrRatioHeader(headers[c])) continue;
        summableColIndices.push(c);
      }

      if (summableColIndices.length >= 2) {
        for (let r = 0; r < rows.length; r++) {
          const row = rows[r];
          const actualTotal = parseNumericCell(row[totalColIdx] ?? "");
          if (!actualTotal || actualTotal.isPercent) continue;

          let sum = 0;
          let count = 0;
          for (const c of summableColIndices) {
            const cell = parseNumericCell(row[c] ?? "");
            if (cell && !cell.isPercent) {
              sum += cell.value;
              count++;
            }
          }

          if (count >= 2) {
            const tol = Math.max(0.02, Math.abs(sum) * 0.005);
            const delta = Number((actualTotal.value - sum).toFixed(4));
            if (Math.abs(delta) > tol) {
              findings.push({
                findingId: `audit_${findings.length + 1}`,
                tableId: tbl.tableId,
                kind: "ROW_SUM_MISMATCH",
                expectedValue: formatNumber(sum),
                actualValue: actualTotal.raw,
                delta,
                summary: `Row "${row[0] ?? r + 1}" sums to ${formatNumber(sum)}, but Total column reports ${actualTotal.raw} (delta ${delta}).`,
                mdLine: tbl.mdStartLine + 2 + r,
                location: tbl.location,
              });
            }
          }
        }
      }
    }

    // 2. Column sum vs Total row
    const totalRowIndices: number[] = [];
    for (let r = 0; r < rows.length; r++) {
      if (isTotalHeader(rows[r][0] ?? "")) {
        totalRowIndices.push(r);
      }
    }

    for (const totalRowIdx of totalRowIndices) {
      const totalRow = rows[totalRowIdx];
      for (let c = 1; c < headers.length; c++) {
        if (isPercentOrRatioHeader(headers[c])) continue;
        const reportedTotal = parseNumericCell(totalRow[c] ?? "");
        if (!reportedTotal || reportedTotal.isPercent) continue;

        let sum = 0;
        let count = 0;
        for (let r = 0; r < totalRowIdx; r++) {
          const rowLabel = (rows[r][0] ?? "").trim();
          if (isTotalHeader(rowLabel)) continue;
          const cell = parseNumericCell(rows[r][c] ?? "");
          if (cell && !cell.isPercent) {
            sum += cell.value;
            count++;
          }
        }

        if (count >= 2) {
          const tol = Math.max(0.02, Math.abs(sum) * 0.005);
          const delta = Number((reportedTotal.value - sum).toFixed(4));
          if (Math.abs(delta) > tol) {
            findings.push({
              findingId: `audit_${findings.length + 1}`,
              tableId: tbl.tableId,
              kind: "COL_SUM_MISMATCH",
              expectedValue: formatNumber(sum),
              actualValue: reportedTotal.raw,
              delta,
              summary: `Column "${headers[c]}" sums to ${formatNumber(sum)}, but "${totalRow[0]}" row reports ${reportedTotal.raw} (delta ${delta}).`,
              mdLine: tbl.mdStartLine + 2 + totalRowIdx,
              location: tbl.location,
            });
          }
        }
      }
    }

    // 3. YoY / QoQ % drift
    for (let c = 1; c < headers.length; c++) {
      if (!isGrowthHeader(headers[c])) continue;

      // Find the two nearest non-percent numeric columns before c (or adjacent)
      const candidatePeriodCols: number[] = [];
      for (let k = c - 1; k >= 1; k--) {
        if (isPercentOrRatioHeader(headers[k]) || isTotalHeader(headers[k])) continue;
        candidatePeriodCols.unshift(k);
        if (candidatePeriodCols.length === 2) break;
      }
      if (candidatePeriodCols.length < 2) continue;

      let prevCol = candidatePeriodCols[0];
      let currCol = candidatePeriodCols[1];
      const p1 = extractPeriodKey(headers[prevCol]);
      const p2 = extractPeriodKey(headers[currCol]);
      if (p1 !== null && p2 !== null && p1 > p2) {
        prevCol = candidatePeriodCols[1];
        currCol = candidatePeriodCols[0];
      }

      for (let r = 0; r < rows.length; r++) {
        const prevCell = parseNumericCell(rows[r][prevCol] ?? "");
        const currCell = parseNumericCell(rows[r][currCol] ?? "");
        const growthCell = parseNumericCell(rows[r][c] ?? "");
        if (!prevCell || !currCell || !growthCell) continue;
        if (prevCell.isPercent || currCell.isPercent) continue;
        if (Math.abs(prevCell.value) < 1e-9) continue;

        const expectedPct =
          ((currCell.value - prevCell.value) / Math.abs(prevCell.value)) * 100;
        // If growth cell wasn't formatted with %, interpret e.g. 0.25 vs 25% cautiously:
        // only compare as percentage points when growthCell.isPercent or header has %
        const actualPct =
          !growthCell.isPercent && Math.abs(growthCell.value) < 1 && Math.abs(expectedPct) >= 2
            ? growthCell.value * 100
            : growthCell.value;

        const delta = Number((actualPct - expectedPct).toFixed(4));
        if (Math.abs(delta) > 0.5) {
          findings.push({
            findingId: `audit_${findings.length + 1}`,
            tableId: tbl.tableId,
            kind: "YOY_DRIFT",
            expectedValue: `${expectedPct.toFixed(1)}%`,
            actualValue: growthCell.raw,
            delta,
            summary: `Row "${rows[r][0] ?? r + 1}" ${headers[c]} should be ${expectedPct.toFixed(1)}% (${headers[prevCol]}=${prevCell.raw} -> ${headers[currCol]}=${currCell.raw}), but reports ${growthCell.raw}.`,
            mdLine: tbl.mdStartLine + 2 + r,
            location: tbl.location,
          });
        }
      }
    }

    // 4. Prose-vs-table numeric mismatches
    const tableDeclaredScale =
      extractDeclaredScale(tbl.caption) ?? extractDeclaredScale(headers[0]);
    const windowStart = Math.max(0, tbl.mdStartLine - 41);
    const windowEnd = Math.min(mdLines.length, tbl.mdEndLine + 40);
    const proseLines: Array<{ lineNum: number; text: string }> = [];
    for (let l = windowStart; l < windowEnd; l++) {
      const line = mdLines[l].trim();
      if (
        !line ||
        line.startsWith("|") ||
        line.startsWith("#") ||
        line.startsWith("<!--") ||
        line === "---"
      ) {
        continue;
      }
      proseLines.push({ lineNum: l + 1, text: normalizeWhitespace(line) });
    }

    for (const pLine of proseLines) {
      const sentences = pLine.text.split(/(?<=[.!?])\s+/);
      for (const sentence of sentences) {
        const lowerSent = sentence.toLowerCase();
        const proseNums = extractProseNumbers(sentence);
        if (proseNums.length === 0) continue;

        for (let r = 0; r < rows.length; r++) {
          const rowLabel = (rows[r][0] ?? "").trim();
          if (rowLabel.length < 3) continue;
          const lowerLabel = rowLabel.toLowerCase();
          if (!lowerSent.includes(lowerLabel)) continue;

          // Find numeric cells in this row
          const rowCells: Array<{
            colIdx: number;
            header: string;
            cell: ParsedNumericCell;
            colScale?: number;
          }> = [];
          for (let c = 1; c < headers.length; c++) {
            const parsed = parseNumericCell(rows[r][c] ?? "");
            if (parsed) {
              rowCells.push({
                colIdx: c,
                header: headers[c],
                cell: parsed,
                colScale: extractDeclaredScale(headers[c]) ?? tableDeclaredScale,
              });
            }
          }
          if (rowCells.length === 0) continue;

          // Check if sentence specifically names column header(s)
          const matchedCols = rowCells
            .map((rc) => {
              const hLower = rc.header
                .toLowerCase()
                .replace(/\(\s*(?:in\s+)?(?:[$€£¥]\s*)?(?:thousands|millions|billions|trillions|[kmbt])\s*\)/gi, "")
                .replace(/[$€£¥]\s*[kmbt]\b/gi, "")
                .replace(/[%()]/g, "")
                .trim();
              const pos = hLower.length >= 2 ? lowerSent.indexOf(hLower) : -1;
              return { rc, pos };
            })
            .filter((x) => x.pos >= 0)
            .sort((a, b) => a.pos - b.pos)
            .map((x) => x.rc);

          if (matchedCols.length === 1) {
            const target = matchedCols[0];
            const matchingProseNum = proseNums.find(
              (pn) =>
                pn.isPercent === target.cell.isPercent &&
                valuesMatch(
                  pn.value,
                  target.cell.value,
                  pn.raw,
                  target.cell.raw,
                  target.colScale,
                ),
            );
            const conflictingProseNum = proseNums.find(
              (pn) =>
                pn.isPercent === target.cell.isPercent &&
                !valuesMatch(
                  pn.value,
                  target.cell.value,
                  pn.raw,
                  target.cell.raw,
                  target.colScale,
                ),
            );
            if (!matchingProseNum && conflictingProseNum) {
              const effectiveCellValue =
                !target.cell.hasExplicitScale && target.colScale !== undefined
                  ? target.cell.value * target.colScale
                  : target.cell.value;
              const delta = Number(
                (conflictingProseNum.value - effectiveCellValue).toFixed(4),
              );
              findings.push({
                findingId: `audit_${findings.length + 1}`,
                tableId: tbl.tableId,
                kind: "PROSE_TABLE_MISMATCH",
                expectedValue: target.cell.raw,
                actualValue: conflictingProseNum.raw,
                delta,
                summary: `Prose states "${rowLabel}" (${target.header}) as ${conflictingProseNum.raw}, conflicting with table value ${target.cell.raw}.`,
                mdLine: pLine.lineNum,
                location: tbl.location,
              });
            }
          } else if (matchedCols.length > 1 && matchedCols.length === proseNums.length) {
            for (let k = 0; k < matchedCols.length; k++) {
              const target = matchedCols[k];
              const pn = proseNums[k];
              if (pn.isPercent !== target.cell.isPercent) continue;
              if (
                !valuesMatch(
                  pn.value,
                  target.cell.value,
                  pn.raw,
                  target.cell.raw,
                  target.colScale,
                )
              ) {
                const effectiveCellValue =
                  !target.cell.hasExplicitScale && target.colScale !== undefined
                    ? target.cell.value * target.colScale
                    : target.cell.value;
                const delta = Number((pn.value - effectiveCellValue).toFixed(4));
                findings.push({
                  findingId: `audit_${findings.length + 1}`,
                  tableId: tbl.tableId,
                  kind: "PROSE_TABLE_MISMATCH",
                  expectedValue: target.cell.raw,
                  actualValue: pn.raw,
                  delta,
                  summary: `Prose states "${rowLabel}" (${target.header}) as ${pn.raw}, conflicting with table value ${target.cell.raw}.`,
                  mdLine: pLine.lineNum,
                  location: tbl.location,
                });
              }
            }
          } else if (matchedCols.length === 0 && proseNums.length === 1) {
            // Single number in sentence mentioning rowLabel: check against any cell of matching % type
            const pn = proseNums[0];
            const sameTypeCells = rowCells.filter(
              (rc) => rc.cell.isPercent === pn.isPercent,
            );
            if (sameTypeCells.length > 0) {
              const anyMatch = sameTypeCells.some((rc) =>
                valuesMatch(
                  pn.value,
                  rc.cell.value,
                  pn.raw,
                  rc.cell.raw,
                  rc.colScale,
                ),
              );
              if (!anyMatch) {
                const refCell = sameTypeCells[sameTypeCells.length - 1];
                const effectiveCellValue =
                  !refCell.cell.hasExplicitScale && refCell.colScale !== undefined
                    ? refCell.cell.value * refCell.colScale
                    : refCell.cell.value;
                const delta = Number((pn.value - effectiveCellValue).toFixed(4));
                findings.push({
                  findingId: `audit_${findings.length + 1}`,
                  tableId: tbl.tableId,
                  kind: "PROSE_TABLE_MISMATCH",
                  expectedValue: refCell.cell.raw,
                  actualValue: pn.raw,
                  delta,
                  summary: `Prose states "${rowLabel}" as ${pn.raw}, which does not match table ${tbl.tableId} values (${sameTypeCells.map((x) => x.cell.raw).join(", ")}).`,
                  mdLine: pLine.lineNum,
                  location: tbl.location,
                });
              }
            }
          }
        }
      }
    }
  }

  return findings;
}
