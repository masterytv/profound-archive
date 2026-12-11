/**
 * Where the elements scripts may write. Their files hold quotes and transcript text, so --out must lie inside scripts/retelling-study/out/
 * (gitignored); anything else is refused before a file is written. Symbolic links are resolved, so a link inside out/ cannot lead outside it.
 */
import { existsSync, realpathSync } from 'fs';
import path from 'path';
import { CliError } from '../lib/cli';

export const OUT_ROOT = path.resolve(__dirname, '..', 'out');

function realish(p: string): string {
  let rest = '';
  let cur = path.resolve(p);
  while (!existsSync(cur)) { rest = path.join(path.basename(cur), rest); cur = path.dirname(cur); }
  return path.join(realpathSync(cur), rest);
}

/** The absolute path of `p` when it is inside the out/ folder (and not the folder itself); throws CliError otherwise. */
export function underOut(p: string, root: string = OUT_ROOT): string {
  const abs = realish(p);
  const rel = path.relative(realish(root), abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new CliError(`--out ${p} is outside ${path.relative(process.cwd(), root) || root}: the files hold transcript text and quotes and are only written under that gitignored folder`);
  return abs;
}
