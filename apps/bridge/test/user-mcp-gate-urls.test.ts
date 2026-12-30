import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { mcpServerKey, mcpTargetNorm, mcpTools } from '@brain-ripple/contracts/mcp-identity';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { decideTool } from '../src/claude.ts';
import { openRunMcps, userMcpNotShownText, type UserMcps } from '../src/user-mcp-gate.ts';
import { anyLaunch } from './start-checks.ts';

type Run = Parameters<typeof decideTool>[0];
type Action = Extract<BridgeEvent, { type: 'action_request' }>;
const fake = fileURLToPath(new URL('./fake-user-mcp.ts', import.meta.url));
const signal = new AbortController().signal;

let dir = '';
/** One server for the whole file: these tests only ask about a call, and none of them reaches it. */
let mcps: UserMcps | undefined;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'user-mcp-gate-urls-'));
  const cwd = join(dir, 'home');
  await mkdir(cwd);
  const argv = [process.execPath, fake, join(dir, 'a')];
  const target = await mcpTargetNorm({ transport: 'stdio', argv: [...argv] });
  const { tools } = await mcpTools([{ name: 'look', description: 'looks', inputSchema: { type: 'object' } }]);
  const on = [{ id: 'setting-1', name: 'a', has_keys: false, address: { transport: 'stdio' as const, argv },
    accepted: { server_key: await mcpServerKey('stdio', target ?? ''), tools } }];
  mcps = await openRunMcps({ settings: () => Promise.resolve({ on, changed: [] }), isOn: () => Promise.resolve(true),
    store: { read: () => Promise.resolve(null), save: () => Promise.resolve(), remove: () => Promise.resolve() },
    guard: anyLaunch, cwd }, signal);
});
afterAll(async () => {
  await mcps?.close();
  await rm(dir, { recursive: true, force: true });
});

/** A fresh gate, whose cards are all answered yes. */
function asked(userMcps: UserMcps | undefined) {
  const actions: Action[] = [];
  const toolsUsed = new Set<string>();
  const tools = { signal, emit: () => Promise.resolve({ results: [] }),
    requestAction: (event: Action) => { actions.push(event); return Promise.resolve(true); } };
  const task = { task_id: 'tsk_1', agent: { name: '小幫手', system_prompt: '', model: { engine: 'claude', model: '' } }, prompt: '查一下',
    context: [], action_level: 'A0', data_level: 'internal', allowed_accounts: ['personal'], local: true };
  const input = { model: '', cwd: dir, task, tools, toolsUsed, userMcps } as unknown as Run;
  return { actions, toolsUsed, ask: (name: string, args: unknown = {}) => decideTool(input, name, args, () => undefined) };
}

describe('the question before a call', () => {
  it('preserves ordinary URL spelling and counts only masked values', async () => {
    const gate = asked(mcps);
    const args = { url: 'https://example.test/p?action=delete&id=42&page=3&q=%e4%b8%ad&empty=&flag#section',
      see: 'read https://example.test/p?preview&tab=details now' };
    expect(await gate.ask('mcp__u1__look', args)).toEqual({ allow: true, reason: '' });
    expect(JSON.parse(gate.actions[0]?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 0 個值沒顯示，共 0 字', args });
  });

  it('masks URL credentials by name in query and fragment', async () => {
    const gate = asked(mcps);
    const names = ['sig', 'signature', 'X-Amz-Signature', 'X-Goog-Signature', 'key', 'code', 'auth', 'session',
      'sid', 'jwt', 'otp', 'ticket', 'assertion', 'token[]', 'filter[token]', 'filter[key]', '%63ode', 'filter%5Btoken%5d'];
    const url = 'https://example.test/p?' + names.map(name => name + '=demo').join('&') + '&otp#access_token=demo';
    const shown = 'https://example.test/p?' + names.map(name => name + '=[secret]').join('&') + '&[secret]#access_token=[secret]';
    expect(await gate.ask('mcp__u1__look', { url })).toEqual({ allow: true, reason: '' });
    expect(JSON.parse(gate.actions[0]?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 20 個值沒顯示，共 79 字', args: { url: shown } });
  });

  it('masks URL fields whose names end in a sign-in word', async () => {
    const gate = asked(mcps);
    const names = ['pass', 'user_pass', 'smtp-pass', 'pw', 'pin', 'totp', 'mfa', 'verification_code', 'app_key', 'consumer_key', 'sessid',
      'userPass', 'loginPass', 'userOtp', 'smtp.pass', 'user_otp', 'mfa-code', 'authCode', 'authorization_code', 'session_key', 'sessionID', 'api_sig',
      'password1', 'pass_2', 'passwordConfirmation', 'secret_id', 'token_value', 'hash_key', 'hash_iv', 'check_value', 'check_mac_value',
      'trade_sha', 'trade_info', 'user_key', 'pat', 'HashKey', 'CheckMacValue', 'storage_key', 'nonce_key', 'otc'];
    const ordinary = ['country_code=TW', 'bypass=1', 'compass=1', 'pinned=1', 'design=1', 'sort_key=name', 'error_code=404', 'page2=3',
      'max_tokens=9', 'path=1', 'format=1', 'trade_no=1'];
    const samples = [
      ...names.map(name => [name + '=demo', name + '=[secret]', 1, 4] as const),
      ...names.map(name => ['q=' + name + '%3Ddemo', 'q=[secret]', 1, name.length + 7] as const),
      ...ordinary.map(input => [input, input, 0, 0] as const),
      ...ordinary.map(input => 'q=' + encodeURIComponent(input)).map(input => [input, input, 0, 0] as const),
    ];
    for (const [input, output, values, characters] of samples) {
      for (const prefix of ['https://example.test/?', 'https://example.test/#']) {
        expect(await gate.ask('mcp__u1__look', { url: prefix + input })).toEqual({ allow: true, reason: '' });
        const args = { url: prefix + output };
        const hidden = '有 ' + String(values) + ' 個值沒顯示，共 ' + String(characters) + ' 字';
        expect(JSON.parse(gate.actions.at(-1)?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden, args });
      }
    }
  });

  it('masks recognized credential values and unreadable URL fields', async () => {
    const gate = asked(mcps);
    const credential = ['gh', 'p_', 'A'.repeat(35), '1'].join('');
    const bearer = ['Bearer', 'A'.repeat(16) + '1'].join('+');
    const url = 'https://example.test/p?plain=' + credential + '&encoded=%67' + credential.slice(1)
      + '&form=' + bearer + '&bad=%zz&layer=%2563&%zz=abc&%2563ode=demo';
    expect(await gate.ask('mcp__u1__look', { url })).toEqual({ allow: true, reason: '' });
    expect(gate.actions[0]?.mcp?.args_json).toBe(JSON.stringify({
      url: 'https://example.test/p?plain=[secret]&encoded=[secret]&form=[secret]&bad=[secret]&layer=[secret]&[secret]&[secret]',
    }));
  });

  it('shows nested URLs with their ordinary spelling and masked credentials', async () => {
    const gate = asked(mcps);
    const next = 'https://me:pw@inner.test/p-中?page=3&note=%e4%b8%ad&code=demo';
    const encoded = 'https://example.test/?next=' + encodeURIComponent(next);
    const literal = 'https://example.test/?next=https://me:pw@inner.test/p?token=demo';
    expect(await gate.ask('mcp__u1__look', { encoded, literal })).toEqual({ allow: true, reason: '' });
    expect(JSON.parse(gate.actions[0]?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 4 個值沒顯示，共 20 字', args: {
      encoded: encoded.replace('me%3Apw', '[secret]').replace('demo', '[secret]'),
      literal: 'https://example.test/?next=https://[secret]@inner.test/p?token=[secret]',
    } });
  });

  it('masks credentials in the remaining text of encoded URL fields', async () => {
    const gate = asked(mcps);
    const prefix = 'https://example.test/?next=';
    const encoded = 'https://inner.test/cb' + encodeURIComponent('?token=demo');
    const signIn = 'https://' + encodeURIComponent('me:pw-1@') + 'inner.test/p';
    const mixed = encodeURIComponent('https://inner.test/cb?token=demo&from=') + 'https://other.test';
    const mixedWithSeparator = encodeURIComponent('https://inner.test/cb?token=demo&from') + '=https://other.test';
    const twice = encodeURIComponent('https://inner.test/cb' + encodeURIComponent('?token=demo'));
    const threeTimes = encodeURIComponent(twice);
    const unresolved = encodeURIComponent(threeTimes);
    const samples = [encoded, signIn, mixedWithSeparator, twice, threeTimes, unresolved,
      ...[' ', '"', '<', '>'].map(delimiter => encodeURIComponent('https://inner.test/p?q=a' + delimiter + 'b&token=demo'))];
    for (const [input, output, count] of [
      ...samples.map(sample => [sample, '[secret]', sample.length] as const),
      [mixed, mixed.replace('demo', '[secret]'), 'demo'.length] as const,
    ]) {
      expect(await gate.ask('mcp__u1__look', { url: prefix + input })).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      const args = { url: prefix + output };
      expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 1 個值沒顯示，共 ' + String(count) + ' 字', args });
    }
  });

  it('masks credentials in URL references and compound fields', async () => {
    const gate = asked(mcps);
    const prefix = 'https://example.test/?';
    const credential = ['gh', 'p_', 'A'.repeat(35), '1'].join('');
    const samples = [encodeURIComponent('/callback?access_token=demo'), '/cb?token=demo', '//me:pw@inner.test/p',
      'myapp://cb?code=demo', 'wss://inner.test/?token=demo'];
    for (const [input, output, count] of [
      ...samples.map(sample => ['next=' + sample, 'next=[secret]', sample.length] as const),
      ['a=view;token=demo', 'a=[secret]', 'view;token=demo'.length] as const,
      [credential, '[secret]', credential.length] as const,
    ]) {
      expect(await gate.ask('mcp__u1__look', { url: prefix + input })).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      const args = { url: prefix + output };
      expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 1 個值沒顯示，共 ' + String(count) + ' 字', args });
    }
  });

  it('preserves ordinary URL references and encoded percent signs', async () => {
    const gate = asked(mcps);
    const args = { encoded: 'https://example.test/?next=%2Forders%3Fpage%3D3', literal: 'https://example.test/?next=/orders?page=3',
      percent: 'https://example.test/?discount=100%25' };
    expect(await gate.ask('mcp__u1__look', args)).toEqual({ allow: true, reason: '' });
    const card = gate.actions.at(-1);
    expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
    expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 0 個值沒顯示，共 0 字', args });
  });

  it('masks named credentials in URL fields and structured values', async () => {
    const gate = asked(mcps);
    const prefix = 'https://example.test/?';
    const json = JSON.stringify({ password: 'demo' });
    const samples = [
      ['state', 'access_token%3Ddemo%26page%3D1'], ['q', 'password=demo'], ['payload', encodeURIComponent(json)],
      ['q', 'a[token]=demo'], ['payload', encodeURIComponent(encodeURIComponent(json))],
      ['next', 'https:' + '\\'.repeat(2) + 'me:pw@inner.test/p'],
      ['next', 'token%3Ddemo'], ['data', 'access_token%3Ddemo%26a%3D1'], ['next', 'token=demo'],
      ['token', 'abc=='], ['q', 'account.passcode:demo'], ['q', '(token=demo'],
      ['session_id', 'demo'], ['PHPSESSID', 'demo'],
    ] as const;
    const nestedPrefix = 'https://inner.test/p?q=';
    for (const [input, output, hidden] of [
      ...samples.map(([name, value]) => [name + '=' + value, name + '=[secret]', value.length] as const),
      ['next=' + nestedPrefix + 'token%3Ddemo', 'next=' + nestedPrefix + '[secret]', 'token%3Ddemo'.length] as const,
    ]) {
      expect(await gate.ask('mcp__u1__look', { url: prefix + input })).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      const args = { url: prefix + output };
      expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 1 個值沒顯示，共 ' + String(hidden) + ' 字', args });
    }
  });

  it('preserves ordinary structured URL values and tool session identifiers', async () => {
    const gate = asked(mcps);
    const args = { url: 'https://example.test/?state=page%3D3%26tab%3Ddetails&payload=%7B%22page%22%3A3%7D&t=12:30', session_id: 'demo' };
    expect(await gate.ask('mcp__u1__look', args)).toEqual({ allow: true, reason: '' });
    const card = gate.actions.at(-1);
    expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
    expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 0 個值沒顯示，共 0 字', args });
  });

  it('masks credential fields in URL values and keeps ordinary fields as written', async () => {
    const gate = asked(mcps);
    const prefix = 'https://example.test/?';
    const masked = [
      ['q', 'token[]=demo'], ['q', 'token[0]=demo'], ['state', 'password%5Bvalue%5D%3Ddemo'],
      ['q', 'token=,demo'], ['next', '/x?token[0]=demo'], ['client_assertion', 'demo'],
      ['device_code', 'demo'], ['oauth_verifier', 'demo'], ['samlresponse', 'demo'],
    ] as const;
    const ordinary = ['q=item[0]=demo', 'next=/x?item[0]=demo', 'state=page%3D3%26tab%3Ddetails', 't=12:30'];
    const samples = [
      ...masked.map(([name, value]) => [name + '=' + value, name + '=[secret]', 1, value.length] as const),
      ...ordinary.map(input => [input, input, 0, 0] as const),
    ];
    for (const [input, output, values, characters] of samples) {
      expect(await gate.ask('mcp__u1__look', { url: prefix + input })).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      const args = { url: prefix + output };
      const hidden = '有 ' + String(values) + ' 個值沒顯示，共 ' + String(characters) + ' 字';
      expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden, args });
    }
  });

  /** Encodes a value for a URL, its single quotes too. */
  const encodeUrlValue = (value: string) => encodeURIComponent(value).replaceAll("'", '%27');

  it('masks populated fields in the URL value format matrix', async () => {
    const gate = asked(mcps);
    const prefix = 'https://example.test/?';
    const asUrlText = (value: string) => value.replace(/[\s"'&#]/g, encodeUrlValue);
    const encodings = [
      asUrlText,
      (value: string) => asUrlText(value.replaceAll(' ', '+')).replaceAll('=', '%3D'),
      encodeUrlValue,
      (value: string) => encodeURIComponent(encodeUrlValue(value)),
    ];
    const fieldValues = [
      ...['', ',', '&', ';', ')', ']', '}'].map(opening => '"' + opening + 'demo"'),
      '#demo', '?demo', '""demo', "''demo",
    ];
    for (const encode of encodings) {
      for (const decoration of ['', ' ', '[0]', '[]', '[value]', '**']) {
        const name = decoration === '**' ? '**password**' : 'password' + decoration;
        const values = ['=', ':'].flatMap(delimiter => fieldValues.map(value => encode(name + delimiter + value)));
        values.push(encode('password = demo'), ...[',demo', '"']
          .map(password => encodeURIComponent(JSON.stringify({ password }))));
        const url = prefix + values.map(value => 'q=' + value).join('&');
        expect(await gate.ask('mcp__u1__look', { url })).toEqual({ allow: true, reason: '' });
        const card = gate.actions.at(-1);
        const args = { url: prefix + values.map(() => 'q=[secret]').join('&') };
        const characters = values.reduce((total, value) => total + value.length, 0);
        const hidden = '有 ' + String(values.length) + ' 個值沒顯示，共 ' + String(characters) + ' 字';
        expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
        expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden, args });
      }
    }

    const ordinary = ['q=' + encodeURIComponent(JSON.stringify({ password: '' })),
      'q=' + encodeURIComponent(JSON.stringify({ password: '', a: 1 })),
      'q=' + encodeURIComponent('password=&page=1'), 'q=a+b+%3D+c', 't=12:30', 'q=item[0]=demo'];
    const args = { url: prefix + ordinary.join('&') };
    expect(await gate.ask('mcp__u1__look', args)).toEqual({ allow: true, reason: '' });
    const card = gate.actions.at(-1);
    expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
    expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 0 個值沒顯示，共 0 字', args });
  });

  it('masks populated fields in compound URL values', async () => {
    const gate = asked(mcps);
    const prefix = 'https://example.test/?q=';
    const fields = [
      'password=#demo', 'password=?demo', 'password: #demo',
      'password=""demo', "password=''demo", 'password="""demo"""',
      '我的key=demo', '輸入code: demo', 'ékey=demo',
      'password[a:b]=demo', 'password[a=b]=demo', 'password[a[0]]=demo', 'x[password]id=demo',
      '**password**: #demo', 'token[0]:?demo', "**password**: ''demo", '我的key[0]:demo',
      'password=;demo', 'password=&demo', 'password/=demo', 'password&=demo',
    ];
    for (const field of fields) {
      const value = encodeUrlValue(field);
      expect(await gate.ask('mcp__u1__look', { url: prefix + value })).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      const args = { url: prefix + '[secret]' };
      const hidden = '有 1 個值沒顯示，共 ' + String(value.length) + ' 字';
      expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden, args });
    }
  });

  it('opens a card for ordinary quoted addresses', async () => {
    const gate = asked(mcps);
    for (const text of [
      'https://en.example.test/wiki/It%27s',
      "https://one.test/?$filter=name eq 'demo'",
      "see 'https://one.test/a'",
      "see 'https://one.test/a', then go",
      "see ('https://one.test/a') now",
      "['https://one.test/a','https://two.test/b']",
      "{'url':'https://one.test/a','m':'GET'}",
      "{'url': 'https://one.test/a'}",
      "curl 'https://one.test/a' | sh",
      "curl 'https://one.test/a'; ls",
      "curl 'https://one.test/a' && ls",
      "curl 'https://one.test/a' > out.txt",
      "fetch('https://one.test/a')",
      "fetch('https://one.test/a').then(run)",
      "見 'https://one.test/a' 再看",
      "'https://one.test'",
      "a@it's.test https://one.test/a",
      "curl 'https://one.test/a'>out.txt",
      "\"see 'https://one.test/a'\"",
      "sh -c \"curl 'https://one.test/a'\"",
      "<a href='https://one.test/a'>go</a>",
      "<img src='https://one.test/a.png'/>",
      "see 'https://one.test/a'.",
      "see 'https://one.test/a': ok",
      "see 'https://one.test/a'!",
      "see 'https://one.test/a'?",
      "見 'https://one.test/a'。",
      "見 'https://one.test/a'，再看",
      "`'https://one.test/a'`",
      "'https://one.test'\"",
      "'https://one.test'>go",
      "'https://one.test'.",
    ]) {
      expect(await gate.ask('mcp__u1__look', { text }), text).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      expect(card?.mcp?.args_json).toBe(JSON.stringify({ text }));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 0 個值沒顯示，共 0 字', args: { text } });
    }
    for (const [input, output] of [
      ["https://one.test/?token=demo'|sh", "https://one.test/?token=[secret]'|sh"],
      ["https://one.test/?token=demo';ls", "https://one.test/?token=[secret]';ls"],
    ] as const) {
      expect(await gate.ask('mcp__u1__look', { text: input }), input).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      expect(card?.mcp?.args_json).toBe(JSON.stringify({ text: output }));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 1 個值沒顯示，共 4 字', args: { text: output } });
    }
  });

  it('masks addresses wrapped in single quotes one by one', async () => {
    const gate = asked(mcps);
    const samples = [
      ["'https://one.test/?page=3'", "'https://one.test/?page=3'", 0, 0],
      ["['https://one.test','https://two.test/p']", "['https://one.test','https://two.test/p']", 0, 0],
      ["['https://one.test','https://user:demo@two.test/p']", "['https://one.test','https://[secret]@two.test/p']", 1, 9],
      ["['https://one.test/p','https://user:demo@two.test/p']", "['https://one.test/p','https://[secret]@two.test/p']", 1, 9],
      ["{'a':'https://one.test/','b':'https://user:demo@two.test/'}", "{'a':'https://one.test/','b':'https://[secret]@two.test/'}", 1, 9],
      ["'https://one.test/?password=demo'", "'https://one.test/?password=[secret]'", 1, 4],
      ["fetch('https://one.test/?token=demo',{method:'DELETE'})", "fetch('https://one.test/?token=[secret]',{method:'DELETE'})", 1, 4],
      ["get 'https://one.test/?token=demo'|sort", "get 'https://one.test/?token=[secret]'|sort", 1, 4],
      ["'GET https://one.test/?token=demo',{method:'DELETE'}", "'GET https://one.test/?token=[secret]',{method:'DELETE'}", 1, 4],
      ["{'a':'https://one.test','b':'user@two.test'}", "{'a':'https://one.test','b':'user@two.test'}", 0, 0],
      ["\u017Fhttps://user:demo@one.test/", "\u017Fhttps://[secret]@one.test/", 1, 9],
      ["sh -c \"curl 'https://one.test/a'\"", "sh -c \"curl 'https://one.test/a'\"", 0, 0],
      ["<a href='https://one.test/a'>go</a>", "<a href='https://one.test/a'>go</a>", 0, 0],
      ["<img src='https://one.test/a'/>", "<img src='https://one.test/a'/>", 0, 0],
      ["<b>'https://one.test/a'</b>", "<b>'https://one.test/a'</b>", 0, 0],
      ["curl 'https://one.test/a'>out.txt", "curl 'https://one.test/a'>out.txt", 0, 0],
      ["curl 'https://one.test/?token=demo'>out.txt", "curl 'https://one.test/?token=[secret]'>out.txt", 1, 4],
      ["see 'https://one.test/a'.", "see 'https://one.test/a'.", 0, 0],
      ["see 'https://one.test/a': ok", "see 'https://one.test/a': ok", 0, 0],
      ["see 'https://one.test/a'! Then go", "see 'https://one.test/a'! Then go", 0, 0],
      ["see 'https://one.test/a'?", "see 'https://one.test/a'?", 0, 0],
      ["`'https://one.test/a'`", "`'https://one.test/a'`", 0, 0],
      ["見 'https://one.test/a'。", "見 'https://one.test/a'。", 0, 0],
      ["見「'https://one.test/?token=demo'」再看", "見「'https://one.test/?token=[secret]'」再看", 1, 4],
      ["https://one.test/it's?page=3", "https://one.test/it's?page=3", 0, 0],
    ] as const;
    for (const [input, output, values, characters] of samples) {
      expect(await gate.ask('mcp__u1__look', { text: input })).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      const args = { text: output };
      const hidden = '有 ' + String(values) + ' 個值沒顯示，共 ' + String(characters) + ' 字';
      expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden, args });
    }
    const shown = gate.actions.length;
    for (const text of [
      "'https://one.test/?page=3'then",
      "'https://one.test'/more",
      "'https://one.test'x",
      "https://user:de'mo@two.test/",
      "https://user:de'mo@two.test/?u=https://three.test/",
      "https://user:de'mo@two.test/https://three.test",
      "'https://one.test/?u=https://user:de'mo@two.test/'",
      "https://one.test/?q=password=''demo",
      "https://one.test/?q=password%3D''demo",
      "https://one.test/?q=password%253D''demo",
      "https://one.test/?q=**password**%3A%20''demo",
      "https://user:de'|mo@two.test/",
      "https://one.test/?q=ab'&password=demo",
      "'https://one.test/?q=ab'&password=demo'",
      "get 'https://one.test/?page=3'&sort",
      "'https://one.test/a'.then(run)",
      "'https://one.test/a':1",
      "'https://one.test/a'`id`",
      "'https://one.test/a'+id",
      "'https://one.test/a'#note",
      "'https://one.test/a'*",
      "'https://one.test/a'_x",
      "'https://one.test/a'%20x",
      "'https://one.test/a'\\n",
      "https://one.test/?q=%27https%3A%2F%2Ftwo.test%2Fa%27%3Epassword",
    ]) expect(await gate.ask('mcp__u1__look', { text })).toEqual({ allow: false, reason: userMcpNotShownText, code: 'too_long' });
    expect(gate.actions).toHaveLength(shown);
  });

  it('shows addresses with single quotes as written or makes no card', async () => {
    const gate = asked(mcps);
    for (const text of [
      "https://en.example.test/wiki/It's",
      'https://en.example.test/wiki/It%27s',
      "https://one.test/?q=it's",
      "https://one.test/?q=it's&page=2",
      "https://one.test/?filter=name='demo'",
      "https://one.test/?$filter=name eq 'demo'",
      "https://one.test/#it's",
      "https://one.test/don't/stop",
      "https://one.test/items('5')",
      "see 'https://one.test/a'",
      "see 'https://one.test/a', then go",
      "see ('https://one.test/a') now",
      "['https://one.test/a','https://two.test/b']",
      "{'url':'https://one.test/a','m':'GET'}",
      "{'url': 'https://one.test/a'}",
      "curl 'https://one.test/a' | sh",
      "curl 'https://one.test/a'; ls",
      "curl 'https://one.test/a' && ls",
      "curl 'https://one.test/a'>out.txt",
      "curl 'https://one.test/a' > out.txt",
      "fetch('https://one.test/a')",
      "fetch('https://one.test/a').then(run)",
      "\"see 'https://one.test/a'\"",
      "sh -c \"curl 'https://one.test/a'\"",
      "<a href='https://one.test/a'>go</a>",
      "<img src='https://one.test/a.png'/>",
      "see 'https://one.test/a'.",
      "see 'https://one.test/a': ok",
      "see 'https://one.test/a'!",
      "see 'https://one.test/a'?",
      "見 'https://one.test/a'。",
      "見 'https://one.test/a'，再看",
      "見 'https://one.test/a' 再看",
      "`'https://one.test/a'`",
      "the site https://one.test/a's page",
      "'https://one.test'",
      "'https://one.test'\"",
      "'https://one.test'>go",
      "'https://one.test'.",
      "a@it's.test https://one.test/a",
      'https://one.test/?next=https%3A%2F%2Ftwo.test%2Fit%27s',
      "https://one.test/?next=https%3A%2F%2Ftwo.test%2Fit's",
      "see https://en.example.test/wiki/It's now",
      "sh -c \"echo 'see https://one.test/a'\"",
      "<p>'see https://one.test/a'</p>",
      "echo 'see https://one.test/a'",
      "https://one.test/it's/me:x@h.test",
      "see https://one.test/a%3Ftoken=it's now",
      "see https://one.test/a%26password=it's now",
      "see https://one.test/a%23token=it's now",
      "see https://one.test/me:it's%40two.test now",
      "see https://one.test/a%253Ftoken=it's now",
      "see https://one.test/a%2526password=it's now",
      "see https://one.test/a%2523token=it's now",
      "see https://one.test/me:it's%2540two.test now",
    ]) {
      expect(await gate.ask('mcp__u1__look', { text }), text).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      expect(card?.mcp?.args_json).toBe(JSON.stringify({ text }));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 0 個值沒顯示，共 0 字', args: { text } });
    }
    for (const [input, output, values, characters] of [
      ["https://one.test/it's?token=demo", "https://one.test/it's?token=[secret]", 1, 4],
      ["https://one.test/?q=ab'cd&password=demo", "https://one.test/?q=ab'cd&password=[secret]", 1, 4],
      ["https://me:demo@one.test/it's", "https://[secret]@one.test/it's", 1, 7],
      ["https://one.test/a'/?token=demo", "https://one.test/a'/?token=[secret]", 1, 4],
      ['https://one.test/?token=https%3A%2F%2Ftwo.test%2Fit%27s', 'https://one.test/?token=[secret]', 1, 31],
      ['https://one.test/?next=https%3A%2F%2Ftwo.test%2Fit%27s%3Ftoken%3Ddemo', 'https://one.test/?next=https%3A%2F%2Ftwo.test%2Fit%27s%3Ftoken%3D[secret]', 1, 4],
      ["\"see https://one.test/?token=demo'\"", "\"see https://one.test/?token=[secret]'\"", 1, 4],
      ["https://one.test/?token=ab';rm", "https://one.test/?token=[secret]';rm", 1, 2],
      ["https://one.test/?token=ab')cd", "https://one.test/?token=[secret]')cd", 1, 2],
      ["curl 'https://one.test/a?token=demo'>out", "curl 'https://one.test/a?token=[secret]'>out", 1, 4],
      ["curl 'https://one.test/a?token=demo'\"DEL", "curl 'https://one.test/a?token=[secret]'\"DEL", 1, 4],
      ["see 'https://one.test/a?token=demo'。DEL", "see 'https://one.test/a?token=[secret]'。DEL", 1, 4],
    ] as const) {
      expect(await gate.ask('mcp__u1__look', { text: input }), input).toEqual({ allow: true, reason: '' });
      const hidden = '有 ' + String(values) + ' 個值沒顯示，共 ' + String(characters) + ' 字';
      expect(JSON.parse(gate.actions.at(-1)?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden, args: { text: output } });
    }
    const shown = gate.actions.length;
    for (const text of [
      "curl 'https://one.test/a'&& ls",
      "{'https://one.test/a':1}",
      "'https://one.test/a'then",
      "'https://one.test/a'+id",
      "'https://one.test/a'\\n",
      "https://one.test's page",
      "x='https://one.test/a'#note",
      "'https://one.test/a'*",
      "'''https://one.test/a'''",
      "''https://one.test/a''",
      "https://one.test/?token=it's",
      "https://me:ab'cd@d.test/it's",
      "https://one.test/#access_token=it's",
      "https://one.test/it's?token=demo'|sh",
      "https://one.test/it's?token=demo';ls",
      "https://one.test/?q=password='demo",
      'https://one.test/?next=https%3A%2F%2Ftwo.test%2F%3Ftoken%3Dit%27s',
      'https://one.test/?next=https%3A%2F%2Ftwo.test%2F%3Fq%3Da%27%26password%3Ddemo',
      "https://one.test/it's?u=https://two.test/",
      "see https://en.example.test/?q=it's now",
      "see https://one.test/a#it's now",
      "see https://one.test/@it's now",
      "see https://b.test/&password=ab'cd now",
      "see https://one.test/items('5') now",
      "see https://one.test/a_'b now",
      "see https://one.test/a'。",
      'https://one.test/?q=see%20https%3A%2F%2Ftwo.test%2Fit%27s%20now',
      'https://one.test/?q=see%20https%3A%2F%2Ftwo.test%2Fa%27%22password',
    ]) expect(await gate.ask('mcp__u1__look', { text }), text).toEqual({ allow: false, reason: userMcpNotShownText, code: 'too_long' });
    expect(gate.actions).toHaveLength(shown);
  });

  it('masks sign-in text that continues after a separator in an address', async () => {
    const gate = asked(mcps);
    const samples = [
      ["https://one.test/?u=https://user:de',mo@two.test/", "https://one.test/?u=[secret]',mo@two.test/", 1, 15],
      ["https://one.test/?next=https://user:de')mo@two.test/p", "https://one.test/?next=[secret]')mo@two.test/p", 1, 15],
      ["https://one.test/?u=https%3A%2F%2Fuser%3Ade',mo%40two.test", "https://one.test/?u=[secret]',mo%40two.test", 1, 23],
      ["https://one.test/?u=https://user:de&mo@two.test/", "https://one.test/?u=[secret]&[secret]", 2, 27],
      ["fetch('https://one.test/?u=https://two.test:8080',{method:'DELETE'})", "fetch('https://one.test/?u=https://two.test:8080',{method:'DELETE'})", 0, 0],
      ["https://one.test/?u=https://two.test&email=user@three.test", "https://one.test/?u=https://two.test&email=user@three.test", 0, 0],
      ["https://user:de?mo@two.test/", "https://user:de?[secret]", 1, 12],
      ["https://user:de?mo=x@two.test/", "https://user:de?[secret]", 1, 14],
      ["https://one.test/?u=https://user:de?mo@two.test/", "https://one.test/?u=[secret]", 1, 28],
      ["https://one.test/?u=https://user:de/mo@two.test/", "https://one.test/?u=[secret]", 1, 28],
      ["https://one.test/?u=https://user?mo@two.test/", "https://one.test/?u=[secret]", 1, 25],
      ["https://one.test/?u=https://user@one.test:de?mo@two.test/", "https://one.test/?u=[secret]", 1, 37],
      ["https://one.test/?user:demo@two.test", "https://one.test/?[secret]", 1, 18],
      ["https://one.test/?u=https://two.test/@user", "https://one.test/?u=https://two.test/@user", 0, 0],
      ["https://one.test/?u=https://two.test/ and user@three.test", "https://one.test/?u=https://two.test/ and user@three.test", 0, 0],
    ] as const;
    for (const [input, output, values, characters] of samples) {
      expect(await gate.ask('mcp__u1__look', { text: input })).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      const args = { text: output };
      const hidden = '有 ' + String(values) + ' 個值沒顯示，共 ' + String(characters) + ' 字';
      expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden, args });
    }
  });

  it('masks sign-in text without slashes in a parameter', async () => {
    const gate = asked(mcps);
    const samples = [
      ["https://one.test/?proxy=user:demo@two.test:8080", "https://one.test/?proxy=[secret]", 1, 23],
      ["https://one.test/?proxy=user%3Ademo%40two.test", "https://one.test/?proxy=[secret]", 1, 22],
      ["https://one.test/?proxy=user:de/mo@two.test", "https://one.test/?proxy=[secret]", 1, 19],
      ["https://one.test/?proxy=user:de&mo@two.test", "https://one.test/?proxy=[secret]&[secret]", 2, 18],
      ["https://one.test/?list=one,user:demo@two.test", "https://one.test/?list=[secret]", 1, 22],
      ["https://one.test/?to=mailto:user:demo@two.test", "https://one.test/?to=[secret]", 1, 25],
      ["https://one.test/?email=user@two.test", "https://one.test/?email=user@two.test", 0, 0],
      ["https://one.test/?to=mailto:user@two.test", "https://one.test/?to=mailto:user@two.test", 0, 0],
      ["https://one.test/?resource=acct:user@two.test", "https://one.test/?resource=acct:user@two.test", 0, 0],
      ["https://one.test/?t=12:30&to=user@two.test", "https://one.test/?t=12:30&to=user@two.test", 0, 0],
      ["https://one.test/?user@two.test", "https://one.test/?[secret]", 1, 13],
      ["https://one.test/?proxy=joe@corp.test:demo@smtp.test", "https://one.test/?proxy=[secret]", 1, 28],
      ["https://one.test/?proxy=joe@corp.test:de&mo@smtp.test", "https://one.test/?proxy=[secret]&[secret]", 2, 28],
      ["https://one.test/?proxy=CORP/joe:demo@proxy.test", "https://one.test/?proxy=[secret]", 1, 24],
      ["https://one.test/?proxy=CORP\\joe:de&mo@proxy.test", "https://one.test/?proxy=[secret]&[secret]", 2, 24],
      ["https://one.test/?to=mailto:joe@corp.test:demo@smtp.test", "https://one.test/?to=[secret]", 1, 35],
      ["https://one.test/?to=mailto:joe@corp.test:de&mo@smtp.test", "https://one.test/?to=[secret]&[secret]", 2, 35],
      ["https://one.test/?to=sip:joe@corp.test:5060", "https://one.test/?to=sip:joe@corp.test:5060", 0, 0],
    ] as const;
    for (const [input, output, values, characters] of samples) {
      expect(await gate.ask('mcp__u1__look', { text: input })).toEqual({ allow: true, reason: '' });
      const card = gate.actions.at(-1);
      const args = { text: output };
      const hidden = '有 ' + String(values) + ' 個值沒顯示，共 ' + String(characters) + ' 字';
      expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
      expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden, args });
    }
  });

  it('limits how many URLs are shown inside one value', async () => {
    const gate = asked(mcps);
    const prefix = 'https://example.test/?next=';
    const url = prefix.repeat(4) + 'https://inner.test/?page=3';
    expect(await gate.ask('mcp__u1__look', { url })).toEqual({ allow: true, reason: '' });
    expect(gate.actions[0]?.mcp?.args_json).toBe(JSON.stringify({ url: prefix.repeat(4) + '[secret]' }));
  });

  it('refuses cards for a nested URL with an uncertain host', async () => {
    const gate = asked(mcps);
    const uncertain = 'https://inner.test\\@shown.test/p';
    const host = ['gh', 'p_', 'a'.repeat(35), '1'].join('');
    for (const url of [uncertain, encodeURIComponent(uncertain), 'https://' + host + '.test/p']) {
      expect(await gate.ask('mcp__u1__look', { url: 'https://example.test/?next=' + url }))
        .toEqual({ allow: false, reason: userMcpNotShownText, code: 'too_long' });
    }
    expect(gate.actions).toEqual([]);
  });

  it('refuses cards when an encoded URL sign-in leaves the host uncertain', async () => {
    const gate = asked(mcps);
    const url = 'https://example.test/?next=https://inner.test%5C@shown.test/p';
    expect(await gate.ask('mcp__u1__look', { url })).toEqual({ allow: false, reason: userMcpNotShownText, code: 'too_long' });
    expect(gate.actions).toEqual([]);
    const reference = 'https://example.test/?next=//inner.test%5C@shown.test/p';
    expect(await gate.ask('mcp__u1__look', { url: reference })).toEqual({ allow: false, reason: userMcpNotShownText, code: 'too_long' });
    expect(gate.actions).toEqual([]);
  });

  it('checks decoded nested sign-ins and preserves an ordinary URL path', async () => {
    const gate = asked(mcps);
    const prefix = 'https://example.test/?next=https://inner.test';
    for (const delimiter of ['/', '?', '#', '\\ ', '\t', '\n']) {
      const url = prefix + encodeURIComponent(delimiter) + '@shown.test/p';
      expect(await gate.ask('mcp__u1__look', { url })).toEqual({ allow: false, reason: userMcpNotShownText, code: 'too_long' });
    }
    expect(gate.actions).toEqual([]);
    const args = { url: prefix + '/@name' };
    expect(await gate.ask('mcp__u1__look', args)).toEqual({ allow: true, reason: '' });
    const card = gate.actions.at(-1);
    expect(card?.mcp?.args_json).toBe(JSON.stringify(args));
    expect(JSON.parse(card?.detail ?? '')).toEqual({ server: 'a', tool: 'look', hidden: '有 0 個值沒顯示，共 0 字', args });
  });

  it('shows ordinary tool parameters named code and key', async () => {
    const gate = asked(mcps);
    const args = { code: 'return 42', key: 'sort-order' };
    expect(await gate.ask('mcp__u1__look', args)).toEqual({ allow: true, reason: '' });
    expect(gate.actions[0]?.mcp?.args_json).toBe(JSON.stringify(args));
  });
});
