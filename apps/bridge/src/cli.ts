import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { memberLeftKey, startBridge } from '@brain-ripple/bridge-mock/transport';
import { fixtureSignIn, pairBridge } from '@brain-ripple/bridge-mock/pair';
import { z } from 'zod';

import { AgentBrowser } from './agent-browser.ts';
import { apiKeyNeedsApp } from './api-key.ts';
import { isLoopback, serverOrigins } from './server-url.ts';
import { claudeEngine } from './claude.ts';
import { codexEngine } from './codex.ts';
import { ComputerUseHost, computerUseOffered, readComputerUseSettings } from './computer-use.ts';
import { cuaConnection } from './cua-socket.ts';
import { executeWithEngines } from './engine.ts';
import { runGh, untrustedGh } from './github.ts';
import { isExtensionCommand, keychainPlace, userExtensions } from './extensions.ts';
import { helperLink } from './helper-link.ts';
import { channelLines, folderRunner, memberGate, readStdinStart, serveDesktop, stdinSecrets } from './desktop-channel.ts';
import { ForgetIncomplete, forgetScope, localScopeOf, runLimitsReader } from './local-scope.ts';
import { fakeEngines, fakeStaffPlan } from './fake.ts';
import { bridgeFeatures, claudeStaffPlan, staffPlanExecution } from './staff-plan.ts';
import { repoKey, runKnowledgeSync } from './kb-sync.ts';
import { driveQaTools, fixtureRepoTools, ghRepoTools, kbQaTools } from './kb-qa.ts';
import { changeDraftTools } from './change-drafts-qa.ts';
import { memoryQaTools } from './memory-qa.ts';
import { tableQaTools } from './tables-qa.ts';
import { closeUserMcps } from './user-mcp-connect.ts';
import { appKeyStore, keysDeletedByApp, noKeyStore } from './user-mcp-keys.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'claude-auth': { type: 'string', default: 'subscription' },
    // Nothing reads it any more; kept so an old `api-key … --api-key-profile` gets apiKeyNeedsApp, not an unknown option.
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
// The Claude API key is the desktop app's now. This reads nothing and writes nothing (not stdin, not any keychain), and
// does not show what was pasted: it only says that this mode cannot be used.
if (positionals[0] === 'api-key') {
  console.error(apiKeyNeedsApp);
  process.exit(1);
}
if (positionals[0] === 'user-mcp' && positionals[1] === 'forget') {
  // The app deletes every MCP key right after this (keysDeletedByApp).
  const gone = await userExtensions({ store: keysDeletedByApp }).forgetAll();
  console.log(gone ? '你的 MCP 都已關閉。' : '你的 MCP 都已關閉，但有清單讀不到，可能還有金鑰：' + keychainPlace);
  process.exit(gone ? 0 : 1);
}
const claudeAuth = values['claude-auth'];
if (!['subscription', 'api-key'].includes(claudeAuth)) throw new Error('--claude-auth 只能是 subscription 或 api-key。');
// No other way in: not the old keychain item, not another sign-in in its place.
if (claudeAuth === 'api-key') {
  console.error(apiKeyNeedsApp);
  process.exit(1);
}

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
const status = (running: number) => { if (desktop) process.stdout.write('BRIDGE_STATUS ' + JSON.stringify({ running }) + '\n'); };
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
// The MCP keys are the desktop app's: asked for on stdout with this start's line key, answered on the folder channel.
const appKeys = stdin?.channel && stdin.lineKey ? appKeyStore(line => { process.stdout.write(line); }, stdin.lineKey) : undefined;
const extensions = stdin?.desktop ? userExtensions({ store: appKeys?.store ?? noKeyStore, person: stdin.desktop }) : undefined;
const notTidied = (problem: unknown) => { console.error('[bridge] MCP settings were not tidied: ' + (problem as Error).name); };
const trustedOnly = values['trusted-executables'];
const codexBin = values['codex-bin'];
const codexCdhash = values['codex-cdhash'];
if (trustedOnly) console.warn('[bridge] 只執行可驗證簽章的程式：Claude Code 要是 Anthropic 簽章的，Codex 只用 App 內附、OpenAI 簽章的版本，不執行 gh（GitHub 來源不讀）。');
const codex = trustedOnly
  ? (codexBin && codexCdhash ? [codexEngine(codexBin, { ...detect, requireSignature: true, cdhash: codexCdhash })] : [])
  : [codexEngine(codexBin ?? 'codex', detect)];
const engines = fake === undefined ? [claudeEngine('claude', undefined, {
  requireSignature: trustedOnly,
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
const staffPlan = fake === undefined ? claudeStaffPlan('claude', undefined, { requireSignature: trustedOnly, ...detect }) : fakeStaffPlan();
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

const configSchema = z.record(z.string().regex(/^agt_[A-Za-z0-9_-]+$/), z.enum(['claude', 'codex', 'company_api']).array().max(3));
const config = values.config ? configSchema.parse(JSON.parse(await readFile(values.config, 'utf8'))) : {};
let localKeyNow: string | null | undefined;
const runFolder = folderRunner(() => localKeyNow);
const commands = memberGate((command, input) => !isExtensionCommand(command) ? runFolder(command, input)
  : extensions ? extensions.run(command, input, localKeyNow) : Promise.resolve({ ok: false, error: 'unsupported' }));
const order = new Map(Object.entries(config).map(([id, entries]) =>
  [id, [...new Set(entries.filter(entry => entry !== 'company_api'))]]));
const forgot: { kept: string[] } = { kept: [] };
const bridge = startBridge({
  apiUrl: api.origin, token, accounts, features,
  // local_workspace says only that an engine account is set up here, not that the command sandbox works.
  deviceCapabilities: fake === undefined && accounts.length > 0 ? ['local_workspace'] : [],
  execute: executeWithEngines(engines, order, {
    scopeOf: localScopeOf,
    limits: runLimitsReader(values['limits-file'], line => { console.warn(line); }),
    scopedConfig: values['scoped-claude-config'],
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
  onHeartbeat: answer => {
    const before = localKeyNow;
    localKeyNow = answer.local_key ?? null;
    if (localKeyNow && localKeyNow !== before) void extensions?.tidy(localKeyNow).catch(notTidied);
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
  onNotMember: async key => {
    // A command that already started may still write in the folder: it ends first, then everything is deleted.
    // A server that is being turned on is closed first: it would hold the command for up to 15 seconds.
    await Promise.all([extensions?.stop(), commands.leave()]);
    try {
      await (extensions ? extensions.forget(key, () => forgetScope(key)) : forgetScope(key));
    } catch (problem) {
      forgot.kept = problem instanceof ForgetIncomplete ? [...problem.kept] : ['（位置不明）'];
      throw problem;
    }
  },
});
status(0);
if (stdin?.channel && stdinLines) {
  void serveDesktop(stdinLines, {
    run: commands.run,
    write: line => { process.stdout.write(line); },
    secrets: () => [...stdinSecrets(stdin), ...(localKeyNow ? [localKeyNow] : [])],
    log: line => { console.error(line); },
    ...(appKeys && { keysAnswer: appKeys.answer }),
  }).catch((problem: unknown) => { console.error('[bridge] desktop channel stopped: ' + (problem as Error).name); })
    .finally(() => { appKeys?.close(); });
}
// After the channel is read: the app's answers come on it.
void extensions?.retryKeys().catch(notTidied);
const knowledge = new AbortController();
if (trustedOnly && values['kb-repo']?.length) console.warn('[bridge] 只執行可驗證簽章的程式：不同步 --kb-repo（需要 gh 和 git）。');
const kbRepos = new Set(trustedOnly ? [] : (values['kb-repo'] ?? []).map(repoKey));
const kbSync = tokenFile || tokenStdin || values['kb-fixture']
  ? runKnowledgeSync(api.origin, token, knowledge.signal, values['kb-fixture'], kbRepos) : Promise.resolve();
function stop() { knowledge.abort(); void bridge.stop(); }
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
      // The app believes member_left only with this start's line key (stdin line 4).
      process.stdout.write('BRIDGE_STATUS ' + JSON.stringify({ running: 0, member_left: true, ...(stdin?.lineKey && { line_key: stdin.lineKey }), ...(kept && { data_kept: true, kept: forgot.kept }) }) + '\n');
    }
    console.error(kept
      ? '你已不是這個工作空間的成員，Bridge 停止接工作。有本機工作資料沒刪掉，下次啟動 Bridge 會再試一次；也可以自己刪除這些：\n'
        + forgot.kept.join('\n')
      : '你已不是這個工作空間的成員。這台電腦上你在這個工作空間的工作階段和資料夾已刪除，Bridge 停止接工作。');
    process.exitCode = 3;
  } else {
    console.error('Brain Bridge 已離線。請檢查配對狀態。');
    process.exitCode = 1;
  }
} finally {
  await closeUserMcps();
  await extensions?.stop();
  knowledge.abort();
  await kbSync;
  // The desktop app keeps stdin open for folder commands; an open stdin would keep this ended Bridge running.
  if (stdinLines) process.stdin.destroy();
}
