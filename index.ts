import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { Browser, BrowserContext, Page } from "playwright";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { parse as parseYAML } from "yaml";

const MAX_EVAL_OUTPUT = 10_000;
const CDP_PORT = 9222;
const CDP_POLL_INTERVAL_MS = 500;
const CDP_POLL_TIMEOUT_MS = 30_000;
const SANDBOX_CPUS = 2;
const SANDBOX_MEMORY_MB = 1024;
const BASE_CHECKPOINT = "browser-ready";
const STATE_PREFIX = "state.";

// --- Bhatti config ---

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
  try {
    const raw = await readFile(cfgPath, "utf-8");
    const cfg = parseYAML(raw);
    const apiUrl = cfg.api_url;
    const authToken = cfg.auth_token;
    if (!apiUrl || !authToken) {
      throw new Error(`Missing api_url or auth_token in ${cfgPath}`);
    }
    return { apiUrl: apiUrl.replace(/\/$/, ""), authToken };
  } catch (err: any) {
    throw new Error(
      `Cannot load bhatti config: ${err.message}. ` +
        `Set BHATTI_API_URL + BHATTI_AUTH_TOKEN env vars, or run 'bhatti setup'.`,
    );
  }
}

// --- Bhatti API helpers ---

async function bhattiRequest(
  cfg: BhattiConfig,
  method: string,
  path: string,
  body?: any,
): Promise<Response> {
  const url = `${cfg.apiUrl}${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.authToken}`,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  return fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

interface Snapshot {
  id: string;
  name: string;
  source_sandbox: string;
  size_mb: number;
  created_at: string;
}

async function snapshotExists(cfg: BhattiConfig, name: string): Promise<boolean> {
  const resp = await bhattiRequest(cfg, "GET", `/snapshots/${name}`);
  return resp.ok;
}

async function listSnapshots(cfg: BhattiConfig): Promise<Snapshot[]> {
  const resp = await bhattiRequest(cfg, "GET", "/snapshots");
  if (!resp.ok) return [];
  return resp.json();
}

async function deleteSnapshot(cfg: BhattiConfig, name: string): Promise<void> {
  await bhattiRequest(cfg, "DELETE", `/snapshots/${name}`);
}

async function resumeSnapshot(
  cfg: BhattiConfig,
  snapName: string,
  sandboxName?: string,
): Promise<{ id: string }> {
  const resp = await bhattiRequest(cfg, "POST", `/snapshots/${snapName}/resume`, {
    name: sandboxName ?? "",
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Failed to resume snapshot '${snapName}': ${resp.status} ${text}`);
  }
  return resp.json();
}

async function createSandbox(cfg: BhattiConfig): Promise<{ id: string }> {
  const resp = await bhattiRequest(cfg, "POST", "/sandboxes", {
    cpus: SANDBOX_CPUS,
    memory_mb: SANDBOX_MEMORY_MB,
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Failed to create sandbox: ${resp.status} ${text}`);
  }
  return resp.json();
}

async function checkpointSandbox(
  cfg: BhattiConfig,
  sandboxId: string,
  name: string,
): Promise<void> {
  const resp = await bhattiRequest(cfg, "POST", `/sandboxes/${sandboxId}/checkpoint`, { name });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Failed to checkpoint sandbox: ${resp.status} ${text}`);
  }
}

async function destroySandbox(cfg: BhattiConfig, id: string): Promise<void> {
  const resp = await bhattiRequest(cfg, "DELETE", `/sandboxes/${id}`);
  if (!resp.ok && resp.status !== 404) {
    const text = await resp.text();
    throw new Error(`Failed to destroy sandbox: ${resp.status} ${text}`);
  }
}

async function waitForCDP(
  cfg: BhattiConfig,
  sandboxId: string,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = Date.now() + CDP_POLL_TIMEOUT_MS;
  const versionPath = `/sandboxes/${sandboxId}/proxy/${CDP_PORT}/json/version`;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Cancelled");
    try {
      const resp = await bhattiRequest(cfg, "GET", versionPath);
      if (resp.ok) {
        const info = await resp.json();
        const internalWsUrl: string = info.webSocketDebuggerUrl;
        const wsPath = internalWsUrl.replace(/^ws:\/\/[^/]+/, "");
        const scheme = cfg.apiUrl.startsWith("https") ? "wss" : "ws";
        const host = cfg.apiUrl.replace(/^https?:\/\//, "");
        return `${scheme}://${host}/sandboxes/${sandboxId}/proxy/${CDP_PORT}${wsPath}`;
      }
    } catch {
      // Not ready yet
    }
    await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
  }
  throw new Error(`CDP not ready after ${CDP_POLL_TIMEOUT_MS / 1000}s`);
}

// --- Extension ---

export default function (pi: ExtensionAPI) {
  let bhattiCfg: BhattiConfig | null = null;
  let sandboxId: string | null = null;
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;

  async function getCfg(): Promise<BhattiConfig> {
    if (!bhattiCfg) bhattiCfg = await loadBhattiConfig();
    return bhattiCfg;
  }

  async function ensureClosed() {
    if (browser) {
      try {
        await browser.close();
      } catch {}
      browser = null;
      context = null;
      page = null;
    }
    if (sandboxId) {
      try {
        const cfg = await getCfg();
        await destroySandbox(cfg, sandboxId);
      } catch {}
      sandboxId = null;
    }
  }

  /**
   * Create the base `browser-ready` checkpoint from scratch.
   * Boots a fresh sandbox, waits for CDP, checkpoints, then destroys.
   */
  async function createBaseCheckpoint(
    cfg: BhattiConfig,
    signal?: AbortSignal,
  ): Promise<void> {
    const sandbox = await createSandbox(cfg);
    try {
      if (signal?.aborted) throw new Error("Cancelled");
      await waitForCDP(cfg, sandbox.id, signal);
      if (signal?.aborted) throw new Error("Cancelled");
      await checkpointSandbox(cfg, sandbox.id, BASE_CHECKPOINT);
    } finally {
      await destroySandbox(cfg, sandbox.id);
    }
  }

  /**
   * Boot a browser sandbox. Resumes from a checkpoint (state or base),
   * connects Playwright over CDP, returns the proxied WS URL.
   *
   * If the base checkpoint fails to resume (e.g. corrupted/stale snapshot),
   * it is deleted and rebuilt from scratch before retrying once.
   */
  async function bootBrowser(
    cfg: BhattiConfig,
    snapName: string,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      const sandbox = await resumeSnapshot(cfg, snapName);
      sandboxId = sandbox.id;
    } catch (err: any) {
      // For user-saved states, nothing we can rebuild — propagate the error.
      if (snapName !== BASE_CHECKPOINT) {
        throw err;
      }

      // Base checkpoint is broken — delete and rebuild from scratch, retry once.
      try { await deleteSnapshot(cfg, BASE_CHECKPOINT); } catch {}
      await createBaseCheckpoint(cfg, signal);

      const sandbox = await resumeSnapshot(cfg, snapName);
      sandboxId = sandbox.id;
    }

    if (signal?.aborted) throw new Error("Cancelled");

    // Resumed snapshots have CDP already running, but the TCP listener
    // needs a moment after VM restore. Quick poll with tight timeout.
    return waitForCDP(cfg, sandboxId, signal);
  }

  async function connectPlaywright(
    cfg: BhattiConfig,
    wsUrl: string,
    width: number,
    height: number,
  ): Promise<void> {
    const { chromium } = await import("playwright");
    browser = await chromium.connectOverCDP(wsUrl, {
      headers: { Authorization: `Bearer ${cfg.authToken}` },
    });

    const contexts = browser.contexts();
    context = contexts.length > 0 ? contexts[0] : await browser.newContext();

    const pages = context.pages();
    page = pages.length > 0 ? pages[0] : await context.newPage();

    await page.setViewportSize({ width, height });
  }

  async function takeScreenshot(
    fullPage = false,
  ): Promise<{ type: "image"; data: string; mimeType: "image/png" }> {
    if (!page) throw new Error("No browser page open. Use browser_open first.");
    const buf = await page.screenshot({ fullPage });
    return { type: "image", data: buf.toString("base64"), mimeType: "image/png" };
  }

  // --- browser_open ---
  pi.registerTool({
    name: "browser_open",
    label: "Browser Open",
    description:
      "Launch a Chromium browser and navigate to a URL. Returns a screenshot of the page. " +
      "The browser runs in a remote bhatti sandbox. Optionally restore a saved state " +
      "(cookies, sessions, full browser state) by name.",
    parameters: Type.Object({
      url: Type.String({ description: "URL to navigate to" }),
      width: Type.Optional(
        Type.Number({ description: "Viewport width (default 1280)", default: 1280 }),
      ),
      height: Type.Optional(
        Type.Number({ description: "Viewport height (default 720)", default: 720 }),
      ),
      headless: Type.Optional(
        Type.Boolean({
          description:
            "Run browser in headless mode (default true). Set to false to open a visible browser window.",
          default: true,
        }),
      ),
      state: Type.Optional(
        Type.String({
          description:
            "Name of a saved state to restore (full browser state including cookies, localStorage, " +
            "IndexedDB, service workers — everything). Omit for a clean session.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };

      await ensureClosed();

      const cfg = await getCfg();
      const width = params.width ?? 1280;
      const height = params.height ?? 720;

      // Determine which checkpoint to resume from
      let snapName: string;
      if (params.state) {
        const stateSnap = `${STATE_PREFIX}${params.state}`;
        if (!(await snapshotExists(cfg, stateSnap))) {
          return {
            content: [
              {
                type: "text",
                text: `State "${params.state}" not found. Use browser_list_states to see available states, or browser_save_state to create one.`,
              },
            ],
            isError: true,
            details: {},
          };
        }
        snapName = stateSnap;
      } else {
        // Ensure the base checkpoint exists (one-time cost).
        // If it doesn't exist, create it. If it exists but is broken,
        // bootBrowser will handle delete + rebuild + retry.
        if (!(await snapshotExists(cfg, BASE_CHECKPOINT))) {
          await createBaseCheckpoint(cfg, signal);
          if (signal?.aborted) {
            return { content: [{ type: "text", text: "Cancelled" }] };
          }
        }
        snapName = BASE_CHECKPOINT;
      }

      // Resume from checkpoint (~50ms) and connect Playwright
      const wsUrl = await bootBrowser(cfg, snapName, signal);
      if (signal?.aborted) {
        await ensureClosed();
        return { content: [{ type: "text", text: "Cancelled" }] };
      }

      await connectPlaywright(cfg, wsUrl, width, height);
      if (signal?.aborted) {
        await ensureClosed();
        return { content: [{ type: "text", text: "Cancelled" }] };
      }

      await page!.goto(params.url, { waitUntil: "load", timeout: 30_000 });
      if (signal?.aborted) {
        await ensureClosed();
        return { content: [{ type: "text", text: "Cancelled" }] };
      }

      const screenshot = await takeScreenshot();
      const stateMsg = params.state ? ` with state "${params.state}"` : "";
      return {
        content: [
          {
            type: "text",
            text: `Opened ${params.url} (${width}x${height}) [sandbox: ${sandboxId}]${stateMsg}`,
          },
          screenshot,
        ],
        details: {},
      };
    },
  });

  // --- browser_screenshot ---
  pi.registerTool({
    name: "browser_screenshot",
    label: "Browser Screenshot",
    description: "Take a screenshot of the current page.",
    parameters: Type.Object({
      fullPage: Type.Optional(
        Type.Boolean({
          description: "Capture full scrollable page (default false)",
          default: false,
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };
      if (!page)
        return {
          content: [{ type: "text", text: "No browser open. Use browser_open first." }],
          isError: true,
        };

      const screenshot = await takeScreenshot(params.fullPage ?? false);
      return {
        content: [{ type: "text", text: "Screenshot captured." }, screenshot],
        details: {},
      };
    },
  });

  // --- browser_resize ---
  pi.registerTool({
    name: "browser_resize",
    label: "Browser Resize",
    description:
      "Resize the browser viewport. Common presets: mobile (375x812), tablet (768x1024), desktop (1280x720), wide (1920x1080). Returns a screenshot after resizing.",
    parameters: Type.Object({
      width: Type.Number({ description: "Viewport width in pixels" }),
      height: Type.Number({ description: "Viewport height in pixels" }),
    }),
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };
      if (!page)
        return {
          content: [{ type: "text", text: "No browser open. Use browser_open first." }],
          isError: true,
        };

      await page.setViewportSize({ width: params.width, height: params.height });
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };

      const screenshot = await takeScreenshot();
      return {
        content: [
          { type: "text", text: `Resized viewport to ${params.width}x${params.height}` },
          screenshot,
        ],
        details: {},
      };
    },
  });

  // --- browser_navigate ---
  pi.registerTool({
    name: "browser_navigate",
    label: "Browser Navigate",
    description: "Navigate the browser to a different URL. Returns a screenshot after navigation.",
    parameters: Type.Object({
      url: Type.String({ description: "URL to navigate to" }),
    }),
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };
      if (!page)
        return {
          content: [{ type: "text", text: "No browser open. Use browser_open first." }],
          isError: true,
        };

      await page.goto(params.url, { waitUntil: "load", timeout: 30_000 });
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };

      const screenshot = await takeScreenshot();
      return {
        content: [{ type: "text", text: `Navigated to ${params.url}` }, screenshot],
        details: {},
      };
    },
  });

  // --- browser_eval ---
  pi.registerTool({
    name: "browser_eval",
    label: "Browser Eval",
    description:
      "Run a JavaScript expression in the page context and return the result. Useful for checking computed styles, DOM state, scroll dimensions, etc.",
    parameters: Type.Object({
      expression: Type.String({ description: "JavaScript expression to evaluate in the page" }),
    }),
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };
      if (!page)
        return {
          content: [{ type: "text", text: "No browser open. Use browser_open first." }],
          isError: true,
        };

      try {
        const result = await page.evaluate(params.expression);
        let output = typeof result === "string" ? result : JSON.stringify(result, null, 2);

        if (output && output.length > MAX_EVAL_OUTPUT) {
          output =
            output.slice(0, MAX_EVAL_OUTPUT) +
            `\n\n[Truncated: output was ${output.length} chars, showing first ${MAX_EVAL_OUTPUT}]`;
        }

        return {
          content: [{ type: "text", text: output ?? "undefined" }],
          details: {},
        };
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Eval error: ${err.message}` }],
          isError: true,
          details: {},
        };
      }
    },
  });

  // --- browser_click ---
  pi.registerTool({
    name: "browser_click",
    label: "Browser Click",
    description: "Click an element matching a CSS selector. Returns a screenshot after clicking.",
    parameters: Type.Object({
      selector: Type.String({ description: "CSS selector of the element to click" }),
    }),
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };
      if (!page)
        return {
          content: [{ type: "text", text: "No browser open. Use browser_open first." }],
          isError: true,
        };

      try {
        await page.click(params.selector, { timeout: 5_000 });
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Click failed: ${err.message}` }],
          isError: true,
          details: {},
        };
      }

      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };
      await page.waitForTimeout(300);

      const screenshot = await takeScreenshot();
      return {
        content: [{ type: "text", text: `Clicked "${params.selector}"` }, screenshot],
        details: {},
      };
    },
  });

  // --- browser_close ---
  pi.registerTool({
    name: "browser_close",
    label: "Browser Close",
    description: "Close the browser and clean up resources.",
    parameters: Type.Object({}),
    async execute() {
      if (!browser) {
        return { content: [{ type: "text", text: "No browser is open." }], details: {} };
      }
      await ensureClosed();
      return {
        content: [{ type: "text", text: "Browser closed and sandbox destroyed." }],
        details: {},
      };
    },
  });

  // --- browser_save_state ---
  pi.registerTool({
    name: "browser_save_state",
    label: "Browser Save State",
    description:
      "Save the current browser state as a named snapshot. Captures everything: cookies, " +
      "localStorage, IndexedDB, service workers, open tabs, DOM state — the entire VM is " +
      "frozen. Restore later with browser_open's state parameter (~50ms resume).",
    parameters: Type.Object({
      name: Type.String({ description: "Profile name for this saved state" }),
    }),
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };
      if (!sandboxId || !page) {
        return {
          content: [{ type: "text", text: "No browser open. Use browser_open first." }],
          isError: true,
        };
      }

      const cfg = await getCfg();
      const snapName = `${STATE_PREFIX}${params.name}`;

      // Delete existing snapshot with this name if present (overwrite)
      if (await snapshotExists(cfg, snapName)) {
        await deleteSnapshot(cfg, snapName);
      }

      // Take a screenshot for the response before checkpointing
      const screenshot = await takeScreenshot();

      await checkpointSandbox(cfg, sandboxId, snapName);

      return {
        content: [
          {
            type: "text",
            text: `State saved as "${params.name}" [snapshot: ${snapName}]`,
          },
          screenshot,
        ],
        details: {},
      };
    },
  });

  // --- browser_list_states ---
  pi.registerTool({
    name: "browser_list_states",
    label: "Browser List States",
    description: "List all saved browser state profiles with names and creation dates.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };

      const cfg = await getCfg();
      const snapshots = await listSnapshots(cfg);

      const states = snapshots.filter((s) => s.name.startsWith(STATE_PREFIX));

      if (states.length === 0) {
        return { content: [{ type: "text", text: "No saved states found." }], details: {} };
      }

      const lines = states.map((s) => {
        const name = s.name.slice(STATE_PREFIX.length);
        const date = s.created_at.replace("T", " ").slice(0, 19);
        return `  ${name}  (${s.size_mb}MB)  created ${date}`;
      });

      return {
        content: [{ type: "text", text: `Saved browser states:\n${lines.join("\n")}` }],
        details: {},
      };
    },
  });

  // --- browser_delete_state ---
  pi.registerTool({
    name: "browser_delete_state",
    label: "Browser Delete State",
    description: "Delete a saved browser state profile.",
    parameters: Type.Object({
      name: Type.String({ description: "Name of the state profile to delete" }),
    }),
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };

      const cfg = await getCfg();
      const snapName = `${STATE_PREFIX}${params.name}`;

      if (!(await snapshotExists(cfg, snapName))) {
        return {
          content: [{ type: "text", text: `State "${params.name}" not found.` }],
          isError: true,
          details: {},
        };
      }

      await deleteSnapshot(cfg, snapName);

      return {
        content: [{ type: "text", text: `Deleted state "${params.name}".` }],
        details: {},
      };
    },
  });

  // Clean up on session shutdown — destroy sandbox, checkpoints persist
  pi.on("session_shutdown", async () => {
    await ensureClosed();
  });
}
