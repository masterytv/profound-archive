/** Folders shared by the dup-check scripts (see README.md). */
import path from 'path';

/** Where the S1 outputs live (default scripts/retelling-study/out). */
export const OUT = path.resolve(process.env.RT_OUT_DIR || path.join(__dirname, '..', 'out'));
/** Where these scripts read and write their working files (default out/dupcheck-work; gitignored). */
export const WORK = path.resolve(process.env.DUPCHECK_WORK || path.join(OUT, 'dupcheck-work'));
