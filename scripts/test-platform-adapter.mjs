import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parse } from 'svelte/compiler';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const adapter = 'src/client/lib/platform-adapter.ts';
const forbidden = /^(?:fetch|XMLHttpRequest|EventSource|sendBeacon|credentials|authorization|bearer\b.*|cookie|x-subject-activations|__TAURI(?:_INTERNALS)?__|capacitor|isNativePlatform|secure_token_(?:get|set|delete)|userAgent(?:Data)?|apiUrl|apiBase|wsUrl|authHeaders|fetchWithAuth|VITE_APP_HOST|\$ws)$/i;
const legacyModule = /(?:^|\/)(?:platform|device-token|request-json)(?:\.ts)?$/;

function violations(file, source) {
  const hits = new Map();
  function inspect(value, offset, socketType = false, literal = false) {
    if (!value || (value !== 'navigator.platform' && !forbidden.test(value) && !(value === 'WebSocket' && !socketType) &&
        !(literal && (value === 'hono/client' || legacyModule.test(value))))) return;
    const line = source.slice(0, offset).split('\n').length;
    hits.set(line + ':' + value, file + ':' + line + ' · ' + value);
  }
  function checkScript(code, offset = 0) {
    const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true,
      /\.[cm]?jsx?$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TSX);
    function visit(node) {
      if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
        const parent = node.parent;
        const socketType = ts.isTypeReferenceNode(parent) ||
          (ts.isPropertyAccessExpression(parent) && /^(OPEN|CLOSED|CONNECTING|CLOSING)$/.test(parent.name.text));
        inspect(node.text, offset + node.getStart(ast), socketType, !ts.isIdentifier(node));
      }
      const member = ts.isPropertyAccessExpression(node) ? node.name :
        ts.isElementAccessExpression(node) ? node.argumentExpression : undefined;
      if (member?.text === 'platform' && /\bnavigator$/.test(node.expression.getText(ast))) {
        inspect('navigator.platform', offset + member.getStart(ast));
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  if (file.endsWith('.svelte')) {
    const ast = parse(source, { modern: true, filename: file });
    for (const script of [ast.instance, ast.module]) {
      if (script) checkScript(source.slice(script.content.start, script.content.end), script.content.start);
    }
    // Svelte 模板里的事件、{@const} 和条件表达式也可直接调用浏览器传输。
    function visitMarkup(node, parent) {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'Identifier') {
        const socketConstant = parent?.type === 'MemberExpression' && parent.object === node &&
          /^(OPEN|CLOSED|CONNECTING|CLOSING)$/.test(parent.property.name ?? parent.property.value);
        inspect(node.name, node.start, socketConstant);
      }
      if (node.type === 'Literal' && typeof node.value === 'string') inspect(node.value, node.start, false, true);
      if (node.type === 'TemplateElement') inspect(node.value.cooked?.trimEnd(), node.start);
      if (node.type === 'MemberExpression' &&
          (node.object.name ?? node.object.property?.name ?? node.object.property?.value) === 'navigator' &&
          (node.property.name ?? node.property.value) === 'platform') inspect('navigator.platform', node.property.start);
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(child => visitMarkup(child, node));
        else visitMarkup(value, node);
      }
    }
    visitMarkup(ast.fragment);
  } else {
    checkScript(source);
  }
  return [...hits.values()];
}

function* sources(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = dir + '/' + entry.name;
    if (entry.isDirectory()) yield* sources(path);
    else if (/\.(?:[cm]?[jt]sx?|svelte)$/.test(path)) yield path;
  }
}

test('客户端和共享代码只能通过 PlatformAdapter 发请求和访问凭证', () => {
  const hits = [];
  for (const dir of ['src/client', 'src/shared']) {
    for (const path of sources(root + dir)) {
      const file = relative(root, path).replaceAll('\\', '/');
      // 只给 Worker 类型检查补签名，浏览器构建不会执行该声明。
      if (file === adapter || file === 'src/client/types/worker-ambient.d.ts') continue;
      hits.push(...violations(file, readFileSync(path, 'utf8')));
    }
  }
  assert.deepEqual(hits, [], '请通过 platform-adapter.ts 访问传输与凭证\n' + hits.join('\n'));
});

test('守卫覆盖别名、属性访问、凭证字符串、Svelte 模板，并允许注释和 WS 状态', () => {
  const cases = [
    'fetch("/api/x")', 'const send = globalThis["fetch"]; send("/api/x")',
    'const { fetch: send } = window', 'new WebSocket(url)', 'new window["WebSocket"](url)',
    'new XMLHttpRequest()', 'new EventSource(url)', 'navigator.sendBeacon(url, data)',
    'new Headers({ Authorization: "anything" })', 'const tag = \x60Bearer \x24{token}\x60',
    'const opts = { "credentials": "include" }', 'window["__TAURI_INTERNALS__"]',
    'window.Capacitor.isNativePlatform()', 'navigator.platform', 'navigator["userAgent"]',
    'window.navigator["platform"]',
    'apiUrl("/api/x")', 'apiBase()', 'wsUrl(path)', 'import { hc as rpc } from "hono/client"',
    'import { deviceToken } from "./device-token"', 'client.foo.$ws()',
  ];
  for (const code of cases) assert.match(violations('fixture.ts', '// fixture\n' + code)[0] ?? '', /^fixture\.ts:2 · /, code);
  const svelte = '<script lang="ts">let socket: WebSocket;</script>\n<button onclick={() => window.fetch("/api/x")}>x</button>';
  assert.deepEqual(violations('fixture.svelte', svelte), ['fixture.svelte:2 · fetch']);
  assert.deepEqual(violations('fixture.ts', '// fetch()\nlet ws: WebSocket; ws.readyState === WebSocket.OPEN;'), []);
});
