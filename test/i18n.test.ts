import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

function load() {
  const code = readFileSync(join(import.meta.dirname, '..', 'src', 'plugins', 'web', 'i18n.js'), 'utf8');
  const store = new Map<string, string>();
  const documentElement = { lang: '' };
  const sandbox: Record<string, unknown> = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    },
    document: { documentElement },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);
  return { i18n: sandbox.MHI18N as any, store, documentElement };
}

test('i18n：中英文案、回退与语言持久化', () => {
  const { i18n, store, documentElement } = load();
  assert.equal(i18n.lang(), 'zh');
  assert.equal(i18n.translate('zh', 'nav.chat', 'fallback'), '对话');
  assert.equal(i18n.translate('en', 'nav.chat', 'fallback'), 'Chat');
  assert.equal(i18n.translate('en', 'missing.key', 'fallback'), 'fallback');
  assert.equal(i18n.translate('en', 'missing.key'), 'missing.key');

  i18n.setLang('en');
  assert.equal(store.get('lang'), 'en');
  assert.equal(i18n.lang(), 'en');
  assert.equal(documentElement.lang, 'en');
});

test('i18n：zh/en 键集合一致（漏翻会在这里暴露）', () => {
  const { i18n } = load();
  const zh = Object.keys(i18n.DICT.zh).sort();
  const en = Object.keys(i18n.DICT.en).sort();
  assert.deepEqual(en, zh);
  for (const value of Object.values(i18n.DICT.en) as string[]) {
    assert.equal(typeof value, 'string');
    assert.ok(value.length > 0);
  }
});
