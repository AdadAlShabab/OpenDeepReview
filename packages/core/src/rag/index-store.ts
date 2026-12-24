import {
  create,
  insertMultiple,
  load,
  save,
  search,
  type AnyOrama,
  type Orama,
  type RawData,
  type Results,
} from "@orama/orama";
import { estimateTokens, normalizeWhitespace } from "../ingest/index.js";
import type {
  BlockType,
  CrossRefGraph,
  DocumentLocation,
  HierarchicalChunk,
  NormalizedDocument,
  RagEvidenceCard,
  RagSnapshot,
  SourceSpanMapEntry,
} from "../schemas/index.js";
import { chunkDocumentHierarchically, type ChunkDocumentOptions } from "./chunker.js";
import type { RagEmbedder, RagEmbeddingMode } from "./embedder.js";

const RAG_BASE_SCHEMA = {
  chunkId: "string",
  parentId: "string",
  isParent: "boolean",
  docId: "string",
  sectionPath: "string",
  blockType: "enum",
  text: "string",
  labels: "string[]",
  definedTerms: "string[]",
  citations: "string[]",
} as const;

type RagBaseSchema = typeof RAG_BASE_SCHEMA;
type RagVectorSchema = RagBaseSchema & {
  embedding: `vector[${number}]`;
};

type RagBaseDb = Orama<RagBaseSchema>;
type RagVectorDb = Orama<RagVectorSchema>;
type RagDb = RagBaseDb | RagVectorDb;

interface RagDocRecord {
  id: string;
  chunkId: string;
  parentId: string;
  isParent: boolean;
  docId: string;
  sectionPath: string;
  blockType: BlockType;
  text: string;
  labels: string[];
  definedTerms: string[];
  citations: string[];
  embedding?: number[];
}

export interface BuildRagStoreParams {
  doc: NormalizedDocument;
  embedder: RagEmbedder;
  sourceSpanMap?: SourceSpanMapEntry[];
  chunkOptions?: ChunkDocumentOptions;
}

export interface RestoreSnapshotOptions {
  embedder?: RagEmbedder;
  sourceSpanMap?: SourceSpanMapEntry[];
}

export interface RetrieveEvidenceOptions {
  topK?: number;
  blockTypes?: BlockType[];
  expandCrossRef?: boolean;
  promoteToParent?: boolean;
  maxEvidenceTokens?: number;
  mode?: "hybrid" | "bm25";
  embedder?: RagEmbedder;
}

interface CandidateScore {
  chunkId: string;
  score: number;
  bm25Score?: number;
  vectorScore?: number;
  expandedViaCrossRef: boolean;
}

function buildReverseEdges(
  crossRefGraph: CrossRefGraph,
): Map<string, string[]> {
  const reverse = new Map<string, string[]>();
  for (const [sourceId, targets] of Object.entries(crossRefGraph.edges)) {
    for (const targetId of targets) {
      const list = reverse.get(targetId);
      if (list) {
        if (!list.includes(sourceId)) list.push(sourceId);
      } else {
        reverse.set(targetId, [sourceId]);
      }
    }
  }
  return reverse;
}

function createOramaIndex(dimensions?: number): RagDb {
  if (dimensions !== undefined && dimensions > 0) {
    const vectorSchema: RagVectorSchema = {
      ...RAG_BASE_SCHEMA,
      embedding: `vector[${dimensions}]`,
    };
    return create({
      schema: vectorSchema,
      language: "english",
    });
  }
  return create({
    schema: RAG_BASE_SCHEMA,
    language: "english",
  });
}

function resolveLocationForChunk(
  chunk: HierarchicalChunk,
  sourceSpanMap: SourceSpanMapEntry[],
): DocumentLocation | undefined {
  if (sourceSpanMap.length > 0) {
    let bestEntry: SourceSpanMapEntry | undefined;
    let bestOverlap = 0;
    let bestSpanLen = Number.POSITIVE_INFINITY;

    for (const entry of sourceSpanMap) {
      if (
        entry.mdEndLine < chunk.mdStartLine ||
        entry.mdStartLine > chunk.mdEndLine
      ) {
        continue;
      }
      const overlap =
        Math.min(entry.mdEndLine, chunk.mdEndLine) -
        Math.max(entry.mdStartLine, chunk.mdStartLine) +
        1;
      const spanLen = entry.mdEndLine - entry.mdStartLine + 1;
      if (
        overlap > bestOverlap ||
        (overlap === bestOverlap && spanLen < bestSpanLen)
      ) {
        bestOverlap = overlap;
        bestSpanLen = spanLen;
        bestEntry = entry;
      }
    }

    if (bestEntry) {
      return bestEntry.location;
    }

    if (chunk.pageRange) {
      const pageEntry = sourceSpanMap.find(
        (e) =>
          e.location.kind === "pdf" &&
          e.location.pageNumber === chunk.pageRange?.[0],
      );
      if (pageEntry) return pageEntry.location;
    }

    if (chunk.slideRange) {
      const slideEntry = sourceSpanMap.find(
        (e) =>
          e.location.kind === "slide" &&
          e.location.slideNumber === chunk.slideRange?.[0],
      );
      if (slideEntry) return slideEntry.location;
    }
  }

  return {
    kind: "text",
    firstLine: chunk.mdStartLine,
    lastLine: chunk.mdEndLine,
    quotedLinePreview: normalizeWhitespace(chunk.text).slice(0, 160),
  };
}

function truncateTextToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return "";
  if (estimateTokens(text) <= maxTokens) return text;
  const maxChars = Math.max(16, maxTokens * 4);
  return `${text.slice(0, maxChars).trimEnd()}...`;
}

export class HybridRagStore {
  private db: RagDb | null = null;
  private docSha256 = "";
  private embeddingMode: RagEmbeddingMode = "bm25-only";
  private embeddingModel?: string;
  private dimensions?: number;
  private chunks: HierarchicalChunk[] = [];
  private chunkById = new Map<string, HierarchicalChunk>();
  private crossRefGraph: CrossRefGraph = { definitions: {}, edges: {} };
  private reverseEdges = new Map<string, string[]>();
  private sourceSpanMap: SourceSpanMapEntry[] = [];
  private embedder?: RagEmbedder;
  private createdAt = new Date().toISOString();

  static async build(params: BuildRagStoreParams): Promise<HybridRagStore> {
    const store = new HybridRagStore();
    return store.build(params);
  }

  static async restoreSnapshot(
    snapshot: RagSnapshot,
    opts?: RestoreSnapshotOptions,
  ): Promise<HybridRagStore> {
    const store = new HybridRagStore();
    const db = createOramaIndex(snapshot.dimensions);
    const rawData = JSON.parse(snapshot.oramaSerializedJson) as RawData;
    load(db as AnyOrama, rawData);

    store.db = db;
    store.docSha256 = snapshot.docSha256;
    store.embeddingMode = snapshot.embeddingMode;
    store.embeddingModel = snapshot.embeddingModel;
    store.dimensions = snapshot.dimensions;
    store.chunks = snapshot.chunks;
    store.chunkById = new Map(snapshot.chunks.map((c) => [c.chunkId, c]));
    store.crossRefGraph = snapshot.crossRefGraph;
    store.reverseEdges = buildReverseEdges(snapshot.crossRefGraph);
    store.sourceSpanMap = opts?.sourceSpanMap ?? [];
    store.embedder = opts?.embedder;
    store.createdAt = snapshot.createdAt;
    return store;
  }

  async build(params: BuildRagStoreParams): Promise<HybridRagStore> {
    const { doc, embedder, chunkOptions } = params;
    const { chunks, crossRefGraph } = chunkDocumentHierarchically(
      doc,
      chunkOptions,
    );
    const childChunks = chunks.filter((c) => !c.isParent);

    let vectors: number[][] | null = null;
    if (embedder.mode !== "bm25-only" && childChunks.length > 0) {
      vectors = await embedder.embed(childChunks.map((c) => c.text));
    }

    const hasValidVectors =
      vectors !== null &&
      vectors.length === childChunks.length &&
      vectors.length > 0 &&
      vectors[0].length > 0;

    const dimensions =
      hasValidVectors && vectors !== null ? vectors[0].length : undefined;

    const db = createOramaIndex(dimensions);

    if (childChunks.length > 0) {
      if (dimensions !== undefined && hasValidVectors && vectors) {
        const vectorDb = db as RagVectorDb;
        const docsToInsert = childChunks.map((chunk, idx) => ({
          id: chunk.chunkId,
          chunkId: chunk.chunkId,
          parentId: chunk.parentId ?? "",
          isParent: chunk.isParent,
          docId: chunk.docId,
          sectionPath: chunk.sectionPath,
          blockType: chunk.blockType,
          text: chunk.text,
          labels: chunk.labels,
          definedTerms: chunk.definedTerms,
          citations: chunk.citations,
          embedding: vectors[idx],
        }));
        await insertMultiple(vectorDb, docsToInsert, 250);
      } else {
        const baseDb = db as RagBaseDb;
        const docsToInsert = childChunks.map((chunk) => ({
          id: chunk.chunkId,
          chunkId: chunk.chunkId,
          parentId: chunk.parentId ?? "",
          isParent: chunk.isParent,
          docId: chunk.docId,
          sectionPath: chunk.sectionPath,
          blockType: chunk.blockType,
          text: chunk.text,
          labels: chunk.labels,
          definedTerms: chunk.definedTerms,
          citations: chunk.citations,
        }));
        await insertMultiple(baseDb, docsToInsert, 250);
      }
    }

    this.db = db;
    this.docSha256 = doc.sha256;
    this.embeddingMode = hasValidVectors ? embedder.mode : "bm25-only";
    this.embeddingModel = hasValidVectors ? embedder.model : undefined;
    this.dimensions = dimensions;
    this.chunks = chunks;
    this.chunkById = new Map(chunks.map((c) => [c.chunkId, c]));
    this.crossRefGraph = crossRefGraph;
    this.reverseEdges = buildReverseEdges(crossRefGraph);
    this.sourceSpanMap = params.sourceSpanMap ?? doc.sourceSpanMap ?? [];
    this.embedder = embedder;
    this.createdAt = new Date().toISOString();

    return this;
  }

  getChunks(): HierarchicalChunk[] {
    return this.chunks;
  }

  getCrossRefGraph(): CrossRefGraph {
    return this.crossRefGraph;
  }

  getEmbeddingInfo(): {
    mode: RagEmbeddingMode;
    model?: string;
    dimensions?: number;
  } {
    return {
      mode: this.embeddingMode,
      model: this.embeddingModel,
      dimensions: this.dimensions,
    };
  }

  serializeSnapshot(): RagSnapshot {
    if (!this.db) {
      throw new Error("HybridRagStore is not built or restored yet");
    }
    const rawData = save(this.db as AnyOrama);
    return {
      version: 1,
      docSha256: this.docSha256,
      embeddingMode: this.embeddingMode,
      ...(this.embeddingModel ? { embeddingModel: this.embeddingModel } : {}),
      ...(this.dimensions !== undefined ? { dimensions: this.dimensions } : {}),
      oramaSerializedJson: JSON.stringify(rawData),
      chunks: this.chunks,
      crossRefGraph: this.crossRefGraph,
      createdAt: this.createdAt,
    };
  }

  async retrieveEvidence(
    queryOrQueries: string | string[],
    opts?: RetrieveEvidenceOptions,
  ): Promise<RagEvidenceCard[]> {
    if (!this.db) {
      throw new Error("HybridRagStore is not built or restored yet");
    }

    const queries = (
      Array.isArray(queryOrQueries) ? queryOrQueries : [queryOrQueries]
    )
      .map((q) => q.trim())
      .filter((q) => q.length > 0);

    if (queries.length === 0) {
      return [];
    }

    const topK = Math.max(1, opts?.topK ?? 5);
    const expandCrossRef = opts?.expandCrossRef ?? true;
    const promoteToParent = opts?.promoteToParent ?? false;
    const maxEvidenceTokens = opts?.maxEvidenceTokens;
    const activeEmbedder = opts?.embedder ?? this.embedder;

    const wantHybrid = (opts?.mode ?? "hybrid") === "hybrid";
    const canUseVector =
      wantHybrid &&
      this.dimensions !== undefined &&
      activeEmbedder !== undefined &&
      activeEmbedder.mode !== "bm25-only";

    let queryVectors: number[][] | null = null;
    if (canUseVector && activeEmbedder) {
      queryVectors = await activeEmbedder.embed(queries);
    }

    const candidateLimit = Math.max(topK * 4, 20);
    const blockTypeFilter =
      opts?.blockTypes && opts.blockTypes.length > 0
        ? new Set<BlockType>(opts.blockTypes)
        : undefined;
    const whereClause =
      opts?.blockTypes && opts.blockTypes.length > 0
        ? { blockType: { in: opts.blockTypes } }
        : undefined;

    const rrfK = 10;
    const candidateMap = new Map<string, CandidateScore>();

    const upsertCandidate = (
      chunkId: string,
      rrfAdd: number,
      bm25Score?: number,
      vectorScore?: number,
    ) => {
      const existing = candidateMap.get(chunkId);
      if (existing) {
        existing.score += rrfAdd;
        if (bm25Score !== undefined) {
          existing.bm25Score =
            existing.bm25Score === undefined
              ? bm25Score
              : Math.max(existing.bm25Score, bm25Score);
        }
        if (vectorScore !== undefined) {
          existing.vectorScore =
            existing.vectorScore === undefined
              ? vectorScore
              : Math.max(existing.vectorScore, vectorScore);
        }
      } else {
        candidateMap.set(chunkId, {
          chunkId,
          score: rrfAdd,
          bm25Score,
          vectorScore,
          expandedViaCrossRef: false,
        });
      }
    };

    for (let qIdx = 0; qIdx < queries.length; qIdx++) {
      const q = queries[qIdx];

      const bm25Results = (await search(this.db as RagBaseDb, {
        mode: "fulltext",
        term: q,
        properties: [
          "text",
          "sectionPath",
          "labels",
          "definedTerms",
          "citations",
        ],
        boost: {
          labels: 2,
          definedTerms: 2,
          sectionPath: 1.5,
          citations: 1.5,
          text: 1,
        },
        threshold: 1,
        limit: candidateLimit,
        ...(whereClause ? { where: whereClause } : {}),
      })) as Results<RagDocRecord>;

      for (let r = 0; r < bm25Results.hits.length; r++) {
        const hit = bm25Results.hits[r];
        const chunkId = hit.document.chunkId ?? hit.id;
        upsertCandidate(chunkId, 1 / (rrfK + r + 1), hit.score, undefined);
      }

      const qVec = queryVectors?.[qIdx];
      if (
        this.dimensions !== undefined &&
        qVec &&
        qVec.length === this.dimensions
      ) {
        const vecResults = (await search(this.db as RagVectorDb, {
          mode: "vector",
          vector: {
            value: qVec,
            property: "embedding",
          },
          similarity: 0,
          includeVectors: true,
          limit: candidateLimit,
          ...(whereClause ? { where: whereClause } : {}),
        })) as Results<RagDocRecord>;

        for (let r = 0; r < vecResults.hits.length; r++) {
          const hit = vecResults.hits[r];
          const chunkId = hit.document.chunkId ?? hit.id;
          upsertCandidate(chunkId, 1 / (rrfK + r + 1), undefined, hit.score);
        }
      }
    }

    const directSorted = Array.from(candidateMap.values()).sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const sumA = (a.bm25Score ?? 0) + (a.vectorScore ?? 0);
      const sumB = (b.bm25Score ?? 0) + (b.vectorScore ?? 0);
      return sumB - sumA;
    });

    // 1-hop CrossRefGraph expansion from top direct seeds
    if (expandCrossRef && directSorted.length > 0) {
      const seedCount = Math.min(3, directSorted.length);
      const seeds = directSorted.slice(0, seedCount);

      for (const seed of seeds) {
        const outgoing = this.crossRefGraph.edges[seed.chunkId] ?? [];
        for (const targetId of outgoing) {
          const targetChunk = this.chunkById.get(targetId);
          if (!targetChunk) continue;
          if (blockTypeFilter && !blockTypeFilter.has(targetChunk.blockType)) {
            continue;
          }
          const expandedScore = seed.score * 0.90;
          const existing = candidateMap.get(targetId);
          if (!existing) {
            candidateMap.set(targetId, {
              chunkId: targetId,
              score: expandedScore,
              expandedViaCrossRef: true,
            });
          } else if (expandedScore > existing.score) {
            existing.score = expandedScore;
          }
        }

        const incoming = this.reverseEdges.get(seed.chunkId) ?? [];
        for (const sourceId of incoming) {
          const sourceChunk = this.chunkById.get(sourceId);
          if (!sourceChunk) continue;
          if (blockTypeFilter && !blockTypeFilter.has(sourceChunk.blockType)) {
            continue;
          }
          const expandedScore = seed.score * 0.85;
          const existing = candidateMap.get(sourceId);
          if (!existing) {
            candidateMap.set(sourceId, {
              chunkId: sourceId,
              score: expandedScore,
              expandedViaCrossRef: true,
            });
          } else if (expandedScore > existing.score) {
            existing.score = expandedScore;
          }
        }
      }
    }

    const finalRanked = Array.from(candidateMap.values())
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const sumA = (a.bm25Score ?? 0) + (a.vectorScore ?? 0);
        const sumB = (b.bm25Score ?? 0) + (b.vectorScore ?? 0);
        return sumB - sumA;
      })
      .slice(0, topK);

    // Build evidence cards with optional parent promotion & token budget
    const cards: RagEvidenceCard[] = [];
    const seenPromotedParents = new Set<string>();
    let usedTokens = 0;

    for (const item of finalRanked) {
      const child = this.chunkById.get(item.chunkId);
      if (!child) continue;

      let chosenChunk = child;
      let parentChunkId = child.parentId;

      if (promoteToParent && child.parentId) {
        const parent = this.chunkById.get(child.parentId);
        if (parent) {
          if (seenPromotedParents.has(parent.chunkId)) {
            continue;
          }
          const fitsBudget =
            maxEvidenceTokens === undefined ||
            usedTokens + parent.tokenEstimate <= maxEvidenceTokens;
          if (fitsBudget || cards.length === 0) {
            chosenChunk = parent;
            parentChunkId = parent.chunkId;
            seenPromotedParents.add(parent.chunkId);
          }
        }
      }

      let excerpt = chosenChunk.text;
      let excerptTokens = estimateTokens(excerpt);

      if (maxEvidenceTokens !== undefined) {
        const remaining = maxEvidenceTokens - usedTokens;
        if (remaining <= 0) {
          break;
        }
        if (excerptTokens > remaining) {
          if (cards.length === 0) {
            excerpt = truncateTextToTokenBudget(excerpt, remaining);
            excerptTokens = estimateTokens(excerpt);
          } else {
            continue;
          }
        }
      }

      usedTokens += excerptTokens;
      const location = resolveLocationForChunk(chosenChunk, this.sourceSpanMap);

      cards.push({
        chunkId: child.chunkId,
        ...(parentChunkId ? { parentChunkId } : {}),
        score: Number(item.score.toFixed(6)),
        ...(item.bm25Score !== undefined
          ? { bm25Score: Number(item.bm25Score.toFixed(6)) }
          : {}),
        ...(item.vectorScore !== undefined
          ? { vectorScore: Number(item.vectorScore.toFixed(6)) }
          : {}),
        expandedViaCrossRef: item.expandedViaCrossRef,
        sectionPath: chosenChunk.sectionPath,
        blockType: chosenChunk.blockType,
        excerpt,
        mdStartLine: chosenChunk.mdStartLine,
        mdEndLine: chosenChunk.mdEndLine,
        ...(location ? { location } : {}),
      });
    }

    return cards;
  }
}
