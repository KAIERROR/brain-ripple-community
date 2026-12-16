import { z } from 'zod';

export const fillField = z.enum(['username', 'password', 'totp']);
export type FillField = z.infer<typeof fillField>;

/** What the model may send. Strict: any extra key (value, password, text …) is refused, never ignored. */
export const safeFillRequest = z.strictObject({
  tab_id: z.string().min(1).max(200),
  /** `<document>:<element>`: the helper takes it apart and fills only in that document (E-12). */
  field_ref: z.string().regex(/^[1-9][0-9]{0,14}:[0-9]{1,15}$/),
  item_id: z.uuid(),
  field: fillField,
});
export type SafeFillRequest = z.infer<typeof safeFillRequest>;

/** The helper's answers (VaultFillOutcome in VaultFill.swift); keep the two lists the same. */
export const fillOutcome = z.enum([
  'filled', 'bad_request', 'not_found', 'origin_mismatch', 'no_second_factor', 'field_gone', 'field_mismatch', 'fill_failed',
]);
export type FillOutcome = z.infer<typeof fillOutcome>;
const helperAnswer = z.strictObject({ outcome: fillOutcome });

/** The signed helper's only operation: one JSON request in, one JSON answer out. */
export interface VaultHelper { fill(request: string): Promise<string> }

/** The only tools (agent-browser-tools.ts) a closed tab still takes: enough to press 「登入」 or to leave, nothing that reads or types. */
export const filledTabTools: readonly string[] = ['click', 'fill_login', 'navigate', 'close_tab'];

/** Outcomes after which text may be in the page. `fill_failed` counts: the helper cannot tell how far it got. */
const mayHaveTyped: readonly FillOutcome[] = ['filled', 'fill_failed'];

interface Tab {
  filled: boolean;
  /** Password and code fills in progress. */
  running: number;
  /** A new document arrived during a fill; it counts once the fill turns out to have typed nothing. */
  replaced: boolean;
  /** The newest document known when the tab was closed: only a later one opens it. */
  sealed: number;
  /** Goes up each time the tab is closed to reading: a read that began before is dropped (epoch). */
  fills: number;
}

export class SafeFill {
  readonly #helper: VaultHelper;
  readonly #tabs = new Map<string, Tab>();

  constructor(helper: VaultHelper) {
    this.#helper = helper;
  }

  async fill(input: unknown): Promise<{ outcome: FillOutcome }> {
    const parsed = safeFillRequest.safeParse(input);
    if (!parsed.success) return { outcome: 'bad_request' };
    const { tab_id: tabId, field_ref: fieldRef, item_id: itemId, field } = parsed.data;
    const tab = this.#tabs.get(tabId);
    if (!tab) return { outcome: 'bad_request' };
    const request = JSON.stringify({ op: 'fill', itemId, field, tabId, fieldRef });
    if (field === 'username') return { outcome: await this.#ask(request) };
    // Before the request, not after: a read at the same moment must not see the field as it fills.
    tab.running += 1;
    tab.fills += 1;
    tab.sealed = Math.max(tab.sealed, Number(fieldRef.split(':')[0]));
    const outcome = await this.#ask(request);
    tab.running -= 1;
    if (mayHaveTyped.includes(outcome)) {
      tab.filled = true;
      tab.replaced = false;
    } else if (tab.replaced && tab.running === 0) {
      tab.filled = false;
      tab.replaced = false;
    }
    return { outcome };
  }

  async #ask(request: string): Promise<FillOutcome> {
    try {
      return helperAnswer.parse(JSON.parse(await this.#helper.fill(request))).outcome;
    } catch {
      // A crash, a timeout or an answer with anything extra in it. The error text is dropped: it could quote the answer.
      return 'fill_failed';
    }
  }

  closed(tabId: string): boolean {
    const tab = this.#tabs.get(tabId);
    return !tab || tab.filled || tab.running > 0;
  }

  allows(tool: string, tabId: string): boolean {
    return !this.closed(tabId) || filledTabTools.includes(tool);
  }

  /** Changes when the tab is closed to reading: compare before and after a read. */
  epoch(tabId: string): number {
    return this.#tabs.get(tabId)?.fills ?? -1;
  }


  /** A tab appeared, showing document `doc`. `filled`: it was there before this Bridge connected. */
  added(tabId: string, filled: boolean, doc: number) {
    if (!this.#tabs.has(tabId)) this.#tabs.set(tabId, { filled, running: 0, replaced: false, sealed: filled ? doc : 0, fills: 0 });
  }

  /** Its main document was replaced by `doc`. While a fill runs nobody knows which document gets the text: it stays closed. */
  replaced(tabId: string, doc: number) {
    const tab = this.#tabs.get(tabId);
    if (!tab || doc <= tab.sealed) return;
    if (tab.running === 0) tab.filled = false;
    else tab.replaced = true;
  }

  /** The helper locked it: a person used the browser (D-6), or a closed tab opened this one. `doc`: what it shows. */
  locked(tabId: string, doc: number) {
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    tab.filled = true;
    tab.replaced = false;
    tab.sealed = Math.max(tab.sealed, doc);
    tab.fills += 1;
  }

  /** The tab is gone. */
  removed(tabId: string) {
    this.#tabs.delete(tabId);
  }
}
