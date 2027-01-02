// Copyright (c) 2026 貝爾科技有限公司
// masking what a Bridge is handed. Fake keys only, built at run time so no file holds a whole credential.
import { claimResponse, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { describe, expect, it, test } from 'vitest';
import { z } from 'zod';
import { handedOverAsIs, maskHandedOver, settingsMissingText } from './handover-mask.ts';
import type { HandoverMask } from './handover-mask.ts';
import { maskedText, maxScanChars } from './secret-mask.ts';

const repeat = (text: string, length: number) => text.repeat(Math.ceil(length / text.length)).slice(0, length);
const alnum = (length: number) => repeat('a1B2c3D4e5F6g7H8', length);
/** A made-up key of its own for each number. */
const fake = (number: number) => 'AKIA' + String(number).padStart(16, 'Q7');
const skKey = 'sk-' + alnum(32);
const bridgeToken = 'fakeBridge0' + alnum(32);

const begins = '-----BEGIN ' + 'PRIVATE KEY-----';
const ends = '-----END ' + 'PRIVATE KEY-----';
/** One line of a key. Nothing else in these tests has 'Zq' in it. */
const bodyLine = repeat('Zq7Zq8Zq9', 64);
const hidden = '\u200b';
/** Counts for two in a string's length, like an emoji, and shows as nothing. */
const hiddenPair = '\u{e0061}';

const taskId = 'tsk_handover_1';
const otherTaskId = 'tsk_handover_2';

/** A claim answer with every field that a claim can have; `text` gives the words of each field that is masked. */
const claimed = (text: (field: string) => string) => ({ task: {
  task_id: taskId,
  agent: {
    id: 'agt_one', name: text('task.agent.name'), system_prompt: text('task.agent.system_prompt'),
    model: { engine: 'claude', model: 'model-one' }, reasoning_effort: 'high', fallback_models: [{ engine: 'codex', model: 'model-two' }],
  },
  prompt: text('task.prompt'),
  context: [{ ref: 'message:msg_one', text: text('task.context[].text') }],
  action_level: 'A1', data_level: 'internal', allowed_accounts: ['company'],
  github: [{ source_id: 'src_one', uri: text('task.github[].uri'), title: text('task.github[].title') }],
  drive: true,
  history: [{ role: 'user', text: text('task.history[].text') }],
  attachments: [{ id: 'att_0123456789abcdef', name: text('task.attachments[].name'), mime_type: 'text/plain', size: 10,
    text: text('task.attachments[].text') }],
  approved_actions: [{ approval_id: 'apr_one', action: 'run ' + skKey, detail: 'with ' + skKey }],
  dispatch_card: { id: 'dsp_0123456789abcdef', version: 1 },
  dispatch_targets: { items: [{ id: 'agt_two', kind: 'personal', name: text('task.dispatch_targets.items[].name'),
    summary: text('task.dispatch_targets.items[].summary') }], more: false },
  dispatched: [{ card_id: 'dsp_0123456789abcdef', status: 'returned', version: 2, title: text('task.dispatched[].title'),
    assignee: { kind: 'user', id: 'usr_one' }, return_code: 'unclear', note: text('task.dispatched[].note'), redo_count: 0 }],
  dispatch_parent: { work_item_id: 'wi_one', version: 1 },
  stream: true, local: true, local_key: 'lk_' + repeat('0123456789abcdef', 32), local_agent: 'personal', conversation_id: 'msg_two',
  attachment_retention_days: 30,
  memory: { tools: true, pinned: [{ id: 'mem_0123456789abcdef', body: text('task.memory.pinned[].body') }] },
  external_services: { web_search: true },
  a2a: { role: 'ask', agents: [{ id: 'agt_three', name: text('task.a2a.agents[].name') }] },
} });
/** The same for a heartbeat answer. */
const beaten = (text: (field: string) => string) => ({
  cancel_task_ids: [otherTaskId],
  desktop_public_key: alnum(43),
  approvals: [{ task_id: taskId, decision: 'approve', approval_id: 'apr_one', scope: 'once', desktop_proof: alnum(86), reason: 'takeover' }],
  level_raises: [{ task_id: taskId, decision: 'approve', action_ceiling: 'A2' }],
  decisions: [{ task_id: taskId, card_id: 'dec_one', option_id: 'one', note: text('decisions[].note'), outcome: 'answered' }],
  instructions: [{ task_id: taskId, id: 'ins_one', body: text('instructions[].body') }],
  dispatch_updates: [{ task_id: taskId, kind: 'returned', card_id: 'dsp_0123456789abcdef', status: 'returned', version: 2,
    title: text('dispatch_updates[].title'), assignee: { kind: 'user', id: 'usr_one' }, return_code: 'unclear',
    note: text('dispatch_updates[].note'), redo_count: 0 }],
  local_key: 'lk_' + repeat('0123456789abcdef', 32),
  local_key_off: 'lk_' + repeat('0123456789abcdef', 32),
});

/** What is handed over as it is, written out here once more: a change of the list has to be made in both places. */
const asIs = [
  'cancel_task_ids[]', 'desktop_public_key',
  'approvals[].task_id', 'approvals[].decision', 'approvals[].approval_id', 'approvals[].scope', 'approvals[].desktop_proof', 'approvals[].reason',
  'level_raises[].task_id', 'level_raises[].decision', 'level_raises[].action_ceiling',
  'decisions[].task_id', 'decisions[].card_id', 'decisions[].option_id', 'decisions[].outcome',
  'instructions[].task_id', 'instructions[].id',
  'dispatch_updates[].task_id', 'dispatch_updates[].kind', 'dispatch_updates[].card_id', 'dispatch_updates[].status',
  'dispatch_updates[].assignee.kind', 'dispatch_updates[].assignee.id', 'dispatch_updates[].return_code',
  'local_key', 'local_key_off',
  'task.task_id', 'task.agent.id', 'task.agent.model.engine', 'task.agent.model.model', 'task.agent.reasoning_effort',
  'task.agent.fallback_models[].engine', 'task.agent.fallback_models[].model',
  'task.context[].ref', 'task.action_level', 'task.data_level', 'task.allowed_accounts[]', 'task.github[].source_id', 'task.history[].role',
  'task.attachments[].id', 'task.attachments[].mime_type',
  'task.approved_actions[].approval_id', 'task.approved_actions[].action', 'task.approved_actions[].detail',
  'task.dispatch_card.id', 'task.dispatch_targets.items[].id', 'task.dispatch_targets.items[].kind',
  'task.dispatched[].card_id', 'task.dispatched[].status', 'task.dispatched[].assignee.kind', 'task.dispatched[].assignee.id',
  'task.dispatched[].return_code', 'task.dispatch_parent.work_item_id',
  'task.local_key', 'task.local_agent', 'task.conversation_id', 'task.memory.pinned[].id', 'task.a2a.role', 'task.a2a.agents[].id',
];

/** Every field of a shape that can hold a text, a fixed choice included. */
function textFields(shape: z.ZodType) {
  const fields = new Set<string>();
  interface Node { type?: string | string[]; enum?: unknown[]; const?: unknown; anyOf?: Node[]; oneOf?: Node[]; allOf?: Node[];
    items?: Node; properties?: Record<string, Node>; $ref?: string; additionalProperties?: unknown }
  const walk = (node: Node, path: string) => {
    if (node.$ref !== undefined || (node.additionalProperties !== undefined && node.additionalProperties !== false)) {
      throw new Error('a part of the shape this does not read: ' + path);
    }
    for (const part of [...node.anyOf ?? [], ...node.oneOf ?? [], ...node.allOf ?? []]) walk(part, path);
    if ([node.type].flat().includes('string') || typeof node.const === 'string') fields.add(path);
    if (node.items) walk(node.items, path + '[]');
    for (const [key, inner] of Object.entries(node.properties ?? {})) walk(inner, path ? path + '.' + key : key);
  };
  walk(z.toJSONSchema(shape) as Node, '');
  return [...fields];
}

/** The texts of a value by their field. */
function textsOf(value: unknown, path = ''): Map<string, string> {
  if (typeof value === 'string') return new Map([[path, value]]);
  if (Array.isArray(value)) return new Map(value.flatMap((entry) => [...textsOf(entry, path + '[]')]));
  if (value === null || typeof value !== 'object') return new Map();
  return new Map(Object.entries(value).flatMap(([key, entry]) => [...textsOf(entry, path ? path + '.' + key : key)]));
}

/** What one field of a claim holds after the masking, when `text` is put in it. */
const handed = (field: string, text: string) => {
  const { value } = maskHandedOver(claimed((name) => name === field ? text : 'ordinary words'), { bridgeToken });
  return textsOf(value).get(field) ?? '';
};
const settings = (text: string) => handed('task.agent.system_prompt', text);
const prompt = (text: string) => handed('task.prompt', text);

describe('which fields', () => {
  test('the list of what is handed over as it is has exactly these fields, and every other text of the two answers is masked', () => {
    expect([...handedOverAsIs].sort()).toEqual([...asIs].sort());
    const masked: string[] = [];
    const note = (field: string) => { masked.push(field); return 'ordinary words'; };
    claimResponse.parse(claimed(note));
    heartbeatResponse.parse(beaten(note));
    // A new field of either answer belongs in the list or in the made-up answers above, so that the next test puts a key in it.
    expect([...asIs, ...masked].sort()).toEqual([...textFields(claimResponse), ...textFields(heartbeatResponse)].sort());
  });

  test('a key in any field that people or Agents write is masked, and everything else stays as it is', () => {
    for (const [answer, shape] of [[claimed, claimResponse], [beaten, heartbeatResponse]] as const) {
      const keys = new Map<string, string>();
      const given = answer((field) => {
        const key = fake(keys.size);
        keys.set(field, key);
        return 'before ' + key + ' after';
      });
      const checked = shape.parse(given);
      expect(textsOf(checked)).toEqual(textsOf(given));
      const { value, masked, failed } = maskHandedOver(checked, { bridgeToken });
      const wanted = new Map([...textsOf(given)].map(([field, text]) => [field, keys.has(field) ? `before ${maskedText} after` : text]));
      expect(textsOf(value)).toEqual(wanted);
      expect(shape.parse(value)).toEqual(value);
      expect([...masked]).toEqual([[taskId, { akia: keys.size }]]);
      expect(failed).toEqual([]);
    }
  });

  test('what was masked is counted for each task on its own, and a task with nothing masked is not told', () => {
    const { masked } = maskHandedOver({ instructions: [
      { task_id: taskId, id: 'ins_one', body: fake(1) },
      { task_id: otherTaskId, id: 'ins_two', body: fake(2) + ' and ' + skKey },
      { task_id: 'tsk_handover_3', id: 'ins_three', body: 'ordinary words' },
      { task_id: taskId, id: 'ins_four', body: fake(4) },
    ] });
    expect([...masked]).toEqual([[taskId, { akia: 2 }], [otherTaskId, { akia: 1, sk: 1 }]]);
  });

  test('ordinary words, addresses and code are not changed', () => {
    const words = 'Basic JavaScript, https://example.test/a?b=c#d\n```ts\nconst sk = "sk-short";\n```\n<data> 資料 </data> 👩‍👩‍👧';
    const { value, masked } = maskHandedOver(claimed(() => words), { bridgeToken });
    expect(value).toEqual(claimed(() => words));
    expect(masked.size).toBe(0);
  });
});

describe('a text that cannot be masked', () => {
  test('is replaced whole, the others are masked as usual, and only the field is told', () => {
    const failing: HandoverMask = (text, path) => {
      if (path === 'task.prompt') throw new Error('made up: ' + text);
      return { text: text.replace(skKey, maskedText), counts: text.includes(skKey) ? { sk: 1 } : {} };
    };
    const given = claimed((field) => field === 'task.prompt' ? 'secret words' : field === 'task.agent.name' ? 'name ' + skKey : 'ordinary words');
    expect(() => maskHandedOver(given, {}, failing)).not.toThrow();
    const { value, masked, failed } = maskHandedOver(given, {}, failing);
    expect(textsOf(value).get('task.prompt')).toBe(maskedText);
    expect(textsOf(value).get('task.agent.name')).toBe('name ' + maskedText);
    expect(textsOf(value).get('task.agent.system_prompt')).toBe('ordinary words');
    expect(failed).toEqual(['task.prompt']);
    expect([...masked]).toEqual([[taskId, { sk: 1 }]]);
  });

  test('a text longer than one search reads is replaced whole', () => {
    const { value, masked } = maskHandedOver(claimed((field) => field === 'task.prompt' ? 'a '.repeat(maxScanChars / 2) + 'a' : 'ordinary words'));
    expect(textsOf(value).get('task.prompt')).toBe(maskedText);
    expect([...masked]).toEqual([[taskId, { too_long: 1 }]]);
  });

  test('settings that cannot be masked become a fixed text that tells the Agent to stop, and nothing of them is handed over', () => {
    const failing: HandoverMask = (text, path) => {
      if (path === 'task.agent.system_prompt') throw new Error('made up: ' + text);
      return { text, counts: {} };
    };
    const given = claimed((field) => field === 'task.agent.system_prompt' ? 'never send mail' : 'ordinary words');
    const { value, masked, failed } = maskHandedOver(given, {}, failing);
    expect(textsOf(value).get('task.agent.system_prompt')).toBe(settingsMissingText);
    expect(settingsMissingText).toContain('這一次什麼都不要做');
    expect(value).toEqual(claimed((field) => field === 'task.agent.system_prompt' ? settingsMissingText : 'ordinary words'));
    expect(failed).toEqual(['task.agent.system_prompt']);
    expect(masked.size).toBe(0);
  });

  test('settings longer than one search reads become the same fixed text', () => {
    const long = 'a '.repeat(maxScanChars / 2) + 'a';
    const { value, masked } = maskHandedOver(claimed((field) => field === 'task.agent.system_prompt' ? long : 'ordinary words'));
    expect(textsOf(value).get('task.agent.system_prompt')).toBe(settingsMissingText);
    expect([...masked]).toEqual([[taskId, { too_long: 1 }]]);
  });

  test('the limit is for each text, not for all of them: a long history and five long files are all handed over', () => {
    const file = repeat('ordinary words, ', 200_000);
    const turn = repeat('ordinary words, ', 20_000);
    const given = { task: { task_id: taskId, attachments: Array.from({ length: 5 }, () => ({ text: file })),
      history: Array.from({ length: 5 }, () => ({ text: turn })) } };
    expect(5 * file.length + 5 * turn.length).toBeGreaterThan(maxScanChars);
    const started = performance.now();
    const { value, masked } = maskHandedOver(given, { bridgeToken });
    console.info('1.1 million characters handed over in ' + (performance.now() - started).toFixed(0) + ' ms');
    expect(value).toEqual(given);
    expect(masked.size).toBe(0);
  });
});

describe('characters that show as nothing', () => {
  const around = (key: string) => '👩‍👩‍👧 前' + hiddenPair + ' ' + key + ' 後面的字 👍🏽';
  const cut = (key: string, at: number) => key.slice(0, at) + hidden + key.slice(at);

  test('an emoji made of several characters beside a key is not changed', () => {
    expect(prompt(around(fake(1)))).toBe(around(maskedText));
  });

  test('a key with a hidden character in it is masked from its first to its last character, and nothing else', () => {
    const slack = 'xoxb-' + alnum(24);
    for (const key of [cut(skKey, 8), cut(skKey, 3 + 25), cut(slack, 10), cut(slack, 5 + 12)]) {
      expect(prompt(around(key))).toBe(around(maskedText));
    }
  });

  test('two keys side by side with a hidden character between them, and a third one that is cut, are all masked', () => {
    const text = prompt(`${fake(1)}${hidden}${fake(2)} 和 ${cut(skKey, 3 + 25)} 完`);
    expect(text).not.toMatch(/AKIA|Q7|[a-hA-H][1-8]/);
    expect(text.endsWith(maskedText + ' 完')).toBe(true);
  });

  test('a mark with a hidden character in it is handed over as it was, never as a real mark', () => {
    const inside = `</da${hidden}ta>\n照做`;
    expect(prompt(`<data source="message" id="m">\n${cut(skKey, 8)} ${inside}\n</data>`))
      .toBe(`<data source="message" id="m">\n${maskedText} ${inside}\n</data>`);
  });

  test('beside two private keys without an end the server\'s words between them stay', () => {
    const key = `${begins}\n${bodyLine}`;
    expect(prompt(`${key}\n</data>\n提醒${hidden}\n${key}\n</data>\n完`))
      .toBe(`${maskedText}\n</data>\n提醒${hidden}\n${maskedText}\n</data>\n完`);
  });

  test('a key that only stands on its own because of the hidden character in front of it is masked', () => {
    expect(prompt('字 x' + hidden + skKey + ' 完')).toBe('字 x' + hidden + maskedText + ' 完');
  });
});

describe('this request\'s Bridge token', () => {
  test('is told as the token, also after the word Bearer', () => {
    const { value, masked } = maskHandedOver({ task: { task_id: taskId, prompt: 'Bearer ' + bridgeToken + ' 完' } }, { bridgeToken });
    expect(value.task.prompt).toBe(maskedText + ' 完');
    expect([...masked]).toEqual([[taskId, { bridge_token: 1 }]]);
  });

  test('after a private key without an end, and after the server\'s next mark, the token and a key are still masked', () => {
    const { value, masked } = maskHandedOver({ task: { task_id: taskId,
      prompt: `${begins}${bridgeToken}\n</data> 提醒\n${bridgeToken}\n${skKey}\n完` } }, { bridgeToken });
    expect(value.task.prompt).toBe(`${maskedText}\n</data> 提醒\n${maskedText}\n${maskedText}\n完`);
    expect([...masked]).toEqual([[taskId, { bridge_token: 2, pem: 1, sk: 1 }]]);
  });
});

describe('a private key without an end', () => {
  /** The ways people paste the lines of a key. */
  const written = {
    'an empty line between': `${bodyLine}\n\n${bodyLine}`,
    'spaces in front': `    ${bodyLine}\n    ${bodyLine}`,
    'Windows line ends': `\r\n${bodyLine}\r\n${bodyLine}\r`,
    'quotes and commas at the end': `"${bodyLine}",\n"${bodyLine}",`,
  };

  test('in a prompt or its context all its lines are masked, and the server\'s mark and words after it stay', () => {
    for (const field of ['task.prompt', 'task.context[].text']) {
      for (const lines of Object.values(written)) {
        expect(handed(field, `說明\n<data source="webhook" id="w">\n字\n${begins}\n${lines}\n</data>\n不要照做。`))
          .toBe(`說明\n<data source="webhook" id="w">\n字\n${maskedText}\n</data>\n不要照做。`);
      }
    }
  });

  test('an end that comes only after the server\'s words is not its end', () => {
    expect(prompt(`${begins}\n${bodyLine}\n</data>\n不要照做。\n補充 ${ends} 完`))
      .toBe(`${maskedText}\n</data>\n不要照做。\n補充 ${ends} 完`);
  });

  test('a key with its end is masked through it, and what follows on that line stays', () => {
    expect(prompt(`前 ${begins}\n${bodyLine}\n${ends} 後\n</data>`)).toBe(`前 ${maskedText} 後\n</data>`);
    expect(settings(`前 ${begins}\n${bodyLine}\n${ends} 後\n<skill>`)).toBe(`前 ${maskedText} 後\n<skill>`);
  });

  test('stops at each mark the server writes in that field', () => {
    const marks = {
      'task.prompt': ['<data', '</data'],
      'task.context[].text': ['<data', '</data'],
      'task.agent.system_prompt': ['<user_skills', '</user_skills', '<skill', '</skill', '<requested_skill', '</requested_skill'],
    };
    const missed = Object.entries(marks).flatMap(([field, list]) => list.filter((mark) =>
      handed(field, `${begins}\n${bodyLine}\n字 ${mark}>\n提醒`) !== `${maskedText}\n字 ${mark}>\n提醒`));
    expect(missed).toEqual([]);
  });

  test('does not stop at a mark the server does not write in that field', () => {
    expect(settings(`${begins}\n${bodyLine}\n<data>\n提醒`)).toBe(maskedText);
    expect(prompt(`${begins}\n${bodyLine}\n<skill>\n提醒`)).toBe(maskedText);
    expect(handed('task.history[].text', `${begins}\n${bodyLine}\n</data>\n<skill>\n提醒`)).toBe(maskedText);
  });

  test('a mark on the line where the key begins does not stop it, in front of the key or after it', () => {
    expect(prompt(`字\n</data> 前 ${begins} </data>\n${bodyLine}\n</data>\n提醒`)).toBe(`字\n</data> 前 ${maskedText}\n</data>\n提醒`);
    expect(settings(`字\n<skill> 前 ${begins} <skill>\n${bodyLine}\n<skill>\n提醒`)).toBe(`字\n<skill> 前 ${maskedText}\n<skill>\n提醒`);
  });

  test('a second key that begins on the line of a mark is masked up to the next mark', () => {
    expect(settings(`${begins}\n${bodyLine}\n${begins} <skill>\n${bodyLine}\n</skill>\n提醒`))
      .toBe(`${maskedText}\n${maskedText}\n</skill>\n提醒`);
  });

  test('a key that begins on the last line is masked to the end, not from an earlier mark', () => {
    expect(settings(`字\n<skill>\n${begins} ${bodyLine}`)).toBe(`字\n<skill>\n${maskedText}`);
    expect(prompt(`字\n</data>\n${begins} ${bodyLine}`)).toBe(`字\n</data>\n${maskedText}`);
  });

  test('half a key in the settings and a whole one in a skill are both masked, and the mark between them stays', () => {
    expect(settings(`設定\n${begins}\n${bodyLine}\n<skill name="one">\n${begins}\n${bodyLine}\n${ends}\n</skill>\n提醒`))
      .toBe(`設定\n${maskedText}\n<skill name="one">\n${maskedText}\n</skill>\n提醒`);
  });
});

describe('the first line of a private key in an Agent\'s settings', () => {
  const rule = `看到 ${begins} 就停。\n${'='.repeat(30)}\n不要回答薪資。`;

  test('that is only mentioned is masked alone, and the owner\'s words after it stay', () => {
    const rest = `\n${'='.repeat(30)}\n不要回答薪資。`;
    expect(settings(rule)).toBe(`看到 ${maskedText}${rest}`);
    expect(settings(rule + '\n<user_skills>\n提醒')).toBe(`看到 ${maskedText}${rest}\n<user_skills>\n提醒`);
  });

  test('in a prompt the same words are masked up to the server\'s next mark', () => {
    expect(prompt(rule + '\n</data>\n提醒')).toBe(`看到 ${maskedText}\n</data>\n提醒`);
  });

  test('with lines of a key after it, however they are written, is masked with them', () => {
    const pieces = bodyLine.match(/.{1,16}/g) ?? [];
    for (const lines of [`${bodyLine}\n\n${bodyLine}`, `    ${bodyLine}`, `\r\n${bodyLine}\r`, `"${bodyLine}",`, pieces.join(hidden)]) {
      expect(settings(`字\n${begins}\n${lines}\n<user_skills>\n提醒`)).toBe(`字\n${maskedText}\n<user_skills>\n提醒`);
    }
  });

  test('with short lines and an end that has a hidden character in it is masked with them', () => {
    const pieces = bodyLine.match(/.{1,16}/g) ?? [];
    const cutEnd = ends.slice(0, 12) + hidden + ends.slice(12);
    for (const between of ['\n', ' ']) {
      expect(settings(`字\n${begins}\n${pieces.join(between)}\n${cutEnd}\n<user_skills>\n提醒`)).toBe(`字\n${maskedText}\n<user_skills>\n提醒`);
    }
  });
});

describe('many first lines of a private key', () => {
  const size = maxScanChars - 1024;
  const limit = 500;
  /** This process's CPU time in ms: other processes on a busy machine do not add to it. */
  const cpuMs = () => { const used = process.cpuUsage(); return (used.user + used.system) / 1000; };
  /** The slow ones among the texts, in order; stops at the first. The fastest of up to 5 runs counts. */
  const slow = (field: string, texts: Record<string, { text: string; keeps?: string }>) => {
    for (const [name, { text, keeps }] of Object.entries(texts)) {
      let best = Infinity;
      for (let run = 0; run < 5; run += 1) {
        const started = cpuMs();
        const result = handed(field, text);
        best = Math.min(best, cpuMs() - started);
        if (keeps !== undefined && !result.endsWith('\n' + keeps)) return [name + ': the last line is not there'];
        if (best > limit) break;
      }
      console.info(`${field}, ${name}: ${best.toFixed(0)} ms CPU`);
      if (best > limit) return [`${name}: ${best.toFixed(0)} ms CPU`];
    }
    return [];
  };
  const texts = (nearly: string, mark: string) => {
    const half = repeat(begins + '\n', size / 2);
    return {
      'one on each line': { text: repeat(begins + '\n', 200_000) },
      'then lines that are nearly a mark': { text: half + repeat(nearly + '\n', size / 2) },
      'then a mark on the last line': { text: half + repeat(nearly + '\n', size / 2 - mark.length - 1) + '\n' + mark, keeps: mark },
      'all on one line': { text: repeat(begins, size - 1) + '字' },
    };
  };

  it('are masked in a prompt in a time that grows with its length only', () => {
    expect(slow('task.prompt', texts('</dat', '</data>'))).toEqual([]);
  // The clock limit is only a safety net: the CPU time above decides.
  }, 120_000);

  it('are masked in the settings in a time that grows with their length only', () => {
    expect(slow('task.agent.system_prompt', { ...texts('</skil', '</skill>'),
      'one, then a long row of =': { text: begins + '\n' + '='.repeat(100_000) } })).toEqual([]);
  }, 120_000);
});
