import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

test('settings persistence excludes source, translation, history and custom serialization', async () => {
  const source = await readFile(new URL('../src/settings.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const { saveSettings, loadSettings } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
  const values = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem: (key, value) => values.set(key, value),
    getItem: key => values.get(key) ?? null,
  } });
  try {
    const expected = { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'test-model', timeoutSeconds: 180 };
    saveSettings({ ...expected, source: 'PRIVATE_SOURCE_MARKER', translation: 'PRIVATE_RESULT_MARKER',
      history: ['PRIVATE_HISTORY_MARKER'], toJSON: () => ({ source: 'PRIVATE_SOURCE_MARKER' }) });
    assert.equal(values.size, 1);
    const saved = values.get('kotoba.settings.v1');
    assert.deepEqual(JSON.parse(saved), expected);
    assert.ok(!saved.includes('PRIVATE_'));
    assert.deepEqual(loadSettings(), expected);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});
