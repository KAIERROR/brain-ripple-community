// Shared message input for channels, DMs and Agent DMs, built on Tiptap (MIT, ProseMirror).
// The text is kept as plain message text with mention tokens (@[名稱](usr_…|agt_…)), the same format the
// API stores, so drafts (draftStore, memory only) and sending stay as in #78. Mentions show as whole chips:
// one Backspace removes the chip, and no id is ever shown.
import { Extension, mergeAttributes } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Mention from '@tiptap/extension-mention';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { CharacterCount, Placeholder, UndoRedo } from '@tiptap/extensions';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { EditorContent, useEditor } from '@tiptap/react';
import type { SuggestionKeyDownProps, SuggestionProps } from '@tiptap/suggestion';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { AgentAvatar } from '../agent-avatar/agent-avatar.tsx';
import type { AvatarAgent } from '../agent-avatar/agent-avatar.tsx';
import { imeComposing, mentionAllowedAfter, useDraft } from '../mentions.tsx';
import { keyPastedText, looksLikeKey } from './key-shapes.ts';
import { longPasteIn } from './pasted-text.tsx';

export interface MentionCandidate {
  id: string;
  name: string;
  // The name written into the message when it differs from the menu's: others read the message too.
  written?: string | undefined;
  note?: string | undefined;
  agent?: AvatarAgent | undefined;
}

/** What a picked candidate puts into the message, by mouse or by keyboard. */
export function mentionOf({ id, name, written }: MentionCandidate) {
  return { id, label: written ?? name };
}

const tokenPattern = /@\[([^\]\n]{1,80})\]\(((?:usr|agt)_[A-Za-z0-9_-]{1,64})\)/g;

// Message text → editor document: one paragraph per line, tokens become mention chips.
export function textToDoc(text: string): JSONContent {
  const paragraphs = text.split('\n').map((line): JSONContent => {
    const content: JSONContent[] = [];
    let last = 0;
    for (const match of line.matchAll(tokenPattern)) {
      if (match.index > last) content.push({ type: 'text', text: line.slice(last, match.index) });
      content.push({ type: 'mention', attrs: { id: match[2], label: match[1] } });
      last = match.index + match[0].length;
    }
    if (last < line.length) content.push({ type: 'text', text: line.slice(last) });
    return content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' };
  });
  return { type: 'doc', content: paragraphs };
}

// Editor document → message text (the inverse of textToDoc).
export function docToText(doc: JSONContent): string {
  const inline = (node: JSONContent): string => {
    if (node.type === 'text') return node.text ?? '';
    if (node.type === 'hardBreak') return '\n';
    if (node.type === 'mention') {
      const label = String(node.attrs?.['label'] ?? '').replace(/[\]\n]/g, '');
      return `@[${label}](${String(node.attrs?.['id'] ?? '')})`;
    }
    return (node.content ?? []).map(inline).join('');
  };
  return (doc.content ?? []).map(inline).join('\n');
}

interface MenuState {
  query: string;
  command: (item: { id: string; label: string }) => void;
  index: number;
}

export interface RichInputProps {
  draftKey: string;
  ariaLabel: string;
  placeholder: string;
  maxLength: number;
  // Candidates for "@query"; an empty list with emptyHint shows the hint instead of a menu.
  candidates: (query: string) => readonly MentionCandidate[];
  emptyHint?: string | undefined;
  menuLabel?: string;
  // Enter (not while an IME is composing, not while the @ menu is open). Shift+Enter adds a line.
  onEnter: () => void;
  disabled?: boolean;
  autoFocus?: boolean;
  onMenuOpen?: (() => void) | undefined;
  /** The text goes to an Agent: pasted or dropped text that looks like a key stays out, and a line says so. */
  refuseKeys?: boolean;
  /** Takes a long paste as a file; false leaves it to the box. Asked only after `refuseKeys` let the paste through. */
  onLongPaste?: ((text: string) => boolean) | undefined;
}

export function RichInput({
  draftKey, ariaLabel, placeholder, maxLength, candidates, emptyHint, menuLabel = '提及成員', onEnter, disabled = false, autoFocus = false,
  onMenuOpen, refuseKeys = false, onLongPaste,
}: RichInputProps) {
  const [text, setText] = useDraft(draftKey);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [refused, setRefused] = useState(false);
  // Latest props and menu for the editor's callbacks, which are created once (kept current after each render).
  const items = menu ? [...candidates(menu.query)] : [];
  const index = Math.min(menu?.index ?? 0, Math.max(items.length - 1, 0));
  const [live] = useState(() => ({ candidates, onEnter, setText, placeholder, refuseKeys, onLongPaste, menu: null as MenuState | null, items: [] as MentionCandidate[], index: 0 }));
  useLayoutEffect(() => { Object.assign(live, { candidates, onEnter, setText, placeholder, refuseKeys, onLongPaste, menu, items, index }); });
  const [extensions] = useState(() => buildExtensions(live, setMenu, maxLength));
  const refuse = (data: DataTransfer | null) => {
    const key = live.refuseKeys && ['text/plain', 'text/html'].some(type => looksLikeKey(data?.getData(type) ?? ''));
    setRefused(key);
    return key;
  };
  const takenAsFile = (data: DataTransfer | null) => {
    const long = longPasteIn(data);
    return long !== null && (live.onLongPaste?.(long) ?? false);
  };
  const editor = useEditor({
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editable: !disabled,
    autofocus: autoFocus ? 'end' : false,
    injectCSS: false,
    content: textToDoc(text),
    extensions,
    editorProps: {
      attributes: { 'role': 'textbox', 'aria-label': ariaLabel, 'aria-multiline': 'true', 'class': 'rich-input' },
      handlePaste: (_view, event) => refuse(event.clipboardData) || takenAsFile(event.clipboardData),
      handleDrop: (_view, event) => refuse(event.dataTransfer),
    },
    onUpdate: ({ editor: current }) => { setRefused(false); live.setText(docToText(current.getJSON())); },
  });

  useEffect(() => {
    if (docToText(editor.getJSON()) === text) return;
    editor.commands.setContent(textToDoc(text), { emitUpdate: false });
    const composer = editor.view.dom.closest('form') ?? editor.view.dom;
    const active = document.activeElement;
    if (active && active !== document.body && !composer.contains(active)) return;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)).scrollIntoView());
    editor.view.focus();
  }, [editor, text]);

  useEffect(() => { editor.setEditable(!disabled); }, [disabled, editor]);
  // The hint in the empty box is drawn by the editor: an empty step makes it read the new text.
  useEffect(() => { editor.view.dispatch(editor.state.tr); }, [editor, placeholder]);

  const menuOpen = menu !== null;
  const opened = useRef(onMenuOpen);
  useLayoutEffect(() => { opened.current = onMenuOpen; });
  useEffect(() => { if (menuOpen) opened.current?.(); }, [menuOpen]);

  return (
    <div className="rich-input-wrap">
      {menu && items.length > 0 && (
        <ul className="mention-menu" role="listbox" aria-label={menuLabel}>
          {items.map((item, position) => (
            <li key={item.id} role="option" aria-selected={position === index}
              onMouseDown={event => { event.preventDefault(); menu.command(mentionOf(item)); }}>
              {item.agent && <AgentAvatar agent={item.agent} />}{item.name}{item.note && <small>{item.note}</small>}
            </li>
          ))}
        </ul>
      )}
      {menu && items.length === 0 && emptyHint && <p className="mention-menu" role="status">{emptyHint}</p>}
      <EditorContent editor={editor} />
      {refused && <p className="error key-refused" role="alert">{keyPastedText}</p>}
      <CharacterLimit length={text.length} limit={maxLength} />
    </div>
  );
}

export function CharacterLimit({ length, limit }: { length: number; limit: number }) {
  const near = length >= limit * 0.9;
  return (
    <small className={'char-limit' + (near ? ' near' : '')}>
      {near ? `${length.toLocaleString('zh-TW')}／${limit.toLocaleString('zh-TW')} 字` : `上限 ${limit.toLocaleString('zh-TW')} 字`}
    </small>
  );
}

interface Live {
  candidates: (query: string) => readonly MentionCandidate[];
  onEnter: () => void;
  setText: (text: string) => void;
  placeholder: string;
  refuseKeys: boolean;
  onLongPaste: ((text: string) => boolean) | undefined;
  menu: MenuState | null;
  items: MentionCandidate[];
  index: number;
}

function buildExtensions(live: Live, setMenu: (menu: MenuState | null) => void, maxLength: number) {
  const suggestion = (char: string) => ({
    char,
    pluginKey: new PluginKey('mention-' + char),
    allowedPrefixes: null,
    // Same rule as the textarea version: start, whitespace, CJK text or full-width punctuation before the @.
    allow: ({ state, range }: { state: { doc: { textBetween: (from: number, to: number, separator?: string, leaf?: string) => string } }; range: { from: number } }) => {
      const before = range.from > 1 ? state.doc.textBetween(range.from - 1, range.from, '\n', '\uFFFC') : '';
      return before === '' || mentionAllowedAfter(before);
    },
    // The list itself is read at render time (see MenuState).
    items: () => [],
    render: () => ({
      onStart: (props: SuggestionProps<MentionCandidate>) => { setMenu({ query: props.query, command: props.command, index: 0 }); },
      onUpdate: (props: SuggestionProps<MentionCandidate>) => { setMenu({ query: props.query, command: props.command, index: 0 }); },
      onExit: () => { setMenu(null); },
      onKeyDown: ({ event }: SuggestionKeyDownProps) => {
        const current = live.menu;
        if (!current) return false;
        if (event.key === 'Escape') { setMenu(null); return true; }
        const { items, index } = live;
        if (items.length === 0) return false;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const step = event.key === 'ArrowDown' ? 1 : -1;
          setMenu({ ...current, index: (index + step + items.length) % items.length });
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          const picked = items[index];
          if (picked) current.command(mentionOf(picked));
          return true;
        }
        return false;
      },
    }),
  });

  return [
    Document, Paragraph, Text, HardBreak, UndoRedo,
    Placeholder.configure({ placeholder: () => live.placeholder }),
    CharacterCount.configure({ limit: maxLength }),
    Mention.configure({
      deleteTriggerWithBackspace: true,
      renderText: ({ node }) => '@' + String(node.attrs['label'] ?? ''),
      renderHTML: ({ node, options }) => ['span', mergeAttributes({ class: 'mention' }, options.HTMLAttributes,
        { 'data-mention': String(node.attrs['id'] ?? '').startsWith('agt_') ? 'agent' : 'user' }), '@' + String(node.attrs['label'] ?? '')],
      suggestions: [suggestion('@'), suggestion('\uff20')],
    }),
    // Enter sends; the @ menu's own Enter runs first. An Enter that confirms an IME choice never sends:
    // Chrome marks it isComposing, Safari and Tauri's WebKit send keyCode 229 (ProseMirror only checks its own
    // composing flag). Handled here before ProseMirror sees it, without preventDefault, so the IME still commits.
    Extension.create({
      name: 'sendOnEnter',
      addProseMirrorPlugins: () => [new Plugin({
        key: new PluginKey('imeEnter'),
        props: { handleDOMEvents: { keydown: (view, event) => event.key === 'Enter'
          && (view.composing || imeComposing({ nativeEvent: event, ...(event as { keyCode?: number }).keyCode !== undefined && { keyCode: (event as { keyCode: number }).keyCode } })) } },
      })],
      addKeyboardShortcuts: () => ({
        'Enter': () => { live.onEnter(); return true; },
        'Shift-Enter': ({ editor: current }) => current.commands.setHardBreak(),
      }),
    }),
  ];
}

