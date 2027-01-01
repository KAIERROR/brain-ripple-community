// Reading a sent file for the screen: how much of it, what counts as text, and from where. FAKE data only.
import { attachmentMaxBytes, attachmentViewMaxLines } from '@brain-ripple/contracts/attachments';
import { afterEach, expect, test, vi } from 'vitest';

import { NotShowable, readPicture, readText, textViewMaxBytes, viewProblem } from './read-file.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const address = '/api/attachments/att_fake';
const bytes = (text: string) => new TextEncoder().encode(text);

/** The server hands out these pieces, one for each read; `left` counts those nobody asked for. */
function serve(...pieces: Uint8Array<ArrayBuffer>[]) {
  const waiting = [...pieces];
  const stopped = vi.fn();
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(to) {
      const next = waiting.shift();
      if (next) to.enqueue(next);
      else to.close();
    },
    cancel: stopped,
  }, { highWaterMark: 0 });
  const asked = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
  vi.stubGlobal('fetch', asked);
  return { asked, stopped, left: () => waiting.length };
}
const read = (url = address) => readText(url, new AbortController().signal);

test('a text file of exactly the most that is read is shown whole; with one byte more, its last whole line is the end', async () => {
  const line = 'x'.repeat(1023) + '\n';
  const lines = textViewMaxBytes / 1024;
  const most = bytes(line.repeat(lines));
  expect(most.byteLength).toBe(textViewMaxBytes);
  serve(most);
  expect(await read()).toEqual({ text: line.repeat(lines), cutAt: null });

  const { stopped, left } = serve(most, bytes('y'), bytes('never read'));
  expect(await read()).toEqual({ text: line.repeat(lines), cutAt: lines });
  expect(stopped).toHaveBeenCalledOnce();
  expect(left()).toBe(1);

  // The limit is inside a line: that line is left out.
  serve(bytes('first\n' + 'x'.repeat(textViewMaxBytes)));
  expect(await read()).toEqual({ text: 'first\n', cutAt: 1 });
});

test('one line longer than what is read is not shown', async () => {
  serve(bytes('x'.repeat(textViewMaxBytes + 1)));
  await expect(read()).rejects.toBeInstanceOf(NotShowable);
});

test('the last line that is shown ends the reading, and a file of exactly that many lines is whole', async () => {
  const most = 'a\n'.repeat(attachmentViewMaxLines);
  serve(bytes(most));
  expect(await read()).toEqual({ text: most, cutAt: null });
  serve(bytes(most.slice(0, -1)));
  expect(await read()).toEqual({ text: most.slice(0, -1), cutAt: null });

  const { stopped, left } = serve(bytes(most + 'b'), bytes('never read'));
  expect(await read()).toEqual({ text: most, cutAt: attachmentViewMaxLines });
  expect(stopped).toHaveBeenCalledOnce();
  expect(left()).toBe(1);
});

test('a character that arrives in two pieces is read as one', async () => {
  serve(...Array.from(bytes('中文，🙂\n第二行'), one => Uint8Array.of(one)));
  expect(await read()).toEqual({ text: '中文，🙂\n第二行', cutAt: null });
});

test('bytes that are not UTF-8 are not shown, also when only the last character is broken', async () => {
  // Big5 for 中文, UTF-16 with its mark, and the first two of the three bytes of 中.
  for (const wrong of [[0xa4, 0xa4, 0xa4, 0xe5], [0xff, 0xfe, 0x2d, 0x4e], [0x61, 0x0a, 0xe4, 0xb8]]) {
    serve(Uint8Array.from(wrong));
    await expect(read(), wrong.join(' ')).rejects.toBeInstanceOf(NotShowable);
  }
});

test('a file with a NUL in it is not shown as text', async () => {
  serve(bytes('a\nb\0c\n'));
  await expect(read()).rejects.toBeInstanceOf(NotShowable);
});

test('only the three routes that hand out a file are ever read', async () => {
  const { asked } = serve(bytes('FAKE'));
  for (const other of ['https://example.com/api/attachments/att_fake', '//example.com/api/attachments/att_fake', 'blob:fake',
    'data:text/plain,fake', '/api/attachments/att_fake/removal', '/api/attachments/att_fake?to=1', '/api/attachments/../me',
    '/api/attachments/att_fake/../../me', '/api/channels/a/b/files/att_fake', '/api/me', '/api/attachments/tsk_fake', '']) {
    await expect(read(other), other).rejects.toBeInstanceOf(NotShowable);
    await expect(readPicture(other, 'image/png', new AbortController().signal), other).rejects.toBeInstanceOf(NotShowable);
  }
  expect(asked).not.toHaveBeenCalled();
  for (const ours of [address, '/api/channels/chn_fake/files/att_fake', '/api/dms/dm_fake/files/att_fake']) {
    const { asked: once } = serve(bytes('FAKE'));
    expect(await read(ours)).toEqual({ text: 'FAKE', cutAt: null });
    expect(once).toHaveBeenCalledExactlyOnceWith(ours, expect.objectContaining({
      credentials: 'same-origin', redirect: 'error', cache: 'no-store' }) as RequestInit);
  }
});

test('a picture keeps the type the server stored, and is not read past the largest file', async () => {
  serve(bytes('FAKE '), bytes('picture'));
  const picture = await readPicture(address, 'image/webp', new AbortController().signal);
  expect(picture.type).toBe('image/webp');
  expect(await picture.text()).toBe('FAKE picture');
  serve(new Uint8Array(attachmentMaxBytes), new Uint8Array(1));
  await expect(readPicture(address, 'image/webp', new AbortController().signal)).rejects.toBeInstanceOf(NotShowable);
});

test('a failed read says which kind of failure it was; deleted and not allowed are the same', async () => {
  const failure = async (status: number) => {
    // A 429 that asks for a longer wait than a read takes fails at once.
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(new Response(null, { status, headers: { 'Retry-After': '60' } }))));
    return viewProblem(await read().catch((problem: unknown) => problem));
  };
  expect(await failure(403)).toBe('gone');
  expect(await failure(404)).toBe('gone');
  expect(await failure(429)).toBe('limited');
  expect(await failure(500)).toBe('unreachable');
  expect(await failure(503)).toBe('unreachable');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('FAKE: no connection')));
  expect(viewProblem(await read().catch((problem: unknown) => problem))).toBe('unreachable');
  expect(viewProblem(new NotShowable())).toBe('unreadable');
});
