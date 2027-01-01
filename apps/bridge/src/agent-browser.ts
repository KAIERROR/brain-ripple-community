import { vaultItemName } from '@brain-ripple/contracts/desktop';
import { z } from 'zod';

import { SafeFill } from './safe-fill.ts';
import type { FillOutcome, VaultHelper } from './safe-fill.ts';
import { Takeover, cutOffText, takenOverText } from './takeover.ts';

/** The number of a tab's main document: given by the helper, higher for every new document in any tab. */
const docId = z.number().int().positive();
/** What the helper tells unasked, in the order it happened. A fill's answer comes before the 「document」 it caused. */
export const helperEvent = z.discriminatedUnion('event', [
  /** A tab appeared, or its address or title changed. Nothing about a locked tab but that it is there. */
  z.object({ event: z.literal('tab'), tabId: z.string().min(1).max(200), docId, locked: z.boolean(), url: z.string(), title: z.string() }),
  /** A new main document (another loaderId; not pushState, #… or a frame): the only thing that opens a locked tab. */
  z.object({ event: z.literal('document'), tabId: z.string(), docId, url: z.string(), title: z.string() }),
  z.object({ event: z.literal('gone'), tabId: z.string() }),
  /** A person used the browser and gave it back (D-6), or the last check found a secret in a page (D-7). */
  z.object({ event: z.literal('lock_all') }),
]);
export type HelperEvent = z.infer<typeof helperEvent>;

/** the helper's answer to `items`. Strict: one field more than these refuses the whole answer. `name` is the
 *  person's own; the helper cleans it when it is saved (E-2, at most 60 characters), and one that could still change
 *  how the card reads (control, invisible, blank-looking or direction characters, line breaks) is refused here. */
export const vaultItems = z.strictObject({
  items: z.array(z.strictObject({
    itemId: z.uuid(),
    name: vaultItemName,
    hasCode: z.boolean(),
  })).max(20),
});

/** Every CDP method the Bridge uses, and the fields it sends (D-3: the helper checks both). Never Runtime, Network,
 *  Fetch, Storage, DOMSnapshot, DOM.getDocument or DOM.set*, cookies, nor `commands` on a key. */
export const cdpMethods = {
  'Page.getFrameTree': [],
  'Page.navigate': ['url'],
  'Page.captureScreenshot': ['format', 'quality'],
  'Accessibility.getFullAXTree': ['frameId'],
  'DOM.focus': ['backendNodeId'],
  'Input.insertText': ['text'],
  'Input.dispatchKeyEvent': ['type', 'key', 'code', 'windowsVirtualKeyCode', 'text'],
} as const;
export type CdpMethod = keyof typeof cdpMethods;

/** The signed helper, one connection per Bridge. Nothing here starts or ends a person's turn, or undoes a stop (E-10):
 *  that only comes from the desktop app. */
export interface HelperLink extends VaultHelper {
  /** The helper ended or never answered: every request rejects with HelperGone, until the Bridge starts again. */
  readonly gone: boolean;
  /** The Agent browser's process id, null when it is not running. */
  status(): Promise<{ pid: number | null }>;
  /** Starts the browser, or finds it running. No parameters (D-1). */
  open(): Promise<{ pid: number }>;
  /** http and https only (D-3). */
  newTab(url: string): Promise<{ tabId: string }>;
  closeTab(tabId: string): Promise<void>;
  /** Presses and releases the middle of an element (D-5: never a drag). Rejects when it could not, or when the tab no
   *  longer shows document `docId` (E-12). */
  click(tabId: string, docId: number, backendNodeId: number): Promise<void>;
  /** `docId`: with DOM.focus and Input.* only, and then always; rejects when the tab no longer shows it (E-12). */
  cdp(method: CdpMethod, params: object, tabId: string, docId?: number): Promise<unknown>;
  /** the vault items for the page the tab shows now, as `vaultItems` (E-1, E-3). Rejects when the tab is locked,
   *  a person has the browser, it was stopped, or fills are not possible. */
  items(tabId: string): Promise<unknown>;
  /** Whether the page marks the element as one for a password, a one-time code or a payment card (`fieldMark`). Rejects like
   *  `click`, and when the tab is locked. */
  secretField(tabId: string, docId: number, backendNodeId: number): Promise<unknown>;
  onEvent(listener: (event: unknown) => void): void;
  /** The browser or the connection ended; the helper closes the browser with it (D-4). */
  onClose(listener: () => void): void;
}

const fieldMark = z.object({ secret: z.boolean() });

const frame = z.object({ id: z.string() });
interface FrameTree { frame: z.infer<typeof frame>; childFrames?: FrameTree[] | undefined }
const frameTree: z.ZodType<FrameTree> = z.lazy(() => z.object({ frame, childFrames: z.array(frameTree).optional() }));
const axText = z.object({ value: z.unknown() }).optional();
const axNode = z.object({
  nodeId: z.string(), parentId: z.string().optional(), ignored: z.boolean().optional(), role: axText, name: axText, value: axText,
  childIds: z.array(z.string()).optional(), backendDOMNodeId: z.number().optional(),
  properties: z.array(z.object({ name: z.string(), value: axText })).optional(),
});
type AxNode = z.infer<typeof axNode>;

interface Tab {
  url: string; title: string; doc: number;
  /** Elements the agent was shown in this document. */
  refs: ReadonlySet<number>;
  /** Those of them that take typed text, as the browser says itself. */
  editable: ReadonlySet<number>;
  /** The agent has read this document or seen it: keys go to no other one. */
  seen: boolean;
  /** the names of the vault items for this document, from list_logins. They stay while the tab is closed to
   *  reading, so a second field can still be filled, and go with the document (E-4). */
  logins: ReadonlyMap<string, string>;
  /** False until the window shows its first page. A locked tab says nothing about its page: it counts as having one. */
  page: boolean;
}

/** Why a step could not run, in words for the agent. Never the browser's own error text: it may quote the page. */
export class BrowserRefusal extends Error {}
export const closedTabReason = 'This tab may hold a filled password or code. Until it shows a new page it only takes click, fill_login, navigate and close_tab.';
export const unknownLoginReason = 'Use an item_id from list_logins of this page. A page that has changed needs a new read_page and list_logins.';

/** The helper is not there (any more). */
export class HelperGone extends Error {}
export const browserGoneReason = 'The Agent browser cannot be used now. It comes back when Brain Ripple starts its Bridge again.';
export const noPageReason = 'This window has no page yet. Open an address in it with navigate, or try again in a moment.';

const changedReason = 'The page changed. Read it again.';

const pageTextMax = 20_000;
const textFields = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
/** Elements the agent can act on get a ref. */
const actionable = new Set([...textFields, 'button', 'link', 'listbox', 'option', 'checkbox', 'radio', 'switch', 'slider',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem']);

/** The element around another page, as the accessibility tree names it. */
const embedded = new Set(['Iframe', 'IframePresentational', 'PluginObject']);

/** Keys press_key may send: none of them types text or runs a browser shortcut. */
export const browserKeys = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
  PageDown: { code: 'PageDown', windowsVirtualKeyCode: 34 },
  PageUp: { code: 'PageUp', windowsVirtualKeyCode: 33 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
} as const;
export type BrowserKey = keyof typeof browserKeys;

const words = (field: z.infer<typeof axText>) => (typeof field?.value === 'string' || typeof field?.value === 'number' ? String(field.value) : '');

/** A text field that can be typed into. A closed list (`<select>`) has a text field's role and is not editable. */
const takesText = (node: AxNode) => textFields.has(words(node.role))
  && node.properties?.some(({ name, value }) => name === 'editable' && ['plaintext', 'richtext'].includes(words(value))) === true;

/** One frame's accessibility tree → text lines; the refs it names go into `refs`, and `editable` when they take text. */
function treeLines(nodes: readonly AxNode[], documentId: number, refs: Set<number>, editable: Set<number>): string[] {
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const lines: string[] = [];
  const seen = new Set<string>();
  const visit = (node: AxNode, depth: number) => {
    if (seen.has(node.nodeId)) return;
    seen.add(node.nodeId);
    const id = node.backendDOMNodeId;
    const role = words(node.role);
    const name = words(node.name);
    const field = textFields.has(role);
    const shown = !node.ignored && role !== 'InlineTextBox' && (name !== '' || actionable.has(role));
    if (shown) {
      const ref = id !== undefined && actionable.has(role);
      if (ref) refs.add(id);
      if (ref && takesText(node)) editable.add(id);
      lines.push('  '.repeat(Math.min(depth, 12)) + (role === 'StaticText' ? JSON.stringify(name)
        : role + (name ? ' ' + JSON.stringify(name) : '') + (ref ? ` [ref=p${String(documentId)}n${String(id)}]` : '') + (field && words(node.value) ? ' (has text)' : '')));
    }
    if (field) return; // Below a text field is its content.
    for (const child of node.childIds ?? []) {
      const found = byId.get(child);
      if (found) visit(found, shown ? depth + 1 : depth);
    }
  };
  for (const node of nodes) if (node.parentId === undefined || !byId.has(node.parentId)) visit(node, 0);
  return lines;
}

/** What the agent knows of a document it has not read. */
const unread = (): Pick<Tab, 'refs' | 'editable' | 'seen' | 'logins'> => ({ refs: new Set(), editable: new Set(), seen: false, logins: new Map() });

type Blocked = (url: string) => boolean;

/** `p<document>n<element>` */
function refParts(ref: string) {
  const [, page, node] = /^p([0-9]{1,15})n([0-9]{1,15})$/.exec(ref) ?? [];
  return page === undefined || node === undefined ? undefined : { doc: Number(page), node: Number(node) };
}

const pidWaitMs = 2000;

export class AgentBrowser {
  readonly #link: HelperLink;
  readonly #safe: SafeFill;
  readonly #tabs = new Map<string, Tab>();
  readonly #pids = new Set<number>();
  #connected: Promise<void> | undefined;
  #opened = false;
  /** 「請你接手」: while a person has the browser, nothing here runs. */
  readonly takeover: Takeover;

  constructor(link: HelperLink) {
    this.#link = link;
    this.#safe = new SafeFill(link);
    this.takeover = new Takeover({
      forget: () => { for (const tab of this.#tabs.values()) Object.assign(tab, unread()); },
      free: () => this.#free(),
      get gone() { return link.gone; },
    });
    link.onEvent(event => { this.#event(event); });
    link.onClose(() => {
      for (const tabId of this.#tabs.keys()) this.#safe.removed(tabId);
      this.#tabs.clear();
      this.#connected = undefined;
      this.#opened = false;
      this.takeover.ended();
    });
  }

  /** The helper ended or cannot be reached. */
  get gone() { return this.#link.gone; }

  /** Does the helper answer again? It opens nothing while a person has the browser, nor after a stop. Not asked when no
   *  browser runs: that would start one. */
  async #free() {
    try {
      if ((await this.#link.status()).pid !== null) await this.#link.open();
      return true;
    } catch {
      return this.#link.gone;
    }
  }

  async pids(): Promise<ReadonlySet<number> | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const told = (async () => {
      const { pid } = await this.#link.status();
      if (pid !== null) this.#pids.add(pid);
      // The person closed the browser: the next step that needs it opens it again.
      else if (this.#opened) {
        this.#connected = undefined;
        this.#opened = false;
      }
      return this.#pids;
    })();
    const late = new Promise<undefined>(resolve => { timer = setTimeout(() => { resolve(undefined); }, pidWaitMs); });
    try {
      return await Promise.race([told, late]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The tab's last known address; undefined for a tab that is not there. */
  address(tabId: string) {
    return this.#tabs.get(tabId)?.url;
  }

  allows(tool: string, tabId: string) {
    return this.#safe.allows(tool, tabId);
  }

  connect(): Promise<void> {
    this.#connected ??= this.#ask(() => this.#link.open()).then(() => { this.#opened = true; }).catch((problem: unknown) => {
      this.#connected = undefined;
      throw problem;
    });
    return this.#connected;
  }

  // ---- Steps (agent-browser-tools.ts) --------------------------------------------------------------------------------

  /** Every tab; of one that is closed to reading, only its id. */
  async list(blocked: Blocked) {
    await this.connect();
    this.#quiet();
    return [...this.#tabs].map(([tabId, tab]) => (this.#safe.closed(tabId) ? { tab_id: tabId, closed_to_reading: true }
      : blocked(tab.url) ? { tab_id: tabId, not_allowed: true } : { tab_id: tabId, title: tab.title, url: tab.url }));
  }

  async open(url: string) {
    await this.connect();
    return (await this.#ask(() => this.#link.newTab(url))).tabId;
  }

  async navigate(tabId: string, url: string) {
    this.#check('navigate', tabId);
    await this.#cdp('Page.navigate', { url }, tabId);
  }

  async close(tabId: string) {
    this.#check('close_tab', tabId);
    await this.#ask(() => this.#link.closeTab(tabId));
  }

  read(tabId: string, blocked: Blocked) {
    return this.#reading('read_page', tabId, blocked, async tab => {
      const tree = z.object({ frameTree }).parse(await this.#cdp('Page.getFrameTree', {}, tabId)).frameTree;
      const refs = new Set<number>();
      const editable = new Set<number>();
      const lines: string[] = [];
      let missing = 0;
      /** Reads a frame and the frames in it; true when it had anything to show. */
      const readFrame = async (item: FrameTree): Promise<boolean> => {
        let nodes: AxNode[] = [];
        try {
          ({ nodes } = z.object({ nodes: z.array(axNode) }).parse(await this.#cdp('Accessibility.getFullAXTree', { frameId: item.frame.id }, tabId)));
        } catch (problem) {
          if (item === tree) throw problem;
        }
        lines.push(...treeLines(nodes, tab.doc, refs, editable));
        const visible = nodes.filter(node => !node.ignored);
        let unread = visible.filter(node => embedded.has(words(node.role))).length;
        for (const child of item.childFrames ?? []) if (await readFrame(child)) unread -= 1;
        missing += Math.max(unread, 0);
        return visible.length > 1; // a frame that is not displayed has only its root
      };
      await readFrame(tree);
      let page = lines.join('\n');
      if (page.length > pageTextMax) page = page.slice(0, Math.max(page.lastIndexOf('\n', pageTextMax), 0)) + '\n… (cut)';
      return { refs, editable, shown: { url: tab.url, title: tab.title, page, ...(missing > 0 && { frames_not_shown: missing }) } };
    }, (tab, found) => {
      tab.refs = found.refs;
      tab.editable = found.editable;
      tab.seen = true;
      return found.shown;
    });
  }

  screenshot(tabId: string, blocked: Blocked) {
    return this.#reading('screenshot', tabId, blocked,
      async () => z.object({ data: z.string() }).parse(await this.#cdp('Page.captureScreenshot', { format: 'jpeg', quality: 70 }, tabId)).data,
      (tab, data) => { tab.seen = true; return data; });
  }

  async #reading<T, R>(tool: string, tabId: string, blocked: Blocked, work: (tab: Tab) => Promise<T>, done: (tab: Tab, found: T) => R): Promise<R> {
    const tab = this.#check(tool, tabId);
    const fills = this.#safe.epoch(tabId);
    const before = tab.doc;
    const { round } = this.takeover;
    const found = await work(tab);
    if (this.takeover.round !== round) throw new BrowserRefusal(cutOffText);
    if (this.#safe.epoch(tabId) !== fills || tab.doc !== before) throw new BrowserRefusal(changedReason);
    if (blocked(tab.url)) throw new BrowserRefusal('This page may not be read.');
    return done(tab, found);
  }

  /** the person's vault items for this page. Not in a tab that is closed to reading (E-1); the helper refuses
   *  as well, also while a person has the browser or after a stop. */
  logins(tabId: string, blocked: Blocked) {
    return this.#reading('list_logins', tabId, blocked, async () => {
      const answer = vaultItems.safeParse(await this.#ask(() => this.#link.items(tabId)));
      if (!answer.success) throw new BrowserRefusal('The browser did not do this step.');
      return answer.data.items;
    }, (tab, items) => {
      tab.logins = new Map(items.map(item => [item.itemId, item.name]));
      return items.map(item => ({ item_id: item.itemId, name: item.name, has_code: item.hasCode }));
    });
  }

  /** Whether the ref is a field that takes text, on the page the tab shows now, as the last read_page found it, and is not
   *  marked as one for a password, a one-time code or a payment card. The mark is looked up at each call: a page can
   *  change it after the read. Without a clear answer it counts as marked. */
  async takesText(tabId: string, ref: string) {
    const tab = this.#tabs.get(tabId);
    const at = refParts(ref);
    if (at === undefined || at.doc !== tab?.doc || !tab.editable.has(at.node)) return false;
    try {
      return !fieldMark.parse(await this.#ask(() => this.#link.secretField(tabId, at.doc, at.node))).secret;
    } catch {
      return false;
    }
  }

  /** What the card of a fill says: the item's name and the page's origin, as the helper told them for the document the
   *  ref is in. Undefined when either is not known for that document: then nothing is filled (E-4). */
  login(tabId: string, ref: string, itemId: string) {
    const tab = this.#tabs.get(tabId);
    const name = tab?.logins.get(itemId);
    if (!tab || name === undefined || refParts(ref)?.doc !== tab.doc || !/^https?:\/\//i.test(tab.url) || !URL.canParse(tab.url)) return undefined;
    return { item_name: name, site: new URL(tab.url).origin };
  }

  async click(tabId: string, ref: string) {
    this.#check('click', tabId);
    const at = this.#element(tabId, ref);
    await this.#ask(() => this.#link.click(tabId, at.doc, at.node));
  }

  /** Adds text at the field's cursor. */
  async type(tabId: string, ref: string, text: string) {
    this.#check('type_text', tabId);
    const at = this.#element(tabId, ref);
    await this.#cdp('DOM.focus', { backendNodeId: at.node }, tabId, at.doc);
    this.#check('type_text', tabId);
    await this.#cdp('Input.insertText', { text }, tabId, at.doc);
  }

  async press(tabId: string, key: BrowserKey, times = 1) {
    const at = this.#check('press_key', tabId).doc;
    for (let count = 0; count < times; count += 1) {
      const tab = this.#check('press_key', tabId);
      if (!tab.seen || tab.doc !== at) throw new BrowserRefusal(changedReason);
      await this.#cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, ...browserKeys[key] }, tabId, at);
      await this.#cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code: browserKeys[key].code }, tabId, at);
    }
  }

  /** The helper types; the Bridge hears one word. */
  async fill(tabId: string, ref: string, itemId: string, field: string): Promise<FillOutcome> {
    this.#check('fill_login', tabId);
    const at = this.#element(tabId, ref);
    // The card named this item on this document (#element: the ref is of the document there now).
    if (!this.login(tabId, ref, itemId)) throw new BrowserRefusal(unknownLoginReason);
    const fieldRef = `${String(at.doc)}:${String(at.node)}`;
    return (await this.#safe.fill({ tab_id: tabId, field_ref: fieldRef, item_id: itemId, field })).outcome;
  }

  // ---- Tabs ----------------------------------------------------------------------------------------------------------

  #quiet() {
    if (this.takeover.waiting) throw new BrowserRefusal(takenOverText);
  }

  #check(tool: string, tabId: string) {
    this.#quiet();
    const tab = this.#tabs.get(tabId);
    if (!tab) throw new BrowserRefusal('There is no such tab. Use list_tabs.');
    if (!this.#safe.allows(tool, tabId)) throw new BrowserRefusal(closedTabReason);
    if (!tab.page && tool !== 'navigate' && tool !== 'close_tab') throw new BrowserRefusal(noPageReason);
    return tab;
  }

  #element(tabId: string, ref: string) {
    const at = refParts(ref);
    const tab = this.#tabs.get(tabId);
    if (!at || at.doc !== tab?.doc || !tab.refs.has(at.node)) throw new BrowserRefusal('Use a ref from the last read_page of this tab.');
    return at;
  }

  #event(raw: unknown) {
    const parsed = helperEvent.safeParse(raw);
    // Something this Bridge does not know may be a lock: close every tab.
    if (!parsed.success || parsed.data.event === 'lock_all') {
      for (const [tabId, tab] of this.#tabs) this.#safe.locked(tabId, tab.doc);
      if (parsed.success) this.takeover.back();
      return;
    }
    const event = parsed.data;
    if (event.event === 'gone') {
      this.#tabs.delete(event.tabId);
      this.#safe.removed(event.tabId);
      return;
    }
    let tab = this.#tabs.get(event.tabId);
    if (!tab) {
      tab = { url: '', title: '', doc: 0, page: false, ...unread() };
      this.#tabs.set(event.tabId, tab);
      this.#safe.added(event.tabId, !this.#opened, event.docId);
    }
    if (event.docId > tab.doc) Object.assign(tab, { doc: event.docId, ...unread() });
    if (event.event === 'document' || event.locked || !/^(about:|$)/i.test(event.url)) tab.page = true;
    if (event.event === 'tab' && event.locked) {
      this.#safe.locked(event.tabId, tab.doc);
      return;
    }
    if (event.docId < tab.doc) return; // About a document that is already gone.
    if (event.event === 'document') this.#safe.replaced(event.tabId, event.docId);
    tab.url = event.url;
    tab.title = event.title;
  }

  #cdp(method: CdpMethod, params: object, tabId: string, at?: number) {
    return this.#ask(() => this.#link.cdp(method, params, tabId, at));
  }

  async #ask<T>(work: () => Promise<T>): Promise<T> {
    this.#quiet();
    const { round } = this.takeover;
    try {
      const answer = await work();
      if (this.takeover.round === round) return answer;
    } catch (problem) {
      if (problem instanceof HelperGone) throw new BrowserRefusal(browserGoneReason);
      if (this.takeover.round === round) throw new BrowserRefusal('The browser did not do this step.');
    }
    throw new BrowserRefusal(cutOffText);
  }
}
