# Apps

An app is the personal-apps layer (SPEC.md, Layers). Its settings are configuration, read like `owner()`; its rows
are data (`app_data`, SPEC.md, Apps).

## Your own apps repo

Apps live in a private repo in the person's own GitHub account, never in dojo. Their agent makes it at setup when they
want one: a new private repo holding `index.ts`, then its address as `apps_repo` in
`~/.dojo/config.json`, which `infra/mac/follow.sh` clones beside core and keeps current. The smallest one:

```ts
// index.ts: this person's apps, loaded by dojo (docs/apps.md in dojo)
import type { App } from './core/src/apps.ts';
export default [] satisfies App[];
```

## The contract (`src/apps.ts`)

An apps repo has `index.ts` at its root, exporting a list of apps; core loads it from `DOJO_APPS` (default
`DOJO_HOME/apps`; `/opt/dojo/apps` on the server). Each app is one object, and core mounts each part where it mounts
its own:

| Part      | What core does with it                                                                  |
| --------- | --------------------------------------------------------------------------------------- |
| `tools`   | registers its MCP tools on every server                                                 |
| `routes`  | `"METHOD /path"` (a trailing `*` matches below it); the server token opens it, unless `public` |
| `reads`, `read` | adds its rows to records of those sources; a version bump replays the source      |
| `steps`   | the server's API capture, throttled like core's                                         |
| `server`  | each tick on the owner's server                                                         |
| `mac`     | each tick on a Mac with Apple access                                                    |
| `stores`  | a Mac's local databases it wants archived, captured with core's Apple stores            |
| `usage`   | what Dojo.app tells macOS it needs on the app's behalf (Info.plist usage keys)          |
| `extract` | for files kept under its topic, what the document reader also takes from each value |
| `configs` | its configuration files in `DOJO_HOME`, backed up and restored like core's              |
| `prompt`  | each message of a chat, before its context is built                                     |

An app imports core by path through the link `core` (core's root) that the installer puts beside it, and packages
through `node_modules` (core's, plus any it pins itself). Scripts an app runs by hand live in the app (`node <app>/<script>.ts …`).

## Dashboards

Every app's dashboard has the same tabs:

- **Data**: its charts and tables, every number from the app's tool.
- **History**: the owner's events by date, their word canonical (dataset `history`: `date`, `title`, `detail`, `kind`);
  their corrections are decisions (`app_record`), and a retired event is a decision of `null`.
- **One tab per canonical document the app runs on** (a policy the app acts on, say): the full text the owner
  reviewed, never a summary, kept as a dated row so every version stays.

A dashboard's page source lives in the app's repo (`<app>/dashboard.html`) and is published to its dashboard after
each change.

## Shipping

- **Server.** The apps repo's CI tests against the core the server runs (`releases/core.tgz`, written by each deploy),
  uploads `releases/apps.tgz` with the deploy role (its OIDC subject is trusted in `infra/server/ship.tf`) and runs
  `infra/server/apps.sh`, which installs it root-owned in `/opt/dojo/apps` and restarts. A core deploy installs the
  latest bundle with the release, so the two always start together.
- **Mac.** `infra/mac/follow.sh` keeps `~/.dojo/apps` at the apps repo's main beside core, when this Mac's GitHub
  sign-in can read it (`apps_repo` in `~/.dojo/config.json`, or `DOJO_APPS_REPO`); otherwise it runs core alone.
- **Packages.** An app that needs a package core doesn't carry pins it in the apps repo's own `package.json` and
  lock; `infra/apps-deps.sh` installs those beside core's wherever the apps run.
- **Hosted.** A customer's image is core only. The same contract can later load a customer's own private repo on
  their own server; nothing here is built for that yet.
