import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ContextReader, contextWindow, formatTokens, lastContextUse, projectFolderName } from '../src/core/context';
import { tempDir } from './helpers';

const reply = (tokens: number, extra: object = {}, model = 'claude-opus-5-5') =>
  `${JSON.stringify({ type: 'assistant', isSidechain: false, message: { model, usage: { input_tokens: 4, cache_read_input_tokens: tokens - 4, cache_creation_input_tokens: 0 } }, ...extra })}\n`;

describe('lastContextUse', () => {
  it('takes the last main reply, skipping sub-agents, synthetic replies and broken lines', () => {
    const text = `{"cut off "usage"\n${reply(100)}${reply(141_881)}${reply(9, { isSidechain: true })}${reply(8, {}, '<synthetic>')}{"type":"user"}\n{"usage": tru`;
    assert.deepEqual(lastContextUse(text), { tokens: 141_881, model: 'claude-opus-5-5' });
    assert.equal(lastContextUse(''), undefined);
    assert.equal(lastContextUse('{"type":"assistant","message":{"model":"m","usage":null}}'), undefined);
  });
});

describe('ContextReader', () => {
  it('reads the most recent session of the project and follows it', async () => {
    const projects = tempDir();
    const dir = join(projects, projectFolderName('/Users/me/my app'));
    assert.ok(dir.endsWith('-Users-me-my-app'));
    mkdirSync(dir);
    writeFileSync(join(dir, 'old.jsonl'), reply(10));
    utimesSync(join(dir, 'old.jsonl'), 1, 1);
    writeFileSync(join(dir, 'new.jsonl'), reply(20));
    writeFileSync(join(dir, 'agent-x.jsonl'), reply(30));
    utimesSync(join(dir, 'agent-x.jsonl'), 4e9, 4e9);
    const reader = new ContextReader(projects);
    assert.equal((await reader.read(['/Users/me/my app']))?.tokens, 20);
    appendFileSync(join(dir, 'new.jsonl'), reply(25));
    assert.equal((await reader.read(['/Users/me/my app']))?.tokens, 25);
    assert.equal(await reader.read(['/elsewhere']), undefined);
    assert.equal(await new ContextReader(join(projects, 'missing')).read(['/x']), undefined);
  });

  it('copes with a transcript larger than the part it reads', async () => {
    const projects = tempDir();
    mkdirSync(join(projects, '-big'));
    const file = join(projects, '-big', 's.jsonl');
    writeFileSync(file, reply(10) + `{"type":"user","text":"${'é'.repeat(700_000)}"}\n` + reply(77));
    assert.equal((await new ContextReader(projects).read(['/big']))?.tokens, 77);
  });
});

describe('contextWindow', () => {
  it('follows the model, the setting and what was observed', () => {
    const w = (model: string, tokens = 1000, setting = 'auto') => contextWindow({ model, tokens }, setting);
    for (const model of ['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-6', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-fable-5', 'us.anthropic.claude-opus-5-5']) {
      assert.equal(w(model), 1_000_000, model);
    }
    for (const model of ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-5-20251101', 'claude-opus-4-20250514', 'claude-sonnet-4-20250514', 'other']) {
      assert.equal(w(model), 200_000, model);
    }
    assert.equal(w('claude-haiku-4-5', 250_000), 1_000_000);
    assert.equal(w('claude-opus-5-5', 1000, '200k'), 200_000);
    assert.equal(w('claude-haiku-4-5', 1000, '1m'), 1_000_000);
  });

  it('formats counts', () => {
    assert.deepEqual([950, 141_881, 1_000_000, 1_250_000].map(formatTokens), ['950', '141k', '1M', '1.3M']);
  });
});
