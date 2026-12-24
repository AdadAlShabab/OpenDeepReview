import JSZip from "jszip";
import type {
  BibtexEntry,
  NormalizedDocument,
} from "../schemas/index.js";
import { buildMarkdownIR, type MarkdownIRBlockInput } from "./markdown-ir.js";
import {
  createId,
  decodeUtf8,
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
  toArrayBuffer,
  toUint8Array,
} from "./utils.js";

export interface LatexSourceLine {
  file: string;
  lineNumber: number;
  text: string;
}

export interface LatexParseOptions {
  fileName?: string;
  title?: string;
  docId?: string;
}

function isZipBytes(bytes: Uint8Array, fileName?: string): boolean {
  if (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    return true;
  }
  return Boolean(fileName && fileName.toLowerCase().endsWith(".zip"));
}

/**
 * Strips unescaped `%` comments from a single LaTeX line while preserving `\%`.
 */
export function stripLatexLineComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "%") {
      let backslashes = 0;
      let j = i - 1;
      while (j >= 0 && line[j] === "\\") {
        backslashes++;
        j--;
      }
      if (backslashes % 2 === 0) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

/**
 * Normalizes a zip-internal relative path and rejects `..` traversal or absolute escapes.
 */
export function resolveSafeZipPath(baseDir: string, target: string): string {
  const cleanedTarget = target.trim().replace(/\\/g, "/");
  if (!cleanedTarget) {
    throw new Error("Empty LaTeX \\input/\\include path");
  }
  if (
    cleanedTarget.startsWith("/") ||
    /^[a-zA-Z]:/.test(cleanedTarget) ||
    cleanedTarget.split("/").some((seg) => seg === "..")
  ) {
    throw new Error(`Path traversal rejected in LaTeX include: "${target}"`);
  }

  const combined = baseDir
    ? `${baseDir.replace(/\/+$/, "")}/${cleanedTarget}`
    : cleanedTarget;
  const segments: string[] = [];
  for (const seg of combined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      throw new Error(`Path traversal rejected in LaTeX include: "${target}"`);
    }
    segments.push(seg);
  }
  return segments.join("/");
}

function readBraceGroup(text: string, openBraceIndex: number): { content: string; endIndex: number } | null {
  if (text[openBraceIndex] !== "{") return null;
  let depth = 0;
  for (let i = openBraceIndex; i < text.length; i++) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i++;
      continue;
    }
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) {
        return {
          content: text.slice(openBraceIndex + 1, i),
          endIndex: i,
        };
      }
    }
  }
  return null;
}

function extractCommandBraceArg(text: string, cmdName: string): string | undefined {
  const regex = new RegExp(`\\\\${cmdName}\\*?\\s*(?:\\[[^\\]]*\\]\\s*)?\\{`);
  const match = regex.exec(text);
  if (!match) return undefined;
  const openIdx = match.index + match[0].length - 1;
  const group = readBraceGroup(text, openIdx);
  return group?.content.trim();
}

function cleanInlineLatex(text: string): string {
  let out = text;
  // Iteratively unwrap simple formatting commands \textbf{...}, \emph{...}, \textit{...}, \texttt{...}
  for (let pass = 0; pass < 3; pass++) {
    out = out
      .replace(/\\(?:textbf|mathbf)\{([^{}]*)\}/g, "**$1**")
      .replace(/\\(?:emph|textit)\{([^{}]*)\}/g, "*$1*")
      .replace(/\\texttt\{([^{}]*)\}/g, "`$1`");
  }
  out = out
    .replace(/\\%/g, "%")
    .replace(/\\&/g, "&")
    .replace(/\\_/g, "_")
    .replace(/\\#/g, "#")
    .replace(/\\~/g, "~")
    .replace(/~/g, " ")
    .replace(/``|''/g, '"')
    .replace(/--/g, "–");
  return out;
}

function parseBibtexEntryFields(body: string): Record<string, string> {
  const fields: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i])) i++;
    if (i >= body.length) break;

    const nameMatch = body.slice(i).match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*/);
    if (!nameMatch) {
      i++;
      continue;
    }
    const fieldName = nameMatch[1].toLowerCase();
    i += nameMatch[0].length;
    while (i < body.length && /\s/.test(body[i])) i++;

    let value = "";
    if (body[i] === "{") {
      const grp = readBraceGroup(body, i);
      if (grp) {
        value = grp.content;
        i = grp.endIndex + 1;
      } else {
        break;
      }
    } else if (body[i] === '"') {
      let j = i + 1;
      while (j < body.length) {
        if (body[j] === "\\" && j + 1 < body.length) {
          j += 2;
          continue;
        }
        if (body[j] === '"') break;
        j++;
      }
      value = body.slice(i + 1, j);
      i = j + 1;
    } else {
      const bareMatch = body.slice(i).match(/^([^,\s}]+)/);
      if (bareMatch) {
        value = bareMatch[1];
        i += bareMatch[0].length;
      }
    }

    fields[fieldName] = normalizeWhitespace(value.replace(/[{}]/g, ""));
  }
  return fields;
}

export function parseBibtexContent(bibText: string): BibtexEntry[] {
  const entries: BibtexEntry[] = [];
  const headerRegex = /@([a-zA-Z]+)\s*\{\s*([^,\s]+)\s*,/g;
  let match: RegExpExecArray | null;

  while ((match = headerRegex.exec(bibText)) !== null) {
    const entryType = match[1].toLowerCase();
    if (entryType === "string" || entryType === "preamble" || entryType === "comment") {
      continue;
    }
    const openBraceIdx = bibText.indexOf("{", match.index);
    const fullGroup = readBraceGroup(bibText, openBraceIdx);
    if (!fullGroup) continue;

    const key = match[2].trim();
    const raw = bibText.slice(match.index, fullGroup.endIndex + 1);
    const commaIdx = fullGroup.content.indexOf(",");
    const body = commaIdx >= 0 ? fullGroup.content.slice(commaIdx + 1) : "";
    const fields = parseBibtexEntryFields(body);
    fields.entryType = entryType;

    entries.push({
      key,
      raw,
      fields,
    });
    headerRegex.lastIndex = fullGroup.endIndex + 1;
  }

  return entries;
}

function formatBibtexSummary(entry: BibtexEntry): string {
  const authors = entry.fields.author ?? "Unknown";
  const title = entry.fields.title ?? entry.key;
  const year = entry.fields.year ?? "";
  const venue = entry.fields.booktitle ?? entry.fields.journal ?? "";
  return normalizeWhitespace(
    `[${entry.key}] ${authors}${year ? ` (${year})` : ""}. ${title}${venue ? `. ${venue}` : ""}.`,
  );
}

function convertTabularToGfm(tabularBody: string): string {
  const cleaned = tabularBody
    .replace(/\\(?:hline|toprule|midrule|bottomrule)\b/g, "")
    .replace(/\\cline\{[^}]*\}/g, "")
    .trim();
  const rawRows = cleaned
    .split(/\\\\(?:\s*\[[^\]]*\])?/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (rawRows.length === 0) return "";
  const parsedRows = rawRows.map((row) =>
    row.split(/(?<!\\)&/).map((cell) => normalizeWhitespace(cleanInlineLatex(cell))),
  );
  const headers = parsedRows[0];
  const dataRows = parsedRows.slice(1);
  return formatGfmTable(headers, dataRows);
}

function expandLatexLines(
  fileName: string,
  filesMap: Map<string, string>,
  stack: Set<string>,
  depth = 0,
): LatexSourceLine[] {
  if (depth > 20) {
    throw new Error(`Exceeded max LaTeX \\input/\\include depth at ${fileName}`);
  }
  const content = filesMap.get(fileName);
  if (content === undefined) {
    return [];
  }
  if (stack.has(fileName)) {
    return [];
  }
  stack.add(fileName);

  const dir = fileName.includes("/") ? fileName.slice(0, fileName.lastIndexOf("/")) : "";
  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  const result: LatexSourceLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const lineNum = i + 1;
    const stripped = stripLatexLineComment(rawLines[i]);
    const includeMatch = stripped.match(/^\s*\\(?:input|include)\s*\{([^}]+)\}\s*$/);
    if (includeMatch) {
      const targetRaw = includeMatch[1].trim();
      const resolved = resolveSafeZipPath(dir, targetRaw);
      const candidates = resolved.endsWith(".tex")
        ? [resolved]
        : [resolved, `${resolved}.tex`];
      const matchedFile = candidates.find((c) => filesMap.has(c));
      if (matchedFile) {
        result.push(...expandLatexLines(matchedFile, filesMap, stack, depth + 1));
      } else {
        result.push({ file: fileName, lineNumber: lineNum, text: stripped });
      }
      continue;
    }

    // Inline \input{...} appearing mid-line
    const inlineRegex = /\\(?:input|include)\s*\{([^}]+)\}/g;
    let inlineMatch: RegExpExecArray | null;
    const inlineMatches: Array<{ target: string }> = [];
    while ((inlineMatch = inlineRegex.exec(stripped)) !== null) {
      inlineMatches.push({ target: inlineMatch[1].trim() });
    }
    if (inlineMatches.length > 0) {
      for (const m of inlineMatches) {
        const resolved = resolveSafeZipPath(dir, m.target);
        const candidates = resolved.endsWith(".tex")
          ? [resolved]
          : [resolved, `${resolved}.tex`];
        const matchedFile = candidates.find((c) => filesMap.has(c));
        if (matchedFile) {
          result.push(...expandLatexLines(matchedFile, filesMap, stack, depth + 1));
        }
      }
      continue;
    }

    result.push({ file: fileName, lineNumber: lineNum, text: stripped });
  }

  stack.delete(fileName);
  return result;
}

const HEADING_LEVELS: Record<string, number> = {
  part: 1,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
  paragraph: 5,
  subparagraph: 6,
};

const ENV_LABELS: Record<string, string> = {
  theorem: "Theorem",
  lemma: "Lemma",
  proposition: "Proposition",
  corollary: "Corollary",
  definition: "Definition",
  remark: "Remark",
  proof: "Proof",
};

export async function parseLatexDocument(
  input: string | Uint8Array | ArrayBuffer,
  options?: LatexParseOptions,
): Promise<NormalizedDocument> {
  const bytes = toUint8Array(input);
  const sha256 = await sha256Hex(bytes);
  const fileName = options?.fileName ?? "manuscript.tex";

  const texFiles = new Map<string, string>();
  const bibEntries: BibtexEntry[] = [];
  let rootTexFile = fileName;

  if (typeof input !== "string" && isZipBytes(bytes, fileName)) {
    const zip = await JSZip.loadAsync(toArrayBuffer(bytes));
    const entryNames = Object.keys(zip.files).sort();

    for (const entryPath of entryNames) {
      const zipObj = zip.files[entryPath];
      const originalName =
        (zipObj as unknown as { unsafeOriginalName?: string }).unsafeOriginalName ??
        entryPath;
      if (
        originalName.split(/[\\/]/).some((s) => s === "..") ||
        entryPath.split(/[\\/]/).some((s) => s === "..")
      ) {
        throw new Error(`Path traversal rejected in zip archive: "${originalName}"`);
      }
      if (zipObj.dir) continue;
      const normPath = entryPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const lower = normPath.toLowerCase();
      if (lower.endsWith(".tex") || lower.endsWith(".ltx")) {
        texFiles.set(normPath, await zipObj.async("string"));
      } else if (lower.endsWith(".bib")) {
        const bibText = await zipObj.async("string");
        bibEntries.push(...parseBibtexContent(bibText));
      }
    }

    if (texFiles.size === 0) {
      throw new Error("LaTeX zip archive contains no .tex files");
    }

    // Pick root .tex file: one with \documentclass, else main.tex, else shallowest .tex
    const candidates = Array.from(texFiles.entries());
    const withDocClass = candidates.find(([, txt]) => /\\documentclass\b/.test(txt));
    const mainCandidate = candidates.find(([p]) => /(?:^|\/)main\.tex$/i.test(p));
    rootTexFile =
      withDocClass?.[0] ??
      mainCandidate?.[0] ??
      candidates.sort((a, b) => a[0].split("/").length - b[0].split("/").length)[0][0];
  } else {
    const texSource = decodeUtf8(input);
    texFiles.set(rootTexFile, texSource);
  }

  const expandedLines = expandLatexLines(rootTexFile, texFiles, new Set<string>());
  const rawText = expandedLines.map((l) => l.text).join("\n");

  const extractedTitle = extractCommandBraceArg(rawText, "title");
  const title =
    options?.title ??
    (extractedTitle ? normalizeWhitespace(cleanInlineLatex(extractedTitle)) : stripFileExtension(fileName));

  // Extract inline \bibitem entries if present
  const inlineRefs: string[] = [];
  const bibitemRegex = /\\bibitem(?:\[[^\]]*\])?\{([^}]+)\}([\s\S]*?)(?=\\bibitem|\\end\{thebibliography\}|$)/g;
  let bm: RegExpExecArray | null;
  while ((bm = bibitemRegex.exec(rawText)) !== null) {
    inlineRefs.push(normalizeWhitespace(`[${bm[1]}] ${cleanInlineLatex(bm[2])}`));
  }

  // Convert expanded lines into structured Markdown blocks preserving 1-indexed line spans
  const blocks: MarkdownIRBlockInput[] = [];
  const labels = new Set<string>(extractLabels(rawText));
  const citations = new Set<string>();
  const refs = new Set<string>();

  const citeRegex = /\\cite[a-zA-Z*]*\{([^}]+)\}/g;
  let cm: RegExpExecArray | null;
  while ((cm = citeRegex.exec(rawText)) !== null) {
    for (const k of cm[1].split(",")) {
      if (k.trim()) citations.add(k.trim());
    }
  }
  const refRegex = /\\(?:eq|auto|c|C)?ref\{([^}]+)\}/g;
  let rm: RegExpExecArray | null;
  while ((rm = refRegex.exec(rawText)) !== null) {
    refs.add(rm[1].trim());
  }

  let i = 0;
  let currentProseLines: LatexSourceLine[] = [];

  const flushProse = () => {
    if (currentProseLines.length === 0) return;
    const text = currentProseLines
      .map((l) => cleanInlineLatex(l.text))
      .join("\n")
      .trim();
    if (text) {
      const firstLine = currentProseLines[0].lineNumber;
      const lastLine = currentProseLines[currentProseLines.length - 1].lineNumber;
      blocks.push({
        content: text,
        blockType: "prose",
        location: {
          kind: "text",
          firstLine,
          lastLine,
          quotedLinePreview: normalizeWhitespace(text).slice(0, 160),
        },
      });
    }
    currentProseLines = [];
  };

  while (i < expandedLines.length) {
    const lineObj = expandedLines[i];
    const trimmed = lineObj.text.trim();

    // Skip preamble boilerplate commands
    if (
      /^\\(?:documentclass|usepackage|bibliographystyle|bibliography|maketitle|begin\{document\}|end\{document\}|author|date|title)\b/.test(
        trimmed,
      )
    ) {
      i++;
      continue;
    }

    // Heading commands: \section{...}, \subsection*{...}, etc.
    const headingMatch = trimmed.match(
      /^\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?(?:\[[^\]]*\])?\{/,
    );
    if (headingMatch) {
      flushProse();
      const cmd = headingMatch[1];
      const level = HEADING_LEVELS[cmd] ?? 2;
      const openIdx = trimmed.indexOf("{", headingMatch[0].length - 1);
      const grp = readBraceGroup(trimmed, openIdx);
      const headingText = grp
        ? normalizeWhitespace(cleanInlineLatex(grp.content))
        : trimmed;
      blocks.push({
        content: `${"#".repeat(level)} ${headingText}`,
        sectionPath: headingText,
        blockType: "heading",
        location: {
          kind: "text",
          firstLine: lineObj.lineNumber,
          lastLine: lineObj.lineNumber,
          quotedLinePreview: headingText.slice(0, 160),
        },
      });
      i++;
      continue;
    }

    // Environments: \begin{env} ... \end{env}
    const envStart = trimmed.match(
      /^\\begin\{(theorem|lemma|proposition|corollary|definition|remark|proof|equation\*?|align\*?|tabular|abstract)\}(?:\[([^\]]*)\])?/,
    );
    if (envStart) {
      flushProse();
      const envName = envStart[1];
      const envOptTitle = envStart[2];
      const envLines: LatexSourceLine[] = [lineObj];
      const endRegex = new RegExp(`\\\\end\\{${envName.replace("*", "\\*")}\\}`);
      let j = i;
      if (!endRegex.test(trimmed)) {
        j = i + 1;
        while (j < expandedLines.length) {
          envLines.push(expandedLines[j]);
          if (endRegex.test(expandedLines[j].text)) {
            break;
          }
          j++;
        }
      }

      const rawEnv = envLines.map((l) => l.text).join("\n");
      const inner = rawEnv
        .replace(
          new RegExp(
            `^\\s*\\\\begin\\{${envName.replace("*", "\\*")}\\}(?:\\[[^\\]]*\\])?(?:\\{[^}]*\\})?`,
          ),
          "",
        )
        .replace(new RegExp(`\\\\end\\{${envName.replace("*", "\\*")}\\}\\s*$`), "")
        .trim();

      const firstLine = envLines[0].lineNumber;
      const lastLine = envLines[envLines.length - 1].lineNumber;

      if (envName === "tabular") {
        // Strip leading column spec `{lcr}` if left on first line
        const specTrimmed = inner.replace(/^\{[^}]*\}\s*/, "");
        const gfm = convertTabularToGfm(specTrimmed);
        if (gfm) {
          blocks.push({
            content: gfm,
            blockType: "table",
            location: {
              kind: "text",
              firstLine,
              lastLine,
              quotedLinePreview: normalizeWhitespace(gfm).slice(0, 160),
            },
          });
        }
      } else if (envName.startsWith("equation") || envName.startsWith("align")) {
        const mathBlock = `$$\n${inner}\n$$`;
        blocks.push({
          content: mathBlock,
          blockType: "prose",
          location: {
            kind: "text",
            firstLine,
            lastLine,
            quotedLinePreview: normalizeWhitespace(inner).slice(0, 160),
          },
        });
      } else if (envName === "abstract") {
        const body = normalizeWhitespace(cleanInlineLatex(inner));
        blocks.push({
          content: `## Abstract\n\n${body}`,
          sectionPath: "Abstract",
          blockType: "prose",
          location: {
            kind: "text",
            firstLine,
            lastLine,
            quotedLinePreview: body.slice(0, 160),
          },
        });
      } else {
        const labelTitle = ENV_LABELS[envName] ?? envName;
        const header = envOptTitle ? `**${labelTitle} (${envOptTitle}).**` : `**${labelTitle}.**`;
        const body = cleanInlineLatex(inner);
        const formatted = `> ${header} ${body.replace(/\n+/g, "\n> ")}`;
        blocks.push({
          content: formatted,
          blockType: envName === "proof" ? "proof" : "theorem",
          location: {
            kind: "text",
            firstLine,
            lastLine,
            quotedLinePreview: normalizeWhitespace(`${header} ${body}`).slice(0, 160),
          },
        });
      }

      i = j + 1;
      continue;
    }

    if (trimmed === "") {
      flushProse();
      i++;
      continue;
    }

    currentProseLines.push(lineObj);
    i++;
  }
  flushProse();

  if (bibEntries.length > 0 && !blocks.some((b) => b.sectionPath?.toLowerCase() === "references")) {
    const refText = [
      "## References",
      "",
      ...bibEntries.map((e, idx) => `${idx + 1}. ${formatBibtexSummary(e)}`),
    ].join("\n");
    blocks.push({
      content: refText,
      sectionPath: "References",
      blockType: "reference",
      location: {
        kind: "text",
        firstLine: Math.max(1, expandedLines.length),
        lastLine: Math.max(1, expandedLines.length),
        quotedLinePreview: refText.slice(0, 160),
      },
    });
  }

  const ir = buildMarkdownIR({
    title,
    format: "latex",
    fileName,
    blocks,
  });

  const sections = extractSectionsFromMarkdown(ir.markdownIR);
  const tables = extractGfmTables(ir.markdownIR, ir.sourceSpanMap);
  const bibtexRawRefs = bibEntries.map(formatBibtexSummary);
  const rawReferences = Array.from(
    new Set([
      ...bibtexRawRefs,
      ...inlineRefs,
      ...extractReferencesFromMarkdown(ir.markdownIR),
    ]),
  );

  for (const r of refs) labels.add(r);

  return {
    docId: options?.docId ?? createId("doc"),
    versionNumber: 1,
    sha256,
    title,
    format: "latex",
    fileName,
    byteSize: bytes.byteLength,
    lineCount: ir.markdownIR.split(/\r?\n/).length,
    estimatedTokens: estimateTokens(ir.markdownIR),
    rawText,
    markdownIR: ir.markdownIR,
    sourceSpanMap: ir.sourceSpanMap,
    sections,
    tables,
    rawReferences,
    bibtexEntries: bibEntries,
    definedTerms: extractDefinedTerms(ir.markdownIR),
    labels: Array.from(labels),
    createdAt: new Date().toISOString(),
  };
}
