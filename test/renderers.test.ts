import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/** 在 Node 里加载浏览器渲染器脚本（它只依赖传入的 window） */
function loadRenderers(): any {
  const source = readFileSync(join(process.cwd(), 'src', 'plugins', 'web', 'renderers.js'), 'utf8');
  const window: any = {};
  new Function('window', source)(window);
  return window.MHRenderers;
}

const renderers = loadRenderers();
const markdown = renderers.get('markdown');

test('先转义再渲染：模型输出不可能注入 HTML', () => {
  const html = markdown('<img src=x onerror="alert(1)"> **粗体**');
  assert.ok(!html.includes('<img'), '原始标签必须被转义');
  assert.match(html, /&lt;img/);
  assert.match(html, /<strong>粗体<\/strong>/);
});

test('代码块：保留原文、标出语言、不解析内部标记', () => {
  const html = markdown('```ts\nconst a = 1; // **不是粗体**\n```');
  assert.match(html, /<div class="codeblock"><span class="lang">ts<\/span><pre><code>/);
  assert.match(html, /const a = 1; \/\/ \*\*不是粗体\*\*/);
  assert.ok(!html.includes('<strong>'), '代码块里的星号不能变成加粗');
});

test('行内代码优先于加粗/斜体', () => {
  const html = markdown('用 `a*b*c` 表示');
  assert.match(html, /<code>a\*b\*c<\/code>/);
  assert.ok(!html.includes('<em>'));
});

test('标题、列表、引用、分隔线', () => {
  assert.match(markdown('## 标题'), /<h2>标题<\/h2>/);
  assert.match(markdown('- 一\n- 二'), /<ul>\s*<li>一<\/li>\s*<li>二<\/li>\s*<\/ul>/);
  assert.match(markdown('1. 一\n2. 二'), /<ol>/);
  assert.match(markdown('> 引用'), /<blockquote>引用<\/blockquote>/);
  assert.match(markdown('---'), /<hr \/>/);
});

test('段落与空行', () => {
  const html = markdown('第一段\n第二行\n\n第二段');
  assert.match(html, /<p>第一段 第二行<\/p>/);
  assert.match(html, /<p>第二段<\/p>/);
});

test('链接只允许 http(s)，并加 rel', () => {
  const html = markdown('[文档](https://example.com/a)');
  assert.match(html, /<a href="https:\/\/example\.com\/a" target="_blank" rel="noreferrer">文档<\/a>/);
  const bad = markdown('[x](javascript:alert(1))');
  assert.ok(!bad.includes('<a '), 'javascript: 链接不应被渲染成 a 标签');
});

test('渲染器可注册可替换（最小插件协议）', () => {
  renderers.register('upper', (text: string) => `<p>${text.toUpperCase()}</p>`);
  assert.deepEqual(renderers.names().sort(), ['markdown', 'text', 'upper']);
  assert.equal(renderers.get('upper')('hi'), '<p>HI</p>');
  // 未知模式回落到 markdown
  assert.equal(renderers.get('nope')('**x**'), markdown('**x**'));
});

test('纯文本模式：转义 + 保留换行', () => {
  const text = renderers.get('text');
  const html = text('<b>x</b>\n第二行');
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.match(html, /<br \/>/);
});

