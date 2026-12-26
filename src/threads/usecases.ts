// What a user's chats are for: nearly every conversation is one of these. When the agent records a thread's goal it
// names the use case; from then on every turn carries that use case's tools and rules, so the right tools are used
// without a skill or a reminder. The rules a tool can enforce live in the tool's code; these are only the ones that
// need the agent's judgment.
export const USE_CASES = {
  build: {
    is: 'building or fixing software',
    tools: ['board', 'card', 'search', 'resume_topic', 'remember'],
    rules:
      'Read the board first and keep it current: a card for each piece of work, doing when you start, done once deployed and verified. Read the code and look for an existing open-source project or standard before writing anything. Test, then have it reviewed before it touches live data.',
  },
  research: {
    is: 'learning about a person, company or subject, often before a call',
    tools: ['about', 'find_person', 'search'],
    rules:
      "Start from what the user's own record says (about, find_person), then the web. Give the links in the reply: the thread is the record.",
  },
  followup: {
    is: 'writing up a call or meeting and its next steps',
    tools: ['followup_context', 'draft_email'],
    rules: 'Write only from what followup_context returns, citing the meeting it names.',
  },
  draft: {
    is: 'writing something the user will send, in their voice',
    tools: ['about', 'search', 'draft_email'],
    rules:
      'Read about("voice") and its guide for this kind of piece before writing or revising. Use what you know about the recipient as context. It goes where their rules say, else email goes to Gmail as a draft.',
  },
  recall: {
    is: 'catching up or recalling what happened, was said or was decided',
    tools: ['resume_topic', 'recent_sessions', 'search', 'about', 'recall_as_of'],
    rules: 'Answer from the user\'s record, citing it; say "unknown" where it is silent.',
  },
  records: {
    is: 'their own numbers and documents over time: accounts, readings, statements',
    tools: ['search', 'about'],
    rules:
      'Answer from the user\'s own records and past decisions before answering in general terms; say "unknown" where they are silent.',
  },
  think: {
    is: 'strategy, career, ideas or a personal conversation',
    tools: ['resume_topic', 'about', 'search', 'remember', 'note'],
    rules: 'Bring in what the user decided before. Save a conclusion worth keeping with remember.',
  },
  errand: {
    is: 'a quick question, a how-to or a purchase',
    tools: [],
    rules: 'Answer directly; use the web or the browser when it needs current facts.',
  },
} as const;

export type UseCase = keyof typeof USE_CASES;
export const USE_CASE_NAMES = Object.keys(USE_CASES) as [UseCase, ...UseCase[]];

/** The line every turn of a thread carries once its use case is known. */
export function useCaseLine(u: string | null | undefined): string {
  const c = u ? USE_CASES[u as UseCase] : null;
  return c ? `Use case: ${u} (${c.is}).${c.tools.length ? ` Tools: ${c.tools.join(', ')}.` : ''} ${c.rules}` : '';
}

/** For a thread whose use case is not yet named: the names only (set_goal's description says what each is). */
export const useCaseChoices = () => `Use cases: ${USE_CASE_NAMES.join(', ')}.`;

/** set_goal's description: shown once per session with the tool list, so it carries what each use case is. */
export const SET_GOAL_DESCRIPTION =
  'Record this conversation\'s goal in one sentence, in the user\'s terms, and which use case it is: once it is clear (usually after a turn or two), when the user sharpens it ("refine"), or when they move to a different goal ("new"). Every later turn then carries that use case\'s tools. The session_id is in your context. Use cases: ' +
  USE_CASE_NAMES.map((n) => `${n} (${USE_CASES[n].is})`).join('; ') +
  '.';
