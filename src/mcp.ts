import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  CONTACT_STATUSES, Env, R, STAGES, addNote, createContact, createDeal, createTask, deleteContact, deleteDeal, deleteNote, deleteTask, getContact, getDeal,
  importContacts, listContacts, listDeals, listNotes, listTasks, readNotes, searchAll, summary, updateContact, updateDeal, updateStage, updateTask,
} from './crm';
import { ALL_ACTIONS, Action, Actor, SCOPE, decide } from './policy';

export interface Props { userId: string; scopes: string[] }
export interface SystemProps { kind: 'system'; agentId: string; scopes: string[]; credentialId: string; tokenId: string }

// A system agent only sees tools it can use: any one of the listed actions is enough. whoami_permissions is always listed.
const READS: Action[] = ['contacts:read', 'deals:read', 'tasks:read'];
const NEEDS: Record<string, Action[]> = {
  crm_summary: READS, search_crm: READS,
  list_contacts: ['contacts:read'], get_contact: ['contacts:read'], create_contact: ['contacts:create'], bulk_create_contacts: ['contacts:create'], update_contact: ['contacts:update'], delete_contact: ['contacts:delete'],
  list_deals: ['deals:read'], get_deal: ['deals:read'], create_deal: ['deals:create'], update_deal: ['deals:update'], update_deal_stage: ['deals:update'], delete_deal: ['deals:delete'],
  list_tasks: ['tasks:read'], create_task: ['tasks:create'], update_task: ['tasks:update'], complete_task: ['tasks:update'], delete_task: ['tasks:delete'],
  list_notes: ['notes:read'], add_note: ['notes:create'], delete_note: ['notes:delete'], read_confidential_notes: ['notes:read_confidential'],
};
const SYSTEM_INSTRUCTIONS = `A sales CRM with contacts, deals, tasks and notes. You are a system agent with your own identity: no person is behind this session.
- You only have the tools and records an administrator granted. Call whoami_permissions to see them. If a call is denied, report it; do not work around it.
- Find a record's id with a list_* or search tool before you change it. Never guess ids.
- Updates are partial: send only the fields that change. Dates use YYYY-MM-DD. Amounts are whole dollars.`;

// Every error this server sends back starts with this, so it is recognisable behind gateways and proxies.
export const MCP_ERR = 'CRM MCP App: ';
const fail = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: MCP_ERR + message }] });
const ok = (data: unknown): R => ({ ok: true, data });

const INSTRUCTIONS = `A sales CRM with contacts, deals, tasks and notes. You act on behalf of one signed-in person and can never do more than they can.
- Start with whoami_permissions if you are unsure what is allowed. If a call is denied, tell the user why; do not try to work around it.
- Use search_crm or the list_* tools to find a record's id before you update or delete it. Never guess ids.
- Updates are partial: send only the fields that change. Pass an empty string to clear a text field.
- Reps can only edit or delete records they own. Deletes cannot be undone, so confirm with the user first.
- Dates use YYYY-MM-DD. Amounts are whole dollars.`;

const id = (what: string) => z.number().int().positive().describe(`Id of the ${what}`);
const paging = { limit: z.number().int().min(1).max(200).optional().describe('Page size, default 50'), offset: z.number().int().min(0).optional().describe('Rows to skip') };
const status = z.enum(CONTACT_STATUSES);
const stage = z.enum(STAGES);
const owner = z.string().optional().describe("Owner's username. 'me' means the signed-in user. Only admins may assign records to someone else.");
const date = (what: string) => z.string().optional().describe(`${what}, YYYY-MM-DD. Empty string clears it.`);

const contactFields = {
  email: z.string().optional().describe('Email address'), phone: z.string().optional(), job_title: z.string().optional(), account: z.string().optional().describe('Company name'),
  status: status.optional(), is_public: z.boolean().optional().describe('Visible to contractors'),
};
const dealFields = {
  account: z.string().optional().describe('Company name'), amount: z.number().min(0).optional().describe('Deal value in whole dollars'), stage: stage.optional(), close_date: date('Expected close date'),
  contact_id: z.number().int().positive().nullable().optional().describe('Link to a contact by id; null unlinks'), contact_email: z.string().optional(),
};
const taskFields = {
  due_date: date('Due date'), contact_id: z.number().int().positive().nullable().optional().describe('Link to a contact by id; null unlinks'),
  deal_id: z.number().int().positive().nullable().optional().describe('Link to a deal by id; null unlinks'),
};
const patch = <T extends { id: number }>(x: T) => { const { id: _id, ...rest } = x; return rest; };

export function buildServer(env: Env, a: Actor) {
  const server = new McpServer({ name: 'crm-demo', version: '2.0.0' }, { instructions: a.agent ? SYSTEM_INSTRUCTIONS : INSTRUCTIONS });
  const out = (r: R) =>
    r.ok
      ? { content: [{ type: 'text' as const, text: JSON.stringify(r.data, null, 2) }] }
      : r.code === 'denied' || !r.code
        ? fail(`DENIED by policy: ${r.error}. Explain this to the user; do not try to work around it.`)
        : fail(`Error: ${r.error}`);

  const RO = { readOnlyHint: true, openWorldHint: false };
  const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const EDIT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
  const tool = <S extends z.ZodRawShape>(name: string, title: string, description: string, annotations: any, inputSchema: S, fn: (args: z.infer<z.ZodObject<S>>) => Promise<R>) => {
    if (a.agent && NEEDS[name] && !NEEDS[name].some((x) => decide(a, x).allowed)) return;
    server.registerTool(name, { title, description, inputSchema, annotations: { title, ...annotations } }, (async (args: any) => {
      try { return out(await fn(args)); } // an unexpected exception also comes back as a prefixed error
      catch (e) { console.error(`${MCP_ERR}tool ${name} failed`, e); return fail(`Error: internal error in ${name}: ${e instanceof Error ? e.message : String(e)}`); }
    }) as any);
  };

  tool('whoami_permissions', 'Show my permissions', 'Show the active user, role, approved scopes and what each action currently allows. Call this first if unsure what you may do.', RO, {}, async () => ok({
    principalType: a.agent ? 'system' : 'delegated', ...(a.agent ? { agentId: a.agent.id, owner: a.agent.owner, dataScope: a.agent.dataScope } : {}),
    user: a.userId, role: a.role, approvedScopes: a.scopes, policyCeiling: a.ceiling,
    effective: Object.fromEntries(ALL_ACTIONS.map((x) => [SCOPE[x], decide(a, x, { owner_id: a.userId }).allowed])),
    note: a.agent ? 'Records are limited by the data scope.' : 'Edits and deletes are further limited to records you own, unless your role is admin.',
  }));
  tool('crm_summary', 'CRM summary', 'Pipeline totals by stage (open, weighted forecast, won, lost), open and overdue tasks, and the contact count. Parts you cannot read are left out. Needs any of deals/tasks/contacts read.', RO, {}, () => summary(env, a));
  tool('search_crm', 'Search the CRM', 'Search contacts, deals and tasks by text in one call. Use it to find ids. Only searches what this session may read (needs crm:contacts.read, crm:deals.read or crm:tasks.read).', RO,
    { query: z.string().min(1).describe('Text to look for in names, emails, accounts, titles'), limit: z.number().int().min(1).max(25).optional().describe('Max results per type, default 10') },
    ({ query, limit }) => searchAll(env, a, query, limit ?? 10));

  // Contacts
  tool('list_contacts', 'List contacts', 'List contacts with optional filters (needs crm:contacts.read). Contractors only see public contacts; auditor agents get masked emails and phones.', RO,
    { query: z.string().optional().describe('Matches name, email, account, phone, job title'), status: status.optional(), account: z.string().optional(), owner_id: owner, ...paging }, (f) => listContacts(env, a, f));
  tool('get_contact', 'Get a contact', 'One contact with its deals, tasks and notes (needs crm:contacts.read; related data needs the matching read scopes).', RO, { id: id('contact') }, ({ id }) => getContact(env, a, id));
  tool('create_contact', 'Create a contact', 'Create a contact owned by the signed-in user (needs crm:contacts.create). Fails if the email already exists.', WRITE,
    { name: z.string().min(1).describe('Full name'), ...contactFields, owner_id: owner }, (c) => createContact(env, a, c));
  tool('bulk_create_contacts', 'Create many contacts', 'Create up to 50 contacts in one call (needs crm:contacts.create). Rows that fail validation or duplicate an email are skipped and reported.', WRITE,
    { contacts: z.array(z.object({ name: z.string().min(1), ...contactFields })).min(1).max(50) }, ({ contacts }) => importContacts(env, a, contacts));
  tool('update_contact', 'Update a contact', 'Change fields on a contact (needs crm:contacts.write; non-admins may only edit contacts they own). Send only the fields that change.', EDIT,
    { id: id('contact'), name: z.string().min(1).optional(), ...contactFields, owner_id: owner }, (x) => updateContact(env, a, x.id, patch(x)));
  tool('delete_contact', 'Delete a contact', 'Permanently delete a contact (needs crm:contacts.delete; non-admins may only delete their own). Linked deals and tasks are kept but unlinked. Confirm with the user first.', DELETE,
    { id: id('contact') }, ({ id }) => deleteContact(env, a, id));

  // Deals
  tool('list_deals', 'List deals', 'List deals with optional filters (needs crm:deals.read). Auditor agents get masked emails.', RO,
    { query: z.string().optional().describe('Matches deal name, account, contact email'), stage: stage.optional(), open_only: z.boolean().optional().describe('Hide closed deals'), owner_id: owner, contact_id: z.number().int().positive().optional(), ...paging },
    ({ open_only, ...f }) => listDeals(env, a, { ...f, open: open_only }));
  tool('get_deal', 'Get a deal', 'One deal with its contact, tasks and notes (needs crm:deals.read).', RO, { id: id('deal') }, ({ id }) => getDeal(env, a, id));
  tool('create_deal', 'Create a deal', 'Create a deal owned by the signed-in user (needs crm:deals.create). Stage defaults to Prospecting. Linking a contact fills in the account and email.', WRITE,
    { name: z.string().min(1), ...dealFields, owner_id: owner }, (d) => createDeal(env, a, d));
  tool('update_deal', 'Update a deal', 'Change fields on a deal, including its stage (needs crm:deals.write; reps may only edit their own deals). Send only the fields that change. Moving to a Closed stage sets the close date to today.', EDIT,
    { id: id('deal'), name: z.string().min(1).optional(), ...dealFields, owner_id: owner }, (x) => updateDeal(env, a, x.id, patch(x)));
  tool('update_deal_stage', 'Change a deal stage', 'Change only the stage of a deal (needs crm:deals.write; reps may only edit their own deals).', EDIT,
    { id: id('deal'), stage }, ({ id, stage }) => updateStage(env, a, id, stage));
  tool('delete_deal', 'Delete a deal', 'Permanently delete a deal (needs crm:deals.delete, blocked for agents by default policy). Confirm with the user first.', DELETE, { id: id('deal') }, ({ id }) => deleteDeal(env, a, id));

  // Tasks
  tool('list_tasks', 'List tasks', 'List tasks, open ones by default, soonest due first (needs crm:tasks.read).', RO,
    { status: z.enum(['open', 'done', 'all']).optional(), owner_id: owner, due_before: z.string().optional().describe('Only tasks due on or before this date, YYYY-MM-DD'), contact_id: z.number().int().positive().optional(), deal_id: z.number().int().positive().optional(), query: z.string().optional(), ...paging },
    (f) => listTasks(env, a, f));
  tool('create_task', 'Create a task', 'Create a follow-up task owned by the signed-in user (needs crm:tasks.create). Optionally link it to a contact and/or deal.', WRITE,
    { title: z.string().min(1), ...taskFields, owner_id: owner }, (t) => createTask(env, a, t));
  tool('update_task', 'Update a task', 'Change a task (needs crm:tasks.write; non-admins may only edit their own tasks).', EDIT,
    { id: id('task'), title: z.string().min(1).optional(), done: z.boolean().optional(), ...taskFields, owner_id: owner }, (x) => updateTask(env, a, x.id, patch(x)));
  tool('complete_task', 'Complete a task', 'Mark a task done, or reopen it with done=false (needs crm:tasks.write; non-admins may only edit their own tasks).', EDIT,
    { id: id('task'), done: z.boolean().optional().describe('Default true') }, ({ id, done }) => updateTask(env, a, id, { done: done ?? true }));
  tool('delete_task', 'Delete a task', 'Permanently delete a task (needs crm:tasks.delete; non-admins may only delete their own). Confirm with the user first.', DELETE, { id: id('task') }, ({ id }) => deleteTask(env, a, id));

  // Notes
  tool('list_notes', 'List notes', 'List notes, newest first, optionally for one contact or deal. Confidential notes are never included here (needs crm:notes.read).', RO,
    { contact_id: z.number().int().positive().optional(), deal_id: z.number().int().positive().optional(), ...paging }, (f) => listNotes(env, a, f));
  tool('add_note', 'Add a note', 'Attach a note to a contact and/or a deal (needs crm:notes.create). Confidential notes also need crm:confidential.read.', WRITE,
    { body: z.string().min(1).max(4000), contact_id: z.number().int().positive().optional(), deal_id: z.number().int().positive().optional(), confidential: z.boolean().optional() }, (n) => addNote(env, a, n));
  tool('delete_note', 'Delete a note', 'Permanently delete a note (needs crm:notes.delete; non-admins may only delete notes they wrote).', DELETE, { id: id('note') }, ({ id }) => deleteNote(env, a, id));
  tool('read_confidential_notes', 'Read confidential notes', 'Read confidential M&A and pricing notes (needs crm:confidential.read; blocked for agents by default policy).', RO, {}, () => readNotes(env, a));

  // Prompts: ready-made starting points that tell the model which tools to use. They assume a person, so system agents get none.
  if (a.agent) return server;
  const prompt = (name: string, title: string, description: string, text: string | ((args: any) => string), argsSchema?: z.ZodRawShape) =>
    server.registerPrompt(name, { title, description, ...(argsSchema ? { argsSchema } : {}) } as any, ((args: any) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: typeof text === 'function' ? text(args) : text } }] })) as any);
  prompt('pipeline_review', 'Pipeline review', 'Review the open pipeline and flag risks.',
    'Review my open pipeline. Call crm_summary and list_deals with open_only=true, then tell me: the total and weighted value, the three biggest deals, any deal with a close date in the past or the next 14 days, and which deals have no open task. Finish with the three most useful next actions.');
  prompt('daily_plan', 'Plan my day', 'Turn open tasks into a plan for today.',
    'Plan my day. Call list_tasks with owner_id="me" and due_before set to today plus 2 days, plus list_deals with owner_id="me" and open_only=true. Group what is overdue, due today and coming up, and suggest an order of work.');
  prompt('account_brief', 'Account brief', 'Brief me on one company before a meeting.',
    (args) => `Prepare a briefing on the account "${args.account}". Use search_crm to find its contacts and deals, then get_contact and get_deal for the details and notes. Summarise who is who, where each deal stands, open tasks, and what to ask in the next meeting.`,
    { account: z.string().describe('Company name') });
  return server;
}

