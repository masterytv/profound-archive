"""Free estimate for the G3 summary embedding (PLAN.md §4 item 3, §7, §10 row G3). Spends nothing.

Counts tokens locally with tiktoken (cl100k_base, the tokenizer of OpenAI's text-embedding-3 models) on the
names-hidden summaries written by build.py, and prints the cost table. The model id is read from IL_EMBED_MODEL
at run time, never hard-coded in the run script; the price below is the published list price per million tokens
for text-embedding-3-small and must be re-checked against the billing page before the run.

    python3 scripts/identity-linking/candidates/embed_estimate.py
"""
import gzip
import json
import os
import sys

import tiktoken

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, '..', 'out', 'g3'))
PRICE_PER_M = 0.02          # USD per million input tokens, text-embedding-3-small (list price; re-check)
RETRY_SHARE = 0.10          # worst case: every request retried once for 10% of the texts
CAP = 0.10                  # the cap in PLAN §10 row G3


def main():
    enc = tiktoken.get_encoding('cl100k_base')
    texts = []
    with gzip.open(os.path.join(OUT, 'summaries_hidden.jsonl.gz'), 'rt', encoding='utf-8') as f:
        for line in f:
            texts.append(json.loads(line)['text'])
    toks = [len(enc.encode(t)) for t in texts if t.strip()]
    total = sum(toks)
    est = {'texts': len(toks), 'empty_skipped': len(texts) - len(toks), 'tokens': total,
           'max_tokens_one_text': max(toks), 'over_8191_limit': sum(1 for t in toks if t > 8191),
           'price_per_million_usd': PRICE_PER_M}
    one = total / 1e6 * PRICE_PER_M
    est['expected_usd_names_hidden_only'] = round(one, 4)
    est['worst_usd_names_hidden_only'] = round(one * (1 + RETRY_SHARE), 4)
    est['expected_usd_both_versions'] = round(2 * one, 4)
    est['worst_usd_both_versions'] = round(2 * one * (1 + RETRY_SHARE), 4)
    est['cap_usd'] = CAP
    print(json.dumps(est, indent=1))
    with open(os.path.join(OUT, 'embed_estimate.json'), 'w') as f:
        json.dump(est, f, indent=1)
    if est['worst_usd_both_versions'] > CAP:
        sys.exit('worst case above the cap')


if __name__ == '__main__':
    main()
