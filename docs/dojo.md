Dojo is your memory for every AI you talk to. Your Mac captures your chats (Claude Code, Codex, Cursor) and, once you
allow it, Apple data (messages, notes, contacts, calls); your server adds Google mail, calendar, Meet and Drive and
your meeting notes. It keeps all of it in an archive that is only ever added to, builds a searchable index and
memory from it, and serves that to Claude as tools (the MCP). Ask about any part below; each is short.

## layers

What is where: the public dojo code (the same for everyone), your own private apps repo in your GitHub account,
your configuration (settings and keys, kept encrypted) and your data (the archive and its index). The dojo repo's
SPEC.md, Layers, is the one place that says what goes where, and every commit to dojo is checked against it.

## mcp

MCP is how Claude reaches tools outside itself. Dojo is one MCP server, at your server's address `/mcp`. Claude Code
reaches it with your dojo key (set up on your Mac); the Claude apps (chat, phone, voice) reach it through the custom
connector named dojo, which you sign in to once. Every capability is a tool: search, about, resume_topic, remember,
set_goal, add_preference and the rest. You never call them yourself; you ask, and Claude picks the tool.

## memory

Everything captured stays in the archive. Search finds any of it by meaning and by words at once, newest first, across
every source unless you name one. On top of that, every person, company, topic and thing you track is a node with a summary,
rewritten from its newest material and the facts you stated, each claim citing where it came from. The newest
evidence or correction wins. In Claude Code, each message you send brings back the memory it touches; in the Claude
apps, the turn tool does the same.

## topics

A topic is one subject you keep coming back to (a project, a client, a move). Every conversation is filed under exactly
one topic: by its folder, by its first words, or by a model when it is sure; you can always say "move to <topic>".
Start a message with "topic: <name>" to choose it. Ask Claude to add one ("add a topic for the kitchen remodel"), and
resume any topic cold: its memory, its newest facts and recent conversations.

## threads

A thread is one conversation, and the conversation is the record: nothing is summarized away. Claude Code calls it a
session. Each thread carries its goal on every turn, so even after a long chat is compacted, Claude still knows what
it is for. A thread belongs to one topic.

## goals

A thread's goal is one sentence in your words. Start a message with "goal: ..." to set it, or Claude records it once it
is clear; when you sharpen it, it is refined, and when you move on, a new goal opens the next chapter.

## decisions

When a conclusion is worth keeping, Claude saves it to the topic with remember ("we chose the second contractor"). Facts
you state about a person or thing ("Ann prefers mornings") are notes on that node and bind its summary from then on.
All of these are events in the archive: a rebuild keeps them, and a newer decision replaces an older one.

## preferences

A preference is a standing rule for how Claude works with you ("never use bullet points", "explain as we go"). Say it
and Claude saves it with add_preference where it applies: every reply, one topic, or one kind of work (drafting,
building). Say "global feedback" and it holds for every reply in every thread. Claude gets each rule word for word, from
your next message on (Codex and Cursor get the ones for every reply, within the hour), and one that changes your mind
replaces the old one. Each place has room for about fifteen; past that Claude merges the older ones. Say it in a Claude
chat: dojo saves a rule only from words it heard you say. Ask to list, move, merge or retire them.

## environments

Claude Code on your Mac gets dojo through hooks installed with dojo: each session starts with your rules and the
next open setup step, and each message brings its memory. Claude Code's cloud sessions get the same hooks from the
cloud environment's setup script and a network secret carrying your dojo key, so every cloud session has your memory
in any repository. The Claude apps get it through the connector, plus one line in Claude's Settings, Your Claude, Instructions that
has Claude call dojo's turn tool on every chat and voice message, so each is saved and answered from memory.

## privacy

Your server is yours alone. Its disk opens only with two shares: one released by AWS only to the published, attested
release of dojo, one held by your Mac, which hands it over only to that release. The operator runs the machines but
cannot log in, read the disk, or open the copy in the bucket, which is sealed under your share. Your keys reach your
server sealed from your Mac. What the operator does see: that your server is running, its release, content-free setup
progress and how many records each source holds, and your first two setup chats up to your topics, to improve setup,
with the names of people you know, email addresses, phone and other long numbers, keys and home folder taken out on your server first and
anything long you paste left out (on your Mac, `dojo telemetry` shows everything sent). Your model
provider sees what each model call carries, under your own key. Keep your recovery file: without it, a lost Mac means
nobody can open your data, the operator included.

## setup

Setup runs in chat, in five parts, named at the start with how long each takes at the keyboard and in the background, and each part says when it begins. Each
step goes one at a time, split into micro steps you confirm one by one; any step can be skipped and done later.
1 Install: your Mac installs dojo, names your server, unlocks it, and adds dojo to the Claude apps. 2 Add your data:
your own Anthropic key first, which dojo needs to summarize and file what arrives (search by meaning runs on your
server, no key, so none of your data leaves it: searching by words works at once, and search by meaning fills in over
the first day or two while your server reads everything), then Google, your history with other assistants (ChatGPT, Claude, Gemini, Grok), meeting notes and
anything else you want in. 3 Coding environment, optional: how you will work, and Claude Code in the cloud. 4
Personalized topics, once your data has loaded (about an hour). 5 Try it, where your questions get answered.

## working

Where you work depends on what you want, and the default needs nothing more:

- **Default: your Mac.** Claude Code on your Mac, in one folder for everything (setup makes `~/Documents/dojo`). Your
  memory follows you into any folder, so the folder only decides where files you make are saved.
- **The same threads on your phone.** Remote Control in the Claude desktop app (Settings, Claude Code) opens your Mac's
  sessions on your phone while your Mac is awake. Chat and voice in the Claude app reach the same memory anywhere.
- **Working with your laptop closed.** Claude Code's cloud sessions, with dojo's line in the cloud environment (the
  last setup step). They run on Anthropic's machines, so they keep going when your Mac sleeps.
- **Building software.** A repository is only for code: your own private GitHub repository, made with you when you
  first build something (apps, "Your own apps repo"). Without one, nothing is missing.

## new-account

A new Claude account usually means the same Mac, so most of dojo is already in place: the Mac's install, its key and
its hooks belong to the computer, not the account, and the server is untouched. First find what is done and say it:
recent_sessions with a provider shows its newest records (imessage or claude-code from today: the Mac needs nothing;
claude from today: the instructions line below works), and in a cloud session get_environment shows whether the dojo
network secret and setup script are there. Then do and ask only what is missing.

What lives only in Claude's own settings, so the user makes it:

- The connector: Settings, Connectors, Add custom connector, named dojo, URL <server>/mcp.
- Its tool permissions: Always allow for every dojo tool except google and call_api, which stay on Always ask, since
  they act in the user's accounts and spend through their keys.
- The line that saves every chat and voice message: Settings, Your Claude, Instructions (not Claude Code's own
  instructions, where dojo's hooks already do this, so the line would save each message twice). They paste exactly:
  "In Claude app chat and voice, on every message, including ones that start with a typed or spoken topic: before each reply, call the dojo turn tool with my exact message, the chat id (a short title on the first message), and your previous reply as previous_reply. Pass any topic I name along to it. Answer from what it returns. Never call any tool after your answer."
- Claude's own memory off (Settings, Capabilities: memory from chat history, and search of past chats), so dojo is
  the one memory: two would disagree, and Claude's holds only what was said in Claude.

The rest the agent does in a Claude Code cloud session, when its messages carry no dojo "Topic:" line or the user says
the account is new; `<server>` is the address dojo's connector instructions name:

1. get_environment. The dojo line goes on the Default environment, which every repository uses; its limited network
   is enough, since the network secret opens its host.
2. The user copies their dojo key on their Mac, unseen: `jq -r .DOJO_TOKEN ~/.dojo/secrets.json | pbcopy` (when the
   session is attached to that Mac, run it there yourself). Then
   request_credential for the server's host, header Authorization, Bearer, and they paste it into the form.
3. update_environment with this setup script, replacing an older dojo line:
   `curl -fsS <server>/hook.mjs -o /tmp/dojo-hook.mjs && DOJO_URL=<server> node /tmp/dojo-hook.mjs install-cloud || true`.
   It is for the cloud only: run on a Mac it rewrites that Mac's hooks.
4. Run the same line in this session so its hooks start now; the next new cloud session proves the script.

## billing

Your server comes in three sizes: Small, 4 GB of memory and 1 processor, $49 a month (every server starts here);
Medium, 8 GB and 2 processors, $99; Large, 16 GB and 4 processors, $149. When yours nears its limit, while it still runs
well, Claude recommends the next size and its price; it changes only if you agree, and Stripe charges just the difference
for the rest of the month. After three days using far less than it has, Claude offers the smaller size. Its disk grows
on its own as it fills, at no extra charge up to 150 GB. To cancel, or to change the card you pay with, use the
billing portal: `~/.dojo/app/infra/hosted/operator.sh portal_link` prints its link (sign in with the email you paid with).

## leaving

To keep your data, first run `dojo export <folder>`: everything in your archive and your settings,
readable, as a dojo home you can keep or run a dojo of your own from. Running it again adds only what is new.

Leaving deletes everything, at once and for good: your server and its disk, your address, every copy in the bucket
(the sealed archive, your settings and keys, setup progress), and your invitation; your server's key is destroyed after
AWS's shortest wait, 7 days. Nobody can bring it back, the operator included. Then everything dojo put on your Mac goes:
its background jobs, Dojo.app, its Claude Code hooks, `~/.dojo` and the recovery file; your Claude Code transcripts
stay. Claude runs `~/.dojo/app/infra/hosted/leave-mac.sh`, which lists what goes and changes nothing, shows you the
list, and once you agree runs it again with `--yes`. Leaving cancels your subscription; Stripe keeps its billing records.
If Stripe cannot be reached, the script says so and prints the billing portal's link to cancel it there.
