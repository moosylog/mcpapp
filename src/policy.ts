// One policy evaluator for both channels (web_ui and mcp_agent).
export type Role = 'admin' | 'sales_rep' | 'junior_rep' | 'auditor' | 'contractor';
export type Action = 'deals:read' | 'deals:update' | 'deals:delete' | 'contacts:read' | 'contacts:create' | 'notes:read_confidential';
export interface Actor { userId: string; role: Role; channel: 'web_ui' | 'mcp_agent'; scopes: string[]; perms: Action[]; ceiling: string[] }

export const ROLES = ['admin', 'sales_rep', 'junior_rep', 'auditor', 'contractor'] as const;
// Seed values only. Live users and roles are stored in D1 and edited in the admin console.
export const SEED_USERS: [string, string, string, Role][] = [
  ['alice', 'Alice', 'VP of Sales', 'admin'], ['bob', 'Bob', 'Account Exec', 'sales_rep'], ['charlie', 'Charlie', 'SDR', 'junior_rep'],
  ['diana', 'Diana', 'Finance Analyst', 'auditor'], ['evan', 'Evan', 'Contractor', 'contractor'],
];

export const ALL_ACTIONS: Action[] = ['deals:read', 'deals:update', 'deals:delete', 'contacts:read', 'contacts:create', 'notes:read_confidential'];

// What each role may do directly in the web app.
export const ROLE_PERMS: Record<Role, Action[]> = {
  admin: ALL_ACTIONS,
  sales_rep: ['deals:read', 'deals:update', 'contacts:read', 'contacts:create'],
  junior_rep: ['deals:read', 'contacts:read', 'contacts:create'],
  auditor: ['deals:read', 'contacts:read', 'notes:read_confidential'],
  contractor: ['contacts:read'],
};

export const SCOPE: Record<Action, string> = {
  'deals:read': 'crm:deals.read',
  'deals:update': 'crm:deals.write',
  'deals:delete': 'crm:deals.delete',
  'contacts:read': 'crm:contacts.read',
  'contacts:create': 'crm:contacts.create',
  'notes:read_confidential': 'crm:confidential.read',
};
export const ALL_SCOPES = Object.values(SCOPE);

// Default maximum scopes an agent may hold, per role.
export const SEED_CEILING: Record<Role, string[]> = {
  admin: ['crm:deals.read', 'crm:deals.write', 'crm:contacts.read', 'crm:contacts.create'],
  sales_rep: ['crm:deals.read', 'crm:deals.write', 'crm:contacts.create'],
  junior_rep: ['crm:contacts.read', 'crm:contacts.create'],
  auditor: ['crm:deals.read'],
  contractor: [],
};
export const SCOPE_LABEL: Record<string, string> = {
  'crm:deals.read': 'View deals', 'crm:deals.write': 'Change deal stages', 'crm:deals.delete': 'Delete deals',
  'crm:contacts.read': 'View contacts', 'crm:contacts.create': 'Create contacts', 'crm:confidential.read': 'Read confidential notes',
};

export const maskEmail = (e: string) => (e || '').replace(/^(.)[^@]*/, '$1***');

export function decide(a: Actor, action: Action, res?: { owner_id?: string }): { allowed: boolean; reason?: string } {
  const deny = (reason: string) => ({ allowed: false, reason });
  // 1. The user's own role always applies; an agent can never exceed its human.
  if (!a.perms.includes(action)) return deny(`role '${a.role}' lacks ${action}`);
  // 2. Row-level rule.
  if (action === 'deals:update' && a.role === 'sales_rep' && res?.owner_id !== a.userId)
    return deny(`row-level rule: deal is owned by '${res?.owner_id}', not '${a.userId}'`);
  // 3. Agent channel: ceiling ∩ consent.
  if (a.channel === 'mcp_agent') {
    const scope = SCOPE[action];
    if (!a.ceiling.includes(scope)) return deny(`corporate MCP policy does not allow agents to hold ${scope} for ${a.userId}`);
    if (!a.scopes.includes(scope)) return deny(`scope ${scope} was not approved at consent`);
  }
  return { allowed: true };
}
