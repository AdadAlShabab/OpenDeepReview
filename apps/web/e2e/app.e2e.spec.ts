import { expect, test, type Download } from "@playwright/test";
import {
  clearBrowserStorage,
  installApiMocks,
  SAMPLE_V1_MARKDOWN,
  SAMPLE_V2_MARKDOWN,
  SAMPLE_XSS_HTML,
} from "./helpers.js";

async function readDownloadText(download: Download): Promise<string> {
  const stream = await download.createReadStream();
  if (!stream) {
    throw new Error(`Missing download stream for ${download.suggestedFilename()}`);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

test.describe("OpenDeepReview End-to-End Journeys", () => {
  test.beforeEach(async ({ page }) => {
    await clearBrowserStorage(page);
  });

  test("1. Key Setup (mocked) & Privacy Gate enforces MAY_TRAIN consent and shows LOCAL_PRIVATE badge", async ({
    page,
  }) => {
    await installApiMocks(page);
    await page.goto("/");

    // Open Settings modal and add a Google AI Studio key (MAY_TRAIN)
    await page.getByTestId("key-pool-pill").click();
    const dialog = page.getByRole("dialog", {
      name: /Key Pool, Privacy & Vault Settings/i,
    });
    await expect(dialog).toBeVisible();

    await dialog.getByLabel("Provider", { exact: true }).selectOption("google-ai-studio");
    await dialog.getByLabel("API Key", { exact: true }).fill("AIzaSyMockGeminiKey123456");
    await dialog.getByLabel("Key label", { exact: true }).fill("Gemini Free Tier");
    await dialog.getByRole("button", { name: "Add Key to Pool" }).click();

    await expect(dialog.getByText("Gemini Free Tier")).toBeVisible();
    await expect(dialog.getByText("MAY TRAIN", { exact: true })).toBeVisible();

    // Probe mocked key via "Test Key"
    await dialog.getByRole("button", { name: "Test Key" }).click();
    await expect(dialog.getByText(/\d+ms/)).toBeVisible();

    // Also verify LOCAL_PRIVATE badge for Ollama
    await dialog.getByLabel("Provider", { exact: true }).selectOption("ollama");
    await dialog.getByLabel("Key label", { exact: true }).fill("Local Ollama");
    await dialog.getByRole("button", { name: "Add Key to Pool" }).click();
    await expect(dialog.getByText("Local Ollama")).toBeVisible();
    await expect(dialog.getByText("LOCAL PRIVATE", { exact: true })).toBeVisible();

    await dialog.getByRole("button", { name: "Close settings" }).click();

    // Pre-run privacy consent gate appears on landing view because MAY_TRAIN key is active
    const consentCheckbox = page.getByTestId("privacy-consent-checkbox");
    await expect(consentCheckbox).toBeVisible();

    // Stage a document first
    await page.getByTestId("file-upload-input").setInputFiles({
      name: "paper-v1.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(SAMPLE_V1_MARKDOWN, "utf8"),
    });
    await expect(page.getByTestId("staged-doc-summary")).toBeVisible();

    // Attempting to start review without checking MAY_TRAIN consent must be blocked
    await page.getByTestId("start-review-btn").click();
    await expect(page.getByRole("alert")).toContainText(/MAY_TRAIN/i);

    // Checking consent allows review to proceed
    await consentCheckbox.check();
    await page.getByTestId("start-review-btn").click();
    await expect(page).toHaveURL(/\/review\/rev_/);
  });

  test("2 & 3. Document Upload, Highlight Sync, Revision Planner Triage & Exports", async ({
    page,
  }) => {
    await installApiMocks(page);
    await page.goto("/");

    // Add OpenRouter key (ZERO_RETENTION)
    await page.getByTestId("key-pool-pill").click();
    const dialog = page.getByRole("dialog", {
      name: /Key Pool, Privacy & Vault Settings/i,
    });
    await dialog.getByLabel("Provider", { exact: true }).selectOption("openrouter");
    await dialog.getByLabel("API Key", { exact: true }).fill("sk-or-v1-mock-key-001");
    await dialog.getByLabel("Key label", { exact: true }).fill("OpenRouter Primary");
    await dialog.getByRole("button", { name: "Add Key to Pool" }).click();
    await expect(
      dialog.getByText("ZERO RETENTION", { exact: true }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Close settings" }).click();

    // Upload v1 markdown document
    await page.getByTestId("file-upload-input").setInputFiles({
      name: "sparse-routing-v1.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(SAMPLE_V1_MARKDOWN, "utf8"),
    });
    await expect(page.getByTestId("staged-doc-summary")).toContainText(
      "Empirical Evaluation of Sparse Routing",
    );

    // Select Light preset and start mocked review
    await page.getByRole("button", { name: /Light/i }).click();
    await page.getByTestId("start-review-btn").click();
    await expect(page).toHaveURL(/\/review\/rev_/);

    // Verify split-pane Document Viewer + 7 Inspector tabs render
    await expect(
      page.getByRole("tablist", { name: "Review inspector tabs" }).getByRole("tab"),
    ).toHaveCount(7);

    const commentCards = page.locator('[data-testid^="comment-card-"]');
    await expect(commentCards).toHaveCount(2);

    // Click first comment and verify document line highlight sync
    const firstCard = commentCards.nth(0);
    const secondCard = commentCards.nth(1);
    await firstCard.click();
    await expect(firstCard).toHaveAttribute("data-selected", "true");
    await expect(secondCard).toHaveAttribute("data-selected", "false");

    const selectedHighlightedLine = page.locator(
      '[data-highlighted="true"].ring-1',
    );
    await expect(selectedHighlightedLine.first()).toBeVisible();

    // Click a highlighted line belonging to the second comment -> verify comment selection syncs back
    const otherHighlightedLine = page
      .locator('[data-highlighted="true"]:not(.ring-1)')
      .first();
    await expect(otherHighlightedLine).toBeVisible();
    await otherHighlightedLine.click();
    await expect(secondCard).toHaveAttribute("data-selected", "true");
    await expect(firstCard).toHaveAttribute("data-selected", "false");

    // Verify Summary Report tab renders sanitized Markdown
    await page.getByRole("tab", { name: "Summary Report" }).click();
    await expect(page.getByTestId("summary-report-html")).toContainText(
      "Single unseeded split lacks multi-seed variance bounds",
    );

    // Verify Markdown Report export from Workspace
    await page.getByTestId("export-menu-btn").click();
    const mdDownloadPromise = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: /Markdown Report/i }).click();
    const mdDownload = await mdDownloadPromise;
    expect(mdDownload.suggestedFilename()).toMatch(/-review\.md$/);
    const mdContent = await readDownloadText(mdDownload);
    expect(mdContent).toContain("OpenDeepReview");

    // Navigate to Revision Planner (/review/:id/plan)
    await page
      .getByRole("main")
      .getByRole("link", { name: "Revision Planner" })
      .click();
    await expect(page).toHaveURL(/\/review\/rev_.*\/plan$/);

    const plannerItems = page.locator('[data-testid^="planner-item-"]');
    await expect(plannerItems).toHaveCount(2);

    // Extract comment IDs from data-testid
    const firstIdAttr = await plannerItems.nth(0).getAttribute("data-testid");
    const secondIdAttr = await plannerItems.nth(1).getAttribute("data-testid");
    const firstCommentId = firstIdAttr!.replace("planner-item-", "");
    const secondCommentId = secondIdAttr!.replace("planner-item-", "");

    // Triage through Agree, Discuss, Clarify, Fixed, Won't Fix and verify persistence
    await page.getByTestId(`triage-btn-${firstCommentId}-DISCUSS`).click();
    await page.getByTestId(`triage-btn-${firstCommentId}-CLARIFY`).click();
    await page.getByTestId(`triage-btn-${firstCommentId}-FIXED`).click();
    await page.getByTestId(`triage-btn-${secondCommentId}-WONT_FIX`).click();
    await page.getByTestId(`triage-btn-${secondCommentId}-AGREE`).click();

    await plannerItems
      .nth(0)
      .getByPlaceholder("Owner (e.g., Alice / Legal)...")
      .fill("Dr. Ada");
    await plannerItems
      .nth(0)
      .getByPlaceholder("Author response / action plan note...")
      .fill("Re-ran across 5 seeds with standard deviation.");

    await expect(page.getByTestId("planner-progress-text")).toContainText(
      "2/2 Critical & Major issues addressed (2/2 total triaged)",
    );

    // Verify Checklist CSV export
    const csvDownloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "Checklist CSV" }).click();
    const csvDownload = await csvDownloadPromise;
    expect(csvDownload.suggestedFilename()).toMatch(/-checklist\.csv$/);
    const csvText = await readDownloadText(csvDownload);
    expect(csvText).toContain("FIXED");
    expect(csvText).toContain("Dr. Ada");

    // Verify Rebuttal Letter export
    await page.getByRole("button", { name: "Draft Rebuttal Letter" }).click();
    const rebuttalDownloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download .md" }).click();
    const rebuttalDownload = await rebuttalDownloadPromise;
    expect(rebuttalDownload.suggestedFilename()).toMatch(/-rebuttal\.md$/);
    const rebuttalText = await readDownloadText(rebuttalDownload);
    expect(rebuttalText).toContain("Re-ran across 5 seeds");
  });

  test("4 & 5. Encrypted Backup, Panic Wipe & Restore, plus v1-to-v2 Diff Scorecard", async ({
    page,
  }, testInfo) => {
    await installApiMocks(page);
    await page.goto("/");

    // Setup key, upload v1 doc, run review, and add a triage note
    await page.getByTestId("key-pool-pill").click();
    const dialog = page.getByRole("dialog", {
      name: /Key Pool, Privacy & Vault Settings/i,
    });
    await dialog.getByLabel("Provider", { exact: true }).selectOption("openrouter");
    await dialog.getByLabel("API Key", { exact: true }).fill("sk-or-v1-backup-test");
    await dialog.getByRole("button", { name: "Add Key to Pool" }).click();
    await dialog.getByRole("button", { name: "Close settings" }).click();

    await page.getByTestId("file-upload-input").setInputFiles({
      name: "sparse-routing-v1.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(SAMPLE_V1_MARKDOWN, "utf8"),
    });
    await page.getByRole("button", { name: /Light/i }).click();
    await page.getByTestId("start-review-btn").click();
    await expect(page).toHaveURL(/\/review\/rev_/);
    const reviewUrl = page.url();

    // Triage a comment so we can verify triage survives backup -> wipe -> restore
    await page
      .getByRole("main")
      .getByRole("link", { name: "Revision Planner" })
      .click();
    const firstPlannerItem = page
      .locator('[data-testid^="planner-item-"]')
      .first();
    const cid = (await firstPlannerItem.getAttribute("data-testid"))!.replace(
      "planner-item-",
      "",
    );
    await page.getByTestId(`triage-btn-${cid}-AGREE`).click();
    await firstPlannerItem
      .getByPlaceholder("Author response / action plan note...")
      .fill("Persisted backup triage note");

    // Export encrypted .odr-backup.json
    await page.getByTestId("key-pool-pill").click();
    await dialog.getByLabel("Backup passphrase", { exact: true }).fill("correct-horse-battery");
    await dialog
      .getByLabel("Include API keys inside encrypted backup")
      .check();

    const backupDownloadPromise = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "Export Backup" }).click();
    const backupDownload = await backupDownloadPromise;
    expect(backupDownload.suggestedFilename()).toMatch(/\.odr-backup\.json$/);
    const backupPath = testInfo.outputPath("e2e-backup.odr-backup.json");
    await backupDownload.saveAs(backupPath);
    await expect(
      dialog.getByText("Encrypted .odr-backup.json exported."),
    ).toBeVisible();

    // Trigger Panic Wipe
    await dialog
      .getByRole("button", { name: "Panic Wipe All Local Data" })
      .click();
    await dialog
      .getByRole("button", { name: "Confirm Permanent Wipe" })
      .click();
    await dialog.getByRole("button", { name: "Close settings" }).click();

    // Verify all local state & keys are wiped
    await expect(page.getByTestId("key-pool-pill")).toContainText(
      "Configure API Keys",
    );
    await page.goto("/");
    await expect(page.getByText("No local documents stored yet.")).toBeVisible();

    // Restore from encrypted .odr-backup.json with passphrase
    await page.getByTestId("key-pool-pill").click();
    await dialog.getByLabel("Backup passphrase", { exact: true }).fill("correct-horse-battery");
    await dialog
      .locator('input[type="file"][accept=".json,.odr-backup.json"]')
      .setInputFiles(backupPath);
    await expect(
      dialog.getByText(/Restored 1 doc\(s\), 1 review\(s\), 1 triage item\(s\)/),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Close settings" }).click();

    await expect(page.getByTestId("key-pool-pill")).toContainText("1 Key Ready");
    await expect(
      page.getByText("Empirical Evaluation of Sparse Routing", { exact: true }),
    ).toBeVisible();

    // Verify review & triage note are intact after restore
    await page.goto(`${reviewUrl}/plan`);
    await expect(
      page.locator('input[value="Persisted backup triage note"]'),
    ).toBeVisible();

    // Navigate to v1-to-v2 Diff Scorecard (/review/:id/diff)
    await page.getByRole("link", { name: /Version Diff \(v2\)/i }).click();
    await expect(page).toHaveURL(/\/review\/rev_.*\/diff$/);

    await page.getByTestId("v2-upload-input").setInputFiles({
      name: "sparse-routing-v2.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(SAMPLE_V2_MARKDOWN, "utf8"),
    });

    await expect(page.getByTestId("run-diff-btn")).toBeEnabled();
    await page.getByTestId("run-diff-btn").click();

    const scorecard = page.getByTestId("diff-scorecard");
    await expect(scorecard).toBeVisible();
    await expect(scorecard).toContainText(/Resolved\s*1/);
    await expect(scorecard).toContainText(/Partial\s*1/);
    await expect(scorecard).toContainText(/New Issues\s*1/);
    await expect(
      page.getByText("Unnormalized gating temperature in Layer 4"),
    ).toBeVisible();
  });

  test("6. XSS Payload Sanitization & Zero CSP Violations across Document Preview and LLM Review", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const cspViolations: string[] = [];

    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    page.on("console", (msg) => {
      if (
        msg.type() === "error" &&
        /Content Security Policy|CSP/i.test(msg.text())
      ) {
        cspViolations.push(msg.text());
      }
    });

    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (ev) => {
        const w = window as unknown as { __cspViolations?: string[] };
        w.__cspViolations = w.__cspViolations ?? [];
        w.__cspViolations.push(
          `${ev.violatedDirective}:${ev.blockedURI || "inline"}`,
        );
      });
    });

    await installApiMocks(page, { xssMode: true });
    await page.goto("/");

    // Add key
    await page.getByTestId("key-pool-pill").click();
    const dialog = page.getByRole("dialog", {
      name: /Key Pool, Privacy & Vault Settings/i,
    });
    await dialog.getByLabel("Provider", { exact: true }).selectOption("openrouter");
    await dialog.getByLabel("API Key", { exact: true }).fill("sk-or-v1-xss-test");
    await dialog.getByRole("button", { name: "Add Key to Pool" }).click();
    await dialog.getByRole("button", { name: "Close settings" }).click();

    // Upload HTML containing XSS payloads
    await page.getByTestId("file-upload-input").setInputFiles({
      name: "xss-probe.html",
      mimeType: "text/html",
      buffer: Buffer.from(SAMPLE_XSS_HTML, "utf8"),
    });
    await expect(page.getByTestId("staged-doc-summary")).toBeVisible();

    await page.getByRole("button", { name: /Light/i }).click();
    await page.getByTestId("start-review-btn").click();
    await expect(page).toHaveURL(/\/review\/rev_/);

    // Check HTML Preview mode in Document Viewer
    await page.getByRole("button", { name: "HTML Preview" }).click();
    await expect(
      page.getByText(
        "This security test paragraph evaluates sanitization of untrusted markup.",
        { exact: true },
      ),
    ).toBeVisible();

    // Check Summary Report tab (contains XSS payload from mocked LLM)
    await page.getByRole("tab", { name: "Summary Report" }).click();
    await expect(page.getByTestId("summary-report-html")).toContainText(
      "Sanitization check complete.",
    );

    // Switch back to Comments tab
    await page.getByRole("tab", { name: /Comments/i }).click();
    await expect(page.locator('[data-testid^="comment-card-"]')).toHaveCount(1);

    // Verify no XSS script executed, no dangerous DOM nodes/attributes exist, and zero errors/CSP violations
    const securityAudit = await page.evaluate(() => {
      const w = window as unknown as {
        __xssTriggered?: unknown;
        __cspViolations?: string[];
      };
      const root = document.getElementById("root");
      const scriptsInRoot = root ? root.querySelectorAll("script").length : 0;
      const onerrorAttrs = document.querySelectorAll("[onerror]").length;
      const jsLinks = document.querySelectorAll('a[href^="javascript:"]').length;
      return {
        xssTriggered: w.__xssTriggered,
        cspEvents: w.__cspViolations ?? [],
        scriptsInRoot,
        onerrorAttrs,
        jsLinks,
      };
    });

    expect(securityAudit.xssTriggered).toBeUndefined();
    expect(securityAudit.scriptsInRoot).toBe(0);
    expect(securityAudit.onerrorAttrs).toBe(0);
    expect(securityAudit.jsLinks).toBe(0);
    expect(
      securityAudit.cspEvents.filter((e) =>
        /inline|script-src-elem|script-src-attr|font-src/i.test(e),
      ),
    ).toEqual([]);
    expect(
      cspViolations.filter((msg) =>
        /inline|script-src-elem|script-src-attr|font-src/i.test(msg),
      ),
    ).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
