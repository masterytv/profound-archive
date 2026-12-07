// Builds load-<name>.sql from <name>.json: one INSERT ... json_populate_recordset per table, explicit column lists.
// Test rows are synthetic (no transcripts). Used only against a THROWAWAY local Postgres cluster.
const fs = require('fs');
const order = ['rt_runs', 'rt_snapshot', 'rt_prompts', 'rt_raw_responses', 'rt_segments', 'rt_details', 'rt_alignments'];
const cols = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
for (const name of ['main', 'main-flawed']) {
  const t = JSON.parse(fs.readFileSync(__dirname + '/' + name + '.json', 'utf8'));
  let sql = 'BEGIN;\n';
  for (const tbl of order) {
    const rows = t[tbl] || [];
    if (!rows.length) continue;
    const real = new Set(cols[tbl]);
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((k) => real.has(k));
    const sorted = tbl === 'rt_runs' ? [...rows].sort((a, b) => (a.stage === 'S0' ? -1 : 0) - (b.stage === 'S0' ? -1 : 0)) : rows;
    const list = keys.map((k) => '"' + k + '"').join(', ');
    sql += 'INSERT INTO public.' + tbl + ' (' + list + ') SELECT ' + list + ' FROM json_populate_recordset(NULL::public.' + tbl + ', $J$' + JSON.stringify(sorted) + '$J$);\n';
    sql += '\\echo ' + name + ' ' + tbl + ': ' + rows.length + ' rows inserted\n';
  }
  sql += 'COMMIT;\n';
  fs.writeFileSync(__dirname + '/load-' + name + '.sql', sql);
}
