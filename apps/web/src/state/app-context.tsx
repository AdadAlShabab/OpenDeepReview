import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { BUILT_IN_RUBRICS } from "@opendeepreview/core/rubrics";
import type {
  ContextMode,
  DomainProfileOrCustom,
  DomainRubricPack,
  NormalizedDocument,
  PipelineCheckpoint,
  ProviderKeyEntry,
  ReviewResult,
  Topology,
} from "@opendeepreview/core/schemas";
import type { FetchLike } from "@opendeepreview/core/providers";
import {
  APP_LOCAL_THEME_KEY,
  clearEncryptedVault,
  clearSessionKeys,
  db,
  getVaultMeta,
  hasEncryptedVault,
  loadSessionKeys,
  panicWipe,
  saveDocumentRecord,
  saveSessionKeys,
  saveVaultKeys,
  saveVaultMeta,
  unlockVaultKeys,
  type CheckpointRecord,
  type DocumentRecord,
  type EmbeddingModePreference,
  type KeyStorageMode,
  type ReviewRecord,
} from "../db/index.js";
import {
  executeOrResumeReview,
  probeProviderKey,
} from "./review-coordinator.js";
import { ingestFilesViaWorker } from "./worker-clients.js";

export interface ActiveRunStatus {
  running: boolean;
  stage: string;
  message: string;
  error?: string;
}

export interface AppContextValue {
  ready: boolean;
  keys: ProviderKeyEntry[];
  keyStorageMode: KeyStorageMode;
  vaultLocked: boolean;
  vaultExists: boolean;
  proxyUrl: string;
  embeddingMode: EmbeddingModePreference;
  pyodideEnabled: boolean;
  theme: "light" | "dark";
  customRubrics: DomainRubricPack[];
  allRubrics: DomainRubricPack[];
  documents: DocumentRecord[];
  reviews: ReviewRecord[];
  checkpoints: CheckpointRecord[];
  runStatus: ActiveRunStatus;
  settingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
  toggleTheme: () => Promise<void>;
  updateSettings: (partial: {
    proxyUrl?: string;
    embeddingMode?: EmbeddingModePreference;
    pyodideEnabled?: boolean;
  }) => Promise<void>;
  saveKeys: (nextKeys: ProviderKeyEntry[], passphrase?: string) => Promise<void>;
  switchKeyStorageMode: (mode: KeyStorageMode, passphrase?: string) => Promise<void>;
  unlockVault: (passphrase: string) => Promise<boolean>;
  lockVault: () => void;
  probeKeyEntry: (keyId: string) => Promise<{ ok: boolean; latencyMs: number; error?: string }>;
  saveCustomRubric: (rubric: DomainRubricPack) => Promise<void>;
  deleteCustomRubric: (id: string) => Promise<void>;
  ingestAndSaveFiles: (
    files: Array<{
      data: Uint8Array | ArrayBuffer | string;
      fileName: string;
      mimeType?: string;
      blob?: Blob;
      title?: string;
    }>,
    bundleTitle?: string,
  ) => Promise<NormalizedDocument>;
  startReview: (params: {
    doc: NormalizedDocument;
    topology: Topology;
    domainProfile: DomainProfileOrCustom;
    requestedContextMode: ContextMode;
    customContext?: string;
    existingCheckpoint?: PipelineCheckpoint;
    fetchImpl?: FetchLike;
  }) => Promise<ReviewResult>;
  deleteDocumentAndData: (docId: string) => Promise<void>;
  deleteCheckpoint: (runId: string) => Promise<void>;
  refreshAllFromDb: () => Promise<void>;
  executePanicWipe: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [keys, setKeys] = useState<ProviderKeyEntry[]>(() => loadSessionKeys());
  const [keyStorageMode, setKeyStorageMode] = useState<KeyStorageMode>("session");
  const [vaultExists, setVaultExists] = useState(false);
  const [vaultLocked, setVaultLocked] = useState(false);
  const [vaultPassphrase, setVaultPassphrase] = useState<string | null>(null);
  const vaultPassphraseRef = useRef<string | null>(null);
  const [proxyUrl, setProxyUrl] = useState<string>(
    import.meta.env.VITE_DEFAULT_PROXY_URL ?? "",
  );
  const [embeddingMode, setEmbeddingMode] =
    useState<EmbeddingModePreference>("bm25-only");
  const [pyodideEnabled, setPyodideEnabled] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [customRubrics, setCustomRubrics] = useState<DomainRubricPack[]>([]);
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [reviews, setReviews] = useState<ReviewRecord[]>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointRecord[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [runStatus, setRunStatus] = useState<ActiveRunStatus>({
    running: false,
    stage: "",
    message: "",
  });

  const applyThemeClass = useCallback((nextTheme: "light" | "dark") => {
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("dark", nextTheme === "dark");
    }
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(APP_LOCAL_THEME_KEY, nextTheme);
    }
  }, []);

  const refreshAllFromDb = useCallback(async () => {
    const [meta, vaultPresent, docRows, revRows, cpRows, rubricRows] =
      await Promise.all([
        getVaultMeta(),
        hasEncryptedVault(),
        db.documents.toArray(),
        db.reviews.toArray(),
        db.checkpoints.toArray(),
        db.customRubrics.toArray(),
      ]);

    const storedTheme =
      typeof localStorage !== "undefined"
        ? (localStorage.getItem(APP_LOCAL_THEME_KEY) as "light" | "dark" | null)
        : null;
    const resolvedTheme = storedTheme ?? meta.theme ?? "light";

    setKeyStorageMode(meta.keyStorageMode);
    setVaultExists(vaultPresent);
    setVaultLocked(
      meta.keyStorageMode === "vault" &&
        vaultPresent &&
        !vaultPassphraseRef.current,
    );
    setProxyUrl(meta.proxyUrl ?? import.meta.env.VITE_DEFAULT_PROXY_URL ?? "");
    setEmbeddingMode(meta.embeddingMode);
    setPyodideEnabled(meta.pyodideEnabled);
    setTheme(resolvedTheme);
    applyThemeClass(resolvedTheme);

    docRows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    revRows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    cpRows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    setDocuments(docRows);
    setReviews(revRows);
    setCheckpoints(cpRows);
    setCustomRubrics(rubricRows.map((r) => r.rubric));

    if (meta.keyStorageMode === "session") {
      setKeys(loadSessionKeys());
    }
  }, [applyThemeClass]);

  useEffect(() => {
    void refreshAllFromDb().finally(() => setReady(true));
  }, [refreshAllFromDb]);

  const toggleTheme = useCallback(async () => {
    const next: "light" | "dark" = theme === "dark" ? "light" : "dark";
    setTheme(next);
    applyThemeClass(next);
    await saveVaultMeta({ theme: next });
  }, [applyThemeClass, theme]);

  const updateSettings = useCallback(
    async (partial: {
      proxyUrl?: string;
      embeddingMode?: EmbeddingModePreference;
      pyodideEnabled?: boolean;
    }) => {
      if (partial.proxyUrl !== undefined) setProxyUrl(partial.proxyUrl);
      if (partial.embeddingMode !== undefined) {
        setEmbeddingMode(partial.embeddingMode);
      }
      if (partial.pyodideEnabled !== undefined) {
        setPyodideEnabled(partial.pyodideEnabled);
      }
      await saveVaultMeta(partial);
    },
    [],
  );

  const saveKeys = useCallback(
    async (nextKeys: ProviderKeyEntry[], passphrase?: string) => {
      if (keyStorageMode === "vault") {
        const activePass = passphrase ?? vaultPassphrase ?? vaultPassphraseRef.current;
        if (!activePass) {
          throw new Error("Unlock or provide a vault passphrase to save keys.");
        }
        await saveVaultKeys(nextKeys, activePass);
        vaultPassphraseRef.current = activePass;
        setKeys(nextKeys);
        setVaultPassphrase(activePass);
        setVaultExists(true);
        setVaultLocked(false);
        clearSessionKeys();
      } else {
        setKeys(nextKeys);
        saveSessionKeys(nextKeys);
      }
    },
    [keyStorageMode, vaultPassphrase],
  );

  const switchKeyStorageMode = useCallback(
    async (mode: KeyStorageMode, passphrase?: string) => {
      if (mode === "vault") {
        if (!passphrase) {
          throw new Error("Passphrase is required to enable encrypted device vault.");
        }
        await saveVaultKeys(keys, passphrase);
        vaultPassphraseRef.current = passphrase;
        setVaultPassphrase(passphrase);
        setVaultExists(true);
        setVaultLocked(false);
        setKeyStorageMode("vault");
        clearSessionKeys();
      } else {
        await clearEncryptedVault();
        await saveVaultMeta({ keyStorageMode: "session" });
        setKeyStorageMode("session");
        vaultPassphraseRef.current = null;
        setVaultPassphrase(null);
        setVaultExists(false);
        setVaultLocked(false);
        saveSessionKeys(keys);
      }
    },
    [keys],
  );

  const unlockVault = useCallback(async (passphrase: string): Promise<boolean> => {
    try {
      const unlocked = await unlockVaultKeys(passphrase);
      vaultPassphraseRef.current = passphrase;
      setKeys(unlocked);
      setVaultPassphrase(passphrase);
      setVaultLocked(false);
      return true;
    } catch {
      return false;
    }
  }, []);

  const lockVault = useCallback(() => {
    setKeys([]);
    vaultPassphraseRef.current = null;
    setVaultPassphrase(null);
    if (vaultExists) {
      setVaultLocked(true);
    }
  }, [vaultExists]);

  const probeKeyEntry = useCallback(
    async (keyId: string) => {
      const target = keys.find((k) => k.id === keyId);
      if (!target) {
        return { ok: false, latencyMs: 0, error: "Key not found" };
      }
      const res = await probeProviderKey({
        key: target,
        proxyBaseUrl: proxyUrl,
      });
      const updated = keys.map((k) =>
        k.id === keyId
          ? {
              ...k,
              lastProbeAt: new Date().toISOString(),
              lastProbeLatencyMs: res.latencyMs,
              circuitState: res.ok
                ? ("HEALTHY" as const)
                : res.httpStatus === 401 || res.httpStatus === 403
                  ? ("DISABLED_AUTH" as const)
                  : k.circuitState,
            }
          : k,
      );
      await saveKeys(updated);
      return {
        ok: res.ok,
        latencyMs: res.latencyMs,
        error: res.error,
      };
    },
    [keys, proxyUrl, saveKeys],
  );

  const saveCustomRubric = useCallback(async (rubric: DomainRubricPack) => {
    await db.customRubrics.put({
      id: rubric.id,
      rubric,
      updatedAt: new Date().toISOString(),
    });
    const rows = await db.customRubrics.toArray();
    setCustomRubrics(rows.map((r) => r.rubric));
  }, []);

  const deleteCustomRubric = useCallback(async (id: string) => {
    await db.customRubrics.delete(id);
    const rows = await db.customRubrics.toArray();
    setCustomRubrics(rows.map((r) => r.rubric));
  }, []);

  const ingestAndSaveFiles = useCallback(
    async (
      files: Array<{
        data: Uint8Array | ArrayBuffer | string;
        fileName: string;
        mimeType?: string;
        blob?: Blob;
        title?: string;
      }>,
      bundleTitle?: string,
    ): Promise<NormalizedDocument> => {
      setRunStatus({
        running: true,
        stage: "INGEST",
        message: `Parsing ${files.length} file(s) off-thread...`,
      });
      try {
        const doc = await ingestFilesViaWorker(files, {
          bundleTitle,
          onProgress: (message) =>
            setRunStatus({ running: true, stage: "INGEST", message }),
        });

        const primaryBlob =
          files[0]?.blob ??
          (typeof files[0]?.data === "string"
            ? new Blob([files[0].data], { type: files[0].mimeType ?? "text/plain" })
            : files[0]?.data
              ? new Blob([new Uint8Array(files[0].data).slice().buffer], {
                  type:
                    files[0].mimeType ??
                    (doc.format === "pdf"
                      ? "application/pdf"
                      : "application/octet-stream"),
                })
              : undefined);

        await saveDocumentRecord(doc, primaryBlob, files[0]?.mimeType);
        await refreshAllFromDb();
        setRunStatus({ running: false, stage: "", message: "" });
        return doc;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setRunStatus({ running: false, stage: "ERROR", message: msg, error: msg });
        throw err;
      }
    },
    [refreshAllFromDb],
  );

  const startReview = useCallback(
    async (params: {
      doc: NormalizedDocument;
      topology: Topology;
      domainProfile: DomainProfileOrCustom;
      requestedContextMode: ContextMode;
      customContext?: string;
      existingCheckpoint?: PipelineCheckpoint;
      fetchImpl?: FetchLike;
    }): Promise<ReviewResult> => {
      setRunStatus({
        running: true,
        stage: "STARTING",
        message: "Initializing multi-agent review pipeline...",
      });
      try {
        const result = await executeOrResumeReview({
          doc: params.doc,
          keys,
          topology: params.topology,
          domainProfile: params.domainProfile,
          requestedContextMode: params.requestedContextMode,
          customContext: params.customContext,
          customRubrics,
          embeddingMode,
          pyodideEnabled,
          proxyBaseUrl: proxyUrl,
          existingCheckpoint: params.existingCheckpoint,
          fetchImpl: params.fetchImpl,
          onStageProgress: (info) =>
            setRunStatus({
              running: true,
              stage: info.stage,
              message: info.message,
            }),
        });
        await refreshAllFromDb();
        setRunStatus({ running: false, stage: "COMPLETED", message: "Review complete." });
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setRunStatus({ running: false, stage: "FAILED", message: msg, error: msg });
        await refreshAllFromDb();
        throw err;
      }
    },
    [customRubrics, embeddingMode, keys, proxyUrl, pyodideEnabled, refreshAllFromDb],
  );

  const deleteDocumentAndData = useCallback(
    async (docId: string) => {
      await db.documents.delete(docId);
      await db.reviews.where("docId").equals(docId).delete();
      await db.checkpoints.where("docId").equals(docId).delete();
      await refreshAllFromDb();
    },
    [refreshAllFromDb],
  );

  const deleteCheckpoint = useCallback(
    async (runId: string) => {
      await db.checkpoints.delete(runId);
      await refreshAllFromDb();
    },
    [refreshAllFromDb],
  );

  const executePanicWipe = useCallback(async () => {
    await panicWipe();
    setKeys([]);
    vaultPassphraseRef.current = null;
    setVaultPassphrase(null);
    setVaultExists(false);
    setVaultLocked(false);
    setKeyStorageMode("session");
    setProxyUrl(import.meta.env.VITE_DEFAULT_PROXY_URL ?? "");
    setEmbeddingMode("bm25-only");
    setPyodideEnabled(false);
    setCustomRubrics([]);
    setDocuments([]);
    setReviews([]);
    setCheckpoints([]);
    setRunStatus({ running: false, stage: "", message: "" });
  }, []);

  const allRubrics = useMemo(
    () => [...BUILT_IN_RUBRICS, ...customRubrics],
    [customRubrics],
  );

  const value = useMemo<AppContextValue>(
    () => ({
      ready,
      keys,
      keyStorageMode,
      vaultLocked,
      vaultExists,
      proxyUrl,
      embeddingMode,
      pyodideEnabled,
      theme,
      customRubrics,
      allRubrics,
      documents,
      reviews,
      checkpoints,
      runStatus,
      settingsOpen,
      setSettingsOpen,
      toggleTheme,
      updateSettings,
      saveKeys,
      switchKeyStorageMode,
      unlockVault,
      lockVault,
      probeKeyEntry,
      saveCustomRubric,
      deleteCustomRubric,
      ingestAndSaveFiles,
      startReview,
      deleteDocumentAndData,
      deleteCheckpoint,
      refreshAllFromDb,
      executePanicWipe,
    }),
    [
      ready,
      keys,
      keyStorageMode,
      vaultLocked,
      vaultExists,
      proxyUrl,
      embeddingMode,
      pyodideEnabled,
      theme,
      customRubrics,
      allRubrics,
      documents,
      reviews,
      checkpoints,
      runStatus,
      settingsOpen,
      toggleTheme,
      updateSettings,
      saveKeys,
      switchKeyStorageMode,
      unlockVault,
      lockVault,
      probeKeyEntry,
      saveCustomRubric,
      deleteCustomRubric,
      ingestAndSaveFiles,
      startReview,
      deleteDocumentAndData,
      deleteCheckpoint,
      refreshAllFromDb,
      executePanicWipe,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useAppContext(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error("useAppContext must be used inside <AppProvider>");
  }
  return ctx;
}
