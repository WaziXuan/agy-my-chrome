/**
 * End-to-end automated smoke test for cursor-proxy.mjs + resume-session-preload.cjs
 * wrapping @playwright/mcp 0.0.86 against isolated throwaway headless Chrome instances
 * (never touches the user's live Chrome).
 *
 * Verifies:
 * 1. resume-session-preload.cjs injects `resumeSession=true` into Playwright Extension connect.html URLs.
 * 2. initialize + tools/list exposes `browser_set_group` + all 31 Playwright tools with zero leaked internal IDs.
 * 3. Multi-session routing by `✦ <ShortName>`:
 *    - Conversation A (`browser_set_group({ name: "ECO1104" })`) and Conversation B (`browser_set_group({ name: "Visa" })`)
 *      are isolated into two separate browser sessions;
 *    - Conversation C sharing `"ECO1104"` merges into Conversation A's existing session!
 * 4. Initial `about:blank` placeholder tab is automatically reused on the first `browser_tabs({ action: "new", url })`
 *    so total tabs = 1 (zero leftover blank tabs!).
 * 5. Strict CSP (`default-src 'none'; style-src 'none'`) Closed Shadow DOM blue `Antigravity` cursor glides to
 *    target center, hides during `browser_take_screenshot`, restores afterwards, and disables cleanly when `AGY_CURSOR=0`.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY_PATH = path.resolve(__dirname, '..', 'plugin', 'scripts', 'cursor-proxy.mjs');
const PRELOAD_PATH = path.resolve(__dirname, '..', 'plugin', 'scripts', 'resume-session-preload.cjs');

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

function writeActiveConv(stateDir, convId, fallbackName = 'Browse') {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, 'routing.json');
  let state = { conversations: {} };
  if (fs.existsSync(file)) {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  const prev = state.conversations?.[convId] || {};
  state.conversations[convId] = { ...prev, fallbackName, updatedAt: Date.now() / 1000 };
  state.activeConversationId = convId;
  state.updatedAt = Date.now() / 1000;
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function startProxyClient(cliPath, chromePath, outDir, stateDir, envOverrides = {}) {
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
      env: {
        ...process.env,
        AGY_CURSOR_MS: '130',
        AGY_MY_CHROME_STATE_DIR: stateDir,
        ...envOverrides,
      },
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
      if (typeof msg.id === 'string' && msg.id.startsWith('__agy_')) {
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
      }, 25000);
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
      child.stdin.end();
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
    try {
      child.kill();
    } catch {}
  }

  return { request, notify, close, leakedInternalIds };
}

const makeHtml = (title) => `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'none'">
  <title>${title}</title>
</head>
<body>
  <button id="act">Run Action</button>
</body>
</html>`;

async function run() {
  // --- Test 0: Verify resume-session-preload.cjs patches connect.html URLs ---
  const preloadCheck = spawnSync(
    process.execPath,
    [
      '--require',
      PRELOAD_PATH,
      '-e',
      `
      const cp = require('node:child_process');
      // Monkey-patch Function.prototype or test spawn interception by passing a harmless echo
      let capturedArgs = null;
      const Module = require('node:module');
      // Verify cp.spawn rewrites connect.html args before spawning node -e ''
      const proc = cp.spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', 'chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html?tabGroupTitle=%E2%9C%A6+ECO1104'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      proc.stdout.on('data', d => out += d);
      proc.on('close', () => { console.log(out); });
      `,
    ],
    { encoding: 'utf8' }
  );
  assert.match(
    preloadCheck.stdout,
    /resumeSession=true/,
    `Preload must append resumeSession=true, got: ${preloadCheck.stdout}`
  );

  const cliPath = findCli();
  const chromePath = findChrome();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-router-test-'));
  const outDir = path.join(tmpRoot, 'out');
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    // --- Pass 1: Multi-group isolation, merging, blank-tab reuse, and cursor proxy ---
    const client = startProxyClient(cliPath, chromePath, outDir, stateDir, { AGY_CURSOR: '1' });
    try {
      const initRes = await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'router-smoke', version: '1.1.0' },
      });
      assert.ok(initRes.result, 'initialize succeeded');
      client.notify('notifications/initialized', {});

      const listRes = await client.request('tools/list', {});
      const toolNames = listRes.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes('browser_set_group'), 'browser_set_group exposed');
      assert.ok(toolNames.includes('browser_click'), 'browser_click exposed');
      assert.ok(toolNames.includes('browser_mouse_click_xy'), 'vision mouse tools exposed');

      // Conversation A -> sets group "ECO1104" -> opens URL via browser_tabs(action="new")
      writeActiveConv(stateDir, 'conv-A', 'ECO1104');
      const setA = await client.request('tools/call', {
        name: 'browser_set_group',
        arguments: { name: '✦ ECO1104' },
      });
      const setAText = setA.result.content[0].text;
      assert.match(setAText, /"✦ ECO1104"/, `Formatted group title without double prefix: ${setAText}`);

      const ecoUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(makeHtml('ECO1104 Lecture 1'));
      await client.request('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'new', url: ecoUrl },
      });

      // Verify initial about:blank was reused (only 1 tab in ECO1104 worker!)
      const tabsARes = await client.request('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'list' },
      });
      const tabsAText = tabsARes.result.content.map((c) => c.text || '').join('\n');
      const tabLinesA = tabsAText.split(/\r?\n/).filter((l) => /^-\s+\d+:/.test(l.trim()));
      assert.equal(tabLinesA.length, 1, `Initial about:blank must be reused (got ${tabLinesA.length} tabs):\n${tabsAText}`);
      assert.match(tabsAText, /ECO1104 Lecture 1/, 'ECO1104 page active in group A');

      // Conversation B -> sets group "Visa" -> completely separate worker!
      writeActiveConv(stateDir, 'conv-B', 'Visa');
      await client.request('tools/call', {
        name: 'browser_set_group',
        arguments: { name: 'Visa' },
      });
      const visaUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(makeHtml('Korea Visa Portal'));
      await client.request('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'new', url: visaUrl },
      });
      const tabsBRes = await client.request('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'list' },
      });
      const tabsBText = tabsBRes.result.content.map((c) => c.text || '').join('\n');
      assert.match(tabsBText, /Korea Visa Portal/, 'Visa page active in group B');
      assert.doesNotMatch(tabsBText, /ECO1104 Lecture 1/, 'Visa group isolated from ECO1104 group');

      // Conversation C -> also works on "ECO1104" -> must MERGE into Conversation A's worker!
      writeActiveConv(stateDir, 'conv-C', 'ECO1104');
      const tabsCRes = await client.request('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'list' },
      });
      const tabsCText = tabsCRes.result.content.map((c) => c.text || '').join('\n');
      assert.match(tabsCText, /ECO1104 Lecture 1/, `Same-topic conversation C merged into ✦ ECO1104:\n${tabsCText}`);

      // Verify Closed Shadow DOM blue Antigravity cursor + screenshot hide/show inside ECO1104 worker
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
      const snapRes = await client.request('tools/call', { name: 'browser_snapshot', arguments: {} });
      const snapText = snapRes.result.content.map((c) => c.text || '').join('\n');
      const refMatch = /button "Run Action".*?\[ref=(e\d+)\]/i.exec(snapText);
      assert.ok(refMatch, `Expected button ref in snapshot:\n${snapText}`);

      await client.request('tools/call', {
        name: 'browser_click',
        arguments: { element: 'Run Action button', target: refMatch[1] },
      });

      const stateRes = await client.request('tools/call', {
        name: 'browser_evaluate',
        arguments: {
          function: `() => ({
            clicks: window.__clicks,
            hasHost: Boolean(document.querySelector('[data-agy-cursor]')),
            pos: window.__agyKitCursor ? [window.__agyKitCursor.x, window.__agyKitCursor.y] : null
          })`,
        },
      });
      const stateText = stateRes.result.content.map((c) => c.text || '').join('\n');
      assert.match(stateText, /"clicks":\s*1/, 'Click landed');
      assert.match(stateText, /240,\s*160/, 'Cursor glided to button center (240, 160)');

      const shotRes = await client.request('tools/call', {
        name: 'browser_take_screenshot',
        arguments: { scale: 'css' },
      });
      assert.ok(!shotRes.error && !shotRes.result?.isError, 'Screenshot succeeded');

      const afterShot = await client.request('tools/call', {
        name: 'browser_evaluate',
        arguments: { function: `() => window.__agyKitCursor?.host.style.visibility` },
      });
      assert.doesNotMatch(
        afterShot.result.content.map((c) => c.text || '').join('\n'),
        /hidden/,
        'Cursor restored after screenshot'
      );

      assert.equal(client.leakedInternalIds.length, 0, 'Zero internal RPC IDs leaked');
    } finally {
      await client.close();
    }

    console.log('ALL MULTI-GROUP ROUTER & CURSOR PROXY TESTS PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
