// What a server of the user's own could open when it starts: every piece of an argument or environment variable that
// may be a path. Text only, nothing here reads the disk. It does not try to know what a program does with its
// arguments, so it gives too many pieces rather than too few: most of them are not paths, and the caller has to
// expect that.

/** The home folder and the name of the user the server runs as, for `~`, `~name`, `$HOME` and `${HOME}`. */
export interface Home { dir: string; user: string }

// No path that macOS opens is longer than 1024 bytes. The rest is room for a program that tidies a path first.
const longestPiece = 4096;
const quoteOrEscape = /['"\\]/;
const separators = /[\s'"`;&|()<>]+/;

/** Where the home expression at `at` ends, or -1 when there is none. `a~b`, `~other` and `$HOMEPAGE` are not one. */
function homeEnd(text: string, at: number, user: string) {
  if (text.startsWith('${HOME}', at)) return at + 7;
  if (text.startsWith('$HOME', at)) return /^\w/.test(text.slice(at + 5, at + 6)) ? -1 : at + 5;
  for (const name of ['~' + user, '~']) {
    const end = at + name.length;
    if (text.startsWith(name, at) && (end === text.length || text[end] === '/')) return end;
  }
  return -1;
}

/** Every home expression in the text, as [start, end]. */
function homesIn(text: string, user: string) {
  return [...text.matchAll(/[~$]/g)].map(({ index }) => [index, homeEnd(text, index, user)] as const).filter(([, end]) => end !== -1);
}

/** The words of a command line: a quoted part stays whole, `\` keeps the next character, an open quote runs to the end. */
function quotedWords(text: string, breaks: RegExp) {
  const words: string[] = [];
  let word = '';
  let quote = '';
  for (let at = 0; at < text.length; at++) {
    const char = text.charAt(at);
    if (char === '\\' && quote !== '\'') word += text.charAt(++at);
    else if (quote !== '') {
      if (char === quote) quote = '';
      else word += char;
    } else if (char === '"' || char === '\'') quote = char;
    else if (breaks.test(char)) {
      words.push(word);
      word = '';
    } else word += char;
  }
  words.push(word);
  return words;
}

/** quotedWords(), and the words inside those as long as they hold quotes. Every round takes some away, so it ends. */
function nestedWords(text: string, breaks: RegExp) {
  const found = new Set<string>();
  const todo = [text];
  for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
    for (const word of quotedWords(next, breaks)) {
      if (found.has(word)) continue;
      found.add(word);
      if (quoteOrEscape.test(word)) todo.push(word);
    }
  }
  return found;
}

/** The text as one word, and split in every way a program or a shell may split it. Node splits NODE_OPTIONS at spaces
 *  only, where `'` and `&` are part of a name; a shell ends a word at them. */
const wordsOf = (text: string) => new Set([
  text, ...text.split(/\s+/), ...text.split(separators), ...nestedWords(text, /\s/), ...nestedWords(text, /[\s`;&|()<>]/),
]);

/** `%20` and the like as the characters they stand for. What is not valid stays as it is. */
const decoded = (text: string) => text.replace(/(?:%[\da-f]{2})+/gi, codes => {
  try {
    return decodeURIComponent(codes);
  } catch {
    return codes;
  }
});

/** The text after every `file:` or `file://`, as a path. A host before it goes where pathPieces() cuts at the first `/`. */
const fileUrlPaths = (text: string) => [...text.matchAll(/file:(?:\/\/)?/gi)].map(match => decoded(text.slice(match.index + match[0].length)));

/** Every piece of one argument or environment variable that may be a path, absolute or relative. */
export function pathPieces(text: string, home: Home): Set<string> {
  const pieces = new Set<string>();
  const add = (piece: string) => {
    // `hook.js?v=1` in an address opens hook.js. The name with the question mark can be a file too.
    for (const path of [piece, piece.replace(/[?#].*$/s, '')]) {
      if (path !== '' && !path.includes('\0')) pieces.add(path);
    }
  };
  for (const word of wordsOf(text)) {
    for (const part of new Set([word, ...word.split(':'), ...word.split(','), ...word.split(/[:,]/)])) {
      const starts = [0, ...[...part.matchAll(/=/g)].map(({ index }) => index + 1)];
      // A longer one cannot be a path, but what comes after a later `=` can.
      for (const value of starts.map(start => part.slice(start))) {
        if (value.length > longestPiece) continue;
        for (const path of [value, ...fileUrlPaths(value)]) {
          add(path);
          if (path.includes('/')) add(path.slice(path.indexOf('/'))); // `-r/some/path`, `file://host/some/path`
          if (/^-[a-z]/i.test(path)) add(path.slice(2)); // `-rsome/path`
          for (const [, end] of homesIn(path, home.user)) add(home.dir + path.slice(end));
        }
      }
    }
  }
  return pieces;
}

const expanded = (text: string, home: Home) => {
  let result = '';
  let from = 0;
  for (const [start, end] of homesIn(text, home.user)) {
    result += text.slice(from, start) + home.dir;
    from = end;
  }
  return result + text.slice(from);
};

/** /tmp, /var and /etc are links into /private. A folder there is written both ways. */
function spellings(folder: string) {
  if (/^\/(?:tmp|var|etc)(?:\/|$)/.test(folder)) return [folder, '/private' + folder];
  return /^\/private\/(?:tmp|var|etc)(?:\/|$)/.test(folder) ? [folder, folder.slice('/private'.length)] : [folder];
}

// The Mac's file system takes these as one name: upper and lower case, and an accent written as one character or two.
export const sameName = (text: string) => text.normalize('NFC').toLowerCase();
const nameBefore = /[\p{L}\p{M}\p{N}._~-]$/u;
const nameAfter = /^[\p{L}\p{M}\p{N}._~+@%-]/u;

/** Is the absolute path `folder`, or something in it, written anywhere in the text? `/a/proj` is not in `/a/proj-old`,
 *  and not in `/backup/a/proj`. For what pathPieces() does not cut out, such as a path in the middle of a script. */
export function mentions(text: string, folder: string, home: Home): boolean {
  const wanted = folder.replace(/\/+$/, '');
  if (wanted === '') return true; // The whole disk.
  const texts = [text, expanded(text, home)].map(sameName);
  return spellings(wanted).map(sameName).some(path => texts.some(whole => {
    for (let at = whole.indexOf(path); at !== -1; at = whole.indexOf(path, at + 1)) {
      const end = at + path.length;
      if (!nameBefore.test(whole.slice(Math.max(0, at - 2), at)) && !nameAfter.test(whole.slice(end, end + 2))) return true;
    }
    return false;
  }));
}
