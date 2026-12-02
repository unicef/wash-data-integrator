# Changelog

Releases follow [semantic versioning](https://semver.org). Each entry is also
the release's notes on the repository's Releases page, and says when a release
changes the database (applied by `deploy/update.sh`) or the runtime images
(rebuilt with `IMAGES=1`).

## Unreleased

**AI data protection**

- Every OpenRouter request now asks for zero data retention, refuses hosts
  that may store or train on data, requires hosts to honour every parameter,
  and can be limited to named hosts. Admins set this under Settings, AI
  features, Data protection on OpenRouter; zero retention is on by default.
- The Anthropic prompt-cache directive is configurable (off, 5 minutes,
  1 hour) and is not sent under zero retention unless an admin allows it.
- The OpenRouter default model is now `anthropic/claude-sonnet-5.5`, which
  Amazon Bedrock and Google Vertex serve with zero retention. Saving an
  OpenRouter model checks it against OpenRouter's public model list first.
- Each model call is logged in the new `app.ai_calls` table (no prompt
  text), with a Recent AI calls list for admins. Database change: migration
  `0007_ai_calls.sql`.
- The AI notice and the AI and Data Privacy page say what is sent, what
  zero retention means, and what OpenRouter still keeps.

**Source builder**

- A no-code source builder for editors and admins: add a source from a
  spreadsheet or CSV link, an HDX dataset, an ArcGIS map layer, a web service,
  an uploaded file, or data sent by a device or system, by choosing columns,
  cleaning up, matching place names to a places table and checking a preview.
  See `docs/Source Builder.md`.
- Sources made this way keep a recipe in their definition. Their page offers
  Edit in builder, Fix matches for place names a run could not match, Propose
  for library, and an explicit connector update.
- Library: built entries are proposed by editors and approved or rejected by
  admins, show as Built here or Shipped, and can be exported and imported as
  `.wash-di.json` files. An imported entry waits for approval.
- API: the `/api/builder` draft routes, `/api/library/built` routes and
  `apply-connector-update`; the integration view reports `connectorUpdate` and
  each run's unmatched places.
- Database: migration 0004 adds builder drafts and their draft secrets,
  migration 0005 the built-library table, and migration 0006 the library
  version an installed built copy came from (all applied by
  `deploy/update.sh`). No image rebuild needed.

**Single sign-on from the EWS**

- Optional sign-in through the UNICEF WASH Early Warning System:
  `GET /auth/ews-sso` accepts a short-lived, single-use HS256 handover token
  and signs the browser in as one shared account. With
  `EWS_DI_SSO_LOGIN_URL` set, signed-out browsers go to the EWS instead of the
  login form; local login stays at `/?local=1`, and signing out lands on a
  "Signed out" page. Off unless `EWS_DI_SSO_SECRET` is set. See "Single
  sign-on from the EWS" in `docs/Deployment.md`. No database change.

## 1.0.0 (2026-10-30)

First public release of the mWater Data Integrator, the reference
implementation of the open-source Data Integrator architecture developed for
the UNICEF WASH Innovation Hub.

**Platform**

- Integrations: a definition plus one sandboxed code file per data source, run
  by cron, webhook, upload or hand; installed from the bundled library,
  imported from another deployment, or designed with the AI designer.
- Integration settings: options a definition declares (history depth, product
  variant, release pin) that operators change on the integration page as
  versioned edits; Rebuild from Source re-runs an integration from nothing.
- Library: WorldPop, GHS population and built surface, Copernicus DEM,
  HydroSHEDS, GloFAS river discharge, SPI-3 and drought indices, fAPAR, flood
  extent, administrative regions and an in-situ sensor webhook.
- Harmonized storage: typed tables in PostgreSQL/PostGIS and immutable Cloud
  Optimized GeoTIFF snapshots registered for SQL; validation flags, freshness
  monitoring, per-run lineage and per-snapshot source metadata.
- Access: REST API with an OpenAPI description, STAC catalog, map tiles,
  agent-designed dashboards (optionally public, with version history and
  restore) and Explore.
- AI: optional and swappable (OpenRouter, Anthropic, or any OpenAI-compatible
  endpoint including a self-hosted model), with a per-user data notice and
  daily token caps.

**Security**

- Local accounts with admin, editor and viewer roles, scrypt hashing and
  sign-in lockout; personal access tokens with optional expiry.
- Optional account policy: password expiry and disabling of inactive accounts,
  both off by default.
- Security event log: JSON lines on the service log for sign-in outcomes,
  every API write with its actor and outcome, accounts disabled for
  inactivity, and run outcomes.
- Sandbox: rootless podman with gVisor, read-only root filesystem, no
  capabilities, resource limits, and public-internet-only egress.
- Integration credentials and the AI key encrypted at rest with AES-256-GCM.

**Operations**

- `deploy/` scripts for install, configuration, updates, hardening and health
  reports on Ubuntu 24.04; backup and restore procedure in
  [docs/Deployment.md](docs/Deployment.md).
- Interface in English, French, Portuguese, Spanish, Malagasy and Kiswahili.
- Integration runner and runtime images 0.3.0.

**Database and images**

The schema is `0001_app_schema.sql`, `0002_account_policy.sql` and
`0003_dashboard_version_authors.sql`, applied by `deploy/setup.sh` on install.
The runtime images are built by `setup.sh` from `runtimes/` at runner version
0.3.0.
