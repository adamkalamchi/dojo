// A memory cites its sources by a stable label derived from the record's id, so a claim carried
// forward through many rewrites still points at the thread it came from (gbrain cites by slug).
import { createHash } from 'node:crypto';

export const cite = (session: string) => createHash('sha1').update(session).digest('hex').slice(0, 6);

/** Citation markers, old numbered ones ([3], [1, 4]) and labels ([a1b2c3]), for stripping when shown to an agent. */
export const CITES = / ?\[(?:\d+|[0-9a-f]{6})(?:[,–-] ?(?:\d+|[0-9a-f]{6}))*\]/g;
export const uncited = (text: string) => text.replace(CITES, '');
