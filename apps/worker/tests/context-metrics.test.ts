import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measureInvocationContext } from '../src/conversations/context-metrics.js';

test('application metrics match history selection and distinguish Unicode bytes from characters', () => {
  const history = [
    { id: 'old', sequence: 1, role: 'user' as const, content: 'too large to include' },
    { id: 'recent', sequence: 2, role: 'assistant' as const, content: 'ż🐈' },
  ];
  const metrics = measureInvocationContext({
    prompt: '<prompt>ż🐈</prompt>',
    history,
    historyLimit: 4,
  });
  assert.equal(metrics.historyIncluded, 1);
  assert.equal(metrics.historyOmitted, 1);
  assert.equal(metrics.historyCharacters, 3);
  assert.equal(metrics.historyBytes, 6);
  assert.equal(metrics.promptBytes, Buffer.byteLength('<prompt>ż🐈</prompt>'));
  assert.equal(metrics.catalogBytes, null);
  assert.equal(metrics.repository, null);
});
