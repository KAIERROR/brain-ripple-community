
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

export function folderOwner(folder: string, members: readonly FolderMember[]) {
  const name = flat(folder);
  const runs = englishRuns(folder);
  const owners = members.filter((member) => {
    const person = flat(member.name);
    const mailbox = flat(member.email.split('@')[0]);
    return (hasChinese.test(person) ? person.length >= 2 && name.includes(person) : person.length >= 3 && runs.has(person))
      || (mailbox.length >= 3 && runs.has(mailbox));
  });
  return {
    looksPersonal: owners.length > 0 || chineseWords.some((word) => name.includes(word))
      || englishWords.some((word) => runs.has(word)),
    ownerId: owners.length === 1 ? owners[0].id : null,
  };
}
