import { randomBytes } from 'node:crypto';
import type { BridgeEvent, StepReason, StepState, StepStateEvent } from '@brain-ripple/contracts/bridge';

/** May the tool run? A refusal explicitly selects a public reason code or leaves the code out of the event. */
export type ToolDecision = { allow: true; reason: '' } | { allow: false; reason: string; code: StepReason | undefined };

type StepEvent = Extract<BridgeEvent, { type: 'step' }>;
type Change = Omit<StepStateEvent, 'type' | 'step_id'>;
interface Step { id: string; sent: Promise<unknown>; last: Change }

const ended = new Set<StepState>(['done', 'denied', 'failed', 'interrupted']);
const nothing = () => undefined;

/** The end of a run waits this long at most for the last states: the answer matters more. */
export const stepFlushMs = 5000;

/**
 * The steps of one run, by the engine's own number of the tool call, and where each one stands. Whoever hears of a call
 * first makes its step (Claude's check can run before the message that names the tool), but in a Claude run only the query check
 * makes a web search step. Everything goes out in one line, so a state never leaves before its step. Only fixed words go
 * out: never what the tool was given or gave back.
 */
export class StepStates {
  readonly #emit: (events: BridgeEvent[]) => Promise<unknown>;
  readonly #log: (message: string) => void;
  readonly #steps = new Map<string, Step>();
  #line: Promise<unknown> = Promise.resolve();

  constructor(emit: (events: BridgeEvent[]) => Promise<unknown>, log: (message: string) => void = message => { console.warn(message); }) {
    this.#emit = emit;
    this.#log = log;
  }

  /** Settles when the step was sent; rejects when it could not be, as sending a step always did. A call without a number
   *  gets a step that never has a state. A known call keeps its step, unless the caller says again: a web search sends a
   *  new one when the first could not be sent. */
  open(key: string | undefined, step: Omit<StepEvent, 'type' | 'step_id'>, again = false): Promise<unknown> {
    if (!key) return this.#next(() => this.#emit([{ type: 'step', ...step }]));
    const known = this.#steps.get(key);
    if (known && !again) return known.sent;
    const id = 'stp_' + randomBytes(8).toString('hex');
    const sent = this.#next(() => this.#emit([{ type: 'step', ...step, step_id: id }]));
    this.#steps.set(key, { id, sent, last: { state: 'running' } });
    return sent;
  }

  /** Never throws and is never waited for: a state that cannot be sent stops neither the tool nor the task. */
  change(key: string | undefined, change: Change) {
    const step = key ? this.#steps.get(key) : undefined;
    if (!step || ended.has(step.last.state) || JSON.stringify(step.last) === JSON.stringify(change)) return;
    step.last = change;
    this.#next(async () => {
      await step.sent;
      await this.#emit([{ type: 'step_state', step_id: step.id, ...change }]);
    }).catch(() => { this.#log('[bridge] a step state was not sent'); });
  }

  /** Before the run ends, so that no state comes after the answer. */
  async flush(limitMs = stepFlushMs) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.#line, new Promise<void>(resolve => { timer = setTimeout(resolve, limitMs); })]);
    clearTimeout(timer);
  }

  #next(send: () => Promise<unknown>) {
    const sent = this.#line.then(send);
    this.#line = sent.catch(nothing);
    return sent;
  }
}
