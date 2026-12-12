// One policy evaluator for all channels: web_ui, mcp_agent (acting for a user) and mcp_system (a service principal).
export type Role = 'admin' | 'sales_rep' | 'junior_rep' | 'auditor' | 'contractor';
export type Action =
  | 'deals:read' | 'deals:create' | 'deals:update' | 'deals:delete'
  | 'contacts:read' | 'contacts:create' | 'contacts:update' | 'contacts:delete'
  | 'tasks:read' | 'tasks:create' | 'tasks:update' | 'tasks:delete'
  | 'notes:read' | 'notes:create' | 'notes:delete' | 'notes:read_confidential';
export interface DataScope { accounts?: string[]; stages?: string[] } // a missing list means "no limit"; an empty list means "nothing"
export interface SystemAgent { id: string; owner: string; credentialId: string; tokenId: string; dataScope: DataScope }
export interface Actor { userId: string; role: Role; channel: 'web_ui' | 'mcp_agent' | 'mcp_system'; scopes: string[]; perms: Action[]; ceiling: string[]; agent?: SystemAgent }

// System agents can never be granted these, whatever their role says.
export const AGENT_HARD_DENY: Action[] = ['contacts:delete', 'deals:delete', 'tasks:delete', 'notes:delete', 'notes:read_confidential'];
export const isScoped = (d: DataScope) => !!(d.accounts || d.stages);
// Only the keys present on `row` are checked: contacts have no stage.
export function inScope(d: DataScope, row: { account?: string | null; stage?: string | null }) {
  const has = (list: string[] | undefined, v: string | null | undefined) => !list || v === undefined || list.some((x) => x.toLowerCase() === String(v ?? '').toLowerCase());
  return has(d.accounts, row.account) && has(d.stages, row.stage);
}

export const ROLES = ['admin', 'sales_rep', 'junior_rep', 'auditor', 'contractor'] as const;
// Seed values only. Live users and roles are stored in D1 and edited in the admin console.
export const SEED_USERS: [string, string, string, Role][] = [
  ['alice', 'Alice', 'VP of Sales', 'admin'], ['bob', 'Bob', 'Account Exec', 'sales_rep'], ['charlie', 'Charlie', 'SDR', 'junior_rep'],
  ['diana', 'Diana', 'Finance Analyst', 'auditor'], ['evan', 'Evan', 'Contractor', 'contractor'],
];

export const ALL_ACTIONS: Action[] = [
  'contacts:read', 'contacts:create', 'contacts:update', 'contacts:delete',
  'deals:read', 'deals:create', 'deals:update', 'deals:delete',
  'tasks:read', 'tasks:create', 'tasks:update', 'tasks:delete',
  'notes:read', 'notes:create', 'notes:delete', 'notes:read_confidential',
];

// Scopes keep their original names where they existed (deals.write = update a deal, contacts.create, ...).
export const SCOPE: Record<Action, string> = {
  'contacts:read': 'crm:contacts.read', 'contacts:create': 'crm:contacts.create', 'contacts:update': 'crm:contacts.write', 'contacts:delete': 'crm:contacts.delete',
  'deals:read': 'crm:deals.read', 'deals:create': 'crm:deals.create', 'deals:update': 'crm:deals.write', 'deals:delete': 'crm:deals.delete',
  'tasks:read': 'crm:tasks.read', 'tasks:create': 'crm:tasks.create', 'tasks:update': 'crm:tasks.write', 'tasks:delete': 'crm:tasks.delete',
  'notes:read': 'crm:notes.read', 'notes:create': 'crm:notes.create', 'notes:delete': 'crm:notes.delete', 'notes:read_confidential': 'crm:confidential.read',
};
export const ALL_SCOPES = Object.values(SCOPE);
export const ACTION_FOR_SCOPE: Record<string, Action> = Object.fromEntries(ALL_ACTIONS.map((x) => [SCOPE[x], x]));

export const SCOPE_LABEL: Record<string, string> = {
  'crm:contacts.read': 'View contacts', 'crm:contacts.create': 'Create contacts', 'crm:contacts.write': 'Edit contacts', 'crm:contacts.delete': 'Delete contacts',
  'crm:deals.read': 'View deals', 'crm:deals.create': 'Create deals', 'crm:deals.write': 'Edit deals and change stages', 'crm:deals.delete': 'Delete deals',
  'crm:tasks.read': 'View tasks', 'crm:tasks.create': 'Create tasks', 'crm:tasks.write': 'Edit and complete tasks', 'crm:tasks.delete': 'Delete tasks',
  'crm:notes.read': 'Read notes', 'crm:notes.create': 'Add notes', 'crm:notes.delete': 'Delete notes', 'crm:confidential.read': 'Read confidential notes',
};
// Groups drive the consent screen and the admin permission matrix.
export const GROUPS: { id: string; label: string; actions: Action[] }[] = [
  { id: 'contacts', label: 'Contacts', actions: ['contacts:read', 'contacts:create', 'contacts:update', 'contacts:delete'] },
  { id: 'deals', label: 'Deals', actions: ['deals:read', 'deals:create', 'deals:update', 'deals:delete'] },
  { id: 'tasks', label: 'Tasks', actions: ['tasks:read', 'tasks:create', 'tasks:update', 'tasks:delete'] },
  { id: 'notes', label: 'Notes', actions: ['notes:read', 'notes:create', 'notes:delete', 'notes:read_confidential'] },
];
// Scopes that start unticked on the consent screen: the agent only gets them if the person opts in.
export const SENSITIVE_SCOPES = ALL_ACTIONS.filter((x) => x.endsWith(':delete') || x === 'notes:read_confidential').map((x) => SCOPE[x]);

// What each role may do directly in the web app.
export const ROLE_PERMS: Record<Role, Action[]> = {
  admin: ALL_ACTIONS,
  sales_rep: ['contacts:read', 'contacts:create', 'contacts:update', 'contacts:delete', 'deals:read', 'deals:create', 'deals:update', 'tasks:read', 'tasks:create', 'tasks:update', 'tasks:delete', 'notes:read', 'notes:create', 'notes:delete'],
  junior_rep: ['contacts:read', 'contacts:create', 'contacts:update', 'deals:read', 'tasks:read', 'tasks:create', 'tasks:update', 'notes:read', 'notes:create'],
  auditor: ['contacts:read', 'deals:read', 'tasks:read', 'notes:read', 'notes:read_confidential'],
  contractor: ['contacts:read'],
};

const s = (...a: Action[]) => a.map((x) => SCOPE[x]);
// Default maximum scopes an agent may hold, per role. Deleting deals and reading confidential notes stay human-only by default.
export const SEED_CEILING: Record<Role, string[]> = {
  admin: s('contacts:read', 'contacts:create', 'contacts:update', 'contacts:delete', 'deals:read', 'deals:create', 'deals:update', 'tasks:read', 'tasks:create', 'tasks:update', 'tasks:delete', 'notes:read', 'notes:create'),
  sales_rep: s('contacts:read', 'contacts:create', 'contacts:update', 'deals:read', 'deals:create', 'deals:update', 'tasks:read', 'tasks:create', 'tasks:update', 'notes:read', 'notes:create'),
  junior_rep: s('contacts:read', 'contacts:create', 'contacts:update', 'tasks:read', 'tasks:create', 'tasks:update', 'notes:read', 'notes:create'),
  auditor: s('deals:read'),
  contractor: [],
};

export const maskEmail = (e: string) => (e || '').replace(/^(.)[^@]*/, '$1***');
export const maskPhone = (p: string) => (p ? p.replace(/\d(?=(?:\D*\d){2})/g, '*') : p);

// Edits and deletes of existing rows: everyone except admins may only touch rows they own.
const OWN_ROWS: Action[] = ['deals:update', 'deals:delete', 'contacts:update', 'contacts:delete', 'tasks:update', 'tasks:delete', 'notes:delete'];

export function decide(a: Actor, action: Action, res?: { owner_id?: string | null; account?: string | null; stage?: string | null }): { allowed: boolean; reason?: string } {
  const deny = (reason: string) => ({ allowed: false, reason });
  // 1. The user's own role always applies; an agent can never exceed its human.
  if (!a.perms.includes(action)) return deny(`role '${a.role}' lacks ${action}`);
  // System agents: hard-deny list, then role and grants, then token scopes, then data scope. The data scope replaces the row-owner rule.
  if (a.channel === 'mcp_system') {
    const scope = SCOPE[action], d = a.agent!.dataScope;
    if (AGENT_HARD_DENY.includes(action)) return deny(`system agents can never hold ${scope}`);
    if (!a.ceiling.includes(scope)) return deny(`agent '${a.agent!.id}' is not granted ${scope}`);
    if (!a.scopes.includes(scope)) return deny(`scope ${scope} is not in this token`);
    if (isScoped(d) && /^(tasks|notes):/.test(action)) return deny(`${action} cannot be limited by data scope, so scoped agents may not use it`);
    if (res && !inScope(d, res)) return deny('outside the data scope of this agent');
    return { allowed: true };
  }
  // 2. Row-level rule (only evaluated when a concrete row is given).
  if (res && OWN_ROWS.includes(action) && a.role !== 'admin' && res.owner_id !== a.userId)
    return deny(`row-level rule: ${action.split(':')[0].replace(/s$/, '')} is owned by '${res.owner_id ?? 'nobody'}', not '${a.userId}'`);
  // 3. Agent channel: ceiling ∩ consent.
  if (a.channel === 'mcp_agent') {
    const scope = SCOPE[action];
    if (!a.ceiling.includes(scope)) return deny(`corporate MCP policy does not allow agents to hold ${scope} for ${a.userId}`);
    if (!a.scopes.includes(scope)) return deny(`scope ${scope} was not approved at consent`);
  }
  return { allowed: true };
}
