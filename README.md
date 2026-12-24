# OpenDeepReview

**An AI-powered document reviewer that runs right inside your web browser — no account, no cloud database, and you just bring your own API keys.**

> Owned and maintained by **Adad Al Shabab**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](tsconfig.base.json)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](apps/web/package.json)
[![Cloudflare](https://img.shields.io/badge/Hosting-Cloudflare%20Pages%20%26%20Workers-F38020?logo=cloudflare&logoColor=white)](apps/proxy/wrangler.jsonc)
[![pnpm](https://img.shields.io/badge/Monorepo-pnpm-F69220?logo=pnpm&logoColor=white)](pnpm-workspace.yaml)

---

## Table of Contents

- [What Is OpenDeepReview? (In Plain English)](#what-is-opendeepreview-in-plain-english)
- [Who Is This For?](#who-is-this-for)
- [How It Works (The Simple Picture)](#how-it-works-the-simple-picture)
- [What You Can Review](#what-you-can-review)
- [Key Features Explained Simply](#key-features-explained-simply)
- [Is It Safe & Private?](#is-it-safe--private)
- [Quick Start: Run It on Your Computer (5 Minutes)](#quick-start-run-it-on-your-computer-5-minutes)
- [How to Use the App (Step-by-Step)](#how-to-use-the-app-step-by-step)
- [Hosting on Cloudflare (Free Tier Friendly)](#hosting-on-cloudflare-free-tier-friendly)
- [Project Folder Map](#project-folder-map)
- [Commands for Developers](#commands-for-developers)
- [Troubleshooting & FAQ](#troubleshooting--faq)
- [Plain-English Glossary](#plain-english-glossary)
- [Author & License](#author--license)

---

## What Is OpenDeepReview? (In Plain English)

Imagine you have a tough, smart peer reviewer — someone who reads every page of your research paper, contract, pitch deck, or financial memo, highlights exact sentences, checks your math tables, verifies your citations, and gives you an action list to fix issues before you submit or present.

**OpenDeepReview gives you that inside your browser:**

- **No sign-up or login required.** Open the page and start immediately.
- **No hidden server storing your files.** Your documents, highlights, notes, and review history stay inside your own browser's storage (IndexedDB).
- **Bring Your Own Key (BYOK).** You plug in your own API key from providers like Google Gemini, OpenRouter, Groq, Cerebras, Mistral, NVIDIA NIM, or SambaNova — **or** connect a free local AI running on your own computer (Ollama / LM Studio) so nothing ever leaves your machine.
- **Not just one AI call.** It runs a structured, multi-step review pipeline that cross-checks claims, tables, references, and long documents (even 150k–500k+ tokens!).

---

## Who Is This For?

- **Researchers & Students** preparing papers for NeurIPS, ICML, ICLR, math journals, or thesis defenses.
- **Engineers & Product Managers** reviewing RFCs, system design docs, and PRDs before building.
- **Finance & Business Teams** auditing investment memos, quarterly numbers, and slide decks.
- **Legal & Operations Teams** spotting risky clauses in MSAs, NDAs, and SLAs *(use a local model or zero-retention API tier for confidential docs!)*.

---

## How It Works (The Simple Picture)

```mermaid
flowchart LR
    U["You (Browser)"] --> W["OpenDeepReview Web App (apps/web)"]
    W --> IDB["Your Browser Storage (IndexedDB)"]
    W --> WW["Background Workers (Parse, Search, RLM Sandbox)"]
    W -->|"Direct (if CORS allowed) or Local Ollama"| LLM["AI Provider / Local Model"]
    W -->|"Optional CORS relay"| P["Zero-Log Proxy (apps/proxy)"]
    P -->|"Allowlisted APIs only"| LLM
    P -->|"Read-only citation lookup"| SCH["OpenAlex / CrossRef / Semantic Scholar / arXiv"]
```

1. **You drop a file** into the browser.
2. **Background workers** (inside your browser) read the file, convert it to clean Markdown, check table math, and build a local search index.
3. **The review pipeline** asks your chosen AI model(s) to evaluate the document using the right checklist (rubric) for that type of document.
4. **Citations & numbers are checked** automatically using read-only scholarly APIs (for academic papers) and deterministic math checks (for financial/data tables).
5. **You review, highlight, triage, and export** your feedback — and when you upload version 2 later, it compares v1 vs. v2 to show what got fixed!

---

## What You Can Review

### Supported File Formats

| File Type | Extensions | What OpenDeepReview Does With It |
| :--- | :--- | :--- |
| **PDF** | `.pdf` | Extracts text with layout & 2-column reading-order awareness, plus exact page bounding-box highlights |
| **LaTeX** | `.tex`, `.zip`, `.bib` | Parses academic manuscripts, archives, and bibliography files |
| **Word Documents** | `.docx` | Reads paragraphs, headings, and tables inside the browser |
| **PowerPoint Decks** | `.pptx` | Extracts slide content and displays a slide-by-slide viewer |
| **Web Pages / Notes** | `.html`, `.md`, `.txt` | Converts cleanly to Markdown IR (with smart `txt -> Markdown` promotion and a guard that prevents accidental number changes) |

### 7 Built-In Review Rubrics (Checklists)

Pick the rubric that matches your document so the AI looks for the *right* things:

1. **Academic ML & AI** *(NeurIPS / ICML / ICLR)* — novelty, baselines, ablations, reproducibility, claims vs. evidence.
2. **Academic Empirical Sciences** *(STEM / Medicine / Social Science)* — methodology, stats, sample design, limitations.
3. **Academic Theory & Mathematics** *(STOC / FOCS / Math)* — proof rigor, assumptions, edge cases, definitions.
4. **Corporate Pitch & Board Decks** *(PPTX / Slides)* — story clarity, metrics consistency, missing risks, slide quality.
5. **Corporate Finance & Investment Memos** — financial logic, assumptions, risks, plus deterministic table arithmetic checks.
6. **Corporate Legal & Contracts** *(MSA / NDA / SLA)* — ambiguous terms, missing protections, obligations, liability risks.
7. **Engineering RFCs, Design Docs & PRDs** — architecture tradeoffs, failure modes, rollout plans, edge cases.

---

## Key Features Explained Simply

- **Smart Key Pool & Auto-Failover**
  Add one key or several keys across providers. If one hits a rate limit (`429`), goes down temporarily (`503`), or fails authentication (`401`), OpenDeepReview automatically pauses it and switches to the next healthy key. It also estimates cost/quota *before* you hit run.
- **4 Review Depth Modes**
  Choose **`Light`**, **`Medium`**, **`Deep`**, or **`Extra Deep`** depending on whether you want a quick sanity check or a thorough multi-pass critique.
- **Checkpointed & Resumable**
  Long reviews save progress after each stage. If your browser refreshes or a key fails halfway through, you can pick up where you left off instead of starting from zero.
- **Handles Huge Documents (RLM Sandbox)**
  For very long documents (150k to 500k+ tokens) or multi-file packets, OpenDeepReview switches to a **Recursive Language Model (RLM)** sandbox worker that slices and searches the document intelligently instead of cramming everything into one huge prompt.
- **Two-Stage Citation Checker + `.bib` Builder**
  Checks whether academic citations actually exist and match scholarly databases (OpenAlex, CrossRef, Semantic Scholar, arXiv), flags suspicious references, and helps synthesize clean `.bib` entries.
- **Table Math Sanity Checker**
  Deterministically verifies totals, sums, percentages, and arithmetic in corporate/financial tables — no AI guessing on basic math!
- **Split-Pane Interactive Workspace**
  Read your document on the left and jump through feedback on the right. Click any comment to jump straight to the highlighted sentence in the document (and vice versa).
  - Tabs include: **Comments**, **Summary Report**, **Markdown IR**, **Citations / Tables Audit**, **Scout** (related work & novelty ideas), **Ask Doc** (chat with your document using local search), and **Agent Trace / RLM Call Tree**.
- **Revision Planner & Exports**
  Mark each comment as **`Agree`**, **`Discuss`**, **`Clarify`**, **`Fixed`**, or **`Won't Fix`**, write notes, and export a clean rebuttal or revision checklist.
- **Version Diff (v1 → v2)**
  Upload a revised draft and get a side-by-side scorecard showing which v1 issues were resolved, which remain open, and what new issues appeared.
- **Encrypted Backup & Panic Wipe**
  Export everything into a single password-protected `.odr-backup.json` file to move between computers. Need to clear a shared laptop? Click **Panic Wipe** to erase all local data in one step.

---

## Is It Safe & Private?

**Short answer: Yes, your files stay on your computer by default — just pay attention to which AI provider key you choose.**

| Privacy Badge | What It Means | Safe for Confidential Docs? |
| :--- | :--- | :--- |
| **`LOCAL_PRIVATE`** | Runs on your own computer (Ollama / LM Studio). Nothing leaves your machine. | **Yes — Best choice** |
| **`ZERO_RETENTION`** | Paid API tier where the provider promises not to train on your prompts (verify your own plan terms). | Usually yes (check your agreement) |
| **`USER_CUSTOM`** | A custom OpenAI-compatible server you configured yourself. | Depends on who runs that server |
| **`MAY_TRAIN`** | Free tiers (like Google AI Studio Free Tier or Mistral Free Mode) that may use your prompts to improve their models. | **No — Do not use for private/sensitive docs!** |

OpenDeepReview automatically warns you before running a review if you pick a `MAY_TRAIN` key.

### Built-In Security Protections

- **Encrypted Key Vault (optional):** Your API keys can be locked with a passphrase using `PBKDF2-SHA256` (`600,000` iterations) and `AES-GCM-256`.
- **Isolated Sandbox Worker:** The RLM worker cannot touch your API keys, browser storage, page DOM, or the internet.
- **Strict Web Security:** Built-in Content Security Policy (`CSP`) and `DOMPurify` sanitization protect against malicious HTML/scripts (XSS) inside uploaded files.
- **Zero-Log Proxy:** Even when you use the optional Cloudflare Worker proxy, it only forwards allowed headers to allowlisted HTTPS hosts, stores nothing, and scrubs secrets before logging metadata.

Read the full breakdown in [PRIVACY.md](PRIVACY.md).

---

## Quick Start: Run It on Your Computer (5 Minutes)

### Step 1: Install the Two Prerequisites

1. **Node.js 22 or newer** — download from [nodejs.org](https://nodejs.org/)
2. **pnpm 10 or newer** — after installing Node.js, open your terminal and run:
   ```bash
   npm install -g pnpm
   ```

*(Optional)* Want 100% private, free local AI? Install [Ollama](https://ollama.com/) and pull a model (for example, `ollama pull llama3.1`).

### Step 2: Download & Install Dependencies

```bash
git clone <YOUR-GITHUB-REPO-URL>
cd "Open DeepReview"
pnpm install
```

### Step 3: Start the App

Open a terminal and run:

```bash
pnpm dev:web
```

You'll see a local link like `http://localhost:5173`. Open it in your browser!

### Step 4: (Optional) Start the Local CORS Proxy

Some AI providers (like Groq, Cerebras, Mistral, NVIDIA NIM, SambaNova) and scholarly databases block direct browser requests due to CORS rules. If you want to use them locally, open a **second terminal** and run:

```bash
pnpm dev:proxy
```

Then point the app's proxy setting to the local proxy URL printed in that terminal.

> **Tip:** If you only use **OpenRouter**, **OpenAlex**, or local **Ollama / LM Studio**, you don't even need the proxy!

---

## How to Use the App (Step-by-Step)

1. **Open Settings** (top navigation bar) and add at least one AI provider key — or add your local Ollama / LM Studio URL (`http://localhost:11434/v1` or `http://localhost:1234/v1`).
2. **Choose a Key Storage Mode:** keep keys in memory for the current session only (great for shared computers), or lock them with a passphrase in the encrypted vault.
3. **Upload a Document:** drag and drop a PDF, LaTeX `.tex`/`.zip`/`.bib`, DOCX, PPTX, HTML, Markdown, or `.txt` file.
4. **Pick Your Rubric & Depth:** choose the matching checklist (e.g., *Academic ML & AI* or *Engineering RFCs*) and review depth (`Light` → `Extra Deep`).
5. **Check the Estimate & Run:** review the privacy badge and estimated usage/cost, then start the review.
6. **Explore Your Results:** click highlights in the document, inspect the Summary Report, audit citations & tables, or chat with your document in **Ask Doc**.
7. **Plan Your Fixes:** open the **Revision Planner** to mark comments (`Agree`, `Fixed`, etc.) and export your checklist or rebuttal.
8. **Compare Versions:** later, upload your updated draft (v2) to see your improvement scorecard!

---

## Hosting on Cloudflare (Free Tier Friendly)

**Yes — OpenDeepReview is configured to deploy as ONE Single Cloudflare Worker + Static Assets (`opendeepreview`).**

Everything lives under **one URL**:
- `https://opendeepreview.<your-subdomain>.workers.dev/` → serves the React web app (`apps/web/dist`) directly from Cloudflare's edge (with SPA routing and `_headers` security headers applied automatically).
- `https://opendeepreview.<your-subdomain>.workers.dev/v1/proxy/*` → runs the stateless zero-log CORS proxy (`apps/proxy/src/index.ts`) behind the scenes for APIs that block direct browser requests (like Google AI Studio, Groq, Cerebras, Mistral, CrossRef, Semantic Scholar, and arXiv).

Users only ever visit **one** link!

### Step 1: Log In to Cloudflare (One Time)

```bash
cd apps/proxy
npx wrangler login
```

### Step 2: Build the Web App & Deploy

```bash
# From the repository root
pnpm --filter @opendeepreview/web build

# Deploy the unified Worker + Static Assets
cd apps/proxy
npx wrangler deploy
```

Copy the `https://opendeepreview.<your-subdomain>.workers.dev` URL that Wrangler prints.

### Step 3: Lock In Your Live URL & Redeploy Once

1. Open `apps/proxy/wrangler.jsonc` and update `vars` with your real URL (no trailing slash):
   ```jsonc
   "ALLOWED_ORIGINS": "https://opendeepreview.<your-subdomain>.workers.dev",
   "ALLOW_LOCALHOST_CORS": "false",
   "PROXY_RATE_LIMIT_RPM": "120",
   "CROSSREF_MAILTO": "you@example.com"
   ```
   *(Setting `CROSSREF_MAILTO` is optional, but puts you in CrossRef's faster "Polite Pool" for citation checks.)*
2. Rebuild `apps/web` with `VITE_DEFAULT_PROXY_URL` pointing to that same URL, then redeploy:
   ```powershell
   # PowerShell (from repo root)
   $env:VITE_DEFAULT_PROXY_URL="https://opendeepreview.<your-subdomain>.workers.dev"
   pnpm --filter @opendeepreview/web build
   cd apps/proxy
   npx wrangler deploy
   ```
   *(Or leave `VITE_DEFAULT_PROXY_URL` blank and paste your Worker URL inside **Settings → Proxy URL**.)*

### Optional: Auto-Deploy on Every GitHub Push (Workers Builds)

In the [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → select **`opendeepreview`** → **Settings** → **Builds** → connect your GitHub repository:
- **Root directory:** *(leave empty)*
- **Build command:** `pnpm --filter @opendeepreview/web build`
- **Deploy command:** `pnpm --filter @opendeepreview/proxy run deploy`
- **Environment variables:**
  - `NODE_VERSION` = `22`
  - `VITE_DEFAULT_PROXY_URL` = `https://opendeepreview.<your-subdomain>.workers.dev`

> **Note on the 25 MiB asset limit:** `apps/web/public/.assetsignore` automatically excludes the `25.62 MiB` `ort-wasm-simd-threaded.asyncify-*.wasm` file so deploys stay under Cloudflare's 25 MiB per-file limit. Default `bm25-only` search and BYOK embeddings work out of the box; if you want self-hosted local-transformer WASM in production, upload that `.wasm` file to Cloudflare R2 (or a CDN) and configure `wasmPaths`.
>
> See [.env.example](.env.example) for a quick reference of all environment variables.

---

## Project Folder Map

Don't be intimidated by the folder names — here's what each piece does:

```text
Open DeepReview/
├── apps/
│   ├── web/              # The website you see & click (React 19 + Vite + Tailwind v4)
│   │   ├── src/
│   │   │   ├── components/  # Screens: upload, viewer, review, planner, diff, settings
│   │   │   ├── db/          # Browser storage (Dexie/IndexedDB) & encryption
│   │   │   ├── state/       # App state, exports, sanitization, worker messaging
│   │   │   └── workers/     # Background workers (ingest, RAG search, RLM sandbox)
│   │   ├── e2e/             # Automated browser tests (Playwright)
│   │   └── public/          # Static files & Cloudflare Pages security headers (_headers)
│   └── proxy/            # Optional stateless Cloudflare Worker CORS/SSRF proxy
│       └── wrangler.jsonc   # Cloudflare Worker deployment config
├── packages/
│   ├── core/             # The "brain": schemas, 7 rubrics, key router, parsers, RAG, RLM, DAG
│   └── eval/             # Sample benchmark documents & accuracy grader
├── .env.example          # Sample config variables
├── PRIVACY.md            # Detailed security & privacy documentation
├── LICENSE               # MIT License
└── package.json          # Top-level scripts
```

---

## Commands for Developers

Run these from the root folder:

| Command | What It Does |
| :--- | :--- |
| `pnpm dev:web` | Start the web app locally with hot reload |
| `pnpm dev:proxy` | Start the Cloudflare Worker proxy locally |
| `pnpm typecheck` | Check TypeScript types across all 4 packages |
| `pnpm test` | Run unit & integration tests (core, proxy, web, eval) |
| `pnpm build` | Build the production web app + dry-run the proxy deploy |
| `pnpm eval` | Run the Golden Corpus benchmark (checks recall on planted issues) |
| `pnpm test:e2e` | Run Playwright browser tests against the built app |

### Verified Test & Benchmark Snapshot

- **`pnpm typecheck`:** 4/4 packages passing (`core`, `proxy`, `web`, `eval`)
- **`pnpm test`:** 21/21 test files, 121/121 tests passing
- **`pnpm build`:** Production Vite build + `wrangler deploy --dry-run` passing
- **`pnpm eval`:** **95.5%** (21/22) Golden Corpus recall *(target: `>= 85%`)*
- **`pnpm test:e2e`:** 4/4 Playwright E2E tests passing

---

## Troubleshooting & FAQ

**Q: Do I have to pay for OpenDeepReview?**
No — the software itself is free and MIT-licensed. You only pay whatever your chosen AI provider charges for your own API key (or **$0** if you use a free tier or local Ollama/LM Studio).

**Q: Why did my API call fail with a CORS error?**
Some providers block websites from calling them directly for browser security reasons. Either switch to a CORS-friendly provider (like OpenRouter or local Ollama), or run/deploy `apps/proxy` and enter its URL in Settings.

**Q: I forgot my encrypted key vault passphrase. Can you recover it?**
No — because there is no backend server, encryption happens 100% on your device. If you forget it, use **Panic Wipe** (or reset the key pool) and re-enter your API keys.

**Q: Does the Cloudflare Worker proxy save my API keys or documents?**
No. It is completely stateless (no KV, D1, R2, or Durable Objects), only forwards required headers to allowlisted hosts, and scrubs all secrets from logs.

**Q: `pnpm install` or `pnpm test` complains about Node version.**
Make sure you are running **Node.js 22+** (`node -v`) and **pnpm 10+** (`pnpm -v`).

**Q: Is this affiliated with Google or Google Deep Review?**
No. OpenDeepReview is an independent, clean-room, MIT-licensed project owned by **Adad Al Shabab**.

---

## Plain-English Glossary

- **BYOK (Bring Your Own Key):** You paste in your own API key from an AI company instead of paying a middleman subscription.
- **CORS:** A browser safety rule that sometimes stops websites from talking directly to certain APIs. The optional Cloudflare Worker proxy solves this cleanly.
- **IndexedDB:** A built-in database inside your web browser. That's how OpenDeepReview saves your files on *your* computer with no cloud account.
- **Markdown IR:** An internal, cleaned-up Markdown version of whatever file you uploaded (PDF, Word, Slides, LaTeX) so every tool can read it consistently.
- **RAG (Retrieval-Augmented Generation):** Smart local search that finds the most relevant sections of your document before asking the AI a question.
- **RLM (Recursive Language Model):** A safe technique for giant documents where the AI searches and inspects pieces inside a locked sandbox worker instead of reading 500,000 tokens all at once.
- **Web Worker:** A background helper thread inside your browser so parsing huge files doesn't freeze the screen.
- **CSP / DOMPurify:** Web security tools that block sneaky code hidden inside uploaded documents from running in your browser.

---

## Author & License

Owned and maintained by **Adad Al Shabab**.

Released under the [MIT License](LICENSE) — free to use, modify, and share.
