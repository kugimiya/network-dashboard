import { describe, expect, it } from 'vitest';
import { parseProxyPath } from './proxy.js';
import {
  rewriteCss,
  rewriteHtml,
  rewriteJs,
  rewriteLocation,
  rewriteSetCookie,
} from './rewriter.js';

const context = { slug: 'app', targetOrigin: 'http://127.0.0.1:3000' };

describe('proxy path parsing', () => {
  it('splits slug, path and query', () => {
    expect(parseProxyPath('/proxy/app/users/1?q=x')).toEqual({
      slug: 'app',
      rest: '/users/1',
      search: '?q=x',
    });
    expect(parseProxyPath('/proxy/app')).toEqual({ slug: 'app', rest: '', search: '' });
  });

  it('rejects malformed and unrelated paths', () => {
    expect(parseProxyPath('/api/services')).toBeNull();
    expect(parseProxyPath('/proxy/')).toBeNull();
  });
});

describe('rewriteHtml', () => {
  it('prefixes root-relative attributes and rewrites target-origin URLs', () => {
    const html = '<a href="/x">x</a><img src="http://127.0.0.1:3000/y.png">';
    const out = rewriteHtml(html, context);
    expect(out).toContain('href="/proxy/app/x"');
    expect(out).toContain('src="/proxy/app/y.png"');
  });

  it('leaves protocol-relative and external URLs alone', () => {
    const html = '<a href="//cdn.example.com/a">a</a><a href="https://other.example/b">b</a>';
    expect(rewriteHtml(html, context)).toBe(html);
  });

  it('rewrites srcset candidates and inline style URLs', () => {
    const html =
      '<img srcset="/a.png 1x, http://127.0.0.1:3000/b.png 2x">' +
      '<div style="background:url(/bg.png)"></div>';
    const out = rewriteHtml(html, context);
    expect(out).toContain('/proxy/app/a.png 1x');
    expect(out).toContain('/proxy/app/b.png 2x');
    expect(out).toContain('url(/proxy/app/bg.png)');
  });

  it('is idempotent for paths already under the prefix', () => {
    const html = '<a href="/proxy/app/page">x</a>';
    expect(rewriteHtml(html, context)).toBe(html);
  });
});

describe('rewriteCss and rewriteJs', () => {
  it('rewrites url() and @import', () => {
    const css = '@import "/theme.css"; body { background: url("/bg.png"); }';
    const out = rewriteCss(css, context);
    expect(out).toContain('"/proxy/app/theme.css"');
    expect(out).toContain('url("/proxy/app/bg.png")');
  });

  it('prefixes string literals that start with a single slash in JavaScript', () => {
    const js = 'const a = "/api/users"; const b = "//cdn/x"; const c = "/".split("/");';
    const out = rewriteJs(js, context);
    expect(out).toContain('"/proxy/app/api/users"');
    expect(out).toContain('"//cdn/x"');
    expect(out).toContain('"/".split("/")');
  });

  it('rewrites template literal paths without touching regex literals', () => {
    const js = [
      'const a = `/api/users`;',
      'const b = `http://127.0.0.1:3000/api`;',
      'const c = `${base}/api`;',
      'const d = `http://127.0.0.1:3000/api/${id}`;',
    ].join(' ');
    const out = rewriteJs(js, context);

    expect(out).toContain('`/proxy/app/api/users`');
    expect(out).toContain('`/proxy/app/api`');
    expect(out).toContain('`${base}/api`');
    expect(out).toContain('`/proxy/app/api/${id}`');
  });

  it('does not rewrite regex literals that contain backticks or quotes', () => {
    const js =
      's = s.replace(/`([^`\\n]+)`/g, (_, c) => { return "x"; });' +
      ' const r = /"/g; const b = "/api/users";';
    const out = rewriteJs(js, context);

    expect(out).toContain('s = s.replace(/`([^`\\n]+)`/g,');
    expect(out).toContain('const r = /"/g;');
    expect(out).toContain('const b = "/proxy/app/api/users";');
    expect(out).not.toContain('/proxy/app/g');
  });
});

describe('rewriteLocation', () => {
  it('maps absolute and root-relative redirects into the proxy namespace', () => {
    expect(rewriteLocation('http://127.0.0.1:3000/login', 'app', context.targetOrigin)).toBe(
      '/proxy/app/login',
    );
    expect(rewriteLocation('/login', 'app', context.targetOrigin)).toBe('/proxy/app/login');
    expect(rewriteLocation('http://127.0.0.1:3000', 'app', context.targetOrigin)).toBe('/proxy/app/');
  });

  it('leaves external redirects untouched', () => {
    expect(rewriteLocation('https://example.com/', 'app', context.targetOrigin)).toBe(
      'https://example.com/',
    );
  });
});

describe('rewriteSetCookie', () => {
  it('drops Domain and scopes Path under the proxy prefix', () => {
    expect(rewriteSetCookie('sid=1; Domain=example.com; Path=/app; HttpOnly', 'my-app')).toBe(
      'sid=1; Path=/proxy/my-app/app; HttpOnly',
    );
  });

  it('adds the prefix when no Path is present', () => {
    expect(rewriteSetCookie('sid=1; HttpOnly', 'my-app')).toBe('sid=1; HttpOnly; Path=/proxy/my-app/');
  });

  it('does not double-prefix an already scoped path', () => {
    expect(rewriteSetCookie('sid=1; Path=/proxy/my-app/x', 'my-app')).toBe(
      'sid=1; Path=/proxy/my-app/x',
    );
  });
});
