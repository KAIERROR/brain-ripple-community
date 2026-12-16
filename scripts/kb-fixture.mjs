import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const vault = new URL('../fixtures/kb-vault', import.meta.url).pathname;
const git = (args, options = {}) => execFileSync('git', args, { cwd: vault, stdio: 'pipe', ...options }).toString().trim();

if (!existsSync(vault + '/.git')) {
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'fixture@brain-ripple.test']);
  git(['config', 'user.name', 'KB fixture']);
  git(['add', '-A']);
  git(['commit', '-m', 'kb fixture: initial vault']);
  console.log('kb fixture: created ' + vault);
}
console.log('kb fixture head: ' + git(['rev-parse', 'HEAD']));
