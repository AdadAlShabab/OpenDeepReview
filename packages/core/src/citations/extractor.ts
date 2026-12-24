import { z } from "zod";
import { normalizeWhitespace } from "../ingest/index.js";
import type { KeyPoolRouter } from "../providers/index.js";
import type { BibtexEntry, NormalizedDocument } from "../schemas/index.js";

export interface ExtractedCitation {
  refNum: number;
  rawReference: string;
  citationKey?: string;
  entryType: "paper" | "non_paper";
  title?: string;
  authors: string[];
  year?: number;
  venue?: string;
  doi?: string;
  arxivId?: string;
  url?: string;
}

export interface ExtractCitationsOptions {
  router?: KeyPoolRouter;
  useLlmFallback?: boolean;
  maxBatchSize?: number;
}

const NON_PAPER_DOMAIN_RE =
  /\b(?:github\.com|gitlab\.com|bitbucket\.org|huggingface\.co|pypi\.org|npmjs\.com|cran\.r-project\.org|zenodo\.org|kaggle\.com|figshare\.com|wikipedia\.org|readthedocs\.io)\b/i;

const NON_PAPER_HINT_RE =
  /\b(?:software|dataset|code\s+repository|github\s+repository|documentation|web\s*page|available\s+online|accessed\s+\w+\s+\d{1,2},?\s+\d{4}|v\d+\.\d+\.\d+)\b/i;

const DOI_RE = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+[A-Za-z0-9])\b/;
const ARXIV_RE =
  /(?:arXiv\s*:\s*|arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[a-z-]+)?\/\d{7})/i;
const URL_RE = /\b(https?:\/\/[^\s<>()[\]"']+)/i;
const YEAR_RE = /\b(19\d{2}|20\d{2})[a-z]?\b/;

function cleanPunctuation(s: string): string {
  return s.replace(/^[\s"'`“”‘’.,;:]+|[\s"'`“”‘’.,;:]+$/g, "").trim();
}

function splitAuthorsString(raw: string): string[] {
  const cleaned = raw.replace(/\bet\s+al\.?/gi, "").trim();
  if (!cleaned) return [];
  if (/\s+and\s+/i.test(cleaned) && !cleaned.includes(";")) {
    // Handle BibTeX "First Last and First2 Last2" or "Last, First and Last2, First2"
    const bibParts = cleaned.split(/\s+and\s+/i).map((p) => p.trim()).filter(Boolean);
    if (bibParts.length > 1 || !bibParts[0]?.includes(",")) {
      return bibParts;
    }
  }
  if (cleaned.includes(";")) {
    return cleaned.split(";").map((p) => p.trim()).filter(Boolean);
  }
  // Comma-separated author lists like "Vaswani, A., Shazeer, N." or "A. Vaswani, N. Shazeer"
  const parts = cleaned
    .split(/,\s*(?:and\s+)?|\s+and\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);

  // Merge "Last, F." pairs if alternating
  const merged: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const curr = parts[i];
    const next = parts[i + 1];
    if (
      next &&
      /^(?:[A-Z]\.?\s*){1,3}$/.test(next) &&
      !/\./.test(curr) &&
      !curr.includes(" ")
    ) {
      merged.push(`${curr}, ${next}`);
      i += 1;
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

export function classifyEntryType(params: {
  rawReference: string;
  doi?: string;
  arxivId?: string;
  url?: string;
  venue?: string;
  bibtexRaw?: string;
}): "paper" | "non_paper" {
  if (params.doi || params.arxivId) {
    return "paper";
  }

  if (params.bibtexRaw) {
    const typeMatch = params.bibtexRaw.match(/^@([a-zA-Z]+)\s*\{/);
    const bibType = typeMatch?.[1]?.toLowerCase();
    if (bibType === "software" || bibType === "dataset" || bibType === "online") {
      return "non_paper";
    }
    if (
      bibType === "article" ||
      bibType === "inproceedings" ||
      bibType === "proceedings" ||
      bibType === "book" ||
      bibType === "phdthesis" ||
      bibType === "mastersthesis"
    ) {
      return "paper";
    }
  }

  if (params.url && NON_PAPER_DOMAIN_RE.test(params.url)) {
    return "non_paper";
  }
  if (NON_PAPER_DOMAIN_RE.test(params.rawReference)) {
    return "non_paper";
  }
  if (params.url && !params.venue && NON_PAPER_HINT_RE.test(params.rawReference)) {
    return "non_paper";
  }
  if (params.url && !params.venue && !/\b(?:proceedings|journal|conference|transactions|letters|review|workshop|symposium|neurips|icml|iclr|acl|cvpr|aaai|nature|science)\b/i.test(params.rawReference)) {
    // Pure URL / web resource without academic venue
    return "non_paper";
  }
  return "paper";
}

function parseBibtexEntry(entry: BibtexEntry, refNum: number): ExtractedCitation {
  const fields = entry.fields;
  const title = fields.title ? cleanPunctuation(fields.title.replace(/[{}]/g, "")) : undefined;
  const authors = fields.author ? splitAuthorsString(fields.author.replace(/[{}]/g, "")) : [];
  const yearNum = fields.year ? Number.parseInt(fields.year.replace(/\D/g, ""), 10) : NaN;
  const year = Number.isFinite(yearNum) ? yearNum : undefined;
  const venue = fields.booktitle ?? fields.journal ?? fields.publisher ?? fields.howpublished;
  const doi = fields.doi?.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
  const arxivRaw =
    fields.eprint ??
    (fields.archiveprefix?.toLowerCase() === "arxiv" ? fields.eprint : undefined) ??
    entry.raw.match(ARXIV_RE)?.[1];
  const url = fields.url?.trim() ?? entry.raw.match(URL_RE)?.[1];

  return {
    refNum,
    rawReference: normalizeWhitespace(entry.raw),
    citationKey: entry.key,
    entryType: classifyEntryType({
      rawReference: entry.raw,
      doi,
      arxivId: arxivRaw,
      url,
      venue,
      bibtexRaw: entry.raw,
    }),
    ...(title ? { title } : {}),
    authors,
    ...(year !== undefined ? { year } : {}),
    ...(venue ? { venue: cleanPunctuation(venue.replace(/[{}]/g, "")) } : {}),
    ...(doi ? { doi } : {}),
    ...(arxivRaw ? { arxivId: arxivRaw } : {}),
    ...(url ? { url } : {}),
  };
}

function parsePlainReferenceDeterministic(
  rawInput: string,
  refNum: number,
): ExtractedCitation {
  const rawReference = normalizeWhitespace(rawInput);
  const strippedPrefix = rawReference
    .replace(/^(?:\[\d+\]|\d+[.)])\s*/, "")
    .trim();

  const doiMatch = strippedPrefix.match(DOI_RE);
  const doi = doiMatch?.[1]?.replace(/[.,;]+$/, "");

  const arxivMatch = strippedPrefix.match(ARXIV_RE);
  const arxivId = arxivMatch?.[1];

  const urlMatch = strippedPrefix.match(URL_RE);
  const url = urlMatch?.[1]?.replace(/[.,;]+$/, "");

  // Remove URL/DOI/arXiv tail before parsing title & venue
  const body = strippedPrefix
    .replace(URL_RE, "")
    .replace(/doi\s*:\s*10\.\S+/gi, "")
    .replace(/arXiv\s*:\s*\S+/gi, "")
    .trim();

  let authors: string[] = [];
  let title: string | undefined;
  let year: number | undefined;
  let venue: string | undefined;

  // Pattern A: Quoted title: Authors. "Title." Venue, Year.
  const quotedTitleMatch = body.match(/^(.*?)\s*[“"]([^"”]{6,})[”"]\s*(.*)$/);
  if (quotedTitleMatch) {
    const pre = cleanPunctuation(quotedTitleMatch[1]);
    title = cleanPunctuation(quotedTitleMatch[2]);
    const post = cleanPunctuation(quotedTitleMatch[3]);
    const preYear = pre.match(/\((\d{4}[a-z]?)\)/);
    if (preYear) {
      year = Number.parseInt(preYear[1], 10);
      authors = splitAuthorsString(pre.replace(preYear[0], ""));
    } else {
      authors = splitAuthorsString(pre);
    }
    const postYear = post.match(YEAR_RE);
    if (!year && postYear) {
      year = Number.parseInt(postYear[1], 10);
    }
    const cleanedVenue = cleanPunctuation(
      post.replace(YEAR_RE, "").replace(/\bpp\.\s*\d+(?:[-–]\d+)?/i, ""),
    );
    if (cleanedVenue) venue = cleanedVenue;
  } else {
    // Pattern B: Authors (Year). Title. Venue.
    const parenYearMatch = body.match(/^(.*?)\(\s*(19\d{2}|20\d{2})[a-z]?\s*\)\.?\s*(.+)$/);
    if (parenYearMatch) {
      authors = splitAuthorsString(cleanPunctuation(parenYearMatch[1]));
      year = Number.parseInt(parenYearMatch[2], 10);
      const rest = parenYearMatch[3].trim();
      const sentences = rest.split(/\.\s+(?=[A-Z0-9])/);
      if (sentences.length >= 2) {
        title = cleanPunctuation(sentences[0]);
        venue = cleanPunctuation(sentences.slice(1).join(". "));
      } else {
        title = cleanPunctuation(rest);
      }
    } else {
      // Pattern C: Authors. Title. Venue, Year.
      const yearMatches = Array.from(body.matchAll(/\b(19\d{2}|20\d{2})\b/g));
      if (yearMatches.length > 0) {
        year = Number.parseInt(yearMatches[yearMatches.length - 1][1], 10);
      }
      const segments = body
        .split(/\.\s+(?=[A-Z“"])/)
        .map((s) => cleanPunctuation(s))
        .filter(Boolean);
      if (segments.length >= 3) {
        authors = splitAuthorsString(segments[0]);
        title = segments[1];
        venue = cleanPunctuation(
          segments
            .slice(2)
            .join(". ")
            .replace(YEAR_RE, "")
            .replace(/\bpp\.\s*\d+(?:[-–]\d+)?/i, ""),
        );
      } else if (segments.length === 2) {
        authors = splitAuthorsString(segments[0]);
        title = cleanPunctuation(segments[1].replace(YEAR_RE, ""));
      } else if (segments.length === 1) {
        title = cleanPunctuation(segments[0].replace(YEAR_RE, ""));
      }
    }
  }

  // Handle arXiv preprint venue hint if not explicitly captured
  if (!venue && arxivId) {
    venue = `arXiv:${arxivId}`;
  }

  return {
    refNum,
    rawReference,
    entryType: classifyEntryType({
      rawReference,
      doi,
      arxivId,
      url,
      venue,
    }),
    ...(title ? { title } : {}),
    authors,
    ...(year !== undefined ? { year } : {}),
    ...(venue ? { venue } : {}),
    ...(doi ? { doi } : {}),
    ...(arxivId ? { arxivId } : {}),
    ...(url ? { url } : {}),
  };
}

export function splitReferencesSectionText(markdownIR: string): string[] {
  const lines = markdownIR.split(/\r?\n/);
  let refStart = -1;
  let refEnd = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      const title = heading[1].trim().toLowerCase();
      if (
        refStart === -1 &&
        /^(?:\d+\.?\s*)?(?:references|bibliography|works cited|literature cited)\b/.test(
          title,
        )
      ) {
        refStart = i + 1;
        continue;
      }
      if (refStart !== -1) {
        refEnd = i;
        break;
      }
    }
  }

  if (refStart === -1) return [];

  const slice = lines.slice(refStart, refEnd);
  const entries: string[] = [];
  let current = "";

  for (const rawLine of slice) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^<!--.*-->$/.test(trimmed)) {
      if (current) {
        entries.push(current.trim());
        current = "";
      }
      continue;
    }

    const isNewEntryStart =
      /^(?:\[\d+\]|\d+[.)]\s+|-\s+\[\d+\])/.test(trimmed) ||
      (/^[A-Z][a-zA-Z'`-]+,\s+[A-Z]/.test(trimmed) && current.length > 0 && /\.\s*$/.test(current));

    if (isNewEntryStart && current) {
      entries.push(current.trim());
      current = trimmed.replace(/^-\s+/, "");
    } else {
      current = current ? `${current} ${trimmed}` : trimmed.replace(/^-\s+/, "");
    }
  }

  if (current) {
    entries.push(current.trim());
  }

  return entries.filter((e) => e.length >= 8);
}

const LlmParsedCitationsSchema = z.object({
  items: z.array(
    z.object({
      refNum: z.number().int().min(1),
      entryType: z.enum(["paper", "non_paper"]),
      title: z.string().optional(),
      authors: z.array(z.string()).default([]),
      year: z.number().int().optional(),
      venue: z.string().optional(),
      doi: z.string().optional(),
      arxivId: z.string().optional(),
      url: z.string().optional(),
    }),
  ),
});

/**
 * Extracts structured bibliography records from a NormalizedDocument.
 * Uses `doc.bibtexEntries` as exact ground truth when available, otherwise splits
 * `doc.rawReferences` or the References section deterministically (with optional batched LLM fallback).
 */
export async function extractCitations(
  doc: NormalizedDocument,
  options?: ExtractCitationsOptions,
): Promise<ExtractedCitation[]> {
  if (doc.bibtexEntries.length > 0) {
    return doc.bibtexEntries.map((entry, idx) => parseBibtexEntry(entry, idx + 1));
  }

  const rawList =
    doc.rawReferences.length > 0
      ? doc.rawReferences
      : splitReferencesSectionText(doc.markdownIR);

  if (rawList.length === 0) {
    return [];
  }

  const deterministic = rawList.map((raw, idx) =>
    parsePlainReferenceDeterministic(raw, idx + 1),
  );

  const needsLlmRefinement = deterministic.filter(
    (c) => c.entryType === "paper" && (!c.title || c.authors.length === 0),
  );

  if (
    options?.useLlmFallback &&
    options.router &&
    needsLlmRefinement.length > 0
  ) {
    const batchSize = Math.max(1, Math.min(25, options.maxBatchSize ?? 25));
    const refinedMap = new Map<number, ExtractedCitation>();

    for (let i = 0; i < needsLlmRefinement.length; i += batchSize) {
      const batch = needsLlmRefinement.slice(i, i + batchSize);
      const prompt = [
        "Parse the following bibliography entries into structured metadata.",
        "Classify software repositories, websites, and datasets without scholarly papers as non_paper.",
        "",
        ...batch.map((b) => `[${b.refNum}] ${b.rawReference}`),
      ].join("\n");

      const res = await options.router.generateStructured({
        role: "fast",
        prompt,
        systemInstruction:
          "You are a precise bibliographic parser. Extract exact fields without inventing missing metadata.",
        temperature: 0,
        outputSchema: LlmParsedCitationsSchema,
      });

      if (res.ok) {
        for (const item of res.data.items) {
          const orig = batch.find((b) => b.refNum === item.refNum);
          if (!orig) continue;
          refinedMap.set(item.refNum, {
            refNum: orig.refNum,
            rawReference: orig.rawReference,
            entryType: item.entryType,
            title: item.title ?? orig.title,
            authors: item.authors.length > 0 ? item.authors : orig.authors,
            year: item.year ?? orig.year,
            venue: item.venue ?? orig.venue,
            doi: item.doi ?? orig.doi,
            arxivId: item.arxivId ?? orig.arxivId,
            url: item.url ?? orig.url,
          });
        }
      }
    }

    return deterministic.map((c) => refinedMap.get(c.refNum) ?? c);
  }

  return deterministic;
}
