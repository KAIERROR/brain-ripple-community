const files = import.meta.glob<string>('./art/*.webp', { query: '?url', import: 'default', eager: true });

/** Avatar code → the address of its picture. */
export const avatarArt: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(files)
  .map(([path, url]) => [path.replace(/^.*\/|\.webp$/g, ''), url]));
