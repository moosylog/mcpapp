// End-to-end checks against a running Worker:  npx wrangler dev --local   then   node test/e2e.mjs
// Needs the default demo passwords (demo1234). Run it against a fresh local database; it changes data.
import { createHash, randomBytes } from 'node:crypto';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
let passed = 0, failed = 0;
const check = (name, cond, extra = '') => { cond ? passed++ : failed++; console.log(`${cond ? '  ok  ' : ' FAIL '} ${name}${cond ? '' : '  ' + extra}`); };
const section = (t) => console.log(`\n${t}`);

class Session {
  constructor() { this.cookie = ''; }
  async req(path, { method = 'GET', body, headers = {}, raw = false } = {}) {
    const res = await fetch(BASE + path, { method, redirect: 'manual', headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(method === 'POST' ? { Origin: BASE } : {}), ...headers }, body });
    const sc = res.headers.get('set-cookie'); if (sc) this.cookie = sc.split(';')[0];
    return raw ? res : res;
  }
  async login(user, pw = 'demo1234') {
    const r = await this.req('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `username=${user}&password=${encodeURIComponent(pw)}&next=/` });
    return r.status === 302 && r.headers.get('set-cookie');
  }
  async api(path, body) {
    const r = await this.req(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({})); j.status = r.status; return j;
  }
}
const as = async (u) => { const s = new Session(); if (!(await s.login(u))) throw new Error('login failed for ' + u); return s; };

/* ------------------------------------------------------------------ web API */
const alice = await as('alice'), bob = await as('bob'), charlie = await as('charlie'), diana = await as('diana'), evan = await as('evan');

section('Snapshot');
let st = await alice.api('/api/state');
check('state has contacts, deals, tasks, notes', st.contacts.length >= 8 && st.deals.length >= 7 && st.tasks.length >= 6 && st.notes.length >= 5);
check('16 actions in the permission list', st.perms.length === 16);
check('admin can edit and delete every contact', st.contacts.every((c) => c.canEdit && c.canDelete));
const bst = await bob.api('/api/state');
check("bob can edit only his own contacts", bst.contacts.every((c) => c.canEdit === (c.owner_id === 'bob')));
check('bob sees no confidential notes', bst.notes.every((n) => !n.confidential));
check('alice sees confidential notes', st.notes.some((n) => n.confidential));

section('Contacts: create, edit, delete');
let r = await alice.api('/api/contacts/create', { name: 'Test Person', email: 'Test.Person@Example.com', phone: '+1 555 0100', account: 'Testco', status: 'Lead' });
check('create contact', r.ok && r.data.email === 'test.person@example.com', JSON.stringify(r));
const cid = r.data?.id;
r = await alice.api('/api/contacts/create', { name: 'Dup', email: 'test.person@example.com' });
check('duplicate email rejected (422)', !r.ok && r.status === 422 && /already exists/.test(r.error), JSON.stringify(r));
r = await alice.api('/api/contacts/create', { name: 'Bad', email: 'not-an-email' });
check('invalid email rejected', !r.ok && r.status === 422);
r = await alice.api('/api/contacts/create', { email: 'x@y.co' });
check('name is required', !r.ok && /name/.test(r.error));
r = await alice.api('/api/contacts/update', { id: cid, phone: '+1 555 0199', job_title: 'CTO', status: 'Customer' });
check('update contact', r.ok && r.data.phone === '+1 555 0199' && r.data.job_title === 'CTO' && r.data.status === 'Customer' && r.data.via === 'web_ui', JSON.stringify(r));
r = await alice.api('/api/contacts/update', { id: cid, status: 'Nonsense' });
check('invalid status rejected', !r.ok && r.status === 422);
r = await alice.api('/api/contacts/update', { id: 99999, name: 'x' });
check('update missing contact is 404', r.status === 404);
r = await alice.api('/api/contacts/update', { id: cid, phone: '+1 555 0199' });
check('no-op update reports unchanged', r.ok && r.data.unchanged === true);
r = await alice.api('/api/contacts/update', { id: cid, job_title: '' });
check('empty string clears a field', r.ok && r.data.job_title === '');

section('Row-level and role rules');
r = await bob.api('/api/contacts/update', { id: 1, phone: '1' });
check("bob cannot edit alice's contact (403)", !r.ok && r.status === 403 && /row-level/.test(r.error), JSON.stringify(r));
r = await bob.api('/api/contacts/update', { id: 2, phone: '+1 212 555 0000' });
check('bob can edit his own contact', r.ok);
r = await bob.api('/api/deals/update', { id: 4, amount: 1 });
check("bob cannot edit charlie's deal", !r.ok && r.status === 403 && /row-level/.test(r.error));
r = await bob.api('/api/deals/stage', { id: 2, stage: 'Negotiation' });
check('bob can move his own deal', r.ok);
r = await bob.api('/api/deals/delete', { id: 2 });
check('bob cannot delete deals (role)', !r.ok && r.status === 403 && /lacks deals:delete/.test(r.error));
r = await bob.api('/api/contacts/create', { name: 'Handoff', email: 'handoff@example.com', owner_id: 'alice' });
check('non-admin cannot assign another owner', !r.ok && r.status === 403 && /only admins/.test(r.error), JSON.stringify(r));
r = await alice.api('/api/contacts/create', { name: 'For Bob', email: 'forbob@example.com', owner_id: 'bob' });
check('admin can assign an owner', r.ok && r.data.owner_id === 'bob');
r = await alice.api('/api/contacts/create', { name: 'Ghost', email: 'ghost@example.com', owner_id: 'nobody' });
check('unknown owner rejected', !r.ok && r.status === 422);
r = await charlie.api('/api/contacts/delete', { id: 4 });
check('junior rep cannot delete contacts (role)', !r.ok && r.status === 403);
r = await diana.api('/api/contacts/create', { name: 'Nope' });
check('auditor cannot create', !r.ok && r.status === 403);
r = await evan.api('/api/contacts/update', { id: 1, name: 'x' });
check('contractor cannot edit', !r.ok && r.status === 403);
const est = await evan.api('/api/state');
check('contractor sees only public contacts', est.contacts.length > 0 && est.contacts.every((c) => c.is_public) && est.deals.length === 0 && est.tasks.length === 0);
r = await bob.api('/api/contacts/delete', { id: 3 });
check('bob can delete his own contact', r.ok);
st = await alice.api('/api/state');
check('deleted contact is gone and its deal is unlinked', !st.contacts.find((c) => c.id === 3) && st.deals.find((d) => d.id === 3).contact_id === null);
r = await alice.api('/api/contacts/delete', { id: cid });
check('admin can delete any contact', r.ok);

section('Deals');
r = await alice.api('/api/deals/create', { name: 'Big Deal', contact_id: 1, amount: 50000, stage: 'Qualified', close_date: '2027-01-31' });
check('create deal fills account and email from the contact', r.ok && r.data.account === 'Acme Corp' && r.data.contact_email === 'jane.doe@acme.com', JSON.stringify(r));
const did = r.data?.id;
r = await alice.api('/api/deals/update', { id: did, amount: -5 });
check('negative amount rejected', !r.ok && r.status === 422);
r = await alice.api('/api/deals/update', { id: did, stage: 'Closed Won' });
check('closing a deal stamps the close date', r.ok && r.data.stage === 'Closed Won' && r.data.close_date === new Date().toISOString().slice(0, 10), JSON.stringify(r));
r = await alice.api('/api/deals/create', { name: 'X', close_date: 'tomorrow' });
check('bad date rejected', !r.ok && r.status === 422);
r = await alice.api('/api/deals/delete', { id: did });
check('admin can delete a deal', r.ok);

section('Tasks and notes');
r = await bob.api('/api/tasks/create', { title: 'Call Globex', due_date: '2027-01-02', contact_id: 2, deal_id: 2 });
check('create task with links', r.ok && r.data.contact_id === 2 && r.data.owner_id === 'bob');
const tid = r.data?.id;
r = await bob.api('/api/tasks/update', { id: tid, done: true });
check('complete task', r.ok && r.data.done === 1);
r = await charlie.api('/api/tasks/update', { id: tid, done: false });
check("charlie cannot edit bob's task", !r.ok && r.status === 403);
r = await bob.api('/api/tasks/delete', { id: tid });
check('delete own task', r.ok);
r = await bob.api('/api/notes/create', { contact_id: 2, body: 'Asked for pricing.' });
check('bob adds a note', r.ok && r.data.confidential === 0 && r.data.author_id === 'bob');
const nid = r.data?.id;
r = await bob.api('/api/notes/create', { contact_id: 2, body: 'secret', confidential: true });
check('bob cannot add confidential notes', !r.ok && r.status === 403);
r = await alice.api('/api/notes/create', { deal_id: 1, body: 'Floor price 200k', confidential: true });
check('admin adds a confidential note', r.ok && r.data.confidential === 1);
r = await bob.api('/api/notes/create', { body: 'floating' });
check('note must be attached to something', !r.ok && r.status === 422);
r = await charlie.api('/api/notes/delete', { id: nid });
check("charlie cannot delete bob's note", !r.ok && r.status === 403);
r = await bob.api('/api/notes/delete', { id: nid });
check('author deletes own note', r.ok);

section('CSV import and export');
r = await alice.api('/api/contacts/import', { rows: [{ name: 'Imp One', email: 'imp1@example.com', account: 'ImpCo' }, { name: 'Imp Two', email: 'imp2@example.com' }, { name: 'Imp Dup', email: 'imp1@example.com' }, { name: '=HYPERLINK("http://evil")', email: 'evil@example.com' }] });
check('import creates 3 and skips the duplicate', r.ok && r.data.created === 3 && r.data.skipped.length === 1 && r.data.skipped[0].row === 3, JSON.stringify(r));
let csv = await (await alice.req('/api/export/contacts.csv')).text();
check('export has a header and rows', csv.startsWith('id,name,email') && csv.split('\r\n').length > 8);
check('export neutralises spreadsheet formulas', csv.includes(`'=HYPERLINK`) && !/(^|,)=HYPERLINK/m.test(csv));
const ex = await evan.req('/api/export/deals.csv');
check('export respects permissions', ex.status === 403);

section('Account management (the reported problem)');
r = await alice.api('/api/admin/user', { create: true, id: 'zoe', name: 'Zoe Park', title: 'AE', password: 'zoes-first-pw', role: 'sales_rep' });
check('admin adds a user', r.ok, JSON.stringify(r));
const zoe = new Session(); check('new user can sign in', !!(await zoe.login('zoe', 'zoes-first-pw')));
r = await alice.api('/api/admin/user', { create: true, id: 'zoe', name: 'Again', password: 'whatever123', role: 'sales_rep' });
check('duplicate username rejected', !r.ok);
r = await alice.api('/api/admin/user', { create: true, id: 'x', name: 'Short', password: 'short', role: 'sales_rep' });
check('weak password / bad username rejected', !r.ok);
r = await bob.api('/api/admin/user', { id: 'bob', role: 'admin' });
check('non-admin cannot reach admin API', !r.ok && r.status === 403);
r = await alice.api('/api/admin/user', { id: 'zoe', password: 'zoes-second-pw' });
check('admin resets a password', r.ok);
check('old password no longer works', !(await new Session().login('zoe', 'zoes-first-pw')));
const z1 = new Session(), z2 = new Session(); await z1.login('zoe', 'zoes-second-pw'); await z2.login('zoe', 'zoes-second-pw');
check('admin reset ended the earlier session', (await zoe.api('/api/state')).status === 401);
r = await z1.api('/api/me/password', { current: 'wrong-pass', next: 'brand-new-pw-1' });
check('self-service: wrong current password refused', !r.ok && /current password/.test(r.error));
r = await z1.api('/api/me/password', { current: 'zoes-second-pw', next: 'short' });
check('self-service: short new password refused', !r.ok);
r = await z1.api('/api/me/password', { current: 'zoes-second-pw', next: 'brand-new-pw-1' });
check('self-service: change own password', r.ok, JSON.stringify(r));
check('current session stays signed in', (await z1.api('/api/state')).status === 200);
check('other sessions are signed out', (await z2.api('/api/state')).status === 401);
check('new password works', !!(await new Session().login('zoe', 'brand-new-pw-1')));
r = await z1.api('/api/me/profile', { name: 'Zoe P.', title: 'Senior AE' });
check('self-service: edit profile', r.ok && (await z1.api('/api/state')).me.title === 'Senior AE');
r = await z1.api('/api/contacts/create', { name: 'Zoe Lead', email: 'zoe.lead@example.com' });
const zc = r.data?.id;
r = await alice.api('/api/admin/user', { id: 'alice', active: 0 });
check('admin cannot disable self', !r.ok);
r = await alice.api('/api/admin/user/delete', { id: 'alice' });
check('admin cannot delete self', !r.ok);
r = await alice.api('/api/admin/user', { id: 'zoe', active: 0 });
check('admin disables a user', r.ok);
check('disabled user is signed out', (await z1.api('/api/state')).status === 401);
check('disabled user cannot sign in', !(await new Session().login('zoe', 'brand-new-pw-1')));
r = await alice.api('/api/admin/user/delete', { id: 'zoe', reassignTo: 'bob' });
check('admin deletes a user and reassigns their records', r.ok, JSON.stringify(r));
st = await alice.api('/api/state');
check("the deleted user's contact now belongs to bob", st.contacts.find((c) => c.id === zc)?.owner_id === 'bob');
check('deleted user is gone', !(await alice.api('/api/access')).users.some((u) => u.id === 'zoe'));
let lock = new Session(); for (let i = 0; i < 5; i++) await lock.login('charlie', 'wrong-wrong');
check('five bad passwords lock the account', !(await new Session().login('charlie', 'demo1234')));
r = await alice.api('/api/admin/user', { id: 'charlie', name: 'Charlie' });
check('admin save clears the lock', r.ok && !!(await new Session().login('charlie', 'demo1234')));

section('Roles and safety');
r = await bob.api('/api/admin/role', { role: 'sales_rep', perms: [], agent: [] });
check('non-admin cannot edit roles', r.status === 403);
const acc = await alice.api('/api/access');
const rep = acc.roles.find((x) => x.role === 'sales_rep');
check('role matrix covers the new actions', rep.perms.includes('contacts:update') && rep.perms.includes('tasks:create') && acc.actions.length === 16);
r = await alice.req('/api/contacts/create', { method: 'POST', headers: { 'content-type': 'application/json', Origin: 'https://evil.example' }, body: '{}' });
check('cross-site POST blocked', r.status === 403);
r = await bob.api('/api/reset', {});
check('only admins can reset', r.status === 403);
const ui = await alice.req('/');
const html = await ui.text(), csp = ui.headers.get('content-security-policy') || '', nonce = (csp.match(/'nonce-([a-f0-9]+)'/) || [])[1];
check('UI is served with a nonce CSP', ui.status === 200 && !!nonce && html.includes(`<script nonce="${nonce}">`) && !html.includes('__NONCE__'));
check('UI has no inline event handlers', !/\son(click|change|input|submit|load)=/i.test(html));
check('signed-out visitors are redirected to /login', (await new Session().req('/')).status === 302);

/* ------------------------------------------------------------------ OAuth + MCP */
section('MCP: OAuth flow');
async function connect(user, pickScopes) {
  const s = await as(user);
  const reg = await (await fetch(BASE + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'e2e client', redirect_uris: ['http://localhost:9/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) })).json();
  const verifier = randomBytes(32).toString('base64url'), challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'http://localhost:9/cb', state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256', scope: 'crm:contacts.read crm:contacts.create crm:contacts.write crm:contacts.delete crm:deals.read crm:deals.create crm:deals.write crm:deals.delete crm:tasks.read crm:tasks.create crm:tasks.write crm:tasks.delete crm:notes.read crm:notes.create crm:notes.delete crm:confidential.read', resource: BASE + '/mcp' });
  const pageRes = await s.req('/authorize?' + q);
  const page = await pageRes.text();
  const consent = (page.match(/name="consent" value="([a-f0-9]+)"/) || [])[1];
  if (!consent) return { blocked: true, status: pageRes.status, page };
  const boxes = [...page.matchAll(/<input type="checkbox" name="scopes" value="([^"]+)" (checked)?\s*(disabled)?/g)].map((m) => ({ scope: m[1], checked: !!m[2], disabled: !!m[3] }));
  const granted = pickScopes ? pickScopes(boxes) : boxes.filter((b) => !b.disabled && b.checked).map((b) => b.scope);
  const form = new URLSearchParams({ consent, decision: 'allow' }); granted.forEach((g) => form.append('scopes', g));
  const done = await s.req('/authorize?' + q, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
  const code = new URL(done.headers.get('location')).searchParams.get('code');
  const tok = await (await fetch(BASE + '/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:9/cb', client_id: reg.client_id, code_verifier: verifier }) })).json();
  let id = 1;
  const rpc = async (method, params = {}) => {
    const res = await fetch(BASE + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + tok.access_token }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) });
    const text = await res.text(); const line = text.split('\n').find((l) => l.startsWith('data:'));
    return JSON.parse(line ? line.slice(5) : text);
  };
  const call = async (name, args = {}) => { const j = await rpc('tools/call', { name, arguments: args }); const t = j.result?.content?.[0]?.text ?? JSON.stringify(j); let data; try { data = JSON.parse(t); } catch { data = t; } return { error: !!j.result?.isError || !!j.error, text: t, data }; };
  return { boxes, granted, token: tok, rpc, call, page };
}
const A = await connect('alice', (boxes) => boxes.filter((b) => !b.disabled).map((b) => b.scope));
check('consent screen lists every scope, grouped', A.boxes.length === 16 && /<legend>Contacts<\/legend>/.test(A.page));
const sensitive = A.boxes.filter((b) => /\.delete$|confidential/.test(b.scope));
check('destructive and confidential scopes are never pre-ticked, even when the client asks for them', sensitive.length === 5 && sensitive.every((b) => !b.checked), JSON.stringify(sensitive));
check('ordinary scopes are pre-ticked', A.boxes.filter((b) => !/\.delete$|confidential/.test(b.scope) && !b.disabled).every((b) => b.checked));
check('scopes outside the admin ceiling are shown but disabled', A.boxes.filter((b) => b.disabled).map((b) => b.scope).sort().join() === 'crm:confidential.read,crm:deals.delete,crm:notes.delete');
check('token issued', !!A.token.access_token);

section('MCP: tools');
const init = await A.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
check('server sends instructions', /sales CRM/.test(init.result?.instructions || ''), JSON.stringify(init).slice(0, 200));
const tl = (await A.rpc('tools/list')).result.tools, names = tl.map((t) => t.name);
check(`${tl.length} tools are listed`, tl.length === 24, names.join(','));
for (const n of ['update_contact', 'delete_contact', 'create_deal', 'update_deal', 'delete_deal', 'list_tasks', 'create_task', 'complete_task', 'add_note', 'search_crm', 'crm_summary', 'bulk_create_contacts']) check(`tool ${n} exists`, names.includes(n));
check('delete tools are marked destructive', tl.filter((t) => t.name.startsWith('delete_')).every((t) => t.annotations?.destructiveHint === true));
check('read tools are marked read-only', tl.filter((t) => /^(list|get)_/.test(t.name)).every((t) => t.annotations?.readOnlyHint === true));

let c = await A.call('whoami_permissions');
check('whoami shows effective permissions', c.data.role === 'admin' && c.data.effective['crm:contacts.delete'] === true && c.data.effective['crm:deals.delete'] === false, c.text.slice(0, 300));
c = await A.call('create_contact', { name: 'Agent Made', email: 'agent.made@example.com', account: 'BotCo' });
check('agent creates a contact', !c.error && c.data.via === 'mcp_agent' && c.data.owner_id === 'alice', c.text);
const agentContact = c.data.id;
c = await A.call('update_contact', { id: agentContact, phone: '+1 555 0123', status: 'Customer' });
check('agent updates a contact', !c.error && c.data.phone === '+1 555 0123' && c.data.status === 'Customer', c.text);
c = await A.call('get_contact', { id: 2 });
check('get_contact returns deals, tasks and notes', !c.error && c.data.contact.id === 2 && c.data.deals.length > 0 && c.data.tasks.length > 0 && c.data.notes.length > 0, c.text.slice(0, 300));
c = await A.call('list_contacts', { query: 'globex', limit: 1 });
check('list_contacts searches, pages and reports totals', !c.error && c.data.total >= 2 && c.data.count === 1, c.text.slice(0, 200));
c = await A.call('list_contacts', { status: 'Customer' });
check('list_contacts filters by status', !c.error && c.data.items.length > 0 && c.data.items.every((x) => x.status === 'Customer'));
c = await A.call('search_crm', { query: 'Initech' });
check('search_crm spans contacts, deals and tasks', !c.error && c.data.contacts.length && c.data.deals.length && c.data.tasks.length, c.text.slice(0, 200));
c = await A.call('crm_summary');
check('crm_summary reports pipeline and tasks', !c.error && c.data.pipeline.open_count > 0 && c.data.tasks.open > 0 && c.data.pipeline.by_stage.length === 6, c.text.slice(0, 200));
c = await A.call('bulk_create_contacts', { contacts: [{ name: 'Bulk A', email: 'bulk.a@example.com' }, { name: 'Bulk B', email: 'bulk.b@example.com' }, { name: 'Bulk Dup', email: 'bulk.a@example.com' }] });
check('bulk_create_contacts reports created and skipped', !c.error && c.data.created === 2 && c.data.skipped.length === 1, c.text.slice(0, 300));
c = await A.call('create_deal', { name: 'Agent Deal', contact_id: agentContact, amount: 12000 });
check('agent creates a deal linked to a contact', !c.error && c.data.stage === 'Prospecting' && c.data.contact_email === 'agent.made@example.com', c.text);
const agentDeal = c.data.id;
c = await A.call('update_deal', { id: agentDeal, stage: 'Proposal', amount: 15000, close_date: '2027-03-01' });
check('agent updates a deal', !c.error && c.data.stage === 'Proposal' && c.data.amount === 15000);
c = await A.call('update_deal_stage', { id: agentDeal, stage: 'Negotiation' });
check('update_deal_stage still works', !c.error && c.data.stage === 'Negotiation');
c = await A.call('delete_deal', { id: agentDeal });
check('deleting deals is blocked by the corporate ceiling', c.error && /DENIED/.test(c.text) && /corporate MCP policy/.test(c.text), c.text);
c = await A.call('create_task', { title: 'Agent follow-up', due_date: '2027-02-01', contact_id: agentContact });
check('agent creates a task', !c.error && c.data.owner_id === 'alice');
const agentTask = c.data.id;
c = await A.call('complete_task', { id: agentTask });
check('agent completes a task', !c.error && c.data.done === 1);
c = await A.call('list_tasks', { status: 'done', owner_id: 'me' });
check('list_tasks filters by status and owner', !c.error && c.data.items.some((t) => t.id === agentTask));
c = await A.call('add_note', { contact_id: agentContact, body: 'Spoke on the phone.' });
check('agent adds a note', !c.error && c.data.via === 'mcp_agent');
c = await A.call('list_notes', { contact_id: agentContact });
check('list_notes returns it', !c.error && c.data.items.length === 1);
c = await A.call('add_note', { contact_id: agentContact, body: 'x', confidential: true });
check('agents cannot add confidential notes by default', c.error && /DENIED/.test(c.text));
c = await A.call('read_confidential_notes');
check('agents cannot read confidential notes by default', c.error && /DENIED/.test(c.text));
c = await A.call('update_contact', { id: 99999, name: 'x' });
check('not-found is a plain error, not a policy denial', c.error && /^Error:/.test(c.text) && !/DENIED/.test(c.text), c.text);
c = await A.call('update_contact', { id: agentContact, email: 'bad' });
check('validation errors are plain errors', c.error && /^Error:/.test(c.text), c.text);
c = await A.call('delete_contact', { id: agentContact });
check('agent deletes a contact (admin ceiling allows it)', !c.error && c.data.deleted === agentContact, c.text);
c = await A.call('get_contact', { id: agentContact });
check('deleted contact is gone', c.error && /not found/.test(c.text));
const prompts = (await A.rpc('prompts/list')).result?.prompts?.map((p) => p.name) || [];
check('prompts are offered', ['pipeline_review', 'daily_plan', 'account_brief'].every((p) => prompts.includes(p)), prompts.join());
const pg = await A.rpc('prompts/get', { name: 'account_brief', arguments: { account: 'Acme' } });
check('a prompt renders with its argument', /Acme/.test(pg.result?.messages?.[0]?.content?.text || ''), JSON.stringify(pg).slice(0, 200));

section('MCP: consent and policy limits');
const R = await connect('alice', (boxes) => boxes.filter((b) => b.scope.endsWith('.read')).map((b) => b.scope));
c = await R.call('list_contacts');
check('read scope works', !c.error);
c = await R.call('create_contact', { name: 'Should Fail', email: 'fail@example.com' });
check('unapproved scope is refused', c.error && /not approved at consent/.test(c.text), c.text);
const B = await connect('bob');
check('bob has no delete scopes on the consent screen it can tick', B.boxes.filter((b) => b.scope.endsWith('.delete') && !b.disabled).length === 0);
c = await B.call('update_contact', { id: 1, phone: '000' });
check("bob's agent cannot edit alice's contact (row-level)", c.error && /row-level/.test(c.text), c.text);
c = await B.call('update_contact', { id: 2, phone: '+1 212 555 1111' });
check("bob's agent can edit bob's contact", !c.error, c.text);
c = await B.call('delete_contact', { id: 2 });
check("bob's agent cannot delete (policy ceiling)", c.error && /DENIED/.test(c.text));
const D = await connect('diana');
c = await D.call('list_deals');
check("auditor's agent sees masked emails", !c.error && c.data.items.every((d) => /^.\*\*\*@/.test(d.contact_email)), c.text.slice(0, 200));
const E = await connect('evan');
check('a contractor (no agent access) is told so instead of seeing a consent screen', E.blocked && E.status === 403 && /Agent access is turned off/.test(E.page));
const es = await as('evan');
const ep = await es.req('/authorize?' + new URLSearchParams({ response_type: 'code', client_id: 'x', redirect_uri: 'http://localhost:9/cb' }));
check('an unknown client gets a clear error, not a crash', ep.status === 400 && /Unknown client/.test(await ep.text()));
const G = await as('alice'); const grants = (await G.api('/api/access')).grants;
check('connected agents are listed for the admin', grants.length >= 3 && grants.every((g) => g.client === 'e2e client'));
const first = grants[0]; r = await G.api('/api/grants/revoke', { userId: first.userId, grantId: first.id });
check('admin can disconnect an agent', r.ok);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
