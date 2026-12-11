import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Env, R, STAGES, createContact, deleteDeal, listContacts, listDeals, readNotes, updateStage } from './crm';
import { ALL_ACTIONS, Actor, MCP_CEILING, SCOPE, USERS, decide } from './policy';

export interface Props { userId: string; scopes: string[] }

export function buildServer(env: Env, props: Props) {
  const a: Actor = { userId: props.userId, role: USERS[props.userId].role, channel: 'mcp_agent', scopes: props.scopes };
  const server = new McpServer({ name: 'crm-demo', version: '1.0.0' });
  const out = (r: R) =>
    r.ok
      ? { content: [{ type: 'text' as const, text: JSON.stringify(r.data, null, 2) }] }
      : { isError: true, content: [{ type: 'text' as const, text: `DENIED by policy: ${r.error}. Explain this to the user; do not try to work around it.` }] };

  server.tool('whoami_permissions', 'Show the active user, role, approved scopes and what each action currently allows.', {}, async () => ({
    content: [{ type: 'text' as const, text: JSON.stringify({
      user: props.userId, role: a.role, approvedScopes: a.scopes, policyCeiling: MCP_CEILING[props.userId],
      effective: Object.fromEntries(ALL_ACTIONS.map((x) => [SCOPE[x], decide(a, x, { owner_id: a.userId }).allowed])),
      note: 'deals.write is further limited to own deals for sales reps',
    }, null, 2) }],
  }));
  server.tool('list_deals', 'List deals (needs crm:deals.read). Emails are masked for auditors.', {}, async () => out(await listDeals(env, a)));
  server.tool('update_deal_stage', 'Change a deal stage (needs crm:deals.write; reps may only edit their own deals).',
    { id: z.number(), stage: z.enum(STAGES) }, async ({ id, stage }) => out(await updateStage(env, a, id, stage)));
  server.tool('list_contacts', 'List contacts (needs crm:contacts.read).', {}, async () => out(await listContacts(env, a)));
  server.tool('create_contact', 'Create a contact (needs crm:contacts.create).',
    { name: z.string(), email: z.string(), account: z.string().optional() }, async (c) => out(await createContact(env, a, c)));
  server.tool('read_confidential_notes', 'Read confidential M&A notes (needs crm:confidential.read; blocked for agents by policy).', {}, async () => out(await readNotes(env, a)));
  server.tool('delete_deal', 'Delete a deal (needs crm:deals.delete; blocked for agents by policy).',
    { id: z.number() }, async ({ id }) => out(await deleteDeal(env, a, id)));
  return server;
}
