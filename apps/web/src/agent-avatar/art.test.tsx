import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';

import { avatarArt } from './art.ts';
import { agentAvatars } from './codes.ts';

const folder = join(dirname(fileURLToPath(import.meta.url)), 'art');
const names = readdirSync(folder).filter(name => name !== 'SOURCE.md').sort();
const maxFile = 12_000;
const maxAll = 100_000;

function problems(file: Buffer): string[] {
  const found: string[] = [];
  if (file.length > maxFile) found.push('檔案太大：' + String(file.length) + ' 位元組，上限 ' + String(maxFile));
  if (file.length < 30 || file.toString('latin1', 0, 4) !== 'RIFF' || file.toString('latin1', 8, 12) !== 'WEBP') return [...found, '不是 WebP'];
  if (file.readUInt32LE(4) + 8 !== file.length) found.push('檔頭寫的長度和檔案不合');
  const parts: string[] = [];
  for (let at = 12; at + 8 <= file.length;) {
    const size = file.readUInt32LE(at + 4);
    parts.push(file.toString('latin1', at, at + 4));
    at += 8 + size + (size % 2);
  }
  for (const part of parts) if (!['VP8X', 'ALPH', 'VP8 '].includes(part)) found.push('不能有的區塊：' + part);
  if (parts.join() !== 'VP8X,ALPH,VP8 ') found.push('要是有透明的單張圖，實際是：' + parts.join());
  // The VP8X part comes first: flags, 3 bytes unused, then width - 1 and height - 1.
  if (file[20] !== 0b0001_0000) found.push('檔頭只能標示「有透明」');
  const size = [file.readUIntLE(24, 3) + 1, file.readUIntLE(27, 3) + 1].join('x');
  if (size !== '192x192') found.push('尺寸要是 192x192，實際是 ' + size);
  return found;
}

test('art/ holds one WebP file per avatar code and nothing else', () => {
  expect(names).toEqual(agentAvatars.map(code => code + '.webp'));
  expect(Object.keys(avatarArt).sort()).toEqual([...agentAvatars]);
  for (const code of agentAvatars) expect(avatarArt[code], code).toMatch(new RegExp(code + '[^/]*\\.webp'));
});

test('every picture is a still 192x192 WebP with transparency, no metadata, within the size limits', () => {
  for (const name of names) expect(problems(readFileSync(join(folder, name))), name).toEqual([]);
  expect(names.reduce((total, name) => total + readFileSync(join(folder, name)).length, 0)).toBeLessThanOrEqual(maxAll);
});

// The check itself must catch what it is there for.
test('the check refuses another format, another size, metadata, an animation and extra bytes', () => {
  const good = readFileSync(join(folder, 'av01.webp'));
  const changed = (change: (file: Buffer) => void) => { const file = Buffer.from(good); change(file); return problems(file); };
  const withPart = (name: string) => {
    const file = Buffer.concat([good, Buffer.from(name + '\u0002\0\0\0xx', 'latin1')]);
    file.writeUInt32LE(file.length - 8, 4);
    return problems(file);
  };
  expect(problems(good)).toEqual([]);
  expect(problems(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"></svg>'))).toEqual(['不是 WebP']);
  expect(changed(file => { file.writeUIntLE(255, 24, 3); })).toEqual(['尺寸要是 192x192，實際是 256x192']);
  for (const part of ['EXIF', 'XMP ', 'ICCP', 'ANIM', 'ANMF']) expect(withPart(part), part).toContain('不能有的區塊：' + part);
  for (const flag of [0x02, 0x04, 0x08, 0x20]) {
    expect(changed(file => { file[20] = 0x10 | flag; }), String(flag)).toEqual(['檔頭只能標示「有透明」']);
  }
  expect(problems(Buffer.concat([good, Buffer.from('more')]))).toEqual(['檔頭寫的長度和檔案不合']);
  expect(problems(Buffer.concat([good, Buffer.alloc(maxFile)]))[0]).toContain('檔案太大');
});
