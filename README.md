# crm-mcp-demo

A small sales CRM on a single Cloudflare Worker that shows the difference between **a person using an app** and **an AI agent acting for that person** through MCP, with granular permission enforcement.

The web app, REST API, OAuth 2.1 server and `/mcp` endpoint share one D1 database and one policy engine.

## What you can do

**In the web app** (`/`): a *Today* dashboard, a drag-and-drop *Pipeline* board (or list), *Contacts* with search, filters, sorting, CSV import and export, and *Tasks* grouped by due date. Open any contact or deal to edit it, see its tasks, and keep a notes timeline. Everything can be created, edited and deleted (with a confirmation), subject to your permissions. *Activity* shows what you and your agents did, including refused requests. *Agents* shows connected agents, *System agents* (admins only) manages service identities that sign in with a client secret, and *Admin* (admins only) manages users and roles.

**Through MCP** (`/mcp`): 24 tools covering the same operations, plus three prompts.

| Area | Tools |
| --- | --- |
| Overview | `whoami_permissions`, `crm_summary`, `search_crm` |
| Contacts | `list_contacts`, `get_contact`, `create_contact`, `bulk_create_contacts`, `update_contact`, `delete_contact` |
| Deals | `list_deals`, `get_deal`, `create_deal`, `update_deal`, `update_deal_stage`, `delete_deal` |
| Tasks | `list_tasks`, `create_task`, `update_task`, `complete_task`, `delete_task` |
| Notes | `list_notes`, `add_note`, `delete_note`, `read_confidential_notes` |
| Prompts | `pipeline_review`, `daily_plan`, `account_brief` |

Reads can filter, search and page. Updates are partial. Delete tools carry the MCP `destructiveHint`, so clients can ask before running them. The server also sends instructions that tell agents to look up ids first and confirm before deleting.

## How access is decided

```
              +------------------------------+
 Web UI ----> |                              |
              |   decide(actor, action, row) |----> D1
 MCP agent -> |                              |
              +------------------------------+
   1. does the user's role allow it?
   2. row-level rule: anyone but an admin edits or deletes only records they own
   3. agent only: inside the role's agent ceiling AND approved at consent?
```

An agent can never exceed the person it acts for, and consent can only narrow the ceiling. The consent screen groups permissions by area. **Delete and confidential scopes start unticked**, even if a client asks for everything.

There are 16 actions (view, create, edit, delete for contacts, deals and tasks; read, add and delete for notes; plus confidential notes). Admins change which roles hold which actions, and which an agent may hold, under **Admin → Role permissions**. Changes apply immediately, even to agents that are already connected.

## Personas

| User | Role | In the app | Agent ceiling (default) |
| --- | --- | --- | --- |
| Alice | admin | everything | everything except deleting deals, deleting notes and confidential notes |
| Bob | sales_rep | read all; create, edit and delete his own contacts and tasks; create and edit his own deals | create and edit, but no deletes |
| Charlie | junior_rep | read; create contacts, tasks and notes; edit his own | contacts, tasks, notes; no pipeline |
| Diana | auditor | read-only plus confidential notes | deals read, with masked emails |
| Evan | contractor | public contacts only | none: agents are refused at consent |

So Alice's agent can delete a contact, Bob can delete his own contacts in the app but his agent cannot, and nobody's agent can delete a deal until an admin allows it.

## Users and passwords

Users are **not hard-coded**. The five above are only seeded on first run; after that they live in the `users` table and are managed in the app:

- **Admins** (Admin tab): add users, edit name, title and role, set a new password, disable or re-enable accounts, control whether a user may connect agents, and delete users. Deleting asks who takes over the person's contacts, deals and tasks.
- **Everyone** (menu at top right): edit their profile and change their own password.
- Changing a password, or disabling a user, signs that user out of other browsers and disconnects their agents.
- Five wrong passwords lock an account for 15 minutes. Saving the user in Admin clears the lock.

The Admin tab only appears for the `admin` role. If you cannot see it, you are signed in as someone else.

### Break-glass admin

`admin` is a fixed emergency account, so there is always a way back in if someone changes the other admins. Its password cannot be changed, and its role, status and profile cannot be edited or deleted in the Admin tab or the API. The password is the `BREAK_GLASS_PASSWORD` secret, or `admin` if that is unset: `npx wrangler secret put BREAK_GLASS_PASSWORD` (takes effect immediately, no redeploy). Whatever happens to the users table or the `admin` role, the next `admin` sign-in restores the account, and it always has every permission. It is never locked out after failed attempts, and each successful sign-in is written to the audit log as `break_glass:login`. **Set the secret on any deployment that is reachable from the internet.**

### Error format

Every error from the MCP server and OAuth endpoints (`/mcp`, `/token`, `/register`, `/.well-known/*`) starts with `CRM MCP App:`, so it is recognisable behind gateways and proxies. Tool errors read `CRM MCP App: DENIED by policy: ...` or `CRM MCP App: Error: ...`. OAuth `error` codes are left as they are; only `error_description` is prefixed. Unexpected exceptions return a JSON 500 with the same prefix instead of Cloudflare's Error 1101 page, and the details go to `wrangler tail`. The browser pages (sign-in, consent) and the web app's own messages are not prefixed.

## Quick start

```bash
npm install
npx wrangler d1 create crm-demo            # copy database_id into wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV  # copy id into wrangler.jsonc
npx wrangler deploy
```

Tables are created and seeded on the first request. Use **Reset demo data** in the user menu to restore the sample data and default role permissions (users and passwords are kept).

Connect any MCP client (MCP Inspector, Claude, Cursor) to `https://<your-worker>.workers.dev/mcp`. Leave client id and secret empty; clients register themselves. The OAuth `resource` is taken from the URL the request arrives on, so custom domains and renamed Workers just work.

Seeded users share the `DEMO_PASSWORD` secret, or `demo1234` if unset. Set it **before the first request**: `npx wrangler secret put DEMO_PASSWORD`.

## Upgrading an existing deployment

Deploy as usual. On the first request the schema is upgraded in place, and nothing is deleted:

- new columns are added to existing tables, and existing contacts get the `Lead` status
- notes that existed before are kept and stay **confidential**
- roles gain the default permissions for the new actions; changes an admin already made are kept
- users, passwords and sample data are untouched

Agents that were connected before the upgrade keep their old scopes. To use the new tools they need to disconnect (My agents, in the profile menu) and connect again.

## Built-in MCP client

Open `/client`, click **Sign in**, approve scopes, and call any tool from a form generated from its schema.

## Demo script

1. Connect an MCP client as `bob` and tick the scopes you want.
2. `update_deal_stage` works on deal 2 and is refused on deal 4 (row-level rule).
3. `delete_contact` is refused for Bob's agent but works for his own contact in the web app.
4. As `alice`, open Admin → Role permissions → `sales_rep` and untick the agent ceiling for *Edit deals*. Bob's connected agent is refused on its next call.
5. Disconnect Bob's agent under Admin, Connected agents; the client has to authorize again.
6. Try to connect as `evan`: agents are blocked.

### System agents

Before you start: as `alice`, open **System agents** → `pipeline-bot` → **Secrets** → **Generate new secret** and copy it. It is shown once.

1. **Delegated agent.** In MCPlay, connect to the CRM as `bob`. You sign in on the CRM page and type no credential into MCPlay.
2. **System agent.** Connect as `pipeline-bot` and paste the secret. Expect a 10-minute token, no refresh token, and only deal tools. `list_deals` returns only Acme Corp, Globex and Initech.
3. **Wrong secret.** Enter a changed secret. Expect `invalid_client` (HTTP 401) in the debugger, and no secret in the logs.
4. **Rotation.** Generate a new secret, leaving *Keep the previous secret working* unticked. The next call with the old token gets 401 `invalid_token`, and the old secret gets `invalid_client`. Enter the new secret to reconnect.
5. **Compare.** Run the same calls in the Compare view as `bob` and as `pipeline-bot`. Then open **Activity** in the CRM and filter by user agents and system agents.

## Tests

```bash
npx wrangler dev --local          # in one terminal
npm run typecheck
npm run test:e2e                  # REST API, permissions, accounts, OAuth and every MCP tool
npm run test:agents               # system agents: token endpoint, scopes, data scope, audit
npm run test:agent-admin          # the admin APIs behind Admin, System agents
npm run test:ui                   # real browser (needs: pip install playwright && playwright install chromium)
```

All suites change data, so run them against a fresh local database (delete `.wrangler/state` first). Open the app as `http://localhost:8787`, not `127.0.0.1`, or the consent step fails on a resource mismatch.

## Layout

```
src/
  index.ts    Worker entry: OAuth wiring, REST routes, CSP
  policy.ts   Roles, actions, scopes, agent ceilings, decide()
  crm.ts      D1 schema and migrations, validation, CRUD, search, import/export
  mcp.ts      MCP tools and prompts, built per request from the token
  oauth.ts    Sign-in and consent pages
  auth.ts     Passwords, sessions, lockout, live permission loading
  admin.ts    Users, roles, agent grants, self-service account
  agents.ts   System agents: token endpoint, per-request checks, admin API
  ui.html     The web app (one file, no build step)
  client.html Test client for the MCP server
test/         e2e.mjs (API and MCP), agents.mjs, agent-admin.mjs and ui.py (browser)
```

## Not for production

This is a demo: no MFA or IP rate limiting, and client registration is open. Do not point it at real data.

## System agents (service principals)

A system agent signs in as itself with the OAuth client credentials grant (`client_secret_basic`). It gets a 10-minute token and no refresh token.

| Agent | Role | Grants | Data scope |
|---|---|---|---|
| `pipeline-bot` | sales_rep | deals read, deals write (all deal fields, including stage) | Acme Corp, Globex, Initech |
| `enrichment-agent` | sales_rep | contacts read and create | none |
| `report-agent` | auditor | deals read (masked emails) | none |
| `disabled-bot`, `expired-bot` | auditor | for failure demos | none |

Agents have no secret until an admin creates one. Admins manage them under **Admin, System agents**:

- **New system agent**: client ID (unique, cannot be changed), display name, owner (a CRM user), purpose, role, permissions, data scope (accounts and stages) and an optional expiry date. The permissions offered are limited to what the chosen role may delegate, and delete and confidential-notes permissions are never offered. Creating an agent also creates its first secret.
- **Secrets**: the secret is shown once, with a copy button and a ready-made `curl` line, and is removed from the page when the dialog closes. Only a SHA-256 hash is stored. *Generate new secret* replaces the old ones at once, or keeps the previous one working while you switch over (tick the box), and each secret can be revoked on its own.
- **Edit**: role, permissions, data scope, owner, purpose and expiry apply on the agent's next call, even with a token it already holds. A token keeps the scopes it was issued with, so widening an agent's permissions needs a new token.
- **Disable / Enable**: a disabled agent cannot sign in and its live tokens stop working.
- **Activity**: opens the audit trail filtered to that agent. Admin, Activity also filters by channel (you, user agents, system agents, denied). Records last changed by a system agent are marked with an orange square and say so in the panel.
- The list shows status (active, disabled, expired, no secret yet, secret expired), owner, effective permissions, data scope and when the agent last got a token.

The same actions are available as JSON for scripts (admin session cookie, same-origin `POST`):

| Request | Body |
|---|---|
| `GET /api/admin/agents` | list agents with their credentials (never a secret) |
| `POST /api/admin/agent/create` | `{ id, owner, role, scopes, name?, purpose?, dataScope?, expires?, days?, secret? }` (`secret: false` skips the first secret) |
| `POST /api/admin/agent/update` | `{ id, name?, owner?, purpose?, role?, scopes?, dataScope?, expires? }` (`expires: null` removes the expiry) |
| `POST /api/admin/agent` | `{ id, active }` |
| `POST /api/admin/agent/secret` | `{ id, replace?, days? }` (default 90 days; `days: 0` makes an already expired secret for demos) |
| `POST /api/admin/agent/credential/revoke` | `{ id, credentialId }` |
| `GET /api/audit` | `?channel=web_ui\|mcp_agent\|mcp_system&agent=<id>&denied=1&limit=<=500` (non-admins see only their own rows) |

Get a token:

```sh
curl -u pipeline-bot:$SECRET https://<your-worker>/token -d grant_type=client_credentials -d resource=https://<your-worker>/mcp
```

Rules: role permissions ∩ the role's agent ceiling ∩ the agent's grants, never delete or confidential notes, limited by the data scope. An agent with a data scope cannot use tasks or notes. "Reset demo data" puts the five demo agents back to their starting setup, and keeps every agent an admin created and all secrets.

