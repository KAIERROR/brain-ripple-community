import { QueryObserver } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';

import { Alert, AlertTitle } from './alert.tsx';
import { Button } from './button.tsx';
import { Card } from './card.tsx';
import { cn } from './class-names.ts';
import { FieldError } from './field.tsx';
import { Item, ItemContent, ItemTitle } from './item.tsx';
import { newQueryClient } from './query-and-parts.tsx';
import { SearchInput } from './search-input.tsx';
import { Slider } from './slider.tsx';

const count = (markup: string, slot: string) => markup.split(`data-slot="${slot}"`).length - 1;

test('of two class names that set the same thing, the later one stays', () => {
  expect(cn('px-2 text-sm', false, 'px-4')).toBe('text-sm px-4');
});

describe('a button', () => {
  test('is a button that sends no form', () => {
    const markup = renderToStaticMarkup(<Button>儲存</Button>);
    expect(markup).toMatch(/^<button /);
    expect(markup).toContain('type="button"');
    expect(markup).not.toContain('role=');
  });

  test('drawn as a link is still read out as a button', () => {
    const markup = renderToStaticMarkup(<Button render={<a href="#/home" />}>首頁</Button>);
    expect(markup).toMatch(/^<a /);
    expect(markup).toContain('role="button"');
    expect(markup).not.toContain('type=');
  });
});

test('a row drawn as a button that is off looks off and takes no press', () => {
  const markup = renderToStaticMarkup(
    <Item render={<button disabled type="button" />}><ItemContent><ItemTitle>現在執行</ItemTitle></ItemContent></Item>);
  expect(markup).toMatch(/^<button /);
  expect(markup).toContain('disabled=""');
  expect(markup).toContain('disabled:opacity-50');
  expect(markup).toContain('disabled:pointer-events-none');
});

test('a card is flat, with a thin border, and keeps the class names it is given', () => {
  const names = /class="([^"]*)"/.exec(renderToStaticMarkup(<Card className="p-3">週報</Card>))?.[1]?.split(' ') ?? [];
  expect(names).toEqual(expect.arrayContaining(['rounded-lg', 'border', 'border-border', 'bg-card', 'p-3']));
  expect(names.filter(name => name.startsWith('shadow'))).toEqual([]);
});

test('an alert keeps the name it is given', () => {
  const markup = renderToStaticMarkup(<Alert aria-label="存檔失敗"><AlertTitle>沒有存成功</AlertTitle></Alert>);
  expect(markup).toContain('role="alert"');
  expect(markup).toContain('aria-label="存檔失敗"');
  expect(markup).not.toContain('aria-labelledby');
});

test('a field says each problem once, and nothing when there is none', () => {
  expect(renderToStaticMarkup(<FieldError errors={[{ message: '請填名稱。' }, { message: '請填名稱。' }]} />).split('請填名稱。')).toHaveLength(2);
  expect(renderToStaticMarkup(<FieldError errors={[]} />)).toBe('');
});

describe('a search field', () => {
  test('can be cleared only when something is in it', () => {
    expect(renderToStaticMarkup(<SearchInput defaultValue="週報" />)).toContain('aria-label="清除搜尋"');
    expect(renderToStaticMarkup(<SearchInput />)).not.toContain('清除搜尋');
    expect(renderToStaticMarkup(<SearchInput value="" onChange={() => undefined} />)).not.toContain('清除搜尋');
  });
});

describe('a slider', () => {
  test('has a track, a filled range and a thumb', () => {
    const markup = renderToStaticMarkup(<Slider aria-label="音量" defaultValue={40} />);
    for (const slot of ['slider', 'slider-control', 'slider-track', 'slider-range', 'slider-thumb']) expect(count(markup, slot)).toBe(1);
    expect(count(markup, 'slider-stop')).toBe(0);
  });

  test('in steps marks each stop with a dot and fills nothing', () => {
    const markup = renderToStaticMarkup(<Slider aria-label="大小" defaultValue={1} max={3} variant="steps" />);
    expect(count(markup, 'slider-stop')).toBe(4);
    expect(count(markup, 'slider-range')).toBe(0);
  });

  test('with too many stops to tell apart draws no dots', () => {
    expect(count(renderToStaticMarkup(<Slider aria-label="音量" defaultValue={40} variant="steps" />), 'slider-stop')).toBe(0);
  });
});

test('a question that fails is asked once, and its failure is there at once', async () => {
  const client = newQueryClient();
  let asked = 0;
  const observer = new QueryObserver(client, {
    queryKey: ['reports'],
    queryFn: () => { asked += 1; return Promise.reject(new Error('refused')); },
  });
  const failed = await new Promise<string>((resolve) => {
    const stop = observer.subscribe((result) => {
      if (!result.isError) return;
      resolve(result.error.message);
      stop();
    });
  });
  expect(failed).toBe('refused');
  expect(asked).toBe(1);
  client.clear();
});
