/**
 * Snapshot Slimmer & Same-Page Incremental Differ for `my-chrome` v2.0:
 *
 * Combines lessons from Antigravity's built-in `webview_browser`, Claude in Chrome's
 * `read_page`, and OpenAI Codex's incremental AX diffing:
 * 1. Interactive filtering (`interactiveOnly`): keeps interactive controls + structural
 *    headings/landmarks/dialogs/groups.
 * 2. Repetitive sibling & `<option>` folding: collapses >55 same-indent same-role runs
 *    and >35 `<option>` runs so huge tables/calendars/dropdowns don't flood context.
 * 3. Hard 30 KB (`30,720` UTF-8 bytes) response ceiling on clean newline boundaries,
 *    guaranteeing responses NEVER hit Antigravity's `46,080`-byte spill-to-file cap
 *    (eliminating wasted `read_file` overflow turns).
 * 4. Same-page incremental diffing on action responses when >=70% of lines are unchanged.
 */

const DEFAULT_MAX_BYTES = 30 * 1024; // 30,720 B (well under AGY's 46,080 B truncation threshold)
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

function parseAriaLine(line) {
  const m = /^(\s*)-\s+([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(line);
  if (!m) return null;
  return {
    indent: m[1].length,
    role: m[2].toLowerCase(),
    rest: m[3] || '',
  };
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

    // Collect contiguous block of items starting at `info.indent` with the same `info.role`
    // (including each item's deeper-indented child lines)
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
      // Always preserve selected/checked/expanded items in the middle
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
    const hasRef = /\[ref=e\d+\]/.test(line);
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
  const budget = Math.max(1024, maxBytes - Buffer.byteLength(notice, 'utf8'));

  const lines = text.split('\n');
  const kept = [];
  let used = 0;
  for (const ln of lines) {
    const b = Buffer.byteLength(ln, 'utf8') + 1;
    if (used + b > budget) break;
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

export function slimSnapshotText(rawText, opts = {}) {
  if (typeof rawText !== 'string' || !rawText) return rawText;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const interactiveOnly = Boolean(opts.interactiveOnly);

  const { prefix, snapshotHeader, snapshotBody, suffix } = splitSections(rawText);
  if (!snapshotHeader) {
    return truncateUtf8Cleanly(rawText, maxBytes);
  }

  // Strip fenced ```yaml wrapper if present, process lines, re-wrap cleanly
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

  // Trim overly long single-line text values (> 260 chars) inside ARIA lines
  let processed = inner.map((ln) => {
    if (ln.length > 320) {
      const refTail = /(\s*\[ref=e\d+\].*)$/.exec(ln);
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

  const combined =
    prefix + rebuiltSnap + (suffix ? '\n' + suffix : '');
  return truncateUtf8Cleanly(combined, maxBytes);
}

export class SnapshotDiffTracker {
  constructor() {
    this._byUrl = new Map(); // url -> string[]
    this._lastUrl = '';
  }

  reset() {
    this._byUrl.clear();
    this._lastUrl = '';
  }

  /**
   * Process a tool result's text content:
   * - First runs `slimSnapshotText`.
   * - If `forceFull` is true (e.g. explicit `browser_snapshot`) or URL changed or
   *   snapshot body is small (< 2,200 bytes), stores baseline and returns full slimmed text.
   * - Otherwise, if >= 70% of snapshot lines match the previous baseline for this URL,
   *   emits a compact incremental diff.
   */
  processResultText(rawText, { forceFull = false, interactiveOnly = false, maxBytes = DEFAULT_MAX_BYTES } = {}) {
    const slimmed = slimSnapshotText(rawText, { interactiveOnly, maxBytes });
    const { prefix, snapshotHeader, snapshotBody, suffix } = splitSections(slimmed);
    if (!snapshotHeader || !snapshotBody.trim()) {
      return slimmed;
    }

    const url = extractPageUrl(prefix) || '__unknown__';
    const currLines = snapshotBody
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l && !l.trim().startsWith('```'));

    const prevLines = this._byUrl.get(url);
    const sameUrl = url === this._lastUrl && url !== '__unknown__';
    this._lastUrl = url;
    this._byUrl.set(url, currLines);

    // Keep at most 8 URLs cached per session
    if (this._byUrl.size > 8) {
      const oldest = this._byUrl.keys().next().value;
      this._byUrl.delete(oldest);
    }

    if (
      forceFull ||
      !sameUrl ||
      !prevLines ||
      prevLines.length < 25 ||
      Buffer.byteLength(snapshotBody, 'utf8') < 2200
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
