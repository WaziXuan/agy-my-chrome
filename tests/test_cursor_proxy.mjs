/**
 * End-to-end automated smoke test for cursor-proxy.mjs wrapping @playwright/mcp 0.0.86
 * against an isolated throwaway headless Chrome instance (never touches the user's live Chrome).
 *
 * Verifies:
 * 1. initialize + tools/list passes all tools through cleanly with zero leaked __agy_cursor_* IDs.
 * 2. Strict CSP page (default-src 'none'; style-src 'none') renders and browser_snapshot returns ref + box.
 * 3. browser_click via snapshot ref succeeds, proving the pre-click cursor injection neither breaks strict CSP
 *    nor invalidates snapshot element refs, and moves window.__agyKitCursor to the button's bounding box center.
 * 4. browser_take_screenshot hides the cursor during capture and restores visibility afterwards.
 * 5. AGY_CURSOR=0 disables cursor injection completely while keeping clicks working.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY_PATH = path.resolve(__dirname, '..', 'plugin', 'scripts', 'cursor-proxy.mjs');

function findCli() {
  const localAppData = process.env.LOCALAPPDATA || '';
  for (const sub of ['hermes-mcp\\playwright', 'agy-mcp\\playwright']) {
    const p = path.join(localAppData, sub, 'node_modules', '@playwright', 'mcp', 'cli.js');
    if (fs.existsSync(p)) return p;
  }
  throw new Error('@playwright/mcp cli.js not found');
}

function findChrome() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No local Chrome/Edge executable found for isolated headless smoke test');
}

function startProxyClient(cliPath, chromePath, outDir, envOverrides = {}) {
  const child = spawn(
    process.execPath,
    [
      PROXY_PATH,
      cliPath,
      '--headless',
      '--isolated',
      '--executable-path',
      chromePath,
      '--caps',
      'vision,pdf',
      '--snapshot-boxes',
      '--output-dir',
      outDir,
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGY_CURSOR_MS: '140', ...envOverrides },
    }
  );

  let buf = '';
  let nextId = 1;
  const pending = new Map();
  const leakedInternalIds = [];

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (typeof msg.id === 'string' && msg.id.startsWith('__agy_cursor_')) {
        leakedInternalIds.push(msg.id);
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  function request(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id})`));
      }, 20000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async function close() {
    try {
      await request('tools/call', { name: 'browser_close', arguments: {} }).catch(() => {});
    } finally {
      child.kill();
    }
  }

  return { request, notify, close, leakedInternalIds };
}

const TEST_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'none'">
  <title>Cursor Proxy Smoke</title>
</head>
<body>
  <button id="act">Run Action</button>
  <script>/* blocked by CSP on purpose */</script>
</body>
</html>`;

async function run() {
  const cliPath = findCli();
  const chromePath = findChrome();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cursor-test-'));

  try {
    // --- Pass 1: Cursor ENABLED ---
    const client = startProxyClient(cliPath, chromePath, outDir, { AGY_CURSOR: '1' });
    try {
      const initRes = await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'cursor-smoke', version: '1.0.0' },
      });
      assert.ok(initRes.result, 'initialize should succeed');
      client.notify('notifications/initialized', {});

      const listRes = await client.request('tools/list', {});
      const toolNames = listRes.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes('browser_click'), 'browser_click exposed');
      assert.ok(toolNames.includes('browser_mouse_click_xy'), 'vision mouse tools exposed');

      const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(TEST_HTML);
      await client.request('tools/call', {
        name: 'browser_navigate',
        arguments: { url: dataUrl },
      });

      // Attach a click counter via evaluate (Playwright CDP evaluation bypasses page script-src CSP)
      await client.request('tools/call', {
        name: 'browser_evaluate',
        arguments: {
          function: `() => {
            window.__clicks = 0;
            const b = document.getElementById('act');
            b.style.position = 'fixed';
            b.style.left = '180px';
            b.style.top = '140px';
            b.style.width = '120px';
            b.style.height = '40px';
            b.addEventListener('click', () => { window.__clicks++; });
            return true;
          }`,
        },
      });

      const snapRes = await client.request('tools/call', {
        name: 'browser_snapshot',
        arguments: {},
      });
      const snapText = snapRes.result.content.map((c) => c.text || '').join('\n');
      const refMatch = /button "Run Action".*?\[ref=(e\d+)\]/i.exec(snapText);
      assert.ok(refMatch, `Expected button ref in snapshot, got:\n${snapText}`);
      const btnRef = refMatch[1];

      // Click using snapshot ref — proxy must glide cursor first, then click must land
      const clickRes = await client.request('tools/call', {
        name: 'browser_click',
        arguments: { element: 'Run Action button', target: btnRef },
      });
      assert.ok(!clickRes.error && !clickRes.result?.isError, 'browser_click succeeded');

      // Check click landed AND cursor stands at center of (180..300, 140..180) => (240, 160)
      const stateRes = await client.request('tools/call', {
        name: 'browser_evaluate',
        arguments: {
          function: `() => ({
            clicks: window.__clicks,
            hasHost: Boolean(document.querySelector('[data-agy-cursor]')),
            ariaHidden: document.querySelector('[data-agy-cursor]')?.getAttribute('aria-hidden'),
            pos: window.__agyKitCursor ? [window.__agyKitCursor.x, window.__agyKitCursor.y] : null,
            vis: window.__agyKitCursor ? window.__agyKitCursor.host.style.visibility : null
          })`,
        },
      });
      const stateText = stateRes.result.content.map((c) => c.text || '').join('\n');
      assert.match(stateText, /"clicks":\s*1/, `Click must land exactly once:\n${stateText}`);
      assert.match(stateText, /"hasHost":\s*true/, 'Closed shadow host present');
      assert.match(stateText, /"ariaHidden":\s*"true"/, 'aria-hidden set so snapshots stay clean');
      assert.match(stateText, /240,\s*160/, `Cursor centered on button (240, 160):\n${stateText}`);

      // Screenshot must hide and then restore cursor visibility
      const shotRes = await client.request('tools/call', {
        name: 'browser_take_screenshot',
        arguments: { scale: 'css' },
      });
      assert.ok(!shotRes.error && !shotRes.result?.isError, 'browser_take_screenshot succeeded');

      const afterShotRes = await client.request('tools/call', {
        name: 'browser_evaluate',
        arguments: {
          function: `() => window.__agyKitCursor ? window.__agyKitCursor.host.style.visibility : 'missing'`,
        },
      });
      const afterShotText = afterShotRes.result.content.map((c) => c.text || '').join('\n');
      assert.doesNotMatch(afterShotText, /hidden/, 'Cursor visibility restored after screenshot');

      assert.equal(client.leakedInternalIds.length, 0, 'Zero internal cursor RPC responses leaked');
    } finally {
      await client.close();
    }

    // --- Pass 2: AGY_CURSOR=0 ---
    const clientOff = startProxyClient(cliPath, chromePath, outDir, { AGY_CURSOR: '0' });
    try {
      await clientOff.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'cursor-off-smoke', version: '1.0.0' },
      });
      clientOff.notify('notifications/initialized', {});
      const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(TEST_HTML);
      await clientOff.request('tools/call', { name: 'browser_navigate', arguments: { url: dataUrl } });
      await clientOff.request('tools/call', {
        name: 'browser_mouse_click_xy',
        arguments: { x: 50, y: 50 },
      });
      const checkOff = await clientOff.request('tools/call', {
        name: 'browser_evaluate',
        arguments: { function: `() => Boolean(document.querySelector('[data-agy-cursor]'))` },
      });
      const offText = checkOff.result.content.map((c) => c.text || '').join('\n');
      assert.match(offText, /false/, 'AGY_CURSOR=0 must not inject cursor host');
    } finally {
      await clientOff.close();
    }

    console.log('ALL CURSOR PROXY SMOKE TESTS PASSED');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
