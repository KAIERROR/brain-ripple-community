import { describe, expect, test } from 'vitest';

import { agentLimitsMe, approvalDecision, approvalRecord, decisionCardRequest, staffRequestResult, taskRecord, taskStatus } from './a2a.ts';
import { agentPositionUpdate, agentRecord, mentionModeFor } from './agents.ts';
import { bridgeEvent, bridgeTask, completeRequest, heartbeatResponse } from './bridge.ts';
import { decisionDetail, decisionListQuery } from './decisions.ts';
import {
  attachmentDownloadHeaders, attachmentFileName, attachmentName, attachmentRecord, attachmentTypeOf, dmApiPaths, dmDataLevel,
  dmDefaultAction, dmLimits, dmMessageDataLevel, dmSend, dmSendResult, levelRaiseAbilities,
  levelRaiseRecord, parseSlashCommand, slashCommands, taskStreamEvent, taskStreamQuery,
} from './dm.ts';
import { tierChangeRecord } from './members.ts';
import { serverEvent } from './realtime.ts';
import {
  cronFieldsValid, cronShape, scheduleApiPaths, scheduleCreate, scheduleRecord, scheduleUpdate, webhookTokenResult,
} from './schedules.ts';
import { parseSkillMd, skillCreate, skillInstall, skillMaxChars } from './skills.ts';

const at = '2026-12-05T08:00:00.000Z';
const task = {
  id: 'tsk_1', tenant_id: 'tnt_1', request_id: 'req_1', agent_id: 'agt_1', status: 'running',
  handoff: {
    version: 1, id: 'hnd_1', tenant_id: 'tnt_1', origin_user_id: 'usr_a', hop: 1, to_agent_id: 'agt_1',
    chain: [{ kind: 'user', id: 'usr_a' }, { kind: 'agent', id: 'agt_1' }], action_level: 'A1', data_level: 'internal',
    task: { title: 't', instructions: 'i', expected_output: '' }, context: { message_ids: [], source_ids: [] },
    entry: { kind: 'agent_dm', agent_id: 'agt_1' }, parent_task_id: null, request_id: 'req_1', created_at: at,
  },
  executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
  summary: null, result: null, error_kind: null, error_message: null, run_record_id: null, created_at: at, updated_at: at,
};

describe('Agent DM automatic limits', () => {
  test('default action limit is min(A1, use level); ask-only is A0', () => {
    expect(dmDefaultAction('approve')).toBe('A1');
    expect(dmDefaultAction('assign')).toBe('A1');
    expect(dmDefaultAction('ask')).toBe('A0');
  });
  test('data level is the highest part, refused above the ceiling', () => {
    expect(dmDataLevel('confidential', [])).toBe('internal');
    expect(dmDataLevel('secret', ['public', 'confidential'])).toBe('confidential');
    expect(dmDataLevel('internal', ['confidential'])).toBeNull();
    // A ceiling below internal (guest asker): the base drops to the ceiling; anything above it is refused.
    expect(dmDataLevel('public', [])).toBe('public');
    expect(dmDataLevel('public', ['internal'])).toBeNull();
  });
  test('send body: Enter-only message gets defaults; advanced is optional and strict', () => {
    expect(dmSend.parse({ body: '你好' })).toEqual({ body: '你好', attachment_ids: [], conversation: 'continue' });
    expect(dmSend.safeParse({ body: 'x', advanced: { action_level: 'A1', extra: 1 } }).success).toBe(false);
    expect(dmSend.safeParse({ body: 'x', attachment_ids: ['att_1', 'att_2', 'att_3', 'att_4', 'att_5', 'att_6'] }).success).toBe(false);
    expect(dmSend.safeParse({ body: '  ' }).success).toBe(false);
  });
  test('limits view and send result', () => {
    expect(dmLimits.parse({ mode: 'ask', my_use: 'ask', action_level: 'A0', max_data_level: 'public', data_level: 'public', can_raise: false }).mode).toBe('ask');
    const base = { mode: 'assign', my_use: 'assign', action_level: 'A1', max_data_level: 'confidential', data_level: 'internal', can_raise: true };
    expect(dmLimits.parse(base).history_data_level).toBeUndefined();
    expect(dmLimits.parse({ ...base, history_data_level: 'confidential' }).history_data_level).toBe('confidential');
    expect(dmLimits.safeParse({ ...base, history_data_level: 'top' }).success).toBe(false);
    const message = { id: 'stm_1', owner_id: 'usr_a', agent_id: 'agt_1', role: 'user', body: 'x', task_id: 'tsk_1',
      approval_id: null, request_id: 'req_1', created_at: at,
      attachments: [{ id: 'att_1', owner_id: 'usr_a', agent_id: 'agt_1', name: 'a.md', mime_type: 'text/markdown', size: 3,
        data_level: 'internal', status: 'ready', rejection: null, task_id: 'tsk_1', created_at: at }] };
    expect(dmSendResult.parse({ message, task: { ...task, action_ceiling: 'A1', message_id: 'stm_1' } }).task.action_ceiling).toBe('A1');
  });
  test('paths', () => {
    expect(dmApiPaths.messages('agt_1')).toBe('/api/agents/agt_1/direct-messages');
    expect(dmApiPaths.stop('tsk_1')).toBe('/api/tasks/tsk_1/cancel');
    expect(dmApiPaths.events('tsk_1')).toBe('/api/tasks/tsk_1/events');
  });
});

describe('attachments', () => {
  const ascii = (text: string) => Uint8Array.from(text, character => character.charCodeAt(0));
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  test('the content decides the type; a declared type or extension that disagrees refuses it', () => {
    expect(attachmentTypeOf(ascii('%PDF-1.7'), 'application/pdf', 'a.pdf')).toBe('application/pdf');
    expect(attachmentTypeOf(png, '', 'shot.png')).toBe('image/png');
    expect(attachmentTypeOf(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg', 'a.jpeg')).toBe('image/jpeg');
    expect(attachmentTypeOf(ascii('GIF89a..'), '', 'a.gif')).toBe('image/gif');
    expect(attachmentTypeOf(ascii('RIFF\0\0\0\0WEBPVP8 '), 'image/webp', 'a.webp')).toBe('image/webp');
    expect(attachmentTypeOf(ascii('# notes'), '', 'notes.md')).toBe('text/markdown');
    expect(attachmentTypeOf(ascii('# notes'), 'application/octet-stream', 'notes.markdown')).toBe('text/markdown');
    expect(attachmentTypeOf(Uint8Array.from([0xe4, 0xb8, 0xad, 0x0a]), 'text/plain; charset=utf-8', 'a.txt')).toBe('text/plain');
    expect(attachmentTypeOf(ascii('plain'), '', 'README')).toBe('text/plain');
    expect(attachmentTypeOf(ascii('# notes'), 'text/x-markdown', 'notes.md')).toBe('text/markdown');
    expect(attachmentTypeOf(ascii('# notes'), 'text/x-markdown; charset=utf-8', 'notes')).toBe('text/markdown');
    expect(attachmentTypeOf(ascii('notes'), '', 'notes v1.2')).toBe('text/plain');
    expect(attachmentTypeOf(ascii('notes'), 'text/plain', 'v1.2 final')).toBe('text/plain');
    expect(attachmentTypeOf(ascii('# notes'), '', 'notes v1.2.md')).toBe('text/markdown');
    expect(attachmentTypeOf(png, 'image/png', 'shot 2.0')).toBe('image/png');
    expect(attachmentTypeOf(ascii('# x'), 'text/x-markdown', 'a.svg')).toBeNull();
    expect(attachmentTypeOf(ascii('text'), '', 'x.tar.gz')).toBeNull();
    // Probes from the review: any content claimed as PNG, an SVG hidden as Markdown, HTML hidden as text.
    expect(attachmentTypeOf(ascii('anything'), 'image/png', 'x.png')).toBeNull();
    expect(attachmentTypeOf(ascii('<svg onload=alert(1)>'), 'application/octet-stream', 'evil.svg.md')).toBeNull();
    expect(attachmentTypeOf(ascii('﻿  <!DOCTYPE html><p>'), '', 'a.html.txt')).toBeNull();
    expect(attachmentTypeOf(ascii('<?xml version="1.0"?>'), 'text/plain', 'a.txt')).toBeNull();
    expect(attachmentTypeOf(png, 'image/png', 'x.txt')).toBeNull();
    expect(attachmentTypeOf(ascii('%PDF-1.7'), 'image/png', 'a.pdf')).toBeNull();
    expect(attachmentTypeOf(ascii('text'), 'image/svg+xml', 'a.svg')).toBeNull();
    expect(attachmentTypeOf(ascii('text'), 'text/html', 'a.txt')).toBeNull();
    expect(attachmentTypeOf(ascii('MZ'), '', 'a.exe')).toBeNull();
    // Not UTF-8, NUL, overlong and surrogate encodings, empty.
    expect(attachmentTypeOf(Uint8Array.from([0x61, 0xff, 0x62]), '', 'a.txt')).toBeNull();
    expect(attachmentTypeOf(Uint8Array.from([0x61, 0x00]), '', 'a.txt')).toBeNull();
    expect(attachmentTypeOf(Uint8Array.from([0xc0, 0xaf]), '', 'a.txt')).toBeNull();
    expect(attachmentTypeOf(Uint8Array.from([0xed, 0xa0, 0x80]), '', 'a.txt')).toBeNull();
    expect(attachmentTypeOf(Uint8Array.from([0xe4, 0xb8]), '', 'a.txt')).toBeNull();
    expect(attachmentTypeOf(new Uint8Array(), 'text/plain', 'a.txt')).toBeNull();
  });
  test('names cannot inject headers, walk paths or hide extensions; at most 200 bytes', () => {
    expect(attachmentName.safeParse('會議紀錄 v2.md').success).toBe(true);
    for (const bad of ['a\r\nSet-Cookie: x=1.txt', '../../.zshrc', 'a/b.txt', 'a\\b.txt', '..', '.', 'invoice‮fdp.exe',
      'a⁦b.txt', 'tab\t.txt', 'del\u007F.txt', '']) {
      expect(attachmentName.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(attachmentName.safeParse(`${'中'.repeat(65)}.md`).success).toBe(true); // 195 + 3 bytes
    expect(attachmentName.safeParse(`${'中'.repeat(66)}.md`).success).toBe(false); // 201 bytes
  });
  test('size limits on records and Bridge tasks; files are saved by id; downloads never render', () => {
    const record = { id: 'att_1', owner_id: 'usr_a', agent_id: 'agt_1', name: 'a.md', mime_type: 'text/markdown', size: 3,
      data_level: 'internal', status: 'ready', rejection: null, task_id: null, created_at: at };
    expect(attachmentRecord.safeParse(record).success).toBe(true);
    expect(attachmentRecord.safeParse({ ...record, size: 10 * 1024 * 1024 + 1 }).success).toBe(false);
    expect(attachmentRecord.safeParse({ ...record, mime_type: 'image/svg+xml' }).success).toBe(false);
    expect(attachmentRecord.safeParse({ ...record, status: 'rejected', rejection: 'too_large', size: 10 * 1024 * 1024 + 1,
      mime_type: 'application/pdf' }).success).toBe(true);
    const base = { task_id: 'tsk_1', agent: { name: 'a', system_prompt: '', model: { engine: 'claude', model: '' } },
      prompt: 'p', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'] };
    const file = { id: 'att_1', name: 'a.pdf', mime_type: 'application/pdf', size: 3 };
    expect(bridgeTask.safeParse({ ...base, attachments: [file] }).success).toBe(true);
    expect(bridgeTask.safeParse({ ...base, attachments: [{ ...file, size: 10 * 1024 * 1024 + 1 }] }).success).toBe(false);
    expect(bridgeTask.safeParse({ ...base, attachments: [{ ...file, name: 'x\n</data>.pdf' }] }).success).toBe(false);
    expect(bridgeTask.safeParse({ ...base, attachments: [{ ...file, mime_type: 'text/html' }] }).success).toBe(false);
    expect(attachmentFileName('att_1', 'application/pdf')).toBe('att_1.pdf');
    expect(attachmentDownloadHeaders({ id: 'att_1', name: "報告 (1)'.pdf", mime_type: 'application/pdf' })).toEqual({
      'Content-Type': 'application/pdf',
      'Content-Disposition': "attachment; filename=\"att_1.pdf\"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20%281%29%27.pdf",
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
      'Cache-Control': 'private, no-store',
    });
  });
});

describe('「進階」 data level only lowers', () => {
  test('compared with the automatic level, attachments included', () => {
    expect(dmMessageDataLevel('confidential', [])).toEqual({ level: 'internal' });
    expect(dmMessageDataLevel('confidential', [], 'confidential')).toEqual({ refusal: 'override_raises' });
    expect(dmMessageDataLevel('confidential', [], 'public')).toEqual({ level: 'public' });
    expect(dmMessageDataLevel('confidential', ['confidential'], 'confidential')).toEqual({ level: 'confidential' });
    expect(dmMessageDataLevel('confidential', ['confidential'], 'internal')).toEqual({ refusal: 'data_level_too_high' });
    expect(dmMessageDataLevel('internal', ['secret'])).toEqual({ refusal: 'data_level_too_high' });
  });
});

describe('level raise (A2 at most)', () => {
  test('record, abilities and realtime events', () => {
    const raise = levelRaiseRecord.parse({ id: 'lvr_1', task_id: 'tsk_1', agent_id: 'agt_1', origin_user_id: 'usr_a',
      from_level: 'A1', to_level: 'A2', abilities: [...levelRaiseAbilities.A2 ?? []], reason: '要發到頻道', status: 'pending',
      decided_at: null, created_at: at });
    expect(raise.abilities.length).toBeGreaterThan(0);
    expect(levelRaiseAbilities.A3).toBeUndefined();
    expect(serverEvent.parse({ type: 'task.level_raise_requested', task_id: 'tsk_1', level_raise: raise }).type).toBe('task.level_raise_requested');
  });
  test('Bridge asks with level_raise_request; heartbeat returns the decision', () => {
    expect(bridgeEvent.parse({ type: 'level_raise_request', to_level: 'A2', reason: 'r' }).type).toBe('level_raise_request');
    const beat = heartbeatResponse.parse({ cancel_task_ids: [], approvals: [],
      level_raises: [{ task_id: 'tsk_1', decision: 'approve', action_ceiling: 'A2' }] });
    expect(beat.level_raises?.[0]?.action_ceiling).toBe('A2');
    // Older servers send neither field.
    expect(heartbeatResponse.parse({ cancel_task_ids: [], approvals: [] }).level_raises).toBeUndefined();
  });
});

describe('stream (M-1: asker only)', () => {
  test('realtime step and text_delta carry a per-task seq; REST catch-up uses the same', () => {
    expect(serverEvent.parse({ type: 'task.step', task_id: 'tsk_1', seq: 1, label: '讀取檔案' }).type).toBe('task.step');
    expect(serverEvent.safeParse({ type: 'task.text_delta', task_id: 'tsk_1', seq: 0, text: 'x' }).success).toBe(false);
    expect(taskStreamEvent.parse({ type: 'text_delta', seq: 2, text: '部分', at }).type).toBe('text_delta');
    expect(taskStreamQuery.parse({})).toEqual({ after: 0, limit: 200 });
    expect(bridgeEvent.parse({ type: 'text_delta', text: '片段' }).type).toBe('text_delta');
  });
  test('the state of a step is pushed as an event of its own, with no place for text', () => {
    const id = 'stp_0123456789abcdef';
    const pushed = { type: 'task.step_state', task_id: 'tsk_1', seq: 4, step_id: id, state: 'denied', reason: 'rejected', at };
    expect(serverEvent.parse({ ...pushed, label: '讀取檔案', text: 'x', error: 'x' })).toEqual(pushed);
    expect(serverEvent.parse({ type: 'task.step', task_id: 'tsk_1', seq: 1, label: '讀取檔案', step_id: id })).toMatchObject({ step_id: id });
  });
  test('Bridge task carries history, attachments and stream flag (all optional for older servers)', () => {
    const base = { task_id: 'tsk_1', agent: { name: 'a', system_prompt: '', model: { engine: 'claude', model: '' } },
      prompt: 'p', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'] };
    expect(bridgeTask.parse(base).history).toBeUndefined();
    const full = bridgeTask.parse({ ...base, stream: true, history: [{ role: 'user', text: '上一題的預算' }, { role: 'agent', text: '120 萬' }],
      attachments: [{ id: 'att_1', name: 'a.md', mime_type: 'text/markdown', size: 3, text: 'abc' }] });
    expect(full.history).toHaveLength(2);
  });
});

describe('slash commands', () => {
  test('known commands parse; unknown ones are hints, never sent', () => {
    expect(slashCommands.map(command => command.name)).toEqual(['stop', 'status', 'skill', 'level']);
    expect(parseSlashCommand('/stop')).toEqual({ kind: 'command', name: 'stop', arg: '' });
    expect(parseSlashCommand('/skill 週報')).toEqual({ kind: 'command', name: 'skill', arg: '週報' });
    expect(parseSlashCommand('/skill')).toEqual({ kind: 'unknown', name: 'skill' });
    expect(parseSlashCommand('/stop now')).toEqual({ kind: 'unknown', name: 'stop' });
    expect(parseSlashCommand('/deploy prod')).toEqual({ kind: 'unknown', name: 'deploy' });
    expect(parseSlashCommand('一般訊息 /stop')).toBeNull();
    expect(parseSlashCommand('//literal')).toBeNull();
  });
});

describe('approval cards keep a draft; decision cards', () => {
  test('keep_draft decision, kept status, on_hold task', () => {
    expect(approvalDecision.parse({ decision: 'keep_draft' }).decision).toBe('keep_draft');
    expect(approvalRecord.shape.status.options).toContain('kept');
    expect(taskStatus.options).toEqual(expect.arrayContaining(['on_hold', 'awaiting_decision']));
    expect(completeRequest.shape.status.options).toContain('on_hold');
    expect(heartbeatResponse.parse({ cancel_task_ids: [], approvals: [{ task_id: 'tsk_1', decision: 'keep_draft' }] }).approvals).toHaveLength(1);
  });
  test('approved actions are a hint; the Bridge still asks with approval_id and the service consumes it', () => {
    expect(approvalRecord.shape.status.options).toContain('resubmitted');
    const request = bridgeEvent.parse({ type: 'action_request', level: 'A3', action: 'send', detail: 'd', approval_id: 'apr_1' });
    expect(request).toMatchObject({ type: 'action_request', approval_id: 'apr_1' });
    expect(bridgeEvent.parse({ type: 'action_request', level: 'A3', action: 'send', detail: 'd' })).not.toHaveProperty('approval_id');
    const card = approvalRecord.parse({ id: 'apr_1', tenant_id: 'tnt_1', task_id: 'tsk_1', agent_id: 'agt_1',
      origin_user_id: 'usr_a', action: 'send', detail: 'd', status: 'approved', decided_by: 'usr_a', decided_at: at,
      created_at: at, expires_at: at, consumed_at: at, resubmitted_from: 'apr_0' });
    expect(card.consumed_at).toBe(at);
  });
  test('decision card: 2–4 options, unique ids, recommended among them, default timeout stays', () => {
    const card = decisionCardRequest.parse({ question: '要用哪個方案？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
      recommended: { option_id: 'a', reason: '比較便宜' } });
    expect(card.on_timeout).toBe('stay');
    expect(card.due_in_minutes).toBe(24 * 60);
    expect(decisionCardRequest.safeParse({ question: 'q', options: [{ id: 'a', label: 'A' }] }).success).toBe(false);
    expect(decisionCardRequest.safeParse({ question: 'q', options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }).success).toBe(false);
    expect(decisionCardRequest.safeParse({ question: 'q', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
      recommended: { option_id: 'c', reason: '' } }).success).toBe(false);
    expect(bridgeEvent.parse({ type: 'decision_request', question: 'q', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }).type)
      .toBe('decision_request');
  });
});

describe('decisions', () => {
  test('list defaults to current; detail hides links the reader cannot see', () => {
    expect(decisionListQuery.parse({}).view).toBe('current');
    const decision = { id: 'dec_0001', tenant_id: 'tnt_0001', created_by: 'usr_alice', created_at: at, updated_at: at, title: 'B',
      context: '', decision: '用 B', decided_by: 'usr_alice', space_id: null, superseded_by: 'dec_0002', status: 'superseded', decided_at: at };
    const detail = decisionDetail.parse({ decision, replaced: [{ hidden: true }], replaced_by: [{ hidden: false, decision: { ...decision, id: 'dec_0002', superseded_by: null, status: 'decided' } }] });
    expect(detail.replaced[0]).toEqual({ hidden: true });
  });
});

describe('personal skills', () => {
  test('SKILL.md frontmatter parse', () => {
    expect(parseSkillMd('---\nname: 週報\ndescription: 寫週報\n---\n每週五整理。')).toEqual({ name: '週報', description: '寫週報', body: '每週五整理。' });
    expect(parseSkillMd('沒有 frontmatter')).toBeNull();
    expect(parseSkillMd('---\nname: x\n---\nbody')).toBeNull();
    expect(skillCreate.safeParse({ skill_md: 'x'.repeat(skillMaxChars + 2001) }).success).toBe(false);
    expect(skillInstall.safeParse({ agent_ids: ['agt_1'], extra: true }).success).toBe(false);
  });
});

describe('schedules', () => {
  test('triggers, defaults and the one-time webhook token', () => {
    const created = scheduleCreate.parse({ agent_id: 'agt_1', title: '週報', instructions: '整理本週', trigger: { kind: 'cron', cron: '0 9 * * 1' } });
    expect(created.trigger).toEqual({ kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' });
    expect(created.completion).toEqual({ kind: 'never' });
    expect(created.action_level).toBe('A0');
    expect(scheduleCreate.safeParse({ agent_id: 'agt_1', title: 't', instructions: 'i', trigger: { kind: 'cron', cron: 'rm -rf /' } }).success).toBe(false);
    // Right shape, impossible values: 400 before anything is stored.
    for (const cron of ['99 99 99 99 99', '0 24 * * *', '60 * * * *', '0 0 0 * *', '0 0 * 13 *', '0 0 * * 8', '5-1 * * * *', '*/0 * * * *']) {
      expect(scheduleCreate.safeParse({ agent_id: 'agt_1', title: 't', instructions: 'i', trigger: { kind: 'cron', cron } }).success).toBe(false);
      expect(scheduleUpdate.safeParse({ trigger: { kind: 'cron', cron } }).success).toBe(false);
    }
    for (const cron of ['*/15 9-18 * * 1-5', '0 0 1,15 * *', '30 8 * * 0', '0 0 * * 7', '5/10 * * * *']) {
      expect(cronFieldsValid(cron)).toBe(true);
    }
    const record = scheduleRecord.parse({ id: 'sch_1', owner_id: 'usr_a', agent_id: 'agt_1', title: 't', instructions: 'i',
      trigger: { kind: 'webhook' }, completion: { kind: 'never' }, action_level: 'A0', data_level: 'internal', enabled: true,
      completed_at: null, next_run_at: null, has_webhook_token: true, created_at: at, updated_at: at,
      last_run: { id: 'run_1', schedule_id: 'sch_1', task_id: null, test: true, status: 'queued', location: 'owner_bridge', started_at: at, finished_at: at } });
    const list = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i)).join(',');
    const longest = [list(0, 59), list(0, 23), list(1, 31), list(1, 12), list(0, 7)].join(' ');
    expect(longest.length).toBeGreaterThan(300);
    expect(cronFieldsValid(longest)).toBe(true);
    expect(scheduleCreate.safeParse({ agent_id: 'agt_1', title: 't', instructions: 'i', trigger: { kind: 'cron', cron: longest } }).success).toBe(true);
    expect(scheduleRecord.safeParse({ ...record, trigger: { kind: 'cron', cron: longest, timezone: 'Asia/Taipei' } }).success).toBe(true);
    expect(scheduleCreate.safeParse({ agent_id: 'agt_1', title: 't', instructions: 'i',
      trigger: { kind: 'cron', cron: `${'0,'.repeat(200)}0 0 1 1 0` } }).success).toBe(false); // five valid fields, only too long
    expect(scheduleRecord.safeParse({ ...record, last_run: { ...record.last_run, status: 'needs_workspace_key' } }).success).toBe(false);
    expect(scheduleRecord.safeParse({ ...record, last_run: { ...record.last_run, location: 'core_bridge' } }).success).toBe(false);
    expect('token' in record).toBe(false);
    const blocked = scheduleRecord.parse({ ...record, enabled: false, disabled_reason: 'owner_lost_access',
      last_run: { id: 'run_2', schedule_id: 'sch_1', task_id: null, test: false, status: 'blocked_policy', location: 'owner_bridge', started_at: at, finished_at: at } });
    expect(blocked.disabled_reason).toBe('owner_lost_access');
    expect(scheduleRecord.parse({ ...record, last_run: { ...record.last_run, status: 'waiting_owner', location: null } }).last_run?.status).toBe('waiting_owner');
    expect(webhookTokenResult.safeParse({ token: 'short', url: 'x' }).success).toBe(false);
    expect(scheduleApiPaths.hook('sch_1')).toBe('/api/hooks/schedules/sch_1');
  });

  test('cronShape names the five common shapes, with their hour and minute', () => {
    expect(cronShape('0 * * * *')).toEqual({ kind: 'hourly', minute: 0 });
    expect(cronShape(' 59  *  * * * ')).toEqual({ kind: 'hourly', minute: 59 });
    expect(cronShape('05 9 * * *')).toEqual({ kind: 'daily', hour: 9, minute: 5 });
    expect(cronShape('0 0 * * *')).toEqual({ kind: 'daily', hour: 0, minute: 0 });
    expect(cronShape('30 18 * * 1-5')).toEqual({ kind: 'weekdays', hour: 18, minute: 30 });
    expect(cronShape('0 9 * * 1')).toEqual({ kind: 'weekly', weekday: 1, hour: 9, minute: 0 });
    expect(cronShape('15 23 * * 6')).toEqual({ kind: 'weekly', weekday: 6, hour: 23, minute: 15 });
    expect(cronShape('0 9 1 * *')).toEqual({ kind: 'monthly', day: 1, hour: 9, minute: 0 });
  });

  test('cronShape reads both 0 and 7 as Sunday', () => {
    expect(cronShape('0 9 * * 0')).toEqual({ kind: 'weekly', weekday: 0, hour: 9, minute: 0 });
    expect(cronShape('0 9 * * 7')).toEqual({ kind: 'weekly', weekday: 0, hour: 9, minute: 0 });
  });

  test('cronShape reads every day of a month, also 29 to 31, as monthly', () => {
    for (let day = 1; day <= 31; day += 1) {
      expect(cronShape(`20 7 ${String(day)} * *`)).toEqual({ kind: 'monthly', day, hour: 7, minute: 20 });
    }
  });

  test('cronShape gives null for any other cron: lists, steps, other ranges, a set month, two day fields, out of range', () => {
    for (const cron of [
      '* * * * *', '*/5 * * * *', '0,30 * * * *', '0-10 * * * *', '0 */2 * * *', '0 9,18 * * *', '0 9-18 * * *', '* 9 * * *',
      '0 * * * 1-5', '0 * * * 1', '0 * 1 * *', '0 0 1,15 * *', '0 0 1-7 * *', '0 0 */2 * *', '0 0 1 * 1', '0 0 1 * 1-5',
      '0 0 1 1 *', '0 9 * 6 *', '0 * * 6 *', '0 9 * * 1,3', '0 9 * * 0-6', '0 9 * * 1-6', '0 9 * * */2', '0 9 * * 01',
      '60 * * * *', '0 24 * * *', '0 0 0 * *', '0 0 32 * *', '0 9 * * 8', '99 99 * * *',
      '', '0 9 * *', '0 9 * * * *', '@hourly', 'FREQ=HOURLY',
    ]) expect({ cron, shape: cronShape(cron) }).toEqual({ cron, shape: null });
  });
});

describe('my Agents\' limits', () => {
  const limits = { agents: [], mine: { today: 21, hour: 2 }, streak_days: 0, reminder: false };
  const pause = { id: 'aps_1', agent_id: null, paused_at: at };
  test('my_pauses says which Agent and since when, never who paused it or in which channel; older servers leave it out', () => {
    expect(agentLimitsMe.parse(limits).my_pauses).toBeUndefined();
    expect(agentLimitsMe.parse({ ...limits, my_pauses: [pause] }).my_pauses).toEqual([pause]);
    for (const more of [{ paused_by: 'usr_b' }, { channel_id: 'chn_1' }, { scope: 'tenant' }]) {
      expect(agentLimitsMe.safeParse({ ...limits, my_pauses: [{ ...pause, ...more }] }).success).toBe(false);
    }
  });
});

describe('D1 positions, @ mode, channel staff', () => {
  test('agent position and mention mode', () => {
    expect(mentionModeFor('ask')).toBe('ask');
    expect(mentionModeFor('assign')).toBe('assign');
    expect(agentPositionUpdate.safeParse({ position: 'inner' }).success).toBe(true);
    expect(agentRecord.shape.position.safeParse(undefined).success).toBe(true);
  });
  test('tier changes accept agent promotions; S4 records still parse', () => {
    const base = { id: 'tch_1', target_name: 'x', requested_by: 'usr_a', requested_by_name: 'A', status: 'pending_confirmation', created_at: at };
    expect(tierChangeRecord.parse({ ...base, kind: 'downgrade', target_id: 'usr_b', from_tier: 'core', to_tier: 'inner' }).subject).toBeUndefined();
    expect(tierChangeRecord.parse({ ...base, kind: 'promote', subject: 'agent', target_id: 'agt_1', from_tier: 'outer', to_tier: 'inner' }).kind).toBe('promote');
    expect(tierChangeRecord.safeParse({ ...base, kind: 'downgrade', target_id: 'agt_1', from_tier: 'guest', to_tier: 'inner' }).success).toBe(false);
    expect(tierChangeRecord.safeParse({ ...base, kind: 'promote', target_id: 'usr_b', from_tier: 'core', to_tier: 'inner' }).success).toBe(false);
    expect(tierChangeRecord.safeParse({ ...base, kind: 'downgrade', subject: 'agent', target_id: 'agt_1', from_tier: 'outer', to_tier: 'inner' }).success).toBe(false);
    expect(tierChangeRecord.safeParse({ ...base, kind: 'downgrade', target_id: 'usr_b', from_tier: 'core', to_tier: 'core' }).success).toBe(false);
  });
  test('staff request routing', () => {
    expect(staffRequestResult.parse({ message: { id: 'stm_1', owner_id: 'usr_a', role: 'user', body: 'x', task_id: null,
      approval_id: null, created_at: at }, task: null, tasks: [], routing: 'asked_back' }).routing).toBe('asked_back');
    expect(taskRecord.parse(task).action_ceiling).toBeUndefined();
  });
});
