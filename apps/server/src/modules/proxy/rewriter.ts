import { parse } from 'acorn';

export interface RewriteContext {
  slug: string;
  targetOrigin: string;
}

export function proxyPrefix(slug: string): string {
  return `/proxy/${slug}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceOrigin(text: string, ctx: RewriteContext): string {
  const pattern = new RegExp(`${escapeRegExp(ctx.targetOrigin)}(?![0-9])`, 'g');
  return text.replace(pattern, proxyPrefix(ctx.slug));
}

const ATTRIBUTE_PATTERN =
  /(\b(?:href|src|action|poster|data-src|formaction|manifest)\s*=\s*)(["'])(\/(?!\/)[^"']*)\2/gi;
const CSS_URL_PATTERN = /url\(\s*(['"]?)(\/(?!\/)[^'")]+)\1\s*\)/gi;
const CSS_IMPORT_PATTERN = /(@import\s+(?:url\(\s*)?)(['"])(\/(?!\/)[^'"]+)\2/gi;
const SIMPLE_JS_PATH = /^\/(?!\/)[A-Za-z0-9._~!$&()*+,;=:@%/-]+$/;

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

function walkAst(node: AstNode | null | undefined, visit: (node: AstNode) => void): void {
  if (!node || typeof node !== 'object' || typeof node.type !== 'string') {
    return;
  }
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'start' || key === 'end' || key === 'type') {
      continue;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        walkAst(child as AstNode, visit);
      }
    } else if (value && typeof value === 'object') {
      walkAst(value as AstNode, visit);
    }
  }
}

function nextJsPath(value: string, ctx: RewriteContext): string | null {
  const prefix = proxyPrefix(ctx.slug);
  if (value.startsWith(ctx.targetOrigin)) {
    return `${prefix}${value.slice(ctx.targetOrigin.length)}`;
  }
  if (SIMPLE_JS_PATH.test(value) && !value.startsWith(`${prefix}/`) && value !== prefix) {
    return `${prefix}${value}`;
  }
  return null;
}

/**
 * Rewrites string literals and simple template literals using a real JS parser. This leaves
 * regex literals, comments and arbitrary code untouched (the previous regex matcher corrupted
 * `/`([^`]+)`/g` into `/proxy/<slug>/g`).
 */
function rewriteJsAst(js: string, ctx: RewriteContext): string | null {
  const parseOptions = {
    ecmaVersion: 'latest' as const,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
  };

  let ast: AstNode;
  try {
    ast = parse(js, { ...parseOptions, sourceType: 'module' }) as unknown as AstNode;
  } catch {
    try {
      ast = parse(js, { ...parseOptions, sourceType: 'script' }) as unknown as AstNode;
    } catch {
      return null;
    }
  }

  const edits: Array<{ start: number; end: number; text: string }> = [];

  walkAst(ast, (node) => {
    if (node.type === 'Literal' && typeof node.value === 'string') {
      const value = node.value;
      const next = nextJsPath(value, ctx);
      if (next === null) {
        return;
      }
      const raw = js.slice(node.start, node.end);
      const quote = raw[0];
      // Only touch escape-free literals so re-emitting the value cannot change semantics.
      if ((quote === '"' || quote === "'") && raw === `${quote}${value}${quote}`) {
        edits.push({ start: node.start, end: node.end, text: `${quote}${next}${quote}` });
      }
      return;
    }

    if (node.type === 'TemplateLiteral') {
      const quasis = node.quasis as AstNode[];
      const prefix = proxyPrefix(ctx.slug);

      quasis.forEach((quasi, index) => {
        const cooked = (quasi.value as { cooked?: string } | undefined)?.cooked;
        const raw = js.slice(quasi.start, quasi.end);
        if (typeof cooked !== 'string' || raw !== cooked) {
          return;
        }

        let next = cooked;
        if (cooked.includes(ctx.targetOrigin)) {
          next = cooked.split(ctx.targetOrigin).join(prefix);
        }
        // Only the leading quasi can be a root-relative URL path.
        if (index === 0 && next === cooked) {
          next = nextJsPath(cooked, ctx) ?? cooked;
        }

        if (next !== cooked) {
          edits.push({ start: quasi.start, end: quasi.end, text: next });
        }
      });
    }
  });

  let out = js;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

function prefixPath(value: string, slug: string): string {
  const prefix = proxyPrefix(slug);
  return value.startsWith(`${prefix}/`) || value === prefix ? value : `${prefix}${value}`;
}

function rewriteSrcset(value: string, ctx: RewriteContext): string {
  return value
    .split(',')
    .map((candidate) => {
      const trimmed = candidate.trim();
      if (!trimmed) {
        return trimmed;
      }
      const [url, ...descriptor] = trimmed.split(/\s+/);
      if (!url) {
        return trimmed;
      }
      let rewritten = url;
      if (url.startsWith('/') && !url.startsWith('//')) {
        rewritten = prefixPath(url, ctx.slug);
      } else if (url.startsWith(ctx.targetOrigin)) {
        rewritten = proxyPrefix(ctx.slug) + url.slice(ctx.targetOrigin.length);
      }
      return [rewritten, ...descriptor].join(' ');
    })
    .join(', ');
}

export function rewriteHtml(html: string, ctx: RewriteContext): string {
  let out = html.replace(ATTRIBUTE_PATTERN, (_match, attribute: string, quote: string, value: string) => {
    return `${attribute}${quote}${prefixPath(value, ctx.slug)}${quote}`;
  });

  out = out.replace(
    /(\bsrcset\s*=\s*)(["'])([^"']*)\2/gi,
    (_match, attribute: string, quote: string, value: string) => {
      return `${attribute}${quote}${rewriteSrcset(value, ctx)}${quote}`;
    },
  );

  out = out.replace(
    /(\bstyle\s*=\s*)(["'])([^"']*)\2/gi,
    (_match, attribute: string, quote: string, value: string) => {
      const rewritten = value.replace(
        CSS_URL_PATTERN,
        (_urlMatch, urlQuote: string, url: string) =>
          `url(${urlQuote}${prefixPath(url, ctx.slug)}${urlQuote})`,
      );
      return `${attribute}${quote}${rewritten}${quote}`;
    },
  );

  return replaceOrigin(out, ctx);
}

export function rewriteCss(css: string, ctx: RewriteContext): string {
  let out = css.replace(
    CSS_URL_PATTERN,
    (_match, quote: string, value: string) => `url(${quote}${prefixPath(value, ctx.slug)}${quote})`,
  );

  out = out.replace(
    CSS_IMPORT_PATTERN,
    (_match, head: string, quote: string, value: string) =>
      `${head}${quote}${prefixPath(value, ctx.slug)}${quote}`,
  );

  return replaceOrigin(out, ctx);
}

export function rewriteJs(js: string, ctx: RewriteContext): string {
  const rewritten = rewriteJsAst(js, ctx);
  // Unparseable file: do not attempt path rewriting (it could corrupt regex literals).
  return rewritten === null ? replaceOrigin(js, ctx) : rewritten;
}

export function rewriteLocation(value: string, slug: string, targetOrigin: string): string {
  const prefix = proxyPrefix(slug);

  if (value === targetOrigin) {
    return `${prefix}/`;
  }
  if (value.startsWith(`${targetOrigin}/`)) {
    return `${prefix}${value.slice(targetOrigin.length)}`;
  }
  if (value.startsWith('/') && !value.startsWith('//')) {
    return prefixPath(value, slug);
  }
  if (value.startsWith('//')) {
    try {
      const url = new URL(`http:${value}`);
      if (url.origin === targetOrigin) {
        return `${prefix}${url.pathname}${url.search}${url.hash}`;
      }
    } catch {
      // not a valid URL, leave untouched
    }
  }
  return value;
}

/** Removes Domain and scopes Path under the proxy prefix so sessions do not leak. */
export function rewriteSetCookie(cookie: string, slug: string): string {
  const prefix = proxyPrefix(slug);
  let out = cookie.replace(/;\s*domain=[^;]*/gi, '');

  if (/;\s*path=/i.test(out)) {
    out = out.replace(/;\s*path=([^;]*)/i, (_match, rawPath: string) => {
      const original = rawPath.trim();
      const normalized = original.startsWith('/') ? original : `/${original}`;
      if (normalized.startsWith(prefix)) {
        return `; Path=${normalized}`;
      }
      return `; Path=${prefix}${normalized}`;
    });
  } else {
    out += `; Path=${prefix}/`;
  }

  return out;
}
