import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, test } from 'vitest';

const folder = new URL('./', import.meta.url);
const parts = readdirSync(folder).filter(name => name.endsWith('.tsx') && !name.endsWith('.test.tsx'));

/** Every class name in a file's strings, comments left out. */
function classes(file: string): string[] {
  const code = readFileSync(new URL(file, folder), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return [...code.matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)].flatMap(found => (found[1] ?? found[2] ?? '').split(/\s+/)).filter(Boolean);
}
/** The class without its conditions: hover:md:rounded-sm is rounded-sm. A colon inside brackets is not a condition's. */
function bare(name: string): string {
  let depth = 0;
  let from = 0;
  for (let at = 0; at < name.length; at += 1) {
    const letter = name[at];
    if (letter === '[' || letter === '(') depth += 1;
    else if (letter === ']' || letter === ')') depth -= 1;
    else if (letter === ':' && depth === 0) from = at + 1;
  }
  return name.slice(from).replace(/^!|!$/g, '');
}
const having = (pattern: RegExp) => parts.flatMap(file => classes(file).filter(name => pattern.test(bare(name))).map(name => `${file}: ${name}`));

describe('the shared parts look alike', () => {
  test('a corner is one of the named steps; only the tick box, 16px wide, has the small one', () => {
    expect(having(/^rounded(?:-(?:t|r|b|l|s|e|tl|tr|br|bl))?-[[(]/)).toEqual([]);
    expect(having(/^rounded(?:-(?:xs|sm|2xl|3xl|4xl))?$/)).toEqual(['checkbox.tsx: rounded-sm']);
  });

  test('a shadow is one of the three named steps', () => {
    expect(having(/^(?:drop-)?shadow-[[(]/)).toEqual([]);
    expect(having(/^shadow(?:-(?:sm|md|xl|inner))?$/)).toEqual([]);
  });

  test.each(['popover.tsx', 'dropdown-menu.tsx', 'context-menu.tsx', 'select.tsx', 'combobox.tsx', 'toast.tsx'])(
    '%s opens beside what was pressed: a border, a soft shadow and the menu corner', (file) => {
      expect(classes(file)).toEqual(expect.arrayContaining(['shadow-lg', 'border-border', 'rounded-xl']));
    });

  test.each(['dialog.tsx', 'sheet.tsx'])('%s lies over the page: the deepest shadow', (file) => {
    expect(classes(file)).toContain('shadow-2xl');
    expect(classes(file)).not.toContain('shadow-lg');
  });

  test.each(['button.tsx', 'input.tsx', 'textarea.tsx', 'select.tsx', 'input-group.tsx'])('%s has the corner of a control', (file) => {
    expect(classes(file)).toContain('rounded-md');
    expect(classes(file).filter(name => /(?:^|:)rounded-lg$/.test(name))).toEqual([]);
  });

  test.each(['button.tsx', 'switch.tsx', 'checkbox.tsx', 'radio-group.tsx', 'tabs.tsx', 'item.tsx', 'table.tsx', 'bubble.tsx', 'toast.tsx'])(
    '%s shows the keyboard where it is with a full-strength ring', (file) => {
      expect(classes(file).some(name => name.endsWith('focus-visible:ring-ring'))).toBe(true);
      expect(classes(file).filter(name => /(?:^|:)ring-ring\/\d+$/.test(name))).toEqual([]);
    });

  test('no part has colours for a second theme: they all come from the one the app has', () => {
    expect(parts.flatMap(file => classes(file).filter(name => name.startsWith('dark:')).map(name => `${file}: ${name}`))).toEqual([]);
  });

  test('a part has no colour of its own: red and yellow are the danger and waiting colours of the app', () => {
    expect(having(/^(?:bg|text|border|ring)-(?:red|amber|yellow|orange|green|emerald)-\d/)).toEqual([]);
  });
});
