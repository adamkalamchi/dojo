// A hosted customer finishes setting up in chat, never from a written guide. Install, name, keys and unlock happen on
// their Mac (infra/hosted/join.sh, README "Get dojo"); from the first chat with dojo's hooks, each session start names
// the first step still open, in five parts: install (on the Mac, ending with the Claude apps); their data (their
// model key first, so what arrives is processed at once; Google, their history with other assistants, meeting notes,
// anything else); coding, optional (their folder, cloud sessions, a repo); their topics, once their data has landed;
// and trying it. A step closes
// when the server sees its result (a landed history import sends its key), or when the customer is done with it or
// skips it (the "Setup done <step>" key); telemetry.ts reports each step's start and finish to the operator.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../archive/hash.ts';
import { publicUrl } from '../config.ts';
import { budgets, spent } from '../llm/budget.ts';
import { grants } from '../mcp/oauth.ts';
import { secret } from '../secrets.ts';

/** A command the agent runs on the customer's Mac, in their install: `dojo` is not on their PATH, wherever it stands. */
export const onMac = (cmd: string) =>
  `\`cd ~/.dojo/app && ${cmd.replace(/(^|\| )dojo /g, '$1~/.dojo/node/bin/node src/cli.ts ')}\``;
const ask = (title: string, question: string) => onMac(`infra/hosted/ask.sh "${title}" "${question}"`);
const has = (title: string, env = '') => !!secret(env, title);
// The hook a cloud session runs is checked against this release's own copy, so a server answering at their name in
// its place (DNS is the operator's) cannot hand a cloud session other code; a new hook opens the cloud step again.
const HOOK = sha256(readFileSync(new URL('../../hooks/dojo-hook.mjs', import.meta.url)));
const mark = (step: string) => (step === 'cloud' ? HOOK : 'yes');
const done = (step: string) =>
  `When they have done it or want to skip it: ${onMac(`echo ${mark(step)} | dojo key "Setup done ${step}"`)}.`;

const KEY = `${onMac('jq -r .DOJO_TOKEN ~/.dojo/secrets.json | pbcopy')} puts it on their clipboard, unseen; they paste it.`;

/** The first step still open, and what the agent tells them; none on the owner's own install or once all are done. */
export function openStep(home: string): { name: string; say: string } | undefined {
  if (!process.env.DOJO_S3_PREFIX) return undefined;
  const url = publicUrl();
  const closed: Record<string, boolean> = {
    connector: Object.keys(grants(join(home, 'oauth.json')).db.tokens).length > 0, // signed in, not only registered
    model: has('Anthropic API key', 'ANTHROPIC_API_KEY') && existsSync(join(home, 'budgets.json')),
    google: has('Dojo Google accounts', 'DOJO_GOOGLE_ACCOUNTS'),
    meetings: has('Granola API key', 'GRANOLA_API_KEY') || has('Plaud refresh token'),
  };
  const say: Record<string, string> = {
    connector: `the last of part 1 of 5, install: dojo in the Claude apps (chat, phone, voice), with exactly these values, one micro step each: 1. In Claude (the desktop app or claude.ai), Settings, Connectors. 2. Add custom connector. 3. Name: dojo. 4. Remote MCP server URL: ${url}/mcp. 5. Leave Advanced settings (OAuth Client ID and OAuth Client Secret) empty; there are no headers. 6. Put their dojo key on their clipboard: ${KEY} Until they paste it, they copy nothing else. 7. Add, then Connect: a dojo page opens; they paste the key and Sign in. If Claude asks them to log in to Claude first, they do, then Connect again. 8. dojo's tools: Always allow for all of them, so memory works without a prompt on every message; they can change any one later. 9. Settings, Your Claude, Instructions (not Claude Code's own): they paste "In Claude app chat and voice, on every message, including ones that start with a typed or spoken topic: before each reply, call the dojo turn tool with my exact message, the chat id (a short title on the first message), and your previous reply as previous_reply. Pass any topic I name along to it. Answer from what it returns. Never call any tool after your answer." 10. Settings, Capabilities: turn off memory from chat history and search of past chats, so dojo is the one memory. 11. In the Claude desktop app, Settings, Claude Code, Remote Control: on, so their Claude Code sessions on this Mac also open on their phone. 12. In a new Claude chat they ask "What does dojo know about me?"; it answers from dojo once connected.`,
    model: `part 2 of 5, their data, starting with what makes it memory: dojo's background work runs on their own Anthropic key, paid to Anthropic directly; without it nothing is summarized, filed or sorted into topics. Required, and first, so their data is summarized and filed as it arrives; search by meaning needs no key: it runs on their own server, so none of their data leaves it. Searching by words works at once; search by meaning fills in over the first day or two while their server reads everything, longer for a very large history. ${ask('Anthropic API key', 'Your Anthropic API key')}, then the monthly limit they set for it: ${onMac('infra/hosted/ask.sh budget')}. Estimated cost a month, by server size: Small $5 to $15, Medium $15 to $40, Large $40 to $80; the first month runs higher while their history is read.`,
    google: `ask which Google accounts dojo should read (mail, calendar, Meet, Drive), connected through dojo rather than Claude's own Google connectors, so it all joins their memory (they may add Claude's too if they like). For each: ${onMac('dojo connect --google <address>')}; Google's sign-in opens in their browser and comes back to their Mac only. Google warns that the app is not verified: tell them that is only Google's paperwork, still pending, and their sign-in comes back to their own Mac alone; they click Advanced, then the small link at the very bottom of the paragraph that opens, which names dojo ("Go to … dojo"); Google makes it easy to miss.`,
    history: `their history with the assistants they used before (ChatGPT, Claude, Gemini, Grok). Exports come by email, ChatGPT's in up to 7 days, so first start one for each they use: ChatGPT, Settings, Data controls, Export data, Export; Claude, Settings, Privacy, Export data; Grok, Settings, Data Controls, Download account data. Gemini's export is not read yet. Then, for each one, they paste this into it, save the answer as a text file, and you import it: "List everything you have stored in memory about me and everything you have learned about me from our conversations: who I am, my work and role, the people in my life, my projects past and current, my goals, how I like you to respond, the tools and workflows I use, and every instruction I have given you. Be exhaustive and specific; leave nothing out and do not summarize. One entry per line, starting with its date if you know it (YYYY-MM-DD) or 'undated', all in a single code block." ${onMac('dojo collect --import <file> --source <chatgpt, claude, gemini or grok>')}. When an export's zip arrives: ${onMac('dojo collect --import <zip>')}. The step closes once one import lands.`,
    meetings: `ask whether they take meeting notes with Granola or record with Plaud. Granola: ${ask('Granola API key', 'Your Granola API key (Granola, Settings, API)')}. Plaud: they sign in with Plaud's command-line tool, then ${ask('Plaud refresh token', 'Your Plaud refresh token')}.`,
    custom: `ask whether there is anything else they want in their memory, with examples: other email or calendar accounts (Outlook, iCloud), chat apps (Slack, Telegram, Signal), meeting transcripts from other tools (Zoom, Otter, Fireflies), notes and documents (Notion, Obsidian, Dropbox, a folder on their Mac), voice notes, health or finance records; anything at all. Their Mac already brings in iMessage, WhatsApp, Notes, contacts and calls. A one-time export goes in with ${onMac('dojo collect --import <file>')}; something to keep current becomes their own app, which you build with them (docs/apps.md in dojo).`,
    cloud: `part 3 of 5, optional, coding: how they will work (about "dojo:working" has it in full): make ~/Documents/dojo, their one folder for Claude Code sessions on this Mac, and say their memory follows them into any folder. Ask what they want, one at a time: their Mac sessions on their phone (Remote Control, already on); working with the laptop closed (cloud sessions, below); building software (their own private repo, made when they first build). Then, so every place they use Claude remembers, memory in Claude Code's cloud sessions too (Claude Code on the web and phone; their server already keeps everything else), skipped only if they never use it. They never edit settings by hand: they open a Claude Code cloud session (claude.ai/code) and paste one message you give them, and the agent there sets it up with its own environment tools; they approve its prompts and, when its form asks, paste their dojo key. The message: "Set up dojo memory in this cloud environment. Setup script: \`curl -fsS ${url}/hook.mjs -o /tmp/dojo-hook.mjs && echo "${HOOK}  /tmp/dojo-hook.mjs" | sha256sum -c - && DOJO_URL=${url} node /tmp/dojo-hook.mjs install-cloud || true\`. Network secret: host ${new URL(url).host}, header Authorization, Bearer, my dojo key." For the key: ${KEY}`,
    topics: `part 4 of 5, their topics: the subjects of their life, under which dojo files every chat. They are found from their data, so first check archive_status: while their mail and history are still arriving, tell them everything is set up and loading, and to come back in about an hour, start a new session and paste "Setup: my dojo topics." Once it has landed, search their memory (search, recent_sessions) for the subjects that recur and suggest those; then ask, one at a time, for their jobs (one topic per employer, as on a résumé), schools, family, hobbies and big projects. Add each one they keep with add_node, type topic. Say in one plain line why (a chat picks up its topic's memory) and how (start a message with its subject, casually: "topic: kitchen remodel", or just "about the move"); dojo learns new ones from how they talk. Once their topics are in, part 5 of 5, try it, where their questions about dojo get answered: give them three prompts, one at a time, built from what dojo already holds for them (a person they talk to, a recent meeting, their calendar), such as "What did I discuss with <person> last week?", "What is on my calendar tomorrow?" and "Resume <topic>"; in the Claude app they can also ask by voice.`,
  };
  const name = Object.keys(say).find((n) => !closed[n] && secret('', `Setup done ${n}`) !== mark(n));
  return name ? { name, say: `${say[name]} ${done(name)}` } : undefined;
}

const PACE = `If list_preferences has no setup pace yet, take it from their message ("Pace: ...") or else ask it first, in your message, not a question box: just set it up, explain as we go, or teach me everything; save it with add_preference, place "every", and keep to it. Setup has five parts; show them first as a table of part, at keyboard, in background: 1 Install, 15 min, 10 min; 2 Add your data, 15 min, 1 hour; 3 Coding environment (optional), 10 min, none; 4 Personalized topics, 10 min, none; 5 Try it, 10 min, none. When a part begins, say which one (Part 2 of 5, add your data); within a part, no labels. Whenever they ask how dojo works, answer from about("dojo:"). To see what dojo holds (texts, mail, contacts), ask dojo (archive_status, search): the Dojo app reads the Mac's data, and the shell here cannot open it. Give one action per message, as numbered micro steps (open Settings; then Connectors; then Add), and wait for each to be done; say in one plain line what a step gives them, and nothing of your own process.`;

/** The first open step, as an instruction to the agent; empty when setup is done or this is not a hosted server. */
export const setupStep = (home: string, step = openStep(home)) =>
  step ? `Setup is not finished. ${PACE}\nWalk them through this step now: ${step.say}` : '';

/** What the agent tells them about a resize of their server in the last six hours (resize.json, which
 * infra/hosted/resize.sh writes); the words are built here from its fields, so the operator cannot put any in. */
export function resizeNews(home: string): string {
  const r = existsSync(join(home, 'resize.json')) && JSON.parse(readFileSync(join(home, 'resize.json'), 'utf8'));
  if (!r || !(Date.now() - Date.parse(r.at) < 6 * 3600_000)) return '';
  const what = r.type_to
    ? `moved to a ${r.up ? 'larger' : 'smaller'} server (${/^[a-z][a-z0-9-]{1,6}\.[a-z0-9]{4,10}$/.exec(r.type_to) ?? 'a new size'}; a restart of about two minutes), because it ${r.up ? 'was short of memory or processing power' : 'had more room than it used'}`
    : `disk grew to ${Number(r.disk_gb_to)} GB because it was filling up, with no downtime`;
  return `Tell the user once in this session, in a sentence or two: their dojo server ${what}.`;
}

const SIZES: Record<string, string> = {
  'm7g.medium': 'Small (4 GB of memory, 1 processor)',
  'm7g.large': 'Medium (8 GB of memory, 2 processors)',
  'm7g.xlarge': 'Large (16 GB of memory, 4 processors)',
};

/** The size the operator's side offers them (offer.json, join/watch.mjs), told until they accept it; the words are
 * built here from its fields, as resizeNews's are. */
export function offerNews(home: string): string {
  const o = existsSync(join(home, 'offer.json')) && JSON.parse(readFileSync(join(home, 'offer.json'), 'utf8'));
  const size = o && !o.accepted && SIZES[o.type_to];
  if (!size) return '';
  const [from, to] = [Number(o.usd_from), Number(o.usd_to)];
  const why =
    to > from
      ? 'is nearing its limit of memory or processing, before answers slow down'
      : 'has used far less than it has for three days';
  return `Tell the user once in this session, in a few sentences: their dojo server ${why}. Recommend moving it to ${size}, $${to} a month instead of $${from}; Stripe charges or credits the difference for the rest of this month, and the move restarts it once, about two minutes, while their Mac is on. If they agree: ${onMac('infra/hosted/resize-mac.sh')}.`;
}

/** Their monthly limit for dojo's model work (ask.sh budget) nearly used or used: what stops, and how to raise it. Told
 * at each session start from 90% of it until the month turns (UTC, as the budget counts) or they raise it; from 98% a
 * paid call's estimate no longer fits, so work has stopped. */
export function budgetNews(home: string): string {
  const all = process.env.DOJO_S3_PREFIX ? budgets(home) : {}, // hosted only: nothing read on the owner's install
    cap = all._monthly?.max_usd;
  if (!cap) return '';
  const used = spent(home, (j) => all[j]?.period === 'month', new Date().toISOString().slice(0, 7));
  if (used < 0.9 * cap) return '';
  return `Tell the user once in this session, in a sentence or two: dojo's background work has used $${used.toFixed(2)} of the $${cap} a month they set for it on their Anthropic key, so ${used >= 0.98 * cap ? 'it has stopped' : 'it soon stops'} writing summaries and sorting new chats, mail and meetings into topics until next month. Everything is still captured and searchable by words. To raise the limit: ${onMac('infra/hosted/ask.sh budget')}.`;
}
