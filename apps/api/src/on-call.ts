/** Rough totals over the workspaces of one retry. Only numbers: no id, no name and no content. */
export interface OnCallNotice {
  /** Workspaces with something that has gone on for too long (UnfinishedNotices), or with a counted object. */
  workspaces: number;
  /** Objects of these workspaces whose failed rounds in a row are counted. */
  objects: number;
  longestWaitMs: number;
}
export type NotifyOnCall = (notice: OnCallNotice) => void | Promise<void>;

type Send = (url: string, init: RequestInit) => Promise<Response>;
export interface OnCallOptions {
  log?: (message: string) => void;
  /** Tests only: takes the requests, so that none leaves the machine. Default fetch. */
  send?: Send;
  /** Tests only: milliseconds that only go forward. */
  now?: () => number;
  /** Tests only: calls `run` after `ms`. Default a timer that does not keep the process running. */
  later?: (run: () => void, ms: number) => void;
  /** Tests only. Default 5 seconds. */
  timeoutMs?: number;
}

const setting = 'ON_CALL_WEBHOOK_URL';
const webhookPath = '/api/webhooks/';
/** Two parts of the path come after it, an id and a key, and neither is empty. */
const webhookPathname = /^\/api\/webhooks\/[^/]+\/[^/]+$/;
const minuteMs = 60_000;
/** The shortest time from a notice that was taken to the next one of the same process. */
const everyMs = 5 * minuteMs;
/** The longest time until a notice that could not be sent is tried again. */
const longestRetryMs = 30 * minuteMs;

/**
 * Reads ON_CALL_WEBHOOK_URL: undefined when it is unset or blank. After parsing, the scheme, the host, the user name and
 * password, the port and the path are checked; a query, a fragment, and whether the id and the key are real are not. A
 * value that fails a check stops the server; the message says what the setting must be and does not hold the value, whose
 * path ends with a key.
 */
export function onCallUrl(value: string | undefined): URL | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(setting + ' must be a complete URL');
  }
  if (url.protocol !== 'https:') throw new Error(setting + ' must start with https:');
  if (url.hostname !== 'discord.com') throw new Error(setting + ' must have the host discord.com');
  if (url.username !== '' || url.password !== '') throw new Error(setting + ' must have no user name and no password');
  if (url.port !== '') throw new Error(setting + ' must have no port');
  if (!webhookPathname.test(url.pathname)) throw new Error(setting + ' must have a path of ' + webhookPath + ', an id and a key');
  return url;
}

/** What serverSecrets adds of the setting: the whole address, and the id and the key on their own, for a text that holds
 *  only one of them. It leaves out those that are shorter than minExactLength. */
export function onCallSecrets(value: string | undefined): string[] {
  const url = onCallUrl(value);
  return url && value ? [value.trim(), ...url.pathname.slice(webhookPath.length).split('/')] : [];
}

const counted = (count: number, one: string) => String(count) + ' ' + one + (count === 1 ? '' : 's');

/** The whole text of a notice. It also has to be true of changes that could not be read, and of numbers that are too high or
 *  too low. The API log says more, but an object that is counted may have no alert line of its own: that takes
 *  `alertAfterRounds` failed rounds in a row. */
export function onCallText({ workspaces, objects, longestWaitMs }: OnCallNotice) {
  const minutes = Math.floor(longestWaitMs / minuteMs);
  return 'Permission changes are not going through, or it is not known whether they are: about ' + counted(workspaces, 'workspace')
    + ', about ' + counted(objects, 'object') + ' counted one by one, longest wait about ' + counted(minutes, 'minute')
    + '. For more than these rough numbers, see "[authz] alert:" in the API log.';
}

/** How long a refusal asks to wait, whatever its status is. 0 when it does not say, and for a value that is no number of
 *  seconds or is longer than `longestRetryMs`. A value below 0 is kept: the own wait is always longer. */
function retryAfterMs(response: Response) {
  const ms = Number(response.headers.get('retry-after') ?? '') * 1000;
  return ms <= longestRetryMs ? ms : 0;
}

/**
 * Sends notices to the webhook, one at a time: the first at once, and after one that was taken, at most one every five
 * minutes. Of what waits it keeps only the newest totals. A notice that could not be sent is tried again after 1, 2, 4 and
 * so on up to 30 minutes, or later when the refusal asks for it (retryAfterMs), unless newer totals took its place. One
 * that the webhook kept but did not answer in time may be sent again. All of it is only in memory: when the process ends, no
 * wait is kept and what was not sent is not sent later; its alert lines were logged before.
 */
class OnCallChannel {
  private readonly url: string;
  private readonly log: (message: string) => void;
  private readonly send: Send;
  private readonly now: () => number;
  private readonly later: (run: () => void, ms: number) => void;
  private readonly timeoutMs: number;
  private latest: OnCallNotice | undefined;
  /** A request or a wait is under way; it looks at `latest` when it ends. */
  private isBusy = false;
  private notBefore = Number.NEGATIVE_INFINITY;
  private failures = 0;

  constructor(url: URL, options: OnCallOptions) {
    const target = new URL(url);
    // Discord documents that without it, a message that is not saved does not return an error.
    target.searchParams.set('wait', 'true');
    this.url = target.href;
    this.log = options.log ?? ((message) => { console.warn(message); });
    this.send = options.send ?? ((address, init) => fetch(address, init));
    this.now = options.now ?? (() => performance.now());
    this.later = options.later ?? ((run, ms) => { setTimeout(run, ms).unref(); });
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  /** Never throws and does not wait for the request. */
  notify(notice: OnCallNotice) {
    this.latest = notice;
    this.next();
  }

  private next() {
    if (this.isBusy || !this.latest) return;
    this.isBusy = true;
    const wait = this.notBefore - this.now();
    if (wait > 0) {
      this.later(() => {
        this.isBusy = false;
        this.next();
      }, wait);
      return;
    }
    const notice = this.latest;
    this.latest = undefined;
    void this.deliver(notice);
  }

  private async deliver(notice: OnCallNotice) {
    const failure = await this.post(onCallText(notice));
    if (failure) {
      this.latest ??= notice;
      const own = Math.min(minuteMs * 2 ** this.failures, longestRetryMs);
      const wait = Math.max(own, failure.retryAfterMs);
      this.failures += 1;
      this.notBefore = this.now() + wait;
      this.log('[on-call] a notice could not be sent (' + failure.reason + '); it is tried again in '
        + counted(Math.ceil(wait / minuteMs), 'minute'));
    } else {
      this.failures = 0;
      this.notBefore = this.now() + everyMs;
    }
    this.isBusy = false;
    this.next();
  }

  /** Undefined once the webhook took the text. The reason of a failure holds nothing of the error itself, whose text can
   *  hold the address. */
  private async post(content: string): Promise<{ reason: string; retryAfterMs: number } | undefined> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      const response = await this.send(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        // A redirect is a failure: the text goes only to the address that was checked.
        redirect: 'manual',
        signal,
      });
      // The body of the answer is not read.
      void response.body?.cancel().catch(() => undefined);
      return response.ok ? undefined : { reason: 'status ' + String(response.status), retryAfterMs: retryAfterMs(response) };
    } catch {
      return { reason: signal.aborted ? 'timed out' : 'could not connect', retryAfterMs: 0 };
    }
  }
}

/** Where the retry of permission changes hands its notices over; undefined while ON_CALL_WEBHOOK_URL is unset or
 *  blank, and then on-call is told only in the log. */
export function onCallNotifier(value: string | undefined, options: OnCallOptions = {}): NotifyOnCall | undefined {
  const url = onCallUrl(value);
  if (!url) return undefined;
  const channel = new OnCallChannel(url, options);
  return (notice) => { channel.notify(notice); };
}

