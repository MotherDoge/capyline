export type Role = 'owner' | 'admin' | 'member' | 'auditor' | 'guest';
export interface UserActor { type: 'user'; orgId: string; id: string; name: string; role: Role; ip?: string }
export interface AgentActor { type: 'agent'; orgId: string; id: string; name: string; handle: string; kind: 'router' | 'member'; scopes: string[]; ip?: string }
export interface SystemActor { type: 'system'; orgId: string; id: string; name: string; ip?: string }
export type Actor = UserActor | AgentActor | SystemActor;

export class AppError extends Error {
  status: number; code: string; extra?: object;
  constructor(status: number, code: string, message: string, extra?: object) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
export const denied = (m = 'You do not have access to that.') => new AppError(403, 'forbidden', m);
export const missing = (what: string) => new AppError(404, 'not_found', `${what} not found.`);

// One table decides who may do what. Reading a room's messages also needs membership of that room.
const PERMS = {
  'room.use': ['owner', 'admin', 'member', 'guest'],
  'room.run': ['owner', 'admin', 'member'],
  'guest.invite': ['owner', 'admin'],
  'agent.create': ['owner', 'admin', 'member', 'guest'],
  'agent.manage_any': ['owner', 'admin'],
  'room.manage_any': ['owner', 'admin'],
  'trunk.manage': ['owner', 'admin'],
  'user.manage': ['owner', 'admin'],
  'audit.read': ['owner', 'admin', 'auditor'],
  'org.settings': ['owner'],
} satisfies Record<string, Role[]>;
export type Perm = keyof typeof PERMS;
export const can = (a: Actor, p: Perm) => a.type === 'user' && (PERMS[p] as Role[]).includes(a.role);
export const permissionsOf = (role: Role) => (Object.keys(PERMS) as Perm[]).filter((p) => (PERMS[p] as Role[]).includes(role));
