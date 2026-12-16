// Copyright (c) 2026 貝爾科技有限公司
// a key cut between two stream pieces is masked whole, at every cut. Fake keys only, built at run time.
import { describe, expect, it } from 'vitest';
import { maskSecrets, maskedText } from './secret-mask.ts';
import { StreamTails } from './stream-mask.ts';

const repeat = (text: string, length: number) => text.repeat(Math.ceil(length / text.length)).slice(0, length);
const bridgeToken = repeat('Tk9-_bR1dGe', 43);
const serverSecret = 'Fake!Server secret ' + repeat('0a1b2c', 20);
const mask = (text: string) => maskSecrets(text, { bridgeToken, serverSecrets: [serverSecret] });
const exact = [bridgeToken, serverSecret];

const keys: Record<string, { key: string; body: string }> = {
  'sk-proj (72 characters)': { key: 'sk-proj-' + repeat('FAKEa1B2c3D4e5F6_-', 64), body: repeat('FAKEa1B2c3D4e5F6_-', 64) },
  PEM: {
    key: '-----BEGIN PRIVATE KEY-----\nMIIE' + repeat('FAKEpemBody0123+/', 120) + '\n' + repeat('ZZfake9876', 40) + '\n-----END PRIVATE KEY-----',
    body: 'MIIE' + repeat('FAKEpemBody0123+/', 120),
  },
  'this request\'s Bridge token': { key: bridgeToken, body: bridgeToken },
  'a server secret (with a space and !)': { key: serverSecret, body: serverSecret },
  'Bearer, cut after the space': { key: 'Authorization: Bearer ' + repeat('BeArEr0tok', 48), body: repeat('BeArEr0tok', 48) },
  'a connection string password': { key: 'postgres://app:' + repeat('FAKEpw9!', 24) + '@db:5432/app', body: repeat('FAKEpw9!', 24) },
};

/** Every substring of `body` of `length` characters. */
const fragments = (body: string, length: number) => {
  const out = new Set<string>();
  for (let start = 0; start + length <= body.length; start += 1) out.add(body.slice(start, start + length));
  return out;
};

/** Sends `text` as the given pieces through one task's stream; what was emitted, in order. */
function stream(tails: StreamTails, pieces: string[]) {
  const emitted: string[] = [];
  for (const piece of pieces) {
    const step = tails.step(tails.tail('tsk_1'), piece, mask, exact);
    tails.commit('tsk_1', step.tail);
    if (step.emit) emitted.push(step.emit);
  }
  const rest = tails.finish(tails.tail('tsk_1'), mask);
  tails.commit('tsk_1', '');
  if (rest.emit) emitted.push(rest.emit);
  return emitted;
}

describe(' StreamTails', () => {
  for (const [name, { key, body }] of Object.entries(keys)) {
    it(name + ': cut at every position into two pieces, no 12 characters of the key are ever emitted', () => {
      const text = '好的，設定如下：' + key + '\n請妥善保管。';
      const pieces = fragments(body, 12);
      for (let cut = 1; cut < text.length; cut += 1) {
        const emitted = stream(new StreamTails(), [text.slice(0, cut), text.slice(cut)]);
        for (const piece of emitted) {
          for (const fragment of pieces) expect(piece.includes(fragment), 'cut ' + String(cut)).toBe(false);
        }
        const joined = emitted.join('');
        expect(joined, 'cut ' + String(cut)).toContain(maskedText);
        expect(joined.startsWith('好的，設定如下：'), 'cut ' + String(cut)).toBe(true);
        expect(joined.endsWith('請妥善保管。'), 'cut ' + String(cut)).toBe(true);
      }
    });
  }

  it('three pieces, every pair of cuts in a short key', () => {
    const key = 'sk-' + repeat('abcDEF123', 20);
    const text = '金鑰 ' + key + ' 結束';
    for (let first = 1; first < text.length - 1; first += 1) {
      for (let second = first + 1; second < text.length; second += 1) {
        const joined = stream(new StreamTails(), [text.slice(0, first), text.slice(first, second), text.slice(second)]).join('');
        expect(joined, String(first) + '/' + String(second)).toBe('金鑰 ' + maskedText + ' 結束');
      }
    }
  });

  it('ordinary text is sent as it comes, apart from the last word (no exact values)', () => {
    const tails = new StreamTails();
    const first = tails.step('', '第一段文字，沒有金鑰。second line ok', mask, []);
    expect(first.emit).toBe('第一段文字，沒有金鑰。second line ');
    expect(first.tail).toBe('ok');
    const second = tails.step(first.tail, ' 然後', mask, []);
    expect(second.emit).toBe('ok 然後');
    expect(second.tail).toBe('');
  });

  it('a run longer than the hold is masked whole rather than kept or sent', () => {
    const tails = new StreamTails();
    const step = tails.step('', '開頭 ' + repeat('x', 5000), mask, exact);
    expect(step.emit).toBe('開頭 ' + maskedText);
    expect(step.tail).toBe('');
    expect(step.counts).toEqual({ too_long: 1 });
  });

  it('a tail moves on only when committed: a retried batch starts from the same end', () => {
    const tails = new StreamTails();
    const step = tails.step(tails.tail('tsk_1'), '前面 sk-abc', mask, []);
    expect(step.tail).toBe('sk-abc');
    expect(tails.tail('tsk_1')).toBe('');
    tails.commit('tsk_1', step.tail);
    expect(tails.tail('tsk_1')).toBe('sk-abc');
    tails.commit('tsk_1', '');
    expect(tails.tail('tsk_1')).toBe('');
  });

  it('a right and a wrong guess at the start of a server secret are cut at the same place (no oracle)', () => {
    const secrets = ['FAKEserverSecret0123456789abcdefXYZ', 'pass word with spaces 0123', '密碼 含 中文 與空白 0123456789'];
    const probe = (guess: string) => new StreamTails().step('', 'hello ' + guess, (text) => maskSecrets(text, { serverSecrets: secrets }),
      secrets);
    for (const secret of secrets) {
      for (let length = 1; length < secret.length; length += 1) {
        const right = secret.slice(0, length);
        const last = right.at(-1) === 'x' ? 'y' : 'x';
        const wrong = right.slice(0, -1) + last;
        const [a, b] = [probe(right), probe(wrong)];
        expect(b.emit, secret + ' ' + String(length)).toBe(a.emit);
        expect(b.tail.length, secret + ' ' + String(length)).toBe(a.tail.length);
      }
    }
    // Secrets without a space: the last word is kept whatever it is, so a guess shows nothing either; nothing more is held.
    const plain = ['FAKEserverSecret0123456789abcdefXYZ'];
    const plainProbe = (guess: string) => new StreamTails().step('', 'hello ' + guess, (text) => maskSecrets(text, { serverSecrets: plain }),
      plain);
    for (let length = 1; length < plain[0].length; length += 1) {
      const right = plain[0].slice(0, length);
      const [a, b] = [plainProbe(right), plainProbe(right.slice(0, -1) + '#')];
      expect([b.emit, b.tail.length]).toEqual([a.emit, a.tail.length]);
      expect(plainProbe(right).emit).toBe('hello ');
    }
    // And in front of a long text: everything but the fixed hold goes out, right guess or wrong.
    const long = '前文'.repeat(200) + ' ';
    const right = new StreamTails().step('', long + 'pass word', mask, ['pass word with spaces 0123']);
    const wrong = new StreamTails().step('', long + 'pass wore', mask, ['pass word with spaces 0123']);
    expect(right.emit).toBe(wrong.emit);
    expect(right.tail.length).toBe(64);
  });

  it('serial: one batch of a task at a time, in order; a failure does not block the next; other tasks do not wait', async () => {
    const tails = new StreamTails();
    const order: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const write = (taskId: string, text: string, wait?: Promise<void>) => tails.serial(taskId, async () => {
      const tail = tails.tail(taskId);
      order.push(taskId + ' read ' + JSON.stringify(tail));
      if (wait) await wait;
      tails.commit(taskId, tail + text);
    });
    const first = write('tsk_1', 'sk-abc', slow);
    const second = write('tsk_1', 'def');
    const other = write('tsk_2', 'x');
    await other;
    expect(order).toEqual(['tsk_1 read ""', 'tsk_2 read ""']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['tsk_1 read ""', 'tsk_2 read ""', 'tsk_1 read "sk-abc"']);
    expect(tails.tail('tsk_1')).toBe('sk-abcdef');
    await expect(tails.serial('tsk_1', () => Promise.reject(new Error('409')))).rejects.toThrow('409');
    expect(await tails.serial('tsk_1', () => Promise.resolve(tails.tail('tsk_1')))).toBe('sk-abcdef');
  });

  it('stays fast on pieces built to make the hold search backtrack', () => {
    for (const seed of ['Bearer x ', 'sk-', 'eyJ', 'a://u:', '-----BEGIN ', 'Fake!Ser', 'basic ']) {
      const tails = new StreamTails();
      const started = performance.now();
      let tail = '';
      for (let index = 0; index < 50; index += 1) {
        const step = tails.step(tail, repeat(seed, 4000), mask, exact);
        tail = step.tail;
      }
      expect(performance.now() - started, seed).toBeLessThan(2000);
    }
  });
});
