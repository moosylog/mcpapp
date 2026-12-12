# System agents: phase status and handoff

Design: "System agents for the CRM demo and MCPlay" (Dec 12, 2026). Upload it again with this repo.

| Phase | Work | Status |
|---|---|---|
| 0 | Spike: how to issue client-credentials tokens | Done |
| 1 | CRM server | Done |
| 2 | CRM admin UI | Done |
| 3 | MCPlay client credentials mode | Done |
| 4 | Demo script and negative checks | Script and tests written; MCPlay run-through pending |
| 5 | Stretch: JWT mode, API key, token exchange, approvals, rate limits | Not started |

## Phase 0 result
`@cloudflare/workers-oauth-provider` 1.4.2 has no client credentials grant. `src/index.ts` handles that grant on `POST /token` and patches the authorization server metadata. `/mcp` needs no interception: the library's `resolveExternalToken` hook validates our `crms_` tokens.

## Phase 1: what exists
- `src/agents.ts`: token endpoint, per-request agent and credential check, `rotateSecret`, `manageAgent`.
- Tables `agents`, `agent_credentials`; audit columns `principal_type, agent_id, owner, credential_id, token_id`.
- `src/policy.ts`: channel `mcp_system`, hard-deny list, data scope. `src/crm.ts` filters and checks rows. `src/mcp.ts` lists only usable tools and no prompts.
- Admin API: `POST /api/admin/agent/secret {id, replace?, days?}`, `POST /api/admin/agent {id, active}`.

## Choices to revisit
- `agents.scopes` narrows the role's ceiling. The design said role only, but no role means "contacts read and create only".
- `crm:deals.write` lets pipeline-bot edit any deal field, not only the stage.
- Agents with a data scope get no tasks or notes.
- `resource` may be omitted on the token request; a wrong one is rejected.

## Phase 2: what exists
- **System agents tab** (admins only, `#system`): list with status, owner, effective permissions, data scope, active secrets and last used; New system agent; Edit; Secrets; Disable/Enable; Activity. Secret dialog shows the secret once, with copy buttons and a curl line, and clears it from the page on close.
- **APIs** in `src/agents.ts`: `listAgents`, `createAgent`, `updateAgent`, `revokeCredential` (plus phase 1's `rotateSecret`, `manageAgent`). Routes: `GET /api/admin/agents`, `POST /api/admin/agent/create`, `/update`, `/credential/revoke`. `access()` also returns `agents` and known `accounts` to admins. Validation: unique lowercase client ID, owner must be a CRM user, role must exist, scopes must exist and never include a hard-deny scope, stages must be real stages, a plain expiry date means the end of that day (UTC).
- **Audit by channel**: `GET /api/audit?channel=&agent=&denied=&limit=` (`auditList` in `crm.ts`). The Activity tab has You / User agents / System agents (admins) / Denied filters and an agent picker.
- **Markers**: rows last changed by `mcp_system` show an orange square and "system agent <id>" in the panel and notes. `team()` maps `agent:<id>` to `<id>`.
- Tests: `test/agent-admin.mjs` (62 checks) and a "System agents" block in `test/ui.py`.

## Choices to check before phase 3
- A reset now restores only the five demo agents to their starting setup. It used to drop the whole `agents` table, which would have deleted agents an admin created while keeping their secrets. Secrets and custom agents survive a reset.
- A token keeps the scopes it was issued with. Narrowing an agent applies at once to live tokens; widening needs a new token.
- The permission checkboxes always send an explicit list, so an agent created in the UI never silently gains permissions if an admin later widens its role's ceiling. The API still accepts `scopes: null` on update (role default); `disabled-bot` and `expired-bot` still have it.
- "Last used" is the last token issued, not the last MCP call. Tokens last 10 minutes, so this is close, and it avoids a database write on every call.
- There is no delete for agents, only disable. A wrongly named agent stays in the list.
- Empty data scope means no limit in the UI. The API still reads `{ accounts: [] }` as "nothing", per `policy.ts`.
- Fixed in passing: `.stack` let wide tables stretch the page sideways on a phone (the Admin tab did too). It now uses `grid-template-columns: minmax(0, 1fr)`.

## Notes for phase 3
The token endpoint answers CORS. Scopes: `crm:deals.read crm:deals.write` for pipeline-bot. A revoked or disabled agent gets 401 `invalid_token` on `/mcp`.

## Phase 4: what exists
- README "Demo script" has a system agents section (five steps).
- `test/agents.mjs` also checks an expired token and a wrong audience, by writing token records into the local KV (skipped when `BASE` is not localhost).
- Left: run the script in MCPlay against the deployed CRM.

## Testing
`npx wrangler dev --local`, then on a fresh database `npm run test:e2e` (156 checks), `npm run test:agents` (34), `npm run test:agent-admin` (62) and `BASE=http://localhost:8787 npm run test:ui` (62 steps; needs Playwright). Use `localhost`, not `127.0.0.1`, or the consent step fails on a resource mismatch.
Dependencies are pinned to "latest" with no lockfile, so a later install may behave differently.

## Menu restructure (Dec 2026)
- Top bar for everyone: Today, Pipeline, Contacts, Tasks. Admins also get Admin.
- Admin has four sections (`#admin/users`, `#admin/connections`, `#admin/system`, `#admin/activity`): Users (with role permissions), Connected agents (every person's agents, with Disconnect), System agents, Activity. Old `#system` and `#activity` links open the matching section for admins.
- Every user: **My agents** (profile menu, `#agents`: server URL, own connected agents, permission table) and **Activity** (Today, See all, `#activity`).
- The links to the MCP test client are gone from the app. `/client` still exists as a separate page.

## Connections (Admin, Dec 2026)
- `#admin/connections` lists every connection in one table: people in the app (web sessions), user agents (delegated OAuth grants) and system agents. Search, type and status filters, sort, live counts, refreshed every 15 s. API: `GET /api/admin/connections`.
- What is known: web sessions have start, last seen (written at most every 2 min), browser, address and expiry (8 h, from KV metadata). User agents have grant created and expires (from the OAuth library) plus the live access token's expiry (KV `token:` keys, a library internal). System agents have token issue and expiry (`sysconn:` KV key per token, TTL 10 min) and last used.
- Last activity for user agents is per person (latest audited action on the `mcp_agent` channel), not per grant. Sessions created before this change show no browser or last seen.
- Admins can End session (`POST /api/admin/session/end`) or Disconnect a user agent. System agents are managed under System agents.
