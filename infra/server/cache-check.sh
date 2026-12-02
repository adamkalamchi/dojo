# Run on the server (via ssm.sh): per paid job over the last 7 days, calls, input tokens and the share read from cache.
python3 - <<'PY'
import json, collections, datetime
since = (datetime.datetime.now(datetime.UTC) - datetime.timedelta(days=7)).strftime('%Y-%m-%dT%H:%M:%S')
t = collections.defaultdict(lambda: [0, 0, 0, 0, 0.0])
for l in open('/var/lib/dojo/spend.jsonl'):
    e = json.loads(l)
    if e['at'] < since or 'in' not in e: continue
    k = e['job'] + (':' + e['kind'] if 'kind' in e else '')
    r = t[k]; r[0] += 1; r[1] += e['in']; r[2] += e.get('cr', 0); r[3] += e.get('cw', 0); r[4] += e['usd']
for k, (n, i, cr, cw, usd) in sorted(t.items(), key=lambda x: -x[1][4]):
    print(f"{k}: {n} calls, {i} input tokens, {100 * cr / max(i, 1):.0f}% read from cache, {100 * cw / max(i, 1):.0f}% written, ${usd:.2f}")
print('(calls recorded before the cache fields existed are left out)')
PY
