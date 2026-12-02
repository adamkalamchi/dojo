// Can this Mac read the owner's Claude app chats from claude.ai with the desktop app's sign-in? Read-only: prints counts,
// never a message. Run from the Mac's clone: node infra/mac/claude-web-check.ts. The cookie key comes from the vault.
import { claudeApi, claudeCookies } from '../../src/sources/claude-web.ts';

const cookie = claudeCookies();
console.log(`cookies: ${cookie.split('; ').length}, session ${/sessionKey=sk-/.test(cookie) ? 'found' : 'MISSING'}`);
const get = claudeApi(cookie);
for (const o of (await get('/organizations')) as { uuid: string }[]) {
  const chats = (await get(`/organizations/${o.uuid}/chat_conversations`)) as { uuid: string; updated_at: string }[];
  if (!chats.length) continue;
  const c = (await get(`/organizations/${o.uuid}/chat_conversations/${chats[0].uuid}?tree=True&rendering_mode=messages`)) as { chat_messages: { sender: string }[] };
  console.log(`chats readable: ${chats.length}; newest (${chats[0].updated_at.slice(0, 16)}) has ${c.chat_messages.length} messages, last from ${c.chat_messages.at(-1)?.sender}`);
}
