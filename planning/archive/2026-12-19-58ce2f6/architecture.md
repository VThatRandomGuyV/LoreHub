# LoreHub — Working architecture
Reviewed 2026-12-19 · Main at `981e662` (#58 merged) · G1.5 PR4b open in [#59](https://github.com/VThatRandomGuyV/LoreHub/pull/59).

## Game build isolation

Proposed for [Track B](roadmap.md#track-b-for-game-builds-and-playtesting) on 2026-12-19. The supported single-host Compose deployment and fixed-purpose semantic runner stay unchanged.

- A trusted checkout step verifies the server, repository ID and immutable revision and materializes all required files. The build runs in a clean, disposable workspace without Lore, API, administrator or publishing credentials. A fixed engine preset can still execute project code. Allow only explicitly trusted projects.
- Identify builds by server, repository ID, revision, engine version, target, configuration and recipe version. A semantic processor upgrade must never trigger a rebuild. Record validation, export and gameplay results independently of the diff.
- Start with manual execution and local files. If automated later, reuse discovery and job coordination where practical. Check enrollment separately, resolve the actual revision through Lore and keep polling for recovery. A hook can wake discovery. It cannot authorize execution.
- Keep engine workloads, disk budgets and artifacts separate from the report worker and JSON store. Promote only the tested bytes after success. A failed or stale attempt must never replace a newer passing build. Any future download must enforce current access to the source repository.

No new worker protocol, remote host support or storage service is approved by this proposal.

## PR #58 — Merge reconciliation (2026-12-19 local)

Observed #58 merged on 2026-12-15 as main 981e6620773ece483e4bdffad1798809eff8bda8, matching GitHub merge commit; reviewed head 67d29e1402f5ffe6cb17b7d47c1b2d320353d680. No open PRs. The connector-returned merged commit diff matches the reviewed PR diff exactly (48 files); full tree/binary identity was not independently verified. F178–F180 closed on observed merge. No deployment or production regeneration verified.

Preserve merged v8 handler/store/web boundaries; PR4b must investigate Unreal INI semantics and processor/cache effects through existing contracts. No new infrastructure or push-hook work in this slice.

## PR #58 — Final G1.5 PR 4a re-review (2026-12-15 local)

PR #58 head 67d29e1402f5ffe6cb17b7d47c1b2d320353d680, main 16096ca: final architecture and scope pass. F179 residual resolved through one-pass predecessor indexing, per-label identity maps and cap-aware row construction in godot-diff, preserving exact semantic matching and existing processor v8 record/handler/store/web boundaries. F178/F180 previously resolved. No new dependencies, services, schema or version bump in correction. Recommend owner merge reviewed head; PR4b Unreal Config INI remains a separate scoped reuse-first assignment after observed merge and owner authorization.

## PR #58 — Second G1.5 PR 4a review (2026-12-15 local)

PR #58 head 6c42f81, main 16096ca: architecture and scope pass. F178/F180 resolved; F179 ordering semantics corrected, but repeated full autoload scans and same-label linear lookups must be replaced by precomputed maps. Keep the existing parser/handler/store/web boundaries, processor v8 and record contract. No architecture or infrastructure expansion.

## PR #58 — G1.5 PR 4a independent review (2026-12-14 local)

PR #58 at 6fe1774, base/main 16096ca: architecture and scoped reuse-first approach pass. Existing godot-diff Variant reader, new ConfigFile layer, same handler/worker/store boundaries, v8 compatibility filter for project.godot no_handler, additive section/setting records and existing web projection. No new dependencies/services. F178–F180 are local correctness/acceptance corrections; preserve bounded parsing and records, deterministic semantic output and versioned cache. No deployment or regeneration authorized.

## PR #57 — Merge reconciliation (2026-12-14 local)

Observed PR #57 merged; main is 16096ca12405144a23cd2261635261a2d2abea16, matching GitHub merge commit, with no open PRs at check. Final reviewed head e45a8d953fb9e115ef38343ca1e6d1f302fe72cd; F174–F177 closed by prior review. Merge observed, not performed by reviewer. No deployment or regeneration verified.

PR4a must preserve existing package boundaries and v7 structured-record, limitation and projection semantics; investigate processor/cache implications and report any required decision. No infrastructure expansion.

## PR #57 — Final G1.5 PR 3 re-review (2026-12-14 local)

Main 4464a5f370f417468a2760d01b3526796d4efbd8 unchanged; sole open #57 head e45a8d953fb9e115ef38343ca1e6d1f302fe72cd, three ahead/zero behind, mergeable clean on recheck (initial false); incremental 3 files +35/-5, overall 26 files +2562/-62. F174–F177 resolved at source and reported regression level. Review pass; recommend owner merge exact reviewed head. Architecture/scope pass, no new blocking finding. No deployment, regeneration, merge, formal GitHub approval or next assignment performed.

F175 residual closed: changeview.ts entityFoldable requires added/removed, no field or values, no rowCut/textCut/fieldCut/editorOnly. Sibling loop invokes it and retains leaf, distinct identity, parent and threshold checks. Regression exercises 10 valid additions/removals, each cut flag at threshold, reordered and changed operations; shared view test helper checks both placement and render-plan accounting. Reviewer inspected exact incremental patch/source/test helper and independently exercised isolated equivalent eligibility predicate; author reports old-predicate negative control. Docs updated.

Unified web plan consumes existing v7 projection; no change to processor, API, handlers, authorization, storage, infrastructure or dependencies.

## PR #57 — Second G1.5 PR 3 review (2026-12-14 local)

Main 4464a5f370f417468a2760d01b3526796d4efbd8 unchanged; sole open #57 head f49e113fe9614e0aa5b82b04dbd4ee6574e49153, two ahead/zero behind, mergeable clean on recheck (initial false); incremental 12 files +640/-221, overall 26 files +2532/-62. F174/F176/F177 resolved at source and reported regression level; F175 substantially corrected but narrow entity-fold eligibility residual blocks merge. Architecture/scope pass. No deployment, regeneration, merge, formal GitHub approval or next assignment.

Unified rendering plan consumes existing v7 projection; no changes to API, handlers, authorization, storage or infrastructure. Correct entity fold eligibility only.

## PR #57 — G1.5 PR 3 independent review (2026-12-14 local)

Observed #56 merged into main as 4464a5f370f417468a2760d01b3526796d4efbd8. Sole open PR #57, G1.5 PR 3 web-only, head c975e2accd07a837a579c9b622fe890f0956e0a1, 1 ahead/0 behind, mergeable, 26 files +2112/-61. Architecture and scope pass; request changes F174–F177 before owner merge. No deployment, production regeneration, merge, formal GitHub approval or next assignment.

Web-only presentation consumes v7 API records; no processor/API/handler or infrastructure changes. Preserve existing authorization, bounded projection, conservative fallback and original text contract. F174–F177 are local web corrections, not architecture changes.

## PR #56 — Final G1.5 PR 2 re-review (2026-12-14 local)

Main 0a86ba72a7d32ac62e14b26c11ad5996f5673b25 unchanged; sole open #56 head 78c29eea57a97527c88a4d61e3d148682e313dba, three ahead/zero behind, mergeable on recheck (initial false); incremental 3 files +100/-12, overall 46 files +2733/-244. F169–F173 resolved at reviewed source and reported regression level; recommend owner merge exact reviewed head. No new blocking finding or architecture/scope deviation. No deployment, regeneration, merge, formal GitHub approval or next assignment performed.

F171 residual closed: showScalarBounded/showRefBounded return explicit text/cut; no Infinity rendering in override helper; scalar escaping bounded by display limit plus cut mark, reference parts sliced before joining, original row display functions delegate to same bounded output. Combined display-only value prioritizes reference within 200-character record; retains cut when any part shortened and never exact. Original semantic rows/counts unchanged. Existing linear quoting scan acceptable; no new full scalar escaped allocation. New regression spies JSON.stringify on million-control-character override in both directions and checks row/record/reference and negative control (reported); equivalence cases cover boundaries and surrogate pair.

E0/E1/E2, transport, package boundaries, processor v7 unchanged. PR3 original wording/flat for combined display-only override records, no folding; legacy v6 compatibility and existing F039 worker log bounds retained.

## PR #56 — Second G1.5 PR 2 review (2026-12-14 local)

Main 0a86ba72a7d32ac62e14b26c11ad5996f5673b25 unchanged; sole open #56 head bf280e34977caccfebe4bb21429b7fca53c4465b, two ahead/zero behind, mergeable on recheck (initial metadata false); incremental 11 files +264/-26, overall 45 files +2639/-238. F169/F170/F172/F173 resolved at source and reported regression level. F171 semantic omission corrected but residual bounded-rendering issue blocks merge. No architecture/scope change, deployment, regeneration, merge or next assignment.

F171 residual: packages/unity-diff/src/diff.ts override value helper compares showScalar/showRef at default limit against calls with Infinity. showScalar can JSON.stringify an entire scalar if it begins/ends with whitespace or includes control characters; default parser maxScalarLength is 16 Mi UTF-16 code units, and escaping can substantially expand temporary allocations. This breaks the bounded display rendering discipline just to decide cut. Track truncation explicitly or conservatively flag oversized values without full rendering; preserve combined display-only scalar/reference, original row/count and focused escaped-large-value regression. No new finding ID or full-suite repeat under D028/D030.

Existing E0/E1/E2 and transport unchanged. F173 uses bounded existing worker stderr forwarding under F039; do not bypass it. PR3 must preserve original wording for combined display-only override records, never fold them.

## PR #56 — G1.5 PR 2 independent review (2026-12-14 local)

Observed #54 merged as 567f36e1c746156238d1b9d2109d6505a9068d57 (reviewed head d954891); #55 merged as 0a86ba72a7d32ac62e14b26c11ad5996f5673b25 (head f181271; F166–F168 correction responses reported; identical tree reported by author, not independently verified). #56 sole open PR, base/current main 0a86ba7, head 9cd4851bde4fc7ee0077b2a77b2698577257e347, mergeable, 43 files +2381/-230. Architecture/scope pass, changes requested F169–F173. No deployment, regeneration, merge or next assignment authorized.

Keep additive E0 typed limitations / E1 graph views / E2 optional records in existing envelope; same producer, publisher, authorization, API projection and standalone handlers. F169–F171 exact evidence and grouping/fallback, F172 representable recorded dates, F173 worker omission diagnostics using existing logs. No new service, dependency, transport, parser scope or UI change.

## PR #54 — G1.5 final design review (2026-12-13 local)

Main 5b712e79f7b79497d6a381bd163e749f1e75936a unchanged; sole open #54 at d954891fee423b090ef7ebfa4ea2757190ee5ed2, three ahead/zero behind, mergeable, one docs-only file +817. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/54#issuecomment-7685599835. Prior planning 6f8958b7403161d5b8323a26f5e312fa5808cafa. Review pass: F162–F165 resolved at design level. Recommend owner merge exact reviewed head; no further design correction/test cycle under D028/D030. No implementation, formal GitHub approval or merge performed.

F163 resolved: optional records after existing E0+limitations/E1 graph views, whole-file sections with bounded E2 and base fallback; no new transport or service. Identity-phase atomic limitations and records state/count, old projection precedence (not identical bytes under saturation), prefix annotation of sent rows only, distinct stored/response omissions. Scoped full segment identities, exact/cut values, bounded fields/record/file/report. Implementation gates: account for punctuation and actual configured max, sanitize/forbidden checks at widest envelope and worker limits, preserve graph/legacy semantics; field paths and exact values must be lossless in semantic context (especially references), no folding by type alone or missing/ambiguous data; use full typed value equality and original-row fallback. F164 resolved: v6 fixed reasons, v7 emission-site codes, no parser resume on malformed/global cap, positional nested diff only after parsed boundary. No new architecture beyond additive data contract.

## PR #54 — G1.5 second design review (2026-12-13 local)

Main 5b712e79f7b79497d6a381bd163e749f1e75936a unchanged; sole open PR #54 at 8c86c14e7ea58ca201b1f9de1a221777e605cf87, two ahead/zero behind, mergeable, one docs-only file +589. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/54#issuecomment-7685417334. Prior planning a5ed8b555a51eba5a394369b82bdceac390daa45. Architecture and revised scope pass; F162/F165 resolved at design level, F163/F164 substantially corrected but narrow residual contract/acceptance changes required before owner merge. No implementation or formal GitHub approval.

Retain standalone handlers, additive optional stored record/limitation sections, existing bounded publisher and projection, no new service. F163 residual: reserve mandatory per-file structure states/counts in identity accounting before pass 1, preserve existing legacy content precedence rather than impossible byte-for-byte promise under a saturated budget; only project records with corresponding available original change text, account for truncation/omission and do not double-count; limitation list all-or-none, nonempty when partial and conservative absent/invalid. Bound full field arrays, total record bytes, validate op/kind correspondence, type/value representation and exact scoped identity. Optional section must not displace base semantic report in producer/publisher; fallback if no capacity. F164 residual: stage v6 reasons vs v7 codes explicitly; no unsafe parser recovery after global resource exhaustion. No broad redesign.

## PR #54 — G1.4 replay findings / G1.5 design review (2026-12-13 local)

Main 5b712e79f7b79497d6a381bd163e749f1e75936a unchanged; sole open #54 at 5b723e6ec0c3cdc93081b1c78ebc9848af597bc4, one ahead/zero behind, mergeable, one docs-only file +211. Prior planning 2473d5deb5bd75b8c97c6e91408cac51049c3b14. Owner says more open to increased parser coverage because it is LoreHub's strength. Architecture/direction pass; request focused design revision F162–F165 before owner merge. This is not implementation authorization or formal GitHub approval.

Keep offline parsers, producer/publisher, bounded report store and existing API/UI; no new infrastructure or runtime editor. F162: retain real incomplete, omitted and error indicators; distinguish unverified class from true omissions only with reliable typed evidence, old reports default conservative. F163: stored Unity/Godot fields are display strings and often truncated, not exact group keys, values or event-specific payload; use lossless presentational grouping only, preserve raw summary, count and expand; no inferred matches. If exact identity/typed data or status provenance is required, separately scope additive report contract, validation, generation/version and old-report fallback. Projection charge all fields, preserve exact file/graph identities, legacy summary/event counts and fail-closed validation; no silent double-budget starvation. GUID naming later must use correct repository and revision per side, bounded and authorization-scoped. Parser improvements stay in handlers with existing report limits; no arbitrary parsing on API.

## PR #53 merged — G1.4 handoff (2026-12-13 local)

Observed PR #53 merged at main 5b712e79f7b79497d6a381bd163e749f1e75936a; reviewed head 050f1ad3620ed5c527bc1cf9a17209fcd4ad502a. Identical full tree c5f43e8b7be3b987fac2660e023d70e5d4d77159. No open PRs. F157–F161 resolved; G1.1–G1.3 complete on main within reviewed scope, not deployment or real data validation. Prior planning 0d5ecc03c6de7f418a23189417ad0904024b4d64.

Owner asked for next prompt. G1.4 real game-jam replay: selection and explicit authorization of one local complete clone/branch, isolated empty native Lore target, environment/credentials and operational readiness first. No private source access, network fetch, deployment or existing server changes inferred. Use inventory, strict default policy (owner approves omissions), bounded import, complete verify --content, existing bounded enqueue and ordinary runner, compare representative reports against original Git/editor where practical. Report coverage, correctness, performance, usability, defects/reproduction, priorities and owner decisions without private assets/metadata/credentials in public artifacts. G1.5 based on real findings, not speculative expansion. D028/D030 and 30-minute stop rule retained. No new infrastructure/SDK/scheduler or broad parser work; focused PR only if actual blocker warrants it and owner agrees. Reviewer reconciled merge and provided prompt; no real data/deployment/merge action or additional test execution.

## PR #53 — G1 final corrective review (2026-12-13 local)

Main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7 unchanged; sole open PR #53 reviewed head 050f1ad3620ed5c527bc1cf9a17209fcd4ad502a, five commits, 32 files +3629/-12 overall; incremental five files +44/-6. REST mergeable true/clean on recheck. Prior planning 99321543804dc13651f96a03b870c081e082af13. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/53#issuecomment-7682574889. **Review pass; recommend owner merge at this exact head. F157–F161 resolved; no remaining blocking findings.** G1.1–G1.3 reviewed implementation ready for merge, not yet on main or deployed.

F161 resolved: state.ts isCanonicalServerUrl compares the stored server URL to shared canonicalServerUrl (export verified in lore-client index), catches invalid inputs; accepts canonical lore:// and lores:// without credentials/path/query/fragment. Existing CLI useToken still invokes checkTokenServers before loading token. CLI and docs corrected; test accepts TLS and loopback plaintext manifests and refuses invalid schemes, credentials, paths, noncanonical host and missing host without a lock. No change to credential policy or architecture. F157–F160 remain closed within documented private-state/quiescent-source assumptions.

Retain current architecture; no new infrastructure before G1.4.

## PR #53 — G1 third review (2026-12-13 local)

Main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7 unchanged; sole open PR #53 revised head 892fbf7c6bb4cdd707e854f8cadf65f9498db489, four commits, 32 files +3591/-12 overall; incremental 8 files +222/-30. REST mergeable/clean on recheck (initial normalized metadata false). Planning before review afbd86b8ccf991b9046f172bb6100c12d21773b3. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/53#issuecomment-7682460742. Architecture/scope pass; F157–F160 resolved within reviewed assumptions; one new narrow regression F161 blocks merge.

Preserve shared server URL and TLS credential rules; fix F161 without architecture change.

## PR #53 — G1 corrective review (2026-12-13 local)

Main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7 unchanged; sole open #53 revised head 23bcc7b442482b02d398c914ed8769ec2760a06b, mergeable, 3 commits, 32 files +3388/-12 overall; incremental 17 files. Planning before review e5e38715a405edc5eef9ee08f2cbdabbcda0d620. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/53#issuecomment-7682099798. Architecture and scope pass; F158 and F159 resolved within stated quiescent-source/manual recovery assumptions; F157/F160 residual corrections required before merge.

Maintain existing architecture. Correct only path containment/state ownership and pinned-chain/policy checks.

## PR #53 — G1 independent review (2026-12-13 local)

Main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7 unchanged; sole open PR #53 head 0f1035e3fc71e9113d81d0a388b559ce6083c707, mergeable, 2 commits, 28 files +2543/-12. Prior planning 0010ec959e9ea556da9cf3af275a70d453638e55. **Changes required; do not merge yet.** G1.1–G1.3 architecture/scope pass: official pinned SDK revision-tree writes, first-parent native replay, separate CLI package, existing enqueue/runner/browser, no new service, scheduler, Git backend or SDK bump.

Correct source/state isolation, single writer/repair, immutable omission decisions, mapping and provenance verification without a new service or storage architecture. Recommend accepting separate small Godot/Unity web report validator fix in this PR (needed for G1 browser replay), author timestamp and names in Lore/private emails in state, first-parent flattening, opt-in explicitly recorded omissions only after F159, manual bounded enqueue for first scratch run; author display follow-up only if actual review workflow needs it, test:web environment fix separately if needed. Owner retains all decisions; no real game-jam source/target authorization inferred. No new infrastructure or broad suite rerun. Correct F157–F160 on same PR before owner merge; G1.4 separately authorized after reviewed merge/readiness and approved scratch repo/credentials.

## PR #52 merged — C4 closure and G1 Git history replay (2026-12-13 local)

Observed #52 squash-merged at main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7; reviewed head 703f5df55e4a160379554552847cd555751f2c17; identical full tree f5f1f3d7ed1f41426387a962bfea1df0c6d5327a. No open PRs. F142 and F154–F156 closed within reviewed scope; C4 and C1–C4 distribution track complete on main, not a deployment or real migration claim. Prior plan 7700b4e5f96acdbb7bf258d3ef3bc9a2476974d0. Owner explicitly requested adding Git history import for replay/testing past game jams and an implementation prompt on 2026-12-13. This supersedes generic usage/demo assignment with G1, not a renewed infrastructure track.

Git local immutable object reader → verified import manifest/pinned head and bounded native Lore revision writer → fresh authorized Lore repository → existing discovery/explicit bounded enqueue → existing SQLite job keys/runner/semantic handlers/publisher → existing browser. Keep Git-specific logic out of differ packages and normal Lore browse/report path; no Git backend or engine execution. Prefer supported official API and reuse-first probe, no raw Lore storage manipulation. Maintain immutable original SHA → Lore revision mapping and provenance independently of native metadata limitations, protected with repository-equivalent access and without exposing private author emails or paths beyond authorized scope. Use exact IDs, scoped existing credentials, TLS, no shell interpolation of untrusted repo/path/ref data; treat Git content as untrusted data, disable hooks/filter execution, avoid unsafe working-tree extraction, avoid executing repo scripts; no arbitrary URL fetch. Backfill reuses existing idempotent key and limits; explicitly report counts.

Owner accepted direction and requested planning + prompt; first-parent local import, native Lore rather than Git backend, bounded historical backfill and no remote integration are reviewer-proposed initial design constraints, presented to owner in handoff (not evidence of implementation). No assumed support in pinned SDK. Preserve original SHA/metadata and precise snapshots, explicitly label losses, never silently skip LFS or unsupported types. Owner retains actual game repository selection, authorization to read assets, target/migration, merge and deployment. No new public endpoints, Git auth integration, continuous sync, full DAG import, AI summaries, SDK upgrade, processor change, GHCR/signing, dedicated services or additional orchestration without separate decision.


## PR #52 — C4 final re-review (2026-12-13 local)

Main a2c5fe821ba81e8ef1d9f1ee6469302f50e3221d unchanged; sole open #52 head 703f5df55e4a160379554552847cd555751f2c17, three commits, REST mergeable/clean on recheck (initial normalized metadata false), overall 5 files +772/-6; incremental docs/migration-compose.md +71/-42. Planning before review 3d1f43e277f89ae4975ce7f803acbfb724029416. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/52#issuecomment-7679818020. **Technical review passes; recommend owner merge exact reviewed head.**

F154/F155 residual resolved at source/reported test level: checked Docker queries before emptiness, preflight daemon identity recorded and checked during copy/rollback even with no containers, setup daemon record compared when present, checked inspections and teardown/re-list; ss failure stops before filtering, scan distinguishes exit 1 from other grep/pgrep errors, crontab reads checked, known unit states required, /proc inspection errors stop except vanished process. Cutover checks daemon before marker. F156 remains resolved; F142 accepted on scoped author-reported Ubuntu KVM cgroup v2/reboot evidence. No new blocking findings.

Recommend accepting all disclosed C4 deviations, including quiet jobs and manual guarded procedure. Owner merge and real migration remain separate decisions. After observed merge, close C4 and freeze speculative infrastructure; next proposed owner-authorized task: bounded product usage/demo/release readiness, review representative game commits with approved scratch assets and document concrete workflow gaps, prioritize only actual blockers. If owner elects real installation migration first, host-specific read-only preflight, off-host backups/recovery readiness and separate explicit cutover authorization are required; no actual migration or real-data use implied by this review. No dedicated migration helper, processor-version change, GHCR/signing, new service or routine test expansion. D028/D029/D030 retain. No formal GitHub review, merge, deployment or real source access performed.


## PR #52 — C4 second review (2026-12-13 local)

Main a2c5fe821ba81e8ef1d9f1ee6469302f50e3221d unchanged; sole open #52 head 13b07b32e2c7f788304b99850af8a20ceb118a79, two commits, mergeable, overall 5 files +743/-6; incremental two documentation files +503/-227. Planning before review c9ec942be0ae5a993b90150e8fc8befe2442dfa7. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/52#issuecomment-7676376229. C4 scope and architecture pass, F156 resolved; F154/F155 substantially addressed but one residual blocking fail-open inspection issue.

F154/F155 residual (high): migration-compose.md:169,249,253,325–329,365,509,514–532: `test -z "$(project_ids)"` masks a failed Docker query; `ss | ... | grep ... || true` masks a failed socket inspection, even under bash -euo pipefail. Docker daemon identity is checked only if project IDs were returned. On an unavailable or wrong daemon rollback can skip teardown and treat absence of observations as proof the target is down, then unmask source; fence can likewise pass when inspection fails. Independently reproduced the Docker and ss shell behavior with local Bash stubs. Require separately successful assignments for Docker queries and socket listings before testing emptiness; confirm local Docker endpoint/recorded daemon even with zero results if setup began; distinguish pgrep/grep no-match from errors (including crontab read), and do not mask unexpected inspection errors. No new helper/state machine or broad test; focused failed-query stub cases only. Keep source masked on uncertainty.

Recommend accepting quiet jobs instead of drain and manual fail-closed blocks with corrections, plus previous C4 deviations. No additional Docker rehearsal, bare-metal test, full suite, product code, infrastructure or new milestone requested. After focused correction and review, owner merge; then prioritize product usage/demo/release. No formal GitHub review or merge, no production access or deployment.


## PR #52 — C4 independent review (2026-12-13 local)

Main `a2c5fe821ba81e8ef1d9f1ee6469302f50e3221d` unchanged; sole open #52 `ec99440dc6db7ca6759ea15fbac3f9cdc65c8000`, mergeable, 1 commit, 5 files +467/-6. Planning before review `f8b2cd74d00a2769887cab8a8617ec8d27996cf8`. **Changes requested F154–F156; do not merge yet.** C4 scope and architecture pass. Keep C1–C3 topology, APIs, stores and guard; manual operation is acceptable only with explicit exclusivity, pre-publication durable boundary, complete source fence and verified rollback. F154 (high, blocking): migration-compose.md:308–327,330–343 pre-cutover rollback has no hard check of the durable cutover boundary or confirmed Compose teardown; failed `down`, checksum comparisons or unit checksum checks do not prevent unmask/start. Require matching checkout/root/project/daemon, explicit exclusive operator control and a durable pre-publication cutover marker checked by rollback; if marker exists/ambiguous or target teardown, source hashes or unit verification fail, STOP, leave source masked; no restart until verified. F155 (high, blocking): lines 124–181,359–362 fence only five services, but operations.md supports scheduled backup/snapshot and other host writers; disable/suspend relevant cron/timers, wait for in-flight scripts, fence non-unit/manual Lore/runner processes and operator/admin writes, check ports and source paths before copy, preserve original timer/unit states for rollback and keep old writers disabled after cutover. Require fresh disjoint target/work paths and no competing Compose project before any copy/down; explicit no writes from local operators/containers during loopback validation. F156 (medium, blocking for runbook): lines 265–305 `setup` takes its guard and changes files before step 9 (lorehub:1054–1085); a failed step 1–8 after guard creation needs `setup --resume`, not a fresh invocation. Distinguish pre-guard refusal from guarded setup and restore reconciliation. Compare only successfully obtained records; stop on failed command/inspection, including hash pipeline/SQLite errors, and take a stable baseline (no new client writes; quiesce jobs for this narrow rehearsal path rather than permit unspecified job-row differences). Do not relax reconciliation or infer read-only enforcement from the guard. Narrow runbook corrections and one disposable failure-path check or shell-stub demonstration; no new migration helper, product code or full suite.

Recommend accepting manual migration/restore guard reuse, moved systemd unit files for masking, backup/restore of private state copy, regenerated admin token and rebuilt browser clones, deferred drain (require quiet jobs in the documented path), conservative cutover before publishing Lore and forward-only recovery, manual config carryover, hostname preservation and executable build.sh mode. Owner disposition remains separate; no weakening of fences. F142 meets scoped gate on author-reported evidence; real host-specific preflight, access/ingress and explicit owner authorization before actual migration/real-data use remain. No new infrastructure, processor change, GHCR, deployment, actual migration, formal GitHub review or merge. After C4 correction/re-review and owner merge, prioritize actual usage/demo/release.


## PR #51 merged — C3 closure and narrow C4 handoff (2026-12-13 local)

Observed PR #51 squash-merged into main `a2c5fe821ba81e8ef1d9f1ee6469302f50e3221d`; approved head `544139515f37dd9c13e69507e2b0d0eebb2c9d4b`. Compared against common baseline `1e1cb4a`: same ten changed paths and all ten blob SHAs match. No open PRs. C3 closed; F148–F153 resolved. Planning before reconciliation `9991d0bf542c87d3e957ce7d957d767d1c89eeb2`.

Next assignment C4, subject to owner issuing prompt: §14/§18 migration rehearsal only on a disposable synthetic systemd installation and a separate copy. Prefer a documented operator procedure and reuse C1–C3 tools; recommend deferring a dedicated migrate helper/guard implementation if an explicit manual maintenance fence is sufficient (report design deviation for owner review, no weakened safety). Preserve server key, repository IDs, grants, jobs, reports, enrollments/checkpoints, runner and existing team credentials; verify unchanged Cloudflare origin/Host configuration without real tunnel credentials; test pre-cutover rollback and source data checksums, record simulated cutover time. No real server access, pilot data, production tunnel, deployment or real cutover authorized. F142 native Ubuntu LTS cgroup v2 actual reboot mandatory before migration/real data; report blocker if suitable disposable host unavailable, do not claim certification from WSL. No broad tests or speculative infrastructure; after C4 prioritize actual usage/demo/release.


## PR #51 — C3 third review (2026-12-13 local)

Main `1e1cb4a638c7194c82844622614199f8bae8df38` unchanged; sole open #51 head `544139515f37dd9c13e69507e2b0d0eebb2c9d4b`, 3 ahead/0 behind, mergeable on recheck, 10 files +1866/-60 overall. Revision from e5b8b43: 4 files +63/-41. Planning before review `cee3d2db093a6885be1e6c47e21e78511298e385`. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/51#issuecomment-7668040227.

Technical review passes for narrowed C3. F149 residual resolved: rollback_mode (lorehub:2307–2318) preserves recorded restore mode before any store replacement, never reclassifies it as image-only on retry, and checks restore leftovers at 2280 before repeating the restore. F153 resolved: removed unsafe manual upgrade fallback and failed-restore abandonment shortcut, including helper continuation text and design/operations docs; any begun restore must reach reconciliation before activation. F148–F153 resolved at source/reported test level pending merge. No new findings or requested changes.

No new recovery state or service. Sticky restore-mode intent and mandatory reconciliation preserve authorization safety; unsupported recovery shortcuts removed. Preserve existing architecture. Recommend owner merge exact reviewed head, accepting disclosed deviations and narrower C3 scope (no drain, restore abandonment, manual upgrade bypass, or processor-version changes). No formal GitHub review or merge performed. After observed exact-tree merge and separate owner authorization, C4 limited to §14/§18 migration rehearsal on a copy, F142 before migration/real data, no source mutation or actual cutover without explicit approval. Prioritize real usage/demo/release; freeze speculative infrastructure. No additional C3 work or broad test campaign.


## PR #51 — C3 re-review and narrowed scope (2026-12-13 local)

Main `1e1cb4a638c7194c82844622614199f8bae8df38` unchanged; sole open PR #51 head `e5b8b434be4ebc958d445608e0f8bf5d610779b0`, 2 ahead/0 behind, mergeable on recheck; revision touches 4 files +339/-140. Planning before re-review `caa47790fcc9d96edda8ef71f87a5eeb3f6340f1`.

Owner direction (2026-12-13): finish C3 narrowly, prioritize real product use and release over speculative infrastructure. Manual recovery is acceptable if safe; prefer removal/deferment to additional orchestration. Require a justification for each new requirement: needed at all, needed now, simpler alternative. Recommend accepting removal of restore --continue and upgrade --drain, deferral of processor-version changes (mismatch refused), new-host setup --restore, and documented snapshot interruption recovery. No additional feature work or broad test matrix. Finish C3, then separately authorized C4 and supported-target gate F142 before migration/real data; freeze infrastructure expansion and prioritize real game PR workflow/demo/release.

Preserve reconciliation after any store replacement, including rollback retries and manual recovery. Normal restore phase and resume fencing, ingress record before mutation, and new-host setup restoring stores before API activation are sufficient for narrowed scope. Do not add an architecture service or more recovery automation.


## PR #51 — Compose C3 independent review (2026-12-12 local)

Main `1e1cb4a638c7194c82844622614199f8bae8df38` unchanged; sole open #51 at `868aed435332ab5738f16a682b675e4510bab61d`, 1 ahead/0 behind, mergeable, 10 files +1642/-57. Planning before review `0c2a942cea3a43fa4191b653c94500335d27eb9d`.

C3 extends host/root flocks and guard, existing backup/restore tools, immutable image ID switching and isolated drill without new services/dependencies or semantic contracts. Preserve explicit restored/unchanged/unknown outcomes and reconciliation, fence actual running writers/ingress on continuation, persist pre-operation identity and ingress before actions/cleanup, fail closed on inspection errors, bootstrap restored credentials plus job store before setup starts discovery/provisioning/runner. F149–F152 require corrections in current PR, no architecture redesign or C4.

## PR #50 merged — C2 closure and C3 handoff (2026-12-12 local)

Observed #50 merged into main `1e1cb4a638c7194c82844622614199f8bae8df38`, tree `a5be14f43c972242f6fc8700fba87f8fb0ae2126` exactly equals reviewed head `125861e90e586f32029937db77807eb218fed2e3`; no open PRs. C3 extends existing helper's host/root locks, guard and hold mechanism, recorded ingress state, ordered verified image transitions, offline backup and loss boundary, explicit continuation and reconciliation. Preserve C1 F140/F141, C2 identity and credential boundaries, OD-12; no broad bypass of identity checks for intentionally mixed guarded upgrade states. Reconcile checkout-side configuration layout with safe relocated restore and original installation unchanged. No new topology or core contracts.

## PR #50 — Compose C2 third review (2026-12-12 local)

Main `6ad9e9a` unchanged; sole open #50 revised head `125861e90e586f32029937db77807eb218fed2e3`, one correction commit (3 files +120/-49), REST mergeable clean on recheck. Planning before review `5ceea68`. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/50#issuecomment-7664063556. F146 correction preserves guard and hold/start fence, records begun steps, reports observed state and unconfirmed cleanup, and documents activation/early verification exception. No wrapper, topology or contract changes. Recommend accepting bounded post-confirmation activation deviation; owner disposition pending. F148 low diagnostic issue, no architectural impact.

## PR #50 — Compose C2 second review (2026-12-12 local)

Main `6ad9e9a` unchanged; sole open #50 revised head `4903278badc18b31b614b4aebe7def4c375b362a`, one correction commit (5 files +410/-70), REST mergeable clean on recheck. Planning before review `6b3a267`. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/50#issuecomment-7662544132. Preserve existing topology and contracts. Accept host-wide and per-root flock, local daemon record and Compose dry-run identity, read-only DB/WAL copy. F146: guard step is an intent checkpoint, not proof that following action completed. Correct recovery wording/cleanup reporting and distinguish current running/held status from last observed health; no new wrapper or runtime dependency needed. Bounded post-deletion activation deviation remains owner decision.

## PR #50 — Compose C2 independent review (2026-12-12 local)

Main `6ad9e9a96c66c01951f5a93a53ad92a2330e8d98` (#49 merged, reviewed tree); sole open #50 at `b4a8ffc6c45ec854d57fe078225ad019a96d4d24`, mergeable, 8 files +1688/-43. Planning before review `e2c9a4c`. C2 authorization reported by PR author. No core topology, application contract or processor change requested; preserve F140/F141, fixed UIDs, per-service mounts, separate credentials and OD-12. F143–F147 require consistent helper/project exclusivity, actual mount identity and local daemon checks, non-mutating unlock validation and truthful activation interruption fencing. No new service or runtime dependency requested.

## PR #49 merged — C1 closure and C2 handoff (2026-12-12 local)

Observed #49 merged into main `6ad9e9a96c66c01951f5a93a53ad92a2330e8d98`, tree `e5ba73af0407f539b37c06588f00b2f7977dbc73` exactly matches approved head `8102ecc`; no open PRs. Owner accepted F140 topology and F142 deferral in `7f97ad4`.

Merged C1 implementation supersedes conflicting design descriptions of the build path, per-service config mounts and optional Cloudflare topology. C2 must preserve committed-tree build, UID 10006, separate edge/relay/gate and fail-closed ingress; align documentation and helper. No new topology changes authorized.


## PR #49 — Owner disposition (2026-12-12 local)

Owner explicitly accepts both reviewer recommendations: the revised Cloudflare-only ingress architecture and deferral of F142. PR #49 remains open and mergeable at exact reviewed head `8102ecc6f1ce9fee7df7a1b3819e2f01bab1669e`; main remains `e0e305a`.

Owner accepts the Cloudflare-only edge holder, ingress relay/gate, socket volume and UID 10006; core single-host topology unchanged. Reconcile design and C2/C3 helper checks with approved implementation.


## PR #49 — Compose C1 re-review (2026-12-12 local)

Main `e0e305a` unchanged, sole open #49 revised head `8102ecc6f1ce9fee7df7a1b3819e2f01bab1669e`, mergeable, three commits ahead of previously reviewed `b3c213a` (eight revised files). Planning before review `a105e44`. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/49#issuecomment-7661081366.

F140 technically resolved with bounded optional cloudflare-only deviation: edge namespace holder, ingress relay, gate and socket volume, UID 10006. Core net/Lore/API/runner unchanged; same origin URL, per-connection authentication probe, no new dependency. Recommend owner accept deviation; no implicit approval. F141 committed-tree build replaces Compose build. Reconcile design during C2/C3, reserve UID and inspect both networks/profiles; fence all ingress and verify same image IDs for gate/relay as part of guarded upgrade/recovery. No change to processor/protocol or persistent stores.


## PR #49 — Compose C1 independent review (2026-12-12 local)

Main `e0e305ac34d3237c349fc1febd71bd8156b6377a` (#48 merged, exact reviewed tree); sole open #49 head `b3c213a12560c5808070bc2f6758167827ee86ab`, mergeable, 19 files +1533/-6. Planning before review `dc262cd`.

C1 implementation preserves approved shared network namespace, separate API/runner mount and PID namespaces, fixed users, local image, API-owned SQLite/reports, source-derived processor version 5 and existing protocols. F140: one-shot ingress check does not protect an already running or Docker-restarted tunnel across an API mode change; retain fail-closed ingress throughout lifecycle. F141: explicit build-context boundaries needed to prevent arbitrary host checkout/state/secrets from being copied into image. No redesign, new dependency or additional infrastructure requested. F142 target-host evidence pending; no migration or production readiness implied.


## PR #48 — Compose design revision 3 re-review (2026-12-12 local)

Main `3d6b6ab` unchanged; sole open #48 revised head `af5b273bb61df37a3b80ed4a5b4898451c590850`, mergeable/clean on REST recheck (initial normalized metadata false). Revision 3 changes six files +385/-157. Planning before review `d1f15f5`; author response https://github.com/VThatRandomGuyV/LoreHub/pull/48#issuecomment-7657568638.

F136 resolved at design level: host-only exclusive operation guard distinct from per-role hold flags, retained through ordered image checks and both ingress paths; explicit held failure state, resume/abort/rollback and C3 guard acceptance. F139 resolved sufficiently for disposable research scope: per-directory unique Compose project/image tag, explicit project/directory in commands, working-directory ownership and port checks before down, port checks before restart, normalized quoted paths; no fixed-path deletion. F134/F135/F137/F138 remain resolved. No new blocker or research round. Implementation review conditions, not additional design gates: verify guard ownership atomically across continuation, revalidate preflight after acquiring guard, preserve original image/ingress state on interrupted resume/abort, and fence ingress before proceeding after interrupted operation; use actual host port mappings and fail closed on failed Docker/ss inspection in any production helper. Existing C1–C4 scope and risk-based tests stand.


## PR #48 — Compose design re-review (2026-12-12 local)

Main `3d6b6ab` unchanged, sole open #48 revised head `605dd3457e83db99706240890f9610bec60499fc`, mergeable. Revision 2 changes four files (+825/-238); author response https://github.com/VThatRandomGuyV/LoreHub/pull/48#issuecomment-7657116137. Planning before review `9b34454`.

Correction to prior planning entry: recovered earlier independent #47 review at `96c6f1a` recommending merge, all blockers resolved (duplicate placeholder refs excluded bilaterally, override coverage, hierarchy fallback and missing-list validation corrected; reported 78/78 focused tests and typecheck). Previously verified merge tree equality with `3d6b6ab`; #47 was independently reviewed before merge, not a retrospective certification. No formal GitHub approval by reviewer.

F134, F135, F137, F138 sufficiently resolved at design level: separate guarded unlock with restore-stage refusal; conditional provisioning and ingress guard; fenced migration/read-only validation and pre/post-cutover distinction with fresh-root config restore; held status, health, signal handling and OOM/active-job/namespace checks. User namespace wording corrected. Implementation conditions: operator exclusivity, not a race-proof guarantee against arbitrary root actions; keep failed restore protected, test ingress against previously successful check/config change and current running API, use offline Lore backup that does not restart masked source during migration; no extra platform matrix.

F136 remains blocking narrowly (§13.3 steps 11–13 vs failure paragraph): ends maintenance before runner/image/issuer/local-access checks complete, so later failure cannot leave maintenance in place as promised and another helper can enter. Separate exclusive operation guard from per-role hold flags; retain guard through all checks/ingress activation, explicitly define held/stopped state on failure and recovery/resume; stop local ingress too if configured. Preserve existing ordered upgrade, exact image IDs, processor checks and explicit rollback loss boundary. F139 remains blocking narrowly: build no longer deletes fixed directory and failure propagation improved, but unchanged `scripts/compose-probe/compose.yaml` has `name: lhprobe`, fixed ports and common image tag; new directory marker does not isolate Compose project. `checks.sh` immediately runs `down` against shared project name and accepts relative directory then uses it in bind paths after cd. Assign/record a unique project identity and use it for all probe commands (including README), refuse conflicting existing project/port use rather than taking it down, normalize absolute directory and quote bind arguments. Preserve disposable-only scope; smoke misuse checks, no full Docker rerun.


## PR #48 — Compose distribution design review (2026-12-12 local)

Observed #46 merged as `770dfff` (tree identical to reviewed `c84ee00`); #47 merged as `3d6b6ab` (tree identical to PR head `96c6f1a`, not independently reviewed before merge). Main `3d6b6ab`, processor 5 as reported/observed in merged release description; sole open #48 `ee651e7`, mergeable. Planning previously `535aca7`. Do not infer retroactive approval of #47 or Y decisions from merge; implementer reports owner acceptance.

Dedicated inert network namespace holder is a reasonable refinement of PD-4: preserve loopback URLs, issuer, server keys, API-owned jobs/reports, separate runner and workers, official Lore image, no distributed services. F134–F139 require narrow design/probe correction before acceptance. Preserve real-data access/backup gates. Recommend OD-1–6, 9–11, 14–15 in principle (OD-5 immutable local builds vs digest publication; OD-9 ingress guard). OD-7/8 conditional on F134/F138; OD-12 conditional on authenticated mode only, distinct credential, otherwise off; OD-13 conditional on F137. All remain owner decisions, not approvals. No C1 authorization.


## PR #46 — Track Y1 re-review (2026-12-12 local)

Y1 revised design preserves standalone TypeScript package, existing worker/handler/CLI and report boundaries; no product code or new dependency. Accept path-scoped numeric normalization, exact tuples, fail-closed special structures and bounded parser/label/order analysis as proposed. Y2 must resolve gate/status contradictions, validate whole two-sided comparison resource use and register in both handler configurations with existing integration/versioning. No deployment or operational changes.


## PR #46 — Track Y1 research review (2026-12-12 local)

PR #46 is research only. Recommend standalone `packages/unity-diff`, type-only core dependency, existing handler/CLI/report integration; no runtime editor, external resolver, new service or dependency. Preserve byte-identical meaning, exact reference/override identities, explicit partial for unmodeled structures, bounded parser and label traversal (F129–F132). Version 4→5 and compatibility deviation only with owner-approved Y2; no architecture or product change now.


## PR #44 — Stage 3 re-review (2026-12-11)

Revised #44 1e3e199: both-side navigation state, uniform translation for read-only renderer (vendor patch 4), expected-drawing checks and explicit failed-focus feedback, and response path binding/query-key identity. All corrections confined to web, tests, vendor patch and docs; no stored schema, differ, processor, runner, transport or auth change. Recommend accepting patch 4 and previously disclosed choices subject to owner. No architecture expansion or deployment authorized.

## PR #44 — Stage 3 review (2026-12-11)

#44 Stage 3 proposed viewer architecture consistent: lazy Graph route and renderer, read-only T3D adapter within apps/web, authorized generation-bound report routes and existing server-side marks. Additive per-side event target computed with marks in report-store, response-only; recommend owner acceptance. No stored schema, transport, auth, processor version or parser change. F117/F118 UI correctness corrections, no architecture redesign. No merge/deployment authorized.

## PR #43 — Merge reconciliation (2026-12-10)

Stage 2 graph-view contracts are merged in 3f2d946, identical tree to reviewed 2cebf6b. Stage 3 should consume existing authorized graph routes and server marks, keep T3D adapter and vendored renderer in apps/web, retain event-list fallback, measure R as specified, and avoid transport/schema/semantic changes. No architecture change made by reconciliation.

## PR #43 — Stage 2 re-review (2026-12-10)

Revised #43 head 2cebf6b preserves optional graph sections, semantic E0, generation-bound authorization, shared admission, publication and package boundaries. F113 nameCut distinguishes name truncation; F114 pin identity unique within each node and both wire endpoints required; F115 report-wide prefix latch across sequential sorted file processing; F116 graphViews:false selects a handler that bypasses view construction. No new architecture or transport. Recommend owner merge, not deployment.

## PR #43 — Stage 2 review (2026-12-10)

#43 proposes optional v3 graph sections inside existing envelope, semantic E0 fallback, same authorized generation-bound read routes, shared admission, bounded graph cache and v2 fallback. Scope/dependency direction appropriate. F113–F115 block merge (pin name ambiguity, PinId uniqueness, global budget prefix); F116 optional disable-path improvement. No new viewer or transport. Existing operational gates remain.

## Distribution boundary — one host (owner-directed, 2026-12-09)

Supported product topology: one Linux host, one Docker Compose project containing Lore server, LoreHub API/web and local runner/isolated worker execution; existing SQLite job/metadata and filesystem report ownership remain unchanged. Persistent volumes, private service networking, scoped credentials, bounded processing and documented backup/restore are required design considerations. Specific container boundaries and identity-provider configuration are not yet approved. Preserve independent handlers and runner protocol; do not merge parsing into interactive API requests. Remote runner capability may be retained for personal homelab experiments, but second-host configuration, validation and support are removed from active product/release scope. No distributed database, broker or scheduler. Supersedes older optional second-host delivery milestones, not their historical evidence or safety contracts. No implementation/deployment authorized.

## Active clarification — diff engine is the core (2026-12-09)

Preserve current topology and implementation. Standalone asset handlers (currently packages/uasset-diff) and VCS-neutral packages/core contracts are the reusable foundation; local before/after comparisons and CLI must work independently of Lore, network, editor, database and UI. SDK access stays in packages/lore-client; report orchestration, job execution, access, publication and visualization consume handler outputs. Engine-neutral report integration follows in-flight S3 and any bounded usability closure. Keep versioned contracts and explicit per-format coverage. Scope graph snapshot/visualization design separately, no speculative generic graph schema.

The web application is the first practical consumer, with a deliberately limited general feature set. Frontend work should normally improve semantic review or fix observed usability issues. Supported distribution is single-host Docker Compose with a local runner, existing SQLite/file report architecture and security/recovery contracts. Main has S1/S2 scoped ownership/sharing and explicitly enabled repository provisioning; historical read-only descriptions do not prohibit that path. S3 merged (#40); engine-neutral integration merged (#41). No arbitrary writes, general CI or hosting service. Optional notification-triggered early reconciliation can reuse current checkpointed discovery and job keys; polling remains recovery authority. No current implementation assignment or deployment implied.

## Active architecture and scope — 2026-12-06

Preserve the current working topology, not every implementation detail:

```text
Browser -> LoreHub API -> SQLite jobs + filesystem reports
                  | -> Lore client -> Lore server (read-only browsing/discovery)
                  |
           claim / heartbeat / result
                  |
           local runner (default) OR optional second host -> Lore client
                  |
           isolated worker -> independent semantic differ
```

Main cb78ebc includes Stage 5 (#24) and checkpointed local automatic discovery (#25). PR #26 is UI-only with target Ubuntu pilot evidence: 5/5 jobs, 253 changed assets processed in 13–15 s, API browse latency 4–17 ms during the job, +550 MB worker RSS. Keep single-host default; no evidence-driven need for second host yet. Polling, checkpoint and queue remain API-owned; #25 report/merge inspected, not retrospectively source-reviewed. Ubuntu is the intended deployment platform; Windows is a development environment, not a promised deployment target. No enterprise availability or recovery SLA; ordinary retry and safe manual intervention are acceptable. One primary host, one runner; optional second machine without changing storage ownership. SQLite/file reports remain sufficient until real use demonstrates otherwise. No rewrite just because previous testing was excessive.

Preserve original Lore read-only access, correct immutable identities/baselines, explicit unsupported/partial results, durable API-owned jobs and fenced publication, safe replacement, bounded heavy work outside interactive requests, ordinary restart/retry, scoped credentials and private listeners. Before real use retain least privilege, authenticated Lore, protected UI/admin access, verified TLS on network-facing connections, host resource limits and backup/restore. Profile A remains sandbox-only; use separate service user/OS containment for operation.

Local automatic discovery is merged and pilot-tested as reported; optional remote processing comes after operational readiness. Reuse existing API, SDK and store. No HA, distributed DB/broker, generic CI, autoscaling, huge concurrency targets, speculative containment frameworks or exhaustive recovery for every theoretical failure. Tune using real workloads. Active roadmap/decisions supersede conflicting historical sequencing and validation gates, not safety contracts.

## Existing code boundaries
- `packages/core`: VCS-independent file changes, handlers and versioned commit report orchestration.
- `packages/uasset-diff`: independent Unreal package decoding, normalized snapshots, typed semantic events, text formatting and handler adapter.
- `packages/lore-client`: only package that calls the official Lore SDK; classifies changes and lazily retrieves revision content.
- `apps/cli`: entry points for standalone asset diffs and Lore commit reports.
- `packages/api-types` (merged): shared type-only browser API contract.
- `apps/api` (merged): Fastify read-only API, configured Lore targets, input checks, client-safe errors, repository identities, no-store responses, loopback bind/peer/Host enforcement.
- `apps/web` (merged PR #9): React/Vite UI over same-origin API; no direct SDK access. PR also adds bounded static build serving to the API.

Keep the dependency direction intact. The differ must not require Lore, a database, an editor, or network access. Core must not import a specific VCS or asset parser. Lore remains authoritative for repositories and source content.

## Current architecture — private read-only browser

```text
Browser -> minimal LoreHub API -> lore-client -> configured Lore server
```

- Only server-side code uses the SDK; the browser never accesses Lore directly or handles Lore credentials. The lore-client package remains the sole SDK wrapper. The API may use that package for interactive browsing; a future processing runner also uses it. Do not impose a runner-only SDK restriction on browsing.
- Start with repository discovery/configuration, branch listing, revision-pinned directory browsing, history and changed paths. Validate SDK capabilities and pagination; avoid N+1 lookups, full hydration and arbitrary client-supplied server URLs or instance paths.
- Separate metadata queries from heavy report generation. Commit detail may consume existing manually generated reports or later explicitly triggered, bounded subprocess results. Page requests must not block on large binary parsing.
- Current LoreBrowser uses server/repository-identity-keyed bare clones, serialized creation and a fail-closed directory lock; stale locks require manual recovery. Limits are provisional (8 running, 32 queued, 30 s deadline, 5 MiB blob, 5,000 tree entries). Timed-out native work retains resources until completion; shutdown drains it. Hard cancellation and Linux/authenticated operation remain open.
- HTTP is no-store. UI caching must distinguish mutable branch heads from pinned revision data; on identity mismatch, prevent mixed cached content and stale in-flight recovery. Merged PR #9 implements visit-scoped mutable metadata, pinned revision caching, conflict registry/route guards, epoch-fenced recovery and byte/name-bound download URLs. F011–F015 addressed in merged browser. F016/F017 resolved in merged PR #11; component tests committed there. Identity across reloads and bounded aggregate cache memory remain deferred.
- Do not add a database or distributed job protocol merely to support this read-only prototype. Measure actual access patterns first. Keep interfaces narrow and test against the real sandbox server.
- Keep deployment private and trusted; no public access or real project data before security gates.

## Proposed later application topology
```text
Browser -> LoreHub API -> persistent metadata, jobs and reports
                 ^
                 | authenticated claim / heartbeat / result
                 |
            Remote runner -> Lore server (read-oriented access)
                 |
             file handlers
```
One primary host serves Lore and the web/API/database; an optional separate worker host executes bounded background processing. Default installation should also work on one host with Docker Compose. Do not require a separate worker machine. No private host details are recorded here.

## Deferred report pipeline design
- API owns repository configuration, immutable job identity, leases, report persistence and authorization.
- Worker polls/claims through the API, not by direct database access; downloads only required content and submits a result.
- Cache reports by server/repository identity, immutable revision/base and processing configuration/version. Resolve mutable revision specifiers before using them as durable cache keys.
- Distinguish job execution status from report status and per-file semantic coverage. Unsupported does not mean unchanged; partial is not equivalent to failure.
- At-least-once execution with idempotent completion; lease ownership token prevents a stale runner overwriting a newer result. Define retry limits, expiry, cancellation and recovery before implementation.
- Store versioned reports as JSON initially, with relational metadata for lookup and lifecycle if a relational DB is selected.
- Keep credentials, local paths and raw diagnostic secrets out of public reports. Restrict repository targets to configured/authorized servers; never let untrusted clients request arbitrary network addresses or local instances.
- Limit asset size, temp storage, memory, duration and concurrency. Enforce hard limits in a terminable process/container; don't rely on a Promise timeout to stop native calls.
- No arbitrary build execution in the initial runner; treat asset bytes as untrusted input.

## Stack
Owner-approved browser stack (D010): Node.js, TypeScript, Fastify, React/Vite, Tailwind, TanStack Query, React Router, official Lore SDK. The PR #9 choice of Router 7 and web build Node >=22.12 was merged; specific owner confirmation of D017/D020 not independently recorded. Later persistence candidates (not approved): PostgreSQL/JSONB, Drizzle; Node runner and single-host Docker Compose remain later milestones. Keep dependencies minimal; do not introduce an independent broker or orchestration platform without a concrete need.

## Later API / persistence design questions
Repository identity across servers; canonical revision and base resolution; job lease/heartbeat contract; runner credential issuance and scope; report schema/version invalidation; discovery/reconciliation; file metadata and previews; data retention and migration. Produce a design and acceptance tests before broad implementation.

## Security and public demo
Enforce authentication and repository authorization, least privilege, verified TLS and tested backup/restore before using real data. Public mode should expose only explicitly designated content, never administrative APIs or private source data. Private deployment specifics are not part of this public planning branch.

## Semantic report milestone (PR #11 design and PR #12 generator merged; API open)
Manual CLI worker -> filesystem report envelope -> read-only API projection -> revision page. No database, queue, runner, automatic discovery, auth, or new parser. Text diffs on demand via existing blob endpoint. Revised design addresses F018–F025; SD-1–SD-8 and SD-10–SD-12 owner approval reported in PR #12 (SD-9 deferred). Reports are replaceable and use per-visit lookups; fresh repository ID resolution, pre-hydration limits, parent-owned worker directories, bounded reads and projection, coded diagnostics, and graph IDs are proposed. Implementation review gates remain. See reviews.md. Native memory and disk limits remain open, not solved by JS heap or post-write file checks.

Merged PR #12 implements generator only: parent-owned work directories, per-key locks, isolated worker, pre-read budgets, coded diagnostics and shared `packages/report-store` (owner acceptance reported in PR #13). F026–F029 resolved at source level in merged PR #12. Worker handles are unreferenced after failed termination, keys/segments checked at storage boundary, report metadata validated, and rename is the publication boundary. API in open PR #13; UI not implemented; native memory/disk, OS termination edge cases and target deployment gates remain open.

API review gate: use checked store paths, bounded descriptor reads and aggregate resource budgets; validate/project consumed fields, downgrade malformed outputs as designed, reconcile fresh repository identity and revision detail, avoid diagnostics/raw report exposure. Exit 4 now denotes operator intervention (publication may have occurred), owner acceptance reported in PR #13. Automated process/pipe ownership and crash durability remain operational follow-ups.

## PR #13 report API (open, first review)
PR #12 merged into main at `784e424`; owner acceptance of its decisions and authorization of step 2 reported in PR #13. PR #13 `66e697a` implements criteria 14–20: fresh repository identity, checked shared report store, descriptor reads, identity-aware single-flight and bounded cache, field-by-field projection and read/parse queue. API only, no parser at runtime or generation endpoint. Changes requested (F030/F031): untrusted status coercion and inherited handler-summary properties can throw instead of returning the defined response. Fix both and test the HTTP boundary. UI reconciliation of report repository ID, baseline and changed paths with revision detail remains step 3; no UI authorization implied. Measured event-loop pause and memory are implementer reports, not hard memory or latency guarantees. Private trusted sandbox only.

## PR #13 report API (second review)
Revised head `c711aa7`: F030/F031 resolved at source level; recommend merge for private sandbox. Shared handlerErrorSummary uses own-property lookup in both API and generator; invalid status diagnostics no longer coerce stored values. No architectural change. Step 3 remains separate and owner-authorized only; report identity/baseline/path reconciliation, visit-scoped refresh and bounded text diffs remain review gates. No public exposure or real data before operational gates.

## PR #14 revision page (open, first review)
PR #13 merged into main at `8a77088`; F030/F031 resolved. PR #14 `e4cf5d0` implements step 3: visit-entry report queries, independent authoritative revision paths, repository-ID and first-parent reconciliation, per-file outcome labels, lazy semantic events and on-demand text diffs via the existing two blob queries. No new dependencies or API/core/generator/SDK boundary changes. F032: reload announcement currently derives generation from raw available lookups even when reconciled state is invalid (wrong base); make it use reconciled usable generations and test transitions. No merge recommendation until correction. Cooperative time/size limits are not hard process or page-wide resource limits; browser main-thread/rendering and aggregate retained data remain follow-ups. Private sandbox only.

## PR #14 revision page (second review)
Revised head `c0b4f47`: reload compares reconciled usable generations, suppresses messaging for wrong-repository response, keeps existing conflict and stale-result behavior. F032 resolved at source level. Hunk coalescing counts budget work and completed diff output checks deadline before return; early identical/binary/oversize paths still return directly. Time remains cooperative and rendering/aggregate page memory are not bounded. No API/core/SDK or dependency change. Recommend merge for private sandbox only; no next milestone authorization.

## PR #14 merged; next architecture proposal
PR #14 merged as `2771a3b`; manual CLI → filesystem report → read-only API → revision page pipeline is in main. No database, automated generation, discovery or runner protocol implemented. Proposed next PR: measure missing workload/resource evidence, then document minimal durable job lifecycle, worker/API trust boundary, artifact publication and failure recovery, single-host default and optional remote worker. Compare persistence choices and migration from existing report store; no new runtime dependency, schema or endpoint authorized by this record. Keep native work off browser request path and SDK inside lore-client.

## PR #15 — durable processing proposal (first review)
Main remains `2771a3b`; open PR #15 head `2c6d1d6` is measurement/design only. Recommend SQLite job metadata + existing filesystem report store, API-mediated remote workers, independent worker processes and optional single-host runner. Changes requested before design acceptance: F033 deterministic state/lease/cancel/retry/idempotency semantics; F034 crash-safe fenced publication/recovery and CLI coexistence; F035 bounded aggregate upload/publication work in the API; F036 real local/remote credential, OS identity, admin transport and Compose TLS boundaries; F037 preserve measurement workdir ownership on failures; F038 polling through publishing and failed replacement semantics. No implementation or PD decisions approved. Stage 1 Windows cleanup and null-stderr defects should be corrected first after owner authorization; retain source-level fail-closed guarantees. Target Linux, authentication, TLS and real large assets remain unverified.

## PR #15 second review
Revised head `3f57013`; main unchanged `2771a3b`. Design direction retained, F036/F038 resolved at design level; F033/F034/F035/F037 partially resolved. Remaining gates: define counters as retry allowances vs outcomes; invalidate restored active leases and resolve published-report/blocked-lock precedence; reserve per-attempt upload through validation/commit or use immutable exclusive spool ownership and account for all bytes; preserve the worker probe directory on uncertain termination. No production implementation, approval or deployment. New publisher thread and admission limits, atomic locks and isolation profiles remain proposals.

## PR #15 third review
Head `53bb766`, main unchanged `2771a3b`. Recommend merge of design/measurement PR after narrow documentation corrections, no further full design review required for those corrections. F033–F038 substantively addressed at design/source level. Counters count outcomes (14 claims maximum); startup invalidates old running leases, valid report takes precedence over unsafe lock removal; attempt reservations and exclusive per-request spool, byte accounting and T28; both measurement directories kept and benchmark waits for thread exit. Remaining contract clarifications: R1 preflight before R0 mutations, cancellation/expiry precedence on startup; specific retryable result_in_progress 409 exception to generic discard; reserve downstream capacity at admission and API owns spool after T6 regardless of disconnect. Carry into stage 2/4 tests. No implementation approval or deployment implied.

## PR #15 final verification
Head `6f2d833`, main `2771a3b`. Final documentation-only correction verified: read-only R1 precedes R0; R0 preserves committed cancellation, then applies expiry, then interrupts still-valid running attempts; coded retryable 409; atomic admission reservation of receiving/downstream slots and bytes; spool ownership transferred at T6 with no await, disconnect independent after complete body. F033–F038 resolved at design/source level. Recommend merge design/measurement PR; no runtime implementation or deployment authorization.

## PR #15 merged; PR #16 Stage 1 (open)
Main `332f4ae` contains the approved-design proposal and measurement sources. Open PR #16 `fd0dfe9` extracts `produceEnvelope` (worker lifecycle, validation, sanitization, bytes and worker ownership result) from CLI `generateReport` (store, lock, publish and cleanup), adds worker allow-list and stdio pipes, makes clone removal best effort. No scheduler, SQLite, runner or API implementation. Retain split; F039 output forwarding must remain bounded even under slow/blocked stderr, F040 asynchronous callback errors must not escape lifecycle/timeout, F041 best-effort removal must not let diagnostic callback replace the original error. Same-OS-user worker remains sandbox only; Windows env exception and print-mode caveats disclosed. Existing deployment and later stage gates remain separate.

## PR #16 second review
Head `e06396f` retains split and ownership. Adds 32 KiB cap, skips pending async stderr writes, tracks dropped bytes, disables forwarding on dispose, catches sink errors, races startup hook against outcome, guards Lore diagnostic logger. F040/F041 resolved for intended callback cases. F039 partial: cap bounds output volume but does not guarantee parent liveness when stderr has less free capacity; synchronous Windows writes can block and queued POSIX writes can keep parent alive. Prefer simple safe default (e.g. drain/drop worker output when external sink cannot be safely written), or bounded independent logging; keep future runner log-ring design separate. Existing limitations and gates unchanged.

## PR #16 third review
Head `83a088b` implements fd classification using isatty/fstat without initializing process.stderr, defaults to drain/drop for pipes, sockets, nonterminal devices and unknown destinations, retains capped forwarding for terminal/file or trusted caller sink. First-wins outcome and late sink failure diagnostics documented. No minimum pipe size assumed. F039 resolved in scoped default worker-output policy; F040/F041 remain resolved. Parent operator output and blocking terminal/file I/O remain limitations, Windows shared-pipe spawn/console stall disclosed. Runner's future bounded log ring and nonblocking lifecycle remain separate. Recommend merge Stage 1; no schema, store, lock or later-stage expansion.

## PR #16 merged; PR #17 Stage P (open, 2026-12-04 local)
Main `7b6ad78` contains Stage 1 and F039–F041 corrections. PR #17 `c4b4243` introduces lazy per-revision storage/tree reuse for size metadata only, within lore-client; browsing retains withRevisionTree. Failed initialization is retried; resolve/node-info failures retire the entry and the last user releases it; missing paths and file/hash validation errors do not retire it. Awaited idempotent close drains in-flight lookups, attempts tree then storage release, then removes the clone. Both CLI callers await it. Core's existing sequential size and content processing, report schema, producer/publication boundary and trust model are unchanged. Under concurrent failures a retired in-use tree can coexist with a replacement: one cached active entry per revision, not a global hard handle bound; native concurrent behavior is not established by fake-session tests. No new dependencies or scheduler/SQLite/API/runner work. Recommend merge conditional on owner acceptance of P1–P5 and Windows performance exception; no later implementation authorization.

## PR #17 merged; PR #18 Stage 2 first review (2026-12-05 local)
Main `b15de55` contains Stage P. PR #18 `6f12205` adds pure jobs package with key, lifecycle, counters, expiry, token hashing, receipt classification, recovery decisions and synchronous in-memory JobStore. No application callers or external runtime dependencies; node:crypto is a built-in. Preserve one transition implementation and synchronous commit. F043: running interruption belongs exclusively to R0, or must honor committed cancellation; current generic apply(interrupted) bypasses it. F044: current startup commits R0 and R2 before returning disk actions; durable adapter would lose generation ownership if killed before cleanup. Keep R1 read-only, R0 separate, and R2 plan/actions/commit fenced per publishing generation; actual I/O remains Stage 4. On restart after cleanup but before outcome commit, rerun from disk while job remains publishing. No removal of unknown owners; fail closed on cleanup failure and preserve valid report precedence. Clarify read-only result admission (I3) separately from T6/T28 commit; keep reservation on main thread. Stage 3 should parameterize in-memory tests over both stores; do not implement SQLite until owner authorization.

## PR #18 second review — recovery and admission contracts
Head `122f2d8`: direct interrupted event restricted to publishing; R0 alone interrupts running and respects cancel/expiry. Result admission separated into read-only admitResult, projecting expiry and cancellation without committing history/state; T6/T28 and heartbeat/failure retain their transactional guards. History separates callerRunnerId from affected attempt/runner. Recovery beginStartup runs R1 before R0, commits only R0 and returns per-job R2 plans; remove owned temporary before lock when both present, then completeRecovery verifies job/attempt/generation and exact ordered actions before committing. The trusted Stage 4 caller must serialize recovery with publisher completion, enforce ownership at actual removal, stop on noncommitted completion, keep listeners closed until recovery/reconciliation complete. Real filesystem deletion durability (directory metadata sync or equivalent fail-closed protocol on unsupported filesystems), concurrent CLI changes/reconciliation and PD-15 lock staging-file cleanup remain Stage 4 work; mock convergence assumes no unrelated filesystem changes. Preserve pure lifecycle and synchronous SQLite contract; no schema or later-stage work in this revision.

## PR #19 — Stage 3 review (2026-12-05)
Stage 2 is merged at main `8ee84de`. PR #19 `f6cd4b2` is Stage 3 only: separate synchronous SQLite adapter, BEGIN IMMEDIATE, shared lifecycle and claim logic, CAS, STRICT schema, WAL/FULL, migrations and backup CLI. Keep architecture; resolve F046–F049. No API/runner/web integration or Stage 4 authorization.

## PR #19 — Second review (2026-12-05)
PR #19 revised head `5d40ca1`; main remains `8ee84de`. Scope and synchronous shared lifecycle boundary unchanged. Backup now exclusively creates private 0600 temporary file, uses hard-link commit point, reports post-publication problems and durability; F046 and normal F047 paths resolved. F050: publish must bind to verified file in a trusted directory/private staging boundary. F048 preflight exact schema comparison still has SQL LIKE wildcard bypass. F049 controlled paired races accepted. No Stage 4 authorization.

## PR #19 — Third review (2026-12-05)
PR #19 revised head `d094d0c`; main still `8ee84de`. Recommend merge Stage 3, all F046–F050 resolved at source/test level within explicit trust boundary. Exact statistics-table allowlist, exclusive private staging 0700/file 0600, held file descriptor, pre/post-link inode checks, no-overwrite and published-with-problems semantics retained. Backup destination and ancestor path resolution must be trusted; local stable-inode hard-link filesystem, Windows ACL inherited. Trusted principal can still swap during path-based link; detected, exit 1, leave names for operator. No hostile filesystem sandbox. No API/runner integration yet; actual recovery, reconciliation, admission, publisher and listeners remain Stage 4.

## PR #19 merge reconciliation and PR #20 — Stage 3.5 review (2026-12-05)
Stage 3 SQLite adapter merged (`b4bfefe`); prior trust/durability and Stage 4 requirements unchanged. Stage 3.5 PR #20 changes only pinned official SDK, remote branch-list flag, tests and docs. F051: `browse.ts` uses branchList for list and resolve; `Files.tsx` consumes `/branches` latestRevision directly, not resolve endpoint. Default 0.15 server window makes both potentially stale. Preserve current visit-scoped hash pinning; recommend owner-approved `[feature] branch_list_share_window_millis = 0` support boundary for 0.15, not changing only resolveBranch or claiming all default servers meet freshness. Zero still shares in-flight reads; sequential test is not proof of linearizable concurrent pushes. Instance-free graph/tree/content reads reported on 0.14/0.15 servers, but history/parents, diff/moves, and repository info still require instances in tested paths. Keep mirrors, per-job clone, process ownership, tree reuse, SQLite and report keys; no architecture rewrite. Native fragment budgets/noBlock/server cancellation are not hard process limits or cancellation. Keep process-exit-based worker cleanup. Future optimization separately justified and approved; no Stage 4 authorization.

## PR #20 — Owner direction: follow Lore 0.15 (2026-12-05)
F051 revised direction: separate branch enumeration (potentially cached upstream, for selector/discovery) from resolving the selected branch to a current immutable hash. Implement fresh single-branch remote lookup through the centralized SDK adapter, evaluating branchInfo(remote/latestRemote) vs revisionGraphBranchResolve for exact semantics, ownership and error mapping. Reuse existing /resolve endpoint and identity-aware visit-scoped client query; Files page derives requested/default branch name then resolves independently of the branch list, never uses list latestRevision as authoritative current head. Explicit refresh must re-resolve; pinned routes stay pinned. A stale/empty list alone must not prove selected branch absent; handle new/missing/archived/empty branches deliberately and preserve documented behavior and repository ID/epoch guards across all requests. No N+1 lookup of every listed branch, no sleeps/TTL workaround, no mirror rewrite. Preserve branch list API shape where practical, document its freshness semantics; no claim of linearizability under concurrent writes.

## PR #20 — Second review (2026-12-05)
F051 option B implemented at `62dd2ee`: SDK revisionGraphBranchResolve(remote) on storage handle of existing identity-keyed mirror; close in finally, mark suspect on close error, code 87 rechecks repository mapping and retries only changed id. API /resolve returns canonical name/hash/repository id; branch_empty 404 for zero head. Files branch view uses visit-keyed resolve query, list only selector, refresh resolves selected branch and refreshes list, pinned links/identity registry retained. No per-branch enumeration resolution or mirror rewrite. F052: remove authoritative inference from empty cached list and preserve missing-branch retry/default navigation. Keep graph API and existing clone approach; no new infrastructure.

## PR #20 — Third review (2026-12-05)
F052 correction at `5bad6ef`: branch_not_found UI no longer reads cached enumeration to infer repository emptiness; always offers explicit retry and offers default navigation if a branch was explicitly named. Frozen-empty-list regression verifies recovery and pinned file link without re-fetching enumeration. Existing graph resolve/identity/visit/query/mirror boundaries unchanged from `62dd2ee`. Recommend merge; no additional architecture change. Target Linux measurements and resource boundaries remain necessary before operational rollout. Stage 4 and later implementation separately authorized.

## PR #20 merge reconciliation and next assignment proposal (2026-12-05)
Stage 3.5 merged at `a63e925`. Planning branch is docs-only at its tip; source of implementation design/code remains main and feature PRs, planning paths unchanged. Next recommended 4a scope: separate loopback runner/admin listeners and authenticated admin CLI, synchronous job store lifecycle, bounded admission/streaming spool, single publisher thread, generation-fenced publication, atomic KeyLock, actual filesystem startup recovery/reconciliation and scripted fake runner. Retain existing report envelope/key/lookup and CLI coexistence. Stage 4b owns real apps/runner, profile A supervision and remaining runner-side/profile B verification. R1 before R0, ordered owned cleanup then fenced R2, no listeners before recovery/reconciliation; do not treat mock/DB tests as filesystem proof. No remote listeners/deployment, UI status, discovery or production upgrade.

## Owner scope clarification — automatic semantic diffs, optional second machine (2026-12-05)
Owner target: one default self-hosted LoreHub installation with a bounded local semantic-diff worker; optional separate processing host using the same fixed-purpose report protocol. Recommend explicit local/remote configuration; do not silently start expensive local work when the remote runner is unavailable. Queue safely while unavailable, resume on reconnection; no automatic local failover required. Discover new revisions automatically, using supported upstream notification if verified appropriate or a simple bounded polling mechanism; deduplicate by existing report/job identity, preserve repository ID checks. Avoid arbitrary code execution or generic task abstraction. One API owns persistence and publication. Remote transport authentication/TLS, resource bounds, network interruption recovery and responsive browsing remain necessary; optional packaging/Compose conveniences can be deferred. Measure mixed load, including remaining API validation/reads and shared Lore/network load; offloading is not proof of zero website impact.

## PR #21 — Stage 4a architecture review
Retain separate loopback browser/runner/admin listeners, API-only synchronous SQLite transitions, bounded result spool, single publisher thread, shared report store/CLI and actual startup reconciliation. F053–F057 are implementation corrections within this design; do not move to remote or actual runner until 4a re-reviewed and owner authorizes 4b. Publication cleanup must not downgrade a completed rename or lose recovery ownership; R1/R2 require complete generation-specific observations. Bound idle waiters, recheck revocation before long-poll claim, serialize spool lifecycle with stream completion. Preserve I10 same-bytes transient resend and prior target-hardware/secure deployment gates.

## PR #21 — Second architecture review (2026-12-06)

No architecture expansion. Outcome/cleanup separation, exact path observation, waiter disposal, revocation recheck and captured reconciliation fence are appropriate. R2 must gate transition on successful relevant directory durability barrier independently of presence-based removal action list; failure leaves job publishing (even when list empty), retaining generation ownership, without touching foreign files. Retain report-rename warning and Windows fail-closed contract. Upload receipt boundary must distinguish HTTP parser completion from application-counted bytes and digest under backpressure; preserve writer-close ownership and bounded streaming, do not buffer whole envelopes to address ambiguity. Owner acceptance required if receipt contract is narrowed. No merge or later-stage authorization.

## PR #21 — Third architecture review (2026-12-06)

Accept R2 mandatory barrier and exact synced evidence in both job stores; key then locks for nonpublished plans, locks only for valid G, preserving report-rename warning. No new infrastructure. Accept proposed application receipt boundary for bounded streaming subject to owner decision: stream ended or all declared bytes counted, then exact length/digest/validation; parser-complete unread data lost on disconnect remains an uncommitted incomplete upload, safe same-bytes I10 resend. No whole-envelope buffering, undocumented Node stream reads or automatic stuck recovery required. Existing single API lifecycle owner, local/optional remote design and stage boundaries unchanged.

## PR #22/#23 — Decision recommendations (2026-12-06)

PR #21 merged, reviewed tree identical; implementer reports owner acceptance of decision 30/4b assignment. Recommend #22 docs-only merge first, retain canonical design header general proposed status (specific amendments explicit). For #23 recommend producer reuse, persistent scoped supervised token, standalone profile B and private API directories, one-job runner, backoff/held exits, no progress until Stage5, no release protocol yet; other decisions subject to owner acceptance and F058–F062 corrections. Do not silently narrow §7 hard attempt wall clock or claim forced process-tree termination without evidence. PD-10 2 GiB per-job download budget unimplemented (decision 16) requires explicit deferral if owner accepts; recommend before target performance/remote gate. A35.4 Windows three-runner +25% p50 measured, no threshold change; development-only exception is a recommendation, not approval. No later stage authorized.

## PR #23 — Second architecture review (2026-12-06)

Accept attempt-scoped signals, conservative non-revivable lease, claim-send monotonic deadline with only bounded failure receipt after deadline, strict work-owner records, spawn settlement and bounded output. Preserve API ownership and application receipt (a fully received upload may finish even if runner stops). Forced stop must distinguish known exit from unknown evidence and retain previously observed owned identities; do not signal unrelated/reused identities. Explicit held/unverified fallback is acceptable when tree cannot be verified, no automatic work-root removal. Profile A remains sandbox-only, not robust containment; systemd cgroup Profile B recommended on target Linux. No architecture expansion, generic workloads or later stage authorization.

## PR #23 — Third architecture review (2026-12-06)

Accept F060 best-effort forced-stop verification for Profile A private sandbox: retained observed identities, three-way observations, stopped-state confirmation and bounded iterative discovery, signal error accounting, held on uncertainty, Windows successful taskkill plus runner exit, parent pipe closure on held, no automatic lock removal. Not atomic process containment: prior escaped children and read-to-signal races remain disclosed; use Profile B separate user/systemd cgroup for operational Linux. No generalized containment framework or new services required. F057 application receipt/definitive rejection clarification preserves API ownership and conservative lease. All prior Stage 4b architecture corrections accepted; no later-stage authorization.

## PR #29 — Semantic differ follow-up (2026-12-06)
Main 6dcd66b includes merged pilot #26 (2295905), UI fixes #27 (1e8d675) and Primer/tree #28 (6dcd66b). #29 head 980aca0 is confined to differ and docs; no topology, API ownership or runner change. FText custom-version gate and unsupported status fit existing boundaries. Preserve GUID identity and explicit uncertainty in class defaults; F069–F071 require local corrections. No new infrastructure or operational authorization.

## PR #29 — Second review (2026-12-07)
Head e0f1b93 resolves GUID-based own default identity, array lifecycle wording and unknown boolean inference (F069–F071). No topology or protocol change. F072: direct diffEntries call bypasses root failed-object guard for CDO defaults; restore existing fail-closed behavior locally. No architecture expansion.

## PR #29 — Final review (2026-12-07)
Head 7f6f2ff restores the root failed-CDO guard before direct diffEntries invocation. F069–F072 resolved at source/test level; recommend owner merge. No architecture or protocol changes. Next proposed work is item 4 minimal operational readiness on existing single-host topology; optional remote host remains later. Preserve API ownership, read-only Lore and safe publication; no operational authorization inferred.

## Branch/ref navigation proposal (2026-12-07)
PR #29 merged as 99d4540; tree identical to reviewed 7f6f2ff. Proposed item 3a is web-only: explicit branch versus pinned ref, known non-head banner, branch-head Commits entry, immutable head/cursor pagination. Preserve deliberate pinned routes and repository/revision validation. Branch provenance is context, not a license to silently change snapshot identity; do not invent branch context or head. Reuse /resolve and existing branch Files behavior; report insufficiency before API scope expansion. No topology/store/runner/report change. See roadmap item 3a.

## Item 4 — Managed identity and repository authorization (2026-12-07)
Owner approves preferred Cloudflare Tunnel/Access + Google login and repository-level authorization direction; see roadmap item 4 for exact scope and minimum acceptance. Browser -> managed ingress -> API verified principal -> repository authorization -> existing Lore read-only client/store. Keep private origin, verify signed issuer/audience/expiry/signature, fail closed in operational mode. SQLite principal/grants keyed by verified issuer+subject and stable repository identity; private default, explicit read grants, separate trusted administrator, optional authenticated community read-only sample visibility default off. Enforce every API access including cached/blob/report/job paths, filter listings, avoid metadata leaks; separate runner/Lore credentials. No custom identity/password system, new database, generic multi-tenant platform, or public exposure authorization. Preserve existing containment, TLS, backup/restore and PD-10 gates. In-flight item 4 work should be reconciled, not restarted; split access-control follow-up if necessary. Item 3a follows item 4.

## PR #30 operational foundation — open, reviewed 2026-12-07

At 470c9fc, existing API-owned SQLite queue, filesystem report store, fenced publication and read-only Lore source remain unchanged. Adds PD-10 metadata-based pre-read 2GiB budget per report/job, read-only service JWT over lores:// (or local sandbox loopback), separate runner OS user/systemd cgroups, temporary loopback public-key issuer and online backup/offline restore. Scheme is part of server identity, pilot migration regenerates reports under new key. Single host/profile B remains default; all LoreHub listeners loopback, SSH forwarding interim only; no per-person authorization. Review F073–F076 open (credential diagnostic secrecy, initial credential file mode, restore ownership/staging, test-fault operational guard). These are not merged or reviewer-runtime-verified. Managed ingress and API-side identity/grants follow-up under D031 remains mandatory before real team use; no new broker, remote runner, public exposure or architecture change authorized.

## PR #30 corrective review (2026-12-07)
At 0f37279, producer per-stream token redaction and sanitized diagnostics, API logger hooks, exclusive 0600 token mint/rotation, operational systemd fault-variable removal and staged restore under existing DataDirLock preserve the architecture. F073/F074/F076 resolved; restore ordinary path F075 improved but F077 remains: when rollback fails, unconditional staging cleanup and lock release permit startup against incomplete state and contradict recovery instructions. Preserve recovery directories and retain existing exclusive lock until verified operator repair; do not introduce another lock protocol or auto-remove stale lock/registration. Native SDK direct stderr remains outside API logger coverage (no observed token leak); redaction is accidental-leak defense, not malicious worker containment. Existing item 4 access gate unchanged.

## PR #30 — Final corrective review (2026-12-07)
At 9ee3dd9 the restore sets incomplete before throwing on failed rollback; both finally blocks skip cleanup, preserving staging, rollback and the original DataDirLock until manual verification/repair. Focused regression verifies lock and directory retention and refusal of another acquire/restore. No new lock protocol. F073–F077 resolved; recommend merge, not performed. Existing queue/report/identity/publication architecture and single-host profile B unchanged. Next proposed D031 access-control follow-up retains separate service and human credentials, private origin, verified identity and stable repository grants in SQLite. No external access or deployment authorization.

## PR #31 — First review (2026-12-07)
PR #30 merge reconciled at 12b3f7e, identical tree to reviewed 9ee3dd9. PR #31 1276487 implements D031 on existing single-host topology: API-side signed Access JWT, verified issuer+subject, SQLite stable repository grants/community marks, token-separated admin/runner, report authorization before cache. F078/F079 block merge: authorize actual repository id before any mirror access including name-resolution retries and error paths; remove global activity counts from authenticated browser health. Preserve existing API ownership, report keys and read-only Lore, no new service or role architecture. No operational authorization or real ingress verification.

## PR #31 — Final corrective review (2026-12-07)
At 4661dcd, F078/F079 resolved: API-supplied repository guard checked on every resolved id before mirror use and again on result; report cache boundary unchanged. Existing name-based bare clone may fetch a replacement before identity check, but mismatched clone never becomes ready or invokes browsing callback; cleanup best effort. Global metrics confined to trusted admin/development. No new service, role, queue or storage architecture. Recommend owner merge; live ingress and operational verification remain separate.

## PR #32 — Item 3a first review (2026-12-07)
Main b828eb9 reconciles #31 merged tree; #32 f714093 web-only. Branch Commits route uses existing visit-scoped /resolve and immutable history anchor; shared branch error recovery retains F051/F052; RepoGuard and API/authorization unchanged. F080: route mode and head equality are distinct. Branch route follows current head on each entry; hash-pinned tree/blob/history always presents pinned identity, with banner only when a known contextual head differs. No API/schema/cache redesign requested. Additional per-visit resolve/list and first-history-page number lookups disclosed, no unmeasured optimization required. Item 4 operational verification remains separate.

## PR #32 — Final corrective review (2026-12-07)
At 1a19dbd F080 resolved: actual branch routes alone follow; immutable pinned routes retain hash/number even when equal to current head, banner only for known differing contextual head. RefBar requests number for every pinned route; existing pinned history cache and visit-scoped resolve reused. No API, auth, route, topology, queue or store changes. Recommend owner merge; manual pilot and operational gates remain separate.

## PR #33 — Operational validation review (2026-12-07)
No product architecture change. Main 39cee8a includes item 3a; #33 documents deployed Profile B, Cloudflare tunnel to browser port only, API JWT/grant checks and separate runner/admin listeners. F081: cpSync of latest symlink does not create independent store; resolve root, handle internal links safely, assert isolation before starting disposable server. F082: snapshot workflow must not promote failed copy or clear restart recovery after failed restart. Keep lightweight scripts and existing architecture; no additional services. Comparison with live is a pre-loss drill, not a prerequisite possible after total loss; document offline/rebuild recovery and limits.

## PR #33 — Final re-review (2026-12-07)
At dbc767e07cc84aea323013aa6d189da38b7779f5, F081 resolved by resolving source root, rejecting interior links/special files and copying new files with exclusive creation in a new directory; pre-spawn independence check. F082 resolved by dedicated root snapshot script with lock, staging, complete-copy rename, atomic latest link replacement, restart retry and post-success pruning. Optional --live supports offline drill; missing live branches fail and older heads compare same revision. No API, parser, queue, auth or topology changes. Existing live scheduler still needs owner-authorized adoption. Keep new operations script separate from product runtime.

## PR #34 — First review (2026-12-07)
Nested node-owned graph snapshots with GraphGuid/NodeGuid, graph references and hierarchical labels, optional pins keyed by property name and scoped compiler-noise reduction fit the parser-only architecture. No Lore/API/UI/report schema or infrastructure change. F083 requires suppression to depend on actual semantic coverage, including transition endpoints involving added/removed states. F084 requires warning suppression only for objects genuinely excluded, not broad suffix matching that catches source nodes. Keep existing partial/unsupported and identity guarantees; no new dependencies or runtime services.

## PR #34 — Second review (2026-12-07)
F084 excluded-set tracking preserves warnings for compared source nodes; accept. F083 must distinguish state/state machine/conduit graph-name titles from transition link-derived titles explicitly: transition nodes own a BoundGraph too, but its rename does not account for changed endpoints. Preserve GUID identities and existing link behavior; no schema/API change.

## PR #34 — Final re-review (2026-12-07)
F083 resolved: shared TITLE_FROM_GRAPH and TITLE_FROM_LINKS classifications dispatch by actual title source, same-class guard, bound-graph rename coverage only for graph-named titles, link coverage for transitions regardless of rule graph. F084 excluded-object warning tracking retained. No Lore/API/UI/report schema/topology changes. Recommend owner merge exact abd639f.

## PR #35 — Proposal review (2026-12-07)
Existing FileHandler contracts and shared worker/store pipeline fit separate Unreal/Godot/Unity parsers, no new infrastructure or generic plugin framework. F085: existing native export tail hash not full bulk data guarantee; explicit coverage, missing-property uncertainty, unique object path and bounded parsing; preserve dedicated Blueprint behavior. F086: stored envelope supports generic summary, but API report-projection.ts computes events/counts only for uasset-diff and web counts/filters use eventCount, so require bounded validated neutral count/summary integration before claiming engine support, no full UI redesign. F087/F088 require conservative per-format identity, reference and ordering/override rules; no cross-file hydration/index in first slice. F089: processor version forms key, API looks up current only; decide old report visibility, active job/worker compatibility and upgrade semantics before shipping behavior-changing handler. Preserve resource limits and trust boundary.

## PR #35 — Final proposal re-review (2026-12-07)
Accept proposed separate packages/shared worker, declared comparison domains, conservative identities, bounded parsers, explicit version policy. Implementation conditions: U resolve §2.2 partial vs verified ok when opaque domains equal; never treat missing/unaccounted bytes as covered; use validated non-overlapping export byte ranges and label opaque regions accurately, no class/path rename inference. G/Y neutral integration: distinguish actual changes from summary/status text, project accurate eventCount and eventsShown/truncation (current fillSemantic counts only structured events, SemanticDetails reports 0 of N if empty), prefer small shared display event representation or explicit summary-mode UI; no need full UI redesign. Y preserve complete added-object/component records including placement/target information if serialized, not only ref sets; validate real fixtures. Version upgrade quiesce discovery/claims, drain/cancel old jobs, verify no active old lease, coordinate API/runner and test mismatch/recovery. No new infrastructure.

## Owner-approved engine roadmap (2026-12-07)
#35 merged at f367735; owner approves staged Unreal-first direction, self-service second, integration then G/Y. Existing package and shared worker boundaries remain. Track U only next: generic path in uasset-diff, validated byte ranges/explicit opaque domains, no inferred defaults or renames, preserve dedicated parser semantics. Version bump and narrowly scoped mismatch/admin diagnostics/documented safe upgrade allowed; no new services or cross-engine abstraction yet. Pause discovery first, allow controlled old-version drain or cancel, stop claims and verify no active old lease before coordinated upgrade. Actual production upgrade not authorized. Self-service authorization/provisioning design separate; shared integration and G/Y conditions retained.

## PR #36 — Track U first architecture review (2026-12-07)
At 867c21c, standalone generic Unreal handler, explicit byte domains, empty verified list, processor version 2 and narrow admin/claim diagnostics align with approved architecture. F090–F092 block: validate actual decoded ranges, preserve undecoded descendants after array hash collapse, carry explicit event omission through existing bounded projection/UI. No cross-engine neutral schema redesign required for this correction. Coordinated upgrade must account for pre-upgrade runner/API not implementing mismatch refusal; stop all old runners, no stranded active jobs before resuming discovery, retain old reports without automatic regeneration. No new infrastructure or deployment authority.

## PR #36 — Final architecture re-review (2026-12-07)
F090–F092 resolved at f2a3245. Validated header/consumed ranges and partial fallback, undecoded metadata survives array collapse, existing bounded API/UI projection carries eventsNotStored. Retain standalone parser, version 2 and coordinated offline upgrade, no new services or neutral abstraction. Self-service next design only if separately authorized after merge: use existing verified principals and stable repository IDs/grants, native Lore ACL enforcement for direct CLI, narrowly privileged provisioning separate from browser/runner credentials, private defaults, explicit consistency/recovery and resource limits. No inferred creator from commit identity; if upstream ownership is unavailable use explicit operator assignment. No actual provisioning or deployment authorized.

## PR #37 — Self-service design first review (2026-12-08)
At fa7c3de, main 82e5655 has merged #36. Keep existing verified issuer+subject, server key/repository id, SQLite single writer, lore-client SDK seam and separate provisioning credential. F093–F097 require explicit create-target eligibility independent of read grants; fenced per-intent native work/terminal transitions; exact stable-id transactional owner mutations and last-owner invariant; truthful cross-system recovery/restore guarantees; atomic pending quota reservations and bounded discovery. Tier 1 is LoreHub-only view privacy, Tier 2 required for actual native per-repo isolation but creation still ungated. No new service, database or deployment; S4 optional only in trusted-team scope. S1–S3 separately reviewed and owner-authorized after design correction.

## PR #37 — Final design re-review (2026-12-08)
F093–F097 addressed at proposal level at 69ffc32. Keep verified principal/stable server+repository identity, role-aware SQLite, separate provisioning credential and per-intent single flight in existing API process; no new infra. S1 exact-ID grant-only routes and transactional invariants; S2 fresh confirmation, native settlement/shutdown and recovery conditional on retained intents, verify deleted-ID reuse/stale-grant implications; S3 bounded discovery including S2-created repos. Tier 1 web-only privacy for trusted team, S4 separate before native isolation. Recommend owner merge proposal only; S1 separate authorization.

## PR #38 — S1 first implementation review (2026-12-08)
Retain migration 5 in existing SQLite store, verified issuer/subject, stable server key/repository id, transactional exact-id owner recheck and non-lowering/last-owner invariants, separate admin and browser listeners, no Lore writes. Independent community access remains; F098 correct UI messaging, F099 preserve unknown/hidden-server concealment on malformed requests without weakening transactional owner checks. Optional publicOrigin fails closed; configure exact HTTPS origin before enabling owner changes. No new services, no provisioning, no native ACL claim under Tier 1. S2/S3 architecture remains proposed separately; no deployment authorization.

## PR #38 — Final S1 re-review (2026-12-08)
F098/F099 resolved at reviewed head 1e14927: explicit grants distinct from community, early server concealment gate before route-level validation plus transactional exact-id owner recheck. No architecture change, no Lore writes. Retain existing SQLite and listener boundaries. S2 separate per-server provisioning credential and durable admission/reservation, conditional completion and native settlement/single-flight in current API; prior #37 constraints retained. No new service or DB, no S3/S4 or live provisioning authorized.

## S1 merge checkpoint — 2026-12-08
Reviewed S1 tree now on main 10acc945; migration 5, grant-only owner routes and independent community access as reviewed. No architecture change from final review. No deployment verified; S2 boundaries unchanged.

## S2 merge / PR #40 S3 architecture review (2026-12-09)
PR #39 is closed/merged at head 648003d725d03121dc89402b7887f4570f405f5d as main c9de4acef3c6c46bcc34b15c1b1f058d0346941d (identical trees). Its correction discussion records F100–F102: deleted-ID/provenance and fail-closed authorization restore rules, identical-token refusal, historical creation/ownership notice. Reconcile the omitted S2 checkpoint; no independent prior test execution or owner operational approval inferred. S2 credential separation is exact-token equality only, native Tier 1 remains trusted-team-only. S3 at c979129 reuses the existing SQLite store (migration 7), API discovery, checkpoints and jobs; no new service or identity model. Retain transactional admission and stable ID enrollment; fix stale coverage and startup backlog ordering (F103/F104), restore sequencing (F105) and removed-server cleanup (F106) without relaxing shared limit or admin separation. No new scheduler, native authorization or deployment.

## PR #40 — Second architecture review (2026-12-09)
At d137e8b, authoritative listing invalidates obsolete coverage; deferral and pass-time backlog retain transactional admission and bounded nonblocking startup; existing enrollment cleanup by exact stored key supported. F105 residual is operational replay chronology, not a new service or architecture requirement. Preserve tombstone/administrator precedence, independently reconcile configured targets before resuming discovery. No infrastructure change needed.

## PR #40 — Final S3 architecture review (2026-12-09)
At b0a08f15c06ac68da56229ed60b93d9ade49ce8a, F103–F106 resolved; restore procedure reduces events to final decisions per stable identity, suppresses deleted/uncertain identities, reconciles configured targets and verifies capacity before/after resume. Manual, record-dependent operation, not a new recovery service. Retain existing SQLite migration 7, discovery/checkpoints/job pipeline, transactional capacity decisions, separate admin/browser/provisioning boundaries. No infrastructure change or native isolation claim. Recommend owner merge; no deployment or other stage authorized.

## PR #41 — Engine-neutral contract review (2026-12-09)
Observed #40 merged as 9e33a44c0480ca347128ac25d81e6e702f7cc5d3; tree fc2322da5385820ddde2ed7eef6fa1b79b961449 identical to reviewed b0a08f15. F103–F106 closed on observed merge; no deployment or migration 7 execution inferred. At da9b4c3, report-store allow-list shares result validation with API projection; no raw Godot/Unity events projected, only counts, optional class and summaries. Existing Unreal event/graph fields unchanged. Existing generator rejects malformed worker reports; reader downgrades affected files only. Preserve existing size and trust boundaries, no parser import/registration, new service, schema or version bump. F107 requires rejecting contradictory byte identity and nonempty changes for future ids before integration gate closes. No support claim or next-stage implementation authorized.

## PR #41 — Final architecture review (2026-12-09)
At a3aa522bcce82e73f347e4e1068f185bdfb362b9, F107 resolved by narrow validation invariant for the two future engine IDs; reader/producer behavior and existing Unreal compatibility preserved. No architecture, registry, schema, API shape, runner, authorization or version change. Contract gate satisfied at source/reported-test level; no new engine implementation or support claim. Recommend owner merge, no deployment or next-stage authority.

## PR #41 merge / graph design boundary (2026-12-09)
Observed PR #41 merged as 758b3cf238457715f48d58c2dfba699fcf30bd0e; tree c5d2d11df835f8c6a1a6cfaa951959a1e687bd2a identical to reviewed a3aa522. No open PRs. F107 closed. Keep shared report contract and standalone differ. Proposed next design investigates saved graph layout, existing snapshots and identity rules; no parsing on interactive API, no speculative universal graph schema, no infrastructure change. Bounded storage/retrieval and read-only UI approach to be reviewed separately.

## Item 3 — Reuse-first graph visualization design (2026-12-09)
Owner requests existing MCP/tool research before implementation. Proposed seam: existing standalone parser and semantic events -> bounded graph snapshot -> adapter -> reusable read-only renderer, subject to feasibility. Editor exporters/MCPs may serve as development verification oracles only; production remains offline deterministic and no parsing on interactive API. Do not replace existing parser or introduce generic graph schema solely to match a renderer; evaluate source, licenses, provenance, structured input, change highlighting, navigation and resource limits. No library or storage decision finalized.

## PR #42 — Revised graph design boundary (2026-12-09)
Recommend single versioned envelope with optional graph views, bounded graph-specific server projection from stored events and same-generation route guard; no sidecars, new protocol, parsing in API, raw snapshot route or renderer-specific stored form. D7 new exposure explicitly owner-controlled. Residual F108/F111 design amendments required; preserve exact current producer sanitizer/forbidden checks, semantic report when optional views cannot fit, and incomplete/ambiguous identity rules. No architecture change merged or authorized.

## PR #42 — Final proposed graph architecture (2026-12-09)
At 1b72789, F108–F112 resolved in design: optional graph views within single bounded result, E0 semantic-only fallback with unchanged fail-closed publisher, exact/partial identities and layout-only eligibility, graph-specific bounded projection and fresh auth/generation, renderer-independent stored form. No sidecars, extra upload protocol, runtime editor/MCP or API asset parsing. Retain same existing single-host product boundary, optional runner protocol and engine-neutral report infrastructure. Owner approval and observed merge before Stage 2; no implementation, version bump, deployment or regeneration yet.
