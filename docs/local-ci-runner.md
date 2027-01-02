# Local CI runner

`pnpm ci:local:quick` and `pnpm ci:local:full` read
`scripts/local-ci-registry.json`. Full maps the existing 16 logical groups and
52 obligations onto 68 scheduled tasks. The duplicate
`workspace_migration_supervisor` failpoint
invocation is one task whose receipt result names both obligations. Supporting
shard commands can declare an empty obligation list; the `rust.tests` terminal
task carries the original shared-Rust test obligation exactly once.
The renderer unit suite runs as complementary Vitest `1/3`, `2/3`, and `3/3`
shards; the final task carries the existing `frontend.unit` obligation, and all
three results are bound into the receipt.
Hosted `ci.yml` runs the same `1/3`-`3/3` partition as the `frontend-unit` matrix
and the static checks once as `frontend-static`; the `frontend` job keeps its
Gate B2 name and only aggregates those two (a matrix job cannot keep the name).

Each registry command has a stable `id`. `after` lists direct task
dependencies, `lane` prevents two tasks with the same exclusive lane from
overlapping, `slots` reserves part of the global twelve-slot limit, and
`timeoutMs` optionally shortens the task timeout. The runner validates IDs,
dependencies, slot bounds, and cycles before starting a command.

Use `--max-parallel-tasks N` (1 through 12, default 12) to additionally limit
the number of tasks admitted at once on a constrained host. For example,
`pnpm ci:local:full -- --base "$candidate_base" --head "$candidate_head" --max-parallel-tasks 1`
runs tasks serially while preserving the twelve-slot budget, every task's
command, internal worker count, timeout, and acceptance criteria. Twelve-slot
tasks still run normally. The selected limit is bound into the existing receipt
plan; pass the same option to `pnpm ci:local:verify -- full` with the same base
and head. Quick supports the same option. This limits task overlap, not the
resource consumption inside an individual task.

PR-bound Quick evidence is collected only after focused validation and the
requested candidate commit. Confirm the candidate worktree is clean, resolve
`candidate_base` and `candidate_head` once, and pass those same expanded values
to Quick and its immediate verify. A later candidate change invalidates the old
receipt. Commit-only or CI-excluded work keeps its candidate commit without
starting Quick or claiming merge readiness. Investigation, review, or a change
without a requested commit/PR does not create a commit or start PR-bound CI
solely for Quick; an explicitly requested dirty working-tree run remains
diagnostic evidence and cannot establish merge readiness.

An ordinary PR merges on its rebased clean candidate's complete Quick plus the
same-head `ci.yml` checks, so canonical Full is not an ordinary-PR merge
condition. Full runs on `master` after such a merge, and it remains the merge
evidence for a release PR and the release tag. The rule and its procedure live in
[GDX-TRACE-001](../policies/quality/iron-laws.md#GDX-TRACE-001) and the
`ship-branch` skill.

Two narrow exceptions let an ordinary PR merge without waiting for the `ci.yml`
of its candidate head: a head that only merges `origin/master` into a head whose
`ci.yml` already succeeded (no hand-resolved conflict, disjoint changed files),
and a docs-only PR (it changes no operational-rule document and no document that
code or a test outside `docs/` names by path). Both still need the complete
Quick and a local Node 22 `pnpm -s verify:quality`, a docs-only PR dispatches no
master Full after its merge and has the `ci.yml` of its `master` push watched
instead, and neither applies to a release PR. GDX-TRACE-001 is the source of
truth for the conditions.

### Docs-markdown-only impact selection

Separately from the docs-only PR exception above (a merge-condition rule), the
impact selector narrows the Light suites when every changed path matches
`^docs/.+\.md$`, work records included: every cargo command and every command
that cannot read `docs/` is dropped, and only the Node tests that read documents
remain. A suite left with no command is `skipped`, not failed. This also applies
to the Light run of Gate B2 (`scripts/quality/certify-gate-b2.mjs`), which reads
only the exit code, so it does no harm there. The `ci.yml` of a pull request
measures the merge ref and the Quick measures the candidate head. The `ci.yml`
Quality job runs impact on the nightly schedule, on a manual dispatch and on the
release workflow's call on a tag push, not on a pull request or a `master` push.
What only impact runs (the eval-only feature tests, including the
`nir1-final-request-eval` combination with `native-current-human-capture`, and
many Node tests that no other job or registry entry names) is therefore checked
on `master` by the nightly run, usually a day or so after a merge (GitHub's schedule delays or
skips runs, so it can take longer), and master changes that landed
after the Quick are checked by impact there. The grimodex-db tests that the
Shared Rust integration shard runs with `native-current-human-capture` are
checked by the `master` push; the feature-only tests that its filters do not
name run in no job, impact included. The nightly, dispatch and tag runs
have no comparison base (the `before` of a new tag does not resolve), so they
select every suite and are not narrowed by the docs-markdown-only rule. Only the
nightly run checks that: its step fails unless every suite was selected and
passed; a dispatch and a tag call are judged by the selector's exit code alone
(a moved tag, whose `before` resolves, selects by diff). A nightly run that does
not succeed is a red `master`. The nightly run also runs the C-query worker on
macOS and Windows only (Linux ran in the `master` push): it is the catch-all for
the legs a `master` push skipped (see the change scope below). A nightly
macOS or Windows leg that was cancelled because no runner was obtained is red by
the same rule, and is cleared by a successful re-run of that job.

### Split hosted Full

Hosted canonical Full runs as independent parts, each on its own fresh
`ubuntu-24.04` VM, plus one aggregate job. `scripts/local-ci-full-parts.json`
assigns every Full task to exactly one part (`frontend`, `native`, `journeys`,
`rust`, `cquery`, `migration`, `runtime`); the `canonical` job's matrix lists the
same ids. `runtime` holds only the runtime performance budget so it measures on
its own VM, as the ordinary performance job does.
A part may re-run an explicitly listed **support** task owned elsewhere when it
consumes that task's build output (for example `native.build` and
`electron.build` before the journeys). Support executions log under
`.artifacts/local-ci/runs/<run>/support/<part>/` and never count as the owned
result. A dependency on a task owned by another part and not supported locally is
ordering-only on that VM; the aggregate requires it to have passed in its own
part. The private gate, the C2-ZC fixture and every product journey share the
`journeys` part.

Each part runs `pnpm ci:local:full -- --part <id>` with the same immutable
tuple: the checkout lock, candidate binding and host admission are unchanged,
and the run id is one UUIDv4 derived from the workflow run and attempt, shared by
every part. The part writes `.artifacts/local-ci/parts/<id>.json` with its owned
task results and command records; only the `journeys` part also records the live
host/private gate (revalidated on its own VM), the private outcome identity, the
C2-ZC fixture and the product journey evidence. `full-aggregate` downloads every
part into `.artifacts/`, checks a clean checkout of the same candidate, then runs
`pnpm ci:local:full -- --aggregate` and the unchanged `pnpm ci:local:verify --
full` with the same tuple. The aggregate rejects a missing, failed or differently
bound part, any task reported by the wrong part, and journey or gate evidence
outside the `journeys` part. The single receipt keeps every task in plan order
and binds each part report by size and SHA-256. Artifact transfer does not keep
file mode/owner, so verify checks the transferred host decision and private
outcome by content identity instead of re-running the live revalidation. Journey
evidence needs the journeys VM's build outputs, so it is collected live there and
transferred inside the hash-bound part report rather than re-collected. The
receipt's execution duration is the parts' wall-clock span and the aggregate's
own work is its finalization. Parts, artifact names and the run id belong to one
workflow attempt: re-run all jobs, never only failed ones.

Empty `max_parallel_tasks` selects 1 for Full parts (matching the reviewed
allocation) and 12 for Quick.

### Split hosted Quick

Hosted canonical Quick runs as three part jobs (`quick-1` to `quick-3`), each on
its own fresh `ubuntu-24.04` VM, plus the `quick-aggregate` job. The registry's
Quick stage has three tasks, `impact.select.1` to `impact.select.3`; each runs
`pnpm eval:impact -- --part <n>/3 ...`, so a part is the subset of the selected
Light commands that `scripts/local-ci-impact-parts.mjs` assigns to it, run in
selection order and serially, with the unchanged commands and `--test-threads`.
Parts keep build trees together: part 1 is `src-tauri` cargo without extra
features, part 2 is `src-tauri` cargo with features, part 3 is the N-API crate;
non-cargo commands are dealt out in selection order (3, 1, 3, 2). Nothing runs
concurrently inside a part, because serial tests carry wall-clock assertions.
The selection rules in `impact-map.mjs` are untouched; only the assignment of
selected commands to parts is new.

Each part runs `pnpm ci:local:quick -- --part <n>` with the immutable tuple and
writes `.artifacts/local-ci/parts/quick-<n>.json` (its task receipt, the task's
logs and a summary of what the selector ran). `quick-aggregate` downloads every
part, runs `pnpm ci:local:quick -- --aggregate` and the unchanged
`pnpm ci:local:verify -- quick` with the same tuple. The aggregate recomputes the
unsplit selection from base/head in its own checkout and refuses the receipt
unless every part ran the same selection, exactly its assigned commands, all
passed, and the parts together ran each selected command once. The final receipt
has the same shape as a direct Quick plus `parts` (hash-pinned part reports);
`verify` re-checks those hashes and the coverage. Its execution duration is the
parts' wall-clock span. Parts, artifact names and the run id belong to one
workflow attempt: re-run all jobs (or dispatch again), never only failed ones.

A local `pnpm ci:local:quick` is unchanged in effect: the three tasks form a
chain (`after`), so one process runs the parts one after another, and
`pnpm ci:local:verify -- quick` needs no part reports. Only hosted Quick uses
`--part` and `--aggregate`. Quick sets `CARGO_PROFILE_DEV_DEBUG=0` /
`CARGO_PROFILE_TEST_DEBUG=0`, as the Quality job does. It does not use
`Swatinem/rust-cache`: canonical Quick is dispatched only on PR branches, whose
cache scope never restores a master cache, while each branch would save about
3 GB and evict master's caches.

### Manual GitHub connection (source preparation)

`.github/workflows/canonical-ci.yml` is a thin manual/reusable adapter to the
same package scripts and registry. Its default `contracts` selection installs
the frozen dependencies and runs the workflow/runner/supervisor source contracts;
it does **not** run Quick or Full, generate notices, or produce a canonical
receipt. The existing `ci.yml` default and release-reusable jobs remain separate.

Registered `ci.yml` reuses its existing `canonical_profile` input for two fixed
OS-only modes (no eleventh dispatch input). `os-contracts` runs only changed
OS-route source contracts and three affected existing selection contracts with
frozen dependencies; helpers are synthetic in those tests. `os-check` uses only
the runner's installed Node, `/usr/bin/env`, `/usr/bin/unshare` and
`/usr/bin/python3`, with no setup or installation. The `os-` family selects only
the bounded OS owner; exact malformed or mixed inputs reject before checkout/setup.
Nonempty profiles still exclude all fifteen ordinary jobs. Keep product mode
`all`, all booleans false and canonical tuple/options empty. Existing
contracts/quick/full semantics are unchanged.
The pull-request-only `Change scope` job (`changes`) is excluded by every
nonempty canonical selector as well; see the pull-request lane skipping below.

The single Linux check inventories those fixed executable permissions, owner,
mode and digest, then attempts user/mount/network/PID namespaces with the
existing util-linux helper. Its clean-environment Python process observes
namespace separation, PID1 and loopback-only interface names, then forks and
reaps one immediate-exit synthetic child. No socket, bus/client, Electron or
external service is started. Existing supervisor close/group-exit and log
identities are retained; unknown close retains the same private evidence owner
through late close and cannot become a pass or replacement. Missing, denied,
unsupported or unknown facts fail the job without fallback/retry. The artifact
contains the existing checkout identity, source TAP or shaped helper results,
not raw helper logs/environment/argv/endpoints or a capability certificate.

This is a bounded instance-specific permission observation, **not** filesystem
bus-route masking, all-route/activation denial, authentication, native no-escape
retirement, future-runner B authority, Full resource admission or a product gate.
Before the separately authorized one `os-check` dispatch, bind registered workflow,
ref/head/tree/base, exact inputs/purpose/data, unique owner and durable possible
start. A later B instance still needs fresh applicable route/auth/ownership/
lifetime/retirement proof before any bus/client/app start. Source preparation
and source-contract success do not authorize that runtime stage.

For independently safe normal jobs, registered `ci.yml` has an opt-in manual
`independent_gates=true` boolean (default false; absent from release calls).
With canonical inputs empty and all source-repair flags false, it selects ten
complete ordinary job definitions, including the unchanged Linux/macOS/Windows
C-query real-worker matrix. It excludes only `electron-runtime-performance`,
`electron-product-journeys`, `electron-native`, `rust`, and `migration-recovery-gate`:
the first two need independent runtime/D-Bus prerequisites; the latter three
remain deferred pending reviewed admission and affected proof after removal of
host-cache reclamation. Removing those deletion steps does not establish resource
admission or a job pass. These five jobs remain **deferred / SKIPPED, not passed**.
Their default/reusable selection and complete product commands are retained.

Pull requests only: registered `ci.yml` has a `Change scope` job (`changes`) that
skips heavy lanes when every changed path is neutral for them. The rules are
`scripts/ci-change-scope.json`; `scripts/ci-change-scope.mjs` decides from the
`base...head` diff and needs no dependency installation. The lanes are journeys
(the two journey roots; the shards and the aggregate skip through `needs`), Rust (shared crates and the C-query worker, which a pull request
runs on Linux only: a `master` push runs macOS and Windows only for worker paths, and the nightly run runs them, see below), native,
migration (Gate A2), windows, browser (Browser, WebGL, Storybook), LFM, security and
frontend (`frontend-static`, the three `frontend-unit` shards and the `frontend` aggregate).
Quality and Electron always run. Selection is deny by default: an
unclassified path, a forced-all path (workflows, lockfiles, manifests,
`electron/**`), an empty or incomplete diff, any failure, and every event other
than `pull_request` (push, schedule, manual dispatch, reusable call) run every
lane. A lane skipped this way was **not verified** by that pull request run: it
is skipped, not passed. Its evidence comes from the master push run and the
canonical Quick and Full runs. Pushes to master share one concurrency group: it never
cancels a running run, and a newer waiting run cancels the older waiting one, so the run of an
intermediate master commit may end `cancelled` without starting a job. The next completed run of a later master commit runs
every lane on a tree that contains it, but it decides the C-query worker's macOS and Windows
legs from its own push's diff only (see the known gaps below). The job summary and the `ci-change-scope-*`
artifact record each lane's reason.
Two lanes were added in the second stage. The frontend lane skips for a docs-only
change (the docs set: `docs/**`, root `*.md`, `public/RELEASE_NOTES/**`, `experiments/**`);
`docs/lp/**`, `docs/screenshots/**` and `public/**` keep it running, because the
frontend tests read the LP sources and assets, `captureManifest` names the
screenshot directory, and vite copies `public/` into `dist/`, which the web
editor artifact check scans. The Rust and migration lanes also skip when every
changed path is renderer code (`src/**/*.ts`, `*.tsx`, `*.css`, the
`renderer-code` set) besides docs and CI assets: no Rust crate reads those
files. Anything else under `src` (JSON, SQL, Markdown, images) and the fixture
directories (`src/**/fixtures/**`, `__fixtures__`, `parity`) keep Rust running,
since the crates include `src/db/generated/schema-contract.json` and other
fixtures; a test scans the `src-tauri` Rust sources for such reads. Native,
windows, browser, journeys and security are **not** narrowed by renderer-only
changes: native runs the renderer pipeline specs through the `@/` alias,
windows builds the renderer, and `electron/**` stays forced for every lane (a
change under `electron/` runs Rust and Gate A2 as before). The two JS commands of
Gate A2 (the IPC contract test, and the workspace store and Recovery Shell tests) also run in the
always-on Electron job and in `frontend-unit`, which a test pins. The `frontend`
aggregate (check name `Frontend (type-check / lint / test)`) and
`rust-aggregate` (`Shared Rust crates (check / clippy / test)`) are skipped with
their lane; a skipped aggregate is not a pass. No branch protection or ruleset
requires a check by name (checked 2026-11-21). Gate B2 accepts only `push` and
`workflow_dispatch` runs of `ci.yml`, where every lane runs, so these skips never reach its required
jobs.
The decision is made with both the pull request's `scripts/ci-change-scope.json`
and the base commit's copy of it (read from git, so no second checkout), and a
lane is skipped only when both rules skip it: a pull request cannot skip a lane by
editing the rules. If the base commit has no such file only the pull request's
rules apply; if git fails or the base copy cannot be trusted every lane runs. The
script itself still runs from the pull request's checkout. The Windows lane also
keeps running for paths the installer packs (`public/**`, `LICENSING.md`,
`experiments/lfm25-encoder-phase0/local/**`); a test derives them from
`electron-builder.yml` and the vite config.
When the shell falls back to running every lane, it appends a `Final outputs`
section to the job summary (authoritative over any table above it) and rewrites
the JSON artifact with the final values.
`changes` is built not to fail (soft steps, a 3 minute step timeout on the
checkout, a 10 minute job timeout; the step timeouts add up to 9 minutes): a skipped `changes` job leaves empty outputs,
which run every lane, but if the `changes` job itself fails as a whole the shard
and aggregate jobs (and, on a non-pull-request event, runtime performance) are
skipped by their implicit `success()`
and the journeys evidence of that run is lost.

The C-query worker's macOS and Windows legs follow a separate decision, made
only for a push to `master` (the `crossos` step of `changes`; the lane outputs
above are not touched). The rules are `scripts/ci-cross-os-scope.json` (the
grimodex-db and grimodex-core crates, Cargo manifests and locks, `.cargo`,
`.gitattributes`, the worker script, this decision code and `.github/workflows`,
and the repository files those crates include or address by a `../` path; a test
derives the last group); `scripts/ci-cross-os-scope.mjs` decides from the
`before..after` diff of the push. The legs are skipped only when the diff is
complete, non-empty and safe, both commits resolve, and no changed path is a
trigger in either the checked-out rules or the `before` commit's copy of them;
any doubt (a force push, an unresolvable or all-zero `before`, a failure of the
step) runs them, and a push that changes the decision code, its rules or a
workflow is never judged by that code. Linux always runs. A skipped leg was
**not verified** by that push: it is skipped, not passed. The nightly run and the
release workflow's call (a tag push) cover them. A manual dispatch without
inputs, with `canonical_profile=c-query-workers` or with `independent_gates`
(where `changes` is skipped) runs all three; `c-query-practical` and
`c-query-lifecycle` run Linux only. Known gaps that only the nightly run closes:
a pull request that adds a new `../` external reference to a crate is not checked
by the derivation test in the Quick of a Rust-only pull request, and a `master`
push that creates no run (such as `[skip ci]`) and changes a worker path is not
seen by the next push's decision, which diffs only its own `before..after`.
A similar gap: when a push changes a worker path and its waiting run is replaced
by a newer `master` push before it starts a job, the replacing run also diffs
only its own `before..after`, so it can skip the macOS and Windows legs. The
nightly run and the release workflow's call (a tag push) run them; a manual
dispatch can do so earlier.
The `electron-runtime-performance` job (the 50k-character / 20-Beat gate) is not a pull request
check: its absolute-time thresholds are unstable on a shared hosted VM, so a pull request
event never runs it (it is skipped, not passed). The `master` push, manual dispatch and reusable
calls run it exactly as before, with the same thresholds, retry rule and measurement; the
registered Full stage `electron-runtime-performance` is unchanged. The registered Quick profile
(`impact` only) never had this stage, so nothing before the merge inspects runtime performance;
its three deterministic contract tests (`runtime-performance-fixture`, `-retry`, `-io-settle`)
run in the pull request through the `electron` job.
After the merge, compare the time from the start of a run until each lane starts,
before and after the introduction.

For a separately reviewed real-worker lane, `canonical_profile=c-query-workers`
selects **only the existing Linux/macOS/Windows `nir1-c-query-worker` matrix**.
Use product mode `all`, false booleans and empty canonical tuple/options. The
first literal Bash guard rejects mixed inputs, case variants and wrong events
before checkout/setup on every OS; unknown profiles reach canonical rejection.
Empty/default, reusable and independent selections keep the original matrix,
`fail-fast: false`, pinned setup/cache, 45-minute timeout and complete unchanged
`bash scripts/nir1-c-query-worker-ci.sh` command. No input/job/executor, registry
profile, per-file filter, fixture or acceptance change is added.

That script builds its own closed synthetic Q2/Q512 sources using the existing
opt-in fixture branch and real schema/A2/Human Decision writers. Its integral
in-process disposable-copy shape validation is not a separate capacity or
memory diagnostic campaign. The normal worker is built separately with default
features; seam-enabled crash, overflow and postcommit tests use the existing
isolated invocations. Source review and affected canonical `contracts` proof
precede a fresh admission of these actual consumers, subprocess ownership and
egress. No Electron, Editor, bus/client, provider/keyring service, namespace
probe, model installation or extra diagnostic is introduced. A matrix/job pass
proves only the executed cases at that candidate: it does not replace individual
lease/exit/EOF/join/quarantine evidence, all lifecycle coverage, B or Full
prerequisites, final candidate-untouched acceptance or canonical Quick/Full.

For a separately reviewed caller-cancellation lane, `canonical_profile=c-query-cancellation`
selects that **same three-OS matrix**, but runs only
`bash scripts/nir1-c-query-worker-ci.sh caller-cancellation`. Keep product mode
`all`, all booleans false and canonical tuple/options empty; the same first
literal guard accepts only the allowlisted exact worker profiles and rejects mixed or
wrong-event inputs before checkout/setup. Malformed/unknown profiles still reach
canonical rejection. No new input, job, registry profile or arbitrary test filter
is introduced; default/reusable/independent and `c-query-workers` commands remain
unchanged, with the same pinned setup/cache, `fail-fast: false` and 45-minute limit.

The script rejects wrong/extra arguments before filesystem or build work. The
opt-in branch reuses the original closed Q2 fixture validation and a disposable
copy, builds the existing seam-enabled worker, then runs only the existing ignored
`native_worker_cancels_after_request_admission_and_retires_before_reloan` test.
It checks input/source checksums and absence of sidecars, then exits through the
original owned cleanup trap **before Q512 or the original eleven cases**. The
case requires real nonempty Q2 work at the pre-frame barrier, distinct caller
refusal without a lease, and actual exit/necessary EOF/writer completion/reader
join before claim reloan, plus coordinator join and participant release. It
returns no successful Native frame, so it cannot claim a Native Gold pass or
universal lifecycle coverage. Source-contract mocks exercise only script routing
and failure propagation, not Rust/SQLite/worker acceptance.

Independent source review and affected hosted guard proof precede a separately
admitted runtime purpose with fresh workflow/ref/head/tree/base, exact inputs,
unique owner and durable possible-start. Merely exposing this profile does not
authorize dispatch, replay successful cases, renew diagnostics or waive B/Full,
final acceptance or canonical gates. Actual cancellation outcomes on each OS
remain distinct from source contracts and from previous original-matrix results.

For a separately reviewed startup-registration-refusal lane,
`canonical_profile=c-query-startup-refusal` selects that same three-OS matrix,
but runs only `bash scripts/nir1-c-query-worker-ci.sh startup-registration-refusal`.
The same literal guard rejects mixed/case-variant/wrong-event inputs before
checkout/setup; malformed profiles reach canonical rejection. Use product mode
`all`, false booleans and empty canonical tuple/options. No new input, job,
registry profile or arbitrary test filter is added; both existing standalone
selections and default/reusable/independent commands remain unchanged.

The exact optional argument shares the original Q2-only closed fixture, disposable
copy, checksum/sidecar assertions and owned cleanup trap, exiting before Q512 or
the original eleven cases. It builds the worker with **default features**, then
runs only the existing ignored
`native_worker_reports_canonical_registration_refusal_before_ready` test. That
case supplies an unregistered project to the real Native owner, requires the
fixed canonical-registration refusal before READY, and proves actual exit,
necessary EOF and successful reader join before claim reloan and participant
release. It admits no query and returns no successful frame or lease, so it is
not Gold, admission-to-lease timing or universal lifecycle acceptance.

Source review, reviewed checkpoint and affected hosted contracts must precede
any separately admitted runtime purpose with fresh exact candidate/inputs,
unique ownership and durable possible-start. Prepared script mocks are routing
contracts only, not Rust/SQLite/Native Windows evidence. Exposing the selection
does not authorize dispatch, replay either successful lane, renew diagnostics
or waive B/Full, final acceptance or canonical gates.

For a separately reviewed trailing-data lane, `canonical_profile=c-query-trailing-data`
selects the same three-OS matrix and only
`bash scripts/nir1-c-query-worker-ci.sh trailing-data`. Keep product mode `all`,
false booleans and empty canonical tuple/options. The literal guard rejects
mixed/case-variant/wrong-event inputs before checkout/setup, and wrong/extra
script arguments reject before files/build. No input, job, registry profile or
arbitrary test filter is added; existing selections, default/reusable/independent
commands, pinned setup/cache, `fail-fast: false` and 45-minute limit stay unchanged.

The Q2-only branch reuses the original closed synthetic fixture, disposable copy,
checksum/sidecar assertions and owned cleanup trap, exiting before Q512 and the
original eleven cases. It builds the existing seam-enabled worker and runs only
`native_worker_rejects_committed_q2_frame_with_trailing_data`. The real worker
performs same-connection canonical registration and nonempty Q2 work, sends a
complete request-bound frame and terminal-success commit, then one trailing byte.
Native must refuse specifically for trailing pipe data without a result lease,
prove actual exit, necessary EOF, writer completion and successful reader joins
before claim reloan, and release the workspace participant. This is specific
adversarial tail-rejection/retirement evidence, not independent Native Gold,
100 ms success, universal lifecycle or Windows stalled-request-write proof.

Source review, reviewed checkpoint and affected hosted contracts plus results
review precede a separately admitted runtime purpose with fresh exact candidate,
TEN inputs, unique ownership and durable possible-start. Script mocks verify
routing only, not Rust/SQLite/Native Windows acceptance. Exposing this selection
does not authorize dispatch, replay successful lanes, renew diagnostics or waive
B/Full, final acceptance or canonical gates.

For a separately reviewed partial-terminal-marker lane,
`canonical_profile=c-query-partial-terminal` selects the same three-OS matrix
and only `bash scripts/nir1-c-query-worker-ci.sh partial-terminal-marker`.
Keep product mode `all`, false booleans and empty canonical tuple/options. The
literal guard rejects mixed/case-variant/wrong-event inputs before checkout/setup;
malformed profiles reach canonical rejection and wrong/extra script arguments
reject before files/build. TEN inputs, all existing selections and commands,
default/reusable/independent behavior, registry, pinned setup/cache,
`fail-fast: false` and 45-minute limit remain unchanged.

The Q2-only branch reuses the original closed synthetic fixture, disposable copy,
checksum/sidecar assertions and owned cleanup trap, exiting before Q512 and the
original eleven cases. It builds the existing seam-enabled worker and runs only
`native_worker_rejects_complete_q2_frame_with_partial_terminal_marker`. The real
worker performs same-connection canonical registration and nonempty Q2 work,
sends a complete request-bound frame, then only the first two terminal-success
marker bytes and exits. Native must observe that available bound frame while
holding the claim and refuse specifically for a truncated pipe without a lease.
Actual exit, necessary EOF, writer completion **if started**, and all successful
reader joins must precede claim reloan, owner drop and participant release;
unproved cleanup quarantines rather than stacking another worker. This is
specific partial-terminal rejection/retirement evidence, not Gold, a 100 ms
successful lease, universal lifecycle or Windows stalled-request-writing proof.

Independent source review precedes a reviewed checkpoint and affected hosted
contracts plus complete results review; runtime still requires separate fresh
exact candidate/TEN-input admission, exhaustive scoped availability, unique owner
and durable possible-start before ONE three-OS dispatch. Script mocks are routing
contracts, not Rust/SQLite/Native Windows acceptance. Exposing this selection
does not authorize dispatch, replay successful lanes, renew diagnostics or waive
B/Full, final acceptance or canonical gates.

For a separately reviewed grouped terminal-refusal lane,
`canonical_profile=c-query-terminal-refusals` selects the same three-OS matrix
and **both existing steps**, in order: `bash scripts/nir1-c-query-worker-ci.sh trailing-data`
then `bash scripts/nir1-c-query-worker-ci.sh partial-terminal-marker`. Each complete
original command independently builds its closed Q2 fixture and seam-enabled worker,
runs its one original ignored case, checks source/input checksums and sidecars,
and exits through owned cleanup before Q512 or the original eleven cases.
The second build uses the same job/cache; no script argument, test filter, fixture,
assertion, job, input, executor or registry profile is added. Failure propagation
is unchanged: the first failed step prevents the second from running on that OS;
`fail-fast: false` preserves independent results from the other OSes. Skipped
cases are NOT passes, and six outcomes are required for complete lane acceptance.

Use product mode `all`, false booleans and empty canonical tuple/options. The
first literal guard rejects mixed/case-variant/wrong-event inputs before setup.
All existing standalone/default/reusable/independent selections, complete commands,
pinned setup/cache and 45-minute limit are retained. Source review, a reviewed
checkpoint and changed hosted contracts plus results review precede a separate
fresh exact-candidate/TEN-input runtime admission with exhaustive scoped availability,
unique ownership and durable possible-start. Capture all named outcomes and actual
local close/EOF/joins separately from independent remote attempt termination.
This proves only the two original refusal/retirement cases on each OS, not Gold,
a successful 100 ms lease, universal lifecycle coverage, B, Full or merge readiness.
Exposing the group does not authorize dispatch or replay accepted other lanes.

For a separately reviewed grouped frame-lifecycle lane,
`canonical_profile=c-query-frame-lifecycle` reuses the same three-OS worker job
and only `bash scripts/nir1-c-query-worker-ci.sh frame-lifecycle`. The existing
literal guard and TEN inputs remain: product mode `all`, false booleans, empty
canonical tuple/options; malformed/mixed/wrong-event inputs fail before setup.
No input, job, registry profile, dependency, timeout or default command is added.

Only the original closed synthetic Q2 fixture and seam-enabled worker are built.
`native_worker_rejects_declared_q2_frame_with_partial_body` runs on each OS on its
own disposable copy. Only on Linux, the existing
`native_worker_refuses_committed_q2_frame_without_eof` runs next, in a separate
test process on a distinct fresh copy. Each copy and the pristine source retain
checksum/closed-sidecar checks; the original owned cleanup trap remains. This
branch exits before Q512/default eleven cases; no Gold or practical31 replay.

Finally on every OS, a separate default-feature library test process runs the
ignored `request_writer_panic_keeps_claim_quarantined_after_handle_consumption`
regression with the same locked/release/nocapture/single-thread flags, without
worker or fixture environment assignments. It uses real panic joins and in-memory
workspace claims to cover both join paths, consumed handles, repeated refusal and
claim/participant retention after Drop. It deliberately quarantines claims until
process exit, so it runs last and never shares a test process with the frame cases.
Failure propagates through the existing script and owned EXIT cleanup. This is
not external-worker, Native-region, Gold or universal lifecycle evidence.

Partial body must produce no lease, retain the claim through truncated-pipe
refusal and prove actual exit, necessary EOF and all successful joins before
reloan. Missing EOF must observe a timely request-bound FRAME+NQGC1 with a live
child but no lease, refuse at the 100 ms boundary, then prove SIGKILL, actual
exit, EOF and successful joins before reloan. Writer completion is required if
started; owner drop and zero participants follow. Unproved cleanup quarantines,
never starts a replacement. Refusal/cleanup duration is not successful-lease
timing; Linux missing-EOF results are not macOS/Windows or universal coverage.

Candidate-untouched source review, reviewed checkpoint and affected hosted
contracts plus complete results review precede separately admitted runtime.
Fresh exact candidate/TEN/availability/unique owner and durable possible-start
are required before ONE send. Synthetic script mocks test routing/failure and
copy ownership only, not Rust/worker acceptance. This exposes no B/Editor/Full
permission, diagnostic renewal, gate waiver or physical-total memory proof.

For a separately reviewed finite practical confirmation,
`canonical_profile=c-query-practical` reuses the existing worker job with only
`ubuntu-latest` and `bash scripts/nir1-c-query-worker-ci.sh practical-retention`.
All other worker selections retain the original three OSes. Keep product mode
`all`, false booleans and empty canonical tuple/options; the same first guard
rejects mixed/case-variant/wrong-event inputs before checkout/setup. There is no
new input, job, registry profile, executor, dependency, timeout or default command.
The script also rejects non-Linux practical observation before fixture creation.

This branch builds only the original closed synthetic Q512/R2/A3-eligible-shared
fixture and the separate default-feature worker. It runs the existing
`native_worker_practical_retention_q512_30x`, then the existing maximum accepted
512-charged-row Q512 case once, on **distinct fresh copies**. This is the C-query
maximum fixture, not the whole-project Q2044 capacity diagnostic. Each repeat
checks full independent canonical Gold and a valid lease within 100 ms, releases
that lease and requires actual exit, necessary EOF and all successful joins
before claim reloan, owner drop and zero participants, before the next owner.
Pristine-source checksum/sidecar checks, fresh input-copy checksums and the
original owned cleanup trap remain fail-closed; no Q2 or original eleven-case
suite is replayed. SQLite preflight may leave WAL/SHM on its own disposable input;
these are recorded by role/suffix/byte count, never reused by the separate maximum
case, and removed only by the original owned fixture cleanup trap.

The exact opt-in `NIR1_C_QUERY_PRACTICAL_OBSERVE=1` records fixture bytes/work scale,
OS/architecture and numeric VmRSS/VmHWM KiB snapshots of only the test parent and
its exact owned READY worker. Parent snapshots also occur while holding the
validated lease and after proved retirement. No sampler child/thread, PID scan,
allocator hook or raw status/environment/argv is added. Sampling is outside
admission-to-lease measurement and missing usage fails the opted-in purpose.
Worker READY snapshots are **not full-query peaks**, and observed values are not
thresholds, physical-total bounds, RSS-baseline requirements or leak-free claims.
Concrete retention/growth/OOM/stall requires causal work, not rerun-to-green.

Source review, reviewed checkpoint, affected hosted routing contracts and their
actual results review precede separately admitted practical execution. Runtime
requires fresh exact candidate/TEN inputs, scoped availability, unique owner and
file/directory-fsynced possible-start before one send. Script mocks establish
routing only, not Rust/SQLite/31-query/usage/retirement acceptance. This maintained
finite functional confirmation neither renews consumed diagnostic purposes nor
waives B/Full, final acceptance or canonical gates. The removed aggregate physical
6 MiB and substitute Native 1.5 MiB proofs stay deleted.

For a separately reviewed Linux lifecycle lane, `canonical_profile=c-query-lifecycle`
reuses the existing worker job with only `ubuntu-latest` and
`bash scripts/nir1-c-query-worker-ci.sh lifecycle`. Dispatch it manually, for example
`gh workflow run ci.yml --ref <branch> -f canonical_profile=c-query-lifecycle`; ordinary
CI never runs it. Keep product mode `all`, false booleans and empty canonical
tuple/options. The same first literal guard rejects mixed/case-variant/wrong-event
inputs before checkout/setup, and the canonical owner excludes the profile so only the
worker job is admitted. The script rejects a non-Linux run with a `[precheck]` message
before any fixture or build work. There is no new input, job, executor, dependency or
test filter; the pinned setup/cache, `fail-fast: false` and 45-minute limit are
unchanged. The profile is not in the local CI registry and joins no Full part:
`scripts/ci-pause.test.mjs` pins the profile set, the twelve-step worker job and the
absence from `registry.profiles`.

This branch runs the 21 ignored cases that no other lane names, in this order. Two
are in-process readers that start no worker: `production_query_has_an_available_100ms_success_path`
and `ordinary_reader_registers_and_queries_fixed_q2_fixture`. Nineteen drive a real
worker child. Twelve use the normal worker build:
`native_worker_exits_after_owner_process_dies_after_request_admission`,
`native_worker_quarantines_when_cleanup_proof_is_unobserved`,
`native_worker_quarantine_blocks_w1_restore_and_retains_shared_lease`,
`native_worker_cleanup_unproved_without_file_identity_retains_participant_and_blocks_io`,
`native_worker_child_environment_is_cleared_and_cwd_is_worker_dir`,
`native_worker_projects_owned_dto_after_lease_drop`,
`cq_avail::native_worker_answers_a_project_reviewed_scene_by_scene` (it builds its own
novel-shaped project in the test and needs no preseed) and
`native_worker_returns_canonical_512_a3_eligible_registry33_seed_local_graph`, the
last on a `Q512/R1/E144/registry33` fixture that this mode alone builds, and the four
per-Revision preflight cases
`native_worker_uses_a_candidate_at_exactly_the_per_revision_preflight_limit`,
`native_worker_uses_a_candidate_whose_envelope_fills_the_per_revision_preflight_limit`,
`native_worker_refuses_the_whole_graph_when_a_candidate_is_one_byte_over` and
`native_worker_refuses_the_whole_graph_when_a_candidate_envelope_is_one_byte_over`. Each
of those four builds its own fixture inside the test, so the runner's Q2 copy is only its
shared argument; they run a candidate of exactly 2,097,152 B and one of 2,097,153 B, each
with the bytes in the approval or in the stored envelope, on the real worker and its
fixed allocator. The two refusals also require the recorded reason of the whole-query
refusal (`query-worker-work-other-pre-cleanup-work-failed-other`), so an exhausted
arena (`sqlite-nomem`) does not pass for a refused preflight.
Seven use the seam-enabled build: `native_worker_handles_backpressured_request_writes`,
`native_worker_reaps_live_committed_child_after_result_lease`,
`native_worker_quarantines_result_lease_when_exit_proof_transfer_is_unavailable`,
`native_worker_quarantines_result_lease_when_reader_join_fails`,
`native_worker_quarantines_result_lease_when_reader_completion_exceeds_cleanup_deadline`,
`native_worker_retires_after_real_child_rust_oom` and
`native_worker_refuses_after_real_child_sqlite_nomem`. The Q2 and registry33 fixtures
are closed synthetic sources; every case gets a fresh copy, and the source checksum and
the absence of WAL/SHM/journal sidecars are checked again after each case.

Each case is its own `cargo test` process, because several cases deliberately quarantine
process-global worker capacity until the test process exits and would make later cases
fail spuriously in a shared process. The test binary is compiled once with `--no-run`,
so each case's `timeout --kill-after=30s 600s` covers execution only. Every
invocation uses `--ignored --exact` with the full
`narrative_extraction::nir1_graph::tests::<name>` path, tees its output and requires
`test result: ok. 1 passed; 0 failed;`: a renamed or cfg-excluded case would otherwise
report `0 passed` and exit 0. Before the first case the script runs
`prlimit --pid "$$" --core=1:1` and fails closed unless the value reads back as `1 1`.
`ulimit -c 0` is not enough: with a pipe-type `kernel.core_pattern` (systemd-coredump,
apport) the kernel still starts the dump helper for a zero limit, which can delay the
Rust OOM child's SIGABRT exit past the owner's 500 ms cleanup deadline so that the case
observes SIGKILL. The kernel aborts a pipe core dump when the limit is 1 (kernel log:
`RLIMIT_CORE is set to 1, aborting core`), and the worker children inherit it. A host
whose hard limit is already 0 makes `prlimit` fail with EPERM, so the lane fails closed
before any case runs; the hosted `ubuntu-latest` runner does not hit this.

A lane pass proves only these 21 cases at that candidate on one Linux runner. It is not
macOS/Windows coverage (several cases use a subreaper, SIGSTOP, `/proc` or SIGABRT),
universal lifecycle acceptance, B/Full prerequisites or merge readiness, and it never
stands in for the three-OS lanes above. If a case reaches its timeout, `timeout`
signals only the cargo process group: the owner-death helper runs in its own process
group and can outlive the failed case (the lane still fails). The script and
`scripts/ci-pause.test.mjs` establish routing and contracts, not Rust/SQLite/worker
acceptance, which comes from the executed cases. Exposing the profile neither waives
B/Full, final acceptance or canonical gates nor changes any fixed value.

For a separately reviewed shared-Rust lane, `canonical_profile=shared-rust`
selects **only the complete existing `rust` job**: its three shards (`lib-graph`,
`lib-rest`, `integration`) and `rust-aggregate`, which keeps the required check
name `Shared Rust crates (check / clippy / test)`. This reuses the registered
workflow and its existing string input; it adds no dispatch input or executor.
Keep product mode `all`, all booleans false, and candidate tuple/options empty.
The job's first literal shell guard rejects mixed inputs and nonliteral case
before checkout/setup in every shard. Other malformed profiles still go to the
canonical owner for rejection. The features, dependencies and build-profile
environment of the shared Rust job are unchanged: the profile selects the job
as it is, so it includes the two `native-current-human-capture` steps of the
`integration` shard (described below) as well. Default/reusable CI is
not unchanged for this job and for `frontend` (split as described here and
above); the other jobs keep their commands. The shards run the target kinds of the former single
`cargo test --workspace --exclude grimodex --features
grimodex-semantic/semantic-embedding`, with the same workspace build and
therefore the same test cfg (except for the two `native-current-human-capture`
steps of `integration`, below): `lib-graph` runs `--lib` with the filter
`narrative_extraction::nir1_graph` and fails if that filter ran no test (so a
renamed module cannot silently drop the parallelism), `lib-rest` runs `--lib`
with the same string as `--skip` (so a new test module lands in `lib-rest`), and
`integration` runs the targets `--lib` does not select (`--bins --test '*'` and
`--doc`). The examples are **built, not run**, as the former `cargo test` did:
`integration` runs `cargo build --workspace --exclude grimodex --features
grimodex-semantic/semantic-embedding --profile test --examples`, which compiles
them as plain executables under the test profile (verified against `cargo test
-v`; `cargo test --examples --no-run` would compile a `--test` harness
instead). Not covered by any shard: a bench or example declared with
`test = true` (there is none; `scripts/ci-pause.test.mjs` fails when a
`Cargo.toml` declares one). `cargo check` and `cargo clippy` run once, in
`lib-graph`; the `test-failpoints`, `narrative_runtime_authority` and
`licensing` reruns run in `integration`, and so do two steps that build
`grimodex-db` alone with the product feature `native-current-human-capture`
(the N-API crate always enables it, so these are the tests of the shipped
build, which the feature-off steps do not compile): the library tests of the
nine filters, with `--test-threads=1`, that the impact suite
`nir1-entity-relation-review` runs with the feature (each filter fails the step
if it matches no test, so a renamed module cannot silently drop its tests) and
the integration binaries `chat_typed_writers`, `d2a_m_t_typed_writers` and
`d2a_restricted_generic_sql_shapes`. The impact suite keeps those commands (the
canonical Quick runs them before a merge when impact selects the suite). The nine filters include
`nir1_graph::scene_disclosure`, `nir1_graph::related_scenes_requalification`
and `scene_body_declaration`. The other feature-only tests of `grimodex-db`
that no filter names run in no job. The Full registry builds without the
feature. Each shard has its own `rust-cache` key
and the 45-minute timeout. `rust-aggregate` succeeds only when every shard
succeeded. The local `rust` stage still runs the whole suite. The shared Rust
job explicitly empties
`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `OPEN_ROUTER_API_KEY`,
`ANTHROPIC_API_KEY` and `SAKANA_API_KEY`, overriding inherited credentials for
both standalone and default/reusable callers. The unfiltered suite includes
16 credential-gated live-provider bodies; their no-key early-return libtest OK
is **not** live-provider qualification. Model-dependent early returns likewise
prove no model/performance qualification. Credentialed maintainer-local
qualification remains separate. No provider credentials are read or logged by
CI admission. Source proof uses the existing canonical
`contracts` route, including affected selection and adversarial shell contracts.
Neither the selector nor source proof attests consumer safety, actual-runner
resources or a Rust pass: reviewed current consumers/prerequisites and applicable
workload-derived resource checks still precede the distinct ordinary dispatch.
No Electron/runtime journey, keyring/provider service, namespace probe, model
installation, diagnostics or Full is added. Native and migration lanes remain
separate deferred work, not implicitly cleared by this connection.

For independently admitted development N-API compilation, `canonical_profile=native-development-build`
selects the same **existing `electron-native` owner** and only the original
`pnpm napi:build` command. The existing development build/test step is split into
adjacent steps: empty/default and reusable callers still build then run the
complete public test command in the original order. This manual build selection
skips public tests, release-feature check/clippy/tests and licensed MCP tests,
not passing or replaying them. Package `build` remains `napi build --release`
with default features; no module is loaded or Backend constructed by this build.

Keep product mode `all`, false booleans and empty canonical tuple/options. The
literal guard rejects mixed inputs, case variants and wrong events before
checkout/setup; unknown profiles reach canonical rejection. All original setup,
frozen dependencies, cache, environment, runner and 90-minute timeout remain,
with no new input/job/executor or test filter. Build scripts and dependency
fetches are real effects within the original ordinary frozen-build scope.
Review actual current consumers and applicable prerequisites before a distinct
dispatch. This build-only selection now wraps the one exact Full `native.build`
consumer in `--native-reference`, using the existing grouped observation owner,
filesystem/quota probe, bounded allocation walker and process supervisor. After
ordinary pinned setup/cache/frozen install, it resolves fetched `origin/master`
and current HEAD once, requires clean current ancestry/source/registry/default12
bindings, assesses unredirected writable workspace/native-target/Cargo/ORT/temp/
root/home destinations and applicable quotas, and rejects unknown project-quota
placement. It preserves four Cargo jobs, zero DEV/TEST debug and the package's
`napi build --release`/default features. Required setup is not a replay of the
accepted normal five-consumer observations; no native test or module load runs.

One thirty-minute overall/fifteen-minute compiler bound, joined200ms sampler,
exclusive fsynced possible-start, actual close/requiredEOF/complete private log
joins/group absence and retained failed/unknown owner prevent retry/reentry.
Metadata must agree with napi's native-package target. Native dictionary/ORT/
target/toolchain/cache overrides reject rather than redirecting the build.
Snapshots cover the native target (including UniDic OUT_DIR archive/extracted/
generated dictionary), default locked ORT cache, Cargo registry/git and published
`.node`; the optional absent git cache stays null, never zero. Only this allocation
selection adds `~/.cache/ort.pyke.io` to the existing pinned Rust cache's directory
list, retaining its original key and Cargo targets. Warm Cargo artifacts alone do
not establish that the external ORT binaries exist. Default/reusable and other
native selections keep their original cache inputs; no cache deletion, forced
rebuild or absent-root waiver is used. Mandatory roots
and the device-deduplicated union must be complete and positive before reference
publication. Aliases/shared target/output must not be added twice. The existing
artifact action uploads shaped setup-reference JSON only, never private log
bodies, payloads or raw paths/environment/argv. Historical action extraction,
sub200ms compiler/linker transients, additional check/test/doctest/failure targets,
full hosted logs and future capacity remain explicitly unobserved—not peaks or
zero demand. Compatible observations feed the existing workload-risk producer
with separately reviewed conservative assumptions; no new receipt schema or
complete Full input is required merely to acquire this missing magnitude.

Default/reusable and other native selections keep the original commands. Source
P2 review, normal reviewed-path checkpoint/liveexpected FF and one affected
existing hosted contracts proof precede separate native acquisition admission.
This wiring does not authorize dispatch or either Full fence, B/Editor, freeze,
Quick/Full, readiness or merge. Source contracts and a build result are not public-test/Native abort,
release-feature runtime, maintenance/listener joins, Nativelease/reuse, Windows
cleanup, complete native CI, B or Full evidence.

For separately admitted development public tests, `canonical_profile=native-development-tests`
selects the same **existing `electron-native` owner** and the adjacent original
`pnpm napi:build` then **complete, unfiltered**
`pnpm --dir electron/native/grimodex-node test`. A new ephemeral runner builds
its own development module in that same job/workspace; the earlier standalone
build result is not transferred or arbitrarily replayed for a receipt. Existing
success semantics prevent tests after setup/build failure or cancellation.
Release-feature check/clippy/tests and licensed MCP tests are skipped, not passed.
Empty/default and reusable calls retain all seven commands in order,
setup, frozen dependencies, cache, features, environment, runner and 90-minute
timeout. No new input/job/executor, per-file test filter or fixture is added.

Use product mode `all`, false booleans and empty canonical tuple/options. The
first literal guard includes this fourth fixed native selection and rejects
mixed inputs, case variants and wrong events before checkout/setup; malformed
profiles still reach canonical rejection. Source review and affected coherent
contracts proof precede a separate fresh admission of actual consumers,
loopback synthetic-key mocks, cancellation and egress before any runtime
purpose. Ordinary process/job results are not individual Backend/listener/
maintenance joins, Native lease/reuse/retirement, Windows cleanup, release-feature
runtime, B/Editor or Full evidence; this connection grants none of those.

For independently admitted release-feature compilation, `canonical_profile=native-release-static`
selects the **existing `electron-native` owner** and only these commands:
- `cargo check --manifest-path electron/native/grimodex-node/Cargo.toml --features legacy-keyring-migration`
- `cargo clippy --manifest-path electron/native/grimodex-node/Cargo.toml --all-targets --features legacy-keyring-migration -- -D warnings`

Both use the distributed configuration, where `licensing` is off.

The development N-API build/public tests, release-feature Rust tests and licensed
MCP tests are skipped, not passed. Clippy compiles test targets but does not run
them. Empty/default and reusable callers retain every original command, setup,
frozen dependencies, cache, debug profiles, runner and 90-minute timeout. No new
input/job/executor or per-file filter is added. Use product mode `all`, false
booleans and empty canonical tuple/options; the first literal guard rejects
mixed inputs, case variants and wrong events before checkout/setup. Unknown
profiles still reach canonical rejection. A successful run proves only those
original compile commands, not native runtime/maintenance/disposal/listener retirement, keyring/provider
activation permission, Windows cleanup, complete native CI, B or Full. Existing
build scripts/dependency downloads still execute and need their original approved
build scope. Review current source and applicable prerequisites before a distinct
ordinary dispatch; source contracts do not admit unsafe runtime consumers.

For separately admitted release-feature runtime tests, `canonical_profile=native-release-tests`
selects the same **existing `electron-native` owner** and only these commands:
- the complete, unfiltered `cargo test --manifest-path electron/native/grimodex-node/Cargo.toml --features legacy-keyring-migration`
- `cargo test --manifest-path electron/native/grimodex-node/Cargo.toml --features licensing,legacy-keyring-migration --lib license_mode`

The second runs the unit tests that exist only with `licensing` on, and keeps
that configuration building.
Cargo builds its own test target in that new job; no development `.node` or earlier
compile receipt is transferred. Development build/public tests, release-feature
check/clippy and licensed MCP are skipped, not passed or replayed. Empty/default
and reusable callers keep all seven commands in order, setup, frozen
dependencies, cache, environment, features, runner and 90-minute timeout.

Keep product mode `all`, false booleans and empty canonical tuple/options. The
first literal guard accepts this fifth fixed native selection; mixed inputs,
case variants and wrong events reject before checkout/setup, and malformed
profiles still reach canonical rejection. No new input/job/executor, per-file
filter, fixture or timeout is added. Actual source review and affected coherent
contracts proof precede separate fresh recovery/maintenance, loopback, license/
keyring-consumer and cancellation/egress admission. Feature presence is not
permission to call a real keyring, provider or service. Existing Rust tests use
injected credential lookups and synthetic workspaces; their detached recovery
status/Drop and an ordinary Cargo/job result are not individual maintenance/
Native lease joins, Windows cleanup, B/Editor or Full evidence. The hosted job's
90-minute bound is not Full's separate `native.tests` 900-second process bound.

For independently admitted licensed MCP proof, `canonical_profile=native-licensed-mcp`
selects the same **existing `electron-native` owner** and only its unchanged
`cargo test --manifest-path src-tauri/Cargo.toml -p grimodex-mcp --features licensing`
command. The development N-API build/public tests, release-feature check/clippy
and native Rust tests are skipped, not passed or replayed. Default/reusable
callers retain all original commands, setup, frozen dependencies, cache, profiles,
runner and 90-minute timeout. Keep product mode `all`, false booleans and empty
canonical tuple/options. The existing literal guard accepts only the five fixed
native selections and rejects mixed, case-variant and wrong-event inputs before
checkout/setup; unknown profiles still reach canonical rejection. No new
input/job/executor or test filter is added.

This is the original unfiltered licensed MCP test command, not a sidecar launch
or permission to use a live MCP client/provider/keyring/service. Current tests
use synthetic in-memory SQLite, injected license files and one in-process rmcp
duplex; the binary test harness does not invoke its stdio `main`. Review actual
consumers, cancellation/close ownership and applicable prerequisites before a
distinct dispatch. Source contracts do not admit runtime effects. Enclosing
Cargo/job results are not individual native maintenance joins, listener
retirement, successful fixture deletion, Windows cleanup, Nativelease/noescape,
complete native CI, B or Full evidence. Existing build scripts/dependency
fetches remain real effects within the original ordinary frozen-build scope.

For the preserved migration ownership regressions, `canonical_profile=migration-crash`
selects the **existing `migration-recovery-gate` owner**, but only its unchanged
`Subprocess crash recovery` step: `cargo test -p grimodex-db --features test-failpoints
--test migration_subprocess_crash --test restore_subprocess_crash` in `src-tauri`.
It is affected Cargo proof, **not a complete Gate A2 pass**. No new input or job is
added. Keep product mode `all`, all booleans false and canonical tuple/options
empty. The first literal guard rejects mixed inputs, case variants and wrong events
before checkout/setup. Unknown profiles still reach the canonical rejecting owner.
Default/reusable CI retains all eight migration test commands; bootstrap, frozen
dependencies, cache, debug-free profiles and the 45-minute timeout are unchanged.

This is selector preparation, not resource admission or permission to dispatch
heavy Cargo. The same-job assessment connection remains to be implemented and
reviewed before execution. It must resolve actual Cargo config/target/cache and
SQLite fixture temp storage after the existing final setup/cache restore, then
assess writable capacity, separate root/home pressure, applicable temp quota,
competing heavy work and workload-derived retained/peak build/link/test/log demand
at actual concurrency. A cache hit, small synthetic fixtures or debug-free profiles
alone do not establish capacity. Real unknowns stop the heavy operation; no fixed
threshold, default serialism, old-runner facts, deletion, foreign-process kill,
temp rewriting, approval gap, replacement runner, Boolean attestation or new
receipt/executor substitutes for this assessment. Necessary same-job wiring can
be authored before target facts are held; this is not a requirement for preexisting
runner evidence or a separate preflight-only campaign. Source contracts exercise
the new selection and adversarial guards, not the Rust tests or resources.

For the remaining Safe Mode failpoint target, `canonical_profile=migration-safe-mode`
selects the same existing `migration-recovery-gate` owner and only its unchanged
`Safe Mode structured outcome + restore-by-id` step: `cargo test -p grimodex-db
--features test-failpoints --test workspace_safe_mode_outcome` in `src-tauri`.
The subprocess crash step and six other migration commands are skipped, not
passed or replayed. Empty/default and reusable selection still run all eight
commands; bootstrap, frozen dependencies, cache, profiles and timeout are unchanged.
Use product mode `all`, false booleans and empty canonical tuple/options. The
first literal guard rejects mixed inputs, case variants and wrong events before
checkout/setup; unknown profiles reach canonical rejection. No input/job/executor,
provider, Electron or service activation is added. Review actual consumers and
apply original risk-derived applicable prerequisites before a distinct dispatch;
selector/source-contract success is not Cargo, complete Gate A2, resource admission,
B authority or Full evidence.

For the failpoint-enabled library step, `canonical_profile=migration-library`
selects the same existing `migration-recovery-gate` owner and only its
`Migration recovery failpoint library tests` step. Since 2026-11-19 that step is
filtered: `cargo test -p grimodex-db --features test-failpoints --lib --
backup_restore:: recovery:: migration_supervisor:: structure_health::` in `src-tauri`, no longer the
whole library (about 2,940 tests, 17-21 minutes). Basis: the Shared Rust job
already runs the same library without the feature. The feature-only library tests are
the set that `scripts/ci-pause.test.mjs` derives by scanning `grimodex-db/src`: 21 at
this change, ten in `backup_restore::tests`, `recovery::tests` and
`migration_supervisor::agent_runs_snapshot_tests`, and eleven in `structure_health::tests`.
`test-failpoints` is referenced only by `backup_restore.rs`, `recovery.rs`,
`migration_supervisor.rs` and `structure_health.rs`, so these four module filters cover
every test that compiles only under the feature plus every production module whose
behaviour the feature can change. The step is fail-closed: it requires each of those 21
tests to be reported `ok` and at least 58 passed (the current count), so a renamed module
or filter cannot pass with zero or few tests, and
`scripts/ci-pause.test.mjs` pins the whole run block and scans `grimodex-db/src` so a
new feature-gated file or test must be added to the filter and the required list.
This is not a complete Gate A2 pass. The successful crash/Safe Mode steps and five other commands are
skipped, not replayed or passed. Default/reusable callers retain all eight steps and
the same bootstrap, frozen dependencies, cache, profiles and timeout. Keep product
mode `all`, false booleans and empty canonical tuple/options; the first literal
guard rejects mixed inputs, case variants and wrong events before checkout/setup.
Unknown profiles reach canonical rejection. No input, job or executor is added; the
only narrowing is the module filter above. A standalone `canonical_profile=migration-library`
dispatch runs only those 58 tests, so it is not a receipt for the registry's
`migration.failpoints-lib` (Full / local, unfiltered). `release.yml` calls `ci.yml`
(`uses: ./.github/workflows/ci.yml`), so the tag Release CI also runs this filtered step;
the unfiltered `--features test-failpoints --lib` run remains in the hosted Full
(registry `migration.failpoints-lib` in `scripts/local-ci-registry.json`) that a release
PR requires as merge evidence and a release tag requires on the merged commit. Actual
library consumers and original risk-derived applicable prerequisites must be reviewed
before a distinct dispatch; source proof alone does not authorize Cargo, ignored real-worker/diagnostic cases, B or Full.

For grouped remaining migration proof, `canonical_profile=migration-remaining`
selects only four unchanged steps on the same existing `migration-recovery-gate`
owner, in their original order:
- `cargo test -p grimodex-db --test workspace_migration_supervisor` (in `src-tauri`)
- `cargo test -p grimodex-db --test release_schema_migration` (in `src-tauri`)
- `pnpm test:electron --run electron/shared/ipcContract.test.ts`
- `pnpm test --run src/features/workspace/store.test.ts src/features/workspace/recovery/RecoveryShell.test.tsx`

The failpoint supervisor, crash, Safe Mode and failpoint library commands are
skipped, not replayed or passed by this selection. Their earlier results retain
only their original candidate/command scopes. Broad workspace/frontend/Electron
proof is not an exact receipt for these four named commands. Default/reusable
callers retain all eight commands, bootstrap, frozen dependencies, cache, debug
profiles and timeout. Keep product mode `all`, false booleans and empty canonical
tuple/options; the literal guard rejects mixed inputs, case variants and wrong
events before setup. Unknown profiles reach canonical rejection. No new input,
job, executor, command filter or fixture is added. Review the actual DB/SQLite,
pure IPC fake-backend and mocked renderer consumers and apply original risk-derived
applicable prerequisites before dispatch. Source contracts and this partial
selection are not complete/current Gate A2, resource admission, native lifecycle,
B authority or Full proof; native/runtime/3OS lanes are not implicitly selected.

The twelve-job independent selection (the former ten plus `frontend-static` and
`frontend-unit`) is negative job selection, not resource admission, complete normal CI,
canonical Full, or merge evidence. It never waives the five remaining gates.
Source-focused combinations remain source-only; canonical combinations are
rejected by the sole canonical owner before setup. Before dispatch, record the
exact ordinary inputs, immutable candidate, registration and unique run owner.
Any source change requires affected review and proof on the new checkpoint;
old candidate Quick/worker receipts are not transferred.

A branch-only new workflow is not assumed registered for manual dispatch. The
already registered `ci.yml` now has an opt-in `canonical_profile` string input:
empty preserves ordinary CI; `contracts`, `quick` or `full` calls the canonical
adapter with GitHub's local reusable-workflow syntax at the **same commit** as
the caller. The callee does not need independent manual registration. Verify
current caller availability, checkpoint identity and unique run ownership before
dispatch; source preparation alone is not permission to select a gate.

For the new shared-entry source proof, select ONLY `canonical_profile=contracts`,
leave `candidate_base`, `candidate_head` and `max_parallel_tasks` empty, keep ALL
four source-repair booleans false and `product_journey_mode=all`. Any nonempty
canonical selector, tuple or option excludes all fifteen ordinary jobs, even for
malformed or mixed requests; the sole canonical owner rejects invalid selection
before checkout/setup/install. There is no nonempty disabled sentinel: `none`,
whitespace and unknown profiles are invalid. Contracts rejects candidate tuples;
its artifact contains checkout identity and source TAP, not canonical receipts.
The new manual inputs are absent from reusable release calls.
On pull requests the `Change scope` job may skip lanes the diff cannot reach;
a skipped lane is never reported as passed (see the lane skipping above).

The earlier `source_focused=true`/`source_canonical_contracts=true` fallback still
runs the same four suites in the Electron source owner, with new canonical inputs
empty and resolver/audit flags false. Its selection, frozen install and evidence
are unchanged. Repeating that old fallback does **not** exercise the new reusable
connection. New shared-entry validation must call the actual changed connection
in contracts-only mode; neither mode establishes a canonical gate pass.

A later eligible `quick` invocation through registered `ci.yml` selects
`canonical_profile=quick` (or `profile=quick` for a separately registered direct
adapter dispatch), with all source-repair flags false and product mode `all`.
It requires explicit full `candidate_base` and `candidate_head` commit SHAs,
with head equal to the dispatched ref's SHA. Empty `max_parallel_tasks` in the
caller forwards the adapter's existing default12; an explicit option is forwarded
unchanged. The adapter checks a clean checkout and base ancestry, resolves the pair once, and
passes the same expanded values and `max_parallel_tasks` option to the profile
and its immediate verifier. The scheduler default remains 12; a different limit
requires the existing workload/resource admission decision. A failed profile
never starts verify. Uploaded artifacts retain the existing receipt/log formats;
a hosted job result is not a replacement for receipt verification or acceptance.

`full` now connects the existing `--setup` consumer directly after checkout,
using the complete reviewed `full-workload-allocation/1` input on the actual
owned hosted VM. No accepted normal/DB/APT/CPU/native acquisition is replayed.
This read-only assessment acquires writable destination capacity and applicable
user/group/project quotas, including root/home and temporary pressure, under
the existing single-job VM exclusion. Failed/unknown setup stops before every
setup action or installer. After successful setup, the existing CLI owns host
admission under its checkout lock/UUID before stage1; shard1 owns private-root
admission only after canonical dependencies. No standalone host call is made.
No new profile/job/input, executor, receipt schema, bus or Editor is introduced.
A successful assessment is only current-job **setup risk** fit, not deeper build/
fixture/journey fit, candidate freeze, B authority, Full or merge readiness.
Failure/unknown retains the existing owner and evidence without retry. When the
canonical profile never starts, uploads contain only shaped setup owner,
acquisition, child-start/close and decision JSON. The generated estimate's actual
destination paths and complete private query log bodies are not published.
Per-child exclusive starts and actual close/late-close plus complete supervisor
log size/hash identities are retained before any continuation; ambiguous starts
or failed retirement never authorize retry/replacement.
Future actual Full must reacquire its own continuously-owned setup and deeper
resource decisions; this assessment cannot transfer capacity to another runner.

The retained CPU helper implementation below documents the accepted acquisition
scope; the workflow no longer selects it. Its historical quantities are inputs,
not peaks or current-runner capacity, and its consumed purpose is not renewed.

`--cpu-preflight` uses existing Node/Python/git and the same clean current
candidate/source/registry/default12/run/attempt/VM checks as the retained normal
helper. Before the pinned ordinary uv0.11.29 action it assesses real writable
workspace/tool-cache/uv-cache/environment/temp/root/home capacity and applicable
quotas, rejecting unknown project placement. The existing Python3.12 must already
be present. The five-minute pinned action uses the assessed cache location and
retains its ordinary cache behavior; no upload/cache suppression is added. Its
post-action remains owned by the same job, whose independent exact remote
terminal is required for retirement. Failure skips continuation, preserving the
exact owner. The ordinary canonical Full action and uploads are unchanged.

`--cpu-reference` consumes that same purpose/source/location/deadline binding and
exclusive start marker. It requires uv0.11.29, the existing Python3.12 and the
selected uv payload inside the assessed tool cache. It executes only the existing
`uv sync --frozen --extra cpu` tuple in `experiments/lfm25-encoder-phase0`, with
`UV_PYTHON=/usr/bin/python3.12` and `UV_PYTHON_DOWNLOADS=never`. These explicit
focused constraints prevent Python installation; inherited environment/cache/index
redirects reject. No lfm test/dataset, model download/inference, GPU extras,
bus/app/Editor or accepted normal/DB/APT acquisition runs. Ordinary CPU dependency
installation is not a new isolation capability or permission for Full.

The same thirty-minute overall/fifteen-minute child bounds, joined200ms sampling,
actual close/requiredEOF/complete log joins/group absence, cancellation and
unknown-owner retention apply. Snapshots observe uv's selected tool payload,
unpacked cache, project tree (including editable-build metadata) and environment,
with alias/hardlink-deduplicated coexistence. The environment is nested in the
project tree: never add those component rows independently. All four final roots
must have positive observed allocation, with walk status `observed-roots-only`
and positive deduplicated coexistence covering every observed device exactly once.
Positive component rows alone cannot establish the union: changed-shared-inode,
missing/empty/duplicate/foreign-device or zero unions reject publication of
`setup-reference.json`, retaining the closed preparation evidence and exclusive
start marker without retry. Missing/capped roots remain unknown and reject
success, never become zero. Private complete child logs
are retained by size/hash/allocation, not uploaded as bodies. These observations
feed the existing allocation producer with separately reviewed retained/transient/
failure/log/uncertainty assumptions. Historical action extraction/logs, unsampled
transients, future bytecode/test writes, other Full workloads and future capacity
remain unobserved, not fabricated. Neither compressed wheels nor snapshots are
physical peak bounds. Independent changed-unit source review, normal reviewed-path
checkpoint/live-expected-remote FF and ONE affected hosted contracts proof precede
separate actual CPU acquisition admission. Full/B/final gates remain mandatory.

The accepted normal helpers remain at their original scope, but are not selected
by the current workflow. `--normal-preflight` uses preinstalled Node/Python/git, current clean candidate,
source/registry/option/run binding and the actual hosted single-job VM. It checks
unredirected writable normal destinations and usable capacity/all applicable
quotas (unknown or enabled project placement rejects), and records scoped baseline
allocation before setup. Its uploaded metadata stores only a digest of the actual
locations, never the environment-derived paths; continuation compares recomputed
locations against that digest and rejects missing/invalid or changed bindings.
Successful preflight alone exports the already-defined installer/cache settings. The same pinned normal pnpm10.33.0 and Node22 actions,
each bounded to five minutes, then run on that continuously owned job. Failure
skips continuation and retains the original owner; it cannot select real Full.

`--normal-reference` exclusively consumes that same current preflight before its
thirty-minute expiry, with source/location/currentness checks and a fsynced
possible-start marker **before any resumed child**. A consumed marker rejects
reentry without overwriting logs or starting replacement children. The existing
registry fixes five sequential consumers: frozen package install, pinned Electron
binary materialization, shared workspace compilation, pinned Playwright Chromium
materialization, and desktop JavaScript production compilation. The helper rejects
changed commands, cwd, environments, missing or duplicate consumer identities;
it checks the actual Node/pnpm versions and pnpm store placement before the first
package child. No Electron/Chromium app is launched, and no native binding,
Rust/uv/audit/system/model/GPU install, test/filter, bus or Editor is selected.

The existing fifteen-minute child bounds, joined200ms sampler and actual
exit/requiredEOF/all-log-joins/group-retirement checks remain. The continuation's
remaining deadline includes time spent on setup; cancellation/error/unknown close
retains ownership and never becomes retry/replacement authority. Scoped snapshots
cover the actual installer/store, packages, Electron/Chromium caches and workspace/
desktop/renderer outputs, plus the selected Node tree, with alias/hardlink
deduplication. Complete private child logs are recorded by size/hash/allocation,
not published. Even preflight or action failure uploads only shaped JSON, not
whole private logs. Before the CPU continuation's version guard can refuse,
`cpu-versions.json` exclusively retains current source/run bindings, safe numeric
version tokens, recognized/unsupported/oversized syntax labels, and the already
joined version children's complete private log sizes/hashes and retirement.
Only at most 160 stdout bytes are parsed; unknown suffixes/text are never uploaded.
uv must still be exactly 0.11.29 with the existing bare or hex-revision/date format,
or the observed literal `x86_64-unknown-linux-gnu` suffix. Other platform suffixes,
unknown tails and multiline payloads reject; no arbitrary platform grammar is added.
Python must be an exact 3.12 patch version from the existing interpreter. An
unsupported format or wrong version stops before the preparation plan or
`lfm.setup` pending record, retaining the same non-reentrant start fence. Accepted
preparation/reference versions use normalized safe labels. These diagnostics are
not installed CPU demand, a format waiver, retry authority or Full admission.
Historical setup/extraction peaks, complete action logs,
sub200ms transients, other system/uv/audit/native-Rust/doctest workloads, journey
failure copies and additive uncertainty remain explicitly unobserved, not zero.
These finite observations support later conservative source-grounded forecasts;
they do not assert upper bounds, future capacity or a complete Full forecast.
Independent changed-unit review, normal reviewed-path checkpoint, one affected
hosted proof and separate actual acquisition admission precede execution. Both
Full fences, B/ONEEditor and all actual final resource/candidate/acceptance gates
remain mandatory.

The retained `--grouped-reference` helper is available only at its original
pure-DB scope; it is not called by the current workflow. That focused group uses
only the standard hosted VM's preinstalled Cargo/Rust,
Node/Python/git and ordinary locked Cargo dependency recipients. All Cargo/Rust
calls set `RUSTUP_AUTO_INSTALL=0`; absent toolchains fail without installation. It derives the
current registry's exact official C2-ZC fixture command and two-job/zero-debug
environment, compiles the existing `c2zc_restore_fixture` integration target with
`--no-run`, then uses the same tuple offline for the actual fixture/official backup
and complete existing pure-Rust failure suite. No workspace-wide fetch, toolchain
install, model/GPU, app/bus/Editor, new fixture, arbitrary filter or gate is run.
The official output uses the existing external temporary-directory convention;
TMP/Cargo paths are not rewritten and evidence/outputs are not deleted.

Before each owned child, the existing read-only filesystem/quota helper observes
actual workspace/target/cache/temp/root/home locations, after writability and
unredirected Cargo destination checks. Unknown quota/location rejects. The
focused pre-start risk is this bounded ordinary pure-DB group, not an invented
compiler upper bound or capacity-as-demand. Each child has a15-minute deadline;
the outer30-minute deadline closes admission and requests owned shutdown. Actual
exit/EOF/joins remain separate retirement requirements, never inferred from a
cancel request; uncertain ownership remains retained.
One child at a time, a joined200ms storage sampler, and actual exit/EOF/complete
log joins/group retirement precede every successor. Failure, cancellation,
unknown retirement or changed candidate retains the same owner/outputs; no
retry, reentry, replacement or cleanup-to-green.

Before/after snapshots reuse the no-follow allocation walker for only the actual
Cargo registry cache, target, owned official fixture and its exact DB/backup/
manifest files (overlaps are deduplicated, not added as independent trees). Complete private child
logs are retained and recorded by size/digest/physical allocation, not published.
`preparation-plan.json`, possible-start/close records, `preparation-*.json` and
`setup-reference.json` bind current source/candidate/run-attempt. These are
observations, not a complete Full forecast or canonical receipts. Warm toolchain
or Cargo cache state, sub200ms transients, the failure suite's ephemeral trees,
other Full installers/compilers/doctests, app/journey failure copies, complete
hosted action logs and justified additive uncertainty remain explicitly
unobserved. Do not assign zero, extrapolate every future consumer, or treat a
snapshot/low-water sample as an exact peak or capacity budget.

The earlier read-only **canonical system dependency reference** remains available
as `--setup-reference` for its original scoped purpose, but is not replayed by the
grouped step. Accepted38000600715/1's201 tuples/archive169859242B and
DebianInstalled661245KiB are logical reference inputs only, not physical demand,
current capacity, Full success or authority to install. Its original mechanism:

The request is extracted from the canonical workflow's existing literal
`apt-get install --no-install-recommends` package list. Preinstalled APT simulates
that request with an empty installed-status view, no locking, no on-disk cache
generation and no index refresh/network/download/install. This avoids a warm
runner's already-installed packages hiding cold dependency demand. An exact
package/version/architecture metadata query against the same cached public
indexes supplies archive byte lengths and Debian `Installed-Size` KiB estimates.
Those values are **not physical allocation/inode observations or an upper bound**;
index/version drift, extraction/transient coexistence, complete installer logs,
additive uncertainty and the other setup/compiler/synthetic DB/backup/failure
classes remain missing. They are quantitative source inputs for the next specific
cold-operation assessment, not a populated complete `/1` dataset.

This finite metadata-only operation requires the actual standard hosted VM,
clean candidate/ancestry and a separate exclusive fsynced `setup-reference` owner
inside the existing admission tree. Each sequential APT child has a 30-second
timeout and must exit successfully with actual close, all log joins and group
retirement. Cancellation, errors, unknown retirement, malformed/duplicate tuples
or missing size fields retain the fence, with no retry/reentry/recovery. The
structured reference binds source hashes and exact current run/attempt/candidate,
and records complete child log size/hash metadata. Only structured phase JSON is
uploaded under the existing canonical artifact name; private command log bodies
are retained locally on that runner, not published. Before strict tuple parsing,
`setup-solver-format.json` preserves actual install/rejection counts and the first
rejected line's position, byte length, hash and fixed syntax labels, bound to the
successful solver's complete log sizes/hashes. No solver text, package/version,
origin or trailing annotation is copied into that diagnostic. It is not accepted
tuples or a size reference; a rejection still stops before the metadata query and
`setup-reference.json`. Hosted acquisition37999618595/1 observed exactly one
rejected literal empty-bracket ending; the strict parser now accepts only optional
` []` after the existing cold tuple. Both forms normalize to the same exact
package/version/architecture, with unchanged distinctness and cached size-field
validation. Nonempty annotations, extra whitespace/text and malformed tuples stay
rejected. The actual rejected tuple text remains unobserved; this narrow grammar
correction is not a successful size acquisition. The former focused acquisitions were
followed by an unconditional Full refusal; current setup assessment replaces that
historical stop with fail-closed resource checks before actual Full installers,
without replaying those accepted acquisitions.
Candidate-untouched changed-unit P2 review is required before checkpoint/hosted
execution; future actual installer/build sizing and applicable quotas/capacity/
exclusion remain independently necessary before those heavy operations.

The actual Full route is wired, but dispatch still requires candidate acceptance/freeze,
outstanding prerequisites, and reviewed **actual-runner** resource-isolation
admission. No dispatch input or source-contract pass attests those
facts. That preflight must check the actual workspace/build-cache/temp, root/home
pressure, temp quota and competing heavy work without fixed capacity thresholds,
automatic deletion, foreign-process kills or temp-path rewriting.

Before **any** pnpm/Node/Rust/uv setup action or system/package/browser/audit
installation, Full now calls `scripts/local-ci-full-admission.mjs --setup` using
only preinstalled Node/Python/git. This initial decision assesses the reviewed
setup envelope (toolchains, download caches, extraction, environments, system
writes and complete logs), actual workspace/root/home/tool-cache/Cargo/rustup/temp
capacity and caller quotas under same-job hosted exclusion. Full's setup step
explicitly supplies the pnpm action destination (`FULL_PNPM_DEST`), pnpm store
(`npm_config_store_dir`), Playwright cache (`PLAYWRIGHT_BROWSERS_PATH`) and uv cache
(`UV_CACHE_DIR`) from the actual runner tool-cache root. These are existing
installer/consumer settings, not temp-path rewrites. The dependency-free helper
rejects absent, relative or multiline settings rather than guessing defaults.
It assesses the pnpm installer, store root and pinned pnpm 10's `v10` store,
browser cache and uv cache **before installations**, including disjoint mounts.
Only successful setup exports those same settings through `GITHUB_ENV`; the pnpm
action's `dest` uses the assessed setting. Quick/contracts keep their default
placement and never run this Full-only export. The helper has no
static product-plan/package imports. Missing sizing, capacity or quota rejects
before the installations; Quick/contracts retain their existing setup path.
Installer-created project placement is not inferred from an ancestor: enabled
project quotas require an actual destination-placement acquisition and currently
reject. User/group quotas and disabled project domains are acquired, not guessed.

The deeper shell validates one immutable candidate/ancestry/clean tuple, then
calls the existing canonical profile and immediate verifier with the same options.
For Full, the CLI acquires its checkout lock/UUID, consumes the successful setup
decision bound to the **unchanged entire estimate**, candidate, registry, option
and run/attempt, and admits actual host/cgroup/ordinary-shm resources BEFORE
stage1. Setup and host have separate non-recoverable phase owners; no stale retry
or runner transfer. The unchanged shard1 dependencies produce the exact artifacts
before ONE initial private root assesses actual tmpfs and fresh same-owner host
facts. All host descriptors/privilege are removed before workloads. Host-admitted/
private-pending is not Full/B acceptance. Late private failure/unknown fails Full,
fences B/Editor, and retains partial outcomes and uncertain owner/quarantine.
Only all original task success AND current-bound private acceptance may finalize
Full; shell failure skips verify. No producer replay or installed-fit credit.
Failed setup evidence is uploaded even when the profile step is skipped. Removing
the two obsolete unconditional refusals is wiring only, not candidate freeze,
resource fit or permission to start B/Editor. Untouched source review, reviewed
checkpoint/necessary hosted proof and all final candidate gates remain required.

The helper uses the existing registry and process supervisor. It derives required
materialization/build-only preparation from the actual Full commands, adds the
existing C-query release compilation tuples, and converts Cargo tests to
`--no-run` without changing features, profile or environment. Clippy consumers
become equivalent Cargo `check` tuples: compilation target/features/profile/env
are preserved and the Clippy-only trailing rustc lint arguments are removed.
It never runs tests, lint gates, fixtures, a bus or Editor. Doctest execution/compilation remains residual risk.
Effective storage comes from Cargo metadata in both package/root caller contexts,
pnpm and uv cache queries, and Playwright's executable path. These queries must
agree with their already-assessed initial destinations before product-plan
imports or preparation; a different store format/config/cache path rejects rather
than silently assessing it only after its writes. On this Linux lane the actual
Chromium path identifies its cache root, not just the revision directory.
Cargo/rustup home,
Electron's existing installer cache, uv environment, workspace, root/home and both
temp destinations are included. Existing ancestors are observed without creating
or rewriting consumer directories. Caller writability is checked separately from
privileged quota visibility.

`local-ci-full-filesystems.py` reads the actual mounts/statvfs and invokes Linux
`quotactl` for the current caller's user, all applicable groups and effective
project. Applicable groups include the resolved destination's group even outside
caller membership when the directory is SGID or its actual ext4 mount uses
`grpid`/`bsdgroups` (including non-SGID directories). Both mount and superblock
option tokens are read from mountinfo for that destination's mount. A missing
destination uses its nearest existing ancestor's inherited group under either
mode. An unreadable enabled group record rejects.
`sudo -n` supplies only quota visibility, not installation or mutation.
The initial implementation supports ext4's generic quota interface: other actual
filesystem types fail with a missing quota-acquisition operation. Only kernel
`ESRCH` establishes a disabled domain; permission/unsupported/unknown responses
reject. The probe also acquires the actual ext4 statvfs allocation unit. Positive
setup/preparation/residual forecasts require that unit to equal the reviewed
4 KiB scenario on every observed destination, and carry it in the existing
per-device demand report. Missing/different geometry rejects before heavy work;
this is scenario compatibility, not a fixed free-capacity threshold or an
all-future physical certificate. No-demand historical prerequisite checks do not
claim geometry compatibility. Enabled limits include soft ceilings even during grace, expired grace,
current usage and inode limits; zero kernel limits are unbounded, not guessed
empty-quota attestations. Labels on a shared device share capacity exactly once,
while root/home pressure remains separately observed. All retained, transient,
failure-copy and uncertainty terms are summed conservatively per device; no
fixed GB/percentage/inode threshold or serial-execution assumption is used.

Before setup, the existing helper ingests the fixed Git-tracked dataset
`scripts/local-ci-full-workload-allocation.json`, validates its reviewed physical
allocation inventories, and exclusively creates
`.artifacts/local-ci/full-workload-input.json` and `full-workload-estimate.json`
inside the existing durable setup owner. These are **internal risk data**, not
canonical receipts or admission Booleans. The canonical pre-install `--setup`
invocation performs this ingestion itself; a fresh checkout does not need an
ignored input already bound to an unknowable future run. Missing necessary
numerical facts name the required dataset/inventory acquisition operation and
stop before installations. No nominal
estimate, old local capacity, zero residual or default coefficient is supplied.
The generated estimate contains:

- `binding`: exact expanded base/head/tree, registry digest, scheduler option,
  current hosted run ID and attempt; old-run/candidate evidence is rejected.
- `sources`: repository-relative sizing-source paths and current SHA-256 digests.
- `tasks`: every actual Full task exactly once, not a partial profile.
- `setup`: `workflowSha256` binds all current canonical setup/install actions;
  explicit source-grounded retained/transient/uncertainty terms cover **every**
  observed setup location, including tool-cache and root/home/temp. These are
  conservative coexisting demands, not installed-action success booleans.
- `preparation`: each derived tuple ID/command digest, finite timeout and explicit
  retained/transient/uncertainty byte/inode risk terms **before** that operation.
- `residual`: named positive byte/inode terms with effective location, kind,
  source references, sizing basis and concrete observation/construction operation.
  Required domains include build/link/doctest, simultaneous fixture DB/WAL/backup,
  failure tmpRoot/artifact-copy coexistence, cache/environment and complete
  logs/reports. Build terms connect to actual same-job preparation observations
  through `measurement: { preparationId, mode: retained | peak, location }`.

### Reviewed allocation ingestion

The fixed dataset uses `full-workload-allocation/1` and exactly these keys:
`version`, `registryDigest`, `maxParallelTasks`, `sources`, `inventories`, `setup`,
`preparation`, `tasks`. The final five fields have the input structure below;
registry digest and scheduler option must match the current invocation. It has
**no** supplied base/head/tree/run/attempt binding, executable command, URL,
admission flag or copy multiplier. The existing setup owner constructs the exact
current binding after its supervised clean-candidate/ancestry checks.

Dataset bytes must equal `git show <current-head>:<fixed-path>` and its tracked
mode must be a regular file. All sizing sources must be distinct, Git-tracked,
non-symlink regular files inside the checkout, with current SHA-256 digests. In
addition to workflow/registry/fixture/journey sources, ingestion requires the
admission/filesystem/supervisor/plan/runner source, package manifest/pnpm lock and
both shared/native Cargo manifests/locks. The dataset is excluded from its own
source list to avoid a self-referential hash; its exact byte digest is recorded
separately in the private setup `workload-acquisition.json`.

The complete producer validates all required allocation quantities/roles/recipes
**before** creating run input. Input, estimate and acquisition record use exclusive
`wx`, mode0600, file and directory fsync, and cancellation checks before success.
The acquisition record binds dataset/input/estimate digests and the current run.
Preparation re-ingests the same committed dataset and verifies this record and
byte-identical input/estimate before imports or heavy work. Missing/partial/stale
records reject; failed or cancelled writes retain the phase owner and outputs.
There is no overwrite, retry, reentry or stale-owner/restart recovery path.

The dataset must be populated through actual public/synthetic physical allocation
observations or justified source-grounded cold-operation forecasts and independent
review. This source connection does **not** supply missing numerical inventories:
no dataset is manufactured from the synthetic contract numbers, source lengths or
compressed artifact sizes. No new profile, job, dispatch input, external download
or configuration fallback is added. Actual setup/CLI host/shard1 private gates
and separate B/Editor prerequisites remain until their actual gates close. The smaller prerequisite
reference above does not relax this ingestion contract or assert that the
remaining numerical acquisition is complete.

### Grouped contracts setup observations

The existing canonical `contracts` job observes metadata after its ordinary
pnpm/Node/Rust/package installation, before the unchanged grouped contracts command.
`local-ci-setup-observation.mjs` uses the existing process supervisor for finite
pnpm-version/store and active Rust toolchain/version queries and a bounded
`local-ci-setup-allocation.py` walk. Roots come from the pnpm action's actual `dest`
output, current Node executable, active Rust toolchain, Cargo shims, Rust
cache/extraction directories, installed public `node_modules`, effective pnpm
store and the observer's own query logs. The pinned action's default non-standalone
`pnpm` package is also selected via the exact `dest/node_modules/pnpm` link,
separately from the installer umbrella. Its resolved package root must be a strict
descendant of the canonical installer before provenance is recorded or allocation
starts; a link into another recognized workspace/home directory (or the installer
itself) rejects, retaining the pending marker without a success observation. Only
that source-selected package link and installer are resolved; the walker itself
still follows no links. No additional installation or
profile/job/input/query is added; Quick/Full do not execute this observation path.

Normalized provenance binds the actual action `dest`/bootstrap install cwd, selected
package, installed-manager store query and current observer OS home. The action's
historical bundled-bootstrap config/home/store was not captured at setup and is
explicitly **unobserved**, with a null destination: current `PNPM_HOME`, observer
home and installed pnpm v10 cannot attest the bundled pnpm v3 location. No guessed
`_actions` path, default HOME/XDG scan or v10-to-v3 substitution is used.

The walker reads only stat metadata through no-follow directory descriptors:
allocated `st_blocks * 512`, unique device/inode counts and per-device deduplicated
coexistence across observed roots. Per-root aggregates additionally record regular
logical bytes once per inode and once per enumerated path, regular/directory/symlink
path and unique-inode counts, enumerated regular hardlink aliases, and regular
inodes with `st_nlink > 1`. Link counts expose possible aliases outside a root,
not a complete alias inventory; overlapping roots must not be added or subtracted
as exclusive payloads. Sparse logical lengths are not physical allocations.
Repeated inode size/link/time/block changes invalidate the component or cross-root
coexistence even if blocks alone are unchanged. Old block/device-dedup totals retain
their meaning. No payload contents are read, no symlinks are followed, and no
arbitrary HOME/temp directories or quota/capacity are probed. The root-list cap is
17 (one additional exact package root); the shared 500,000-entry/60-second/64-depth
traversal bounds are unchanged. Missing, unreadable, changing, cross-device or
capped roots null **all** aggregate quantities, not guessed zeros or extrapolated
totals. Sequential snapshots are not an atomic peak.
Known report allocation is observed separately after the existing contracts,
including on failure, without treating the local TAP as complete hosted logs.

Structured `allocation-installed.json` and `allocation-reports.json` join the
existing identity/TAP artifact. They bind checkout/tree/run/attempt, current
source hashes, observed versions and normalized source-shaped destinations. Own
query logs are private and are not uploaded by this path. Exclusive mode0600,
file/directory-fsynced pending markers and results refuse retry/reentry/overwrite;
errors/cancellation retain the owner/output, and success requires actual child
close, required log joins and process-group retirement. These are historical
public/synthetic risk inputs, not an admission Boolean or mathematical certificate
for all future Full consumers. Historical download/extraction peaks, complete
hosted action logs, other installers and explicit future-growth/uncertainty
forecasts remain unobserved; actual future owned-runner resource/quota/exclusion
and B/Editor prerequisites remain independent. Setup/host/private gates remain mandatory.

### Constructive workload-risk producer

`produceWorkloadEstimate` in the existing admission helper uses only Node stdlib
and the existing dependency-free product-journey catalog before installations.
The exclusively generated `full-workload-input/1` input has the same exact
current-run `binding` and reviewed current `sources` as the estimate, plus:

- `inventories`: distinct `{ id, sources, basis, operation, items }` records.
  Each item names a distinct physical allocation `role` and decimal-string
  `bytes`/`inodes`. Installer components additionally require an effective
  `location` label; `(role, location)` is unique and each component has positive
  allocation. Other inventories retain distinct roles. Members are summed, not inferred from source length, lockfile
  counts, compressed download size or an arbitrary multiplier. `basis` records
  the observation/constructive forecast, applicable assumptions and uncertainty;
  `operation` names the concrete payload inventory, build/link observation or
  synthetic fixture/failure sizing acquisition. Reviewed forecasts are necessary
  before cold operations, not certificates of all future allocations. Inventories
  must be public/synthetic and source-grounded; never inspect a private work or
  production DB, publish raw environment/endpoints, or rehearse Editor/fixtures
  under this producer. Numeric examples in source contracts are synthetic ONLY.
- `setup`: recipes `{ kind, domain, location, inventories }` covering retained,
  transient and explicit additive uncertainty for the actual setup workload.
  Charge each component at its real writing destination. Observation-only root/home,
  container directories and path aliases do not each require invented positive
  terms of all three kinds. Every location is still probed for actual capacity and
  quotas; alias observations constrain the same aggregate device demand, and a full
  or quota-unknown separate root/home still rejects. Global coverage of all three
  risk kinds and actual installer component placement/consumption remain required.
  All eight `install.pnpm/node/rust/system/uv/packages/browser/audit` inventories
  must be consumed; each covers `installed`, `download-cache`, `extraction`, and
  `logs`. Installed components must cover their finite actual destinations:
  pnpm → `pnpm-installer`; Node/uv → `tool-cache`; Rust → `cargo-home` and
  `rustup-home`; system/browser install-deps → `root`; packages → `workspace`,
  `pnpm-store-root` and `pnpm-store`; audit → `cargo-home`. Chromium binary
  materialization remains preparation demand at the already-assessed browser
  cache. Download/extraction components may occupy those installer destinations
  or the observed temporary roots; local complete logs occupy `workspace`.
  Unknown/unsupported component placement requires its concrete acquisition
  operation, not an arbitrary location with available space. Each component
  must be consumed by a setup recipe at **its own location**; recipes sum only
  that location's components. Merely naming an installer inventory somewhere
  else is rejected, even if unrelated workspace/root capacity would fit. Include
  system writes, Cargo audit compilation and cache placement, not just final
  binaries.
- `preparation`: actual tuple `{ id, commandDigest, timeoutMs, terms }` records.
  `terms` are the same recipes. Every tuple has finite timeout and all three kinds;
  forecasts cover materialization, build/link temporary outputs and complete logs
  before starting it. The later real plan validates every tuple/feature/env digest.
- `tasks`: every Full task `{ id, terms }`, including explicit retained/transient/
  uncertainty and complete log/report demand per task. Build/link/doctest residuals
  include a recipe's `measurement: { preparationId, mode: retained | peak,
  location }`, tied to the same effective destination. Observed same-job growth
  raises that positive forecast; no-growth cached builds cannot erase it.

The producer adds mandatory constructive fixture/failure coexistence terms rather
than leaving them to a nominal residual:

- `worker.q2` and `worker.q512` inventories contain `db`, `wal`, `shm`, `journal`
  and `construction` allocation risks. The current default script supplies its
  actual pristine-plus-input counts (seven Q2 and three Q512), without counting
  opt-in lanes or assuming query completion releases files. The script's actual
  `RUNNER_TEMP`-first precedence determines the charged temporary location.
- `c2zc.fixture` covers simultaneous `db`, `wal`, `shm`, official `backup`,
  `standalone` materialization and `manifest` allocations. Mandatory `backup`
  roles in this inventory and every journey failure inventory require positive
  bytes **and** inodes independently of other roles' positive totals; zero backup
  allocation rejects with that inventory's concrete acquisition operation.
  Logical manifest file lengths alone do not substitute for this physical forecast.
- Every actual catalog case has `journey.<id>.runtime` (`db`, `wal`, `shm`,
  `user-data`, `cache`, `logs`, `receipts`, `other`) and `.failure` (`backup`,
  `receipt-snapshot`, `diagnostics`, `screenshot`) inventories. Each must cover
  **all** its owned workspaces/restarts and failure observations. For every case,
  runtime plus failure snapshots/diagnostics are charged once to retained Node
  tmpRoot and once to the workspace artifact copy; the separate `renderer.png`
  copy is additional. All cases coexist conservatively, with no serial/fail-fast
  saving and no screenshot/log/upload suppression.
- `fixtures.uncertainty` explicitly includes `sqlite-allocation`, `failure-copy`
  and `unsampled-transient` risks with a justified additive basis, not a default
  percentage. It is reserved independently at worker temp, Node temp and artifact
  destinations to avoid borrowing headroom across devices. Every supplied inventory
  is consumed; duplicates, omitted roles or silently unused demand reject.

The setup producer writes the estimate using exclusive creation plus file/directory
fsync. It never overwrites/regenerates a failed or uncertain record. Preparation
consumes the same entire estimate and unchanged input digest, and rejects changed
initial destination/environment placement. Source digests and actual deeper Full
coverage are revalidated, with existing process/phase ownership unchanged. The
actual runner's applicable quotas/capacity and exclusion are still independently
acquired; reviewed numerical input is not proof that they fit. Necessary target
inventories remain to be acquired/reviewed; source implementation and synthetic
contracts are not an executed resource admission or Full pass. Setup/host/private
gates and independent B/Editor prerequisites remain.

These are defensible estimates with explicit uncertainty, not mathematical
all-future allocation certificates. A cached/no-growth preparation does not zero
a reviewed residual. Sampling records retained changes and observed high-water
allocation; envelope overruns cancel only the owned preparation and reject without
retry. Preparation children must really close, complete log-file joins and retire
their groups, and the sampler must join before subsequent admission. Complete logs
are retained, never truncated. Capacity/quota and candidate identity are reacquired
after preparation; sampled growth raises relevant residuals before comparison.

On that fresh single-job hosted VM the host phase and the private-root gate
record, not enforce, the additive whole-Full disk and memory forecasts (every term
summed with no concurrency or release credit). A real shortage or OOM fails that
Full itself. Geometry, quota, placement, freshness, same-owner cgroup, zero current
pressure, the private-root tmpfs capacity and the setup-phase forecast still refuse.
The canonical hosted Full uses `max_parallel_tasks=1`, matching the allocation, so
timing-sensitive tasks get the whole 4-vCPU runner as in ordinary CI jobs.

Heavy-work exclusion relies on the fixed standard `ubuntu-24.04` hosted job's
[fresh single-job VM contract](https://docs.github.com/en/actions/using-github-hosted-runners/about-github-hosted-runners),
corroborated by actual hosted-run metadata and Linux VM identity, plus sequential
owned preparation with all required joins. Neither a Boolean, checkout lock nor
scheduler limit proves exclusion. Self-hosted/container/unknown targets reject.
One private run/attempt owner refuses reentry; errors and uncertain retirement
retain it with the existing supervisor. Nothing deletes caches, kills foreign
processes, scans foreign `/proc` or acquires/recovers the CLI's checkout lock.
The fixed canonical caller must retain the same job through Full and adjacent
identical-tuple verify, with no approval wait, intervening heavy work or replacement
runner. Internal records/logs use the existing `.artifacts/local-ci/` upload; the
canonical receipt format and gate commands are unchanged.

Source contracts exercise synthetic setup/preparation demand/quota/owner/observation
adversaries (including disjoint pnpm/browser filesystems, misplaced installer
components, missing explicit settings and post-install query disagreement),
verify that the initial helper imports without installed packages,
assert that no Clippy gate runs and that all eight setup/install steps follow the
initial decision, and shim the hosted call. They do not prepare dependencies or
probe host quotas.
Real reviewed preparation and actual resource/B acceptance remain pending.
D-Bus capability, candidate acceptance and Full/merge readiness are independent;
this connection does not authorize them.

Product journeys wait for the created durable ID and its corresponding UI
projection before editing. A visible selector alone is not a ready signal.

The shared-Rust test obligation stays Cargo-native. Three two-slot tasks run the
DB library, the DB integration targets plus `schema-contract`, and the rest of
the workspace. The non-DB shard retains its doctests; a fourth Cargo task runs
the DB doctests. Once those pass, the `rust.tests` terminal task runs the
original workspace selector with `--no-run`, which retains compile-only target
coverage. This terminal compile-all task uses the `cargo-shared` lane, so it
cannot overlap the C2-ZC and other tasks registered on that lane. Each execution
uses Cargo's target, runner, and dynamic-library environment directly; there is
no test-executable discovery or replay layer.

The C2-ZC Rust acceptance and restore-fixture tasks use the same debug-free dev
and test Cargo profiles as the shared workspace compilation. This lets those
candidate-bound tasks reuse the same compiled profile without changing their
gates or fixture contract.

The MCP journey dependency build reserves two scheduler admission slots and
caps Cargo build jobs at two. Cargo may reuse compatible earlier debug-free
artifacts when their feature, `cfg`, and fingerprint inputs match.

The release-only native test gate uses two scheduler admission slots, two Cargo
build jobs, and two Rust test threads. These calibrated resource settings keep
the exact native feature gate unchanged and carry no timing guarantee.

Migration and recovery Rust checks use the separate `cargo-recovery` lane. Its
first failpoint task starts after dependency bootstrap, so it can overlap the
shared-Rust lanes while the global slot bound still limits host load. The six
Cargo commands on that lane reserve two slots and cap both Cargo build jobs and
Rust test threads at two; the IPC and renderer checks keep their existing
limits.

The DAG schedules individual commands. After the first failure it admits no
new command and waits for commands that already started. Full has a
600,000 ms timing target for planning and measurement. This target is advisory:
elapsed time does not stop task admission or execution and does not determine
whether the run passes. Full passes when every required task and ordinary
receipt verification pass. Individual task timeouts, user interruption, and
cleanup failures retain their existing behavior. The external verifier has
its own 120-second timeout. The four-slot runtime contract task starts
after workspace dependency bootstrap and can overlap independent gates. Runtime
performance waits for it and every pre-runtime terminal task, then owns all
twelve slots as the final group. Product journeys run as three fixed, disjoint
processes covering all 34 catalog entries as 11/11/11 shards. Catalog order is retained within
each shard, and only the shard containing the catalog's C2-ZC acceptance roles
sets `acceptanceRequired` and can complete C2-ZC acceptance. Each process
has a calibrated two-slot scheduler admission weight. Exact co-load with all
three journey processes, four-slot quality contracts, and two-slot browser tests
fills the twelve-slot limit. The weights control scheduler admission; each
process retains its own CPU and thread behavior. Each process atomically
allocates a separate Xvfb display and owns a separate artifact directory; a
final one-slot task rejects missing, duplicate, extra, failed, unclean, or
differently bound results before writing the existing canonical v5 result and
v1 manifest.

Full's deterministic priority order starts with bootstrap, recovery, security,
and renderer checks, then browser tests before native work. This lets ready
browser tests take available slots ahead of later bulk tasks instead of waiting
at the tail of the run. It keeps the candidate-bound C2-ZC receipt and fixture
adjacent before quality, product journeys, LFM, Rust, WebGL, Storybook, and
Electron work. Dependency edges and exclusive lanes still control actual
eligibility, and the runtime benchmark remains the final fan-in. Earlier
admission changes co-load and carries no timing guarantee.

The canonical plan retains `__LOCAL_CI_RUN_ID__` in run-owned paths. Command
execution and post-run evidence collection bind the same validated run UUID
without changing the plan descriptor used by receipt verification.

Commands run with Node `spawn({ detached: true })`. Each command writes to:

```text
.artifacts/local-ci/runs/<run-id>/logs/<task-id>.stdout.log
.artifacts/local-ci/runs/<run-id>/logs/<task-id>.stderr.log
```

The receipt records each log's size and SHA-256. After a normal child `close`,
the supervisor gives its process group the bounded TERM grace to finish an
already-started teardown. A group still present is rejected after `SIGTERM` and
`SIGKILL` cleanup; timeout or interruption starts that cleanup immediately. CI
commands must not daemonize, call `setsid`, or double-fork because those
operations escape ordinary process-group cleanup.

The Web Editor Vite build writes directly to
`.artifacts/local-ci/runs/<run-id>/web-editor`. The existing Web Editor artifact
validator checks that directory independently of the Desktop build's normal
`dist` output, so the builds may overlap. `ci:build:desktop` builds Electron, checks that the product bundles carry no Mastra
ee code (`mastra-ee-check.mjs --dist`), and builds the renderer without repeating the
earlier workspace build and typecheck.

The runner creates `.artifacts/local-ci/checkout.lock` with exclusive `wx`
creation, resolves the candidate before and after execution, and releases the
lock once all admitted process groups have finished cleanup. A host crash can
leave the lock behind; inspect active processes and the lock metadata before
removing it manually.

The CLI converts `SIGINT` and `SIGTERM` into the same abort path, waits for
admitted process groups to finish cleanup, and then releases the checkout lock.

Receipt v3 stores the registry digest, exact task plan, ordered task results,
candidate bindings, cleanup state, and log identities. When all tasks pass,
their receipt is written atomically to a run-owned staging path and checked by
the separate staging-verifier process, including when task execution has
already exceeded the timing target. The verifier only reads the receipt, logs,
candidate, and product-journey evidence. The final receipt records execution,
verification, and total duration, and binds the retained staging receipt by
hash. Measured time includes candidate prechecks, tasks, receipt checks,
external verification, and final receipt persistence. Publication requires
successful verification; durations beyond 600,000 ms remain recorded without
changing that result. Ordinary `--verify` continues to reject invalid or
inconsistent durations, unfinished receipts, and changed evidence.
