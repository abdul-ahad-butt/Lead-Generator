export interface HtmlTextNode {
  kind: 'text';
  text: string;
}

export interface HtmlElementNode {
  kind: 'element';
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
  parent: HtmlElementNode | null;
}

export type HtmlNode = HtmlTextNode | HtmlElementNode;

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);

const NON_VISUAL_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'head',
  'meta',
  'link',
  'svg',
]);

const BLOCK_BOUNDARY_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'td',
  'th',
  'tr',
  'ul',
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  bull: '•',
  middot: '·',
  aacute: 'á',
  eacute: 'é',
  iacute: 'í',
  oacute: 'ó',
  uacute: 'ú',
  ntilde: 'ñ',
  uuml: 'ü',
  Aacute: 'Á',
  Eacute: 'É',
  Iacute: 'Í',
  Oacute: 'Ó',
  Uacute: 'Ú',
  Ntilde: 'Ñ',
  Uuml: 'Ü',
  ccedil: 'ç',
  Ccedil: 'Ç',
  ordm: 'º',
  ordf: 'ª',
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : full;
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : full;
    }
    return NAMED_ENTITIES[entity] ?? full;
  });
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex =
    /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  let match: RegExpExecArray | null = attrRegex.exec(rawAttrs);
  while (match !== null) {
    const name = match[1].toLowerCase();
    const rawValue = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = decodeHtmlEntities(rawValue);
    match = attrRegex.exec(rawAttrs);
  }
  return attrs;
}

function shouldAutoCloseCurrent(currentTag: string, nextOpenTag: string): boolean {
  if (currentTag === 'p') {
    return (
      nextOpenTag === 'p' ||
      nextOpenTag === 'div' ||
      nextOpenTag === 'section' ||
      nextOpenTag === 'article' ||
      nextOpenTag === 'address' ||
      nextOpenTag === 'ul' ||
      nextOpenTag === 'ol' ||
      nextOpenTag === 'table' ||
      nextOpenTag === 'h1' ||
      nextOpenTag === 'h2' ||
      nextOpenTag === 'h3' ||
      nextOpenTag === 'h4' ||
      nextOpenTag === 'h5' ||
      nextOpenTag === 'h6'
    );
  }
  if (currentTag === 'li') return nextOpenTag === 'li';
  if (currentTag === 'dt' || currentTag === 'dd') {
    return nextOpenTag === 'dt' || nextOpenTag === 'dd';
  }
  if (currentTag === 'td' || currentTag === 'th') {
    return nextOpenTag === 'td' || nextOpenTag === 'th' || nextOpenTag === 'tr';
  }
  if (currentTag === 'tr') return nextOpenTag === 'tr';
  if (currentTag === 'option') return nextOpenTag === 'option' || nextOpenTag === 'optgroup';
  return false;
}

export function parseHtmlDocument(html: string): HtmlElementNode {
  const root: HtmlElementNode = {
    kind: 'element',
    tag: 'document',
    attrs: {},
    children: [],
    parent: null,
  };

  let current = root;
  let pos = 0;
  const len = html.length;

  while (pos < len) {
    const ltIndex = html.indexOf('<', pos);
    if (ltIndex === -1) {
      const trailing = html.slice(pos);
      if (trailing) {
        current.children.push({ kind: 'text', text: decodeHtmlEntities(trailing) });
      }
      break;
    }

    if (ltIndex > pos) {
      const textChunk = html.slice(pos, ltIndex);
      current.children.push({ kind: 'text', text: decodeHtmlEntities(textChunk) });
    }

    // Comment
    if (html.startsWith('<!--', ltIndex)) {
      const endComment = html.indexOf('-->', ltIndex + 4);
      pos = endComment === -1 ? len : endComment + 3;
      continue;
    }

    // Doctype / declarations
    if (html.startsWith('<!', ltIndex) || html.startsWith('<?', ltIndex)) {
      const endDecl = html.indexOf('>', ltIndex + 2);
      pos = endDecl === -1 ? len : endDecl + 1;
      continue;
    }

    // Closing tag
    if (html.startsWith('</', ltIndex)) {
      const closeMatch = /^<\/\s*([a-zA-Z][a-zA-Z0-9:-]*)\s*>/.exec(html.slice(ltIndex));
      if (!closeMatch) {
        current.children.push({ kind: 'text', text: '<' });
        pos = ltIndex + 1;
        continue;
      }

      const closingTag = closeMatch[1].toLowerCase();
      let cursor: HtmlElementNode | null = current;
      while (cursor && cursor !== root && cursor.tag !== closingTag) {
        cursor = cursor.parent;
      }
      if (cursor && cursor !== root && cursor.parent) {
        current = cursor.parent;
      }
      pos = ltIndex + closeMatch[0].length;
      continue;
    }

    // Opening tag
    const openMatch = /^<\s*([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^<>]*?)?)\s*(\/?)>/.exec(
      html.slice(ltIndex)
    );
    if (!openMatch) {
      current.children.push({ kind: 'text', text: '<' });
      pos = ltIndex + 1;
      continue;
    }

    const tag = openMatch[1].toLowerCase();
    const rawAttrs = openMatch[2] ?? '';
    const selfClosing = openMatch[3] === '/' || VOID_TAGS.has(tag);
    pos = ltIndex + openMatch[0].length;

    while (current !== root && shouldAutoCloseCurrent(current.tag, tag) && current.parent) {
      current = current.parent;
    }

    const element: HtmlElementNode = {
      kind: 'element',
      tag,
      attrs: rawAttrs ? parseAttributes(rawAttrs) : {},
      children: [],
      parent: current,
    };
    current.children.push(element);

    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const endRegex = new RegExp(`</\\s*${tag}\\s*>`, 'i');
      const remaining = html.slice(pos);
      const endMatch = endRegex.exec(remaining);
      if (endMatch) {
        const rawBody = remaining.slice(0, endMatch.index);
        if (rawBody) {
          element.children.push({ kind: 'text', text: rawBody });
        }
        pos += endMatch.index + endMatch[0].length;
      } else {
        if (remaining) {
          element.children.push({ kind: 'text', text: remaining });
        }
        pos = len;
      }
      continue;
    }

    if (!selfClosing) {
      current = element;
    }
  }

  return root;
}

export function isElementVisible(node: HtmlElementNode): boolean {
  if (NON_VISUAL_TAGS.has(node.tag)) return false;
  if ('hidden' in node.attrs) return false;
  if (node.attrs['aria-hidden']?.trim().toLowerCase() === 'true') return false;
  if (node.tag === 'input' && node.attrs['type']?.trim().toLowerCase() === 'hidden') {
    return false;
  }

  const style = node.attrs['style'] ?? '';
  if (
    /(?:^|;)\s*display\s*:\s*none\b/i.test(style) ||
    /(?:^|;)\s*visibility\s*:\s*hidden\b/i.test(style)
  ) {
    return false;
  }

  return true;
}

export function findElements(
  root: HtmlElementNode,
  predicate: (el: HtmlElementNode) => boolean,
  options: { visibleOnly?: boolean; stopAtMatch?: boolean } = {}
): HtmlElementNode[] {
  const { visibleOnly = false, stopAtMatch = false } = options;
  const results: HtmlElementNode[] = [];

  const visit = (node: HtmlElementNode) => {
    for (const child of node.children) {
      if (child.kind !== 'element') continue;
      if (visibleOnly && !isElementVisible(child)) continue;

      const matched = predicate(child);
      if (matched) {
        results.push(child);
        if (stopAtMatch) continue;
      }
      visit(child);
    }
  };

  visit(root);
  return results;
}

export function getRawText(node: HtmlElementNode): string {
  const parts: string[] = [];
  const walk = (n: HtmlNode) => {
    if (n.kind === 'text') {
      parts.push(n.text);
      return;
    }
    for (const child of n.children) {
      walk(child);
    }
  };
  walk(node);
  return parts.join('');
}

export function getVisibleLines(node: HtmlElementNode): string[] {
  const tokens: string[] = [];

  const walk = (n: HtmlNode) => {
    if (n.kind === 'text') {
      tokens.push(n.text);
      return;
    }

    if (!isElementVisible(n)) return;

    if (n.tag === 'br' || n.tag === 'hr') {
      tokens.push('\n');
      return;
    }

    const isBlock = BLOCK_BOUNDARY_TAGS.has(n.tag);
    if (isBlock) tokens.push('\n');
    for (const child of n.children) {
      walk(child);
    }
    if (isBlock) tokens.push('\n');
  };

  walk(node);

  return tokens
    .join('')
    .split(/\r?\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

export function getVisibleText(node: HtmlElementNode, separator: string = ' '): string {
  return getVisibleLines(node).join(separator).replace(/\s+/g, ' ').trim();
}

export function hasClassToken(el: HtmlElementNode, pattern: RegExp): boolean {
  const cls = el.attrs['class'] ?? '';
  return pattern.test(cls);
}
