import { readFileSync, writeFileSync } from 'node:fs';

/** The one page whose violation is expected (csp.spec.ts). */
export const cspProbePath = '/csp-probe/';

interface Report { directive?: string; blocked?: string; page?: string; source?: string; line?: number; unreadable?: boolean }

/** The reports a run must not have: all but the probe page's. */
export function unexpected(reports: readonly Report[]) {
  return reports.filter(report => {
    try {
      return report.unreadable === true || !new URL(report.page ?? '').pathname.startsWith(cspProbePath);
    } catch {
      return true;
    }
  });
}

export function readReports(file: string): Report[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Report);
}

export default function cspGuard() {
  const file = process.env['CSP_REPORT_FILE'];
  if (!file) return undefined;
  writeFileSync(file, '');
  return () => {
    const found = unexpected(readReports(file));
    if (found.length > 0) {
      throw new Error(`CSP 違規 ${String(found.length)} 筆（非預期，見 vite.config.ts 的 CSP）：\n`
        + found.slice(0, 10).map(report => JSON.stringify(report)).join('\n'));
    }
  };
}
