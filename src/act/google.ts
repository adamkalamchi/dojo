// The owner's Google Docs, Sheets and Slides, changed on their word in any of their accounts: any call to the APIs or
// Drive's, and a whole doc written in the memo style below. Drive's delete skips the trash, so it is refused.
import { Marked, type Token, type Tokens } from 'marked';
import { owner } from '../config.ts';
import { cut } from '../mcp/format.ts';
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
  return `${a}: ${cut(t, PAGE, 'ask for fewer fields')}`;
}

// A memo is plain Markdown as HTML that Docs imports; the setting `memo_css` sets its look. The setting
// `memo_print: true` makes it a printed memo that no chat needs to restyle by hand: bold headers tight to their text, not
// heading styles; a centered title; a real blank line after each block, none inside a list; table columns as wide as
// their longest cell needs; and a page break at each rule, in the one form Docs imports.
const plain = new Marked({ breaks: true });
const print = new Marked({ breaks: true }).use({
  renderer: {
    heading({ tokens, depth }) {
      return `<p style="${depth === 1 ? 'text-align:center' : 'page-break-after:avoid'}"><b>${this.parser.parseInline(tokens)}</b></p>`;
    },
    tablecell({ tokens, header }) {
      return `<td>${header ? '<b>' : ''}${this.parser.parseInline(tokens)}${header ? '</b>' : ''}</td>`;
    },
    hr: () => '<hr class="pb">',
  },
});
const STYLE = '*{font-size:11pt;line-height:1.15}p,ul,ol,table{margin:0 0 11pt}';
const PRINT = 'p,ul,ol,li,table{margin:0}td,td b,td strong{font-size:10pt}td{padding:2.5pt 5pt}';
const look = () => (owner().memo_css as string) ?? STYLE;

/** The look's font, set on the doc's base style once imported: Docs keeps a font in the HTML only some of the time, and
 * one set on the text itself clears its bold. The request is UpdateNamedStyleRequest in the Docs API's discovery
 * document (docs.googleapis.com/$discovery/rest?version=v1), which wants the style's type in the mask; tried live
 * 2026-12-26, it set the font and kept every bold run. */
export function baseFont() {
  const fontFamily = look().match(/font-family:\s*['"]?([\w ]+)/)?.[1];
  const namedStyle = { namedStyleType: 'NORMAL_TEXT', textStyle: { weightedFontFamily: { fontFamily } } };
  const fields = 'namedStyleType,textStyle.weightedFontFamily';
  return fontFamily && { requests: [{ updateNamedStyle: { namedStyle, fields } }] };
}

/** One block of a printed memo, with the blank line after it. */
function block(t: Token) {
  if (t.type === 'space') return '';
  const html = print.parser([t]);
  if (t.type === 'hr' || (t.type === 'heading' && t.depth > 1)) return html;
  return `${t.type === 'table' ? sized(html, t as Tokens.Table) : html}<p><br></p>`;
}

/** A table's columns share its width by their longest cell; Docs reads a width only on the cell. */
function sized(html: string, { header, rows }: Tokens.Table) {
  const need = header.map((_, i) => 5 + Math.max(...[header, ...rows].map((r) => r[i].text.length)));
  const pct = 100 / need.reduce((a, b) => a + b);
  let n = 0;
  return html.replace(/<td>/g, () => `<td style="width:${Math.round(need[n++ % need.length] * pct)}%">`);
}

export const memoHtml = (md: string) => {
  const printed = owner().memo_print === true;
  const body = printed ? print.lexer(md).map(block).join('') : plain.parse(md);
  return `<html><head><style>${look()}${printed ? PRINT : ''}</style></head><body>${body}</body></html>`;
};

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
    body: memoHtml(m.markdown),
    type: 'text/html',
  });
  const link = `Written as ${a}: https://docs.google.com/document/d/${id}/edit`;
  const edit = `https://docs.googleapis.com/v1/documents/${id}:batchUpdate`;
  const font = baseFont();
  const failed = font && (await gcall(a, edit, json(font)).then(() => '', String)); // the doc is written: its link goes back either way
  return failed ? `${link} (its font was not set: ${failed})` : link;
}
