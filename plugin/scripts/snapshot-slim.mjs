/**
 * Snapshot Slimmer, Lossless ARIA Compactor & Same-Page Incremental Differ (`my-chrome` v2.0.1):
 *
 * 1. Lossless ARIA YAML structural compaction (`compactAriaYamlLines`):
 *    - Unwraps pure unlabelled `generic` / `rowgroup` passthrough containers (and single-interactive
 *      `listitem` shells), eliminating cascading indentation bloat while preserving every interactive
 *      `ref`, `[box=...]`, heading, table cell, and uncovered text node.
 *    - Deduplicates redundant presentational children (`generic`, `img`, `text`) under named controls
 *      (`link`, `button`, `heading`, `rowheader`, `columnheader`, `cell`, `tab`, `menuitem`) when their
 *      text is already covered by the parent's accessible name.
 *    - Strips CSS noise (` [cursor=pointer]`, `- /url: "#"`, standalone PUA icon-font glyphs) and
 *      shortens same-origin `- /url: https://host/path` to root-relative `/path`, bringing typical
 *      11–15 KB LMS/app pages cleanly below Antigravity's 10,240-byte `call_mcp_tool` inline cliff.
 * 2. Interactive filtering (`interactiveOnly`) & repetitive sibling/`<option>` folding.
 * 3. Hard 30 KB (`30,720` UTF-8 bytes) newline-aligned ceiling.
 * 4. Same-page incremental diffing with scoped-query (`target` / `depth`) and mode (`full` vs
 *    `interactive`) baseline isolation so partial snapshots never clobber full-page diff baselines.
 */

const DEFAULT_MAX_BYTES = 30 * 1024; // 30,720 B
const MAX_SIBLING_RUN = 55;
const KEEP_SIBLING_HEAD = 45;
const KEEP_SIBLING_TAIL = 5;
const MAX_OPTION_RUN = 35;
const KEEP_OPTION_HEAD = 28;
const KEEP_OPTION_TAIL = 5;

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'option',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'switch',
  'slider',
  'spinbutton',
  'treeitem',
]);

const STRUCTURAL_CONTEXT_ROLES = new Set([
  'heading',
  'dialog',
  'alertdialog',
  'alert',
  'status',
  'form',
  'group',
  'radiogroup',
  'navigation',
  'main',
  'banner',
  'region',
  'tabpanel',
  'iframe',
]);

const NON_INTERACTIVE_LEAF_ROLES = new Set(['generic', 'text', 'img']);
const DEDUP_LABEL_ROLES = new Set([
  'link',
  'button',
  'heading',
  'rowheader',
  'columnheader',
  'cell',
  'tab',
  'menuitem',
]);

const PUA_GLYPH_RE = /[\uE000-\uF8FF]/g;
const PURE_PUA_TEXT_LINE_RE = /^-\s+text:\s*[\uE000-\uF8FF\s/]+$/;
const ARIA_HIDDEN_PUA_LINE_RE =
  /^-\s+generic\s+\[aria-hidden\](?:\s+\[ref=[^\]]+\])?:\s*[\uE000-\uF8FF\s]+$/;
const PURE_PASSTHROUGH_WRAPPER_RE =
  /^(?:generic|rowgroup)(?:\s+\[(?:active|ref=[^\]]+)\])*:\s*$/;
const SINGLE_WRAPPER_LISTITEM_RE =
  /^listitem(?:\s+"[^"]*")?(?:\s+\[ref=[^\]]+\])*:\s*$/;
const SINGLE_WRAPPER_CHILD_RE =
  /^(?:')?(?:link|button|treeitem|menuitem|tab)\b/;

function parseAriaLine(line) {
  const m = /^(\s*)-\s+(?:')?([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(line);
  if (!m) return null;
  return {
    indent: m[1].length,
    role: m[2].toLowerCase(),
    rest: m[3] || '',
  };
}

function normalizeLabelForMatch(str) {
  if (!str) return '';
  return str
    .replace(/''/g, "'")
    .replace(PUA_GLYPH_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isRedundantPresentationalSubtree(parentLabelNorm, node) {
  if (node.raw || node.body.includes('[box=') || node.body.startsWith('/url:')) {
    return false;
  }
  const bodyUnquoted =
    node.body.startsWith("'") && (node.body.endsWith("'") || node.body.endsWith("':"))
      ? node.body.slice(1, node.body.endsWith("':") ? -2 : -1).replace(/''/g, "'")
      : node.body;

  const m = /^([a-zA-Z0-9_-]+)(?:\s+"([^"]*)")?(?:\s+\[[^\]]+\])*(?::\s*(.*))?$/.exec(bodyUnquoted);
  if (!m) return false;

  const role = m[1].toLowerCase();
  if (!NON_INTERACTIVE_LEAF_ROLES.has(role)) return false;

  for (const gc of node.children) {
    if (!isRedundantPresentationalSubtree(parentLabelNorm, gc)) {
      return false;
    }
  }

  const qname = m[2] || '';
  const inlineVal = (m[3] || '').trim().replace(/^"(.*)"$/, '$1');
  for (const piece of [qname, inlineVal]) {
    const pNorm = normalizeLabelForMatch(piece);
    if (pNorm && !parentLabelNorm.includes(pNorm)) {
      return false;
    }
  }
  return true;
}

export function compactAriaYamlLines(lines, { pageOrigin = '' } = {}) {
  const cleaned = [];
  const sameOriginPrefix = pageOrigin ? `- /url: ${pageOrigin}/` : '';

  for (const raw of lines) {
    if (!raw || !raw.trim()) continue;
    let s = raw.replace(/ \[cursor=pointer\]/g, '');
    const trimmedLeft = s.trimStart();

    if (PURE_PUA_TEXT_LINE_RE.test(trimmedLeft)) continue;
    if (ARIA_HIDDEN_PUA_LINE_RE.test(trimmedLeft)) continue;
    if (trimmedLeft === '- /url: "#"') continue;

    if (sameOriginPrefix && trimmedLeft.startsWith(sameOriginPrefix)) {
      const leadLen = s.length - trimmedLeft.length;
      const relUrl = trimmedLeft.slice(`- /url: ${pageOrigin}`.length);
      s = ' '.repeat(leadLen) + `- /url: ${relUrl}`;
    }
    cleaned.push(s);
  }

  const root = { indent: -2, body: 'ROOT', children: [], raw: false };
  const stack = [root];

  for (const ln of cleaned) {
    const leadMatch = /^(\s*)/.exec(ln);
    const ind = leadMatch ? leadMatch[1].length : 0;
    const body = ln.slice(ind);
    if (!body.startsWith('- ')) {
      stack[stack.length - 1].children.push({ indent: ind, body, children: [], raw: true });
      continue;
    }
    while (stack.length > 1 && stack[stack.length - 1].indent >= ind) {
      stack.pop();
    }
    const node = { indent: ind, body: body.slice(2), children: [], raw: false };
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }

  function transform(node) {
    const nextChildren = [];
    for (const c of node.children) {
      nextChildren.push(...transform(c));
    }
    node.children = nextChildren;

    // Deduplicate presentational leaves already covered by parent's accessible label
    const mLbl = /^(?:')?([a-zA-Z0-9_-]+)\s+"([^"]+)"/.exec(node.body);
    if (mLbl && DEDUP_LABEL_ROLES.has(mLbl[1].toLowerCase()) && node.children.length > 0) {
      const lblNorm = normalizeLabelForMatch(mLbl[2]);
      if (lblNorm) {
        node.children = node.children.filter(
          (c) => !isRedundantPresentationalSubtree(lblNorm, c)
        );
        if (node.children.length === 0 && node.body.endsWith(':')) {
          node.body = node.body.slice(0, -1);
        }
      }
    }

    // Unwrap pure unlabelled generic/rowgroup passthrough containers (never unwrap [box=...])
    if (
      !node.raw &&
      node.children.length > 0 &&
      !node.body.includes('[box=') &&
      PURE_PASSTHROUGH_WRAPPER_RE.test(node.body)
    ) {
      return node.children;
    }

    // Unwrap single-child listitem shell around a single interactive link/button/treeitem/tab
    if (
      !node.raw &&
      node.children.length === 1 &&
      !node.body.includes('[box=') &&
      SINGLE_WRAPPER_LISTITEM_RE.test(node.body) &&
      !node.children[0].raw &&
      SINGLE_WRAPPER_CHILD_RE.test(node.children[0].body)
    ) {
      return node.children;
    }

    return [node];
  }

  const topNodes = [];
  for (const c of root.children) {
    topNodes.push(...transform(c));
  }

  const out = [];
  function emit(nodes, depth) {
    const pad = '  '.repeat(depth);
    for (const n of nodes) {
      if (n.raw) {
        out.push(`${pad}${n.body}`);
      } else {
        out.push(`${pad}- ${n.body}`);
        if (n.children.length > 0) {
          emit(n.children, depth + 1);
        }
      }
    }
  }
  emit(topNodes, 0);
  return out;
}

function foldRepetitiveRuns(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const info = parseAriaLine(lines[i]);
    if (!info) {
      out.push(lines[i]);
      i++;
      continue;
    }

    const items = [];
    let cursor = i;
    while (cursor < lines.length) {
      const curInfo = parseAriaLine(lines[cursor]);
      if (!curInfo || curInfo.indent !== info.indent || curInfo.role !== info.role) break;
      let end = cursor + 1;
      while (end < lines.length) {
        const childLine = lines[end];
        if (!childLine.trim()) {
          end++;
          continue;
        }
        const leadingSpaces = /^(\s*)/.exec(childLine)[1].length;
        if (leadingSpaces <= info.indent) break;
        end++;
      }
      items.push(lines.slice(cursor, end));
      cursor = end;
    }

    const isOption = info.role === 'option';
    const limit = isOption ? MAX_OPTION_RUN : MAX_SIBLING_RUN;
    const headCount = isOption ? KEEP_OPTION_HEAD : KEEP_SIBLING_HEAD;
    const tailCount = isOption ? KEEP_OPTION_TAIL : KEEP_SIBLING_TAIL;

    if (items.length > limit) {
      const pad = ' '.repeat(info.indent);
      const keptIndices = new Set();
      for (let k = 0; k < Math.min(headCount, items.length); k++) keptIndices.add(k);
      for (let k = Math.max(0, items.length - tailCount); k < items.length; k++) keptIndices.add(k);
      for (let k = 0; k < items.length; k++) {
        if (keptIndices.has(k)) continue;
        const joined = items[k].join(' ');
        if (/\[(selected|checked|pressed|expanded|active)\]/i.test(joined)) {
          keptIndices.add(k);
        }
      }

      let omitted = 0;
      for (let k = 0; k < items.length; k++) {
        if (keptIndices.has(k)) {
          if (omitted > 0) {
            out.push(
              `${pad}- ... [${omitted} more ${info.role} items omitted; scope with target or browser_find]`
            );
            omitted = 0;
          }
          for (const ln of items[k]) out.push(ln);
        } else {
          omitted++;
        }
      }
      if (omitted > 0) {
        out.push(
          `${pad}- ... [${omitted} more ${info.role} items omitted; scope with target or browser_find]`
        );
      }
      i = cursor;
      continue;
    }

    out.push(lines[i]);
    i++;
  }
  return out;
}

function filterInteractiveLines(lines) {
  const out = [];
  let omittedCount = 0;
  for (const line of lines) {
    const info = parseAriaLine(line);
    if (!info) {
      if (line.trim()) out.push(line);
      continue;
    }
    const hasRef = /\[ref=[a-zA-Z0-9_-]+\]/.test(line);
    if (
      INTERACTIVE_ROLES.has(info.role) ||
      STRUCTURAL_CONTEXT_ROLES.has(info.role) ||
      (hasRef && info.role !== 'generic' && info.role !== 'paragraph' && info.role !== 'text')
    ) {
      out.push(line);
    } else {
      omittedCount++;
    }
  }
  if (omittedCount > 0) {
    out.push(
      `- [interactive filter: ${omittedCount} static nodes omitted; call browser_snapshot without interactive=true for full text]`
    );
  }
  return out;
}

export function truncateUtf8Cleanly(text, maxBytes = DEFAULT_MAX_BYTES) {
  if (typeof text !== 'string') return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  const notice =
    '\n... [Snapshot capped at 30 KB to prevent context overflow; pass `target` / `depth` / `interactive: true` on browser_snapshot or search with browser_find]';
  const budget = Math.max(512, maxBytes - Buffer.byteLength(notice, 'utf8'));

  const lines = text.split('\n');
  const kept = [];
  let used = 0;
  for (const ln of lines) {
    const b = Buffer.byteLength(ln, 'utf8') + (kept.length > 0 ? 1 : 0);
    if (used + b > budget) {
      // If even the first single line exceeds budget, slice safely on UTF-8 codepoint boundary
      if (kept.length === 0) {
        let acc = '';
        let accBytes = 0;
        for (const ch of ln) {
          const cb = Buffer.byteLength(ch, 'utf8');
          if (accBytes + cb > budget) break;
          acc += ch;
          accBytes += cb;
        }
        kept.push(acc);
      }
      break;
    }
    kept.push(ln);
    used += b;
  }
  return kept.join('\n') + notice;
}

function splitSections(rawText) {
  const snapMarker = '### Snapshot';
  const idx = rawText.indexOf(snapMarker);
  if (idx === -1) {
    return { prefix: rawText, snapshotHeader: '', snapshotBody: '', suffix: '' };
  }
  const prefix = rawText.slice(0, idx);
  const afterMarker = rawText.slice(idx);
  const nlIdx = afterMarker.indexOf('\n');
  if (nlIdx === -1) {
    return { prefix, snapshotHeader: afterMarker, snapshotBody: '', suffix: '' };
  }
  const snapshotHeader = afterMarker.slice(0, nlIdx);
  const rest = afterMarker.slice(nlIdx + 1);
  const nextSecMatch = /\n(### [A-Z][^\n]*)/.exec(rest);
  if (!nextSecMatch) {
    return { prefix, snapshotHeader, snapshotBody: rest, suffix: '' };
  }
  return {
    prefix,
    snapshotHeader,
    snapshotBody: rest.slice(0, nextSecMatch.index),
    suffix: rest.slice(nextSecMatch.index + 1),
  };
}

export function extractPageUrl(rawText) {
  const m = /^-\s*Page URL:\s*(.+)$/m.exec(rawText || '');
  return m ? m[1].trim() : '';
}

export function extractPageOrigin(rawText) {
  const u = extractPageUrl(rawText);
  if (!u) return '';
  try {
    const parsed = new URL(u);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {}
  return '';
}

export function slimSnapshotText(rawText, opts = {}) {
  if (typeof rawText !== 'string' || !rawText) return rawText;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const interactiveOnly = Boolean(opts.interactiveOnly);

  const { prefix, snapshotHeader, snapshotBody, suffix } = splitSections(rawText);
  if (!snapshotHeader) {
    return truncateUtf8Cleanly(rawText, maxBytes);
  }

  const rawLines = snapshotBody.split('\n');
  let fenceStart = '';
  let fenceEnd = '';
  let inner = rawLines;

  if (inner.length >= 2 && inner[0].trim().startsWith('```')) {
    fenceStart = inner[0];
    let lastNonEmpty = inner.length - 1;
    while (lastNonEmpty > 0 && !inner[lastNonEmpty].trim()) lastNonEmpty--;
    if (inner[lastNonEmpty].trim() === '```') {
      fenceEnd = '```';
      inner = inner.slice(1, lastNonEmpty);
    } else {
      inner = inner.slice(1);
    }
  }

  const pageOrigin = extractPageOrigin(prefix);
  let processed = compactAriaYamlLines(inner, { pageOrigin });

  // Trim overly long single-line text values (> 320 chars) inside ARIA lines
  processed = processed.map((ln) => {
    if (ln.length > 320) {
      const refTail = /(\s*\[ref=[a-zA-Z0-9_-]+\].*)$/.exec(ln);
      if (refTail && refTail[1].length < 100) {
        return ln.slice(0, 240) + '…" ' + refTail[1].trimStart();
      }
      return ln.slice(0, 280) + '…';
    }
    return ln;
  });

  if (interactiveOnly) {
    processed = filterInteractiveLines(processed);
  }
  processed = foldRepetitiveRuns(processed);

  const rebuiltSnap = [
    snapshotHeader,
    ...(fenceStart ? [fenceStart] : []),
    ...processed,
    ...(fenceEnd ? [fenceEnd] : []),
  ].join('\n');

  const combined = prefix + rebuiltSnap + (suffix ? '\n' + suffix : '');
  return truncateUtf8Cleanly(combined, maxBytes);
}

export class SnapshotDiffTracker {
  constructor() {
    this._byKey = new Map(); // `${url}::${mode}` -> string[]
    this._lastUrl = '';
  }

  reset() {
    this._byKey.clear();
    this._lastUrl = '';
  }

  /**
   * Process a tool result's text content:
   * - Runs `slimSnapshotText` (lossless ARIA compaction + folding + 30 KB cap).
   * - If `isScoped` is true (e.g. `browser_snapshot({ target, boxes: true })` or `depth`),
   *   returns the slimmed subtree WITHOUT overwriting `_byKey` or `_lastUrl`, preserving
   *   the full-page diff baseline for subsequent actions on the same URL.
   * - Separates `full` vs `interactive` baselines by key (`${url}::${mode}`) so an
   *   `interactive: true` query never clobbers a full-page action baseline.
   */
  processResultText(
    rawText,
    {
      forceFull = false,
      interactiveOnly = false,
      isScoped = false,
      maxBytes = DEFAULT_MAX_BYTES,
    } = {}
  ) {
    const slimmed = slimSnapshotText(rawText, { interactiveOnly, maxBytes });
    if (isScoped) {
      return slimmed;
    }

    const { prefix, snapshotHeader, snapshotBody, suffix } = splitSections(slimmed);
    if (!snapshotHeader || !snapshotBody.trim()) {
      return slimmed;
    }

    const url = extractPageUrl(prefix) || '__unknown__';
    const mode = interactiveOnly ? 'interactive' : 'full';
    const cacheKey = `${url}::${mode}`;

    const currLines = snapshotBody
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l && !l.trim().startsWith('```'));

    const prevLines = this._byKey.get(cacheKey);
    const sameUrl = url === this._lastUrl && url !== '__unknown__';
    this._lastUrl = url;
    this._byKey.set(cacheKey, currLines);

    if (this._byKey.size > 12) {
      const oldest = this._byKey.keys().next().value;
      this._byKey.delete(oldest);
    }

    if (
      forceFull ||
      !sameUrl ||
      !prevLines ||
      prevLines.length < 20 ||
      Buffer.byteLength(snapshotBody, 'utf8') < 1800
    ) {
      return slimmed;
    }

    const prevSet = new Set(prevLines);
    const currSet = new Set(currLines);
    let unchanged = 0;
    for (const ln of currLines) {
      if (prevSet.has(ln)) unchanged++;
    }
    const ratio = unchanged / Math.max(1, currLines.length);
    if (ratio < 0.7) {
      return slimmed;
    }

    const added = [];
    const removed = [];
    for (const ln of prevLines) {
      if (!currSet.has(ln)) removed.push(`- ${ln.trim()}`);
    }
    for (const ln of currLines) {
      if (!prevSet.has(ln)) added.push(`+ ${ln.trim()}`);
    }

    const pct = Math.round(ratio * 100);
    let diffLines;
    if (added.length === 0 && removed.length === 0) {
      diffLines = ['(No DOM/ARIA changes detected after action; call browser_snapshot for full view)'];
    } else {
      diffLines = [
        ...removed.slice(0, 40),
        ...(removed.length > 40 ? [`... (${removed.length - 40} more removed lines)`] : []),
        ...added.slice(0, 80),
        ...(added.length > 80 ? [`... (${added.length - 80} more added/updated lines)`] : []),
      ];
    }

    const diffBlock = [
      `### Snapshot (Incremental Diff — ${pct}% of ${currLines.length} lines unchanged; call browser_snapshot for full view)`,
      '```diff',
      ...diffLines,
      '```',
    ].join('\n');

    return truncateUtf8Cleanly(
      prefix + diffBlock + (suffix ? '\n' + suffix : ''),
      maxBytes
    );
  }
}
