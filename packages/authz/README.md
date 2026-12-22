# @brain-ripple/authz

The API's only way to ask OpenFGA "can this person use this agent, and how much?".
Model: [`authz/model.fga`](../../authz/model.fga). OpenFGA `v1.22.1` (Apache-2.0); SDK `@openfga/sdk` 0.9.8 (Apache-2.0);
the DSL is compiled at start-up with `@openfga/syntax-transformer` 0.2.3 (Apache-2.0).

## Model

| Type | Relations |
|---|---|
| `user` | — |
| `group` | `member: [user]` |
| `channel` | `member: [user]`, `owner: [user]` |
| `tenant` | `admin: [user]`, `member: [user]` |
| `agent` | `owner: [user]`; `approve` = direct or `owner`; `assign` = direct or `approve`; `ask` = direct or `assign`. Direct entries accept `user`, `group#member`, `channel#member`, `tenant#member`, `tenant#admin` |

So the levels include the ones below them: approve ⊇ assign ⊇ ask, and the owner always has approve.
`policy.ts` maps them to action levels: ask → A0, assign → A0–A2, approve → A0–A3.

Use list entries (`UseGrant` in `contracts/agents.ts`) become tuples on the agent:

| Grant | OpenFGA user |
|---|---|
| `channel` | `channel:<id>#member` |
| `group` | `group:<id>#member` |
| `role: member` | `tenant:<tenant>#member` (everyone in the tenant) |
| `role: admin` or `owner` | `tenant:<tenant>#admin` |
| `user` | `user:<id>` |

Tenant roles come from Better Auth `member.role`: every member → `tenant#member`; `owner` and `admin` → also
`tenant#admin` (`syncTenantRoles`). Every id is validated with the contract id schemas before it becomes a tuple,
so an id cannot smuggle in another object or relation.

## Interface

```ts
import { createAuthz } from '@brain-ripple/authz';

const authz = createAuthz({
  apiUrl: process.env.OPENFGA_API_URL!,      // http://127.0.0.1:8089
  apiToken: process.env.OPENFGA_API_TOKEN,   // preshared key
  timeoutMs: 2000,                           // default; per call
  onError: (operation, error) => log.warn({ operation, error }),
});
const t = await authz.ensureStore(tenantId); // one store per tenant, model written if it changed; cached

await t.setAgentOwner(agentId, ownerId);              // or null to clear
await t.writeAgentGrants(agentId, grants);            // replaces the whole use list
await t.syncChannelMembers(channelId, memberIds, ownerIds?);
await t.syncGroupMembers(groupId, memberIds);
await t.syncTenantRoles([{ user_id, role: 'owner' | 'admin' | 'member' }]);

await t.useLevel(userId, agentId);           // 'approve' | 'assign' | 'ask' | null
await t.canSend(userId, agentId, 'A2');      // useLevel + policy.useAllows
await t.listUsableAgents(userId, 'ask');     // agent ids, sorted
```

- **Fail closed:** `useLevel` → `null`, `canSend` → `false`, `listUsableAgents` → `[]` when OpenFGA errors or
  misses the deadline (no retries). Writes throw `AuthzError`; the caller must not report success.
- **Immediate removal:** checks use `HIGHER_CONSISTENCY`; replacing a list deletes first, then writes
  (at most 100 changes per OpenFGA write; larger changes go in several requests, deletes first).
- **Late writes:** giving up on a write does not stop it. So every synced object has one current
  `sync_mark`, and each write of a push deletes that mark and writes a new one in the same OpenFGA write. A write that
  lands after a newer push names a mark that is gone, and OpenFGA refuses all of it, however late. Take
  `syncFence(type, id)` **before** reading the state to push, and pass it to every write of that push. A push with
  nothing to change still moves the mark. Never delete `sync_mark:first`: it stops two first pushes.
- **Always check the original asker**, at every hop.
- Postgres keeps the use list for display; OpenFGA decides. Write both in the same request handler and
  treat an OpenFGA write failure as a failed request.

## Tests

- `src/authz.test.ts`: tuple mapping, id validation, model shape, image pin, fail closed (timeout, 500, unreachable), and a
  failed store, model or position read reported under a fixed name.
- `src/authz.integration.test.ts`: real OpenFGA. Runs when `OPENFGA_TEST_URL` is set (CI sets it and fails without
  it). Locally: `dev:up` or `dev:demo`, then
  `OPENFGA_TEST_URL=http://127.0.0.1:8089 OPENFGA_TEST_TOKEN=brain-ripple-local-openfga npx vitest run packages/authz`.
