
export interface FolderMember { id: string; name: string; email: string }

const chineseWords = ['個人', '私人', '私密', '日記'];
const englishWords = ['personal', 'private', 'diary', 'journal'];
const hasChinese = /\p{Script=Han}/u;

/** Full width and half width, upper and lower case are the same; spaces and - _ . do not count. */
const flat = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\-_.]/gu, '');

/** The English words of a name and every run of words next to each other ("Amy Chen notes" → amychen, chennotes …),
 *  so that a short name is only found as a word of its own ("Ann" is not in "Planning"). */
function englishRuns(text: string) {
  const words = text.normalize('NFKC').toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  return new Set(words.flatMap((_, from) => words.slice(from).map((__, size) => words.slice(from, from + size + 1).join(''))));
}

/** Chinese puts no space after a name, so "王明哲日記" holds the name of 王明 and is not theirs. A name is only surely whole
 *  between the ends of the folder's name, digits, signs, Latin letters and these words; 和 and 之 also end given names. */
const besideName = '[^\\p{L}]|[a-z]|的|個人|私人|私密|日記|筆記';
const endsBefore = new RegExp(`^(?:$|${besideName})`, 'u');
const startsAfter = new RegExp(`(?:^|${besideName})$`, 'u');

function standsAlone(name: string, person: string) {
  const around = name.split(person);
  return around.slice(1).every((after, index) => startsAfter.test(around[index]) && endsBefore.test(after));
}

/** `looksPersonal` is asked loosely: any member's name in it is enough, and the folder is then the admin's to set.
 *  `ownerId` lets a core member hand it over, so it needs one member only, found by a name or mailbox that is whole. */
export function folderOwner(folder: string, members: readonly FolderMember[]) {
  const name = flat(folder);
  const runs = englishRuns(folder);
  const owners = members.flatMap((member) => {
    const person = flat(member.name);
    const mailbox = flat(member.email.split('@')[0]);
    const inChinese = hasChinese.test(person) && person.length >= 2 && name.includes(person);
    const whole = (inChinese && standsAlone(name, person)) || (!hasChinese.test(person) && person.length >= 3 && runs.has(person))
      || (mailbox.length >= 3 && runs.has(mailbox));
    return inChinese || whole ? [{ id: member.id, whole }] : [];
  });
  return {
    looksPersonal: owners.length > 0 || chineseWords.some((word) => name.includes(word))
      || englishWords.some((word) => runs.has(word)),
    ownerId: owners.length === 1 && owners[0].whole ? owners[0].id : null,
  };
}

