// A page for tests that need the real app to run (effects, presses, a session that ends), not one rendered string.
// The repository has no browser DOM for unit tests; this is the small part of one that React asks for. Tests only.
import { vi } from 'vitest';

type Handler = (event: object) => void;

class PageNode {
  readonly childNodes: PageNode[] = [];
  parentNode: PageNode | null = null;
  readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty: () => undefined };
  private readonly handlers = new Set<{ type: string; run: Handler; capture: boolean }>();

  constructor(readonly nodeType: number, readonly nodeName: string, readonly ownerDocument: PageNode | null, public nodeValue = '') {}

  get tagName() { return this.nodeName; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): PageNode | null {
    const among = this.parentNode?.childNodes ?? [];
    return among[among.indexOf(this) + 1] ?? null;
  }
  /** A <select>'s choices: React marks the chosen one. */
  get options(): PageNode[] { return this.all(node => node.nodeName === 'OPTION'); }
  get textContent(): string { return this.nodeType === 1 ? this.childNodes.map(node => node.textContent).join('') : this.nodeValue; }
  set textContent(text: string) {
    for (const node of [...this.childNodes]) this.removeChild(node);
    if (text) this.appendChild(new PageNode(3, '#text', this.ownerDocument, text));
  }

  insertBefore(node: PageNode, before: PageNode | null) {
    node.parentNode?.removeChild(node);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node: PageNode) { return this.insertBefore(node, null); }
  removeChild(node: PageNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  contains(node: PageNode | null): boolean { return node !== null && (node === this || this.contains(node.parentNode)); }

  setAttribute(name: string, value: unknown) { this.attributes.set(name, String(value)); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  focus() { /* nothing is focused */ }
  scrollIntoView() { /* nothing scrolls */ }
  scrollTo() { /* nothing scrolls */ }
  querySelector() { return null; }
  querySelectorAll() { return []; }

  addEventListener(type: string, run: Handler, options?: boolean | { capture?: boolean }) {
    this.handlers.add({ type, run, capture: typeof options === 'object' ? options.capture ?? false : options ?? false });
  }
  removeEventListener(type: string, run: Handler) {
    for (const handler of this.handlers) if (handler.type === type && handler.run === run) this.handlers.delete(handler);
  }
  /** Runs this node's handlers, then (unless capturing) those of the nodes around it, as a browser does. */
  send(event: { type: string }, capture: boolean) {
    for (const handler of [...this.handlers]) if (handler.type === event.type && handler.capture === capture) handler.run(event);
    this.parentNode?.send(event, capture);
  }

  all(wanted: (node: PageNode) => boolean): PageNode[] {
    return this.childNodes.flatMap(node => [...(wanted(node) ? [node] : []), ...node.all(wanted)]);
  }
  /** Everything a person could read or have read out: the text and the attributes (title, aria-label, value). */
  get shown(): string {
    if (this.nodeType !== 1) return this.nodeType === 3 ? this.nodeValue : '';
    return [...this.attributes.values(), ...this.childNodes.map(node => node.shown)].join(' ');
  }
}

/** React asks whether the focused element is one of these; no page here has any. */
class Frame { readonly contentWindow = null; }

/**
 * Puts a browser's window, document and storage in place and gives the element to render into. Call it before
 * importing react-dom/client: React looks for a page when it loads.
 */
export function openPage(hash: string) {
  const document = Object.assign(new PageNode(9, '#document', null), { title: '', visibilityState: 'visible', getElementById: () => null });
  const element = (name: string) => new PageNode(1, name.toUpperCase(), document);
  const body = document.appendChild(element('html')).appendChild(element('body'));
  const root = body.appendChild(element('div'));
  const location = { pathname: '/', search: '', hash, origin: 'http://localhost', host: 'localhost', protocol: 'http:' };
  const history = {
    /** Puts another address in place of this one, read from where the page is now; as in a browser, no hashchange follows. */
    replaceState(_state: unknown, _unused: string, address: string) {
      const next = new URL(address, location.origin + location.pathname + location.search + location.hash);
      Object.assign(location, { pathname: next.pathname, search: next.search, hash: next.hash });
    },
  };
  const window = Object.assign(new PageNode(0, '#window', null), {
    document, HTMLIFrameElement: Frame, matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
    location, history,
  });
  Object.assign(document, {
    // A browser that knows the input event, which is how React hears typing.
    oninput: null,
    body, documentElement: body.parentNode, defaultView: window, activeElement: body, createElement: element,
    createElementNS: (_space: string, name: string) => element(name),
    createTextNode: (text: string) => new PageNode(3, '#text', document, text),
    createComment: (text: string) => new PageNode(8, '#comment', document, text),
  });
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); },
    removeItem: (key: string) => { kept.delete(key); },
  };
  for (const [name, value] of Object.entries({ window, document, localStorage: storage, sessionStorage: storage })) vi.stubGlobal(name, value);
  const formNamed = (name: string) => {
    const [form] = root.all(node => node.nodeName === 'FORM' && node.getAttribute('aria-label') === name);
    if (!form) throw new Error(`no form named ${name}`);
    const [button] = form.all(node => node.nodeName === 'BUTTON' && node.getAttribute('type') === 'submit');
    return { form, canSend: button !== undefined && !button.hasAttribute('disabled') };
  };

  return {
    root: root as unknown as Element,
    /** The text and attributes on the page now. */
    shown: () => root.shown,
    /** The part of the address from the # on; empty when there is none. */
    hash: () => location.hash,
    /** Presses the button with exactly this name (its text or its aria-label). */
    press(name: string) {
      const found = root.all(node => node.nodeName === 'BUTTON' && [node.textContent.trim(), node.getAttribute('aria-label')].includes(name));
      const [button] = found;
      if (!button || found.length > 1) throw new Error(`${String(found.length)} buttons named ${name}`);
      const event = { type: 'click', target: button, button: 0, bubbles: true, timeStamp: Date.now(), preventDefault: () => undefined, stopPropagation: () => undefined };
      button.send(event, true);
      button.send(event, false);
    },
    /** Picks the choice with this value in the page's only list, as a person does. */
    choose(value: string) {
      const found = root.all(node => node.nodeName === 'SELECT');
      const [list] = found;
      if (!list || found.length > 1) throw new Error(`${String(found.length)} lists`);
      if (!list.options.some(option => option.getAttribute('value') === value)) throw new Error(`no choice ${value}`);
      const event = { type: 'change', target: Object.assign(list, { value }), bubbles: true, timeStamp: Date.now() };
      list.send(event, true);
      list.send(event, false);
    },
    /** Fills in the text field with this label, as typing does. */
    fill(label: string, value: string) {
      const found = root.all(node => node.nodeName === 'LABEL' && node.textContent.trim() === label)
        .flatMap(node => node.all(inner => inner.nodeName === 'INPUT' || inner.nodeName === 'TEXTAREA'));
      const [field] = found;
      if (!field || found.length > 1) throw new Error(`${String(found.length)} fields labelled ${label}`);
      const event = { type: 'input', target: Object.assign(field, { type: 'text', value }), bubbles: true, timeStamp: Date.now() };
      field.send(event, true);
      field.send(event, false);
    },
    /** Whether the form with this name has a send button that is on. */
    canSend: (name: string) => formNamed(name).canSend,
    /** Sends the form with this name; as in a browser, not while its send button is off. */
    submit(name: string) {
      const { form, canSend } = formNamed(name);
      if (!canSend) return;
      const event = { type: 'submit', target: form, bubbles: true, timeStamp: Date.now(), preventDefault: () => undefined, stopPropagation: () => undefined };
      form.send(event, true);
      form.send(event, false);
    },
    /** The list with this name. No page here has a layout: `content` says how high the list is each time, and `height` how much of it shows. */
    layOut(name: string, content: (list: { textContent: string }) => number, height: number) {
      const found = root.all(node => node.nodeName === 'OL' && node.getAttribute('aria-label') === name);
      const [list] = found;
      if (!list || found.length > 1) throw new Error(`${String(found.length)} lists named ${name}`);
      let top = 0;
      Object.defineProperties(list, {
        scrollHeight: { get: () => content(list) },
        clientHeight: { get: () => height },
        // As in a browser: never past the end.
        scrollTop: { get: () => top, set: (to: number) => { top = Math.max(0, Math.min(to, content(list) - height)); } },
      });
      return list as unknown as Element;
    },
    /** Goes to another address in the app (#/…), as following a link does. */
    go(next: string) {
      window.location.hash = next;
      window.send({ type: 'hashchange' }, false);
    },
    /** Comes back to the page from another window: what is read again on return is read now. */
    comeBack() { window.send({ type: 'focus' }, false); },
  };
}
