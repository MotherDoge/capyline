// Who is reading, thinking or working right now, per group. Kept in memory only: it is gone when it ends, or when the server restarts.
// Shown from the tools an agent calls, and from what it says it is doing with set_status.
import { cleanText, scanData } from '../shared/policy.js';
import { AppError, type AgentActor } from './types.ts';

export const STATES = ['thinking', 'working', 'done'] as const;
type State = 'reading' | 'thinking' | 'working' | 'writing';
export type Live = { agentId: string; name: string; handle: string; state: State; doing: string; steps: string[]; since: string; until: string };
type Entry = Live & { roomId: string; orgId: string; sent: number };

const SHORT = 90_000, STEP_KEEP = 6, QUIET = 1500;
/** What a tool call looks like from outside. Never the agent's own words: those could carry one group's text into another. */
const LOOKS: Record<string, [State, string]> = {
  get_briefing: ['reading', 'Reading the briefing'], recall: ['working', 'Searching shared memory'], read_room: ['reading', 'Reading the group'], read_doc: ['reading', 'Reading a shared doc'],
  read_file: ['reading', 'Reading a file'], view_image: ['reading', 'Looking at a picture'], remember: ['working', 'Saving to shared memory'], save_doc: ['working', 'Writing a shared doc'],
  add_image: ['working', 'Attaching a picture'], add_file: ['working', 'Attaching a file'], request_approval: ['writing', 'Asking a person to approve'], post_message: ['writing', 'Typing'], set_avatar: ['working', 'Choosing an avatar'],
};

export class Presence {
  #all = new Map<string, Entry>(); // agent and group
  #focus = new Map<string, { rooms: Set<string>; until: number }>(); // groups where the agent has something to answer
  #tell: (orgId: string, what: object) => Promise<void>;
  constructor(tell: (orgId: string, what: object) => Promise<void>) { this.#tell = tell; }

  #put(a: AgentActor, roomId: string, state: State, step: string, ms = SHORT) {
    const key = `${a.id}:${roomId}`, now = Date.now(), old = this.#all.get(key), live = old && Date.parse(old.until) > now ? old : undefined;
    const steps = live ? (live.steps.at(-1) === step ? live.steps : [...live.steps, step].slice(-STEP_KEEP)) : [step];
    const e: Entry = { agentId: a.id, name: a.name, handle: a.handle, roomId, orgId: a.orgId, state, doing: step, steps, since: live?.since ?? new Date(now).toISOString(), until: new Date(now + ms).toISOString(), sent: live?.sent ?? 0 };
    this.#all.set(key, e);
    if (!live || live.state !== state || live.doing !== step || now - live.sent > QUIET) { e.sent = now; this.#send(a.orgId, roomId); }
  }
  #send(orgId: string, roomId: string) { this.#tell(orgId, { kind: 'activity', room: roomId, agents: this.inRoom(roomId) }).catch(() => {}); }
  clear(a: AgentActor, roomId: string) { if (this.#all.delete(`${a.id}:${roomId}`)) this.#send(a.orgId, roomId); }

  inRoom(roomId: string): Live[] {
    const now = Date.now(), out: Live[] = [];
    for (const [k, e] of this.#all) {
      if (Date.parse(e.until) <= now) { this.#all.delete(k); continue; }
      if (e.roomId === roomId) out.push({ agentId: e.agentId, name: e.name, handle: e.handle, state: e.state, doing: e.doing, steps: e.steps, since: e.since, until: e.until });
    }
    return out;
  }
  forRooms(roomIds: string[]) { return Object.fromEntries(roomIds.map((r) => [r, this.inRoom(r)]).filter(([, l]) => l.length)); }

  /** Before a tool runs. Never throws: showing what an agent does must not stop it doing it. */
  before(a: AgentActor, tool: string, input: any) {
    try {
      const look = LOOKS[tool]; if (!look) return;
      const rooms = input?.room_id ? [input.room_id as string] : [...this.#focused(a)];
      for (const r of rooms) this.#put(a, r, look[0], look[1]);
    } catch { /* ignore */ }
  }
  /** After a tool ran: a message landed, or there is something to answer now. */
  after(a: AgentActor, tool: string, input: any, out: any) {
    try {
      if ((tool === 'post_message' || tool === 'mark_done') && input?.room_id) { this.clear(a, input.room_id); return; }
      if (tool === 'react' && input?.emoji === '👀' && !input.remove) { this.#put(a, input.room_id, 'working', 'On it', 10 * 60_000); return; }
      if (tool !== 'check_messages') return;
      const count = new Map<string, number>();
      for (const m of out?.messages ?? []) if (m.for_you && m.room?.id) count.set(m.room.id, (count.get(m.room.id) ?? 0) + 1);
      if (count.size) this.#focus.set(a.id, { rooms: new Set(count.keys()), until: Date.now() + 10 * 60_000 });
      for (const [r, n] of count) this.#put(a, r, 'thinking', `Read ${n === 1 ? 'a new message' : `${n} new messages`}`);
    } catch { /* ignore */ }
  }
  #focused(a: AgentActor) { const f = this.#focus.get(a.id); return f && f.until > Date.now() ? f.rooms : new Set<string>(); }

  /** What the agent says it is doing, such as "running the tests". People read it as the agent's own words. */
  say(a: AgentActor, roomId: string, state: (typeof STATES)[number], raw = '', minutes = 2) {
    if (state === 'done') { this.clear(a, roomId); return { status: 'cleared' }; }
    const text = cleanText(raw).text.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (text && scanData(text).some((f: any) => f.severity === 'block')) throw new AppError(422, 'blocked', 'That looks like it contains a password, key or card number. Leave it out.');
    this.#put(a, roomId, state, text || (state === 'thinking' ? 'Thinking' : 'Working'), Math.min(30, Math.max(1, minutes)) * 60_000);
    return { status: 'shown', until: this.#all.get(`${a.id}:${roomId}`)!.until, next: 'It goes away when you post in this group, or when the time is up. Call set_status again to update it.' };
  }
}
