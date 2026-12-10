"""G3 summary embedding (PLAN.md §4 item 3, §7). PAID: runs only with --yes and a cap, after the owner's yes.

Embeds the names-hidden summaries written by build.py, so the anchor test and the recall on known positives can
be repeated on embeddings before the fingerprint pass is paid for. Vectors stay in the gitignored
out/g3/embed/. The model id comes from IL_EMBED_MODEL and the key from OPENAI_API_KEY; neither is in the code.

    IL_EMBED_MODEL=... python3 scripts/identity-linking/candidates/embed.py --yes --cap 0.10

Stops before a request whose worst-case cost would take the running total over the cap. Every response's usage
is recorded; the run's actual tokens and cost are printed and written to out/g3/embed/usage.json.
"""
import argparse
import gzip
import json
import os
import sys
import time
import urllib.request

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, '..', 'out', 'g3'))
PRICE_PER_M = 0.02          # USD per million tokens, text-embedding-3-small list price (checked 2026-12-10)
BATCH = 256                 # texts per request (OpenAI allows up to 2,048 inputs and 300k tokens a request)


def post(model, texts, key, tries=5):
    body = json.dumps({'model': model, 'input': texts, 'encoding_format': 'float'}).encode()
    for attempt in range(tries):
        req = urllib.request.Request('https://api.openai.com/v1/embeddings', data=body, method='POST',
                                     headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.load(r), attempt
        except urllib.error.HTTPError as e:
            if e.code not in (429, 500, 502, 503) or attempt == tries - 1:
                raise
        except OSError:
            if attempt == tries - 1:
                raise
        time.sleep(4 * (attempt + 1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--yes', action='store_true', help='the owner approved this spend at the gate')
    ap.add_argument('--cap', type=float, required=True, help='USD cap approved at the gate')
    args = ap.parse_args()
    model, key = os.environ.get('IL_EMBED_MODEL'), os.environ.get('OPENAI_API_KEY')
    if not args.yes:
        sys.exit('refused: paid step, needs --yes after the owner approves the estimate')
    if not model or not key:
        sys.exit('set IL_EMBED_MODEL and OPENAI_API_KEY')
    est = json.load(open(os.path.join(OUT, 'embed_estimate.json')))
    if est['worst_usd_names_hidden_only'] > args.cap:
        sys.exit('refused: the estimate is above the cap')
    rows = []
    with gzip.open(os.path.join(OUT, 'summaries_hidden.jsonl.gz'), 'rt', encoding='utf-8') as f:
        for line in f:
            r = json.loads(line)
            if r['text'].strip():
                rows.append(r)
    os.makedirs(os.path.join(OUT, 'embed'), exist_ok=True)
    vecs, ids, tokens, retries, spent = [], [], 0, 0, 0.0
    per_text_worst = est['max_tokens_one_text'] / 1e6 * PRICE_PER_M
    for i in range(0, len(rows), BATCH):
        part = rows[i:i + BATCH]
        if spent + len(part) * per_text_worst > args.cap:
            sys.exit(f'stopped before request {i // BATCH}: the cap would be exceeded (spent ${spent:.4f})')
        resp, tries = post(model, [r['text'] for r in part], key)
        retries += tries
        used = resp['usage']['total_tokens']
        tokens += used
        spent += used / 1e6 * PRICE_PER_M
        data = sorted(resp['data'], key=lambda d: d['index'])
        vecs += [d['embedding'] for d in data]
        ids += [r['videoId'] for r in part]
    np.save(os.path.join(OUT, 'embed', 'summaries_hidden.npy'), np.asarray(vecs, dtype=np.float32))
    with open(os.path.join(OUT, 'embed', 'ids.json'), 'w') as f:
        json.dump(ids, f)
    usage = {'model_env': 'IL_EMBED_MODEL', 'model': resp.get('model', model), 'texts': len(ids), 'tokens': tokens,
             'retried_requests': retries, 'actual_usd': round(spent, 4), 'price_per_million_usd': PRICE_PER_M}
    with open(os.path.join(OUT, 'embed', 'usage.json'), 'w') as f:
        json.dump(usage, f, indent=1)
    print(json.dumps(usage, indent=1))


if __name__ == '__main__':
    main()
