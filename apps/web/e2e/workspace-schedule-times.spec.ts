// Hourly and monthly schedules on the schedules page. The first two tests use fake lists, for the states a real server is
// hard to bring to. The last one creates and edits schedules on the real server. Each takes pictures at 1280 and 390.
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import type { AgentTask } from '@brain-ripple/contracts/a2a';
import { agentCreate } from '@brain-ripple/contracts/agents';
import { scheduleApiPaths, scheduleList } from '@brain-ripple/contracts/schedules';
import type { Schedule } from '@brain-ripple/contracts/schedules';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fromMore, sidebar } from './nav.ts';
import { picture } from './picture.ts';

type ScheduleRun = NonNullable<Schedule['last_run']>;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

async function signIn(page: Page) {
  await page.goto('/?as=alice');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
}
const myId = async (page: Page) =>
  ((await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } }).user.id;

/** A picture with the whole of `shown` in view, on a wide and on a phone-sized page. Then the page is wide again. */
async function pictures(page: Page, name: string, shown: Locator) {
  for (const [size, width] of [['wide', 1280], ['phone', 390]] as const) {
    await page.setViewportSize({ width, height: 844 });
    // On a phone the side column opens over the page. Picking the page in it closes it, as a person would.
    const all = page.getByRole('button', { name: '全部排程', exact: true });
    if (size === 'phone' && await all.isVisible()) await all.click();
    // To the middle: scrollIntoViewIfNeeded leaves it where it is when only the bottom bar lies over it.
    await shown.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect.poll(() => page.locator('.schedules-page').evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
    await picture(page, `schedules-${name}-${size}`, [shown]);
  }
  await page.setViewportSize({ width: 1280, height: 844 });
}

const fakeTask = (id: string, me: string, part: Pick<AgentTask, 'status' | 'created_at'>): AgentTask => ({
  id, tenant_id: 'tnt_fake', request_id: id.replace('tsk_', 'req_'), agent_id: 'agt_fake', summary: null, result: null,
  error_kind: null, error_message: null, run_record_id: null, updated_at: part.created_at, ...part,
  executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
  handoff: {
    version: 1, id: id.replace('tsk_', 'hnd_'), tenant_id: 'tnt_fake', origin_user_id: me, hop: 1, to_agent_id: 'agt_fake',
    chain: [{ kind: 'user', id: me }, { kind: 'agent', id: 'agt_fake' }],
    action_level: 'A1', data_level: 'internal', parent_task_id: null, request_id: id.replace('tsk_', 'req_'), created_at: part.created_at,
    task: { title: '假資料：' + id, instructions: '整理進度', expected_output: '' },
    context: { message_ids: [], source_ids: [] },
  },
});

test('an hourly schedule names the run it waits for and opens its work, and other times are said in words', async ({ page }) => {
  await signIn(page);
  const me = await myId(page);
  const run = (id: string, part: Partial<ScheduleRun>): ScheduleRun => ({
    id, schedule_id: 'sch_fake_hourly', task_id: 'tsk_fake_' + id, test: false, status: 'running', location: null, folded: 0,
    started_at: minutesAgo(200), finished_at: null, ...part,
  });
  // A test run is newer than the run that waits, so the list alone does not show the one that waits.
  const tried = run('tried', { test: true, status: 'succeeded', started_at: minutesAgo(5), finished_at: minutesAgo(4) });
  const held = run('held', { folded: 3 });
  const schedule = (id: string, title: string, trigger: Schedule['trigger'], part: Partial<Schedule> = {}): Schedule => ({
    id: 'sch_fake_' + id, owner_id: me, agent_id: 'agt_fake', title: '假資料：' + title, instructions: '整理進度', trigger,
    completion: { kind: 'never' }, action_level: 'A1', data_level: 'internal', enabled: true, disabled_reason: null, completed_at: null,
    next_run_at: new Date(Date.now() + 1_800_000).toISOString(), last_run: null, has_webhook_token: false,
    created_at: minutesAgo(9000), updated_at: minutesAgo(9000), ...part,
  });
  const taipei = 'Asia/Taipei';
  const items = [
    schedule('hourly', '每小時看信箱', { kind: 'cron', cron: '5 * * * *', timezone: taipei }, { last_run: tried }),
    schedule('monthly', '月底結算', { kind: 'cron', cron: '0 9 31 * *', timezone: taipei }),
    schedule('zone', '紐約早報', { kind: 'cron', cron: '0 9 * * *', timezone: 'America/New_York' }),
    schedule('custom', '每五分鐘', { kind: 'cron', cron: '*/5 * * * *', timezone: taipei }),
  ];
  const tasks = [
    // Newer work above it, more than one page of it.
    ...Array.from({ length: 20 }, (_, index) =>
      fakeTask(`tsk_fake_other_${String(index)}`, me, { status: 'waiting_quota', created_at: minutesAgo(index) })),
    fakeTask('tsk_fake_held', me, { status: 'awaiting_approval', created_at: minutesAgo(200) }),
  ];
  await page.route('**' + scheduleApiPaths.list, route => route.fulfill({ json: { items } }));
  await page.route('**' + scheduleApiPaths.runs('sch_fake_hourly'), route => route.fulfill({ json: { items: [tried, held] } }));
  await page.route(url => url.pathname === agentApiPaths.tasks && url.searchParams.get('state') === 'open',
    route => route.fulfill({ json: { items: tasks } }));
  await page.reload();
  await expect(sidebar(page)).toBeVisible();
  await fromMore(page, '排程');

  const card = (title: string) => page.getByRole('article', { name: '排程：假資料：' + title });
  await expect(card('每小時看信箱')).toContainText('每小時的第 5 分');
  const note = card('每小時看信箱').getByRole('group', { name: '還沒結束的那一次' });
  await expect(note).toContainText('在等你核准');
  await expect(note).toContainText('之後又觸發 3 次，都併進那一次，沒有另外開新的。');
  await expect(card('月底結算')).toContainText('每月 31 日 09:00，沒有這天的月份不會跑');
  await expect(card('紐約早報')).toContainText('每天 09:00（America/New_York 時間）');
  await expect(card('每五分鐘')).toContainText('自訂時間（*/5 * * * *）');
  await expect(page.getByText('Asia/Taipei')).toHaveCount(0);
  await pictures(page, 'held-run', note.getByText('之後又觸發 3 次'));
  await pictures(page, 'times', card('紐約早報').getByText('每天 09:00'));

  await note.getByRole('button', { name: '打開這件工作' }).click();
  await expect(page.getByRole('heading', { name: '我在等', exact: true })).toBeVisible();
  await expect(page.getByRole('article', { name: '工作：假資料：tsk_fake_held' })).toBeInViewport();
});

test('the schedules page while it reads, with no schedule, and when reading fails', async ({ page }) => {
  await signIn(page);
  let answer: () => void = () => undefined;
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**' + scheduleApiPaths.list, async route => {
    await held;
    await route.fulfill({ json: { items: [] } });
  });
  await fromMore(page, '排程');
  await expect(page.getByText('正在讀取排程…')).toBeVisible();
  await pictures(page, 'loading', page.getByText('正在讀取排程…'));
  answer();
  const empty = page.getByText('還沒有排程。按「新增排程」');
  await expect(empty).toBeVisible();
  await expect(page.getByText('正在讀取排程…')).toHaveCount(0);
  await pictures(page, 'empty', empty);

  await page.unroute('**' + scheduleApiPaths.list);
  await page.route('**' + scheduleApiPaths.list, route => route.fulfill({ status: 500, json: { code: 'internal' } }));
  await page.reload();
  const failed = page.locator('.schedules-page').getByRole('alert');
  await expect(failed).toBeVisible();
  await expect(empty).toHaveCount(0);
  await pictures(page, 'error', failed);
});

test('hourly and monthly schedules are saved as chosen, and a new title leaves the time as it was', async ({ page }) => {
  await signIn(page);
  const name = '時間-' + crypto.randomUUID().slice(0, 8);
  const agent = await page.request.post('/api/agents', { data: agentCreate.parse({
    name, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '只整理資料。', capability: { summary: '整理資料' }, scope: {},
  }) });
  expect(agent.status()).toBe(201);
  await page.reload();
  await fromMore(page, '排程');
  const form = page.getByRole('form', { name: '新增排程' });
  const open = async (title: string, repeat: string) => {
    await page.getByRole('button', { name: '新增排程' }).click();
    await form.getByLabel('名稱').fill(title);
    await form.getByLabel('交給哪個 Agent').selectOption({ label: name });
    await form.getByLabel('要做的事').fill('整理本週的資料。');
    await form.getByLabel('重複').selectOption({ label: repeat });
  };
  const card = (title: string) => page.getByRole('article', { name: '排程：' + title, exact: true });

  const minute = () => page.evaluate(() => new Date().getMinutes());
  const before = await minute();
  await open(name + ' 每小時', '每小時');
  const after = await minute();
  expect([String(before), String(after)]).toContain(await form.getByLabel('第幾分').inputValue());
  await expect(form).toContainText('每小時會一直用你的 AI 額度和每日次數。');
  await pictures(page, 'new-hourly', form.getByText('每小時會一直用你的 AI 額度'));
  await form.getByLabel('第幾分').selectOption('25');
  await form.getByRole('button', { name: '建立排程' }).click();
  await expect(card(name + ' 每小時')).toContainText('每小時的第 25 分');

  await open(name + ' 每月', '每月');
  await expect(form.getByLabel('哪一天').locator('option')).toHaveCount(28);
  await form.getByLabel('哪一天').selectOption('28');
  await form.getByLabel('時間（台北）').fill('14:30');
  await pictures(page, 'new-monthly', form.getByText('可以選 1 到 28 日'));
  await form.getByRole('button', { name: '建立排程' }).click();
  await expect(card(name + ' 每月')).toContainText('每月 28 日 14:30');

  const saved = async () => scheduleList.parse(await (await page.request.get(scheduleApiPaths.list)).json()).items
    .filter(item => item.title.startsWith(name));
  const times = async () => Object.fromEntries((await saved()).map(item => [item.title.slice(name.length + 1), item.trigger]));
  const hourly = { kind: 'cron', cron: '25 * * * *', timezone: 'Asia/Taipei' };
  const monthly = { kind: 'cron', cron: '30 14 28 * *', timezone: 'Asia/Taipei' };
  expect(await times()).toEqual({ 每小時: hourly, 每月: monthly });

  await card(name + ' 每月').getByRole('button', { name: '編輯', exact: true }).click();
  const edit = page.getByRole('form', { name: '編輯排程：' + name + ' 每月' });
  await expect(edit.getByLabel('哪一天')).toHaveValue('28');
  await edit.getByLabel('名稱').fill(name + ' 月底');
  await pictures(page, 'edit', edit.getByText('交給哪個 Agent、動作上限和什麼時候停都不會變。'));
  const patch = page.waitForRequest(request => request.method() === 'PATCH');
  await edit.getByRole('button', { name: '儲存' }).click();
  expect((await patch).postDataJSON()).toEqual({ title: name + ' 月底' });
  await expect(card(name + ' 月底')).toContainText('每月 28 日 14:30');
  await expect(card(name + ' 月底')).toContainText('已儲存。');
  expect(await times()).toEqual({ 每小時: hourly, 月底: monthly });

  await card(name + ' 月底').getByRole('button', { name: '編輯', exact: true }).click();
  const again = page.getByRole('form', { name: '編輯排程：' + name + ' 月底' });
  await again.getByLabel('要做的事').fill('整理上個月的資料。');
  await again.getByLabel('哪一天').selectOption('15');
  await again.getByLabel('時間（台北）').fill('08:05');
  const second = page.waitForRequest(request => request.method() === 'PATCH');
  await again.getByRole('button', { name: '儲存' }).click();
  const moved = { ...monthly, cron: '5 8 15 * *' };
  expect((await second).postDataJSON()).toEqual({ instructions: '整理上個月的資料。', trigger: moved });
  await expect(card(name + ' 月底')).toContainText('每月 15 日 08:05');
  expect(await times()).toEqual({ 每小時: hourly, 月底: moved });
  expect((await saved()).find(item => item.title === name + ' 月底')?.instructions).toBe('整理上個月的資料。');

  for (const item of await saved()) expect((await page.request.delete(scheduleApiPaths.schedule(item.id))).status()).toBe(204);
});
