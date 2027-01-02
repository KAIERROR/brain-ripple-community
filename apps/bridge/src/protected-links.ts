// Protected names (sandbox.ts protectedMetadata) that are links, or that hold links.
// - One look when a run starts: where every such link leads. Commands and file tools get the same list.
// - A link that leads straight to a place that is there: that place is protected like the name itself.
// - Any other link: the authorized folders on its way are read only for this run. In the task folder: no run.
// - The same look finds the folders git keeps its data in, also where a `.git` file or `commondir` leads.
import type { Dirent } from 'node:fs';
import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { cutText } from '@brain-ripple/contracts/text';

import { closedToAgent, inProtectedMetadata, inside } from './folders.ts';
import type { AgentKind, FolderLogNote, StoredFolder } from './folders.ts';
import { gitdirOf, gitText, holdsRepository, submoduleNames, withoutLineEnd } from './git-data.ts';
import { plainName } from './protected-names.ts';
import { protectedMetadata, reservedName } from './sandbox.ts';

/** How long one run may look for links. */
export const linkCheckMs = 10_000;
/** As many links in a row as macOS follows, and some. */
const linksInARow = 40;
/** As many folders with git's data as one run's rules can name: the rules are part of each command, which has a longest length. */
export const gitFoldersMax = 200;

interface Step { path: string; link: boolean }
/** `end`: the real path it leads to, also when nothing is there yet; null when that cannot be told. */
interface Walk { steps: Step[]; end: string | null; there: boolean }

/** Walks `value` from `from` (a real path) one name at a time, as the system does, and keeps every place it passes. */
export async function walkPath(from: string, value: string): Promise<Walk> {
  const rest = value.split(sep);
  const steps: Step[] = [];
  let current = isAbsolute(value) ? sep : from;
  let links = 0;
  for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      current = dirname(current); // `current` is real: this is the parent the system would take
      continue;
    }
    const path = join(current, part);
    let target: string | null;
    try {
      target = (await lstat(path)).isSymbolicLink() ? await readlink(path) : null;
      if (target === null) current = await realpath(path);
    } catch (problem) {
      steps.push({ path, link: false });
      const missing = (problem as NodeJS.ErrnoException).code === 'ENOENT' && !rest.includes('..');
      return { steps, end: missing ? join(path, ...rest) : null, there: false };
    }
    steps.push({ path: target === null ? current : path, link: target !== null });
    if (target === null) continue;
    links += 1;
    if (links > linksInARow) return { steps, end: null, there: false };
    rest.unshift(...target.split(sep));
    if (isAbsolute(target)) current = sep;
  }
  return { steps, end: current, there: true };
}

/** `path` is `root` or lies in it, in any case: a Mac's disk does not tell cases apart. */
const within = (root: string, path: string) => inside(root.toLowerCase(), path.toLowerCase());
/** The smallest of `roots` that holds `path`. */
const smallest = <R extends { path: string }>(roots: readonly R[], path: string) =>
  roots.filter(root => within(root.path, path)).reduce<R | undefined>((best, root) =>
    best && best.path.length >= root.path.length ? best : root, undefined);

/** Longer than any path a Mac takes. */
const pathMax = 4096;
/** The same for a path that a file of git's says. One that is too long is not walked: where it leads cannot be told. */
const walkWritten = (from: string, value: string): Promise<Walk> =>
  value.length > pathMax ? Promise.resolve({ steps: [], end: null, there: false }) : walkPath(from, value);

// ---- What the person reads ---------------------------------------------------------------------------------------
/** The longest text of a step (claude.ts cuts there). */
const noticeMax = 200;
/** A name as it can stand in a sentence: on one line, with nothing unseen, and never the end of the quoted part. */
const plain = (name: string) => name.replace(/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[`「」]/g, "'");
function shortened(text: string, max: number) {
  if (text.length <= max) return text;
  const tail = Math.floor((max - 1) / 2);
  return cutText(text, max - 1 - tail) + '…' + text.slice(text.length - tail).replace(/^[\uDC00-\uDFFF]/, '');
}
/** `say` with these names, each shortened in its middle, so that the end of the sentence is always there. */
export function sentence(say: (...names: string[]) => string, ...names: string[]) {
  let room = noticeMax - say(...names.map(() => '')).length;
  const fitted = names.map(plain);
  const byLength = fitted.map((_, index) => index).sort((a, b) => (fitted[a] ?? '').length - (fitted[b] ?? '').length);
  for (const [done, index] of byLength.entries()) {
    const name = shortened(fitted[index] ?? '', Math.max(1, Math.floor(room / (names.length - done))));
    fitted[index] = name;
    room -= name.length;
  }
  return say(...fitted);
}

type Unsure = 'through' | 'around' | 'missing' | 'unclear' | GitUnsure;
/** A folder with git's data: where it is cannot be told, or a submodule is not whole (also one that only the config names). */
type GitUnsure = 'git' | 'submodule' | 'old submodule';
/** The person pastes this command, and the name in it comes from a file: only a name that a shell takes as it is, in full. */
const forget = (submodule: string, command: (text: string) => string) => /^[\w./-]{1,40}$/.test(submodule)
  ? command(`跑 \`git config --remove-section submodule.${submodule}\``) : '把 git 設定裡這個子模組那一段刪掉';
const forgetIn = (submodule: string) => `確定不用了，${forget(submodule, command => '在這個專案' + command)}，就能改了；還在用請找技術人員。`;
const why: Record<Unsure, string> = {
  through: '要經過別的捷徑才到得了。改成直接指到真的位置，就能改了。',
  around: '是捷徑，中途會先進一個資料夾再退出來。改成直接指到真的位置，就能改了。',
  missing: '指到的地方還不存在。先把那個位置建好，或拿掉這個捷徑，就能改了。',
  unclear: '是捷徑，這次沒辦法確認它指到哪裡。換成真的檔案或資料夾，就能改了。',
  git: '指到的 git 資料位置沒辦法確認。改成直接指到真的位置，就能改了。',
  submodule: '還沒抓下來。到用它的專案跑 `git submodule update --init --recursive`，就能改了。',
  'old submodule': '資料不完整，看不到專案在用它，設定卻還記著。',
};
/** The same for a link in another folder: that it is a link, and where it leads. */
const whyThere: Record<Unsure, string> = { ...why, 'old submodule': why['old submodule'] + forgetIn(''),
  through: '是捷徑，中途還經過別的捷徑才指到這裡。改成直接指到真的位置，就能改了。' };
export const onThisMac = '跑本機工作的 Mac 上，';
export const notStarted = '所以本機工作沒有開始。';
const fixedPlace = '改指到固定位置（不是暫存資料夾，路徑用 `/Users/…` 這類平常寫法）';
export const taskHead = `${onThisMac}工作資料夾最外層有叫 \`HEAD\` 的檔案或資料夾，${notStarted}先看過是不是你要的東西，改名或移走，再交辦一次。`;
const texts = {
  closed: (kind: Unsure, folder: string, at: string) => kind === 'submodule' || kind === 'old submodule'
    ? sentence((name, submodule) => `資料夾「${name}」這次只能看，不能改：git 子模組 \`${submodule}\` ${why[kind]}`
      + (kind === 'submodule' ? '' : forgetIn(at)), folder, at)
    : kind === 'git' && at.endsWith('/.git')
      ? sentence((name, file, holder) => `資料夾「${name}」這次只能看，不能改：\`${file}\` 指到的 git 資料位置沒辦法確認。`
        + `改成直接指到真的位置，或把 \`${holder}\` 移到這個資料夾外面，就能改了。`, folder, at, dirname(at))
      : sentence((name, link) => `資料夾「${name}」這次只能看，不能改：裡面的 \`${link}\` ${why[kind]}`, folder, at),
  closedByOther: (kind: Unsure, folder: string, other: string, at: string) =>
    sentence((name, holder, link) => `資料夾「${name}」這次只能看，不能改：資料夾「${holder}」裡的 \`${link}\` ${whyThere[kind]}`, folder, other, at),
  unfinished: '授權的資料夾這次沒檢查完，所以都只能看，不能改。撤銷用不到的授權後再交辦一次；還是一樣，請找公司的技術人員。',
  unread: (folder: string, at: string) => sentence((name, place) => `${onThisMac}\`${name}${at === '' ? '' : '/'}${place}\` 打不開，這次沒檢查完，`
    + '所以授權的資料夾都只能看，不能改。讓它打得開並看過裡面，或撤銷這個授權，再交辦一次。', folder, at),
  reserved: (folder: string, at: string) => sentence((name, place) => `${onThisMac}\`${name}/${place}\` 用了 Brain Ripple 保留的名稱，`
    + '所以授權的資料夾這次都只能看，不能改。先看過是不是你要的東西，再改名或移到別的地方，然後再交辦一次。', folder, at),
  outside: (folder: string, at: string) => sentence((name, link) => `${onThisMac}\`${name}/${link}\` 是捷徑，中途會繞到授權資料夾以外的地方，`
    + `${notStarted}拿掉這個捷徑，再交辦一次。`, folder, at),
  unsure: (folder: string, at: string) => sentence((name, link) => `${onThisMac}\`${name}/${link}\` 是捷徑，沒辦法確認它指到哪裡，`
    + `${notStarted}拿掉這個捷徑，再交辦一次。`, folder, at),
  taskOutside: (at: string) => sentence(link => `${onThisMac}工作資料夾裡的 \`${link}\` 是捷徑，中途會繞到授權資料夾以外的地方，`
    + `${notStarted}拿掉這個捷徑，再交辦一次。`, at),
  taskLink: (at: string) => sentence(link => `${onThisMac}工作資料夾裡的 \`${link}\` 是捷徑，沒辦法確認它指到哪裡，${notStarted}拿掉這個捷徑，再交辦一次。`, at),
  taskUnfinished: `${onThisMac}工作資料夾這次沒檢查完，${notStarted}再交辦一次；還是一樣，請找公司的技術人員。`,
  taskUnread: (at: string) => sentence(place => `${onThisMac}工作資料夾${at === '' ? '' : `裡的 \`${place}\` `}打不開，${notStarted}`
    + '讓它打得開並看過裡面，或移到別的地方，再交辦一次。', at),
  taskReserved: (at: string) => sentence(place => `${onThisMac}工作資料夾裡的 \`${place}\` 用了 Brain Ripple 保留的名稱，${notStarted}`
    + '先看過是不是你要的東西，再改名或移到別的地方，然後再交辦一次。', at),
  gitUnsure: (folder: string, at: string) => sentence((name, file) => `${onThisMac}沒辦法確認 \`${name}/${file}\` 指到的 git 資料在哪裡，${notStarted}`
    + '把指過去的路徑改成平常的寫法（例如 `/Users/…` 開頭，不是 `/System/Volumes/Data/…`），再交辦一次。', folder, at),
  gitMoves: (folder: string, at: string) => sentence((name, file) => `${onThisMac}\`${name}/${file}\` 指到的 git 資料放在暫存位置，`
    + `或路徑經過工作資料夾，${notStarted}改指到這兩處以外的固定位置，再交辦一次。`, folder, at),
  taskGit: (at: string) => sentence((file, holder) => `${onThisMac}沒辦法確認 \`${file}\` 指到的 git 資料在哪裡，${notStarted}`
    + (at === '.git' ? `把 \`.git\` ${fixedPlace}，再交辦一次。`
      : `先看過 \`${holder}\` 是不是你要的東西，把它${fixedPlace}，或把它移出工作資料夾，再交辦一次。`), at, at.replace(/\/\.git$/, '')),
  taskSubmodule: (submodule: string) => sentence(name => `${onThisMac}工作資料夾裡的 git 子模組 \`${name}\` 還沒抓下來，${notStarted}`
    + '到用它的專案跑 `git submodule update --init --recursive`，再交辦一次。', submodule),
  taskOldSubmodule: (submodule: string) => sentence(name => `${onThisMac}工作資料夾的子模組 \`${name}\` 資料不完整，看不到專案在用它，設定卻還記著，`
    + `${notStarted}確定不用了，${forget(submodule, command => command + ' ')}再交辦；還在用請找技術人員。`, submodule),
  taskHead,
};

// ---- The look when a run starts ----------------------------------------------------------------------------------
export interface LinkCheck {
  /** Real places that a protected name leads to. No tool writes there. */
  places: readonly string[];
  /** By their full path, there already or not: what no tool writes in the folders git keeps its data in. */
  git: readonly string[];
  /** For commands: a reserved name next to each link, so that the folder with the link stays where it is. */
  pins: readonly string[];
  /** Authorized folders that this run may not write to, whatever their settings say, now or later in the run. */
  closed: readonly string[];
  /** For the person: why a folder is read only this time. */
  notices: readonly string[];
  /** For the folders' read/write log. */
  notes: readonly FolderLogNote[];
  /** For the person: why the run does not start at all. */
  refusal?: string;
}

interface Root { path: string; folder: StoredFolder | null }
/** A protected name, or a link below one: the folder it is in and where in that folder. */
interface Place { root: Root; at: string }
class NoRun extends Error {}

/** The one place outside a run's folders where a command can make and change files: its temporary folders. */
const temporary = /^(?:\/private)?\/tmp\/claude(?:$|[/-])/i;
/** Other spellings of places that a Mac has: `realpath` keeps them, so they cannot be compared with the folders. */
const otherSpelling = /^\/(?:System\/Volumes\/Data|\.nofollow|\.resolve|\.vol)(?:$|\/)/i;
/** The sandbox reads these characters in a path as a pattern. */
const pattern = /[[\]*?]/;

export interface LinkCheckInput {
  cwd: string;
  folders?: { list: readonly StoredFolder[]; agent: AgentKind } | undefined;
  limitMs?: number | undefined;
  /** Tests: the clock. */
  now?: () => number;
}

/** Finds the protected names in the task folder and in every authorized folder this agent may use, also the read-only
 *  ones, and where the links there lead. It follows no other link, and does not look in node_modules or .git/objects. */
export async function checkLinks({ cwd, folders, limitMs = linkCheckMs, now = () => performance.now() }: LinkCheckInput): Promise<LinkCheck> {
  const task: Root = { path: await realpath(cwd), folder: null };
  const roots: Root[] = [task];
  const list = folders?.list ?? [];
  const notUsable = folders ? closedToAgent(list, folders.agent) : [];
  for (const folder of list) {
    if (notUsable.includes(folder.path) || otherSpelling.test(folder.path)) continue;
    try {
      if (await realpath(folder.path) === folder.path) roots.push({ path: folder.path, folder });
    } catch { /* gone: not looked at, so not written to when it comes back */ }
  }
  const writableOutside = (path: string) => !smallest(roots, path) && temporary.test(path);

  const places = new Set<string>();
  const git = new Set([join(task.path, '.git'), join(task.path, 'HEAD')]);
  const pins = new Set<string>();
  const notices = new Set<string>();
  const notes: FolderLogNote[] = [];
  // A folder that was not looked at is closed too, and one in a spelling that no place can be compared with.
  const closed = new Set(list.map(folder => folder.path).filter(path => !roots.some(root => root.path === path)));
  const writes = (folder: StoredFolder) => folder.access === 'read_write';
  function close(root: Root, file: string, reason: string) {
    if (!root.folder || closed.has(root.path)) return;
    closed.add(root.path);
    notes.push({ folder_id: root.folder.id, action: 'blocked', file: cutText(file, 1024) || '.', warning: null, reason });
  }
  let allClosed = false;
  function closeAll(notice: string, reason: string) {
    if (allClosed) return; // one reason is enough to read
    allClosed = true;
    if (list.some(folder => writes(folder) && !notUsable.includes(folder.path))) notices.add(notice);
    for (const root of roots) close(root, '', reason);
  }
  /** Closes every folder that one of `passed` lies in. `named`: what the person reads instead of the place. */
  function closeOnTheWay(passed: readonly string[], kind: Unsure, link: Place, named = link.at) {
    const touched = new Set(passed.map(path => smallest(roots, path)).filter(root => root !== undefined));
    const ofGit = kind === 'git' || kind === 'submodule' || kind === 'old submodule';
    if (link.root === task) {
      if (kind === 'submodule') throw new NoRun(texts.taskSubmodule(named));
      if (kind === 'old submodule') throw new NoRun(texts.taskOldSubmodule(named));
      throw new NoRun(ofGit ? texts.taskGit(link.at) : texts.taskLink(link.at));
    }
    // The task folder is not an authorized folder either.
    if (touched.has(task)) throw new NoRun((ofGit ? texts.gitMoves : texts.outside)(link.root.folder?.name ?? '', link.at));
    for (const root of touched) {
      if (!root.folder || closed.has(root.path)) continue;
      if (writes(root.folder)) {
        notices.add(root === link.root ? texts.closed(kind, root.folder.name, named)
          : texts.closedByOther(kind, root.folder.name, link.root.folder?.name ?? '', link.at));
      }
      close(root, root === link.root ? link.at : '', `protected link: ${kind}`);
    }
  }

  const queue: { dir: string; from: Place | null }[] = [];
  /** One link: a protected name, one below it, or (`children`) `.git` in front of the names it would hold. */
  async function link(path: string, from: Place, children: readonly string[] = []) {
    const dir = dirname(path);
    const root = smallest(roots, dir);
    const here: Place = root ? { root, at: relative(root.path, path) } : from;
    if (root) {
      const pin = join(dir, reservedName);
      if (await lstat(pin).then(() => true, () => false)) {
        const at = relative(root.path, pin);
        if (root === task) throw new NoRun(texts.taskReserved(at));
        closeAll(texts.reserved(root.folder?.name ?? '', at), 'reserved name in use');
      }
      if (!pattern.test(pin)) pins.add(pin);
    }
    const { steps, end, there } = await walkPath(dir, basename(path));
    const passed = [path, ...steps.map(step => step.path), ...(end === null ? [] : [end])];
    if (passed.some(writableOutside)) {
      throw new NoRun(here.root === task ? texts.taskOutside(here.at) : texts.outside(here.root.folder?.name ?? '', here.at));
    }
    if (passed.some(each => otherSpelling.test(each))) {
      throw new NoRun(here.root === task ? texts.taskLink(here.at) : texts.unsure(here.root.folder?.name ?? '', here.at));
    }
    const ends = end === null ? [] : children.length > 0 ? children.map(child => join(end, child)) : [end];
    for (const each of ends) {
      // Not listed: a place outside every folder, where nothing can write anyway (such as /dev/null), and a path
      // that the sandbox would read as a pattern; the folder with that one is closed below.
      const counts = roots.some(({ path: folder }) => within(folder, each) || within(each, folder));
      if (counts && !pattern.test(each)) places.add(each);
    }
    const more = steps.slice(1).some(step => step.link && smallest(roots, step.path) !== undefined);
    // A folder that the way goes into and out of again: nothing keeps it where it is, unless the place or the link is in it.
    const around = steps.some(step => !step.link && smallest(roots, step.path) !== undefined
      && !within(step.path, path) && !(end !== null && within(step.path, end)));
    // The place itself is not listed then, so the folders in it are closed as well.
    const inPattern = end !== null && pattern.test(end) ? roots.filter(each => within(end, each.path)).map(each => each.path) : [];
    const label = { root: here.root, at: join(here.at, children[0] ?? '') };
    if (end === null || pattern.test(end) || pattern.test(dir)) closeOnTheWay([...passed, ...inPattern, from.root.path], 'unclear', label);
    else if (!there) closeOnTheWay(passed, 'missing', label);
    else if (children.length > 0) closeOnTheWay(passed, 'unclear', here); // also straight to a place: it can be replaced
    else if (more) closeOnTheWay(passed, 'through', label);
    else if (around) closeOnTheWay(passed, 'around', label);
    if (!there) return;
    for (const each of ends) {
      const found = await lstat(each).catch(() => null);
      if (found?.isSymbolicLink()) await link(each, here);
      else if (found?.isDirectory()) queue.push({ dir: each, from: here });
    }
  }

  const gitNames = protectedMetadata.filter(name => name.startsWith('.git/')).map(name => name.slice('.git/'.length));
  const gitFolders = new Set<string>();
  /** Not listed: a place outside every folder, where nothing can write anyway. */
  function keep(path: string) {
    if (roots.some(({ path: folder }) => within(folder, path) || within(path, folder))) git.add(path);
  }
  /** What such a file says. One that is there and cannot be read closes its folder. */
  async function read(file: string, from: Place) {
    try {
      return await gitText(file);
    } catch {
      closeOnTheWay([file], 'git', from);
      return null;
    }
  }
  /** Where a `.git` file or `commondir` leads: a folder with git's data, or null when none is there. */
  async function follow(file: string, value: string, from: Place) {
    const { steps, end, there } = await walkWritten(dirname(file), value);
    const passed = [...steps.map(step => step.path), ...(end === null ? [file] : [end])];
    const moves = passed.some(writableOutside);
    if (moves || passed.some(path => otherSpelling.test(path))) {
      const say = moves ? texts.gitMoves : texts.gitUnsure;
      throw new NoRun(from.root === task ? texts.taskGit(from.at) : say(from.root.folder?.name ?? '', from.at));
    }
    const inRoots = steps.filter(step => smallest(roots, step.path) !== undefined);
    // Straight to a folder that is there: nothing on the way can be replaced, because the names in that folder are listed.
    const straight = end !== null && there && inRoots.every(step => !step.link && (within(step.path, end) || within(step.path, file)));
    // Nothing there, in a place outside every folder: no command can make it.
    if (!straight && passed.some(path => smallest(roots, path) !== undefined)) closeOnTheWay(passed, 'git', from);
    if (end === null || !there) return null;
    await repository(end, from);
    return end;
  }
  /** One folder with git's data. The names that say where git finds its settings and hooks are not written there. */
  async function repository(dir: string, from: Place) {
    if (gitFolders.has(dir)) return;
    gitFolders.add(dir);
    if (gitFolders.size > gitFoldersMax) return; // look() stops
    for (const name of gitNames) keep(join(dir, name));
    const common = await read(join(dir, 'commondir'), from);
    const settings = common === null ? dir : await follow(join(dir, 'commondir'), withoutLineEnd(common), from);
    if (settings !== null) configs.push({ dir, list: join(settings, 'config'), from });
  }
  /** Read last: a submodule that `.gitmodules` names as well gets the sentence that says how to clone it. */
  const configs: { dir: string; list: string; from: Place }[] = [];
  /** The submodules that `list` names, of the repository in `dir`. git takes a folder that is already in `modules` as it is. */
  async function submodules(dir: string, list: string, from: Place, kind: GitUnsure) {
    const modules = join(dir, 'modules');
    const found = await lstat(modules).catch((problem: unknown) => (problem as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined);
    if (found === null) {
      keep(modules);
      return;
    }
    const root = smallest(roots, dir);
    if (!root) return;
    for (const name of submoduleNames(await read(list, from) ?? '')) {
      const at = join(modules, name);
      const { steps, end, there } = await walkWritten(dir, 'modules' + sep + name);
      if (there && end !== null && end !== modules && within(modules, end) && !steps.some(step => step.link) && await holdsRepository(at)) continue;
      const linked = steps.some(step => step.link);
      if (linked) closeOnTheWay([modules], 'git', { root, at: relative(root.path, modules) });
      else closeOnTheWay([modules], kind, { root, at: relative(root.path, dir) || 'HEAD' }, name);
      return;
    }
  }

  function notRead(dir: string, from: Place | null, problem: unknown) {
    const root = smallest(roots, dir);
    const moved = ['ENOENT', 'ENOTDIR'].includes((problem as NodeJS.ErrnoException).code ?? '');
    if (root === task) throw new NoRun(moved ? texts.taskUnfinished : texts.taskUnread(relative(task.path, dir)));
    if (root) closeAll(moved ? texts.unfinished : texts.unread(root.folder?.name ?? '', relative(root.path, dir)), 'not checked');
    else if (from) closeOnTheWay([from.root.path], 'unclear', from);
  }

  /** Something named `.git` that is no link, next to the `.gitmodules` of its work tree. */
  async function dotGit(path: string, isFolder: boolean, from: Place) {
    let data: string | null = path;
    if (!isFolder) {
      keep(path);
      const value = gitdirOf(await read(path, from) ?? '');
      data = value === null ? null : await follow(path, value, from);
    }
    if (data !== null) await submodules(data, join(dirname(path), '.gitmodules'), from, 'submodule');
  }

  // In a protected folder every link counts, so a look there also stands for the ordinary one.
  const seen = new Set<string>();
  const seenProtected = new Set<string>();
  const deadline = now() + limitMs;
  /** False when the time is up. */
  async function look(top: Root) {
    queue.push({ dir: top.path, from: null });
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { dir, from } = next;
      if (seenProtected.has(dir) || (!from && seen.has(dir))) continue;
      (from ? seenProtected : seen).add(dir);
      if (now() >= deadline) return false;
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (problem) {
        notRead(dir, from, problem);
        continue;
      }
      const root = smallest(roots, dir);
      const holds = (name: string) => entries.some(entry => plainName(entry.name) === name);
      const inGit = plainName(basename(dir)) === '.git' || (holds('head') && await holdsRepository(dir));
      if (inGit && root) await repository(dir, { root, at: relative(root.path, dir) || 'HEAD' });
      if (gitFolders.size > gitFoldersMax) return false;
      for (const entry of entries) {
        const path = join(dir, entry.name);
        const name = plainName(entry.name);
        const held = from ?? (root && (inProtectedMetadata(root.path, path) || (inGit && gitNames.includes(name)))
          ? { root, at: relative(root.path, path) } : null);
        if (name === '.git' && root && !entry.isSymbolicLink()) await dotGit(path, entry.isDirectory(), { root, at: relative(root.path, path) });
        if (entry.isSymbolicLink()) {
          if (now() >= deadline) return false; // one folder can hold many
          if (held) await link(path, held);
          else if (name === '.git' && root) await link(path, { root, at: relative(root.path, path) }, gitNames);
        } else if (entry.isDirectory() && name !== 'node_modules' && !(name === 'objects' && plainName(basename(dir)) === '.git')) {
          queue.push({ dir: path, from: held });
        }
      }
    }
    return gitFolders.size <= gitFoldersMax;
  }

  try {
    if (await lstat(join(task.path, 'HEAD')).then(() => true, () => false)) throw new NoRun(texts.taskHead);
    if (!await look(task)) throw new NoRun(texts.taskUnfinished);
    for (const root of roots.slice(1)) {
      if (await look(root)) continue;
      closeAll(texts.unfinished, 'not checked');
      break;
    }
    for (const { dir, list: file, from } of configs) await submodules(dir, file, from, 'old submodule');
  } catch (problem) {
    if (!(problem instanceof NoRun)) throw problem;
    return { places: [], git: [], pins: [], closed: list.map(folder => folder.path), notices: [], notes: [], refusal: problem.message };
  }
  return { places: [...places], git: [...git], pins: [...pins], closed: [...closed], notices: [...notices], notes };
}

// ---- A file tool's write -----------------------------------------------------------------------------------------
/** The log's reason for a folder that is read only for this run. */
export const closedThisRun = 'read only for this task';

export interface WriteCall {
  /** The path as the tool got it, absolute, and the real path it leads to. */
  written: string;
  target: string;
  /** The folder that covers `target` now: the task folder, or an authorized one. */
  folder: string;
  /** The task folder and the authorized folders as they are now. */
  roots: readonly string[];
  /** The authorized folders as they were when the run started. */
  started: readonly string[];
  check: LinkCheck | undefined;
}

/** Why a file tool may not write there, or null. It also reads the way there: a link made after the run started is in
 *  no list, and the real path does not show the protected name that led to it. */
export async function writeRefusal({ written, target, folder, roots, started, check }: WriteCall) {
  if (inProtectedMetadata(folder, target)) return 'protected metadata';
  // The folder it was in when the run started, too: a folder taken away since does not open what was closed.
  const before = smallest(started.map(path => ({ path })), target)?.path;
  if (check?.closed.some(path => path === folder || path === before)) return closedThisRun;
  if (check && [...check.places, ...check.git].some(path => within(path, target))) return 'protected metadata';
  const folders = roots.map(path => ({ path }));
  for (const { path, link } of (await walkPath(sep, written)).steps) {
    // Names count from the folder on, so a folder may itself lie in one with a protected name.
    if (!link && roots.some(root => within(path, root) && within(root, target))) continue;
    const root = smallest(folders, path);
    if (root && (inProtectedMetadata(root.path, path) || (link && plainName(basename(path)) === '.git'))) return 'protected metadata';
  }
  return null;
}
