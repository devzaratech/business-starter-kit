# Changelog

## Unreleased - Component maintenance

- **Breaking default:** Redis and n8n are now opt-in Compose profiles. Before the next deployment, environments that use them must set `COMPOSE_PROFILES` in their env file. See `docs/deployment/vps-docker-compose.md`.
- Documented the licenses of Redis, n8n and MongoDB, which are not open source in every version.
- Moved application images and the main CI from Node.js 20, which is end of life, to Node.js 24 LTS. The minimum is now 22.12.
- Updated the Spring API from Spring Boot 3.3.0 to 4.2.1 and the web build from Vite 5 to Vite 8.
- Updated transitive npm packages to resolve the advisories reported by `npm audit`.

## 0.4.0 - Golden Path foundation guardrails

- Adopted Apache-2.0 for the BSK core.
- Added the canonical `bsk.module.json` contract and BSK platform identity metadata.
- Added manifest parsing, recursive discovery and duplicate module detection.
- Added executable dependency-direction rules, including the public-core-to-private dependency prohibition.
- Added governed Preview manifests for `core-domain`, `tenancy`, `auth-rbac` and `audit`.
- Catalogued existing Spring, Node, FastAPI, PHP, worker and React reference runtimes conservatively as Preview.
- Added `npm run architecture:test`, `npm run architecture:check` and `make architecture-check`.
- Added GitHub Actions and Jenkins architecture guardrails using the same vendor-neutral commands.
- Added regression coverage so architecture test fixtures are excluded from production repository scans.
- Documented the Golden Path dependency direction and open-core licensing invariant.
- Deliberately kept the existing physical `apps/` and `packages/` layout unchanged; this checkpoint adds governance rather than a repository migration.

## 0.3.1 - Supabase environment profile checkpoint

- Added Supabase CLI source profiles for Local, Dev, QA, UAT, Staging and Prod.
- Made `supabase/config.toml` an active generated profile selected through Makefile/scripts.
- Added Supabase Studio enable/disable commands, including explicit production confirmation.
- Aligned Supabase CLI ports with the environment convention.
- Documented production Studio safety rules and environment switching workflow.

## 0.2.1 - Stabilization checkpoint

- Refreshed the root npm lockfile so `npm ci` works in clean environments.
- Made deployment scripts require real runtime env files instead of `.example` templates by default.
- Added n8n runtime variables to every environment template.
- Added environment bootstrap Makefile targets and a guarded production deploy target.
- Renamed the potentially sensitive example to a generic operations dashboard.
- Strengthened sanitization and environment validation checks.


All notable changes to this starter kit are documented here. This project follows
a pragmatic, incremental approach: small, coherent, well-described changes.

## [Unreleased] — Architecture review and improvement pass

### Fixed
- Repaired a dangling code fence at the end of the README documentation index.
- Pinned web application dependencies (React, Vite, TypeScript) to concrete
  versions instead of `latest`, restoring reproducible installs.

### Added
- Multi-stage Dockerfiles for all four application services (Spring Boot API,
  Node service, web app, worker) with non-root users where applicable.
- Application services and a Caddy reverse proxy in the VPS Compose stack under
  an opt-in `apps` profile (the lean infrastructure default is preserved).
- Healthchecks for PostgreSQL, Redis and the application services, with
  dependency-condition startup ordering.
- A long-running worker service with a heartbeat file (health-checkable).
- A declarative `Jenkinsfile` with environment selection, optional SonarQube,
  optional image build, optional deploy and a mandatory production approval gate.
- SonarQube support: `sonar-project.properties`, a graceful local scan script,
  and a self-activating optional job in GitHub Actions CI.
- Optional standalone Compose overlays for PostgREST and MongoDB.
- An environment-file validator (`scripts/quality/validate-env.sh`).
- New DX Make targets: `up-full`, `build-images`, `validate-env`, `quality`,
  `sonar`.
- Documentation: local development, secrets management, RBAC, audit logging,
  storage and database provider strategies, Supabase/PostgREST and MongoDB
  optional profiles, n8n and CMS/ERP integration strategies, troubleshooting,
  release strategy, enterprise growth path, and ADRs 0002 and 0003.

### Changed
- Reworked the README documentation index into categorized sections.
- Updated the VPS deployment doc and environment strategy doc to cover the
  `apps` profile, reverse proxy routing, healthchecks and env-file validation.
- Regenerated the repository structure snapshot and repository map.

### Notes / Not Validated Locally
- `mvn test`, `docker compose config` and full `npm install` could not be run in
  the authoring sandbox (no Maven/Docker; restricted npm registry). Node worker
  and web unit tests pass locally; all YAML and shell scripts were syntax- and
  parse-validated. The `Jenkinsfile` (Groovy) was written carefully but not
  executed against a live Jenkins.
- The committed `package-lock.json` should be refreshed with `npm install` in a
  normal environment after the web dependency pinning change.
