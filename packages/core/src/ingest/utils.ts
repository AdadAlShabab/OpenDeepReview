import type {
  NormalizedSection,
  ParsedTable,
  SourceSpanMapEntry,
} from "../schemas/index.js";

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function createId(prefix: string): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${uuid}`;
}

export function toUint8Array(input: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof input === "string") {
    return new TextEncoder().encode(input);
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  return new Uint8Array(input);
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

export function decodeUtf8(input: Uint8Array | ArrayBuffer | string): string {
  if (typeof input === "string") return input;
  return new TextDecoder("utf-8", { fatal: false }).decode(toUint8Array(input));
}

export async function sha256Hex(data: string | Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = toUint8Array(data);
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", toArrayBuffer(bytes));
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // Fallback FNV-1a 64-bit hex if subtle crypto is unavailable in a non-secure context
  let h1 = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    h1 ^= BigInt(byte);
    h1 = (h1 * prime) & mask;
  }
  return h1.toString(16).padStart(16, "0");
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function dehyphenateText(text: string): string {
  return text.replace(/([a-zA-Z])-\r?\n([a-zA-Z])/g, "$1$2");
}

export function canonicalAlnum(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function stripFrontmatterAndMarkers(markdown: string): string {
  let body = markdown;
  if (body.startsWith("---\n") || body.startsWith("---\r\n")) {
    const endMatch = body.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
    if (endMatch) {
      body = body.slice(endMatch[0].length);
    }
  }
  return body.replace(/<!--\s*(?:page|slide|src):[^>]*-->\s*/g, "");
}

export function extractDefinedTerms(text: string): string[] {
  const terms = new Set<string>();
  // Quoted definitions: "Term" means / ("Term") / “Term” means
  const patterns = [
    /[“"]([^"”\n]{2,60})[”"]\s+(?:means|shall mean|refers to|is defined as)/gi,
    /\(\s*[“"]([A-Z][^"”\n]{1,50})[”"]\s*\)/g,
    /(?:Definition|Def\.?)\s+\d+(?:\.\d+)*\s*(?:\(([^)\n]{2,50})\)|:\s*([A-Z][^.\n]{2,50}))/g,
    /\\textbf\{([^}\n]{2,50})\}/g,
  ];
  for (const regex of patterns) {
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const candidate = (m[1] ?? m[2] ?? "").trim();
      if (candidate.length >= 2 && candidate.length <= 60) {
        terms.add(candidate);
      }
    }
  }
  return Array.from(terms);
}

export function extractLabels(text: string): string[] {
  const labels = new Set<string>();
  const latexLabels = /\\label\{([^}\s]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = latexLabels.exec(text)) !== null) {
    labels.add(m[1]);
  }
  const structuralLabels =
    /\b((?:Table|Figure|Fig\.|Theorem|Lemma|Corollary|Proposition|Definition|Section|Article|Appendix|Exhibit)\s+[A-Z0-9]+(?:\.[A-Z0-9]+)*)\b/g;
  while ((m = structuralLabels.exec(text)) !== null) {
    labels.add(normalizeWhitespace(m[1]));
  }
  return Array.from(labels);
}

export function extractSectionsFromMarkdown(markdownIR: string): NormalizedSection[] {
  const lines = markdownIR.split(/\r?\n/);
  const sections: NormalizedSection[] = [];
  let inFrontmatter = false;
  let inFence = false;

  const headingIndices: Array<{ title: string; level: number; line: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.trim() === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (line.trim() === "---") {
        inFrontmatter = false;
      }
      continue;
    }
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      headingIndices.push({
        level: headingMatch[1].length,
        title: headingMatch[2].trim(),
        line: i + 1,
      });
    }
  }

  if (headingIndices.length === 0) {
    const totalText = lines.join("\n");
    return [
      {
        sectionId: "sec_1",
        title: "Document",
        level: 1,
        mdStartLine: 1,
        mdEndLine: Math.max(1, lines.length),
        tokenEstimate: estimateTokens(totalText),
        densityScore: computeDensityScore(totalText),
      },
    ];
  }

  for (let idx = 0; idx < headingIndices.length; idx++) {
    const current = headingIndices[idx];
    const next = headingIndices[idx + 1];
    const mdStartLine = current.line;
    const mdEndLine = next ? Math.max(current.line, next.line - 1) : Math.max(1, lines.length);
    const sliceText = lines.slice(mdStartLine - 1, mdEndLine).join("\n");
    sections.push({
      sectionId: `sec_${idx + 1}`,
      title: current.title,
      level: current.level,
      mdStartLine,
      mdEndLine,
      tokenEstimate: estimateTokens(sliceText),
      densityScore: computeDensityScore(sliceText),
    });
  }

  return sections;
}

function computeDensityScore(text: string): number {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;
  const numericOrSymbol = tokens.filter((t) => /[\d$%\\=<>]/.test(t)).length;
  return Number((numericOrSymbol / tokens.length).toFixed(3));
}

function isGfmSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitGfmRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

export function splitGfmRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  // Handle escaped pipes \|
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

export function formatGfmTable(headers: string[], rows: string[][]): string {
  const colCount = Math.max(
    headers.length,
    ...rows.map((r) => r.length),
    1,
  );
  const padRow = (cells: string[]) => {
    const padded: string[] = [];
    for (let i = 0; i < colCount; i++) {
      padded.push((cells[i] ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim());
    }
    return `| ${padded.join(" | ")} |`;
  };
  const sep = `| ${Array(colCount).fill("---").join(" | ")} |`;
  const lines = [padRow(headers), sep, ...rows.map((r) => padRow(r))];
  return lines.join("\n");
}

export function extractGfmTables(
  markdownIR: string,
  sourceSpanMap?: SourceSpanMapEntry[],
): ParsedTable[] {
  const lines = markdownIR.split(/\r?\n/);
  const tables: ParsedTable[] = [];
  let i = 0;
  let tableCounter = 0;

  while (i < lines.length - 1) {
    const line = lines[i].trim();
    const nextLine = lines[i + 1].trim();

    if (line.includes("|") && isGfmSeparatorLine(nextLine)) {
      const headers = splitGfmRow(line);
      const startLine = i + 1;
      let j = i + 2;
      const rows: string[][] = [];
      while (j < lines.length && lines[j].trim().includes("|") && !isGfmSeparatorLine(lines[j])) {
        const rowCells = splitGfmRow(lines[j]);
        // Normalize column count to headers.length
        while (rowCells.length < headers.length) rowCells.push("");
        rows.push(rowCells.slice(0, headers.length));
        j++;
      }
      const endLine = j;
      tableCounter++;

      // Check adjacent lines for caption
      let caption: string | undefined;
      for (let k = Math.max(0, i - 3); k < i; k++) {
        const cand = lines[k].trim();
        if (/^(?:\*\*)?(?:Table|Exhibit)\s+\d+/i.test(cand)) {
          caption = cand.replace(/\*\*/g, "").trim();
        }
      }
      if (!caption) {
        for (let k = j; k < Math.min(lines.length, j + 3); k++) {
          const cand = lines[k].trim();
          if (/^(?:\*\*)?(?:Table|Exhibit)\s+\d+/i.test(cand)) {
            caption = cand.replace(/\*\*/g, "").trim();
            break;
          }
        }
      }

      const spanEntry = sourceSpanMap?.find(
        (entry) => entry.mdStartLine <= startLine && entry.mdEndLine >= startLine,
      );

      tables.push({
        tableId: `table_${tableCounter}`,
        caption,
        mdStartLine: startLine,
        mdEndLine: endLine,
        headers,
        rows,
        location: spanEntry?.location,
      });

      i = j;
      continue;
    }
    i++;
  }

  return tables;
}

export function extractReferencesFromMarkdown(markdownIR: string): string[] {
  const lines = markdownIR.split(/\r?\n/);
  let inRefSection = false;
  const refLines: string[] = [];

  for (const line of lines) {
    const headingMatch = line.match(/^#{1,6}\s+(.+)/);
    if (headingMatch) {
      const title = headingMatch[1].trim().toLowerCase();
      if (/^(?:references|bibliography|works cited|literature cited)\b/.test(title)) {
        inRefSection = true;
        continue;
      } else if (inRefSection) {
        break;
      }
    }
    if (inRefSection) {
      if (/^<!--/.test(line.trim())) continue;
      refLines.push(line);
    }
  }

  if (refLines.length === 0) return [];

  const refs: string[] = [];
  let current = "";
  for (const rawLine of refLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (current) {
        refs.push(normalizeWhitespace(current));
        current = "";
      }
      continue;
    }
    if (/^(?:\[\d+\]|\d+\.|[-*])\s+/.test(trimmed) && current) {
      refs.push(normalizeWhitespace(current));
      current = trimmed;
    } else {
      current = current ? `${current} ${trimmed}` : trimmed;
    }
  }
  if (current) {
    refs.push(normalizeWhitespace(current));
  }
  return refs.filter((r) => r.length >= 8);
}

export function stripFileExtension(fileName: string): string {
  return fileName.replace(/\.[^/.]+$/, "");
}
