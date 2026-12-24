import fs from "node:fs";
import { chromium, defineConfig, devices } from "@playwright/test";

// Ensure local loopback checks (Playwright webServer readiness probe) bypass sandbox HTTP_PROXY.
for (const key of ["NO_PROXY", "no_proxy"] as const) {
  const existing = process.env[key];
  const parts = new Set(
    (existing ? existing.split(",") : [])
      .map((s: string) => s.trim())
      .filter(Boolean),
  );
  parts.add("127.0.0.1");
  parts.add("localhost");
  process.env[key] = Array.from(parts).join(",");
}

function resolveDesktopProject() {
  const baseDevice = devices["Desktop Chrome"];

  if (process.platform === "win32" && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
    let hasBundledChromium = false;
    try {
      hasBundledChromium = fs.existsSync(chromium.executablePath());
    } catch {
      hasBundledChromium = false;
    }

    if (!hasBundledChromium) {
      const chromePaths = [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ];
      if (chromePaths.some((p) => fs.existsSync(p))) {
        return {
          name: "chromium",
          use: { ...baseDevice, channel: "chrome" as const },
        };
      }

      const edgePaths = [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      ];
      if (edgePaths.some((p) => fs.existsSync(p))) {
        return {
          name: "chromium",
          use: { ...baseDevice, channel: "msedge" as const },
        };
      }
    }
  }

  return {
    name: "chromium",
    use: { ...baseDevice },
  };
}

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: "http://127.0.0.1:4173",
    acceptDownloads: true,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [resolveDesktopProject()],
  webServer: {
    command: "pnpm preview --host 127.0.0.1 --port 4173 --strictPort",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
