// TEST ONLY. The few DOM parts react-dom/client needs, so a unit test can press, type, submit and look at the focus
// without a browser or a new package. It knows no layout, CSS or HTML parsing, and only the default actions written in
// `press`, `enter` and `typeIn`; the real browser's behaviour is in apps/web/e2e.
// Call `installFakeDom()` before react-dom/client is loaded: it checks for a DOM once, on import.
interface FakeEvent extends Keys {
  type: string; bubbles: boolean; cancelable: boolean; defaultPrevented: boolean; cancelBubble: boolean;
  target: FakeNode; currentTarget: FakeNode | null; timeStamp: number; eventPhase: number;
  preventDefault: () => void; stopPropagation: () => void;
}
interface Keys {
  key?: string; code?: string; repeat?: boolean; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean;
  isComposing?: boolean; keyCode?: number; timeStamp?: number; detail?: number; clientX?: number; clientY?: number;
}
type Listener = (event: FakeEvent) => void;

export class FakeNode {
  readonly childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  nodeValue: string | null = null;
  private readonly listeners: { type: string; run: Listener; capture: boolean }[] = [];
  constructor(readonly ownerDocument: FakeDocument | null, readonly nodeType: number, readonly nodeName: string) {}

  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): FakeNode | null {
    const around = this.parentNode?.childNodes ?? [];
    return around[around.indexOf(this) + 1] ?? null;
  }
  get textContent(): string { return this.nodeType === 3 ? this.nodeValue ?? '' : this.childNodes.map(node => node.textContent).join(''); }
  set textContent(text: string) {
    if (this.nodeType === 3) { this.nodeValue = text; return; }
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (text && this.ownerDocument) this.appendChild(this.ownerDocument.createTextNode(text));
  }
  get data() { return this.nodeValue ?? ''; }
  set data(text: string) { this.nodeValue = text; }

  contains(other: FakeNode | null): boolean {
    for (let node = other; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  appendChild(child: FakeNode) { return this.insertBefore(child, null); }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.childNodes.splice(child.parentNode.childNodes.indexOf(child), 1);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode) {
    // As a browser does: removing what has the focus leaves it on the body.
    const page = this.ownerDocument;
    if (page && child.contains(page.activeElement)) page.activeElement = page.body;
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  addEventListener(type: string, run: Listener, options?: boolean | { capture?: boolean }) {
    this.listeners.push({ type, run, capture: typeof options === 'object' ? options.capture ?? false : options ?? false });
  }
  removeEventListener(type: string, run: Listener) {
    const at = this.listeners.findIndex(item => item.type === type && item.run === run);
    if (at >= 0) this.listeners.splice(at, 1);
  }
  /** Sends an event down and up the tree; false when something called preventDefault. */
  send(type: string, keys: Keys = {}): boolean {
    const path: FakeNode[] = [this];
    for (let node = this.parentNode; node; node = node.parentNode) path.push(node);
    const event: FakeEvent = {
      type, bubbles: true, cancelable: true, defaultPrevented: false, cancelBubble: false, target: this, currentTarget: null,
      timeStamp: Date.now(), eventPhase: 0,
      preventDefault() { event.defaultPrevented = true; }, stopPropagation() { event.cancelBubble = true; },
      ...keys,
    };
    const visit = (nodes: FakeNode[], capture: boolean) => {
      for (const node of nodes) {
        if (event.cancelBubble) return;
        event.currentTarget = node;
        for (const item of [...node.listeners]) if (item.type === type && item.capture === capture) item.run(event);
      }
    };
    visit([...path].reverse(), true);
    visit(path, false);
    return !event.defaultPrevented;
  }
}

/** Whether the element fits a selector of this shape: a tag, `[attribute]` or `[attribute="value"]`, and `:checked`; or
 * `.class` on its own; or `.class tag`, for a tag inside an element of that class. */
function fits(node: FakeElement, selector: string): boolean {
  const [, name, inside] = /^\.([a-z-]+)(?: ([a-z]+))?$/.exec(selector) ?? [];
  if (name && inside) {
    if (!fits(node, inside)) return false;
    for (let above = node.parentNode; above; above = above.parentNode) if (above instanceof FakeElement && fits(above, '.' + name)) return true;
    return false;
  }
  if (name) return (node.getAttribute('class') ?? '').split(' ').includes(name);
  const parts = /^([a-z]*)(?:\[([a-z-]+)(?:="([^"]*)")?\])?(:checked)?$/.exec(selector);
  if (!parts) throw new Error(`the test page cannot look for ${selector}`);
  const [, tag, attribute, value, checked] = parts;
  return (!tag || node.tagName === tag.toUpperCase()) && (!checked || node.checked)
    && (!attribute || (value === undefined ? node.hasAttribute(attribute) : node.getAttribute(attribute) === value));
}

export class FakeElement extends FakeNode {
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, unknown> = { setProperty: () => undefined };
  readonly tagName: string;
  readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
  private text = '';
  checked = false;
  defaultChecked = false;
  defaultValue = '';
  multiple = false;
  scrollTop = 0;
  readonly scrollHeight = 0;
  readonly clientHeight = 0;
  constructor(page: FakeDocument, name: string) {
    super(page, 1, name.toUpperCase());
    this.tagName = name.toUpperCase();
  }
  // On the prototype, where React looks for it to notice what a person typed.
  get value() { return this.text; }
  set value(text: string) { this.text = text; }
  get type() { return this.attributes.get('type') ?? ''; }
  set type(value: string) { this.attributes.set('type', value); }
  get disabled() { return this.attributes.has('disabled'); }
  get options() { return this.all(node => node.tagName === 'OPTION'); }
  selected = false;
  setAttribute(name: string, value: unknown) { this.attributes.set(name.toLowerCase(), String(value)); }
  removeAttribute(name: string) { this.attributes.delete(name.toLowerCase()); }
  getAttribute(name: string) { return this.attributes.get(name.toLowerCase()) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name.toLowerCase()); }
  focus() {
    const natural = ['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT'].includes(this.tagName);
    if (this.ownerDocument && !this.disabled && (natural || this.attributes.has('tabindex'))) this.ownerDocument.activeElement = this;
  }
  querySelectorAll(selectors: string) { return this.all(node => selectors.split(', ').some(selector => fits(node, selector))); }
  querySelector(selectors: string) { return this.querySelectorAll(selectors)[0] ?? null; }
  // A dialog. It does not keep the focus inside, and closing it does not give the focus back.
  showModal() { this.setAttribute('open', ''); }
  close() { this.removeAttribute('open'); }
  scrollIntoView() { /* no layout */ }
  scrollTo() { /* no layout */ }
  all(pick: (node: FakeElement) => boolean): FakeElement[] {
    return this.childNodes.flatMap(node => node instanceof FakeElement ? [...(pick(node) ? [node] : []), ...node.all(pick)] : []);
  }
}

export class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  activeElement: FakeElement;
  defaultView: unknown = null;
  readonly visibilityState = 'visible';
  /** React looks for this name to know that typing sends `input`. */
  readonly oninput = null;
  constructor() {
    super(null, 9, '#document');
    this.documentElement = new FakeElement(this, 'html');
    this.body = new FakeElement(this, 'body');
    this.activeElement = this.body;
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  querySelector(selectors: string) { return this.documentElement.querySelector(selectors); }
  createElement(name: string) { return new FakeElement(this, name); }
  createElementNS(_space: string, name: string) { return new FakeElement(this, name); }
  createTextNode(text: string) {
    const node = new FakeNode(this, 3, '#text');
    node.nodeValue = text;
    return node;
  }
  createComment(text: string) {
    const node = new FakeNode(this, 8, '#comment');
    node.nodeValue = text;
    return node;
  }
}

/** Puts the fake document in place of the browser's globals. Vitest gives each test file its own globals. */
export function installFakeDom(): FakeDocument {
  const page = new FakeDocument();
  const view = new FakeNode(page, 0, 'window');
  Object.assign(view, { document: page, HTMLIFrameElement: class { readonly never = true; }, location: { hash: '', protocol: 'http:', host: 'localhost' } });
  page.defaultView = view;
  Object.assign(globalThis, { window: view, document: page, IS_REACT_ACT_ENVIRONMENT: true });
  return page;
}

/** The button with exactly this text (the nth when there are several). */
export function button(inside: FakeElement, text: string, nth = 0): FakeElement {
  const found = inside.all(node => node.tagName === 'BUTTON' && node.textContent === text)[nth];
  if (!found) throw new Error(`找不到按鈕「${text}」，畫面：${inside.textContent}`);
  return found;
}

/** A mouse press: nothing when disabled; otherwise focus, click, and the form's submit for a submit button. */
export function press(target: FakeElement) {
  if (target.disabled) return;
  target.focus();
  if (!target.send('click') || target.type !== 'submit') return;
  for (let node = target.parentNode; node; node = node.parentNode) {
    if (node.nodeName === 'FORM') { node.send('submit'); return; }
  }
}

/**
 * Enter where the focus is: presses a button; in a form's field, presses the form's submit button. Nothing when the
 * keydown is refused. `repeat`: the key is held down.
 */
export function enter(page: FakeDocument, { repeat = false } = {}) {
  const at = page.activeElement;
  if (!at.send('keydown', { key: 'Enter', repeat })) return;
  if (at.tagName === 'BUTTON') { press(at); return; }
  if (at.tagName !== 'INPUT') return;
  for (let node = at.parentNode; node; node = node.parentNode) {
    if (!(node instanceof FakeElement) || node.tagName !== 'FORM') continue;
    const submit = node.all(item => item.tagName === 'BUTTON' && item.type === 'submit')[0];
    if (submit) press(submit);
    return;
  }
}

/** Focuses the field and replaces its text, as typing does. */
export function typeIn(field: FakeElement, text: string) {
  field.focus();
  Reflect.set(FakeElement.prototype, 'value', text, field);
  field.send('input');
}
