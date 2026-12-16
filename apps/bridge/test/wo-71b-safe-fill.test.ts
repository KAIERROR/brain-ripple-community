import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { SafeFill, fillOutcome } from '../src/safe-fill.ts';
import type { VaultHelper } from '../src/safe-fill.ts';

const secret = 'Fake-Pa55word-測試';
const itemId = '0b9f3c52-6a1e-4c57-9a0e-5d1f2b7c8e90';
const request = (extra: object = {}) => ({ tab_id: 'tab_1', field_ref: '1:12', item_id: itemId, field: 'password', ...extra });

function fakeHelper(answer: string | Error = '{"outcome":"filled"}') {
  const asked: unknown[] = [];
  return { asked, fill: (body: string) => {
    asked.push(JSON.parse(body));
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  } };
}

/** Two tabs opened on this connection, so open to reading. */
function opened(helper: VaultHelper) {
  const fill = new SafeFill(helper);
  fill.added('tab_1', false, 1);
  fill.added('tab_2', false, 2);
  return fill;
}

describe('M-1, M-4: the Bridge names the item and never holds the secret', () => {
  it('sends exactly the keys the helper takes and hands back one outcome word', async () => {
    const helper = fakeHelper();
    expect(await opened(helper).fill(request())).toEqual({ outcome: 'filled' });
    expect(helper.asked).toEqual([{ op: 'fill', itemId, field: 'password', tabId: 'tab_1', fieldRef: '1:12' }]);
  });

  it('refuses a request that carries a value or any other extra key, without asking the helper', async () => {
    const helper = fakeHelper();
    const fill = opened(helper);
    for (const extra of [{ value: secret }, { password: secret }, { op: 'read' }, { field: 'note' }, { item_id: 'x' }, { field_ref: '12' }]) {
      expect(await fill.fill(request(extra))).toEqual({ outcome: 'bad_request' });
    }
    expect(helper.asked).toEqual([]);
    expect(fill.allows('read_page', 'tab_1')).toBe(true);
  });

  it('an answer with anything extra, an unknown word or an error becomes fill_failed, with none of its text', async () => {
    const answers = [JSON.stringify({ outcome: 'filled', value: secret }), JSON.stringify({ outcome: secret }), secret, new Error(secret)];
    for (const answer of answers) {
      expect(await opened(fakeHelper(answer)).fill(request())).toEqual({ outcome: 'fill_failed' });
    }
  });

  const swift = new URL('../../desktop/vault-helper/VaultFill.swift', import.meta.url);
  it.skipIf(!existsSync(swift))('knows the same outcome words as the helper', () => {
    const body = /enum VaultFillOutcome[^{]*\{([\s\S]*?)\n\s*\n/u.exec(readFileSync(swift, 'utf8'))?.[1] ?? '';
    const words = [...body.matchAll(/case (\w+)(?: = "(\w+)")?/gu)].map(match => match[2] ?? match[1]);
    expect(words.sort()).toEqual([...fillOutcome.options].sort());
  });
});

describe('a filled field cannot be read back', () => {
  const reading = ['read_page', 'screenshot', 'type_text', 'press_key', 'evaluate', 'cdp', 'clipboard_read', 'added_later'];

  it('only a click is left in that tab, and other tabs stay open', async () => {
    const fill = opened(fakeHelper());
    await fill.fill(request());
    for (const tool of reading) expect(fill.allows(tool, 'tab_1')).toBe(false);
    expect(fill.allows('click', 'tab_1')).toBe(true);
    for (const tool of reading) expect(fill.allows(tool, 'tab_2')).toBe(true);
    fill.replaced('tab_1', 5);
    for (const tool of reading) expect(fill.allows(tool, 'tab_1')).toBe(true);
  });

  it('only a document later than the filled one opens the tab; a late event about an older one does not (E-7)', async () => {
    const fill = opened(fakeHelper());
    await fill.fill(request({ field_ref: '7:12' }));
    for (const doc of [6, 7]) fill.replaced('tab_1', doc);
    expect(fill.allows('read_page', 'tab_1')).toBe(false);
    fill.replaced('tab_1', 8);
    expect(fill.allows('read_page', 'tab_1')).toBe(true);
    fill.locked('tab_1', 9);
    fill.replaced('tab_1', 9);
    expect(fill.allows('read_page', 'tab_1')).toBe(false);
  });

  it('a tab it was not told about counts as filled, and cannot be filled', async () => {
    const helper = fakeHelper();
    const fill = new SafeFill(helper);
    expect(fill.allows('read_page', 'tab_1')).toBe(false);
    expect(await fill.fill(request())).toEqual({ outcome: 'bad_request' });
    expect(helper.asked).toEqual([]);
    fill.added('tab_1', true, 4); // there before this Bridge connected
    expect(fill.allows('read_page', 'tab_1')).toBe(false);
    fill.added('tab_1', false, 4); // told twice: still closed
    expect(fill.allows('read_page', 'tab_1')).toBe(false);
    fill.replaced('tab_1', 5);
    expect(fill.allows('read_page', 'tab_1')).toBe(true);
  });

  it('the tab is already closed to reading while the helper is typing', async () => {
    let answer: ((text: string) => void) | undefined;
    const fill = opened({ fill: () => new Promise<string>(resolve => { answer = resolve; }) });
    const running = fill.fill(request());
    expect(fill.allows('read_page', 'tab_1')).toBe(false);
    answer?.('{"outcome":"filled"}');
    await running;
    expect(fill.allows('read_page', 'tab_1')).toBe(false);
  });

  it('stays closed when the helper cannot tell how far it got, and opens again when nothing was typed', async () => {
    const failed = opened(fakeHelper(new Error('timeout')));
    await failed.fill(request());
    expect(failed.allows('read_page', 'tab_1')).toBe(false);
    for (const outcome of ['not_found', 'origin_mismatch', 'no_second_factor', 'field_gone', 'field_mismatch', 'bad_request']) {
      const refused = opened(fakeHelper(JSON.stringify({ outcome })));
      expect(await refused.fill(request())).toEqual({ outcome });
      expect(refused.allows('read_page', 'tab_1')).toBe(true);
    }
  });

  it('a refused second fill does not open a tab that already holds a filled field', async () => {
    const answers = ['{"outcome":"filled"}', '{"outcome":"field_gone"}'];
    const fill = opened({ fill: () => Promise.resolve(answers.shift() ?? '') });
    await fill.fill(request());
    await fill.fill(request({ field: 'totp' }));
    expect(fill.allows('read_page', 'tab_1')).toBe(false);
  });

  it('a user name closes nothing, and neither its success nor its failure opens a tab that a password closed', async () => {
    const answers = ['{"outcome":"filled"}', '{"outcome":"filled"}', '{"outcome":"filled"}', '{"outcome":"fill_failed"}', '{"outcome":"not_found"}'];
    const fill = opened({ fill: () => Promise.resolve(answers.shift() ?? '') });
    await fill.fill(request({ field: 'username' }));
    expect(fill.allows('read_page', 'tab_1')).toBe(true);
    await fill.fill(request());
    for (let left = 0; left < 3; left += 1) {
      await fill.fill(request({ field: 'username' }));
      expect(fill.allows('read_page', 'tab_1')).toBe(false);
    }
  });

  it('a new document during a fill does not open the tab; afterwards it does if nothing was typed', async () => {
    for (const [outcome, open] of [['filled', false], ['field_gone', true]] as const) {
      const answers: ((text: string) => void)[] = [];
      const fill = opened({ fill: () => new Promise<string>(resolve => { answers.push(resolve); }) });
      const first = fill.fill(request());
      answers[0]?.('{"outcome":"filled"}');
      await first;
      const second = fill.fill(request({ field: 'totp' }));
      fill.replaced('tab_1', 5);
      expect(fill.allows('read_page', 'tab_1')).toBe(false);
      answers[1]?.(JSON.stringify({ outcome }));
      await second;
      expect(fill.allows('read_page', 'tab_1')).toBe(open);
    }
  });
});
