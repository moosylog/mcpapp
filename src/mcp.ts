import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Env, R, STAGES, createContact, deleteDeal, listContacts, listDeals, readNotes, updateStage } from './crm';
import { ALL_ACTIONS, Actor, SCOPE, decide } from './policy';

export interface Props { userId: string; scopes: string[] }

// Every error this server sends back starts with this, so it is recognisable behind gateways and proxies.
export const MCP_ERR = 'CRM MCP App: ';
const fail = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: MCP_ERR + message }] });

export function buildServer(env: Env, a: Actor) {
  const server = new McpServer({ name: 'crm-demo', version: '1.0.0' });
  const out = (r: R) =>
    r.ok
      ? { content: [{ type: 'text' as const, text: JSON.stringify(r.data, null, 2) }] }
      : fail(r.denied ? `DENIED by policy: ${r.error}. Explain this to the user; do not try to work around it.` : r.error);
  // Tools run through this wrapper so an unexpected exception also comes back as a prefixed error.
  const tool = (name: string, description: string, shape: any, run: (args: any) => Promise<any>) =>
    server.tool(name, description, shape, (async (args: any) => {
      try { return await run(args); }
      catch (e) { console.error(`${MCP_ERR}tool ${name} failed`, e); return fail(`internal error in ${name}: ${e instanceof Error ? e.message : String(e)}`); }
    }) as any);

  tool('whoami_permissions', 'Show the active user, role, approved scopes and what each action currently allows.', {}, async () => ({
    content: [{ type: 'text' as const, text: JSON.stringify({
      user: a.userId, role: a.role, approvedScopes: a.scopes, policyCeiling: a.ceiling,
      effective: Object.fromEntries(ALL_ACTIONS.map((x) => [SCOPE[x], decide(a, x, { owner_id: a.userId }).allowed])),
      note: 'deals.write is further limited to own deals for sales reps',
    }, null, 2) }],
  }));
  tool('list_deals', 'List deals (needs crm:deals.read). Emails are masked for auditors.', {}, async () => out(await listDeals(env, a)));
  tool('update_deal_stage', 'Change a deal stage (needs crm:deals.write; reps may only edit their own deals).',
    { id: z.number(), stage: z.enum(STAGES) }, async ({ id, stage }) => out(await updateStage(env, a, id, stage)));
  tool('list_contacts', 'List contacts (needs crm:contacts.read).', {}, async () => out(await listContacts(env, a)));
  tool('create_contact', 'Create a contact (needs crm:contacts.create).',
    { name: z.string(), email: z.string(), account: z.string().optional() }, async (c) => out(await createContact(env, a, c)));
  tool('read_confidential_notes', 'Read confidential M&A notes (needs crm:confidential.read; blocked for agents by policy).', {}, async () => out(await readNotes(env, a)));
  tool('delete_deal', 'Delete a deal (needs crm:deals.delete; blocked for agents by policy).',
    { id: z.number() }, async ({ id }) => out(await deleteDeal(env, a, id)));
  return server;
}
