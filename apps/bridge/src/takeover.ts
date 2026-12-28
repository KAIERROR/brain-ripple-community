
export const takenOverText = 'The person used this Mac while this step waited, so it was not done. '
  + 'Take a new screenshot or snapshot first, then ask again.';
/** The same for a step that had already started. */
export const cutOffText = 'The person took over this Mac during this step; it may be done in part. '
  + 'Take a new screenshot or snapshot first, then ask again.';
/** The wait ended and the browser was not given back. */
export const notBackText = 'The person has not given the browser back yet, so nothing on this Mac can be used now. '
  + 'Say what you still need and end your work.';

/** A card stays open 15 minutes (contract takeoverMinutes); then some time for the handback. */
export const takeoverWaitMs = 20 * 60_000;

/** The Agent browser, as far as a takeover needs it. */
export interface TakenBrowser {
  /** Drop every ref, read and login list: they are about the screen before. */
  forget(): void;
  /** True when no person has the browser and it was not stopped. */
  free(): Promise<boolean>;
  /** The helper ended: there is nothing left to give back. */
  readonly gone: boolean;
}

export class Takeover {
  readonly #browser: TakenBrowser;
  readonly #waiters = new Set<() => void>();
  #cut = new AbortController();
  #round = 0;
  #waiting = false;
  /** A card of this person waits, as the service said last. */
  #heard = false;
  /** This Bridge's own request; `back`: the helper gave the browser back since. */
  #own: { answer: 'waiting' | 'done' | 'ended'; back: boolean } | undefined;
  #settling = false;

  constructor(browser: TakenBrowser) {
    this.#browser = browser;
  }

  /** A person has the screen, or may have it. */
  get waiting() { return this.#waiting; }
  /** Goes up with every takeover: what was seen or allowed in an earlier round is worth nothing. */
  get round() { return this.#round; }
  /** Aborts when the next takeover begins; already aborted during one. */
  get signal() { return this.#cut.signal; }

  /** This Bridge asks the person to take over. False: a takeover is going on already. */
  begin() {
    if (this.#waiting) return false;
    this.#own = { answer: 'waiting', back: false };
    this.#start();
    return true;
  }

  /** How this Bridge's own request ended. 'refused': no card was shown, so no person was asked. 'ended': cancelled,
   *  expired or not known. */
  answered(how: 'refused' | 'done' | 'ended') {
    if (!this.#own) return;
    if (how === 'refused' && !this.#heard) {
      this.#end();
      return;
    }
    this.#own.answer = how === 'done' ? 'done' : 'ended';
    void this.#settle();
  }

  /** Every heartbeat: does a card of this person wait? An answer from before this Bridge's own card cannot end it. */
  heard(waits: boolean) {
    this.#heard = waits;
    if (waits && !this.#waiting) this.#start();
    void this.#settle();
  }

  /** The helper's lock_all: a person gave the browser back. A stop says it too; then `free` still says no. */
  back() {
    if (this.#own) this.#own.back = true;
    void this.#settle();
  }

  /** The connection to the helper ended. */
  ended() {
    void this.#settle();
  }

  /** Waits for the end of the takeover. False when it took longer than `limitMs`; rejects when `signal` aborts. */
  over(signal: AbortSignal, limitMs = takeoverWaitMs) {
    return new Promise<boolean>((resolve, reject) => {
      if (signal.aborted) { reject(new Error('stopped')); return; }
      if (!this.#waiting) { resolve(true); return; }
      const stop = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        this.#waiters.delete(done);
      };
      const done = () => { stop(); resolve(true); };
      const aborted = () => { stop(); reject(new Error('stopped')); };
      const timer = setTimeout(() => { stop(); resolve(false); }, limitMs);
      this.#waiters.add(done);
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  #start() {
    this.#waiting = true;
    this.#round += 1;
    this.#browser.forget();
    this.#cut.abort();
  }

  #end() {
    this.#own = undefined;
    this.#waiting = false;
    this.#cut = new AbortController();
    for (const go of [...this.#waiters]) go();
  }

  /** May the Bridge go on? Not while a card waits, nor after a 「done」 without the handback. */
  #ready() {
    if (!this.#waiting || this.#heard) return false;
    if (!this.#own) return true;
    return this.#own.answer === 'ended' || (this.#own.answer === 'done' && (this.#own.back || this.#browser.gone));
  }

  /** Asked again on every heartbeat, event and answer until the helper is free. */
  async #settle() {
    if (this.#settling || !this.#ready()) return;
    this.#settling = true;
    try {
      if (await this.#browser.free() && this.#ready()) this.#end();
    } finally {
      this.#settling = false;
    }
  }
}

