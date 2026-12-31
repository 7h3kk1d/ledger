# Ledger

Personal observability dashboard. This repo currently holds **Track A**: an append-only event log plus a daily habit tracker. It is a web app; each device keeps a full Automerge copy in IndexedDB and syncs through an automerge-repo sync server.

## How it fits together

- **Sync server:** the stock [automerge-repo-sync-server](https://github.com/automerge/automerge-repo-sync-server). It is a peer that is always online and stores every doc a client asks for by id. It has no knowledge of Ledger. Optional: without one, the ledger lives on that device only.
- **Root doc:** a tiny doc `{ current, epoch, history, name? }` that names the ledger doc every device uses. Its url is the ledger's id.
- **Config** (`src/store/config.ts`, same rules as ClimbLog's kit): `syncUrl`, `rootUrl` and `signalsUrl` come from this device's settings (⋯ → Sync & ledgers), else from `/config.json` served by the app's host (cached for offline starts). A setting of "" turns the served value off. A served config without `syncUrl` means `/sync` on the app's host, as before it was a setting. On the cluster a new device only has to open the URL; with nothing served (the iOS app, a bare `pnpm dev`) the app offers to start a ledger or join one by id.
- **Several ledgers:** a sync server can't list its docs, so a ledger is joined by its id (⋯ → Sync & ledgers shows it, with a name every device sees). The dialog also lists the ledgers this device has opened, to switch between, and can start a separate one. Within one ledger, resets and imports are under Previous data.
- **Reset** (⋯ → Reset data…): makes a new, empty ledger doc and points the root at it. You can keep the habit list. Every open device follows the switch live. The old doc is never deleted: ⋯ → Previous data switches back to it.
- **`DATA_EPOCH`** (`src/model/types.ts`): bump it for a breaking schema change. Each client that loads finds the root at an older epoch and rolls over to a fresh doc (keeping habit names) instead of migrating. A client older than the root's epoch asks to reload.
- **Linked data (signals):** a habit can also count data from other services, e.g. workouts from
  Apple Health or Duolingo practice. Ledger reads them from the signals service named by
  `signalsUrl` in `/config.json` (the collectors repo's `spec/signals.md`; `/signals` on the
  cluster). Ledger never knows which service a signal is: a signal is a stream of observations
  (when, and whether it *satisfies* or *excuses*), and the habit's own schedule decides what that
  means, the same as for check-ins. Only the links are in the doc (`Habit.signals`,
  `Habit.display`); observations are cached in IndexedDB. Without `signalsUrl` habits use check-ins
  only.
- **Tap and hold:** tapping a day (a week cell or a Today tile) always ticks it on or off; holding
  it, or right-clicking, opens the day's detail: check-in, linked data, excuse and notes.
- **Notes on a day:** plain text about a day that never changes it. An ordinary event (type
  `ledger:note`, the habit in its attrs); a day with a note gets a dot. Older notes may also carry
  a `reason`, which is shown before the text.
- **Excusing a day by hand:** sick, travelling: an event of type `ledger:excuse` (`{ habit, reason? }`)
  makes the day excused, so it neither adds to the streak nor breaks it. Separate from notes; only
  for daily and weekday habits, like a linked signal's excuses.
- **Hide done** (Today and the current week): habits done or not due today fold away below the rest.
- **The list holds still while it's used:** ticking a habit (here, on another device or from linked
  data) never moves or hides it. Lists sort, and Hide done hides, only at natural breaks: opening the
  list, coming back after a minute away, a new day, or changing the tag, view or Hide done. After
  opening or coming back they can still change for up to 2 s, or until the first touch, so what
  synced meanwhile counts. Done habits aren't sorted last, except in the iOS widget, which only
  shows the first few.
- **A habit's history:** tap its name in the week grid (or History in a day's detail) for its streaks,
  a month of days, and every note and excuse.
- Offline works: edits are kept locally and merge when the server is reachable again. The dot in the
  header is green when the server has everything, amber while changes wait for it (with a count when
  offline), grey when offline; tap it to read which. The server's last known heads are kept per doc
  in localStorage, so a device that opens offline still knows what's waiting.

## Dev

```sh
nix develop
pnpm install
pnpm dev:sync                                  # sync server on :3030, data in .sync-data/
pnpm bootstrap ws://localhost:3030 --write     # once: root + first doc, writes public/config.json
pnpm dev                                       # http://localhost:5173 (proxies /sync to :3030, /signals to :8765)
SIGNALS_TARGET=https://ledger.home.abanduk.com pnpm dev   # or use the cluster's signals
pnpm test
pnpm build
```

`localhost:5173` and `127.0.0.1:5173` are separate origins with separate IndexedDB, which makes them a handy pair of "devices" for testing sync.

**Seed habits:** the optional, gitignored `src/seed.local.ts` (exporting `SEED_HABITS: string[]`) is read only by `pnpm bootstrap`, which puts the habits into the first doc. After that, resets carry the habit list forward. The seed never reaches a build.

## iOS app (`ios/`)

The same web build in a [Capacitor](https://capacitorjs.com) 8 shell, plus native pieces in Swift. `ios/project.yml` is the source of the Xcode project (xcodegen); Ledger takes no Capacitor dependency, so the web app is unchanged.

- **Storage:** in the app, docs are files the app keeps (`ios/App/FileStore.swift`, in the app group a widget will share), reached through the `LedgerFiles` plugin by `src/store/fileStorage.ts`. WebKit's IndexedDB isn't used for them: inside an app iOS keeps it only on a best-effort basis (`navigator.storage.persist()` isn't granted). An install that has data in IndexedDB copies it into the files once.
- **Config:** the app ships no `config.json`, so a new install opens on the welcome screen: start a ledger, or set the sync server (e.g. `wss://ledger.home.abanduk.com/sync`) and join one by id.
- **Building** needs a Mac (Xcode, xcodegen, pnpm). On the Mac it builds in this checkout; from another machine, set `IOS_BUILD_HOST` to build there over SSH. For the phone, set `IOS_TEAM` and `IOS_DEVICE`. All in `.env.local`:

```sh
scripts/ios test      # native unit tests on the simulator
scripts/ios sim       # build, run in the simulator, screenshot to ios/build/sim.png
scripts/ios device    # build, sign, install and launch on the phone
IOS_CONFIG='{ "syncUrl": "wss://…", "rootUrl": "automerge:…" }' scripts/ios sim   # with a test ledger
```

- **Deploy on plug-in:** free signing runs out after 7 days, and each `device` build restarts the clock. `scripts/ios-autodeploy install` (on the Mac) sets up a LaunchAgent that runs `scripts/ios device` when the phone is plugged in by USB. It deploys this checkout as it is, uncommitted changes included, and skips a plug-in if the same code went on within 20 hours. `status` shows the last deploys, `uninstall` removes it.

## MCP server (`mcp/`)

An MCP endpoint for Claude and other agents (`POST /mcp`, bearer token per agent), deployed as
`ledger-mcp` in the homelab (its cluster/README.md, "Ledger MCP"). It's an Automerge peer of the
sync server that keeps the ledger in memory and calls the app's own model and mutations:

- reads: `list_habits`, `day`, `habit_history`, `search_notes`
- writes: `check_in` (never unchecks), `add_note`, `excuse_day`, and `undo` of the same agent's
  own entries. Entries are written with author `mcp:<agent>` (`asAuthor` in
  `src/store/mutations.ts`).

Writes wait until this copy has everything the server has (`mcp/peer.ts`), because a partly
synced copy can replace maps the server already holds.

```sh
pnpm test mcp       # tools through an MCP client, against an in-memory ledger
pnpm build:mcp      # dist-mcp/server.mjs: one file, dependencies and Automerge's wasm included
CONFIG=public/config.json SYNC_URL=ws://localhost:3030 TOKENS=tokens.txt TZ=America/Detroit pnpm mcp
```

`TOKENS` is a file of `<agent> <sha256 of the token>` lines.

## Deploying (homelab)

It runs on the homelab k3s cluster (`homelab/cluster/apps/ledger/`, see its README):

| Task | How |
| --- | --- |
| First setup | Apply the manifests, run `scripts/ledger-build`, then `pnpm bootstrap wss://ledger.home.abanduk.com/sync` and put the printed `rootUrl` in the `ledger-config` ConfigMap |
| Ship a new version | Push to `main`, then run `homelab/scripts/ledger-build` (`ledger-build rollback <sha>` to go back) |
| Reset data | ⋯ → Reset data… |
| Breaking schema change | Bump `DATA_EPOCH`, push, build |
| Start over completely | Wipe the sync PVC, re-bootstrap, update `rootUrl` |

## Design notes

- Edits and deletes are appended (`amends` / tombstone), never destructive; `currentEvents` reduces the log.
- Whole-day vs exact occurrence times; day boundary is local midnight to midnight.
- A signal observation counts on its local day; an interval on the day it ends. Manual check-ins and
  signals add together. An *excused* day (excused by hand, or a linked signal's "skipped, and
  that's fine", like a streak freeze) is left out of daily and weekday habits' streaks like a rest day.
- No migrations: clients are only the owner's devices, so a breaking change bumps `DATA_EPOCH` instead.
  Today a rollover keeps only habit names, so don't bump it without first making it carry
  everything over (schedules, links, tags, events, notes).
- **Maps added after a doc was made** (`tags`, `tagged`) are made by whichever copy opens it
  first. Two copies doing that separately both write the key, and Automerge shows only one,
  hiding the other's tags. `healTags` merges such copies back into one map, on open and after
  every sync. A script writing to the live doc should wait until it has synced, too.
- **Backup:** the sync server's volume, plus Export in the UI. Import makes the imported doc current everywhere.
- **Install it on your phone.** Safari clears site storage after 7 days without a visit unless the
  app is on the home screen (Share → Add to Home Screen). The app also requests persistent storage.
  The service worker that makes it work offline is registered in production builds only, so dev
  never serves cached modules.
- The sync server has no auth; it's only reachable on the LAN and tailnet.

## Out of scope for now

Native clients, accounts/tagging/permissions, configurable day boundaries, per-person habit linking, expectations based on metrics (e.g. every 5,000 miles).
