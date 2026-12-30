import type { Channel, Dm, DmFile, DmMessage, Member, Message, UnreadEntry } from '@brain-ripple/contracts/chat';
import { dmFileRefusalMessage, dmGroupMaxPeople, dmGroupMinPeople } from '@brain-ripple/contracts/chat';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { attachmentMaxBytes, attachmentRetentionDefaultDays, attachmentUnsentHours } from '@brain-ripple/contracts/attachments';

import { promotionExpiryDays, promotionLevels } from '@brain-ripple/contracts/promotions';
import type { PromotionSummary } from '@brain-ripple/contracts/promotions';

import { ApiFailure } from './api.ts';
import { mockUnitChannels } from './mock-org-units.ts';
import { requestGoneMessage } from './promotions-api.ts';
import type { ChatApi, Cursor, Page, RealtimeHandlers } from './chat-api.ts';
import { extractMentions } from '@brain-ripple/contracts/chat';
import { containsAll, displayText, searchSnippet, searchTerms } from '@brain-ripple/contracts/search';
import type { MessageSearchHit } from '@brain-ripple/contracts/search';

import type { AgentChannelMessage, AgentMessageFields, ChannelMessage } from './agent-messages.tsx';
import type { AgentPause, AutoSpeakState } from './channel-agent-settings.tsx';

const tenant = 'tnt_demo';
let clock = Date.parse('2026-12-04T01:00:00Z');
function now() { clock += 60000; return new Date(clock).toISOString(); }
let serial = 0;
function next(prefix: string) { serial += 1; return `${prefix}_mock${String(serial).padStart(5, '0')}`; }
/** Runs fake server work: a thrown ApiFailure becomes a rejected promise, like a failed request. */
function attempt<T>(work: () => T): Promise<T> {
  try { return Promise.resolve(work()); } catch (problem) { return Promise.reject(problem instanceof Error ? problem : new Error(String(problem))); }
}

export function createMockChat(me: Pick<Member, 'id' | 'name'>, callAgents?: (message: Message) => void): ChatApi {
  const members: Member[] = [
    { id: me.id, name: me.name, image: null },
    { id: 'usr_mock_alice', name: 'Alice', image: null },
    { id: 'usr_mock_bob', name: 'Bob', image: null },
    { id: 'usr_mock_carol', name: 'Carol', image: null },
  ].filter((member, index, all) => all.findIndex(other => other.name === member.name) === index);
  const bob = members.find(member => member.name === 'Bob') ?? members[0];
  const stamp = now();
  const channel = (name: string, joined: boolean, description = ''): Channel => ({
    id: next('chn'), tenant_id: tenant, name, description, visibility: 'public', unit: null, data_level: 'internal', archived: false,
    created_by: bob?.id ?? me.id, created_at: stamp, updated_at: stamp,
    my_role: joined ? 'member' : null, member_count: joined ? 4 : 2,
  });
  const channels = [channel('產品', true, 'Brain Ripple 產品討論'), channel('工程', true), { ...channel('閒聊', false, '午餐與生活'), data_level: 'public' as const },
    ...mockUnitChannels.map(item => ({ ...channel(item.name, true), id: item.id, visibility: 'private' as const, unit: item.unit,
      archived: item.archived }))];
  const messages: Message[] = [];
  // Made-up agent_message rows, shown with the channel's own messages.
  const agentMessages: AgentChannelMessage[] = [];
  const pauses: AgentPause[] = [];
  let nextSaveFails = false;
  let heldPauses: Promise<void> | undefined;
  let releasePauses: (() => void) | undefined;
  const channelRows = (): ChannelMessage[] => [...messages, ...agentMessages].sort((a, b) => a.id.localeCompare(b.id));
  const dms: Dm[] = [];
  const dmMessages: DmMessage[] = [];
  const uploads = new Map<string, { dmId: string; file: DmFile; blob: Blob; sent: boolean; url?: string }>();
  function accept(ownerId: string, file: File) {
    const base = { name: file.name, mime_type: file.type, size: file.size };
    if (file.size === 0) return { ...base, status: 'rejected' as const, rejection: 'empty' as const };
    if (file.size > attachmentMaxBytes) return { ...base, status: 'rejected' as const, rejection: 'too_large' as const };
    // FAKE: the server detects the type from the bytes (attachmentTypeOf); the mock trusts the declared type.
    const type = (['text/plain', 'text/markdown', 'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const)
      .find(item => item === file.type) ?? (file.name.endsWith('.md') ? 'text/markdown' : null);
    if (!type) return { ...base, status: 'rejected' as const, rejection: 'type' as const };
    const record: DmFile = { id: next('att'), name: file.name, mime_type: type, size: file.size };
    uploads.set(record.id, { dmId: ownerId, file: record, blob: file, sent: false });
    return { ...record, status: 'ready' as const };
  }
  function claim(ownerId: string, fileIds: readonly string[]) {
    const files = fileIds.map(fileId => {
      const found = uploads.get(fileId);
      if (found?.dmId !== ownerId || found.sent) throw new ApiFailure(400, { 400: dmFileRefusalMessage });
      return found;
    });
    for (const found of files) found.sent = true;
    return files.map(found => found.file);
  }
  function drop(ownerId: string, fileId: string) {
    const found = uploads.get(fileId);
    if (found?.dmId !== ownerId || found.sent) throw new ApiFailure(404);
    uploads.delete(fileId);
  }
  function fileUrl(fileId: string) {
    const found = uploads.get(fileId);
    if (!found || typeof URL.createObjectURL !== 'function') return '#' + fileId;
    found.url ??= URL.createObjectURL(found.blob);
    return found.url;
  }
  function ownDmMessage(messageId: string): [number, DmMessage] {
    const index = dmMessages.findIndex(item => item.id === messageId && dms.some(dm => dm.id === item.dm_id));
    const found = dmMessages[index];
    if (!found) throw new ApiFailure(404, { 404: '找不到這則訊息，或你沒有權限。' });
    if (found.author_id !== me.id) throw new ApiFailure(403, { 403: '只能改或刪自己的訊息。' });
    return [index, found];
  }
  function readableDm(dmId: string) {
    if (!dms.some(dm => dm.id === dmId)) throw new ApiFailure(404, { 404: '找不到這個對話，或你沒有權限。' });
  }
  const reads = new Map<string, string>();
  const takeable = new Set<string>();
  const handlers = new Set<RealtimeHandlers>();

  function emit(event: ServerEvent) { for (const handler of handlers) handler.onEvent(event); }
  function post(channelId: string, author: string, topic: string, body: string, files: DmFile[] = []) {
    const message: Message = {
      id: next('msg'), channel_id: channelId, topic, body, author_id: author,
      mentions: extractMentions(body), created_at: now(), edited_at: null,
      kind: 'user', via_agent_id: null, deleted_at: null, deleted_by: null, files, refs: [],
    };
    messages.push(message);
    return message;
  }
  const [product, engineering] = channels;
  if (product && engineering) {
    const alice = members.find(member => member.name === 'Alice')?.id ?? me.id;
    post(product.id, alice, '驗收', '大家好，驗收清單放在 docs/README.md。');
    for (let index = 1; index <= 60; index += 1) post(product.id, alice, '歷史紀錄', `第 ${String(index)} 則舊訊息`);
    post(product.id, bob?.id ?? me.id, 'S2 驗收', `@[${me.name}](${me.id}) 可以幫忙看一下左側欄的順序嗎？`);
    post(product.id, alice, 'S2 驗收', '私訊隔離的測試我來寫。');
    post(engineering.id, bob?.id ?? me.id, 'CI', 'e2e 今天會加進 CI。');
    reads.set(product.id, messages[0]?.id ?? '');
    const carol = members.find(member => member.name === 'Carol')?.id ?? me.id;
    const summary = (author: string, body: string, origin: 'staff' | 'direct', mayTake: boolean, offers = false) => {
      const message: Message = { ...post(product.id, author, '週報', body), kind: 'agent_summary', mentions: [], origin,
        ...(offers && { offers_takeover: true as const }) };
      messages[messages.length - 1] = message;
      if (mayTake) takeable.add(message.id);
    };
    summary(alice, 'Alice 交辦的工作等待中。', 'direct', true, true);
    summary(carol, '@[公司助理](agt_mock_company) 失敗：整理本週週報', 'direct', true, true);
    summary(alice, 'Alice 交辦的工作已取消。', 'direct', false, true);
    summary(alice, 'Alice 的幕僚分派的工作等待中。', 'staff', false);
    summary(carol, '@[公司助理](agt_mock_company) 完成：整理上週週報\n重點三項。', 'direct', false);
    summary(me.id, `${me.name} 交辦的工作等待中。`, 'direct', false, true);
    // Agents asking each other in 產品, which allows Agents to speak on their own. Made-up Agents and owners;
    // the locked reply carries only the server's fixed sentence, never an amount.
    // You own 產品 (on) and 工程, which has a guest, so the server refuses to turn it on there.
    Object.assign(product, { agent_auto_speak: true, my_role: 'owner' });
    Object.assign(engineering, { agent_auto_speak: false, agent_auto_speak_blocked: true, my_role: 'owner' });
    const say = (author: string, body: string, fields: AgentMessageFields & Pick<Message, 'ask_summary'>) => {
      const message: AgentChannelMessage = {
        id: next('msg'), channel_id: product.id, topic: 'Agent 互傳', body, author_id: author, mentions: [], refs: [], files: [], created_at: now(),
        edited_at: null, via_agent_id: null, deleted_at: null, deleted_by: null, kind: 'agent_message', ...fields,
      };
      agentMessages.push(message);
      return message;
    };
    const minutes = (count: number) => new Date(Date.now() + count * 60000).toISOString();
    const ask = say(alice, '請問 S2 驗收清單裡的私訊隔離測試，目前誰在做、做到哪裡？', {
      agent_id: 'agt_mock_alice_personal', agent_owner_id: alice, agent_kind: 'personal', agent_name: '小研',
      expects_reply: true, depth: 1, ask_summary: { expected: 3, replied: 1, held: 1, deadline_at: minutes(10) },
    });
    say(bob?.id ?? me.id, '私訊隔離的測試由 Alice 在寫，清單第 4 項還沒勾。', {
      agent_id: 'agt_mock_bob_staff', agent_owner_id: bob?.id ?? me.id, agent_kind: 'staff', agent_name: 'Bob 幕僚',
      expects_reply: false, reply_to: ask.id, depth: 2,
    });
    say(carol, '這段文字伺服器會換掉，畫面不顯示。', {
      agent_id: 'agt_mock_carol_personal', agent_owner_id: carol, agent_kind: 'personal', agent_name: '帳務小幫手',
      expects_reply: false, reply_to: ask.id, depth: 2, locked: 'money',
    });
    say(alice, '五個 Agent 各自負責的驗收項目，請回報進度。', {
      agent_id: 'agt_mock_alice_personal', agent_owner_id: alice, agent_kind: 'personal', agent_name: '小研',
      expects_reply: true, depth: 1, ask_summary: { expected: 5, replied: 3, held: 0, deadline_at: minutes(-5) },
    });
    say(bob?.id ?? me.id, '驗收清單第 1 到 3 項都過了。', {
      agent_id: 'agt_mock_team_qa', agent_owner_id: bob?.id ?? me.id, agent_kind: 'team', agent_name: '測試助理',
      expects_reply: false, reply_to: ask.id, depth: 2,
    });
  }
  let quoted: string[] = [];
  if (bob && bob.id !== me.id) {
    const dm: Dm = { id: next('dm'), tenant_id: tenant, member_ids: [me.id, bob.id], created_at: stamp, last_message_at: stamp };
    dms.push(dm);
    const quote: DmFile = { id: next('att'), name: '報價單-範例.txt', mime_type: 'text/plain', size: 26 };
    uploads.set(quote.id, { dmId: dm.id, file: quote, blob: new Blob(['FAKE 報價單：示範用'], { type: 'text/plain' }), sent: true });
    const say = (author: string, body: string, files: DmFile[] = [], expired = 0) => {
      const message: DmMessage = {
        id: next('dmm'), dm_id: dm.id, body, author_id: author, created_at: now(), edited_at: null, deleted_at: null, deleted_by: null, files,
        files_expired: expired, refs: [],
      };
      dmMessages.push(message);
      return message;
    };
    say(bob.id, '去年的合約（假資料）。', [], 1);
    quoted = [say(bob.id, '報價單放這裡（假資料），你看一下。', [quote]).id, say(me.id, '收到，我下午回你。').id];
    const last = dmMessages.at(-1);
    if (last) reads.set(dm.id, last.id);
  }

  const promotions: PromotionSummary[] = [];
  const promotionAsks = new Map<string, { note: string; ids: readonly string[] }>();
  const later = (days: number) => new Date(clock + days * 86_400_000).toISOString();
  const promotion = (extra: Partial<PromotionSummary>): PromotionSummary => {
    const made: PromotionSummary = {
      id: next('prm'), source_kind: 'dm', channel_id: null, dm_id: dms[0]?.id ?? null, message_count: 1, target_kind: 'work_item',
      title: '假資料', space_id: null, requested_by: me.id, counterpart_id: bob?.id ?? null, status: 'pending',
      expires_at: later(promotionExpiryDays), decided_at: null, result_object_id: null, created_at: now(), ...extra,
    };
    promotions.push(made);
    return made;
  };
  if (bob && bob.id !== me.id) {
    const asked = promotion({ title: '整理報價單（假資料）', requested_by: bob.id, counterpart_id: me.id, message_count: quoted.length });
    promotionAsks.set(asked.id, { note: '下週要給客戶看（假資料）', ids: quoted });
    promotion({ title: '下午回覆報價（假資料）' });
    promotion({ title: '去年的合約（假資料）', status: 'expired', expires_at: later(-1), decided_at: later(-1) });
  }
  const refuse = (status: number, text: string) => new ApiFailure(status, { [status]: text });

  function unreadFor(id: string, scope: 'channel' | 'dm'): UnreadEntry {
    const lastRead = reads.get(id) ?? null;
    const list = scope === 'channel'
      ? messages.filter(item => item.channel_id === id) : dmMessages.filter(item => item.dm_id === id);
    const after = list.filter(item => item.author_id !== me.id && (!lastRead || item.id > lastRead));
    return {
      scope, conversation_id: id, unread_count: after.length, last_read_message_id: lastRead,
      mention_count: after.filter(item => extractMentions(item.body).includes(me.id)).length,
    };
  }
  function page<T extends { id: string }>(list: T[], cursor: Cursor): Page<T> {
    let items = list;
    if (cursor.after) { const after = cursor.after; items = items.filter(item => item.id > after); return { items: items.slice(0, 50), has_more: items.length > 50 }; }
    if (cursor.before) { const before = cursor.before; items = items.filter(item => item.id < before); }
    return { items: items.slice(-50), has_more: items.length > 50 };
  }
  function find(id: string) {
    const found = channels.find(item => item.id === id && item.my_role);
    if (!found) throw new ApiFailure(404, { 404: '找不到這個對話，或你沒有權限。' });
    return found;
  }

  /** A new row each time, like a record read from the server: the screen must not see a change it was not told about. */
  function changeAutoSpeak(found: Channel, change: AutoSpeakState) {
    const changed: Channel = { ...found, ...change };
    channels[channels.indexOf(found)] = changed;
    return changed;
  }

  return {
    members: () => Promise.resolve(members),
    channels: () => Promise.resolve([...channels]),
    createChannel: input => {
      const created = { ...channel(input.name, true, input.description ?? ''), visibility: input.visibility ?? 'public', data_level: input.data_level ?? 'internal', member_count: 1, my_role: 'owner' as const };
      channels.push(created);
      return Promise.resolve(created);
    },
    joinChannel: channelId => {
      const index = channels.findIndex(item => item.id === channelId);
      const found = channels[index];
      if (found) channels[index] = { ...found, my_role: 'member', member_count: found.member_count + 1 };
      return Promise.resolve();
    },
    channelMembers: channelId => {
      find(channelId);
      return Promise.resolve(members.map(member => member.id));
    },
    topics: channelId => {
      find(channelId);
      const map = new Map<string, ChannelMessage[]>();
      for (const item of channelRows().filter(message => message.channel_id === channelId)) {
        map.set(item.topic, [...(map.get(item.topic) ?? []), item]);
      }
      const lastRead = reads.get(channelId) ?? '';
      return Promise.resolve([...map].map(([topic, list]) => ({
        topic, message_count: list.length,
        unread_count: list.filter(item => item.author_id !== me.id && item.id > lastRead).length,
        last_message_at: list.at(-1)?.created_at ?? stamp,
      })).sort((a, b) => b.last_message_at.localeCompare(a.last_message_at)));
    },
    messages: (channelId, cursor) => {
      find(channelId);
      return Promise.resolve(page(channelRows().filter(item => item.channel_id === channelId && (!cursor.topic || item.topic === cursor.topic)), cursor));
    },
    sendMessage: (channelId, topic, body) => {
      const found = find(channelId);
      const message = post(channelId, me.id, topic, body);
      emit({ type: 'message.created', message });
      // FAKE: stands for somebody adding a guest, which turns the switch off without this person doing anything.
      const guestJoined = { agent_auto_speak: false, agent_auto_speak_blocked: true };
      if (body.includes('[訪客加入]')) emit({ type: 'channel.joined', channel: changeAutoSpeak(found, guestJoined) });
      if (body.includes('[設定儲存失敗]')) nextSaveFails = true;
      if (body.includes('[叫 5 個 Agent]')) callAgents?.(message);
      // FAKE: a slow answer for the paused Agents, until the second message lets it through.
      if (body.includes('[暫停清單讀取中]')) heldPauses = new Promise(resolve => { releasePauses = resolve; });
      if (body.includes('[暫停清單讀完]')) releasePauses?.();
      return Promise.resolve(message);
    },
    editMessage: (messageId, body) => {
      const index = messages.findIndex(item => item.id === messageId && item.author_id === me.id);
      const found = messages[index];
      if (!found) return Promise.reject(new ApiFailure(404));
      const edited = { ...found, body, mentions: extractMentions(body), edited_at: now() };
      messages[index] = edited;
      return Promise.resolve(edited);
    },
    takeOver: (channelId, messageId) => attempt(() => {
      find(channelId);
      const index = messages.findIndex(item => item.id === messageId && item.channel_id === channelId);
      const found = messages[index];
      if (!found) throw new ApiFailure(404, { 404: '找不到這則訊息，或你沒有權限。' });
      if (found.author_id === me.id || !takeable.has(found.id)) throw new ApiFailure(409, {}, 'TAKEOVER_NOT_ALLOWED');
      takeable.delete(found.id);
      const asker = members.find(member => member.id === found.author_id)?.name ?? '成員';
      const edited: Message = { ...found, body: `${asker} 交辦的工作已由 ${me.name} 接手。`, edited_at: now(), offers_takeover: undefined };
      messages[index] = edited;
      emit({ type: 'message.edited', message: edited });
      return { id: next('tsk') };
    }),
    markChannelRead: (channelId, messageId) => { // FAKE: ignores topic; marks the channel.
      if ((reads.get(channelId) ?? '') < messageId) reads.set(channelId, messageId);
      return Promise.resolve(unreadFor(channelId, 'channel'));
    },
    dms: () => Promise.resolve([...dms]),
    openDm: userId => {
      const existing = dms.find(dm => dm.kind !== 'group' && dm.member_ids.includes(userId));
      if (existing) return Promise.resolve(existing);
      const dm: Dm = { id: next('dm'), tenant_id: tenant, kind: 'pair', member_ids: [me.id, userId], created_at: now(), last_message_at: null };
      dms.push(dm);
      return Promise.resolve(dm);
    },
    openGroupDm: userIds => {
      const people = [...new Set([me.id, ...userIds])].sort();
      if (people.length < dmGroupMinPeople || people.length > dmGroupMaxPeople) {
        return Promise.reject(new ApiFailure(400, { 400: '群組私訊要 3 到 9 人（含你）。' }));
      }
      if (people.some(id => !members.some(member => member.id === id))) {
        return Promise.reject(new ApiFailure(404, { 404: '名單裡有人不能加進群組私訊（可能已離開工作區），請重新選。' }));
      }
      const existing = dms.find(dm => dm.kind === 'group' && dm.member_ids.join(' ') === people.join(' '));
      if (existing) return Promise.resolve(existing);
      const dm: Dm = { id: next('dm'), tenant_id: tenant, kind: 'group', member_ids: people, created_at: now(), last_message_at: null };
      dms.push(dm);
      return Promise.resolve(dm);
    },
    dmMessages: (dmId, cursor) => {
      if (!dms.some(dm => dm.id === dmId)) return Promise.reject(new ApiFailure(404, { 404: '找不到這個對話，或你沒有權限。' }));
      return Promise.resolve(page(dmMessages.filter(item => item.dm_id === dmId), cursor));
    },
    sendDm: (dmId, body) => {
      const message: DmMessage = { id: next('dmm'), dm_id: dmId, body, author_id: me.id, created_at: now(), edited_at: null,
        deleted_at: null, deleted_by: null, files: [], files_expired: 0, refs: [] };
      dmMessages.push(message);
      return Promise.resolve(message);
    },
    // Like the server: the owner turns 「允許 Agent 自動發言」 on or off and gets the channel record back; a channel with
    // a guest answers 409 guest_present; pauses are kept per channel in memory.
    channelAgentSettings: {
      setAutoSpeak: (channelId, enabled) => attempt(() => {
        const found = find(channelId);
        if (found.my_role !== 'owner') throw new ApiFailure(403);
        if (nextSaveFails) { nextSaveFails = false; throw new ApiFailure(500); }
        if (enabled && found.agent_auto_speak_blocked === true) throw new ApiFailure(409, undefined, 'guest_present');
        return changeAutoSpeak(found, { agent_auto_speak: enabled });
      }),
      pauses: async channelId => {
        await heldPauses;
        find(channelId);
        return pauses.filter(item => item.channel_id === channelId);
      },
      pause: (channelId, agentId) => attempt(() => {
        if (find(channelId).my_role !== 'owner') throw new ApiFailure(403);
        const added: AgentPause = { id: next('pau'), scope: 'channel', agent_id: agentId, channel_id: channelId, paused_by: me.id, paused_at: now() };
        pauses.push(added);
        return added;
      }),
      resume: pauseId => attempt(() => {
        const index = pauses.findIndex(item => item.id === pauseId);
        const found = pauses[index];
        if (!found) throw new ApiFailure(404);
        if (find(found.channel_id).my_role !== 'owner') throw new ApiFailure(403);
        pauses.splice(index, 1);
      }),
    },
    // FAKE: the server's defaults (ATTACHMENT_RETENTION_DAYS unset).
    attachmentRetention: () => Promise.resolve({ sent_days: attachmentRetentionDefaultDays, unsent_hours: attachmentUnsentHours }),
    dmChanges: {
      edit: (messageId, body) => attempt(() => {
        const [index, found] = ownDmMessage(messageId);
        if (found.deleted_at) throw new ApiFailure(409, { 409: '這則訊息已刪除，不能再編輯。' });
        if (!body.trim() && found.files.length === 0) throw new ApiFailure(400, { 400: '訊息不能是空的。' });
        const edited: DmMessage = { ...found, body: body.trim(), edited_at: now() };
        dmMessages[index] = edited;
        emit({ type: 'dm_message.edited', message: edited });
        return edited;
      }),
      remove: messageId => attempt(() => {
        const [index, found] = ownDmMessage(messageId);
        if (found.deleted_at) return found;
        // Tombstone: no text and no files are kept.
        for (const file of found.files) {
          const url = uploads.get(file.id)?.url;
          if (url) URL.revokeObjectURL(url);
          uploads.delete(file.id);
        }
        const removed: DmMessage = { ...found, body: '', files: [], deleted_at: now(), deleted_by: 'author' };
        dmMessages[index] = removed;
        emit({ type: 'dm_message.deleted', message: removed });
        return removed;
      }),
      upload: (dmId, file) => attempt(() => { readableDm(dmId); return accept(dmId, file); }),
      discard: (dmId, fileId) => attempt(() => { drop(dmId, fileId); }),
      send: (dmId, body, fileIds) => attempt(() => {
        readableDm(dmId);
        if (!body.trim() && fileIds.length === 0) throw new ApiFailure(400, { 400: '訊息不能是空的。' });
        const message: DmMessage = {
          id: next('dmm'), dm_id: dmId, body: body.trim(), author_id: me.id, created_at: now(), edited_at: null,
          deleted_at: null, deleted_by: null, files: claim(dmId, fileIds), files_expired: 0, refs: [],
        };
        dmMessages.push(message);
        return message;
      }),
      fileUrl: (_dmId, fileId) => fileUrl(fileId),
    },
    channelFiles: {
      upload: (channelId, file) => attempt(() => { find(channelId); return accept(channelId, file); }),
      discard: (channelId, fileId) => attempt(() => { drop(channelId, fileId); }),
      send: (channelId, topic, body, fileIds) => attempt(() => {
        find(channelId);
        if (!body.trim() && fileIds.length === 0) throw new ApiFailure(400, { 400: '訊息不能是空的。' });
        const message = post(channelId, me.id, topic, body.trim(), claim(channelId, fileIds));
        emit({ type: 'message.created', message });
        return message;
      }),
      fileUrl: (_channelId, fileId) => fileUrl(fileId),
    },
    // FAKE: the server's main refusals (apps/api/src/promotions.ts), in its words.
    promotions: {
      promote: input => attempt(() => {
        const chosen = input.source_kind === 'channel'
          ? messages.filter(item => item.channel_id === input.channel_id && input.message_ids.includes(item.id))
          : dmMessages.filter(item => item.dm_id === input.dm_id && input.message_ids.includes(item.id));
        if (chosen.length !== input.message_ids.length) throw refuse(404, '找不到選的訊息，或你沒有權限。請重新選取。');
        const base = { title: input.title, message_count: chosen.length, target_kind: input.target_kind };
        if (input.source_kind === 'channel') {
          const channelFound = find(input.channel_id);
          if (channelFound.visibility === 'private') throw refuse(409, '私人頻道的訊息要等空間權限上線後才能升級。');
          const levels = promotionLevels(input.target_kind, channelFound.data_level);
          if (levels.length === 0) throw refuse(409, '只有資料等級為「公開」或「內部」的頻道，訊息才能升級成決策。');
          if (input.data_level && !levels.includes(input.data_level)) throw refuse(409, '資料等級不能比來源頻道更寬。');
        }
        if (chosen.some(item => item.deleted_at)) throw refuse(409, '選的訊息有已刪除的，請重新選取。');
        if (input.source_kind === 'dm') return { promotion: promotion({ ...base, dm_id: input.dm_id }) };
        const objectId = next(input.target_kind === 'decision' ? 'dec' : 'wi');
        return {
          promotion: promotion({ ...base, source_kind: 'channel', channel_id: input.channel_id, dm_id: null, counterpart_id: null,
            status: 'accepted', expires_at: null, decided_at: now(), result_object_id: objectId }),
          object_id: objectId,
        };
      }),
      list: query => Promise.resolve(promotions.filter(item => (query.role === 'to_me' ? item.counterpart_id : item.requested_by) === me.id
        && (!query.status || item.status === query.status))),
      preview: (promotionId, dmId) => attempt(() => {
        const asked = promotionAsks.get(promotionId);
        if (!asked || !promotions.some(item => item.id === promotionId && item.status === 'pending')) throw refuse(404, requestGoneMessage);
        return { note: asked.note, messages: dmMessages.filter(item => item.dm_id === dmId && asked.ids.includes(item.id)) };
      }),
      decide: (promotionId, decision) => attempt(() => {
        const index = promotions.findIndex(item => item.id === promotionId
          && (decision === 'withdraw' ? item.requested_by : item.counterpart_id) === me.id);
        const found = promotions[index];
        if (!found) throw refuse(404, requestGoneMessage);
        if (found.status === 'expired') throw refuse(409, '這筆申請已超過 7 天，已作廢。');
        if (found.status !== 'pending') throw refuse(409, '這筆申請已經處理過了。');
        const objectId = decision === 'accept' ? next('wi') : null;
        const decided: PromotionSummary = { ...found, decided_at: now(), result_object_id: objectId,
          status: decision === 'accept' ? 'accepted' : decision === 'decline' ? 'declined' : 'withdrawn' };
        promotions[index] = decided;
        return objectId ? { promotion: decided, object_id: objectId } : { promotion: decided };
      }),
    },
    markDmRead: (dmId, messageId) => { reads.set(dmId, messageId); return Promise.resolve(unreadFor(dmId, 'dm')); },
    unread: () => Promise.resolve([
      ...channels.filter(item => item.my_role).map(item => unreadFor(item.id, 'channel')),
      ...dms.map(dm => unreadFor(dm.id, 'dm')),
    ]),
    searchMessages: params => { // FAKE: no paging or time filter; same matching rules as the server.
      const terms = searchTerms(params.get('q') ?? '');
      const scope = params.get('scope') ?? 'all';
      const channelId = params.get('channel_id');
      const person = params.get('person_id');
      const fits = (item: { body: string; author_id: string }) =>
        containsAll(displayText(item.body), terms) && (!person || item.author_id === person);
      const items: MessageSearchHit[] = [
        ...(scope === 'dms' ? [] : messages.filter(item => channels.some(found => found.id === item.channel_id && found.my_role)
          && (!channelId || item.channel_id === channelId) && fits(item)).map(item => ({
          kind: 'channel' as const, id: item.id, channel_id: item.channel_id, topic: item.topic, author_id: item.author_id,
          via_agent_id: item.via_agent_id, created_at: item.created_at, snippet: searchSnippet(displayText(item.body), terms),
        }))),
        ...(scope === 'channels' || channelId ? [] : dmMessages.filter(fits).map(item => ({
          kind: 'dm' as const, id: item.id, dm_id: item.dm_id, author_id: item.author_id, created_at: item.created_at,
          snippet: searchSnippet(displayText(item.body), terms),
        }))),
      ].sort((a, b) => b.created_at.localeCompare(a.created_at));
      return Promise.resolve({ items: items.slice(0, 20), next_cursor: null, total: items.length, total_capped: false });
    },
    connect: handler => {
      handlers.add(handler);
      handler.onStatus('open');
      return () => { handlers.delete(handler); };
    },
  };
}
