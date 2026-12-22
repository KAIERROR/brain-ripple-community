import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { commandSites, overBaseline, sharedFile, waitsInSetup } from './desktop-commands.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = 'apps/desktop/src-tauri/src';
const baseline = JSON.parse(readFileSync(path.join(root, 'scripts/desktop-commands-baseline.json'), 'utf8'));

describe('Command::new sites', () => {
  test('a call in the code is counted', () => {
    expect(commandSites('fn a() {\n    let x = Command::new("/usr/bin/security");\n}\n')).toEqual([2]);
    expect(commandSites('fn a() { std::process::Command::new(p).output(); }')).toEqual([1]);
  });

  test('a call in a comment or a string is not counted', () => {
    const source = [
      '// Command::new("x")',
      '/* Command::new("y") /* nested */ Command::new("z") */',
      'const A: &str = "Command::new(";',
      'const B: &str = r#"Command::new("q")"#;',
      'fn a() { let c = \'"\'; }',
    ].join('\n');
    expect(commandSites(source)).toEqual([]);
  });

  test('a call under cfg(test) is not counted', () => {
    const source = [
      'fn a() {}',
      '#[cfg(test)]',
      'mod tests {',
      '    fn b() { let _ = Command::new("/bin/sleep"); }',
      '}',
      'fn c() { Command::new("/usr/bin/open"); }',
    ].join('\n');
    expect(commandSites(source)).toEqual([6]);
  });

  test('a call in a module that is not only for tests is counted', () => {
    const source = [
      '#[cfg(target_os = "macos")]',
      'mod mac {',
      '    pub fn a() { Command::new("/usr/bin/pmset"); }',
      '}',
      'mod other {',
      '    pub fn b() { Command::new("/usr/bin/open"); }',
      '}',
    ].join('\n');
    expect(commandSites(source)).toEqual([3, 6]);
  });

  test('a file over its baseline fails, and so does a baseline that is too high', () => {
    expect(overBaseline({ 'a.rs': 2, 'b.rs': 1 }, { 'a.rs': 1 })).toEqual([
      'a.rs: 2 Command::new, 1 allowed — run the program through limited_run::run',
      'b.rs: 1 Command::new, 0 allowed — run the program through limited_run::run',
    ]);
    expect(overBaseline({ 'a.rs': 1 }, { 'a.rs': 2, 'c.rs': 1 })).toEqual([
      'a.rs: 1 Command::new, baseline says 2 — lower it to 1 in scripts/desktop-commands-baseline.json',
      'c.rs: 0 Command::new, baseline says 1 — lower it to 0 in scripts/desktop-commands-baseline.json',
    ]);
    expect(overBaseline({ [sharedFile]: 3, 'a.rs': 1 }, { 'a.rs': 1 })).toEqual([]);
  });

  test('no file of the desktop app starts more programs than its baseline', () => {
    const counts = {};
    for (const file of readdirSync(path.join(root, src), { recursive: true })) {
      if (!String(file).endsWith('.rs')) continue;
      const name = `${src}/${String(file).split(path.sep).join('/')}`;
      const sites = commandSites(readFileSync(path.join(root, name), 'utf8'));
      if (sites.length > 0) counts[name] = sites.length;
    }
    expect(counts[sharedFile]).toBe(1);
    expect(overBaseline(counts, baseline)).toEqual([]);
  });
});

describe('the .setup closure', () => {
  test('a wait written straight in it is named', () => {
    const source = [
      'fn run() {',
      '    builder',
      '        .setup(move |app| {',
      '            let out = Command::new("/usr/bin/security").output();',
      '            child.wait();',
      '            limited_run::run(&program, &args, limits);',
      '            Ok(())',
      '        })',
      '        .run(context);',
      '}',
    ].join('\n');
    expect(waitsInSetup(source)).toEqual([
      { line: 4, wait: 'Command::new(' },
      { line: 4, wait: '.output()' },
      { line: 5, wait: '.wait()' },
      { line: 6, wait: 'limited_run::run(' },
    ]);
  });

  test('what a thread started in it runs is not named', () => {
    const source = [
      'fn run() {',
      '    builder.setup(move |app| {',
      '        thread::spawn(move || {',
      '            limited_run::run(&program, &args, limits);',
      '            thread::sleep(Duration::from_secs(30));',
      '        });',
      '        tauri::async_runtime::spawn_blocking(move || child.wait());',
      '        Ok(())',
      '    });',
      '    other.wait();',
      '}',
    ].join('\n');
    expect(waitsInSetup(source)).toEqual([]);
  });

  test('the app waits for nothing in its .setup closure', () => {
    const lib = readFileSync(path.join(root, src, 'lib.rs'), 'utf8');
    expect(lib).toContain('.setup(');
    expect(waitsInSetup(lib)).toEqual([]);
  });
});
