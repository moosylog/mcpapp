// One policy evaluator for both channels (web_ui and mcp_agent).
export type Role = 'admin' | 'sales_rep' | 'junior_rep' | 'auditor' | 'contractor';
export type Action = 'deals:read' | 'deals:update' | 'deals:delete' | 'contacts:read' | 'contacts:create' | 'notes:read_confidential';
export interface Actor { userId: string; role: Role; channel: 'web_ui' | 'mcp_agent'; scopes: string[] }

export const USERS: Record<string, { name: string; title: string; role: Role }> = {
  alice: { name: 'Alice', title: 'VP of Sales', role: 'admin' },
  bob: { name: 'Bob', title: 'Account Exec', role: 'sales_rep' },
  charlie: { name: 'Charlie', title: 'SDR', role: 'junior_rep' },
  diana: { name: 'Diana', title: 'Finance Analyst', role: 'auditor' },
  evan: { name: 'Evan', title: 'Contractor', role: 'contractor' },
};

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

// Maximum scopes an agent may ever hold on behalf of each user (policy ceiling).
export const MCP_CEILING: Record<string, string[]> = {
  alice: ['crm:deals.read', 'crm:deals.write', 'crm:contacts.read', 'crm:contacts.create'],
  bob: ['crm:deals.read', 'crm:deals.write', 'crm:contacts.create'],
  charlie: ['crm:contacts.read', 'crm:contacts.create'],
  diana: ['crm:deals.read'],
  evan: [],
};

export const maskEmail = (e: string) => (e || '').replace(/^(.)[^@]*/, '$1***');

export function decide(a: Actor, action: Action, res?: { owner_id?: string }): { allowed: boolean; reason?: string } {
  const deny = (reason: string) => ({ allowed: false, reason });
  // 1. The user's own role always applies; an agent can never exceed its human.
  if (!ROLE_PERMS[a.role].includes(action)) return deny(`role '${a.role}' lacks ${action}`);
  // 2. Row-level rule.
  if (action === 'deals:update' && a.role === 'sales_rep' && res?.owner_id !== a.userId)
    return deny(`row-level rule: deal is owned by '${res?.owner_id}', not '${a.userId}'`);
  // 3. Agent channel: ceiling ∩ consent.
  if (a.channel === 'mcp_agent') {
    const scope = SCOPE[action];
    if (!MCP_CEILING[a.userId]?.includes(scope)) return deny(`corporate MCP policy does not allow agents to hold ${scope} for ${a.userId}`);
    if (!a.scopes.includes(scope)) return deny(`scope ${scope} was not approved at consent`);
  }
  return { allowed: true };
}
