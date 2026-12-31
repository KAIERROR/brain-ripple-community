// A sent file opened over the page, on a fake DOM (fake-dom.ts) with a plain box in place of the sheet. FAKE data only.
import { act } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { button, FakeElement, installFakeDom, press } from '../agent-thread/fake-dom.ts';
import type { FakeNode } from '../agent-thread/fake-dom.ts';

// The real sheet needs a real page (e2e/file-view.spec.ts). This one shows what is in it while it is open; 「外面」 stands
// for Escape and for a press beside it.
vi.mock('../ui/sheet.tsx', () => {
  let close = () => { /* not open yet */ };
  return {
    Sheet: ({ open, onOpenChange, children }: { open: boolean; onOpenChange: (next: boolean) => void; children: ReactNode }) => {
      close = () => { onOpenChange(false); };
      return open ? <div role="dialog"><button type="button" onClick={() => { close(); }}>外面</button>{children}</div> : null;
    },
    SheetClose: ({ children }: { children: ReactNode }) => <button type="button" onClick={() => { close(); }}>{children}</button>,
    SheetContent: ({ children }: { children: ReactNode }) => <>{children}</>,
    SheetHeader: ({ children }: { children: ReactNode }) => <header>{children}</header>,
    SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  };
});
const page = installFakeDom();
// The shared button asks whether it was drawn as an element.
for (const place of [globalThis, page.defaultView]) Object.assign(place as object, { HTMLElement: FakeElement });
const { createRoot } = await import('react-dom/client');
const { FileLink } = await import('./file-viewer.tsx');
const { DmFiles } = await import('../conversation.tsx');

const address = '/api/attachments/att_fake';
const view = page.defaultView as FakeNode;
let box: FakeElement;
let root: ReturnType<typeof createRoot>;
let steps: unknown[];
const asked = vi.fn<typeof fetch>();
beforeEach(() => {
  steps = [null];
  Object.assign(view, { history: {
    get state() { return steps.at(-1); },
    pushState: (state: unknown) => { steps.push(state); },
    back: () => { steps.pop(); view.send('popstate'); },
  } });
  asked.mockReset();
  vi.stubGlobal('fetch', asked);
  box = page.createElement('div');
  page.body.appendChild(box);
  root = createRoot(box as unknown as Element);
});
afterEach(() => {
  act(() => { root.unmount(); });
  page.body.removeChild(box);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (body: BodyInit | null, status = 200) => {
  asked.mockImplementation(() => Promise.resolve(new Response(body, { status, headers: { 'Retry-After': '60' } })));
};
const draw = (name: string, mime_type: string) => {
  act(() => { root.render(<FileLink file={{ name, mime_type, size: 2048 }} url={address}>📎 {name}</FileLink>); });
};
const links = (inside: FakeElement) => inside.all(node => node.tagName === 'A');
const dialog = () => box.querySelector('[role="dialog"]');
const opened = () => {
  const found = dialog();
  if (!found) throw new Error('nothing is open');
  return found;
};
const pressed = async (target: FakeElement) => { await act(async () => { press(target); await Promise.resolve(); }); };
const pressName = async () => {
  const name = links(box)[0];
  if (!name) throw new Error('no file');
  await pressed(name);
};
/** Lets what is on its way arrive until the page looks as it should. */
const until = (check: () => void) => vi.waitFor(async () => {
  await act(async () => { await new Promise(done => { setTimeout(done, 0); }); });
  check();
}, { timeout: 4000 });
const says = (text: string) => until(() => { expect(opened().textContent).toContain(text); });
const open = async (name: string, type: string, text: string) => {
  draw(name, type);
  await pressName();
  await says(text);
};
const downloads = () => links(opened()).map(link => [link.textContent, link.getAttribute('href'), link.getAttribute('download')]);

test('the stored type decides whether a file opens, never its name; every file can be downloaded', () => {
  for (const type of ['text/plain', 'text/markdown', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
    draw('報價單.pdf', type);
    const [name, download, ...more] = links(box);
    expect(name?.getAttribute('aria-haspopup'), type).toBe('dialog');
    expect([download?.textContent, download?.getAttribute('href'), download?.getAttribute('download')]).toEqual(['下載', address, '報價單.pdf']);
    expect(more).toEqual([]);
  }
  for (const type of ['application/pdf', 'text/html', 'image/svg+xml', 'text/csv', '', undefined as unknown as string]) {
    draw('筆記.txt', type);
    const [name, ...more] = links(box);
    expect(name?.getAttribute('aria-haspopup'), type).toBeNull();
    expect([name?.getAttribute('href'), name?.getAttribute('download')]).toEqual([address, '筆記.txt']);
    expect(more).toEqual([]);
  }
});

test('a file in a message opens over the page with its name and size, and is read from its own address', async () => {
  answer('第一行（假資料）\n');
  act(() => { root.render(<DmFiles url={file => '/api/channels/chn_fake/files/' + file.id}
    files={[{ id: 'att_fake', name: '筆記.txt', mime_type: 'text/plain', size: 2048 }]} />); });
  expect(links(box).map(link => [link.textContent, link.getAttribute('aria-haspopup')])).toEqual([['📎 筆記.txt', 'dialog'], ['下載', null]]);
  await pressName();
  await says('第一行（假資料）');
  expect(opened().all(node => node.tagName === 'H2').map(title => title.textContent)).toEqual(['筆記.txt · 2 KB']);
  expect(asked).toHaveBeenCalledOnce();
  expect(asked.mock.calls[0]?.[0]).toBe('/api/channels/chn_fake/files/att_fake');
  expect(downloads()).toEqual([['下載', '/api/channels/chn_fake/files/att_fake', '筆記.txt']]);
});

test('going back, 「關閉」 and a press beside it close the file and leave no step in the history; opening reads again', async () => {
  answer('內容（假資料）');
  draw('筆記.txt', 'text/plain');
  const ways = [
    () => { act(() => { (view as unknown as { history: History }).history.back(); }); return Promise.resolve(); },
    () => pressed(button(opened(), '關閉')),
    () => pressed(button(opened(), '外面')),
  ];
  for (const [at, close] of ways.entries()) {
    await pressName();
    await says('內容（假資料）');
    expect(steps).toHaveLength(2);
    expect(asked).toHaveBeenCalledTimes(at + 1);
    await close();
    expect(dialog()?.textContent).toBeUndefined();
    expect(box.textContent).not.toContain('內容（假資料）');
    expect(steps).toEqual([null]);
  }
});

test('with a key held the browser does what it does for any link', () => {
  draw('筆記.txt', 'text/plain');
  for (const key of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey']) {
    let left: boolean | undefined;
    act(() => { left = links(box)[0]?.send('click', { [key]: true }); });
    expect(left, key).toBe(true);
    expect(dialog()?.textContent).toBeUndefined();
  }
  expect(asked).not.toHaveBeenCalled();
});

test('closing while the file is still on its way stops the reading', async () => {
  asked.mockImplementation(() => new Promise(() => { /* never */ }));
  draw('筆記.txt', 'text/plain');
  await pressName();
  expect(opened().textContent).toContain('正在打開…');
  expect(downloads()).toHaveLength(1);
  const signal = asked.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await pressed(button(opened(), '關閉'));
  expect(signal?.aborted).toBe(true);
});

test('text is shown as written: tags are words, lines stay', async () => {
  answer('<b>假資料</b>\n**第二行**\n');
  await open('筆記.txt', 'text/plain', '<b>假資料</b>\n**第二行**\n');
  expect(opened().all(node => ['B', 'STRONG', 'IFRAME'].includes(node.tagName))).toEqual([]);
  expect(opened().querySelectorAll('[aria-pressed]')).toEqual([]);
});

test('Markdown is laid out without its outside pictures, and 「原文」 shows it as written', async () => {
  const written = '**粗的字**（假資料）\n\n![外面的圖](https://example.com/fake.png)\n';
  answer(written);
  await open('說明.md', 'text/markdown', '粗的字（假資料）');
  expect(opened().querySelector('strong')?.textContent).toBe('粗的字');
  expect(opened().all(node => node.tagName === 'IMG')).toEqual([]);
  expect(button(opened(), '排版').getAttribute('aria-pressed')).toBe('true');
  await pressed(button(opened(), '原文'));
  expect(button(opened(), '原文').getAttribute('aria-pressed')).toBe('true');
  expect(opened().textContent).toContain(written);
  await pressed(button(opened(), '排版'));
  expect(opened().querySelector('strong')?.textContent).toBe('粗的字');
  expect(asked).toHaveBeenCalledOnce();
});

test('an empty file says so, and a file that goes on says how many lines are shown', async () => {
  answer(' \n\n');
  await open('空白.md', 'text/markdown', '這個檔案沒有內容。');
  expect(downloads()).toHaveLength(1);
  await pressed(button(opened(), '關閉'));
  answer('一行\n'.repeat(2000) + '第 2001 行');
  await pressName();
  await says('只顯示前 2,000 行，完整內容請下載。');
  expect(opened().textContent).not.toContain('第 2001 行');
  await pressed(button(opened(), '關閉'));
  answer('一行\n'.repeat(2000));
  await pressName();
  await says('一行');
  expect(opened().textContent).not.toContain('只顯示前');
});

test('each failure has its own words and only the buttons that help; 「重試」 reads again', async () => {
  draw('筆記.txt', 'text/plain');
  for (const [status, words, retry, download] of [
    [404, '找不到這個檔案，或你沒有權限。', false, false],
    [403, '找不到這個檔案，或你沒有權限。', false, false],
    [429, '開檔案的次數太多了，請等一分鐘再試。', true, false],
    [500, '現在讀不到這個檔案，請稍後再試。', true, false],
  ] as const) {
    answer(null, status);
    await pressName();
    await says(words);
    expect(opened().querySelector('[role="alert"]')?.textContent).toBe(words);
    expect(opened().textContent.includes('重試'), words).toBe(retry);
    expect(downloads().length > 0, words).toBe(download);
    if (retry) {
      answer('讀到了（假資料）');
      await pressed(button(opened(), '重試'));
      await says('讀到了（假資料）');
      expect(opened().querySelector('[role="alert"]')).toBeNull();
    }
    await pressed(button(opened(), '關閉'));
  }
  answer('a\0b');
  await pressName();
  await says('這個檔案沒辦法在畫面上打開，請下載後查看。');
  expect(downloads()).toHaveLength(1);
  expect(opened().textContent).not.toContain('重試');
});

test('a picture is made from the stored type, changes size when pressed, and is dropped when it closes or the page goes', async () => {
  let count = 0;
  const made = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => { count += 1; return 'blob:fake-' + String(count); });
  const dropped = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  const picture = () => opened().all(node => node.tagName === 'IMG')[0];
  const shown = (source: string) => until(() => { expect((picture() as { src?: string } | undefined)?.src).toBe(source); });
  answer('FAKE picture');
  draw('截圖.txt', 'image/webp');
  await pressName();
  await shown('blob:fake-1');
  expect((made.mock.calls[0]?.[0] as Blob).type).toBe('image/webp');
  expect(picture()?.getAttribute('alt')).toBe('截圖.txt');
  const size = () => {
    const found = opened().querySelector('[aria-pressed]');
    if (!found) throw new Error('no picture');
    return found;
  };
  expect(size().getAttribute('aria-pressed')).toBe('false');
  await pressed(size());
  expect(size().getAttribute('aria-pressed')).toBe('true');
  expect(made).toHaveBeenCalledOnce();
  expect(dropped).not.toHaveBeenCalled();
  await pressed(button(opened(), '關閉'));
  expect(dropped.mock.calls).toEqual([['blob:fake-1']]);

  // Signing out takes the page away with the picture still open.
  await pressName();
  await shown('blob:fake-2');
  act(() => { root.render(null); });
  expect(dropped.mock.calls).toEqual([['blob:fake-1'], ['blob:fake-2']]);
});

test('a picture that cannot be drawn says so and can still be downloaded', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fake');
  const dropped = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  answer('not a picture');
  draw('壞的.png', 'image/png');
  await pressName();
  await until(() => { expect(opened().all(node => node.tagName === 'IMG')).toHaveLength(1); });
  act(() => { opened().all(node => node.tagName === 'IMG')[0]?.send('error'); });
  expect(opened().textContent).toContain('這個檔案沒辦法在畫面上打開，請下載後查看。');
  expect(downloads()).toHaveLength(1);
  expect(dropped).toHaveBeenCalledExactlyOnceWith('blob:fake');
});
