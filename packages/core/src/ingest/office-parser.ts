import { XMLParser } from "fast-xml-parser";
import * as htmlparser2 from "htmlparser2";
import JSZip from "jszip";
import { parseHTML } from "linkedom";
import mammoth from "mammoth";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import type {
  NormalizedDocument,
  ParsedTable,
  SlideText,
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

const DANGEROUS_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "meta",
  "link",
  "base",
  "form",
]);

const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href", "data"]);

function isUnsafeUrl(value: string): boolean {
  const normalized = value.replace(/[\s\u0000-\u001f]+/g, "").toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html")
  );
}

/**
 * Strips dangerous elements (<script>, <style>, <iframe>, <object>, etc.)
 * and on* / javascript: attributes using htmlparser2 SAX tokenizer (zero DOMParser).
 */
export function sanitizeHtmlWithAst(rawHtml: string): string {
  const output: string[] = [];
  let skipDepth = 0;

  const escapeAttr = (v: string) =>
    v
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

  const escapeText = (v: string) =>
    v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const parser = new htmlparser2.Parser(
    {
      onopentag(name, attribs) {
        const lower = name.toLowerCase();
        if (DANGEROUS_TAGS.has(lower)) {
          skipDepth++;
          return;
        }
        if (skipDepth > 0) return;

        const safeAttrs: string[] = [];
        for (const [k, v] of Object.entries(attribs)) {
          const attrLower = k.toLowerCase();
          if (attrLower.startsWith("on")) continue;
          if (URL_ATTRS.has(attrLower) && isUnsafeUrl(v)) continue;
          safeAttrs.push(`${k}="${escapeAttr(v)}"`);
        }
        output.push(
          safeAttrs.length > 0 ? `<${name} ${safeAttrs.join(" ")}>` : `<${name}>`,
        );
      },
      ontext(text) {
        if (skipDepth > 0) return;
        output.push(escapeText(text));
      },
      onclosetag(name) {
        const lower = name.toLowerCase();
        if (DANGEROUS_TAGS.has(lower)) {
          if (skipDepth > 0) skipDepth--;
          return;
        }
        if (skipDepth > 0) return;
        const voidTags = new Set([
          "area",
          "base",
          "br",
          "col",
          "embed",
          "hr",
          "img",
          "input",
          "link",
          "meta",
          "param",
          "source",
          "track",
          "wbr",
        ]);
        if (!voidTags.has(lower)) {
          output.push(`</${name}>`);
        }
      },
    },
    { decodeEntities: true, lowerCaseTags: false, lowerCaseAttributeNames: false },
  );

  parser.write(rawHtml);
  parser.end();
  return output.join("");
}

function createWorkerSafeTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
    strongDelimiter: "**",
  });
  td.use(gfm);

  // Override table rules AFTER `gfm` so `unshift` prioritizes safe linkedom traversal
  // without relying on `HTMLTableElement.rows` (undefined in linkedom).
  td.addRule("workerSafeTableCell", {
    filter: ["th", "td"],
    replacement(content) {
      return normalizeWhitespace(content);
    },
  });

  td.addRule("workerSafeTableRow", {
    filter: "tr",
    replacement(content) {
      return content;
    },
  });

  td.addRule("workerSafeTable", {
    filter: "table",
    replacement(_content, node) {
      const el = node as unknown as {
        getElementsByTagName: (tag: string) => ArrayLike<{
          children?: ArrayLike<{ nodeName: string; textContent?: string | null }>;
          childNodes: ArrayLike<{ nodeName: string; textContent?: string | null }>;
        }>;
      };
      const trList = Array.from(el.getElementsByTagName("tr"));
      if (trList.length === 0) return "";

      const rows: string[][] = [];
      for (const tr of trList) {
        const children = Array.from(tr.children ?? tr.childNodes);
        const cells = children
          .filter(
            (c) =>
              c.nodeName === "TH" ||
              c.nodeName === "TD" ||
              c.nodeName === "th" ||
              c.nodeName === "td",
          )
          .map((c) => normalizeWhitespace(td.turndown(c as unknown as TurndownService.Node)));
        if (cells.length > 0) {
          rows.push(cells);
        }
      }

      if (rows.length === 0) return "";
      const headers = rows[0];
      const dataRows = rows.slice(1);
      return `\n\n${formatGfmTable(headers, dataRows)}\n\n`;
    },
  });

  return td;
}

export function htmlToSafeMarkdownAndPreview(rawHtml: string): {
  markdown: string;
  sanitizedHtmlPreview: string;
  extractedTitle?: string;
} {
  // First pass: htmlparser2 AST sanitizer strips <script>, <style>, <iframe>, <object>, on* attrs
  const safeHtml = sanitizeHtmlWithAst(rawHtml);

  // Second pass: linkedom DOM tree (zero DOMParser / window.document)
  const { document } = parseHTML(
    `<!DOCTYPE html><html><body><x-turndown id="__odr_root__">${safeHtml}</x-turndown></body></html>`,
  );

  // Defense-in-depth DOM cleanup on linkedom tree
  for (const dangerous of document.querySelectorAll(
    "script, style, iframe, object, embed, noscript, meta, link, base, form",
  )) {
    dangerous.remove();
  }
  for (const el of document.querySelectorAll("*")) {
    for (const attr of Array.from(el.attributes)) {
      const lower = attr.name.toLowerCase();
      if (lower.startsWith("on")) {
        el.removeAttribute(attr.name);
      } else if (URL_ATTRS.has(lower) && isUnsafeUrl(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  }

  const rootEl = document.getElementById("__odr_root__");
  const titleEl = rootEl?.querySelector("title, h1");
  const extractedTitle = titleEl?.textContent
    ? normalizeWhitespace(titleEl.textContent)
    : undefined;

  // Remove <title> inside body root before turndown conversion if present
  for (const t of rootEl?.querySelectorAll("title") ?? []) {
    t.remove();
  }

  const sanitizedHtmlPreview = rootEl ? rootEl.innerHTML : safeHtml;
  const td = createWorkerSafeTurndown();
  const markdown = rootEl
    ? td.turndown(rootEl as unknown as TurndownService.Node).trim()
    : "";

  return {
    markdown,
    sanitizedHtmlPreview,
    extractedTitle: extractedTitle || undefined,
  };
}

export interface OfficeParseOptions {
  fileName?: string;
  title?: string;
  docId?: string;
}

function collectXmlTextRuns(node: unknown): string[] {
  const runs: string[] = [];
  if (node === null || node === undefined) return runs;
  if (typeof node === "string" || typeof node === "number") {
    const s = String(node);
    if (s) runs.push(s);
    return runs;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      runs.push(...collectXmlTextRuns(item));
    }
    return runs;
  }
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if ("#text" in obj) {
      const t = obj["#text"];
      if (t !== undefined && t !== null) runs.push(String(t));
    }
    if ("t" in obj) {
      runs.push(...collectXmlTextRuns(obj.t));
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "#text" || k === "t" || k.startsWith("@_")) continue;
      runs.push(...collectXmlTextRuns(v));
    }
  }
  return runs;
}

function buildTextLocationBlocks(
  markdown: string,
  blockType = "prose",
): MarkdownIRBlockInput[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownIRBlockInput[] = [];
  let startIdx = 0;

  while (startIdx < lines.length) {
    while (startIdx < lines.length && lines[startIdx].trim() === "") {
      startIdx++;
    }
    if (startIdx >= lines.length) break;
    let endIdx = startIdx;
    while (endIdx + 1 < lines.length && lines[endIdx + 1].trim() !== "") {
      endIdx++;
    }
    const chunk = lines.slice(startIdx, endIdx + 1).join("\n");
    blocks.push({
      content: chunk,
      blockType: chunk.trim().startsWith("|") ? "table" : blockType,
      location: {
        kind: "text",
        firstLine: startIdx + 1,
        lastLine: endIdx + 1,
        quotedLinePreview: normalizeWhitespace(chunk).slice(0, 160),
      },
    });
    startIdx = endIdx + 1;
  }

  if (blocks.length === 0) {
    blocks.push({
      content: markdown,
      blockType,
      location: {
        kind: "text",
        firstLine: 1,
        lastLine: 1,
        quotedLinePreview: normalizeWhitespace(markdown).slice(0, 160),
      },
    });
  }

  return blocks;
}

export async function parseDocxDocument(
  input: Uint8Array | ArrayBuffer,
  options?: OfficeParseOptions,
): Promise<NormalizedDocument> {
  const bytes = toUint8Array(input);
  const sha256 = await sha256Hex(bytes);
  const fileName = options?.fileName ?? "document.docx";
  const ab = toArrayBuffer(bytes);

  // Pass both arrayBuffer (browser/worker) and buffer (Node mammoth unzip) safely
  const mammothInput = {
    arrayBuffer: ab,
    ...(typeof Buffer !== "undefined" ? { buffer: Buffer.from(bytes) } : {}),
  } as unknown as Parameters<typeof mammoth.convertToHtml>[0];

  const mammothResult = await mammoth.convertToHtml(mammothInput);
  const { markdown: bodyMd, sanitizedHtmlPreview, extractedTitle } =
    htmlToSafeMarkdownAndPreview(mammothResult.value);

  // Parse word/comments.xml and word/footnotes.xml using fast-xml-parser
  const zip = await JSZip.loadAsync(ab);
  const xmlParser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    isArray: (tagName) => tagName === "comment" || tagName === "footnote",
  });

  const commentLines: string[] = [];
  const commentsFile = zip.file("word/comments.xml");
  if (commentsFile) {
    const xmlStr = await commentsFile.async("string");
    const parsed = xmlParser.parse(xmlStr) as {
      comments?: { comment?: Array<Record<string, unknown>> };
    };
    const comments = parsed?.comments?.comment ?? [];
    for (const c of comments) {
      const id = String(c["@_id"] ?? "");
      const author = String(c["@_author"] ?? "Reviewer");
      const text = normalizeWhitespace(collectXmlTextRuns(c).join(" "));
      if (text) {
        commentLines.push(`- **Comment ${id || ""} (${author}):** ${text}`);
      }
    }
  }

  const footnoteLines: string[] = [];
  const footnotesFile = zip.file("word/footnotes.xml");
  if (footnotesFile) {
    const xmlStr = await footnotesFile.async("string");
    const parsed = xmlParser.parse(xmlStr) as {
      footnotes?: { footnote?: Array<Record<string, unknown>> };
    };
    const footnotes = parsed?.footnotes?.footnote ?? [];
    for (const fn of footnotes) {
      const type = String(fn["@_type"] ?? "");
      if (type === "separator" || type === "continuationSeparator") continue;
      const id = String(fn["@_id"] ?? "");
      const text = normalizeWhitespace(collectXmlTextRuns(fn).join(" "));
      if (text) {
        footnoteLines.push(`- **Footnote ${id}:** ${text}`);
      }
    }
  }

  const combinedParts = [bodyMd];
  if (footnoteLines.length > 0) {
    combinedParts.push("## Footnotes\n\n" + footnoteLines.join("\n"));
  }
  if (commentLines.length > 0) {
    combinedParts.push("## Document Comments\n\n" + commentLines.join("\n"));
  }
  const combinedMd = combinedParts.filter(Boolean).join("\n\n");

  const title = options?.title ?? extractedTitle ?? stripFileExtension(fileName);
  const blocks = buildTextLocationBlocks(combinedMd);
  const ir = buildMarkdownIR({
    title,
    format: "docx",
    fileName,
    blocks,
  });

  return {
    docId: options?.docId ?? createId("doc"),
    versionNumber: 1,
    sha256,
    title,
    format: "docx",
    fileName,
    byteSize: bytes.byteLength,
    lineCount: ir.markdownIR.split(/\r?\n/).length,
    estimatedTokens: estimateTokens(ir.markdownIR),
    rawText: combinedMd,
    markdownIR: ir.markdownIR,
    sourceSpanMap: ir.sourceSpanMap,
    sections: extractSectionsFromMarkdown(ir.markdownIR),
    tables: extractGfmTables(ir.markdownIR, ir.sourceSpanMap),
    rawReferences: extractReferencesFromMarkdown(ir.markdownIR),
    bibtexEntries: [],
    definedTerms: extractDefinedTerms(ir.markdownIR),
    labels: extractLabels(ir.markdownIR),
    sanitizedHtmlPreview,
    createdAt: new Date().toISOString(),
  };
}

function asArray<T>(val: T | T[] | undefined): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function extractParagraphsFromNode(node: unknown): string[] {
  const paragraphs: string[] = [];
  if (!node || typeof node !== "object") return paragraphs;
  if (Array.isArray(node)) {
    for (const item of node) paragraphs.push(...extractParagraphsFromNode(item));
    return paragraphs;
  }
  const obj = node as Record<string, unknown>;
  if ("p" in obj) {
    for (const p of asArray(obj.p)) {
      const runs = collectXmlTextRuns(p);
      const line = normalizeWhitespace(runs.join(" "));
      if (line) paragraphs.push(line);
    }
    return paragraphs;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith("@_") || k === "tbl") continue;
    paragraphs.push(...extractParagraphsFromNode(v));
  }
  return paragraphs;
}

function extractPptxTablesFromNode(
  node: unknown,
  slideNumber: number,
  tables: ParsedTable[],
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) extractPptxTablesFromNode(item, slideNumber, tables);
    return;
  }
  const obj = node as Record<string, unknown>;
  if ("tbl" in obj) {
    for (const tbl of asArray(obj.tbl)) {
      const tblObj = tbl as Record<string, unknown>;
      const trs = asArray(tblObj.tr) as Array<Record<string, unknown>>;
      const parsedRows: string[][] = [];
      for (const tr of trs) {
        const tcs = asArray(tr.tc);
        const cells = tcs.map((tc) =>
          normalizeWhitespace(collectXmlTextRuns(tc).join(" ")),
        );
        if (cells.length > 0) parsedRows.push(cells);
      }
      if (parsedRows.length > 0) {
        const headers = parsedRows[0];
        const rows = parsedRows.slice(1);
        tables.push({
          tableId: `slide_${slideNumber}_table_${tables.length + 1}`,
          mdStartLine: 1,
          mdEndLine: 1 + parsedRows.length,
          headers,
          rows,
          location: {
            kind: "slide",
            slideNumber,
            quoteSelector: { exact: headers.join(" ") },
          },
        });
      }
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith("@_") || k === "tbl") continue;
    extractPptxTablesFromNode(v, slideNumber, tables);
  }
}

function extractChartData(chartXml: string, parser: XMLParser): string[] {
  const parsed = parser.parse(chartXml) as Record<string, unknown>;
  const lines: string[] = [];

  const collectChartStrings = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) collectChartStrings(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if ("ser" in obj) {
      for (const ser of asArray(obj.ser) as Array<Record<string, unknown>>) {
        const serName = normalizeWhitespace(collectXmlTextRuns(ser.tx).join(" "));
        const cats = collectXmlTextRuns(ser.cat).map((s) => s.trim()).filter(Boolean);
        const vals = collectXmlTextRuns(ser.val).map((s) => s.trim()).filter(Boolean);
        const pairs: string[] = [];
        const len = Math.max(cats.length, vals.length);
        for (let i = 0; i < len; i++) {
          if (cats[i] && vals[i]) pairs.push(`${cats[i]}: ${vals[i]}`);
          else if (cats[i]) pairs.push(cats[i]);
          else if (vals[i]) pairs.push(vals[i]);
        }
        if (serName || pairs.length > 0) {
          lines.push(
            `Chart Series${serName ? ` (${serName})` : ""}: ${pairs.join(", ")}`,
          );
        }
      }
      return;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k.startsWith("@_")) continue;
      if (k === "title") {
        const titleText = normalizeWhitespace(collectXmlTextRuns(v).join(" "));
        if (titleText) lines.push(`Chart Title: ${titleText}`);
      } else {
        collectChartStrings(v);
      }
    }
  };

  collectChartStrings(parsed);
  return lines;
}

export async function parsePptxDocument(
  input: Uint8Array | ArrayBuffer,
  options?: OfficeParseOptions,
): Promise<NormalizedDocument> {
  const bytes = toUint8Array(input);
  const sha256 = await sha256Hex(bytes);
  const fileName = options?.fileName ?? "presentation.pptx";

  const zip = await JSZip.loadAsync(toArrayBuffer(bytes));
  const parser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    trimValues: false,
  });

  const slideFiles = Object.keys(zip.files)
    .map((name) => {
      const m = name.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
      return m ? { name, slideNumber: Number(m[1]) } : null;
    })
    .filter((x): x is { name: string; slideNumber: number } => x !== null)
    .sort((a, b) => a.slideNumber - b.slideNumber);

  const slideTexts: SlideText[] = [];
  const blocks: MarkdownIRBlockInput[] = [];
  const rawSlides: string[] = [];

  for (const slideEntry of slideFiles) {
    const slideXml = await zip.files[slideEntry.name].async("string");
    const slideParsed = parser.parse(slideXml) as {
      sld?: { cSld?: { spTree?: Record<string, unknown> } };
    };

    const spTree = slideParsed?.sld?.cSld?.spTree ?? slideParsed;
    const shapes = asArray(
      (spTree as Record<string, unknown>)?.sp,
    ) as Array<Record<string, unknown>>;

    let slideTitle = "";
    const bodyParagraphs: string[] = [];

    for (const sp of shapes) {
      const nvSpPr = sp?.nvSpPr as Record<string, unknown> | undefined;
      const nvPr = nvSpPr?.nvPr as Record<string, unknown> | undefined;
      const ph = nvPr?.ph as Record<string, unknown> | undefined;
      const phType = String(ph?.["@_type"] ?? "");
      const spParas = extractParagraphsFromNode(sp.txBody ?? sp);
      if (!slideTitle && (phType === "title" || phType === "ctrTitle") && spParas.length > 0) {
        slideTitle = spParas.join(" ");
      } else {
        bodyParagraphs.push(...spParas);
      }
    }

    // Fallback: grab any text paragraphs not inside <sp> (e.g. group shapes <grpSp>)
    if (shapes.length === 0) {
      bodyParagraphs.push(...extractParagraphsFromNode(spTree));
    }

    if (!slideTitle && bodyParagraphs.length > 0) {
      slideTitle = bodyParagraphs.shift() ?? `Slide ${slideEntry.slideNumber}`;
    } else if (!slideTitle) {
      slideTitle = `Slide ${slideEntry.slideNumber}`;
    }

    const slideTables: ParsedTable[] = [];
    extractPptxTablesFromNode(spTree, slideEntry.slideNumber, slideTables);

    // Resolve relationships for speaker notes and charts
    let speakerNotes = "";
    const chartLines: string[] = [];
    const relsPath = `ppt/slides/_rels/slide${slideEntry.slideNumber}.xml.rels`;
    const relsFile = zip.file(relsPath);
    if (relsFile) {
      const relsParsed = parser.parse(await relsFile.async("string")) as {
        Relationships?: { Relationship?: unknown };
      };
      const rels = asArray(
        relsParsed?.Relationships?.Relationship,
      ) as Array<Record<string, unknown>>;
      for (const rel of rels) {
        const target = String(rel["@_Target"] ?? "").replace(/^\.\.\//, "ppt/");
        const relType = String(rel["@_Type"] ?? "");
        if (relType.includes("notesSlide") || /notesSlide\d+\.xml$/i.test(target)) {
          const notesFile = zip.file(target);
          if (notesFile) {
            const notesParsed = parser.parse(await notesFile.async("string"));
            speakerNotes = normalizeWhitespace(
              extractParagraphsFromNode(notesParsed).join(" "),
            );
          }
        } else if (relType.includes("chart") || /charts\/chart\d+\.xml$/i.test(target)) {
          const chartFile = zip.file(target);
          if (chartFile) {
            chartLines.push(...extractChartData(await chartFile.async("string"), parser));
          }
        }
      }
    }

    // Fallback check for notesSlideN.xml if no .rels present
    if (!speakerNotes) {
      const directNotes = zip.file(`ppt/notesSlides/notesSlide${slideEntry.slideNumber}.xml`);
      if (directNotes) {
        const notesParsed = parser.parse(await directNotes.async("string"));
        speakerNotes = normalizeWhitespace(
          extractParagraphsFromNode(notesParsed).join(" "),
        );
      }
    }

    const mdParts: string[] = [`## Slide ${slideEntry.slideNumber}: ${slideTitle}`];
    if (bodyParagraphs.length > 0) {
      mdParts.push(bodyParagraphs.map((p) => `- ${p}`).join("\n"));
    }
    for (const tbl of slideTables) {
      mdParts.push(formatGfmTable(tbl.headers, tbl.rows));
    }
    if (chartLines.length > 0) {
      mdParts.push(chartLines.map((c) => `- ${c}`).join("\n"));
    }
    if (speakerNotes) {
      mdParts.push(`> **Speaker Notes:** ${speakerNotes}`);
    }

    const slideMd = mdParts.join("\n\n");
    const slidePlain = [slideTitle, ...bodyParagraphs, ...chartLines, speakerNotes]
      .filter(Boolean)
      .join("\n");

    slideTexts.push({
      slideNumber: slideEntry.slideNumber,
      title: slideTitle,
      text: [slideTitle, ...bodyParagraphs, ...chartLines].filter(Boolean).join("\n"),
      speakerNotes,
      tables: slideTables,
    });

    rawSlides.push(slidePlain);

    blocks.push({
      content: slideMd,
      marker: `<!-- slide:${slideEntry.slideNumber} -->`,
      sectionPath: `Slide ${slideEntry.slideNumber}: ${slideTitle}`,
      blockType: "slide",
      location: {
        kind: "slide",
        slideNumber: slideEntry.slideNumber,
        elementIndex: 0,
        quoteSelector: {
          exact: normalizeWhitespace(slideTitle || slidePlain.slice(0, 160)),
        },
      },
    });
  }

  const title =
    options?.title ??
    slideTexts[0]?.title ??
    stripFileExtension(fileName);

  const ir = buildMarkdownIR({
    title,
    format: "pptx",
    fileName,
    blocks,
    slideCount: Math.max(1, slideTexts.length),
  });

  return {
    docId: options?.docId ?? createId("doc"),
    versionNumber: 1,
    sha256,
    title,
    format: "pptx",
    fileName,
    byteSize: bytes.byteLength,
    slideCount: Math.max(1, slideTexts.length),
    lineCount: ir.markdownIR.split(/\r?\n/).length,
    estimatedTokens: estimateTokens(ir.markdownIR),
    rawText: rawSlides.join("\n\n"),
    markdownIR: ir.markdownIR,
    sourceSpanMap: ir.sourceSpanMap,
    sections: extractSectionsFromMarkdown(ir.markdownIR),
    tables: extractGfmTables(ir.markdownIR, ir.sourceSpanMap),
    rawReferences: extractReferencesFromMarkdown(ir.markdownIR),
    bibtexEntries: [],
    definedTerms: extractDefinedTerms(ir.markdownIR),
    labels: extractLabels(ir.markdownIR),
    slideTexts,
    createdAt: new Date().toISOString(),
  };
}

export async function parseHtmlDocument(
  input: string | Uint8Array | ArrayBuffer,
  options?: OfficeParseOptions,
): Promise<NormalizedDocument> {
  const rawHtml = decodeUtf8(input);
  const sha256 = await sha256Hex(rawHtml);
  const fileName = options?.fileName ?? "document.html";

  const { markdown, sanitizedHtmlPreview, extractedTitle } =
    htmlToSafeMarkdownAndPreview(rawHtml);

  const title = options?.title ?? extractedTitle ?? stripFileExtension(fileName);
  const blocks = buildTextLocationBlocks(markdown);

  const ir = buildMarkdownIR({
    title,
    format: "html",
    fileName,
    blocks,
  });

  return {
    docId: options?.docId ?? createId("doc"),
    versionNumber: 1,
    sha256,
    title,
    format: "html",
    fileName,
    byteSize: toUint8Array(input).byteLength,
    lineCount: ir.markdownIR.split(/\r?\n/).length,
    estimatedTokens: estimateTokens(ir.markdownIR),
    rawText: markdown,
    markdownIR: ir.markdownIR,
    sourceSpanMap: ir.sourceSpanMap,
    sections: extractSectionsFromMarkdown(ir.markdownIR),
    tables: extractGfmTables(ir.markdownIR, ir.sourceSpanMap),
    rawReferences: extractReferencesFromMarkdown(ir.markdownIR),
    bibtexEntries: [],
    definedTerms: extractDefinedTerms(ir.markdownIR),
    labels: extractLabels(ir.markdownIR),
    sanitizedHtmlPreview,
    createdAt: new Date().toISOString(),
  };
}
