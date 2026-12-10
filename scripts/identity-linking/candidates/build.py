"""G3: free candidate search and the free miss estimate (PLAN.md §4, §10 row G3).

Free and local: reads the cache written by fetch.py, never the network, never the database.
Writes person-level output only to the gitignored scripts/identity-linking/out/g3/ and prints
aggregate counts only (no names, no text).

    python3 scripts/identity-linking/candidates/build.py

Outputs (gitignored):
  out/g3/candidates.jsonl.gz   one row per video pair: video_a < video_b, sources, features
  out/g3/neighbours.json.gz    TF-IDF neighbour lists (with names / names hidden)
  out/g3/reuploads.json        re-upload pairs that meet the Retelling Study duplicate rule
  out/g3/report.json           aggregate counts only (this is what the gate report quotes)
"""
import collections
import difflib
import gzip
import json
import os
import re
import sys
import unicodedata

import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, '..', 'audit'))
import names as N  # noqa: E402
from common import out_dir, wilson  # noqa: E402

OUT = out_dir('g3')
CACHE = os.path.join(OUT, 'cache')

K_LIST = (5, 10, 15, 20)
K_MAX = 20
PER_PERSON_CAP = 2            # PLAN §4: at most 2 of k neighbours per version-0 person
EMPTY_NAMES = {'null', 'unknown', 'anonymous', 'none', 'na', 'n a', 'various', 'multiple'}

# Retelling Study duplicate rule (scripts/retelling-study/lib/config.ts, dedup.ts; PROTOCOL §13)
DUP_SKIP_WORDS, DUP_MIN_BLOCK, DUP_COVERAGE_MIN, DUP_LONG_RUN_MIN, DUP_NGRAM = 500, 5, 0.27, 50, 8
SAMPLE_MOD = 8                # sampled-shingle index: keep 8-grams whose mixed hash is 0 mod 8
BOILERPLATE_DOCS = 50         # a sampled 8-gram in more than this many videos is boilerplate (outros)

RETELL_TITLE = re.compile(r"\b(the story of|read by|narrated|narration|reading of|as told by|tells (his|her|the) "
                          r"(story|nde)|(husband|wife|mother|father|son|daughter|brother|sister|friend|mom|dad)'?s? "
                          r"(nde|near[- ]death|story|experience))\b", re.I)
YT_ID = re.compile(r'(?:youtu\.be/|[?&]v=|/shorts/|/embed/|/live/)([A-Za-z0-9_-]{11})')
TITLE_STOP = set('''the and for with that this from what when where who how was were are you your have has had his her
they them their she him our out into after before about over then than there here just like near death experience
experiences died dies dying heaven hell god jesus light life afterlife story stories nde ndes woman man girl boy
mother father told shown sees saw back came clinically dead minutes hours years part full interview video
podcast episode shocking will what's his/her'''.split())


def load(name):
    with gzip.open(os.path.join(CACHE, name + '.json.gz'), 'rt', encoding='utf-8') as f:
        return json.load(f)


def clean_name(raw):
    core = N.parse_name(raw or '')['core']
    return '' if core in EMPTY_NAMES else (raw or '')


def name_status(raw):
    n = len(N.parse_name(clean_name(raw))['tokens'])
    return 'full' if n >= 2 else ('first' if n == 1 else 'none')


def dup_tokens(text):
    """Retelling Study dupTokens (lib/text.ts): NFKD, drop non-ASCII, lowercase, [a-z0-9']+."""
    a = unicodedata.normalize('NFKD', text or '').encode('ascii', 'ignore').decode().lower()
    return re.findall(r"[a-z0-9']+", a)


def plain_tokens(text):
    return re.findall(r"[a-z0-9]+", unicodedata.normalize('NFKD', text or '').encode('ascii', 'ignore').decode().lower())


class Pairs:
    """Undirected video pairs with their sources and per-source features."""

    def __init__(self):
        self.rows = {}

    def add(self, a, b, source, **feat):
        if a == b:
            return
        key = (a, b) if a < b else (b, a)
        row = self.rows.setdefault(key, {'sources': set(), 'features': {}})
        row['sources'].add(source)
        if feat:
            row['features'].setdefault(source, feat)


def main():
    report = {'run': 'g3-candidates-v1', 'notes': []}
    vids = load('videos')
    meta = {v['videoId']: v for v in vids}
    ids = sorted(meta)
    idx = {v: i for i, v in enumerate(ids)}
    n = len(ids)
    exp_type = {r['video_id']: r['experience_type'] for r in load('analysis')}

    pmap = {r['video_id']: r['person_key'] for r in load('person_map')}
    person = {v: pmap.get(v, 'none:' + v) for v in ids}          # unlinked tellings are their own person
    tellings = collections.defaultdict(list)
    for v in ids:
        tellings[person[v]].append(v)
    profiles = {p['id']: p['full_name'] for p in load('profiles')}

    status = {v: name_status(meta[v]['experiencerFullName']) for v in ids}
    report['tellings'] = {'in_scope': n, 'linked': sum(1 for v in ids if v in pmap),
                          'by_name_status': dict(collections.Counter(status.values())),
                          'persons_v0': len(tellings),
                          'persons_v0_with_2plus': sum(1 for t in tellings.values() if len(t) >= 2),
                          'typed_nde': sum(1 for v in ids if exp_type.get(v) == 'nde')}

    # self-introduced names (verified quote that contains the name)
    intro = {}
    for r in load('name_extractions'):
        if r['valid'] and r['quote_verified'] and r['name_in_quote'] and r['name'] and r['video_id'] in meta:
            intro[r['video_id']] = r['name']
    report['tellings']['verified_self_intro_names'] = len(intro)

    def person_names(p):
        out = set()
        kind, _, rest = p.partition(':')
        if kind == 'profile' and profiles.get(int(rest)):
            out.add(profiles[int(rest)])
        if kind == 'named':
            out.add(rest)
        for v in tellings[p]:
            if clean_name(meta[v]['experiencerFullName']):
                out.add(meta[v]['experiencerFullName'])
            if v in intro:
                out.add(intro[v])
        return {x for x in out if N.parse_name(clean_name(x))['tokens']}

    pnames = {p: person_names(p) for p in tellings}

    # ---------------- TF-IDF over the summaries (source 6), with names and with names hidden ----------------
    name_tokens = set()
    for p, ns in pnames.items():
        for x in ns:
            name_tokens.update(t for t in N.parse_name(x)['tokens'] if len(t) >= 2)
    for p in profiles.values():
        name_tokens.update(t for t in N.parse_name(p or '')['tokens'] if len(t) >= 2)

    cap_word = re.compile(r"\b[A-Z][\w'’-]*")

    def hide_names(text):
        # drop every capitalised word whose plain form is a known name token (the name held out)
        def sub(m):
            toks = N.base_tokens(m.group(0))
            return ' ' if toks and all(t in name_tokens for t in toks) else m.group(0)
        return cap_word.sub(sub, text or '')

    summaries = [meta[v]['analysis_nde_summary'] or '' for v in ids]
    hidden = [hide_names(s) for s in summaries]
    with gzip.open(os.path.join(OUT, 'summaries_hidden.jsonl.gz'), 'wt', encoding='utf-8') as f:
        for v, s in zip(ids, hidden):
            f.write(json.dumps({'videoId': v, 'text': s}) + '\n')
    report['tfidf'] = {'summaries_empty': sum(1 for s in summaries if not s.strip()),
                       'name_tokens_hidden_vocab': len(name_tokens),
                       'mean_chars_removed_by_hiding': round(float(np.mean([len(a) - len(b) for a, b in
                                                                         zip(summaries, hidden)])), 1)}

    def sims(texts):
        vec = TfidfVectorizer(sublinear_tf=True, min_df=2, max_df=0.5, stop_words='english',
                              ngram_range=(1, 2), dtype=np.float32)
        X = vec.fit_transform(texts)
        S = (X @ X.T).toarray()
        np.fill_diagonal(S, -1.0)
        return S

    def neighbours(S, cap=PER_PERSON_CAP, k=K_MAX):
        out = []
        order = np.argsort(-S, axis=1)
        for i in range(n):
            seen = collections.Counter()
            lst = []
            for j in order[i]:
                if S[i, j] <= 0:
                    break
                p = person[ids[j]]
                if seen[p] >= cap:
                    continue
                seen[p] += 1
                lst.append(int(j))
                if len(lst) == k:
                    break
            out.append(lst)
        return out

    S_named = sims(summaries)
    S_hidden = sims(hidden)
    nb_named = neighbours(S_named)
    nb_hidden = neighbours(S_hidden)
    S_embed, nb_embed = load_embedding(ids, neighbours)
    with gzip.open(os.path.join(OUT, 'neighbours.json.gz'), 'wt', encoding='utf-8') as f:
        json.dump({'ids': ids, 'named': nb_named, 'hidden': nb_hidden}, f)

    pairs = Pairs()
    for i, lst in enumerate(nb_named):
        for r, j in enumerate(lst):
            pairs.add(ids[i], ids[j], 'tfidf', rank=r + 1, sim=round(float(S_named[i, j]), 4))
    if nb_embed is not None:
        for i, lst in enumerate(nb_embed):
            for r, j in enumerate(lst):
                pairs.add(ids[i], ids[j], 'embed_summary', rank=r + 1, sim=round(float(S_embed[i, j]), 4))

    def nearest_pair(vs_a, vs_b, S=S_named):
        best = None
        for a in vs_a:
            for b in vs_b:
                if a != b and (best is None or S[idx[a], idx[b]] > best[2]):
                    best = (a, b, float(S[idx[a], idx[b]]))
        return best

    # ---------------- 1. within-person pairs (most similar other telling of the same person) ----------------
    wp = 0
    for p, vs in tellings.items():
        if len(vs) < 2:
            continue
        for v in vs:
            others = [u for u in vs if u != v]
            u = max(others, key=lambda x: (S_named[idx[v], idx[x]], x))
            pairs.add(v, u, 'within_person', sim=round(float(S_named[idx[v], idx[u]]), 4))
    wp = sum(1 for r in pairs.rows.values() if 'within_person' in r['sources'])
    report['within_person'] = {'pairs': wp, 'all_within_person_pairs': sum(len(t) * (len(t) - 1) // 2
                                                                          for t in tellings.values())}

    # ---------------- 2. names, nickname-tolerant ----------------
    by_last, by_canon_first, by_token = (collections.defaultdict(set) for _ in range(3))
    full_names = []                                   # (person, raw name, parsed)
    for p, ns in pnames.items():
        for x in ns:
            q = N.parse_name(x)
            if q['first'] and q['last']:
                full_names.append((p, x, q))
                k_ = len(full_names) - 1
                by_last[q['last']].add(k_)
                by_canon_first[N.canonical_first(q['first'])].add(k_)
                by_token[q['first']].add(k_)
    person_pairs = {}
    for k_, (p, x, q) in enumerate(full_names):
        cand = by_last[q['last']] | by_canon_first[N.canonical_first(q['first'])] | by_token[q['last']]
        for m in cand:
            if m <= k_:
                continue
            p2, x2, _ = full_names[m]
            if p2 == p:
                continue
            rule = N.name_rule(x, x2)
            if rule:
                key = tuple(sorted((p, p2)))
                person_pairs.setdefault(key, set()).add(rule)
    rules_count = collections.Counter()
    for (p, p2), rules in person_pairs.items():
        best = nearest_pair(tellings[p], tellings[p2])
        src = 'nickname' if rules & {'cross_family'} and not rules - {'cross_family'} else 'name'
        pairs.add(best[0], best[1], src, rules=sorted(rules), person_level=True)
        for r in rules:
            rules_count[r] += 1
    report['names'] = {'full_name_person_pairs': len(person_pairs), 'by_rule': dict(rules_count),
                       'cross_family_only': sum(1 for r in person_pairs.values() if r == {'cross_family'})}

    # first-name-only tellings (experiencerFullName or verified self-introduction) against every other person
    first_index = collections.defaultdict(set)        # first-name form -> persons
    for p, ns in pnames.items():
        for x in ns:
            f_ = N.parse_name(x)['first']
            if len(f_) >= 2:
                first_index[f_].add(p)
    all_firsts = sorted(first_index)
    compat_cache = {}

    def compatible_firsts(f_):
        if f_ not in compat_cache:
            compat_cache[f_] = [(g, N.first_compatible(f_, g)) for g in all_firsts if N.first_compatible(f_, g)]
        return compat_cache[f_]

    # Each first-name telling's compatible persons are ranked by their best summary similarity to it (names
    # hidden), so the paid step can take only the top m; every compatible person is still recorded here.
    def stated_firsts(v):
        stated = [x for x in (clean_name(meta[v]['experiencerFullName']), intro.get(v)) if x]
        firsts = {N.parse_name(x)['first'] for x in stated if len(N.parse_name(x)['tokens']) == 1}
        return {f_ for f_ in firsts if len(f_) >= 2}

    def ranked_compatible(v, include_own=False, S=None):
        S = S_hidden if S is None else S
        hits = {}
        for f_ in stated_firsts(v):
            for g, kind in compatible_firsts(f_):
                for q in first_index[g]:
                    if include_own or q != person[v]:
                        hits.setdefault(q, kind)
        scored = []
        for q, kind in hits.items():
            others = [u for u in tellings[q] if u != v]
            if others:
                u = max(others, key=lambda x: (S[idx[v], idx[x]], x))
                scored.append((float(S[idx[v], idx[u]]), q, u, kind))
        scored.sort(key=lambda t: (-t[0], t[1]))
        return scored

    fn_tellings = fn_pairs = 0
    fn_kind = collections.Counter()
    fn_per_telling = []
    fn_at_m = collections.Counter()
    for v in ids:
        if not stated_firsts(v):
            continue
        fn_tellings += 1
        scored = ranked_compatible(v)
        fn_per_telling.append(len(scored))
        for r, (sim, q, u, kind) in enumerate(scored):
            pairs.add(v, u, 'nickname' if kind in ('nickname', 'cross_family') else 'name',
                      first_name=kind, rank_among_compatible=r + 1, sim_hidden=round(sim, 4))
            fn_pairs += 1
            fn_kind[kind] += 1
            for m in (1, 3, 5, 10):
                if r < m:
                    fn_at_m[f'top{m}'] += 1
    report['names']['first_name_tellings'] = fn_tellings
    report['names']['first_name_pairs_all_compatible'] = fn_pairs
    report['names']['first_name_pairs_top_m'] = dict(fn_at_m)
    report['names']['first_name_by_kind'] = dict(fn_kind)
    if fn_per_telling:
        a = np.array(fn_per_telling)
        report['names']['compatible_persons_per_telling'] = {'median': float(np.median(a)),
                                                             'p90': float(np.percentile(a, 90)), 'max': int(a.max())}
    # anchor version: first-name tellings whose one-word name agrees with a name of their own version-0 person (often a
    # one-word profile name: the link and the name agree, but this is weaker than a full name);
    # where does that person rank among all compatible persons (names hidden)?
    fa = collections.Counter()
    fe = collections.Counter()
    for v in ids:
        p = person[v]
        if p.startswith(('none:', 'anon:')) or len(tellings[p]) < 2 or not stated_firsts(v):
            continue
        own_firsts = {N.parse_name(x)['first'] for x in pnames[p] if N.parse_name(x)['first']}
        if not any(N.first_compatible(f_, g) for f_ in stated_firsts(v) for g in own_firsts):
            continue
        fa['anchors'] += 1
        ranks = [r for r, t in enumerate(ranked_compatible(v, include_own=True)) if t[1] == p]
        for m in (1, 3, 5, 10):
            fa[f'found_top{m}'] += int(bool(ranks) and ranks[0] < m)
        if S_embed is not None:
            ranks_e = [r for r, t in enumerate(ranked_compatible(v, include_own=True, S=S_embed)) if t[1] == p]
            for m in (1, 3, 5, 10):
                fe[f'found_top{m}'] += int(bool(ranks_e) and ranks_e[0] < m)
    report['names']['first_name_anchor_rank'] = {
        'anchors': fa['anchors'],
        **{f'top{m}': wilson(fa[f'found_top{m}'], fa['anchors']) for m in (1, 3, 5, 10)}}
    if S_embed is not None:
        report['names']['first_name_anchor_rank_embed'] = {
            'anchors': fa['anchors'],
            **{f'top{m}': wilson(fe[f'found_top{m}'], fa['anchors']) for m in (1, 3, 5, 10)}}

    # ---------------- 3. metadata ----------------
    title_tok = {v: set(t for t in plain_tokens(meta[v]['title']) if len(t) >= 4 and t not in TITLE_STOP) for v in ids}
    df = collections.Counter(t for v in ids for t in title_tok[v])
    by_channel = collections.defaultdict(list)
    for v in ids:
        by_channel[meta[v]['channelName']].append(v)
    meta_kind = collections.Counter()
    name_tok_of = {v: set(t for x in (clean_name(meta[v]['experiencerFullName']), intro.get(v)) if x
                          for t in N.parse_name(x)['tokens'] if len(t) >= 3) for v in ids}
    for ch, vs in by_channel.items():
        for i_, a in enumerate(vs):
            for b in vs[i_ + 1:]:
                if person[a] == person[b]:
                    continue
                shared_name = name_tok_of[a] & name_tok_of[b]
                rare = {t for t in title_tok[a] & title_tok[b] if df[t] <= 5}
                if shared_name:
                    pairs.add(a, b, 'metadata', rule='same_channel_name_token')
                    meta_kind['same_channel_name_token'] += 1
                elif len(rare) >= 2:
                    pairs.add(a, b, 'metadata', rule='same_channel_rare_title_words', n=len(rare))
                    meta_kind['same_channel_rare_title_words'] += 1

    # the title or description names an existing person (full name as consecutive tokens, or with one middle)
    bigram_people = collections.defaultdict(set)
    for p, x, q in full_names:
        bigram_people[(q['first'], q['last'])].add(p)
    desc_hits = collections.defaultdict(set)          # video -> persons named in its title/description
    for v in ids:
        toks = N.base_tokens((meta[v]['title'] or '') + ' \n ' + (meta[v]['description'] or ''))
        found = set()
        for i_ in range(len(toks) - 1):
            found |= bigram_people.get((toks[i_], toks[i_ + 1]), set())
            if i_ + 2 < len(toks):
                found |= bigram_people.get((toks[i_], toks[i_ + 2]), set())
        found.discard(person[v])
        desc_hits[v] = found
    named_in = collections.Counter(p for v in ids for p in desc_hits[v])
    frequent = {p for p, c in named_in.items() if c > 20}   # hosts and channel owners named in many descriptions
    for v in ids:
        for q in desc_hits[v] - frequent:
            best = nearest_pair([v], tellings[q])
            if best:
                pairs.add(best[0], best[1], 'metadata', rule='description_names_person')
                meta_kind['description_names_person'] += 1
    # a video id inside another video's description
    for v in ids:
        for m in set(YT_ID.findall(meta[v]['description'] or '')):
            if m in meta and m != v:
                pairs.add(v, m, 'metadata', rule='video_id_in_description')
                meta_kind['video_id_in_description'] += 1
    retell_flags = [v for v in ids if RETELL_TITLE.search(meta[v]['title'] or '')]
    with open(os.path.join(OUT, 'retelling_title_flags.json'), 'w') as f:
        json.dump(retell_flags, f)
    report['metadata'] = {'pairs_by_rule': dict(meta_kind),
                          'persons_named_in_over_20_descriptions_excluded': len(frequent),
                          'titles_announcing_a_retelling': len(retell_flags)}

    # ---------------- 4. bt_merge_candidates (open) ----------------
    decided = {d['candidate_id'] for d in load('merge_decisions')}
    verdicts = collections.defaultdict(dict)
    for j in sorted(load('merge_judgments'), key=lambda r: r['id']):
        verdicts[j['candidate_id']][j['judge']] = j['verdict']
    vids_of_key = collections.defaultdict(set)
    for r in load('person_links'):
        if r['video_id'] in meta:
            vids_of_key[r['person_key']].add(r['video_id'])
    mc = collections.Counter()
    for c in load('merge_candidates'):
        if c['id'] in decided:
            continue
        mc['open'] += 1
        a_, b_ = sorted(vids_of_key[c['key_a']]), sorted(vids_of_key[c['key_b']])
        if not a_ or not b_:
            mc['open_without_in_scope_video_on_both_sides'] += 1
            continue
        best = nearest_pair(a_, b_)
        if not best:
            mc['same_video_both_sides'] += 1
            continue
        same_now = person[best[0]] == person[best[1]]
        mc['already_one_person_today' if same_now else 'two_persons_today'] += 1
        pairs.add(best[0], best[1], 'merge_candidate', candidate_id=c['id'], rule=c['rule'],
                  haiku=verdicts[c['id']].get('haiku'), sonnet=verdicts[c['id']].get('sonnet'))
        mc['pairs'] += 1
    report['merge_candidates'] = dict(mc)

    # ---------------- 5. re-uploads ----------------
    if '--no-reuploads' in sys.argv:
        report['reuploads'] = 'skipped (--no-reuploads; debugging run only)'
    elif '--reuse-reuploads' in sys.argv:
        # the re-upload step reads only transcripts and is deterministic: reuse its last full result
        with open(os.path.join(OUT, 'report.json')) as f:
            report['reuploads'] = json.load(f)['reuploads']
        with open(os.path.join(OUT, 'reuploads.json')) as f:
            for r in json.load(f):
                pairs.add(r['a'], r['b'], 'reupload', coverage=r['coverage'], longest_run=r['longest_run'])
    else:
        report['reuploads'] = reuploads(ids, person, meta, pairs)

    # ---------------- shortlist recall and the anchor test (names held out) ----------------
    report['recall_known_positives'] = {'tfidf_with_names': recall(nb_named, ids, person, meta, status),
                                        'tfidf_names_hidden': recall(nb_hidden, ids, person, meta, status)}
    report['anchor_test'] = anchor_test(nb_hidden, ids, person, meta, status, intro, pnames, desc_hits, tellings)
    if nb_embed is not None:
        both = (nb_hidden, nb_embed)
        report['recall_known_positives']['embed_names_hidden'] = recall(nb_embed, ids, person, meta, status)
        report['recall_known_positives']['union_tfidf_embed_names_hidden'] = recall(both, ids, person, meta, status)
        report['anchor_test_embed'] = anchor_test(nb_embed, ids, person, meta, status, intro, pnames, desc_hits,
                                                  tellings)
        report['anchor_test_union'] = anchor_test(both, ids, person, meta, status, intro, pnames, desc_hits,
                                                  tellings)

    # ---------------- union, Haiku-load preview ----------------
    src_count = collections.Counter(s for r in pairs.rows.values() for s in r['sources'])
    cross = [k for k, r in pairs.rows.items() if person[k[0]] != person[k[1]]]
    report['union'] = {'pairs': len(pairs.rows), 'by_source': dict(src_count),
                       'cross_person_pairs': len(cross),
                       'within_person_pairs': len(pairs.rows) - len(cross),
                       'by_source_count': dict(collections.Counter(len(r['sources']) for r in pairs.rows.values()))}
    report['haiku_load_preview'] = haiku_preview(pairs, nb_hidden, ids, person, status, meta)
    if nb_embed is not None:
        report['haiku_load_preview_embed'] = haiku_preview(pairs, nb_embed, ids, person, status, meta)
        report['haiku_load_preview_union'] = haiku_preview(pairs, (nb_hidden, nb_embed), ids, person, status, meta)
    report['blocking'] = ('not run at G3: the person facts it needs (stated gender, birth year, self-stated full '
                          'names, each with a verified quote) come from the fingerprint pass (G4/G5). No such '
                          'fields exist in the database today.')

    with gzip.open(os.path.join(OUT, 'candidates.jsonl.gz'), 'wt', encoding='utf-8') as f:
        for (a, b), r in sorted(pairs.rows.items()):
            f.write(json.dumps({'video_a': a, 'video_b': b, 'sources': sorted(r['sources']),
                                'same_person_v0': person[a] == person[b], 'features': r['features']}) + '\n')
    with open(os.path.join(OUT, 'report.json'), 'w') as f:
        json.dump(report, f, indent=1, sort_keys=True)
    print(json.dumps(report, indent=1, sort_keys=True))


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def dup_align(sa, sb):
    """The study's rule on two already-skipped token sequences (dedup.ts alignSkipped + isSameRecording):
    in-order difflib matching blocks of >= DUP_MIN_BLOCK tokens cover >= 27% of the shorter sequence AND one
    block is >= 50 tokens. Returns (coverage, longest_run, same)."""
    blocks = [m for m in difflib.SequenceMatcher(None, sa, sb, autojunk=False).get_matching_blocks()
              if m.size >= DUP_MIN_BLOCK]
    shorter = min(len(sa), len(sb))
    cov = sum(m.size for m in blocks) / shorter if shorter else 0.0
    longest = max((m.size for m in blocks), default=0)
    return cov, longest, cov >= DUP_COVERAGE_MIN and longest >= DUP_LONG_RUN_MIN


def dup_check(text_a, text_b):
    """Whole transcripts in, the study's verdict out (tokens, skip the first 500, align)."""
    return dup_align(dup_tokens(text_a)[DUP_SKIP_WORDS:], dup_tokens(text_b)[DUP_SKIP_WORDS:])


def ngram_hashes(a, n):
    """Hash of the n-gram starting at each position of an int64 token-id array (deterministic)."""
    m = len(a) - n + 1
    if m <= 0:
        return np.zeros(0, dtype=np.uint64)
    h = np.zeros(m, dtype=np.uint64)
    with np.errstate(over='ignore'):
        for j in range(n):
            h = h * np.uint64(1000003) + (a[j:j + m].astype(np.uint64) + np.uint64(1)) * np.uint64(2 * j + 0x9E3779B1)
        h ^= h >> np.uint64(29)
        h *= np.uint64(0xBF58476D1CE4E5B9)
        h ^= h >> np.uint64(32)
    return h


def coverage_upper_bound(h5_short, h5_long, n_short):
    """Lossless bound on the rule's coverage: every token the rule counts lies in a matching block of >= 5 tokens,
    so it lies in some 5-gram of the shorter sequence that also occurs in the longer one. The share of the shorter
    sequence's tokens covered by such 5-grams is therefore >= the coverage."""
    if n_short == 0 or len(h5_short) == 0:
        return 0.0
    hit = np.isin(h5_short, h5_long).astype(np.int32)
    cover = np.zeros(n_short + 1, dtype=np.int32)
    idx = np.nonzero(hit)[0]
    np.add.at(cover, idx, 1)
    np.add.at(cover, idx + DUP_MIN_BLOCK, -1)
    return float((np.cumsum(cover)[:n_short] > 0).sum()) / n_short


def _align_job(args):
    a, b, sa, sb = args
    return a, b, dup_align(sa, sb)


def longest_hit_run(ha, hb):
    """Longest run of consecutive 8-gram positions of `ha` whose 8-gram occurs in `hb` (dedup.ts pre-filter).
    A matching block of L >= 8 tokens needs a run of L - 7 such positions in BOTH directions, so checking one
    direction is already lossless."""
    hit = np.isin(ha, hb)
    if not hit.any():
        return 0
    d = np.diff(np.concatenate(([0], hit.astype(np.int8), [0])))
    return int((np.where(d == -1)[0] - np.where(d == 1)[0]).max())


def reuploads(ids, person, meta, pairs):
    """Sampled-shingle index -> the study's lossless pre-filter -> difflib duplicate rule (dedup.ts)."""
    path = os.path.join(CACHE, 'transcripts.jsonl.gz')
    texts = {}
    with gzip.open(path, 'rt', encoding='utf-8') as f:
        for line in f:
            r = json.loads(line)
            texts[r['videoId']] = r['text']
    vocab = {}
    docs = {}
    short = 0
    for v in ids:
        toks = dup_tokens(texts.get(v, ''))[DUP_SKIP_WORDS:]
        if len(toks) < DUP_LONG_RUN_MIN:
            short += 1
            continue
        docs[v] = np.fromiter((vocab.setdefault(t, len(vocab)) for t in toks), dtype=np.int64, count=len(toks))
    rng = np.random.default_rng(20261210)
    mult = rng.integers(1, 2 ** 61, size=DUP_NGRAM, dtype=np.int64) | 1

    def gram_hashes(a):
        m = len(a) - DUP_NGRAM + 1
        if m <= 0:
            return np.zeros(0, dtype=np.uint64)
        h = np.zeros(m, dtype=np.uint64)
        with np.errstate(over='ignore'):
            for j in range(DUP_NGRAM):
                h = h * np.uint64(1000003) + (a[j:j + m].astype(np.uint64) + np.uint64(1)) * mult[j].astype(np.uint64)
            h ^= h >> np.uint64(29)
            h *= np.uint64(0xBF58476D1CE4E5B9)
            h ^= h >> np.uint64(32)
        return h

    grams = {v: gram_hashes(a) for v, a in docs.items()}
    index = collections.defaultdict(set)
    for v, h in grams.items():
        for x in np.unique(h[(h % np.uint64(SAMPLE_MOD)) == 0]).tolist():
            index[x].add(v)
    boiler = sum(1 for s in index.values() if len(s) > BOILERPLATE_DOCS)
    log(f'reuploads: {len(docs)} docs hashed, {len(index)} sampled grams')
    cand = set()
    for s in index.values():
        if 2 <= len(s) <= BOILERPLATE_DOCS:
            s = sorted(s)
            for i in range(len(s)):
                for j in range(i + 1, len(s)):
                    cand.add((s[i], s[j]))
    log(f'reuploads: {len(cand)} index pairs')
    need = DUP_LONG_RUN_MIN - DUP_NGRAM + 1
    passed = []
    for a, b in sorted(cand):
        if longest_hit_run(grams[a], grams[b]) >= need:
            passed.append((a, b))
    log(f'reuploads: {len(passed)} passed the pre-filter')
    h5 = {}
    bounded = []
    for a, b in passed:
        for v in (a, b):
            if v not in h5:
                h5[v] = ngram_hashes(docs[v], DUP_MIN_BLOCK)
        s_, l_ = (a, b) if len(docs[a]) <= len(docs[b]) else (b, a)
        if coverage_upper_bound(h5[s_], h5[l_], len(docs[s_])) >= DUP_COVERAGE_MIN:
            bounded.append((a, b))
    log(f'reuploads: {len(bounded)} can still reach 27% coverage')
    jobs = []
    for a, b in bounded:
        da, db = (a, b) if (meta[a]['date'] or '', a) <= (meta[b]['date'] or '', b) else (b, a)
        jobs.append((da, db, docs[da].tolist(), docs[db].tolist()))
    import multiprocessing as mp
    with mp.Pool(max(1, (os.cpu_count() or 2))) as pool:
        results = []
        for n_, r in enumerate(pool.imap(_align_job, jobs, chunksize=4)):
            results.append(r)
            if n_ % 200 == 0:
                log(f'reuploads: aligned {n_}/{len(jobs)}')
    found = []
    for da, db, (cov, longest, same) in results:
        if same:
            found.append({'a': da, 'b': db, 'coverage': round(cov, 4), 'longest_run': longest,
                          'same_person_v0': person[da] == person[db],
                          'same_channel': meta[da]['channelName'] == meta[db]['channelName']})
            pairs.add(da, db, 'reupload', coverage=round(cov, 4), longest_run=longest)
    with open(os.path.join(OUT, 'reuploads.json'), 'w') as f:
        json.dump(found, f)
    # groups (transitive, as in the study)
    parent = {}

    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x
    for r in found:
        parent[find(r['a'])] = find(r['b'])
    groups = collections.Counter(find(x) for x in parent)
    cross = [r for r in found if not r['same_person_v0']]
    return {'videos_checked': len(docs), 'too_short_after_skip': short,
            'sampled_index_pairs': len(cand), 'boilerplate_grams_dropped': boiler,
            'passed_lossless_prefilter': len(passed), 'passed_coverage_bound': len(bounded),
            'meet_duplicate_rule': len(found),
            'same_person_v0': len(found) - len(cross), 'cross_person_v0': len(cross),
            'cross_person_same_channel': sum(1 for r in cross if r['same_channel']),
            'groups': len(groups), 'videos_in_groups': sum(groups.values()),
            'largest_group': max(groups.values(), default=0)}


def _lists(nb):
    """A neighbour list set, or a tuple of several (their union at each k)."""
    return nb if isinstance(nb, tuple) else (nb,)


def _attached(nb, ids, person):
    """Undirected neighbour graph: rank[i][j] = the best rank at which i lists j or j lists i (over every list
    set when given several, so k means 'within the top k of any of them')."""
    rank = [dict() for _ in range(len(ids))]
    for lists in _lists(nb):
        for i, lst in enumerate(lists):
            for r, j in enumerate(lst):
                rank[i][j] = min(rank[i].get(j, 99), r + 1)
                rank[j][i] = min(rank[j].get(i, 99), r + 1)
    return rank


def load_embedding(ids, neighbours):
    """The paid summary embedding (embed.py), if it exists: cosine similarities and neighbour lists, else None.
    Tellings without a summary get similarity -1 to everything."""
    path = os.path.join(OUT, 'embed', 'summaries_hidden.npy')
    if not os.path.exists(path):
        return None, None
    with open(os.path.join(OUT, 'embed', 'ids.json')) as f:
        eids = json.load(f)
    V = np.load(path).astype(np.float32)
    V /= np.linalg.norm(V, axis=1, keepdims=True)
    full = np.zeros((len(ids), V.shape[1]), dtype=np.float32)
    pos = {v: i for i, v in enumerate(ids)}
    present = np.zeros(len(ids), dtype=bool)
    for r, v in enumerate(eids):
        full[pos[v]] = V[r]
        present[pos[v]] = True
    S = full @ full.T
    S[~present, :] = -1.0
    S[:, ~present] = -1.0
    np.fill_diagonal(S, -1.0)
    return S, neighbours(S)


def recall(nb, ids, person, meta, status):
    """Known positives: a telling is found at k when a same-person telling is a k-neighbour (either direction).
    Different-channel version: only same-person tellings on another channel count, and only tellings whose
    person has one. Also counted in persons: a person is missed at k when its tellings are not one connected
    component of the k-neighbour graph restricted to that person."""
    rank = _attached(nb, ids, person)
    tell = collections.defaultdict(list)
    for i, v in enumerate(ids):
        tell[person[v]].append(i)
    out = {}
    for scope in ('any_channel', 'different_channel'):
        res = {}
        for k in K_LIST:
            by = collections.defaultdict(lambda: [0, 0])
            for p, members in tell.items():
                if len(members) < 2 or p.startswith('none:'):
                    continue
                for i in members:
                    ch = meta[ids[i]]['channelName']
                    pos = [j for j in members if j != i and (scope == 'any_channel' or meta[ids[j]]['channelName'] != ch)]
                    if not pos:
                        continue
                    hit = any(rank[i].get(j, 99) <= k for j in pos)
                    for key in (status[ids[i]], 'all'):
                        by[key][1] += 1
                        by[key][0] += int(hit)
            res[f'k{k}'] = {s: wilson(h, t) for s, (h, t) in sorted(by.items())}
        out[scope] = res
    # persons whose tellings stay split at k (counted in persons, any channel)
    persons = {}
    for k in K_LIST:
        split = total = extra = 0
        for p, members in tell.items():
            if len(members) < 2 or p.startswith('none:'):
                continue
            total += 1
            parent = {i: i for i in members}

            def find(x):
                while parent[x] != x:
                    parent[x] = parent[parent[x]]
                    x = parent[x]
                return x
            ms = set(members)
            for i in members:
                for j, r in rank[i].items():
                    if r <= k and j in ms:
                        parent[find(i)] = find(j)
            comps = len({find(i) for i in members})
            split += int(comps > 1)
            extra += comps - 1
        persons[f'k{k}'] = {'persons_2plus': total, 'persons_split': split, 'extra_persons_if_split': extra}
    out['persons_split_by_k'] = persons
    return out


def anchor_test(nb_hidden, ids, person, meta, status, intro, pnames, desc_hits, tellings):
    """PLAN §4 miss estimate 1: tellings whose identity is known from a name, with every name hidden from the
    shortlist input. An anchor is: (a) a one-word name or verified self-introduction that is compatible with
    exactly one existing person, and that person is its version-0 person; or (b) a title or description that
    names its version-0 person. Its person must have another in-scope telling. Missed = no telling of its
    person among its k neighbours (either direction) = one extra person in the count."""
    rank = _attached(nb_hidden, ids, person)
    idx = {v: i for i, v in enumerate(ids)}
    first_owner = collections.defaultdict(set)
    for p, ns in pnames.items():
        for x in ns:
            f_ = N.parse_name(x)['first']
            if f_:
                first_owner[f_].add(p)
    # persons named in titles/descriptions of their own tellings
    own_named = {}
    for v in ids:
        p = person[v]
        if p.startswith(('none:', 'anon:')):
            continue
        toks = N.base_tokens((meta[v]['title'] or '') + ' \n ' + (meta[v]['description'] or ''))
        joined = ' ' + ' '.join(toks) + ' '
        own_named[v] = any(' ' + N.parse_name(x)['core'] + ' ' in joined for x in pnames[p]
                           if len(N.parse_name(x)['tokens']) >= 2)
    anchors = {}
    for v in ids:
        p = person[v]
        if len(tellings[p]) < 2 or p.startswith('none:'):
            continue
        why = None
        stated = [x for x in (N.parse_name(meta[v]['experiencerFullName'] or '')['core'], intro.get(v)) if x]
        firsts = {N.parse_name(x)['first'] for x in stated if len(N.parse_name(x)['tokens']) == 1}
        for f_ in firsts:
            owners = set()
            for g, owners_g in first_owner.items():
                if N.first_compatible(f_, g):
                    owners |= owners_g
            if owners == {p}:
                why = 'unique_first_name'
        if why is None and firsts:
            own_firsts = {N.parse_name(x)['first'] for x in pnames[p] if N.parse_name(x)['first']}
            if any(N.first_compatible(f_, g) for f_ in firsts for g in own_firsts):
                why = 'first_name_agrees_with_link'
        if why is None and own_named.get(v):
            why = 'title_or_description'
        if why:
            anchors[v] = why
    res = {'anchors': len(anchors), 'by_reason': dict(collections.Counter(anchors.values())),
           'by_name_status': dict(collections.Counter(status[v] for v in anchors))}
    for k in K_LIST:
        by = collections.defaultdict(lambda: [0, 0])
        for v in anchors:
            i = idx[v]
            pos = [idx[u] for u in tellings[person[v]] if u != v]
            hit = any(rank[i].get(j, 99) <= k for j in pos)
            for key in (status[v], 'all', 'reason:' + anchors[v]):
                by[key][1] += 1
                by[key][0] += int(not hit)
        res[f'missed_k{k}'] = {s: wilson(m, t) for s, (m, t) in sorted(by.items())}
    return res


def haiku_preview(pairs, nb_hidden, ids, person, status, meta):
    """PLAN §4 'which pairs go to Haiku', counted on today's free sources only (an early look, not the G8 number):
    uncertain tellings (first name only, no name, or full name but not linked) against their k TF-IDF neighbours
    (names hidden), plus every cross-person name / nickname / metadata / merge-candidate / re-upload pair."""
    uncertain = [i for i, v in enumerate(ids) if status[v] in ('first', 'none') or person[v].startswith('none:')]
    out = {'uncertain_tellings': len(uncertain)}
    rule_pairs = {k for k, r in pairs.rows.items() if person[k[0]] != person[k[1]] and
                  r['sources'] & {'name', 'nickname', 'metadata', 'merge_candidate', 'reupload'}}
    out['cross_person_rule_pairs'] = len(rule_pairs)
    for k in K_LIST:
        s = set()
        for i in uncertain:
            for j in {j for lists in _lists(nb_hidden) for j in lists[i][:k]}:
                if person[ids[i]] != person[ids[j]]:
                    a, b = sorted((ids[i], ids[j]))
                    s.add((a, b))
        out[f'k{k}'] = {'uncertain_neighbour_pairs': len(s), 'total_with_rule_pairs': len(s | rule_pairs)}
    return out


if __name__ == '__main__':
    main()
