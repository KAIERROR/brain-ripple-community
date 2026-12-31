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
  PGP: {
    key: '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----\n\nlQOY' + repeat('FAKEpgpBody0123+/', 120) + '\n=a1B2\n-----END PGP PRIVATE KEY BLOCK-----',
    body: 'lQOY' + repeat('FAKEpgpBody0123+/', 120),
  },
  SSH2: {
    key: '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nComment: "test"\nFAKE' + repeat('FAKEsshBody0123+/', 120)
      + '\n---- END SSH2 ENCRYPTED PRIVATE KEY ----',
    body: 'FAKE' + repeat('FAKEsshBody0123+/', 120),
  },
  PuTTY: {
    key: 'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPrivate-Lines: 1\n' + repeat('FAKEppkBody0123+/', 120)
      + '\nPrivate-MAC: ' + repeat('0123456789abcdef', 64),
    body: repeat('FAKEppkBody0123+/', 120),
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

  // Private keys longer than the hold, 64 characters a line. The places where the pieces end matter: each test ends one where
  // the kept part has to be right.
  const keyLines = (length: number) => repeat('FAKElongKey0123+/', length).replace(/.{64}/g, '$&\n');
  /** Every step of one stream and all that was sent. `values`: the exact values the hold makes room for. */
  const follow = (pieces: string[], values = exact) => {
    const tails = new StreamTails();
    const steps = pieces.map((piece) => {
      const step = tails.step(tails.tail('tsk_1'), piece, mask, values);
      tails.commit('tsk_1', step.tail);
      return step;
    });
    const sent = steps.map((step) => step.emit).join('') + tails.finish(tails.tail('tsk_1'), mask).emit;
    return { steps, sent, tooLong: steps.reduce((sum, step) => sum + (step.counts.too_long ?? 0), 0) };
  };
  const inPieces = (text: string, length: number) => text.match(new RegExp(`[^]{1,${String(length)}}`, 'g')) ?? [];

  it('a private key longer than the hold, in short pieces: no line of it is sent, the sentence after it is', () => {
    const key = '-----BEGIN ' + 'PRIVATE KEY-----\n' + keyLines(6300) + '\n-----END PRIVATE KEY-----';
    const { sent, tooLong } = follow(inPieces('設定：' + key + '\n請妥善保管。', 65));
    expect(sent).toBe('設定：' + maskedText + maskedText + '\n請妥善保管。');
    expect(tooLong).toBe(1);
  });

  it('a private key longer than the hold, cut one character before the end of its last line: the sentence after it is sent', () => {
    const key = '-----BEGIN ENCRYPTED ' + 'PRIVATE KEY-----\n' + keyLines(4200) + '\n-----END ENCRYPTED PRIVATE KEY-----';
    const { sent, tooLong } = follow([key.slice(0, -1), key.slice(-1) + '\n請妥善保管。']);
    expect(sent).toBe(maskedText + maskedText + '\n請妥善保管。');
    expect(tooLong).toBe(1);
  });

  it('a private key longer than the hold, cut right after its end: the sentence after it is sent', () => {
    const key = '-----BEGIN ' + 'PRIVATE KEY-----\n' + keyLines(4200) + '\n-----END PRIVATE KEY-----';
    const { sent, tooLong } = follow([key.slice(0, 2000), key.slice(2000), '\n請妥善保管。']);
    expect(sent).toBe(maskedText + '\n請妥善保管。');
    expect(tooLong).toBe(1);
  });

  it('a private key longer than the hold, written on one line: what is kept of it stays short', () => {
    const line = '-----BEGIN ' + 'PRIVATE KEY-----\n' + keyLines(6300) + '\n-----END PRIVATE KEY-----';
    const { steps, sent, tooLong } = follow(inPieces('設定：' + line.replaceAll('\n', '\\n') + ' 請妥善保管。', 65));
    // The longest marker (SSH2, 42 characters) and the last 64.
    for (const step of steps) if (step.counts.too_long) expect(step.tail.length).toBeLessThanOrEqual(106);
    expect(sent).toBe('設定：' + maskedText + maskedText + ' 請妥善保管。');
    expect(tooLong).toBe(1);
  });

  it('a line that starts with 「---- BEGIN」 and is no SSH2 key is sent with what follows it, however long', () => {
    const text = '---- BEGIN OUTPUT ----\n' + '一般的輸出，一行一行。\n'.repeat(500);
    const { steps, sent, tooLong } = follow(inPieces(text, 65));
    expect(sent).toBe(text);
    expect(tooLong).toBe(0);
    for (const step of steps) expect(step.tail.length).toBeLessThan(100);
  });

  it('a PuTTY key file longer than the hold, cut inside its checksum: the sentence after it is sent', () => {
    const start = 'PuTTY-User-Key-File-3: ssh-rsa\nEncryption: none\nPrivate-Lines: 64\n' + keyLines(4200) + '\nPrivate-MAC: ';
    const checksum = repeat('0123456789abcdef', 64);
    const { sent, tooLong } = follow([start + checksum.slice(0, 39), checksum.slice(39) + '\n請妥善保管。']);
    expect(sent).toBe(maskedText + maskedText + '\n請妥善保管。');
    expect(tooLong).toBe(1);
  });

  it('an address with a password after a user in other letters than ASCII is kept whole until the password can be masked', () => {
    // Longer than what is always kept back for the server secret with a space in it (64 characters).
    const address = 'postgres://使用者:' + repeat('plainwords', 80) + '@db.internal/app';
    const { steps, sent } = follow(['連線 ' + address, ' 好了。']);
    expect(steps[0].tail).toBe(address);
    expect(sent).toBe('連線 postgres://使用者:' + maskedText + '@db.internal/app 好了。');
  });

  it('a key with a character in it that shows as nothing: cut at every position into two pieces, it is masked whole', () => {
    const text = '金鑰 sk-' + repeat('abcDEF123', 9) + '\u200b' + repeat('456ghiJKL', 18) + ' 結束';
    for (let cut = 1; cut < text.length; cut += 1) {
      expect(follow([text.slice(0, cut), text.slice(cut)], []).sent, String(cut)).toBe('金鑰 ' + maskedText + ' 結束');
    }
  });

  it('a key right after a line break written as an escape: cut at every position into two pieces, it is masked whole', () => {
    // Enough words after the key that a cut near its start is sent on: more than what is kept back for the server secret.
    const after = ' 後面 abc'.repeat(58);
    const held = 192;
    for (const [escape, key] of [['\\n', 'sk-proj-'], ['\\x0a', 'npm_'], ['\\u000A', 'hf_']] as const) {
      const before = '設定：' + escape;
      const text = before + key + repeat('abcDEF123', 45) + after;
      expect(text.length).toBeGreaterThan(before.length + held);
      const wrong: number[] = [];
      for (let cut = 1; cut < text.length; cut += 1) {
        if (follow([text.slice(0, cut), text.slice(cut)]).sent !== before + maskedText + after) wrong.push(cut);
      }
      expect(wrong, escape + key).toEqual([]);
    }
  });

  it('a private key of every kind: cut at every position into two pieces, it is masked whole (no exact values)', () => {
    for (const name of ['PEM', 'PGP', 'SSH2', 'PuTTY']) {
      const text = '金鑰 ' + keys[name].key + ' 結束';
      for (let cut = 1; cut < text.length; cut += 1) {
        expect(follow([text.slice(0, cut), text.slice(cut)], []).sent, name + ' ' + String(cut)).toBe('金鑰 ' + maskedText + ' 結束');
      }
    }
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
    for (const seed of ['Bearer x ', 'sk-', 'eyJ', 'a://u:', '-----BEGIN ', '---- BEGIN ', '-----BEGIN PRIVATE KEY-----', 'PuTTY-User-Key-File-3:', 'Fake!Ser', 'basic ', '\\', '\\u000']) {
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
