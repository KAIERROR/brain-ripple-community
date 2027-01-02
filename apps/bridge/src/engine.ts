import { mkdirSync } from 'node:fs';
import { realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { BridgeExecution } from '@brain-ripple/bridge-mock/transport';
import type { accountSummary, ReasoningEffort } from '@brain-ripple/contracts/agents';
import { attachmentFileName } from '@brain-ripple/contracts/attachments';
import { fallbackStickyMs } from '@brain-ripple/contracts/bridge';
import { MemoryId, memoryPinnedNotice } from '@brain-ripple/contracts/memory';
import type { FallbackReason } from '@brain-ripple/contracts/bridge';
import { cutForSending, cutText } from '@brain-ripple/contracts/text';
import type { z } from 'zod';

import { askRun } from './ask-tools.ts';
import type { AskRun } from './ask-tools.ts';
import { blockedFolderText } from './blocked-folder.ts';
import type { BlockedFolder } from './blocked-folder.ts';
import { adoptLeft } from './command-versions.ts';
import { dispatchRun } from './dispatch-tools.ts';
import type { DispatchRun } from './dispatch-tools.ts';
import { noteCurrentFolders } from './folder-lists.ts';
import { NotAllowed, NotNoted } from './folder-use.ts';
import type { Arrival, FolderRun, FolderUse } from './folder-use.ts';
import { folderLog, folderStore, pruneVersions, writableBy, writableFolders } from './folders.ts';
import type { FolderLogNote, StoredFolder } from './folders.ts';
import { whileHolding } from './folders-in-use.ts';
import { githubContext, runGh } from './github.ts';
import type { RunGh } from './github.ts';
import { withdrawnText } from './local-rights.ts';
import { defaultProjectsRoot, otherScopeFolders, privateFolderProblem, pruneScope, scopePaths, sessionStore, unlimited } from './local-scope.ts';
import type { LocalRun, LocalScope, RunLimits, ScopeRoots } from './local-scope.ts';
import { makeTempFolder } from './temp-folders.ts';
import { removeAll } from './version-disk.ts';

type Task = Parameters<BridgeExecution>[0];
type Tools = Parameters<BridgeExecution>[1];
export type Account = z.infer<typeof accountSummary>;
export type LocalEngineId = 'claude' | 'codex';
export type FailureKind = NonNullable<Awaited<ReturnType<BridgeExecution>>['error_kind']>;

export interface LocalEngine {
  id: LocalEngineId;
  detect: () => Promise<Account | null>;
  run: (input: {
    model: string; cwd: string; task: Task; tools: Tools;
    saved?: ReadonlySet<string>;
    local?: LocalRun | undefined;
    denied?: readonly string[] | undefined;
    effort?: ReasoningEffort;
    dispatch?: DispatchRun | undefined;
    /** The questions this task may ask other Agents; only for an engine that takes them. */
    asks?: AskRun | undefined;
  }) => Promise<{ text: string; model: string }>;
  covers?: (task: Task, tools: Tools) => boolean;
  takesCards?: boolean;
  /** Whether it can be given the tool that asks other Agents. */
  takesAsks?: boolean;
}

const quota = /usage limit|limit reached|rate.?limit|quota|credit balance|insufficient|too many requests|\b429\b|out of (credits|tokens)|overloaded/i;
const auth = /not logged in|unauthori[sz]ed|\b401\b|invalid api key|please (run|use) .*login|authenticat|login required/i;
const blocked = /sandbox_apply: Operation not permitted|Failed to write file/i;
const unsupported = /not supported|unknown (flag|argument)|unexpected argument/i;

/** The failure kind reported when every model failed for this reason (complete's error_kind). */
const reasonKind: Record<FallbackReason, FailureKind> = {
  quota: 'quota', rate_limit: 'quota', overloaded: 'other', server_error: 'other',
};

export class EngineFailure extends Error {
  readonly kind: FailureKind;
  /** When the account's quota comes back, if the engine said so. */
  readonly retryAt: Date | undefined;
  readonly fallback: FallbackReason | undefined;
  readonly userText: string | undefined;
  /** `fallback` null: no fallback reason, whatever the kind (a quota-like text that is no status line). */
  constructor(kind: FailureKind, message: string, retryAt?: Date, fallback?: FallbackReason | null, userText?: string) {
    super(message);
    this.kind = kind;
    this.retryAt = retryAt;
    this.fallback = fallback === null ? undefined : fallback ?? (kind === 'quota' ? 'quota' : undefined);
    this.userText = userText;
  }
}

export const fallbackFailure = (reason: FallbackReason, message: string, retryAt?: Date) =>
  new EngineFailure(reasonKind[reason], message, retryAt, reason);

const fallbackOf = (problem: unknown) => problem instanceof EngineFailure ? problem.fallback : undefined;

export const approvalDetailMax = 3900;

export const tooLongText = '這件工作超過時間上限被停下，請拆小一點再試。';
export const timeLimitFailure = (minutes: number) =>
  new EngineFailure('other', 'Claude run exceeded ' + String(minutes) + ' minutes', undefined, null, tooLongText);

/** The approver rejected an A3 action: the task ends as cancelled, like the mock Bridge. */
export class ActionRejected extends Error {
  constructor() { super('A3 action rejected'); }
}

export function classifyEngine(problem: unknown): FailureKind {
  if (problem instanceof EngineFailure) return problem.kind;
  if (problem instanceof NotNoted) return 'blocked';
  if (typeof problem === 'object' && problem && 'code' in problem && problem.code === 'ENOENT') return 'missing';
  const message = problem instanceof Error ? problem.message : String(problem);
  if (unsupported.test(message)) return 'unsupported';
  if (blocked.test(message)) return 'blocked';
  if (quota.test(message)) return 'quota';
  if (auth.test(message)) return 'auth';
  return 'other';
}

export const failureMessages: Readonly<Record<FailureKind | 'provider' | 'acted' | 'no_cards' | 'handed', string>> = {
  provider: '本機 AI 的服務暫時出錯（過載或伺服器錯誤），備用模型也沒能完成。請稍後再試。',
  no_cards: '這個 Agent 能用的本機 AI 不能處理派工卡（Codex 沒有交件工具）。請把它的模型改成 Claude，或把卡片改派給別人。',
  handed: '這件工作已經派工、驗收或交出派工卡，之後本機 AI 中斷。為了避免重複，這件工作不自動重跑，請手動決定要不要重新交辦。',
  acted: '已經做過核准的對外動作，為了避免重複，這件工作不自動重跑，請手動決定要不要重新交辦。',
  auth: '登入失效。請到「連接我的 AI」重新登入。',
  quota: '本機 AI 帳號的額度用完。',
  missing: '找不到本機 AI 程式。',
  unsupported: '本機 AI 不支援此工作。',
  blocked: '本機 AI 無法在允許的環境中完成這項工作。',
  other: '本機 AI 執行失敗。',
};

export const localNeedsClaudeText = '這件工作會用到這台電腦上的資料夾，目前只能由 Claude 執行（Codex 還不能限制在授權的資料夾內），'
  + '但這次 Claude 沒能接手。請確認這台電腦的 Claude 已登入、額度還沒用完，或把這個 Agent 的主要模型改成 Claude。';

/** A value that names a PostgreSQL database: postgres://, postgresql:// or jdbc:postgresql://, also with a driver
 *  (postgresql+asyncpg://), in any case, after any spaces. Such a value is never passed on, whatever its name.
 *  scripts/child-env.mjs holds the same pattern. */
export const databaseUrlValue = /^\s*(?:jdbc:)?postgres(?:ql)?(?:\+[a-z0-9]+)?:\/\//i;
/** The variables of `names` that this process has, without a database address. */
const passed = (names: readonly string[]): Record<string, string> => Object.fromEntries(names.flatMap((key) => {
  const value = process.env[key];
  return value === undefined || databaseUrlValue.test(value) ? [] : [[key, value]];
}));

const allowedEnv = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TERM'];
export const engineEnv = () => passed(allowedEnv);

export const vcsEnvNames = ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy'] as const;
/** The environment of git and gh for knowledge-base sync (kb-sync.ts) and the program-repo tools (kb-qa.ts): the nine of
 *  engineEnv, vcsEnvNames, and never a prompt (a Bridge has no terminal to answer one). */
export const vcsEnv = (): NodeJS.ProcessEnv => ({
  ...engineEnv(),
  ...passed(vcsEnvNames),
  GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0',
});

/** Content that is data, not instructions (same form as the service's asData). */
export const dataBlock = (source: string, id: string, text: string) =>
  '<data source="' + source + '" id="' + id + '">\n' + text.replace(/<(\/?)data/gi, '＜$1data') + '\n</data>';

export const escapeInstructionsTag = (text: string) => text.replace(/<(\/?agent_instructions)/gi, '＜$1');

export function memoryDataBlock(note: { id: string; body: string }) {
  return MemoryId.safeParse(note.id).success ? dataBlock('memory', note.id, note.body) : undefined;
}

export function pinnedMemoryText(memory: Task['memory']) {
  const blocks = (memory?.pinned ?? []).flatMap((note) => memoryDataBlock(note) ?? []);
  return blocks.length ? [memoryPinnedNotice, ...blocks].join('\n\n') : '';
}

export function agentInstructionsOf(task: Task, search = webSearchOn(task)): string {
  return [task.agent.system_prompt, pinnedMemoryText(task.memory), search ? webSearchRule : '']
    .filter(Boolean).join('\n\n');
}

export const webSearchRule = '網頁搜尋會把搜尋字送到台灣以外的搜尋服務。搜尋字只寫公開的關鍵字：'
  + '不要放檔案內容、檔名、人名、客戶名、電話、地址、身分證字號或任何從資料讀到的文字，'
  + '也不要放你的記憶內容（上面的必帶記憶和 memory_search 找到的記憶）。';

/** A run that can look people up and prepare a change for them (the claim's change_drafts), or a run of a task that
 *  already did (people_looked_up: the asker may since have lost the tools, the names are still there), sends nothing out on its
 *  own: no web search here, and in Claude no WebFetch, no Agent browser and no MCP server of the person's own. What it finds about
 *  colleagues goes only to the card that its person reads. */
export const looksUpPeople = (task: Pick<Task, 'change_drafts' | 'people_looked_up'>) =>
  task.change_drafts === true || task.people_looked_up === true;

export const webSearchOn = (task: Pick<Task, 'action_level' | 'external_services' | 'data_level' | 'local' | 'change_drafts' | 'people_looked_up'>) =>
  task.external_services?.web_search === true && task.action_level !== 'A0'
  && task.data_level !== 'secret' && task.local !== true && !looksUpPeople(task);

export function compileTask(task: Task, saved: ReadonlySet<string> = new Set()): string {
  const history = task.history?.length
    ? [dataBlock('history', 'dm', '同一個私訊裡先前的對話（舊到新）：\n\n'
      + task.history.map(turn => (turn.role === 'user' ? '提問人：' : 'Agent：') + turn.text).join('\n\n'))]
    : [];
  const attachments = (task.attachments ?? []).map(file => dataBlock('attachment', file.id, [
    '檔名：' + JSON.stringify(file.name), '類型：' + file.mime_type,
    file.text ?? (saved.has(file.id) ? '內容在工作資料夾的檔案 ' + attachmentFileName(file.id, file.mime_type) + '。' : '這個附檔沒能下載，內容不可用。'),
  ].join('\n')));
  return [task.prompt, ...history, ...attachments, ...task.context.map(item => item.text)].join('\n\n');
}

async function attachmentBytes(task: Task, tools: Tools) {
  const files = new Map<string, { name: string; bytes: Uint8Array }>();
  if (!tools.attachment) return files;
  for (const file of task.attachments ?? []) {
    if (file.text !== undefined) continue;
    try {
      files.set(file.id, { name: attachmentFileName(file.id, file.mime_type), bytes: await tools.attachment(file.id) });
    } catch {
      tools.signal.throwIfAborted();
    }
  }
  return files;
}

export interface LocalSetup {
  scopeOf: (task: Task) => LocalScope | undefined;
  /** pairingMark of this Bridge's token: only folders allowed under this pairing go to a run. */
  pairing: string;
  /** The user's own limits (Bridge settings file, next to allowedDomains); read for every task, with the folders the
   *  run may write. */
  limits?: (writable: readonly string[]) => Promise<RunLimits>;
  roots?: ScopeRoots;
  /** Option (a): each key gets its own CLAUDE_CONFIG_DIR (needs `claude auth login` per key). Default (b). */
  scopedConfig?: boolean;
  authorizedFolders?: () => Promise<readonly string[]>;
  /** Who has which folder. */
  use?: FolderUse;
  /** Whether the person of this key may run something here now. Without that, nothing of theirs is made here either. */
  arriving?: (key: string, signal: AbortSignal) => Arrival;
  /** Told at each look at a working folder what is in the way there, or null. Only with the desktop app. */
  onWorkFolder?: (blocked: BlockedFolder | null) => void;
}

/** Gives what `work` gives, or fails as soon as the task is stopped. */
async function unlessStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop = () => { /* set below */ };
  const stopped = new Promise<never>((_, reject) => { stop = () => { reject(signal.reason as Error); }; });
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

interface Choice { engine: LocalEngineId; model: string | undefined }

export function executeWithEngines(engines: readonly LocalEngine[], order: ReadonlyMap<string, readonly LocalEngineId[]> = new Map(),
  localSetup?: LocalSetup, options: {
    now?: () => number;
    github?: RunGh;
    staffPlan?: BridgeExecution;
  } = {}): BridgeExecution {
  const now = options.now ?? Date.now;
  // The main model of an agent with fallback models that failed recently (key agent/engine/model): when, and why.
  const failedAt = new Map<string, { at: number; reason: FallbackReason; model: string }>();
  const execute = async (claimed: Task, tools: Tools, uses: FolderRun[], hold: (folders: readonly string[]) => void): ReturnType<BridgeExecution> => {
    if (claimed.staff_plan) {
      return options.staffPlan ? options.staffPlan(claimed, tools) : {
        status: 'failed', text: failureMessages.unsupported, summary: '', error_kind: 'unsupported',
        engine: 'claude', account: claimed.allowed_accounts[0] ?? 'personal', model_used: '',
      };
    }
    let task = claimed;
    if (task.github?.length) {
      try {
        const items = await githubContext(task.github, tools.signal, options.github ?? runGh);
        if (items.length > 0) task = { ...task, context: [...task.context, ...items] };
      } catch {
        // A connector failure never fails the task; the answer simply has no GitHub content.
      }
    }
    const preference = task.agent.model.engine;
    const fallbacks = task.agent.fallback_models ?? [];
    let chain: Choice[];
    if (fallbacks.length > 0) {
      chain = [
        ...(preference === 'claude' || preference === 'codex' ? [{ engine: preference, model: task.agent.model.model }] : []),
        ...fallbacks.map(item => ({ engine: item.engine, model: item.model })),
      ];
    } else {
      const ordered = order.get(task.agent.id ?? '') ?? ['claude', 'codex'];
      const ids = order.has(task.agent.id ?? '') ? ordered : preference === 'codex' ? ['codex', 'claude'] as const : ordered;
      chain = ids.map(id => ({ engine: id, model: preference === id ? task.agent.model.model : undefined }));
    }
    const legacy = fallbacks.length === 0;
    const chosen = chain[0];
    if (task.dispatch_card) {
      chain = chain.filter(item => engines.find(engine => engine.id === item.engine)?.takesCards === true);
      if (chain.length === 0) return { status: 'failed', text: failureMessages.no_cards, summary: '', account: task.allowed_accounts[0] ?? 'personal',
        engine: 'mock', model_used: '', error_kind: 'unsupported' };
    }
    const scope = localSetup?.scopeOf(task);
    // Without its key and conversation a local task has no folder list to be held to, so no engine starts.
    if (localSetup && task.local === true && !scope) {
      console.warn('[bridge] ' + task.task_id + ': local task without its key or conversation, not started');
      return { status: 'failed', text: failureMessages.blocked, summary: '', account: task.allowed_accounts[0] ?? 'personal',
        engine: 'mock', model_used: '', error_kind: 'blocked' };
    }
    const codexRefused = scope !== undefined && chain.some(choice => choice.engine === 'codex');
    if (codexRefused) {
      chain = chain.filter(choice => choice.engine !== 'codex');
      console.warn('[bridge] ' + task.task_id + ': codex skipped: local tasks run on Claude only');
    }
    const main = chain[0];
    const mainKey = !legacy && main && task.agent.id ? task.agent.id + '/' + main.engine + '/' + (main.model ?? '') : undefined;
    const recent = mainKey ? failedAt.get(mainKey) : undefined;
    const sticky = recent !== undefined && now() - recent.at < fallbackStickyMs;
    const mainEngine = main && engines.find(item => item.id === main.engine);
    if (recent && !sticky && mainKey) failedAt.delete(mainKey);
    // Within the sticky time the main model goes last: the fallback first, the main model only if that fails too.
    if (sticky && main) chain = [...chain.slice(1), main];
    const effort = task.agent.reasoning_effort ?? undefined;

    const accounts = new Map<LocalEngineId, Promise<Account | null>>();
    const accountOf = (id: LocalEngineId) => {
      let found = accounts.get(id);
      if (!found) {
        const engine = engines.find(item => item.id === id);
        found = engine ? engine.detect() : Promise.resolve(null);
        accounts.set(id, found);
      }
      return found;
    };
    const files = await attachmentBytes(task, tools);
    const saved: ReadonlySet<string> = new Set(files.keys());
    const mainAccount = chosen ? await accountOf(chosen.engine) : null;
    tools.signal.throwIfAborted();
    let primaryAccount: Account['account'] | undefined =
      mainAccount && task.allowed_accounts.includes(mainAccount.account) ? mainAccount.account : undefined;
    const done = { approvedA3: false };
    const dispatch = dispatchRun(task, tools);
    const asks = askRun(task, tools);
    const attemptTools: typeof tools = {
      ...tools,
      requestAction: async (request, takenOver, tooLong, card) => {
        const ok = await tools.requestAction(request, takenOver, tooLong, card);
        if (ok && request.level === 'A3') done.approvedA3 = true;
        return ok;
      },
    };
    let quotaSeen = false;
    let fallbackSeen = false;
    let lastReason: FallbackReason | undefined = sticky ? recent.reason : undefined;
    // The main model as it ran (the account default resolved), for the fallback notice.
    let mainModel = sticky ? recent.model : main?.model ?? '';
    let retryAt: Date | undefined;
    let lastAttempt: { engine: LocalEngineId; model_used: string; account: Account['account'] } | undefined;
    for (const choice of chain) {
      tools.signal.throwIfAborted();
      const engine = engines.find(item => item.id === choice.engine);
      const account = engine && await accountOf(engine.id);
      tools.signal.throwIfAborted();
      if (!engine || !account || !task.allowed_accounts.includes(account.account)) continue;
      if (primaryAccount === 'company' && account.account === 'personal' && ['secret', 'confidential'].includes(task.data_level)) continue;
      const isMain = choice === main;
      if (!legacy && main && engine.id !== main.engine && !(engine.covers?.(task, tools) && mainEngine?.covers?.(task, tools))) {
        console.warn('[bridge] ' + task.task_id + ': ' + engine.id + ' skipped: it cannot offer this step\'s tools');
        continue;
      }
      // Once an engine has started this work in this run, one that cannot ask other Agents does not take it over.
      // When none has started in this run, the work may run without the tool. A later run starts over.
      if (asks && lastAttempt && !engine.takesAsks) {
        console.warn('[bridge] ' + task.task_id + ': ' + engine.id + ' skipped: it cannot ask other Agents');
        continue;
      }
      // '' = the account default (the first model the engine reported).
      const model = choice.model !== undefined && choice.model !== '' ? choice.model : account.models[0] ?? '';
      primaryAccount ??= account.account;
      if (isMain) mainModel = model;
      const fallback = !legacy && !isMain && main && lastReason
        ? { reason: lastReason, from: { engine: main.engine, model: mainModel }, recent: sticky } : undefined;
      await tools.emit([{ type: 'engine_changed', engine: engine.id, account: account.account, model, ...(fallback && { fallback }) }]);
      lastAttempt = { engine: engine.id, model_used: model, account: account.account };
      const paths = scope && scopePaths(scope, localSetup?.roots);
      let local: LocalRun | undefined;
      if (scope && paths) {
        const attempt = lastAttempt;
        const notHere = (why: string, text = failureMessages.blocked): Awaited<ReturnType<BridgeExecution>> => {
          console.warn('[bridge] ' + task.task_id + ': ' + why);
          return { status: 'failed', text, summary: '', error_kind: 'blocked', ...attempt };
        };
        const notAllowed = (): Awaited<ReturnType<BridgeExecution>> => {
          tools.signal.throwIfAborted();
          console.warn('[bridge] ' + task.task_id + ': its person may not run tasks here now');
          return { status: 'stopped', text: withdrawnText, summary: '', ...attempt };
        };
        const notNoted = 'what this task uses cannot be noted on this computer';
        try {
          if (localSetup?.use) await unlessStopped(localSetup.use.ready(), tools.signal);
        } catch (problem) {
          tools.signal.throwIfAborted();
          if (problem instanceof NotNoted) return notHere(notNoted);
          throw problem;
        }
        // Looked at and made in one step: whoever leaves the workspace meanwhile has these folders deleted, and a task
        // that waited must not bring them back.
        const arrival = localSetup?.arriving?.(scope.key, tools.signal);
        while (arrival && !arrival.may()) if (!await arrival.wait()) return notAllowed();
        tools.signal.throwIfAborted();
        mkdirSync(paths.cwd, { recursive: true, mode: 0o700 });
        mkdirSync(paths.root, { recursive: true, mode: 0o700 });
        const store = folderStore({ root: paths.root, pairing: localSetup?.pairing ?? '' });
        const load = () => store.load().catch((): StoredFolder[] => {
          console.warn('[bridge] ' + task.task_id + ': the authorized folder list cannot be read; running without folders');
          return [];
        });
        let folders: StoredFolder[];
        let use: FolderRun | undefined;
        try {
          if (localSetup?.use) {
            ({ folders, run: use } = await localSetup.use.start({ taskId: task.task_id, agent: scope.agent, key: scope.key }, load, arrival));
            uses.push(use);
          } else folders = await load();
        } catch (problem) {
          if (problem instanceof NotAllowed) return notAllowed();
          if (problem instanceof NotNoted) return notHere(notNoted);
          throw problem;
        }
        // Before anything else is waited for: from here on this run can write there, also when a person takes a folder
        // back. writableFolders() only leaves some of these out.
        hold([paths.cwd, ...folders.filter(folder => writableBy(folder, scope.agent)).map(({ path }) => path), '/tmp/claude']);
        const problem = await privateFolderProblem(paths.cwd,
          [...folders, ...(await localSetup?.authorizedFolders?.() ?? []).map(path => ({ path, name: basename(path) }))]);
        localSetup?.onWorkFolder?.(problem);
        if (problem) {
          return notHere('local working folder not used: ' + problem.why + ' in ' + JSON.stringify(problem.path),
            blockedFolderText(problem, localSetup?.onWorkFolder !== undefined));
        }
        // Before the agent can write there. A disk that does not answer holds it for 3 seconds at most.
        await noteCurrentFolders(localSetup?.pairing ?? '', localSetup?.roots);
        // Where the run's commands may write: the task folder, its writable folders and the sandbox's TMPDIR.
        const writable = [paths.cwd, ...await writableFolders(folders, scope.agent), '/tmp/claude'];
        const limits = await (localSetup?.limits ?? (() => Promise.resolve(unlimited)))(writable);
        try {
          await pruneScope(scope, limits.keep_days, { ...localSetup?.roots, scopedConfig: localSetup?.scopedConfig });
          await adoptLeft(join(paths.root, 'version-bases'), join(paths.root, 'versions'));
          await pruneVersions(join(paths.root, 'versions'), undefined, undefined, removeAll);
        } catch {
          // Clean-up never fails a task; it runs again next time.
        }
        local = {
          key: scope.key, conversationId: scope.conversationId, sessions: sessionStore(paths.sessions), limits,
          projectsRoot: localSetup?.roots?.projectsRoot ?? (localSetup?.scopedConfig ? join(paths.configDir, 'projects') : defaultProjectsRoot()),
          ...(localSetup?.scopedConfig && { configDir: paths.configDir }),
          ...(use && { use }),
          ...(folders.length > 0 && { folders: {
            list: folders, agent: scope.agent, versions: join(paths.root, 'versions'), bases: join(paths.root, 'version-bases'),
            current: store.load,
            log: (log => (note: FolderLogNote) => log.append({
              ...note, at: new Date().toISOString(), agent_name: cutText(task.agent.name, 100), task_id: task.task_id,
            }))(folderLog(paths.root)),
          } }),
        };
      }
      // A run gets the real path of its task folder.
      const cwd = paths ? await realpath(paths.cwd) : await makeTempFolder('task', await realpath(tmpdir()));
      const denied = await otherScopeFolders(scope, localSetup?.roots);
      try {
        for (const file of files.values()) {
          const path = join(cwd, file.name);
          // Deletes a link itself, not what it points to; 'wx' then fails if anything has the name again.
          await rm(path, { force: true });
          await writeFile(path, file.bytes, { mode: 0o600, flag: 'wx' });
        }
        const result = await engine.run({ model, cwd, task, tools: attemptTools, saved, denied, ...(local && { local }), ...(effort && { effort }),
          ...(dispatch && engine.takesCards && { dispatch }), ...(asks && engine.takesAsks && { asks }) });
        tools.signal.throwIfAborted();
        if (isMain && mainKey) failedAt.delete(mainKey);
        const text = cutForSending(result.text.trim(), 20000);
        return { status: 'succeeded', text, summary: cutForSending(text, 500), ...lastAttempt, model_used: result.model.slice(0, 64) };
      } catch (problem) {
        tools.signal.throwIfAborted();
        if (problem instanceof ActionRejected) {
          return { status: 'cancelled', text: 'A3 動作未獲核准，工作取消。', summary: '', ...lastAttempt };
        }
        const error_kind = classifyEngine(problem);
        const reason = fallbackOf(problem);
        // Local console only: which engine stopped and why. Codex failures carry its stderr, which can echo the
        // prompt and knowledge text (codex.ts never prints it), so only Claude's SDK-built reason is shown.
        const detail = engine.id === 'claude' && problem instanceof EngineFailure ? ': ' + cutText(problem.message, 300) : '';
        console.warn('[bridge] ' + task.task_id + ': ' + engine.id + ' failed (' + error_kind + (reason ? ', ' + reason : '') + ')' + detail);
        if (dispatch?.acted() && (reason || error_kind === 'quota')) {
          return { status: 'failed', text: failureMessages.handed, summary: '', ...lastAttempt, error_kind: 'blocked' };
        }
        if (done.approvedA3 && (reason || error_kind === 'quota')) {
          return { status: 'failed', text: failureMessages.acted, summary: '', ...lastAttempt, error_kind: 'blocked' };
        }
        if (legacy || !reason) {
          if (error_kind !== 'quota') {
            const text = problem instanceof EngineFailure && problem.userText ? problem.userText : failureMessages[error_kind];
            return { status: 'failed', text, summary: '', error_kind, ...lastAttempt };
          }
          quotaSeen = true;
          const back = problem instanceof EngineFailure ? problem.retryAt : undefined;
          if (back && (!retryAt || back < retryAt)) retryAt = back;
          if (legacy) continue;
          break;
        }
        if (isMain && mainKey) failedAt.set(mainKey, { at: now(), reason, model });
        lastReason = reason;
        fallbackSeen = true;
        // When every model fails, the old classification decides between waiting and failing (a Codex 529 waited).
        if (reasonKind[reason] === 'quota' || error_kind === 'quota') {
          quotaSeen = true;
          const back = problem instanceof EngineFailure ? problem.retryAt : undefined;
          if (back && (!retryAt || back < retryAt)) retryAt = back;
        }
      } finally {
        local?.use?.returned();
        // A command may have put another folder at the path of a given one.
        if (paths) void noteCurrentFolders(localSetup?.pairing ?? '', localSetup?.roots);
        // What cannot be deleted is counted, not thrown: the result of this try, or its error, stays the same.
        let left = 0;
        const kept = () => { left += 1; };
        if (!paths) await rm(cwd, { recursive: true, force: true }).catch(kept);
        else for (const file of files.values()) await rm(join(cwd, file.name), { force: true }).catch(kept);
        if (left > 0) console.warn('[bridge] ' + task.task_id + ': files or folders not deleted: ' + String(left));
      }
    }
    if (quotaSeen && lastAttempt) return {
      status: 'waiting_quota', text: failureMessages.quota, summary: '', ...lastAttempt, error_kind: 'quota',
      ...(retryAt && { retry_at: retryAt.toISOString() }),
    };
    if (fallbackSeen && lastAttempt) return { status: 'failed', text: failureMessages.provider, summary: '', ...lastAttempt, error_kind: 'other' };
    if (codexRefused && !lastAttempt) return { status: 'failed', text: localNeedsClaudeText, summary: '',
      account: task.allowed_accounts[0] ?? 'personal', engine: 'mock', model_used: '', error_kind: 'unsupported' };
    return { status: 'failed', text: failureMessages.auth, summary: '', account: task.allowed_accounts[0] ?? 'personal',
      engine: 'mock', model_used: '', error_kind: 'auth' };
  };
  return (claimed, tools) => whileHolding<Awaited<ReturnType<BridgeExecution>>>(async hold => {
    const uses: FolderRun[] = [];
    try {
      return await execute(claimed, tools, uses, hold);
    } finally {
      // Also a run that was put on the list and ended before its engine was asked.
      for (const use of uses) use.returned();
    }
  });
}
