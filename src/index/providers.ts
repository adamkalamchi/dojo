// Chat threads: the owner's conversations with assistants. The one list every part shares (topic
// filing, rule extraction, the owner's "in" edges). Everything else is found by search, people and links.
export const CHAT = ['claude-code', 'codex', 'cursor', 'claude', 'grok', 'gemini', 'gpt', 'chatgpt', 'imported'];
export const CHAT_SQL = CHAT.map((p) => `'${p}'`).join(', ');

/** Text messages: threads with people, found through people and threads like mail. */
export const TEXTS = ['imessage', 'whatsapp'];
export const TEXTS_SQL = TEXTS.map((p) => `'${p}'`).join(', ');

/** Meeting transcripts and notes: filed into topics like chats, so a topic's memory hears its meetings. */
export const MEETINGS = ['granola', 'google-meet', 'plaud', 'meeting'];
