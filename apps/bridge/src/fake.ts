import { dmNotes } from '@brain-ripple/bridge-mock/transport';
import { parseAccounts, parseScript, staffPlanReply } from '@brain-ripple/bridge-mock/scenario';

import { driveMessages } from '@brain-ripple/contracts/drive';
import { cutText } from '@brain-ripple/contracts/text';

import { driveDataAnswer, kbAnswerText, kbDataAnswer, kbDataBlock } from './kb-qa.ts';
import { saveAnswer, searchAnswer } from './memory-qa.ts';
import { ActionRejected, EngineFailure } from './engine.ts';
import type { LocalEngine, LocalEngineId } from './engine.ts';
import type { StaffPlanEngine } from './staff-plan.ts';

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason as Error); return; }
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason as Error); }, { once: true });
});

export function fakeEngines(specs: readonly string[] = ['claude:personal:sonnet', 'codex:personal:gpt-5.6-sol'], slow = { steps: 30, ms: 1000 }): LocalEngine[] {
  const accounts = parseAccounts(specs);
  return accounts.flatMap(account => {
    if (account.engine !== 'claude' && account.engine !== 'codex') return [];
    const id: LocalEngineId = account.engine;
    const engine: LocalEngine = {
      id,
      detect: () => Promise.resolve(account),
      covers: () => true,
      async run({ model, task, tools, saved }) {
        const script = parseScript(task.prompt);
        const instructions: string[] = [];
        const unsubscribe = tools.onInstruction?.(body => { instructions.push(body); });
        try {
          await tools.emit([{ type: 'step', label: '假引擎開始：' + task.agent.name }]);
          if (new RegExp('\\[額度:' + id + '\\]').test(task.prompt)) throw new EngineFailure('quota', 'fake usage limit');
          if (script.fail) throw new EngineFailure(script.fail, 'fake failure: ' + script.fail);
          const notes: string[] = [];
          if (script.raiseTo) {
            const level = await tools.requestLevelRaise?.(script.raiseTo, '假引擎劇本 [放寬]：需要更高的動作上限。');
            notes.push(level ? `動作上限已放寬到 ${level}。` : '放寬沒有通過，照原來的上限繼續。');
          }
          if (script.decide) {
            const answer = await tools.requestDecision?.({
              question: '假引擎劇本 [決定]：先做哪一個？',
              options: [{ id: 'first', label: '先做 A', detail: '' }, { id: 'second', label: '先做 B', detail: '' }],
              recommended: { option_id: 'first', reason: 'A 比較快。' },
            });
            notes.push(answer ? `決定卡：${answer.outcome}，選項 ${answer.option_id ?? '無'}。` : '決定卡沒有建立。');
          }
          if (script.approvalA3) {
            const approved = await tools.requestAction({
              type: 'action_request', level: 'A3', action: 'fake.external_action', detail: '假引擎劇本 [A3]：需要核准的外部動作。',
            });
            if (!approved) throw new ActionRejected();
            notes.push('A3 動作已核准並（假裝）完成。');
          }
          if (script.slow) {
            for (let step = 1; step <= slow.steps; step += 1) {
              await wait(slow.ms, tools.signal);
              await tools.emit([{ type: 'step', label: `慢工作 ${String(step)}/${String(slow.steps)}` }]);
            }
          }
          if (script.handoffTo) {
            const result = await tools.emit([{
              type: 'handoff_request', to_agent_id: script.handoffTo, title: `交接給 ${script.handoffTo}`,
              instructions: task.prompt.replace(/\[交接\s+agt_[A-Za-z0-9_-]+\]/, '').trim() || '（無指示）',
              action_level: task.action_level,
            }]);
            if (result.results[0]?.outcome !== 'allowed') throw new EngineFailure('blocked', 'handoff refused');
            notes.push(`已交接給 ${script.handoffTo}。`);
          }
          if (script.kbQuery) {
            if (!tools.kb) throw new EngineFailure('blocked', '此 Bridge 沒有知識庫工具。');
            const answers = [];
            for (const hit of (await tools.kb.search(script.kbQuery)).items.slice(0, 3)) {
              try {
                const detail = await tools.kb.read(hit.doc.id);
                answers.push(kbDataAnswer(detail, hit.anchor ?? detail.headings[0]?.anchor ?? null, cutText(detail.body, 400)));
              } catch { /* unreadable: skip, no title, no count */ }
            }
            notes.push(kbAnswerText(`假引擎知識回答（查詢「${script.kbQuery}」，${String(answers.length)} 筆）：`, answers));
          }
          if (script.repoRead) {
            if (!tools.repo) throw new EngineFailure('blocked', '此 Bridge 沒有 GitHub 讀取工具。');
            const { repo, path } = script.repoRead;
            const listing = await tools.repo.list(repo, path.split('/').slice(0, -1).join('/'));
            const content = await tools.repo.read(repo, path);
            notes.push([`假引擎 GitHub 讀取（${repo}）：同層有 ${String(listing.items.length)} 項。`,
              kbDataBlock('repo_file', repo + ':' + path, cutText(content, 400))].join('\n'));
          }
          if (script.driveQuery) {
            if (!tools.drive) {
              notes.push('假引擎 Drive：' + driveMessages.channel);
            } else {
              const found = await tools.drive.search(script.driveQuery);
              const first = found.status === 'ok' ? found.items[0] : undefined;
              const read = first ? await tools.drive.read(first.id) : undefined;
              if (found.status !== 'ok') notes.push('假引擎 Drive：' + found.message);
              else if (!first) notes.push(`假引擎 Drive（查詢「${script.driveQuery}」）：查無結果。`);
              else if (read?.status !== 'ok') notes.push('假引擎 Drive：' + (read?.message ?? driveMessages.not_found));
              else notes.push(kbAnswerText(`假引擎 Drive 回答（查詢「${script.driveQuery}」，1 筆）：`,
                [driveDataAnswer(read.file, cutText(read.text, 400))]));
            }
          }
          const memory = id === 'claude' ? tools.memory : undefined;
          if (script.memorySave) {
            notes.push('假引擎記憶：' + (memory
              ? saveAnswer(await memory.save(script.memorySave, ['mcp__memory__memory_save'])) : '這次工作沒有記憶工具。'));
          }
          if (script.memorySearch) {
            notes.push('假引擎記憶搜尋（「' + script.memorySearch + '」）：\n' + (memory
              ? searchAnswer(await memory.search(script.memorySearch)) : '這次工作沒有記憶工具。'));
          }
          notes.push(...dmNotes(task, instructions));
          for (const file of task.attachments ?? []) {
            if (file.text === undefined) notes.push(`附檔 ${file.id} ${saved?.has(file.id) ? '已存進工作資料夾' : '沒能下載'}。`);
          }
          const used = model || (account.models[0] ?? '');
          const text = [`假引擎回覆（${id}:${used}）：已處理「${cutText(task.prompt, 200)}」。`, ...notes].join('\n');
          if (id === 'claude' && tools.streamText) {
            const third = Math.ceil(text.length / 3);
            for (const piece of [text.slice(0, third), text.slice(third, 2 * third), text.slice(2 * third)]) tools.streamText(piece);
          }
          await tools.emit([{ type: 'text', text }, { type: 'usage', tokens: 42 }]);
          return { text, model: used };
        } finally {
          unsubscribe?.();
        }
      },
    };
    return [engine];
  });
}

export function fakeStaffPlan(): StaffPlanEngine {
  return {
    async run({ model, prompt, signal }) {
      const reply = staffPlanReply(prompt);
      if (reply.kind === 'silent') await wait(2_147_483_647, signal);
      signal.throwIfAborted();
      return { text: reply.kind === 'text' ? reply.text : '', model, tokens: 42 };
    },
  };
}
