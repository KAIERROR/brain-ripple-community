import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { HttpError, memberLeftKey, startBridge } from '@brain-ripple/bridge-mock/transport';
import { fixtureSignIn, pairBridge } from '@brain-ripple/bridge-mock/pair';
import { z } from 'zod';

import { AgentBrowser } from './agent-browser.ts';
import { keychainStore, readKeyFromStdin } from './api-key.ts';
import { blockedFolderSaid } from './blocked-folder.ts';
import type { BlockedFolder } from './blocked-folder.ts';
import { isLoopback, serverOrigins } from './server-url.ts';
import { claudeEngine } from './claude.ts';
import { codexEngine } from './codex.ts';
import { ComputerUseHost, computerUseOffered, readComputerUseSettings } from './computer-use.ts';
import { cuaConnection } from './cua-socket.ts';
import { executeWithEngines } from './engine.ts';
import { FolderUse } from './folder-use.ts';
import { runGh, untrustedGh } from './github.ts';
import { isExtensionCommand, keychainPlace, userExtensions } from './extensions.ts';
import { forgetCompany, noteCurrentFolders, noteOldFolders } from './folder-lists.ts';
import { forgetUnpaired, pairingMark } from './folders.ts';
import { helperLink } from './helper-link.ts';
import { leaveWorkspace } from './leaving.ts';
import { channelLines, folderRunner, folderWaiting, memberGate, readStdinStart, serveDesktop, stdinSecrets } from './desktop-channel.ts';
import { LocalRights } from './local-rights.ts';
import { ForgetIncomplete, localScopeOf, runLimitsReader } from './local-scope.ts';
import { fakeEngines, fakeStaffPlan } from './fake.ts';
import { noteProcessesReadable } from './ps-check.ts';
import { serverMarks } from './server-marks.ts';
import { bridgeFeatures, claudeStaffPlan, staffPlanExecution } from './staff-plan.ts';
import { repoKey, runKnowledgeSync } from './kb-sync.ts';
import { driveQaTools, fixtureRepoTools, ghRepoTools, kbQaTools } from './kb-qa.ts';
import { changeDraftTools } from './change-drafts-qa.ts';
import { memoryQaTools } from './memory-qa.ts';
import { tableQaTools } from './tables-qa.ts';
import { keepTempFoldersSwept } from './temp-folders.ts';
import { bootId, UseFiles } from './use-files.ts';
import { closeUserMcps } from './user-mcp-connect.ts';
import { userMcpKeyStore } from './user-mcp-keys.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'claude-auth': { type: 'string', default: 'subscription' },
    // Keychain item for the API key; one per Bridge profile.
    'api-key-profile': { type: 'string', default: 'default' },
    // Domains sandboxed commands may reach. Repeat for several; none = no network for commands.
    'allow-domain': { type: 'string', multiple: true },
    'limits-file': { type: 'string' },
    'scoped-claude-config': { type: 'boolean', default: false },
    api: { type: 'string', default: `http://localhost:${process.env['API_PORT'] ?? '4310'}` },
    web: { type: 'string' },
    'token-file': { type: 'string' },
    'token-stdin': { type: 'boolean', default: false },
    'desktop-status': { type: 'boolean', default: false },
    'pair-fixture': { type: 'string' },
    config: { type: 'string' },
    'kb-fixture': { type: 'string' },
    'kb-repo': { type: 'string', multiple: true },
    'repo-fixture': { type: 'string' },
    // CI and dev:demo: the real runner loop with fake engines (no AI). Optional account specs, e.g. claude:company:sonnet.
    'fake-engines': { type: 'string' },
    'computer-use-settings': { type: 'string' },
    'trusted-executables': { type: 'boolean', default: false },
    'codex-bin': { type: 'string' },
    'codex-cdhash': { type: 'string' },
    'block-host': { type: 'string', multiple: true },
    'detect-timeout-ms': { type: 'string' },
  },
});
if (positionals[0] === 'api-key') {
  const store = keychainStore(values['api-key-profile']);
  const command = positionals[1] ?? 'status';
  if (command === 'set') {
    if (process.stdin.isTTY) process.stdout.write('貼上 Anthropic API 金鑰後按 Enter（不會顯示）：');
    await store.set(await readKeyFromStdin());
    console.log('\n已存進鑰匙圈。用 --claude-auth api-key 啟動 Bridge 就會改用這把金鑰。');
  } else if (command === 'remove') {
    console.log(await store.remove() ? '已從鑰匙圈刪除。' : '鑰匙圈裡沒有這把金鑰。');
  } else {
    console.log(await store.has() ? '已設定（存在鑰匙圈）。' : '尚未設定。用 `api-key set` 設定。');
  }
  process.exit(0);
}
if (positionals[0] === 'user-mcp' && positionals[1] === 'forget') {
  const marks = serverMarks({ pairing: null });
  const gone = await forgetUnpaired(userExtensions({ store: userMcpKeyStore(values['api-key-profile']), pairing: null, marks }));
  console.log(gone.keys ? '你的 MCP 都已關閉，金鑰已從鑰匙圈刪除。' : '你的 MCP 都已關閉，但鑰匙圈裡可能還有金鑰。請自己刪除：' + keychainPlace);
  console.log(gone.lists ? '選過的資料夾清單也清掉了（資料夾和裡面的檔案都還在），之後要再選一次。'
    : '選過的資料夾清單沒有刪掉，桌面 App 可能還會用。要停掉，請在桌面 App 按「中斷配對」。');
  await marks.settled();
  // The desktop app reads this as "the keys are gone"; a list that stays authorizes nothing after the next pairing.
  process.exit(gone.keys ? 0 : 1);
}
const claudeAuth = values['claude-auth'];
if (!['subscription', 'api-key'].includes(claudeAuth)) throw new Error('--claude-auth 只能是 subscription 或 api-key。');

const { api, web } = serverOrigins(values.api, values.web, process.env['WEB_PORT'] ?? '5173');
const tokenFile = values['token-file'];
const person = values['pair-fixture'];
const tokenStdin = values['token-stdin'];
if ([Boolean(tokenFile), Boolean(person), tokenStdin].filter(Boolean).length !== 1) {
  throw new Error('選擇 --token-file、--token-stdin 或 --pair-fixture（僅供本機示範）。');
}
// The fixture sign-in exists only in local development; never try it against a server.
if (person && !isLoopback(api)) throw new Error('--pair-fixture 只能用在本機 API。');
const desktop = values['desktop-status'];
if (desktop) console.log = console.info = console.debug = (...items: unknown[]) => { console.error(...items); };
/** Gives when the line has left this process: the App reads it also when the Bridge is killed after that. */
const tellApp = (said: Readonly<Record<string, unknown>>) => new Promise<void>(resolve => {
  if (desktop) process.stdout.write('BRIDGE_STATUS ' + JSON.stringify(said) + '\n', () => { resolve(); });
  else resolve();
});
let runningNow = 0;
/** Whether a local task here may not have ended. Undefined: not known yet, and then the App is not told anything. */
let unfinished: boolean | undefined;
const nowSaid = () => ({ running: runningNow, ...(unfinished !== undefined && { unfinished }) });
const status = (running: number) => {
  runningNow = running;
  void tellApp(nowSaid());
};
const stdinLines = tokenStdin ? channelLines(process.stdin)[Symbol.asyncIterator]() : undefined;

const detectFlag = values['detect-timeout-ms'];
if (detectFlag !== undefined && !/^[1-9]\d{0,5}$/.test(detectFlag)) throw new Error('--detect-timeout-ms 要是 1–999999 的毫秒數。');
const detect = detectFlag === undefined ? {} : { detectTimeoutMs: Number(detectFlag) };
const fake = values['fake-engines'];
const stdin = stdinLines ? await readStdinStart(stdinLines, desktop, () => { process.stdin.destroy(); }) : undefined;
const cuaDriver = stdin?.desktop && stdin.cua ? cuaConnection(stdin.cua) : undefined;
// the Agent browser only when line 3 names the helper's socket too; without it everything is as before. Runs get
// it from computerUseFor only. One for the whole Bridge, connected on first use (helper-link.ts).
const agentBrowser = cuaDriver && stdin?.cua?.agent_browser ? new AgentBrowser(helperLink(stdin.cua.agent_browser)) : undefined;
const cuHost = new ComputerUseHost();
const settingsFile = values['computer-use-settings'];
const apiKey = fake === undefined && claudeAuth === 'api-key' ? keychainStore(values['api-key-profile']) : undefined;
const startedWith = stdin ? pairingMark(stdin.token) : null;
const marks = stdin?.desktop ? serverMarks({ pairing: startedWith }) : undefined;
const extensions = stdin?.desktop ? userExtensions({ store: userMcpKeyStore(values['api-key-profile']),
  pairing: startedWith, person: stdin.desktop, marks }) : undefined;
const notTidied = (problem: unknown) => { console.error('[bridge] MCP settings were not tidied: ' + (problem as Error).name); };
void extensions?.retryKeys().catch(notTidied);
const trustedOnly = values['trusted-executables'];
const codexBin = values['codex-bin'];
const codexCdhash = values['codex-cdhash'];
if (trustedOnly) console.warn('[bridge] 只執行可驗證簽章的程式：Claude Code 要是 Anthropic 簽章的，Codex 只用 App 內附、OpenAI 簽章的版本，不執行 gh（GitHub 來源不讀）。');
const codex = trustedOnly
  ? (codexBin && codexCdhash ? [codexEngine(codexBin, { ...detect, requireSignature: true, cdhash: codexCdhash })] : [])
  : [codexEngine(codexBin ?? 'codex', detect)];
const engines = fake === undefined ? [claudeEngine('claude', undefined, {
  bridgeToken: () => token,
  requireSignature: trustedOnly,
  ...(apiKey && { apiKey }),
  computerUse: {
    cua: cuaDriver, settingsFile, host: cuHost, identity: stdin?.desktop, agentBrowser,
    blockedHosts: [...new Set([api.hostname, web.hostname, ...(values['block-host'] ?? [])].map(host => host.toLowerCase()))],
    // Only the desktop app reads these lines.
    report: line => { if (desktop) process.stdout.write(line); },
  },
  allowedDomains: values['allow-domain'] ?? [],
  ...(extensions && { userMcp: extensions.setup, userTexts: extensions.texts }),
  ...detect,
}), ...codex]
  : fakeEngines(fake.trim() ? fake.split(/\s+/) : undefined);
const accounts = (await Promise.all(engines.map(engine => engine.detect()))).filter(account => account !== null);
const staffPlan = fake === undefined ? claudeStaffPlan('claude', undefined, { requireSignature: trustedOnly, ...(apiKey && { apiKey }), ...detect }) : fakeStaffPlan();
const features = bridgeFeatures(accounts, staffPlan);
if (!accounts.length) console.warn('目前沒有可用的本機 AI（Claude Code 或 Codex）。登入後重啟 Bridge。');
else console.log('[bridge] 可用的本機 AI：' + accounts.map(account => account.engine + '（' + (account.account === 'company' ? '公司' : '個人') + '）').join('、'));
// dev:demo starts the runner with the API; keep trying to pair for up to a minute while the API comes up.
async function pairFixture(name: string) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return (await pairBridge(api.origin, web.origin, await fixtureSignIn(api.origin, web.origin, name), 'local-' + name)).token;
    } catch (error) {
      if (attempt >= 30) throw error;
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
}
const token = tokenFile ? (await readFile(tokenFile, 'utf8')).trim() : stdin ? stdin.token : await pairFixture(person ?? '');
const pairing = pairingMark(token);
noteOldFolders(pairing);
// Not waited for: a disk that does not answer must not hold the start.
void noteCurrentFolders(pairing);

const configSchema = z.record(z.string().regex(/^agt_[A-Za-z0-9_-]+$/), z.enum(['claude', 'codex', 'company_api']).array().max(3));
const config = values.config ? configSchema.parse(JSON.parse(await readFile(values.config, 'utf8'))) : {};
// Which local tasks have which folder. Here once: the engines put them on it, the folder commands ask it.
const folderUse: FolderUse = new FolderUse({
  stopTasks: (ids, why) => { bridge.stopTasks(ids, why); },
  files: new UseFiles({ boot: await bootId() }),
  onUnfinished: now => {
    unfinished = now;
    return tellApp(nowSaid());
  },
});
marks?.watch(folderUse);
// Whether the person may use local work now. Here once: every task and every command of the App asks it.
const rights = new LocalRights({ use: folderUse, onKey: key => { void extensions?.tidy(key).catch(notTidied); } });
const keyFor = (command: string, input: unknown) => rights.keyFor(command, input);
const runFolder = folderRunner(keyFor, pairing, {}, {}, folderUse, marks, () => rights.signal());
const commands = memberGate((command, input, moment) => !isExtensionCommand(command) ? runFolder(command, input, moment)
  : extensions ? extensions.run(command, input, keyFor(command, input), rights.signal()) : Promise.resolve({ ok: false, error: 'unsupported' }));
const order = new Map(Object.entries(config).map(([id, entries]) =>
  [id, [...new Set(entries.filter(entry => entry !== 'company_api'))]]));
// The service has answered a heartbeat of this Bridge.
let accepted = false;
const forgot: { kept: string[] } = { kept: [] };
const bridge = startBridge({
  apiUrl: api.origin, token, accounts, features,
  // local_workspace says only that an engine account is set up here, not that the command sandbox works.
  deviceCapabilities: fake === undefined && accounts.length > 0 ? ['local_workspace'] : [],
  execute: executeWithEngines(engines, order, {
    scopeOf: localScopeOf,
    pairing,
    use: folderUse,
    arriving: (key, signal) => rights.arriving(key, signal),
    limits: runLimitsReader(values['limits-file'], line => { console.warn(line); }),
    scopedConfig: values['scoped-claude-config'],
    ...(desktop && { onWorkFolder: (blocked: BlockedFolder | null) => { void tellApp(blockedFolderSaid(blocked)); } }),
  }, { github: trustedOnly ? untrustedGh : runGh, staffPlan: staffPlanExecution(engines, staffPlan) }),
  kb: (taskId, signal) => kbQaTools(api.origin, token, taskId, signal),
  drive: (taskId, signal) => driveQaTools(api.origin, token, taskId, signal),
  memory: taskId => memoryQaTools(api.origin, token, taskId),
  // Shared tables, read and written as the task's asker; the service decides every rule.
  tables: (taskId, signal) => tableQaTools(api.origin, token, taskId, signal),
  // Changes to people that the asker's own staff agent prepares; a claim without the word for them gets none.
  changeDrafts: (taskId, signal) => changeDraftTools(api.origin, token, taskId, signal),
  ...(values['repo-fixture'] ? { repo: fixtureRepoTools(values['repo-fixture']) } : !trustedOnly && { repo: ghRepoTools() }),
  log: message => { console.log('[bridge]', message); },
  onRunning: status,
  // What an earlier Bridge left here is known before the service is asked anything, so whoever may not use local work
  // any more has all of it stopped by the first answer.
  before: folderUse.whenReady(),
  onHeartbeat: answer => {
    if (!accepted) {
      accepted = true;
      void tellApp({ ...nowSaid(), pairing_rejected: false });
    }
    rights.heard(answer);
    // while a 「請你接手」 card of this person waits, nothing here uses the screen (takeover.ts).
    agentBrowser?.takeover.heard(answer.takeover_waiting === true);
  },
  ...(stdin?.desktop && { desktop: stdin.desktop }),
  ...(cuaDriver && fake === undefined && { computerUse: {
    enabled: async () => computerUseOffered(true, await readComputerUseSettings(settingsFile, stdin?.desktop, cuHost)) || cuHost.runs > 0,
    heard: (enabled: boolean, keyMatches: boolean) => {
      cuHost.acknowledged = enabled;
      cuHost.desktopKeyHeard(keyMatches, line => { if (desktop) process.stdout.write(line); });
    },
  } }),
  beforeEnd: (rejected, limitMs) => folderUse.end(rejected, limitMs),
  onNotMember: async key => {
    rights.leave();
    try {
      await leaveWorkspace(key, { use: folderUse, commands, extensions, forget: forgetCompany });
    } catch (problem) {
      forgot.kept = problem instanceof ForgetIncomplete ? [...problem.kept] : ['（位置不明）'];
      throw problem;
    }
  },
});
status(0);
if (desktop) noteProcessesReadable(trustedOnly);
if (stdin?.channel && stdinLines) {
  void serveDesktop(stdinLines, {
    run: commands.run,
    write: line => { process.stdout.write(line); },
    secrets: () => [...stdinSecrets(stdin), ...rights.secrets()],
    log: line => { console.error(line); },
    waiting: folderWaiting(folderUse, keyFor, pairing, commands.onLeave),
  }).catch((problem: unknown) => { console.error('[bridge] desktop channel stopped: ' + (problem as Error).name); })
    // The app holds the other end for as long as it runs: a closed stdin means that it is gone.
    .then(stop);
}
// With the app its end of stdout is gone too. Unheard, the first line written there would cut the stop short.
if (desktop) process.stdout.on('error', stop);
const knowledge = new AbortController();
if (trustedOnly && values['kb-repo']?.length) console.warn('[bridge] 只執行可驗證簽章的程式：不同步 --kb-repo（需要 gh 和 git）。');
const kbRepos = new Set(trustedOnly ? [] : (values['kb-repo'] ?? []).map(repoKey));
const sweeping = new AbortController();
if (values['kb-fixture'] === undefined) keepTempFoldersSwept(sweeping.signal);
const kbSync = tokenFile || tokenStdin || values['kb-fixture']
  ? runKnowledgeSync(api.origin, token, knowledge.signal, values['kb-fixture'], kbRepos) : Promise.resolve();
function stop() { sweeping.abort(); knowledge.abort(); void bridge.stop(); }
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
// A closed terminal window. `on`: the shell and the system may each send one, and a second must not cut the stop short.
process.on('SIGHUP', stop);
try {
  await bridge.done;
} catch (error) {
  if (memberLeftKey(error) !== undefined) {
    const kept = forgot.kept.length > 0;
    if (desktop) {
      process.stdout.write('BRIDGE_STATUS ' + JSON.stringify({ running: 0, member_left: true, ...(kept && { data_kept: true, kept: forgot.kept }) }) + '\n');
    }
    console.error(kept
      ? '你已不是這個工作區的成員，Bridge 停止接工作。有本機工作資料沒刪掉，下次啟動 Bridge 會再試一次。一直刪不掉的話，可以自己處理下面這些，刪之前先看清楚：先關掉這台電腦上還開著的 Bridge。路徑結尾是「brain-ripple-conversations」的，不管是捷徑還是資料夾，都不要移走或刪掉，請找這台電腦的管理員。其他是捷徑的，只移走捷徑本身，不要刪它指到的地方（打指令時，路徑結尾不要多打「/」）。只有一種例外：路徑裡有「.claude/projects」的捷徑是對話紀錄，Bridge 不會清它指到的地方，那裡可能還有這個工作區的舊對話。移走捷徑以前先打開看，只清確定是這個工作區的舊對話；分不出來就先別動，請找這台電腦的管理員。不是你的資料，不要刪，請找這台電腦的管理員：\n'
        + forgot.kept.join('\n')
      : '你已不是這個工作區的成員。這台電腦上你在這個工作區的工作階段和資料夾已刪除，Bridge 停止接工作。');
    process.exitCode = 3;
  } else {
    if (error instanceof HttpError && error.status === 401) await tellApp({ ...nowSaid(), running: 0, pairing_rejected: true });
    console.error('Brain Bridge 已離線。請檢查配對狀態。');
    process.exitCode = 1;
  }
} finally {
  await closeUserMcps();
  await extensions?.stop();
  knowledge.abort();
  await kbSync;
  await marks?.settled();
  // The desktop app keeps stdin open for folder commands; an open stdin would keep this ended Bridge running.
  if (stdinLines) process.stdin.destroy();
}
