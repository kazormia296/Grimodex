# journey flake（`nir1-scene-scope-projection-acceptance`）の判断記録

対象は PR CI の `Electron product journeys (shard 6/7)` で、最初の journey
`nir1-scene-scope-projection-acceptance`（`electron/scripts/nir1-scene-scope-projection-product-journey.mjs`）が
落ち、同じ shard の残り 6 本が fail-fast でスキップされる flake。調査は 2026-10-28。
証跡は読むだけで、製品 code は変えていない。

## DR-JF-1 `WORKSPACE_SWITCHING` の失敗は製品の欠陥（[precheck] で停止）

- 観測（#747 の run 40519368093、artifact の `operations.jsonl`・`main-diagnostics.json`・DB 断面）:
  - 失敗は `reopen-anchor-move` の matrix の `story-time-order-roundtrip-stays-invalid` の途中。
    `temporal_scene_patch`（storyOn）の後、2 回目の `temporal_scene_patch`（storyOff、
    14:36:10.968〜10.996Z）と、背景の Incremental Freshness の cycle（run `c8f3e018…`、attempt の
    started 10.981Z）が重なった。
  - DB 断面の `narrative_extraction_attempts` に、その attempt の
    `NEX_INCREMENTAL_FRESHNESS_TYPED_SOURCE_CHANGED: 'project:scene-scope-projection:x14-q1-…' changed after evaluation`
    （`failure_code = NEX_INCREMENTAL_FRESHNESS_RETRYABLE`、`retry_disposition = retryable`）が残る。
    評価は storyOff の前の Scope token を読み、publish の transaction で storyOff の後の token と食い違った。
  - 直後（11.005Z）の Main の stderr に
    `[workspace-lifecycle-diag] {"producer":"freshness","cause":"E","boundary":"handoff","state":"recovery-required","owner":"Maintenance",…}`。
  - journey の次の `db_execute`（11.000〜11.020Z）が `WORKSPACE_SWITCHING` で拒否された。
    次の freshness tick が recovery を reconcile し、12.068Z に新しい run、12.112Z に cursor が 137 まで進んだ
    （拒否の窓はおよそ 1.1 秒）。
  - #749 の run 40503140508 の log も同じ位置（`anchor-archive-roundtrip-stays-invalid` の直後）で同じ
    `workspace-lifecycle-diag`（freshness／E／handoff／recovery-required）を出している。
- 仕組み:
  - `grimodex-db` の `run_serialized_cycle_with_control` は、publish の optimistic guard
    （`NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED`／`…_TYPED_SOURCE_CHANGED`／`NEX_SEMANTIC_EPOCH_CHANGED`）
    の食い違いを `requeue_after_failure` で retryable として durable に記録し、そのうえで `Err` を返す。
  - Native の `run_narrative_freshness_cycle_supervised`（`electron/native/grimodex-node/src/lib.rs`）は
    worker の `Err` をすべて「予期しない失敗」として扱い、authority を retire し、permit を recovery へ移す
    （`transfer_to_recovery_diagnosed`）。lifecycle は `RecoveryRequired` になり、
    `resolve_workspace_snapshot` は通常の DB command をすべて `WORKSPACE_SWITCHING` で拒否する。
- 判断: 前景の Scope 系の書込み（temporal／tree／scope の patch）と背景の freshness の publish が数十 ms の窓で
  重なるだけで、接続の retire と workspace 全体の約 1 秒の拒否が起きる。利用者の連続した編集でも起こり得るので、
  journey の待ちの不足ではなく製品の欠陥と判断する。master の Full が通るのは窓に当たらない時間配分のため。
- この依頼の範囲では製品 code（`electron/native`、Rust）を変えないため、ここで [precheck] として止める。

### 選択肢

- A（推奨）: 製品の修正。publish の optimistic guard の食い違いを、crate が retryable として requeue 済みの
  型付きの結果（例えば `IncrementalFreshnessCycleOutcome` の新しい variant、または型付きの error）で返し、
  Native はそれを recovery へ移さず permit を通常どおり release する。文字列の照合で分類しない。
  NIR-1 の lifecycle／owner の判断の委任の範囲内だが、Rust の build と Native の試験が要る。
- B: harness だけの対処。`db_execute` などの helper で `WORKSPACE_SWITCHING` を上限つきで再試行する。
  拒否の窓では全 DB command が落ちるので、`invokeOk` の書込みにも再試行が要り、他の journey の
  switching の検査を覆う恐れがある。欠陥を隠すので単独では勧めない。
- C: journey 側で前景の書込みを freshness の settle の後に限る（storyOff の前に `settleFeed`）。
  CI は安定しやすいが、利用者の欠陥は残り、matrix の他の連続書込みでも同じ窓は開く。A までの暫定に限る。

## DR-JF-2 #748 の `the rejection writes nothing` は別の仕組み（harness の待ちの不足）

- 観測（#748 の run 40501474529 の attempt 1、job 122184506775 の log）: 差分は `runsAll: 90 → 91` だけで、
  `runs`（`default-project`）と `runsForeign` は変わらない。増えた 1 行は 2 つ目の project
  （`createSecondProject` と `treeCreate(second, …)` で作った project）の `narrative_extraction_runs`。
- 仕組み: `runSnapshotChecks` は 2 つ目の project を作った直後に `countRejectionTables` を取る。その project の
  Change Feed を背景の freshness が処理して `freshness-evaluation` の run を作るのが、before と after の間に入った。
  拒否された prepare の書込みではない。workspace の switching とは無関係で、同じ背景 consumer との競合の別の現れ。
- 判断（提案。未実装）: 検査の意味（全 project・全表の件数が変わらない）は保ち、before を取る前に背景の
  consumer を静止させる。2 つの project の `settleFeed`（cursor が head に追いつく）に加え、2 つ目の project の
  現行 epoch の `freshness-evaluation` run がある（idle checkpoint が後から作られない）ことを待つ。
  件数の対象から背景の run を除く案は検査を弱めるので採らない。実 Electron での確認が要るため、
  DR-JF-1 の選択と一緒に進める。

## DR-JF-3 A を採る（2026-10-28、coordinator の決定。NIR-1 の freshness／lifecycle の委任の範囲）

- 範囲: 製品 code は、この欠陥に要る最小限（`grimodex-db` の incremental freshness、Native の freshness cycle の
  body）。新しい送信先、保存範囲の拡大、閾値の緩和、gate の開放、新しい authority は無い。
  `MAX_ATTEMPTS_PER_BATCH`（3）と scheduler の間隔は変えない。
- 信頼境界: 分類の根拠は crate の中の型だけ。publish の 4 つの guard（`…_EDGE_CHANGED`／`…_SOURCE_CHANGED`／
  `…_TYPED_SOURCE_CHANGED`／`NEX_SEMANTIC_EPOCH_CHANGED`）が crate 内の非公開型 `PublishGuardConflict` を作る。
  cycle は、`requeue_after_failure` の transaction が commit して結果が `Retryable` のときに限り、
  公開型 `IncrementalFreshnessCycleRequeued` の `Err` を返す。この型の field は非公開で、構築できるのは
  crate だけ。Native は `downcast_ref` で型を見るだけで、message の文字列では分類しない。
- 型付きの結果を `Err` のままにした理由: cycle は完了していないので、liveness の capability
  （`SuccessfulIncrementalFreshnessCycle`）を作らない契約を保つ。`IncrementalFreshnessCycleOutcome` に
  `Ok` の variant を足すと、liveness の wrapper が requeue された cycle に capability を作ってしまう。
  message は guard の元の文言のまま（既存の文字列の試験とログは変わらない）。

## DR-JF-4 owner／lifecycle の matrix（変わるのは requeue の分類だけ。上限の行は DR-JF-9 で 2 行に分けた）

| 状況                                                               | crate の返り値                            | Native の body                                                                                         | supervised の permit                                              | authority | lifecycle        | 通常の DB             |
| ------------------------------------------------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | --------- | ---------------- | --------------------- |
| 成功（Processed／Idle／Held）                                      | `Ok`                                      | 従来どおり（heartbeat、cutover）                                                                       | `mark_joined`→`release`                                           | 維持      | Ready            | 可                    |
| guard の競合、requeue が `Retryable`                               | `Err(IncrementalFreshnessCycleRequeued)`  | **新**: `Ok(Some({"hasMore":true,"requeued":true,…}))`。heartbeat／cutover はしない                    | `mark_joined`→`release`（**新**。従来は retire→recovery）         | 維持      | Ready            | 可                    |
| guard の競合、requeue が `ContendedRunClosed`（上限、**DR-JF-9**） | `Err(IncrementalFreshnessCycleContended)` | **新**: `Ok(Some({"hasMore":false,"contended":true,"runClosed":true,…}))`。heartbeat／cutover はしない | `mark_joined`→`release`（**新**。DR-JF-9 の前は retire→recovery） | 維持      | Ready            | 可                    |
| 競合以外で requeue が `Terminal`（再試行の上限）                   | 元の `Err`                                | 従来どおり `Err`                                                                                       | 従来どおり retire→`transfer_to_recovery`                          | retire    | RecoveryRequired | `WORKSPACE_SWITCHING` |
| guard の競合、requeue が `NotApplied`（attempt が running でない） | 元の `Err`                                | 従来どおり                                                                                             | 従来どおり recovery                                               | retire    | RecoveryRequired | 拒否                  |
| requeue 自体の失敗（lease lost など）                              | requeue の `Err`                          | 従来どおり                                                                                             | 従来どおり recovery                                               | retire    | RecoveryRequired | 拒否                  |
| evaluation の失敗、lifecycle の停止、他の publish の失敗           | 元の `Err`                                | 従来どおり                                                                                             | 従来どおり recovery                                               | retire    | RecoveryRequired | 拒否                  |
| panic／JoinError                                                   | —                                         | —                                                                                                      | 従来どおり recovery                                               | retire    | RecoveryRequired | 拒否                  |

- `hasMore: true` で Main の scheduler は `BACKLOG_DELAY_MS`（10 ms）後に次の cycle を予約する。次の cycle は
  同じ Run の reservation を `resume_active_batch_in_tx` で再開し、publish して cursor を進める（cursor は止まらない）。
  CI の held-freshness の観測は `quiescenceState` が無い結果を receipt にしない（recovery の結果と同じ扱い）。
- 他の呼び出し元: `run_incremental_freshness_cycle*` の製品の呼び出し元は Native の
  `run_narrative_freshness_cycle_body` だけ（supervised と test 用の inner の両方がここを通る）。
  `narrative_maintenance.rs`、`nir1_prepared_request.rs` と crate 内の呼び出しは試験で、`Err` の Display が
  変わらないので影響しない。Tauri shell と MCP は呼ばない。
- 試験用の seam: `publish_race_for_test`（evaluation の後、publish の transaction の前に 1 回だけ hook を呼ぶ。
  `Database` の address で引く）は `cfg(any(test, feature = "workspace-maintenance-test-support"))` だけで
  compile される。この feature は grimodex-node の dev-dependency でだけ有効で、N-API の build と release には入らない。

## DR-JF-5 代替案 B／C を採らない理由

- B（harness で `WORKSPACE_SWITCHING` を再試行）: 拒否の窓では全 DB command が落ちるので、`invokeOk` の書込みにも
  再試行が要り、他の journey の switching の検査を覆う。利用者の欠陥が残る。coordinator も不採用。
- C（journey で書込みを settle の後に限る）: 利用者の欠陥が残り、journey の並行性の網羅が減る。
- #748 は DR-JF-2 のとおり journey 側で直す。`countRejectionTablesWhenQuiescent` が、関係する project の
  Freshness Feed の settle（cursor が head 以上、active run なし）と、件数が `BACKGROUND_QUIESCENCE_STABLE_MS`
  （2.5 s。scheduler の idle poll 1 s の 2 回分超）変わらないことを待ってから before を取る。比較（全 project・全表）と
  after の取り方は変えない。上限 60 s で待ちきれなければ失敗する（件数を取らない）。

## DR-JF-6 同じ journey の toast の click timeout も harness 側で直す

- 観測: 実機の直す前の確認（disk 上の一時 dir、4 CPU 固定、負荷 2）で 6 回中 5 回、`prepare-ui-input` の
  `detail-tab-details` の click が 30 s の timeout になった。Playwright の call log では、関係を追加した後の
  success toast（sonner、右下、4 s）が pointer event を受けていた。click の再試行で pointer が toast の上に
  留まると sonner は timer を止めるので、toast は消えない。続行計画に記録された同じ journey の flake
  （「トーストが pointer event を奪う click timeout」）と同じ。
- 判断: shard 6 の fail-fast を減らす目的の範囲として、journey 側で直す。click の前に pointer を (0, 0) へ移し、
  `[data-sonner-toast]` が全部消えるのを待つ（上限 `TOAST_CLEAR_TIMEOUT_MS` = 15 s）。click の対象と、その後の
  検査は変えない。製品の toast の表示と時間は変えない。

## DR-JF-7 確認の結果（2026-10-28）

- Rust の決定的な再現（`publish_race_for_test` の hook で、評価と publish の間に前景の書込みを入れる）:
  - 修正前: crate の 3 試験（SOURCE と TYPED_SOURCE の競合、上限到達）が失敗した。TYPED の試験の失敗の文言は CI と
    同じ `NEX_INCREMENTAL_FRESHNESS_TYPED_SOURCE_CHANGED: 'project:scene-scope-projection:…'`。
    Native の 2 試験は `freshness-recovery-required` の結果で失敗した。
  - 修正後: 全部通る。変異（Native の分類の削除、crate の分類の削除、`Retryable` の条件の削除、guard の型の
    条件の削除）は、それぞれ該当の試験が検出した。
- 実 Electron（`scripts/local-ci-xvfb.mjs` を host の namespace で起動。Wayland、D-Bus、proxy の変数は除き、
  `unshare` は使わない。起動前に利用者の X0／X1 以外の Xvfb が無いことを毎回確かめ、timeout は pid 指定）:
  - 修正前（master の `.node` と master の journey）:
    - tmpfs の一時 dir では 13 回とも本体は 29 step 通った。publish の競合は 0 件（DB の断面で数えた）で、
      手元の速さでは窓に当たらない。判定は、この環境の private bus の atspi の警告で落ちたが、これは環境の雑音。
    - disk の一時 dir、4 CPU 固定、負荷 2 では 6 回中 6 回失敗した。5 回は toast の click timeout（DR-JF-6）、
      1 回は #748 と同じ `the rejection writes nothing`（`runsAll` 105→106）。
  - 修正後（修正版の `.node` と修正版の journey）: disk の一時 dir、4 CPU 固定、負荷 2 で **10 回連続で passed**
    （29 step。stderr の判定も clean。1 回 214〜258 s）。
- `WORKSPACE_SWITCHING` そのものは手元の実機で再現できなかった。この経路の確認は Rust の決定的な試験に依る。
- 観測（範囲外）: 手元の 13 回中 3 回、終了中（`Debugger ending` の後）に `automatic-maintenance` の
  handoff が recovery へ移った（直前の attempt は `NEX_VALIDATION_TERMINATED:foreground-preempted`）。
  終了中のため journey は落ちていない。freshness とは別の経路なので、この変更では扱わない。

## DR-JF-8 独立レビュー（Opus）の指摘への対応（2026-10-28）

- P2-1（試験の不足）: EDGE の再宣言と producer Epoch の変更を hook で起こし、どちらも型付きの requeue になり、
  次の cycle が同じ range を publish する試験を足した。別の owner が attempt を終えた後の競合（`NotApplied`）は
  requeue にならない（recovery 側に残る）試験も足した。レビュアーの変異 A（EDGE／EPOCH の guard を型の無い
  `anyhow!` に戻す、`NotApplied` を `Retryable` として返す）は、組合せでも各部分の単独でも、対応する試験が落ちる。
- P3-1（context の鎖）: `downcast_ref` は context の鎖を辿るので、分類は最外層の error の型だけを見る
  （`is_publish_guard_race`）。`NEX_DB_TRANSACTION_CLEANUP_UNPROVEN` などの context で包まれた guard の error は、
  従来どおり recovery へ移る。
- P3-2（残余）: 前景の書込みが続き、同じ batch の競合が `MAX_ATTEMPTS_PER_BATCH`（3）回目に達すると、
  従来どおり `NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED` → retire → recovery になり、約 1 s の
  `WORKSPACE_SWITCHING` が起きる。この変更で頻度は下がるが、無くならない。「競合による exhaustion を retire の
  無い terminal にするか」は別の判断として残す（この変更では code を変えない）。**2026-11-08：DR-JF-9 で閉じた**
  （競合による上限は、run を `NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED` で閉じ、retire しない）。
- P3-3（revalidation の非対称）: requeue の早期 return は `revalidate_narrative_workspace_after_cycle` を通らない。
  workspace の切替と重なると、旧 authority の `projectId`／`runId` と `hasMore: true` が返り、10 ms 後に新しい
  authority で cycle が 1 回走る。requeue は旧 authority に永続化済みで、追加の cycle は新しい authority を読むだけ
  なので無害。成功の経路が切替時に `None` を返すのとは非対称。code のコメントに書いた。
- P3-4（試験の hook の残留）: `publish_race_for_test::arm` は RAII の guard（`ArmedPublishRace`）を返し、Drop で
  hook を必ず消す（試験の panic でも残らない。mutex の poison も無視して消す）。Drop を外す変異は試験が検出する。

## DR-JF-9 publish の guard の競合による上限は、run を閉じて retire しない（2026-11-08。NIR-1 の freshness／lifecycle の委任の範囲）

起案（read-only）は `design-notes/db-connection-2026-11-07/dr-jf-9-draft.md`、原因の調査は同 dir の
`recovery-required-triage.md`。DR-JF-8 の P3-2（残余）を閉じる。ユーザーが NIR-1 の lifecycle の技術判断として
事前に委任した範囲で、integrator が決め、mutation の前にここへ記録した（個別の承認ではない）。

### 不具合（確認済みの事実）

- 保存を約 100 ms より短い間隔で続けると、同じ batch の publish が guard の競合で 3 回続く（`MAX_ATTEMPTS_PER_BATCH`）。
  3 回目は `RETRY_EXHAUSTED`（terminal）になり、cycle は guard の元の `Err` を返す。
- 結果は 2 つ。(1) Native が接続を retire して recovery に進み、約 1 s、すべての DB 操作が拒否される
  （`WORKSPACE_SWITCHING`）。(2) run が `failed`／`terminal_reason_code = NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED`
  になる。cursor は予約を残して lease だけ外し（dead-letter）、予約は `Idle`、選択もこの project を外す。
  契約（`narrative-run-kind-policy` の `cursorAfterExhaustion: reserved-lease-free`／`schedulerAfterExhaustion:
idle-until-new-semantic-epoch`）のとおり、新しい Semantic Epoch まで止まる。recovery は接続を開き直すだけで
  freshness の run には触れないので、書込みが止んでも追いつかない。

### 判断

3 回目の guard の競合では、同じ immediate tx の中で次を行う。

- attempt：`failed`、新しい code `NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED`、`retry_disposition = 'terminal'`、
  `next_attempt_at = NULL`。task：`failed`。run：`failed`、`terminal_reason_code` も同じ code。
- cursor：lease を外して `last_error` を記録した後、`release_cursor_reservation_in_tx` で予約を **ack せずに**返す
  （`acknowledged_through_sequence` は動かさない。範囲は飛ばさない）。次の tick が新しい run を作り、同じ範囲を
  もう一度評価する（attempt_count は 0 から）。
- crate は型付きの結果 `Err(IncrementalFreshnessCycleContended)` を返す。`…Requeued`（同じ run が同じ範囲を再開する
  という意味を DR-JF-3 で固定）とは別の公開型にする。field は非公開で、tx の commit の後に crate だけが作る。
  Native は `downcast_ref` で型だけを見て分類し、`Ok(Some({"hasMore": false, "contended": true, "runClosed": true,
"projectId", "runId", "throughSequenceInclusive"}))` を返す。supervised の permit は通常どおり
  `mark_joined`→`release` で、retire も recovery もしない。
- 条件は 4 つが揃ったときだけ：`attempt_count >= MAX_ATTEMPTS_PER_BATCH`、`is_publish_guard_race(error)`
  （最外層の型だけ。P3-1 を保つ）、`!batch.idle_checkpoint`、**前景の書込みがあった証拠**（下記）。
- 前景の書込みの証拠（2026-11-08 の独立レビューの major 指摘への対応）：評価の token と publish の token は別の関数なので、
  両者が決定的に食い違う不具合があると、書込みが無くても約 1 s に 1 run が無限に閉じて増える（以前は 3 回で dead-letter
  になって表に出ていた）。数の上限 K（新しい閾値）は置かず、「前景の書込みがあった証拠」を条件にした。
  - 証拠は、その project の Change Feed の head（`MAX(canonical_sequence)`）が、**この attempt を claim した時点**より進んでいること。
    claim の tx で head を読んで `ClaimedBatch.feed_head_at_claim` に持ち、`requeue_after_failure` の tx で今の head と比べる。
    評価は claim の後に始まるので、head が進んでいれば、前景の保存がこの attempt の間に commit されている。
    前景の保存が guard の source を変えるときは、同じ tx で Feed の event も commit するので、本物の競合なら必ず head が進む。
  - 予約（run の作成）時の head でなく attempt ごとの claim 時の head にした理由：run の予約時の値は attempt をまたいで
    持てず（各 attempt は別の cycle で、永続の置き場が要る）、持てたとしても、前の attempt の間の書込みを最後の attempt の
    証拠に数えてしまう。attempt ごとの値は永続化が要らず、証拠がその attempt の窓に限られる。
  - 証拠が無い（head が進んでいない）3 回目の競合は、従来の経路（`RETRY_EXHAUSTED`、retire→recovery、dead-letter）に進む。
    決定的な食い違いは、今と同じく表に出る。
  - **Change Feed を進めない書込み**（producer の edge の宣言のし直し、producer Epoch の変更など）が guard の source を変える
    場合は、証拠が無いので従来の経路に落ちるだけで、DR-JF-9 の前より悪くはならない。
  - 結果として、閉じる run の数は前景の Feed event の数で抑えられる（1 つの run を閉じるには、最後の attempt の間に新しい
    Feed event が 1 つ要る。書込みが無ければ閉じない）。
- `hasMore: false`：競合が続いている証拠なので、既存の idle poll（1 s）まで待つ。保存のたびの wake があれば 10 ms で走る。
  前景との Mutex の取り合いを減らす。正しさは `hasMore: true` でも同じで、違いは負荷だけ。
- 変えないもの：`MAX_ATTEMPTS_PER_BATCH`（3）と scheduler の定数（DR-JF-3 を保つ）。競合以外の terminal
  （評価の失敗、lifecycle の停止、非 guard の publish の失敗、context で包まれた guard）、`NotApplied`、requeue 自体の失敗、
  panic と JoinError は従来どおり元の `Err` で retire→recovery。評価の失敗による枯渇は dead-letter（`RETRY_EXHAUSTED`）のまま。
- 例 (b)（batch をそのまま残す）は採らない：dead-letter のままなら上の止まりと同じで、queued のままなら 4 回目の
  claim を許し `MAX_ATTEMPTS_PER_BATCH` の意味を変える。backoff の導入と tx 内の再評価は統合者の判断で採らない（DR-JF-3）。
- 「前の attempt もすべて競合だったときだけ閉じる」条件は採らない：`RETRYABLE` の code からは前の原因を区別できず、
  混ざった場合も新しい run が 3 回の予算を持ち、決定的な失敗ならそこで dead-letter になるだけで害は無い。

### 信頼境界（脅威モデルの改訂は無い）

- 新しい actor・入口・送信先・権限・保存範囲は無い。分類の根拠は crate の非公開型 `PublishGuardConflict` だけ
  （DR-JF-3 と同じ境界の中）。renderer の入力、IPC、preload、Main の契約には触れない。Main は `hasMore` だけを読み、
  増えた JSON の field は無視する。
- 保存するのは既存の run／task／attempt の行だけで、`error_message` は guard の元の文言（source の identity）。
  今の retryable の attempt と同じで、本文は入らない。
- 動作契約 `narrative-run-kind-policy`（`retryPolicy`）と `narrative-failure-policy` に項目を足す。これは freshness の
  終了処理の技術判断で、NIR-1 の lifecycle の委任の範囲内と考える。閾値・Gold・gate・製品公開・製品認可は変えない。
- 安全性：guard は publish の tx の中で書く前に返り、`with_immediate_transaction` が ROLLBACK する。ROLLBACK が
  証明できないと `NEX_DB_TRANSACTION_CLEANUP_UNPROVEN` で包まれて `is_publish_guard_race` が偽になり、recovery に残る。
  3 回目の後の接続の状態は 1・2 回目と同じ（DR-JF-3 で既に retire していない）。requeue の tx は task の lease を
  `lease_owner` で、cursor を予約の identity で照合する。照合に失敗すると LEASE_LOST／STALE の `Err` になり、
  tx は rollback されて従来どおり recovery に進む。

### owner／lifecycle の matrix（GDX-PRECHECK-001。変わるのは DR-JF-4 の 1 行だけ）

DR-JF-4 の matrix を更新した（上限の行を「競合で上限」と「競合以外で上限」に分けた）。他の行は変わらない。
entry／retry／reentrant の経路は、Native の `run_narrative_freshness_cycle_body` が唯一の製品の呼び出し元で、
scheduler は single-flight。新しい tick は前の cycle が返った後にだけ予約される。

| 段                  | 内容                                                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| admission           | 通常の permit。閉じ方は変わらない                                                                                            |
| active handle       | crate の cycle が接続を持つ。tx は 1 本（requeue と同じ immediate tx）で commit か rollback                                  |
| 取消・bounded wait  | cycle の control は変えない。tx が失敗すれば従来の `Err`                                                                     |
| 終了の証拠          | tx の commit（run `failed`、cursor の予約が NULL）。型付きの `Err` は commit の後にだけ作る                                  |
| permit              | `mark_joined`→`release`（retire しない）                                                                                     |
| 永続の再起動の状態  | run `failed`／`PUBLISH_CONTENDED`。cursor は予約が無く、`acknowledged` は変わらない。再起動後も次の tick が新しい run を作る |
| 競合以外の terminal | 従来どおり retire→recovery（DR-JF-4 の他の行）                                                                               |

### liveness と行の増え方

- 書込みが続く間：DB の操作は拒否されない。run は、3 回目の attempt の間に Feed が進んだ競合ごとに 1 つ閉じて作り直される。cursor は進まない。遅れは
  読み手に見える（eligibility の pending は cursor と head の差を読む）。古い結果を新しいと偽らない。
- 書込みが止んだ後：guard が食い違うのは、評価の読みから publish の tx までの間に source・edge・producer Epoch が変わった
  ときだけ。止んだ後に評価を始めた attempt は競合せず、publish して cursor を進める。競合以外の失敗が無ければ追いつく。
- 行：1 run あたり run 1・task 1・attempt 3。閉じる run は Feed の head が進んだ競合に限られる（書込みが無ければ閉じず、
  従来の dead-letter に進んで表に出る）ので、閉じた run の数は前景の Feed event の数以下で、change event の増え方の
  定数倍。掃除は project の削除だけ（既存の性質）。
- project の順序（独立レビューの minor 指摘への対応）：予約の選択（`select_next_project` と hold 付きの複製の 2 つ目の問合せ）は、
  project ごとの最古の未処理の連番だけで順位を決めていたので、cursor が遅れている project が毎回先に選ばれ、競合が続く間
  他の project が飢える（以前は dead-letter でその project が選択から外れていた）。順位の先頭に cursor の `updated_at`
  （最後に処理した時刻。cursor が無い project は最優先）を足した。競合で閉じた project は予約の解除で `updated_at` が
  新しくなるので後回しになり、他の project が先に進む。同順位は従来の連番・project id。順位の変更はこの 2 つの問合せだけで、
  active な予約の選択（1 つ目の問合せ）は変えない。
- liveness の capability は作らない（競合が長く続くと cutover の liveness は requeue の時と同じく古いまま。既存の性質）。
- `revalidate_narrative_workspace_after_cycle` を通らない非対称は requeue と同じ（DR-JF-8 の P3-3）。コード中のコメントに書いた。

### 起案の文面とコードの食い違い

- 起案は failure policy の行に `nextAttemptPolicy: release-and-reprocess-under-new-run` を置くとしたが、
  `validate-execution-state-authority.mjs` は「retryable でない項目の `nextAttemptPolicy` は `none`」を要求する
  （C2-01 の不変条件：`next_attempt_at` は retryable のときだけ）。コードを正とし、`backoffPolicy: none`、
  `nextAttemptPolicy: none` にした。「新しい run で再処理する」は run-kind policy の `retryPolicy` 側に書く。

### 追加で調べたこと（実装はしない）

すでに dead-letter になっている project（`terminal_reason_code = NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED`）について。

- 動かし直すべきか：**動かし直すべきだが、この PR では実装しない**。統合者の判断（レビューの推奨どおり）：**M1 を、この PR が
  merge された後の別の PR で入れる。判別は substr の比較か ESCAPE 付きの LIKE で行う（`_` と `%` を含む接頭辞を LIKE の
  ワイルドカードとして誤判定しない）。条件は、最後の attempt が terminal、cursor がその run を予約している、epoch が現行と
  同じ。M2 は採らない。**
  - 理由：原因が前景の書込みとの一時的な競合で、書込みが止んでも追いつかない状態が新しい Epoch（復元・migration など）まで
    続く。release は ack しないので範囲は飛ばさず、新しい run が同じ範囲を計算し直すだけで、データは失われない。
  - 実装しない理由：閉じた run の再開は、`cursorAfterExhaustion`／`schedulerAfterExhaustion` の契約（dead-letter は
    新しい Epoch まで Idle）を変えるか、persist 済みの利用者 DB の行を書き換える（migration）かのどちらかで、
    どちらも製品の挙動と既存データの扱いを変える。
- 見分けられるか：**見分けられる（高い確度）**。
  - 競合による枯渇では、最後の attempt（`retry_disposition = 'terminal'`、`failure_code = RETRY_EXHAUSTED`）の
    `error_message` は guard の元の文言のまま（`requeue_after_failure` が `format!("{error:#}")` を記録する）。
    4 つの guard の文言は、いずれも次の接頭辞で始まる（grep で、他の場所が作る文言ではないことを確認した）。
    `NEX_INCREMENTAL_FRESHNESS_EDGE_CHANGED:`、`NEX_INCREMENTAL_FRESHNESS_SOURCE_CHANGED:`、
    `NEX_INCREMENTAL_FRESHNESS_TYPED_SOURCE_CHANGED:`、`NEX_SEMANTIC_EPOCH_CHANGED:`。
    run の `terminal_reason_code` は `RETRY_EXHAUSTED` だけで、原因の区別が無い。task の `error_message` と
    cursor の `last_error` にも同じ文言が残る。
  - 判別の SQL（案）：`narrative_extraction_runs`（`status = 'failed'` かつ `terminal_reason_code =
'NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED'`、freshness の run kind）→ その task の最後の attempt の
    `error_message` が上の 4 つの接頭辞のどれか。context で包まれた guard（`NEX_DB_TRANSACTION_CLEANUP_UNPROVEN: …`）と、
    interrupted の枯渇（`incremental Freshness worker was interrupted and exhausted its retry budget`）は
    接頭辞が違うので含まれない（保守側）。
  - 限界：前の 2 回が評価の失敗で、最後だけ競合だった run も競合に数える。これは新しい挙動と同じ扱いで（上の「採らない」）、
    再開しても新しい run が決定的な失敗で再び dead-letter になるだけ（有界）。
- 安全な移行の案（どれも別の判断・別の PR）：
  - 案 M1（1 回だけ release する移行）：schema の migration で、上の判別に当たり、cursor がその run の予約を持つ行だけ
    `release_cursor_reservation` と同じ更新（`active_run_id`・`semantic_epoch_id`・`reserved_through_sequence`・lease を
    NULL、`acknowledged` は不変）をする。閉じた run は `failed`／`RETRY_EXHAUSTED` のまま残す（履歴は変えない）。
    契約（`runtime が dead-letter を保持する`）は変えず、既存の DB の状態だけを直す。migration は 1 回だけ走り、
    決定的な失敗の project は新しい run が 1 回だけ再び dead-letter になる。
  - 案 M2（予約時の自己修復。**採らない**）：`reserve_or_resume_batch_in_tx` の dead-letter の分岐で、判別に当たれば `_` の分岐と同じ解除を
    して新しい run を作る。移行が要らず、後から現れた dead-letter も直るが、`select_next_project` の 2 つの SQL も
    同じ判別に揃える必要があり、契約の `schedulerAfterExhaustion` の文言を変える。新しい code が入った後は、
    競合の枯渇はもう dead-letter を作らないので、M2 は既存の行のためだけの恒久の分岐になる。M1 のほうが小さい。
  - 案 M3（何もしない）：新しい Epoch（復元・migration・Epoch の rotation）で回復する。freshness が古いまま残る期間が不定。
  - 採用は M1（別の PR）。判別の条件は、(1) 最後の attempt が `terminal` で上の 4 つの接頭辞の `error_message`、(2) cursor が
    その run を予約している（`active_run_id = run.id`、`reserved_through_sequence` が一致）、(3) 予約の `semantic_epoch_id` が
    project の現行の Epoch と同じ（古い Epoch の予約は既存の経路が解除する）。接頭辞の比較は `substr(error_message, 1, length(prefix)) = prefix`
    か `LIKE prefix || '%' ESCAPE '\\'`。実装の前に、利用者の DB の実数（`RETRY_EXHAUSTED` の freshness run の数と、その判別に当たる数）を
    確かめ、migration の番号と `schema-contract.json` の更新が要ることを見込む。

### M1 の実装（2026-11-08。DR-JF-9 の追補。判断の ID は DR-JF-9 のまま。NIR-1 の freshness／lifecycle の委任の範囲）

上の「追加で調べたこと」で採用した M1 を、#828 の merge（master `5344067d`）の後の別の PR で実装した。#828 は新しい
dead-letter を作らなくしたが、すでに `NEX_INCREMENTAL_FRESHNESS_RETRY_EXHAUSTED` で止まった利用者の project は
新しい Semantic Epoch まで止まったままだった。M2（予約時の自己修復）は採らない（上のとおり）。

**判断**

- 置き場：`grimodex-db` の migration（`migrate.rs` の `release_contended_freshness_exhaustions_v45`）。
  **SCHEMA 44→45**。DDL は無く、物理の checkpoint の形は 44 と同じ（`has_current_schema_checkpoint_invariants` の版の固定だけを 45 にした）。
  版を上げる理由：現在の版の open は read-only の fast path で書き込まず、migration は版が上がるときにだけ 1 回走る。
  `schema_data_migrations` の marker は使わない（条件に当たる行が無くなれば 2 回目は何も当たらない冪等な更新で、marker の
  namespace と import の検査を広げないため）。
- 走らせる場所は 2 つで、どちらも `user_version` の stamp と同じ transaction／savepoint の中：
  (1) 直前の版（44）の marker だけを進める finalize（`try_finalize_previous_schema_without_wait`。`BEGIN IMMEDIATE` の中）、
  (2) 完全な migration（`migrate_impl`。C2-ZB の savepoint の中、checkpoint の検査と stamp の前）。**`current < 45` のときだけ**走らせる
  （`migrate_for_restore_preflight`〔force_full〕や、supervisor の「現在版だが invariant が欠けた」経路は 45 の DB でも完全な pass を通り、
  その copy がそのまま live になる。版で絞らないと、45 の build が作った dead-letter まで解く。2026-11-08 のレビューの major 指摘）。
  現在の版（45）の open は、fast path も完全な pass も走らない。45 の build が作る dead-letter（Feed の証拠が無い guard の競合、決定的な食い違い）は表に出たまま残す。
  finalize が他の writer と競合して Busy のときは、`user_version` は 44 のまま、次の open が同じ手順をやり直す（stamp と release は一緒に commit か rollback）。
- 判別の条件（すべて満たすときだけ。レビュー〔Opus〕の注意点どおり）：
  1. cursor が Freshness consumer のもので、run を予約していて（`active_run_id`、`reserved_through_sequence`、`semantic_epoch_id` が非 NULL）、lease が無い。
  2. 予約の Epoch が project の現行の Epoch（`epoch_number` 最大）と同じ。古い Epoch の予約は、既存の予約の経路が解除して再生する。
  3. その run が同じ project・同じ Epoch の `freshness-evaluation` で、`failed`／`terminal_reason_code = RETRY_EXHAUSTED`。
  4. その run の failed task の**最後の attempt**（`attempt_number` 最大）が `failed`／`retry_disposition = 'terminal'`／
     `failure_code = RETRY_EXHAUSTED`、かつ `error_message` が 4 つの guard の文言（`EDGE_CHANGED: `、`SOURCE_CHANGED: `、
     `TYPED_SOURCE_CHANGED: `、`NEX_SEMANTIC_EPOCH_CHANGED: Edge producer Epoch changed before publication`）のどれかで**始まる**。
     比較は `substr(error_message, 1, length(prefix)) = prefix`（`LIKE` は使わない。`_` がワイルドカードで、`LIKE` は ASCII の大文字小文字も区別しない）。
     接頭辞は `incremental_freshness.rs` の定数 `PUBLISH_GUARD_MESSAGE_PREFIXES` で、4 つの guard はその定数から文言を作る
     （migration と guard の文言が食い違わない。文言を変えたら定数が変わり、試験が guard の出力との一致を見る）。
     context で包まれた guard（`NEX_DB_TRANSACTION_CLEANUP_UNPROVEN: …`）、interrupted の枯渇、評価の失敗などの競合以外の dead-letter は接頭辞が違うので残る。
- 更新：条件に当たる cursor の `semantic_epoch_id`・`reserved_through_sequence`・`active_run_id`・`lease_owner`・`lease_expires_at` を NULL にし、
  `updated_at` を今にする（`release_cursor_reservation_in_tx` と同じ。`acknowledged_through_sequence` は動かさないので範囲は飛ばさない。
  `last_error` も残す。DR-JF-9 本体の競合の close と同じ形）。次の tick が新しい run を作り、同じ範囲を計算し直す
  （`updated_at` が新しいので、他の project の後に回る）。**run・task・attempt の行は変えず、terminal のまま残す**。

**変える行の範囲と、戻せないことの影響（利用者の DB の行を書き換える移行）**

- 書くのは `narrative_change_cursors` の、条件に当たる Freshness consumer の行の予約の列（上の 6 列）だけ。
  `narrative_extraction_runs`／`tasks`／`attempts`、Change Feed、dependency edge、本文・Codex・設定など、利用者の著作と
  canonical な状態には一切触れない。cursor の予約は rebuildable な Freshness の作業状態で、解いても失うのは「予約している」という
  事実だけ（run の id と通し番号の範囲は残った run・attempt の行から分かる）。
- migration は解く前の値を別に保存しないので、**この更新を元に戻すことはできない**。戻す必要は無い：解いた状態は
  「その範囲を ack していない、予約の無い cursor」で、通常の運用の状態と同じ。解いた後に決定的な失敗が続く project は、新しい run が
  3 回の attempt の後に再び dead-letter になるだけ（有界で、1 回）。
- 版は 45 に上がるので、45 を stamp した DB を 44 以前の build で開くことはできない（既存の migration と同じ downgrade 非対応）。
  版が 45 未満の backup を restore した DB は、restore の preflight の完全な migration（その copy が live になる）で、もう一度この更新が当たる。
  45 の DB の restore preflight や invariant 修復の完全な pass は解かない（`current < 45` の条件。試験で固定）。
- 限界（上の「見分けられるか」と同じ）：DR-JF-9 の本体が使う「attempt の間に Feed が進んだ」証拠は、過去の行からは再構成できない。
  そのため、guard の文言で終わった dead-letter は、決定的な食い違いのものも解く。再開しても、決定的な失敗なら新しい run が
  3 回で再び dead-letter になる（有界。1 project につき 1 回）。**費用がある**：その再 dead-letter は DR-JF-4 の matrix の
  競合以外の上限の行と同じ retire→recovery で、約 1 s の `WORKSPACE_SWITCHING` による DB 操作の拒否が 1 回起きる。
  前の 2 回が評価の失敗で最後だけ競合だった run も同様。この費用は、解かないまま止まり続けることと比べて許容する（1 回で終わる）。
- 利用者の DB の実数（`RETRY_EXHAUSTED` の freshness run の数と判別に当たる数）は、利用者の DB を読まない方針なので確かめていない。
  代わりに、migration は解いた件数を `tracing`（`narrative.migrate`）に出す。

**信頼境界（脅威モデルの改訂は無い）**

- 新しい actor・入口・送信先・権限・保存範囲は無い。renderer の入力、IPC、preload、Main、N-API の契約は変えない。
  migration は Native が開く自分の workspace の DB だけを読み書きする。秘密・データの送信は無い。
- 動作契約（`narrative-run-kind-policy` の `cursorAfterExhaustion: reserved-lease-free`／`schedulerAfterExhaustion:
idle-until-new-semantic-epoch`、`narrative-failure-policy`）は変えない。契約が dead-letter を保持する規則は新しい run には
  そのまま適用され、解くのは「契約の前の挙動で作られた、競合が原因の dead-letter」の既存の行だけ。閾値・Gold・gate・製品公開・製品認可・新しい契約の authority は変えない。
- owner／lifecycle：新しい非同期・subprocess・背景の経路は無い。migration は workspace の open の中で同期的に走り、
  transaction（`BEGIN IMMEDIATE` か完全な migration の savepoint）が commit か rollback で閉じる（DR-JF-9 の matrix の「競合以外の terminal」の行と、他の経路は変わらない）。

**試験**（`incremental_freshness.rs` の `contention_release`）：競合が原因の枯渇は解かれ、run・task・attempt が不変で、次の cycle が同じ範囲を追いつく／
4 つの接頭辞のすべて／競合以外（評価の失敗、interrupted、context で包まれた guard、`_` と大文字小文字のワイルドカードの誤一致、
先頭の空白、文中の guard 文言、空・NULL の message）は残る／最後でない attempt の guard 文言は数えない／Epoch が違う・lease あり・
最後の attempt が terminal でない・別の code・別の理由で終わった run・retryable な run・予約を返し済みの run は触らない／
実際の guard（source・edge・producer Epoch）が cycle に保存させた文言が解かれる／
44→45 の marker だけの step と完全な migration の両方で解いて stamp する／stamp が失敗したら release も rollback され、次の open がやり直す／
現在の版の open と、45 の DB の restore preflight の完全な pass は解かない／45 未満の restore preflight は解く。

## DR-JF-10 `chat-stream-codex-switch` の flake は stream の時間依存（試験側で明示の合図に直す。2026-11-08）

### 症状と原因（確認済みの事実）

- master の Full 42448787760（head `4f230e8c`）の shard 3 で `chat-stream-codex-switch` が 1 回落ち、同じ候補の Full
  42451622598 は成功した。エラーは「Codex B did not remain isolated while Codex A was pending」。
- 判定は 2 つの OR（(a) B に切り替えた後に A の prompt／`CHAT_AUTHORITY_EARLY` が見える、(b) A の `response.completed` の
  監査行が B への切替えの確認より前にある）で、文面が同じため、どちらで落ちたか区別できなかった。
- A の stream を pending に保つのは `electron/main/productJourneyAi.ts` の `wait(STREAM_BOUNDARY_DELAY_MS = 4_000)` だけだった。
  early chunk を出してから 4 s の壁時計が走り、その間に journey は DB の監査行 3 回の問い合わせと B への切替え
  （picker の click・tab の Enter・entry の click・label の待ち）を終える必要がある。遅い runner（Full の shard 3）では
  この合計が 4 s を越え、切替えの確認の前に A の完了が監査に入る。**(b) が時間依存で起きうる唯一の経路**である。
  (a) は切替えの後の同期の描画の検査で、B の scope に切り替えた画面が A の内容を持つ製品の欠陥のときだけ落ちる。
  失敗が 1 回だけで、同じ候補の再実行が成功したことと、(a) が時間に依存しないことから、(b) が原因と判断する。
  （製品の不具合〔B への漏れ〕を示す証拠は無い。B の監査・transcript は別の検査で毎回見ている。）

### 判断

- 試験の側で直す。判定は弱めない。製品のコードには触れない（`productJourneyAi.ts` は `!isPackaged` と
  `GRIMODEX_PRODUCT_JOURNEY_FAKE_AI=deterministic-v1` の両方がある場合だけ有効な試験専用の wrapper）。
- Codex 切替えの journey の A の stream（prompt に `CODEX-CHAT-SWITCH-` を含むもの）だけ、harness が渡す
  `GRIMODEX_PRODUCT_JOURNEY_STREAM_GATE_DIR`（絶対 path）の下に `release-codex-chat-switch` が現れるまで完了しない。
  journey は B の isolation の 2 判定を終えてから gate を開ける。gate が無い／別の prompt の stream は従来の 4 s のままで、
  他の journey の挙動は変えない。
- 安全弁：gate の待ちは 120 s の上限があり、abort されたら即座に抜ける（journey が先に失敗して gate を開けなくても
  stream が残り続けない）。上限を過ぎれば通常の完了に進むだけで、journey は「切替え前に完了した」の検査で落ちる。
- 判定の分離：(a) は「Codex B UI showed Codex A prompt or early chunk while Codex A was pending」、(b) は
  「Codex A response.completed was already audited before the Codex B switch was confirmed (stream gate not honored)」
  と別の文面にした。

### 信頼境界

- 秘密・データの新しい送信先、保存範囲、閾値、契約、IPC、preload、Main の契約は変えない。gate は temp dir の中の
  空ファイルの存在を Main が読むだけで、内容は読まない。env は product-journey の harness だけが設定する。

### 未対応（同じ形の他の journey）

- `chat-stream-folder-switch`／`project-switch`／`workspace-switch` と agent 系の journey は同じ 4 s の時間依存を持つ。
  この flake の報告は Codex 切替えだけなので、gate は広げていない。同じ失敗が出たら同じ gate を使える。

## DR-JF-11 世代の回転と重なった公開は、recovery に移さず次の周期でやり直す（2026-12-05。利用者の回答「版の前に直す」問 106 と、NIR-1 の freshness／lifecycle の委任の範囲）

### 不具合（確認済みの事実）

- master の Full 47505989250（`d4c3052d4`、shard 6）の `nir1-scene-scope-projection-acceptance`。診断の artifact と
  DB の断面（時刻は UTC 10:21）：
  - 46.678 freshness の attempt が始まる。
  - 46.794 スナップショットの復元が Semantic Epoch を回す（`reason = restore`）。
  - 46.797 attempt が `NEX_INCREMENTAL_FRESHNESS_RETRYABLE`、文言は `NEX_PUBLISH_RUNTIME_STALE_RESERVATION`。
  - 46.819 `[workspace-lifecycle-diag]` が freshness／E／handoff／recovery-required。journey の `db_execute` が
    `WORKSPACE_SWITCHING` で拒否される。
  - 47.835 次の run が始まり、旧 run を `superseded` にして完了する。
- 仕組み：`publish_batch_in_tx_with_control` は、4 つの guard より前に `verify_publish_reservation_in_tx`（型の無い
  error）を呼ぶ。回転で変わるのは世代だけで、run・cursor・task は元のままなので、検査のうち世代を比べる条件だけが偽になる。requeue は
  retryable で記録されるが、型が無いので DR-JF-4 の「他の publish の失敗」の行（retire → recovery）に落ちる。
- 利用者の復元でも同じ窓が開く（約 1 秒、通常の DB command が全部拒否される）。公開版 v2.0.10 に当たるかは未確認。

### 判断

1. 「世代だけが回った」予約の検査の失敗は、既存の型 `PublishGuardConflict` にする（5 つ目の guard）。条件は、検査が
   失敗した後に同じ publish の transaction で読み直して、次の 3 つが全部成り立つ時だけ。(a) run がその project のもので
   `running`、世代は batch の世代。(b) cursor の予約がその run・その世代・同じ `through` のまま。(c) project の現在の
   世代が batch の世代と違う。1 つでも成り立たなければ型の無い error のまま。
   SQL そのものの error（割り込み、I/O）で検査が落ちた時は分類しない。文言は変えない。
2. `verify_publish_reservation_in_tx` の SQL と、もう 1 つの呼び手（`publish_runtime` の統合 publish）の挙動は変えない。
3. 新しい公開型は作らない。Native の扱い（permit を通常どおり release、heartbeat／cutover はしない、`hasMore: true`）は
   この場合も正しい。違うのは次の周期の中身だけで、旧 run を再開せず、`reserve_or_resume_batch_in_tx` の既存の分岐が
   旧 run を `superseded` にして予約を解放し、現在の世代で新しい run を作る。型の doc comment をこの形に直す。
   新しい run は Change Feed に未処理の event がある時に作る。製品の回転（復元と修復）は同じ transaction で Feed を
   書くので、この形になる。
4. 「予約が置き換わった」「run が running でない」は型を付けず、recovery に残す。freshness の周期は
   `CYCLE_SERIALIZER` で process 内で直列で、評価中に freshness の予約を置き換える製品の経路が見当たらない（正当な
   競合として説明できない）。型を付けても、requeue の cursor の照合（run・世代・`through` の一致）が失敗して
   `NEX_INCREMENTAL_FRESHNESS_LEASE_LOST` になる。この照合は緩めない。
5. 上限の回（`MAX_ATTEMPTS_PER_BATCH`）で世代が回った時は、DR-JF-9 の判定をそのまま使う。Change Feed の head が
   claim の時より進んでいれば、run を `NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED` で閉じて予約を返す。進んで
   いなければ、従来どおり dead-letter と recovery。idle checkpoint の batch は DR-JF-9 の判定の対象外なので、head が
   進んでいても dead-letter と recovery。
6. 採らない：journey の `db_execute` の再試行や、失敗の許可の追加（DR-JF-1 の B と同じく欠陥を隠す）。

### 信頼境界（脅威モデルの改訂は無い）

- 新しい送信先、保存範囲の拡大、閾値の緩和、新しい契約・authority は無い。schema、`MAX_ATTEMPTS_PER_BATCH`、
  scheduler の間隔は変えない。
- 公開と ack をしない条件はそのまま。検査は書く前に返り、transaction は rollback される。旧い世代の観測は
  書かれない。
- 分類の根拠は、同じ transaction の中の肯定的な読み直しだけ（文言の照合をしない）。型は最外層に作る。
  `NEX_DB_TRANSACTION_CLEANUP_UNPROVEN` などで包まれた時は、従来どおり recovery に移る（DR-JF-8 の P3-1）。
- Native の製品 code、renderer の入力、IPC、preload、Main の契約には触れない。

### owner／lifecycle の matrix（GDX-PRECHECK-001。変わるのは DR-JF-4 の「他の publish の失敗」のうち世代の回転だけ）

entry の経路は DR-JF-9 と同じ（Native の freshness の周期。scheduler は single-flight）。

| 状況                                                                    | crate の返り値                       | permit            | authority | lifecycle        | 通常の DB |
| ----------------------------------------------------------------------- | ------------------------------------ | ----------------- | --------- | ---------------- | --------- |
| 世代だけが回った、requeue が `Retryable`（**変わる**）                  | `IncrementalFreshnessCycleRequeued`  | `release`         | 維持      | Ready            | 可        |
| 世代だけが回った、通常の batch の上限の回で head が進んだ（**変わる**） | `IncrementalFreshnessCycleContended` | `release`         | 維持      | Ready            | 可        |
| 世代だけが回った、上限の回で head が進まないか idle checkpoint          | 元の `Err`                           | retire → recovery | retire    | RecoveryRequired | 拒否      |
| 予約の置き換え、run が running でない、読み直しの失敗                   | 元の `Err`                           | retire → recovery | retire    | RecoveryRequired | 拒否      |

- 終了の証拠：requeue の transaction の commit（attempt は failed／retryable、task は queued、cursor は lease を外して
  予約を保つ）。型付きの `Err` は commit の後にだけ作る。
- 永続の再起動の状態：旧い世代の予約が残る。`select_next_project` は旧い世代の予約を持つ project を選ぶので、次の
  tick（再起動の後も）が旧 run を `superseded` にして予約を解放する。

### 続き

- 執筆の記録の flush が `WORKSPACE_SWITCHING` を受けた時に送りかけの記録を捨てる点
  （`src/features/timelapse/recorder.ts`）は、別の PR で扱う（版の前の必須、2026-12-05 の統合の判断）。

## DR-JF-12 主窓は `WORKSPACE_SWITCHING` で拒否された執筆の記録を残し、timer では送り直さない（2026-12-05。DR-JF-11 の続き。問 106 と、2026-12-05 の統合の「版の前の必須」の判断）

### 不具合（コードの読みで確認。実際に捨てられた記録は未確認）

- `recorder.ts` の `flushNow` は、追記が `WORKSPACE_SWITCHING` で拒否され、厳格な flush の待ちも lifecycle の
  一時停止も無い時、送りかけの batch を捨てて成功で返っていた（#237 から）。
- この分岐に入る順序（読み）：(a) 拒否が lifecycle の Transition の通知より先に届く。(b) 送信中に一時停止と
  Unchanged の再開が済み、その後で拒否が届く。(c) lifecycle の通知を伴わない一時的な拒否。
- Full 47505989250 の run の中で記録が失われたかどうかは、調べていない。公開版 v2.0.10 に当たるかも未確認。

### 判断

1. 主窓では、queue の世代が送信の時から変わっていなければ、batch を queue の先頭に戻し、`flushNow` はその error を返す。
   ほかの失敗と同じ形で、呼び手（rebaseline、履歴の消去、記録の停止）は先へ進まない。
2. 捨てるのは queue の世代が進む場合だけ（workspace の切替の開始、lifecycle の無効化、chain の reset、
   quiescence の discard）。#237 が防いでいた「開き終えた後の新しい workspace への混入」は、開く前に呼ぶ
   `beginWorkspaceSwitch` が世代を進めて queue を空にすることで防ぐ。
3. 拒否を受けたら、待っている予約も消し、timer では送り直さない。追記（`timelapse_append_batch`）は束縛を
   照合しないので、同じ束縛のままだと言えるのは lifecycle の投影だけである。送るのは、次の記録、厳格な flush、
   lifecycle の再開の時。送信中に一時停止と再開が済んでいた場合は、再開側の予約がこの batch を見ていないので、
   1 回だけ予約する。
4. パネル別窓は変えない（一時停止も厳格な flush も無い拒否は、従来どおり捨てる）。別窓は DB の入れ替えを
   自分では行わず、lifecycle の通知でしか知らない。残すと、通知を適用する前の次の記録で、入れ替わった DB に
   書き得る（独立レビューの指摘）。主窓は、開く前と復元の前に自分で `beginWorkspaceSwitch` を呼ぶので、
   世代の確認で分かる。復旧候補の復元は、無効化で queue が空になった画面から行う。
5. 採らない：通常の失敗と同じ backoff の再送（照合なしの自動の再送になる）。追記の IPC に束縛の照合の引数を
   足す案（新しい契約になるので、利用者に伺ってから）。

### 信頼境界（脅威モデルの改訂は無い）

- 新しい送信先、保存範囲の拡大、閾値の緩和、新しい契約・authority は無い。IPC、preload、Main、Native、schema に
  触れない。残した batch は renderer の memory にあるだけで、行き先は元の追記と同じ。二重の追記は `eventUid` で
  弾かれる（既存）。
- 残る限界：主窓が行っていない入れ替え（例：別窓の起動時の open が、主窓と違う path を開く順序）があれば、
  主窓も通知でしか知らず、残した batch は後の記録と一緒に送られる。後の記録が今も受けている扱いと同じで、
  そうした順序の存在は確認していない。通知は Main が全部の窓に配り、無効化は queue を空にする。

### owner／lifecycle の matrix（GDX-PRECHECK-001。変わるのは拒否の応答を受けた時の扱い）

owner は各 renderer の recorder（queue と予約）。束縛の有効・無効を決めるのは lifecycle の投影と切替の呼び手。下の表は主窓で、別窓は
1 行目と 4 行目が「捨てる」（従来どおり）。

| 拒否を受けた時の状況                                 | batch                  | 次に送る時                   |
| ---------------------------------------------------- | ---------------------- | ---------------------------- |
| 世代が同じ、一時停止も厳格な待ちも無い（**変わる**） | 残す                   | 次の記録、厳格な flush、再開 |
| 世代が同じ、一時停止中                               | 残す（従来どおり）     | Unchanged の再開             |
| 世代が同じ、厳格な flush の中                        | 残す（従来どおり）     | 次の明示の flush、次の記録   |
| 送信中に一時停止と再開が済んだ（**変わる**）         | 残す                   | その場で予約する             |
| 切替の開始・無効化で世代が進んだ                     | 戻さない（従来どおり） | 送らない                     |

### 残る制限（この PR では変えない）

- パネル別窓では、拒否された送りかけの記録は従来どおり失われる（判断 4）。
- lifecycle が recovery-required になる、または別の束縛の Ready が来ると、無効化が queue を空にする。まだ送れて
  いない記録は残らない（従来どおり）。DR-JF-11 はそのうち世代の回転が原因の回復処理を無くした。
- 残した batch を送る前に app が終了処理を通らずに落ちれば、memory の分は失われる（ほかの失敗と同じ）。

## DR-JF-13 追記は束縛の時の DB の実体の番号を照合し、どの窓でも切替の拒否の分を残す（2026-12-06。DR-JF-12 の判断 4・5 を改める。問 112、contracts `71b2470d1`）

### 事実（確認の方法）

- DB の実体の番号（`authority.identity()`）は、同じ path を開き直しても替わる（Native の試験
  `append_rejects_stale_workspace_instance_after_reopen` と、実の Backend を使う往復の
  `timelapseAppendAuthority.pipeline.spec.ts`）。
- パネル別窓は起動時に同じ作品を開き直し、`transition` と新しい束縛の `ready` が配られる（実の Backend で通知を
  記録して確認）。明示の Open をしていない窓は、投影の分岐で launcher へ移り、記録の束縛を無効にする
  （コードと `workspaceLifecycleProjection.test.ts`）。隔離した Xvfb の実機（外への通信なし）でも、別窓を
  1 枚開くと主窓が launcher へ移ることを確かめた（2026-12-06）。#600 からの挙動で、本 DR では変えず、
  DR-JF-14 で扱う。
- 番号の取得の口は maintenance の束縛の gate（`binding_for_authority`）を通る。開く処理は成功すると
  `workspace:opened` を送る前に同じ gate を新しい authority で引く（`finish_workspace_open_success` の
  `reopen_narrative_maintenance_admission`）。世代は authority の ID が変わった時だけ替わるので、画面の
  取得は世代を回さず、DR-JF-11 の判断に影響しない（コードで確認）。

### 判断

1. `timelapse_append_batch` に必須の引数 `expectedAuthorityInstanceId` を足す。Native は書き込み先として固定した
   DB の実体の番号と比べ、違えば `TIMELAPSE_APPEND_AUTHORITY_CHANGED` で何も書かない。作品の path は比べない
   （同じ path の開き直しや復元を区別できない）。
2. 番号は記録の束縛（`initRecorderForProject`）の時に、既存の `narrative_extraction_capture_workspace_binding`
   の `authorityInstanceId` を取って持つ。送る時に取り直さない。束縛の途中で一時停止が入っても、取れた番号は
   持つ（Native が毎回比べるので、古い番号は拒否にしかならない）。
3. `WORKSPACE_SWITCHING` の拒否は、すべての窓で batch を残す（DR-JF-12 の判断 4 を改める）。timer で送り直さない
   点は変えない（切替中の再送は拒否が続くだけで、次の記録、厳格な flush、再開で送れる）。
4. 番号の不一致の拒否では、その batch と後ろに積んだ分を捨て、束縛を無効にして
   （`invalidateWorkspaceBindingForLifecycle`）、error を返す。厳格な flush の呼び手は、保存できたとは扱わない。
   記録を再開するのは束縛し直した後。
5. 番号が取れていない束縛（取得の失敗）も 4 と同じに扱う。残すと、厳格な flush が失敗し続けて作品の切替や
   終了を止め得る。
6. 採らない：拒否の後に番号を取り直して同じ batch を送る形（別の DB に書き得る）、投影の `bindingToken` との
   比較（固定した DB と同じ区間で比べられない）、DB file の識別子（Native の外に出さない値）、専用の内部通信
   （既存の取得の口で足りる）。

### 信頼境界（脅威モデルの改訂は無い）

- 問 112 で確認した範囲は、追記の内部通信に確かめる引数を足し、別窓でも記録を捨てないこと。新しい command、
  送信先、保存範囲の拡大、閾値の緩和、authority は無い。schema と hash の鎖に触れない。
- 引数は renderer が渡す値で、Native の中で比べるだけ。保存しない。偽の値は追記の拒否になる。現在の番号は
  取得の口で取れるので、比較は利用者の画面の取り違えを防ぐもので、悪意のある renderer への防御ではない。
- 取得の command は既存の内部の区分のままで、main の区分は変えない。取得は maintenance の gate に今の作品の
  束縛を尋ねる（作品が替わった時に世代を進める既存の挙動が、記録の束縛の時点でも起こる）。

### owner／lifecycle の matrix（GDX-PRECHECK-001。窓の種類で分けない）

| 状況                                 | batch                      | 束縛           |
| ------------------------------------ | -------------------------- | -------------- |
| `WORKSPACE_SWITCHING`、世代が同じ    | 残す                       | そのまま       |
| 番号の不一致、世代が同じ             | 捨てる（後ろの分も）       | 無効にする     |
| 応答の前に切替・無効化で世代が進んだ | 戻さない（従来どおり）     | 呼び手が決める |
| 番号が取れていない                   | 捨てる                     | 無効にする     |
| 束縛の途中の記録                     | 残し、番号が取れてから送る | —              |
| 束縛の途中に一時停止、変更なしで再開 | 取れた番号で送る           | そのまま       |

### 残る制限

- 別の窓が作品を開き直すと、ほかの窓は launcher へ移り、まだ送れていない記録は残らない（上の事実の 2 つめ。
  本 DR の前から）。その挙動を直す時に画面を保つなら、記録の束縛も取り直す必要がある（取り直さないと、次の
  追記が拒否されて束縛が無効になる）。
- lifecycle が recovery-required になる場合などに queue が空になる点は、DR-JF-12 のまま。

### 起動時 JS の相殺（同じ PR の別の commit）

この直しで起動時 JS（gzip）が約 630 byte 増え、上限までの余りが約 100 byte になるため、phone の幅でだけ描く
surface（`MobileWorkspaceSurfaces` と、その下の画面）を `lazy` にした。上限と build の設定は変えていない。
描くのは `AdaptiveWorkspaceShell` の profile が phone の時だけで、`MobileWorkspaceSurfaces.tsx` の中身は変えない。
実測（2026-12-06、基点 `aa9def30b`）：基点 1,235,969、相殺の前 1,236,601、相殺の後 1,232,266（上限 1,236,703）。

## DR-JF-14 パネル別窓は主窓の作品に乗る。主窓の切替の前に閉じ、後で開き直す（2026-12-06。問 115 の利用者の回答と、同日の統合の了承）

### 不具合（2026-12-06 に通信の無い namespace の実機で確認）

- パネルを別窓に出すと、別窓の起動の `open_workspace` が Native で同じ作品を開き直し、束縛の token が替わる。
  主窓の lifecycle の投影は、明示の Open の無い Ready を本当の入れ替えと扱い（#600）、launcher へ移る。
- 公開版 v2.0.10 の別窓も起動の時に open を呼ぶが、v2.0.10 に lifecycle の投影は無い。
- 主窓が作品を切り替えると、開いている別窓は launcher になる。

### 判断

利用者の回答（問 115）は「主の窓の切り替えにも別窓を付いて行かせる」。形は統合の了承した Main だけの直し。

1. 別窓かどうかは、Main の窓の登録（`panel-*`）で決める。renderer の申告は使わない。
2. 別窓の `open_workspace` は Native を呼ばない。Main が持つ「主窓の直近の成功した open」を返す。返すのは、
   (a) 持っている、(b) 要求の path が同じ、(c) Native の今の lifecycle が ready で、token がその open の証明と同じ、
   の全部が揃う時だけ。ほかは error。返す応答は `status: "ready"`、`isExisting: true`（別窓で新規の初期化を
   走らせない）、移行の情報なし、証明の revision は今の値。進行中の切替があれば、終わるまで待ってから判定する。
   ただし、その切替が閉じる要求を出した別窓は待たせずに断る。起動中の別窓は `workspace-open` の lease を持ったまま
   応答を待ち、閉じる手順はその lease の解放を待つので、待たせると互いに止まる。
3. 別窓の `restore_backup` と `restore_recovery_candidate` は断る。
4. 主窓の切替系の 3 command は、静止の lease を取る前に、開いている別窓へ普通の「閉じる」を要求する（画面が
   保存を終えてから自分で閉じる既存の手順）。閉じ終わりを知る手段は `closed` だけのため、10 秒を上限に待つ。
   切れた窓は残して、切替へ進む。lease より前に置くのは、別窓の確認や保存の間、agent の回の停止などを
   持ったままにしないため。
5. 上限の内に閉じた別窓の名前を Main が持ち、focus を奪わずに開き直す（位置と大きさは窓の状態の保存から戻る）。
   条件は 1 つで、切替がすべて終わり、Native の今の lifecycle の token が直近の成功した open の証明と同じこと。
   - `open_workspace` の成功（ready／migrated で証明あり）は直近の open を置き換えるので、この条件を満たす。
   - 失敗や不受理で旧作品が残れば満たす。復元の成功は token が替わるので満たさず、主窓の reload の後の open で
     開き直る。主窓が launcher の間は閉じたまま。
6. 直近の open が新しく作った作品（`isExisting: false`）の場合は、主窓がその path を `trustedWorkspaces` に保存した
   後に開き直す（2026-12-06 の統合の決定）。主窓の保存は open の応答と project の読み込みの後なので、先に起動した
   別窓は未信頼と判定して信頼の確認を出す。Main は `save_global_settings` の成功のたびに全体設定を読み直して判定する
   （renderer の引数は使わない）。すでに入っている path は待たない。主窓の保存の順は
   `src/features/workspace/store.test.ts` の試験で固定する。
7. 別窓から作品を切り替える操作は残さない。残すには主窓へ依頼を回す通信が要り、直接開くと主窓の保存を通らない。

採らない：別窓の画面が lifecycle を見て開き直す形（別窓の未保存分が失われ得る。起動時 JS が増える）。
新しい読み取りの command を足す形。別窓の起動の信頼の確認を外す形（確認を 1 つ減らす）。新しく作った作品の時は
開き直さない形（問 115 の「付いて行く」が効かない場面ができる）。

### 信頼境界（脅威モデルの改訂は無い）

- 新しい IPC command、event、引数、保存、送信先、schema は無い。意味が変わるのは、別窓からの切替系 3 command の
  応答だけで、できることは減る。
- 返す応答は、同じ app の主窓が受けた open の応答の写し（作品の名前と ID、lifecycle の証明）。Main の memory に
  だけ持ち、保存しない。
- token の照合の目的は、古い応答で別窓を前の束縛に乗せないこと。悪意ある renderer は対象外。
- Main が lifecycle を読んだ直後に Native が束縛を無効にした場合、古い応答が返り得る。renderer の投影は、見た
  revision より古い観測と証明を採らない（`workspaceLifecycleProjection.ts` の revision の関門）。別窓が Project の
  読み込みを始めても、公開の前の確認で棄却する。
- Main が全体設定を読む範囲は `trustedWorkspaces` の照合だけで、書き換えず、外へ出さない。

### owner／lifecycle の matrix（GDX-PRECHECK-001）

owner は Main の 1 つの状態（直近の open、閉じた別窓の名前、進行中の切替、閉じる要求を出した別窓）。process の
終了で消える。

| 出来事                              | 直近の open                              | 閉じた別窓の名前                       |
| ----------------------------------- | ---------------------------------------- | -------------------------------------- |
| 主窓の切替の開始                    | 変えない                                 | 上限の内に閉じた分を足す               |
| `open_workspace` の成功（証明あり） | 置き換える                               | 条件を満たせば全部を開き直して空にする |
| 失敗・不受理で、同じ token の ready | 変えない                                 | 同上                                   |
| 復元の成功、束縛の無効化            | 変えない（token が合わないので返さない） | 持ち続ける                             |
| 新しく作った作品で、信頼の保存の前  | 置き換えた後                             | 持ち続け、保存の成功で開き直す         |
| app の終了、主窓の閉じ              | 消える                                   | 消える                                 |

### 残る制限

- 上限の内に閉じなかった別窓（保存の失敗、生成中の確認、時間切れ）は残り、切替の後は launcher になる。後で
  閉じても自動では開き直さない。
- そういう窓の保存が切替の後まで続けば、入れ替わった DB に向き得る（今と同じ。切替は別窓の保存を待たなかった）。
- 切替の間、別窓は一度消える。
- global settings の更新に失敗した open の後は、別窓の要求の path が合わず断られる。
- 新しく作った作品で、信頼の保存が失敗した場合や主窓の読み込みが失敗した場合、閉じた別窓は次の切替の成功まで
  閉じたまま。
- 別窓の設定画面や復旧の画面から復元を実行すると、断られて error になる（主窓で行う）。

## DR-JF-15 閉じない別窓がある時は、Native の前に切替を中止する（2026-12-09。統合の決定、版の前の必須。DR-JF-14 の判断 4 を改める）

### 不具合

DR-JF-14 の判断 4 は、10 秒で閉じない別窓を残して切替へ進む。Main の通常の書き込みは送り元の窓の作品を確かめないので、
残った別窓の書き込みは入れ替わった DB に向き得る。生成中のチャットの別窓は停止の確認で期限なく止まるため、普通の
使い方で残る。作品の複製（同じ ID の行）では上書きになり得る。

### 判断

1. 主窓の切替系の 3 command は、閉じる要求を出した別窓が 1 つでも開いたままなら、lease を取る前・Native を呼ぶ前に
   失敗で返す。error は固定の code `PANEL_WINDOWS_STILL_OPEN` で始め、新しい IPC command・引数・event は足さない。
2. 先に閉じた別窓は、既存の条件（判断 5）で元の作品に開き直す。中止は待ちを残さないので、後で別窓が閉じても
   切替は再開しない。
3. 画面は、この code で、かつ見ている lifecycle の token・status・activation と、画面が持つ path・open revision が
   要求の前と同じ時だけ、旧い束縛をそのまま続ける（Native の境界の前の失敗として扱う）。lifecycle の revision だけの
   更新は同じ束縛とする（投影と同じ扱い）。token が無い時は revision も比べる。違えば、今までの厳しい扱いのままに
   する。復元も同じ。
4. 利用者に見せる文は操作で分ける。切り替えは「別の窓を閉じられなかったため、切り替えませんでした。別の窓の作業を
   終えて閉じてから、もう一度切り替えてください。」、復元（バックアップ、回復候補）は「別の窓を閉じられなかったため、
   復元しませんでした。別の窓の作業を終えて閉じてから、もう一度復元してください。」。
5. 閉じ終えた label は「閉じる要求を出した別窓」の印から外す。待ちの間に同じ label で開いた別窓は、拒まずに切替の
   終わりまで待たせる。

採らない：残った窓の書き込みを Main が断る形（打った文と生成中の応答の行き場が無くなる）。残った窓を強制で
閉じる形（未保存分が失われ得る）。

### 信頼境界（脅威モデルの改訂は無い）

できることは減るだけで、新しい保存・送信先・schema・権限は無い。別窓かどうかと閉じたかどうかは、Main の窓の登録で
決める。

### owner／lifecycle の matrix（GDX-PRECHECK-001）

| 項目                 | 扱い                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------- |
| 入口                 | 主窓の `open_workspace`・`restore_backup`・`restore_recovery_candidate`。別窓の呼びは不変   |
| 受付の閉鎖           | 既存の「進行中の切替」と「閉じる要求を出した別窓」。中止でも `settle` で必ず解く            |
| 待ちの間に開いた別窓 | open の応答を切替の終わりまで待つ（同じ label の開き直しも）。中止なら元の作品で開く        |
| 持っているもの       | 窓ごとの 10 秒の timer と `closed` の listener。上限で両方を外す                            |
| 上限                 | 10 秒（変えない）                                                                           |
| 終わりの証拠         | `closed`、または Main の窓の登録に無いこと。閉じる要求の失敗は終わりとみなさない            |
| 中止の後の別窓       | 自分の閉じる手順（保存、停止の確認）は残る。後で終われば自分で閉じる。Main は何も再開しない |
| lease・Mastra の回   | 中止は取る前なので、止めるものも戻すものも無い                                              |
| 再試行               | 利用者がもう一度切り替える。毎回、開いている別窓へ閉じる要求を出し直す                      |
| 再起動をまたぐ状態   | 無い                                                                                        |

### 残る制限

- 閉じない別窓がある間は、切替も復元もできない。
- 切替の待ちの間に、lifecycle の revision だけの通知（別の作業場の裏の回復など）が届くと、投影が起動画面へ移すので、
  中止の後は起動画面になる（元の作業場は開き直せる。投影の挙動は変えていない）。
- 中止の後も、別窓の停止の確認や保存の失敗の画面は出たまま。後で答えれば、元の作品のまま閉じる。
- 保存が 10 秒を超えただけの別窓は、中止の後に自分で閉じ、開き直さない。
- この直しの外の既存の挙動：閉じる要求に別窓の画面が 1.5 秒（`CLOSE_VETO_TIMEOUT_MS`）以内に返事できないほど固まって
  いると、Main は閉じる要求を出し直し、その時の終了前の確認は editor の文書の未保存しか見ない。付箋など
  それ以外の下書きは失われ得る（切替でも OS の閉じる操作でも同じ。コードの読みで、実機の再現はしていない）。
  この timer は応答しない別窓を閉じる逃げ道でもあるので、ここでは変えない。

## DR-JF-16 idle checkpoint の途中で Feed が進んだら、旧 Run を競合の失敗で閉じ、予約を解いて通常の批へ進み、cycle を止めない（2026-12-23。NIR-1 の freshness／lifecycle の委任の範囲。DR-JF-9 の「非 idle に限る」を、この型に限って改める）

統合の依頼（直しの A・B の型と試験の条件）と、origin/master の読みに基づく。NIR-1 の lifecycle の技術判断として
ユーザーが事前に委任した範囲で、実装の細部を選び、mutation の前にここへ記録した（個別の承認ではない）。信頼境界は変えない。

### 不具合（確認済みの事実）

- idle checkpoint の予約と公開の間は、意図して Database の mutex を手放す（`run_serialized_cycle_with_control`）。
  この間に Feed へ書込みが入ると、公開（`publish_idle_checkpoint_in_tx`）が
  `NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE: Feed head changed before publication` で失敗する。
- この失敗は素の Err で、requeue が Retryable でも `IncrementalFreshnessCycleRequeued` にならない。Native は
  recovery に移し、descriptor を作る。
- 予約は残るため、次の cycle は `resume_active_batch_in_tx` の idle の枝に入る。保存された through と今の head が違うので、
  `…IDLE_CHECKPOINT_STALE: Feed head changed before resume` で失敗し続ける。この Err は tx を巻き戻すので、予約も試行も
  変わらず、解く道が無い（epoch が変わった時と、Run が pending／running でなくなった時だけ解ける）。
- 既に止まった DB も同じ経路で止まったままになる。

### 判断

1. 再開の側（A）。同じ epoch・Run が running（A で閉じるのは running の Run だけ。pending → failed は共通の遷移が断るため、pending は閉じず、判断 2 の (c) と同じく None を返す）・idle checkpoint・幅 0・head が through より**大きい**・checkpoint の
   検証（task の種類、task input の digest、Run の metadata）が通り、Task が閉じられる状態（判断 2）、の時だけ、
   同じ tx で次を行う。Run を `failed`（terminal_reason_code は `NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED`）にし、
   running の Attempt は failed（PUBLISH_CONTENDED、terminal、next_attempt_at NULL）に 1 回だけ閉じ、既に failed の Attempt の
   履歴は書き換えない。Task は failed にし、cursor の last_error に閉じた理由の文を入れ、予約を `release_cursor_reservation_in_tx`
   で ack せずに返し、`create_and_claim_batch_in_tx` で通常の範囲の予約へ進む。この判定は、使い切った Task（3 回目の claim の後に
   worker が落ちた形）と、期限切れの Attempt の汎用の閉じ（再試行予定を付ける）より**先**に行う。使い切った Task でも A の条件が
   成り立てば 4 回目は claim せず、この閉じ方で通常の批へ進む。閉じ方は、基点の非 idle の contended 閉じ（`requeue_after_failure`）
   と同じ形にする。
   - `supersede_run_in_tx` は使わない。superseded の Run は、current epoch の readiness の読み
     （`c2z_preparation.rs` の `select_latest_incremental_readiness_run`）が受け付けず、current epoch を blocked にする。
     readiness の側は今回の範囲外のため変えない。
   - Task は cancelled ではなく failed にする。基点の contended 閉じと既存の再開の枝が Task を failed にしているため、
     同じ形に揃えた。cancelled は supersede の形なので、今回は使わない。
   - queued から failed へ直接書くのは、この閉じ方の例外である（`task_transition_allowed` の表には無い。閉じるのは判断 2 の Task だけ）。
2. 残りの Task は三つに分け、A は次のとおり動く。(a) 閉じられる Task（queued、または lease が NULL でなく、期限が時刻として読めて過ぎた running）は、
   `claim_next_task` と同じ集合で、閉じて通常の批へ進む。(b) 他 worker の有効な lease がある running
   （期限が時刻として読めて、まだ過ぎていない）は奪わず、`Idle` を返す。書込みは無い。(c) それ以外（failed・cancelled・
   期限が NULL か読めない running）は、A は何もせず `None` を返し、既存の枝へ進める（使い切った Task の枝が先、次に STALE の Err。この 4 形は前者に当たらないので STALE になる）。A は書込みをしない。
   三つの判定は 1 つの SQL 文（`moved_checkpoint_task_state_in_tx`）で行い、期限の比較に同じ時刻を使う。2 文に分けると、その間に期限が切れた時にどちらにも当たらず、使い切った Task の枝が RETRY_EXHAUSTED を確定し得るため。
   Idle にはしない。Idle にすると、壊れた行が保持として黙って残るため。旧の否定形は、読めない期限を「保持なし」と読み、閉じてしまっていた。
3. 検証が落ちる時（task の種類・digest・Run の metadata の不一致）、head が through より小さい時、checkpoint の幅が
   0 でない時は、今の STALE の Err のまま変えない。使い切った Task は、A の条件が成り立たない時に今の RETRY_EXHAUSTED を確定する
   （A が先に判定し、成り立たない時は既存の枝へ戻る）。
4. 公開の側（B）。「公開の前に Feed の head が進んだ」だけを、crate 内部の型 `IdleCheckpointFeedAdvanced` で表す
   （`PublishGuardConflict` と同じ作り。文字列では判定しない）。head が through より小さい時はこの型にしない。
5. requeue が Retryable なら `IncrementalFreshnessCycleRequeued` を返す。次の cycle は 1 で前へ進む。
6. 最後の Attempt でこの型の時は dead-letter にせず、非 idle の contended と同じ形にする（Run を
   `NEX_INCREMENTAL_FRESHNESS_PUBLISH_CONTENDED` で failed にし、同じ tx で予約を ack せずに返し、
   `IncrementalFreshnessCycleContended` を返す）。idle では、この型の時だけ許す。ほかの idle の失敗（epoch 変更の
   guard を含む）は今のまま。
   idle では、さらに、失敗を記録する tx の中で請求時の epoch が現行であることを確かめる（`idle_checkpoint_epoch_is_current_in_tx`）。
   epoch が回転していれば contended で閉じず、Run は `RETRY_EXHAUSTED` で終端し、予約は残す。次の cycle の既存の epoch 変更の扱い
   （予約の解放）が予約を解く。予約の同一性は、同じ tx の cursor の UPDATE が確かめる（既存）。非 idle の guard の集合は変えない。
7. 失敗コードは新しく足さない（既存の `NEX_INCREMENTAL_FRESHNESS_RETRYABLE` と `…PUBLISH_CONTENDED` を使う）。
   STALE の文字列も変えない（既存の試験が文字列で確かめるため）。
8. `PUBLISH_GUARD_MESSAGE_PREFIXES`（移行 DR-JF-9 M1 が使う）は 4 つの値も個数も変えない。新しい型は一覧に入れない。
   移行は RETRY_EXHAUSTED の行だけを、保存された message の接頭辞で選ぶ。idle の最後の Attempt は、epoch が回転した時に RETRY_EXHAUSTED になる（判断 6）。
   その保存の文は、公開の前に回転した時は `NEX_PUBLISH_RUNTIME_STALE_RESERVATION`、公開が Feed の前進を見つけた後に回転した時は `NEX_INCREMENTAL_FRESHNESS_IDLE_CHECKPOINT_STALE` で、4 つの接頭辞（`NEX_INCREMENTAL_FRESHNESS_EDGE_CHANGED: `、`…_SOURCE_CHANGED: `、
   `…_TYPED_SOURCE_CHANGED: `、`NEX_SEMANTIC_EPOCH_CHANGED: `）のどれにも合わないので、移行の対象外。移行は変えない。epoch が回転しない時は
   PUBLISH_CONTENDED で閉じ、移行の対象は変わらない。
9. checkpoint の検証関数（`validate_idle_checkpoint_task_input`、`validate_idle_checkpoint_run_metadata`）は、
   `&ClaimedBatch` の代わりに識別子の構造体を受け、再開の側と公開の側で同じ検証を使う（動作は変えない）。
10. 予約と公開を 1 つの tx にまとめる案は採らない（mutex を手放す設計を変える。今回の範囲外）。
11. schema・IPC・設定・画面の文は変えない。Native の製品の行も変えない（Native は既存の Requeued／Contended の経路で
    処理する）。
12. 閉じた後の Feed の範囲は、通常の批として同じ tx で予約する。同じ tx の次の claim が cursor の last_error を NULL にする
    （claim のコードは変えない）。このため、閉じてから範囲の公開までは readiness は Incomplete（`cursor-acknowledges-before-feed-head`）
    として読まれ、blocked にはならない。試験 `idle_checkpoint_closed_by_a_feed_advance_is_incomplete_until_its_range_is_published` が確かめる。

### 信頼境界（脅威モデルの改訂は無い）

行為者は既存のまま（同じ DB への書込み、同じ process の cycle、ほかの worker）。新しい送信先・保存範囲・閾値・
authority は無い。lease の規則は今のまま。

### owner／lifecycle の matrix（GDX-PRECHECK-001）

owner は cycle の呼び手（CYCLE_SERIALIZER と Database の mutex）と、cursor の lease（task の lease と同じ規則）。
新しい待ち・新しい background 作業は作らない。終了の証拠は、Run の status、Task・Attempt の終端、cursor の予約の有無
（DB の行）。

| 出来事 | Run | Task・Attempt | cursor の予約 | 返り値 |
| --- | --- | --- | --- | --- |
| idle の予約（既存） | pending／running で作る | Task を claim（running）、Attempt は running | through は head。ack は変えない | Claimed |
| 再開・head が through と同じ（既存） | 変えない | 期限切れの running は failed（retryable） | 変えない | claim（有効な lease の他 worker は Idle） |
| 再開・head が through より大きい・検証が通る・Task が閉じられる状態（A。使い切った Task を含む） | failed（PUBLISH_CONTENDED） | running の Attempt は failed（PUBLISH_CONTENDED・terminal・next_attempt_at NULL）、既に failed の Attempt は変えない。Task は failed（queued、または期限切れの running） | release（ack は変えない）。cursor の last_error は同じ tx の次の claim で NULL | 同じ tx の通常の批（Claimed） |
| 再開・使い切った Task（3 回目の後）・A の外（head が同じ、検証が落ちる、head が小さい） | failed（RETRY_EXHAUSTED） | Attempt と Task は failed（terminal）。4 回目は claim しない | 残す（last_error は RETRY_EXHAUSTED の文） | Idle |
| 再開・有効な他 worker の lease（A） | 変えない | 変えない | 変えない | Idle |
| 再開・head が through より大きいが検証が落ちる、または head が小さい（A の外） | 変えない（tx は巻き戻る） | 変えない | 変えない | Err（今の STALE） |
| 再開・head が through より大きい・Task が failed・cancelled・期限が NULL か読めない running・Run が running でない（A の外。`None`） | 変えない | 変えない | 変えない | Err（基点と同じ STALE。recovery へ渡り、自動では進まない） |
| 公開・head が through より大きい・requeue が Retryable（B） | pending／running のまま | Attempt は failed（RETRYABLE）、Task は queued | 残す（last_error は STALE の文） | Err（IncrementalFreshnessCycleRequeued） |
| 公開・head が through より大きい・最後の Attempt・請求時の epoch が現行（B） | failed（PUBLISH_CONTENDED） | Attempt と Task は failed | release（ack は変えない） | Err（IncrementalFreshnessCycleContended） |
| 公開・head が through より大きい・最後の Attempt・epoch が回転（B の外） | failed（RETRY_EXHAUSTED） | Attempt と Task は failed（terminal） | 残す。次の cycle の epoch 変更の扱いが解く | 既存の終端（Terminal） |
| 公開・head が through より小さい（B の外） | 今のまま | 今のまま | 今のまま | 素の Err（今のまま） |
| 公開・epoch 変更の guard（既存） | 今のまま | 今のまま | 今のまま | Requeued（既存） |

### 試験

- 新規:
  - `idle_checkpoint_feed_advance_requeues_then_the_next_cycle_resumes_as_a_normal_batch`（公開の Feed 書込み →
    Requeued → 次の cycle が通常の批で前へ進む。閉じた Run は failed（PUBLISH_CONTENDED）で残り、予約・running の
    Attempt／Task は残らない）
  - `idle_checkpoint_stuck_by_a_feed_advance_resumes_after_reopening_the_file`（止まった file DB を開き直す。
    一時 file は guard で消す）
  - `idle_checkpoint_feed_advance_on_the_last_attempt_closes_the_run_and_returns_the_range`
  - `idle_checkpoint_resume_yields_to_a_live_worker_lease`
  - `idle_checkpoint_stale_error_stays_for_a_backward_head_and_tampered_checkpoints`（負試験。hook は panic せず、
    失敗を記録して cycle の後で確かめる）
  - `idle_checkpoint_closed_by_a_feed_advance_leaves_no_running_rows`（期限切れの checkpoint を閉じて前へ進む。
    予約・running の行が残らない）
  - `idle_checkpoint_closed_by_a_feed_advance_leaves_the_epoch_readable`（閉じた後の current epoch の readiness が
    blocked にならない。Run の閉じ方を superseded に変えると、この試験が赤になる）
  - Native（`electron/native/grimodex-node/src/lib.rs`）：`idle_checkpoint_feed_advance_race_keeps_the_workspace_ready`
    （recovery の descriptor が作られず、lifecycle が Ready のままで、次の cycle が前へ進む）
  - a（使い切った Task）：`exhausted_idle_checkpoint_closed_by_a_feed_advance_takes_a_normal_batch`（3 回目の後に worker が落ち、
    Feed が進んだ。通常の批へ進み、4 回目は claim しない）、`exhausted_idle_checkpoint_at_the_same_head_stays_retry_exhausted`
    （head が同じなら RETRY_EXHAUSTED のまま）
  - c（Attempt の形と readiness）：`closed_idle_checkpoint_keeps_the_failed_history_and_closes_the_running_attempt_once`
    （既に failed の Attempt は、失敗コード・処分・再試行時刻を含む 7 列（status・completed_at・error_message・failure_code・retry_disposition・policy_version・next_attempt_at）が変わらない。running の Attempt は 1 回だけ閉じる）、
    `idle_checkpoint_closed_by_a_feed_advance_is_incomplete_until_its_range_is_published`（閉じた直後の last_error は NULL、readiness は Incomplete）
  - b（lease と Task の状態の 7 通り）：`idle_checkpoint_closes_only_for_a_confirmed_expired_lease`（queued・期限切れ・有効・NULL・読めない期限・failed・cancelled の 7 形。閉じる・Idle・Err（STALE。行は変わらない）の三つ）、`idle_checkpoint_of_a_pending_run_is_refused_as_stale_without_a_write`（pending の Run は閉じず、STALE で、書込みは無い）
  - d（B の最後の Attempt）：直接呼ぶ `last_idle_attempt_after_an_epoch_rotation_and_a_feed_advance_is_retry_exhausted`（後続の cycle が旧い予約を解き、通常の批へ進むまで見る）。
    実経路（素の再試行を 2 回した後、3 回目の claim を cycle で行い、公開で失敗させる）：`third_idle_claim_whose_epoch_rotates_before_publication_is_retry_exhausted`、
    `third_idle_claim_with_a_stored_mismatch_and_a_feed_advance_is_retry_exhausted`（保存の spec_digest を実際に不一致にし、Feed も進める）、
    `third_idle_claim_whose_feed_head_moved_back_is_retry_exhausted`（公開の前に最新の Feed 行を消し、head を through より後退させる）。
    いずれも Err は Requeued・Contended ではない素の Err で、Attempt は RETRY_EXHAUSTED・terminal、予約は残る（epoch 回転の Err は公開の実行時の検査 `NEX_PUBLISH_RUNTIME_STALE_RESERVATION`）。直接呼ぶ検証不一致・head 後退の 2 件は実経路の試験に置き換えた。
  - e（閉じた後の範囲）：`closed_idle_checkpoint_hands_the_feed_range_over_once_and_in_order`（33 件。ack の次から連続した範囲で 1 度ずつ。2 つの完了した批の Change Set の event_ids_json をつなぎ、投入した `event-feed-N` と順序込みで一致。Change Set は、公開した各 Run の Task が指す物を読む）
- 既存を維持：`idle_checkpoint_publish_rejects_epoch_rotation_and_feed_advance`、
  `idle_checkpoint_epoch_rotation_requeues_and_next_cycle_finishes`、`publish_race_is_a_typed_durable_requeue_and_the_next_cycle_publishes`、
  `a_wrapped_guard_error_on_the_last_attempt_is_not_a_contended_close`、
  `a_last_attempt_guard_race_without_a_feed_advance_keeps_the_dead_letter_path`。
- 変異で確かめる対象（round 2 の版で、今の版に対して実行する）：(1) A の判定を使い切った Task の枝の後ろへ移す
  （`exhausted_idle_checkpoint_closed_by_a_feed_advance_takes_a_normal_batch` が赤）、(2) 汎用の期限切れ Attempt の閉じを A より前へ移す
  （`closed_idle_checkpoint_keeps_the_failed_history_and_closes_the_running_attempt_once` が赤）、(3) lease の述語を否定形へ戻す
  （`idle_checkpoint_closes_only_for_a_confirmed_expired_lease` が赤）、(4) B の epoch の条件を外す
  （`last_idle_attempt_after_an_epoch_rotation_and_a_feed_advance_is_retry_exhausted` が赤）、(5) 三つ分けの「それ以外」（None）を Idle に戻す
  （`idle_checkpoint_closes_only_for_a_confirmed_expired_lease` が赤）、(6) B の公開の分類で、検証不一致を Feed 前進の型（`IdleCheckpointFeedAdvanced`）に変える
  （`third_idle_claim_with_a_stored_mismatch_and_a_feed_advance_is_retry_exhausted` が赤）。各変異で、対応する試験が落ちることを見る。

### 残る制限

- この直しは、既に止まった DB を次の cycle で前へ進めるが、その時点で残っている recovery の descriptor は消さない。
- 他 worker の lease が切れるまで、この作品の cycle は Idle のまま待つ（claim の既存の規則どおり）。同じ DB の他の作品も同じ待ちで、既存の動きであり、この直しでは変えない。
- 旧い版で既に RETRY_EXHAUSTED になった Run（この直しより前に、使い切った idle の Task が終端した行）は、この直しでは書き換えない。新しい epoch が来るまで残る。
- 閉じてから範囲の公開までは readiness は Incomplete（`cursor-acknowledges-before-feed-head`）として読まれる（判断 12）。
- 壊れた Task の行（failed・cancelled・期限が NULL か読めない running）がある時は、基点と同じく STALE で recovery へ渡り、自動では進まない（判断 2 の (c)）。他の作品を選べるようにする変更（選択順）は今回はしない。
- 期限の文字列が数字だけの時は、SQLite が通日（Julian day）として読む。`claim_next_task` も同じ読みで、今回は変えない。
- head が through と同じ（0 を含む）形の試験は、through=1 の fixture で代表させる。through=0 の専用の fixture は入れていない。
