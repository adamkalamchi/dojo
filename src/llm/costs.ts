// What an install costs, in three layers:
//   fixed         AWS: the server, its disk, storage and address. Flat; changes only with the infrastructure.
//   intelligence  dojo's own recurring model work: summaries, filing and goal checks, search embeddings.
//   variable      one-off work: tests and evaluations in dojo, and model or API calls made outside dojo's jobs
//                 (research, scraping), seen on the Anthropic bill but not in dojo's own spend log.
// AWS and Anthropic report a day's cost hours late, so a day is complete only the next day.
import { secret } from '../secrets.ts';
import { spendLog } from './budget.ts';

const INTELLIGENCE: Record<string, string> = {
  dream: 'summaries',
  topics: 'filing',
  threads: 'goal checks',
  embeddings: 'search embeddings',
};
export const layerOf = (job: string) =>
  INTELLIGENCE[job.split(':')[0]] && !/eval|compare/.test(job) ? 'intelligence' : 'variable';

type Day = Record<string, number>;
const add = (m: Map<string, Day>, day: string, k: string, usd: number) => {
  const d = m.get(day) ?? {};
  d[k] = (d[k] ?? 0) + usd;
  m.set(day, d);
};

/** dojo's own model spend by day and what it was for, from its spend log. */
function dojoSpend(home: string, since: string) {
  const out = new Map<string, Day>();
  for (const e of spendLog(home).filter((x) => x.at >= since)) {
    add(
      out,
      e.at.slice(0, 10),
      layerOf(e.job) === 'intelligence' ? INTELLIGENCE[e.job.split(':')[0]] : `dojo tests (${e.job.split(':')[0]})`,
      e.usd,
    );
  }
  return out;
}

/** AWS by day and service (Cost Explorer through the server's role); null when it cannot be read. */
async function aws(since: string, until: string) {
  try {
    const { CostExplorerClient, GetCostAndUsageCommand } = await import('@aws-sdk/client-cost-explorer'); // deferred: an AWS SDK client
    const r = await new CostExplorerClient({ region: 'us-east-1' }).send(
      new GetCostAndUsageCommand({
        TimePeriod: { Start: since, End: until },
        Granularity: 'DAILY',
        Metrics: ['UnblendedCost'],
        GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }],
      }),
    );
    const out = new Map<string, Day>();
    for (const t of r.ResultsByTime ?? [])
      for (const g of t.Groups ?? [])
        add(
          out,
          t.TimePeriod!.Start!,
          (g.Keys?.[0] ?? 'other').replace(/^Amazon |^AWS | - Other$/g, ''),
          Number(g.Metrics?.UnblendedCost?.Amount ?? 0),
        );
    return out;
  } catch {
    return null;
  }
}

/** The whole Anthropic bill by day (Usage and Cost API; needs the admin key); else why it cannot be read. */
async function anthropic(since: string, until: string): Promise<Map<string, number> | string> {
  const key = secret('ANTHROPIC_ADMIN_KEY', 'Anthropic admin API key');
  if (!key) return "see each provider's usage page (research has its own keys and limits)"; // usage is read on each provider's page
  const headers = {
    'x-api-key': key,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'analytics-usage-cost-2026-08-24',
  };
  const range = { starting_at: `${since}T00:00:00Z`, ending_at: `${until}T00:00:00Z` };
  // The analytics endpoint, else (an organization or key it is not open to answers 403 or 404) the daily cost report.
  let r = await fetch(
    `https://api.anthropic.com/v1/organizations/analytics/cost?${new URLSearchParams({ ...range, time_bucket_width: '1d', order_by: 'time', limit: '100' })}`,
    { headers },
  ).catch(() => null); // no connection: reported below
  if (r?.status === 403 || r?.status === 404)
    r = await fetch(
      `https://api.anthropic.com/v1/organizations/cost_report?${new URLSearchParams({ ...range, bucket_width: '1d', limit: '31' })}`,
      { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } },
    ).catch(() => null); // no connection: reported below
  if (!r?.ok)
    return `Anthropic refused the cost request (${r ? `HTTP ${r.status}: ${(await r.text()).slice(0, 160)}` : 'no connection'})`;
  const out = new Map<string, number>();
  type Row = {
    starting_at?: string;
    amount?: string | { value?: string };
    results?: { amount?: string | { value?: string } }[];
  };
  const cents = (a: Row['amount']) => Number(typeof a === 'object' ? (a?.value ?? 0) : (a ?? 0));
  for (const b of ((await r.json()) as { data?: Row[] }).data ?? []) {
    if (!b.starting_at) continue;
    const c = b.results ? b.results.reduce((s, x) => s + cents(x.amount), 0) : cents(b.amount);
    out.set(b.starting_at.slice(0, 10), (out.get(b.starting_at.slice(0, 10)) ?? 0) + c / 100);
  }
  return out;
}

const fmt = (d: Day) =>
  Object.entries(d)
    .filter(([, v]) => v >= 0.005)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} $${v.toFixed(2)}`)
    .join(', ');
const sum = (d: Day | undefined) => Object.values(d ?? {}).reduce((a, b) => a + b, 0);

/** The last `days` days (today first), by layer. */
export async function costReport(home: string, days = 2): Promise<string> {
  const day = (n: number) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  const since = day(days - 1),
    until = day(-1);
  const [mine, fixed, bill] = [dojoSpend(home, since), await aws(since, until), await anthropic(since, until)];
  const lines = [
    "Costs by day in USD. Fixed: AWS. Intelligence: dojo's recurring model work. Variable: one-off work in and outside dojo.",
  ];
  for (let n = 0; n < days; n++) {
    const d = day(n),
      own = mine.get(d) ?? {};
    const intel = Object.fromEntries(Object.entries(own).filter(([k]) => !k.startsWith('dojo tests')));
    const tests = sum(own) - sum(intel);
    const outside =
      typeof bill !== 'string' && bill.has(d)
        ? Math.max(0, bill.get(d)! - sum(own) + (own['search embeddings'] ?? 0))
        : null; // embeddings are OpenAI, not on the Anthropic bill
    lines.push(
      `${d}${n === 0 ? ' (so far)' : ''}:`,
      `  fixed ${fixed?.has(d) ? `$${sum(fixed.get(d)).toFixed(2)} (${fmt(fixed.get(d)!)})` : fixed ? 'not reported yet' : 'unknown: AWS cost access missing'}`,
      `  intelligence $${sum(intel).toFixed(2)}${sum(intel) ? ` (${fmt(intel)})` : ''}`,
      `  variable: dojo tests $${tests.toFixed(2)}; outside dojo ${outside !== null ? `about $${outside.toFixed(2)} of Anthropic use` : typeof bill === 'string' ? `unknown: ${bill}` : 'not reported yet'}`,
    );
  }
  return lines.join('\n');
}
