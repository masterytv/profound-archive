/**
 * Builds the G4 blind-marking sheet for one fingerprint pilot arm (PLAN.md §5.3 gates, §5.4 tolerant calibration).
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/identity-linking/fingerprint/blind-sheet.ts [runId]
 *
 * Part A: a seeded sample of 50 fingerprints of told readings (own / reading / retelling, valid), at most one per video.
 * Part B: every tolerant quote placement of the run, with the transcript words it was placed on.
 *
 * Read-only: selects il_readings, il_quotes and nde_vids through the guarded client; writes nothing to the database.
 * Everything it writes is person-level and goes to scripts/identity-linking/out/g4/blind/<runId>/ (gitignored): the
 * sheet items, the answer key (item -> reading / quote) and a marker pack (marker/: the items in chunks, plus per item
 * the transcript and, for Part A, the title, channel and description the fingerprint model saw). Nothing here is
 * committed output.
 */
import { createHash } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createIlClient, selectAllBy } from './lib/il-db';
import { pickTranscript, TOLD } from './lib/fingerprint';
import { bestPlaces, prepare, tokensOf } from './lib/quotes';
import { normalize } from '../../book-tally/lib/quote';

export const BLIND_SEED = 'il-fp-blind-v1';
export const PART_A_SIZE = 50;
const CONTEXT_WORDS = 15;
const BLIND = join(__dirname, '..', 'out', 'g4', 'blind');
const A_PER_DOC = 10;
const B_PER_DOC = 23;

const rankKey = (...parts: Array<string | number>) => createHash('sha256').update([BLIND_SEED, ...parts].join(':')).digest('hex');

interface Reading { id: number; video_id: string; speaker_idx: number; label: string; valid: boolean; stated_name: string | null; name_source: string | null; fingerprint: any }
interface Quote { id: number; owner_id: number; field: string; quote: string; word_edits: number | null; norm_offset: number | null }
interface Video { videoId: string; title: string | null; channelName: string | null; description?: string | null; [k: string]: unknown }

/** Seeded order of (reading, fingerprint index) units; first `n` with distinct videos. */
export function sampleFingerprints(readings: Reading[], n = PART_A_SIZE): Array<{ r: Reading; fp: number }> {
  const units: Array<{ r: Reading; fp: number; k: string }> = [];
  for (const r of readings) {
    if (!r.valid || !TOLD.has(r.label)) continue;
    const fps = (r.fingerprint?.fingerprints ?? []) as unknown[];
    fps.forEach((_, i) => units.push({ r, fp: i, k: rankKey('A', r.id, i) }));
  }
  units.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  const seen = new Set<string>();
  const out: Array<{ r: Reading; fp: number }> = [];
  for (const u of units) {
    if (out.length >= n) break;
    if (seen.has(u.r.video_id)) continue;
    seen.add(u.r.video_id);
    out.push({ r: u.r, fp: u.fp });
  }
  return out;
}

const q = (s: unknown) => (typeof s === 'string' && s.trim() ? ` "${s.trim()}"` : ' (no verified quote)');
const esc = (s: unknown) => String(s ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
const ytLink = (v: Video | undefined, id: string) => `[${esc(v?.title ?? id)}](https://www.youtube.com/watch?v=${id})${v?.channelName ? ` · ${esc(v.channelName)}` : ''}`;

export function itemA(no: string, r: Reading, fpIdx: number, v: Video | undefined): string {
  const f = r.fingerprint ?? {};
  const fp = (f.fingerprints ?? [])[fpIdx] ?? {};
  const facts = fp.facts ?? {};
  const L: string[] = [];
  L.push(`### ${no}`, '', ytLink(v, r.video_id), '');
  const name = r.stated_name ? `${r.stated_name} (${r.name_source ?? 'none'})` : 'no name given';
  L.push(`**Person:** ${esc(f.who)}. Name: ${esc(name)}. Told as: ${r.label}.`, '');
  L.push(`**Summary:** ${esc(fp.summary)}`, '');
  const factBits: string[] = [];
  if (facts.gender) factBits.push(`gender ${facts.gender.value}${facts.gender.value !== 'not_stated' ? q(facts.gender.quote) : ''}`);
  if (facts.cause_category) factBits.push(`cause category ${facts.cause_category}`);
  for (const s of facts.stated ?? []) factBits.push(`${s.kind}: ${esc(s.value)}${q(s.quote)}`);
  L.push(`**Facts:** ${factBits.length ? factBits.map(esc).join('; ') : 'none'}`, '');
  const list = (title: string, xs: any[] | undefined, fmt: (x: any) => string) => {
    if (!xs || xs.length === 0) { L.push(`**${title}:** none`, ''); return; }
    L.push(`**${title}:**`, '');
    for (const x of xs) L.push(`- ${esc(fmt(x))}`);
    L.push('');
  };
  list('Met', fp.met, (m) => `${m.category}${m.relation ? `, ${m.relation}` : ''}${m.name ? `, ${m.name}` : ''}:${q(m.quote)}`);
  list('Distinctive details', fp.distinctive, (d) => `${d.detail} (${d.rarity}):${q(d.quote)}`);
  list('Identity clues', fp.identity_clues, (c) => `${c.kind}: ${c.value ?? c.detail ?? ''}${q(c.quote)}`);
  const o = f.other_ndes_mentioned;
  L.push(`**Other NDEs mentioned:** ${o?.count ?? 0}${o?.description ? `: ${esc(o.description)}` : ''}`, '');
  L.push(siblingLine(f.fingerprints ?? [], fpIdx), '');
  return L.join('\n');
}

/** A person who tells several NDEs gets one fingerprint each; the sheet shows one, so the marker is told of the others
 *  ("Other NDEs mentioned" counts only NDEs mentioned but not told). */
export function siblingLine(fps: Array<{ nde_label?: string }>, fpIdx: number): string {
  const others = fps.map((x, i) => ({ l: esc(x?.nde_label ?? '?'), i })).filter((x) => x.i !== fpIdx).map((x) => x.l);
  return `**Fingerprints of this person in this video:** ${fps.length} (this is number ${fpIdx + 1}${others.length ? `; the other${others.length > 1 ? 's' : ''}: ${others.join(', ')}` : ''}).`;
}

/** Original transcript words aligned to normalised tokens, so a placement can be shown with its punctuation. */
export function alignWords(text: string, normalized: string): { words: string[]; tokWord: number[] } | null {
  const words = text.split(/\s+/).filter(Boolean);
  const toks: string[] = [];
  const tokWord: number[] = [];
  words.forEach((w, i) => { const n = normalize(w); if (n) for (const t of n.split(' ')) { toks.push(t); tokWord.push(i); } });
  return toks.join(' ') === normalized ? { words, tokWord } : null;
}

export function itemB(no: string, quote: Quote, text: string, v: Video | undefined, videoId: string): string {
  const p = prepare(text);
  const toks = tokensOf(p.nt);
  const k = toks.findIndex((t) => t.at === quote.norm_offset);
  const L = [`### ${no}`, '', ytLink(v, videoId), '', `**Quote given:** "${esc(quote.quote)}"`, ''];
  if (k < 0) { L.push('**Transcript at the placement:** could not be shown (offset not on a word).', ''); return L.join('\n'); }
  const raw = normalize(quote.quote).split(' ').filter(Boolean);
  const win = toks.slice(k, k + raw.length + 6);
  const best = bestPlaces(raw, win);
  const place = best.places.find(([from]) => from === 0) ?? best.places[0] ?? [0, Math.min(raw.length, win.length) - 1];
  const from = k + place[0], to = k + place[1];
  const lo = Math.max(0, from - CONTEXT_WORDS), hi = Math.min(toks.length - 1, to + CONTEXT_WORDS);
  const al = alignWords(text, p.nt.normalized);
  let shown: string;
  if (al) {
    const wFrom = al.tokWord[from], wTo = al.tokWord[to], wLo = al.tokWord[lo], wHi = al.tokWord[hi];
    const part = (a: number, b: number) => al.words.slice(a, b + 1).join(' ');
    shown = `${wLo > 0 ? '... ' : ''}${esc(part(wLo, wFrom - 1))} **${esc(part(wFrom, wTo))}** ${esc(part(wTo + 1, wHi))}${wHi < al.words.length - 1 ? ' ...' : ''}`;
  } else {
    const part = (a: number, b: number) => toks.slice(a, b + 1).map((t) => t.t).join(' ');
    shown = `... ${part(lo, from - 1)} **${part(from, to)}** ${part(to + 1, hi)} ... (lowercase, as the checker reads it)`;
  }
  L.push(`**Transcript at the placement:** ${shown.replace(/\s+/g, ' ')}`, '');
  return L.join('\n');
}

async function main() {
  const runId = process.argv[2] ?? 'il-fp-pilot-low-v3';
  const db = createIlClient();
  const readings = await selectAllBy<Reading>(db, 'il_readings', 'id, video_id, speaker_idx, label, valid, stated_name, name_source, fingerprint', (x) => x.eq('run_id', runId), 'id');
  if (readings.length === 0) throw new Error(`no readings for ${runId}`);
  const byId = new Map(readings.map((r) => [r.id, r]));
  const ids = readings.map((r) => r.id);
  const quotes: Quote[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    quotes.push(...await selectAllBy<Quote>(db, 'il_quotes', 'id, owner_id, field, quote, word_edits, norm_offset',
      (x) => x.eq('owner_table', 'il_readings').eq('match', 'tolerant').in('owner_id', chunk), 'id'));
  }
  quotes.sort((a, b) => (rankKey('B', a.id) < rankKey('B', b.id) ? -1 : 1));

  const partA = sampleFingerprints(readings);
  const videoIds = [...new Set([...partA.map((u) => u.r.video_id), ...quotes.map((x) => byId.get(x.owner_id)!.video_id)])];
  const videos = new Map<string, Video>();
  for (let i = 0; i < videoIds.length; i += 20) {
    const { data, error } = await db.from('nde_vids')
      .select('videoId, title, channelName, description, subtitles_punctuated, subtitles_cleaned, subtitles').in('videoId', videoIds.slice(i, i + 20));
    if (error) throw new Error(`read nde_vids failed: ${error.message}`);
    for (const v of (data ?? []) as Video[]) videos.set(v.videoId, v);
  }

  const OUT = join(BLIND, runId);
  mkdirSync(OUT, { recursive: true });
  const key: Record<string, unknown> = { runId, seed: BLIND_SEED, builtAt: new Date().toISOString(), partA: {}, partB: {} };
  const aItems = partA.map((u, i) => {
    const no = `A${String(i + 1).padStart(2, '0')}`;
    (key.partA as any)[no] = { readingId: u.r.id, fingerprintIdx: u.fp, videoId: u.r.video_id, label: u.r.label };
    return itemA(no, u.r, u.fp, videos.get(u.r.video_id));
  });
  const bItems = quotes.map((x, i) => {
    const no = `B${String(i + 1).padStart(2, '0')}`;
    const r = byId.get(x.owner_id)!;
    const v = videos.get(r.video_id);
    const t = v ? pickTranscript(v as Record<string, unknown>) : null;
    (key.partB as any)[no] = { quoteId: x.id, readingId: r.id, field: x.field, wordEdits: x.word_edits, videoId: r.video_id };
    return t ? itemB(no, x, t.text, v, r.video_id) : `### ${no}\n\n(transcript missing)\n`;
  });
  writeFileSync(join(OUT, 'partA.json'), JSON.stringify(aItems, null, 1));
  writeFileSync(join(OUT, 'partB.json'), JSON.stringify(bItems, null, 1));
  writeFileSync(join(OUT, 'key.json'), JSON.stringify(key, null, 1));
  const pack = writeMarkerPack(join(OUT, 'marker'), aItems, bItems, key, videos);
  const fields = quotes.reduce<Record<string, number>>((m, x) => { const f = /start_quote/.test(x.field) ? 'start' : /name_quote/.test(x.field) ? 'name' : 'evidence'; m[f] = (m[f] ?? 0) + 1; return m; }, {});
  console.log(JSON.stringify({ runId, readings: readings.length, partA: aItems.length, partAWords: aItems.join(' ').split(/\s+/).length,
    partALabels: partA.reduce<Record<string, number>>((m, u) => { m[u.r.label] = (m[u.r.label] ?? 0) + 1; return m; }, {}),
    partB: bItems.length, partBByKind: fields, partBWords: bItems.join(' ').split(/\s+/).length, pack, out: OUT }, null, 1));
}

/** Chunks of `n` items, joined as one markdown sheet each. */
export function chunkDocs(items: string[], n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n).join('\n\n'));
  return out;
}

/** What a marker reads: the item sheets in chunks, the transcript per item, and for Part A what the model saw besides it. */
function writeMarkerPack(dir: string, aItems: string[], bItems: string[], key: any, videos: Map<string, Video>) {
  mkdirSync(join(dir, 'transcripts'), { recursive: true });
  mkdirSync(join(dir, 'descriptions'), { recursive: true });
  chunkDocs(aItems, A_PER_DOC).forEach((d, i) => writeFileSync(join(dir, `docA${i + 1}.md`), d));
  chunkDocs(bItems, B_PER_DOC).forEach((d, i) => writeFileSync(join(dir, `docB${i + 1}.md`), d));
  let missing = 0, emptyDescriptions = 0, transcriptWords = 0;
  for (const [item, k] of [...Object.entries(key.partA), ...Object.entries(key.partB)] as Array<[string, any]>) {
    const v = videos.get(k.videoId);
    const t = v ? pickTranscript(v as Record<string, unknown>) : null;
    if (!t) { missing++; continue; }
    transcriptWords += t.text.split(/\s+/).length;
    writeFileSync(join(dir, 'transcripts', `${item}.txt`), t.text);
  }
  for (const [item, k] of Object.entries(key.partA) as Array<[string, any]>) {
    const v = videos.get(k.videoId);
    const d = String(v?.description ?? '').trim();
    if (!d) emptyDescriptions++;
    writeFileSync(join(dir, 'descriptions', `${item}.txt`), [`Title: ${v?.title ?? ''}`, `Channel: ${v?.channelName ?? ''}`, 'Description:', d || '(none)'].join('\n'));
  }
  return { missing, emptyDescriptions, transcriptWords };
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
