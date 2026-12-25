import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { eventsResponse } from '@brain-ripple/contracts/bridge';
import { dispatchRollup } from '@brain-ripple/contracts/dispatch';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { bridgeTokenHash } from '../src/orchestration-routes.ts';
import { TestAuthzSync } from './fga-test.ts';

// A card held at a cap waits for its asker's confirmation. Stopped before that, it never went out: its executor (a person,
// or the owner of the executing Agent) and the owner of the dispatching Agent read it neither before nor after the stop,
// in the database (migration 202) and in the routes (dispatch-routes.ts unsentCard), each on its own. A card confirmed and
// then stopped, and an automatic card that went out at once and was stopped, stay theirs to read. Fake people and fake
// words only.

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz(),
  () => undefined);
const pepper = 'test-pepper-' + randomUUID();
const tenantOf = new Map<string, string>();
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, bridgeTokenPepper: pepper });
after(async () => {
  await db.destroy();
  await admin.destroy();
});

type Name = 'boss' | 'doer' | 'lead' | 'keeper';
const names: Name[] = ['boss', 'doer', 'lead', 'keeper'];

/**
 * One company: boss asks; lead's team Agent runs boss's task and dispatches to doer, or to keeper's team Agent. Cards:
 * - unsent: held at a cap, then stopped by boss without confirming (checked while it waits too);
 * - confirmed: held at a cap, confirmed by boss, then stopped;
 * - straight: automatic, sent at once (under the cap), then stopped;
 * - unsentAgent and straightAgent: as unsent and straight, to keeper's Agent.
 */
async function world() {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_unsent_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_unsent_' + name + '_' + suffix])) as Record<Name, string>;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Unsent card fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Unsent card fixture', ${tenantId}, now())`
      .execute(tx);
    for (const name of names) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() })
        .execute();
      await sql`update member_tiers set tier = 'inner', updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${'agt_' + randomUUID()}, ${tenantId}, 'staff', '幕僚', ${id}, 'test', 'cloud', '{"engine":"claude","model":""}',
          '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}')`.execute(tx);
    }
  });
  const push = async (object: { type: 'tenant' | 'agent'; id: string }) => {
    await sync.markPendingCommitted(tenantId, object);
    assert.equal(await sync.flush(tenantId, [object]), true);
  };
  await push({ type: 'tenant', id: tenantId });

  const teamAgent = async (owner: Name) => {
    const id = 'agt_' + randomUUID();
    const channel = 'chn_' + randomUUID();
    await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids[owner]})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, 'team', ${'派工 ' + id.slice(4, 12)}, ${ids[owner]}, 'test', 'bridge',
        '{"engine":"claude","model":""}', '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}',
        ${channel}, 'inner')`.execute(admin);
    await push({ type: 'agent', id });
    return id;
  };
  // lead's team Agent dispatches; keeper's team Agent is dispatched to.
  const agentId = await teamAgent('lead');
  const keeperAgent = await teamAgent('keeper');

  // boss's Bridge, and boss's running task of that Agent.
  const bridgeId = 'brg_' + randomUUID().slice(0, 12);
  const token = createHash('sha256').update(bridgeId).digest('base64url');
  await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
    values (${bridgeId}, ${tenantId}, ${ids.boss}, 'test', ${bridgeTokenHash(pepper, token)}, now())`.execute(admin);
  const taskId = 'tsk_' + randomUUID().slice(0, 12);
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
    values (${'hnd_' + taskId.slice(4)}, ${tenantId}, ${ids.boss}, ${agentId}, 1, ${JSON.stringify({
      version: 1, id: 'hnd_' + taskId.slice(4), tenant_id: tenantId, origin_user_id: ids.boss,
      chain: [{ kind: 'user', id: ids.boss }, { kind: 'agent', id: agentId }], hop: 1, to_agent_id: agentId, action_level: 'A0',
      data_level: 'internal', task: { title: '派工測試', instructions: '派工測試', expected_output: '' },
      context: { message_ids: [], source_ids: [] }, entry: { kind: 'agent_dm', agent_id: agentId }, parent_task_id: null,
      request_id: 'req_' + taskId.slice(4), created_at: new Date().toISOString() })}::jsonb)`.execute(admin);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id,
      claimed_by_bridge, local_touched)
    values (${taskId}, ${tenantId}, ${'hnd_' + taskId.slice(4)}, ${agentId}, ${ids.boss}, 'running', 'bridge', 'internal',
      ${'req_' + taskId.slice(4)}, ${bridgeId}, false)`.execute(admin);

  const doer = { kind: 'user', id: ids.doer };
  const keeper = { kind: 'agent', id: keeperAgent };
  /** The Agent asks to dispatch to doer, or to `to`: [outcome, card id]. */
  const ask = async (title: string, to = doer) => {
    const response = await app.request('/api/bridge/tasks/' + taskId + '/events', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ events: [{ type: 'dispatch_request', to, title,
        reason: 'FAKE reason ' + title, expected_output: 'FAKE output' }] }) });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const [result] = eventsResponse.parse(JSON.parse(text)).results;
    assert.ok(result.card_id, result.reason);
    return [result.outcome, result.card_id] as const;
  };
  /** A card held at a cap. Cards sent while the caps refill (an hour turning over) are only more cards of the executor's. */
  const capped = async (title: string, to = doer) => {
    for (let tries = 0; tries < 8; tries += 1) {
      const [outcome, id] = await ask(title, to);
      if (outcome === 'needs_confirm') return id;
      assert.equal(outcome, 'created');
    }
    throw new Error('no card was held at a cap');
  };
  const card = async (id: string) => (await sql<{ status: string; version: number; auto: boolean }>`select status, version, auto
    from dispatch_cards where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  const request = async (who: Name, path: string, body?: object) => {
    const response = await app.request('/api' + path, body === undefined ? { headers: { cookie: ids[who] } }
      : { method: 'POST', headers: { cookie: ids[who], 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  const stop = async (id: string) => {
    const answer = await request('boss', '/dispatch-cards/' + id + '/cancel',
      { expected_version: (await card(id)).version, reason: 'FAKE no longer needed' });
    assert.equal(answer.status, 200, answer.text);
    assert.equal((await card(id)).status, 'stopped');
  };
  const as = <T>(who: Name, run: (tx: DbTransaction) => Promise<T>) => withSession(db, { tenantId, userId: ids[who] }, run);
  return { tenantId, ids, agentId, keeper, ask, capped, card, request, stop, as };
}

type World = Awaited<ReturnType<typeof world>>;

/** The cards as the database shows them to `who`: rows, events and party, by card. */
async function database(w: World, who: Name, cards: string[]) {
  return w.as(who, async (tx) => {
    const seen = new Set((await sql<{ id: string }>`select id from dispatch_cards where tenant_id = ${w.tenantId}
      and id = any(${cards}::text[])`.execute(tx)).rows.map((row) => row.id));
    const out: Record<string, [boolean, number, boolean]> = {};
    for (const id of cards) {
      const events = Number((await sql<{ n: string }>`select count(*) as n from dispatch_card_events where tenant_id = ${w.tenantId}
        and card_id = ${id}`.execute(tx)).rows[0].n);
      const party = (await sql<{ party: boolean }>`select br_dispatch_party(${w.tenantId}, ${id}) as party`.execute(tx)).rows[0].party;
      out[id] = [seen.has(id), events, party];
    }
    return out;
  });
}

/** Who a notification of the card may reach (108 br_notify_party, through br_dispatch_party_of). */
async function notifyParty(w: World, who: Name, id: string) {
  return (await sql<{ party: boolean }>`select br_notify_party(${w.tenantId}, ${w.ids[who]}, 'dispatch_card', ${id}) as party`
    .execute(admin)).rows[0].party;
}

/** The cards in a box of the list route, of those asked about. */
async function listed(w: World, who: Name, box: 'mine' | 'waiting' | 'sent', cards: string[]) {
  const answer = await w.request(who, '/dispatch-cards?box=' + box);
  assert.equal(answer.status, 200, answer.text);
  const items = (JSON.parse(answer.text) as { items: { id: string }[] }).items.map((item) => item.id);
  return cards.filter((id) => items.includes(id));
}

/** The detail route answers exactly as for a card that does not exist, and says nothing of the card. */
async function notFound(w: World, who: Name, id: string, words: string) {
  const answer = await w.request(who, '/dispatch-cards/' + id);
  const none = await w.request(who, '/dispatch-cards/dsp_' + randomUUID());
  assert.equal(none.status, 404, 'control: a card that does not exist');
  assert.deepEqual([answer.status, answer.text], [none.status, none.text], who + ' on ' + id);
  assert.ok(!answer.text.includes(words), who + ' reads no words of ' + id);
}

async function readable(w: World, who: Name, id: string) {
  const answer = await w.request(who, '/dispatch-cards/' + id);
  assert.equal(answer.status, 200, who + ' on ' + id + ': ' + answer.text);
}

/** The cards in the world's comment: to doer, one waiting at a cap, one confirmed after its cap and one sent at once; to
 * keeper's Agent, one waiting at a cap and one sent at once. */
async function cards(w: World) {
  const [outcome, straight] = await w.ask('STRAIGHT');
  assert.equal(outcome, 'created', 'a new company is under every cap');
  const [agentOutcome, straightAgent] = await w.ask('STRAIGHT AGENT', w.keeper);
  assert.equal(agentOutcome, 'created', 'still under every cap');
  const unsent = await w.capped('UNSENT');
  const confirmed = await w.capped('CONFIRMED');
  const yes = await w.request('boss', '/dispatch-cards/' + confirmed + '/confirm', { expected_version: (await w.card(confirmed)).version });
  assert.equal(yes.status, 200, yes.text);
  const unsentAgent = await w.capped('UNSENT AGENT', w.keeper);
  assert.deepEqual([(await w.card(confirmed)).status, (await w.card(confirmed)).auto], ['pending', false]);
  for (const id of [unsent, unsentAgent]) assert.deepEqual([(await w.card(id)).status, (await w.card(id)).auto], ['needs_confirm', true]);
  return { straight, unsent, confirmed, straightAgent, unsentAgent };
}

/** keeper, the owner of the Agent the agent cards went to: the card held at a cap, and the control sent at once. */
async function keeperReads(w: World, unsentAgent: string, straightAgent: string, when: string) {
  const seen = await database(w, 'keeper', [unsentAgent, straightAgent]);
  assert.deepEqual(seen[unsentAgent], [false, 0, false], 'keeper: the card to their Agent, its events and the party check, ' + when);
  assert.equal(await notifyParty(w, 'keeper', unsentAgent), false, 'keeper: no notification of it reaches them, ' + when);
  const [row, events, party] = seen[straightAgent];
  assert.deepEqual([row, events > 0, party], [true, true, true], 'keeper reads the card sent to their Agent, ' + when);
  assert.equal(await notifyParty(w, 'keeper', straightAgent), true, 'keeper may be told of the card sent to their Agent, ' + when);
}

void test('database: a card stopped before its asker confirmed it is no one else\'s, before and after the stop', async () => {
  const w = await world();
  const { straight, unsent, confirmed, straightAgent, unsentAgent } = await cards(w);

  // While it waits (114), as a baseline.
  for (const who of ['doer', 'lead'] as const) {
    assert.deepEqual((await database(w, who, [unsent]))[unsent], [false, 0, false], who + ' while it waits');
  }
  await keeperReads(w, unsentAgent, straightAgent, 'while it waits');
  for (const id of [straight, unsent, confirmed, straightAgent, unsentAgent]) await w.stop(id);
  await keeperReads(w, unsentAgent, straightAgent, 'after the stop');

  for (const who of ['doer', 'lead'] as const) {
    const seen = await database(w, who, [straight, unsent, confirmed]);
    assert.deepEqual(seen[unsent], [false, 0, false], who + ': the card, its events and the party check, after the stop');
    assert.equal(await notifyParty(w, who, unsent), false, who + ': no notification of it reaches them');
    // A card that went out stays theirs once stopped: confirmed first, or sent at once.
    for (const id of [confirmed, straight]) {
      const [row, events, party] = seen[id];
      assert.deepEqual([row, events > 0, party], [true, true, true], who + ' still reads ' + id);
      assert.equal(await notifyParty(w, who, id), true, who + ' may still be told of ' + id);
    }
  }
  // The asker reads them all.
  const all = [straight, unsent, confirmed, straightAgent, unsentAgent];
  const asker = await database(w, 'boss', all);
  for (const id of all) assert.deepEqual([asker[id][0], asker[id][1] > 0, asker[id][2]], [true, true, true], id);
  for (const id of [unsent, unsentAgent]) assert.equal(await notifyParty(w, 'boss', id), true);
});

void test('routes: the executor and the dispatching Agent\'s owner neither list nor open it, before and after the stop', async () => {
  const w = await world();
  const { straight, unsent, confirmed, straightAgent, unsentAgent } = await cards(w);
  const all = [straight, unsent, confirmed, straightAgent, unsentAgent];
  const check = async (stopped: boolean) => {
    const when = stopped ? 'after the stop' : 'while it waits';
    assert.deepEqual((await listed(w, 'doer', 'mine', all)).sort(), [straight, confirmed].sort(), 'doer, mine, ' + when);
    assert.deepEqual(await listed(w, 'keeper', 'mine', all), [straightAgent], 'keeper, mine, ' + when);
    const sent = await listed(w, 'lead', 'sent', all);
    for (const id of [unsent, unsentAgent]) assert.ok(!sent.includes(id), 'lead, sent, ' + when);
    for (const who of ['doer', 'lead'] as const) await notFound(w, who, unsent, 'UNSENT');
    for (const who of ['keeper', 'lead'] as const) await notFound(w, who, unsentAgent, 'UNSENT');
    await readable(w, 'keeper', straightAgent);
    const waiting = await listed(w, 'boss', 'waiting', all);
    for (const id of [unsent, unsentAgent]) {
      assert.ok(waiting.includes(id), 'the asker lists it, ' + when);
      await readable(w, 'boss', id);
    }
  };
  await check(false);
  for (const id of all) await w.stop(id);
  await check(true);
  for (const id of [straight, confirmed]) {
    assert.ok((await listed(w, 'doer', 'mine', all)).includes(id), 'doer still lists ' + id);
    assert.ok((await listed(w, 'lead', 'sent', all)).includes(id), 'lead still lists ' + id);
    await readable(w, 'doer', id);
    await readable(w, 'lead', id);
  }
});

/**
 * Read policies that hand this company's cards, items, events and transfers to anyone in it, so only the routes' own
 * checks are left. Scoped to the fixture's company; dropped again whatever happens.
 */
async function databaseStandsOpen(w: World, check: () => Promise<void>) {
  const tables = ['dispatch_cards', 'work_items', 'dispatch_card_events', 'dispatch_transfer_requests'];
  const name = (table: string) => 'unsent_open_' + w.tenantId.slice(-8) + '_' + table;
  try {
    for (const table of tables) {
      await sql.raw(`create policy ${name(table)} on ${table} for select to brain_ripple_app
        using (tenant_id = '${w.tenantId.replace(/'/g, '')}')`).execute(admin);
    }
    await check();
  } finally {
    for (const table of tables) await sql.raw(`drop policy if exists ${name(table)} on ${table}`).execute(admin);
  }
}

void test('routes alone: with the database open, the routes still keep a card stopped before confirmation to its asker', async () => {
  const w = await world();
  const { straight, unsent, confirmed, straightAgent, unsentAgent } = await cards(w);
  const all = [straight, unsent, confirmed, straightAgent, unsentAgent];
  for (const id of all) await w.stop(id);
  await databaseStandsOpen(w, async () => {
    // Control: the stand-ins do hand the cards to doer and keeper in the database.
    for (const [who, id] of [['doer', unsent], ['keeper', unsentAgent]] as const) {
      assert.deepEqual(await w.as(who, async (tx) => (await sql<{ id: string }>`select id from dispatch_cards
        where tenant_id = ${w.tenantId} and id = ${id}`.execute(tx)).rows.map((row) => row.id)), [id], 'control, ' + who);
    }
    assert.deepEqual((await listed(w, 'doer', 'mine', all)).sort(), [straight, confirmed].sort(), 'doer, mine');
    assert.deepEqual(await listed(w, 'keeper', 'mine', all), [straightAgent], 'keeper, mine');
    assert.deepEqual((await listed(w, 'lead', 'sent', all)).sort(), [straight, confirmed, straightAgent].sort(), 'lead, sent');
    for (const who of ['doer', 'lead'] as const) await notFound(w, who, unsent, 'UNSENT');
    for (const who of ['keeper', 'lead'] as const) await notFound(w, who, unsentAgent, 'UNSENT');
    for (const id of [straight, confirmed]) await readable(w, 'doer', id);
    await readable(w, 'keeper', straightAgent);
    const waiting = await listed(w, 'boss', 'waiting', all);
    for (const id of [unsent, unsentAgent]) {
      assert.ok(waiting.includes(id), 'the asker lists it');
      await readable(w, 'boss', id);
    }
  });
});

/** The rollup of `parent` as `who` reads it, or as the note route answers them once they wrote `note`. */
async function rollup(w: World, who: Name, parent: string, note?: { expected_version: number; note: string }) {
  const response = await app.request('/api/work-items/' + parent + '/rollup' + (note === undefined ? '' : '/note'), {
    headers: { cookie: w.ids[who], 'content-type': 'application/json' },
    ...(note !== undefined && { method: 'PUT', body: JSON.stringify(note) }) });
  const text = await response.text();
  assert.equal(response.status, 200, who + ': ' + text);
  const { links, version } = dispatchRollup.parse(JSON.parse(text));
  // One link for each child card, in the order br_dispatch_rollup_cards (migration 136) gives them.
  const children = (await sql<{ id: string }>`select id from dispatch_cards where tenant_id = ${w.tenantId}
    and parent_work_item_id = ${parent} order by created_at, id`.execute(admin)).rows.map((row) => row.id);
  assert.equal(links.length, children.length, who + ': one link for each child card');
  return { text, version, linkOf: (id: string) => links[children.indexOf(id)] };
}

void test('rollup links: only the asker is shown a card stopped before confirmation, and nobody one that still waits', async () => {
  const w = await world();
  const item = async (owner: Name, title: string) => {
    const id = 'wi_' + randomUUID();
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      values (${id}, ${w.tenantId}, ${title}, '', ${w.ids[owner]}, 'open', ${w.ids[owner]}, 'internal')`.execute(admin);
    return id;
  };
  // The parent is keeper's work item, and boss's task is about it: every card the Agent asks for goes under it.
  const parent = await item('keeper', 'FAKE parent');
  await sql`update handoffs set body = jsonb_set(body, '{context,work_item_id}', to_jsonb(${parent}::text))
    where tenant_id = ${w.tenantId}`.execute(admin);

  // The rollup is there once a card under the parent is accepted: one boss gave doer.
  const accepted = 'dsp_' + randomUUID();
  const work = await item('boss', 'FAKE accepted');
  await w.as('boss', (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id,
      assignee_kind, assignee_id, origin_user_id, parent_work_item_id, data_level, reason, expected_output, status, handler_ids, auto)
    values (${accepted}, ${w.tenantId}, ${work}, 'user', ${w.ids.boss}, 'user', ${w.ids.doer}, ${w.ids.boss}, ${parent}, 'internal',
      'FAKE reason', 'FAKE output', 'pending', ${sql`array[${'user:' + w.ids.doer}]`}, false)`.execute(tx));
  const steps: [Name, string, object][] = [['doer', '/accept', {}], ['doer', '/submit', { summary: 'FAKE summary' }],
    ['boss', '/review', { accept: true }]];
  for (const [who, step, body] of steps) {
    const answer = await w.request(who, '/dispatch-cards/' + accepted + step,
      { expected_version: (await w.card(accepted)).version, ...body });
    assert.equal(answer.status, 200, step + ': ' + answer.text);
  }

  const sent = async (title: string, to?: World['keeper']) => {
    const [outcome, id] = await w.ask(title, to);
    assert.equal(outcome, 'created', 'a new company is under every cap');
    return { id, title };
  };
  /** A card held at a cap, with a title no other card has: a try that went out is a card its parties may read. */
  const held = async (name: string, to?: World['keeper']) => {
    for (let tries = 0; tries < 8; tries += 1) {
      const title = name + ' ' + randomUUID();
      const [outcome, id] = await w.ask(title, to);
      if (outcome === 'needs_confirm') return { id, title };
      assert.equal(outcome, 'created');
    }
    throw new Error('no card was held at a cap');
  };
  const straight = await sent('FAKE straight');
  const straightAgent = await sent('FAKE straight to an Agent', w.keeper);
  const unsent = await held('FAKE unsent');
  const unsentAgent = await held('FAKE unsent to an Agent', w.keeper);
  const confirmed = await held('FAKE confirmed');
  const yes = await w.request('boss', '/dispatch-cards/' + confirmed.id + '/confirm',
    { expected_version: (await w.card(confirmed.id)).version });
  assert.equal(yes.status, 200, yes.text);

  type Read = Awaited<ReturnType<typeof rollup>>;
  const shows = ({ linkOf }: Read, cards: { id: string; title: string }[], status: string, when: string) => {
    for (const { id, title } of cards) {
      const link = linkOf(id);
      assert.deepEqual(link.visible && [link.card_id, link.title, link.status], [id, title, status], title + ', ' + when);
    }
  };
  const hides = ({ linkOf, text }: Read, when: string) => {
    for (const { id, title } of [unsent, unsentAgent]) {
      assert.deepEqual(linkOf(id), { visible: false }, title + ', ' + when);
      assert.ok(!text.includes(id) && !text.includes(title), 'no id and no title of ' + title + ', ' + when);
    }
  };

  // While the two cards wait, no link shows them, not even to boss, who reads the others.
  const waiting = await rollup(w, 'boss', parent);
  hides(waiting, 'boss, while they wait');
  shows(waiting, [straight, straightAgent, confirmed], 'pending', 'boss, while the others wait');
  for (const who of ['lead', 'keeper'] as const) hides(await rollup(w, who, parent), who + ', while they wait');

  // Stopped: boss, who asked for them, reads all five.
  for (const { id } of [straight, straightAgent, unsent, unsentAgent, confirmed]) await w.stop(id);
  const asker = await rollup(w, 'boss', parent);
  shows(asker, [straight, straightAgent, unsent, unsentAgent, confirmed], 'stopped', 'boss, after the stop');
  // lead's Agent sent them out, and keeper owns the parent and the Agent two of them are for.
  const leads = await rollup(w, 'lead', parent);
  hides(leads, 'lead, after the stop');
  shows(leads, [straight, straightAgent, confirmed], 'stopped', 'lead, after the stop');
  const keepers = await rollup(w, 'keeper', parent);
  hides(keepers, 'keeper, after the stop');
  shows(keepers, [straightAgent], 'stopped', 'keeper, after the stop');

  await databaseStandsOpen(w, async () => {
    for (const who of ['lead', 'keeper'] as const) {
      // Control: the database does hand them the two cards.
      const seen = await database(w, who, [unsent.id, unsentAgent.id]);
      assert.deepEqual([seen[unsent.id][0], seen[unsentAgent.id][0]], [true, true], 'control, ' + who);
      const read = await rollup(w, who, parent);
      hides(read, who + ', with the database open');
      shows(read, [straight, straightAgent, confirmed], 'stopped', who + ', with the database open');
    }
    // The note route answers with the same links. keeper, the parent's owner, writes the note.
    const { version } = await rollup(w, 'keeper', parent);
    const noted = await rollup(w, 'keeper', parent, { expected_version: version, note: 'FAKE note' });
    hides(noted, 'keeper, answered by the note route');
    shows(noted, [straight, straightAgent, confirmed], 'stopped', 'keeper, answered by the note route');
  });
});
