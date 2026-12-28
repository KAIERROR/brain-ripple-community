// Runs one test file several times at once, each run on a machine of its own (.github/workflows/flaky.yml), and reports
// which of its tests passed in some runs and failed in others. Only a report: a failing test does not make a run fail.
// The runs use the same commands, databases and time limits as scripts/mutation-check.mjs.
//
//   node scripts/flaky-check.mjs plan --test <file> --times <1 to 20>   check the input; the runs as the output "runs"
//   node scripts/flaky-check.mjs run --test <file> --run <n>            one run; its result as the output "run_<n>"
//   node scripts/flaky-check.mjs report                                   the table, from the RUNS variable (one result a line)
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTest, kindOf, onMacos, runOnce, safe } from './mutation-check.mjs';

export const most = 20;
// The name in the report of a run that failed without a failing test, or did not finish.
export const whole = '(the whole file)';

/** The input, checked: { test, env, runs: [1..times] }. Throws the reason to refuse it. */
export function planRuns(root, test, times) {
  if (!/^[1-9][0-9]?$/.test(times ?? '') || Number(times) > most) throw new Error(`the number of runs must be 1 to ${String(most)}, not ${JSON.stringify(safe(times ?? '', 20))}`);
  checkTest(root, test);
  const { env } = kindOf(test);
  if (onMacos.has(env)) throw new Error('a test that only runs on macOS is not repeated here');
  return { test, env, runs: Array.from({ length: Number(times) }, (_, i) => i + 1) };
}

/**
 * One run's result: the names of the tests that did not pass, by state, and how many passed. A run that failed although
 * each of its tests passed or was skipped failed as a whole file.
 */
export function resultOf({ code, tests }) {
  const notPassed = tests.filter(({ state }) => state !== 'passed' && state !== 'skipped').map(({ path: name, state }) => [name, state]);
  if (code !== 0 && !notPassed.length) notPassed.push([whole, 'failed']);
  return { passed: tests.filter(({ state }) => state === 'passed').length, notPassed };
}

/**
 * The report from the results of the runs (one JSON line each; an empty line is a run without a result):
 * { lines, flaky, failing, runs, missing }. A test is flaky when it passed in at least one run with a result and did
 * not pass in another; it fails every time when it did not pass in any.
 */
export function report(text, planned) {
  const results = text.split('\n').slice(0, planned).map((line) => {
    try {
      const value = JSON.parse(line);
      return Number.isInteger(value?.passed) && Array.isArray(value.notPassed) ? value : undefined;
    } catch {
      return undefined;
    }
  });
  const runs = results.filter(Boolean);
  const missing = planned - runs.length;
  const counts = new Map();
  for (const { notPassed } of runs) {
    for (const [name, state] of notPassed) {
      const count = counts.get(name) ?? new Map();
      count.set(state, (count.get(state) ?? 0) + 1);
      counts.set(name, count);
    }
  }
  const times = (count) => [...count.values()].reduce((a, b) => a + b, 0);
  const named = [...counts].map(([name, count]) => ({ name, count, total: times(count) })).toSorted((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const flaky = named.filter(({ total }) => total < runs.length);
  const failing = named.filter(({ total }) => total === runs.length);
  const describe = ({ name, count }) => `| ${safe(name, 200).replaceAll('|', '\\|')} | ${[...count].map(([state, n]) => `${state} ${String(n)}`).join(', ')} |`;
  const lines = [
    `${String(runs.length)} of ${String(planned)} runs left a result.`,
    '',
    flaky.length ? `Passed in some runs and not in others (${String(flaky.length)}):` : 'No test passed in some runs and not in others.',
    ...(flaky.length ? ['', '| Test | Runs it did not pass |', '| --- | --- |', ...flaky.map(describe)] : []),
    ...(failing.length ? ['', `Did not pass in any run (${String(failing.length)}):`, '', '| Test | Runs it did not pass |', '| --- | --- |', ...failing.map(describe)] : []),
  ];
  return { lines, flaky, failing, runs: runs.length, missing };
}

async function main([command, ...rest]) {
  const option = (name) => rest[rest.indexOf('--' + name) + 1 || rest.length];
  const output = (name, value) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`); };
  const root = process.cwd();
  if (command === 'plan') {
    const { env, runs } = planRuns(root, option('test'), option('times'));
    console.log(`${String(runs.length)} runs of ${option('test')} (${env})`);
    output('env', env);
    output('runs', JSON.stringify(runs));
    return 0;
  }
  if (command === 'run') {
    const run = option('run');
    if (!/^[1-9][0-9]?$/.test(run ?? '') || Number(run) > most) throw new Error('there is no such run');
    const test = option('test');
    checkTest(root, test);
    // A run that did not finish or left no results is a result too, of the whole file.
    const result = await runOnce(root, test).then(resultOf, (error) => {
      console.log(safe(error.message, 600));
      for (const line of error.lines ?? []) console.log(line);
      return { passed: 0, notPassed: [[whole, 'did not finish']] };
    });
    console.log(`${String(result.passed)} passed, ${String(result.notPassed.length)} did not`);
    for (const [name, state] of result.notPassed) console.log(`  ${state}: ${JSON.stringify(safe(name, 200))}`);
    // One line: JSON keeps any line break of a name inside the string.
    output('run_' + run, JSON.stringify(result));
    return 0;
  }
  if (command === 'report') {
    const planned = Number(process.env.PLANNED);
    if (!Number.isInteger(planned) || planned < 1 || planned > most) throw new Error('the plan did not say how many runs there are');
    const { lines, runs } = report(process.env.RUNS ?? '', planned);
    for (const line of lines) console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
    // Red only when there is nothing to report.
    return runs > 0 ? 0 : 1;
  }
  throw new Error('usage: flaky-check.mjs plan --test <file> --times <n> | run --test <file> --run <n> | report');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.log('FAIL ' + safe(error.message, 600));
    process.exitCode = 1;
  }
}
