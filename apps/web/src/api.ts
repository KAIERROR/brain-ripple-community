import { attachmentLimitMessages } from '@brain-ripple/contracts/attachments';
import { googleRedirect, joinNoticeRequired, sessionView } from '@brain-ripple/contracts/auth';
import { keyRefusalMessages } from '@brain-ripple/contracts/chat';
import { computerUseElsewhereText, computerUseRunningText, desktopOnlyApproveText } from '@brain-ripple/contracts/desktop';
import { isTauri } from '@tauri-apps/api/core';
import { DesktopMismatch, desktopInvoke } from './desktop-ipc.tsx';
import {
  decisionPage, decisionRecord, graphListQuery, graphStatusPatch,
  workGraph, workItemPage, workItemRecord,
} from '@brain-ripple/contracts/work-graph';
import type { DecisionStatus, WorkStatus } from '@brain-ripple/contracts/work-graph';

const resource = {
  work: '/api/work-items',
  decisions: '/api/decisions',
};

export class ApiFailure extends Error {
  constructor(readonly status: number, override?: Readonly<Record<number, string>>, readonly code?: string,
    readonly body?: unknown) {
    const messages: Readonly<Record<number, string>> = {
      400: '請檢查填寫的資料後再試一次。',
      401: '登入已失效，請重新登入。',
      403: '你沒有執行這項操作的權限。',
      404: '找不到這筆資料。請重新整理後再試。',
      409: '目前狀態無法執行這項變更。請重新整理後再試。',
      413: '內容太長，請縮短後再試。',
      429: '發太快了，請稍等幾秒。',
      // A 503 on any read or write: busy (e.g. permissions still syncing). Only signing in means Google is not set up.
      503: '服務暫時忙碌，請稍後再試。',
      ...override,
    };
    super(messages[status] ?? '服務暫時無法處理請求，請稍後再試。');
  }
}

let unauthorized: (() => void) | undefined;

/** Register the expired-session handler; returns the unregister function. */
export function onUnauthorized(handler: () => void) {
  unauthorized = handler;
  return () => { if (unauthorized === handler) unauthorized = undefined; };
}

/** The error for a failed response; a 401 also tells the registered handler first. Use for every API fetch. */
export function apiFailure(status: number, messages?: Readonly<Record<number, string>>, code?: string, body?: unknown) {
  if (status === 401) unauthorized?.();
  return new ApiFailure(status, messages, code, body);
}

/** The error.code of a failed response's JSON body (the server's { error: { code, message } }), if any. */
export async function errorCode(response: Response) {
  try {
    const body = await response.clone().json() as { error?: { code?: unknown } } | null;
    return typeof body?.error?.code === 'string' ? body.error.code : undefined;
  } catch {
    return undefined;
  }
}

/** A refused upload: over an upload limit it says which one (attachmentLimitMessages), else the messages by status. */
export async function uploadFailure(response: Response, messages: Readonly<Record<number, string>>) {
  const code = await errorCode(response);
  const limit = code === 'UPLOAD_LIMIT_MEMBER' || code === 'UPLOAD_LIMIT_WORKSPACE' ? attachmentLimitMessages[code] : undefined;
  return apiFailure(response.status, limit ? { ...messages, [response.status]: limit } : messages, code);
}

/** The server's own sentence of a failed response, only when it is one of `known`: other server text is never shown. */
export async function knownSentence(response: Response, known: ReadonlySet<string>) {
  try {
    const body = await response.json() as { error?: { message?: unknown } };
    const sentence = body.error?.message;
    return typeof sentence === 'string' && known.has(sentence) ? sentence : undefined;
  } catch {
    return undefined;
  }
}

export const approveRefusals: readonly string[] = [desktopOnlyApproveText, computerUseElsewhereText];

/** Sentences of the server's that say why a request was refused, shown on every screen instead of its own 400 text. */
const shownRefusals: ReadonlySet<string> = new Set([computerUseRunningText, ...Object.values(keyRefusalMessages)]);

/** 409 SENT_DIFFERENTLY (apps/api http.ts): about the message that was sent, so never a screen's own 409 text. */
export const sentDifferentlyText = '這則訊息之前可能已經送到，系統無法確認是不是同一則，這次沒有再送。請先看對話裡有沒有；確定要再送一次，再按送出。';

export async function refusalMessages(response: Response, messages?: Readonly<Record<number, string>>) {
  if (response.status === 409 && await errorCode(response) === 'SENT_DIFFERENTLY') return { ...messages, 409: sentDifferentlyText };
  if (response.status !== 400) return messages;
  const said = await knownSentence(response.clone(), shownRefusals);
  return said === undefined ? messages : { ...messages, 400: said };
}

/** Allowing a tool for the conversation, when the server says 400 with no reason: it could not make the grant, so it undid the
 *  whole answer (computer-use.ts makeMcpGrant). Nothing was done and the card still waits. */
export const toolNotAllowed = (scope: string | undefined) => scope === 'conversation_tool'
  ? { 400: '沒有允許成功，這一步還沒做。這張卡還在等你，請改按卡片上的其他按鈕。' } : undefined;

export class RateLimited extends ApiFailure {
  readonly retryAt: number;
  /** `read`: a read that was still limited after its retries (wording for reading, not sending). */
  constructor(waitMs: number, now = Date.now(), read = false) {
    const seconds = Math.max(1, Math.ceil(waitMs / 1000));
    super(429, { 429: read ? `讀取太頻繁，請 ${String(seconds)} 秒後重新整理。` : `操作太頻繁，${String(seconds)} 秒後可以再送。` });
    this.retryAt = now + seconds * 1000;
  }
}

export const readRetries = { times: 3, totalMs: 10_000 };

/** How long a 429 asks to wait: Retry-After in seconds or as a date; without it 2 s, then doubling. */
export function retryDelay(header: string | null, attempt: number, now = Date.now()) {
  const value = header?.trim() ?? '';
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = value ? Date.parse(value) : Number.NaN;
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return 2000 * 2 ** attempt;
}

export const timing = { wait: (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); }) };

export const noticeRequired = new EventTarget();

async function watchNotice(response: Response) {
  if (response.status !== 403) return;
  const body = await response.clone().json().catch(() => null) as { error?: { code?: unknown } } | null;
  if (body?.error?.code === joinNoticeRequired) noticeRequired.dispatchEvent(new Event('required'));
}

export const unavailableRetryMs = 500;

async function retryableUnavailable(response: Response) {
  if (response.status !== 503) return false;
  try {
    const body = await response.clone().json() as { error?: { retryable?: unknown } } | null;
    return body?.error?.retryable === true;
  } catch {
    return false;
  }
}

export async function fetchWithLimits(path: string, init: RequestInit): Promise<Response> {
  const read = (init.method ?? 'GET').toUpperCase() === 'GET';
  let waited = 0;
  let unavailableRetried = false;
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(path, init);
    await watchNotice(response);
    if (read && !unavailableRetried && await retryableUnavailable(response)) {
      unavailableRetried = true;
      await timing.wait(unavailableRetryMs);
      attempt -= 1;
      continue;
    }
    if (response.status !== 429) return response;
    const delay = retryDelay(response.headers.get('Retry-After'), attempt);
    if (!read) throw new RateLimited(delay);
    if (attempt >= readRetries.times || waited + delay > readRetries.totalMs) throw new RateLimited(delay, Date.now(), true);
    waited += delay;
    await timing.wait(delay);
  }
}

/** The server's own sentence for a refusal (error.message), for the calls that show it as it is. */
async function errorText(response: Response) {
  const body = await response.clone().json().catch(() => null) as { error?: { message?: unknown } } | null;
  const text = body?.error?.message;
  return typeof text === 'string' && text.trim() ? text : undefined;
}

export async function request(
  path: string, body?: object, method = body ? 'POST' : 'GET', messages?: Readonly<Record<number, string>>,
  worded: readonly (number | string)[] = [], signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetchWithLimits(path, {
    ...(signal && { signal }),
    credentials: 'include',
    cache: 'no-store',
    method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const known = await refusalMessages(response, messages);
    const text = worded.length > 0 ? await errorText(response) : undefined;
    const said = text !== undefined && (worded.includes(response.status) || (response.status === 400 && worded.includes(text))) ? text : undefined;
    const code = await errorCode(response);
    throw apiFailure(response.status, said ? { ...known, [response.status]: said } : known, code, code === undefined ? undefined : await response.json());
  }
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) as unknown : null;
}

async function listAll<Item>(path: string, parse: (value: unknown) => { items: Item[]; next_after: string | null }) {
  const items: Item[] = [];
  let after: string | null = null;
  do {
    const query = graphListQuery.parse({ limit: 100, ...(after && { after }) });
    const search = new URLSearchParams({ limit: String(query.limit) });
    if (query.after) search.set('after', query.after);
    const page = parse(await request(path + '?' + search.toString()));
    if (after && page.next_after === after) throw new Error('List cursor did not advance');
    items.push(...page.items);
    after = page.next_after;
  } while (after);
  return items;
}

export async function getUser() {
  return (await getSession()).user;
}

export async function getSession() {
  const view = sessionView.parse(await request('/api/auth/get-session'));
  const tenantId = view?.session.activeOrganizationId ?? undefined;
  return { signedIn: Boolean(view), user: tenantId ? view?.user : undefined, tenantId };
}

export type SignInProvider = 'google' | 'github';

/** Signing in answers 503 when this environment has no Google sign-in set up. */
export const signInMessages = { 503: '此環境尚未設定 Google 登入，請聯絡主要管理員。' } as const;
/** …and GitHub's own 503 (LOGIN_PROVIDER_UNAVAILABLE) when GitHub is not set up. */
export const githubSignInMessages = { 503: '此環境尚未設定 GitHub 登入，請改用 Google 登入或聯絡主要管理員。' } as const;

const providerKey = 'br-sign-in-provider';

function rememberSignInProvider(provider: SignInProvider): void {
  try {
    sessionStorage.setItem(providerKey, provider);
  } catch {
    // No storage in this tab: a refused sign-in gets the plain explanation.
  }
}

/** The provider of the sign-in that just came back, once; undefined when unknown. */
export function takeSignInProvider(): SignInProvider | undefined {
  try {
    const kept = sessionStorage.getItem(providerKey);
    sessionStorage.removeItem(providerKey);
    return kept === 'google' || kept === 'github' ? kept : undefined;
  } catch {
    return undefined;
  }
}

export class DesktopSignInFailed extends Error {}

export const desktopSignInText = '已在瀏覽器開啟 Google 登入。登入後按「登入桌面版」，就會回到這個視窗。';

export const desktopGithubText = '桌面版目前只能用 Google 登入；要用 GitHub，請在瀏覽器開啟網頁版登入。';

/** What the sign-in buttons show when signing in did not start. */
export function signInProblem(problem: unknown) {
  return problem instanceof ApiFailure || problem instanceof DesktopSignInFailed || problem instanceof DesktopMismatch
    ? problem.message : '目前無法登入，請稍後再試。';
}

export async function signIn(returnPath = '/', provider: SignInProvider = 'google'): Promise<'browser' | 'google'> {
  if (isTauri()) {
    if (provider !== 'google') throw new DesktopSignInFailed(desktopGithubText);
    await desktopInvoke('desktop_login_start').catch((problem: unknown) => {
      if (problem instanceof Error) throw problem;
      throw new DesktopSignInFailed(typeof problem === 'string' && problem ? problem : '無法開啟瀏覽器登入。');
    });
    return 'browser';
  }
  const back = new URL(returnPath.startsWith('/') && !returnPath.startsWith('//') ? returnPath : '/', window.location.origin);
  const redirect = googleRedirect.parse(await request('/api/auth/sign-in/social', {
    provider, callbackURL: back.origin === window.location.origin ? back.href : window.location.origin,
  }, 'POST', provider === 'github' ? githubSignInMessages : signInMessages));
  rememberSignInProvider(provider);
  window.location.assign(redirect.url);
  return 'google';
}

export async function signOut() {
  await request('/api/auth/sign-out', {});
}

export async function listWorkspace() {
  const [work, decisions] = await Promise.all([
    listAll(resource.work, value => workItemPage.parse(value)),
    listAll(resource.decisions, value => decisionPage.parse(value)),
  ]);
  return { work, decisions };
}

export async function addWork(input: unknown) {
  return workItemRecord.parse(await request(resource.work, workGraph['work-items'].input.parse(input)));
}

export async function addDecision(input: unknown) {
  return decisionRecord.parse(await request(resource.decisions, workGraph.decisions.input.parse(input)));
}

export async function changeWork(id: string, status: WorkStatus) {
  const body = graphStatusPatch.parse({ status });
  return workItemRecord.parse(await request(resource.work + '/' + encodeURIComponent(id) + '/status', body, 'PATCH'));
}

export async function changeDecision(id: string, status: DecisionStatus, supersededBy?: string) {
  const body = graphStatusPatch.parse({ status, superseded_by: supersededBy });
  return decisionRecord.parse(await request(resource.decisions + '/' + encodeURIComponent(id) + '/status', body, 'PATCH'));
}

export async function reloadWork(id: string) {
  return workItemRecord.parse(await request(resource.work + '/' + encodeURIComponent(id)));
}

export async function reloadDecision(id: string) {
  return decisionRecord.parse(await request(resource.decisions + '/' + encodeURIComponent(id)));
}
