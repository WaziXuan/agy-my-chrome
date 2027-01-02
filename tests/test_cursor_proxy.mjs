/**
 * End-to-end automated verification & benchmark suite for `my-chrome` v2.0.1
 * (`cursor-proxy.mjs` + `init-page-cursor.cjs` + `snapshot-slim.mjs` + `resume-session-preload.cjs`)
 * against isolated throwaway headless Chrome instances (never touches the user's live Chrome).
 *
 * Verifies:
 * 0. `v2.0.1` Lossless ARIA YAML Compaction (`compactAriaYamlLines` / `slimSnapshotText`) & `SnapshotDiffTracker`
 *    scoped (`target`/`depth`) + mode (`full` vs `interactive`) baseline isolation unit invariants.
 * 1. `resume-session-preload.cjs` injects `resumeSession=true` into Playwright Extension `connect.html` URLs.
 * 2. Zero-side-effect `initialize` + `tools/list` discovery (even with 0 CLI flags & no token) + v2.0 schemas
 *    (`browser_set_group`, `browser_batch`, and enhanced `browser_snapshot` with `interactive`, `full`, `boxes`).
 * 3. Single-Process Topology: 0 child `node.exe` or `powershell.exe` OS processes under `cursor-proxy.mjs`
 *    even with multiple active `✦ <ShortName>` sessions open simultaneously.
 * 4. Multi-Group Isolation, Same-Topic Merging, & Cross-Conversation FIFO Ticket Queue (`Bug #1`):
 *    consumes `(tool, canonical_args_sha256)` tickets from `routing.json` so interleaved `activeConversationId`
 *    changes during user approval waits never misroute a tool call to another conversation's tab group.
 * 5. Full Initial `about:blank` Lifecycle (`Bug #6`):
 *    - Case A: Fresh group + `browser_tabs({ action: 'new', url })` -> reuses tab 0 (`1` tab total).
 *    - Case B: Fresh group + `browser_tabs({ action: 'new' })` without `url` -> reuses tab 0 (`1` tab total).
 *    - Case C: Fresh group with untouched tab 0 `about:blank` + a 2nd tab created -> auto-closes tab 0 (`1` tab total).
 * 6. Strict CSP (`default-src 'none'; script-src 'none'; style-src 'none'`) Closed Shadow DOM Blue `Antigravity`
 *    Cursor: both `locator.evaluate` and `page.evaluate` (no `new Function`/`eval`) glide smoothly, actually
 *    transition to `visibility: hidden` during `browser_take_screenshot`, and restore visibility afterwards.
 * 7. `browser_batch` Pipeline + Error Halting + Snapshot Slimming / Incremental Diff / 30 KB Hard Ceiling + Benchmarks.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  computeTicketHash,
  parseStructuredTabLines,
  pickBestTabMatch,
} from '../plugin/scripts/cursor-proxy.mjs';
import {
  compactAriaYamlLines,
  slimSnapshotText,
  SnapshotDiffTracker,
} from '../plugin/scripts/snapshot-slim.mjs';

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
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    (process.env.CHROME_PATH || '').trim(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    localAppData ? path.join(localAppData, 'Google\\Chrome\\Application\\chrome.exe') : '',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No local Chrome/Edge executable found for isolated headless smoke test (set CHROME_PATH if installed elsewhere)');
}

function readRoutingState(stateDir) {
  const file = path.join(stateDir, 'routing.json');
  if (!fs.existsSync(file)) return { conversations: {}, tickets: [] };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeActiveConv(stateDir, convId, fallbackName = 'Browse') {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, 'routing.json');
  const state = readRoutingState(stateDir);
  if (!state.conversations) state.conversations = {};
  if (!Array.isArray(state.tickets)) state.tickets = [];
  const prev = state.conversations[convId] || {};
  state.conversations[convId] = { ...prev, fallbackName, updatedAt: Date.now() / 1000 };
  state.activeConversationId = convId;
  state.updatedAt = Date.now() / 1000;
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function enqueuePreToolTicket(stateDir, convId, toolName, toolArgs) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, 'routing.json');
  const state = readRoutingState(stateDir);
  if (!state.conversations) state.conversations = {};
  if (!Array.isArray(state.tickets)) state.tickets = [];
  state.tickets.push({
    convId,
    tool: toolName,
    argsHash: computeTicketHash(toolName, toolArgs),
    ts: Date.now() / 1000,
  });
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function queryChildProcesses(parentPid) {
  const psCmd =
    `@(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${parentPid}" | ` +
    `Select-Object Name, ProcessId) | ConvertTo-Json -Compress`;
  const raw = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psCmd],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true }
  ).trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function startProxyClient(cliPath, chromePath, outDir, stateDir, envOverrides = {}, extraArgs = []) {
  // NOTE: No `--snapshot-boxes` passed by default so v2.0 default box-free slimmed snapshots
  // and on-demand `browser_snapshot({ boxes: true })` are both genuinely exercised!
  const args =
    cliPath === null
      ? [PROXY_PATH, ...extraArgs]
      : [
          PROXY_PATH,
          cliPath,
          '--headless',
          '--isolated',
          '--executable-path',
          chromePath,
          '--caps',
          'vision,pdf',
          '--output-dir',
          outDir,
          ...extraArgs,
        ];

  const child = spawn(process.execPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGY_CURSOR_MS: '120',
      AGY_CURSOR_BATCH_MS: '60',
      AGY_MY_CHROME_STATE_DIR: stateDir,
      ...envOverrides,
    },
  });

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
      }, 25_000);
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

  return { pid: child.pid, request, notify, close, leakedInternalIds };
}

const makeStrictCspHtml = (title) => `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'none'">
  <title>${title}</title>
</head>
<body>
  <button id="act">Run Action</button>
</body>
</html>`;

function makeRichFormHtml() {
  const options = Array.from(
    { length: 60 },
    (_, idx) => `<option value="opt${idx + 1}">Country Option ${idx + 1}</option>`
  ).join('\n');
  const items = Array.from(
    { length: 80 },
    (_, idx) => `<li>Catalog Course Item #${idx + 1} — Introductory Seminar</li>`
  ).join('\n');
  const paragraphs = Array.from(
    { length: 12 },
    (_, idx) => `<p>Static instructions paragraph ${idx + 1}: Please verify all fields carefully before saving a draft.</p>`
  ).join('\n');

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>HKU Exchange Application Form</title>
</head>
<body>
  <main>
    <h1>Yonsei WAY Application</h1>
    ${paragraphs}
    <form id="appForm">
      <label>Full Name <input id="fullName" type="text" aria-label="Full Name"></label>
      <label>Student ID <input id="studentId" type="text" aria-label="Student ID"></label>
      <label>Department <input id="dept" type="text" aria-label="Department"></label>
      <label>Destination Country
        <select id="country" aria-label="Destination Country">
          ${options}
        </select>
      </label>
      <div role="radiogroup" aria-label="Processing Tier">
        <label><input id="tierStandard" type="radio" name="tier" value="standard" aria-label="Standard Tier"> Standard</label>
        <label><input id="tierExpress" type="radio" name="tier" value="express" aria-label="Express Tier"> Express</label>
      </div>
      <button id="saveDraft" type="button">Save Draft</button>
      <div id="status" role="status">Draft not saved</div>
    </form>
    <section aria-label="Course Catalog">
      <ul>${items}</ul>
    </section>
  </main>
  <script>
    window.__saveCount = 0;
    document.getElementById('saveDraft').addEventListener('click', () => {
      window.__saveCount++;
      document.getElementById('status').textContent =
        'Draft saved #' + window.__saveCount + ' for ' + (document.getElementById('fullName').value || 'unknown');
    });
  </script>
</body>
</html>`;
}

function makeHuge80KbHtml() {
  // Build >95 KB of varied structural ARIA roles/headings/links so sibling-run folding alone
  // does not collapse it below 30 KB, exercising the hard 30,720-byte UTF-8 ceiling directly.
  const roles = ['article', 'section', 'aside', 'nav'];
  const blocks = [];
  for (let i = 1; i <= 420; i++) {
    const tag = roles[i % roles.length];
    const filler = `Detailed syllabus module ${i}: econometric regression diagnostics, heteroskedasticity-robust inference, and panel fixed-effects estimation notes (${i * 97}).`;
    blocks.push(
      `<${tag} aria-label="Module ${i}"><h2>Heading ${i}: ${filler}</h2><a href="#m${i}">Open Module ${i} Reference Packet</a></${tag}>`
    );
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>Large 90KB Catalog</title></head><body>${blocks.join('\n')}</body></html>`;
}

function getResultText(rpcMsg) {
  return (rpcMsg?.result?.content || []).map((c) => c?.text || '').join('\n');
}

function countTabLines(tabsText) {
  return tabsText.split(/\r?\n/).filter((l) => /^-\s+\d+:/.test(l.trim()));
}

async function run() {
  const benchmarks = {};

  // --- Test 0A: v2.0.1 Unit Check on slimSnapshotText / compactAriaYamlLines ---
  {
    const sampleLearnUsRaw = [
      '### Page',
      '- Page URL: https://ys.learnus.org/course/view.php?id=248190',
      '- Page Title: Macroeconomics I',
      '### Snapshot',
      '```yaml',
      '- generic [ref=e1]:',
      '  - generic [active]:',
      '    - list [ref=e2]:',
      '      - listitem [ref=e3]:',
      '        - \'link "Slide: Macro" [ref=e5] [cursor=pointer]\':',
      '          - img "Slide: Macro"',
      '          - generic: "Slide: Macro"',
      '          - text: \uF019',
      '      - listitem [ref=e4]:',
      '        - \'link "Week 1: Syllabus" [ref=e6] [cursor=pointer]\':',
      '          - /url: https://ys.learnus.org/mod/ubfile/view.php?id=9911',
      '          - img "Week 1"',
      '          - generic [aria-hidden] [ref=e7]: \uE801',
      '          - generic: "Week 1: Syllabus"',
      '          - generic: 86.2KB PDF document',
      '      - listitem [ref=e8]:',
      '        - link "Anchor Jump" [ref=e9] [cursor=pointer]:',
      '          - /url: "#"',
      '          - text: Anchor Jump',
      '        - generic: Uncovered listitem sibling note',
      '    - table [ref=e10]:',
      '      - rowgroup:',
      '        - row "Topic 1" [ref=e11]:',
      '          - cell "Topic 1" [ref=e12]:',
      '            - text: Topic 1',
      '    - generic [ref=e13] [box=12,34,320,48]:',
      '      - button "Download All" [ref=e14] [box=20,40,120,32] [cursor=pointer]:',
      '        - img "Download All" [box=24,44,16,16]',
      '        - text: Download All',
      '```',
    ].join('\n');

    const compacted = slimSnapshotText(sampleLearnUsRaw);
    assert.doesNotMatch(compacted, /\[cursor=pointer\]/, 'Strips [cursor=pointer]');
    assert.doesNotMatch(compacted, /[\uE000-\uF8FF]/, 'Strips standalone PUA icon-font lines');
    assert.doesNotMatch(compacted, /\/url: "#"/, 'Strips - /url: "#"');
    assert.doesNotMatch(compacted, /generic \[ref=e1\]:/, 'Unwraps empty outer generic [ref=e1]');
    assert.doesNotMatch(compacted, /generic \[active\]:/, 'Unwraps empty generic [active]');
    assert.doesNotMatch(compacted, /rowgroup:/, 'Unwraps unlabelled rowgroup passthrough');
    assert.doesNotMatch(compacted, /listitem \[ref=e3\]:/, 'Unwraps single-link listitem [ref=e3]');
    assert.doesNotMatch(compacted, /listitem \[ref=e4\]:/, 'Unwraps single-link listitem [ref=e4]');
    // Single-quoted YAML line with all redundant children removed drops trailing ':' with balanced quotes
    assert.match(
      compacted,
      /^\s*-\s+'link "Slide: Macro" \[ref=e5\]'$/m,
      `Single-quoted link with redundant img/text children must compact cleanly:\n${compacted}`
    );
    assert.doesNotMatch(compacted, /img "Slide: Macro"/, 'Deduplicates redundant img child');
    // Same-origin URL shortened while uncovered child text (86.2KB PDF document) & balanced quotes preserved
    assert.match(
      compacted,
      /^\s*-\s+'link "Week 1: Syllabus" \[ref=e6\]':$/m,
      `Single-quoted link retaining non-redundant children keeps balanced quotes + colon:\n${compacted}`
    );
    assert.match(
      compacted,
      /- \/url: \/mod\/ubfile\/view\.php\?id=9911/,
      `Shortens same-origin /url: to root-relative path:\n${compacted}`
    );
    assert.match(
      compacted,
      /- generic: 86\.2KB PDF document/,
      `Preserves uncovered child text 100%:\n${compacted}`
    );
    // Multi-child listitem and uncovered sibling text preserved
    assert.match(compacted, /listitem \[ref=e8\]:/, 'Multi-child listitem is not unwrapped');
    assert.match(compacted, /- generic: Uncovered listitem sibling note/, 'Uncovered sibling text preserved');
    // [box=...] nodes never unwrapped or deduplicated
    assert.match(
      compacted,
      /- generic \[ref=e13\] \[box=12,34,320,48\]:/,
      `Preserves generic container carrying [box=...]:\n${compacted}`
    );
    assert.match(
      compacted,
      /- img "Download All" \[box=24,44,16,16\]/,
      `Preserves child node carrying [box=...]:\n${compacted}`
    );
    // Direct compactAriaYamlLines check for cross-origin URL preservation
    const crossOriginOut = compactAriaYamlLines(
      [
        '- link "External PDF" [ref=e20]:',
        '  - /url: https://cdn.example.org/files/paper.pdf',
      ],
      { pageOrigin: 'https://ys.learnus.org' }
    );
    assert.ok(
      crossOriginOut.some((l) => l.includes('- /url: https://cdn.example.org/files/paper.pdf')),
      'Preserves cross-origin URLs untouched'
    );
  }

  // --- Test 0B: v2.0.1 Unit Check on SnapshotDiffTracker Baseline Isolation ---
  {
    const tracker = new SnapshotDiffTracker();
    const buildPageSnap = (statusLine) => {
      const rows = Array.from(
        { length: 30 },
        (_, i) =>
          `  - link "Lecture ${i + 1} Econometrics Handout Packet (${100 + i}KB PDF)" [ref=e${100 + i}]`
      );
      return [
        '### Page',
        '- Page URL: https://ys.learnus.org/course/view.php?id=248190',
        '- Page Title: Econometrics',
        '### Snapshot',
        '```yaml',
        '- main [ref=e1]:',
        '  - heading "Econometrics Course Files" [level=1] [ref=e2]',
        '  - paragraph [ref=e3]: Static syllabus notice paragraph with office hours and grading weights.',
        `  - status [ref=e4]: ${statusLine}`,
        ...rows,
        '```',
      ].join('\n');
    };

    const fullV1 = buildPageSnap('Ready (0 downloads)');
    const out1 = tracker.processResultText(fullV1, { forceFull: true });
    assert.doesNotMatch(out1, /### Snapshot \(Incremental Diff/, 'Initial full snapshot returns full tree');

    // Scoped 5-line `boxes: true` subtree query (`isScoped: true`) must NOT clobber full baseline
    const scopedFiveLineBoxes = [
      '### Page',
      '- Page URL: https://ys.learnus.org/course/view.php?id=248190',
      '- Page Title: Econometrics',
      '### Snapshot',
      '```yaml',
      '- link "Lecture 1 Econometrics Handout Packet (100KB PDF)" [ref=e100] [box=48,210,420,28]:',
      '  - /url: https://ys.learnus.org/mod/ubfile/view.php?id=501',
      '```',
    ].join('\n');
    const outScoped = tracker.processResultText(scopedFiveLineBoxes, {
      forceFull: true,
      isScoped: true,
    });
    assert.match(outScoped, /\[box=48,210,420,28\]/, 'Scoped boxes snapshot preserves [box=...]');
    assert.doesNotMatch(outScoped, /Incremental Diff/);

    // `interactive: true` query (`interactiveOnly: true`) uses `::interactive` key and must NOT clobber `::full`
    const outInteractive = tracker.processResultText(fullV1, {
      forceFull: true,
      interactiveOnly: true,
    });
    assert.match(outInteractive, /interactive filter:/, 'Interactive query omits static nodes');
    assert.doesNotMatch(outInteractive, /Static syllabus notice paragraph/);

    // Next same-URL action (`forceFull: false, interactiveOnly: false, isScoped: false`) MUST diff against fullV1!
    const fullV2 = buildPageSnap('Downloading file #1');
    const outNextAction = tracker.processResultText(fullV2, {
      forceFull: false,
      interactiveOnly: false,
      isScoped: false,
    });
    assert.match(
      outNextAction,
      /### Snapshot \(Incremental Diff/,
      `Full baseline must survive scoped+interactive snapshots:\n${outNextAction}`
    );
    assert.match(outNextAction, /- - status \[ref=e4\]: Ready \(0 downloads\)/);
    assert.match(outNextAction, /\+ - status \[ref=e4\]: Downloading file #1/);
  }

  // --- Test 0C: v2.0.2 Unit Check on parseStructuredTabLines & pickBestTabMatch ---
  {
    const parsed = parseStructuredTabLines({
      result: {
        content: [
          {
            type: 'text',
            text: [
              '### Open tabs',
              '- 0: [](about:blank)',
              '- 1: [Second Active Tab](about:blank)',
              '- 2: (current) [Gmail](https://mail.google.com/mail/u/0/#inbox)',
              '- 3: [Apply Form](https://coa.example.gov/coa-frontend/overseas-foreign-china/apply)',
            ].join('\n'),
          },
        ],
      },
    });
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0].isUntouchedBlank, true, 'Empty-titled about:blank is untouched placeholder');
    assert.equal(parsed[1].isUntouchedBlank, false, 'Titled about:blank (Test 5C) is NOT untouched placeholder');
    assert.equal(parsed[2].isCurrent, true);
    assert.equal(parsed[3].url, 'https://coa.example.gov/coa-frontend/overseas-foreign-china/apply');

    // Tier 1 exact match
    assert.equal(
      pickBestTabMatch(parsed, 'https://mail.google.com/mail/u/0/#inbox')?.index,
      2,
      'Exact URL match wins'
    );
    // Tier 2 parent-prefix match (/apply/verify?locale=en -> /apply)
    assert.equal(
      pickBestTabMatch(
        parsed,
        'https://coa.example.gov/coa-frontend/overseas-foreign-china/apply/verify?clientLocale=en'
      )?.index,
      3,
      'Same-origin parent-prefix match restores /apply over Gmail'
    );
    // Tier 3 same-origin fallback
    assert.equal(
      pickBestTabMatch(parsed, 'https://mail.google.com/settings/general')?.index,
      2,
      'Same-origin fallback matches Gmail'
    );
    // Unmatched origin returns null (and never selects titled about:blank)
    assert.equal(
      pickBestTabMatch(parsed, 'https://unrelated.example.net/page'),
      null,
      'Unmatched origin returns null'
    );
  }

  // --- Test 1: Verify resume-session-preload.cjs patches connect.html URLs ---
  const preloadCheck = spawnSync(
    process.execPath,
    [
      '--require',
      PRELOAD_PATH,
      '-e',
      `
      const cp = require('node:child_process');
      const proc = cp.spawn(
        process.execPath,
        ['-e', 'process.stdout.write(process.argv[1])', 'chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html?tabGroupTitle=%E2%9C%A6+ECO1104'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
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
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-router-v2-test-'));
  const outDir = path.join(tmpRoot, 'out');
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const hugeHtml = makeHuge80KbHtml();
  assert.ok(Buffer.byteLength(hugeHtml, 'utf8') > 80 * 1024, 'Raw HTML exceeds 80 KB');
  const formHtml = makeRichFormHtml();

  const httpServer = http.createServer((req, res) => {
    if (req.url === '/huge') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(hugeHtml);
      return;
    }
    if (req.url?.startsWith('/gmail')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>Gmail Mock Inbox</title></head><body><h1>Inbox</h1><button id="refresh">Refresh</button></body></html>'
      );
      return;
    }
    if (req.url?.startsWith('/apply/verify')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>Apply Verify</title></head><body><h1>Verify Email</h1><a href="/apply">Proceed</a></body></html>'
      );
      return;
    }
    if (req.url?.startsWith('/apply')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>Application Form</title></head><body><h1>Permit Form</h1><button id="applyBtn" type="button">Save Step</button><div id="applyStatus">0</div><script>window.__applyClicks=0;document.getElementById("applyBtn").addEventListener("click",()=>{window.__applyClicks++;document.getElementById("applyStatus").textContent=String(window.__applyClicks);});</script></body></html>'
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(formHtml);
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const srvPort = httpServer.address().port;
  const formUrl = `http://127.0.0.1:${srvPort}/form`;
  const hugeUrl = `http://127.0.0.1:${srvPort}/huge`;

  try {
    // --- Test 2A: Zero-CLI-Flag Discovery (extension default mode, missing token, 0 Chrome touch) ---
    const zeroFlagClient = startProxyClient(null, chromePath, outDir, stateDir, {
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: '',
    });
    try {
      const t0 = performance.now();
      const zInit = await zeroFlagClient.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'zero-flag-discovery', version: '2.0.0' },
      });
      assert.ok(zInit.result, 'Zero-flag initialize succeeded without token or Chrome');
      zeroFlagClient.notify('notifications/initialized', {});
      const zList = await zeroFlagClient.request('tools/list', {});
      benchmarks.discoveryRpcMs = Math.round(performance.now() - t0);
      assert.ok(Array.isArray(zList.result?.tools) && zList.result.tools.length >= 30);
      const zChildren = queryChildProcesses(zeroFlagClient.pid);
      assert.equal(
        zChildren.length,
        0,
        `Discovery must spawn 0 child processes (got: ${JSON.stringify(zChildren)})`
      );
    } finally {
      await zeroFlagClient.close();
    }

    // --- Main Suite: Headless Isolated Browser Verification ---
    const client = startProxyClient(cliPath, chromePath, outDir, stateDir, { AGY_CURSOR: '1' });
    try {
      const tInit0 = performance.now();
      const initRes = await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'router-v2-smoke', version: '2.0.0' },
      });
      assert.ok(initRes.result, 'initialize succeeded');
      client.notify('notifications/initialized', {});

      // --- Test 3: tools/list v2.0 Schema ---
      const listRes = await client.request('tools/list', {});
      benchmarks.headlessDiscoveryMs = Math.round(performance.now() - tInit0);
      const tools = listRes.result.tools;
      const toolNames = tools.map((t) => t.name);
      assert.ok(toolNames.includes('browser_set_group'), 'browser_set_group exposed');
      assert.ok(toolNames.includes('browser_batch'), 'browser_batch exposed');
      assert.ok(toolNames.includes('browser_click'), 'browser_click exposed');
      assert.ok(toolNames.includes('browser_mouse_click_xy'), 'vision mouse tools exposed');

      const snapSchema = tools.find((t) => t.name === 'browser_snapshot');
      assert.ok(snapSchema?.inputSchema?.properties?.interactive, 'browser_snapshot exposes interactive');
      assert.ok(snapSchema?.inputSchema?.properties?.full, 'browser_snapshot exposes full');
      assert.ok(snapSchema?.inputSchema?.properties?.boxes, 'browser_snapshot exposes boxes');

      const tabsSchema = tools.find((t) => t.name === 'browser_tabs');
      assert.ok(
        Array.isArray(tabsSchema?.inputSchema?.properties?.action?.enum) &&
          tabsSchema.inputSchema.properties.action.enum.includes('resync'),
        'browser_tabs exposes action="resync"'
      );

      // --- Test 4 & 5A: Multi-group isolation, merging, and Case A blank-tab reuse ---
      writeActiveConv(stateDir, 'conv-A', 'ECO1104');
      const setA = await client.request('tools/call', {
        name: 'browser_set_group',
        arguments: { name: '✦ ECO1104' },
      });
      assert.match(getResultText(setA), /"✦ ECO1104"/, 'Formatted group title without double prefix');

      const ecoUrl =
        'data:text/html;charset=utf-8,' + encodeURIComponent(makeStrictCspHtml('ECO1104 Lecture 1'));
      await client.request('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'new', url: ecoUrl },
      });

      const tabsAText = getResultText(
        await client.request('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } })
      );
      assert.equal(
        countTabLines(tabsAText).length,
        1,
        `Case A: Initial about:blank must be reused (got:\n${tabsAText})`
      );
      assert.match(tabsAText, /ECO1104 Lecture 1/, 'ECO1104 page active in group A');

      // Conversation B -> sets group "Visa" -> isolated session
      writeActiveConv(stateDir, 'conv-B', 'Visa');
      await client.request('tools/call', {
        name: 'browser_set_group',
        arguments: { name: 'Visa' },
      });
      const visaUrl =
        'data:text/html;charset=utf-8,' + encodeURIComponent(makeStrictCspHtml('Korea Visa Portal'));
      await client.request('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'new', url: visaUrl },
      });
      const tabsBText = getResultText(
        await client.request('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } })
      );
      assert.match(tabsBText, /Korea Visa Portal/, 'Visa page active in group B');
      assert.doesNotMatch(tabsBText, /ECO1104 Lecture 1/, 'Visa group isolated from ECO1104');

      // --- Test 2B: Single-Process Topology Assertion (with 2 active groups open!) ---
      const childProcs = queryChildProcesses(client.pid);
      const childNodeProcs = childProcs.filter((p) => /^node(\.exe)?$/i.test(p.Name || ''));
      const childPsProcs = childProcs.filter((p) => /^(powershell|pwsh)(\.exe)?$/i.test(p.Name || ''));
      assert.equal(
        childNodeProcs.length,
        0,
        `Expected 0 child node.exe processes under cursor-proxy.mjs, got: ${JSON.stringify(childProcs)}`
      );
      assert.equal(
        childPsProcs.length,
        0,
        `Expected 0 resident powershell processes under cursor-proxy.mjs, got: ${JSON.stringify(childProcs)}`
      );
      benchmarks.childNodeProcesses = childNodeProcs.length;
      benchmarks.totalBrowserChildProcesses = childProcs.length;

      // Conversation C sharing "ECO1104" merges into Conversation A's session
      writeActiveConv(stateDir, 'conv-C', 'ECO1104');
      const tabsCText = getResultText(
        await client.request('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } })
      );
      assert.match(tabsCText, /ECO1104 Lecture 1/, 'Same-topic conversation C merged into ✦ ECO1104');

      // --- Test 4B: Cross-Conversation Ticket Queue (`Bug #1` Race Condition Immunity) ---
      // Conv A queues a PreToolUse ticket on `✦ ECO1104`, then pauses on an approval prompt while
      // Conv B becomes `activeConversationId = 'conv-B'` (`✦ Visa`).
      const ticketEvalArgs = { function: '() => document.title' };
      enqueuePreToolTicket(stateDir, 'conv-A', 'browser_evaluate', ticketEvalArgs);
      writeActiveConv(stateDir, 'conv-B', 'Visa'); // Overwrites activeConversationId to conv-B!

      const ticketedRes = await client.request('tools/call', {
        name: 'browser_evaluate',
        arguments: ticketEvalArgs,
      });
      const ticketedText = getResultText(ticketedRes);
      assert.match(
        ticketedText,
        /ECO1104 Lecture 1/,
        `Ticket queue must route Conv A's delayed call to ✦ ECO1104 despite activeConversationId=conv-B:\n${ticketedText}`
      );
      assert.doesNotMatch(ticketedText, /Korea Visa Portal/);
      assert.equal(readRoutingState(stateDir).tickets.length, 0, 'Consumed ticket removed from routing.json');

      // Subsequent unticketed call still routes to activeConversationId ('conv-B' -> ✦ Visa)
      const unticketedText = getResultText(
        await client.request('tools/call', {
          name: 'browser_evaluate',
          arguments: { function: '() => document.title' },
        })
      );
      assert.match(unticketedText, /Korea Visa Portal/, 'Unticketed call falls back to activeConversationId');

      // --- Test 5B & 5C: Remaining Initial `about:blank` Lifecycle Cases ---
      // Case B: Fresh group (`✦ BlankNoUrl`) + `browser_tabs({ action: 'new' })` WITHOUT url -> 1 tab total
      writeActiveConv(stateDir, 'conv-blank-b', 'BlankNoUrl');
      await client.request('tools/call', {
        name: 'browser_set_group',
        arguments: { name: 'BlankNoUrl' },
      });
      await client.request('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'new' },
      });
      const tabsBlankBText = getResultText(
        await client.request('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } })
      );
      assert.equal(
        countTabLines(tabsBlankBText).length,
        1,
        `Case B: browser_tabs(new) without url must reuse tab 0 (got:\n${tabsBlankBText})`
      );

      // Case C: Fresh group (`✦ BlankTwoTabs`) with untouched tab 0 `about:blank` + a 2nd tab opened
      // while `blankState` is still `'fresh'` -> auto-closes untouched tab 0 `about:blank`!
      writeActiveConv(stateDir, 'conv-blank-c', 'BlankTwoTabs');
      await client.request('tools/call', {
        name: 'browser_set_group',
        arguments: { name: 'BlankTwoTabs' },
      });
      // Open a 2nd tab via window.open while tab 0 remains untouched `[](about:blank)` & blankState === 'fresh'
      await client.request('tools/call', {
        name: 'browser_evaluate',
        arguments: {
          function: `() => {
            const w = window.open('about:blank', '_blank');
            w.document.title = 'Second Active Tab';
            w.document.body.innerHTML = '<h1>Active Tab Content</h1>';
            return Boolean(w);
          }`,
        },
      });
      const tabsBlankCText = getResultText(
        await client.request('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } })
      );
      assert.equal(
        countTabLines(tabsBlankCText).length,
        1,
        `Case C: untouched tab 0 about:blank must be auto-closed when 2nd tab exists (got:\n${tabsBlankCText})`
      );
      assert.match(tabsBlankCText, /Second Active Tab/, 'Case C kept the active 2nd tab');

      // --- Test 6: Strict CSP (`default-src 'none'; script-src 'none'; style-src 'none'`) Cursor ---
      writeActiveConv(stateDir, 'conv-A', 'ECO1104');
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

      const ecoSnapText = getResultText(
        await client.request('tools/call', { name: 'browser_snapshot', arguments: {} })
      );
      assert.doesNotMatch(ecoSnapText, /\[box=/, 'Default v2.0 snapshot omits [box=...]');
      const refMatch = /button "Run Action".*?\[ref=(e\d+)\]/i.exec(ecoSnapText);
      assert.ok(refMatch, `Expected button ref in snapshot:\n${ecoSnapText}`);

      const tClick0 = performance.now();
      await client.request('tools/call', {
        name: 'browser_click',
        arguments: { element: 'Run Action button', target: refMatch[1] },
      });
      benchmarks.singleCursorClickMs = Math.round(performance.now() - tClick0);

      const cursorStateText = getResultText(
        await client.request('tools/call', {
          name: 'browser_evaluate',
          arguments: {
            function: `() => {
              const host = document.querySelector('[data-agy-cursor]');
              return {
                clicks: window.__clicks,
                hasHost: Boolean(host),
                isClosedShadow: host ? host.shadowRoot === null : false,
                pos: window.__agyKitCursor ? [window.__agyKitCursor.x, window.__agyKitCursor.y] : null,
              };
            }`,
          },
        })
      );
      assert.match(cursorStateText, /"clicks":\s*1/, 'Click landed on strict-CSP page');
      assert.match(cursorStateText, /"isClosedShadow":\s*true/, 'Cursor uses Closed Shadow DOM');
      assert.match(cursorStateText, /240,\s*160/, 'Cursor glided to button center (240, 160)');

      // Exercise no-element `page.evaluate(inPageCursorEvaluate, payload)` directly under `script-src 'none'`:
      // 1) Coordinate move (`browser_mouse_move_xy`)
      await client.request('tools/call', {
        name: 'browser_mouse_move_xy',
        arguments: { x: 310, y: 225 },
      });
      const movedStateText = getResultText(
        await client.request('tools/call', {
          name: 'browser_evaluate',
          arguments: {
            function: `() => {
              window.__visLog = [];
              const host = window.__agyKitCursor?.host;
              if (host) {
                new MutationObserver(() => {
                  window.__visLog.push(host.style.visibility || 'visible');
                }).observe(host, { attributes: true, attributeFilter: ['style'] });
              }
              return window.__agyKitCursor ? [window.__agyKitCursor.x, window.__agyKitCursor.y] : null;
            }`,
          },
        })
      );
      assert.match(
        movedStateText,
        /310,\s*225/,
        `No-element page.evaluate cursor move must work under script-src 'none' (no new Function):\n${movedStateText}`
      );

      // 2) Screenshot hide + restore (`op: 'hide'` -> screenshot -> `op: 'show'`) under `script-src 'none'`
      const shotRes = await client.request('tools/call', {
        name: 'browser_take_screenshot',
        arguments: { scale: 'css' },
      });
      assert.ok(!shotRes.error && !shotRes.result?.isError, 'Screenshot succeeded');

      const afterShotText = getResultText(
        await client.request('tools/call', {
          name: 'browser_evaluate',
          arguments: {
            function: `() => ({
              visNow: window.__agyKitCursor?.host.style.visibility || 'visible',
              visTransitions: window.__visLog || [],
            })`,
          },
        })
      );
      assert.match(afterShotText, /"visNow":\s*"visible"/, 'Cursor visibility restored after screenshot');
      assert.match(
        afterShotText,
        /"hidden"/,
        `Cursor must actually hide during screenshot under strict CSP script-src 'none':\n${afterShotText}`
      );

      // --- Test 7: Snapshot Slimming, On-Demand Boxes, `browser_batch`, Error Halting, Diff & 30 KB Cap ---
      writeActiveConv(stateDir, 'conv-form', 'YonseiForm');
      await client.request('tools/call', {
        name: 'browser_set_group',
        arguments: { name: 'YonseiForm' },
      });

      const openFormRes = await client.request('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'new', url: formUrl },
      });
      assert.ok(!openFormRes.error && !openFormRes.result?.isError, `Opened formUrl: ${getResultText(openFormRes)}`);

      // 7A. Interactive snapshot filter + repetitive option folding + default box-free
      const interactiveSnapRes = await client.request('tools/call', {
        name: 'browser_snapshot',
        arguments: { interactive: true },
      });
      const interactiveSnap = getResultText(interactiveSnapRes);
      const interactiveBytes = Buffer.byteLength(interactiveSnap, 'utf8');
      benchmarks.interactiveSnapshotBytes = interactiveBytes;

      assert.doesNotMatch(
        interactiveSnap,
        /Static instructions paragraph/,
        'interactive:true must omit static paragraphs'
      );
      assert.match(
        interactiveSnap,
        /more option items omitted/,
        `60 <option> items must be folded:\n${interactiveSnap}`
      );
      assert.doesNotMatch(interactiveSnap, /\[box=/, 'Default snapshot omits [box=...]');
      assert.ok(interactiveBytes < 30_720, `Interactive snapshot well under 30,720 bytes (${interactiveBytes} B)`);

      // 7B. On-demand `boxes: true`
      const boxedSnap = getResultText(
        await client.request('tools/call', {
          name: 'browser_snapshot',
          arguments: { boxes: true },
        })
      );
      assert.match(boxedSnap, /\[box=\d+/, 'browser_snapshot({ boxes: true }) includes [box=...] on demand');

      // Extract control refs from clean default snapshot (also establishes box-free baseline for formUrl)
      const fullFormSnap = getResultText(
        await client.request('tools/call', {
          name: 'browser_snapshot',
          arguments: {},
        })
      );
      assert.match(fullFormSnap, /more listitem items omitted/, '80 repetitive <li> items folded');

      const nameRef = /textbox "Full Name".*?\[ref=(e\d+)\]/i.exec(fullFormSnap)?.[1];
      const idRef = /textbox "Student ID".*?\[ref=(e\d+)\]/i.exec(fullFormSnap)?.[1];
      const deptRef = /textbox "Department".*?\[ref=(e\d+)\]/i.exec(fullFormSnap)?.[1];
      const countryRef = /combobox "Destination Country".*?\[ref=(e\d+)\]/i.exec(fullFormSnap)?.[1];
      const expressRef = /radio "Express Tier".*?\[ref=(e\d+)\]/i.exec(fullFormSnap)?.[1];
      const saveRef = /button "Save Draft".*?\[ref=(e\d+)\]/i.exec(fullFormSnap)?.[1];
      assert.ok(
        nameRef && idRef && deptRef && countryRef && expressRef && saveRef,
        `Expected all form refs in snapshot:\n${fullFormSnap}`
      );

      // 7C. 5-step `browser_batch` in 1 single `tools/call` + wall-clock benchmark (< 1200ms!)
      const tBatch0 = performance.now();
      const batchRes = await client.request('tools/call', {
        name: 'browser_batch',
        arguments: {
          actions: [
            {
              tool: 'browser_fill_form',
              arguments: {
                fields: [
                  { name: 'Full Name', type: 'textbox', target: nameRef, value: 'Freddy Wang' },
                  { name: 'Student ID', type: 'textbox', target: idRef, value: '3658912' },
                ],
              },
            },
            {
              tool: 'browser_type',
              arguments: { element: 'Department', target: deptRef, text: 'Economics & CS' },
            },
            {
              tool: 'browser_select_option',
              arguments: { element: 'Destination Country', target: countryRef, values: ['opt42'] },
            },
            {
              tool: 'browser_click',
              arguments: { element: 'Express Tier radio', target: expressRef },
            },
            {
              tool: 'browser_click',
              arguments: { element: 'Save Draft button', target: saveRef },
            },
          ],
          snapshot: true,
        },
      });
      const batchElapsedMs = Math.round(performance.now() - tBatch0);
      benchmarks.fiveStepBatchMs = batchElapsedMs;

      assert.ok(!batchRes.error && !batchRes.result?.isError, `5-step batch succeeded: ${getResultText(batchRes)}`);
      const batchText = getResultText(batchRes);
      assert.match(batchText, /### Batch Completed \(5 steps:/);
      assert.ok(
        batchElapsedMs < 1200,
        `Expected 5-step browser_batch < 1200ms, took ${batchElapsedMs}ms`
      );

      // Verify all 5 steps mutated DOM state accurately
      const formValuesText = getResultText(
        await client.request('tools/call', {
          name: 'browser_evaluate',
          arguments: {
            function: `() => ({
              fullName: document.getElementById('fullName').value,
              studentId: document.getElementById('studentId').value,
              dept: document.getElementById('dept').value,
              country: document.getElementById('country').value,
              expressChecked: document.getElementById('tierExpress').checked,
              saveCount: window.__saveCount,
              status: document.getElementById('status').textContent,
            })`,
          },
        })
      );
      assert.match(formValuesText, /"fullName":\s*"Freddy Wang"/);
      assert.match(formValuesText, /"studentId":\s*"3658912"/);
      assert.match(formValuesText, /"dept":\s*"Economics & CS"/);
      assert.match(formValuesText, /"country":\s*"opt42"/);
      assert.match(formValuesText, /"expressChecked":\s*true/);
      assert.match(formValuesText, /"saveCount":\s*1/);

      // 7D. Same-URL subsequent action emits `### Snapshot (Incremental Diff`!
      const sameUrlActionRes = await client.request('tools/call', {
        name: 'browser_click',
        arguments: { element: 'Save Draft button', target: saveRef },
      });
      const sameUrlActionText = getResultText(sameUrlActionRes);
      assert.match(
        sameUrlActionText,
        /### Snapshot \(Incremental Diff/,
        `Same-URL subsequent action must emit Incremental Diff:\n${sameUrlActionText}`
      );
      benchmarks.incrementalDiffBytes = Buffer.byteLength(sameUrlActionText, 'utf8');

      // 7E. `browser_batch` Error Halting at Step 1 after Step 0 mutates state (Step 2 must NOT run!)
      const haltRes = await client.request('tools/call', {
        name: 'browser_batch',
        arguments: {
          actions: [
            {
              tool: 'browser_fill_form',
              arguments: {
                fields: [
                  { name: 'Department', type: 'textbox', target: deptRef, value: 'Mutated Before Failure' },
                ],
              },
            },
            {
              tool: 'browser_click',
              arguments: { element: 'Nonexistent button', target: 'e99999' },
            },
            {
              tool: 'browser_click',
              arguments: { element: 'Save Draft button (must not run)', target: saveRef },
            },
          ],
        },
      });
      assert.equal(haltRes.result?.isError, true, 'Batch error sets isError: true');
      const haltText = getResultText(haltRes);
      assert.match(haltText, /Batch Stopped at Step 1\/2 \(browser_click\)/);
      assert.match(
        haltText,
        /Earlier steps 0\.\.0 \(0:browser_fill_form\) ALREADY EXECUTED/,
        `Expected completed-steps warning in:\n${haltText}`
      );

      const postHaltState = getResultText(
        await client.request('tools/call', {
          name: 'browser_evaluate',
          arguments: {
            function: `() => ({
              dept: document.getElementById('dept').value,
              saveCount: window.__saveCount,
            })`,
          },
        })
      );
      assert.match(postHaltState, /"dept":\s*"Mutated Before Failure"/, 'Step 0 mutation persisted');
      assert.match(postHaltState, /"saveCount":\s*2/, 'Step 2 did NOT execute after Step 1 failure');

      // 7E2 (v2.0.1). E2E Baseline Preservation across Scoped `target`+`boxes` AND `interactive: true`
      // 1) Establish fresh full-page snapshot baseline on `formUrl`
      const baselineFullSnap = getResultText(
        await client.request('tools/call', {
          name: 'browser_snapshot',
          arguments: { full: true },
        })
      );
      assert.doesNotMatch(baselineFullSnap, /### Snapshot \(Incremental Diff/);
      const saveBtnRef =
        /button "Save Draft".*?\[ref=(e\d+)\]/i.exec(baselineFullSnap)?.[1] || saveRef;

      // Ensure Save Draft button is scrolled into viewport so `browser_mouse_click_xy` can click its box
      await client.request('tools/call', {
        name: 'browser_evaluate',
        arguments: {
          function: `() => {
            document.getElementById('saveDraft').scrollIntoView({ block: 'center', behavior: 'instant' });
            return true;
          }`,
        },
      });

      // 2) Scoped subtree lookup: `browser_snapshot({ target: saveBtnRef, boxes: true })` (<= 5 ARIA lines)
      const scopedBtnSnap = getResultText(
        await client.request('tools/call', {
          name: 'browser_snapshot',
          arguments: { target: saveBtnRef, boxes: true },
        })
      );
      const boxCoords = /\[box=(\d+),(\d+),(\d+),(\d+)\]/.exec(scopedBtnSnap);
      assert.ok(
        boxCoords,
        `Scoped browser_snapshot({ target, boxes: true }) must return [box=x,y,w,h]:\n${scopedBtnSnap}`
      );
      assert.doesNotMatch(
        scopedBtnSnap,
        /Destination Country/,
        'Scoped target snapshot must only return the target subtree'
      );

      // 3) Interactive-only lookup on the same URL: `browser_snapshot({ interactive: true })`
      const interAfterScopedSnap = getResultText(
        await client.request('tools/call', {
          name: 'browser_snapshot',
          arguments: { interactive: true },
        })
      );
      assert.doesNotMatch(
        interAfterScopedSnap,
        /Static instructions paragraph/,
        'interactive:true omits static paragraphs'
      );

      // 4) Very next same-URL action (`browser_mouse_click_xy` on the scoped box center) MUST still emit Incremental Diff!
      const clickX = Number(boxCoords[1]) + Math.round(Number(boxCoords[3]) / 2);
      const clickY = Number(boxCoords[2]) + Math.round(Number(boxCoords[4]) / 2);
      const xyAfterScopedRes = await client.request('tools/call', {
        name: 'browser_mouse_click_xy',
        arguments: { x: clickX, y: clickY },
      });
      const xyAfterScopedText = getResultText(xyAfterScopedRes);
      assert.match(
        xyAfterScopedText,
        /### Snapshot \(Incremental Diff/,
        `Next same-URL browser_mouse_click_xy after scoped(target+boxes) + interactive:true MUST emit Incremental Diff:\n${xyAfterScopedText}`
      );
      assert.match(
        xyAfterScopedText,
        /Draft saved #3/,
        `Incremental diff must reflect Save Draft click #3:\n${xyAfterScopedText}`
      );

      // 5) Repeat scoped(target+boxes) + interactive:true followed by `browser_click` -> STILL Incremental Diff!
      await client.request('tools/call', {
        name: 'browser_snapshot',
        arguments: { target: saveBtnRef, boxes: true },
      });
      await client.request('tools/call', {
        name: 'browser_snapshot',
        arguments: { interactive: true },
      });
      const clickAfterScopedText = getResultText(
        await client.request('tools/call', {
          name: 'browser_click',
          arguments: { element: 'Save Draft button', target: saveBtnRef },
        })
      );
      assert.match(
        clickAfterScopedText,
        /### Snapshot \(Incremental Diff/,
        `Next same-URL browser_click after scoped(target+boxes) + interactive:true MUST emit Incremental Diff:\n${clickAfterScopedText}`
      );
      assert.match(clickAfterScopedText, /Draft saved #4/);

      // 7F. Fresh-session `browser_batch` where Step 0 initializes session (`browser_tabs(new, url)`)
      writeActiveConv(stateDir, 'conv-fresh-batch', 'BatchFresh');
      await client.request('tools/call', {
        name: 'browser_set_group',
        arguments: { name: 'BatchFresh' },
      });
      const freshBatchRes = await client.request('tools/call', {
        name: 'browser_batch',
        arguments: {
          actions: [
            { tool: 'browser_tabs', arguments: { action: 'new', url: ecoUrl } },
            { tool: 'browser_wait_for', arguments: { text: 'Run Action' } },
          ],
          snapshot: true,
        },
      });
      assert.ok(!freshBatchRes.error && !freshBatchRes.result?.isError, 'Fresh-session batch succeeded');
      const freshBatchTabs = getResultText(
        await client.request('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } })
      );
      assert.equal(countTabLines(freshBatchTabs).length, 1, 'Fresh-session batch Step 0 reused about:blank');

      // 7G. Large >80 KB page cleanly capped at <= 30,720 UTF-8 bytes
      const navHugeRes = await client.request('tools/call', {
        name: 'browser_navigate',
        arguments: { url: hugeUrl },
      });
      assert.ok(!navHugeRes.error && !navHugeRes.result?.isError, `Opened hugeUrl: ${getResultText(navHugeRes)}`);
      const navHugeText = getResultText(navHugeRes);
      const navHugeBytes = Buffer.byteLength(navHugeText, 'utf8');
      benchmarks.cappedLargePageBytes = navHugeBytes;

      assert.ok(
        navHugeBytes <= 30_720,
        `Large page response must be capped <= 30,720 UTF-8 bytes, got ${navHugeBytes} bytes`
      );
      assert.match(navHugeText, /Snapshot capped at 30 KB/, 'Clean 30 KB truncation notice appended');

      assert.equal(client.leakedInternalIds.length, 0, 'Zero internal RPC IDs leaked');
    } finally {
      await client.close();
    }

    // --- Test 8 (v2.0.2): E2E CDP Resync, Stray Blank Cleanup, Cooldown & Hidden-Tab Activation ---
    {
      const cdpProfileDir = path.join(tmpRoot, 'cdp-chrome-profile');
      fs.mkdirSync(cdpProfileDir, { recursive: true });
      const chromeProc = spawn(
        chromePath,
        [
          '--headless=new',
          '--remote-debugging-port=0',
          `--user-data-dir=${cdpProfileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-gpu',
          'about:blank',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
      );

      let cdpPort = null;
      let cdpClient = null;
      try {
        cdpPort = await new Promise((resolve, reject) => {
          let errBuf = '';
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for headless Chrome DevTools port. stderr=${errBuf}`)),
            15_000
          );
          chromeProc.stderr.on('data', (chunk) => {
            errBuf += chunk.toString('utf8');
            const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(errBuf);
            if (m) {
              clearTimeout(timer);
              resolve(Number.parseInt(m[1], 10));
            }
          });
          chromeProc.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Headless Chrome exited early (code=${code}). stderr=${errBuf}`));
          });
        });

        const cdpEndpoint = `http://127.0.0.1:${cdpPort}`;
        const cdpHttpJson = async (urlPath, method = 'GET') => {
          const resp = await fetch(`${cdpEndpoint}${urlPath}`, { method });
          const text = await resp.text();
          try {
            return JSON.parse(text);
          } catch {
            return text;
          }
        };

        // Ensure /json/version responds
        const ver = await cdpHttpJson('/json/version');
        assert.ok(ver?.webSocketDebuggerUrl, 'Headless Chrome CDP endpoint ready');

        const cdpStateDir = path.join(tmpRoot, 'cdp-state');
        fs.mkdirSync(cdpStateDir, { recursive: true });
        cdpClient = (() => {
          const child = spawn(
            process.execPath,
            [
              PROXY_PATH,
              cliPath,
              '--cdp-endpoint',
              cdpEndpoint,
              '--caps',
              'vision,pdf',
              '--output-dir',
              outDir,
            ],
            {
              stdio: ['pipe', 'pipe', 'pipe'],
              env: {
                ...process.env,
                AGY_CURSOR: '1',
                AGY_CURSOR_MS: '60',
                AGY_CURSOR_BATCH_MS: '40',
                AGY_RESYNC_COOLDOWN_MS: '2000',
                AGY_RESYNC_SETTLE_MS: '80',
                AGY_AUTO_ACTIVATE_TAB: '1',
                AGY_MY_CHROME_STATE_DIR: cdpStateDir,
              },
            }
          );
          let buf = '';
          let nextId = 1;
          const pending = new Map();
          child.stdout.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const lines = buf.split(/\r?\n/);
            buf = lines.pop();
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line);
              if (msg.id !== undefined && pending.has(msg.id)) {
                const { resolve } = pending.get(msg.id);
                pending.delete(msg.id);
                resolve(msg);
              }
            }
          });
          return {
            pid: child.pid,
            request: (method, params = {}) =>
              new Promise((resolve, reject) => {
                const id = nextId++;
                const timer = setTimeout(() => {
                  pending.delete(id);
                  reject(new Error(`CDP proxy timeout waiting for ${method}`));
                }, 25_000);
                pending.set(id, {
                  resolve: (msg) => {
                    clearTimeout(timer);
                    resolve(msg);
                  },
                });
                child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
              }),
            notify: (method, params = {}) => {
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
            },
            close: async () => {
              try { child.stdin.end(); } catch {}
              await new Promise((r) => setTimeout(r, 200));
              try { child.kill(); } catch {}
            },
          };
        })();

        await cdpClient.request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'v202-cdp-test', version: '2.0.2' },
        });
        cdpClient.notify('notifications/initialized', {});
        writeActiveConv(cdpStateDir, 'conv-cdp', 'ResyncTest');
        await cdpClient.request('tools/call', {
          name: 'browser_set_group',
          arguments: { name: 'ResyncTest' },
        });

        const gmailUrl = `http://127.0.0.1:${srvPort}/gmail`;
        const verifyUrl = `http://127.0.0.1:${srvPort}/apply/verify`;
        const applyUrl = `http://127.0.0.1:${srvPort}/apply`;

        await cdpClient.request('tools/call', {
          name: 'browser_navigate',
          arguments: { url: gmailUrl },
        });
        await cdpClient.request('tools/call', {
          name: 'browser_tabs',
          arguments: { action: 'new', url: verifyUrl },
        });

        // 8A: Stray untouched about:blank created externally + explicit browser_tabs(resync)
        await cdpHttpJson('/json/new?about:blank', 'PUT');
        await new Promise((r) => setTimeout(r, 180));
        const resyncRes = await cdpClient.request('tools/call', {
          name: 'browser_tabs',
          arguments: { action: 'resync' },
        });
        const resyncText = getResultText(resyncRes);
        assert.match(resyncText, /### Tab Group Resynced/, `Expected resync header:\n${resyncText}`);
        assert.match(resyncText, /Restored active tab:.*\/apply\/verify/, `Expected restored verify tab:\n${resyncText}`);
        assert.equal(
          countTabLines(resyncText).length,
          2,
          `Resync must close stray untouched about:blank and keep Gmail + Apply Verify:\n${resyncText}`
        );
        const cdpChildren = queryChildProcesses(cdpClient.pid);
        assert.equal(
          cdpChildren.filter((p) => /^node(\.exe)?$/i.test(p.Name || '')).length,
          0,
          'CDP resync must keep 0 child node.exe processes'
        );

        // 8B: Navigate active tab to /apply, test hidden-tab auto-activation on browser_click
        await cdpClient.request('tools/call', {
          name: 'browser_navigate',
          arguments: { url: applyUrl },
        });
        const applySnap = getResultText(
          await cdpClient.request('tools/call', { name: 'browser_snapshot', arguments: {} })
        );
        const applyBtnRef = /button "Save Step".*?\[ref=((?:f\d+)?e\d+)\]/i.exec(applySnap)?.[1];
        assert.ok(applyBtnRef, `Expected Save Step button ref:\n${applySnap}`);

        const targetsBefore = await cdpHttpJson('/json/list');
        const gmailTarget = targetsBefore.find((t) => t.type === 'page' && t.url.startsWith(gmailUrl));
        assert.ok(gmailTarget?.id, 'Located Gmail target id');
        await cdpHttpJson(`/json/activate/${gmailTarget.id}`);
        await new Promise((r) => setTimeout(r, 180));
        const hiddenCheck = getResultText(
          await cdpClient.request('tools/call', {
            name: 'browser_evaluate',
            arguments: { function: '() => document.hidden' },
          })
        );
        const wasHidden = /true/.test(hiddenCheck);
        const clickHiddenRes = await cdpClient.request('tools/call', {
          name: 'browser_click',
          arguments: { element: 'Save Step button', target: applyBtnRef },
        });
        assert.ok(!clickHiddenRes.error && !clickHiddenRes.result?.isError, `Click on hidden tab succeeded: ${getResultText(clickHiddenRes)}`);
        const postClickState = getResultText(
          await cdpClient.request('tools/call', {
            name: 'browser_evaluate',
            arguments: { function: '() => ({ hidden: document.hidden, clicks: window.__applyClicks })' },
          })
        );
        assert.match(postClickState, /"clicks":\s*1/, 'Hidden-tab click mutated DOM cleanly');
        if (wasHidden) {
          assert.match(postClickState, /"hidden":\s*false/, 'Hidden tab was auto-activated to visible');
        }
        benchmarks.hiddenTabWasHidden = wasHidden;

        // 8C: Continuous stray about:blank cleanup even after blankState === 'handled'
        await cdpHttpJson('/json/new?about:blank', 'PUT');
        await new Promise((r) => setTimeout(r, 180));
        const pagesBeforeBlankScrub = (await cdpHttpJson('/json/list')).filter((t) => t.type === 'page');
        assert.equal(
          pagesBeforeBlankScrub.length,
          3,
          `Expected 3 page targets before blank scrub, got ${pagesBeforeBlankScrub.length}`
        );
        const listAfterBlank = getResultText(
          await cdpClient.request('tools/call', {
            name: 'browser_tabs',
            arguments: { action: 'list' },
          })
        );
        assert.equal(
          countTabLines(listAfterBlank).length,
          2,
          `Continuous blank cleanup must close stray untouched about:blank after blankState=handled:\n${listAfterBlank}`
        );
        const pagesAfterBlankScrub = (await cdpHttpJson('/json/list')).filter((t) => t.type === 'page');
        assert.equal(
          pagesAfterBlankScrub.length,
          2,
          `Expected 2 page targets after blank scrub, got ${pagesAfterBlankScrub.length}`
        );

        // 8D: External active-tab close triggers at most 1 resync & settles cleanly onto Gmail
        const targetsNow = await cdpHttpJson('/json/list');
        const applyTarget = targetsNow.find((t) => t.type === 'page' && t.url.startsWith(applyUrl));
        assert.ok(applyTarget?.id, 'Located Apply target id');
        await new Promise((r) => setTimeout(r, 2100)); // Wait past 2000ms test cooldown
        await cdpHttpJson(`/json/close/${applyTarget.id}`);
        await new Promise((r) => setTimeout(r, 180));

        const afterExternalClose1 = getResultText(
          await cdpClient.request('tools/call', {
            name: 'browser_tabs',
            arguments: { action: 'list' },
          })
        );
        assert.equal(countTabLines(afterExternalClose1).length, 1, `Settled cleanly to 1 remaining tab:\n${afterExternalClose1}`);
        assert.match(afterExternalClose1, /Gmail Mock Inbox/);

        // Follow-up call must remain stable on Gmail (no resync loop)
        const afterExternalClose2 = getResultText(
          await cdpClient.request('tools/call', {
            name: 'browser_tabs',
            arguments: { action: 'list' },
          })
        );
        assert.equal(countTabLines(afterExternalClose2).length, 1);
        assert.match(afterExternalClose2, /Gmail Mock Inbox/);

        // 8E: Agent explicit close cleans tracking cleanly without error
        await cdpClient.request('tools/call', {
          name: 'browser_tabs',
          arguments: { action: 'new', url: `${gmailUrl}?tmp=1` },
        });
        await cdpClient.request('tools/call', {
          name: 'browser_tabs',
          arguments: { action: 'close' },
        });
        const afterAgentClose = getResultText(
          await cdpClient.request('tools/call', {
            name: 'browser_tabs',
            arguments: { action: 'list' },
          })
        );
        assert.equal(countTabLines(afterAgentClose).length, 1);
        assert.match(afterAgentClose, /Gmail Mock Inbox/);
      } finally {
        if (cdpClient) await cdpClient.close();
        try { chromeProc.kill(); } catch {}
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    console.log('BENCHMARKS:', JSON.stringify(benchmarks, null, 2));
    console.log('ALL MY-CHROME V2.0.2 ROUTER, BATCH, RESYNC, LOSSLESS SLIMMER, DIFF ISOLATION & STRICT-CSP CURSOR TESTS PASSED');
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
