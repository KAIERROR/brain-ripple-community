import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, HookCallback, McpServerConfig, Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { actionLevelRank } from '@brain-ripple/contracts/policy';
import type { ActionLevel } from '@brain-ripple/contracts/policy';
import { z } from 'zod';

import { driveCite } from '@brain-ripple/contracts/drive';
import {
  driveDataAnswer, kbCallGate, kbDataAnswer, kbDataBlock, kbInstructions, kbLimitReached, kbNoHits, kbSearchAnswer, readMore,
  readSlice,
} from './kb-qa.ts';
import type { AgentBrowser } from './agent-browser.ts';
import type { TakeoverRequest } from './agent-browser-tools.ts';
import { agentBrowserMcpServer, agentBrowserServer, agentBrowserStep, agentBrowserToolPrefix } from './agent-browser-tools.ts';
import type { ApiKeyStore } from './api-key.ts';
import { askablePrompt, askAnswers, askInstructions, askTool, askToolId } from './ask-tools.ts';
import type { AskRun } from './ask-tools.ts';
import {
  changeDraftAnswers, changeDraftCallLimit, changeDraftInstructions, channelsAnswer, peopleAnswer, preparedAnswer,
} from './change-drafts-qa.ts';
import { memoryInstructions, saveAnswer, searchAnswer } from './memory-qa.ts';
import { webSearchRefusalOf, webSearchRefusedLabel, webSearchRefusedText } from './search-query.ts';
import { changeDraftChannelQuery, changeDraftCreate, changeDraftPeopleQuery } from '@brain-ripple/contracts/change-drafts';
import type { ChangeDraftCreate } from '@brain-ripple/contracts/change-drafts';
import { memoryBodyMax, memorySearchMax } from '@brain-ripple/contracts/memory';
import { DataRowId, DataTableId } from '@brain-ripple/contracts';
import { tableColumnKind, tableCreate, tableQaInsert, tableQaQuery, tableRefusalMessages, tableRowUpdate, tableScope } from '@brain-ripple/contracts/tables';
import {
  createdAnswer, insertedAnswer, tableAnswers, tableCallLimit, tableInstructions, tableListAnswer, tablePageAnswer, updatedAnswer,
} from './tables-qa.ts';
import { anthropicTeamId, inspectClaude, signedBy, unsignedClaudePrompt, updatePrompt } from './claude-exec.ts';
import {
  computerUseLine, computerUseOffered, cuaServerName, cuaStep, cuaToolPrefix, forgetBefore, hideAgentBrowserWindows, newCuaState,
  readComputerUseSettings, recordCuaResult,
} from './computer-use.ts';
import type { ComputerUseHost, ComputerUseSettings, CuaContext } from './computer-use.ts';
import { decideUserMcp, openRunMcps, userMcpNotShownText, type UserMcps, type UserMcpSetup } from './user-mcp-gate.ts';
import { userMcpTakenOverText } from './user-mcp.ts';
import { cuaCallTimeoutMs, cuaProxyServer, type CuaTools } from './cua-socket.ts';
import { notBackText, takenOverText } from './takeover.ts';
import type { BridgeStdinIdentity } from '@brain-ripple/contracts/desktop';
import type { ClaudeInstall, Version } from './claude-exec.ts';
import { claudeQuery, type ClaudeQuery } from './claude-process.ts';
import type { FallbackReason, StepWaitingFor } from '@brain-ripple/contracts/bridge';
import { cutForSending, cutText } from '@brain-ripple/contracts/text';
import { CommandKeeper, keepFailedText, keptText, notKeptText } from './command-versions.ts';
import { cardToolNames, dispatchMcpServer, dispatchServerName } from './dispatch-tools.ts';
import {
  ActionRejected, agentInstructionsOf, approvalDetailMax, compileTask, EngineFailure, engineEnv, fallbackFailure, looksUpPeople, timeLimitFailure,
  webSearchOn,
} from './engine.ts';
import type { Account, LocalEngine } from './engine.ts';
import {
  closedInsideWritable, closedToAgent, folderFor, holdsClosedFolder, isSyncedCloud, keepOldVersion, logFileName, pathFrom, realPathOf, writableBy, writableFolders,
} from './folders.ts';
import type { FolderLogNote, StoredFolder } from './folders.ts';
import { foldersSection } from './folder-texts.ts';
import { stopWaitMs } from './folder-use.ts';
import { inGitData } from './git-data.ts';
import { companyLimits, sessionInScope } from './local-scope.ts';
import type { LocalRun } from './local-scope.ts';
import { checkLinks, writeRefusal } from './protected-links.ts';
import type { LinkCheck } from './protected-links.ts';
import type { UserTextsRun } from './user-texts.ts';
import { copyDisk, type CopyDisk } from './version-disk.ts';
import { isCredentialPath, noSandboxWarning, probeSandbox, sandboxSettings } from './sandbox.ts';
import type { SandboxProbe } from './sandbox.ts';
import { StepStates } from './step-states.ts';
import type { ToolDecision } from './step-states.ts';
import { cliDetectTimeoutMs, execPath, finder } from './exec.ts';

const capture = execPath;
const gitPath = finder('git');

/** The user's global git setting `key` (read here, outside the sandbox), or '' when it is not set or git is missing. */
async function globalGitValue(key: string) {
  try {
    const { stdout } = await capture(await gitPath(), ['config', '--global', '--get', key], { env: engineEnv(), timeout: cliDetectTimeoutMs });
    return stdout.trim();
  } catch {
    return '';
  }
}

/** Sandboxed commands may not read the user's git settings in the home folder, and git stops when a settings file is
 *  there but may not be read. So their git reads no global settings file. The user's email goes in EMAIL, which git
 *  uses only when no git settings give one, so a repository's own name and email still come first. */
export async function commandGitEnv(read = globalGitValue): Promise<Record<string, string>> {
  const email = await read('user.email');
  return { GIT_CONFIG_GLOBAL: '/dev/null', ...(email && { EMAIL: email }) };
}

/** On macOS, Claude Code gets the real path of /tmp for runs with commands. It makes the commands' $TMPDIR in a folder of
 *  its own there. */
const commandTempEnv = (): Record<string, string> =>
  process.platform === 'darwin' ? { CLAUDE_CODE_TMPDIR: '/private/tmp' } : {};

export const claudeModelDefault = 'sonnet';

const authShape = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().optional(),
  subscriptionType: z.string().nullable().optional(),
});

export function parseClaudeAuth(output: string): Account | null {
  try {
    const parsed = authShape.safeParse(JSON.parse(output));
    if (!parsed.success || !parsed.data.loggedIn || parsed.data.authMethod !== 'claude.ai') return null;
    const company = ['team', 'enterprise'].includes(parsed.data.subscriptionType ?? '');
    return { engine: 'claude', account: company ? 'company' : 'personal', models: [claudeModelDefault] };
  } catch {
    return null;
  }
}

// Tools by action level. A0 answers from the prompt only. A1–A2 may read and write inside the task's
// temporary folder. A3 adds actions that leave the folder; each call needs an approval card first.
const fileTools = ['Read', 'Write', 'Edit', 'Glob', 'Grep'];
const externalTools = ['Bash', 'WebFetch'];
// A run that looks people up (looksUpPeople) gets no WebFetch: a web address can carry what it found about colleagues.
export function claudeTools(level: string, webSearch = false, looksUp = false) {
  if (level === 'A0') return [];
  const external = looksUp ? externalTools.filter((tool) => tool !== 'WebFetch') : externalTools;
  const tools = level === 'A3' ? [...fileTools, ...external] : fileTools;
  return webSearch ? [...tools, 'WebSearch'] : tools;
}

export const canRaise = (input: Pick<Run, 'task' | 'tools'>) =>
  Boolean(input.tools.requestLevelRaise) && actionLevelRank[input.task.action_level] < actionLevelRank.A2;

const stepNames: Record<string, string> = {
  Read: '讀取檔案', Write: '寫入檔案', Edit: '修改檔案', Glob: '尋找檔案', Grep: '搜尋內容', Bash: '執行指令', WebFetch: '讀取網頁',
  [askToolId]: '詢問別的 Agent',
};
/** The step of a web search the gate let go (toolDecision); the run loop sends none for WebSearch. */
export const webSearchStepLabel = '搜尋網頁（搜尋字會送到台灣以外）';

/** What the asker reads of a tool call: a fixed name, never the tool's own words. */
const claudeStep = (toolName: string) => ({
  label: stepNames[toolName] ?? (/^mcp__u[0-9]/.test(toolName) ? '使用你帶入的 MCP 工具' : '使用工具'),
});

/** The shared-table tools by exact name; any other name on that server is refused. */
const tableToolPrefix = 'mcp__tables__';
const tableReadTools = ['table_list', 'table_query'];
const tableWriteTools = ['table_create', 'table_insert', 'table_update'];
/** The change-draft tools by exact name, and only in a run that has them. None of them makes a change happen. */
const changeDraftToolPrefix = 'mcp__change_drafts__';
const changeDraftToolNames = ['find_people', 'find_channels', 'prepare_tier', 'prepare_channel', 'prepare_invite'];

type Run = Parameters<LocalEngine['run']>[0] & {
  executable?: string;
  apiKeyHelper?: string;
  sandbox?: SandboxProbe;
  /** Domains sandboxed commands may reach (owner setting); none by default. */
  allowedDomains?: readonly string[] | undefined;
  computerUse?: ComputerUseRun | undefined;
  denied?: readonly string[] | undefined;
  local?: (LocalRun & { resume?: string | undefined }) | undefined;
  toolsUsed?: Set<string> | undefined;
  userMcps?: UserMcps | undefined;
  memoryRead?: string[] | undefined;
  userTexts?: string | undefined;
  steps?: StepStates | undefined;
  /** Where the links with protected names lead, found once when the run starts. */
  links?: LinkCheck | undefined;
  /** Keeps the files that commands change or delete in the authorized folders. */
  keeper?: CommandKeeper | undefined;
};

export interface ComputerUseRun extends CuaContext {
  server: () => McpServerConfig;
  /** The desktop app's status line (computerUseLine). */
  report: (line: string) => void;
  /** the Agent's own browser behind the signed helper, shared by every run; none until the helper is there. */
  agentBrowser?: AgentBrowser | undefined;
  /** Shared by every run: one task at a time. */
  host: ComputerUseHost;
  /** This Mac's settings now, from the signed file (readComputerUseSettings): read before every call, never cached. */
  reread: () => Promise<ComputerUseSettings | undefined>;
  /** stops the run's clock while a person has the browser (the engine sets it). */
  paused?: <T>(work: () => Promise<T>) => Promise<T>;
}

/** a step that came, waited or was allowed while a person took over: wait until they gave the browser back,
 *  then refuse it all the same. It was chosen on a screen that is not there any more. */
async function refusedAfterTakeover(input: Run, cu: ComputerUseRun): Promise<ToolDecision> {
  const wait = async () => await cu.agentBrowser?.takeover.over(input.tools.signal) ?? true;
  return { allow: false, reason: await (cu.paused ? cu.paused(wait) : wait()) ? takenOverText : notBackText, code: 'taken_over' };
}

export const computerUseLeadMs = 100;

export { takenOverText };

async function decideComputerUse(input: Run, toolName: string, toolInput: unknown, onReject: () => void, toolUseId?: string): Promise<ToolDecision> {
  const cu = input.computerUse;
  if (!cu || input.task.local !== true) return { allow: false, reason: 'Computer Use is not available for this task.', code: 'not_allowed' };
  if (!cu.host.acknowledged || !cu.host.desktopKeyMatches) return { allow: false, reason: 'Computer Use is off on this Mac.', code: 'not_allowed' };
  const takeover = cu.agentBrowser?.takeover;
  // Every tool, also one that only lists windows: a title can hold what the person is doing.
  if (takeover?.waiting) return await refusedAfterTakeover(input, cu);
  const round = takeover?.round ?? 0;
  const takenOver = () => takeover !== undefined && (takeover.waiting || takeover.round !== round);
  forgetBefore(cu.state, round);
  const settings = await cu.reread();
  if (!computerUseOffered(true, settings) || !settings) return { allow: false, reason: 'Computer Use is off on this Mac.', code: 'not_allowed' };
  cu.settings = settings;
  const browser = cu.agentBrowser;
  if (!browser && toolName.startsWith(agentBrowserToolPrefix)) return { allow: false, reason: 'The Agent browser is not available for this task.', code: 'not_allowed' };
  // Asked before every step, also a free one: the pid is known when the browser closes during the step.
  const agentPids = await browser?.pids();
  const step = browser && toolName.startsWith(agentBrowserToolPrefix)
    ? await agentBrowserStep(toolName.slice(agentBrowserToolPrefix.length), toolInput, {
        browser, settings, blockedHosts: cu.blockedHosts, sandboxed: input.sandbox?.available === true,
      })
    : await cuaStep(toolName.slice(cuaToolPrefix.length), toolInput, browser ? { ...cu, agentBrowserPids: () => Promise.resolve(agentPids) } : cu);
  if (takenOver()) return await refusedAfterTakeover(input, cu);
  if (step.kind === 'free') return { allow: true, reason: '' };
  if (step.kind === 'refused') return { allow: false, reason: step.reason, code: 'not_allowed' };
  // One task at a time (cua-driver has one cursor; the COMPUTER_USE line is the whole Bridge's).
  if (cu.host.owner !== null && cu.host.owner !== input.task.task_id) {
    return { allow: false, reason: 'Another task is using Computer Use on this Mac. Try again after it ends.', code: 'not_allowed' };
  }
  cu.host.owner = input.task.task_id;
  // The card is the request's own, and the person must be able to press it: the app does not hear 「running」.
  if (step.kind === 'takeover') return { allow: true, reason: '' };
  if (step.detail.length > approvalDetailMax) {
    return { allow: false, reason: 'This step is too long to show on an approval card. Use a shorter one.', code: 'too_long' };
  }
  const held = { takenOver: false, tooLong: false, rejected: false };
  const ok = await input.tools.requestAction({
    type: 'action_request', level: 'A3', action: 'computer_use.' + step.request.act, detail: step.detail,
    computer_use: step.request, ...(step.allowed_by && { allowed_by: step.allowed_by }),
  }, () => { held.takenOver = true; }, () => { held.tooLong = true; }, { rejected: () => { held.rejected = true; } });
  if (!ok) {
    if (takenOver()) return await refusedAfterTakeover(input, cu);
    if (held.takenOver) return { allow: false, reason: takenOverText, code: 'taken_over' };
    if (held.tooLong) return { allow: false, reason: stepNotShownText, code: 'too_long' };
    onReject();
    return { allow: false, reason: 'The approver rejected this step.', code: held.rejected ? 'rejected' : 'not_allowed' };
  }
  if (takenOver()) return await refusedAfterTakeover(input, cu);
  const inFlight = toolUseId ?? 'unknown';
  cu.host.inFlight.add(inFlight);
  cu.report(computerUseLine(true, input.task.agent.name, step.request.app.name));
  await new Promise(resolve => setTimeout(resolve, computerUseLeadMs));
  // Allowed, not done yet: the person may have taken over in between.
  if (takenOver()) {
    if (cu.host.inFlight.delete(inFlight) && cu.host.inFlight.size === 0) cu.report(computerUseLine(false, null, null));
    return await refusedAfterTakeover(input, cu);
  }
  return { allow: true, reason: '' };
}

/** True when `value` (absolute, relative, through `..` or a symlink) stays inside the task folder. A symlink that
 *  cannot be resolved (its target does not exist yet) is never inside: writing through it could land anywhere. */
export async function insideTaskFolder(cwd: string, value: string) {
  try {
    const root = await realpath(cwd);
    const rel = relative(root, await realPathOf(pathFrom(cwd, value)));
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
  } catch {
    return false;
  }
}

/** The authorized folders as this run's commands get them: one that is closed for this run is read only. */
const commandFolders = (folders: NonNullable<LocalRun['folders']>, links: LinkCheck | undefined): StoredFolder[] =>
  folders.list.map(folder => links?.closed.includes(folder.path) ? { ...folder, access: 'read' } : folder);
const localWritable = async ({ local, links }: Run) => local?.folders ? writableFolders(commandFolders(local.folders, links), local.folders.agent) : [];
/** What a command may not write in the folders it may write to. */
const localReadOnly = async ({ local, links }: Run) => [
  ...(local?.folders ? await closedInsideWritable(commandFolders(local.folders, links), local.folders.agent) : []),
  ...(links ? [...links.places, ...links.git, ...links.pins] : []),
];
async function usableFolders(folders: NonNullable<LocalRun['folders']>) {
  const out: string[] = [];
  for (const folder of folders.list) {
    if (await folderFor([folder], folder.path, folders.agent)) out.push(folder.path);
  }
  return out;
}

async function foldersNow(folders: NonNullable<LocalRun['folders']>): Promise<readonly StoredFolder[]> {
  if (!folders.current) return folders.list;
  try {
    const started = new Set(folders.list.map(folder => folder.id));
    return (await folders.current()).filter(folder => started.has(folder.id));
  } catch {
    return [];
  }
}

/** Keeps what the commands of a run change in the folders they may write to. None where nothing is kept at all. */
function keeperFor(taskId: string, folders: NonNullable<LocalRun['folders']>, links: LinkCheck | undefined, signal: AbortSignal, disk: CopyDisk | undefined) {
  const { versions, bases, agent } = folders;
  if (!versions || !bases) return undefined;
  const rows = (list: readonly StoredFolder[]) => list.map(folder => ({ id: folder.id, path: folder.path, writable: writableBy(folder, agent) }));
  return new CommandKeeper({
    taskId, versions, bases, signal, disk, folders: rows(commandFolders(folders, links)), now: async () => rows(await foldersNow(folders)),
  });
}
/** How long the last look waits for programs that a finished run left behind. */
const leftWaitMs = 2000;

const hasParent = (pattern: string) => pattern.split(/[\\/]/).includes('..');

/** Tools that change a file. NotebookEdit is not offered (claudeTools), but would count as one if it were. */
const writeTools = new Set(['Write', 'Edit', 'NotebookEdit']);
/** Tools that read everything below their start folder. */
const searchTools = new Set(['Glob', 'Grep']);

async function fileCallInside(cwd: string, toolName: string, toolInput: unknown, folders?: LocalRun['folders'],
  denied: readonly string[] = [], links?: LinkCheck) {
  const fields = (toolInput && typeof toolInput === 'object' ? toolInput : {}) as Record<string, unknown>;
  const needsPath = ['Read', 'Write', 'Edit'].includes(toolName);
  const paths = ['file_path', 'path', 'notebook_path'].map(key => fields[key]).filter(value => value !== undefined);
  if (paths.some(value => typeof value !== 'string')) return false;
  if (needsPath && typeof fields['file_path'] !== 'string') return false;
  for (const key of ['pattern', 'glob']) {
    const pattern = fields[key];
    if (toolName === 'Grep' && key === 'pattern') continue; // Grep's pattern is a regular expression, not a path.
    if (pattern === undefined) continue;
    if (typeof pattern !== 'string' || isAbsolute(pattern) || pattern.startsWith('~') || hasParent(pattern)) return false;
  }
  const mayNotWrite = async (value: string, target: string, folder: string) => writeRefusal({
    written: pathFrom(cwd, value), target, folder, check: links, started: folders?.list.map(each => each.path) ?? [],
    roots: [await realpath(cwd), ...(folders ? await foldersNow(folders) : []).map(each => each.path)],
  });
  for (const value of paths as string[]) {
    if (value.startsWith('~')) return false;
    // The real path, walked as the system walks it (`link/..` included); one that cannot be resolved is refused.
    let target: string;
    try {
      target = await realPathOf(pathFrom(cwd, value));
    } catch {
      return false;
    }
    const holdsClosed = async () => folders !== undefined && searchTools.has(toolName)
      && await holdsClosedFolder(await foldersNow(folders), target, folders.agent);
    if (await insideTaskFolder(cwd, target)) {
      // K-4: never a credential location, nor a path this run is denied.
      if (await isCredentialPath(target, undefined, denied)) return false;
      if (writeTools.has(toolName) && await mayNotWrite(value, target, await realpath(cwd))) return false;
      if (writeTools.has(toolName) && await inGitData(await realpath(cwd), pathFrom(cwd, value), target)) return false;
      if (await holdsClosed()) return false;
      continue;
    }
    if (!folders) return false;
    const folder = await folderFor(await foldersNow(folders), target, folders.agent);
    if (!folder) return false;
    // folder_log (design 1-4, 1-5): every access to an authorized folder is written down first, file names only.
    // No record, no access; a refusal is recorded when it can be.
    const file = logFileName(folder, target);
    const record = async (note: Omit<FolderLogNote, 'folder_id' | 'file'>) => {
      if (!folders.log) return true;
      try {
        await folders.log({ folder_id: folder.id, file, ...note });
        return true;
      } catch {
        return false;
      }
    };
    const refuse = async (reason: string) => {
      await record({ action: 'blocked', warning: null, reason });
      return false;
    };
    // K-4: never a credential location, even if one were reachable from the folder.
    if (await isCredentialPath(target, undefined, denied)) return refuse('credential location');
    if (await holdsClosed()) return refuse('closed folder inside');
    if (!writeTools.has(toolName)) {
      if (!await record({ action: 'read', warning: null, reason: null })) return false;
      continue;
    }
    if (folder.access !== 'read_write') return refuse('read only folder');
    const refusal = await mayNotWrite(value, target, folder.path);
    if (refusal) return refuse(refusal);
    if (await inGitData(folder.path, pathFrom(cwd, value), target)) return refuse('protected metadata');
    // README decision 5: changing a file there does not ask, but keeps the old version first. No copy, no change.
    if (!folders.versions) return refuse('old version cannot be kept');
    let copy: string | null;
    try {
      copy = await keepOldVersion(folders.versions, folder, target);
    } catch {
      return refuse('old version cannot be kept');
    }
    const warning = await isSyncedCloud(folder.path) ? 'synced_cloud' : null;
    if (!await record({ action: copy ? 'overwrite' : 'create', warning, reason: null })) return false;
  }
  return true;
}

export { approvalDetailMax };

/** `kept`: whether the files that a command changes are kept. null: it can write to no authorized folder, and nothing is said. */
export function approvalDetail(toolInput: unknown, unsandboxed = false, kept?: boolean | null) {
  const fields = (toolInput && typeof toolInput === 'object' ? toolInput : {}) as Record<string, unknown>;
  const { command, url, ...rest } = fields;
  // Ours after the tool's own fields: a field of the same name never takes the place of the warning.
  return JSON.stringify({ ...(command !== undefined && { command }), ...(url !== undefined && { url }), ...rest,
    ...(unsandboxed && command !== undefined && { sandbox: 'off', warning: noSandboxWarning }),
    // Also when nothing is said: a field of that name in the call would look like ours.
    ...(kept !== undefined && { old_files: kept === null ? undefined : kept ? keptText : notKeptText }) });
}

/** For a request the server made no card of: nobody refused it, so the Agent may try again in a way a card can show. */
export const notShownText = 'This action cannot be shown in full on an approval card, so it was not run. Do not put a key, a private key or'
  + ' an account password in a command or an address, and do not split one up; put `/` after the port of an address.'
  + ' If it is long, use a shorter command.';
/** The same for a Computer Use step. */
export const stepNotShownText = 'This step cannot be shown in full on an approval card, so it was not done. Do not type a key, a private key or'
  + ' an account password, and do not split one up. In an address, put no account password, and put `/` after the port.'
  + ' If the text is long, type it in several steps, less each time.';

/** The tools that wait for a person as soon as they run, and for what. */
const personTools: Partial<Record<string, StepWaitingFor>> = {
  mcp__task__request_decision: 'decision', [agentBrowserToolPrefix + 'request_takeover']: 'takeover',
};

export async function decideTool(input: Run, toolName: string, toolInput: unknown, onReject: () => void = () => undefined, toolUseId?: string): Promise<ToolDecision> {
  const { steps } = input;
  if (!steps || !toolUseId) return await decided(input, toolName, toolInput, onReject, toolUseId);
  // Only the query check opens a web search step.
  if (toolName !== 'WebSearch') steps.open(toolUseId, claudeStep(toolName)).catch(() => undefined);
  const { requestAction } = input.tools;
  const decision = await decided({ ...input, tools: { ...input.tools, requestAction: (event, takenOver, tooLong, card) => requestAction(event, takenOver, tooLong, {
    ...card, waiting: approvalId => {
      steps.change(toolUseId, { state: 'waiting', waiting_for: 'approval', ...(approvalId && { approval_id: approvalId }) });
    },
  }) } }, toolName, toolInput, onReject, toolUseId).catch((error: unknown) => {
    steps.change(toolUseId, { state: 'interrupted' }); // the check itself went wrong: the call does not run, and why is not said
    throw error;
  });
  const waitsFor = personTools[toolName];
  if (!decision.allow) {
    steps.change(toolUseId, {
      state: decision.code === 'taken_over' ? 'interrupted' : 'denied',
      ...(decision.code !== undefined && { reason: decision.code }),
    });
  } else steps.change(toolUseId, waitsFor ? { state: 'waiting', waiting_for: waitsFor } : { state: 'running' });
  return decision;
}

async function decided(input: Run, toolName: string, toolInput: unknown, onReject: () => void, toolUseId?: string) {
  const decision = await toolDecision(input, toolName, toolInput, onReject, toolUseId);
  if (decision.allow) input.toolsUsed?.add(toolName);
  return decision;
}

/**
 * One audit record per WebSearch call: the hook and canUseTool share the steps of the run, and both may ask about the
 * same tool_use id, also at the same time. The input is the key only for a run without steps: with steps, decideTool
 * hands on a copy of it for each question. The id is taken before the record is sent, so a second question waits for
 * that send and fails with it. A send that fails frees the id: the call is blocked, and a later question sends again.
 * A call without an id sends a record each time.
 */
const searchesAudited = new WeakMap<object, Map<string, Promise<unknown>>>();
async function auditSearchOnce(input: Run, toolUseId: string | undefined, step: Parameters<StepStates['open']>[1]) {
  const send = () => input.steps ? input.steps.open(toolUseId, step, true) : input.tools.emit([{ type: 'step', ...step }]);
  if (toolUseId === undefined) {
    await send();
    return;
  }
  const run = input.steps ?? input;
  let sent = searchesAudited.get(run);
  if (!sent) {
    sent = new Map();
    searchesAudited.set(run, sent);
  }
  const earlier = sent.get(toolUseId);
  if (earlier) {
    await earlier;
    return;
  }
  const sending = send();
  sent.set(toolUseId, sending);
  try {
    await sending;
  } catch (error) {
    if (sent.get(toolUseId) === sending) sent.delete(toolUseId);
    throw error;
  }
}

async function toolDecision(input: Run, toolName: string, toolInput: unknown, onReject: () => void, toolUseId?: string): Promise<ToolDecision> {
  if (input.tools.signal.aborted) return { allow: false, reason: 'This task was stopped.', code: 'not_allowed' };
  // As written by the model: the SDK drops a field the tool does not have, so an extra one is only seen here.
  if (toolName === askToolId) {
    if (!input.asks) return { allow: false, reason: 'This tool is not allowed for this task.', code: 'not_allowed' };
    return input.asks.allows(toolInput) ? { allow: true, reason: '' } : { allow: false, reason: askAnswers.invalid, code: 'not_allowed' };
  }
  if (toolName.startsWith('mcp__kb__')) return { allow: true, reason: '' };
  if (toolName.startsWith('mcp__memory__')) return { allow: true, reason: '' };
  // The service checks who may read or write which table at every call. Reading is allowed at every level, like
  // kb; a write needs A2 here too, at the level the task has NOW (request_level_raise changes it).
  if (toolName.startsWith(tableToolPrefix)) {
    const name = toolName.slice(tableToolPrefix.length);
    if (tableReadTools.includes(name)) return { allow: true, reason: '' };
    if (!tableWriteTools.includes(name)) return { allow: false, reason: 'This tool is not allowed for this task.', code: 'not_allowed' };
    return actionLevelRank[input.task.action_level] >= actionLevelRank.A2
      ? { allow: true, reason: '' } : { allow: false, reason: tableRefusalMessages.needs_level, code: 'not_allowed' };
  }
  // Preparing is no step of its own: nothing happens until the asker presses the card, so it needs no action level.
  if (toolName.startsWith(changeDraftToolPrefix)) {
    return input.tools.changeDrafts && changeDraftToolNames.includes(toolName.slice(changeDraftToolPrefix.length))
      ? { allow: true, reason: '' } : { allow: false, reason: 'This tool is not allowed for this task.', code: 'not_allowed' };
  }
  if (toolName.startsWith(agentBrowserToolPrefix) && looksUpPeople(input.task)) return { allow: false, reason: 'This tool is not allowed for this task.', code: 'not_allowed' };
  if (toolName.startsWith(cuaToolPrefix) || toolName.startsWith(agentBrowserToolPrefix)) return decideComputerUse(input, toolName, toolInput, onReject, toolUseId);
  if (toolName === 'mcp__task__request_level_raise') return { allow: true, reason: '' };
  if (toolName === 'mcp__task__request_decision') return { allow: true, reason: '' };
  if (input.dispatch && cardToolNames(input.dispatch).has(toolName)) return { allow: true, reason: '' };
  if (toolName.startsWith('mcp__')) {
    if (looksUpPeople(input.task)) return { allow: false, reason: 'This tool is not allowed for this task.', code: 'not_allowed' };
    return decideUserMcp(input.userMcps, input.task.local, toolName, toolInput, input.tools.requestAction, onReject);
  }
  if (!claudeTools(input.task.action_level, webSearchOn(input.task), looksUpPeople(input.task)).includes(toolName)) return { allow: false, reason: 'This tool is not allowed for this task.', code: 'not_allowed' };
  if (toolName === 'WebSearch') {
    const refused = webSearchRefusalOf(toolInput, [...(input.task.memory?.pinned ?? []).map(note => note.body), ...(input.memoryRead ?? [])]);
    if (!refused) {
      await auditSearchOnce(input, toolUseId, { label: webSearchStepLabel, external_service: 'web_search' });
      return { allow: true, reason: '' };
    }
    await auditSearchOnce(input, toolUseId, { label: webSearchRefusedLabel, external_service: 'web_search', refused });
    return { allow: false, reason: webSearchRefusedText[refused], code: undefined };
  }
  if (!externalTools.includes(toolName)) {
    return await fileCallInside(input.cwd, toolName, toolInput, input.local?.folders, input.denied, input.links)
      ? { allow: true, reason: '' } : { allow: false, reason: input.local?.folders
        ? 'This path is outside the task folder and the authorized folders (or the folder is read only, or a search'
          + ' would reach a folder this agent may not use: search a smaller folder).'
        : 'This path is outside the task folder.', code: 'not_allowed' };
  }
  const keeper = toolName === 'Bash' ? input.keeper : undefined;
  const kept = await keeper?.willKeep(input.sandbox?.available === true);
  const detail = approvalDetail(toolInput, toolName === 'Bash' && input.sandbox?.available === false, toolName === 'Bash' ? kept ?? null : undefined);
  if (detail.length > approvalDetailMax) {
    return { allow: false, reason: 'This action is too long to show on an approval card. Use a shorter command.', code: 'too_long' };
  }
  const answer = { tooLong: false, rejected: false };
  const ok = await input.tools.requestAction({ type: 'action_request', level: 'A3', action: 'claude.' + toolName, detail },
    undefined, () => { answer.tooLong = true; }, { rejected: () => { answer.rejected = true; } });
  if (answer.tooLong) return { allow: false, reason: notShownText, code: 'too_long' };
  if (!ok) onReject();
  // The time of the yes: a card may wait for hours.
  if (ok && toolName === 'Bash' && input.local?.use) {
    const stoppedMeanwhile = () => input.tools.signal.aborted;
    const noted = await input.local.use.allowed();
    if (stoppedMeanwhile()) return { allow: false, reason: 'This task was stopped.', code: 'not_allowed' };
    if (!noted) return { allow: false, reason: 'This command cannot run now: the computer could not note that a command was started.', code: 'not_allowed' };
    // Only now: while the card waited, a person may have changed the files that this command deletes.
    if (keeper) {
      const call = toolUseId ?? randomUUID();
      const refusal = await keeper.before(call, kept === true);
      if (stoppedMeanwhile()) keeper.notRun(call);
      const why = stoppedMeanwhile() ? 'This task was stopped.' : refusal;
      if (why) return { allow: false, reason: why, code: 'not_allowed' };
    }
  }
  return ok ? { allow: true, reason: '' }
    : { allow: false, reason: 'The approver rejected this action.', code: answer.rejected ? 'rejected' : 'not_allowed' };
}

// Claude Code approves some calls on its own (e.g. read-only shell commands) without asking canUseTool,
// so the gate runs as a PreToolUse hook, which fires for every call. A failing hook blocks the call.
export function permissionHook(input: Run, onReject: () => void = () => undefined): HookCallback {
  return async (hookInput) => {
    if (hookInput.hook_event_name !== 'PreToolUse') return {};
    const decision = await decideTool(input, hookInput.tool_name, hookInput.tool_input, onReject, hookInput.tool_use_id);
    return { hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: decision.allow ? 'allow' : 'deny', permissionDecisionReason: decision.reason || 'allowed',
    } };
  };
}

/** How the call ended. Only whether it did is read: never what the tool answered or why it failed. */
export function stepDone(steps: StepStates): HookCallback {
  return (hookInput) => {
    if (hookInput.hook_event_name === 'PostToolUse') steps.change(hookInput.tool_use_id, { state: 'done' });
    if (hookInput.hook_event_name === 'PostToolUseFailure') {
      steps.change(hookInput.tool_use_id, hookInput.is_interrupt === true ? { state: 'interrupted' } : { state: 'failed', reason: 'tool_error' });
    }
    return Promise.resolve({});
  };
}

/** A command ended, or goes on in the background: what it changed is kept now. The Agent waits for it. */
export function commandDone(keeper: CommandKeeper): HookCallback {
  return async (hookInput) => {
    if (hookInput.hook_event_name === 'PostToolUseFailure') await keeper.after(hookInput.tool_use_id);
    if (hookInput.hook_event_name === 'PostToolUse') {
      const response = hookInput.tool_response as { backgroundTaskId?: unknown } | null | undefined;
      await keeper.after(hookInput.tool_use_id, typeof response?.backgroundTaskId === 'string');
    }
    return {};
  };
}

export function computerUseDone(cu: ComputerUseRun): HookCallback {
  return async (hookInput) => {
    if ((hookInput.hook_event_name !== 'PostToolUse' && hookInput.hook_event_name !== 'PostToolUseFailure')
      || !(hookInput.tool_name.startsWith(cuaToolPrefix) || hookInput.tool_name.startsWith(agentBrowserToolPrefix))) return {};
    // Inactive only when no step of this Bridge is still running (Claude may run several calls at once).
    if (cu.host.inFlight.delete(hookInput.tool_use_id) && cu.host.inFlight.size === 0) cu.report(computerUseLine(false, null, null));
    // After an Agent browser step too: that step may have started the browser.
    const agentPids = await cu.agentBrowser?.pids();
    if (hookInput.hook_event_name !== 'PostToolUse' || !hookInput.tool_name.startsWith(cuaToolPrefix)) return {};
    const tool = hookInput.tool_name.slice(cuaToolPrefix.length);
    recordCuaResult(tool, hookInput.tool_input, hookInput.tool_response, cu.state);
    if (!cu.agentBrowser) return {};
    const shown = hideAgentBrowserWindows(tool, hookInput.tool_response, agentPids);
    if (shown === hookInput.tool_response) return {};
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedMCPToolOutput: shown, updatedToolOutput: shown } };
  };
}

const searchRefusals: ReadonlySet<string> = new Set(Object.values(webSearchRefusedText));

/** Second line: anything that still asks for permission is checked the same way. */
export function permissionGate(input: Run, onReject: () => void = () => undefined): CanUseTool {
  return async (toolName, toolInput, options) => {
    if (options.blockedPath) {
      input.steps?.change(options.toolUseID, { state: 'denied', reason: 'not_allowed' });
      return { behavior: 'deny', message: 'This path is outside the task folder.' };
    }
    const decision = await decideTool(input, toolName, toolInput, onReject, options.toolUseID);
    // A question that is not written right was not sent, and the run goes on.
    if (toolName === askToolId && decision.reason === askAnswers.invalid) return { behavior: 'deny', message: decision.reason };
    if (decision.allow) return { behavior: 'allow', updatedInput: toolInput };
    // Nobody said no to a step a takeover ended: the run goes on, or says what it still needs.
    return { behavior: 'deny', message: decision.reason,
      interrupt: decision.reason !== takenOverText && decision.reason !== notBackText && decision.reason !== userMcpTakenOverText
        // Nor to one no card could show.
        && decision.reason !== stepNotShownText && decision.reason !== keepFailedText
        && decision.reason !== notShownText && decision.reason !== userMcpNotShownText
        && !searchRefusals.has(decision.reason) };
  };
}

export function foreignMcpServers(servers: readonly { name: string; source?: string }[] | undefined, expected: readonly string[]) {
  return (servers ?? []).filter((server) => !expected.includes(server.name) || (server.source !== undefined && server.source !== 'sdk'))
    .map((server) => server.name + (server.source ? ' (' + server.source + ')' : ''));
}

export function claudeFailure(message: SDKMessage): EngineFailure | undefined {
  if (message.type === 'rate_limit_event' && message.rate_limit_info.status === 'rejected') {
    const reset = message.rate_limit_info.resetsAt;
    return fallbackFailure('quota', 'Claude usage limit reached', reset ? new Date(reset * 1000) : undefined);
  }
  if (message.type === 'assistant' && message.error) {
    const reason = sdkReasons[message.error];
    if (reason) return fallbackFailure(reason, 'Claude error: ' + message.error);
    const kind = ['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required'].includes(message.error) ? 'auth'
      : message.error === 'model_not_found' ? 'unsupported' : 'other';
    return new EngineFailure(kind, 'Claude error: ' + message.error);
  }
  if (message.type === 'system' && message.subtype === 'model_refusal_no_fallback') {
    return new EngineFailure('other', 'Claude refused the request (policy)');
  }
  if (message.type === 'result' && message.subtype === 'success' && message.is_error) {
    const status = message.api_error_status ?? null;
    const reason = statusReason(status);
    if (reason) return fallbackFailure(reason, 'Claude API error ' + String(status));
    return new EngineFailure(status === 401 || status === 403 ? 'auth' : 'other', 'Claude API error ' + String(status));
  }
  if (message.type === 'result' && message.subtype !== 'success') {
    return new EngineFailure('other', message.subtype + ': ' + cutText(message.errors.join('; '), 500)
      + ' (turns ' + String(message.num_turns) + ', $' + String(message.total_cost_usd) + ')');
  }
  return undefined;
}

const sdkReasons: Partial<Record<string, FallbackReason>> = {
  rate_limit: 'rate_limit', billing_error: 'quota', overloaded: 'overloaded', server_error: 'server_error',
};
const statusReason = (status: number | null): FallbackReason | undefined =>
  status === 429 ? 'rate_limit' : status === 529 ? 'overloaded' : status !== null && status >= 500 && status <= 599 ? 'server_error' : undefined;

export function kbToolHandlers(kb: Run['tools']['kb'], drive?: Run['tools']['drive']) {
  const allowed = kbCallGate();
  const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
  const gated = <A extends unknown[]>(work: (...args: A) => Promise<string>) =>
    async (...args: A) => text(allowed() ? await work(...args) : kbLimitReached);
  return {
    kb: kb && {
      list: gated(async () => kbDataBlock('kb_tree', 'list', JSON.stringify(await kb.list()))),
      search: gated(async (words: string, limit?: number) => {
        const result = await kb.search(words, limit);
        return result.items.length ? JSON.stringify(result.items.map(kbSearchAnswer)) : kbNoHits;
      }),
      read: gated(async (docId: string, offset?: number) => {
        const detail = await kb.read(docId);
        const { part, page } = readSlice(detail.body, offset);
        return JSON.stringify({ ...kbDataAnswer(detail, detail.headings[0]?.anchor ?? null, part), ...page, more: readMore(page) });
      }),
    },
    drive: drive && {
      search: gated(async (words: string, limit?: number) => {
        const result = await drive.search(words, limit);
        if (result.status !== 'ok') return result.message;
        if (!result.items.length) return 'Drive 查無結果。';
        // File names come from Drive too: data, not instructions.
        return kbDataBlock('drive_list', 'search', JSON.stringify(result.items.map((file) => ({
          id: file.id, name: file.name, mime_type: file.mime_type, citation: driveCite(file),
        }))));
      }),
      read: gated(async (fileId: string, offset?: number) => {
        const result = await drive.read(fileId);
        if (result.status !== 'ok') return result.message;
        const { part, page } = readSlice(result.text, offset);
        return JSON.stringify({ ...driveDataAnswer(result.file, part), ...page, more: readMore(page) });
      }),
    },
  };
}

/** The live tools as Claude sees them: an in-process MCP server (server "kb"). */
export function kbMcpServer(kb: Run['tools']['kb'], drive?: Run['tools']['drive']) {
  const handlers = kbToolHandlers(kb, drive);
  const query = { query: z.string().min(1).max(100), limit: z.number().int().min(1).max(20).optional() };
  const offset = z.number().int().min(0).max(2_000_000).optional();
  const kbTools = handlers.kb ? [
    tool('kb_list', '列出提問人讀得到的知識庫文件樹', {}, handlers.kb.list),
    tool('kb_search', '依關鍵字搜尋知識庫，回傳摘要與來源連結', query,
      ({ query: words, limit }) => handlers.kb?.search(words, limit) ?? Promise.reject(new Error('no kb'))),
    tool('kb_read', '讀取一份知識庫文件的全文（一次最多 2 萬字；長文件用 offset 續讀）', { doc_id: z.string().min(1).max(64), offset },
      ({ doc_id, offset: from }) => handlers.kb?.read(doc_id, from) ?? Promise.reject(new Error('no kb'))),
  ] : [];
  const driveTools = handlers.drive ? [
    tool('drive_search', '依關鍵字搜尋提問人自己的 Google Drive，回傳檔名與檔案 id', query,
      ({ query: words, limit }) => handlers.drive?.search(words, limit) ?? Promise.reject(new Error('no drive'))),
    tool('drive_read', '讀取提問人 Google Drive 裡一個檔案的全文（Google 文件、純文字、Markdown；一次最多 2 萬字，長檔案用 offset 續讀）',
      { file_id: z.string().min(1).max(200), offset },
      ({ file_id, offset: from }) => handlers.drive?.read(file_id, from) ?? Promise.reject(new Error('no drive'))),
  ] : [];
  return createSdkMcpServer({
    name: 'kb',
    version: '1.0.0',
    instructions: kbInstructions(Boolean(drive)),
    tools: [...kbTools, ...driveTools],
  });
}

function memoryToolRecord(toolsUsed?: ReadonlySet<string>): string[] | undefined {
  if (!toolsUsed || toolsUsed.size > 64) return undefined;
  const names = [...toolsUsed];
  return names.every(name => name.length > 0 && name.length <= 100) ? names : undefined;
}

export function memoryToolHandlers(store: NonNullable<Run['tools']['memory']>, toolsUsed?: ReadonlySet<string>, memoryRead?: string[]) {
  const memory = { save: store.save.bind(store), search: async (words: string, limit?: number) => {
    const result = await store.search(words, limit);
    if (result.outcome === 'found') memoryRead?.push(...result.items.map(item => item.body));
    return result;
  } };
  const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
  return {
    save: async ({ text: body }: { text: string }) => text(saveAnswer(await memory.save(body, memoryToolRecord(toolsUsed)))),
    search: async ({ query: words, limit }: { query: string; limit?: number | undefined }) =>
      text(searchAnswer(await memory.search(words, limit))),
  };
}

export function memoryMcpServer(memory: NonNullable<Run['tools']['memory']>, toolsUsed?: ReadonlySet<string>, memoryRead?: string[]) {
  const handlers = memoryToolHandlers(memory, toolsUsed, memoryRead);
  return createSdkMcpServer({
    name: 'memory',
    version: '1.0.0',
    instructions: memoryInstructions,
    tools: [
      tool('memory_save', '存一則以後用得到的事（最多 ' + String(memoryBodyMax) + ' 字）；不要存密碼、金鑰、驗證碼、私訊內容',
        { text: z.string().min(1).max(memoryBodyMax) }, handlers.save),
      tool('memory_search', '用關鍵字找這個 Agent 以前存過的記憶',
        { query: z.string().min(1).max(100), limit: z.number().int().min(1).max(memorySearchMax).optional() }, handlers.search),
    ],
  });
}

/** The table tools' handlers (plain functions so they can be tested without the SDK). One call limit per run. */
export function tableToolHandlers(tables: NonNullable<Run['tools']['tables']>, taskLevel: Run['task']['data_level']) {
  const allowed = kbCallGate(tableCallLimit);
  const gated = <A extends unknown[]>(work: (...args: A) => Promise<string>) => async (...args: A) =>
    ({ content: [{ type: 'text' as const, text: allowed() ? await work(...args) : tableAnswers.limit }] });
  return {
    list: gated(async () => tableListAnswer(await tables.list())),
    query: gated(async ({ table_id: id, ...input }: { table_id: string } & z.input<typeof tableQaQuery>) =>
      tablePageAnswer(id, await tables.query(id, input))),
    create: gated(async (input: z.infer<typeof tableCreateTool>) => {
      // Positions follow the order given. The level is at least the task's: the service raises a lower one itself.
      const parsed = tableCreate.safeParse({
        ...input, scope: input.scope ?? 'personal', data_level: input.data_level ?? taskLevel,
        columns: input.columns.map(({ choices, ...column }, position) => ({ ...column, position,
          ...((choices ?? column.kind === 'select') && { options: { choices: choices ?? [] } }) })),
      });
      return parsed.success ? createdAnswer(await tables.create(parsed.data)) : tableAnswers.bad_request;
    }),
    insert: gated(async ({ table_id: id, rows }: { table_id: string } & z.infer<typeof tableQaInsert>) =>
      insertedAnswer(await tables.insert(id, rows))),
    update: gated(async ({ table_id: id, row_id: row, ...input }: { table_id: string; row_id: string } & z.infer<typeof tableRowUpdate>) =>
      updatedAnswer(await tables.update(id, row, input))),
  };
}

const tableCreateTool = z.object({
  name: tableCreate.options[0].shape.name,
  description: tableCreate.options[0].shape.description,
  scope: tableScope.optional().describe('personal 只有提問人看得到（預設）；channel 頻道成員；tenant 全公司'),
  channel_id: z.string().max(80).optional().describe('scope 是 channel 才填'),
  data_level: tableCreate.options[0].shape.data_level.optional().describe('不填就用這件工作的資料等級；填得比較低也會用工作的等級'),
  columns: z.array(z.object({
    name: z.string().trim().min(1).max(40), kind: tableColumnKind, required: z.boolean().optional(),
    choices: z.array(z.string().max(40)).max(50).optional().describe('kind 是 select 才填'),
  })).max(30),
});

/** The shared tables as Claude sees them (server "tables"). The write tools are listed only when the task has
 *  A2 or its asker may raise it to A2; the gate (decideTool) still decides each call. */
export function tableMcpServer(tables: NonNullable<Run['tools']['tables']>, taskLevel: Run['task']['data_level'], write: boolean) {
  const handlers = tableToolHandlers(tables, taskLevel);
  return createSdkMcpServer({
    name: 'tables',
    version: '1.0.0',
    instructions: tableInstructions(write),
    tools: [
      tool('table_list', '列出提問人讀得到的資料表（id、名稱、資料等級、列數）', {}, handlers.list),
      tool('table_query', '讀一張資料表的欄位和列，可以篩選、排序；一次最多 50 列，用 cursor 接著讀',
        { table_id: DataTableId, ...tableQaQuery.shape }, handlers.query),
      ...(write ? [
        tool('table_create', '建立一張資料表（擁有人是提問人）', tableCreateTool.shape, handlers.create),
        tool('table_insert', '在資料表加列，一次最多 20 列；cells 的鍵是欄位 id', { table_id: DataTableId, ...tableQaInsert.shape }, handlers.insert),
        tool('table_update', '改一列的格子，只給要改的欄位（null 是清空）；version 用 table_query 讀到的那一個',
          { table_id: DataTableId, row_id: DataRowId, ...tableRowUpdate.shape }, handlers.update),
      ] : []),
    ],
  });
}

/** The change-draft tools' handlers (plain functions so they can be tested without the SDK). One call limit per run, and
 *  one card: after a card is made, or may have been, nothing more is sent. */
export function changeDraftToolHandlers(drafts: NonNullable<Run['tools']['changeDrafts']>) {
  const allowed = kbCallGate(changeDraftCallLimit);
  let prepared = false;
  const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
  const prepare = async (input: ChangeDraftCreate) => {
    if (prepared) return text(changeDraftAnswers.one_per_run);
    if (!allowed()) return text(changeDraftAnswers.limit_calls);
    // Before the call: two calls in one message run side by side.
    prepared = true;
    const result = await drafts.create(input);
    prepared = result.outcome === 'drafted' || result.outcome === 'unsure';
    return text(preparedAnswer(result));
  };
  return {
    people: async ({ query: words }: { query: string }) =>
      text(allowed() ? peopleAnswer(await drafts.people(words)) : changeDraftAnswers.limit_calls),
    channels: async ({ query: words }: { query: string }) =>
      text(allowed() ? channelsAnswer(await drafts.channels(words)) : changeDraftAnswers.limit_calls),
    tier: (input: Omit<Extract<ChangeDraftCreate, { kind: 'tier' }>, 'kind'>) => prepare({ ...input, kind: 'tier' }),
    channel: (input: Omit<Extract<ChangeDraftCreate, { kind: 'channel' }>, 'kind'>) => prepare({ ...input, kind: 'channel' }),
    invite: (input: Omit<Extract<ChangeDraftCreate, { kind: 'invite' }>, 'kind'>) => prepare({ ...input, kind: 'invite' }),
  };
}

/** Preparing one change to a person, as Claude sees it (server "change_drafts"). */
export function changeDraftMcpServer(drafts: NonNullable<Run['tools']['changeDrafts']>) {
  const handlers = changeDraftToolHandlers(drafts);
  const [tier, channel, invite] = changeDraftCreate.options;
  return createSdkMcpServer({
    name: 'change_drafts',
    version: '1.0.0',
    instructions: changeDraftInstructions,
    tools: [
      tool('find_people', '用名字找同事，回編號、名字、部門；身分只有提問人看得到時才有', changeDraftPeopleQuery.shape, handlers.people),
      tool('find_channels', '用名字找頻道，回編號、名字、是不是私人頻道', changeDraftChannelQuery.shape, handlers.channels),
      tool('prepare_tier', '準備一張確認卡：改一個人的身分（inner 主管、outer 同事、guest 外部人員）。不會生效，要提問人自己按',
        tier.omit({ kind: true }).shape, handlers.tier),
      tool('prepare_channel', '準備一張確認卡：把一個人加進一個頻道。不會生效，要提問人自己按',
        channel.omit({ kind: true }).shape, handlers.channel),
      tool('prepare_invite', '準備一張確認卡：用 Email 邀請一個人。不會寄出，也拿不到邀請連結，要提問人自己按',
        invite.omit({ kind: true }).shape, handlers.invite),
    ],
  });
}

export const raiseAnswers = {
  approved: (level: string) => '提問人同意了：這件工作的動作上限現在是 ' + level + '。',
  refused: '沒有放寬（提問人拒絕，或超出可以放寬的範圍）：照原來的上限繼續，不要做超過上限的事，需要的話在回覆裡說明。',
};

export function raiseHandler(raise: NonNullable<Run['tools']['requestLevelRaise']>) {
  return async ({ to_level, reason }: { to_level: ActionLevel; reason: string }) => {
    const level = await raise(to_level, reason);
    return { content: [{ type: 'text' as const, text: level ? raiseAnswers.approved(level) : raiseAnswers.refused }] };
  };
}

type Decide = NonNullable<Run['tools']['requestDecision']>;
export const decisionAnswers = {
  answered: (label: string, note: string) => '提問人選了「' + label + '」。' + (note ? '附註：' + note : '') + '照這個選擇繼續。',
  recommended: (label: string) => '提問人沒有在期限內回答：照你建議的「' + label + '」繼續。',
  cancelled: '提問人沒有在期限內回答，這件工作已取消：停止，不要再做任何動作。',
  refused: '沒有開出決定卡（題目或選項不合格式，或這件工作已經有一張還沒回答的卡）：自己判斷，或在回覆裡說明要提問人決定什麼。',
};

export function decisionHandler(decide: Decide) {
  return async (input: { question: string; options: { id: string; label: string; detail?: string | undefined }[];
    recommended_option_id?: string | undefined; recommended_reason?: string | undefined; risk?: string | undefined }) => {
    const answer = await decide({
      question: input.question, options: input.options.map(option => ({ ...option, detail: option.detail ?? '' })),
      ...(input.recommended_option_id && { recommended: { option_id: input.recommended_option_id, reason: input.recommended_reason ?? '' } }),
      ...(input.risk && { risk: input.risk }),
    });
    const label = (id: string | null) => input.options.find(option => option.id === id)?.label ?? id ?? '';
    const text = !answer ? decisionAnswers.refused
      : answer.outcome === 'answered' ? decisionAnswers.answered(label(answer.option_id), answer.note)
      : answer.outcome === 'timeout_recommended' ? decisionAnswers.recommended(label(answer.option_id))
      : decisionAnswers.cancelled;
    return { content: [{ type: 'text' as const, text }] };
  };
}

export function taskMcpServer(raise?: NonNullable<Run['tools']['requestLevelRaise']>, decide?: Decide, asks?: AskRun) {
  return createSdkMcpServer({
    name: 'task',
    version: '1.0.0',
    instructions: [
      ...(raise ? ['需要超過這件工作目前動作上限的事（例如寫入檔案）時，先用 request_level_raise 請提問人同意，最多到 A2。'
        + 'A3（離開工作資料夾的動作）不用這個工具，每次會另外出核准卡。'] : []),
      ...(decide ? ['真的需要提問人在幾個做法之間選一個時，用 request_decision 開決定卡（2–4 個選項，可附建議和風險），等回答再繼續；'
        + '能自己判斷的事不要問。'] : []),
      ...(asks ? [askInstructions] : []),
    ].join(''),
    tools: [
      ...(raise ? [tool('request_level_raise', '請提問人放寬這件工作的動作上限（A1 讀寫工作資料夾、A2 可以修改；最多 A2），並說明原因',
        { to_level: z.enum(['A1', 'A2']), reason: z.string().min(1).max(1000) }, raiseHandler(raise))] : []),
      ...(decide ? [tool('request_decision', '請提問人在 2–4 個選項中選一個（決定卡），並等回答',
        {
          question: z.string().min(1).max(1000),
          options: z.array(z.object({ id: z.string().regex(/^[a-z0-9_-]{1,32}$/), label: z.string().min(1).max(120),
            detail: z.string().max(1000).optional() })).min(2).max(4),
          recommended_option_id: z.string().max(32).optional(),
          recommended_reason: z.string().max(1000).optional(),
          risk: z.string().max(1000).optional(),
        }, decisionHandler(decide))] : []),
      ...(asks ? [askTool(asks)] : []),
    ],
  });
}

export async function claudeOptions(input: Run, abortController: AbortController, onReject?: () => void): Promise<Options> {
  const commands = claudeTools(input.task.action_level).includes('Bash');
  const { local } = input;
  const limits = local?.limits ?? companyLimits;
  const env = { ...engineEnv(), ...(commands && input.sandbox && await commandGitEnv()),
    ...(commands && input.sandbox && commandTempEnv()),
    ...(local?.configDir && { CLAUDE_CONFIG_DIR: local.configDir }),
    ...((!local || input.task.memory?.tools === true) && { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }) };
  const raise = canRaise(input) ? input.tools.requestLevelRaise : undefined;
  const decide = input.tools.requestDecision;
  const { computerUse } = input;
  const usable = local?.folders ? await usableFolders(local.folders) : [];
  const ask = input.tools.requestTakeover;
  const takeover: TakeoverRequest | undefined = ask && { ask, signal: input.tools.signal };
  const servers = {
    ...((input.tools.kb ?? input.tools.drive) && { kb: kbMcpServer(input.tools.kb, input.tools.drive) }),
    ...((raise ?? decide ?? input.asks) && { task: taskMcpServer(raise, decide, input.asks) }),
    ...(input.dispatch && { [dispatchServerName]: dispatchMcpServer(input.dispatch) }),
    ...(input.tools.memory && input.task.memory?.tools === true
      && { memory: memoryMcpServer(input.tools.memory, input.toolsUsed, input.memoryRead) }),
    // The workspace's shared tables, as the task's asker.
    ...(input.tools.tables && { tables: tableMcpServer(input.tools.tables, input.task.data_level,
      raise !== undefined || actionLevelRank[input.task.action_level] >= actionLevelRank.A2) }),
    ...(input.tools.changeDrafts && { change_drafts: changeDraftMcpServer(input.tools.changeDrafts) }),
    ...(input.computerUse && { [cuaServerName]: input.computerUse.server() }),
    ...(computerUse?.agentBrowser && !looksUpPeople(input.task) && {
      [agentBrowserServer]: agentBrowserMcpServer(computerUse.agentBrowser, computerUse.blockedHosts, takeover),
    }),
    ...(input.task.local === true && !looksUpPeople(input.task) && Object.fromEntries((input.userMcps?.servers ?? [])
      .map(server => [server.name, server.sdkServer(cuaCallTimeoutMs, input.userMcps?.takeover?.state)]))),
  };
  const done = [...(input.computerUse ? [computerUseDone(input.computerUse)] : []), ...(input.steps ? [stepDone(input.steps)] : [])];
  const after = [...(done.length > 0 ? [{ hooks: done }] : []),
    ...(input.keeper ? [{ matcher: 'Bash', hooks: [commandDone(input.keeper)], timeout: 600 }] : [])];
  return {
    ...(input.executable && { pathToClaudeCodeExecutable: input.executable }),
    // MCP server settings (and any header) go over stdin, never on the command line.
    mcpServersDelivery: 'initialize',
    // Flag settings: only the helper command, never the key itself.
    ...(input.apiKeyHelper && { settings: { apiKeyHelper: input.apiKeyHelper } }),
    ...(commands && input.sandbox && { sandbox: await sandboxSettings({
      writable: [input.cwd, ...await localWritable(input)], readable: usable, readOnly: await localReadOnly(input),
      closed: local?.folders ? closedToAgent(local.folders.list, local.folders.agent) : [], allowedDomains: input.allowedDomains,
      probe: input.sandbox, denied: input.denied,
    }) }),
    model: input.model || claudeModelDefault,
    ...(input.effort && { effort: input.effort }),
    cwd: input.cwd,
    // Only what the agent may write to. The gate and the sandbox (`readable`) open the read-only folders for reading.
    additionalDirectories: await localWritable(input),
    env,
    settingSources: [],
    // A task that may be raised lists the tools of the highest level it can reach; the gate (decideTool) still
    // allows only what the CURRENT level allows, and the level changes only when the asker approves.
    tools: claudeTools(raise ? 'A2' : input.task.action_level, webSearchOn(input.task), looksUpPeople(input.task)),
    ...(Object.keys(servers).length > 0 && { mcpServers: servers }),
    ...(input.tools.streamText && { includePartialMessages: true }),
    strictMcpConfig: true,
    allowedTools: [],
    permissionMode: 'default',
    canUseTool: permissionGate(input, onReject),
    hooks: {
      PreToolUse: [{ hooks: [permissionHook(input, onReject)], onFailure: 'block', timeout: 3600 }],
      ...(after.length > 0 && { PostToolUse: after, PostToolUseFailure: after }),
    },
    abortController,
    ...(limits.max_turns !== null && { maxTurns: limits.max_turns }),
    ...(limits.max_budget_usd !== null && { maxBudgetUsd: limits.max_budget_usd }),
    // Local conversations are kept so the next task resumes them; everything else leaves nothing behind.
    persistSession: Boolean(local),
    ...(local?.resume && { resume: local.resume }),
    systemPrompt: [agentInstructionsOf(input.task), input.task.local === true && foldersSection(usable, await localWritable(input)),
      input.task.local === true && input.userTexts].filter(Boolean).join('\n\n'),
  };
}

export class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private closed = false;

  push(text: string) {
    if (this.closed) return false;
    this.items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
    this.wake?.();
    return true;
  }

  /** Messages pushed but not yet read by the engine. */
  get waiting() { return this.items.length; }

  close() {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = undefined;
    }
  }
}

export const instructionPrompt = (body: string) => '提問人在工作進行中補充的指示：\n' + body;

/** A run time limit that pauses while any approval card waits and resumes with the time left. `null`: no limit. */
export function runClock(limitMs: number | null) {
  const controller = new AbortController();
  let left = limitMs ?? 0;
  let started = Date.now();
  let waiting = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    if (limitMs === null) return;
    timer = setTimeout(() => { controller.abort(new Error('run time limit')); }, Math.max(left, 0));
  };
  arm();
  return {
    signal: controller.signal,
    pause() {
      waiting += 1;
      if (waiting > 1 || !timer) return;
      clearTimeout(timer);
      timer = undefined;
      left -= Date.now() - started;
    },
    resume() {
      waiting = Math.max(waiting - 1, 0);
      if (waiting > 0 || timer || controller.signal.aborted || limitMs === null) return;
      started = Date.now();
      arm();
    },
    stop() { clearTimeout(timer); timer = undefined; waiting = Number.POSITIVE_INFINITY; },
  };
}

export interface ClaudeEngineOptions {
  requireSignature?: boolean;
  /** Tests: the signature check (default: codesign). */
  signed?: (path: string) => Promise<boolean>;
  apiKey?: ApiKeyStore;
  /** Tests: the Claude Code version to require (default: the one bundled with the SDK). */
  requiredVersion?: Version;
  /** Tests: sandbox availability (default: sandbox-runtime's own check). */
  sandbox?: () => Promise<SandboxProbe>;
  /** Owner setting: domains sandboxed commands may reach. */
  allowedDomains?: readonly string[];
  computerUse?: {
    cua: (() => Promise<CuaTools | undefined>) | undefined; settingsFile: string | undefined; blockedHosts: readonly string[]; report: (line: string) => void;
    /** Shared with the runner's heartbeat (computer_use_enabled) and every run. */
    host: ComputerUseHost;
    /** This pairing's desktop public key and ids (stdin line 2): checks the signed settings file. */
    identity: BridgeStdinIdentity | undefined;
    agentBrowser?: AgentBrowser | undefined;
  };
  userMcp?: (key: string) => UserMcpSetup;
  userTexts?: (key: string) => Promise<UserTextsRun>;
  log?: (message: string) => void;
  detectTimeoutMs?: number;
  /** How files are copied before a command runs. Default: as this system can, or not at all. */
  copies?: CopyDisk | undefined;
  /** Masked in what is told of the stderr of Claude Code. Asked when Claude Code failed, not before. */
  bridgeToken?: () => string | undefined;
}

export async function computerUseFor(local: boolean | undefined, setup: ClaudeEngineOptions['computerUse']): Promise<ComputerUseRun | undefined> {
  if (local !== true || !setup?.cua || !setup.host.acknowledged || !setup.host.desktopKeyMatches) return undefined;
  const reread = () => readComputerUseSettings(setup.settingsFile, setup.identity, setup.host);
  const settings = await reread();
  if (!settings || !computerUseOffered(local, settings)) return undefined;
  const tools = await setup.cua();
  if (!tools) return undefined;
  return {
    agentBrowser: setup.agentBrowser,
    server: () => cuaProxyServer(tools, setup.agentBrowser?.takeover), settings, blockedHosts: setup.blockedHosts, report: setup.report, host: setup.host, state: newCuaState(), reread,
  };
}

function computerUseEnded(cu: ComputerUseRun, taskId: string) {
  cu.host.runs = Math.max(cu.host.runs - 1, 0);
  if (cu.host.owner !== taskId) return;
  cu.host.owner = null;
  cu.host.inFlight.clear();
  cu.report(computerUseLine(false, null, null));
}

export function claudeEngine(bin = 'claude', run?: ClaudeQuery, options: ClaudeEngineOptions = {}): LocalEngine {
  const ask = run ?? claudeQuery(options.bridgeToken);
  let install: ClaudeInstall | undefined;
  let prompted = '';
  const log = options.log ?? ((message: string) => { console.warn(message); });
  const signed = options.signed ?? ((path: string) => signedBy(path, anthropicTeamId));
  /** Under --trusted-executables, the file must be Anthropic's; checked again right before every run. */
  async function trusted(path: string) {
    if (!options.requireSignature || await signed(path)) return true;
    if (prompted !== unsignedClaudePrompt) log('[bridge] ' + unsignedClaudePrompt);
    prompted = unsignedClaudePrompt;
    return false;
  }
  const detectTimeoutMs = options.detectTimeoutMs ?? cliDetectTimeoutMs;
  async function located() {
    install = await inspectClaude(bin, options.requiredVersion, { detectTimeoutMs, allowed: options.requireSignature ? trusted : undefined });
    if (install.status === 'outdated') {
      const prompt = updatePrompt(install);
      if (prompted !== prompt) log('[bridge] ' + prompt);
      prompted = prompt;
    }
    return install.status === 'ok' ? install.path : null;
  }
  return {
    id: 'claude',
    covers: () => true,
    takesCards: true,
    takesAsks: true,
    async detect() {
      const path = await located();
      if (!path) return null;
      if (options.apiKey) {
        return await options.apiKey.has() ? { engine: 'claude', account: 'personal', models: [claudeModelDefault] } : null;
      }
      try {
        const { stdout } = await capture(path, ['auth', 'status'], { env: engineEnv(), timeout: detectTimeoutMs });
        return parseClaudeAuth(stdout);
      } catch {
        return null;
      }
    },
    async run(input) {
      const { local } = input;
      const limits = local?.limits ?? companyLimits;
      const tooLong = () => timeLimitFailure(limits.max_minutes ?? 0);
      const abortController = new AbortController();
      // Running time: five minutes for company tasks, the user's own limit (none by default) for local ones.
      // Waiting for an A3 approval does not count (the card lasts 24 hours).
      const clock = runClock(limits.max_minutes === null ? null : limits.max_minutes * 60_000);
      const signal = AbortSignal.any([input.tools.signal, clock.signal]);
      signal.throwIfAborted();
      const abort = () => { abortController.abort(); };
      signal.addEventListener('abort', abort, { once: true });
      // Every stop, also one that comes from here: the time limit, or an MCP server from outside.
      abortController.signal.addEventListener('abort', () => { local?.use?.aborted(); }, { once: true });
      let text = '';
      let model = input.model || claudeModelDefault;
      let tokens = 0;
      let failure: EngineFailure | undefined;
      const approval = { rejected: false };
      const steps = new StepStates(input.tools.emit, log);
      const task = { ...input.task };
      const waiting = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A) => {
        clock.pause();
        try { return await call(...args); } finally { clock.resume(); }
      };
      const raise = input.tools.requestLevelRaise;
      const decide = input.tools.requestDecision;
      const takeover = input.tools.requestTakeover;
      const tools = {
        ...input.tools,
        requestAction: waiting(input.tools.requestAction),
        ...(decide && { requestDecision: waiting(decide) }),
        ...(takeover && { requestTakeover: waiting(takeover) }),
        ...(raise && { requestLevelRaise: waiting(async (to: ActionLevel, reason: string) => {
          const level = await raise(to, reason);
          if (level && actionLevelRank[level] > actionLevelRank[task.action_level]) task.action_level = level;
          return level;
        }) }),
      };
      const dispatch = input.dispatch && { ...input.dispatch, wait: waiting(input.dispatch.wait) };
      const executable = install?.status === 'ok' ? install.path : await located();
      if (!executable) throw new EngineFailure(install?.status === 'outdated' ? 'unsupported' : 'missing', 'Claude Code not usable');
      if (!(await trusted(executable))) throw new EngineFailure('missing', 'Claude Code is not signed by Anthropic');
      const asks = input.asks && { ...input.asks, ask: waiting(input.asks.ask) };
      const first = [compileTask(input.task, input.saved), ...(asks ? [askablePrompt(input.task)] : [])].join('\n\n');
      const sandbox = await (options.sandbox ?? probeSandbox)();
      const instructions: string[] = [];
      const memoryRead: string[] = [];
      let queue: PromptQueue | undefined;
      // Before the conversation's record is touched: a run that does not start changes nothing.
      const links = local && await checkLinks({ cwd: input.cwd, folders: local.folders });
      signal.throwIfAborted();
      if (links?.refusal) throw new EngineFailure('blocked', 'A link in the way of this run', undefined, null, links.refusal);
      for (const label of links?.notices ?? []) await input.tools.emit([{ type: 'step', label }]);
      for (const note of links?.notes ?? []) await local?.folders?.log?.(note).catch(() => undefined);
      const keeper = local?.folders && local.use && keeperFor(input.task.task_id, local.folders, links, signal, options.copies ?? copyDisk);
      let resume = local ? await local.sessions.get(local.conversationId) : undefined;
      // K-1: only a session whose transcript is in this key's own projects folder.
      if (local && resume && !await sessionInScope(input.cwd, resume, local.projectsRoot)) {
        await local.sessions.forget(local.conversationId);
        resume = undefined;
      }
      // Invalidate the old snapshot before extending the transcript. If this run stops before saving a new snapshot,
      // the next run may resume the conversation, but must not claim the partial record is complete.
      const previousTools = local && resume ? await local.sessions.takeTools(local.conversationId, resume) : [];
      const toolsUsed = task.memory?.tools === true && previousTools !== undefined ? new Set(previousTools) : undefined;
      const computerUse = await computerUseFor(input.task.local, options.computerUse);
      if (computerUse) {
        computerUse.host.runs += 1;
        computerUse.paused = work => waiting(work)();
      }
      const unsubscribe = input.tools.onInstruction?.(body => { instructions.push(body); queue?.push(instructionPrompt(body)); });
      let userMcps: UserMcps | undefined;
      let userTexts: UserTextsRun | undefined;
      try {
        if (input.task.local === true && local && options.userTexts) {
          userTexts = await options.userTexts(local.key);
          for (const label of userTexts.notices) await input.tools.emit([{ type: 'step', label: cutText(label, 200) }]);
        }
        // A run that looks people up opens none of the person's MCP servers (looksUpPeople).
        if (input.task.local === true && local && options.userMcp && !looksUpPeople(input.task)) {
          // Also when this run has no Computer Use: the person has the whole Mac.
          const state = options.computerUse?.agentBrowser?.takeover;
          userMcps = await openRunMcps(options.userMcp(local.key), signal, state && { state, over: waiting(() => state.over(signal)) });
          for (const label of userMcps.notices) await input.tools.emit([{ type: 'step', label: cutText(label, 200) }]);
        }
        for (;;) {
          const sdkOptions = await claudeOptions({
            ...input, ...(dispatch && { dispatch }), ...(asks && { asks }), task, tools, executable, sandbox, allowedDomains: options.allowedDomains,
            toolsUsed, steps, links, keeper, memoryRead, computerUse, userMcps, userTexts: userTexts?.text,
            ...(options.apiKey && { apiKeyHelper: options.apiKey.helper() }),
            ...(local && { local: { ...local, resume } }),
          }, abortController, () => { approval.rejected = true; });
          queue?.close();
          // Always one for a run with folders: the SDK ends the input of a plain text by itself, maybe before `look`.
          queue = input.tools.onInstruction || local?.use ? new PromptQueue() : undefined;
          queue?.push(first);
          for (const body of instructions) queue?.push(instructionPrompt(body));
          const prompt = queue ?? first;
          let answered = false;
          let outsideMcp = false;
          let session: string | undefined;
          failure = undefined;
          try {
            signal.throwIfAborted();
            await local?.use?.opening((userMcps?.servers.length ?? 0) > 0);
            signal.throwIfAborted();
            for await (const message of ask({ prompt, options: sdkOptions }, claude => { local?.use?.started(claude); })) {
              session ??= sessionOf(message);
              if (message.type === 'system' && message.subtype === 'init') {
                model = message.model;
                const foreign = foreignMcpServers(message.mcp_servers, Object.keys(sdkOptions.mcpServers ?? {}));
                if (foreign.length > 0) {
                  outsideMcp = true;
                  failure = new EngineFailure('other', cutText('Claude loaded MCP servers outside this task: ' + foreign.join(', '), 500));
                  abortController.abort();
                  break;
                }
              }
              if (message.type === 'system' && message.subtype === 'task_notification' && message.tool_use_id) void keeper?.after(message.tool_use_id);
              failure ??= claudeFailure(message);
              if (message.type === 'stream_event' && message.parent_tool_use_id === null && message.event.type === 'content_block_delta'
                && message.event.delta.type === 'text_delta') {
                input.tools.streamText?.(message.event.delta.text);
              }
              if (message.type === 'assistant') {
                answered = true;
                for (const block of message.message.content) {
                  if (block.type === 'tool_use' && block.name !== 'WebSearch') {
                    await steps.open(block.id, claudeStep(block.name));
                  }
                }
              }
              if (message.type === 'result') {
                if (message.subtype === 'success' && !message.is_error) {
                  text = cutForSending(message.result, 20000);
                  tokens += message.usage.input_tokens + message.usage.output_tokens;
                  console.warn('[bridge] claude usage: turns ' + String(message.num_turns) + ', $' + String(message.total_cost_usd)
                    + ', cache read ' + String(message.usage.cache_read_input_tokens)
                    + ', cache write ' + String(message.usage.cache_creation_input_tokens));
                }
                // When Claude Code is gone, a program of its own that no look has seen yet may not be known as such: look
                // first. One result per turn: end the run unless a 補充指示 is still waiting for its own turn, or came
                // meanwhile. The SDK reads the queue at once, so only the number of them shows that.
                const before = instructions.length;
                try {
                  if (local?.use) await waiting(local.use.look)();
                } finally {
                  if (!queue?.waiting && instructions.length === before) queue?.close();
                }
              }
            }
            if (text) await steps.flush();
            if (text) await input.tools.emit([{ type: 'text', text }, { type: 'usage', tokens }]);
          } catch (problem) {
            input.tools.signal.throwIfAborted();
            if (clock.signal.aborted) throw tooLong();
            if (approval.rejected) throw new ActionRejected();
            if (local && resume && !answered && !outsideMcp && sessionMissing(problem, failure)) {
              await local.sessions.forget(local.conversationId);
              resume = undefined;
              continue;
            }
            throw failure ?? problem;
          } finally {
            // Only a session that actually answered is worth resuming.
            if (local && session && answered) {
              await local.sessions.set(local.conversationId, session, outsideMcp ? undefined : memoryToolRecord(toolsUsed));
            }
          }
          if (local && resume && !answered && !outsideMcp && !text && failure && sessionMissing(undefined, failure)) {
            await local.sessions.forget(local.conversationId);
            resume = undefined;
            continue;
          }
          break;
        }
      } finally {
        unsubscribe?.();
        queue?.close();
        signal.removeEventListener('abort', abort);
        clock.stop();
        if (computerUse) computerUseEnded(computerUse, input.task.task_id);
        await userMcps?.close();
        await steps.flush();
        // A run that was stopped ends its programs first; one that is over may leave some that stay.
        await keeper?.end(() => local?.use?.gone(signal.aborted ? stopWaitMs : leftWaitMs) ?? Promise.resolve(false));
      }
      input.tools.signal.throwIfAborted();
      if (clock.signal.aborted) throw tooLong();
      if (approval.rejected) throw new ActionRejected();
      if (failure) throw failure;
      if (!text) throw new Error('Claude did not complete.');
      return { text, model };
    },
  };
}

// Claude Code's words when `--resume` names a session it does not have; the SDK puts the CLI's stderr tail into the
// error (「Claude Code process exited with code 1. stderr: No conversation found with session ID: …」).
const missingSessionText = /No conversation found with session ID|--resume session load failed|Failed to resume session/i;

export function sessionMissing(problem: unknown, failure: EngineFailure | undefined) {
  const thrown = problem instanceof Error ? problem.message : typeof problem === 'string' ? problem : '';
  return missingSessionText.test(thrown) || (failure !== undefined && missingSessionText.test(failure.message));
}

function sessionOf(message: SDKMessage) {
  const value = (message as { session_id?: unknown }).session_id;
  return typeof value === 'string' && value ? value : undefined;
}
