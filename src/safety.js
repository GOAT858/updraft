// Second line of defence for irreversible actions.
//
// Line one is Claude itself: the system prompt tells it to call confirm_with_user
// before sending, deleting, paying and the like. Line two is here: a cheap check on
// keys that commit things (Enter, Cmd+Enter, Cmd+Delete...) runs a fast model on the
// current screen and pauses for the person's review if the key would send, delete,
// buy or publish something.
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema';

const COMMIT_KEYS = /^(?:(?:cmd|command|super|meta|ctrl|control|shift|alt|option)\+)*(?:return|enter|kp_enter|delete|backspace|back_space)$/i;

// Cheap first tier: only commit-style keys reach the model reviewer. Plain Delete and
// Backspace edit text, so they only count with a modifier.
export function isCommitKey(combo) {
  const c = String(combo || '').trim();
  if (!COMMIT_KEYS.test(c)) return false;
  const key = c.split('+').pop().toLowerCase();
  if (key === 'delete' || key === 'backspace' || key === 'back_space') return /\+/.test(c);
  return true;
}

const SCHEMA = {
  type: 'object',
  properties: {
    needs_review: { type: 'boolean' },
    action: { type: 'string', description: 'What pressing the key would do, in a few plain words' },
  },
  required: ['needs_review', 'action'],
  additionalProperties: false,
};

export async function reviewKeyPress({ client, screenshot, combo, task }) {
  const res = await client.messages.parse({
    model: 'claude-haiku-5-5',
    max_tokens: 1024,
    output_config: { effort: 'low', format: jsonSchemaOutputFormat(SCHEMA) },
    system:
      'You check one keyboard action an AI agent is about to take on a person\'s Mac. ' +
      'Say needs_review=true only if pressing the key would send or post a message, email or comment; ' +
      'permanently delete files or data; buy, pay or transfer money; publish or share something; ' +
      'submit a form with personal details; or accept terms. Pressing Enter in a search field, ' +
      'address bar, launcher, command palette, terminal prompt, or to add a new line in a document ' +
      'does not need review.',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: `The person asked: "${String(task).slice(0, 500)}"\nThe agent is about to press: ${combo}\nThe screen right now:` },
        { type: 'image', source: { type: 'base64', media_type: screenshot.mediaType, data: screenshot.data } },
      ],
    }],
  });
  const out = res.parsed_output;
  if (!out) return { needsReview: false };
  return { needsReview: !!out.needs_review, action: out.action };
}

// Web apps where Enter usually sends a message or an email.
const MESSAGING_SITES = [
  'mail.google.com', 'chat.google.com', 'outlook.live.com', 'outlook.office.com', 'outlook.office365.com',
  'mail.yahoo.com', 'slack.com', 'discord.com', 'web.whatsapp.com', 'web.telegram.org', 'messenger.com',
  'teams.microsoft.com', 'teams.live.com', 'mail.proton.me', 'app.fastmail.com', 'app.superhuman.com',
  'linkedin.com/messaging', 'x.com/messages', 'x.com/i/chat', 'twitter.com/messages', 'instagram.com/direct',
  'facebook.com/messages', 'icloud.com/mail', 'app.hey.com', 'app.intercom.com', 'reddit.com/chat',
];

export function isMessagingSite(url) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  const host = u.hostname.replace(/^www\./, '');
  const where = `${host}${u.pathname}`;
  return MESSAGING_SITES.some((m) => {
    const [h, ...rest] = m.split('/');
    const path = rest.length ? `/${rest.join('/')}` : '';
    const hostOk = host === h || host.endsWith(`.${h}`);
    return hostOk && (!path || where.slice(host.length).startsWith(path));
  });
}
