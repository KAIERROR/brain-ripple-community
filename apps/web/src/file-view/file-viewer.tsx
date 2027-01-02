import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { MouseEvent, ReactNode, RefObject } from 'react';
import { attachmentType, attachmentViews } from '@brain-ripple/contracts/attachments';

import { AgentReply } from '../agent-reply/agent-reply.tsx';
import { fileSize } from '../dm-changes.ts';
import { useResource } from '../hooks/use-resource.ts';
import { Button, buttonVariants } from '../ui/button.tsx';
import { IconX } from '../ui/icons.tsx';
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from '../ui/sheet.tsx';
import { readPicture, readText, viewProblem } from './read-file.ts';
import type { FileText, ViewProblem } from './read-file.ts';

/** `mime_type` is the type the server stored for the file. */
export interface FileToOpen { name: string; mime_type: string; size: number }
type View = 'image' | 'markdown' | 'text';

/** How the app shows the file; undefined when it is only downloaded. */
function viewOf(file: FileToOpen): View | undefined {
  const type = attachmentType.safeParse(file.mime_type);
  const view = type.success ? attachmentViews[type.data] : 'pdf';
  return view === 'pdf' ? undefined : view;
}

const problemText: Readonly<Record<ViewProblem, string>> = {
  gone: '找不到這個檔案，或你沒有權限。',
  limited: '開檔案的次數太多了，請等一分鐘再試。',
  unreadable: '這個檔案沒辦法在畫面上打開，請下載後查看。',
  unreachable: '現在讀不到這個檔案，請稍後再試。',
};

/**
 * A sent file: pressing it opens it over the page, and 「下載」 beside it saves it. A type the app cannot show downloads
 * when pressed. `note` stands between the two. Opening adds a step to the browser's history, so that going back closes
 * the file and leaves the page where it was.
 */
export function FileLink({ file, url, note, children }: { file: FileToOpen; url: string; note?: ReactNode; children: ReactNode }) {
  const view = viewOf(file);
  const nameId = useId();
  const [open, setOpen] = useState(false);
  const [times, setTimes] = useState(0);
  const leaving = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const back = () => { setOpen(false); };
    window.addEventListener('popstate', back);
    return () => { window.removeEventListener('popstate', back); };
  }, [open]);

  if (!view) return <><a href={url} download={file.name}>{children}</a>{note}</>;
  const show = (event: MouseEvent) => {
    // With one of these keys the browser does what it does for any link.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    leaving.current = false;
    window.history.pushState({ fileOpen: true }, '');
    setTimes(times + 1);
    setOpen(true);
  };
  const close = () => {
    if (leaving.current) return;
    leaving.current = true;
    if ((window.history.state as { fileOpen?: unknown } | null)?.fileOpen === true) window.history.back();
    else setOpen(false);
  };
  return (
    <>
      <a id={nameId} href={url} download={file.name} aria-haspopup="dialog" onClick={show}>{children}</a>
      {note}{' '}
      <a className="file-download" href={url} download={file.name} aria-describedby={nameId}>下載</a>
      {times > 0 && (
        <Sheet open={open} onOpenChange={next => { if (!next) close(); }}>
          <SheetContent showCloseButton={false} initialFocus={body}
            className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[640px]">
            <OpenFile key={times} file={file} view={view} url={url} body={body} />
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}

/** The file itself. It is read when this comes on the page and nothing of it is kept afterwards. */
export function OpenFile({ file, view, url, body }: { file: FileToOpen; view: View; url: string; body?: RefObject<HTMLDivElement | null> }) {
  const read = useResource<FileText | Blob>(url,
    signal => view === 'image' ? readPicture(url, file.mime_type, signal) : readText(url, signal));
  const [broken, setBroken] = useState(false);
  const failed = !read.loading && read.error !== undefined ? viewProblem(read.error) : undefined;
  const problem = broken ? 'unreadable' : failed;
  return (
    <>
      <SheetHeader className="flex-row items-center gap-2 border-b py-3">
        <FileTitle file={file} />
        {(problem === undefined || problem === 'unreadable') && (
          <a className={buttonVariants({ variant: 'outline', size: 'sm', className: 'max-sm:h-11' })} href={url} download={file.name}>下載</a>
        )}
        <SheetClose render={<Button variant="ghost" size="icon-sm" className="max-sm:size-11" />}>
          <IconX />
          <span className="sr-only">關閉</span>
        </SheetClose>
      </SheetHeader>
      <div ref={body} tabIndex={0} role="region" aria-label="檔案內容"
        className="min-h-0 flex-1 overflow-auto p-4 outline-none focus-visible:inset-ring-2 focus-visible:inset-ring-ring">
        {problem !== undefined ? (
          <div className="grid justify-items-start gap-3">
            <p role="alert">{problemText[problem]}</p>
            {(problem === 'limited' || problem === 'unreachable') && (
              <Button variant="outline" className="max-sm:h-11" onClick={read.reload}>重試</Button>
            )}
          </div>
        ) : read.data === undefined ? <p role="status">正在打開…</p>
          : read.data instanceof Blob ? <Picture blob={read.data} name={file.name} onBroken={() => { setBroken(true); }} />
            : <Words read={read.data} markdown={view === 'markdown'} />}
      </div>
    </>
  );
}

/** The name and the size. A name that is too long loses its middle, so that its ending can still be read. */
function FileTitle({ file }: { file: FileToOpen }) {
  const letters = Array.from(file.name);
  const dot = letters.lastIndexOf('.');
  const ending = Math.min(12, dot > 0 ? letters.length - dot + 3 : 6);
  const size = ' · ' + fileSize(file.size);
  return (
    <SheetTitle className="flex min-w-0 flex-1" title={file.name} aria-label={file.name + size}>
      <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">{letters.slice(0, -ending).join('')}</span>
      <span className="shrink-0 whitespace-pre">{letters.slice(-ending).join('')}{size}</span>
    </SheetTitle>
  );
}

/** All of the picture at once; a press shows it at its own size, and the next one all of it again. */
function Picture({ blob, name, onBroken }: { blob: Blob; name: string; onBroken: () => void }) {
  const [full, setFull] = useState(false);
  const show = useCallback((image: HTMLImageElement) => {
    const address = URL.createObjectURL(blob);
    image.src = address;
    return () => { URL.revokeObjectURL(address); };
  }, [blob]);
  return (
    <button type="button" aria-pressed={full} title={full ? '縮到看得到整張' : '看原尺寸'} onClick={() => { setFull(!full); }}
      className={full ? 'block cursor-zoom-out' : 'flex size-full cursor-zoom-in items-center justify-center'}>
      <img ref={show} alt={name} onError={onBroken} className={full ? 'max-w-none' : 'max-h-full max-w-full object-contain'} />
    </button>
  );
}

function Words({ read, markdown }: { read: FileText; markdown: boolean }) {
  const [written, setWritten] = useState(!markdown);
  if (read.cutAt === null && read.text.trim() === '') return <p role="status">這個檔案沒有內容。</p>;
  const choice = (label: string, value: boolean) => (
    <Button variant="ghost" size="sm" className="max-sm:h-11 aria-pressed:border-primary aria-pressed:bg-(--c-selected)" aria-pressed={written === value}
      onClick={() => { setWritten(value); }}>{label}</Button>
  );
  return (
    <>
      {markdown && <div role="group" aria-label="怎麼看" className="mb-3 flex gap-1">{choice('排版', false)}{choice('原文', true)}</div>}
      {written ? <div className="whitespace-pre-wrap wrap-anywhere">{read.text}</div> : <AgentReply text={read.text} />}
      {read.cutAt !== null && (
        <p role="note" className="mt-4 border-t pt-3 text-muted-foreground">
          只顯示前 {read.cutAt.toLocaleString('zh-TW')} 行，完整內容請下載。
        </p>
      )}
    </>
  );
}
