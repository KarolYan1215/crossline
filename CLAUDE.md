# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Crossline (跨人生主线执行看板) — a local-first execution board that unifies tasks and evidence across multiple "identities" (研究/科研, 创业, 自媒体, 投资) sharing one task/evidence ledger, with health treated as a capacity constraint rather than a competing identity. Everything runs on one machine against a local SQLite ledger; there is currently no live external write path (see Safety boundaries below). UI copy and commit-facing text in this repo are in Chinese.

Current closed loop (per README): natural-language capture → system infers identity + duration bucket → a `WorkOrder` is generated → next-action recommendation → one calendar (day / week / month) with the plan's differences folded under it, approved as a batch → manual completion submission → evidence acceptance on the approvals page. Plan versions, recurring milestone relations, state transitions, and approval events are written to local SQLite WAL — not static frontend data.

## Commands

Run from the repo root (pnpm workspace, Node >=22, pnpm 12.6.0):

```powershell
pnpm install
pnpm dev              # starts @crossline/web (Next.js) on http://127.0.0.1:3210
pnpm worker           # starts @crossline/worker in watch mode
pnpm test             # vitest run, across packages/**/*.test.ts and apps/**/*.test.{ts,tsx}
pnpm test:watch       # vitest watch mode
pnpm test:e2e         # playwright test (visual regression + flow coverage, see e2e/)
pnpm typecheck        # tsc --noEmit in every workspace package (pnpm -r typecheck)
pnpm build            # next build for @crossline/web
pnpm verify           # typecheck + test + build + e2e, the one command before a commit
pnpm doctor:ledger    # ledger health: orphan rows, half-migrations, retired tables, WAL size
                      # (not `pnpm doctor` — that is pnpm's own built-in and shadows the script)
pnpm review:ledger    # monthly deletion review: write-only event types and settings keys
```

Single test file / single package:

```powershell
pnpm vitest run packages/planner/src/planner.test.ts
pnpm --filter @crossline/db typecheck
pnpm exec playwright test e2e/crossline.spec.ts
```

Worker one-shot run (used for smoke checks — ticks once and exits instead of looping):

```powershell
$env:CROSSLINE_RUN_ONCE='1'; pnpm worker:start
```

Export a full ledger snapshot to JSON:

```powershell
pnpm export -- C:\path\to\crossline.json
```

Rebuild a database from a snapshot (never writes to the live ledger; target must not already exist):

```powershell
pnpm restore -- C:\path\to\crossline.json C:\path\to\target.db
```

Codex app-server contract smoke test (pins against the commit recorded in `codex-baseline.json`):

```powershell
pnpm exec tsx scripts\codex-smoke.ts
```

Production start / scheduled-task install / backup / restore are PowerShell scripts under `scripts/` — see `docs/claude/operational-scripts.md`. Do not run `install-startup.ps1` unless the user explicitly asks; it registers a Windows Scheduled Task.

## Area docs (read before working in that area)

These used to be inline here; they were moved to keep every session's context small. Read the matching file before changing code in that area.

- `docs/claude/architecture.md` — Workspace layout, data flow, event-sourced ledger and migrations (`packages/db`), capture, work orders, approval policy, the one calendar, freezes/locks, completion check, calendar sources
- `docs/claude/two-languages.md` — Bilingual UI (branch `claude/i18n-bilingual`, not deployed)
- `docs/claude/identity-and-deployment.md` — Two databases/schemas, accounts and sessions, outgoing mail, Sign in with ChatGPT, removing the hardcoded identity, installed tester copy
- `docs/claude/profile-first-loop.md` — Onboarding interview, portrait, long runs, dates from files, milestones, web research, recordings, worker per-workspace jobs, fixed events
- `docs/claude/interface-and-model-routing.md` — Typeface and views, model routing, owner/effects, 小助手, notifications, calibration, asks, walkthrough-driven UI changes
- `docs/claude/flywheel-and-views.md` — Flywheel and views summary (full record: `docs/flywheel-and-views.md`)
- `docs/claude/personal-agent.md` — Tools mode, mailbox (IMAP), automations, output folder, sandboxed shell, asking mid-run, supervisor `services`
- `docs/claude/skill-library.md` — Line skills, public skills, grown workflows, favourites by topic, workflow self-revision and merging, account-reading workflows, Settings → Skill 库
- `docs/claude/opportunity-discovery.md` — Opportunity agent track A: needs, sources, eligibility, morning brief, offer card
- `docs/claude/opportunity-time-space.md` — Opportunity agent track ②: the time–space engine
- `docs/claude/domain-lines.md` — Lite edition: domain lines and records
- `docs/claude/registration-forms.md` — Registration forms (2026-11-01)
- `docs/claude/voice-input.md` — Voice input (2026-11-02)
- `docs/claude/release-gates.md` — Release gate status (from README; update as gates change)
- `docs/claude/operational-scripts.md` — What each script in `scripts/` does
- `docs/claude/execution-gates.md` — Model-judged execution gates J1–J7 (2026-11-24): evidence, dual runs, `gate_check`, parking, night hold, privacy masking
- `docs/claude/walkthrough-fixes.md` — What the 2026-10-18, 2026-10-21 and 2026-10-29 walkthrough fixes changed (W-1–W-42, W-97–W-101, W-155–W-158)

**Do not append implementation records to this file.** It is loaded into every session and every subagent. Put the record of a change in the matching `docs/claude/*.md` (or the area's doc under `docs/`) and in the commit message; add a line here only for a rule every session in the repo must follow. When a merge conflicts on `CLAUDE.md` because the other side appended to a section that now lives in `docs/claude/`, move that addition into the matching file.

## End-to-end tests

`e2e/crossline.spec.ts` (Playwright, config at `playwright.config.ts`) drives a **production build** (`next build --webpack` then `next start`) on port 3310 (3211 belongs to the resident worker's Codex supervisor) with its own temp data dir (`CROSSLINE_DATA_DIR` under the OS temp dir, keyed by PID) and `CROSSLINE_NEXT_DIR=.next-e2e` so it never collides with the port-3210 dev server or its `.next` build. A production build rather than `next dev`, because `next.config.mjs` disables Serwist in development — the offline claim had no service worker to test against and could not have been verified here no matter what a test asserted. The offline test cuts the network and **first proves the cut** with a `fetch("/api/health")` that must fail, then reloads and asserts the page still renders; without that probe a passing test shows only a warm cache. The data dir is stashed in `CROSSLINE_E2E_DATA_DIR` so test workers (separate processes, different PIDs) can open the same ledger the server did — the C-lens tests write their own pending diffs into it, because the seeded example diffs no longer exist. `CROSSLINE_FIXED_NOW` pins the clock so visual-regression PNGs (`e2e/crossline.spec.ts-snapshots/`) are reproducible. Runs `desktop-chrome` and `mobile-chrome` (Pixel 7) projects, `colorScheme: "light"`, `fullyParallel: false`. When intentionally changing layout, regenerate snapshots with `pnpm exec playwright test --update-snapshots` rather than hand-editing the PNGs. The two screenshots hide (`visibility:hidden`, so layout is kept) the pending badge and everything the scheduler produced — `STABLE_FOR_SCREENSHOT` in the spec — because the badge's count depends on what parallel tests have written and the scheduler's block lengths come from a time-limited solve that gives a different feasible answer on a busy machine; before that, the baselines passed or failed by run. The planner also rounds the solver's continuous minutes with a `+1e-6` so a half minute is not 25 on one run and 26 on the next. Desktop and phone runs share one ledger and their order varies between runs, so a test that needs a state writes it itself (`ensureOwnNextStep` for the phone's Today hero: once the desktop tests have written work of the person's own, the demo orders are no longer recommended). Off Windows `scripts/run-e2e.ts` starts the server in its own process group and stops the whole group: `next start` forks a `next-server` child that outlived the parent on 3310 and failed every later run with EADDRINUSE. Visual baselines are per platform (`-linux.png` / `-win32.png`); a layout change needs both regenerated.

## Safety boundaries (do not casually change)

These constraints are enforced in code, not just docs — read the relevant source before loosening any of them:

- Microsoft Graph writes only ever target a calendar/list literally named `Crossline`; `connectorWritePolicy` returns `"read_only"` for everything else. The schedule is written by default (no plan approval since 2026-10-12, `write_focus_block` is `automatic`); the boundary is the writer's: only the Crossline calendar, only events this app made and the person has not changed, deletes only in the future, preview and pencilled-in blocks never.
- UW Outlook is read-only. Google Calendar is read-only except for one write path, the owner's decision of 2026-11-10 (`docs/calendar-write-setup.md` (c)): the worker writes through the person's own ChatGPT Google Calendar connector, only the five allowlisted tools (`GOOGLE_TOOLS` in `apps/worker/src/google-calendar-writer.ts`), under the Graph writer's rules — only events in the ledger `calendar.published.google`, never one the person changed or deleted, deletes only in the future, preview and pencilled-in blocks never; a calendar named `Crossline` if the person has one, else the primary calendar with every title prefixed 「Crossline · 」. `connectorWritePolicy("google_calendar_app", …)` is `own_events_only`; every other Google target stays `read_only`.
- **Calendar write paths (2026-11-10).** Besides Graph and Google: (a) a private-token ICS feed (`/api/calendar/feed/<token>.ics`, only while the path is on, a reset kills the old link) carrying only confirmed fixed events and work blocks, titled 「主线 · 任务名」, with no notes, places or materials; (b) iMIP invitations from `calendar@mail.crossline.lol` only to the address the person set. Mail never writes a calendar by itself: an event in mail reaches one only after the person answers 「去」. Tests never send mail. Widening either — more fields in the feed, invitations to anyone else — needs another explicit decision.
- Longbridge (`longbridgeToolAllowed`) permits only market-data/reference tools — no account or order-placement tools.
- `content-ops` only accepts idempotent `POST /v1/jobs` and reads real terminal state via authenticated `GET /v1/jobs/{id}`.
- No real Graph OAuth, outreach, publishing, or trading is currently wired up — `requiredApproval` returns `"never"` for `broker_order` and `silent_source_calendar_write` by design.
- **The camera.** The one camera path is the person's decision of 2026-10-14 (`docs/energy-and-ecosystem.md` §8).
  - Its scope: desktop only, its own consent (`energy.camera`) off by default, frames processed in the page and never stored or sent.
  - The energy API accepts from it only the five numeric `camera_aggregate` fields, and refuses them without consent (`CAMERA_NOT_ENABLED`).
  - Everything else stays refused: the old `camera_proxy` (`CAMERA_ENERGY_PATH_REMOVED`), raw media and unknown fields (`RAW_MEDIA_OR_UNKNOWN_FIELD_FORBIDDEN`), non-aggregate features (`AGGREGATE_FEATURES_ONLY`).
  - Widening any of it — phone camera, keeping frames, sending landmarks, sampling with the page in the background — requires another explicit decision, not a refactor.
- **The microphone.** The one microphone path in the web app is voice input, the person's decision of 2026-11-02 (`docs/voice-input.md`).
  - It opens only on the person's own press of a box's microphone, after a first-use notice per engine, and closes when the dictation ends (3 minutes at most); Settings → 账户与设备 turns it off everywhere.
  - With the browser's engine the audio goes to the browser's vendor, never to Crossline. With Crossline's engine the clip goes to the person's own worker (the hosted server's transcriber or this computer), is deleted as soon as it is read, is never stored, logged, backed up or handed to a model; only the text is.
  - Widening it — keeping audio, listening without a press, sending audio anywhere else, using it for anything but filling the box — requires another explicit decision, not a refactor.

- **Execution-gate evidence** (docs/plans/execution-gates-1124.md, the owner's decisions of 2026-11-24). Window titles go to the hosted ledger and to the attention gate's model, but only after `maskPrivate` on the device (「仅本地」 folders and `privacy.pdkTerms` become `[仅本地]`); a 「仅本地」 or PDK file is never opened, read or sent. Sent mail is read for id, time, recipient domains and subject; up to 500 characters of body are read into memory for one judgement and never stored. Git commits: subject and file names only, never a diff, only in repositories listed in `git.repos`. Widening any of these needs another explicit decision.
- **The device location** (track ② of docs/opportunity-agent.md §17.9, 2026-11-02). Its own consent (`location.device.consent`, Settings → 提醒与隐私 「设备位置」), off by default. A position is taken only when the person presses the button, rounded to two decimals (about 1 km), only the latest kept (`location.device`), never a track; turning it off deletes it, and `/api/location/device` refuses without the consent (`DEVICE_LOCATION_NOT_ENABLED`). The worker sends only that rounded point to Nominatim for a city name. On the local edition (the owner's decision of 2026-12-01) the window grants Geolocation to its own origin, and when the browser and Windows give no position the page asks the worker for the network's city (`/api/location/device` `{source:"ip"}` → supervisor `/v1/location/ip`, machine owner only, refused on the hosted server with `IP_LOCATION_NOT_HERE`): the same consent, the same press, the same rounding, the same single reading, marked `source: "ip"` and shown 「按网络位置，约到城市」. Widening it — background or repeated sampling, more precision, history — needs another explicit decision.
- **Nominatim is an outbound read path from the worker** (`nominatim.openstreetmap.org`, `apps/worker/src/geo.ts`): city or venue names and rounded points only, never a street address, one request a second, an identifying User-Agent, every answer cached in the ledger.
- **A search API before an opportunity watch's search** (the owner's consent of 2026-12-01, `preSearchDigest` in `apps/worker/src/opportunities.ts`): only where Bocha or Tavily is configured (`webSearchFromEnv`), the worker sends a `web_search` target's query alone, after `webQueryProblem` passes it against the person's guard (an unreadable guard sends nothing), and keeps only the hash of the URLs it returns. Sending anything else to it, or queries from other runs, needs another explicit decision.
- **ipapi.co is an outbound read path from the worker** (`https://ipapi.co/json/`, `apps/worker/src/ip-location.ts`, 2026-12-01): one keyless GET, only on the person's press on their own computer, sending nothing but the request itself (the service sees the computer's public address, as any site does); only city, region, country and a point rounded to two decimals are kept (`ipLocationFrom`), never the address, postal code or network owner; an hour's cache in memory.
- **Price reads from the worker** (`apps/worker/src/wealth-prices.ts`, docs/ledger-wealth.md, 2026-11-10): Frankfurter v1 (ECB rates, date ranges only), one keyless CoinGecko `simple/price` call a day (coin ids only), and Longbridge's read-only `quote` tool through the person's ChatGPT connector (symbols only; any other tool voids the run, every price checked against the tool result). Never quantities, balances or account names; never advice, targets or orders.
- **The portrait report by mail** (the owner's decision of 2026-11-27, `apps/web/lib/portrait-mail.ts`): the whole report, once, only to the address of the account that pressed 「结束并出报告」, only the report written after that press. Mailing anything else from the profile, or to anyone else, needs another explicit decision.
- The one outbound path the notifications have is Web Push to the person's own subscribed devices (chosen 2026-10-07): end-to-end encrypted for the device, posted only to known push services. It carries notification text, nothing else.
- **Controlling the computer from the phone** (the person's decision of 2026-11-22, `docs/plans/remote-control-1122.md`). Only over the compute-node connection; the computer runs a remote instruction only with a valid signature from a phone key it holds (`verifySigned`, nonce, 5-minute expiry). A phone key is added only by the person's confirmation on the computer's own page; the level (`off|remote|unattended`), the phone list and the remote folders are set only there, never from the site. The guard's 「拒」 cannot be overridden by any signature; `auto_in_folder` is decided on the computer (`confinedTo`); payments have no remote entry (a form is submitted from the phone only when free). Nothing is queued for an offline computer. Widening any of this needs another explicit decision.
- **The local edition's own window** (the person's decision of 2026-11-23, `docs/plans/desktop-window-1123.md`). The tray's WebView2 window loads only the local web origin; every other navigation or new window goes to the default browser (`http`/`https`/`mailto`) or is dropped. Its bridge is postMessage only (no host objects), takes messages only from the local origin, and answers exactly four ops — `info`, `pickFolder`, `openFolder` (an existing folder on a local drive, never UNC), `notify` — checked against `DESKTOP_OPS` by `apps/web/lib/desktop-bridge.test.ts`. A picked path still goes through `/api/sources/folders` and the worker's rules. The window grants its own origin exactly the permissions in `DESKTOP_PERMISSIONS` (Microphone, Camera, Notifications, ClipboardRead, Geolocation — Geolocation since 2026-12-01) and denies every other kind and every other origin; the same test reads the tray source. The worker's reminders reach the person through the tray (`@crossline:notify` line, `showTrayNotice`), under the push policy and quiet hours. Adding an op or a permission, or loosening navigation, needs another explicit decision.
- **Registration forms are the one path that writes to a third-party site, and its boundary is the person's (docs/opportunity-agent.md §0, §10, §13; 2026-11-01).** Rules in `packages/core/src/form-fill.ts`, the engine in `apps/worker/src/form-engine.ts`, the browser in `form-browser.ts`, the queue in `form-service.ts`.
  - Machine owner only (`runtimeOwner`), only after the person pressed 报名/申请 on an offer card (`decision.by: "person"`), only on a computer with a screen (`FORM_NEEDS_SCREEN` otherwise), in a visible window of Crossline's own per-site profile (`browser-profiles/<ws>/forms/<host>`, held with `profile-locks` kind `fill`), never the person's everyday browser.
  - The browser navigates only to the opportunity's `registrationHost` and its known aliases (lu.ma ↔ luma.com); popups are closed, downloads off, private addresses refused, every refusal recorded as `opportunity.form.blocked`. While the engine fills, every request but GET/HEAD to a host off the run's hosts is aborted and recorded the same way (`egress`); the guard is lifted whenever the window is handed to the person. An opportunity page off that host is refused before anything opens. No script of ours runs in the page.
  - A model only proposes (`crossline-form-filler`, from the ariaSnapshot with sensitive values redacted); `judgeAction` decides every action: profile data only from the profile (a typed email, phone or link is refused), long answers only from approved drafts, consents only those the offer card listed, never marketing or public-listing boxes, never follow/share/invite, never a link off the page; payment, login, captcha, ID upload, a missing item or an essay stops and hands the window to the person.
  - Submitting by itself only under `autoSubmitProblems` = [] (a free event, cost verified 0 with a quote, every field from the profile and read back, no upload/draft/literal, last page, no price, no error, `crossline-form-checker` passed on the list alone). Everything else stops at the submit button with the checklist and screenshots; anything not plainly 「next」 counts as the submission.
  - Sensitive profile items (phone, birth date, student id, address, id and passport numbers) live only in the worker's secret store (`apply-<slot>`); the ledger keeps only that one is held (`apply.sensitive`). Website logins (the owner's decision of 2026-11-25, `docs/plans/harness-1125.md` §5) live only in the secret store of the machine owner's own computer with a screen (`login-<host>`: username and password; the ledger keeps only `{host, savedAt}` in `apply.logins`; a hosted server refuses them with `LOGIN_VAULT_LOCAL_ONLY` and a node's methods have no `login`), and the engine itself types one only on that host's own https top-level login page (exact host or known alias), never through a model, the password at most once a run; a sign-up form, a second factor, a one-time code, a magic link, a captcha and any payment stay the person's. None of these values ever reach a model, a log, the checklist, a screenshot (masked) or an event; read-back compares sensitive items by hash. For every account but the machine owner's own computer with a screen — a hosted owner, a node account (`docs/compute-node.md`) — the sensitive items live only in the secret store of the person's computer (`NodeVault`, the owner's decision of 2026-11-25, §9.3): the hosted worker keeps only `apply.sensitive`, the engine gets `{{profile.<slot>}}` placeholders that the computer types as its held values and redacts back in every answer; copies the hosted worker held before are moved when the computer connects and deleted only after the computer's sha256 of what reads back matches. A run that needs that computer waits queued while it sleeps; with the deadline within 48 hours it pushes once (`form_computer`).
  - A fallback engine only proposes actions, which the engine judges and does itself: it never turns a page, submits or sees a sensitive value. Neither Stagehand nor browser-use connects to the person's browser or runs a script in the real page; the only DevTools port opened is the throwaway shadow browser's, on 127.0.0.1, for one run. browser-use is never downloaded without the person's press.
  - Never submit a real site's form while developing or testing; a real submission (§14 standard 3) needs the person to name the event and confirm first.

If a change would add or enable a real external write path (Graph OAuth, publishing, trading, outreach) or would let raw camera/media data leave the browser, flag it explicitly — these are deliberate, currently-unimplemented boundaries per the project README, not oversights.

## Attention: one home per thing

The system exists to spend the person's limited attention where it is worth it (owner's rule of 2026-11-20, `docs/plans/attention-ledger-1120.md`). Every new reminder, question, push, badge count or Today line must say which home it belongs to, what it duplicates, and what attention it saves — compare "with it vs without it":

- **A decision** lives on 待确认 (Today shows the first few); the header badge counts only these.
- **Something to know** lives in the morning brief *or* one Today line — never both.
- **Something the system did** lives in the bell list and the 小帮手, with an undo; the brief counts it in one line. It is never pushed.
- **Details** live on their own page, shown only when the person opens it.
- A push interrupts only for what needs the person to act now (`packages/core/src/push-policy.ts`). An action with a safe, undoable recommendation is done first and told, not asked (`DO_THEN_TELL_KINDS`).
- Attention is worth spending where it bears on a milestone, has external consequences, only the person can decide, or cannot be undone.

## Accretion: no rule per incident (owner, 2026-11-25)

The app grew to ~340 event types (condensed to 47 on 2026-11-27, `packages/core/src/event-types.ts`), 40 ask kinds, ~190 settings keys and 66 `CROSSLINE_*` variables mostly one walkthrough fix at a time (`docs/plans/harness-1125.md` §4). Before adding any of these, say in the change:

- **Who reads it and which home it belongs to.** An event type, ask kind, setting key or env var with no named reader is not added. Prefer a field on an existing event or setting over a new type.
- **Model context before a rule.** A walkthrough finding is first answered by giving the model better context or a schema field; a new regex, word list or threshold over natural language needs a reason a model cannot be trusted there (money, an irreversible or external act, a security boundary, verifying a model's claim).
- **Telemetry is not the ledger.** What only a developer reads goes to the JSONL logs, not `appendEvent`.
- **Every rule over natural language is registered** in `RULE_SPEC` (`packages/core/src/rule-spec.ts`: kind, mode, readers, when it is retired) with `// rule: <id>` beside its pattern; `rule-spec.test.ts` fails on a new unregistered Chinese alternation regex in `packages/core/src`. How to register, measure (`scripts/pass-k.ts`, `scripts/ablate.ts`) and retire: `docs/claude/operational-scripts.md`.
- `pnpm review:ledger [-- --db <backup copy>]` lists write-only event types and settings keys. Run it monthly. "Write-only" is a candidate, not a verdict: person decisions and external effects stay in the ledger as audit even when no code reads them back; system telemetry and one-off backfill markers go.

## Notes

- Start any throwaway local instance on `localhost:<port>`, never `127.0.0.1`: cookies ignore ports, so signing in there signs the person out of `127.0.0.1:3210`.
- The built-in browser pane cannot register a Service Worker; verify offline behaviour only in real Chrome or e2e.
- When a model run fails, check the ChatGPT/Codex quota (`usageLimitExceeded`) before debugging code.
- Before walking the live beta as a tester (app.crossline.lol / test.crossline.lol), read `docs/walkthrough-ledger.md`: walk only paths it does not list or that changed since, and record paths and findings there in the same change.
- Documentation lives in `docs/` (index: `docs/README.md`); superseded design and acceptance records are in `docs/archive/`. Update the current docs in the same change as the code instead of adding a new file.
- `apps/web/CLAUDE.md` is auto-generated by `next dev` (see `node_modules/next/dist/server/lib/generate-agent-files.js`) and just points at `apps/web/AGENTS.md`, which itself is regenerated boilerplate about the current Next.js version. Don't hand-edit either; regenerating them is expected and safe to commit.
- Local dev DB files (`*.db`, `*.db-shm`, `*.db-wal`, `data/`, `backups/`) and `.env*` (except `.env.example`) are gitignored — never commit these. `apps/web/data-e2e/` (the e2e Playwright data dir) and `apps/web/.next-e2e/` fall under the same `.next*`/`*.db*` ignore patterns.
- `tsconfig.base.json` sets `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes` for the whole workspace; per-package `tsconfig.json` files extend it.
- **Cloud sessions** (Claude Code on the web, Linux): `.claude/hooks/session-start.sh` runs on SessionStart only when `CLAUDE_CODE_REMOTE=true` and installs what a fresh clone lacks — `node-gyp` (better-sqlite3 compiles from source and pnpm no longer bundles it), `libsecret-1-0` (keytar loads it at import, so every connector test failed to load without it) and `pnpm install`. `allowBuilds` must name every build script explicitly: pnpm 12 refuses the install (`ERR_PNPM_IGNORED_BUILDS`) on a placeholder; `onnxruntime-node` and `protobufjs` are `false` because their scripts only fetch optional GPU binaries or print a version warning. `.claude/settings.json` declares the `ponytail` and `superpowers-marketplace` plugin marketplaces — an enabled plugin with no declared marketplace cannot be installed in a cloud session. Tests that take a `platform` argument must use that platform's path rules (`path.win32`/`path.posix`), not the host's.
- `pnpm verify` = typecheck + test + build + e2e, and `.git/hooks/pre-commit` runs the first two. GitHub Actions: `ci.yml` (Linux, typecheck + test) runs on every push; `images.yml` builds the hosted beta's images only after CI passed on a `main` commit, and `server.yml` deploys them (2026-11-05, `docs/hosted-hardening.md` §2). `verify.yml` was removed: GitHub left its registration `deleted` and it could not be enabled again; its Codex-fork provenance check is run by hand (`scripts/verify-codex-fork.ts`). `server.yml` writes nothing to the job log (the repository is public): read a run with `sh scripts/ops-log.sh <run id>`.
- `packages/db` tests write temp databases into the repo root, and the migration runner's forced backup means each also leaves a `<name>.db.v0.bak`. `*.bak` is gitignored and the test cleanups delete it — thirteen of them reached a commit before that line existed.
- `apps/worker/src/testing/` holds the one shared Codex fake (two drifted copies used to disagree, and one of them miscounted thread ids) plus the recorded-response fixtures. Setting `CROSSLINE_RECORD_DIR` captures a real model answer to disk, rejected ones included; dropping it in `testing/fixtures/` replays that degenerate output through the full worker → validator → store path instead of testing it only as a pure function. Every newly found defect should leave a fixture behind.

## What the app runs on (skills, MCP, connectors; inventory 2026-11-21)

- **Skills:** one local Codex plugin, `skills/marketplace/` (marketplace `crossline-local`, plugin `crossline`, 35 skills under `plugins/crossline/skills/`, one per scenario; the owner's weekly drill is the separate plugin `crossline-personal`). The worker installs it (`installLocalPlugin`, `plugin/install` + `skills/list`; required set in `apps/worker/src/required-skills.ts`) and invokes a skill as `$crossline:<name>` in the prompt (`packages/codex/src/skill-runner.ts`), switching extra ones on per run with `skills/config/write`; a merged skill's run names its mode, `crossline:<name>:<mode>` (`packages/core/src/skill-modes.ts`, docs/claude/skill-library.md). 33 have production callers in `apps/worker`/`apps/web`; `crossline-eval-persona` is eval-only (`scripts/*-eval.ts`); `crossline-conformance` checks third-party model providers (`model-provider.ts`, `sponsor.ts`). Per-line public skills are `crossline-public:<id>` and grown workflows `crossline-grown:<id>` (`apps/worker/src/skill-library.ts`). A new skill needs a caller, or it is dead.
- **MCP:** one MCP server of our own, outward only: `/api/mcp` (docs/mcp-server.md), personal tokens (read / write) from Settings, or an OAuth sign-in for claude.ai/ChatGPT (Crossline is its own authorization server: DCR, code + PKCE, refresh; no CIMD, so no outbound fetch), six fixed tools over the page's own functions, no outward write path. Crossline itself connects to no MCP server and has no `.mcp.json` (connecting the person's own servers is only planned, docs/mcp-server.md §9); every `mcp_servers.*` in the runtime config is forced `enabled=false` per run (`skill-runner.ts`, `node/protocol.ts`). The only MCP path is Codex's `codex_apps` (ChatGPT connectors): read-only for the agent and quote-reader (`connectors: true` → `CONNECTORS_READ_ONLY`; Longbridge limited to `longbridgeToolAllowed`), and one write path — `google-calendar-publish.ts` calls `mcpServer/tool/call` without a model turn, bounded by `connectorWritePolicy` (Crossline's own events only). Calendar app detection uses `app/installed` / `app/read`.
- **Our own connectors:** Microsoft Graph read (`GraphReadSource`), IMAP mail, Web Push, ICS feeds, task imports. `MicrosoftGraphConnector` and `ContentOpsConnector` are kept but unwired.
- **Runtime features used:** web search — a run holding private context has none on its own thread and searches only through the `web_research` dynamic tool, a separate `crossline-web-scout` run (`live`) that gets the queries and purpose alone, each checked by `webQueryProblem` (no identifier, no verbatim private passage, no address the input or a result did not give) and answered fenced as untrusted data; hosted `live` only for the few runs with almost nothing private, stopped if a search shows a private string (docs/plans/harness-1125.md §10; Crossline's own stand-in, `connectors/src/web-search.ts`, for other providers, its `web_fetch` gated to known addresses), dynamic tools via `item/tool/call`, image generation (portrait illustrator only), code mode and the plan tool (agent only); memories, goals, hooks and multi-agent are switched off per run.
- **Claude Code sessions in this repo:** `.claude/settings.json` enables `ponytail@ponytail` and `superpowers@superpowers-marketplace`; one SessionStart hook (`.claude/hooks/session-start.sh`, cloud only).

## What is deliberately *not* ours to build

Audited against the vendored runtime (`vendor/codex`, rust-v0.155.0; rechecked for rust-v0.163.0 in `docs/codex-upgrade-0.163.md` and for rust-v0.172.0 in `docs/codex-upgrade-0.172.md`, which also says why read-only tool parallelism, hooks and restored permissions on resume do not replace our code yet). Codex already provides, and we use rather than reimplement (an inventory on 2026-10-19 found 19 of its 167 client methods in use): thread persistence/resume/unsubscribe, its automatic compaction and explicit compaction (`thread/compact/start`, since 2026-10-20), `outputSchema` structured output, per-turn model and effort, `thread/tokenUsage/updated`, `account/rateLimits/read`, `model/list`, login flows, web search modes, dynamic tools, code mode, ChatGPT connectors (read-only), the plan tool, memories, image generation, plugins and skills, and sandbox profiles. It also offers, unused for the reasons in `docs/claude/personal-agent.md`: fork, goals with token budgets, subagents for the tools mode, mid-run questions, review, hooks, `account/usage/read` and image input. It does **not** provide, so we own: per-skill model/effort/schema (SKILL.md frontmatter only honours `name`/`description`), scheduling, PDF/docx extraction or OCR, batch audio transcription, a hard spend cap, and verification of what a model claims (quotes, URLs, DAGs, approvals). Before writing a script that wraps the model, check this list; the deterministic validators stay, the "ask the model to do it" scripts do not. Removed on this pass as having no caller: the orchestration skill, `validateMaterialPreparation`, the Graph/ContentOps connector classes were **kept** (Gate 3/5 roadmap) but flagged unwired, `readCodexAccount`/`startCodexChatGptLogin`, `readTailscaleIdentity`, `addCapturedTask`, `interviewQuestions`, `skipRecurringWorkOrder`/`tombstoneWorkOrder`/`notificationForTransition`, `normalizeCodexEvent`/`buildContextBundle`, three one-off scripts, and 91 CSS selectors of deleted components.

## Agent skills

### Issue tracker

GitHub: `KarolYan1215/crossline` via `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` + `docs/adr/` at repo root. See `docs/agents/domain.md`.
