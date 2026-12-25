import assert from 'node:assert/strict';
import { test } from 'node:test';

import { kbMaxFileBytes, kbUtf8Bytes } from '@brain-ripple/contracts/kb';
import { sections } from '../src/kb-answer.ts';
import { markdownLinkTargets, wikiLinks } from '../src/kb-parse.ts';
import { parseDoc, parseFrontmatter, parseHeading, rewriteLinksTo } from '../src/kb.ts';
import { chunkDoc, chunkMaxChars } from '../src/kb-vectors.ts';

const oldWiki = (text: string) => [...text.matchAll(/\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|[^\]]*)?\]\]/g)]
  .map((match) => ({ target: match[1], anchor: match[2] }));
const oldMarkdown = (text: string) => [...text.matchAll(/\[[^\]]*\]\(([^)\s]+\.md(?:#[^)\s]+)?)\)/gi)]
  .map((match) => match[1]);

// A small seeded generator, so a failure can be replayed.
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
const alphabet = ['[', '[', ']', ']', '|', '#', '(', ')', '.', 'm', 'd', 'M', 'D', 'a', 'b', ' ', '\n', '\t', '/', ':',
  '%', '中', '　', '.md', '.MD', '[[', ']]', '](', '.md#'];

void test('wiki and Markdown links match the earlier patterns on random short text', () => {
  const next = random(20261206);
  let withLinks = 0;
  for (let round = 0; round < 50000; round += 1) {
    const length = Math.floor(next() * 24);
    let text = '';
    for (let index = 0; index < length; index += 1) text += alphabet[Math.floor(next() * alphabet.length)];
    const wiki = oldWiki(text);
    const markdown = oldMarkdown(text);
    if (wiki.length || markdown.length) withLinks += 1;
    assert.deepEqual(wikiLinks(text), wiki, JSON.stringify(text));
    assert.deepEqual(markdownLinkTargets(text), markdown, JSON.stringify(text));
  }
  assert.ok(withLinks > 1000, 'the samples hold links: ' + String(withLinks));
});

void test('known link forms keep their results', () => {
  const body = '見 [[產品/路線圖#第二季|路線圖]]、[[空錨點#]]、[[a#b#c]] 和 [說明](docs/說明.md#安裝)、[x](a.MD)、'
    + '[y](http://x/a.md)、[z](a.md#)、[w](.md)、[v](a b.md)、[u](%E4%B8%AD.md)、[t](%zz.md)';
  const doc = parseDoc('筆記.md', body);
  assert.deepEqual(doc.links, [
    { raw: '產品/路線圖#第二季', target: '產品/路線圖', anchor: '第二季' },
    { raw: 'a#b#c', target: 'a', anchor: 'b#c' },
    { raw: 'docs/說明.md#安裝', target: 'docs/說明.md', anchor: '安裝' },
    { raw: 'a.MD', target: 'a.MD', anchor: null },
    { raw: '%E4%B8%AD.md', target: '中.md', anchor: null },
    // A broken %-escape is kept as written; it used to throw and fail the whole sync batch.
    { raw: '%zz.md', target: '%zz.md', anchor: null },
  ]);
});

function oldChunkTexts(title: string, body: string): string[] {
  const chars = (text: string) => Array.from(text);
  const sections: { heading: string; lines: string[] }[] = [{ heading: '', lines: [] }];
  for (const line of body.split(/\r?\n/)) {
    const heading = parseHeading(line);
    if (heading) sections.push({ heading: heading.text, lines: [] });
    else sections[sections.length - 1]?.lines.push(line);
  }
  const texts: string[] = [];
  for (const { heading, lines } of sections) {
    const content = lines.join('\n').trim();
    if (!content) continue;
    const full = chars(title.trim() + (heading && heading !== title.trim() ? ' › ' + heading : ''));
    const lead = (full.length > 150 ? full.slice(0, 149).join('') + '…' : full.join('')) + '\n';
    const room = chunkMaxChars - chars(lead).length;
    let piece = '';
    const flush = () => {
      if (piece.trim()) texts.push(lead + piece.trim());
      piece = '';
    };
    for (const paragraph of content.split(/\n\s*\n/)) {
      let rest = chars(paragraph.trim());
      if (chars(piece).length + rest.length + 2 > room) flush();
      while (rest.length > room) {
        flush();
        texts.push(lead + rest.slice(0, room).join(''));
        rest = rest.slice(room);
      }
      piece = piece ? piece + '\n\n' + rest.join('') : rest.join('');
    }
    flush();
  }
  return texts.slice(0, 2000);
}

void test('chunkDoc gives the same chunks as before on random documents', () => {
  const next = random(1212);
  const parts = ['\n', '\n\n', '\n \n', '# 標題\n', '## 小節 ##\n', '#   \n', '字', '字'.repeat(97), 'word ', '😀', '  ', '\t'];
  for (let round = 0; round < 3000; round += 1) {
    let body = '';
    const length = Math.floor(next() * 60);
    for (let index = 0; index < length; index += 1) body += parts[Math.floor(next() * parts.length)];
    const title = next() < 0.1 ? '長'.repeat(Math.floor(next() * 400)) : next() < 0.5 ? '標題' : '';
    assert.deepEqual(chunkDoc(title, body).map((chunk) => chunk.text), oldChunkTexts(title, body), JSON.stringify([title, body]));
  }
});

function oldFrontmatter(raw: string): Record<string, string | string[]> {
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return {};
  const fields: Record<string, string | string[]> = {};
  let list: string[] | null = null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trim() === '---' || line.trim() === '...') break;
    const item = /^-\s?(.*)$/.exec(line.trim());
    if (item && list) {
      list.push(item[1].trim().replace(/^['"]|['"]$/g, ''));
      continue;
    }
    const pair = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1];
    const rest = pair[2];
    list = null;
    if (rest === '') {
      list = [];
      fields[key] = list;
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      fields[key] = rest.slice(1, -1).split(',').map((value) => value.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    } else {
      fields[key] = rest.trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return fields;
}

void test('frontmatter gives the same fields as before on random lines', () => {
  const next = random(216);
  const parts = ['title', 'a_b', '-', ':', ' ', '\t', '\u2028', '\u2029', '\r', 'x', '中', '"', "'", '[', ']', ',', '---', '\n'];
  for (let round = 0; round < 20000; round += 1) {
    let raw = '---\n';
    const length = Math.floor(next() * 30);
    for (let index = 0; index < length; index += 1) raw += parts[Math.floor(next() * parts.length)];
    assert.deepEqual(parseFrontmatter(raw), oldFrontmatter(raw), JSON.stringify(raw));
  }
});

const growthLimit = 9;
// Below this at full size, garbage collection noise outweighs the ratio.
const floorMs = 40;
const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};
// Backtracking that explodes takes seconds: do not repeat it.
const ceilingMs = 2000;

/** The least CPU time of up to `rounds` runs, in ms. */
function cheapest(run: () => void, rounds = 7) {
  let best = Infinity;
  for (let round = 0; round < rounds && (round === 0 || best < ceilingMs); round += 1) {
    const started = cpuMs();
    run();
    best = Math.min(best, cpuMs() - started);
  }
  return best;
}

/** The hostile documents at `scale` times their full size. */
function hostile(scale: number): Record<string, string> {
  const times = (count: number) => Math.round(count * scale);
  const spaces = ' '.repeat(times(160000));
  return {
    'wiki opens': '[['.repeat(times(80000)),
    'single opens': '['.repeat(times(160000)),
    'wiki target, no close': '[[a'.repeat(times(53000)),
    'wiki anchor, no close': '[[a#'.repeat(times(40000)),
    'wiki alias, no close': '[[a|'.repeat(times(40000)),
    'markdown opens': '[a]('.repeat(times(40000)),
    'markdown long target': '[a](' + 'b'.repeat(times(160000)),
    'markdown .md# runs': '[a](' + 'x.md#'.repeat(times(32000)),
    'markdown nested': '[](x'.repeat(times(40000)),
    'heading spaces': '# ' + spaces + 'x' + spaces + '#' + spaces + 'y',
    'blank lines': '\n \n'.repeat(times(53000)),
    'one long paragraph': '中'.repeat(times(160000)),
    'many short paragraphs': '段落。\n\n'.repeat(times(32000)),
    'frontmatter spaces before a line separator': '---\ntitle:' + spaces + 'x\u2028\n---\n內容',
    'frontmatter list item spaces': '---\ntags:\n-' + spaces + 'x\u2028\n---\n內容',
    'long title, many headings': '---\ntitle: ' + '題'.repeat(times(80000)) + '\n---\n' + '# a\nb\n'.repeat(times(13000)),
  };
}

function parseTimes(body: string) {
  let doc = parseDoc('病態.md', body);
  const parse = cheapest(() => {
    doc = parseDoc('病態.md', body);
    sections(doc.body, doc.headings);
  });
  const chunk = cheapest(() => { chunkDoc(doc.title, doc.body); });
  return { 'parseDoc + sections': parse, chunkDoc: chunk };
}

void test('hostile text parses in linear time (parseDoc, answer sections, vector chunks)', () => {
  parseDoc('預熱.md', '[[a]] [b](c.md)\n# 標題');
  const tiny = hostile(0.01);
  const quarter = hostile(0.25);
  for (const [name, body] of Object.entries(hostile(1))) {
    // A hundredth first, against the ceiling only: backtracking that grows with the cube (the old answer-section
    // heading pattern) does not finish even at a quarter size, so CI would only show its 40-minute limit.
    for (const [step, took] of Object.entries(parseTimes(tiny[name]))) {
      assert.ok(took < ceilingMs, `${name}: ${step} took ${took.toFixed(0)} ms at 1% size`);
    }
    // Then the quarter size: backtracking that explodes shows there at a sixteenth of the cost.
    const small = parseTimes(quarter[name]);
    for (const [step, took] of Object.entries(small)) assert.ok(took < ceilingMs, `${name}: ${step} took ${took.toFixed(0)} ms at a quarter size`);
    const large = parseTimes(body);
    for (const step of ['parseDoc + sections', 'chunkDoc'] as const) {
      const limit = Math.min(ceilingMs, Math.max(floorMs, small[step] * growthLimit));
      assert.ok(large[step] < limit, `${name}: ${step} took ${small[step].toFixed(1)} ms at a quarter size and `
        + `${large[step].toFixed(1)} ms at full size (limit ${limit.toFixed(0)} ms)`);
    }
  }
});

void test('a 1 MiB document parses within 1 s of CPU', () => {
  const block = '---\ntitle: 大檔\n---\n# 標題 ' + ' '.repeat(200) + '#\n[[連結#錨點|別名]] [[' + '['.repeat(300)
    + ' [說明](docs/a.md#b) [x](' + 'y'.repeat(300) + '\n\n段落' + '中文'.repeat(200) + '\n## ' + ' '.repeat(300) + '\n';
  let body = '';
  while (Buffer.byteLength(body) < 1024 * 1024 - Buffer.byteLength(block)) body += block;
  let doc = parseDoc('大檔.md', body);
  // CPU time for the same reason as above (it took 1.1 s on the clock with half a CPU).
  const took = cheapest(() => {
    doc = parseDoc('大檔.md', body);
    sections(doc.body, doc.headings);
    chunkDoc(doc.title, doc.body);
  }, 3);
  assert.ok(doc.links.length > 0 && doc.headings.length > 0);
  assert.ok(took < 1000, `1 MiB took ${took.toFixed(0)} ms of CPU`);
});

void test('2.3: a rename rewrites only the links that resolved to the old file name, keeping their own form', () => {
  const cases: [body: string, from: string, to: string, out: string, count: number][] = [
    ['見 [[公告#第一段|公告欄]] 和 [公告](../公開/公告.md#x)', '公開/公告.md', '公開/告示.md',
      '見 [[告示#第一段|公告欄]] 和 [公告](../公開/告示.md#x)', 2],
    // A written folder or .md stays written; whitespace inside the brackets stays.
    ['[[公開/公告.md]] [[ 公告 ]]', '公開/公告.md', '公開/告示.md', '[[公開/告示.md]] [[ 告示 ]]', 2],
    // The file key is case-insensitive, as the sync resolves it.
    ['[[readme]] [r](README.md)', 'docs/Readme.md', 'docs/Guide.md', '[[Guide]] [r](Guide.md)', 2],
    // A percent-encoded target matches; a new name with a space is escaped in a Markdown link only.
    ['[a](%E5%85%AC%E5%91%8A.md) [[公告]]', '公開/公告.md', '公開/新 公告.md', '[a](新%20公告.md) [[新 公告]]', 2],
    // Other files, web links and in-page anchors are left alone.
    ['[[公告欄]] [w](https://x.test/公告.md) [h](#公告) [o](其他.md)', '公開/公告.md', '公開/告示.md',
      '[[公告欄]] [w](https://x.test/公告.md) [h](#公告) [o](其他.md)', 0],
    // A wiki link and a Markdown link over the same text: the first one is rewritten, the rest is not cut up.
    ['[l](a[[x/公告.md#z]]) 後面', '公開/公告.md', '公開/告示.md', '[l](a[[x/告示.md#z]]) 後面', 1],
  ];
  for (const [body, from, to, out, count] of cases) {
    assert.deepEqual(rewriteLinksTo(body, from, to, kbMaxFileBytes), { body: out, count }, body);
    // The rewritten body links to the new file exactly where the old one linked to the old file.
    assert.equal(parseDoc(to, out).links.length, parseDoc(from, body).links.length, body);
  }
});

void test('many links and a long new name are rewritten in linear time, and not at all past the size limit', () => {
  const longName = '長'.repeat(490);
  const link = '[[公告]] [x](公告.md#一)\n';
  const links = Math.floor(128 * 1024 / Buffer.byteLength(link));
  const body = link.repeat(links);
  const rewrite = (maxBytes: number) => rewriteLinksTo(body, '公開/公告.md', '公開/' + longName + '.md', maxBytes);
  const results: ReturnType<typeof rewriteLinksTo>[] = [];
  // Linear: about 0.05 s of CPU. Cutting the whole text up again for each link took over 30 s at this size.
  const took = cheapest(() => { results.push(rewrite(Infinity)); }, 2);
  const expected = `[[${longName}]] [x](${longName}.md#一)\n`.repeat(links);
  assert.equal(results[0].count, links * 2);
  assert.ok(results[0].body === expected, 'every link, and nothing else, follows the new name');
  assert.ok(took < 2000, `128 KiB took ${took.toFixed(0)} ms of CPU`);
  // The limit counts the new text's UTF-8 bytes: exactly the limit passes, one byte less does not.
  const size = kbUtf8Bytes(expected);
  assert.ok(size > kbMaxFileBytes);
  assert.equal(rewrite(size).count, links * 2);
  for (const maxBytes of [size - 1, kbMaxFileBytes]) assert.deepEqual(rewrite(maxBytes), { body: null, count: 0 });
  // A text with no link to the file is left alone whatever its size.
  assert.deepEqual(rewriteLinksTo('[[別的]]', '公開/公告.md', '公開/告示.md', 1), { body: '[[別的]]', count: 0 });
});

void test('only a listed level name sets the level of a document, and any other name reads as confidential', () => {
  const level = (name: string) => parseDoc('專案/假文件.md', `---\nclassification: ${name}\n---\n\n# 假文件\n`).declared;
  const listed = ['public', '公開', 'internal', '內部', 'confidential', '機密', 'secret', '極機密'];
  assert.deepEqual(listed.map(level), ['public', 'public', 'internal', 'internal', 'confidential', 'confidential', 'secret', 'secret']);
  for (const name of ['', '最高機密', 'Public', 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assert.equal(level(name), 'confidential', name);
  }
});
