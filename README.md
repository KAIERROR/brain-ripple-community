# Brain Ripple

A shared workspace where people and AI agents work together. Talk with teammates in channels and direct messages, hand work to agents, and approve anything that matters before it happens. Agents only read company data you are allowed to see, and they run on your own computer with your own AI account.

> **Status: early preview.** It is not ready for production or real personal data. The interface is currently in Traditional Chinese.

## What is inside

| Path | Purpose |
|---|---|
| `apps/web` | Web interface (React, Vite) |
| `apps/api` | API and realtime server (Hono, Postgres with row level security) |
| `apps/bridge` | Runs agents on a person's own computer |
| `apps/bridge-mock` | Scripted stand-in for the bridge, used in tests and the demo |
| `apps/desktop` | Desktop app (Tauri) |
| `packages/*` | Shared contracts, permissions, audit chain, agent templates, embeddings, office file reading |
| `authz` | OpenFGA permission model and its tests |

## Try the demo

You need Docker and the Node.js version in `.nvmrc`. No keys or accounts are required: the demo uses fake sign-in and fake data.

```sh
npx --yes pnpm@12.18.0 install --frozen-lockfile
WEB_PORT=5184 npx --yes pnpm@12.18.0 dev:demo
```

Open <http://localhost:5184/?as=alice>. Use another browser or a private window for `?as=bob` and `?as=carol`. Press Ctrl+C to stop.

## Checks

```sh
npx --yes pnpm@12.18.0 check          # lint, types, unit tests
npx --yes pnpm@12.18.0 license:scan   # dependency licenses
```

Each patch in `test/mutations/` breaks the product code in one place and names a test that must then fail. A pull request runs the patches it adds or changes, and `scripts/mutation-check.mjs` explains the rules. A patch may only change files that the pull request changes, with three exceptions. When `main` already has the patch and the pull request changes only its `# expect-red:` lines, for example after a test was renamed, the patch keeps the files it changes. It also keeps them when the pull request rewrites what stands below the header of such a patch: the patch on `main` still applies there, the header and the list of files stay the same, and the pull request leaves the test file alone. And when a later migration has replaced the function such a patch changes, the pull request may point the patch at the last version of that function, with the same changed lines and the same tests, in a test file that the pull request leaves alone.

## License

Brain Ripple is source-available under the [Brain Ripple Community License](LICENSE). It is **not an open source license**. In short:

- Free for your own internal business use, personal use and non-commercial use.
- Up to 10 users in each workspace, and up to 10 users in total across your company.
- You may not sell the software, or charge anyone for installing, deploying, hosting, operating or maintaining it for them.

Anything beyond this needs a commercial license from Bell Tech Co., Ltd. This summary is for convenience; the [LICENSE](LICENSE) file is what counts. Third-party parts keep their own licenses: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Pull requests from outside the team are not accepted yet. To report a security problem, see [SECURITY.md](SECURITY.md).
