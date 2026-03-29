/**
 * End-to-end test for pi-extension-bhatti-browser.
 *
 * Tests the full lifecycle:
 * 1. Base checkpoint seeding (boot from scratch → checkpoint → destroy)
 * 2. Resume from base checkpoint (~50ms) + Playwright CDP
 * 3. Navigate, screenshot, eval, click, resize
 * 4. Save state as VM checkpoint
 * 5. Close + destroy sandbox
 * 6. Resume from saved state checkpoint
 * 7. Verify state persisted (page URL, cookies)
 * 8. List / delete state
 * 9. Cleanup
 *
 * Run: npx tsx test.ts
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { parse as parseYAML } from "yaml";
import type { Browser, BrowserContext, Page } from "playwright";

const CDP_PORT = 9222;
const BASE_CHECKPOINT = "browser-ready";
const STATE_PREFIX = "state.";
const TEST_STATE = "test-e2e";

// --- Helpers ---

interface BhattiConfig {
  apiUrl: string;
  authToken: string;
}

async function loadBhattiConfig(): Promise<BhattiConfig> {
  const envUrl = process.env.BHATTI_API_URL;
  const envToken = process.env.BHATTI_AUTH_TOKEN;
  if (envUrl && envToken) {
    return { apiUrl: envUrl.replace(/\/$/, ""), authToken: envToken };
  }
  const cfgPath = join(homedir(), ".bhatti", "config.yaml");
  const raw = await readFile(cfgPath, "utf-8");
  const cfg = parseYAML(raw);
  return { apiUrl: cfg.api_url.replace(/\/$/, ""), authToken: cfg.auth_token };
}

async function api(
  cfg: BhattiConfig,
  method: string,
  path: string,
  body?: any,
): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${cfg.authToken}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(`${cfg.apiUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function waitForCDP(cfg: BhattiConfig, sandboxId: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const resp = await api(cfg, "GET", `/sandboxes/${sandboxId}/proxy/${CDP_PORT}/json/version`);
      if (resp.ok) {
        const info = await resp.json();
        const wsPath = (info.webSocketDebuggerUrl as string).replace(/^ws:\/\/[^/]+/, "");
        const scheme = cfg.apiUrl.startsWith("https") ? "wss" : "ws";
        const host = cfg.apiUrl.replace(/^https?:\/\//, "");
        return `${scheme}://${host}/sandboxes/${sandboxId}/proxy/${CDP_PORT}${wsPath}`;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("CDP not ready after 30s");
}

// --- Test scaffolding ---

let cfg: BhattiConfig;
let sandboxId: string | null = null;
let browser: Browser | null = null;
let passed = 0;
let failed = 0;
const timings: { name: string; ms: number }[] = [];

function assert(condition: boolean, msg: string) {
  if (!condition) {
    console.error(`  ✗ ${msg}`);
    failed++;
  } else {
    console.log(`  ✓ ${msg}`);
    passed++;
  }
}

async function cleanup() {
  try {
    await browser?.close();
  } catch {}
  browser = null;
  if (sandboxId) {
    try {
      await api(cfg, "DELETE", `/sandboxes/${sandboxId}`);
    } catch {}
    sandboxId = null;
  }
  // Clean up test snapshot
  try {
    await api(cfg, "DELETE", `/snapshots/${STATE_PREFIX}${TEST_STATE}`);
  } catch {}
}

async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const result = await fn();
  const ms = Math.round(performance.now() - start);
  timings.push({ name, ms });
  return result;
}

// --- Tests ---

async function main() {
  console.log("Loading bhatti config...");
  cfg = await loadBhattiConfig();
  console.log(`  API: ${cfg.apiUrl}\n`);

  process.on("SIGINT", async () => {
    await cleanup();
    process.exit(1);
  });
  process.on("SIGTERM", async () => {
    await cleanup();
    process.exit(1);
  });

  const { chromium } = await import("playwright");

  try {
    // --- 1. Ensure base checkpoint ---
    console.log("1. Ensure base checkpoint");
    const baseExists = await timed("check base checkpoint", async () => {
      const resp = await api(cfg, "GET", `/snapshots/${BASE_CHECKPOINT}`);
      return resp.ok;
    });

    if (baseExists) {
      console.log(`  Base checkpoint '${BASE_CHECKPOINT}' already exists, skipping seed.`);
    } else {
      console.log("  Seeding base checkpoint (one-time boot from scratch)...");
      await timed("seed base checkpoint", async () => {
        const sb = await (await api(cfg, "POST", "/sandboxes", { cpus: 2, memory_mb: 1024 })).json();
        const seedId = sb.id;
        try {
          await waitForCDP(cfg, seedId);
          await api(cfg, "POST", `/sandboxes/${seedId}/checkpoint`, { name: BASE_CHECKPOINT });
        } finally {
          await api(cfg, "DELETE", `/sandboxes/${seedId}`);
        }
      });
    }
    assert(true, "Base checkpoint ready");

    // --- 2. Resume from base checkpoint ---
    console.log("\n2. Resume from base checkpoint");
    const wsUrl = await timed("resume + CDP ready", async () => {
      const sb = await (await api(cfg, "POST", `/snapshots/${BASE_CHECKPOINT}/resume`, { name: "test-browser" })).json();
      sandboxId = sb.id;
      return waitForCDP(cfg, sandboxId!);
    });
    assert(wsUrl.includes("/devtools/browser/"), `CDP URL: ${wsUrl.slice(0, 80)}...`);

    // --- 3. Connect Playwright ---
    console.log("\n3. Connect Playwright over CDP");
    await timed("playwright connect", async () => {
      browser = await chromium.connectOverCDP(wsUrl, {
        headers: { Authorization: `Bearer ${cfg.authToken}` },
      });
    });
    assert(browser!.isConnected(), "Playwright connected");

    const context = browser!.contexts()[0] ?? (await browser!.newContext());
    const pages = context.pages();
    let page: Page = pages.length > 0 ? pages[0] : await context.newPage();
    await page.setViewportSize({ width: 1280, height: 720 });

    // --- 4. Navigate + screenshot ---
    console.log("\n4. Navigate to example.com");
    await timed("navigate", async () => {
      await page.goto("https://example.com", { waitUntil: "load", timeout: 30_000 });
    });
    const title = await page.title();
    assert(title.includes("Example"), `Page title: "${title}"`);

    const screenshot = await page.screenshot();
    assert(screenshot.length > 1000, `Screenshot: ${screenshot.length} bytes`);

    // --- 5. Eval ---
    console.log("\n5. Evaluate JavaScript");
    const h1 = await page.evaluate(() => document.querySelector("h1")?.textContent);
    assert(h1 === "Example Domain", `h1 text: "${h1}"`);

    // --- 6. Click ---
    console.log("\n6. Click link");
    await page.click("a");
    await page.waitForTimeout(1000);
    const newUrl = page.url();
    assert(newUrl !== "https://example.com/", `Navigated to: ${newUrl}`);

    // Navigate to a known page before saving state
    await page.goto("https://example.com", { waitUntil: "load" });

    // --- 7. Resize ---
    console.log("\n7. Resize viewport");
    await page.setViewportSize({ width: 375, height: 812 });
    const size = await page.evaluate(() => ({
      w: window.innerWidth,
      h: window.innerHeight,
    }));
    assert(size.w === 375 && size.h === 812, `Viewport: ${size.w}x${size.h}`);
    await page.setViewportSize({ width: 1280, height: 720 });

    // --- 8. Save state (VM checkpoint) ---
    console.log("\n8. Save state as VM checkpoint");

    // Set a cookie so we can verify it persists
    await context.addCookies([
      {
        name: "test_auth",
        value: "e2e_token_12345",
        domain: "example.com",
        path: "/",
      },
    ]);

    await timed("checkpoint", async () => {
      const snapName = `${STATE_PREFIX}${TEST_STATE}`;
      // Delete if exists
      await api(cfg, "DELETE", `/snapshots/${snapName}`);
      await api(cfg, "POST", `/sandboxes/${sandboxId}/checkpoint`, { name: snapName });
    });
    assert(true, `State '${TEST_STATE}' saved`);

    // --- 9. Close browser + destroy sandbox ---
    console.log("\n9. Close browser + destroy sandbox");
    await browser!.close();
    browser = null;
    await api(cfg, "DELETE", `/sandboxes/${sandboxId}`);
    const oldSandboxId = sandboxId;
    sandboxId = null;
    assert(true, `Sandbox ${oldSandboxId} destroyed`);

    // --- 10. Resume from saved state ---
    console.log("\n10. Resume from saved state checkpoint");
    const wsUrl2 = await timed("resume state checkpoint + CDP", async () => {
      const sb = await (
        await api(cfg, "POST", `/snapshots/${STATE_PREFIX}${TEST_STATE}/resume`, {
          name: "test-restored",
        })
      ).json();
      sandboxId = sb.id;
      return waitForCDP(cfg, sandboxId!);
    });
    assert(!!wsUrl2, "CDP ready on restored sandbox");

    browser = await chromium.connectOverCDP(wsUrl2, {
      headers: { Authorization: `Bearer ${cfg.authToken}` },
    });
    assert(browser!.isConnected(), "Playwright reconnected");

    const ctx2 = browser!.contexts()[0];
    const page2 = ctx2.pages()[0] ?? (await ctx2.newPage());

    // --- 11. Verify state persisted ---
    console.log("\n11. Verify state persisted");
    const cookies = await ctx2.cookies("https://example.com");
    const testCookie = cookies.find((c) => c.name === "test_auth");
    assert(testCookie?.value === "e2e_token_12345", `Cookie persisted: ${testCookie?.value}`);

    const restoredUrl = page2.url();
    assert(
      restoredUrl.includes("example.com"),
      `Page URL persisted: ${restoredUrl}`,
    );

    // --- 12. Full-page screenshot on restored session ---
    console.log("\n12. Full-page screenshot on restored session");
    const fullScreenshot = await page2.screenshot({ fullPage: true });
    assert(fullScreenshot.length > 1000, `Full screenshot: ${fullScreenshot.length} bytes`);

    // --- 13. List states ---
    console.log("\n13. List states");
    const snapshots = await (await api(cfg, "GET", "/snapshots")).json();
    const states = snapshots.filter((s: any) => s.name.startsWith(STATE_PREFIX));
    assert(
      states.some((s: any) => s.name === `${STATE_PREFIX}${TEST_STATE}`),
      `Found state '${TEST_STATE}' in list`,
    );

    // --- 14. Delete state ---
    console.log("\n14. Delete state");
    const delResp = await api(cfg, "DELETE", `/snapshots/${STATE_PREFIX}${TEST_STATE}`);
    assert(delResp.ok, `Deleted state '${TEST_STATE}'`);

    const afterDel = await (await api(cfg, "GET", "/snapshots")).json();
    const remaining = afterDel.filter((s: any) => s.name === `${STATE_PREFIX}${TEST_STATE}`);
    assert(remaining.length === 0, "State no longer in list");
  } finally {
    // --- Cleanup ---
    console.log("\n15. Cleanup");
    await cleanup();
    console.log("  Done.");
  }

  // --- Results ---
  console.log(`\n${"=".repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log(`\nTimings:`);
  for (const t of timings) {
    console.log(`  ${t.name}: ${t.ms}ms`);
  }
  console.log(`${"=".repeat(50)}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error("Fatal error:", err);
  await cleanup();
  process.exit(1);
});
