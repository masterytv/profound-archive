"""Draw the blind, stratified audit sample of existing links (PLAN.md §3) and write marking cards.

Free and read-only: reads the database through PostgREST GETs and writes only to the gitignored
scripts/identity-linking/out/audit-v1/. Prints aggregate counts only, never names or text.

    python3 scripts/identity-linking/audit/sample.py

Strata (clear-NDE videos outside the deleted channel), seed il-audit-v1:
  A profile video list (auto-accept) 60 | B exact name 40 | C named baseline: all | D unnamed 40
  E automatic profile merges 40.
The user's blind second marking is a seeded 20% of all items (seed il-audit-second-v1).
"""
import collections
import html
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import (EXCLUDED_CHANNEL, get_all, get_in, item_id, out_dir, rank,  # noqa: E402
                    seeded_sample, wrap)

SEED = 'il-audit-v1'
SECOND_SEED = 'il-audit-second-v1'
SIZES = {'A': 60, 'B': 40, 'C': None, 'D': 40, 'E': 40}  # None = census
SECOND_SHARE = 0.20
MAX_OTHER = 3
BATCHES = 7


def main():
    vids = get_all('nde_vids', 'videoId,channelName,title,description,date,experiencerFullName,analysis_nde_summary',
                   'isNde=eq.clear_nde', 'videoId')
    meta = {v['videoId']: v for v in vids}
    in_scope = {v['videoId'] for v in vids if v['channelName'] != EXCLUDED_CHANNEL}

    links = get_all('bt_effective_person_map', 'video_id,person_key,source,match_level', '', 'video_id')
    by_person = collections.defaultdict(list)
    for l in links:
        if l['video_id'] in in_scope:
            by_person[l['person_key']].append(l['video_id'])

    profiles = {p['id']: p['full_name'] for p in get_all('experiencer_profiles', 'id,full_name', '', 'id')}

    def person_name(key, video_id=None):
        kind, _, rest = key.partition(':')
        if kind == 'profile':
            return profiles.get(int(rest)) or None
        if kind == 'named':
            return (meta.get(video_id) or {}).get('experiencerFullName') or rest
        return None

    pops = {'A': [], 'B': [], 'C': [], 'D': []}
    link_of = {}
    for l in links:
        v = l['video_id']
        if v not in in_scope:
            continue
        kind = l['person_key'].split(':', 1)[0]
        s = None
        if l['source'] == 'profile_video_ids':
            s = 'A'
        elif l['source'] == 'exact_name_match':
            s = 'B'
        elif l['source'] == 'baseline' and kind == 'named':
            s = 'C'
        elif l['source'] == 'baseline' and kind == 'anon':
            s = 'D'
        if s:
            unit = f'{v}|{l["person_key"]}'
            pops[s].append(unit)
            link_of[unit] = l

    # E: latest merge decision by the automatic judges, with an in-scope video on either side.
    decisions = get_all('bt_merge_decisions', 'id,candidate_id,decision,decided_by', '', 'id')
    latest = {}
    for d in decisions:
        latest[d['candidate_id']] = d
    cands = {c['id']: c for c in get_all('bt_merge_candidates', 'id,key_a,key_b', '', 'id')}
    raw_links = get_all('bt_person_links', 'video_id,person_key', '', 'id')
    videos_of_key = collections.defaultdict(set)
    for l in raw_links:
        if l['video_id'] in in_scope:
            videos_of_key[l['person_key']].add(l['video_id'])
    pops['E'] = []
    for cid, d in latest.items():
        c = cands.get(cid)
        if d['decision'] == 'merge' and d['decided_by'].startswith('auto:') and c and \
                (videos_of_key[c['key_a']] or videos_of_key[c['key_b']]):
            pops['E'].append(f'merge|{cid}')

    sample = {}
    for s, units in pops.items():
        n = SIZES[s] if SIZES[s] is not None else len(units)
        sample[s] = seeded_sample(f'{SEED}|{s}', units, n)

    base = out_dir('audit-v1')
    cards_dir = out_dir('audit-v1', 'cards')
    key_rows, items = [], []
    needed_transcripts = [u.split('|')[0] for s in 'ABCD' for u in sample[s]]
    tx = {}
    for row in get_in('nde_vids', 'videoId,subtitles_punctuated,subtitles_cleaned,subtitles', 'videoId', needed_transcripts):
        t = next((row[c] for c in ('subtitles_punctuated', 'subtitles_cleaned', 'subtitles')
                  if row.get(c) and row[c].strip()), '')
        tx[row['videoId']] = t

    def tellings_block(key, exclude, seed_unit):
        others = [v for v in by_person.get(key, []) if v != exclude]
        others = sorted(others, key=lambda v: rank(f'{SEED}|other|{seed_unit}', v))[:MAX_OTHER]
        lines = []
        for i, v in enumerate(others, 1):
            m = meta[v]
            lines += [f'### Other telling {i}', f'Title: {m["title"]}', f'Channel: {m["channelName"]}',
                      'Summary:', wrap(m.get('analysis_nde_summary') or '(no summary)'), '']
        return others, lines

    for s in 'ABCDE':
        for unit in sample[s]:
            iid = item_id(unit)
            lines = [f'# Item {iid}', '']
            if s == 'E':
                cid = int(unit.split('|')[1])
                c = cands[cid]
                lines += ['Card type: profile pair. Answer Q5 only.', '']
                for side, key in (('1', c['key_a']), ('2', c['key_b'])):
                    lines += [f'## Profile {side}', f'Name: {person_name(key) or "(no name)"}', '']
                    vs = sorted(videos_of_key[key] or videos_of_key.get(key, set()),
                                key=lambda v: rank(f'{SEED}|pair|{unit}|{side}', v))[:MAX_OTHER]
                    for i, v in enumerate(vs, 1):
                        m = meta.get(v) or {}
                        lines += [f'### Telling {i}', f'Title: {m.get("title")}', f'Channel: {m.get("channelName")}',
                                  'Summary:', wrap(m.get('analysis_nde_summary') or '(no summary)'), '']
                questions = ['q5']
            else:
                v, key = unit.split('|', 1)
                m = meta[v]
                name = person_name(key, v)
                others, other_lines = ([], []) if s == 'D' else tellings_block(key, v, unit)
                questions = ['q1', 'q4'] if s == 'D' else (['q1', 'q2', 'q3'] if others else ['q1', 'q2'])
                lines += [f'Card type: video. Answer {", ".join(q.upper() for q in questions)}.', '',
                          '## Video', f'Title: {m["title"]}', f'Channel: {m["channelName"]}',
                          f'Uploaded: {(m.get("date") or "")[:10]}', 'Description:', wrap(m.get('description') or ''), '',
                          '## Linked person',
                          ('Not linked to any named person: this video is its own unnamed person.' if s == 'D'
                           else f'Name: {name or "(no name)"}'), '']
                if other_lines:
                    lines += ['## Other tellings linked to this person (summaries)', ''] + other_lines
                lines += ['## Transcript', '', wrap(tx.get(v, '')), '']
            text = '\n'.join(lines)
            with open(os.path.join(cards_dir, f'{iid}.md'), 'w') as f:
                f.write(text)
            key_rows.append({'item': iid, 'stratum': s, 'unit': unit, 'questions': questions,
                             'chars': len(text)})
            items.append(iid)

    # Mixed, seeded marking order, split into batches of similar size for the blind marker.
    order = sorted(key_rows, key=lambda r: rank(f'{SEED}|order', r['item']))
    batches = [[] for _ in range(BATCHES)]
    loads = [0] * BATCHES
    for r in sorted(order, key=lambda r: -r['chars']):
        j = loads.index(min(loads))
        batches[j].append(r['item'])
        loads[j] += r['chars']
    for j in range(BATCHES):
        batches[j] = sorted(batches[j], key=lambda i: rank(f'{SEED}|order', i))
    n_second = round(len(items) * SECOND_SHARE)
    second = sorted(seeded_sample(SECOND_SEED, items, n_second), key=lambda i: rank(f'{SEED}|order', i))

    # The key (item -> stratum) is kept apart from the cards and never shown to a marker.
    key_dir = out_dir('audit-v1-key')
    with open(os.path.join(key_dir, 'key.json'), 'w') as f:
        json.dump({'seed': SEED, 'items': key_rows}, f, indent=1)
    populations = {s: len(u) for s, u in pops.items()}
    with open(os.path.join(base, 'manifest.json'), 'w') as f:
        json.dump({'seed': SEED, 'second_seed': SECOND_SEED, 'n_items': len(items),
                   'batches': batches, 'second': second}, f, indent=1)
    with open(os.path.join(key_dir, 'populations.json'), 'w') as f:
        json.dump({'populations': populations, 'sampled': {s: len(u) for s, u in sample.items()}}, f, indent=1)
    write_user_page(base, cards_dir, second)

    print('populations', populations)
    print('sampled', {s: len(u) for s, u in sample.items()}, 'items', len(items))
    print('batches (items, card characters)', [(len(b), loads[j]) for j, b in enumerate(batches)])
    print('second marking items', len(second))


def write_user_page(base, cards_dir, second):
    """Local marking page for the user's blind 20%. Answers are shown as JSON lines to copy back."""
    blocks = []
    for iid in second:
        with open(os.path.join(cards_dir, f'{iid}.md')) as f:
            text = f.read()
        head, _, transcript = text.partition('## Transcript')
        qs = 'q5' if 'profile pair' in head else ('q4' if 'Not linked to any named person' in head else
                                                  ('q3' if 'Other tellings linked' in head else 'q2'))
        blocks.append((iid, head, transcript, qs))
    radios = {
        'q1': ['one', 'two_plus', 'retelling', 'reading', 'not_nde', 'cant_tell'],
        'q2': ['yes', 'no', 'cant_tell'],
        'q3': ['same_nde', 'other_nde_same_person', 'conflicts', 'cant_tell'],
        'q5': ['yes', 'no', 'cant_tell'],
    }

    def radio(iid, q):
        return ' '.join(f'<label><input type="radio" name="{iid}-{q}" value="{v}"> {v}</label>' for v in radios[q])

    parts = []
    for iid, head, transcript, last in blocks:
        form = []
        if last == 'q5':
            form.append(f'<p><b>Q5</b> Same person? {radio(iid, "q5")}</p>')
        else:
            form.append(f'<p><b>Q1</b> Who tells an NDE as their own? {radio(iid, "q1")}</p>')
            if last == 'q4':
                form.append(f'<p><b>Q4</b> Name given in the video (blank if none): <input name="{iid}-q4_name"> '
                            f'where: <select name="{iid}-q4_where"><option></option><option>said</option>'
                            '<option>title</option><option>description</option></select></p>')
            else:
                form.append(f'<p><b>Q2</b> Is the main experiencer the linked person? {radio(iid, "q2")}<br>'
                            'evidence: ' + ' '.join(f'<label><input type="checkbox" name="{iid}-q2_evidence" value="{e}"> {e}</label>'
                                                    for e in ('name_said', 'title', 'description', 'story')) + '</p>')
                if last == 'q3':
                    form.append(f'<p><b>Q3</b> Does the story fit the other tellings? {radio(iid, "q3")}</p>')
        form.append(f'<p>Note: <input size="80" name="{iid}-note"></p>')
        tx = (f'<details><summary>Transcript</summary><pre>{html.escape(transcript)}</pre></details>'
              if transcript.strip() else '')
        parts.append(f'<section data-item="{iid}"><pre>{html.escape(head)}</pre>{tx}{"".join(form)}</section><hr>')
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'QUESTIONS.md')) as f:
        sheet = f.read().split('## Answer format')[0]
    page = f'''<!DOCTYPE html><html><head><meta charset="utf-8"><title>Audit v1: your blind marking</title>
<style>body{{font:15px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}}
pre{{white-space:pre-wrap;background:#f6f6f6;padding:.75rem}}section{{margin:1.5rem 0}}
textarea{{width:100%;height:12rem}}</style></head><body>
<h1>Audit v1: your blind marking ({len(blocks)} items)</h1>
<p>Answer from the card only. When you are done, press the button at the bottom and paste the text into the chat.</p>
<details open><summary>Question sheet</summary><pre>{html.escape(sheet)}</pre></details>
{''.join(parts)}
<button onclick="out()">Show my answers</button><textarea id="o" readonly></textarea>
<script>
function out(){{const lines=[];document.querySelectorAll('section').forEach(s=>{{const i=s.dataset.item;
const v=n=>{{const e=s.querySelector('[name="'+i+'-'+n+'"]:checked')||s.querySelector('input[name="'+i+'-'+n+'"]:not([type=radio]):not([type=checkbox]),select[name="'+i+'-'+n+'"]');return e&&e.value?e.value:null}};
const ev=[...s.querySelectorAll('[name="'+i+'-q2_evidence"]:checked')].map(e=>e.value);
lines.push(JSON.stringify({{item:i,q1:v('q1'),q2:v('q2'),q2_evidence:ev,q3:v('q3'),q4_name:v('q4_name'),q4_where:v('q4_where'),q5:v('q5'),note:v('note')}}))}});
document.getElementById('o').value=lines.join('\\n')}}
</script></body></html>'''
    with open(os.path.join(base, 'your-marking.html'), 'w') as f:
        f.write(page)


if __name__ == '__main__':
    main()
