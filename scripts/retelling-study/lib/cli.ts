/** CLI plumbing shared with book-tally (argument parsing, help, entry-point detection). Reused, not copied. */
export {
  CliError, parseCli, helpText, str, isDirectRun, runCli, gitSha,
  type OptDef, type Parsed,
} from '../../book-tally/job1/cli';
