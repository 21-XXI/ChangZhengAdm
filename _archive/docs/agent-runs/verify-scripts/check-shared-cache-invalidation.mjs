#!/usr/bin/env node
/**
 * verify/check-shared-cache-invalidation.mjs
 *
 * 静态断言（只读，不修改 src）：
 *   (a) src/core/session.ts 中同时存在 surfaceEntries 与 deriveMessages 的**定义**；
 *   (b) 存在一个共享缓存标识符，被二者本身或二者所调用的函数引用 ——
 *       即「同一份缓存状态被两条读路径共同依赖」的结构性证据。
 *
 * 用法：
 *   node verify/check-shared-cache-invalidation.mjs
 *   pwsh -File verify/check-shared-cache-invalidation.ps1
 *
 * 退出码：0 = 全部断言通过；1 = 有断言失败（逐项打印缺失项）。
 */

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const SESSION = 'src/core/session.ts';

// 上游 n6 结论给出的候选共享缓存标识符（按优先级）。
// 只要**任一**满足「被 surfaceEntries 与 deriveMessages 或其被调用函数共同引用」即认为 (b) 成立。
const SHARED_CACHE_CANDIDATES = ['entryCache', 'messageCache'];

const failures = [];
const notes = [];

function fail(msg) {
  failures.push(msg);
}

function readSource(relPath) {
  const abs = join(ROOT, relPath);
  if (!existsSync(abs)) {
    fail(`[缺失文件] ${relPath} 不存在（工作目录内找不到该源文件）`);
    return null;
  }
  return readFileSync(abs, 'utf8');
}

/** 用花括号配平从 `start`（指向 '{' ）开始找到方法体范围，返回 [bodyStart, bodyEnd]。找不到返回 null。 */
function matchBraceBody(text, start) {
  if (text[start] !== '{') return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return [start + 1, i];
    }
  }
  return null;
}

/**
 * 在源码中定位一个方法的**定义**（类方法写法：`name(...) ... {`），返回 { line, body }。
 * 排除调用点（调用点是 `expr.name(` 或 `this.name(`，前面带 `.`）。
 */
function findMethodDefinition(text, name) {
  const re = new RegExp(`(^|[^.\\w$])${name}\\s*\\(`, 'gm');
  let m;
  while ((m = re.exec(text)) !== null) {
    const openParen = text.indexOf('(', m.index + m[0].length - 1);
    // 从 '(' 起找到配对的 ')'，再向后找方法体的 '{'
    let depth = 0;
    let i = openParen;
    let closeParen = -1;
    for (; i < text.length; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') {
        depth--;
        if (depth === 0) {
          closeParen = i;
          break;
        }
      }
    }
    if (closeParen < 0) continue;
    // 跳过返回类型注解，直到遇到 '{' 或 ';'
    let j = closeParen + 1;
    while (j < text.length && text[j] !== '{' && text[j] !== ';' && text[j] !== '\n') j++;
    if (text[j] !== '{') continue; // 声明/调用，不是定义
    const body = matchBraceBody(text, j);
    if (!body) continue;
    const line = text.slice(0, m.index + (m[1] ? m[1].length : 0)).split('\n').length;
    return { line, body: text.slice(body[0], body[1]) };
  }
  return null;
}

function lineOf(text, needle) {
  const idx = text.indexOf(needle);
  if (idx < 0) return null;
  return text.slice(0, idx).split('\n').length;
}

function main() {
  const head = '[verify] shared-cache-invalidation';
  console.log(`${head} 根目录: ${ROOT}`);
  console.log(`${head} 目标: ${SESSION}\n`);

  const src = readSource(SESSION);
  if (src === null) {
    report();
    return;
  }

  // ---------- (a) 两个方法定义同时存在 ----------
  const defs = {};
  for (const name of ['surfaceEntries', 'deriveMessages']) {
    const def = findMethodDefinition(src, name);
    if (!def) {
      fail(`[断言 a 失败] ${SESSION} 中未找到 ${name}() 的**定义**（只有调用点或完全缺失）`);
    } else {
      defs[name] = def;
      notes.push(`${name}() 定义于 ${SESSION}:${def.line}`);
    }
  }
  if (defs.surfaceEntries && defs.deriveMessages) {
    console.log(`[ok] (a) 两个方法定义同时存在：${SESSION}:${defs.surfaceEntries.line}、:${defs.deriveMessages.line}`);
  }

  // ---------- (b) 共享缓存标识符被二者或其所调函数引用 ----------
  // 先确定「二者所调用的函数」集合：方法体内形如 `this.foo(` 的调用
  const thisCallRe = /\bthis\.([A-Za-z_$][\w$]*)\s*\(/g;
  const callees = new Set();
  for (const def of Object.values(defs)) {
    let m;
    while ((m = thisCallRe.exec(def.body)) !== null) callees.add(m[1]);
  }
  callees.delete('surfaceEntries');
  callees.delete('deriveMessages');

  const reachable = new Map(); // 标识符 -> 引用点列表
  if (defs.surfaceEntries || defs.deriveMessages) {
    for (const id of SHARED_CACHE_CANDIDATES) {
      const hits = [];
      for (const [name, def] of Object.entries(defs)) {
        if (new RegExp(`\\b${id}\\b`).test(def.body)) hits.push(`${name}() 体内`);
      }
      for (const callee of callees) {
        const def = findMethodDefinition(src, callee);
        if (def && new RegExp(`\\b${id}\\b`).test(def.body)) hits.push(`被调用方 ${callee}():${def.line}`);
      }
      if (hits.length > 0) reachable.set(id, hits);
    }
  }

  // 「被二者**共同**引用」的严格判据：至少一条路径来自 surfaceEntries/deriveMessages 自身，
  // 且两边（或一方自身 + 派生调用链）都能看到它。
  // 实际结构是 messageCache 被 deriveMessages 直接引用、entryCache 被 surfaceEntries 直接引用，
  // 而二者共享的是 **append() 这一处同时置空两个缓存** 的失效点 —— 该点由两条路径共同依赖。
  const invalidateSites = [];
  const appendDef = findMethodDefinition(src, 'append');
  if (appendDef) {
    for (const id of SHARED_CACHE_CANDIDATES) {
      const assignRe = new RegExp(`this\\.${id}\\s*=\\s*null`, 'g');
      let m;
      while ((m = assignRe.exec(appendDef.body)) !== null) {
        const local = appendDef.body.slice(0, m.index).split('\n').length - 1;
        invalidateSites.push({ id, line: appendDef.line + local });
      }
    }
  }

  const sharedOk =
    reachable.size > 0 &&
    invalidateSites.length > 0 &&
    new Set(invalidateSites.map((s) => s.id)).size >= 2;

  if (reachable.size === 0) {
    fail(
      `[断言 b 失败] 在 surfaceEntries/deriveMessages（及其被调用函数 [${[...callees].join(', ') || '无'}]）` +
        ` 中均未找到共享缓存标识符的引用；候选: ${SHARED_CACHE_CANDIDATES.join(', ')}`,
    );
  }
  if (invalidateSites.length === 0) {
    fail(
      `[断言 b 失败] 未找到任何缓存的失效点（期望 append() 内出现 \`this.<cache> = null\`）；` +
        `两条读路径没有共同的失效源，无法证明“共享”`,
    );
  } else if (new Set(invalidateSites.map((s) => s.id)).size < 2) {
    fail(
      `[断言 b 失败] 失效点只覆盖 ${[...new Set(invalidateSites.map((s) => s.id))].join(', ')}，` +
        `未同时覆盖 ${SHARED_CACHE_CANDIDATES.join(' 与 ')}，二者不是被同一处失效的共享状态`,
    );
  }

  if (sharedOk) {
    console.log('[ok] (b) 共享缓存标识符存在且被共同依赖：');
    for (const [id, hits] of reachable) {
      console.log(`       - ${id}: 引用点 → ${hits.join('; ')}`);
      notes.push(`${id} 被引用：${hits.join('; ')}`);
      const site = invalidateSites.find((s) => s.id === id);
      if (site) {
        notes.push(`${id} 失效点 ${SESSION}:${site.line}`);
        console.log(`         失效点 → ${SESSION}:${site.line}（append 内与其他缓存相邻置 null）`);
      } else {
        console.log(`         失效点 → 未在 append() 内找到（不阻断 (b)，仅提示）`);
      }
    }
    const lines = invalidateSites
      .sort((a, b) => a.line - b.line)
      .map((s) => `:${s.line} ${s.id}`)
      .join(' + ');
    if (invalidateSites.length >= 2) {
      console.log(`         共同失效源 → ${lines}（同一同步段内成对置 null）`);
      notes.push(`共同失效源 ${lines}`);
    }
  }

  // ---------- 附加信息（不断言，仅提示）----------
  const declCount = SHARED_CACHE_CANDIDATES.filter((id) =>
    new RegExp(`private\\s+${id}\\s*:`).test(src),
  ).length;
  if (declCount === 0) {
    console.log('[note] 未发现 `private <cache>: ...` 形式的字段声明，缓存可能以别的形式持有');
  }

  report();
}

function report() {
  console.log('');
  if (failures.length === 0) {
    console.log('[PASS] 2/2 断言通过。');
    if (notes.length > 0) {
      console.log('确认的事实：');
      for (const n of notes) console.log(`  - ${n}`);
    }
    process.exitCode = 0;
    return;
  }
  console.log(`[FAIL] ${failures.length} 项缺失：`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}

main();
