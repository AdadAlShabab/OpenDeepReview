import {
  useMemo,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import { loadCustomRubric } from "@opendeepreview/core/rubrics";
import type {
  ContextMode,
  DomainProfileOrCustom,
  NormalizedDocument,
  Topology,
} from "@opendeepreview/core/schemas";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FileText,
  FolderArchive,
  History,
  KeyRound,
  Layers,
  Play,
  Plus,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Trash2,
  UploadCloud,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useAppContext } from "../../state/app-context.js";
import { computeBudgetPreview } from "../../state/review-coordinator.js";

const PRESET_OPTIONS: Array<{
  value: Topology;
  label: string;
  desc: string;
}> = [
  { value: "LOW", label: "Light", desc: "Quick segmented skim & dedup (2-4 calls)" },
  { value: "MID", label: "Medium", desc: "Adaptive reviewers + RAG + Scout + Stage 1 citations" },
  { value: "HIGH", label: "Deep", desc: "Medium + Skeptic filter + 2-stage citations" },
  { value: "EXTRA_HIGH", label: "Extra Deep", desc: "Multi-pass adversarial panel + full audit" },
];

const CONTEXT_MODE_OPTIONS: Array<{
  value: ContextMode;
  label: string;
  desc: string;
}> = [
  { value: "AUTO", label: "Auto", desc: "Routes <=25k Global, 25k-150k RAG, >150k/bundle RLM" },
  { value: "GLOBAL", label: "Global", desc: "Full document spine in context" },
  { value: "RAG", label: "RAG", desc: "Orama hybrid BM25+vector + cross-ref expansion" },
  { value: "RLM", label: "RLM", desc: "Isolated recursive sandbox worker for massive/complex docs" },
];

const SAMPLE_CUSTOM_RUBRIC = `{
  "id": "custom-security-audit",
  "family": "corporate",
  "name": "Custom Security Architecture Audit",
  "description": "Evaluates threat models, auth boundaries, and secret handling.",
  "personaSystemPrompt": "You are a staff security architect auditing technical design documents.",
  "defaultScoutKind": "corporate",
  "checklistModeSupported": true,
  "criteria": [
    {
      "id": "authz-boundaries",
      "title": "Authentication & Authorization Boundaries",
      "description": "Check privilege boundaries, token lifetimes, and SSRF controls.",
      "defaultSeverity": "CRITICAL",
      "weight": 1.0,
      "promptHints": ["Verify tenant isolation and zero-trust checks."]
    }
  ]
}`;

export function LandingView() {
  const navigate = useNavigate();
  const {
    keys,
    allRubrics,
    documents,
    reviews,
    checkpoints,
    runStatus,
    setSettingsOpen,
    ingestAndSaveFiles,
    startReview,
    saveCustomRubric,
    deleteDocumentAndData,
    deleteCheckpoint,
  } = useAppContext();

  const [inputTab, setInputTab] = useState<"upload" | "paste">("upload");
  const [dragActive, setDragActive] = useState(false);
  const [stagedDoc, setStagedDoc] = useState<NormalizedDocument | null>(null);
  const [pasteTitle, setPasteTitle] = useState("Untitled Draft");
  const [pasteText, setPasteText] = useState("");
  const [pasteFormat, setPasteFormat] = useState<"txt" | "markdown" | "latex">("txt");

  const [profileFamily, setProfileFamily] = useState<"all" | "academic" | "corporate">("all");
  const [domainProfile, setDomainProfile] = useState<DomainProfileOrCustom>("academic-ml");
  const [customContext, setCustomContext] = useState("");
  const [topology, setTopology] = useState<Topology>("MID");
  const [contextMode, setContextMode] = useState<ContextMode>("AUTO");
  const [privacyConsentChecked, setPrivacyConsentChecked] = useState(false);

  const [showCustomRubricEditor, setShowCustomRubricEditor] = useState(false);
  const [customRubricJson, setCustomRubricJson] = useState(SAMPLE_CUSTOM_RUBRIC);
  const [customRubricError, setCustomRubricError] = useState<string | null>(null);

  const [actionError, setActionError] = useState<string | null>(null);

  const filteredRubrics = useMemo(
    () =>
      profileFamily === "all"
        ? allRubrics
        : allRubrics.filter((r) => r.family === profileFamily),
    [allRubrics, profileFamily],
  );

  const selectedRubric = useMemo(
    () => allRubrics.find((r) => r.id === domainProfile) ?? allRubrics[0],
    [allRubrics, domainProfile],
  );

  const estimatedDocTokens = useMemo(() => {
    if (stagedDoc) return stagedDoc.estimatedTokens;
    if (inputTab === "paste" && pasteText.trim().length > 0) {
      return Math.max(100, Math.ceil(pasteText.length / 4));
    }
    return 12_000;
  }, [inputTab, pasteText, stagedDoc]);

  const budget = useMemo(
    () =>
      computeBudgetPreview({
        docTokens: estimatedDocTokens,
        topology,
        contextMode,
        keys,
        isMultiFileBundle: (stagedDoc?.sourceFiles?.length ?? 0) > 1,
      }),
    [contextMode, estimatedDocTokens, keys, stagedDoc, topology],
  );

  const handleSelectedFiles = async (fileList: FileList | File[]) => {
    setActionError(null);
    const filesArr = Array.from(fileList);
    if (filesArr.length === 0) return;

    try {
      const payloads = await Promise.all(
        filesArr.map(async (file) => ({
          data: await file.arrayBuffer(),
          fileName: file.name,
          mimeType: file.type || undefined,
          blob: file,
        })),
      );
      const bundleTitle =
        filesArr.length > 1
          ? `${filesArr[0].name.replace(/\.[^.]+$/, "")} (+${filesArr.length - 1} files)`
          : undefined;
      const doc = await ingestAndSaveFiles(payloads, bundleTitle);
      setStagedDoc(doc);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFileInput = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      void handleSelectedFiles(e.target.files);
      e.target.value = "";
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    if (e.dataTransfer.files?.length) {
      void handleSelectedFiles(e.dataTransfer.files);
    }
  };

  const handlePasteIngest = async (): Promise<NormalizedDocument> => {
    const ext =
      pasteFormat === "markdown" ? "md" : pasteFormat === "latex" ? "tex" : "txt";
    const fileName = `${pasteTitle.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-") || "pasted-draft"}.${ext}`;
    const doc = await ingestAndSaveFiles([
      {
        data: pasteText,
        fileName,
        title: pasteTitle.trim() || "Pasted Document",
      },
    ]);
    setStagedDoc(doc);
    return doc;
  };

  const handleStartReview = async () => {
    setActionError(null);
    if (keys.filter((k) => k.enabled).length === 0) {
      setActionError("Configure at least one enabled API key (or local Ollama) before starting a review.");
      setSettingsOpen(true);
      return;
    }
    if (budget.requiresPrivacyConsent && !privacyConsentChecked) {
      setActionError(
        "Please acknowledge the MAY_TRAIN data-privacy notice before running with a training-enabled free tier key.",
      );
      return;
    }

    try {
      let targetDoc = stagedDoc;
      if (!targetDoc && inputTab === "paste") {
        if (!pasteText.trim()) {
          setActionError("Paste document text or upload a file first.");
          return;
        }
        targetDoc = await handlePasteIngest();
      }
      if (!targetDoc) {
        setActionError("Upload a PDF, LaTeX (.tex/.zip), DOCX, PPTX, HTML, Markdown, or TXT file first.");
        return;
      }

      const result = await startReview({
        doc: targetDoc,
        topology,
        domainProfile,
        requestedContextMode: contextMode,
        customContext,
      });
      navigate(`/review/${result.reviewId}`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportCustomRubric = async () => {
    setCustomRubricError(null);
    try {
      const parsed = loadCustomRubric(customRubricJson);
      await saveCustomRubric(parsed);
      setDomainProfile(parsed.id);
      setShowCustomRubricEditor(false);
    } catch (err) {
      setCustomRubricError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <main className="mx-auto max-w-[1440px] space-y-8 px-4 py-8 sm:px-6">
      {/* Clean-room editorial hero */}
      <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-stone-200 bg-stone-50 px-3 py-1 text-[11px] font-medium text-stone-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
              <Sparkles className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
              100% Client-Side Ingestion · Multi-Provider BYOK · Hybrid RAG &amp; RLM
            </div>
            <h1 className="mt-3 text-2xl font-semibold tracking-tight text-stone-900 sm:text-3xl dark:text-slate-50">
              Rigorous Academic &amp; Corporate Document Review
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-stone-600 dark:text-slate-300">
              Upload papers, LaTeX bundles, legal contracts, financial memos, engineering RFCs, or slide decks. Everything parses locally in Web Workers, stores solely in your browser IndexedDB, and runs through your own API keys with automatic rate-limit failover.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="inline-flex items-center gap-2 rounded-xl border border-stone-300 bg-stone-50 px-4 py-2 text-xs font-semibold text-stone-800 hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
          >
            <KeyRound className="h-4 w-4" />
            Manage Key Pool ({keys.filter((k) => k.enabled).length} active)
          </button>
        </div>
      </section>

      {actionError && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {/* Main Configuration Grid */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left 7 cols: Upload + Domain Rubric + Context */}
        <div className="space-y-6 lg:col-span-7">
          {/* Document Intake Card */}
          <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between border-b border-stone-200 pb-3 dark:border-slate-800">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-stone-500 dark:text-slate-400">
                1. Document Input
              </h2>
              <div className="flex rounded-lg border border-stone-200 bg-stone-50 p-0.5 text-xs font-medium dark:border-slate-700 dark:bg-slate-800">
                <button
                  type="button"
                  onClick={() => setInputTab("upload")}
                  className={`rounded-md px-3 py-1 ${
                    inputTab === "upload"
                      ? "bg-white text-stone-900 shadow-xs dark:bg-slate-700 dark:text-white"
                      : "text-stone-600 dark:text-slate-300"
                  }`}
                >
                  Upload Files / .tex.zip
                </button>
                <button
                  type="button"
                  onClick={() => setInputTab("paste")}
                  className={`rounded-md px-3 py-1 ${
                    inputTab === "paste"
                      ? "bg-white text-stone-900 shadow-xs dark:bg-slate-700 dark:text-white"
                      : "text-stone-600 dark:text-slate-300"
                  }`}
                >
                  Paste Text / MD / LaTeX
                </button>
              </div>
            </div>

            {inputTab === "upload" ? (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={handleDrop}
                className={`mt-4 flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-8 text-center transition ${
                  dragActive
                    ? "border-amber-500 bg-amber-50/50 dark:bg-amber-950/20"
                    : "border-stone-300 bg-stone-50/60 hover:border-stone-400 dark:border-slate-700 dark:bg-slate-800/40"
                }`}
              >
                <UploadCloud className="h-9 w-9 text-stone-400 dark:text-slate-500" />
                <p className="mt-2 text-sm font-medium">
                  Drag &amp; drop one or multiple files (PDF, .tex/.zip, DOCX, PPTX, HTML, MD, TXT)
                </p>
                <p className="mt-1 text-xs text-stone-500 dark:text-slate-400">
                  Multi-file bundles (main + supplement + exhibits) automatically unlock RLM Mode.
                </p>
                <label className="mt-4 inline-flex cursor-pointer items-center gap-2 rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400">
                  <FolderArchive className="h-4 w-4" />
                  Choose File(s)
                  <input
                    type="file"
                    multiple
                    accept=".pdf,.tex,.ltx,.zip,.md,.markdown,.txt,.docx,.pptx,.html,.htm,.xhtml"
                    onChange={handleFileInput}
                    data-testid="file-upload-input"
                    className="hidden"
                  />
                </label>
              </div>
            ) : (
              <div className="mt-4 space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <input
                    type="text"
                    aria-label="Document Title"
                    value={pasteTitle}
                    onChange={(e) => setPasteTitle(e.target.value)}
                    placeholder="Document title..."
                    className="sm:col-span-2 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                  <select
                    aria-label="Pasted format"
                    value={pasteFormat}
                    onChange={(e) =>
                      setPasteFormat(e.target.value as "txt" | "markdown" | "latex")
                    }
                    className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="txt">Plain Text (auto-promote to MD)</option>
                    <option value="markdown">Markdown</option>
                    <option value="latex">LaTeX</option>
                  </select>
                </div>
                <textarea
                  rows={6}
                  aria-label="Paste document content"
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder="Paste manuscript text, contract clauses, financial memo, or LaTeX source..."
                  className="w-full rounded-xl border border-stone-300 bg-white p-3 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"
                />
                <button
                  type="button"
                  onClick={() => void handlePasteIngest()}
                  disabled={!pasteText.trim()}
                  className="rounded-lg border border-stone-300 bg-stone-100 px-3 py-1.5 text-xs font-medium hover:bg-stone-200 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700"
                >
                  Parse &amp; Stage Pasted Text
                </button>
              </div>
            )}

            {stagedDoc && (
              <div
                data-testid="staged-doc-summary"
                className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-3 text-xs dark:border-emerald-800/60 dark:bg-emerald-950/30"
              >
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                  <div>
                    <div className="font-semibold text-stone-900 dark:text-slate-100">
                      {stagedDoc.title}
                    </div>
                    <div className="text-stone-600 dark:text-slate-400">
                      {stagedDoc.format.toUpperCase()} · ~{stagedDoc.estimatedTokens.toLocaleString()} tokens ·{" "}
                      {stagedDoc.sections.length} section(s) · {stagedDoc.tables.length} table(s)
                      {stagedDoc.sourceFiles && stagedDoc.sourceFiles.length > 1
                        ? ` · ${stagedDoc.sourceFiles.length} bundled files`
                        : ""}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setStagedDoc(null)}
                  className="text-stone-500 hover:text-stone-900 dark:text-slate-400 dark:hover:text-white"
                >
                  Clear
                </button>
              </div>
            )}
          </section>

          {/* Domain & Rubric Picker */}
          <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 pb-3 dark:border-slate-800">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-stone-500 dark:text-slate-400">
                2. Domain Rubric Profile
              </h2>
              <div className="flex items-center gap-2">
                <div className="flex rounded-lg border border-stone-200 bg-stone-50 p-0.5 text-xs font-medium dark:border-slate-700 dark:bg-slate-800">
                  {(["all", "academic", "corporate"] as const).map((fam) => (
                    <button
                      key={fam}
                      type="button"
                      onClick={() => setProfileFamily(fam)}
                      className={`rounded-md px-2.5 py-1 capitalize ${
                        profileFamily === fam
                          ? "bg-white text-stone-900 shadow-xs dark:bg-slate-700 dark:text-white"
                          : "text-stone-600 dark:text-slate-300"
                      }`}
                    >
                      {fam}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setShowCustomRubricEditor((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg border border-stone-300 px-2.5 py-1 text-xs font-medium hover:bg-stone-100 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Custom Rubric JSON
                </button>
              </div>
            </div>

            {showCustomRubricEditor && (
              <div className="mt-4 rounded-xl border border-stone-200 bg-stone-50 p-3 dark:border-slate-700 dark:bg-slate-800/60">
                <textarea
                  rows={7}
                  aria-label="Custom Rubric JSON"
                  value={customRubricJson}
                  onChange={(e) => setCustomRubricJson(e.target.value)}
                  className="w-full rounded-lg border border-stone-300 bg-white p-2 font-mono text-[11px] dark:border-slate-700 dark:bg-slate-900"
                />
                {customRubricError && (
                  <p className="mt-1.5 text-xs text-rose-600 dark:text-rose-400">
                    {customRubricError}
                  </p>
                )}
                <div className="mt-2 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => void handleImportCustomRubric()}
                    className="rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-semibold text-white dark:bg-amber-500 dark:text-slate-950"
                  >
                    Validate &amp; Save Rubric
                  </button>
                </div>
              </div>
            )}

            <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {filteredRubrics.map((rubric) => {
                const selected = rubric.id === domainProfile;
                return (
                  <button
                    key={rubric.id}
                    type="button"
                    onClick={() => setDomainProfile(rubric.id)}
                    className={`rounded-xl border p-3 text-left transition ${
                      selected
                        ? "border-stone-900 bg-stone-900/5 ring-1 ring-stone-900 dark:border-amber-500 dark:bg-amber-500/10 dark:ring-amber-500"
                        : "border-stone-200 hover:border-stone-300 dark:border-slate-800 dark:hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">{rubric.name}</span>
                      <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-stone-600 dark:bg-slate-800 dark:text-slate-300">
                        {rubric.family}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[11px] text-stone-600 dark:text-slate-400">
                      {rubric.description}
                    </p>
                  </button>
                );
              })}
            </div>

            <div className="mt-4">
              <label className="mb-1 block text-xs font-medium text-stone-700 dark:text-slate-300">
                Custom Reviewer Instructions / Focus Context (optional)
              </label>
              <textarea
                rows={2}
                value={customContext}
                onChange={(e) => setCustomContext(e.target.value)}
                placeholder="e.g., Target venue is ICLR; pay special attention to Theorem 3.2 assumptions and Table 2 ablations..."
                className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-800"
              />
            </div>
          </section>
        </div>

        {/* Right 5 cols: Preset, Context Mode, Budget & Privacy Preview */}
        <div className="space-y-6 lg:col-span-5">
          <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
            <h2 className="border-b border-stone-200 pb-3 text-sm font-semibold uppercase tracking-wider text-stone-500 dark:border-slate-800 dark:text-slate-400">
              3. Depth Preset &amp; Context Strategy
            </h2>

            <div className="mt-4">
              <span className="block text-xs font-medium text-stone-700 dark:text-slate-300">
                Review Depth Preset
              </span>
              <div className="mt-2 grid grid-cols-2 gap-2">
                {PRESET_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setTopology(opt.value)}
                    className={`rounded-xl border p-2.5 text-left transition ${
                      topology === opt.value
                        ? "border-stone-900 bg-stone-900 text-white dark:border-amber-500 dark:bg-amber-500 dark:text-slate-950"
                        : "border-stone-200 hover:border-stone-300 dark:border-slate-800 dark:hover:border-slate-700"
                    }`}
                  >
                    <div className="text-xs font-semibold">{opt.label}</div>
                    <div
                      className={`mt-0.5 text-[10px] ${
                        topology === opt.value
                          ? "text-stone-200 dark:text-slate-900"
                          : "text-stone-500 dark:text-slate-400"
                      }`}
                    >
                      {opt.desc}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-4">
              <span className="block text-xs font-medium text-stone-700 dark:text-slate-300">
                Context Mode
              </span>
              <div className="mt-2 grid grid-cols-2 gap-2">
                {CONTEXT_MODE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setContextMode(opt.value)}
                    className={`rounded-xl border p-2.5 text-left transition ${
                      contextMode === opt.value
                        ? "border-stone-900 bg-stone-100 ring-1 ring-stone-900 dark:border-amber-500 dark:bg-amber-500/15 dark:ring-amber-500"
                        : "border-stone-200 hover:border-stone-300 dark:border-slate-800 dark:hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <Layers className="h-3.5 w-3.5" />
                      {opt.label}
                    </div>
                    <div className="mt-0.5 text-[10px] text-stone-500 dark:text-slate-400">
                      {opt.desc}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </section>

          {/* Budget & Privacy Preview Card */}
          <section
            data-testid="budget-privacy-card"
            className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900"
          >
            <h2 className="border-b border-stone-200 pb-3 text-sm font-semibold uppercase tracking-wider text-stone-500 dark:border-slate-800 dark:text-slate-400">
              4. Budget &amp; Privacy Preview
            </h2>

            <dl className="mt-3 grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg bg-stone-50 p-2.5 dark:bg-slate-800/60">
                <dt className="text-stone-500 dark:text-slate-400">Resolved Mode</dt>
                <dd className="mt-0.5 font-semibold">{budget.contextMode}</dd>
              </div>
              <div className="rounded-lg bg-stone-50 p-2.5 dark:bg-slate-800/60">
                <dt className="text-stone-500 dark:text-slate-400">Est. Calls</dt>
                <dd className="mt-0.5 font-semibold">{budget.estimatedCalls} calls</dd>
              </div>
              <div className="rounded-lg bg-stone-50 p-2.5 dark:bg-slate-800/60">
                <dt className="text-stone-500 dark:text-slate-400">Est. Tokens</dt>
                <dd className="mt-0.5 font-semibold">
                  {(budget.estimatedInputTokens + budget.estimatedOutputTokens).toLocaleString()}
                </dd>
              </div>
              <div className="rounded-lg bg-stone-50 p-2.5 dark:bg-slate-800/60">
                <dt className="text-stone-500 dark:text-slate-400">Est. Cost / Time</dt>
                <dd className="mt-0.5 font-semibold">
                  ${budget.medianCostUsd.toFixed(3)} · ~{budget.estimatedWallClockSec}s
                </dd>
              </div>
            </dl>

            {selectedRubric?.family === "corporate" && (
              <div className="mt-3 rounded-xl border border-sky-200 bg-sky-50/70 p-3 text-xs text-sky-900 dark:border-sky-800/60 dark:bg-sky-950/30 dark:text-sky-200">
                <strong>Confidential Corporate Guidance:</strong> For sensitive legal/financial documents, prefer local <strong>Ollama / LM Studio</strong> (<code>LOCAL_PRIVATE</code>) or paid zero-retention endpoints.
              </div>
            )}

            {budget.warnings.length > 0 && (
              <ul className="mt-3 space-y-1.5 text-xs text-amber-800 dark:text-amber-300">
                {budget.warnings.map((w, idx) => (
                  <li key={idx} className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{w}</span>
                  </li>
                ))}
              </ul>
            )}

            {budget.requiresPrivacyConsent && (
              <label className="mt-3 flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950 dark:border-amber-700/70 dark:bg-amber-950/40 dark:text-amber-200">
                <input
                  type="checkbox"
                  checked={privacyConsentChecked}
                  onChange={(e) => setPrivacyConsentChecked(e.target.checked)}
                  data-testid="privacy-consent-checkbox"
                  className="mt-0.5"
                />
                <span>
                  <ShieldAlert className="mr-1 inline h-3.5 w-3.5" />
                  <strong>MAY_TRAIN Warning:</strong> Active free-tier key(s) (e.g., Google AI Studio Free or Mistral Free) may allow the upstream provider to train on prompts. I acknowledge this before submitting.
                </span>
              </label>
            )}

            <button
              type="button"
              onClick={() => void handleStartReview()}
              disabled={runStatus.running}
              data-testid="start-review-btn"
              className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-stone-900 px-4 py-3 text-sm font-semibold text-white transition hover:bg-stone-800 disabled:opacity-50 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
            >
              <Play className="h-4 w-4" />
              {runStatus.running ? runStatus.message || "Running Review..." : "Start Checkpointed Review"}
            </button>
          </section>
        </div>
      </div>

      {/* Recent Documents & Resumable Checkpoints */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-2 border-b border-stone-200 pb-3 dark:border-slate-800">
            <FileText className="h-4 w-4 text-stone-500" />
            <h2 className="text-sm font-semibold">Recent Local Documents &amp; Reviews</h2>
          </div>
          {documents.length === 0 ? (
            <p className="mt-3 text-xs text-stone-500 dark:text-slate-400">
              No local documents stored yet.
            </p>
          ) : (
            <div className="mt-3 space-y-2">
              {documents.map((docRow) => {
                const docReviews = reviews.filter((r) => r.docId === docRow.docId);
                const latestReview = docReviews[0];
                return (
                  <div
                    key={docRow.docId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200 px-3 py-2.5 text-xs dark:border-slate-800"
                  >
                    <div>
                      <div className="font-semibold">{docRow.doc.title}</div>
                      <div className="text-[11px] text-stone-500 dark:text-slate-400">
                        {docRow.doc.format.toUpperCase()} · v{docRow.doc.versionNumber} · ~{docRow.doc.estimatedTokens.toLocaleString()} tokens
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setStagedDoc(docRow.doc)}
                        className="rounded-lg border border-stone-300 px-2.5 py-1 text-[11px] font-medium hover:bg-stone-100 dark:border-slate-700 dark:hover:bg-slate-800"
                      >
                        Stage
                      </button>
                      {latestReview && (
                        <button
                          type="button"
                          onClick={() => navigate(`/review/${latestReview.reviewId}`)}
                          className="inline-flex items-center gap-1 rounded-lg bg-stone-900 px-2.5 py-1 text-[11px] font-medium text-white dark:bg-amber-500 dark:text-slate-950"
                        >
                          Open Review
                          <ArrowRight className="h-3 w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void deleteDocumentAndData(docRow.docId)}
                        aria-label={`Delete ${docRow.doc.title}`}
                        className="rounded-lg border border-rose-200 p-1 text-rose-600 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-2 border-b border-stone-200 pb-3 dark:border-slate-800">
            <History className="h-4 w-4 text-stone-500" />
            <h2 className="text-sm font-semibold">Resumable Pipeline Checkpoints</h2>
          </div>
          {checkpoints.length === 0 ? (
            <p className="mt-3 text-xs text-stone-500 dark:text-slate-400">
              No saved checkpoints yet. Interrupted or quota-paused reviews appear here.
            </p>
          ) : (
            <div className="mt-3 space-y-2">
              {checkpoints.map((cpRow) => {
                const cp = cpRow.checkpoint;
                const docRow = documents.find((d) => d.docId === cp.docId);
                return (
                  <div
                    key={cp.runId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200 px-3 py-2.5 text-xs dark:border-slate-800"
                  >
                    <div>
                      <div className="font-semibold">
                        {docRow?.doc.title ?? cp.docId} ·{" "}
                        <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] dark:bg-slate-800">
                          {cp.stage}
                        </span>
                      </div>
                      <div className="text-[11px] text-stone-500 dark:text-slate-400">
                        {cp.topology} · {cp.completedNodeIds.length} nodes done · Updated{" "}
                        {new Date(cp.updatedAt).toLocaleString()}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {cp.stage === "COMPLETED" ? (
                        <button
                          type="button"
                          onClick={() => navigate(`/review/${cp.reviewId}`)}
                          className="rounded-lg bg-stone-900 px-2.5 py-1 text-[11px] font-medium text-white dark:bg-amber-500 dark:text-slate-950"
                        >
                          View
                        </button>
                      ) : (
                        docRow && (
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await startReview({
                                doc: docRow.doc,
                                topology: cp.topology,
                                domainProfile: cp.domainProfile,
                                requestedContextMode: cp.contextMode,
                                existingCheckpoint: cp,
                              });
                              navigate(`/review/${res.reviewId}`);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                          >
                            <RotateCcw className="h-3 w-3" />
                            Resume
                          </button>
                        )
                      )}
                      <button
                        type="button"
                        onClick={() => void deleteCheckpoint(cp.runId)}
                        aria-label={`Delete checkpoint ${cp.runId}`}
                        className="rounded-lg border border-rose-200 p-1 text-rose-600 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
