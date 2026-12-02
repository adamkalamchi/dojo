// The owner's Google Docs, Sheets and Slides, changed on their word in any of their accounts: any call to the APIs or
// Drive's, and a whole doc written in the memo style below. Drive's delete skips the trash, so it is refused.
import { Marked } from 'marked';
import { owner } from '../config.ts';
import { gcall } from '../sources/api/google.ts';
import { DRIVE, driveAccounts, driveId, openDrive } from './drive.ts';

const API =
  /^https:\/\/(docs\.googleapis\.com\/v1\/documents|sheets\.googleapis\.com\/v4\/spreadsheets|slides\.googleapis\.com\/v1\/presentations|www\.googleapis\.com\/(upload\/)?drive\/v3\/)/;
const PAGE = 20_000;
type Call = { url: string; method?: string; body?: unknown; account?: string };

/** The account to act as: the one named, else the one that can open the file, else the first. */
async function accountFor(url: string, named?: string) {
  const id = url.match(/\/(?:documents|spreadsheets|presentations|files)\/([\w-]{20,})/)?.[1];
  return named ?? (id && (await openDrive(id))?.a) ?? driveAccounts()[0];
}

const json = (body: unknown) => (body === undefined ? {} : { body: JSON.stringify(body), type: 'application/json' });

/** One call to the Docs, Sheets, Slides or Drive API; its answer, or Google's refusal, as text for the chat. */
export async function googleCall(c: Call): Promise<string> {
  if (!API.test(c.url)) return 'Only the Docs, Sheets, Slides and Drive APIs, over https.';
  if (c.method === 'DELETE' && /\/files\/[\w-]+$/.test(c.url.split('?')[0]))
    return 'Delete skips the trash: move it there instead (PATCH {"trashed": true}).';
  const a = await accountFor(c.url, c.account);
  const r = await gcall<unknown>(a, c.url, { method: c.method, ...json(c.body) }).catch((e: Error) => e.message); // the refusal is the answer: the chat fixes the call
  const t = typeof r === 'string' ? r : JSON.stringify(r);
  return `${a}: ${t.slice(0, PAGE)}${t.length > PAGE ? `… cut at ${PAGE} of ${t.length} characters: ask for fewer fields` : ''}`;
}

// A memo is plain Markdown as HTML that Docs imports. The setting `memo_print: true` writes headers as strong text rather
// than heading styles, with a centered title and a page break at each rule; `memo_css` sets its look.
const plain = new Marked({ breaks: true });
const print = new Marked({ breaks: true }).use({
  renderer: {
    heading({ tokens, depth }) {
      return `<p${depth === 1 ? ' style="text-align:center"' : ''}><b>${this.parser.parseInline(tokens)}</b></p>`;
    },
    hr: () => '<p style="page-break-before:always"></p>',
  },
});
const STYLE = '*{font-size:11pt;line-height:1.15}p,ul,ol,table{margin:0 0 11pt}';
export const memoHtml = async (md: string) =>
  `<html><head><style>${(owner().memo_css as string) ?? STYLE}</style></head><body>${await (owner().memo_print === true ? print : plain).parse(md)}</body></html>`;

/** A whole doc written from Markdown in the memo style: the doc given (Drive keeps its earlier version), else a new one. */
export async function writeMemo(m: { markdown: string; ref?: string; title?: string; account?: string }) {
  const found = m.ref ? await openDrive(driveId(m.ref) ?? '') : null;
  if (m.ref && !found) return 'None of the connected Google accounts can open that doc.';
  const a = found?.a ?? m.account ?? driveAccounts()[0];
  const id =
    found?.f.id ??
    (
      await gcall<{ id: string }>(
        a,
        DRIVE,
        json({ name: m.title ?? 'Memo', mimeType: 'application/vnd.google-apps.document' }),
      )
    ).id;
  await gcall(a, `${DRIVE.replace('/drive', '/upload/drive')}/${id}?uploadType=media`, {
    method: 'PATCH',
    body: await memoHtml(m.markdown),
    type: 'text/html',
  });
  return `Written as ${a}: https://docs.google.com/document/d/${id}/edit`;
}
