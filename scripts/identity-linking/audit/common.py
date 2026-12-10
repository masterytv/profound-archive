"""Shared helpers for the identity-linking audit (PLAN.md §3).

Read-only: every database call is an HTTP GET to PostgREST. Nothing here writes to the database.
Person-level output goes only to scripts/identity-linking/out/ (gitignored).
"""
import hashlib
import json
import math
import os
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_ROOT = os.path.normpath(os.path.join(HERE, '..', 'out'))
EXCLUDED_CHANNEL = 'Life After Life NDE'  # deleted channel, out of scope (PLAN.md §0)
Z95 = 1.959963984540054


def out_dir(*parts):
    path = os.path.join(OUT_ROOT, *parts)
    os.makedirs(path, exist_ok=True)
    return path


def _config():
    url = os.environ.get('NEXT_PUBLIC_SUPABASE_URL') or os.environ.get('SUPABASE_URL')
    key = os.environ.get('SUPABASE_SERVICE_ROLE_KEY') or os.environ.get('SUPABASE_SERVICE_KEY')
    if not url or not key:
        raise SystemExit('Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY')
    return url.rstrip('/'), key


def get(path):
    """One read-only PostgREST GET. Never sends a body, never uses another method."""
    url, key = _config()
    req = urllib.request.Request(url + '/rest/v1/' + path, method='GET',
                                 headers={'apikey': key, 'Authorization': 'Bearer ' + key})
    assert req.get_method() == 'GET'
    with urllib.request.urlopen(req, timeout=180) as r:
        return json.load(r)


def get_all(table, select, filters='', order='', page=1000):
    """Paged read of a whole table or view (ordered, so pages are stable)."""
    rows, off = [], 0
    while True:
        q = f'{table}?select={urllib.parse.quote(select, safe=",*:()")}'
        if filters:
            q += '&' + filters
        q += f'&order={order}&limit={page}&offset={off}'
        chunk = get(q)
        rows += chunk
        if len(chunk) < page:
            return rows
        off += page


def get_in(table, select, column, values, chunk=80):
    """Rows whose `column` is in `values`, fetched in small chunks to keep URLs short."""
    rows, values = [], sorted(set(values))
    for i in range(0, len(values), chunk):
        part = ','.join('"' + v.replace('"', '') + '"' for v in values[i:i + chunk])
        rows += get(f'{table}?select={urllib.parse.quote(select, safe=",*:()")}'
                    f'&{column}=in.({urllib.parse.quote(part, safe=",")})')
    return rows


def rank(seed, unit_id):
    """Seeded order: the lowest sha256(seed|id) comes first (PLAN.md §3)."""
    return hashlib.sha256(f'{seed}|{unit_id}'.encode()).hexdigest()


def seeded_sample(seed, ids, n):
    return sorted(ids, key=lambda u: rank(seed, u))[:n]


def item_id(unit_id):
    """Blind item id: carries no stratum and no video id."""
    return 'i' + hashlib.sha256(f'il-audit-item-v1|{unit_id}'.encode()).hexdigest()[:8]


def wilson(k, n, z=Z95):
    if n <= 0:
        return None
    p = k / n
    den = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return {'k': k, 'n': n, 'p': p, 'lo': max(0.0, centre - half), 'hi': min(1.0, centre + half)}


def wilson_p(p, n, z=Z95):
    """Wilson interval for a (weighted) proportion with an effective n."""
    if n <= 0:
        return None
    den = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return {'p': p, 'n_eff': n, 'lo': max(0.0, centre - half), 'hi': min(1.0, centre + half)}


def weighted_rate(strata):
    """strata: list of (population N_h, errors k_h, sampled n_h). Returns weighted p and Kish n_eff."""
    strata = [s for s in strata if s[2] > 0]
    total = sum(N for N, _, _ in strata)
    if not total:
        return None
    p = sum(N * (k / n) for N, k, n in strata) / total
    # Kish: n_eff = (sum w)^2 / sum w^2 over items, with w = N_h / n_h for every item in stratum h.
    sw = sum(N for N, _, n in strata)
    sw2 = sum(n * (N / n) ** 2 for N, _, n in strata)
    return wilson_p(p, sw * sw / sw2)


def wrap(text, width=110):
    """Hard-wrap long text into short lines so cards can be read in parts."""
    out = []
    for para in (text or '').split('\n'):
        line = ''
        for word in para.split(' '):
            if line and len(line) + 1 + len(word) > width:
                out.append(line)
                line = word
            else:
                line = word if not line else line + ' ' + word
        out.append(line)
    return '\n'.join(out)
