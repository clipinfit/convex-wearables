# Upgrading and Data Migrations

## Unreleased: Provider user ID repair

Pull syncs now repair a connection that was stored without a provider user ID.
This can happen when the provider profile request fails during the OAuth
callback. Live webhooks are matched by that ID, so these connections did not
receive webhook data.

On the first batch of a sync, the component requests the provider profile one
time with the valid token and stores the missing ID. It writes only empty
fields of an active connection. It skips the repair when the OAuth grant
changed or when another connection of the same provider already uses the ID. A
failed repair does not fail the sync or change the connection status. The
repair needs a provider that returns the profile for an access token. Polar and
Withings return the user ID only in the OAuth token response, so those
connections still need a reconnect.

A reconnect now replaces the stored provider user ID and username. Before, a
reconnect whose profile request failed kept the identity of the earlier grant,
which can belong to another provider account.

No schema change, migration, or host change is needed. The 2.1.0 note that
WHOOP connections without an account ID must reconnect now applies only when
the repair does not succeed, for example when the profile request keeps failing.

## Unreleased: Withings mapping fixes

These fixes correct how Withings data is classified. They need no schema change
and no migration. Only data written by 2.1.0 from Withings is affected.

- **Measure types.** Withings type 155 is vascular age. It now writes
  `cardiovascular_age` instead of `withings_metabolic_age`. Type 227 (metabolic
  age) now writes `withings_metabolic_age`. Type 12 is a generic temperature
  that can be an environmental reading, so it no longer writes
  `body_temperature`. Type 71 still writes `body_temperature`.
- **Workout categories.** The category table now follows the Withings OpenAPI
  reference. 2.1.0 used a wrong table for most categories. For example, it
  stored badminton (15) as `strength_training`, yoga (28) as `snowboarding`, and
  Pilates (19) as `dance`. Category 128 ("no activity") no longer creates a
  workout; 2.1.0 stored it as `golf`.
- **Sleep.** Sleep states 4 and 5 (sleep without stage detail) now write the
  `asleep` stage, and state 15 writes `awake`. Before, these intervals were
  dropped. `sleep_score` is no longer used as sleep efficiency when
  `sleep_efficiency` is missing.

Existing rows are not rewritten. A pull sync over the affected range patches
Withings workouts, sleep sessions, and daily summaries in place, because their
external IDs do not change. A patch only sets the fields that the new mapping
produces, so some values written by 2.1.0 stay:

- **`golf` workouts.** 2.1.0 wrote every Withings category 128 ("no activity")
  record as `golf`, and stored real golf (27) as `alpine_skiing`. Collect the
  external IDs of Withings `golf` workouts **before** the first sync with this
  version: all of them come from category 128. After that sync, real golf
  workouts also have type `golf`, so the type no longer identifies the wrong
  rows; check the original Withings category before you treat a row as wrong.
- **Sleep efficiency.** A sleep session that 2.1.0 gave a
  `sleepEfficiencyScore` from `sleep_score` keeps that value when the source has
  no `sleep_efficiency`.
- **Daily summaries.** A Withings daily summary keeps a `sleepEfficiency` or
  `bodyTemperature` value that 2.1.0 derived from the old mapping when the new
  mapping produces no value for that field.
- **Measure points.** Points written by 2.1.0 keep their old series type. In
  storage they carry the external ID suffix `:155` (stored as
  `withings_metabolic_age`) or `:12` (stored as `body_temperature`). Public
  time-series reads do not return `externalId`, so an app cannot filter these
  points one by one: a type 12 reading and a valid type 71 reading look the
  same through the API.

The component has no public API to delete or clear a single event, point, or
summary field. Workout and sleep reads return `externalId`, so an app can
exclude the affected events when it reads them. For a clean Withings history,
call `startProviderDataDeletion` with `provider: "withings"`. It removes all
Withings data for the user, including the Withings connection. Wait until the
operation completes, ask the user to connect Withings again, and then sync the
history that Withings still provides.

## Version 2.1.0: New providers, webhook hardening, and sync reliability

### New cloud providers (`oura`, `ultrahuman`, `google_health`, `withings`)

`ProviderName` and the component schema's `providerName` union now include four
additional cloud providers:

- `oura`: Oura Ring API v2 (OAuth, workouts, sleep + stages, HR, HRV, SpO2, readiness, activity, summaries, and webhook signature verification helpers)
- `ultrahuman`: Ultrahuman Partnership API (OAuth, sleep + stages, HR, HRV RMSSD, skin temperature, SpO2, glucose, steps, summaries)
- `google_health`: Google Health API v4 (OAuth with offline consent, workouts, sleep + stages, activity, vitals, and summaries). Kept distinct from `google`, which remains the mobile Health Connect SDK push identifier.
- `withings`: Withings Public Health API (OAuth RPC envelope, body composition, blood pressure, pulse wave velocity, sleep stage timelines, workouts, and daily activity)

This is an additive minor change with no existing-row migration. Review any
exhaustive TypeScript switches over `ProviderName` in host apps before updating.

### Existing provider and SDK improvements

- **Polar:** Fixed exercise timestamp normalization so naive local wall-clock
  timestamps subtract `start_time_utc_offset` instead of adding it. Added Polar
  sleep (with deduplicated hypnogram intervals), Nightly Recharge HRV/breathing
  rate, continuous heart rate, and daily activity sync.
- **Garmin:** Merged multi-activity Garmin epoch slots sharing `startTimeInSeconds`,
  preserved the day's highest Body Battery peak across `stressDetails` pushes,
  added `bone_mass`, `body_water_percentage`, `skin_temperature_deviation`, and
  `exercise_time` series ingestion, and guarded malformed `userPermissionsChange`
  payloads.
- **Suunto:** Kept unreported sleep stage durations `undefined` instead of `0`,
  parsed naive timestamps as UTC, and extracted `Spo2Max` and `AvgHRV` from sleep
  entries.
- **Strava:** Added `HybridRacing` workout mapping and `normalizeStravaActivitySegments`
  / `fetchStravaActivitySegments` for laps and metric splits.
- **WHOOP:** Added `/developer/v2/cycle` step count and active energy ingestion
  anchored to the cycle's local calendar date, plus expanded sport mappings.
- **SDK push & helpers:** Added optional workout `segments` and `menstrualCycles`
  ingestion, suppressed relaying iPhone device models on third-party HealthKit
  writer records, added `isNap` filtering on `getEvents` / `getEventsWithSources`,
  expanded `SERIES_TYPES` to 109 metrics and exported `DEVICE_TYPES`,
  `isSleepSessionFinal`, `inferNapFlags`, and `computeReconnectBackfillWindow`.

### Opt-in webhook and OAuth security controls

All security controls are opt-in and backward-compatible by default:

- Configure `allowedRedirectUris` on `WearablesClient` to restrict OAuth redirect
  URIs in `generateAuthUrl`.
- Configure `garmin.webhookSecret` (`GARMIN_WEBHOOK_SECRET`) and/or
  `garmin.requireClientId: true` on `registerRoutes`.
- Configure `strava` in `registerRoutes` (or `STRAVA_WEBHOOK_SECRET` and
  `STRAVA_WEBHOOK_SUBSCRIPTION_ID`) to authenticate Strava POST webhooks. Delete
  and athlete deauthorization webhooks are confirmed against the Strava API
  before mutating stored records.

### OAuth and sync reliability

WHOOP data requests now use the `/developer/v2` API paths. Recovery notifications
resolve the sleep ID to a cycle ID before fetching recovery. Pulls and webhooks
use the sleep ID for recovery record identity. Existing historical records are
not rewritten. Retry retained failed WHOOP receipts or run a pull sync to recover
missing data. Users whose connection has no WHOOP account ID must reconnect.

Token refresh uses a per-connection database lease. Concurrent actions share the
stored result. Reconnect and disconnect invalidate older refresh attempts.
Provider deregistration refreshes expired credentials before making the remote
request. Garmin deregistration notifications verify the current grant before
revocation. Temporary verification failures preserve the connection and schedule
up to three retries; exhausted retries produce an operational warning.

Deploy the component schema and functions together. Two optional connection
fields, `oauthGrantId` and `tokenRefreshLease`, require no existing-row migration
or new index. Keep these schema fields if rolling back code after new
connections are written. Older refresh code does not provide the coordination
guarantees of this update.

With outgoing capture enabled, completed and failed sync jobs now emit their
terminal event in the same transaction as the job update. Duplicate and stale
completion callbacks cannot change a terminal job. Cancellation retains its
existing contract and does not emit `sync.failed`. Event idempotency keys now
include the sync job ID, so a new run of the same date window emits its own events.
Historical jobs and outbox records are not replayed. Receivers should deduplicate
by event ID and treat idempotency keys as opaque strings.

## Version 2.0.0: Move IQ is detected activity

Garmin Move IQ now uses the event category `activity`. Recorded Garmin workouts
continue to use `workout`. The component preserves both streams without merging
or deleting overlapping events. `HealthEvent` includes `ActivityEvent` and
`EventCategory` includes `activity`; review exhaustive category switches.
SDK ingestion continues to accept only workout and sleep events.

Outgoing writes/deletions for detected activity now use `activity.upserted` and
`activity.deleted`, with subject kind `activity`. Subscribe to `activity.*` if
you need these signals; `workout.*` no longer includes new Move IQ writes.

1. Update the dependency and deploy the expanded component schema/functions.
2. Call `wearables.migrateGarminMoveIQ(ctx, { dryRun: true })` from an internal
   administrative mutation, or run the component mutation with the Convex CLI.
3. Repeat with `cursor: nextCursor` until `isDone` is true. Save the eligible count.
4. Start again without a cursor and set `dryRun: false`. Process each page until
   `isDone`. The page size defaults to 100 and must be an integer from 1 to 100.
5. Run another complete dry-run. The eligible count must be zero. Verify workout
   queries and `category: "activity"` queries for affected users.

Example, from the host app backend (replace the component name if needed):

```sh
npx convex run --prod --component wearables events:migrateGarminMoveIQ '{"dryRun":true}'
npx convex run --prod --component wearables events:migrateGarminMoveIQ '{"dryRun":false}'
# For subsequent pages, pass the returned nextCursor as cursor.
```

The migration matches only legacy workout rows with a Move IQ type, a
`garmin-moveiq-` external ID, and a Garmin data source. It preserves IDs, source
names, timestamps, and all other fields. Creation-order pagination remains
stable while categories change. Reruns are safe. New ingestion uses the new
category, so late delivery cannot create another legacy row.

The migration does not rewrite or resend historical outgoing webhook records.
Receivers that stored Move IQ as workouts must reconcile their historical data
separately. Until migration finishes, legacy rows can still appear in workout
queries. No mobile OTA is needed when a host returns the same workout response
shape and keeps activity events out of that response.

After writing `activity` rows, do not downgrade to 1.x: its schema rejects those
rows. Keep the expanded schema for rollback, or first reclassify activity rows
and restore the old ingestion behavior in a coordinated maintenance operation.

## Version 1.0.0: deployable component and host Node action

The component now deploys without Node-only component modules. Applications
that enable external outgoing webhooks must add the internal host Node action
shown in the README and pass its function handle as `hostActionHandle` to
`configureOutgoingWebhooks`. The action uses the package's existing encryption,
public-address validation, and DNS-pinned HTTPS implementation. Applications
that use only capture or internal callbacks need no host Node action.

The extra host action is a breaking setup requirement for external webhook
users. It is why this release uses a major version. Existing webhook endpoint
rows need no data migration. For an existing external-delivery deployment,
disable delivery before upgrading, deploy the host Node action with this
release, store its handle, then re-enable delivery. Capture and internal
callbacks can continue while external delivery is disabled.

`getDailySummaries` now accepts an optional `maxRows` (1–1000). Existing calls
without it keep their previous result shape. Garmin FIT parsing now uses an
`ArrayBuffer`, which runs in the component runtime.

This package is a Convex component. Its tables are owned by the component, not by
the host app. That has one important consequence:

- Convex enforces schema compatibility with existing stored data.
- The component author is responsible for shipping any migration path needed for
  component-owned tables.
- The host app is responsible for updating the package, deploying it, and
  running the documented upgrade steps.

## Semver policy

Use the package version to signal upgrade risk:

- `patch`: bug fixes, docs, internal refactors, or behavior changes that do not
  require host app changes and do not require rewriting stored component data.
- `minor`: backwards-compatible additions such as new tables, new indexes, new
  optional fields, widened unions, or new public functions.
- `major`: any change that can break existing app code or existing stored data.
  Examples: removing or renaming fields, making an optional field required,
  narrowing a field type, splitting/merging tables, removing public functions,
  or changing data invariants in a way that requires rewriting old rows.

In practice, yes: changes like new optional fields or new tables should usually
be `minor`, not `major`.

## Version 0.13.0: source-aware reads

This backwards-compatible minor release adds public data-source listing and
source-aware event/time-series methods. Existing storage already contains the
required provider, writer, and device provenance, so there is no schema change,
stored-row rewrite, environment change, or host-run migration.

Existing `getEvents`, `getEvent`, and `getTimeSeries` callers remain unchanged.
Consumers can opt into:

- `getDataSources` and `getProviderDataSources`;
- `getEventsWithSources`; and
- `getTimeSeriesWithSources`.

Source-aware result rows carry `dataSourceId`; a normalized `dataSources`
sidecar contains the represented provider/source/device documents once. Build a
map by `_id` before applying consumer-owned attribution, provider precedence, or
cross-provider duplicate suppression.

After updating the package, deploy the component functions. No migration
command is required. Rollback is code-only: return callers to the legacy read
methods. No data written by this release prevents downgrading.

This is minor rather than patch because it adds public methods and types. It is
not major because the existing public methods and persisted schema are
unchanged.

## Version 0.10.0: workout enrichment and Garmin FIT files

This is a backwards-compatible minor release. It adds `workoutSegments`,
`workoutZones`, and `garminActivityFileJobs`, plus a `by_source_time` index on
`dataPoints`. Existing events and time-series rows remain valid; consumers do
not run a data migration.

After updating the package, deploy the Convex backend so the additive component
schema and functions are installed. Existing workout reads continue unchanged,
and older workouts return empty enrichment arrays.

Garmin Activity File processing is opt-in:

```ts
registerRoutes(http, components.wearables, {
  garmin: {
    activityFiles: { enabled: true },
  },
});
```

Before enabling it, activate Activity Files for the Garmin application and
confirm the callback hostname. If Garmin uses a host outside the built-in
`apis.garmin.com` and `connectapi.garmin.com` allowlist, add that exact hostname
through `allowedHosts`. Do not use wildcards. Raw FIT bytes are not retained.

No historical enrichment is automatic. Existing workouts remain summary-only
until Garmin delivers a new Activity File notification or the consumer
explicitly requests a supported Garmin backfill. Time-series rows derived from
`activityDetails` and FIT follow the consumer's existing storage policy.

## Version 0.11.0: durable live-provider webhooks

This is a backwards-compatible minor release. It adds opt-in inbound webhooks
for WHOOP v2, Polar, and Suunto. Existing pull syncs, routes, provider
credentials, and stored health rows continue to work unchanged.

Schema additions are additive:

- `providerWebhookReceipts`, with idempotency, status, expiry, and connection
  lifecycle indexes;
- `providerWebhookRegistrations`, containing application-level callback state;
- `connections.by_provider_username` for bounded Suunto resolution; and
- a second installed Workflow/Workpool component dedicated to callback work.

No stored-row rewrite or host-run migration is required. After updating the
package, deploy Convex so the new component schema, functions, and child
Workflow are installed. Consumers that do not configure `providerWebhooks` in
`registerRoutes` need no environment, dashboard, or routing changes.

Recommended staged enablement:

1. Keep periodic pull reconciliation active.
2. Mount one provider route with `registerRoutes`.
3. Configure safe local registration state. Suunto requires its notification
   secret; WHOOP reuses its OAuth client secret.
4. Configure the provider dashboard, or call `createPolarWebhook` for Polar.
5. Deliver a signed test/real event and inspect receipt status.
6. Monitor failed receipts before enabling another provider.

WHOOP supports only v2 webhook events. Polar's initial live event coverage is
`EXERCISE`; do not request unsupported Polar event types. Suunto supports
targeted workout fetches and bounded inline activity, sleep, and recovery
samples. Provider callbacks are at-least-once signals and do not replace pull
reconciliation.

Registration, receipt retry/cancel, and status functions do not implement host
authorization. Expose them only through operator/tenant-authorized wrappers.
Secrets and raw payloads are never returned by the public status API.

Rollback:

1. Disable/delete the remote provider callback first.
2. Keep pull sync running.
3. Allow accepted receipts to finish or cancel them explicitly.
4. Unmount the route.
5. Leave the additive tables in place until bounded receipt cleanup completes.

The planned SemVer classification is minor (`0.11.0` after `0.10.0`). A patch
would be incorrect because this release adds public routes, actions, types,
tables, and provider capabilities. A major release is unnecessary because all
new routes are opt-in and existing behavior is preserved.

## Version 0.12.0: durable outgoing events and self-service webhooks

This planned minor release adds an optional transactional outbox, typed host
callback, and signed tenant/user HTTPS subscriptions. Existing consumers are
unchanged because event capture and external delivery default to disabled.

The schema additions are additive: configuration and user/tenant mapping,
endpoint, outbox event, delivery, attempt, and durable recovery-operation
tables, plus a dedicated outgoing Workflow/Workpool child. No existing row
rewrite is required.

After updating, deploy Convex before enabling capture. A generic rollout is:

1. Persist each participating user's authorized tenant mapping with
   `setWebhookUserTenant`.
2. Optionally create a host action or mutation handle for the typed event
   callback and store it with `configureOutgoingWebhooks`, setting the matching
   `internalCallbackKind`.
3. Enable capture while leaving external delivery disabled.
4. Generate a 32-byte master key and configure its base64 value as
   `CONVEX_WEARABLES_WEBHOOK_ENCRYPTION_KEY`.
5. Enable external delivery, add authenticated host wrappers, create one
   endpoint, return its secret once, and complete signed verification.
6. Monitor delivery/attempt state before exposing self-service management.

Endpoint creation exports health data and remains authorization-agnostic at the
component boundary. Hosts must enforce tenant/user scope, consent, entitlement,
and privacy policy requirements. The component enforces persisted scope,
reference-by-default payloads, secret encryption, HTTPS, public DNS/IP
destinations, pinned resolution, request limits, retries, and deletion.

Rollback: disable external delivery first, pause endpoints, allow or cancel
queued deliveries, then disable capture/internal callbacks. Keep the additive
tables deployed until retained payloads and attempts expire. This is `0.12.0`,
not a patch, because it adds public APIs, schema, callbacks, and delivery
behavior; it is not major because all behavior is opt-in and `onDataSynced`
remains supported.

## Synthetic provider

The proposed release after `0.4.0` is `0.5.0`. It adds `"synthetic"` to
`ProviderName`, a `components.wearables.synthetic` namespace, and matching
`WearablesClient` helpers. Existing stored rows remain valid and no migration is
required.

Synthetic generation is disabled in `WearablesClient` until userland configures
`providers.synthetic: { enabled: true }`. Do not enable it in production host
configuration. Generated data is stored under its own provider, so it coexists
with real Garmin, Whoop, and other integrations without ownership markers or
takeover behavior.

Generation accepts an optional `asOf` timestamp, rejects ranges ending after
that local day, and does not write later events or time-series points. Hosts can
use the `sedentary` profile to exercise partial-score UI states.

Version `0.6.0` adds the optional `showcase` profile. It creates seeded
calendar weeks with four perfect target days, two days scoring from 80 through
90, and one day below 70. Existing profiles and stored data are unchanged.

## Version 0.7.0: pull lookback and provider correctness

Version `0.7.0` adds optional trailing lookback for pull syncs,
structured provider API failures, stricter connection lifecycle handling, and
Garmin payload compatibility fixes.

Migration assessment:

- No component schema changes are required.
- No stored component documents need rewriting.
- Existing hosts can update and deploy without running a migration.
- Pull lookback is disabled by default. Hosts opt in with
  `pullSyncLookbackHours` on `WearablesClient` or `lookbackHours` per sync call.
- Definitive 400/401 refresh-token rejection now marks the existing connection
  `revoked`; transient 429/5xx/network failures do not revoke it.
- Expired connections without a refresh token are marked `expired`.
- Garmin blood pressure now accepts `measurementTimeInSeconds`; respiration
  samples now prefer `timeOffsetEpochToBreaths` while retaining legacy aliases.

Strava hosts have one required security configuration change if they mount the
exported `stravaWebhookVerify` handler: configure
`STRAVA_WEBHOOK_VERIFY_TOKEN` in the Convex deployment. The route now fails
closed when the variable is absent.

Recommended release classification: minor while the package is pre-1.0 because
it adds public sync configuration. There is no data migration.

## Version 0.8.0: durable provider and user deletion

Version `0.8.0` replaces the large-account deletion path with explicit,
Workflow-backed lifecycle APIs. It also supports optional provider-side
deregistration for Garmin, Strava, Polar, and WHOOP.

Migration assessment:

- The component schema adds `dataDeletionOperations` and indexes for operation
  lookup, OAuth state cleanup, and provider attribution of legacy summaries.
- Existing documents need no rewrite.
- Hosts must deploy the component schema before calling the new APIs.
- `disconnect` remains local and non-destructive.
- Provider deregistration is opt-in and disabled by default on deletion calls.
- `deleteAllUserData` remains available but is deprecated because its
  synchronous execution can exceed Convex limits for large accounts.

Recommended existing-host upgrade:

1. Update the package and deploy the additive schema.
2. Replace `deleteAllUserData` with `startUserDataDeletion`.
3. Store or return the operation ID and observe it with
   `getDataDeletionOperation`.
4. Treat `completed` and `completed_with_warnings` as successful local
   deletion outcomes according to the host product's policy.
5. Retry `failed` operations or explicitly cancel them. Failed operations keep
   their ingestion fence to prevent partially deleted data from returning.
6. Remove terminal operation and Workflow history with
   `cleanupDataDeletionOperation` after the result is no longer needed.

Provider-scoped deletion preserves other provider data. Whole-user deletion
also removes Synthetic data, user retention-policy assignments, and earlier
deletion-operation records. Deployment-wide provider credentials and global
storage-policy configuration are preserved.

Recommended release classification: minor. All APIs and schema changes are
additive, and existing connection/disconnect behavior remains compatible.

## Version 0.9.0: resilient SDK ingestion

Version `0.9.0` adds an opt-in v2 ingestion action and HTTP route for normalized
Apple Health, Health Connect, and Samsung Health payloads. V2 validates rows
independently, stores valid rows in partial mode, and returns bounded rejection
details without echoing health values.

Migration assessment:

- No component schema changes or stored-row rewrites are required.
- The existing `ingestNormalizedPayload` action and `/sdk/sync` route retain
  their strict, all-or-nothing behavior.
- When SDK routes are enabled, the v2 route defaults to `/sdk/sync/v2`. Set
  `syncV2Path: false` to disable it or provide a custom path.
- Existing clients can upgrade without changing requests. Adopt v2 per SDK
  client when it can handle `accepted`, `partially_accepted`, and `rejected`
  reports.
- V2 requires a stable `requestId`; retries are safe because accepted events,
  points, and summaries use the component's existing idempotent upsert keys.
- `partial` is the default. Use `strict` when no rows should persist if any row
  is invalid.

Recommended rollout:

1. Update the package and deploy component code; no migration command is needed.
2. Keep v1 clients unchanged.
3. Update one client to post the v2 envelope and interpret rejection codes.
4. Monitor recurring producer validation errors.
5. Expand v2 adoption independently across clients.

## Provider-aware daily summaries

The provider-aware daily summaries release adds provider provenance to
`dailySummaries` so native Apple Health, Google Health Connect, Garmin, and
other provider summaries can coexist for the same user, date, and category.

This is a migration-safe minor release:

- Existing `dailySummaries` rows remain readable because the stored `provider`
  field is optional at the schema layer.
- New summary writes require `provider` and are keyed by user, provider,
  category, and date.
- Provider-filtered reads only return rows that already have that provider. They
  do not infer a provider for legacy rows.
- No host-run data migration is required for deployment.

Host apps that display canonical daily totals should pass `provider` to
`getDailySummaries` or merge rows using their own source precedence rules.
Unfiltered reads are useful for inspection and custom reconciliation, but they
are provider-mixed storage reads.

## What Convex does, and does not do

Convex will validate a pushed schema against the data already stored in the
deployment. If old data no longer matches the new schema, the deploy fails.

Convex does not automatically:

- rename fields
- move rows between tables
- rewrite documents to a new shape
- infer how users should upgrade stored component data

## Policy for storage-breaking releases

If a release requires rewriting existing component data, do not publish a
version that assumes the migration has already happened.

Instead, ship a compatibility-first upgrade path:

1. Release a version that can deploy against the previous stored data.
2. In that version, make the schema and code tolerant of both old and new data
   shapes.
3. Expose a migration surface so the host app can trigger the rewrite safely.
4. Run the migration to completion.
5. Only then remove legacy fields or old code paths in a later release.

For example, a field rename is not a direct rename. Treat it as:

1. Add the new field while still accepting the old field.
2. Backfill existing documents.
3. Switch reads and writes to the new field.
4. Remove the old field only in a later cleanup release.

## Recommended migration surface

Because host apps cannot directly rewrite this component's internal tables, this
package should expose upgrade helpers when needed.

Preferred default: use `@convex-dev/migrations` inside the component for any
online migration that touches existing rows. It is a good fit because it is:

- resumable
- idempotent-friendly
- observable
- runnable from the dashboard or CLI

The migration code itself should be implemented by this component. Host apps
should not be expected to hand-write migrations for component-owned tables.

In the normal case, the migration is triggered by the host app's operator after
deploying the compatibility release. In other words:

- `convex-wearables` owns the migration logic
- the host app chooses when to start it and monitors it to completion

When a release needs data migration, expose at least:

- a way to start the migration
- a way to query migration status
- a stable, documented migration name or function to run

Useful optional helpers:

- storage version query
- cancel or retry controls
- post-migration verification query

## Expected user upgrade flow

For releases that require migration, the documented flow should be:

1. Upgrade the npm package.
2. Deploy the compatibility release.
3. Run the component-provided migration entrypoint.
4. Wait until the migration reports completion.
5. Verify the app.
6. If needed, upgrade again to a later cleanup release that removes legacy
   compatibility.

For large tables or long data histories, migrations may create noticeable
background load. They are expected to be online migrations, not downtime
windows, but they can still increase usage and compete with normal traffic.
Document when users should prefer running them during off-peak periods.

## Release checklist for major storage changes

Before shipping a major change that affects stored data:

- keep the new release deployable against data from the previous supported
  version
- document exactly what changed in storage
- document whether user action is required
- expose the migration entrypoint and status query
- make migration functions safe to rerun
- explain the rollback or fallback plan

If an in-place migration would be too risky, prefer a new component instance and
a documented re-sync or cutover path instead of a silent breaking upgrade.
