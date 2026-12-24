import Dexie, { type Table } from "dexie";
import {
  DomainRubricPackSchema,
  NormalizedDocumentSchema,
  PipelineCheckpointSchema,
  ProviderKeyEntrySchema,
  RagSnapshotSchema,
  ReviewResultSchema,
  RevisionTriageSchema,
  VersionDiffItemSchema,
  type DomainRubricPack,
  type NormalizedDocument,
  type PipelineCheckpoint,
  type ProviderKeyEntry,
  type RagSnapshot,
  type ReviewResult,
  type RevisionTriage,
  type VersionDiffItem,
} from "@opendeepreview/core/schemas";
import {
  base64ToBlob,
  blobToBase64,
  decryptWithPassphrase,
  encryptWithPassphrase,
  parseEncryptedEnvelope,
  type EncryptedEnvelope,
} from "./crypto.js";

export * from "./crypto.js";

export type KeyStorageMode = "session" | "vault";
export type EmbeddingModePreference = "bm25-only" | "local-transformers" | "byok-api";

export interface DocumentRecord {
  docId: string;
  sha256: string;
  parentDocId?: string;
  doc: NormalizedDocument;
  blob?: Blob;
  mimeType?: string;
  updatedAt: string;
}

export interface RagIndexRecord {
  docSha256: string;
  snapshot: RagSnapshot;
  updatedAt: string;
}

export interface ReviewRecord {
  reviewId: string;
  docId: string;
  result: ReviewResult;
  updatedAt: string;
}

export interface CheckpointRecord {
  runId: string;
  reviewId: string;
  docId: string;
  checkpoint: PipelineCheckpoint;
  updatedAt: string;
}

export interface RevisionRecord {
  id: string;
  reviewId: string;
  commentId: string;
  triage: RevisionTriage;
}

export interface DiffRecord {
  diffId: string;
  v1ReviewId: string;
  v2DocId?: string;
  items: VersionDiffItem[];
  createdAt: string;
}

export interface CustomRubricRecord {
  id: string;
  rubric: DomainRubricPack;
  updatedAt: string;
}

export interface KeyPoolRecord {
  id: string;
  entry?: ProviderKeyEntry;
  encryptedVault?: EncryptedEnvelope;
  updatedAt: string;
}

export interface VaultMetaRecord {
  id: string;
  keyStorageMode: KeyStorageMode;
  proxyUrl: string;
  embeddingMode: EmbeddingModePreference;
  pyodideEnabled: boolean;
  theme: "light" | "dark";
  updatedAt: string;
}

export class OpenDeepReviewDB extends Dexie {
  documents!: Table<DocumentRecord, string>;
  ragIndexes!: Table<RagIndexRecord, string>;
  reviews!: Table<ReviewRecord, string>;
  checkpoints!: Table<CheckpointRecord, string>;
  revisions!: Table<RevisionRecord, string>;
  diffs!: Table<DiffRecord, string>;
  customRubrics!: Table<CustomRubricRecord, string>;
  keyPool!: Table<KeyPoolRecord, string>;
  vaultMeta!: Table<VaultMetaRecord, string>;

  constructor(name = "opendeepreview_db") {
    super(name);
    this.version(1).stores({
      documents: "docId, sha256, parentDocId",
      ragIndexes: "docSha256",
      reviews: "reviewId, docId",
      checkpoints: "runId, reviewId, docId",
      revisions: "id, reviewId, commentId",
      diffs: "diffId, v1ReviewId",
      customRubrics: "id",
      keyPool: "id",
      vaultMeta: "id",
    });
  }
}

export const db = new OpenDeepReviewDB();

export const SESSION_KEYS_STORAGE_KEY = "odr.session.keys";
export const APP_LOCAL_THEME_KEY = "odr.theme";
export const APP_VAULT_META_ID = "default";
export const ENCRYPTED_VAULT_RECORD_ID = "__encrypted_key_vault__";

export function loadSessionKeys(): ProviderKeyEntry[] {
  if (typeof sessionStorage === "undefined") return [];
  try {
    const raw = sessionStorage.getItem(SESSION_KEYS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => ProviderKeyEntrySchema.parse(item));
  } catch {
    return [];
  }
}

export function saveSessionKeys(keys: readonly ProviderKeyEntry[]): void {
  if (typeof sessionStorage === "undefined") return;
  sessionStorage.setItem(SESSION_KEYS_STORAGE_KEY, JSON.stringify(keys));
}

export function clearSessionKeys(): void {
  if (typeof sessionStorage === "undefined") return;
  sessionStorage.removeItem(SESSION_KEYS_STORAGE_KEY);
}

export async function getVaultMeta(
  targetDb: OpenDeepReviewDB = db,
): Promise<VaultMetaRecord> {
  const existing = await targetDb.vaultMeta.get(APP_VAULT_META_ID);
  if (existing) return existing;
  return {
    id: APP_VAULT_META_ID,
    keyStorageMode: "session",
    proxyUrl: import.meta.env.VITE_DEFAULT_PROXY_URL ?? "",
    embeddingMode: "bm25-only",
    pyodideEnabled: false,
    theme: "light",
    updatedAt: new Date().toISOString(),
  };
}

export async function saveVaultMeta(
  partial: Partial<Omit<VaultMetaRecord, "id" | "updatedAt">>,
  targetDb: OpenDeepReviewDB = db,
): Promise<VaultMetaRecord> {
  const current = await getVaultMeta(targetDb);
  const next: VaultMetaRecord = {
    ...current,
    ...partial,
    id: APP_VAULT_META_ID,
    updatedAt: new Date().toISOString(),
  };
  await targetDb.vaultMeta.put(next);
  return next;
}

export async function hasEncryptedVault(
  targetDb: OpenDeepReviewDB = db,
): Promise<boolean> {
  const record = await targetDb.keyPool.get(ENCRYPTED_VAULT_RECORD_ID);
  return Boolean(record?.encryptedVault);
}

export async function saveVaultKeys(
  keys: readonly ProviderKeyEntry[],
  passphrase: string,
  targetDb: OpenDeepReviewDB = db,
  iterations?: number,
): Promise<EncryptedEnvelope> {
  const validated = keys.map((k) => ProviderKeyEntrySchema.parse(k));
  const envelope = await encryptWithPassphrase(
    JSON.stringify(validated),
    passphrase,
    iterations,
  );
  await targetDb.keyPool.clear();
  await targetDb.keyPool.put({
    id: ENCRYPTED_VAULT_RECORD_ID,
    encryptedVault: envelope,
    updatedAt: new Date().toISOString(),
  });
  await saveVaultMeta({ keyStorageMode: "vault" }, targetDb);
  return envelope;
}

export async function unlockVaultKeys(
  passphrase: string,
  targetDb: OpenDeepReviewDB = db,
): Promise<ProviderKeyEntry[]> {
  const record = await targetDb.keyPool.get(ENCRYPTED_VAULT_RECORD_ID);
  if (!record?.encryptedVault) {
    return [];
  }
  const plaintext = await decryptWithPassphrase(record.encryptedVault, passphrase);
  const parsed = JSON.parse(plaintext) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("Corrupted key vault payload.");
  }
  return parsed.map((item) => ProviderKeyEntrySchema.parse(item));
}

export async function clearEncryptedVault(
  targetDb: OpenDeepReviewDB = db,
): Promise<void> {
  await targetDb.keyPool.clear();
}

export async function saveDocumentRecord(
  doc: NormalizedDocument,
  blob?: Blob,
  mimeType?: string,
  targetDb: OpenDeepReviewDB = db,
): Promise<void> {
  await targetDb.documents.put({
    docId: doc.docId,
    sha256: doc.sha256,
    ...(doc.parentDocId ? { parentDocId: doc.parentDocId } : {}),
    doc,
    ...(blob ? { blob } : {}),
    ...(mimeType ? { mimeType } : blob?.type ? { mimeType: blob.type } : {}),
    updatedAt: new Date().toISOString(),
  });
}

export async function saveRevisionTriage(
  triage: RevisionTriage,
  targetDb: OpenDeepReviewDB = db,
): Promise<void> {
  const parsed = RevisionTriageSchema.parse(triage);
  await targetDb.revisions.put({
    id: `${parsed.reviewId}:${parsed.commentId}`,
    reviewId: parsed.reviewId,
    commentId: parsed.commentId,
    triage: parsed,
  });
}

export async function getRevisionsForReview(
  reviewId: string,
  targetDb: OpenDeepReviewDB = db,
): Promise<RevisionTriage[]> {
  const rows = await targetDb.revisions.where("reviewId").equals(reviewId).toArray();
  return rows.map((r) => r.triage);
}

export interface BackupDocumentPayload {
  doc: NormalizedDocument;
  blobB64: string;
  mimeType?: string;
}

export interface BackupInnerPayload {
  version: 1;
  exportedAt: string;
  documents: BackupDocumentPayload[];
  ragSnapshots: RagSnapshot[];
  reviews: ReviewResult[];
  checkpoints: PipelineCheckpoint[];
  revisions: RevisionTriage[];
  diffs: VersionDiffItem[];
  customRubrics: DomainRubricPack[];
  keyPool?: ProviderKeyEntry[];
}

function parseBackupInnerPayload(raw: unknown): BackupInnerPayload {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Backup payload must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.exportedAt !== "string") {
    throw new Error("Unsupported backup payload version.");
  }
  const rawDocs = Array.isArray(obj.documents) ? obj.documents : [];
  const documents: BackupDocumentPayload[] = rawDocs.map((item) => {
    const rec = (item ?? {}) as Record<string, unknown>;
    return {
      doc: NormalizedDocumentSchema.parse(rec.doc),
      blobB64: typeof rec.blobB64 === "string" ? rec.blobB64 : "",
      ...(typeof rec.mimeType === "string" ? { mimeType: rec.mimeType } : {}),
    };
  });

  const ragSnapshots = (Array.isArray(obj.ragSnapshots) ? obj.ragSnapshots : []).map(
    (s) => RagSnapshotSchema.parse(s),
  );
  const reviews = (Array.isArray(obj.reviews) ? obj.reviews : []).map((r) =>
    ReviewResultSchema.parse(r),
  );
  const checkpoints = (Array.isArray(obj.checkpoints) ? obj.checkpoints : []).map(
    (c) => PipelineCheckpointSchema.parse(c),
  );
  const revisions = (Array.isArray(obj.revisions) ? obj.revisions : []).map((t) =>
    RevisionTriageSchema.parse(t),
  );
  const diffs = (Array.isArray(obj.diffs) ? obj.diffs : []).map((d) =>
    VersionDiffItemSchema.parse(d),
  );
  const customRubrics = (
    Array.isArray(obj.customRubrics) ? obj.customRubrics : []
  ).map((r) => DomainRubricPackSchema.parse(r));
  const keyPool = Array.isArray(obj.keyPool)
    ? obj.keyPool.map((k) => ProviderKeyEntrySchema.parse(k))
    : undefined;

  return {
    version: 1,
    exportedAt: obj.exportedAt,
    documents,
    ragSnapshots,
    reviews,
    checkpoints,
    revisions,
    diffs,
    customRubrics,
    ...(keyPool ? { keyPool } : {}),
  };
}

export interface ExportBackupOptions {
  includeKeys?: boolean;
  unlockedKeys?: readonly ProviderKeyEntry[];
  targetDb?: OpenDeepReviewDB;
  iterations?: number;
}

export async function exportEncryptedBackup(
  passphrase: string,
  options?: ExportBackupOptions,
): Promise<EncryptedEnvelope> {
  const targetDb = options?.targetDb ?? db;

  const docRows = await targetDb.documents.toArray();
  const documents = await Promise.all(
    docRows.map(async (row) => {
      const blobB64 = row.blob ? await blobToBase64(row.blob) : "";
      return {
        doc: row.doc,
        blobB64,
        ...(row.mimeType ? { mimeType: row.mimeType } : {}),
      };
    }),
  );

  const ragSnapshots = (await targetDb.ragIndexes.toArray()).map((r) => r.snapshot);
  const reviews = (await targetDb.reviews.toArray()).map((r) => r.result);
  const checkpoints = (await targetDb.checkpoints.toArray()).map((c) => c.checkpoint);
  const revisions = (await targetDb.revisions.toArray()).map((r) => r.triage);
  const diffRows = await targetDb.diffs.toArray();
  const diffs = diffRows.flatMap((d) => d.items);
  const customRubrics = (await targetDb.customRubrics.toArray()).map((r) => r.rubric);

  let keyPool: ProviderKeyEntry[] | undefined;
  if (options?.includeKeys) {
    if (options.unlockedKeys && options.unlockedKeys.length > 0) {
      keyPool = options.unlockedKeys.map((k) => ({ ...k }));
    } else {
      const sessionKeys = loadSessionKeys();
      if (sessionKeys.length > 0) {
        keyPool = sessionKeys;
      } else {
        const vaultRecord = await targetDb.keyPool.get(ENCRYPTED_VAULT_RECORD_ID);
        if (vaultRecord?.encryptedVault) {
          try {
            keyPool = await unlockVaultKeys(passphrase, targetDb);
          } catch {
            keyPool = undefined;
          }
        }
      }
    }
  }

  const payload: BackupInnerPayload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    documents,
    ragSnapshots,
    reviews,
    checkpoints,
    revisions,
    diffs,
    customRubrics,
    ...(keyPool ? { keyPool } : {}),
  };

  const validated = parseBackupInnerPayload(payload);
  return encryptWithPassphrase(
    JSON.stringify(validated),
    passphrase,
    options?.iterations,
  );
}

export interface ImportBackupResult {
  documentsRestored: number;
  ragSnapshotsRestored: number;
  reviewsRestored: number;
  checkpointsRestored: number;
  revisionsRestored: number;
  diffsRestored: number;
  customRubricsRestored: number;
  keysRestored: number;
  restoredKeys: ProviderKeyEntry[];
}

export async function importEncryptedBackup(
  envelopeOrJson: EncryptedEnvelope | string,
  passphrase: string,
  targetDb: OpenDeepReviewDB = db,
): Promise<ImportBackupResult> {
  const envelopeParsed = parseEncryptedEnvelope(
    typeof envelopeOrJson === "string"
      ? (JSON.parse(envelopeOrJson) as unknown)
      : envelopeOrJson,
  );
  const plaintext = await decryptWithPassphrase(envelopeParsed, passphrase);
  const payload = parseBackupInnerPayload(JSON.parse(plaintext) as unknown);

  const now = new Date().toISOString();

  await targetDb.transaction(
    "rw",
    [
      targetDb.documents,
      targetDb.ragIndexes,
      targetDb.reviews,
      targetDb.checkpoints,
      targetDb.revisions,
      targetDb.diffs,
      targetDb.customRubrics,
    ],
    async () => {
      for (const item of payload.documents) {
        const mime =
          item.mimeType ??
          (item.doc.format === "pdf"
            ? "application/pdf"
            : "application/octet-stream");
        const blob = item.blobB64 ? base64ToBlob(item.blobB64, mime) : undefined;
        await targetDb.documents.put({
          docId: item.doc.docId,
          sha256: item.doc.sha256,
          ...(item.doc.parentDocId ? { parentDocId: item.doc.parentDocId } : {}),
          doc: item.doc,
          ...(blob ? { blob } : {}),
          mimeType: mime,
          updatedAt: now,
        });
      }

      for (const snap of payload.ragSnapshots) {
        await targetDb.ragIndexes.put({
          docSha256: snap.docSha256,
          snapshot: snap,
          updatedAt: now,
        });
      }

      for (const rev of payload.reviews) {
        await targetDb.reviews.put({
          reviewId: rev.reviewId,
          docId: rev.docId,
          result: rev,
          updatedAt: now,
        });
      }

      for (const cp of payload.checkpoints) {
        await targetDb.checkpoints.put({
          runId: cp.runId,
          reviewId: cp.reviewId,
          docId: cp.docId,
          checkpoint: cp,
          updatedAt: now,
        });
      }

      for (const tri of payload.revisions) {
        await targetDb.revisions.put({
          id: `${tri.reviewId}:${tri.commentId}`,
          reviewId: tri.reviewId,
          commentId: tri.commentId,
          triage: tri,
        });
      }

      // Group diffs by v1ReviewId
      const groupedDiffs = new Map<string, VersionDiffItem[]>();
      for (const diffItem of payload.diffs) {
        const list = groupedDiffs.get(diffItem.v1ReviewId) ?? [];
        list.push(diffItem);
        groupedDiffs.set(diffItem.v1ReviewId, list);
      }
      for (const [v1ReviewId, items] of groupedDiffs.entries()) {
        await targetDb.diffs.put({
          diffId: `diff_${v1ReviewId}`,
          v1ReviewId,
          items,
          createdAt: now,
        });
      }

      for (const rubric of payload.customRubrics) {
        await targetDb.customRubrics.put({
          id: rubric.id,
          rubric,
          updatedAt: now,
        });
      }
    },
  );

  const restoredKeys = payload.keyPool ?? [];
  if (restoredKeys.length > 0) {
    saveSessionKeys(restoredKeys);
  }

  return {
    documentsRestored: payload.documents.length,
    ragSnapshotsRestored: payload.ragSnapshots.length,
    reviewsRestored: payload.reviews.length,
    checkpointsRestored: payload.checkpoints.length,
    revisionsRestored: payload.revisions.length,
    diffsRestored: payload.diffs.length,
    customRubricsRestored: payload.customRubrics.length,
    keysRestored: restoredKeys.length,
    restoredKeys,
  };
}

export async function panicWipe(targetDb: OpenDeepReviewDB = db): Promise<void> {
  await Promise.all(targetDb.tables.map((table) => table.clear()));

  if (typeof sessionStorage !== "undefined") {
    const keysToRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith("odr.")) keysToRemove.push(k);
    }
    for (const k of keysToRemove) sessionStorage.removeItem(k);
  }

  if (typeof localStorage !== "undefined") {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith("odr.")) keysToRemove.push(k);
    }
    for (const k of keysToRemove) localStorage.removeItem(k);
  }

  if (typeof caches !== "undefined") {
    try {
      const cacheKeys = await caches.keys();
      await Promise.all(cacheKeys.map((k) => caches.delete(k)));
    } catch {
      // Ignore environments where CacheStorage is restricted
    }
  }
}
