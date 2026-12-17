// Journey: every day dojo names is the owner's day, in the zone their Mac's clock is set to, which it reports with each
// hook; a traveling owner's next report moves it. Without a report or a setting, UTC.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test("the Mac's zone decides the day, is kept for after a restart, and follows the owner as they travel", async () => {
  const home = mkdtempSync(join(tmpdir(), 'dojo-zone-'));
  process.env.DOJO_HOME = home;
  process.env.DOJO_OWNER = '{}';
  const { day, now, reportZone, zone } = await import('../../src/config.ts');
  const late = '2026-12-17T02:30:00Z'; // 9:30 at night on the 16th five hours west of UTC
  const offset = (z: string) =>
    new Intl.DateTimeFormat('en', { timeZone: z, timeZoneName: 'shortOffset' }).formatToParts(new Date(late)).at(-1)
      ?.value;
  const [west, east] = ['GMT-5', 'GMT+1'].map((o) => Intl.supportedValuesOf('timeZone').find((z) => offset(z) === o)!);
  assert.equal(day(late), '2026-12-17', 'no zone yet: UTC');
  reportZone(home, 'not/a-zone');
  assert.equal(zone(), 'UTC', 'a zone that is not real changes nothing');
  reportZone(home, west);
  assert.equal(day(late), '2026-12-16');
  assert.equal(readFileSync(join(home, 'zone'), 'utf8'), west);
  assert.match(now(), /^Now: \w+day, \w+ \d+, \d{4} at \d+:\d\d\s?[AP]M \(.+\)\.$/);
  assert.ok(now().endsWith(`(${west}).`));
  reportZone(home, east);
  assert.equal(day(late), '2026-12-17', 'an hour east of UTC it is already the 17th');
});
