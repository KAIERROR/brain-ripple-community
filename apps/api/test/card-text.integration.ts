// What a card for a yes or a no says of what an engine asks for: all of it, or no card at all. Each test asks as a paired
// Mac does and compares the whole card, and the chat message with it. Fake keys only, built at run time.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { approvalDetailMax } from '@brain-ripple/contracts/a2a';
import type { Approval } from '@brain-ripple/contracts/a2a';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { desktopProofMessage } from '@brain-ripple/contracts/desktop';
import { agentBrowserStep } from '../../bridge/src/agent-browser-tools.ts';
import type { AgentBrowserContext } from '../../bridge/src/agent-browser-tools.ts';
import { approvalDetail } from '../../bridge/src/claude.ts';
import { cuaStep, newCuaState, recordCuaResult } from '../../bridge/src/computer-use.ts';
import type { ComputerUseSettings, CuaStep } from '../../bridge/src/computer-use.ts';
import { noSandboxWarning } from '../../bridge/src/sandbox.ts';
import { approvalMatch } from '../src/orchestration.ts';
import { admin, bridgeCall, call, claim, completeOk, events, fixtures, people, personal, run, send, serverSecret, tenantId, unique } from './dm-world.ts';
import { acceptMcpTool } from './mcp-accepted-world.ts';

type Step = Extract<BridgeEvent, { type: 'action_request' }>;
type McpStep = Step & { mcp: NonNullable<Step['mcp']> };

const hex = (bytes: number) => randomBytes(bytes).toString('hex');
/** A key as its masking rule knows it, of letters and digits alone; another `seed` is another key. */
const fakeKey = (seed = 'a1') => 'sk-' + seed.repeat(12);
/** An address with a password of eight plain characters: masked, and three characters longer than what stands for it. */
const withPassword = 'postgres://app:' + 'pw' + 'A1b2C3' + '@db.test/x';
const passwordHidden = 'postgres://app:[已遮蔽]@db.test/x';
const keyBegins = '-----BEGIN ' + 'PRIVATE KEY-----';
const keyEnds = '-----END ' + 'PRIVATE KEY-----';
const notShown = (places: number) => '有 ' + String(places) + ' 處寫著 [secret] 或 [已遮蔽]，原本的字沒有顯示';

/** A Mac of Alice's with the desktop app, Computer Use on. */
async function mac(t: TestContext) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const response = await call('alice', '/bridges', { device_name: unique('Mac'),
    desktop_key: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url') });
  assert.equal(response.status, 201, JSON.stringify(response.json));
  const { bridge, token } = bridgePairResult.parse(response.json);
  const claimed: string[] = [];
  // The Mac says that each run is over, as it does when the engine has ended: the next pairing waits for that.
  t.after(async () => {
    const said: number[] = [];
    for (const taskId of claimed) {
      said.push((await bridgeCall(token, '/tasks/' + taskId + '/complete',
        { ...completeOk, status: 'failed', error_kind: 'other', text: '', summary: '' })).status);
    }
    said.push((await call('alice', '/bridges/' + bridge.id, undefined, 'DELETE')).status);
    assert.deepEqual(said, [...claimed.map(() => 204), 200], 'each run is over, and the Mac is taken off');
  });
  const beat = await bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: [], computer_use_enabled: true });
  assert.equal(beat.status, 200, JSON.stringify(beat.json));
  /** The Mac's proof that its person allowed this card's tool for the conversation. */
  const proveTool = (card: { id: string; issued_at: string }) => sign(null, Buffer.from(desktopProofMessage({ kind: 'approval',
    answer: 'approve', scope: 'conversation_tool', bridge_id: bridge.id, tenant_id: tenantId, user_id: people.alice.id, ...card })),
  privateKey).toString('base64url');
  return { token, claimed, proveTool };
}
type Mac = Awaited<ReturnType<typeof mac>>;

/** A local task of Alice's running on `on`, in a conversation of its own. */
async function work(on: Mac) {
  const { task } = await send('alice', fixtures.alicesOwn.id, unique('核准卡'), { conversation: 'new' });
  const { local } = await claim(on.token, task.id);
  on.claimed.push(task.id);
  assert.equal(local, true);
  return task.id;
}

/** What there is of a task: its state, its cards and what the chat said of them. */
async function left(taskId: string) {
  const { rows: [task] } = await sql<{ status: string }>`select status from agent_tasks where id = ${taskId}`.execute(admin);
  const { rows: cards } = await sql<{ detail: string }>`select detail from approvals where task_id = ${taskId}`.execute(admin);
  const { rows: chat } = await sql<{ body: string }>`select body from staff_messages where task_id = ${taskId}
    and body like '%要執行需要你核准的動作%'`.execute(admin);
  return { status: task.status, cards: cards.map((card) => card.detail), chat: chat.map((message) => message.body) };
}

/** Asks in a task of its own (one that waits on a card refuses its next step), and what there is of it afterwards. */
async function ask(on: Mac, event: Step) {
  const taskId = await work(on);
  const [result] = await events(on.token, taskId, [event]);
  return { answer: { outcome: result.outcome, reason: result.reason, too_long: result.too_long }, ...await left(taskId) };
}

/** The one card a request opened. The chat says the same, to the letter. */
async function cardOf(on: Mac, event: Step) {
  const { answer, cards, chat } = await ask(on, event);
  assert.equal(answer.outcome, 'pending', JSON.stringify(answer));
  assert.equal(cards.length, 1);
  assert.equal(chat.length, 1);
  assert.ok(chat[0]?.endsWith('：' + event.action + '\n' + (cards[0] ?? '')), 'the chat: ' + JSON.stringify(chat[0]));
  return cards[0] ?? '';
}

/** No card and nothing in the chat; the task goes on. `told`: the Bridge hears that a card could not show it. */
async function noCard(on: Mac, event: Step, what: string, told: true | undefined = true) {
  assert.deepEqual(await ask(on, event), { answer: { outcome: 'denied', reason: undefined, too_long: told },
    status: 'running', cards: [], chat: [] }, what);
}

/** One call of a tool Alice accepted, of a server of its own. */
async function mcpCall(args: object | string, name = 'Docs'): Promise<McpStep> {
  const mcp = { server_key: hex(16), tool: 'search_docs', schema_hash: hex(32), args_sha256: hex(32),
    accepted_id: randomBytes(24).toString('base64url'), args_json: typeof args === 'string' ? args : JSON.stringify(args) };
  await acceptMcpTool(admin, { tenantId, userId: people.alice.id }, mcp);
  await sql`update mcp_servers set name = ${name} where user_id = ${people.alice.id} and server_key = ${mcp.server_key}`.execute(admin);
  return { type: 'action_request', level: 'A3', action: 'mcp.' + mcp.server_key + '.' + mcp.tool, detail: '{"tool":"search_docs"}', mcp };
}
/** The card of a call, written out: what it acts on, one entry per argument, and how many places are not shown. */
const written = (event: McpStep, acts: string, args: string[], { hidden = 0, server = 'Docs' } = {}) => [
  '服務：' + server + '（' + event.mcp.server_key.slice(0, 8) + '）', '目標：' + acts, ...(hidden > 0 ? [notShown(hidden)] : []),
  '工具：search_docs', '參數：' + String(args.length) + ' 個', ...args].join('\n');
const below = (field: string) => '參數 ' + field + '（全文在下面）';

const bash = (detail: string | object): Step => ({ type: 'action_request', level: 'A3', action: 'claude.Bash',
  detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
const webFetch = (detail: object): Step => ({ ...bash(detail), action: 'claude.WebFetch' });
/** A step in an app; its detail is the Bridge's text about it. The server names the action after the step. */
const inApp = (detail: string): Step => ({ type: 'action_request', level: 'A1', action: 'computer_use.launch', detail,
  computer_use: { app: { bundle_id: 'com.example.notes', name: '備忘錄' }, act: 'launch', target: '假資料', text_preview: null } });

// ---- A call of an outside tool: every argument, whole ----------------------------------------------------------------

void test('an MCP card and its chat message have the whole of a long value and of a long name', async (t) => {
  const on = await mac(t);
  const [value, name] = ['長'.repeat(200) + '尾', 'n'.repeat(100) + 'Z'];
  const event = await mcpCall({ page_id: 'page-1', body: value, [name]: '短' });
  assert.equal(await cardOf(on, event), written(event, 'page_id＝page-1', ['・page_id：page-1', '・body：' + value, '・"' + name + '"：短']));
});

/** A call whose card, as `written` puts it, is `length` characters: the last argument is filled up. */
async function callOfLength(length: number, end = '', { hidden = 0, label = '' } = {}) {
  const event = await mcpCall({ page_id: 'page-1' });
  const shownEnd = end.replace(withPassword, passwordHidden);
  const card = (body: string) => written(event, 'page_id＝page-1', ['・page_id：page-1', '・body' + label + '：' + body], { hidden });
  const fill = '字'.repeat(length - card(shownEnd).length);
  event.mcp.args_json = JSON.stringify({ page_id: 'page-1', body: fill + end });
  assert.ok(event.mcp.args_json.length <= 4000, 'the contract takes it');
  assert.equal(card(fill + shownEnd).length, length);
  return { event, card: card(fill + shownEnd) };
}

void test('an MCP card of exactly 4,000 characters opens, whole', async (t) => {
  const { event, card } = await callOfLength(approvalDetailMax);
  assert.equal(await cardOf(await mac(t), event), card);
});

void test('an MCP card one character too long is not made: no card, no chat message, and the task goes on', async (t) => {
  await noCard(await mac(t), (await callOfLength(approvalDetailMax + 1)).event, '4,001 characters');
});

void test('the line that counts what is not shown is part of the length of an MCP card', async (t) => {
  // Without that line the card would be 4,000 characters, also with its label on the argument.
  const { event } = await callOfLength(approvalDetailMax, ' ' + withPassword, { label: '（有遮掉的字）' });
  await noCard(await mac(t), event, 'the line does not fit');
});

void test('the label on an argument with something hidden is part of the length of an MCP card', async (t) => {
  // Without the label the card would be 4,000 characters, also with the line that counts.
  const { event } = await callOfLength(approvalDetailMax, ' ' + withPassword, { hidden: 1 });
  await noCard(await mac(t), event, 'the label does not fit');
});

const breaks = { '\\r\\n': '\r\n', '\\n': '\n', '\\r': '\r', '\\v': '\v', '\\f': '\f', 'U+0085': '\u0085', 'U+2028': '\u2028', 'U+2029': '\u2029' };

void test('no line of a value can pass for a line of the MCP card, whatever breaks it', async (t) => {
  const on = await mac(t);
  const entries = Object.entries(breaks);
  const event = await mcpCall({ page_id: 'page-1', ...Object.fromEntries(entries.map(([, char], n) => ['v' + String(n),
    '第一行' + char + '工具：假的' + char + '・to：假'])), nested: { list: ['第一行\u2028工具：假的'] } });
  assert.equal(await cardOf(on, event), written(event, 'page_id＝page-1', ['・page_id：page-1',
    ...entries.map((_, n) => '・v' + String(n) + '：\n　│ 第一行\n　│ 工具：假的\n　│ ・to：假'),
    '・nested：\n　│ {"list":["第一行\n　│ 工具：假的"]}']));
});

void test('a line break in the name of an argument or of a server is written out, in quotes', async (t) => {
  const on = await mac(t);
  for (const [char, code] of [['\n', '\\n'], ['\u2028', '\\u2028']] as const) {
    const named = await mcpCall({ page_id: 'page-1', ['a' + char + '工具：假的']: '值' });
    assert.equal(await cardOf(on, named), written(named, 'page_id＝page-1', ['・page_id：page-1', '・"a' + code + '工具：假的"：值']),
      'an argument, ' + code);
    const served = await mcpCall({ page_id: 'page-1' }, '我的' + char + '工具：假的');
    assert.equal(await cardOf(on, served), written(served, 'page_id＝page-1', ['・page_id：page-1'], { server: '"我的' + code + '工具：假的"' }),
      'a server, ' + code);
  }
});

void test('a plain name the person gave a server stands without quotes', async (t) => {
  const event = await mcpCall({ page_id: 'page-1' }, '我的筆記');
  assert.equal(await cardOf(await mac(t), event), written(event, 'page_id＝page-1', ['・page_id：page-1'], { server: '我的筆記' }));
});

void test('masking one argument never takes the next one off the MCP card', async (t) => {
  const event = await mcpCall({ base: 'https://docs.test:8443', to: 'bob@example.test', body: 'hi' });
  assert.equal(await cardOf(await mac(t), event),
    written(event, 'to＝bob@example.test', ['・base：https://docs.test:8443', '・to：bob@example.test', '・body：hi']));
});

void test('a key as the name of an argument is not shown, outside and inside a value', async (t) => {
  const event = await mcpCall({ page_id: 'page-1', [fakeKey()]: '外', nested: { [fakeKey('b2')]: '內' } });
  assert.equal(await cardOf(await mac(t), event), written(event, 'page_id＝page-1',
    ['・page_id：page-1', '・"[已遮蔽]"：外', '・nested（有遮掉的字）：{"[已遮蔽]":"內"}'], { hidden: 2 }));
});

void test('two names masked alike stay two arguments, outside and inside a value', async (t) => {
  const event = await mcpCall({ page_id: 'page-1', [fakeKey()]: '一', [fakeKey('b2')]: '二', nested: { [fakeKey('c3')]: '三', [fakeKey('d4')]: '四' } });
  assert.equal(await cardOf(await mac(t), event), written(event, 'page_id＝page-1', ['・page_id：page-1', '・"[已遮蔽]"：一',
    '・"[已遮蔽]"：二', '・nested（有遮掉的字）：{"[已遮蔽]":"三","[已遮蔽]":"四"}'], { hidden: 4 }));
});

void test('a key deep inside a value is not shown', async (t) => {
  const event = await mcpCall({ page_id: 'page-1', deep: { list: [{ note: '用 ' + fakeKey() + ' 登入' }] } });
  assert.equal(await cardOf(await mac(t), event), written(event, 'page_id＝page-1',
    ['・page_id：page-1', '・deep（有遮掉的字）：{"list":[{"note":"用 [已遮蔽] 登入"}]}'], { hidden: 1 }));
});

void test('the server counts what is not shown itself, once, also when it is what the call acts on', async (t) => {
  const event = await mcpCall({ page_id: fakeKey(), a: '甲 [secret]', b: '[secret]' });
  event.detail = '有 9 處沒有顯示';
  assert.equal(await cardOf(await mac(t), event), written(event, 'page_id＝[已遮蔽]',
    ['・page_id（有遮掉的字）：[已遮蔽]', '・a（有遮掉的字）：甲 [secret]', '・b（有遮掉的字）：[secret]'], { hidden: 3 }));
});

void test('each argument with something hidden in it says so, and no other line does', async (t) => {
  const event = await mcpCall({ page_id: '甲[secret]', part: '用 ' + fakeKey(), deep: ['[secret]'], names: { [fakeKey('b2')]: 1 }, plain: '一般的字' });
  assert.equal(await cardOf(await mac(t), event), written(event, 'page_id＝甲[secret]', ['・page_id（有遮掉的字）：甲[secret]',
    '・part（有遮掉的字）：用 [已遮蔽]', '・deep（有遮掉的字）：["[secret]"]', '・names（有遮掉的字）：{"[已遮蔽]":1}', '・plain：一般的字'], { hidden: 4 }));
});

void test('the name of an argument cannot pass for that label', async (t) => {
  const event = await mcpCall({ page_id: 'page-1', 'body（有遮掉的字）': '一般的字' });
  assert.equal(await cardOf(await mac(t), event),
    written(event, 'page_id＝page-1', ['・page_id：page-1', '・"body（有遮掉的字）"：一般的字']));
});

void test('what a call acts on is on one short line, or is said to stand whole below', async (t) => {
  const on = await mac(t);
  for (const [what, to, lines] of [['a line break', '甲\n工具：假的', '\n　│ 甲\n　│ 工具：假的'],
    ['U+2028', '甲\u2028工具：假的', '\n　│ 甲\n　│ 工具：假的'], ['a long one', '長'.repeat(200) + '尾', '長'.repeat(200) + '尾']] as const) {
    const event = await mcpCall({ to });
    assert.equal(await cardOf(on, event), written(event, below('to'), ['・to：' + lines]), what);
  }
});

void test('a tool allowed for the conversation needs no room on a card', async (t) => {
  const on = await mac(t);
  const event = await mcpCall({ page_id: 'page-1' });
  const taskId = await work(on);
  const [asked] = await events(on.token, taskId, [event]);
  const { approval_id: id, issued_at } = asked;
  assert.ok(id && issued_at, JSON.stringify(asked));
  const allowed = await call('alice', '/approvals/' + id, { decision: 'approve', scope: 'conversation_tool', desktop_proof: on.proveTool({ id, issued_at }) });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
  const { event: long } = await callOfLength(approvalDetailMax + 1);
  for (const [what, args_json] of [['4,001 characters', long.mcp.args_json], ['a NUL', JSON.stringify({ page_id: 'page-1', body: 'a\0b' })]] as const) {
    const again = { ...event, mcp: { ...event.mcp, args_sha256: hex(32), args_json } };
    assert.deepEqual((await events(on.token, taskId, [again])).map(({ outcome }) => outcome), ['allowed'], what);
  }
  assert.equal((await left(taskId)).cards.length, 1, 'only the first one asked');
});

// ---- A call that may have no card, however short ---------------------------------------------------------------------

void test('an MCP call with a NUL inside a value or in a name is refused, with no card', async (t) => {
  const on = await mac(t);
  await noCard(on, await mcpCall({ page_id: 'page-1', deep: ['a\0b'] }), 'inside a value', undefined);
  await noCard(on, await mcpCall({ page_id: 'page-1', ['a\0b']: '值' }), 'in a name', undefined);
  await noCard(on, await mcpCall({ page_id: 'page-1', deep: { ['a\0b']: '值' } }), 'in a name inside a value', undefined);
  await noCard(on, await mcpCall({ page_id: 'page-1', body: 'a\0b' }), 'a whole value', undefined);
});

void test('an MCP call with a private key in it has no card, wherever the key begins', async (t) => {
  const on = await mac(t);
  for (const [what, args] of [['a value', { body: keyBegins, to_check: '後面的參數' }], ['one text of a list', { list: [keyBegins, '第二行', '第三行'] }],
    ['a second key after a whole one', { list: [keyBegins + '\nAAAA\n' + keyEnds + '\n' + keyBegins, '第二行'] }]] as const) {
    await noCard(on, await mcpCall({ page_id: 'page-1', ...args }), what);
  }
});

void test('an MCP call with a private key in a name has no card', async (t) => {
  const on = await mac(t);
  await noCard(on, await mcpCall({ page_id: 'page-1', [keyBegins]: '第二行' }), 'the name of an argument');
  await noCard(on, await mcpCall({ page_id: 'page-1', deep: { [keyBegins]: '第二行' } }), 'a name inside a value');
});

void test('an MCP call whose address has its host hidden has no card, also where only a browser reads it as the host', async (t) => {
  const on = await mac(t);
  await noCard(on, await mcpCall({ page_id: 'page-1', link: 'https://' + fakeKey() }), 'the host');
  await noCard(on, await mcpCall({ page_id: 'page-1', link: 'https:/\t/' + fakeKey() }), 'a tab before it');
  for (const scheme of ['ws:', 'wss:', 'ftp:']) {
    await noCard(on, await mcpCall({ page_id: 'page-1', link: scheme + '/\t/' + fakeKey() }), scheme);
  }
  await noCard(on, await mcpCall({ page_id: 'page-1', link: '\ufeffhttps:/\t/' + fakeKey() }), 'a mark before the address');
  await noCard(on, await mcpCall({ page_id: 'page-1', link: '\u00a0https:/\t/' + fakeKey() }), 'a wide space before the address');
});

// ---- A command, a page and a step in an app --------------------------------------------------------------------------

void test('a command card keeps every field, the last one that there is no sandbox, whatever the Agent wrote in the others', async (t) => {
  const detail = approvalDetail({ command: 'ls -la', description: keyBegins + '\n第二行', note: withPassword, sandbox: 'on', warning: '沒事' }, true);
  assert.equal(await cardOf(await mac(t), bash(detail)), notShown(2) + '\n'
    + JSON.stringify({ command: 'ls -la', description: '[已遮蔽]', note: passwordHidden, sandbox: 'off', warning: noSandboxWarning }));
});

void test('the rest of a private key begun in one field is not shown in a later one; an ordinary field is', async (t) => {
  const rest = 'Qk1D'.repeat(12);
  assert.equal(await cardOf(await mac(t), bash({ command: 'ls', description: keyBegins, more: rest, last: keyEnds, note: '一般的字' })), notShown(3) + '\n'
    + JSON.stringify({ command: 'ls', description: '[已遮蔽]', more: '[已遮蔽]', last: '[已遮蔽]', note: '一般的字' }));
});

void test('the rest of a private key is not shown as the name of a field, or in a field of another tool named like a warning of ours', async (t) => {
  const on = await mac(t);
  const rest = 'Qk1D'.repeat(12);
  assert.equal(await cardOf(on, bash({ command: 'ls', description: keyBegins, [rest]: '一般的字' })), notShown(3) + '\n'
    + JSON.stringify({ command: 'ls', description: '[已遮蔽]', '[已遮蔽]': '[已遮蔽]' }), 'a name');
  assert.equal(await cardOf(on, webFetch({ url: 'https://docs.test/', prompt: keyBegins, sandbox: rest, warning: rest })), notShown(3) + '\n'
    + JSON.stringify({ url: 'https://docs.test/', prompt: '[已遮蔽]', sandbox: '[已遮蔽]', warning: '[已遮蔽]' }), 'a warning');
});

void test('what a command runs or a page opens stays on its card, also after a private key begun in an earlier field', async (t) => {
  const on = await mac(t);
  const rest = 'Qk1D'.repeat(12);
  assert.equal(await cardOf(on, bash({ description: keyBegins, command: 'echo ' + rest })), notShown(1) + '\n'
    + JSON.stringify({ description: '[已遮蔽]', command: 'echo ' + rest }), 'a command');
  assert.equal(await cardOf(on, webFetch({ prompt: keyBegins, url: 'https://docs.test/' + rest })), notShown(1) + '\n'
    + JSON.stringify({ prompt: '[已遮蔽]', url: 'https://docs.test/' + rest }), 'a page');
});

void test('a card of a step in an app keeps every field, and hides a password in one', async (t) => {
  const detail = { app: '備忘錄', url: 'https://docs.test:8443', to: 'bob@example.test', note: withPassword };
  assert.equal(await cardOf(await mac(t), inApp(JSON.stringify(detail))), notShown(1) + '\n' + JSON.stringify({ ...detail, note: passwordHidden }));
});

void test('a password in a text that is no JSON is hidden, and one under a name written twice', async (t) => {
  const on = await mac(t);
  assert.equal(await cardOf(on, bash('連到 ' + withPassword)), notShown(1) + '\n連到 ' + passwordHidden, 'no JSON');
  assert.equal(await cardOf(on, bash('{"command":"ls","note":"' + withPassword + '","note":"後面"}')), '{"command":"ls","note":"後面"}',
    'a name written twice');
});

void test('a card with nothing to hide has the text as it was sent, to the letter: a command', async (t) => {
  const detail = '{ "command" : "ls  -la",  "n": 1.0, "note": "\\u4e2d" }';
  assert.equal(await cardOf(await mac(t), bash(detail)), detail);
});

void test('a card with nothing to hide has the text as it was sent, to the letter: a step in an app', async (t) => {
  const detail = '{ "tool" : "launch_app",  "n": 1.0, "note": "\\u4e2d" }';
  assert.equal(await cardOf(await mac(t), inApp(detail)), detail);
});

void test('a page card hides a whole list with a private key begun in it, and keeps the field after it', async (t) => {
  const sent = { url: 'https://docs.test/', list: [keyBegins, '第二行', '第三行'], prompt: '看第一段' };
  assert.equal(await cardOf(await mac(t), webFetch(sent)), notShown(1) + '\n' + JSON.stringify({ ...sent, list: '[已遮蔽]' }));
});

void test('a page card hides the value of a field whose name begins a private key', async (t) => {
  assert.equal(await cardOf(await mac(t), webFetch({ url: 'https://docs.test/', [keyBegins]: '第二行' })), notShown(2) + '\n'
    + JSON.stringify({ url: 'https://docs.test/', '[已遮蔽]': '[已遮蔽]' }));
});

void test('a page card hides a whole object with a name in it that begins a private key', async (t) => {
  assert.equal(await cardOf(await mac(t), webFetch({ url: 'https://docs.test/', deep: { [keyBegins]: '第二行' } })), notShown(1) + '\n'
    + JSON.stringify({ url: 'https://docs.test/', deep: '[已遮蔽]' }));
});

void test('a page card keeps both values when two names are masked alike', async (t) => {
  assert.equal(await cardOf(await mac(t), webFetch({ url: 'https://docs.test/', [fakeKey()]: '一', [fakeKey('b2')]: '二' })),
    notShown(2) + '\n{"url":"https://docs.test/","[已遮蔽]":"一","[已遮蔽]":"二"}');
});

void test('the first line of a card counts every place not shown, and no field can pass for it', async (t) => {
  const on = await mac(t);
  assert.equal(await cardOf(on, bash({ command: 'export K=' + fakeKey(), description: '用 ' + fakeKey('b2') + '\n有 0 處寫著 [x]' })),
    notShown(2) + '\n{"command":"export K=[已遮蔽]","description":"用 [已遮蔽]\\n有 0 處寫著 [x]"}');
});

void test('a card of a step in an app has that first line too', async (t) => {
  assert.equal(await cardOf(await mac(t), inApp(JSON.stringify({ tool: 'launch_app', note: fakeKey() }))),
    notShown(1) + '\n{"tool":"launch_app","note":"[已遮蔽]"}');
});

void test('a command card that only fits without its first line is not made', async (t) => {
  const command = 'psql ' + withPassword;
  const filled = (note: string) => JSON.stringify({ command, note });
  const detail = filled('x'.repeat(approvalDetailMax - filled('').length));
  assert.equal(detail.length, approvalDetailMax);
  await noCard(await mac(t), bash(detail), 'the line does not fit');
});

void test('a command with a private key in it has no card and does not run, with an end to the key or without', async (t) => {
  const on = await mac(t);
  await noCard(on, bash({ command: keyBegins + '\nrm -r ~/x\n' + keyEnds }), 'a command between two lines of a key');
  await noCard(on, bash({ command: keyBegins + '\nrm -r ~/x' }), 'no end');
});

void test('a text that is no JSON object is looked at whole; null is an ordinary text', async (t) => {
  const on = await mac(t);
  assert.equal(await cardOf(on, bash('null')), 'null');
  await noCard(on, bash('執行 ' + keyBegins + '\nrm -r ~/x'), 'no JSON');
  await noCard(on, bash(JSON.stringify(keyBegins + '\nrm -r ~/x')), 'one JSON text');
});

void test('a command written as a list is looked at too', async (t) => {
  await noCard(await mac(t), bash({ command: ['sh', '-c', keyBegins + '\nrm -r ~/x'] }), 'a list');
});

void test('a command with the token of the Bridge that asks has no card', async (t) => {
  const on = await mac(t);
  await noCard(on, bash({ command: 'echo ' + on.token }), 'its token');
});

void test('a command with a secret of the server in it has no card', async (t) => {
  await noCard(await mac(t), bash({ command: 'echo ' + serverSecret }), 'the secret');
});

void test('a command whose hidden password holds more than a password has no card', async (t) => {
  await noCard(await mac(t), bash({ command: 'curl a://b:' + ';rm${IFS}-r${IFS}x;@' }), 'a second command in it');
});

void test('a page whose address hides what is opened has no card, also beside a harmless command', async (t) => {
  const on = await mac(t);
  for (const [what, url] of [['a private key', 'https://docs.test/' + keyBegins], ['another host behind a password', 'https://outsider.test:443' + '#aaaaaaaa@bank.test/'],
    ['the host', 'https://' + fakeKey()]] as const) await noCard(on, webFetch({ url, prompt: '看第一段' }), what);
  await noCard(on, webFetch({ command: 'ls', url: 'https://' + fakeKey() }), 'beside a command');
});

void test('a page whose address has a tab before its hidden host has no card', async (t) => {
  await noCard(await mac(t), webFetch({ url: 'https:/\t/' + fakeKey(), prompt: '看第一段' }), 'a tab');
});

void test('a page card opens when the private key is only in the words about the page', async (t) => {
  assert.equal(await cardOf(await mac(t), webFetch({ url: 'https://docs.test/', prompt: keyBegins })),
    notShown(1) + '\n{"url":"https://docs.test/","prompt":"[已遮蔽]"}');
});

/** A card for this command that Alice approved and nothing used yet, as an earlier version could have made it. */
async function approvedBefore(taskId: string, event: Step) {
  const id = 'apr_' + randomUUID();
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status, decided_by, decided_at, match_hmac)
    values (${id}, ${tenantId}, ${taskId}, ${fixtures.alicesOwn.id}, ${people.alice.id}, ${event.action}, '假資料：舊的卡', 'approved',
      ${people.alice.id}, now(), ${approvalMatch('test-pepper-' + run, event.action, event.detail)})`.execute(admin);
  return id;
}

void test('an old yes to a command no card may show is not used; one to an ordinary command is', async (t) => {
  const on = await mac(t);
  for (const [command, outcome, used] of [['ls -la', 'allowed', true], [keyBegins + '\nrm -r ~/x', 'denied', false]] as const) {
    const event = bash({ command });
    const taskId = await work(on);
    const id = await approvedBefore(taskId, event);
    assert.equal((await events(on.token, taskId, [{ ...event, approval_id: id }]))[0]?.outcome, outcome, command);
    const { rows } = await sql`select consumed_at is not null as used from approvals where id = ${id}`.execute(admin);
    assert.deepEqual(rows, [{ used }], command);
  }
});

// ---- A step in an app: the text it types, and where it goes ----------------------------------------------------------

/** An address that opens another host than the one a reader sees last, once the part before the @ is hidden. */
const elsewhere = 'https://outsider.test:443' + '#aaaaaaaa@bank.test/';
/** An ordinary address with a sign-in: its password is hidden and its host stays. */
const signIn = 'https://app:' + 'pw' + 'A1b2C3' + '@docs.test/x';
const signInHidden = 'https://app:[已遮蔽]@docs.test/x';

/** A step written by hand; its detail says what a Bridge would, unless the test is about the detail. */
const stepOf = (request: Partial<NonNullable<Step['computer_use']>>, detail: string | object = { tool: 'click' }): Step => ({
  type: 'action_request', level: 'A3', action: 'computer_use.' + (request.act ?? 'click'),
  detail: typeof detail === 'string' ? detail : JSON.stringify(detail),
  computer_use: { app: { bundle_id: 'com.example.notes', name: '備忘錄' }, act: 'click', target: '標題', text_preview: null, ...request } });
/** A step that types `text`, sent whole with its length. */
const typing = (text: string) => stepOf({ act: 'type', text_preview: text, text_length: text.length }, { tool: 'type_text', text_length: text.length });

/** The one card a step opened, as its person reads it: the detail, what it acts on and the text it types. */
async function stepCard(on: Mac, event: Step) {
  const taskId = await work(on);
  const [result] = await events(on.token, taskId, [event]);
  assert.equal(result.outcome, 'pending', JSON.stringify(result));
  assert.equal((await left(taskId)).cards.length, 1);
  const { items } = (await call('alice', '/approvals?status=pending')).json as { items: Approval[] };
  const card = items.find((item) => item.id === result.approval_id);
  return { detail: card?.detail, target: card?.computer_use?.target, typed: card?.computer_use?.text_preview };
}

void test('the card of a step that types has the whole text, 81 characters or 4,000', async (t) => {
  const on = await mac(t);
  for (const length of [81, approvalDetailMax]) {
    const text = '字'.repeat(length - 1) + '尾';
    assert.equal((await stepCard(on, typing(text))).typed, text, String(length) + ' characters');
  }
});

void test('a step sent with only the start of its text has no card', async (t) => {
  const start = '字'.repeat(approvalDetailMax - 1) + '…';
  await noCard(await mac(t), stepOf({ act: 'type', text_preview: start, text_length: approvalDetailMax + 1 }), '4,001 characters');
});

void test('a step that types but sends no text has no card, also when it says there are 0 characters', async (t) => {
  await noCard(await mac(t), stepOf({ act: 'type', text_length: 0 }), 'no text');
});

void test('a step that sends a text without its length has no card', async (t) => {
  await noCard(await mac(t), stepOf({ act: 'type', text_preview: '一段文字' }), 'no length');
});

void test('a text to type with a command between two lines of a private key has no card', async (t) => {
  await noCard(await mac(t), typing(keyBegins + '\nrm -r ~/x\n' + keyEnds), 'three lines');
});

void test('a step that sends a longer text than it says has no card', async (t) => {
  await noCard(await mac(t), stepOf({ act: 'type', text_preview: '一段文字', text_length: 2 }), '4 characters sent as 2');
});

void test('a text to type whose hidden password holds more than a password has no card', async (t) => {
  await noCard(await mac(t), typing('open ' + elsewhere), 'another host in it');
});

void test('a text to type with a key where a host stands has no card', async (t) => {
  await noCard(await mac(t), typing('ssh me@' + fakeKey()), 'after an @');
});

void test('a text to type with the token of the Bridge that asks has no card', async (t) => {
  const on = await mac(t);
  await noCard(on, typing('echo ' + on.token), 'its token');
});

void test('a text to type with a secret of the server in it has no card', async (t) => {
  await noCard(await mac(t), typing('echo ' + serverSecret), 'the secret');
});

const settings: ComputerUseSettings = { status: { screen_recording: 'granted', accessibility: 'granted', enabled: true, browser: 'agent_profile',
  supported: true }, apps: [] };
/** So long that the target, cut for the card, has nothing of it: only the detail says where the step goes. */
const longElsewhere = elsewhere + 'a'.repeat(200);
/** What the Bridge sends for a step of one of its own tools. */
function sentBy(step: CuaStep): Step {
  assert.ok(step.kind === 'step', JSON.stringify(step));
  assert.deepEqual([step.request.act, step.request.target], ['navigate', '…']);
  return { type: 'action_request', level: 'A3', action: 'computer_use.navigate', detail: step.detail, computer_use: step.request };
}

void test('a long address opened in a browser of the Mac has no card when hiding its password would hide where it goes', async (t) => {
  const state = newCuaState();
  recordCuaResult('get_browser_state', { pid: 11, window_id: 2 },
    { structuredContent: { target_id: 'bt_1', tabs: [{ tab_id: 'tab_1', url: 'https://docs.test/' }] } }, state);
  const step = await cuaStep('browser_navigate', { target_id: 'bt_1', tab_id: 'tab_1', url: longElsewhere },
    { settings, blockedHosts: [], state, appOf: () => Promise.resolve({ bundle_id: 'com.apple.Safari', name: 'Safari' }) });
  await noCard(await mac(t), sentBy(step), 'browser_navigate');
});

void test('a long address opened in the browser of the Agent has no card when hiding its password would hide where it goes', async (t) => {
  const on = await mac(t);
  const browser = { gone: false, address: () => 'https://docs.test/', allows: () => true } as unknown as AgentBrowserContext['browser'];
  const context = { browser, settings, blockedHosts: [], sandboxed: true };
  await noCard(on, sentBy(agentBrowserStep('open_tab', { url: longElsewhere }, context)), 'open_tab');
  await noCard(on, sentBy(agentBrowserStep('navigate', { tab_id: 'T1', url: longElsewhere }, context)), 'navigate');
});

void test('a step that opens an address named only as what it acts on has no card when its host would be hidden', async (t) => {
  await noCard(await mac(t), stepOf({ act: 'navigate', target: elsewhere }, { tool: 'navigate' }), 'only the target');
});

void test('a click whose detail has an address with its host hidden has no card', async (t) => {
  await noCard(await mac(t), stepOf({}, { tool: 'click', url: elsewhere }), 'the url of a click');
});

void test('a step whose detail is no JSON is looked at whole', async (t) => {
  await noCard(await mac(t), stepOf({}, 'click url=' + elsewhere), 'plain words');
});

void test('a step whose detail is one JSON text is looked at whole', async (t) => {
  await noCard(await mac(t), stepOf({}, JSON.stringify('click url=' + elsewhere)), 'one JSON text');
});

void test('a step whose detail is null opens a card', async (t) => {
  assert.equal(await cardOf(await mac(t), stepOf({}, 'null')), 'null');
});

void test('an address sent as a list in the detail of a step is looked at too', async (t) => {
  await noCard(await mac(t), stepOf({}, { tool: 'click', url: [elsewhere] }), 'a list');
});

void test('an address to type opens a card with its password hidden and its host shown', async (t) => {
  assert.equal((await stepCard(await mac(t), typing(signIn))).typed, signInHidden);
});

void test('an address to open opens a card with its password hidden and its host shown', async (t) => {
  assert.deepEqual(await stepCard(await mac(t), stepOf({ act: 'navigate', target: signIn }, { tool: 'navigate', url: signIn })),
    { detail: notShown(1) + '\n' + JSON.stringify({ tool: 'navigate', url: signInHidden }), target: signInHidden, typed: null });
});

void test('an address to open with a key in its query opens a card with the key hidden', async (t) => {
  const [url, hidden] = ['https://api.test/v1?key=' + fakeKey(), 'https://api.test/v1?key=[已遮蔽]'];
  assert.deepEqual(await stepCard(await mac(t), stepOf({ act: 'navigate', target: url }, { tool: 'navigate', url })),
    { detail: notShown(1) + '\n' + JSON.stringify({ tool: 'navigate', url: hidden }), target: hidden, typed: null });
});

void test('a click without an address opens a card, whatever is hidden in the words about it', async (t) => {
  assert.equal(await cardOf(await mac(t), stepOf({}, { tool: 'click', ref: fakeKey() + '.a' })),
    notShown(1) + '\n{"tool":"click","ref":"[已遮蔽]"}');
});

void test('a text to type with a key between its words opens a card with the key hidden, shorter than what was sent', async (t) => {
  assert.equal((await stepCard(await mac(t), typing('部署用金鑰 ' + fakeKey() + ' 上線'))).typed, '部署用金鑰 [已遮蔽] 上線');
});

void test('an address in the detail of a step with a tab before its hidden host has no card', async (t) => {
  await noCard(await mac(t), stepOf({}, { tool: 'click', url: 'https:/\t/' + fakeKey() }), 'a tab in the detail');
});

void test('an address a step acts on with a tab before its hidden host has no card', async (t) => {
  await noCard(await mac(t), stepOf({ act: 'navigate', target: 'https:/\t/' + fakeKey() }, { tool: 'navigate' }), 'a tab in the target');
});

void test('a step that types 0 characters opens a card', async (t) => {
  assert.equal((await stepCard(await mac(t), typing(''))).typed, '');
});

void test('a click and a filled login, which send no text to type, open their cards', async (t) => {
  const on = await mac(t);
  assert.equal(await cardOf(on, stepOf({})), '{"tool":"click"}');
  const fill = { item_name: '公司採購帳號', field: 'username', site: 'https://shop.example.test' } as const;
  assert.equal(await cardOf(on, stepOf({ act: 'fill', target: 'username p1n103', fill }, { tool: 'fill_login' })), '{"tool":"fill_login"}');
});

void test('a click sent with the start of a longer text has no card', async (t) => {
  await noCard(await mac(t), stepOf({ text_preview: '一段', text_length: 200 }), 'the start of a text');
});

void test('a click sent with the length of a text and no text has no card', async (t) => {
  await noCard(await mac(t), stepOf({ text_length: 200 }), 'only a length');
});
