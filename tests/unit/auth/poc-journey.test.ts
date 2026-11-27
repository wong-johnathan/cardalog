import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

// Inspect actual journey calls, including implicit GET/POST, rather than invoking
// handlers directly (which would bypass Next's method dispatch).
it('every actual journey api invocation uses a method exported by its Next route', () => {
  const source = ts.createSourceFile('journey.mjs', read('scripts/poc/journey.mjs'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const calls: { path: string; method: string }[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'api') {
      const [path, body, verb] = node.arguments;
      if (!path) throw new Error('Journey API call without path');
      let route: string;
      if (ts.isStringLiteral(path)) route = path.text;
      else if (ts.isTemplateExpression(path)) {
        expect(path.templateSpans).toHaveLength(1);
        const span = path.templateSpans[0];
        if (!span) throw new Error('Journey API template without parameter');
        expect(span.expression.getText(source)).toBe('listing.listing_id');
        route = path.head.text + '[id]' + span.literal.text;
      } else throw new Error('Unreviewed journey API path');
      const method = verb ? (ts.isStringLiteral(verb) ? verb.text : 'UNREVIEWED') : body ? 'POST' : 'GET';
      const routeSource = ts.createSourceFile('route.ts', read(`app${route}/route.ts`), ts.ScriptTarget.Latest, true);
      const exports = routeSource.statements.flatMap(statement => {
        if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return [];
        if (ts.isFunctionDeclaration(statement)) return statement.name ? [statement.name.text] : [];
        if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.map(d => d.name.getText(routeSource));
        return [];
      });
      expect(exports, `${method} ${route}`).toContain(method);
      calls.push({ path: route, method });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(calls).toHaveLength(15); // Fail closed if traversal silently stops finding calls.
  expect(calls).toContainEqual({ path: '/api/collection/keep', method: 'PUT' });
  // The inferred methods must follow the real helper default, not a test-only convention.
  expect(read('scripts/poc/journey.mjs')).toContain("method=body===undefined?'GET':'POST'");
});

it('browser auth form submissions and direct Google probes match exported route verbs', () => {
  const form = read('src/components/shell/AuthForm.tsx');
  expect(form).toContain("fetch(`/api/auth/password/${config.endpoint}`,{method:'POST'");
  for (const endpoint of ['register', 'login', 'verify', 'reset-request', 'reset-confirm']) {
    expect(form).toContain(`endpoint:'${endpoint}'`);
    expect(read(`app/api/auth/password/${endpoint}/route.ts`)).toMatch(/export async function POST\(/);
  }
  for (const endpoint of ['start', 'callback']) {
    expect(read(`app/api/auth/google/${endpoint}/route.ts`)).toMatch(/export async function GET\(/);
  }
});

it('journey feeds raw response text to the tested safe parser, not response.json()', () => {
  const source = read('scripts/poc/journey.mjs');
  expect(source).toContain('text:await response.text()');
  expect(source).toContain('apiData(path,method,result)');
  expect(source).not.toContain('body:await response.json()');
});

it.each(['', '<html>private signed-url?token=secret</html>', '{"private":', 'null', '[]'])('empty/non-JSON/malformed success responses fail safely (%#)', async text => {
  const { apiData } = await import('../../../scripts/poc/api-response.mjs');
  expect(() => apiData('/api/collection/keep', 'PUT', { status: 200, text })).toThrow('PUT /api/collection/keep: HTTP 200');
});
it.each([401, 403, 405, 429, 500])('HTTP failure remains a failure with safe method/path/status (%s)', async status => {
  const { apiData } = await import('../../../scripts/poc/api-response.mjs');
  for (const text of ['', '<private>', JSON.stringify({ ok: true, data: 'private' }), JSON.stringify({ ok: false, error: { code: 'private-token-cookie-url' } })]) {
    expect(() => apiData('/api/collection/keep', 'POST', { status, text })).toThrow(`POST /api/collection/keep: HTTP ${status}`);
  }
});
it('normal JSON still requires ok=true and preserves returned data; errors never echo untrusted metadata', async () => {
  const { apiData } = await import('../../../scripts/poc/api-response.mjs');
  expect(apiData('/api/auth/session', 'GET', { status: 200, text: '{"ok":true,"data":{"authenticated":true}}' })).toEqual({ authenticated: true });
  for (const text of ['{"ok":false,"error":{"code":"secret"}}', '{"ok":"true"}', '{}']) {
    expect(() => apiData('/api/auth/session', 'GET', { status: 200, text })).toThrow('GET /api/auth/session: HTTP 200');
  }
  try {
    apiData('/api/listings/private-id/photos?token=secret', 'secret-method', { status: 403, text: 'secret-body' });
    throw new Error('Expected failure');
  } catch (error) {
    expect((error as Error).message).toBe('UNKNOWN /api/unknown: HTTP 403');
  }
  expect(() => apiData('/api/listings/01234567-0123-0123-0123-0123456789ab/photos', 'PATCH', { status: 403, text: 'secret' })).toThrow('PATCH /api/listings/[id]/photos: HTTP 403');
});
