import { Component, createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { defaultRemarkPlugins, Streamdown } from 'streamdown';
import type { Components, StreamdownProps } from 'streamdown';

import { DiffCounts, DiffRows, diffTitle, laidOut } from './reply-diff.tsx';
import { readDiff } from './unified-diff.ts';
import type { Diff } from './unified-diff.ts';
import { safeLink } from '../agent-mentions.ts';
import { agentPieces, AgentText } from '../agent-text.tsx';
import { OutsideLink } from '../outside-link.tsx';
import { uiScope } from '../ui/class-names.ts';
import { Table } from '../ui/table.tsx';
import { hideMarks, partsOf, replyMarks, tooManyCells, tooManySigns } from './reply-marks.ts';

/** Who reads the reply. A mention of them looks different. */
const Reader = createContext<string | undefined>(undefined);

/** What replyMarks says about a part. */
interface PartProps { node?: { properties?: Record<string, unknown> } | undefined }
const read = (node: PartProps['node'], name: string) => {
  const value = node?.properties?.[name];
  return typeof value === 'string' ? value : '';
};

function CopyButton({ name, text }: { name: string; text: string }) {
  const [said, setSaid] = useState<'copied' | 'failed'>();
  useEffect(() => {
    if (said !== 'copied') return undefined;
    const timer = setTimeout(() => { setSaid(undefined); }, 2000);
    return () => { clearTimeout(timer); };
  }, [said]);
  return <>
    <button type="button" className="reply-button" aria-live="polite" onClick={() => {
      // This throws in a shell that has no clipboard.
      Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => { setSaid('copied'); }, () => { setSaid('failed'); });
    }}>{said === 'copied' ? '已複製' : name}</button>
    {said === 'failed' && <small role="alert">複製失敗，請選取文字自己複製。</small>}
  </>;
}

function MoreButton({ all, more, onClick }: { all: boolean; more: string; onClick: () => void }) {
  return <button type="button" className="reply-button" aria-expanded={all} onClick={onClick}>{all ? '收合' : more}</button>;
}

function ReplyCode({ node }: PartProps) {
  const [all, setAll] = useState(false);
  const text = read(node, 'text');
  const lines = text.split('\n');
  const long = lines.length > 20;
  return (
    <div className="reply-code">
      <div className="reply-bar">
        <span>{read(node, 'language') || '程式碼'}</span>
        {node?.properties?.['open'] === true ? <small>產生中…</small> : <CopyButton name="複製" text={text} />}
      </div>
      <pre tabIndex={0} role="region" aria-label="程式碼，可左右捲動"><code>{long && !all ? lines.slice(0, 16).join('\n') : text}</code></pre>
      {long && <MoreButton all={all} more={`展開全部（共 ${String(lines.length)} 行）`} onClick={() => { setAll(!all); }} />}
    </div>
  );
}

function ReplyDiff({ node, diff }: PartProps & { diff: Diff }) {
  const [all, setAll] = useState(false);
  const rows = useMemo(() => laidOut(diff), [diff]);
  const long = rows.length > 20;
  const lines = diff.files.reduce((sum, file) => sum + file.rows.length, 0);
  return (
    <div className="reply-code">
      <div className="reply-bar">
        <span className="diff-title"><bdi>{diffTitle(diff)}</bdi> <DiffCounts diff={diff} /></span>
        {node?.properties?.['open'] === true ? <small>產生中…</small> : <CopyButton name="複製" text={read(node, 'text')} />}
      </div>
      <DiffRows key={String(all)} rows={long && !all ? rows.slice(0, 16) : rows} all={all} />
      {long && <MoreButton all={all} more={`展開全部（共 ${String(lines)} 行）`} onClick={() => { setAll(!all); }} />}
    </div>
  );
}

/** A code block. One that is called a diff is shown line by line when it can be read as one. */
function ReplyBlock({ node }: PartProps) {
  const text = read(node, 'text');
  const named = /^(?:diff|patch|udiff)$/i.test(read(node, 'language'));
  const diff = useMemo(() => named ? readDiff(text) : undefined, [named, text]);
  return diff ? <ReplyDiff node={node} diff={diff} /> : <ReplyCode node={node} />;
}

function ReplyTable({ node, children }: PartProps & { children?: ReactNode }) {
  const [all, setAll] = useState(false);
  const rows = Number(node?.properties?.['rows'] ?? 0);
  const long = rows > 20;
  return (
    <div className={uiScope + ' reply-table' + (long && !all ? ' short' : '')}>
      {/* This box scrolls, because the one inside Table cannot be reached with the keyboard. */}
      <div className="reply-scroll" tabIndex={0} role="region" aria-label="表格，可左右捲動">
        <Table containerClassName="overflow-visible">{children}</Table>
      </div>
      <div className="reply-bar">
        {long && <MoreButton all={all} more={`展開全部（共 ${String(rows)} 列）`} onClick={() => { setAll(!all); }} />}
        <CopyButton name="複製表格" text={read(node, 'sheet')} />
      </div>
    </div>
  );
}

/** A picture is never fetched, because its address could tell somebody that the reply was read. Spans, as it stands in a line of text. */
function ReplyPicture({ node }: PartProps) {
  const address = read(node, 'address');
  const label = read(node, 'label');
  return (
    <span className="reply-picture">
      <strong>外部圖片沒有載入</strong>
      {label && <span>{label}</span>}
      <bdi className="reply-address" dir="ltr">{address}</bdi>
      <CopyButton name="複製網址" text={address} />
    </span>
  );
}

function ReplyLink({ node }: PartProps) {
  const address = read(node, 'address');
  const label = read(node, 'label');
  const href = safeLink(address);
  if (href && label === address) return <a href={href} target="_blank" rel="noopener noreferrer nofollow">{address}</a>;
  if (href) return <OutsideLink href={href} label={label} />;
  return label === address ? address : <>{label}<bdi className="reply-address" dir="ltr">（{address}）</bdi></>;
}

function ReplyMark({ node }: PartProps) {
  return <>{agentPieces(read(node, 'text'), useContext(Reader))}</>;
}

function ReplyTask({ node }: PartProps) {
  const done = node?.properties?.['done'] === true;
  return <span className="reply-task" role="img" aria-label={done ? '已完成' : '未完成'}>{done ? '☑' : '☐'}</span>;
}

// Every part Streamdown has its own version of, so that none of those is used. They fetch pictures, load code colours and
// draw diagrams as HTML. A heading in a reply comes under the headings of the page.
const parts: Components = {
  p: 'p', ul: 'ul', ol: 'ol', li: 'li', hr: 'hr', strong: 'strong', blockquote: 'blockquote', code: 'code', pre: 'pre',
  h1: 'h4', h2: 'h4', h3: 'h5', h4: 'h5', h5: 'h5', h6: 'h5',
  table: ReplyTable, thead: 'thead', tbody: 'tbody', tr: 'tr', th: 'th', td: 'td', sup: 'sup', sub: 'sub', section: 'section',
  // replyMarks leaves no link and no picture.
  a: ({ children }) => <>{children}</>, img: () => null,
  'reply-code': ReplyBlock, 'reply-picture': ReplyPicture, 'reply-link': ReplyLink, 'reply-mark': ReplyMark, 'reply-task': ReplyTask,
};

type RemarkPlugins = NonNullable<StreamdownProps['remarkPlugins']>;
const [gfm] = defaultRemarkPlugins['gfm'] as [Extract<RemarkPlugins[number], (...options: never[]) => unknown>, unknown];
// One ~ is a range (3~5 天) here, not a line through the words.
const finished: RemarkPlugins = [[gfm, { singleTilde: false }], replyMarks];
const unfinished: RemarkPlugins = [[gfm, { singleTilde: false }], [replyMarks, { live: true }]];
// Without the reader of raw HTML, which is one of the steps this leaves out, HTML never becomes part of the page.
const noHtml: NonNullable<StreamdownProps['rehypePlugins']> = [];
// Only bold, code and the like are closed early. Half a link or picture stays as it is written.
const closeEarly: NonNullable<StreamdownProps['remend']> =
  { links: false, images: false, htmlTags: false, katex: false, singleTilde: false, comparisonOperators: false };

function Formatted({ text, live, className }: { text: string; live: boolean; className: string }) {
  const reply = useMemo(() => hideMarks(text), [text]);
  return (
    <Streamdown className={className + ' agent-reply'} mode={live ? 'streaming' : 'static'} components={parts}
      remarkPlugins={live ? unfinished : finished} rehypePlugins={noHtml} remend={closeEarly}
      parseMarkdownIntoBlocksFn={partsOf(reply)}>{reply}</Streamdown>
  );
}

/** The reply without its layout, and a line that says so. */
function AsWritten({ text, me, className }: { text: string; me: string | undefined; className: string }) {
  return <><small className="reply-failed">排版失敗，先顯示原文。</small><AgentText text={text} me={me} className={className} /></>;
}

class OrAsWritten extends Component<{ written: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    return this.state.failed ? this.props.written : this.props.children;
  }
}

/** What an Agent wrote, with its Markdown laid out. What a person wrote stays as they typed it (AgentText). */
export function AgentReply({ text, me, className = 'body', live = false }: {
  text: string; me?: string | undefined; className?: string;
  /** Still being written. */
  live?: boolean;
}) {
  const written = <AsWritten text={text} me={me} className={className} />;
  if (tooManySigns(text) || tooManyCells(text)) return written;
  return (
    <OrAsWritten written={written}>
      <Reader.Provider value={me}><Formatted text={text} live={live} className={className} /></Reader.Provider>
    </OrAsWritten>
  );
}
