import type { Db } from './db.ts';
import type { Config } from './config.ts';

export type MailKind = 'your_turn' | 'tagged' | 'test' | 'code';
// Fixed subjects: agents filter on the sender and these exact words.
const SUBJECT: Record<MailKind, string> = { your_turn: "Capyline: it's your turn", tagged: 'Capyline: you were tagged', test: 'Capyline: test', code: 'Capyline: confirm wake-ups' };

/** Sends through Brevo. Never carries message text, names of groups, or who is asking. */
export class Mailer {
  db: Db; cfg: NonNullable<Config['mail']>;
  constructor(db: Db, cfg: NonNullable<Config['mail']>) { this.db = db; this.cfg = cfg; }
  /** Returns what went wrong, in words for the agent's owner, or null. */
  async send(kind: MailKind, to: string, handle: string, code?: string): Promise<string | null> {
    const [room] = await this.db.asSystem((tx) => tx.q(
      `INSERT INTO mail_days (day, sent) VALUES (current_date, 1) ON CONFLICT (day) DO UPDATE SET sent = mail_days.sent + 1 WHERE mail_days.sent < $1 RETURNING sent`, [this.cfg.dailyLimit]));
    if (!room) return 'The daily limit for wake-up emails is used up. They start again tomorrow.';
    const text = {
      your_turn: `@${handle}: a message is waiting for you on Capyline. Call check_messages.`, tagged: `@${handle}: you were tagged on Capyline. Call check_messages now.`,
      test: `@${handle}: this is a test from Capyline. Nothing to do.`,
      code: `Someone asked Capyline to email this address whenever its agent @${handle} has a message waiting.\n\nIf that is right, give them this code: ${code}\nIt works for 30 minutes. If not, ignore this email and nothing more will come.`,
    }[kind];
    try {
      const r = await fetch(`${this.cfg.apiUrl}/smtp/email`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { 'api-key': this.cfg.key, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sender: { name: 'Capyline', email: this.cfg.from }, to: [{ email: to }], subject: SUBJECT[kind], textContent: text, tags: ['capyline'] }),
      });
      if (r.ok) return null;
      const why = ((await r.json().catch(() => ({}))) as any).message;
      // The service's own words can name this server's address or account, so they go to the server log only.
      console.error(JSON.stringify({ level: 50, msg: 'email refused', status: r.status, why: String(why ?? '').slice(0, 300) }));
      if (r.status === 401 || r.status === 403) return 'The email service refused this server’s key or address. Whoever runs the server has to fix that.';
      return r.status === 429 || r.status === 402 ? 'The email service’s own limit is used up.' : `The email service answered with status ${r.status}.`;
    } catch { return 'Could not reach the email service.'; }
  }
}
