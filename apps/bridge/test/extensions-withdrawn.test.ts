// The person may no longer work on this computer, or has another key, while one of their MCP servers, their CLAUDE.md or a
// skill is being turned on or off. The list, its file, the servers and the right are real; a heartbeat comes at the moment
// that the test names. What turning on and off does otherwise is in extensions.test.ts and user-texts.test.ts.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import type * as Identity from '@brain-ripple/contracts/mcp-identity';
import { mcpChangeFingerprint } from '@brain-ripple/contracts/mcp-identity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** What happens just before a list is saved, or a fingerprint is given back. */
const at = vi.hoisted((): { save?: ((state: ExtensionsState) => void) | undefined; fingerprint?: (() => void) | undefined } => ({}));
vi.mock('../src/extensions-file.ts', async original => {
  const real = await original<typeof ExtensionsFile>();
  const saveExtensions: typeof real.saveExtensions = (root, state, pairing, last) => {
    at.save?.(state);
    return real.saveExtensions(root, state, pairing, last);
  };
  return { ...real, saveExtensions };
});
vi.mock('@brain-ripple/contracts/mcp-identity', async original => {
  const real = await original<typeof Identity>();
  const mcpChangeFingerprint: typeof real.mcpChangeFingerprint = async change => {
    const fingerprint = await real.mcpChangeFingerprint(change);
    at.fingerprint?.();
    return fingerprint;
  };
  return { ...real, mcpChangeFingerprint };
});

import type * as ExtensionsFile from '../src/extensions-file.ts';
import { loadExtensions, type ExtensionsState } from '../src/extensions-file.ts';
import { userExtensions, type UserExtensions } from '../src/extensions.ts';
import { pairingMark } from '../src/folders.ts';
import { LocalRights } from '../src/local-rights.ts';
import { scopePaths } from '../src/local-scope.ts';
import type { UserMcpKeys, UserMcpKeyStore } from '../src/user-mcp-keys.ts';

type List = DesktopOutput<'extensions_list'>;
type Prepared = Parameters<typeof mcpChangeFingerprint>[0];
const fake = fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url));
const mine = 'lk_mine';
const pairing = pairingMark('fake_pairing_token');
const notAllowed = { ok: false, error: 'local_not_allowed' };
/** The heartbeat that comes in between. */
const next: [string, string | undefined][] = [['without the key', undefined], ['with another key', 'lk_other']];

let dir = '';
let extensions: UserExtensions;
let rights: LocalRights;
/** What is in the made-up keychain, by setting id. */
const items = new Map<string, UserMcpKeys>();
let removing: (() => void) | undefined;
const store: UserMcpKeyStore = {
  read: id => Promise.resolve(items.get(id) ?? null),
  save: (id, _, keys) => { items.set(id, keys); return Promise.resolve(); },
  remove: id => { removing?.(); items.delete(id); return Promise.resolve(); },
};

const roots = () => ({ dataRoot: join(dir, 'data'), sessionRoot: join(dir, 'projects') });
const root = () => scopePaths({ key: mine }, roots()).root;
const claudeMd = () => join(dir, 'claude', 'CLAUDE.md');
const skills = () => join(dir, 'claude', 'skills');
/** One heartbeat that the service answered. */
const beat = (key?: string) => { rights.heard(key === undefined ? {} : { local_key: key }); };
/** As cli.ts does it. */
const run = (name: string, input: unknown = {}) => extensions.run(name, input, rights.keyFor(name, input), rights.signal());
async function done(name: string, input: unknown = {}) {
  const answer = await run(name, input);
  if (!answer.ok) throw new Error(name + ': ' + answer.error);
  return answer.output;
}
const list = async () => await done('extensions_list') as List;
const saved = () => loadExtensions(root(), pairing);

/** The settings file with one server that needs a key. `out` is where the fake one writes what it saw. */
async function server(out: string, extra: string[] = []) {
  await writeFile(join(dir, 'claude.json'), JSON.stringify({ mcpServers: {
    notes: { command: process.execPath, args: [fake, join(dir, out), ...extra], env: { FAKE_KEY: 'T3stOnly-key' } },
  } }));
  return (await list()).mcp_servers[0]?.id ?? '';
}
const accept = async (id: string, change: Prepared) => run('mcp_accepted', { id, fingerprint: await mcpChangeFingerprint(change) });
const prepared = async (id: string) => await done('mcp_prepare', { id }) as Prepared;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'extensions-withdrawn-')));
  await mkdir(skills(), { recursive: true });
  extensions = userExtensions({ store, pairing, person: { tenant_id: 'tnt_a', user_id: 'usr_me' }, roots: roots(),
    files: () => [{ source: 'claude', path: join(dir, 'claude.json') }], texts: () => ({ claude_md: claudeMd(), skills: skills() }) });
  rights = new LocalRights({ use: { heard: () => undefined } });
  beat(mine);
});
afterEach(async () => {
  delete at.save;
  delete at.fingerprint;
  removing = undefined;
  await extensions.stop();
  items.clear();
  await rm(dir, { recursive: true, force: true });
});

describe('a server whose tools are being read', () => {
  it('is closed at once although it does not answer, and another one can be turned on when the person may again', async () => {
    const id = await server('a', ['silent']);
    const reading = run('mcp_prepare', { id });
    await vi.waitFor(() => { expect(existsSync(join(dir, 'a'))).toBe(true); }, 10_000);
    const { pid } = JSON.parse(await readFile(join(dir, 'a'), 'utf8')) as { pid: number };
    const before = performance.now();
    beat();
    expect(await reading).toEqual(notAllowed);
    // By itself it would be given up after 15 seconds.
    expect(performance.now() - before).toBeLessThan(10_000);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(items.size).toBe(0);
    beat(mine);
    const other = await server('b');
    expect(await accept(other, await prepared(other))).toMatchObject({ ok: true, output: { mcp_servers: [{ enabled: true }] } });
  }, 40_000);

  it.each<[string, (now: () => void) => void]>([
    ['its keys are being deleted again', now => { removing = now; }],
    ['what the person will be asked is being made', now => { at.fingerprint = now; }],
  ])('is not kept for later when the right goes while %s', async (_, stop) => {
    const id = await server('a', ['alone']);
    const change = await prepared(id);
    let times = 0;
    stop(() => {
      times += 1;
      beat();
    });
    expect(await run('mcp_prepare', { id })).toEqual(notAllowed);
    expect(times).toBe(1);
    stop(() => undefined);
    expect(items.size).toBe(0);
    beat(mine);
    expect(await accept(id, change)).toEqual({ ok: false, error: 'refused' });
    expect((await saved()).mcp_servers[0]?.accepted).toBeNull();
  }, 40_000);

  it('and that the person was asked about cannot be turned on any more, also when they may again', async () => {
    const id = await server('a', ['alone']);
    const change = await prepared(id);
    beat();
    beat(mine);
    expect(await accept(id, change)).toEqual({ ok: false, error: 'refused' });
    expect([(await saved()).mcp_servers[0]?.accepted, items.size]).toEqual([null, 0]);
    // Asked again, it can, once the service knows that it is off.
    await done('mcp_off_sent', { server_key: (await list()).offs_waiting?.[0]?.server_key });
    expect(await accept(id, await prepared(id))).toMatchObject({ ok: true });
  }, 40_000);
});

describe('when the heartbeat comes just before the list is saved', () => {
  it.each(next)('%s, a server that the person accepted stays off, and its keys go', async (_, key) => {
    const id = await server('a', ['alone']);
    const change = await prepared(id);
    let keysThen = 0;
    at.save = ({ mcp_servers }) => {
      if (!mcp_servers[0]?.accepted) return;
      keysThen = items.size;
      beat(key);
    };
    expect(await accept(id, change)).toEqual(notAllowed);
    // It was so far that the keys were there.
    expect(keysThen).toBe(1);
    expect(items.size).toBe(0);
    expect(await saved()).toMatchObject({ mcp_servers: [{ accepted: null }], keys_left: [] });
  }, 40_000);

  const textsOn = async () => {
    await writeFile(claudeMd(), '回答用條列。');
    await mkdir(join(skills(), 'weekly'));
    await writeFile(join(skills(), 'weekly', 'SKILL.md'), '---\nname: 週報\ndescription: 整理週報\n---\n\n先列數字。\n');
    const { claude_md, skills: [skill] } = await list();
    return {
      claude_md: { kind: 'claude_md', enabled: true, hash: claude_md.hash },
      skill: { kind: 'skill', id: skill?.id, enabled: true, hash: skill?.hash },
    };
  };

  it.each(next.flatMap(([when, key]) => (['claude_md', 'skill'] as const).map(kind => ({ when, key, kind }))))('$when, the $kind stays off', async ({ key, kind }) => {
    const input = (await textsOn())[kind];
    let times = 0;
    at.save = () => {
      times += 1;
      beat(key);
    };
    expect(await run('extension_set', input)).toEqual(notAllowed);
    expect(times).toBe(1);
    expect(await saved()).toMatchObject({ claude_md: null, skills: [] });
    expect(await readdir(root())).toEqual([]);
  });

  const off = (text: { kind: string; id?: string | undefined }) =>
    run('extension_set', { kind: text.kind, ...(text.id !== undefined && { id: text.id }), enabled: false });

  it.each(['claude_md', 'skill'] as const)('without the key, the %s that is turned off is off', async kind => {
    const texts = await textsOn();
    for (const text of [texts.claude_md, texts.skill]) await done('extension_set', text);
    const both = { claude_md: texts.claude_md.hash, skills: [{ hash: texts.skill.hash }] };
    expect(await saved()).toMatchObject(both);
    at.save = () => { beat(); };
    // The other one is still on, so the list is written again. After the last one there is no list.
    expect(await off(texts[kind])).toMatchObject({ ok: true });
    expect(await saved()).toMatchObject(kind === 'claude_md' ? { ...both, claude_md: null } : { ...both, skills: [] });
    expect(await off(texts[kind === 'claude_md' ? 'skill' : 'claude_md'])).toMatchObject({ ok: true });
    expect(await saved()).toMatchObject({ claude_md: null, skills: [] });
  });

  it('without the key, a server that is turned off is off, and its keys go', async () => {
    const id = await server('a', ['alone']);
    expect(await accept(id, await prepared(id))).toMatchObject({ ok: true });
    expect(items.size).toBe(1);
    at.save = () => { beat(); };
    expect(await run('extension_set', { kind: 'mcp_server', id, enabled: false })).toMatchObject({ ok: true });
    expect([(await saved()).mcp_servers[0]?.accepted, items.size]).toEqual([null, 0]);
  }, 40_000);
});

it('without the key, the person can still see the list, turn a server off and say that the service knows it, and nothing else', async () => {
  const id = await server('a', ['alone']);
  const change = await prepared(id);
  expect(await accept(id, change)).toMatchObject({ ok: true });
  await writeFile(claudeMd(), '回答用條列。');
  const { claude_md } = await list();
  beat();
  expect(await run('mcp_prepare', { id })).toEqual(notAllowed);
  expect(await accept(id, change)).toEqual(notAllowed);
  expect(await run('extension_set', { kind: 'claude_md', enabled: true, hash: claude_md.hash })).toEqual(notAllowed);
  expect(await run('extensions_list')).toMatchObject({ ok: true, output: { mcp_servers: [{ enabled: true }] } });
  expect(await run('extension_set', { kind: 'mcp_server', id, enabled: false }))
    .toMatchObject({ ok: true, output: { mcp_servers: [{ enabled: false }], offs_waiting: [{ name: 'notes' }] } });
  expect(items.size).toBe(0);
  const { offs_waiting } = await list();
  expect(await run('mcp_off_sent', { server_key: offs_waiting?.[0]?.server_key })).toMatchObject({ ok: true, output: { offs_waiting: [] } });
}, 40_000);
