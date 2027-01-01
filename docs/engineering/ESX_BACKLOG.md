# ESX operational backlog

The single record of **progress and next action** for the Engineering Vertical
Slices. Objectives come from the [master plan](../superpowers/plans/2026-10-28-bsk-agent-master-plan.md)
and gates from the [acceptance matrix](../architecture/es0/engineering-slices.md).
If this file disagrees with either of them, they win.

**Last reconciled:** 2027-01-01, against `main` at `39b5dff`, by Claude Code.

## How to use this file

1. Read it at the start of each increment. Check `main`, open PRs and CI first.
2. Take the first `READY` item on the critical path whose files nobody else is editing.
3. Update only that item, in the same PR as its change. Never replace the whole file
   from an old copy. IDs are permanent, and Git keeps the history.

| State | Meaning |
|---|---|
| `PLANNED` | Waits for a dependency or a smaller definition |
| `READY` | Dependencies are met and current permissions cover it |
| `IN_PROGRESS` | Being changed on the named branch |
| `BLOCKED` | Needs the named decision or authorization |
| `IMPLEMENTED` | Code and tests exist. Merged only if a `main` SHA is given |
| `VERIFIED` | Passed the evidence type stated, at the stated SHA, and nothing more |
| `ACCEPTED` | The owner accepted every gate in the matrix. A merge is not acceptance |
| `DEFERRED` | Outside the current path |

Evidence is `NOT_RUN`, `OFFLINE`, `MOCK`, `RUNTIME_PASS`, `RUNTIME_FAIL` or `PARTIAL`.
Skipped checks and results from another SHA are not a pass.

## Slices

| ID | State | Evidence | Review | What is missing |
|---|---|---|---|---|
| ES0 | IMPLEMENTED (`ea33b92`) | OFFLINE | PR #7 merged; ADRs 0006–0010 still say "Proposed" | Owner acceptance of the ADRs |
| ES1 | VERIFIED offline (`c9ba057`) | OFFLINE, Linux and Windows CI | PR #8 merged | Recorded owner acceptance |
| ES2 | VERIFIED at runtime (`39b5dff`) | RUNTIME_PASS, run 53107188945 | **Pending** | ES2-ACCEPT |
| ES3 | IN_PROGRESS | MOCK only, no proxy has ever served a request | Per PR | ES3-B2-B1 to ES3-C2 |
| PR3 | PLANNED | NOT_RUN | — | Depends on ES3 |
| ES4 | PLANNED | NOT_RUN | — | Depends on ES3 and PR3 |
| ES5 | PLANNED | NOT_RUN | — | Depends on ES4 and PR3 |
| ES6 | PLANNED | NOT_RUN | — | Depends on ES5. Fixture preparation may start earlier |
| ES7, ES8 | DEFERRED | NOT_RUN | — | Not required for the EGPB |

Business verticals stay blocked until the reviewed ES0–ES6 gate.

## ES2 closure

### ES2-ACCEPT: owner review of the runtime evidence

- **State:** BLOCKED on owner acceptance. The run was authorized, which is not acceptance.
- **Evidence:** five owner-authorized runs of the disposable harness.

| Run | Commit | Result |
|---|---|---|
| 40836112237 | `3a314eb` | Failed: `DAEMON_NEGATIVE` in cleanup, 10 of 11 checks passed |
| 41546329044 | `4b43014` | All implemented checks passed, two gaps still open (`incomplete`) |
| 41553676072 | `7981fd2` | Failed: label-drift fixture, corrected in PR #16 |
| [41555539789](../development/evidence/es2-runtime-41555539789.json) | `738ca3f` | `demonstrated`, but its detailed artifact expired unsaved |
| [53107188945](https://github.com/devzaratech/business-starter-kit/actions/runs/53107188945) | `39b5dff` | **`demonstrated`**: all 13 checks passed, no gaps left |

- **Saved evidence:** [per-check results](../development/evidence/es2-runtime-53107188945.json) with
  versions, limits, load counters, denials, checksums and cleanup.
- **Not covered by this run:** storage budgets are advisory, secrets are synthetic, and one platform
  was tested (Engine 28.5.2, Compose 2.40.3, cgroup v2, amd64). Host root stays trusted.
- **Next action:** the owner reviews the saved evidence and accepts ES2, or names what is missing.
  Any change to `scripts/compose/` makes this evidence stale and requires a new authorized run.
- **Risk:** the harness uses a privileged Docker-in-Docker on an ephemeral GitHub-hosted runner.
  Do not move it to a persistent or private runner. If hosted runners are ruled out, an
  equivalent disposable target needs its own approval.

Housekeeping for the owner: issue #13 describes the `DAEMON_NEGATIVE` failure that
PR #11 fixed and the later runs no longer show. It can be closed after review.

## ES3 breakdown

| ID | Scope | Depends on | State | Evidence |
|---|---|---|---|---|
| ES3-A | Route registry, claims and candidates | ES1 | IMPLEMENTED (`0b153d0`) | OFFLINE |
| ES3-B1 | Deterministic Caddy renderer and upstream resolution | ES3-A | IMPLEMENTED (`91ec3ed`) | OFFLINE |
| ES3-B2-A | Preflight over injected observations and validator | ES3-B1 | IMPLEMENTED (`39b5dff`) | MOCK |
| ES3-B2-B1 | Read-only Docker observer behind `readRuntime` | ES3-B2-A | IMPLEMENTED on branch, not merged | MOCK |
| ES3-B2-B2 | Runner for the pinned Caddy v2.10.2 validator | ES3-B2-A | READY | NOT_RUN |
| ES3-B2-B3 | Gateway ownership and ingress-only attachment policy | ES3-B2-B1 merged | PLANNED | NOT_RUN |
| ES3-B2-B4 | Gateway lease, generation CAS and desired/applied/observed store | ES3-A | READY | NOT_RUN |
| ES3-B2-B5 | Protected activation: fresh preflight under the lease, probes, last-known-good restore | B1 to B4 | PLANNED | NOT_RUN |
| ES3-B2-B6 | Crash reconciliation between activation and persistence | B5 | PLANNED | NOT_RUN |
| ES3-C1 | Disposable runtime acceptance, HTTP only | B5, B6, owner authorization | PLANNED | NOT_RUN |
| ES3-C2 | Certificate lifecycle with local fixtures (ADR 0008) | ES3-C1 | PLANNED | NOT_RUN |

### ES3-B2-B1: read-only Docker observer

- **Branch / base:** `claude/project-thread-8sa2w4` from `39b5dff`.
- **Scope:** [observer contract](../development/es3-b2-b1-compose-observer.md), `scripts/edge/worker/`.
- **Done:** the real collection runs through the unchanged ES2 `DockerReader` and passes the
  unchanged ES3-B2-A preflight against synthetic Docker documents, with negative cases.
- **Not proven:** it has never read a real Docker engine. ES3-C1 owns that evidence.
- **Next action:** owner review and merge.

### ES3-B2-B2: pinned validator runner

- **Accept when:** the runner verifies the binary's SHA-256 against an operator pin before each
  use, runs only `validate` with the exact JSON on stdin, and bounds time and output. Its
  environment holds no host credentials. Substitution, wrong version, timeout and oversized
  output all fail closed. Result codes distinguish an invalid config from an unavailable tool.
- **Permission:** tests can use a synthetic executable. Downloading the real Caddy binary needs
  owner authorization, and until then the evidence stays MOCK.

### ES3-B2-B3: gateway attachment policy

- **Problem:** ES2 `inspectLimits` rejects any extra peer on a deployment network, so an attached
  gateway fails the next preflight, and ES2 lifecycle planning too.
- **Accept when:** exactly one verified gateway container, owned by the installation, may appear on
  ingress networks. It is never allowed on data networks, and any other foreign peer is still rejected.
- **Caution:** prefer a policy in the edge layer. A change in `scripts/compose/` makes the ES2
  runtime evidence stale. Record the decision in an ADR.

### ES3-B2-B4: lease and state store

- **Accept when:** two concurrent writers cannot both activate, a stale generation is rejected, a
  crashed holder cannot be mistaken for a live one, and applied and observed are stored apart
  from desired. Reuse the `RouteRegistry` persistence pattern.

### ES3-C1: runtime acceptance

- **Accept when:** the ES3 row of the matrix passes on a disposable host: three projects, six
  `.test` hostnames, denials, header spoofing, bad reload with rollback, and unaffected routes.
- **Evidence rule:** commit the redacted results in the same week. The ES2 artifact was lost to its
  seven-day retention.

## Open work outside the critical path

| Item | State | Note |
|---|---|---|
| PR #12, read-only control plane shell | DEFERRED (open draft) | Based on `3a314eb`. Decide with PR3, which defines the API it would read |
| `feat/workspace-item-golden-path-vertical` | DEFERRED | Unmerged branch, 6 commits ahead and 22 behind `main`. Business-vertical work waits for the EGPB |
| Dependency advisories and legacy deploy risks R01–R12 | PLANNED | See the [status register](../architecture/es0/implementation-status.md). R01 and R02 must close before ES4 |

## Resume here

1. If ES3-B2-B1 is merged, set it to its `main` SHA and start ES3-B2-B3.
2. Otherwise take ES3-B2-B2 or ES3-B2-B4. Neither depends on that merge.
3. ES2-ACCEPT needs the owner. It does not block offline ES3 work, but it must close before ES3-C1.
