import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { ApiFailure } from './api.ts';
import {
  ChannelAgentSettingsView, afterFailedSave, afterSave, allAgentsPausedText, channelAgentState, confirmText, guestBlocked, guestPresentText,
  isGuestPresent, ownerOnlyText, pausedName, pausesFailedText, saveFailedText,
} from './channel-agent-settings.tsx';
import type { AgentPause, ChannelAgentSettingsViewProps } from './channel-agent-settings.tsx';
import { createMockChat } from './mock-chat.ts';

const none = () => undefined;
// Made-up AgentPauseRecord rows; the record carries no name.
const paused = (id: string, agentId: string | null): AgentPause => ({
  id, scope: 'channel', agent_id: agentId, channel_id: 'chn_fake', paused_by: 'usr_fake_owner', paused_at: '2026-12-11T08:00:00Z',
});
const candidates = [{ id: 'agt_fake_a', name: '小研' }, { id: 'agt_fake_b', name: '測試助理' }];
const view = (props: Partial<ChannelAgentSettingsViewProps>) => renderToStaticMarkup(
  <ChannelAgentSettingsView enabled={false} owner guest={false} busy={false} confirming={false} error="" pauses={[]}
    candidates={candidates} pausable={[{ id: 'agt_fake_a', name: '小研' }]} choice="agt_fake_a" onToggle={none} onConfirm={none} onCancel={none}
    onChoose={none} onPause={none} onResume={none} onRetry={none} onClose={none} {...props} />);
const switchTag = (html: string) => /<input[^>]*role="switch"[^>]*>/.exec(html)?.[0] ?? '';

test('the owner gets a switch that is off by default, and turning it on asks first', () => {
  const off = view({});
  expect(off).toContain('允許 Agent 自動發言');
  expect(off).toContain('已關');
  expect(switchTag(off)).not.toContain('checked');
  expect(switchTag(off)).not.toContain('disabled');
  expect(off).not.toContain(ownerOnlyText);
  expect(off).not.toContain(confirmText);
  const asking = view({ confirming: true });
  expect(asking).toContain(confirmText);
  expect(asking).toContain('role="alertdialog"');
  expect(asking).toContain('>開啟</button>');
  expect(switchTag(view({ enabled: true }))).toContain('checked');
});

test('anyone else sees the value read-only with no buttons', () => {
  const shown = view({ owner: false, enabled: true, pauses: [paused('pau_1', 'agt_fake_a')] });
  expect(shown).toContain(ownerOnlyText);
  expect(switchTag(shown)).toContain('disabled');
  expect(shown).toContain('已開');
  expect(shown).toContain('小研');
  expect(shown).not.toContain('恢復');
  expect(shown).not.toContain('>暫停</button>');
});

test('a channel with a guest cannot turn it on and says why; one already on can still be turned off', () => {
  const blocked = view({ guest: true });
  expect(blocked).toContain(guestPresentText);
  expect(switchTag(blocked)).toContain('disabled');
  expect(switchTag(view({ guest: true, enabled: true }))).not.toContain('disabled');
  expect(isGuestPresent(new ApiFailure(409, undefined, 'guest_present'))).toBe(true);
  expect(isGuestPresent(new ApiFailure(409))).toBe(false);
  expect(isGuestPresent(new ApiFailure(403, undefined, 'guest_present'))).toBe(false);
  expect(guestBlocked({ agent_auto_speak_blocked: true })).toBe(true);
  expect(guestBlocked({ agent_auto_speak_blocked: false })).toBe(false);
  expect(guestBlocked({})).toBe(false);
  expect(guestBlocked(undefined)).toBe(false);
});

test('only the owner of the channel counts as its owner, and the panel follows the row in the list', () => {
  expect(channelAgentState({ my_role: 'owner', agent_auto_speak: true })).toEqual({ enabled: true, owner: true, blocked: false });
  expect(channelAgentState({ my_role: 'member', agent_auto_speak: true })).toEqual({ enabled: true, owner: false, blocked: false });
  expect(channelAgentState({ my_role: null })).toEqual({ enabled: false, owner: false, blocked: false });
  expect(channelAgentState(undefined)).toEqual({ enabled: false, owner: false, blocked: false });
  // Saved on, then the list says a guest came in and it is off.
  const saved = { my_role: 'owner', ...afterSave({ id: 'chn_fake', agent_auto_speak: true }) };
  expect(channelAgentState(saved).enabled).toBe(true);
  expect(channelAgentState({ ...saved, agent_auto_speak: false, agent_auto_speak_blocked: true }))
    .toEqual({ enabled: false, owner: true, blocked: true });
  // An answer that says nothing about guests leaves what the list knows.
  expect(afterSave({ id: 'chn_fake', agent_auto_speak: false })).toEqual({ agent_auto_speak: false });
  expect(afterSave({ id: 'chn_fake', agent_auto_speak: false, agent_auto_speak_blocked: true }))
    .toEqual({ agent_auto_speak: false, agent_auto_speak_blocked: true });
});

test('a save refused because a guest came in turns the switch off, locks it and says why; another failure says try again', () => {
  const refused = afterFailedSave(new ApiFailure(409, undefined, 'guest_present'));
  expect(refused).toEqual({ change: { agent_auto_speak: false, agent_auto_speak_blocked: true }, error: '' });
  const { enabled, owner, blocked } = channelAgentState({ my_role: 'owner', agent_auto_speak: true, ...refused.change });
  const shown = view({ enabled, owner, guest: blocked, error: refused.error });
  expect(shown).toContain(guestPresentText);
  expect(shown).toContain('已關');
  expect(switchTag(shown)).toContain('disabled');
  expect(shown).not.toContain(saveFailedText);
  expect(afterFailedSave(new ApiFailure(500))).toEqual({ error: saveFailedText });
  expect(afterFailedSave(new TypeError('offline'))).toEqual({ error: saveFailedText });
});

test('pause list: empty, loading, failed with retry, and the owner pauses or resumes', () => {
  expect(view({})).toContain('目前沒有暫停的 Agent。');
  expect(view({ pauses: 'loading' })).toContain('載入中');
  const failed = view({ pauses: 'failed' });
  expect(failed).toContain(pausesFailedText);
  expect(failed).toContain('重新載入');
  const owned = view({ pauses: [paused('pau_1', 'agt_fake_b')] });
  expect(owned).toContain('測試助理');
  expect(owned).toContain('恢復');
  expect(owned).toContain('>暫停</button>');
  expect(view({ pausable: [] })).not.toContain('>暫停</button>');
  expect(view({ error: '設定沒有存好，請再試一次' })).toContain('設定沒有存好，請再試一次');
});

test('a paused row is named from the channel\'s Agents; agent_id null pauses every Agent here', () => {
  expect(pausedName(paused('pau_1', 'agt_fake_b'), candidates)).toBe('測試助理');
  expect(pausedName(paused('pau_2', 'agt_gone'), candidates)).toBe('Agent');
  expect(pausedName(paused('pau_3', null), candidates)).toBe(allAgentsPausedText);
  expect(view({ pauses: [paused('pau_3', null)] })).toContain(allAgentsPausedText);
});

test('mock follows the server rules: owner only, 409 guest_present, pauses per channel', async () => {
  const api = createMockChat({ id: 'usr_fake_me', name: '測試人 A' });
  const settings = api.channelAgentSettings;
  if (!settings) throw new Error('mock has channel settings');
  const channels = await api.channels();
  const product = channels.find(channel => channel.name === '產品');
  const engineering = channels.find(channel => channel.name === '工程');
  if (!product || !engineering) throw new Error('mock channels');
  expect(guestBlocked(engineering)).toBe(true);
  await expect(settings.setAutoSpeak(engineering.id, true)).rejects.toSatisfy(isGuestPresent);
  expect(await settings.setAutoSpeak(engineering.id, false)).toMatchObject({ id: engineering.id, agent_auto_speak: false });
  expect(await settings.setAutoSpeak(product.id, false)).toMatchObject({ id: product.id, agent_auto_speak: false });
  // The row read before the save stays as it was; a new read has the new value.
  expect(product).toMatchObject({ agent_auto_speak: true });
  expect((await api.channels()).find(channel => channel.id === product.id)).toMatchObject({ agent_auto_speak: false });
  expect(await settings.setAutoSpeak(product.id, true)).toMatchObject({ id: product.id, agent_auto_speak: true });
  const added = await settings.pause(product.id, 'agt_mock_bob_staff');
  expect(added).toMatchObject({ scope: 'channel', agent_id: 'agt_mock_bob_staff', channel_id: product.id, paused_by: 'usr_fake_me' });
  expect(await settings.pauses(product.id)).toHaveLength(1);
  expect(await settings.pauses(engineering.id)).toHaveLength(0);
  await settings.resume(added.id);
  expect(await settings.pauses(product.id)).toHaveLength(0);
  // A channel you are in without being its owner.
  const notMine = channels.find(channel => channel.name === '業務部');
  if (!notMine) throw new Error('mock has 業務部');
  expect(notMine.my_role).toBe('member');
  await expect(settings.setAutoSpeak(notMine.id, true)).rejects.toMatchObject({ status: 403 });
  await expect(settings.pause(notMine.id, 'agt_mock_bob_staff')).rejects.toMatchObject({ status: 403 });
});
