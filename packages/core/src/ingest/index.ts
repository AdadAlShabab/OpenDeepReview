import JSZip from "jszip";
import type {
  InputFormat,
  NormalizedDocument,
} from "../schemas/index.js";
import { parseLatexDocument } from "./latex-parser.js";
import {
  buildMarkdownIR,
  cleanMarkdownWithLlm,
  type LlmMarkdownCleaner,
  mergeNormalizedDocuments,
  promoteTxtToMarkdown,
} from "./markdown-ir.js";
import {
  parseDocxDocument,
  parseHtmlDocument,
  parsePptxDocument,
} from "./office-parser.js";
import { parsePdfDocument, type PdfParseOptions } from "./pdf-parser.js";
import {
  createId,
  decodeUtf8,
  estimateTokens,
  extractDefinedTerms,
  extractGfmTables,
  extractLabels,
  extractReferencesFromMarkdown,
  extractSectionsFromMarkdown,
  normalizeWhitespace,
  sha256Hex,
  stripFileExtension,
  toArrayBuffer,
  toUint8Array,
} from "./utils.js";

export * from "./anchor.js";
export * from "./corporate-math.js";
export * from "./latex-parser.js";
export * from "./markdown-ir.js";
export * from "./office-parser.js";
export * from "./pdf-parser.js";
export {
  canonicalAlnum,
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
} from "./utils.js";

export interface IngestInput {
  data: Uint8Array | ArrayBuffer | string;
  fileName: string;
  mimeType?: string;
  format?: InputFormat;
  title?: string;
}

export interface IngestOptions extends PdfParseOptions {
  llmCleaner?: LlmMarkdownCleaner;
}

export async function detectInputFormat(input: IngestInput): Promise<InputFormat> {
  if (input.format) return input.format;

  const lower = input.fileName.toLowerCase();
  if (lower.endsWith(".pdf") || input.mimeType === "application/pdf") return "pdf";
  if (lower.endsWith(".docx") || input.mimeType?.includes("wordprocessingml")) {
    return "docx";
  }
  if (lower.endsWith(".pptx") || input.mimeType?.includes("presentationml")) {
    return "pptx";
  }
  if (lower.endsWith(".tex") || lower.endsWith(".ltx")) return "latex";
  if (lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xhtml")) {
    return "html";
  }
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".txt") || lower.endsWith(".text")) return "txt";

  const bytes = toUint8Array(input.data);
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  ) {
    return "pdf";
  }

  // Sniff ZIP containers (DOCX vs PPTX vs LaTeX project zip)
  if (
    (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) ||
    lower.endsWith(".zip")
  ) {
    try {
      const zip = await JSZip.loadAsync(toArrayBuffer(bytes));
      const names = Object.keys(zip.files);
      if (names.some((n) => n === "word/document.xml")) return "docx";
      if (names.some((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))) return "pptx";
      if (names.some((n) => n.toLowerCase().endsWith(".tex"))) return "latex";
    } catch {
      // Fall through to text sniffing
    }
  }

  const textSample = decodeUtf8(bytes).slice(0, 2048).trim();
  if (/\\documentclass\b|\\begin\{document\}/.test(textSample)) return "latex";
  if (/^<!doctype\s+html|<html[\s>]/i.test(textSample)) return "html";
  if (/^#\s+.+/m.test(textSample)) return "markdown";
  return "txt";
}

async function parsePlainTextOrMarkdown(
  input: IngestInput,
  format: "txt" | "markdown",
  options?: IngestOptions,
): Promise<NormalizedDocument> {
  const rawText = decodeUtf8(input.data);
  const bytes = toUint8Array(input.data);
  const sha256 = await sha256Hex(bytes);

  let workingMd = format === "txt" ? promoteTxtToMarkdown(rawText) : rawText.replace(/\r\n/g, "\n");
  let cleanedByLlm = false;

  if (options?.llmCleaner) {
    const res = await cleanMarkdownWithLlm(workingMd, options.llmCleaner);
    workingMd = res.markdown;
    cleanedByLlm = res.cleanedByLlm;
  }

  // Strip optional incoming YAML frontmatter so buildMarkdownIR emits canonical frontmatter
  let bodyMd = workingMd;
  if (bodyMd.startsWith("---\n")) {
    const endMatch = bodyMd.match(/^---\n[\s\S]*?\n---\n?/);
    if (endMatch) {
      bodyMd = bodyMd.slice(endMatch[0].length).trimStart();
    }
  }

  const sectionsPreview = extractSectionsFromMarkdown(bodyMd);
  const firstHeading = sectionsPreview.find((s) => s.title !== "Document")?.title;
  const title = options?.title ?? input.title ?? firstHeading ?? stripFileExtension(input.fileName);

  const rawLines = bodyMd.split("\n");
  const blocks = [];
  let startIdx = 0;
  while (startIdx < rawLines.length) {
    while (startIdx < rawLines.length && rawLines[startIdx].trim() === "") {
      startIdx++;
    }
    if (startIdx >= rawLines.length) break;
    let endIdx = startIdx;
    while (endIdx + 1 < rawLines.length && rawLines[endIdx + 1].trim() !== "") {
      endIdx++;
    }
    const chunk = rawLines.slice(startIdx, endIdx + 1).join("\n");
    blocks.push({
      content: chunk,
      blockType: chunk.trim().startsWith("|") ? "table" : "prose",
      location: {
        kind: "text" as const,
        firstLine: startIdx + 1,
        lastLine: endIdx + 1,
        quotedLinePreview: normalizeWhitespace(chunk).slice(0, 160),
      },
    });
    startIdx = endIdx + 1;
  }

  if (blocks.length === 0) {
    blocks.push({
      content: bodyMd,
      blockType: "prose",
      location: {
        kind: "text" as const,
        firstLine: 1,
        lastLine: 1,
        quotedLinePreview: normalizeWhitespace(bodyMd).slice(0, 160),
      },
    });
  }

  const ir = buildMarkdownIR({
    title,
    format,
    fileName: input.fileName,
    blocks,
    cleanedByLlm,
  });

  return {
    docId: options?.docId ?? createId("doc"),
    versionNumber: 1,
    sha256,
    title,
    format,
    fileName: input.fileName,
    byteSize: bytes.byteLength,
    lineCount: ir.markdownIR.split(/\r?\n/).length,
    estimatedTokens: estimateTokens(ir.markdownIR),
    rawText,
    markdownIR: ir.markdownIR,
    sourceSpanMap: ir.sourceSpanMap,
    sections: extractSectionsFromMarkdown(ir.markdownIR),
    tables: extractGfmTables(ir.markdownIR, ir.sourceSpanMap),
    rawReferences: extractReferencesFromMarkdown(ir.markdownIR),
    bibtexEntries: [],
    definedTerms: extractDefinedTerms(ir.markdownIR),
    labels: extractLabels(ir.markdownIR),
    createdAt: new Date().toISOString(),
  };
}

export async function ingestDocument(
  input: IngestInput,
  options?: IngestOptions,
): Promise<NormalizedDocument> {
  const format = await detectInputFormat(input);
  const title = options?.title ?? input.title;

  switch (format) {
    case "pdf":
      return parsePdfDocument(
        typeof input.data === "string" ? toUint8Array(input.data) : input.data,
        {
          ...options,
          fileName: input.fileName,
          title,
        },
      );
    case "latex":
      return parseLatexDocument(input.data, {
        fileName: input.fileName,
        title,
        docId: options?.docId,
      });
    case "docx":
      return parseDocxDocument(
        typeof input.data === "string" ? toUint8Array(input.data) : input.data,
        {
          fileName: input.fileName,
          title,
          docId: options?.docId,
        },
      );
    case "pptx":
      return parsePptxDocument(
        typeof input.data === "string" ? toUint8Array(input.data) : input.data,
        {
          fileName: input.fileName,
          title,
          docId: options?.docId,
        },
      );
    case "html":
      return parseHtmlDocument(input.data, {
        fileName: input.fileName,
        title,
        docId: options?.docId,
      });
    case "markdown":
    case "txt":
      return parsePlainTextOrMarkdown(input, format, options);
  }
}

export async function ingestDocumentBundle(
  inputs: IngestInput[],
  options?: IngestOptions & { bundleTitle?: string; bundleFileName?: string },
): Promise<NormalizedDocument> {
  if (inputs.length === 0) {
    throw new Error("ingestDocumentBundle requires at least one input file");
  }
  const docs: NormalizedDocument[] = [];
  for (const item of inputs) {
    docs.push(await ingestDocument(item, options));
  }
  if (docs.length === 1) {
    return docs[0];
  }
  return mergeNormalizedDocuments(docs, {
    title: options?.bundleTitle ?? docs[0].title,
    fileName: options?.bundleFileName,
    docId: options?.docId,
  });
}
