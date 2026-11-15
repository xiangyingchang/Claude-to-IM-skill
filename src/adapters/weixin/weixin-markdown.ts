/**
 * Markdown → WeChat plain text.
 *
 * WeChat's ilink text message has no markup renderer at all: it shows every
 * character literally. The bridge hands the adapter either raw Markdown (a
 * model reply, parseMode 'plain') or HTML (command replies built by
 * bridge-manager with <b>/<code>). Both arrive on the phone as garbage unless
 * they are converted here — a Markdown table, for instance, used to show up as
 * rows of `| a | b |` separated by `|---|`.
 *
 * The conversion keeps every piece of information (table headers stay next to
 * their values, link targets stay visible) and drops only the syntax WeChat
 * cannot honour.
 */

/** Placeholders use NUL so they cannot collide with reply text. */
const FENCE_SLOT = (index: number) => `\u0000F${index}\u0000`;
const CODE_SLOT = (index: number) => `\u0000C${index}\u0000`;
const FENCE_SLOT_RE = /\u0000F(\d+)\u0000/g;
const CODE_SLOT_RE = /\u0000C(\d+)\u0000/g;

function isTableDelimiterRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  // |---|:---:|---|, --- | ---, or the looser |-|-| some models emit
  return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(trimmed);
}

function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < row.length; i += 1) {
    const char = row[i];
    if (char === '\\' && row[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (char === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

/**
 * A Markdown table becomes one line per row, each cell prefixed by its column
 * header. `单子 | 方式 | tokens | 费用` → `单子：… ｜ 方式：… ｜ tokens：… ｜ 费用：…`
 *
 * The separator is a full-width bar so it cannot be confused with Markdown
 * table syntax if the text is ever copied elsewhere.
 */
export function renderTableAsLines(header: string[], rows: string[][]): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    const pairs: string[] = [];
    for (let i = 0; i < row.length; i += 1) {
      const value = row[i]?.trim();
      if (!value) continue;
      const label = header[i]?.trim();
      pairs.push(label ? `${label}：${value}` : value);
    }
    if (pairs.length > 0) lines.push(pairs.join(' ｜ '));
  }
  return lines;
}

/** Convert every contiguous table block; everything else passes through. (Unused since 2026-11-06: tables now pass through.) */
export function convertTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const next = lines[i + 1];

    const startsTable = line.includes('|') && next !== undefined && isTableDelimiterRow(next);
    if (!startsTable) {
      out.push(line);
      continue;
    }

    const header = splitTableRow(line);
    const rows: string[][] = [];
    let j = i + 2;
    for (; j < lines.length; j += 1) {
      const bodyLine = lines[j];
      if (!bodyLine.trim() || !bodyLine.includes('|')) break;
      rows.push(splitTableRow(bodyLine));
    }

    out.push(...renderTableAsLines(header, rows));
    i = j - 1;
  }

  return out.join('\n');
}

/** Protect fenced code blocks and inline code, and restore them at the end. */
function protectBlocks(text: string, stash: string[]): string {
  const withFences = text.replace(
    /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm,
    (_match, _fence: string, body: string) => {
      stash.push(body.replace(/\n+$/, ''));
      return FENCE_SLOT(stash.length - 1);
    },
  );

  return withFences.replace(/`([^`\n]+)`/g, (_match, body: string) => {
    stash.push(body);
    return CODE_SLOT(stash.length - 1);
  });
}

function restoreBlocks(text: string, stash: string[]): string {
  return text
    .replace(FENCE_SLOT_RE, (_m, idx: string) => stash[Number(idx)] ?? '')
    .replace(CODE_SLOT_RE, (_m, idx: string) => stash[Number(idx)] ?? '');
}

function stripInlineMarkup(text: string): string {
  return text
    // images → alt text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    // links → "text（url）" so the target stays reachable on a phone
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => `${label}（${url}）`)
    // autolinks <https://…>
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    // emphasis — word-boundary aware so file names keep their underscores
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '$1')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1$2')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/__(?=\S)([\s\S]*?\S)__/g, '$1')
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2');
}

function stripBlockSyntax(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let out = line;
      // ATX headings: "## 省下多少" → "省下多少"
      out = out.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\s+#+\s*$/, '');
      // blockquotes: "> quote" → "quote"
      out = out.replace(/^\s{0,3}>\s?/, '');
      // bullets: "- x" / "* x" / "+ x" → "• x" (indentation preserved)
      out = out.replace(/^(\s*)[-*+]\s+/, '$1• ');
      // horizontal rules carry no meaning in plain text
      out = out.replace(/^\s*([-*_])\1{2,}\s*$/, '');
      return out;
    })
    .join('\n');
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function unescapeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

/** Convert Markdown (a model reply) into the plain text WeChat actually shows. */
export function markdownToWechatText(markdown: string): string {
  const stash: string[] = [];
  let text = protectBlocks(markdown.replace(/\r\n/g, '\n'), stash);
  // Tables stay as Markdown: the WeChat client renders them (Musk 2026-11-06,
  // screenshot of a notify.py push). toWechatLineBreaks keeps their rows adjacent.
  text = stripBlockSyntax(text);
  text = stripInlineMarkup(text);
  text = unescapeHtmlEntities(text);
  text = restoreBlocks(text, stash);
  return text;
}

/** Convert the bridge's HTML command replies into plain text. */
export function htmlToWechatText(html: string): string {
  const withoutTags = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '');
  return unescapeHtmlEntities(withoutTags);
}

/**
 * WeChat renders a double newline as a line break but folds a single one into
 * a space (verified by sending each form and reading the result back). Normalise
 * to the form it honours, after collapsing runs so spacing stays predictable.
 */
const TABLE_JOIN = '\u0000T\u0000';

export function toWechatLineBreaks(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')      // trailing spaces would show as gaps
    .replace(/\n{2,}/g, '\n\n')      // collapse runs first, so \n\n\n doesn't grow
    // Markdown table rows must stay on adjacent lines or the table breaks apart
    .replace(/^([ \t]*\|.*)\n(?=[ \t]*\|)/gm, `$1${TABLE_JOIN}`)
    .replace(/(?<!\n)\n(?!\n)/g, '\n\n')  // every remaining single \n becomes \n\n
    .split(TABLE_JOIN).join('\n');
}
