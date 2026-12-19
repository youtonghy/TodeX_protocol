/**
 * List items carry `depth` (0 when absent) for items indented under another
 * item, and `checked` for GFM task items (`- [ ]` / `- [x]`). Headings deeper
 * than `###` carry their real `level` (4–6) on an `h3` block, so a renderer
 * that knows only three sizes still shows them as headings.
 */
export type MarkdownBlock =
  | { type: 'h1' | 'h2' | 'paragraph' | 'quote'; text: string }
  | { type: 'h3'; text: string; level?: 4 | 5 | 6 }
  | { type: 'bullet'; text: string; depth?: number; checked?: boolean }
  | { type: 'ordered'; text: string; ordinal: string; depth?: number; checked?: boolean }
  | { type: 'codeblock'; code: string; language?: string }
  | { type: 'table'; header: string[]; rows: string[][] }
  | { type: 'rule' };

/** `strike`: GFM `~~text~~`. `image`: `![alt](src)`, `text` the alt (may be empty), `href` the source. */
export type MarkdownInline = { type: 'text' | 'bold' | 'italic' | 'code' | 'link' | 'strike' | 'image'; text: string; href?: string };

/** Incomplete streaming markup remains visible until its closing delimiter arrives. */
export function parseMarkdownInline(text: string): MarkdownInline[] {
  const result: MarkdownInline[] = [];
  const pattern = /(`+)([^`]*?)\1|!\[([^\]]*)\]\((<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\)|\[([^\]]+)\]\((<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\)|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*|_([^_\n]+)_|https?:\/\/[^\s<>]+/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index!;
    if (start > cursor) result.push({ type: 'text', text: text.slice(cursor, start) });
    if (match[1]) result.push({ type: 'code', text: match[2] });
    else if (match[4]) result.push({ type: 'image', text: match[3], href: match[4].replace(/^<|>$/g, '') });
    else if (match[5]) result.push({ type: 'link', text: match[5], href: match[6].replace(/^<|>$/g, '') });
    else if (match[7] || match[8]) result.push({ type: 'bold', text: match[7] || match[8] });
    else if (match[9]) result.push({ type: 'strike', text: match[9] });
    else if (match[10] || match[11]) result.push({ type: 'italic', text: match[10] || match[11] });
    else {
      const href = match[0].replace(/[.,;!?，。；！]+$/, '');
      result.push({ type: 'link', text: href, href });
      if (href.length < match[0].length) result.push({ type: 'text', text: match[0].slice(href.length) });
    }
    cursor = start + match[0].length;
  }
  if (cursor < text.length) result.push({ type: 'text', text: text.slice(cursor) });
  return result;
}

/** Split table cells without treating escaped/code-span pipes as delimiters. */
function tableCells(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let codeTicks = 0;
  const input = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === '\\' && input[index + 1] === '|') { cell += '|'; index++; continue; }
    if (char === '`') {
      let count = 1;
      while (input[index + count] === '`') count++;
      if (codeTicks === count) codeTicks = 0;
      else if (!codeTicks) codeTicks = count;
      cell += '`'.repeat(count); index += count - 1; continue;
    }
    if (char === '|' && !codeTicks) { cells.push(cell.trim()); cell = ''; }
    else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

export function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => { if (paragraph.length) blocks.push({ type: 'paragraph', text: paragraph.join('\n') }); paragraph = []; };
  // Indents of the open list items, outermost first: a deeper indent nests
  // under the item above it, a shallower one closes the items it is left of.
  let listIndents: number[] = [];
  const listDepth = (line: string): number => {
    const indent = (line.match(/^[ \t]*/)?.[0] ?? '').replace(/\t/g, '    ').length;
    while (listIndents.length && indent < listIndents[listIndents.length - 1]) listIndents.pop();
    if (!listIndents.length || indent > listIndents[listIndents.length - 1]) listIndents.push(indent);
    return listIndents.length - 1;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const fence = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      flush();
      const code: string[] = [];
      const closing = new RegExp(`^${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (++i < lines.length && !closing.test(lines[i].trim())) code.push(lines[i]);
      blocks.push({ type: 'codeblock', code: code.join('\n'), language: fence[2].trim() });
      continue;
    }
    if (!trimmed) { flush(); continue; }
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|')) {
      const header = tableCells(line);
      const separator = tableCells(lines[i + 1]);
      if (header.length > 1 && separator.length === header.length && separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
        flush(); i++;
        const rows: string[][] = [];
        while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes('|')) {
          const cells = tableCells(lines[++i]);
          rows.push(header.map((_, column) => cells[column] || ''));
        }
        blocks.push({ type: 'table', header, rows }); continue;
      }
    }
    const heading = trimmed.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?$/);
    const bullet = trimmed.match(/^[-*•+]\s+(.*)$/);
    const ordered = trimmed.match(/^(\d+)[.)]\s+(.*)$/);
    const isRule = /^(?:---+|___+|\*\*\*+)\s*$/.test(trimmed);
    // A line flush left that is not an item ends the list; indented text under an item keeps it.
    if (isRule || (!bullet && !ordered && !/^[ \t]/.test(line))) listIndents = [];
    if (heading) {
      flush();
      const level = heading[1].length;
      blocks.push(level <= 3 ? { type: `h${level}` as 'h1' | 'h2' | 'h3', text: heading[2] } : { type: 'h3', text: heading[2], level: level as 4 | 5 | 6 });
    }
    else if (isRule) { flush(); blocks.push({ type: 'rule' }); }
    else if (bullet || ordered) {
      flush();
      const depth = listDepth(line);
      const task = (bullet ? bullet[1] : ordered ? ordered[2] : '').match(/^\[([ xX])\]\s+(.*)$/);
      const extra = { ...(depth ? { depth } : {}), ...(task ? { checked: task[1] !== ' ' } : {}) };
      if (bullet) blocks.push({ type: 'bullet', text: task ? task[2] : bullet[1], ...extra });
      else if (ordered) blocks.push({ type: 'ordered', ordinal: ordered[1], text: task ? task[2] : ordered[2], ...extra });
    }
    else if (trimmed.startsWith('>')) { flush(); blocks.push({ type: 'quote', text: trimmed.replace(/^>\s?/, '') }); }
    else paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

/**
 * Snapshot of a streaming Markdown parse up to the last safe blank-line
 * boundary (outside code fences and with `listIndents` empty), where parser
 * state is identical to a fresh parse. Reusing it turns O(N^2) per-delta
 * re-parsing of growing replies into O(tail).
 */
export type IncrementalMarkdownState = {
  /** Normalized (`\n`-only) source string up to the safe split offset. */
  prefix: string;
  /** Exact blocks emitted for `prefix`. */
  prefixBlocks: MarkdownBlock[];
  /** Full normalized source string from the previous parse. */
  raw: string;
  /** Full parsed blocks for `raw`. */
  blocks: MarkdownBlock[];
};

function parseWithSafePrefix(normalized: string): { blocks: MarkdownBlock[]; prefix: string; prefixBlocks: MarkdownBlock[] } {
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => { if (paragraph.length) blocks.push({ type: 'paragraph', text: paragraph.join('\n') }); paragraph = []; };
  let listIndents: number[] = [];
  const listDepth = (line: string): number => {
    const indent = (line.match(/^[ \t]*/)?.[0] ?? '').replace(/\t/g, '    ').length;
    while (listIndents.length && indent < listIndents[listIndents.length - 1]) listIndents.pop();
    if (!listIndents.length || indent > listIndents[listIndents.length - 1]) listIndents.push(indent);
    return listIndents.length - 1;
  };
  let safeEnd = 0;
  let safeBlockCount = 0;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineEnd = offset + line.length + (i + 1 < lines.length ? 1 : 0);
    const trimmed = line.trim();
    const fence = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      flush();
      const code: string[] = [];
      const closing = new RegExp(`^${fence[1][0]}{${fence[1].length},}\\s*$`);
      let endOffset = lineEnd;
      while (++i < lines.length) {
        const nextLine = lines[i];
        endOffset += nextLine.length + (i + 1 < lines.length ? 1 : 0);
        if (closing.test(nextLine.trim())) break;
        code.push(nextLine);
      }
      blocks.push({ type: 'codeblock', code: code.join('\n'), language: fence[2].trim() });
      offset = endOffset;
      continue;
    }
    if (!trimmed) {
      flush();
      if (listIndents.length === 0) {
        safeEnd = lineEnd;
        safeBlockCount = blocks.length;
      }
      offset = lineEnd;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|')) {
      const header = tableCells(line);
      const separator = tableCells(lines[i + 1]);
      if (header.length > 1 && separator.length === header.length && separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
        flush();
        i++;
        let endOffset = lineEnd + lines[i].length + (i + 1 < lines.length ? 1 : 0);
        const rows: string[][] = [];
        while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes('|')) {
          const nextLine = lines[++i];
          endOffset += nextLine.length + (i + 1 < lines.length ? 1 : 0);
          const cells = tableCells(nextLine);
          rows.push(header.map((_, column) => cells[column] || ''));
        }
        blocks.push({ type: 'table', header, rows });
        offset = endOffset;
        continue;
      }
    }
    const heading = trimmed.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?$/);
    const bullet = trimmed.match(/^[-*•+]\s+(.*)$/);
    const ordered = trimmed.match(/^(\d+)[.)]\s+(.*)$/);
    const isRule = /^(?:---+|___+|\*\*\*+)\s*$/.test(trimmed);
    if (isRule || (!bullet && !ordered && !/^[ \t]/.test(line))) listIndents = [];
    if (heading) {
      flush();
      const level = heading[1].length;
      blocks.push(level <= 3 ? { type: `h${level}` as 'h1' | 'h2' | 'h3', text: heading[2] } : { type: 'h3', text: heading[2], level: level as 4 | 5 | 6 });
    }
    else if (isRule) { flush(); blocks.push({ type: 'rule' }); }
    else if (bullet || ordered) {
      flush();
      const depth = listDepth(line);
      const task = (bullet ? bullet[1] : ordered ? ordered[2] : '').match(/^\[([ xX])\]\s+(.*)$/);
      const extra = { ...(depth ? { depth } : {}), ...(task ? { checked: task[1] !== ' ' } : {}) };
      if (bullet) blocks.push({ type: 'bullet', text: task ? task[2] : bullet[1], ...extra });
      else if (ordered) blocks.push({ type: 'ordered', ordinal: ordered[1], text: task ? task[2] : ordered[2], ...extra });
    }
    else if (trimmed.startsWith('>')) { flush(); blocks.push({ type: 'quote', text: trimmed.replace(/^>\s?/, '') }); }
    else paragraph.push(line.trim());
    offset = lineEnd;
  }
  flush();
  return {
    blocks,
    prefix: safeEnd > 0 ? normalized.slice(0, safeEnd) : '',
    prefixBlocks: safeBlockCount > 0 ? blocks.slice(0, safeBlockCount) : [],
  };
}

/**
 * Parses `raw` into Markdown blocks, reusing the stable prefix from `previous`
 * when `raw` extends it monotonically. Produces output identical to
 * `parseMarkdownBlocks(raw)`.
 */
export function parseMarkdownBlocksIncremental(
  raw: string,
  previous?: IncrementalMarkdownState,
): IncrementalMarkdownState {
  const normalized = raw.replace(/\r\n?/g, '\n');
  if (previous && normalized === previous.raw) return previous;
  if (previous && previous.prefix.length > 0 && normalized.startsWith(previous.prefix)) {
    const tail = normalized.slice(previous.prefix.length);
    const parsedTail = parseWithSafePrefix(tail);
    const blocks = [...previous.prefixBlocks, ...parsedTail.blocks];
    return {
      prefix: parsedTail.prefix ? previous.prefix + parsedTail.prefix : previous.prefix,
      prefixBlocks: parsedTail.prefixBlocks.length ? [...previous.prefixBlocks, ...parsedTail.prefixBlocks] : previous.prefixBlocks,
      raw: normalized,
      blocks,
    };
  }
  const parsed = parseWithSafePrefix(normalized);
  return {
    prefix: parsed.prefix,
    prefixBlocks: parsed.prefixBlocks,
    raw: normalized,
    blocks: parsed.blocks,
  };
}
