// The Conda and Mamba settings patterns, listed here and not taken from sandbox.ts: a test that takes them out of the
// settings to compare must notice when one of them is renamed there.
import { join } from 'node:path';

const names = ['.condarc', 'condarc', 'condarc.d', '.mambarc'];
/** Each settings name in an installation and in each of its environments. */
const inInstallations = (places: readonly string[]) =>
  places.flatMap((place) => names.flatMap((name) => [join(place, name), join(place, 'envs', '*', name)]));

export const configPatternCount = 44;
export const configPatterns = (home: string) => [
  '/etc/conda', '/private/etc/conda',
  ...inInstallations(['/opt/*', '/opt/homebrew/*', '/usr/local/*', '/opt/homebrew/Caskroom/*/base', '/usr/local/Caskroom/*/base']),
  join(home, '.pyenv', 'versions', '*', '.mambarc'), join(home, '.pyenv', 'versions', '*', 'envs', '*', '.mambarc'),
];

/** One more group of patterns, only to time a longer list: for a made-up folder that the test makes itself. */
export const morePatternCount = 8;
export const morePatterns = (folder: string) => inInstallations([join(folder, '*')]);

/** What each settings name is in a made-up installation: condarc.d is a folder, the others are files. */
export const configNames: readonly string[] = names;
