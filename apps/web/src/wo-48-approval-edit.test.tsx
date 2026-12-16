import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { approvalRecord, type Approval } from '@brain-ripple/contracts/a2a';

import { diffLines, editableFields, previewHash, revisionProblem, type EditableDraft } from './approval-edit.ts';
import { ApprovalCardView, type ApprovalEditing } from './cards/approval-card.tsx';
import { ApprovalEditor, RevisedSendNote } from './cards/approval-edit-view.tsx';
import { createMockS5a } from './mock-s5a.ts';

const me = 'usr_alice';
const now = Date.parse('2026-12-05T02:00:00Z');
const noop = () => Promise.resolve();
const draft: EditableDraft = {
  approval_id: 'apr_1', subject: '本週進度', body: '第一行\n細節見 https://example.test/a\n謝謝',
  fixed: [{ label: '收件人', value: 'example@example.test' }, { label: '附件', value: '無' }], hash: 'v1-x',
};
const approval = (extra: Partial<Approval> & { editable_fields?: unknown } = {}): Approval => ({
  editable_fields: ['subject', 'body'],
  id: 'apr_1', tenant_id: 'tnt_1', task_id: 'tsk_1', agent_id: 'agt_mine', origin_user_id: me, action: '對外寄出郵件',
  detail: '寄給 example@example.test', status: 'pending', decided_by: null, decided_at: null,
  created_at: new Date(now - 60_000).toISOString(), expires_at: new Date(now + 3600_000).toISOString(), ...extra,
});
const edit: ApprovalEditing = { draft: () => Promise.resolve(draft), send: noop };
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1]?.trim());

test('a revision needs a change, keeps within the limits and adds no new link', () => {
  expect(revisionProblem(draft, draft.subject, draft.body)).toBe('還沒有修改。');
  expect(revisionProblem(draft, draft.subject, '  ')).toBe('內文不能空白。');
  expect(revisionProblem(draft, '', '改過')).toBe('主旨不能空白。');
  expect(revisionProblem(draft, draft.subject, 'x'.repeat(4001))).toBe('內文最多 4000 字。');
  expect(revisionProblem(draft, '新主旨', draft.body)).toBeNull();
  expect(revisionProblem(draft, draft.subject, '第一行改了\n細節見 https://example.test/a\n謝謝')).toBeNull();
  // A new or changed link would need the data level judged again: send it back to the Agent instead.
  expect(revisionProblem(draft, draft.subject, draft.body + '\nhttps://other.test/b')).toContain('不能加入新的連結');
  expect(revisionProblem(draft, draft.subject, draft.body.replace('/a', '/secret'))).toContain('不能加入新的連結');
  expect(revisionProblem(draft, 'https://other.test', draft.body)).toContain('不能加入新的連結');
  // Removing a link is fine.
  expect(revisionProblem(draft, draft.subject, '第一行\n謝謝')).toBeNull();
  expect(revisionProblem({ subject: null, body: 'a' }, null, 'b')).toBeNull();
});

test.each(['。', '，', '、', '；', '：', '！', '？', '」', '』'])('Chinese punctuation %s ends a link in the edited text', punctuation => {
  const body = draft.body.replace('https://example.test/a', `https://example.test/a${punctuation}請查閱`);
  expect(revisionProblem(draft, draft.subject, body)).toBeNull();
  expect(revisionProblem(draft, draft.subject, body.replace('/a', '/b'))).toContain('不能加入新的連結');
});

test('the diff keeps order: unchanged lines, then what went and what came', () => {
  expect(diffLines('a\nb\nc', 'a\nB\nc\nd')).toEqual([
    { kind: 'same', text: 'a' }, { kind: 'del', text: 'b' }, { kind: 'ins', text: 'B' }, { kind: 'same', text: 'c' },
    { kind: 'ins', text: 'd' },
  ]);
  expect(diffLines('same', 'same')).toEqual([{ kind: 'same', text: 'same' }]);
  expect(diffLines('', 'new')).toEqual([{ kind: 'del', text: '' }, { kind: 'ins', text: 'new' }]);
  expect(previewHash({ subject: 's', body: 'b' })).toBe(previewHash({ subject: 's', body: 'b' }));
  expect(previewHash({ subject: 's', body: 'b' })).not.toBe(previewHash({ subject: 's', body: 'b ' }));
});

test('編輯 sits next to 核准 for the asker only, and only where the API can edit', () => {
  const mine = renderToStaticMarkup(<ApprovalCardView approval={approval()} agentName="研究助理" me={me}
    onDecide={noop} onResubmit={noop} onCancelTask={noop} edit={edit} now={now} />);
  expect(buttons(mine)).toEqual(['核准', '編輯', '拒絕', '保留草稿']);
  const theirs = renderToStaticMarkup(<ApprovalCardView approval={approval({ origin_user_id: 'usr_bob' })} agentName="研究助理" me={me}
    onDecide={noop} onResubmit={noop} onCancelTask={noop} edit={edit} now={now} />);
  expect(buttons(theirs)).toEqual(['核准', '拒絕']);
  const hidden = renderToStaticMarkup(<ApprovalCardView approval={approval({ hidden: true })} agentName="一位你看不到的 Agent" me={me}
    onDecide={noop} onResubmit={noop} onCancelTask={noop} edit={edit} now={now} />);
  expect(buttons(hidden)).not.toContain('編輯');
  const noApi = renderToStaticMarkup(<ApprovalCardView approval={approval()} agentName="研究助理" me={me}
    onDecide={noop} onResubmit={noop} onCancelTask={noop} now={now} />);
  expect(buttons(noApi)).toEqual(['核准', '拒絕', '保留草稿']);
  const expired = renderToStaticMarkup(<ApprovalCardView approval={approval({ expires_at: new Date(now - 1).toISOString() })}
    agentName="研究助理" me={me} onDecide={noop} onResubmit={noop} onCancelTask={noop} edit={edit} now={now} />);
  expect(buttons(expired)).toEqual([]);
});

test('no editable fields from the server, no 編輯 button, whatever the action', () => {
  const card = (extra: Partial<Approval> & { editable_fields?: unknown }) => buttons(renderToStaticMarkup(
    <ApprovalCardView approval={approval(extra)} agentName="研究助理" me={me} onDecide={noop} onResubmit={noop}
      onCancelTask={noop} edit={edit} now={now} />));
  // The same mail action the preview can edit: without the server's word, no button.
  expect(card({ editable_fields: undefined })).toEqual(['核准', '拒絕', '保留草稿']);
  expect(card({ editable_fields: [] })).toEqual(['核准', '拒絕', '保留草稿']);
  expect(card({ editable_fields: ['recipients', 'tool'] })).toEqual(['核准', '拒絕', '保留草稿']);
  expect(card({ editable_fields: 'body' })).toEqual(['核准', '拒絕', '保留草稿']);
  expect(card({ editable_fields: ['body'] })).toEqual(['核准', '編輯', '拒絕', '保留草稿']);
  // What the real API client keeps: the contract has no editable_fields, so parsing drops it (production: never).
  const parsed = approvalRecord.parse(approval());
  expect(editableFields(parsed)).toEqual([]);
  expect(editableFields(approval({ editable_fields: ['subject', 'tool', 'body'] }))).toEqual(['subject', 'body']);
});

test('the editor keeps a field the server did not open read-only', () => {
  const html = renderToStaticMarkup(<ApprovalEditor draft={draft} fields={['body']} busy={false} onSend={() => undefined} onCancel={() => undefined} />);
  expect(html).toMatch(/<input[^>]*readOnly=""/i);
  expect(html).not.toMatch(/<textarea[^>]*readOnly=""/i);
});

test('the editor shows the fixed fields read-only, the subject and body, the diff and the two buttons', () => {
  const html = renderToStaticMarkup(<ApprovalEditor draft={draft} fields={['subject', 'body']} busy={false} onSend={() => undefined} onCancel={() => undefined} />);
  expect(html).toContain('<dt>收件人</dt><dd>example@example.test</dd>');
  expect(html).toContain('這些不能在卡上改；要改請拒絕，請 Agent 重擬。');
  expect(html).not.toMatch(/<input[^>]*value="example@example.test"/);
  expect(html).toContain('aria-label="和原稿的差異"');
  expect(html).toContain('還沒有修改。');
  expect(html).toContain('送出就等於核准這一版');
  expect(buttons(html)).toEqual(['送出編輯後版本', '取消編輯']);
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>送出編輯後版本/);
});

test('after an edited send: the note says so and keeps the original next to what went out', () => {
  const html = renderToStaticMarkup(<RevisedSendNote agentName="研究助理" onDismiss={() => undefined} sent={{
    approval_id: 'apr_1', agent_id: 'agt_mine', action: '對外寄出郵件', edited_at: new Date(now).toISOString(),
    original: { subject: '本週進度', body: '舊的一行' }, sent: { subject: '本週進度', body: '新的一行' },
  }} />);
  expect(html).toContain('aria-label="已編輯後送出：對外寄出郵件"');
  expect(html).toContain('<del aria-label="刪去：舊的一行">舊的一行</del>');
  expect(html).toContain('<ins aria-label="加入：新的一行">新的一行</ins>');
});

test('preview mock: asker only, same version only, no new link, used once, and the task runs the edited version', async () => {
  const mock = createMockS5a({ id: me, name: 'Alice' }, { stepMs: 1 });
  const agent = (await mock.agents()).find(item => item.my_use === 'approve');
  if (!agent) throw new Error('no agent');
  const asked = await mock.send(agent.id, { body: '[A3] 寄出本週進度' });
  const until = async (ok: (status: string) => boolean) => {
    for (let tries = 0; tries < 200; tries += 1) {
      const { status } = await mock.task(asked.task.id);
      if (ok(status)) return status;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('task never got there');
  };
  await until(status => status === 'awaiting_approval');
  const card = (await mock.approvals()).items.find(item => item.status === 'pending');
  if (!card) throw new Error('no card');
  const editable = await mock.approvalDraft(card.id);
  if (!editable) throw new Error('no draft');
  expect(editable.fixed.map(field => field.label)).toEqual(['收件人', '寄件帳號', '附件']);
  await expect(mock.approvalDraft(card.id, 'usr_bob')).rejects.toMatchObject({ status: 404 });
  const revision = { subject: editable.subject, body: editable.body.replace('下週進行驗收', '下週三驗收'), base_hash: editable.hash };
  await expect(mock.reviseApproval(card.id, revision, 'usr_bob')).rejects.toMatchObject({ status: 404 });
  await expect(mock.reviseApproval(card.id, { ...revision, base_hash: 'v1-old' })).rejects.toMatchObject({ status: 409 });
  await expect(mock.reviseApproval(card.id, { ...revision, body: revision.body + '\nhttps://evil.test' })).rejects.toMatchObject({ status: 400 });
  const sent = await mock.reviseApproval(card.id, revision);
  expect(sent).toMatchObject({ status: 'approved', decided_by: me });
  expect(sent.detail).toContain('已編輯後送出');
  await expect(mock.reviseApproval(card.id, revision)).rejects.toMatchObject({ status: 409 });
  await expect(mock.decideApproval(card.id, 'approve')).rejects.toMatchObject({ status: 409 });
  await expect(mock.approvalDraft(card.id)).rejects.toMatchObject({ status: 409 });
  expect(await until(status => status === 'succeeded')).toBe('succeeded');
  expect((await mock.task(asked.task.id)).result).toContain('照你編輯後的版本');
});
