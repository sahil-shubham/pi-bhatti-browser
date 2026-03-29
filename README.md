# bhatti-browser

A [pi](https://github.com/nichochar/pi-mono) extension that gives AI coding agents a real Chromium browser running inside a [Bhatti](https://github.com/sahil-shubham/bhatti) microVM sandbox. Each browser session is fully isolated in its own Firecracker VM — the entire VM state (cookies, localStorage, IndexedDB, service workers, open tabs) can be snapshot and restored in ~50ms.

## How it works

```
pi (coding agent)
  └─ bhatti-browser extension
       ├─ Bhatti API → creates/resumes a Firecracker microVM
       ├─ Chromium in VM → exposes CDP on port 9222
       ├─ Playwright → connects over CDP via Bhatti's reverse proxy
       └─ Screenshots → returned as base64 PNG to the agent
```

On first use, the extension boots a sandbox from scratch, waits for Chromium's CDP endpoint, and checkpoints the VM as `browser-ready`. Every subsequent `browser_open` resumes from that checkpoint — skipping boot entirely.

State snapshots (`browser_save_state`) checkpoint the entire VM. Restoring a state resumes the VM with all browser state intact: authenticated sessions, filled forms, JavaScript heap — everything.

## Prerequisites

- **Bhatti CLI configured** — run `bhatti setup` or set `BHATTI_API_URL` + `BHATTI_AUTH_TOKEN` env vars
- **Bhatti server** with a VM image that includes Chromium (headless, CDP on port 9222)

## Install

Clone into your pi extensions directory:

```bash
cd ~/.pi/agent/extensions/
git clone https://github.com/sahil-shubham/pi-bhatti-browser.git
cd pi-bhatti-browser
npm install
```

The extension is auto-discovered by pi via the `pi.extensions` field in `package.json`.

## Tools

The extension registers 9 tools, all available to the agent during a session:

| Tool | Description |
|------|-------------|
| `browser_open` | Launch Chromium in a sandbox, navigate to a URL. Optionally restore a saved state. Returns a screenshot. |
| `browser_screenshot` | Capture the current page (or full scrollable page). |
| `browser_navigate` | Navigate to a different URL. Returns a screenshot. |
| `browser_click` | Click an element by CSS selector. Returns a screenshot. |
| `browser_eval` | Run JavaScript in the page context, return the result. |
| `browser_resize` | Resize the viewport (presets: mobile 375×812, tablet 768×1024, desktop 1280×720, wide 1920×1080). |
| `browser_save_state` | Snapshot the entire VM as a named state. Captures everything. |
| `browser_list_states` | List all saved browser state profiles. |
| `browser_delete_state` | Delete a saved state profile. |
| `browser_close` | Disconnect Playwright and destroy the sandbox. |

### State management

States are full VM checkpoints stored as Bhatti diff snapshots. They're named with a `state.` prefix internally (e.g., `state.logged-in-github`).

```
browser_open  url="https://github.com"
              → boots from base checkpoint (~50ms)

browser_save_state  name="github-authed"
              → snapshots the entire VM

browser_close
              → destroys the sandbox

browser_open  url="https://github.com"  state="github-authed"
              → resumes from the authed snapshot (~50ms)
              → cookies, sessions, localStorage all intact
```

## Configuration

The extension reads Bhatti credentials from (in order):

1. **Environment variables**: `BHATTI_API_URL` and `BHATTI_AUTH_TOKEN`
2. **Config file**: `~/.bhatti/config.yaml` (created by `bhatti setup`)

```yaml
# ~/.bhatti/config.yaml
api_url: https://your-bhatti-server:8080
auth_token: bht_your_api_key
```

### Constants

| Constant | Default | Description |
|----------|---------|-------------|
| `SANDBOX_CPUS` | 2 | vCPUs allocated per browser sandbox |
| `SANDBOX_MEMORY_MB` | 1024 | Memory in MB per sandbox |
| `CDP_PORT` | 9222 | Chrome DevTools Protocol port inside the VM |
| `CDP_POLL_TIMEOUT_MS` | 30000 | Max time to wait for CDP readiness |
| `MAX_EVAL_OUTPUT` | 10000 | Truncation limit for `browser_eval` output |

## Testing

The test suite (`test.ts`) runs the full lifecycle end-to-end against a real Bhatti server — no mocks.

```bash
npx tsx test.ts
```

What it covers:

1. Base checkpoint seeding (boot → checkpoint → destroy)
2. Resume from checkpoint + Playwright CDP connection
3. Navigate, screenshot, eval, click, resize
4. Save state as VM checkpoint
5. Close + destroy, then resume from saved state
6. Verify persistence (page URL, cookies survive snapshot/restore)
7. List and delete states
8. Cleanup

Requires a running Bhatti server with a Chromium-enabled VM image.

## Architecture notes

- **Playwright over CDP** — connects via Bhatti's reverse proxy (`/sandboxes/:id/proxy/9222/...`), which tunnels WebSocket traffic into the VM. No direct network access to the VM needed.
- **Checkpoint lifecycle** — the base `browser-ready` checkpoint is created once and reused. State checkpoints are diff snapshots on top of it (only dirty memory pages, ~52ms).
- **Cleanup** — the `session_shutdown` event destroys the sandbox automatically. Checkpoints persist across sessions.
- **Cancellation** — every tool respects the `AbortSignal` from pi, checking between async operations and tearing down on abort.

## License

[Apache 2.0](https://github.com/sahil-shubham/bhatti/blob/main/LICENSE)
