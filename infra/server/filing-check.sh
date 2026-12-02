# Run on the server (via ssm.sh): the nightly pipeline's last runs, topic-filing spend by day over 30 days, and its budget.
journalctl -u dojo --since "-3 days" -o cat | grep -E "dream|topics:" | tail -6
python3 - <<'PY'
import json, collections, datetime
since = (datetime.date.today() - datetime.timedelta(days=30)).isoformat()
d = collections.Counter(); n = collections.Counter()
for l in open('/var/lib/dojo/spend.jsonl'):
    e = json.loads(l)
    if e['job'] == 'topics' and e['at'] >= since: d[e['at'][:10]] += e['usd']; n[e['at'][:10]] += 1
for k in sorted(d): print(f"topics {k}: {n[k]} calls, ${d[k]:.4f}")
b = json.load(open('/var/lib/dojo/budgets.json'))
print('budget topics:', b.get('topics'), '| _monthly:', b.get('_monthly'))
PY
