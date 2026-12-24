import { useState, type ChangeEvent } from "react";
import {
  PROVIDER_CATALOG,
  getProviderCatalogEntry,
} from "@opendeepreview/core/providers";
import type {
  PrivacyTier,
  ProviderId,
  ProviderKeyEntry,
} from "@opendeepreview/core/schemas";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  KeyRound,
  Lock,
  Plus,
  ShieldAlert,
  Trash2,
  Unlock,
  Upload,
  X,
} from "lucide-react";
import {
  exportEncryptedBackup,
  importEncryptedBackup,
  type EmbeddingModePreference,
} from "../../db/index.js";
import { useAppContext } from "../../state/app-context.js";
import { triggerBrowserDownload } from "../../state/exports.js";
import { createKeyPoolEntry } from "../../state/review-coordinator.js";

const PRIVACY_BADGE_MAP: Record<
  PrivacyTier,
  { label: string; className: string }
> = {
  LOCAL_PRIVATE: {
    label: "LOCAL PRIVATE",
    className:
      "bg-emerald-100 text-emerald-900 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-200 dark:border-emerald-800",
  },
  ZERO_RETENTION: {
    label: "ZERO RETENTION",
    className:
      "bg-sky-100 text-sky-900 border-sky-300 dark:bg-sky-950/60 dark:text-sky-200 dark:border-sky-800",
  },
  MAY_TRAIN: {
    label: "MAY TRAIN",
    className:
      "bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800",
  },
  USER_CUSTOM: {
    label: "USER CUSTOM",
    className:
      "bg-stone-100 text-stone-800 border-stone-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700",
  },
};

export function SettingsModal() {
  const {
    settingsOpen,
    setSettingsOpen,
    keys,
    keyStorageMode,
    vaultLocked,
    proxyUrl,
    embeddingMode,
    pyodideEnabled,
    saveKeys,
    switchKeyStorageMode,
    unlockVault,
    lockVault,
    probeKeyEntry,
    updateSettings,
    refreshAllFromDb,
    executePanicWipe,
  } = useAppContext();

  const [provider, setProvider] = useState<ProviderId>("openrouter");
  const [label, setLabel] = useState("");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [modelInput, setModelInput] = useState("openrouter/free");
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [useProxyInput, setUseProxyInput] = useState(false);

  const [probeStatus, setProbeStatus] = useState<
    Record<string, { loading: boolean; ok?: boolean; latencyMs?: number; error?: string }>
  >({});

  const [vaultPassInput, setVaultPassInput] = useState("");
  const [vaultMsg, setVaultMsg] = useState<string | null>(null);

  const [backupPassphrase, setBackupPassphrase] = useState("");
  const [backupIncludeKeys, setBackupIncludeKeys] = useState(false);
  const [backupStatus, setBackupStatus] = useState<string | null>(null);

  const [confirmWipe, setConfirmWipe] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  if (!settingsOpen) return null;

  const selectedCatalog = getProviderCatalogEntry(provider);

  const handleProviderChange = (nextProvider: ProviderId) => {
    setProvider(nextProvider);
    const cat = getProviderCatalogEntry(nextProvider);
    setModelInput(cat?.defaultModels[0]?.id ?? "");
    setBaseUrlInput(nextProvider === "custom" ? cat?.defaultBaseUrl ?? "" : "");
    setUseProxyInput(cat?.requiresProxyByDefault ?? false);
  };

  const handleAddKey = async () => {
    setStatusError(null);
    if (!apiKeyInput.trim() && provider !== "ollama" && provider !== "lm-studio") {
      setStatusError("Please enter an API key (or choose Ollama/LM Studio for local keyless inference).");
      return;
    }
    try {
      const entry = createKeyPoolEntry({
        provider,
        label: label || undefined,
        apiKey: apiKeyInput.trim() || "local",
        model: modelInput.trim() || undefined,
        baseUrl: baseUrlInput.trim() || undefined,
        priority: keys.length + 1,
        useProxy: useProxyInput,
      });
      await saveKeys([...keys, entry], vaultPassInput || undefined);
      setApiKeyInput("");
      setLabel("");
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteKey = async (id: string) => {
    const next = keys
      .filter((k) => k.id !== id)
      .map((k, idx) => ({ ...k, priority: idx + 1 }));
    await saveKeys(next);
  };

  const handleToggleKey = async (id: string) => {
    const next = keys.map((k) =>
      k.id === id ? { ...k, enabled: !k.enabled } : k,
    );
    await saveKeys(next);
  };

  const handleMovePriority = async (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= keys.length) return;
    const copy = [...keys];
    const [moved] = copy.splice(index, 1);
    copy.splice(targetIdx, 0, moved);
    const reprioritized: ProviderKeyEntry[] = copy.map((k, i) => ({
      ...k,
      priority: i + 1,
    }));
    await saveKeys(reprioritized);
  };

  const handleTestKey = async (id: string) => {
    setProbeStatus((prev) => ({ ...prev, [id]: { loading: true } }));
    const res = await probeKeyEntry(id);
    setProbeStatus((prev) => ({
      ...prev,
      [id]: { loading: false, ok: res.ok, latencyMs: res.latencyMs, error: res.error },
    }));
  };

  const handleExportBackup = async () => {
    setBackupStatus(null);
    if (!backupPassphrase.trim()) {
      setBackupStatus("Enter a backup passphrase before exporting.");
      return;
    }
    try {
      const envelope = await exportEncryptedBackup(backupPassphrase, {
        includeKeys: backupIncludeKeys,
        unlockedKeys: keys,
      });
      triggerBrowserDownload(
        `opendeepreview-backup-${new Date().toISOString().slice(0, 10)}.odr-backup.json`,
        JSON.stringify(envelope, null, 2),
        "application/json",
      );
      setBackupStatus("Encrypted .odr-backup.json exported.");
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportBackup = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBackupStatus(null);
    if (!backupPassphrase.trim()) {
      setBackupStatus("Enter the backup passphrase first to decrypt.");
      e.target.value = "";
      return;
    }
    try {
      const text = await file.text();
      const summary = await importEncryptedBackup(text, backupPassphrase);
      let restoredToVaultWithBackupPass = false;
      if (summary.restoredKeys.length > 0) {
        if (keyStorageMode === "vault" && vaultLocked) {
          const vaultPass = vaultPassInput.trim();
          if (vaultPass) {
            await saveKeys(summary.restoredKeys, vaultPass);
          } else {
            await saveKeys(summary.restoredKeys, backupPassphrase);
            restoredToVaultWithBackupPass = true;
          }
        } else {
          await saveKeys(summary.restoredKeys);
        }
      }
      await refreshAllFromDb();
      setBackupStatus(
        `Restored ${summary.documentsRestored} doc(s), ${summary.reviewsRestored} review(s), ${summary.revisionsRestored} triage item(s)${
          summary.restoredKeys.length > 0
            ? `, ${summary.restoredKeys.length} key(s)${
                restoredToVaultWithBackupPass
                  ? " (vault unlocked and encrypted with backup passphrase)"
                  : ""
              }`
            : ""
        }.`,
      );
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : String(err));
    } finally {
      e.target.value = "";
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Key Pool, Privacy & Vault Settings"
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/60 p-4 backdrop-blur-xs"
    >
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-stone-200 px-6 py-4 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <KeyRound className="h-5 w-5 text-stone-700 dark:text-amber-400" />
            <h2 className="text-base font-semibold">
              BYOK Key Pool, Proxy &amp; Local Vault
            </h2>
          </div>
          <button
            type="button"
            onClick={() => setSettingsOpen(false)}
            aria-label="Close settings"
            className="rounded-lg p-1.5 text-stone-500 hover:bg-stone-100 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-6 overflow-y-auto p-6">
          {statusError && (
            <div className="rounded-lg border border-rose-300 bg-rose-50 px-4 py-2.5 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200">
              {statusError}
            </div>
          )}

          {/* Vault Lock / Storage Mode */}
          <section className="rounded-xl border border-stone-200 bg-stone-50/70 p-4 dark:border-slate-800 dark:bg-slate-800/50">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold">Key Storage Mode</h3>
                <p className="text-xs text-stone-600 dark:text-slate-400">
                  {keyStorageMode === "session"
                    ? "Session-only (recommended for shared machines): keys live in sessionStorage and clear when tab closes."
                    : "Encrypted Device Vault: PBKDF2 (600k SHA-256) + AES-GCM-256 stored in IndexedDB."}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void switchKeyStorageMode("session")}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium border ${
                    keyStorageMode === "session"
                      ? "border-stone-900 bg-stone-900 text-white dark:border-amber-500 dark:bg-amber-500 dark:text-slate-950"
                      : "border-stone-300 bg-white text-stone-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  }`}
                >
                  Session Only
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (!vaultPassInput.trim()) {
                      setVaultMsg("Enter a vault passphrase below before enabling Vault mode.");
                      return;
                    }
                    await switchKeyStorageMode("vault", vaultPassInput);
                    setVaultMsg("Encrypted IndexedDB Vault enabled and locked to passphrase.");
                  }}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium border ${
                    keyStorageMode === "vault"
                      ? "border-stone-900 bg-stone-900 text-white dark:border-amber-500 dark:bg-amber-500 dark:text-slate-950"
                      : "border-stone-300 bg-white text-stone-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  }`}
                >
                  Encrypted Vault
                </button>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <input
                type="password"
                value={vaultPassInput}
                onChange={(e) => setVaultPassInput(e.target.value)}
                placeholder="Vault passphrase..."
                aria-label="Vault passphrase"
                className="min-w-[200px] flex-1 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
              />
              {vaultLocked ? (
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await unlockVault(vaultPassInput);
                    setVaultMsg(ok ? "Vault unlocked." : "Invalid passphrase.");
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700"
                >
                  <Unlock className="h-3.5 w-3.5" />
                  Unlock Vault
                </button>
              ) : (
                keyStorageMode === "vault" && (
                  <button
                    type="button"
                    onClick={() => {
                      lockVault();
                      setVaultMsg("Vault locked for this session.");
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    <Lock className="h-3.5 w-3.5" />
                    Lock Now
                  </button>
                )
              )}
            </div>
            {vaultMsg && (
              <p className="mt-2 text-xs text-stone-600 dark:text-slate-300">{vaultMsg}</p>
            )}
          </section>

          {/* Add New Key Form */}
          <section className="rounded-xl border border-stone-200 p-4 dark:border-slate-800">
            <h3 className="text-sm font-semibold">Add Provider Key</h3>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-stone-600 dark:text-slate-400">
                  Provider
                </label>
                <select
                  aria-label="Provider"
                  value={provider}
                  onChange={(e) => handleProviderChange(e.target.value as ProviderId)}
                  className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                >
                  {PROVIDER_CATALOG.map((cat) => (
                    <option key={cat.provider} value={cat.provider}>
                      {cat.displayName}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-stone-600 dark:text-slate-400">
                  Model ID
                </label>
                <input
                  type="text"
                  aria-label="Model ID"
                  list="odr-model-suggestions"
                  value={modelInput}
                  onChange={(e) => setModelInput(e.target.value)}
                  className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                />
                <datalist id="odr-model-suggestions">
                  {selectedCatalog?.defaultModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </datalist>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-stone-600 dark:text-slate-400">
                  API Key
                </label>
                <input
                  type="password"
                  aria-label="API Key"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder={
                    provider === "ollama" || provider === "lm-studio"
                      ? "Optional (local)"
                      : "Paste secret key..."
                  }
                  className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-stone-600 dark:text-slate-400">
                  Label (optional)
                </label>
                <input
                  type="text"
                  aria-label="Key label"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="e.g., Primary Free Key"
                  className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                />
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="url"
                  aria-label="Custom Base URL"
                  value={baseUrlInput}
                  onChange={(e) => setBaseUrlInput(e.target.value)}
                  placeholder={`Base URL (${selectedCatalog?.defaultBaseUrl ?? ""})`}
                  className="w-64 rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                />
                <label className="inline-flex items-center gap-1.5 text-xs text-stone-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={useProxyInput}
                    onChange={(e) => setUseProxyInput(e.target.checked)}
                  />
                  Route through CORS proxy
                </label>
              </div>
              <button
                type="button"
                onClick={() => void handleAddKey()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-stone-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-stone-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Key to Pool
              </button>
            </div>
            {selectedCatalog && (
              <p className="mt-2 text-[11px] text-stone-500 dark:text-slate-400">
                {selectedCatalog.privacyNotice}
              </p>
            )}
          </section>

          {/* Key Pool Table */}
          <section className="rounded-xl border border-stone-200 p-4 dark:border-slate-800">
            <h3 className="text-sm font-semibold">
              Configured Key Pool ({keys.length})
            </h3>
            {keys.length === 0 ? (
              <p className="mt-2 text-xs text-stone-500 dark:text-slate-400">
                No keys added yet. Add a free OpenRouter, Google AI Studio, Groq, or local Ollama key above.
              </p>
            ) : (
              <div className="mt-3 space-y-2">
                {keys.map((k, idx) => {
                  const badge = PRIVACY_BADGE_MAP[k.privacyTier];
                  const probe = probeStatus[k.id];
                  return (
                    <div
                      key={k.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-stone-200 bg-stone-50/50 px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-800/40"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="checkbox"
                          checked={k.enabled}
                          onChange={() => void handleToggleKey(k.id)}
                          aria-label={`Enable ${k.label}`}
                        />
                        <span className="font-semibold">{k.label}</span>
                        <code className="rounded bg-stone-200/70 px-1.5 py-0.5 text-[11px] dark:bg-slate-700">
                          {k.provider} / {k.model}
                        </code>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                        <span className="text-[11px] text-stone-500 dark:text-slate-400">
                          Priority #{k.priority} · {k.circuitState}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5">
                        {probe && !probe.loading && (
                          <span
                            className={`inline-flex items-center gap-1 text-[11px] ${
                              probe.ok ? "text-emerald-700 dark:text-emerald-300" : "text-rose-600 dark:text-rose-300"
                            }`}
                          >
                            {probe.ok ? (
                              <>
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                {probe.latencyMs}ms
                              </>
                            ) : (
                              <>
                                <AlertTriangle className="h-3.5 w-3.5" />
                                {probe.error?.slice(0, 40) ?? "Failed"}
                              </>
                            )}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleTestKey(k.id)}
                          disabled={probe?.loading}
                          className="rounded border border-stone-300 bg-white px-2 py-1 text-[11px] font-medium hover:bg-stone-100 dark:border-slate-600 dark:bg-slate-800 dark:hover:bg-slate-700"
                        >
                          {probe?.loading ? "Testing..." : "Test Key"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleMovePriority(idx, -1)}
                          aria-label="Move priority up"
                          className="rounded border border-stone-300 p-1 hover:bg-stone-100 dark:border-slate-600 dark:hover:bg-slate-700"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleMovePriority(idx, 1)}
                          aria-label="Move priority down"
                          className="rounded border border-stone-300 p-1 hover:bg-stone-100 dark:border-slate-600 dark:hover:bg-slate-700"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteKey(k.id)}
                          aria-label={`Remove ${k.label}`}
                          className="rounded border border-rose-200 p-1 text-rose-600 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-400 dark:hover:bg-rose-950/50"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Proxy, Embeddings & Optional Pyodide */}
          <section className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="rounded-xl border border-stone-200 p-4 dark:border-slate-800">
              <h3 className="text-sm font-semibold">Stateless CORS Proxy</h3>
              <p className="mt-1 text-[11px] text-stone-500 dark:text-slate-400">
                {proxyUrl.trim()
                  ? "Proxy configured for CORS-blocked providers (Groq, Cerebras, Mistral, CrossRef, S2, arXiv)."
                  : "Direct-only browser mode active (OpenRouter, Ollama, LM Studio, OpenAlex work without proxy)."}
              </p>
              <input
                type="url"
                aria-label="Stateless Proxy URL"
                value={proxyUrl}
                onChange={(e) => void updateSettings({ proxyUrl: e.target.value })}
                placeholder="https://your-proxy.workers.dev"
                className="mt-2 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              />
            </div>

            <div className="rounded-xl border border-stone-200 p-4 dark:border-slate-800">
              <h3 className="text-sm font-semibold">RAG Embeddings &amp; RLM Options</h3>
              <label className="mt-2 block text-[11px] font-medium text-stone-600 dark:text-slate-400">
                Embedding Backend
              </label>
              <select
                aria-label="Embedding Backend"
                value={embeddingMode}
                onChange={(e) =>
                  void updateSettings({
                    embeddingMode: e.target.value as EmbeddingModePreference,
                  })
                }
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                <option value="bm25-only">BM25 Lexical Only (Instant, 0 MB download)</option>
                <option value="local-transformers">
                  Local Transformers.js (Xenova/all-MiniLM-L6-v2 WebGPU/WASM)
                </option>
                <option value="byok-api">BYOK API Embeddings (Gemini / Ollama / OpenAI)</option>
              </select>

              <label className="mt-3 flex items-center gap-2 text-xs text-stone-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={pyodideEnabled}
                  onChange={(e) =>
                    void updateSettings({ pyodideEnabled: e.target.checked })
                  }
                />
                Enable optional Pyodide WASM REPL (opt-in ~12 MB download for RLM)
              </label>
            </div>
          </section>

          {/* Encrypted Backup & Panic Wipe */}
          <section className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="rounded-xl border border-stone-200 p-4 dark:border-slate-800">
              <h3 className="text-sm font-semibold">Portable Encrypted Backup (.odr-backup.json)</h3>
              <p className="mt-1 text-[11px] text-stone-500 dark:text-slate-400">
                PBKDF2 (600k) + AES-GCM-256 encrypted archive of documents, PDF blobs, RAG snapshots, reviews, triages, and diffs.
              </p>
              <input
                type="password"
                value={backupPassphrase}
                onChange={(e) => setBackupPassphrase(e.target.value)}
                placeholder="Backup passphrase..."
                aria-label="Backup passphrase"
                className="mt-2 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              />
              <label className="mt-2 flex items-center gap-1.5 text-xs text-stone-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={backupIncludeKeys}
                  onChange={(e) => setBackupIncludeKeys(e.target.checked)}
                />
                Include API keys inside encrypted backup
              </label>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void handleExportBackup()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700"
                >
                  <Download className="h-3.5 w-3.5" />
                  Export Backup
                </button>
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700">
                  <Upload className="h-3.5 w-3.5" />
                  Restore Backup
                  <input
                    type="file"
                    accept=".json,.odr-backup.json"
                    onChange={(e) => void handleImportBackup(e)}
                    className="hidden"
                  />
                </label>
              </div>
              {backupStatus && (
                <p className="mt-2 text-xs text-stone-600 dark:text-slate-300">{backupStatus}</p>
              )}
            </div>

            <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-4 dark:border-rose-900/70 dark:bg-rose-950/20">
              <div className="flex items-center gap-2 text-rose-800 dark:text-rose-300">
                <ShieldAlert className="h-4 w-4" />
                <h3 className="text-sm font-semibold">Panic Wipe</h3>
              </div>
              <p className="mt-1 text-xs text-rose-700 dark:text-rose-300/90">
                Permanently deletes all local IndexedDB documents, PDF blobs, RAG indexes, reviews, checkpoints, API keys, and browser caches.
              </p>
              {!confirmWipe ? (
                <button
                  type="button"
                  onClick={() => setConfirmWipe(true)}
                  className="mt-3 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
                >
                  Panic Wipe All Local Data
                </button>
              ) : (
                <div className="mt-3 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      await executePanicWipe();
                      setConfirmWipe(false);
                    }}
                    className="rounded-lg bg-rose-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-800"
                  >
                    Confirm Permanent Wipe
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmWipe(false)}
                    className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
