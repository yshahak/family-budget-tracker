# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## GCP / GitHub accounts — no switching needed

This repo is open source; personal identifiers live in the gitignored **`PERSONAL.md`** and **`.envrc`** (see `PERSONAL.md.example`), not in tracked files. The machine's default accounts are work accounts, so in this repo always use the personal identity **without** switching global state:

```bash
source .envrc    # sets CLOUDSDK_ACTIVE_CONFIG_NAME=personal (gcloud named config), GH_TOKEN for the personal GitHub user
```

- gcloud: a named configuration `personal` already exists; `CLOUDSDK_ACTIVE_CONFIG_NAME=personal gcloud ...` for one-offs. Never `gcloud auth login` / `gcloud config set account` on the default config.
- gh: use `GH_TOKEN` from `.envrc` (the shell profile's `GH_TOKEN` otherwise overrides `gh auth switch`). `git push` over SSH uses the work key and fails ("denied to <work user>"); the global `url.insteadOf` also rewrites HTTPS to SSH. Push with the token URL: `source .envrc && git push "https://x-access-token:${GH_TOKEN}@github.com/<github user>/family-budget-tracker.git" main`.
- If `.envrc` is missing, recreate it: personal gcloud config + `GH_TOKEN="$(env -u GH_TOKEN gh auth token --user <github user from PERSONAL.md>)"`.

Local Node scripts (anything using `getDb()`/Firestore) authenticate via `GOOGLE_APPLICATION_CREDENTIALS` in `.env`, pointing at `local-dev-sa-key.json` (gitignored, key for the `budget-bot-local-dev` service account, `roles/datastore.user` only). This avoids `gcloud auth application-default login` silently being logged in as the wrong Google account. If the key file is missing, recreate it:
```bash
gcloud iam service-accounts keys create ./local-dev-sa-key.json \
  --iam-account=budget-bot-local-dev@<your project>.iam.gserviceaccount.com
```

## Runtime Requirement

Node.js >= 22.13.0 is required (enforced by `israeli-bank-scrapers`). Use nvm:

```bash
export NVM_DIR="$HOME/.nvm" && source "$NVM_DIR/nvm.sh" && nvm use 22.13.0
```

## Running locally

```bash
cp .env.example .env        # fill in your credentials
node src/index.mjs          # starts bot in polling mode on port 8080
curl -X POST localhost:8080/scrape          # trigger card scrape
curl -X POST localhost:8080/scrape-hapoalim # trigger Hapoalim scrape
curl -X POST localhost:8080/daily-status    # send daily status summary to Telegram
node src/scrape-hapoalim-local.mjs          # run Hapoalim scrape locally (OTP via Telegram /otp)
```

**Never run locally while Cloud Run is active** — polling mode calls `deleteWebhook` and kills the Cloud Run webhook. Re-register after with:
```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook?url=${WEBHOOK_URL}/webhook"
```

## Architecture

The bot is an Express server running in Cloud Run. Key modules:

- **`config.mjs`** — loads all env vars, defines `SCRAPE_PROFILES` (one entry per bank/card). Profiles with missing credentials are automatically excluded. `DISPLAY_NAME` maps profile name → human-readable label for Telegram.
- **`scraper.mjs`** — launches Puppeteer, runs `createScraper()` per profile, filters Hapoalim transactions via `HAPOALIM_SKIP_PATTERNS`. Also filters `chargedAmount === 0` (pre-auth charges). `scrapeAll()` accepts `delayMs` option to pause between profiles (avoids Isracard "Block Automation" 429 when running multiple profiles back-to-back).
- **`pipeline.mjs`** — orchestrates scrape → dedup → categorize → notify. Accepts `{ companies, startDate }` overrides for backfill. Skips zero-amount transactions.
- **`categorizer.mjs`** — Firestore rules (5min cache) → Gemini 2.5 Flash → null (manual). `saveRule(description, category)` saves full description as pattern — patterns are `.trim()`ed so never use trailing spaces in patterns.
- **`dedup.mjs`** — SHA-256 dedup hash: `sha256(date|identifier|chargedAmount|accountNumber|owner[|occurrence])`. Owner is part of hash — never change `PROFILE1_NAME`/`PROFILE2_NAME` after first run. Some banks (Hapoalim standing orders) reuse the same reference number across distinct recurring payments (e.g. several kids' sub-accounts), so same-day siblings sharing date+identifier+amount are disambiguated by an `occurrence` index derived from `rawTransaction.recordNumber` (see `assignOccurrences`). Transactions without memo/identifier yet are saved with `status: 'pending'`; once memo/identifier arrive on a later scrape, `filterNewWithDb` resolves the matching pending doc to `status: 'completed'` in place rather than creating a new doc, and the pipeline re-categorizes it (unless the category was set manually). `updateCategory()`, `updateCategoryAuto()`, `updateIgnored()`. Persists `identifier`, `memo`, `installments: { number, total }` (null if not applicable) from scraper output.
- **`direct-match.mjs`** — Isracard **Direct** debit card (account `0046`, env `DIRECT_CARD_ACCOUNT`). Each purchase appears on the card (real merchant) and a few days later in Hapoalim as `דירקט`/`דירקט- מצטבר` (no merchant, aggregated per day). `planDirectMatches()` (pure) pairs completed bank rows with completed card rows (exact amount, or sum of several card rows; bank row 0–4 days after the card row); `applyDirectMatches()` marks matched bank rows `ignored: true, ignoredReason: 'direct-card-duplicate', directMatch: {cardIds…}` and tags bank rows still unmatched after 4 days with `note: 'דירקט לא מותאם'`, `directUnmatched: true`, category `אחר` (they stay counted, so nothing is lost if the Isracard scrape fails). Runs at the end of every `runPipeline`. Manual: `node src/match-direct.mjs [--dry-run] [--backup=file.json]`. Bank "דירקט" rows are never sent to Gemini (`categorize()` returns `אחר`).
- **`rule-match.mjs`** — import-free helpers: `pickRule()` (longest matching pattern wins), `isGenericDescription()` (never save a rule for these), `isDirectDescription()`.
- **`notifier.mjs`** — Telegram message formatting. Exports `categoryKeyboard(txnId, category, ignored, backContext)` and `buildText()`. `backContext = { bucketName, month }` adds a back button to the keyboard.
- **`status.mjs`** — `/status` command: monthly summary + per-bucket drill-down with clickable transaction buttons + month navigation. `buildBucketMessage()` returns `{ text, txns }`.
- **`hapoalim-otp.mjs`** — watches browser pages for OTP prompt, relays code from Telegram via Firestore `otp_cache/hapoalim`. Triggered by `/hapoalim` Telegram command.
- **`sms-relay.mjs`** — `POST /sms-otp` (bearer `SMS_RELAY_TOKEN`, Cloud Run env var) lets the SMSCodesShare Android app on Yaakov's phone write the Hapoalim OTP SMS to `otp_cache/hapoalim` (`{code, createdAt, source}`, same shape as `/otp`; `source` is `'sms'` from the phone app or `'web'` from the MessagesOtpRelay Chrome extension that reads Google Messages for Web, needed because Android 17 hides WebOTP-format SMS from third-party apps). Accepts Hapoalim sender ids/names or any text containing `bankhapoalim.co.il`; code is extracted server-side, preferring the `@domain #12345` WebOTP suffix, then `קוד האימות הוא: N` (Poalim codes are 5 digits). `POST /sms-heartbeat` stores `sms_relay_devices/{deviceId}.lastSeen`. `/smstoken` Telegram command DMs the token to the group creator only.
- **`sms-inbox.mjs`** — 1-hour inbox of verification-code SMS seen in Google Messages for Web (MessagesOtpRelay extension), for Yaakov's assistant to fetch sign-in codes. `POST /sms-inbox` (bearer `SMS_RELAY_TOKEN`, write-only) stores only texts that look like a code (keyword + 4-8 digits, or a WebOTP `@domain #code` suffix) in `sms_otp_inbox` `{sender, text, code, createdAt, receivedAt, expireAt=createdAt+1h, source}`, doc id = hash(sender+code) so the same code isn't stored twice within the hour. `GET /sms-inbox?since=&sender=&limit=` (bearer `SMS_READ_TOKEN`, Cloud Run env var, read-only; refused if unset or equal to the write token) returns unexpired docs newest first. Firestore TTL policy on `sms_otp_inbox.expireAt`; TTL can lag ~24h so reads filter `expireAt > now` and both endpoints prune expired docs.
- **`budget-api.mjs`** — read-only JSON API over the budget data, so an external assistant (Muse) can read Firestore without a GCP service-account key. Mounted by `mountBudgetApi(app)` in `index.mjs`. Auth: `BUDGET_READ_TOKEN` (Cloud Run env var), sent as `Authorization: Bearer <token>` or `x-api-key: <token>`; answers 503 if the token is unset or equal to `SMS_RELAY_TOKEN`/`SMS_READ_TOKEN`, 401 on a wrong token, and 405 for non-GET methods. Endpoints: `GET /api/transactions` (`month=YYYY-MM` by transaction `date` in the Asia/Jerusalem month, or `days=N` default 30 max 365, or `since=<ISO>`; plus `includeIgnored=true`, `account=`, `category=`, `limit=` default/max 5000; newest first; ignored rows excluded by default), `GET /api/budgets` (`{budgets: {category: amount}}`), `GET /api/rules`, `GET /api/scrape-logs?limit=` (default 20, max 100, newest first). Firestore Timestamps are serialized to ISO-8601 strings.
- **`hapoalim-session.mjs`** — dead code (session saving doesn't work in Cloud Run). Safe to delete.
- **`logger.mjs`** — structured JSON logging (`logger.info`/`logger.error`, stdout) plus `logger.logScrapeRun()` which writes a per-run summary (profiles, totals, errors) to Firestore for later review.

## HTTP endpoints

- `POST /scrape` — scrape Isracard + Max (triggered by Cloud Scheduler)
- `POST /scrape-hapoalim` — scrape Hapoalim (manual or curl)
- `POST /daily-status` — send monthly status summary to Telegram (triggered by Cloud Scheduler at 21:00)
- `GET /health` — health check

## Telegram commands

- `/status` — monthly budget summary with month navigation and per-bucket drill-down
- `/budget` — view and edit monthly budget amounts per bucket
- `/hapoalim` — trigger Hapoalim scrape (be ready for OTP SMS)
- `/otp [code]` — submit OTP code during Hapoalim scrape

## Categories and budget buckets

- **`src/categories.mjs`** — defines `CATEGORIES` and `CATEGORY_EMOJI`. To add a category, add to both.
- **`src/budget.mjs`** — defines `BUDGET_BUCKETS`. Amounts overridable via Firestore `budget_amounts` (written by `/budget` command).
- **`src/seed-rules.mjs`** — merchant pattern → category rules. Run once: `node src/seed-rules.mjs`. Patterns matched case-insensitively as substrings — avoid short patterns (`'ביט'` matches `'ביטוח'`). Use specific phrases like `'העברה בbit'`.

## Callback data format (Telegram inline keyboards)

All callback_data must be ≤ 64 bytes (UTF-8). Hebrew chars = 2 bytes each.

- `cat|txnId|category` — set transaction category
- `ignore|txnId` — toggle ignored flag
- `apply_similar|txnId|category` — bulk-apply category to all matching descriptions
- `txn_detail|txnId|bucketName|month` — open transaction from bucket drill-down
- `status_month|YYYY-MM` — navigate to month in summary
- `status_bucket|bucketName|YYYY-MM` — open bucket drill-down
- `status_back|YYYY-MM` — return to summary
- `budget_edit|bucketName` — prompt for new budget amount

`txnEditContext` (in-memory Map, `txnId → { bucketName, month }`) tracks when a transaction was opened from a bucket drill-down, so the back button persists through category/ignore edits.

## Key env vars

See `.env.example` for the full list. The most important:
- `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` — required
- `PROFILE1_NAME` / `PROFILE2_NAME` — stable internal owner keys (part of dedup hash — never change after first run)
- `OWNER1_DISPLAY` / `OWNER2_DISPLAY` — display names shown in Telegram messages
- `WEBHOOK_URL` — when set, switches bot from polling to webhook mode (Cloud Run sets this automatically)
- `GEMINI_API_KEY` — optional; categorization falls back to manual keyboard if absent

## Firestore collections

| Collection | Purpose |
|---|---|
| `budget_transactions` | All transactions (dedup, category, ignored, Telegram message ID) |
| `budget_rules` | Merchant → category patterns (also used for auto-ignore in future) |
| `budget_amounts` | Per-bucket monthly amount overrides |
| `otp_cache` | Temporary OTP relay (`/otp` command → scraper) |

## GCP deployment

Deploy from inside the `family-budget-tracker/` directory:
```bash
source .envrc
gcloud run deploy budget-bot --source . --region=europe-west1 --quiet
```

Cloud Run: `europe-west1`, 2Gi memory, CPU-always-allocated, max 1 instance, timeout 900s. Use a dedicated GCP project for this bot — don't share a project with unrelated apps, since Artifact Registry image sprawl across apps makes billing hard to attribute (see cleanup policy note below).

Four Cloud Scheduler jobs (Asia/Jerusalem timezone):
- `budget-bot-cards-sun-thu` — `/scrape` every 2h 10:00–20:00, Sun–Thu
- `budget-bot-cards-fri` — `/scrape` every 2h 10:00–16:00, Fri
- `budget-bot-hapoalim` — `/scrape-hapoalim` at 10:00, Sun–Thu. On Friday, the 10:00 card run also syncs Hapoalim once (src/friday-hapoalim.mjs).
- `budget-bot-daily-status` — `/daily-status` at 21:00, Sun–Fri

Artifact Registry cleanup policy is set on `cloud-run-source-deploy` (delete images older than 7 days) — always verify this exists after creating a new Cloud Run service, don't wait for a surprise bill.

**Only one live `budget-bot` deployment at a time.** `index.mjs` calls `getBot().setWebHook()` on every cold start. If two deployments both have active Cloud Scheduler jobs (e.g. mid-migration to a new project), each cold start re-registers the Telegram webhook to itself, so whichever service happened to start most recently silently wins — the other's inbound commands (`/status`, button taps) stop arriving with no error. When migrating, delete/pause the old project's scheduler jobs before relying on the new deployment's webhook.

## Utility scripts

- `node src/backfill.mjs --month=2026-03 [--companies=isracard,max,hapoalim]` — fetch historical transactions for a past month
- `node src/backfill-installments.mjs [--dry-run]` — backfill `installments` field onto existing Firestore docs; scrapes Isracard + Max from 2026-04-01 with 15s delay between profiles
- `node src/recategorize-paybox.mjs [--dry-run]` — bulk-recategorize transactions by description pattern
- `node src/seed-rules.mjs` — seed initial merchant rules into Firestore (run once, safe to re-run). Also seeds `EXTRA_SEED_RULES` from `src/local-config.mjs`.
- `node src/cleanup-owner-rename.mjs [--dry-run]` — delete transactions by owner value (one-time cleanup)
- `node src/local-dump.mjs` — dump Firestore collections to `local-data/*.json` for offline analysis (gitignored)
- `node src/local-dump-rest.mjs` — same, via Firestore REST API + `gcloud auth print-access-token` (avoids ADC identity mismatches): `TOKEN=$(gcloud auth print-access-token) node src/local-dump-rest.mjs`
- `node src/local-analyze.mjs [--months=4]` — monthly spend vs budget table from local dump
- `node src/backfill-memo.mjs [--dry-run]` — one-time: re-scrapes Hapoalim to patch `memo` onto transactions saved before memo capture existed, and re-categorizes them where a memo-aware rule now applies
- `node src/inspect-hapoalim-memo.mjs` — read-only diagnostic: scrapes Hapoalim and prints memo/rawTransaction for standing-order transactions, without touching Firestore
- `node src/cleanup-pending-duplicates.mjs [--dry-run]` — deletes `status: 'pending'` docs superseded by a `status: 'completed'` doc for the same date+description+amount+account+owner group. Needed once, post-GCP-migration: stale pending placeholders from before the occurrence/pending-resolution logic existed had been copied over from the old project and were double-counting in `/status` alongside their later-arriving completed counterparts

## Personal config

`src/local-config.mjs` is gitignored and optional — if absent, built-in defaults are used. Copy from `src/local-config.example.mjs` to customize. Controls:
- `BUDGET_BUCKETS` — household bucket amounts (ILS)
- `CATEGORIES` / `CATEGORY_EMOJI` — override category list and emoji map
- `EXTRA_SEED_RULES` — personal merchant patterns merged into `seed-rules.mjs`

## Hapoalim patch (required after rebuilding library)

In `israeli-bank-scrapers/src/scrapers/hapoalim/hapoalim.ts`, change:
```
waitForRedirect(this.page, 20000)
```
to:
```
waitForRedirect(this.page, 300000)
```
Then rebuild: `cd israeli-bank-scrapers && npx babel src --out-dir lib --extensions ".ts" --source-maps inline`

## Security, Severity Scale & Compact Notifications (2026-12)

- **Chat allowlist (`src/auth.mjs`):** All Telegram commands (`/status`, `/budget`, `/hapoalim`, `/otp`, `/smstoken`), reply messages, and `callback_query` handlers check `ALLOWED_CHAT_IDS` (defaulting to `TELEGRAM_CHAT_ID`). Unauthorized chats are ignored and logged.
- **Webhook & Scheduler auth (`src/auth.mjs`):**
  - `POST /webhook` requires `x-telegram-bot-api-secret-token` matching `TELEGRAM_WEBHOOK_SECRET` (also passed to `setWebHook` on startup).
  - `POST /scrape`, `POST /scrape-hapoalim`, and `POST /daily-status` require `SCHEDULER_TOKEN` via `Authorization: Bearer <token>` or `x-scheduler-token: <token>` (fail-closed 503 if unset or colliding with another token).
  - `/test-browser` has been removed.
- **Shared severity scale (`src/severity.mjs`):** Single `classifySeverity()` used by `status.mjs`, `notifier.mjs`, and `status-image.mjs`, with configurable `fixed` / `variable` / `savings` bucket kinds (`DEFAULT_BUCKET_KINDS`, `local-config.mjs` `BUCKET_KINDS`, or `BUCKET_KINDS_JSON`).
- **Budget correctness (`src/budget.mjs`):** `currentMonth()` uses `Asia/Jerusalem`; positive refunds reduce category net spend; future-dated transactions within the month are separated into `futureSpent` (`צפוי`).
- **Compact alerts & `sendPhoto`:** Classified transaction messages show `DD/MM`, `memo`, last 4 account digits, whole-shekel amounts without `.00`, plain-text remaining/overrun, and a single `✏️ שנה קטגוריה` button (`edit_cat`) that expands the full keyboard on demand. Unclassified transactions open the full keyboard immediately with heuristic top suggestions first. Status charts are sent inline via `sendPhoto`.

## Transaction splits & episodic buckets (2026-12-20)

- **Splits (`src/splits.mjs`):** a `budget_transactions` doc may carry optional `splits: [{ category, amount /* positive ILS */, label? }]`, `splitsSource` (e.g. `ali-zahav-invoice-2026-11`) and `splitsUpdatedAt`. The original fields (`chargedAmount`, `date`, `category`) stay unchanged. `getValidSplits(txn)` returns the splits only if non-empty, every item has a non-empty `category` and a finite positive `amount`, and the sum equals `abs(chargedAmount)` within 0.01; otherwise it logs `console.warn` and returns `null` (fallback to the txn's own category).
- Splits are applied in `aggregateBucketSpend()` (so `/status`, the chart, bucket drill-down totals and transaction alerts agree), in `getMonthlyTransactionsForBucket()` via `bucketTransactionViews()` (one drill-down row per split in that bucket, marked `פיצול: <label>`), and in `GET /api/transactions`, which returns `splits` / `splitsSource` / `splitsUpdatedAt` (ISO) and whose `?category=` filter also matches valid split categories.
- Splits are written by an external monthly routine (e.g. from the Ali Zahav invoice PDF), not by the bot. Example: the ₪986.64 Ali Zahav charge of 10/12/2026 splits into חוגים ₪580 and חשבונות ₪406.64.
- **Bucket kinds (`src/severity.mjs`):** four kinds — `variable` (אוכל, מסעדות, תחבורה, בריאות, פייבוקס/ביט; yellow at ≥85%), `fixed` (הלוואות, חינוך, חוגים, תרומות, בידור, חשבונות; green while within budget), `episodic` / תקופתיות (חופשות, ביגוד, שונות; green while within budget even at 90–99%, no pace comparison, same overrun thresholds), and `savings` (neutral). `/status` and the chart show a separate תקופתיות section.
