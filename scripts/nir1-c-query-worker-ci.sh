#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -gt 1 || ( "$#" -eq 1 && "${1:-}" != caller-cancellation && "${1:-}" != startup-registration-refusal && "${1:-}" != trailing-data && "${1:-}" != partial-terminal-marker && "${1:-}" != practical-retention && "${1:-}" != frame-lifecycle && "${1:-}" != lifecycle ) ]]; then
  printf 'usage: nir1-c-query-worker-ci.sh [caller-cancellation|startup-registration-refusal|trailing-data|partial-terminal-marker|practical-retention|frame-lifecycle|lifecycle]\n' >&2
  exit 2
fi

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

os_name="$(uname -s)"
is_windows=false
if [[ "${RUNNER_OS:-}" == "Windows" || "$os_name" == MINGW* || "$os_name" == MSYS* || "$os_name" == CYGWIN* ]]; then
  is_windows=true
fi

# This finite observation reads only its own Linux parent/owned worker status.
if [[ "${1:-}" == practical-retention && "$os_name" != Linux ]]; then
  printf '[precheck] practical-retention requires Linux process usage observation\n' >&2
  exit 2
fi

# These real-worker lifecycle cases are compiled only for Linux.
if [[ "${1:-}" == lifecycle && "$os_name" != Linux ]]; then
  printf '[precheck] lifecycle requires the Linux-only real-worker lifecycle tests\n' >&2
  exit 2
fi

temp_root="${RUNNER_TEMP:-${TMPDIR:-${TMP:-${TEMP:-/tmp}}}}"
if [[ "$is_windows" == true ]]; then
  temp_root="$(cygpath -u "$temp_root")"
fi
fixture_dir="$(mktemp -d "${temp_root%/}/nir1-c-query.XXXXXX")"

cleanup_fixture() {
  local status=$?
  trap - EXIT
  if ! rm -rf -- "$fixture_dir"; then
    printf 'failed to remove C-query fixture directory: %s\n' "$fixture_dir" >&2
    status=1
  fi
  exit "$status"
}
trap cleanup_fixture EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# A name filter that matches nothing makes cargo exit 0 with "0 passed". Every
# `--ignored` real-worker case below tees its output here and must have run.
ignored_log="$fixture_dir/ignored-test.log"
assert_ignored_test_ran() {
  grep -Eq 'test result: ok\. [1-9][0-9]* passed; 0 failed;' "$ignored_log"
}

printf '%s' \
  '{"schemaVersion":"nir1-capacity/1","diagnosticOnly":true,"fixtures":[{"id":"Q2/R1/D0-local","qualifiedMaterials":2,"qualifiedRevisions":1,"ineligibleCandidates":0},{"id":"Q512/R2/A3-eligible-shared","qualifiedMaterials":164,"qualifiedRevisions":1,"ineligibleCandidates":0}]}' \
  > "$fixture_dir/manifest.json"

q2_fixture_file="$fixture_dir/q2-preseed.db"
q512_fixture_file="$fixture_dir/q512-preseed.db"
q2_test_fixture_file="$fixture_dir/q2-worker-input.db"
q2_quarantine_test_fixture_file="$fixture_dir/q2-quarantine-worker-input.db"
q2_postcommit_test_fixture_file="$fixture_dir/q2-postcommit-worker-input.db"
q2_post_admission_crash_test_fixture_file="$fixture_dir/q2-post-admission-crash-worker-input.db"
q2_sql_steps_test_fixture_file="$fixture_dir/q2-sql-steps-worker-input.db"
q2_boundary_test_fixture_file="$fixture_dir/q2-boundary-worker-input.db"
q512_test_fixture_file="$fixture_dir/q512-worker-input.db"
q513_test_fixture_file="$fixture_dir/q513-worker-input.db"

assert_closed_fixture() {
  local fixture="$1"
  test -f "$fixture"
  for suffix in -wal -shm -journal; do
    test ! -e "$fixture$suffix"
  done
}

if [[ "$is_windows" == true ]]; then
  manifest_path="$(cygpath -w "$fixture_dir/manifest.json")"
  q2_fixture_builder_path="$(cygpath -w "$q2_fixture_file")"
  q512_fixture_builder_path="$(cygpath -w "$q512_fixture_file")"
  q2_worker_fixture_path="$(cygpath -w "$q2_test_fixture_file")"
  q2_quarantine_worker_fixture_path="$(cygpath -w "$q2_quarantine_test_fixture_file")"
  q2_postcommit_worker_fixture_path="$(cygpath -w "$q2_postcommit_test_fixture_file")"
  q2_post_admission_crash_worker_fixture_path="$(cygpath -w "$q2_post_admission_crash_test_fixture_file")"
  q2_sql_steps_worker_fixture_path="$(cygpath -w "$q2_sql_steps_test_fixture_file")"
  q2_boundary_worker_fixture_path="$(cygpath -w "$q2_boundary_test_fixture_file")"
  q512_worker_fixture_path="$(cygpath -w "$q512_test_fixture_file")"
  q513_worker_fixture_path="$(cygpath -w "$q513_test_fixture_file")"
  worker_file="$PWD/src-tauri/target/release/nir1-c-query-worker.exe"
  worker_path="$(cygpath -w "$worker_file")"
else
  manifest_path="$fixture_dir/manifest.json"
  q2_fixture_builder_path="$q2_fixture_file"
  q512_fixture_builder_path="$q512_fixture_file"
  q2_worker_fixture_path="$q2_test_fixture_file"
  q2_quarantine_worker_fixture_path="$q2_quarantine_test_fixture_file"
  q2_postcommit_worker_fixture_path="$q2_postcommit_test_fixture_file"
  q2_post_admission_crash_worker_fixture_path="$q2_post_admission_crash_test_fixture_file"
  q2_sql_steps_worker_fixture_path="$q2_sql_steps_test_fixture_file"
  q2_boundary_worker_fixture_path="$q2_boundary_test_fixture_file"
  q512_worker_fixture_path="$q512_test_fixture_file"
  q513_worker_fixture_path="$q513_test_fixture_file"
  worker_file="$PWD/src-tauri/target/release/nir1-c-query-worker"
  worker_path="$worker_file"
fi

if [[ "${1:-}" != practical-retention ]]; then
cargo run --locked --release --manifest-path src-tauri/Cargo.toml \
  -p grimodex-db --features nir1-material-diagnostics \
  --bin nir1-material-capacity -- \
  fixture "$manifest_path" Q2/R1/D0-local "$q2_fixture_builder_path" \
  > "$fixture_dir/q2-fixture-report.json"
grep -Fq '"caseId": "Q2/R1/D0-local"' "$fixture_dir/q2-fixture-report.json"
grep -Fq '"diagnosticOnly": true' "$fixture_dir/q2-fixture-report.json"
grep -Fq '"qualifiedMaterials": 2' "$fixture_dir/q2-fixture-report.json"
grep -Fq '"qualifiedRevisions": 1' "$fixture_dir/q2-fixture-report.json"
grep -Fq '"ineligibleCandidates": 0' "$fixture_dir/q2-fixture-report.json"
grep -Fq '"walBytes": 0' "$fixture_dir/q2-fixture-report.json"
grep -Fq '"shmBytes": 0' "$fixture_dir/q2-fixture-report.json"
grep -Fq '"reopenedReadOnly": true' "$fixture_dir/q2-fixture-report.json"
assert_closed_fixture "$q2_fixture_file"
fi

# Group existing refusal cases without replaying Q512 or the original eleven cases.
if [[ "${1:-}" == frame-lifecycle ]]; then
  q2_fixture_checksum="$(cksum < "$q2_fixture_file")"
  cp -- "$q2_fixture_file" "$q2_test_fixture_file"
  test "$(cksum < "$q2_test_fixture_file")" = "$q2_fixture_checksum"
  assert_closed_fixture "$q2_test_fixture_file"
  if [[ "$os_name" == Linux ]]; then
    q2_missing_eof_test_fixture_file="$fixture_dir/q2-missing-eof-worker-input.db"
    cp -- "$q2_fixture_file" "$q2_missing_eof_test_fixture_file"
    test "$(cksum < "$q2_missing_eof_test_fixture_file")" = "$q2_fixture_checksum"
    assert_closed_fixture "$q2_missing_eof_test_fixture_file"
  fi
  cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --features nir1-c-query-test-seam --bin nir1-c-query-worker
  test -f "$worker_file"
  NIR1_Q2_FIXTURE_PATH="$q2_worker_fixture_path" \
  NIR1_C_QUERY_WORKER_BIN="$worker_path" \
    cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
      -p grimodex-db --lib native_worker_rejects_declared_q2_frame_with_partial_body \
      -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
  assert_ignored_test_ran
  test "$(cksum < "$q2_test_fixture_file")" = "$q2_fixture_checksum"
  assert_closed_fixture "$q2_test_fixture_file"
  test "$(cksum < "$q2_fixture_file")" = "$q2_fixture_checksum"
  assert_closed_fixture "$q2_fixture_file"
  if [[ "$os_name" == Linux ]]; then
    NIR1_Q2_FIXTURE_PATH="$q2_missing_eof_test_fixture_file" \
    NIR1_C_QUERY_WORKER_BIN="$worker_path" \
      cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
        -p grimodex-db --lib native_worker_refuses_committed_q2_frame_without_eof \
        -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
    assert_ignored_test_ran
    test "$(cksum < "$q2_missing_eof_test_fixture_file")" = "$q2_fixture_checksum"
    assert_closed_fixture "$q2_missing_eof_test_fixture_file"
    test "$(cksum < "$q2_fixture_file")" = "$q2_fixture_checksum"
    assert_closed_fixture "$q2_fixture_file"
  fi
  # This regression intentionally retains quarantined claims until process exit.
  # Keep it last and in its own test process on every OS.
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib request_writer_panic_keeps_claim_quarantined_after_handle_consumption \
    -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
  assert_ignored_test_ran
  exit 0
fi

# Wire the remaining ignored Linux lifecycle cases without replaying other lanes.
if [[ "${1:-}" == lifecycle ]]; then
  q2_fixture_checksum="$(cksum < "$q2_fixture_file")"
  registry33_fixture_file="$fixture_dir/registry33-preseed.db"
  printf '%s' \
    '{"schemaVersion":"nir1-capacity/1","diagnosticOnly":true,"fixtures":[{"id":"Q512/R1/E144/registry33","qualifiedMaterials":288,"qualifiedRevisions":1,"ineligibleCandidates":0}]}' \
    > "$fixture_dir/registry33-manifest.json"
  cargo run --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --features nir1-material-diagnostics \
    --bin nir1-material-capacity -- \
    fixture "$fixture_dir/registry33-manifest.json" Q512/R1/E144/registry33 "$registry33_fixture_file" \
    > "$fixture_dir/registry33-fixture-report.json"
  grep -Fq '"caseId": "Q512/R1/E144/registry33"' "$fixture_dir/registry33-fixture-report.json"
  grep -Fq '"diagnosticOnly": true' "$fixture_dir/registry33-fixture-report.json"
  grep -Fq '"qualifiedMaterials": 288' "$fixture_dir/registry33-fixture-report.json"
  grep -Fq '"qualifiedRevisions": 1' "$fixture_dir/registry33-fixture-report.json"
  grep -Fq '"ineligibleCandidates": 0' "$fixture_dir/registry33-fixture-report.json"
  grep -Fq '"walBytes": 0' "$fixture_dir/registry33-fixture-report.json"
  grep -Fq '"shmBytes": 0' "$fixture_dir/registry33-fixture-report.json"
  grep -Fq '"reopenedReadOnly": true' "$fixture_dir/registry33-fixture-report.json"
  assert_closed_fixture "$registry33_fixture_file"
  registry33_fixture_checksum="$(cksum < "$registry33_fixture_file")"

  # Compile once so each per-case timeout covers only that isolated test process.
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib --no-run

  # Every case gets a fresh input copy and its own test process: several cases
  # intentionally quarantine process-global worker capacity until process exit.
  run_lifecycle_case() {
    local name="$1" source="$2" source_checksum="$3"
    local label="${name//::/-}"
    local input="$fixture_dir/$label-input.db" log="$fixture_dir/$label.log"
    cp -- "$source" "$input"
    test "$(cksum < "$input")" = "$source_checksum"
    assert_closed_fixture "$input"
    NIR1_Q2_FIXTURE_PATH="$input" \
    NIR1_C_QUERY_WORKER_BIN="$worker_path" \
      timeout --kill-after=30s 600s \
      cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
        -p grimodex-db --lib "narrative_extraction::nir1_graph::tests::$name" \
        -- --ignored --exact --nocapture --test-threads=1 2>&1 | tee "$log"
    # A renamed or cfg-excluded case would otherwise pass with zero tests.
    grep -Fq 'test result: ok. 1 passed; 0 failed;' "$log"
    test "$(cksum < "$source")" = "$source_checksum"
    assert_closed_fixture "$source"
  }

  # A host core-dump pipe (systemd-coredump, apport) ignores a zero
  # RLIMIT_CORE and can delay the Rust OOM child's SIGABRT exit past the
  # owner's cleanup deadline. RLIMIT_CORE=1 is the kernel's documented value
  # that skips a pipe core dump; children inherit it. The case still requires
  # an observed SIGABRT.
  prlimit --pid "$$" --core=1:1
  test "$(prlimit --pid "$$" --core --output SOFT,HARD --noheadings | tr -s ' ' | sed 's/^ //')" = "1 1"

  run_lifecycle_case production_query_has_an_available_100ms_success_path \
    "$q2_fixture_file" "$q2_fixture_checksum"
  run_lifecycle_case ordinary_reader_registers_and_queries_fixed_q2_fixture \
    "$q2_fixture_file" "$q2_fixture_checksum"

  cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --bin nir1-c-query-worker
  test -f "$worker_file"
  # These cases require the normal worker's successful exit after a frame;
  # the seam build always exits 23 after commit.
  for name in \
    native_worker_exits_after_owner_process_dies_after_request_admission \
    native_worker_quarantines_when_cleanup_proof_is_unobserved \
    native_worker_quarantine_blocks_w1_restore_and_retains_shared_lease \
    native_worker_cleanup_unproved_without_file_identity_retains_participant_and_blocks_io \
    native_worker_child_environment_is_cleared_and_cwd_is_worker_dir \
    native_worker_projects_owned_dto_after_lease_drop \
    cq_avail::native_worker_answers_a_project_reviewed_scene_by_scene; do
    run_lifecycle_case "$name" "$q2_fixture_file" "$q2_fixture_checksum"
  done
  run_lifecycle_case native_worker_returns_canonical_512_a3_eligible_registry33_seed_local_graph \
    "$registry33_fixture_file" "$registry33_fixture_checksum"
  # The per-Revision preflight boundary on the real worker and its fixed query
  # arena (CR-2 2-C): a candidate of exactly 2,097,152 B is an ordinary Graph
  # contribution, whether the bytes are in the approval or in the stored
  # envelope, and one byte more, in either, refuses the whole query. Each test
  # builds its own fixture; the runner's input copy is only the shared argument.
  for name in \
    native_worker_uses_a_candidate_at_exactly_the_per_revision_preflight_limit \
    native_worker_uses_a_candidate_whose_envelope_fills_the_per_revision_preflight_limit \
    native_worker_refuses_the_whole_graph_when_a_candidate_is_one_byte_over \
    native_worker_refuses_the_whole_graph_when_a_candidate_envelope_is_one_byte_over; do
    run_lifecycle_case "$name" "$q2_fixture_file" "$q2_fixture_checksum"
  done
  # The worker's registration on Q 16 MiB and Native 3 MiB (CQ-LIM-2): R2-5's
  # payload shape just under the limit and several of them reach READY; product
  # shapes with several Revisions reach READY; an approved Revision over the
  # limit, in either shape, ends the registration before READY with the typed
  # refusal, not a NOMEM. Each test builds its own project.
  for name in \
    native_worker_uses_a_payload_shaped_revision_near_the_preflight_limit \
    native_worker_registers_multiple_payload_shaped_revisions \
    cq_avail::native_worker_registers_multiple_product_shaped_revisions \
    native_worker_registration_does_not_load_a_revision_over_the_preflight_limit \
    native_worker_registration_refuses_a_payload_shaped_revision_before_it_runs_out_of_memory; do
    run_lifecycle_case "$name" "$q2_fixture_file" "$q2_fixture_checksum"
  done

  cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --features nir1-c-query-test-seam --bin nir1-c-query-worker
  test -f "$worker_file"
  for name in \
    native_worker_handles_backpressured_request_writes \
    native_worker_reaps_live_committed_child_after_result_lease \
    native_worker_quarantines_result_lease_when_exit_proof_transfer_is_unavailable \
    native_worker_quarantines_result_lease_when_reader_join_fails \
    native_worker_quarantines_result_lease_when_reader_completion_exceeds_cleanup_deadline \
    native_worker_retires_after_real_child_rust_oom \
    native_worker_refuses_after_real_child_sqlite_nomem; do
    run_lifecycle_case "$name" "$q2_fixture_file" "$q2_fixture_checksum"
  done
  exit 0
fi

# These opt-in lanes never replay Q512 or the original eleven cases.
if [[ "${1:-}" == caller-cancellation || "${1:-}" == startup-registration-refusal || "${1:-}" == trailing-data || "${1:-}" == partial-terminal-marker ]]; then
  q2_fixture_checksum="$(cksum < "$q2_fixture_file")"
  cp -- "$q2_fixture_file" "$q2_test_fixture_file"
  test "$(cksum < "$q2_test_fixture_file")" = "$q2_fixture_checksum"
  assert_closed_fixture "$q2_test_fixture_file"

  if [[ "${1:-}" == caller-cancellation ]]; then
    cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
      -p grimodex-db --features nir1-c-query-test-seam --bin nir1-c-query-worker
    test -f "$worker_file"
    NIR1_Q2_FIXTURE_PATH="$q2_worker_fixture_path" \
    NIR1_C_QUERY_WORKER_BIN="$worker_path" \
      cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
        -p grimodex-db --lib native_worker_cancels_after_request_admission_and_retires_before_reloan \
        -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
    assert_ignored_test_ran
  elif [[ "${1:-}" == trailing-data ]]; then
    cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
      -p grimodex-db --features nir1-c-query-test-seam --bin nir1-c-query-worker
    test -f "$worker_file"
    NIR1_Q2_FIXTURE_PATH="$q2_worker_fixture_path" \
    NIR1_C_QUERY_WORKER_BIN="$worker_path" \
      cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
        -p grimodex-db --lib native_worker_rejects_committed_q2_frame_with_trailing_data \
        -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
    assert_ignored_test_ran
  elif [[ "${1:-}" == partial-terminal-marker ]]; then
    cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
      -p grimodex-db --features nir1-c-query-test-seam --bin nir1-c-query-worker
    test -f "$worker_file"
    NIR1_Q2_FIXTURE_PATH="$q2_worker_fixture_path" \
    NIR1_C_QUERY_WORKER_BIN="$worker_path" \
      cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
        -p grimodex-db --lib native_worker_rejects_complete_q2_frame_with_partial_terminal_marker \
        -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
    assert_ignored_test_ran
  else
    cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
      -p grimodex-db --bin nir1-c-query-worker
    test -f "$worker_file"
    NIR1_Q2_FIXTURE_PATH="$q2_worker_fixture_path" \
    NIR1_C_QUERY_WORKER_BIN="$worker_path" \
      cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
        -p grimodex-db --lib native_worker_reports_canonical_registration_refusal_before_ready \
        -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
    assert_ignored_test_ran
  fi

  test "$(cksum < "$q2_test_fixture_file")" = "$q2_fixture_checksum"
  assert_closed_fixture "$q2_test_fixture_file"
  test "$(cksum < "$q2_fixture_file")" = "$q2_fixture_checksum"
  assert_closed_fixture "$q2_fixture_file"
  exit 0
fi

cargo run --locked --release --manifest-path src-tauri/Cargo.toml \
  -p grimodex-db --features nir1-material-diagnostics \
  --bin nir1-material-capacity -- \
  fixture "$manifest_path" Q512/R2/A3-eligible-shared "$q512_fixture_builder_path" \
  > "$fixture_dir/q512-fixture-report.json"
grep -Fq '"caseId": "Q512/R2/A3-eligible-shared"' "$fixture_dir/q512-fixture-report.json"
grep -Fq '"diagnosticOnly": true' "$fixture_dir/q512-fixture-report.json"
grep -Fq '"qualifiedMaterials": 164' "$fixture_dir/q512-fixture-report.json"
grep -Fq '"qualifiedRevisions": 1' "$fixture_dir/q512-fixture-report.json"
grep -Fq '"ineligibleCandidates": 0' "$fixture_dir/q512-fixture-report.json"
grep -Fq '"walBytes": 0' "$fixture_dir/q512-fixture-report.json"
grep -Fq '"shmBytes": 0' "$fixture_dir/q512-fixture-report.json"
grep -Fq '"reopenedReadOnly": true' "$fixture_dir/q512-fixture-report.json"
assert_closed_fixture "$q512_fixture_file"

# One admitted finite purpose, not the original normal suite or a capacity probe.
if [[ "${1:-}" == practical-retention ]]; then
  q512_fixture_checksum="$(cksum < "$q512_fixture_file")"
  q512_max_test_fixture_file="$fixture_dir/q512-maximum-worker-input.db"
  for input in "$q512_test_fixture_file" "$q512_max_test_fixture_file"; do
    cp -- "$q512_fixture_file" "$input"
    test "$(cksum < "$input")" = "$q512_fixture_checksum"
    assert_closed_fixture "$input"
  done
  cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --bin nir1-c-query-worker
  test -f "$worker_file"
  # Distinct fresh copies avoid reopening the repetition test's SQLite sidecars.
  NIR1_Q2_FIXTURE_PATH="$q512_test_fixture_file" \
  NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  NIR1_C_QUERY_PRACTICAL_OBSERVE=1 \
    cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
      -p grimodex-db --lib native_worker_practical_retention_q512_30x \
      -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
  assert_ignored_test_ran
  test "$(cksum < "$q512_test_fixture_file")" = "$q512_fixture_checksum"
  test "$(cksum < "$q512_fixture_file")" = "$q512_fixture_checksum"
  assert_closed_fixture "$q512_fixture_file"
  NIR1_Q2_FIXTURE_PATH="$q512_max_test_fixture_file" \
  NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  NIR1_C_QUERY_PRACTICAL_OBSERVE=1 \
    cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
      -p grimodex-db --lib native_worker_returns_canonical_512_a3_eligible_seed_local_graph \
      -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
  assert_ignored_test_ran
  test "$(cksum < "$q512_max_test_fixture_file")" = "$q512_fixture_checksum"
  test "$(cksum < "$q512_fixture_file")" = "$q512_fixture_checksum"
  assert_closed_fixture "$q512_fixture_file"
  # SQLite source inspection may leave owned sidecars; neither input is reused.
  for role in retention maximum; do
    input="$q512_test_fixture_file"
    if [[ "$role" == maximum ]]; then input="$q512_max_test_fixture_file"; fi
    for suffix in -wal -shm -journal; do
      bytes=0
      if [[ -e "$input$suffix" ]]; then bytes="$(wc -c < "$input$suffix")"; fi
      printf 'Native practical input resources: role=%s; suffix=%s; bytes=%s\n' "$role" "$suffix" "$bytes"
    done
  done
  exit 0
fi

q2_fixture_checksum="$(cksum < "$q2_fixture_file")"
q512_fixture_checksum="$(cksum < "$q512_fixture_file")"
cp -- "$q2_fixture_file" "$q2_test_fixture_file"
cp -- "$q2_fixture_file" "$q2_quarantine_test_fixture_file"
cp -- "$q512_fixture_file" "$q512_test_fixture_file"
cp -- "$q512_fixture_file" "$q513_test_fixture_file"
test "$(cksum < "$q2_test_fixture_file")" = "$q2_fixture_checksum"
test "$(cksum < "$q2_quarantine_test_fixture_file")" = "$q2_fixture_checksum"
test "$(cksum < "$q512_test_fixture_file")" = "$q512_fixture_checksum"
test "$(cksum < "$q513_test_fixture_file")" = "$q512_fixture_checksum"
assert_closed_fixture "$q2_test_fixture_file"
assert_closed_fixture "$q2_quarantine_test_fixture_file"
assert_closed_fixture "$q512_test_fixture_file"
assert_closed_fixture "$q513_test_fixture_file"

assert_q512_source_unchanged() {
  test "$(cksum < "$q512_fixture_file")" = "$q512_fixture_checksum"
  assert_closed_fixture "$q512_fixture_file"
}

# Build this executable in a separate default-feature invocation.
cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
  -p grimodex-db --bin nir1-c-query-worker
test -f "$worker_file"

NIR1_Q2_FIXTURE_PATH="$q2_worker_fixture_path" \
NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib native_worker_returns_fixed_q2_frame_from_real_workspace_owner \
    -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
assert_ignored_test_ran

# This test intentionally quarantines process-global worker capacity; keep it in its own process.
NIR1_Q2_FIXTURE_PATH="$q2_quarantine_worker_fixture_path" \
NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib native_worker_quarantines_live_request_writer_after_cleanup_timeout \
    -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
assert_ignored_test_ran

NIR1_Q2_FIXTURE_PATH="$q512_worker_fixture_path" \
NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib native_worker_returns_canonical_512_a3_eligible_seed_local_graph \
    -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
assert_ignored_test_ran
assert_q512_source_unchanged

NIR1_Q2_FIXTURE_PATH="$q513_worker_fixture_path" \
NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib native_worker_refuses_exact_2049_seed_local_unrelated_reverse_index_edges \
    -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
assert_ignored_test_ran
assert_q512_source_unchanged

# Keep the post-commit retirement case separate from ordinary-worker fixtures and runs.
cp -- "$q2_fixture_file" "$q2_postcommit_test_fixture_file"
cp -- "$q2_fixture_file" "$q2_sql_steps_test_fixture_file"
cp -- "$q2_fixture_file" "$q2_boundary_test_fixture_file"
test "$(cksum < "$q2_postcommit_test_fixture_file")" = "$q2_fixture_checksum"
test "$(cksum < "$q2_sql_steps_test_fixture_file")" = "$q2_fixture_checksum"
test "$(cksum < "$q2_boundary_test_fixture_file")" = "$q2_fixture_checksum"
assert_closed_fixture "$q2_postcommit_test_fixture_file"
assert_closed_fixture "$q2_sql_steps_test_fixture_file"
assert_closed_fixture "$q2_boundary_test_fixture_file"

cp -- "$q2_fixture_file" "$q2_post_admission_crash_test_fixture_file"
test "$(cksum < "$q2_post_admission_crash_test_fixture_file")" = "$q2_fixture_checksum"
assert_closed_fixture "$q2_post_admission_crash_test_fixture_file"

cargo build --locked --release --manifest-path src-tauri/Cargo.toml \
  -p grimodex-db --features nir1-c-query-test-seam --bin nir1-c-query-worker
NIR1_Q2_FIXTURE_PATH="$q2_post_admission_crash_worker_fixture_path" \
NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib native_worker_crashes_after_q2_ack_before_frame \
    -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
assert_ignored_test_ran
test "$(cksum < "$q2_post_admission_crash_test_fixture_file")" = "$q2_fixture_checksum"
assert_closed_fixture "$q2_post_admission_crash_test_fixture_file"

NIR1_Q2_FIXTURE_PATH="$q2_sql_steps_worker_fixture_path" \
NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib native_worker_refuses_after_actual_sql_steps_over_cap \
    -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
assert_ignored_test_ran
test "$(cksum < "$q2_sql_steps_test_fixture_file")" = "$q2_fixture_checksum"
assert_closed_fixture "$q2_sql_steps_test_fixture_file"

NIR1_Q2_FIXTURE_PATH="$q2_boundary_worker_fixture_path" \
NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib native_worker_rejects_request_and_frame_length_n_plus_one \
    -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
assert_ignored_test_ran
test "$(cksum < "$q2_boundary_test_fixture_file")" = "$q2_fixture_checksum"
assert_closed_fixture "$q2_boundary_test_fixture_file"

NIR1_Q2_FIXTURE_PATH="$q2_postcommit_worker_fixture_path" \
NIR1_C_QUERY_WORKER_BIN="$worker_path" \
  cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
    -p grimodex-db --lib native_worker_accepts_committed_q2_frame_before_nonzero_exit \
    -- --ignored --nocapture --test-threads=1 2>&1 | tee "$ignored_log"
assert_ignored_test_ran
test "$(cksum < "$q2_postcommit_test_fixture_file")" = "$q2_fixture_checksum"
assert_closed_fixture "$q2_postcommit_test_fixture_file"

cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
  -p grimodex-db --lib malformed_child_frame_rejected_before_view \
  -- --nocapture --test-threads=1
cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
  -p grimodex-db --lib native_region_bounds_request_and_frame \
  -- --nocapture --test-threads=1
cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
  -p grimodex-db --bin nir1-c-query-worker q_s_origins_no_fallback_failed_realloc_and_zero_live_seal \
  -- --nocapture --test-threads=1

# The Native <-> MCP profile lease (grimodex-db `profile_lease`) locks the same
# file from two processes. The lock call differs per OS (flock on Linux and
# macOS, LockFileEx on Windows) and no other job runs these tests on macOS or
# Windows. The test binary is already built above, so this adds only the run.
# A name filter that matches nothing is a success for cargo, so require the
# cross-process cases by name instead of only "some test passed". The output is
# not captured (`--nocapture` is left out) so each `test ... ok` is on one line.
cargo test --locked --release --manifest-path src-tauri/Cargo.toml \
  -p grimodex-db --lib profile_lease:: \
  -- --test-threads=1 2>&1 | tee "$ignored_log"
assert_ignored_test_ran
for lease_test in \
  an_exclusive_lease_in_another_process_blocks_every_other_lease \
  a_shared_lease_in_another_process_blocks_exclusive_but_not_shared \
  leases_held_by_this_process_are_busy_for_another_process \
  a_killed_process_releases_its_lease; do
  grep -Eq "^test profile_lease::tests::${lease_test} \.\.\. ok\$" "$ignored_log"
done

cargo test --locked --release --manifest-path src-tauri/Cargo.toml -p grimodex-db --features nir1-c-query-test-seam --lib narrative_extraction::nir1_graph::tests::cq_avail::a_registered_query_reads_ -- --test-threads=1
