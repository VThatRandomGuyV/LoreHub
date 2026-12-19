# LoreHub — Living roadmap
Reviewed 2026-12-19 · Main at `981e662` (#58 merged) · G1.5 PR4b open in [#59](https://github.com/VThatRandomGuyV/LoreHub/pull/59).

## Track B for game builds and playtesting

Added 2026-12-19 at the owner's request. The goal is to let a teammate play a specific revision and see what changed since the last working build. Keep semantic review the priority. Core game CI/CD is optional and ends at private playtest delivery.

### Three-week focus (2026-12-19 through 2027-01-08)

One active task at a time. The dates are a planning window, with no release commitment.

| Week | Priority | Stopping point |
| --- | --- | --- |
| Dec 19–25 | Finish the review and any necessary fixes for [#59](https://github.com/VThatRandomGuyV/LoreHub/pull/59) (G1.5 4b). Then take up 4c, Unity animation and controller diffs, after merge and assignment. | Stay within the [approved coverage plan](https://github.com/VThatRandomGuyV/LoreHub/blob/981e662/docs/design/replay-findings-bulk-plan.md#8-the-plan-four-prs). |
| Dec 26–Jan 1 | Finish G1.5 and check one representative game revision end to end. If time remains, assess Lore 0.16 compatibility separately. | Record any incompatibility. Keep the hook implementation separate. |
| Jan 2–8 | If earlier work is complete and the owner selects Track B, try the single Godot experiment below. | Stop with a working example or a documented blocker. Leave time for fixes and a short handoff. |

If the earlier work takes the window, move Track B out. Keep the existing §10 coverage backlog in order. Decide the next assignment after G1.5. A build experiment does not require shipping the 0.16 hook.

### First experiment (B0)

Use one trusted synthetic Godot project, one pinned editor and matching export templates, one Linux desktop preset and one manual command. Start from a specific Lore revision in a disposable environment. Keep this outside the production stack.

1. Verify the repository ID and full revision hash, check out the complete project and run the engine's import and validation steps.
2. Export a standalone development build. Launch the exported game from a clean directory and check that the starting scene loads and the player spawns where expected.
3. Record the revision, engine version, target, outcome and artifact checksum. Keep the passing package in a private local folder.
4. Change the spawn point in a second revision. Confirm the diff describes the change, the new package fails its gameplay check and the original package still launches from the private folder. Record elapsed time, peak memory and disk use.

**Stop here for the three-week window.** A passing build and a rejected regression demonstrate the value. No new web UI, scheduler or permanent build service is needed for B0.

### Later, only if used

- **B1 — Automatic checks.** On one opted-in branch, validate the selected revision with an isolated worker. Keep build results separate from semantic reports. Start with existing discovery and keep packaging manual.
- **B2 — Private playtests.** Show the outcome, bounded failure log and authorized download on the revision page. Keep the last passing build available with a small storage cap. Consider automatic packaging on the main branch only when useful.
- **Engine follow-ups.** Evaluate Unreal compilation, asset validation, cooking, packaging and a launch test next. Consider Unity batch builds and tests when a project needs them. Each is a separate decision.

Keep generic workflows, arbitrary user scripts, runner fleets, platform matrices, scheduled builds, public hosting and storefront releases out of scope. See [architecture](architecture.md#game-build-isolation), [evidence](reviews.md#game-cicd-feasibility) and [open questions](technical-debt.md#open-questions-for-game-builds).

## PR #58 — Merge reconciliation (2026-12-19 local)

Observed #58 merged on 2026-12-15 as main 981e6620773ece483e4bdffad1798809eff8bda8, matching GitHub merge commit; reviewed head 67d29e1402f5ffe6cb17b7d47c1b2d320353d680. No open PRs. The connector-returned merged commit diff matches the reviewed PR diff exactly (48 files); full tree/binary identity was not independently verified. F178–F180 closed on observed merge. No deployment or production regeneration verified.

Next: G1.5 PR4b Unreal Config/*.ini, then PR4c Unity animation/controller and §10 evidence-led coverage, as in approved design. Owner requested next prompt; fresh session and owner go. Lore 0.16.0 compatibility/push-hook follow-up remains deferred and separate. No production action.

## Owner direction — Lore 0.16.0 push-hook integration (2026-12-17 local)

Owner requested adding native server hooks to planning after the 0.16.0 announcement. Deferred follow-up to the Lore 0.16.0 compatibility upgrade, not a change to the active G1.5 sequence or authorization to implement/deploy now. Extends the earlier discovery latency proposal below.

- **Goal:** reduce the current default 60-second discovery wait after a successful push; preserve automatic semantic report generation, existing scope/permissions, and correctness.
- **Upstream evidence:** Lore's [command hook configuration](https://epicgames.github.io/lore/reference/lore-server-config/#command-hook) and [setup guide](https://epicgames.github.io/lore/how-to/run-a-program-at-lore-server-hook-points/) document a native `BranchPush` post-handler invoking an external program with repository/branch identity and revision information. The pinned SDK on main is 0.15.0. Verify the 0.16.0 server/SDK compatibility, supported event inputs, actual post-push branch head (request hash can differ after server merge/rewrite), timeout/failure behavior and container packaging in an isolated authorized scratch environment before proposing implementation.
- **Proposed approach:** a small fixed-purpose hook helper requests an early, bounded reconciliation for the relevant configured/enrolled target through an authenticated internal-only LoreHub interface. Treat the hook as a wake-up hint, not authoritative revision data or a new enrollment grant. Validate server/repository/branch identity, use authoritative Lore history and existing durable SQLite checkpoints, immutable idempotent job keys, admission limits and runner wake-up; preserve oldest-first catch-up, coalesce bursts and never overlap discovery passes. Keep periodic polling and startup catch-up as the recovery mechanism for missing, failed or duplicate hook signals. No direct parsing/builds on the Lore server, shell interpolation of client-controlled inputs, broad admin credential, public webhook service, broker, or separate processing pipeline. Keep pre-push checks, repository/branch hooks and generic CI out of this slice; consider separately if justified.
- **Acceptance:** controlled successful push wakes discovery promptly and produces the same queued/report identity as polling; failed push queues nothing via the hook; multiple/coalesced pushes, multi-revision pushes, merge/rewrite, duplicate signals, missing events, API/runner downtime and restart converge without lost or duplicate jobs within documented discovery limits; unconfigured/unenrolled or unauthorized events cannot expand scope; hook errors/timeouts do not interfere with successful push or existing polling. Measure latency and request cost; keep existing fixed-purpose runner, report store and deployment topology. Document opt-in configuration and fallback for older/external Lore servers.
- **Gate:** separately scoped design/review and owner assignment after the compatibility upgrade is planned; no SDK bump, implementation, merge, live server changes, report regeneration or deployment authorized by this roadmap entry.

## PR #58 — Final G1.5 PR 4a re-review (2026-12-15 local)

Main 16096ca unchanged; sole open PR #58 at 67d29e1402f5ffe6cb17b7d47c1b2d320353d680, three ahead/zero behind, mergeable on recheck. F178–F180 resolved at source and reported regression level; review pass, recommend owner merge exact reviewed head. No new blocking finding. Architecture/scope pass. G1.5 PR4a is review-complete, not merged or deployed.

Next after observed #58 merge and explicit owner assignment: PR4b Unreal Config/*.ini only, per approved main design docs/design/replay-findings-bulk-plan.md §8/§11; reuse-first, pin Unreal config parsing semantics, engine-saved synthetic fixtures and bounded authorized local replay with aggregates only. Preserve separate handler/report contract, version/cache discipline, and architecture. PR4c Unity animation/controller then §10 evidence-led coverage remain separate. No deployment, production regeneration, merge or next assignment performed.

## PR #58 — Second G1.5 PR 4a review (2026-12-15 local)

Main 16096ca unchanged; #58 open at 6c42f81, two ahead/zero behind, mergeable. F178/F180 resolved; F179 residual blocks merge pending narrow indexing correction and focused regression/re-review. PR4b/4c remain separate, after observed merge and explicit owner assignment. No operational authorization.

## PR #58 — G1.5 PR 4a independent review (2026-12-14 local)

Main 16096ca unchanged; sole open #58 head 6fe1774, one ahead/zero behind, mergeable. G1.5 PR4a architecture/scope pass, changes requested F178–F180 (engine header/section semantics, order coverage, oracle correctness). Fix on existing PR, focused regressions and re-review. Author reports 23/23 previously unsupported project files now compared in authorized scratch replay, not independently verified. No next implementation assignment, deployment or production regeneration. 4b/4c remain separate after observed merge and owner go.

## PR #57 — Merge reconciliation (2026-12-14 local)

Observed PR #57 merged; main is 16096ca12405144a23cd2261635261a2d2abea16, matching GitHub merge commit, with no open PRs at check. Final reviewed head e45a8d953fb9e115ef38343ca1e6d1f302fe72cd; F174–F177 closed by prior review. Merge observed, not performed by reviewer. No deployment or regeneration verified.

Next assignment prepared for owner: G1.5 PR4a project.godot only, per approved design §8/§11; then 4b/4c separately. Reuse-first, pinned Godot source, existing Variant parser, engine-saved synthetic fixtures, focused tests and previously authorized bounded local replays (aggregate only).

## PR #57 — Final G1.5 PR 3 re-review (2026-12-14 local)

Main 4464a5f370f417468a2760d01b3526796d4efbd8 unchanged; sole open #57 head e45a8d953fb9e115ef38343ca1e6d1f302fe72cd, three ahead/zero behind, mergeable clean on recheck (initial false); incremental 3 files +35/-5, overall 26 files +2562/-62. F174–F177 resolved at source and reported regression level. Review pass; recommend owner merge exact reviewed head. Architecture/scope pass, no new blocking finding. No deployment, regeneration, merge, formal GitHub approval or next assignment performed.

Next gate: owner UI acceptance/merge decision for #57 exact reviewed head. After observed merge and explicit owner assignment, G1.5 PR4a project.godot, then 4b Unreal Config INI, 4c Unity animation/controller, followed by §10 evidence-led coverage. Keep coordinated production regeneration and deployment separate and owner-controlled.

## PR #57 — Second G1.5 PR 3 review (2026-12-14 local)

Main 4464a5f370f417468a2760d01b3526796d4efbd8 unchanged; sole open #57 head f49e113fe9614e0aa5b82b04dbd4ee6574e49153, two ahead/zero behind, mergeable clean on recheck (initial false); incremental 12 files +640/-221, overall 26 files +2532/-62. F174/F176/F177 resolved at source and reported regression level; F175 substantially corrected but narrow entity-fold eligibility residual blocks merge. Architecture/scope pass. No deployment, regeneration, merge, formal GitHub approval or next assignment.

Correct narrow F175 residual on #57 then re-review. PR4a/b/c and §10 follow-up remain separate; coordinated production regeneration and deployment remain owner-controlled.

## PR #57 — G1.5 PR 3 independent review (2026-12-14 local)

Observed #56 merged into main as 4464a5f370f417468a2760d01b3526796d4efbd8. Sole open PR #57, G1.5 PR 3 web-only, head c975e2accd07a837a579c9b622fe890f0956e0a1, 1 ahead/0 behind, mergeable, 26 files +2112/-61. Architecture and scope pass; request changes F174–F177 before owner merge. No deployment, production regeneration, merge, formal GitHub approval or next assignment.

Correct F174–F177 on the existing #57 branch, then re-review. PR4a/b/c and §10 follow-up remain separate; owner-controlled coordinated regeneration remains separate from scratch replay. No additional implementation authorization.

## PR #56 — Final G1.5 PR 2 re-review (2026-12-14 local)

Main 0a86ba72a7d32ac62e14b26c11ad5996f5673b25 unchanged; sole open #56 head 78c29eea57a97527c88a4d61e3d148682e313dba, three ahead/zero behind, mergeable on recheck (initial false); incremental 3 files +100/-12, overall 46 files +2733/-244. F169–F173 resolved at reviewed source and reported regression level; recommend owner merge exact reviewed head. No new blocking finding or architecture/scope deviation. No deployment, regeneration, merge, formal GitHub approval or next assignment performed.

Next gate: owner merge decision; coordinated regeneration separately owner-controlled under design §11. PR3 web-only and PR4 coverage remain separate; no new implementation authorization inferred. No full-suite repeat under D028/D030.

## PR #56 — Second G1.5 PR 2 review (2026-12-14 local)

Main 0a86ba72a7d32ac62e14b26c11ad5996f5673b25 unchanged; sole open #56 head bf280e34977caccfebe4bb21429b7fca53c4465b, two ahead/zero behind, mergeable on recheck (initial metadata false); incremental 11 files +264/-26, overall 45 files +2639/-238. F169/F170/F172/F173 resolved at source and reported regression level. F171 semantic omission corrected but residual bounded-rendering issue blocks merge. No architecture/scope change, deployment, regeneration, merge or next assignment.

Correct narrow F171 residual only; then re-review before owner merge. Coordinated regeneration after PR2 remains separately owner-controlled; PR3 web-only and PR4 coverage separate.

## PR #56 — G1.5 PR 2 independent review (2026-12-14 local)

Observed #54 merged as 567f36e1c746156238d1b9d2109d6505a9068d57 (reviewed head d954891); #55 merged as 0a86ba72a7d32ac62e14b26c11ad5996f5673b25 (head f181271; F166–F168 correction responses reported; identical tree reported by author, not independently verified). #56 sole open PR, base/current main 0a86ba7, head 9cd4851bde4fc7ee0077b2a77b2698577257e347, mergeable, 43 files +2381/-230. Architecture/scope pass, changes requested F169–F173. No deployment, regeneration, merge or next assignment authorized.

Correct F169–F173 on #56. PR2 then owner merge decision and separately controlled coordinated regeneration; PR3 web-only and PR4 coverage remain separate per approved design. No actual replay or deployment inferred.

## PR #54 — G1.5 final design review (2026-12-13 local)

Main 5b712e79f7b79497d6a381bd163e749f1e75936a unchanged; sole open #54 at d954891fee423b090ef7ebfa4ea2757190ee5ed2, three ahead/zero behind, mergeable, one docs-only file +817. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/54#issuecomment-7685599835. Prior planning 6f8958b7403161d5b8323a26f5e312fa5808cafa. Review pass: F162–F165 resolved at design level. Recommend owner merge exact reviewed head; no further design correction/test cycle under D028/D030. No implementation, formal GitHub approval or merge performed.

G1.4 findings recorded in design, author-reported only; G1.5 design gate satisfied pending observed merge. After merge and explicit owner assignment, PR1 parser correctness (D1 Unity closing quotes, D2 bounded nested ordered sequences, Godot TileMapLayer, v6 fixed reasons, synthetic/engine-saved oracle and bounded local replay acceptance §8). PR2 v7 structured records/limitations and authors, coordinated regeneration after PR2 under owner control; PR3 web overhaul; PR4a project.godot, 4b Unreal config ini, 4c Unity anim/controller. Then §10 GUID resolution, Unreal verified classes and semantic improvements, prefab overrides, Godot animations/inheritance, evidence-led further coverage. No infrastructure expansion. Each PR separate fresh session; no next implementation or operational authorization inferred from review.

## PR #54 — G1.5 second design review (2026-12-13 local)

Main 5b712e79f7b79497d6a381bd163e749f1e75936a unchanged; sole open PR #54 at 8c86c14e7ea58ca201b1f9de1a221777e605cf87, two ahead/zero behind, mergeable, one docs-only file +589. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/54#issuecomment-7685417334. Prior planning a5ed8b555a51eba5a394369b82bdceac390daa45. Architecture and revised scope pass; F162/F165 resolved at design level, F163/F164 substantially corrected but narrow residual contract/acceptance changes required before owner merge. No implementation or formal GitHub approval.

Owner decisions recorded in revised design §2: four stages/order, broaden semantic coverage, D2(b), PR4 planned, collapse editor-only, separate verification from omissions, GUID follow-up, infra freeze. Recommend revised sequence PR1 v6, PR2 v7 additive records/limitations and authors, PR3 UI, PR4a project.godot /4b Unreal ini /4c Unity animation/controller, then §10 per-format evidence-led coverage. Conditional on residual corrections. Recommend one coordinated owner-controlled regeneration after PR2, scratch-only focused validation in PR1, legacy conservative. No additional implementation assignment until reviewed design merge and owner direction. D028/D029/D030 retained.

## PR #54 — G1.4 replay findings / G1.5 design review (2026-12-13 local)

Main 5b712e79f7b79497d6a381bd163e749f1e75936a unchanged; sole open #54 at 5b723e6ec0c3cdc93081b1c78ebc9848af597bc4, one ahead/zero behind, mergeable, one docs-only file +211. Prior planning 2473d5deb5bd75b8c97c6e91408cac51049c3b14. Owner says more open to increased parser coverage because it is LoreHub's strength. Architecture/direction pass; request focused design revision F162–F165 before owner merge. This is not implementation authorization or formal GitHub approval.

G1.4 author-reported evidence: three local private/collaborator jam replays (Unity 2022.3, Godot 4.4, Unreal 5.6), 181/181 jobs, exact first-parent baselines, clean content verification, 41/79 Unity modified comparisons failed (38 returned results), Godot 165/165 and Unreal 297/297 returned results, including partial. Distinguish replay completion from semantic correctness and deployment. Recommend G1.5: PR1 bounded handler correctness (D1, D2 full nested sequence support where feasible with safe partial fallback; Godot tile decoding); PR2 additive structured projection and authors; PR3 sectioned truthful UI; PR4 coverage as planned work, with focused per-format slices if needed (Unity anim/controller, project.godot, Unreal ini). Optional separate Unity GUID resolution design, high product priority; do not block PR1–3 or claim historical/current mappings interchangeable. Scope based on real use, reuse-first, deterministic, bounded; no new infrastructure. F162–F165 in reviews. Each implementation assignment and any regeneration/real replay access remains owner-controlled. D028/D029/D030 retained; no repetitive broad test campaigns.

## PR #53 merged — G1.4 handoff (2026-12-13 local)

Observed PR #53 merged at main 5b712e79f7b79497d6a381bd163e749f1e75936a; reviewed head 050f1ad3620ed5c527bc1cf9a17209fcd4ad502a. Identical full tree c5f43e8b7be3b987fac2660e023d70e5d4d77159. No open PRs. F157–F161 resolved; G1.1–G1.3 complete on main within reviewed scope, not deployment or real data validation. Prior planning 0d5ecc03c6de7f418a23189417ad0904024b4d64.

Owner asked for next prompt. G1.4 real game-jam replay: selection and explicit authorization of one local complete clone/branch, isolated empty native Lore target, environment/credentials and operational readiness first. No private source access, network fetch, deployment or existing server changes inferred. Use inventory, strict default policy (owner approves omissions), bounded import, complete verify --content, existing bounded enqueue and ordinary runner, compare representative reports against original Git/editor where practical. Report coverage, correctness, performance, usability, defects/reproduction, priorities and owner decisions without private assets/metadata/credentials in public artifacts. G1.5 based on real findings, not speculative expansion. D028/D030 and 30-minute stop rule retained. No new infrastructure/SDK/scheduler or broad parser work; focused PR only if actual blocker warrants it and owner agrees. Reviewer reconciled merge and provided prompt; no real data/deployment/merge action or additional test execution.

## PR #53 — G1 final corrective review (2026-12-13 local)

Main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7 unchanged; sole open PR #53 reviewed head 050f1ad3620ed5c527bc1cf9a17209fcd4ad502a, five commits, 32 files +3629/-12 overall; incremental five files +44/-6. REST mergeable true/clean on recheck. Prior planning 99321543804dc13651f96a03b870c081e082af13. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/53#issuecomment-7682574889. **Review pass; recommend owner merge at this exact head. F157–F161 resolved; no remaining blocking findings.** G1.1–G1.3 reviewed implementation ready for merge, not yet on main or deployed.

Recommend owner accept previous decisions (manual stale-lock recovery, pre-push tree check and unreferenced failure boundary, valid incomplete exit 0 with explicit INCOMPLETE, web validator fix, author time/names with private email state, explicit policy-bounded omissions, manual bounded enqueue). These remain owner decisions, not approvals. Owner may merge reviewed head; do not mark G1.1–G1.3 merged until observed on main. G1.4 real game-jam replay next, requiring separate owner authorization of source local clone/branch, LFS inventory, disposable empty target, credentials and runtime readiness; verify all content before bounded ordinary enqueue and browser review. G1.5 record product gaps based on actual use. No new architecture, broad tests, real data access, deployment, formal GitHub approval or merge performed.

## PR #53 — G1 third review (2026-12-13 local)

Main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7 unchanged; sole open PR #53 revised head 892fbf7c6bb4cdd707e854f8cadf65f9498db489, four commits, 32 files +3591/-12 overall; incremental 8 files +222/-30. REST mergeable/clean on recheck (initial normalized metadata false). Planning before review afbd86b8ccf991b9046f172bb6100c12d21773b3. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/53#issuecomment-7682460742. Architecture/scope pass; F157–F160 resolved within reviewed assumptions; one new narrow regression F161 blocks merge.

Prior recommendations unchanged: accept manual stale-lock recovery, pre-push tree check with unreferenced failed revision, explicit INCOMPLETE exit 0 for valid prefix, web validator fix, private email state, author timestamp/names, opt-in omissions, manual bounded enqueue; defer author display and matchMedia fix unless needed. All owner decisions, not approvals. Correct only F161, typecheck and focused state test; no broad testing or architecture expansion. Owner merge and G1.4 real source/isolated target/readiness and credentials remain separately authorized; no real data, deployment, formal GitHub review or merge performed.

## PR #53 — G1 corrective review (2026-12-13 local)

Main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7 unchanged; sole open #53 revised head 23bcc7b442482b02d398c914ed8769ec2760a06b, mergeable, 3 commits, 32 files +3388/-12 overall; incremental 17 files. Planning before review e5e38715a405edc5eef9ee08f2cbdabbcda0d620. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/53#issuecomment-7682099798. Architecture and scope pass; F158 and F159 resolved within stated quiescent-source/manual recovery assumptions; F157/F160 residual corrections required before merge.

Recommend accepting manual stale-lock removal, pre-push tree-check boundary with unreferenced revision on mismatch, and exit 0 for valid incomplete prefix explicitly marked INCOMPLETE (not completion). Prior recommendations unchanged: include web validator fix, names/author dates in Lore and emails private, opt-in recorded omissions under policy, manual bounded enqueue, author display and preexisting matchMedia separately as needed. All owner decisions, not approvals. No real repository, deployment or merge authorization. Correct residuals on same PR with focused tests only, then re-review; G1.4 separately authorized.

## PR #53 — G1 independent review (2026-12-13 local)

Main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7 unchanged; sole open PR #53 head 0f1035e3fc71e9113d81d0a388b559ce6083c707, mergeable, 2 commits, 28 files +2543/-12. Prior planning 0010ec959e9ea556da9cf3af275a70d453638e55. **Changes required; do not merge yet.** G1.1–G1.3 architecture/scope pass: official pinned SDK revision-tree writes, first-parent native replay, separate CLI package, existing enqueue/runner/browser, no new service, scheduler, Git backend or SDK bump.

Recommend accepting separate small Godot/Unity web report validator fix in this PR (needed for G1 browser replay), author timestamp and names in Lore/private emails in state, first-parent flattening, opt-in explicitly recorded omissions only after F159, manual bounded enqueue for first scratch run; author display follow-up only if actual review workflow needs it, test:web environment fix separately if needed. Owner retains all decisions; no real game-jam source/target authorization inferred. No new infrastructure or broad suite rerun. Correct F157–F160 on same PR before owner merge; G1.4 separately authorized after reviewed merge/readiness and approved scratch repo/credentials.

See reviews.md and technical-debt.md for blockers and verification limits.

## PR #52 merged — C4 closure and G1 Git history replay (2026-12-13 local)

Observed #52 squash-merged at main bdb9ad4fd81dcdd71583e88f1ee4390c6866e1a7; reviewed head 703f5df55e4a160379554552847cd555751f2c17; identical full tree f5f1f3d7ed1f41426387a962bfea1df0c6d5327a. No open PRs. F142 and F154–F156 closed within reviewed scope; C4 and C1–C4 distribution track complete on main, not a deployment or real migration claim. Prior plan 7700b4e5f96acdbb7bf258d3ef3bc9a2476974d0. Owner explicitly requested adding Git history import for replay/testing past game jams and an implementation prompt on 2026-12-13. This supersedes generic usage/demo assignment with G1, not a renewed infrastructure track.

### G1 — Git history import and historical replay (owner-directed next milestone)

Goal: answer “what did I do in this commit?” by replaying actual past game-jam history through the existing LoreHub browser, runner and engine parsers. G1 is Git import (distinct from engine Track G). Proposed bounded delivery slices:
- G1.1: reuse-first capability check of pinned Lore 0.15.0 CLI/official SDK and upstream revision-tree/importer APIs. Verify actual supported creation, metadata, file types, parent links and publication on disposable local Lore; don't assume latest upstream is shipped. Check existing import tools first, licenses and compatibility; if practical path exists proceed to G1.2 in same assignment; otherwise report concrete blocker/options before SDK bump, unsupported internals or architecture changes.
- G1.2: local operator CLI (no remote URL/UI) for one explicitly selected local Git repo and branch, pinned head, first-parent chain oldest to newest, materializing each exact tracked tree or verified delta. Preserve original Git SHA and full message, author/committer identities and timestamps/offsets in durable provenance; use native Lore metadata where API supports it, disclose deviations. Preserve bytes, additions/deletions, modes/types where representable; document merge flattening (snapshot against first parent, never claim full DAG), empty commits, symlinks, submodules, executable modes, LFS pointers. Resolve historical LFS bytes from local objects; preflight or explicit stop for unavailable/unsupported contents, never silently import pointer as asset or silently skip a commit. No implicit network fetch. Verify per-revision tree content/hash and mapping, report exceptions. Durable mapping/checkpoint or safe verified restart; avoid duplicate or mismatched imports on interruption, never overwrite existing history. New authorized scratch native Lore repository only; existing provisioning/owner grant and credential rules unchanged; no source Git mutations/checkout/hooks/scripts/builds, no private data in PR. Dry-run inventory with commit count, estimated size/LFS/unsupported features and target identity; bounded batches.
- G1.3: historical report coverage using existing immutable job keys, first-parent baselines, runner, publisher and report contracts; explicit bounded/resumable backfill or existing verified enqueue route, not a second scheduler; first-sight discovery usually head-only and special newly-created-repo path is bounded, so demonstrate no silent missed revisions. Show pending/failed/partial/unsupported honestly, distinguish import progress from report generation. User can browse history and representative reports with existing UI.
- G1.4: owner supplies/authorizes one small real game-jam repository and an isolated target after readiness checks. Compare representative code, scenes, assets, original snapshots and displayed reports with the owner's recollection/editor; record correctness/coverage, speed and workflow friction. Later try another engine as useful, not a requirement for first success.
- G1.5: prioritize actual semantic/usability blockers, separate nice-to-haves, prepare demo/release using permitted assets only. No immediate blanket parser expansion.

First assignment: G1.1 and feasible minimal G1.2/G1.3 vertical slice on disposable synthetic Git and Lore with a handful of real-format or synthetic game files. One small root/modification/deletion history plus first-parent merge and historical LFS availability or explicit refusal, accurate metadata/mapping, verified target trees, restart/idempotence evidence, bounded backfill/report and browser smoke. If native API cannot support essential fidelity, stop and report before selecting another design. Real owner assets and pilot writes require separate explicit authorization/target and operational readiness; do not need real data to open first PR. D028/D030 focused checks, ordinary full suite once at milestone gate if code changes warrant it, 30-minute testing/debug stop rule. No broad matrices.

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

Main `a2c5fe821ba81e8ef1d9f1ee6469302f50e3221d` unchanged; sole open #52 `ec99440dc6db7ca6759ea15fbac3f9cdc65c8000`, mergeable, 1 commit, 5 files +467/-6. Planning before review `f8b2cd74d00a2769887cab8a8617ec8d27996cf8`. **Changes requested F154–F156; do not merge yet.** C4 scope and architecture pass. See reviews.md for F154–F156: fail-closed pre-cutover rollback, fence scheduled/manual writers and verify roots/project, accurate setup continuation and stable error-checked validation. Reported C4 rehearsal: 5 units stopped/masked; source hashes and metadata (462 files/1079 paths) unchanged after rollback; 14 job tables and 5 report files equal; repo ids/heads, grants/enrollments/checkpoints, server key, runner registration, old team/service credentials and origin/Host retained; simulated cutover logged, Godot/Unreal report after cutover and reboot, all three backups succeeded. F142 reported evidence meets scoped gate: genuine Ubuntu 24.04.5 KVM guest with its own kernel/init, cgroup v2, Docker 29.1.3/Compose 2.40.3, actual guest reboot/new boot id, cgroup limits and healthy processing thereafter. Nested on WSL2 does not make guest WSL; no bare-metal rerun required for this gate. No independent Docker execution or head Actions runs; no raw rehearsal harness committed. Real Cloudflare/Access and external LAN clients, active-job fence, nonstandard layouts and actual target unverified; F142 is not full C1 acceptance or production certification.

Recommend accepting manual migration/restore guard reuse, moved systemd unit files for masking, backup/restore of private state copy, regenerated admin token and rebuilt browser clones, deferred drain (require quiet jobs in the documented path), conservative cutover before publishing Lore and forward-only recovery, manual config carryover, hostname preservation and executable build.sh mode. Owner disposition remains separate; no weakening of fences. F142 meets scoped gate on author-reported evidence; real host-specific preflight, access/ingress and explicit owner authorization before actual migration/real-data use remain. No new infrastructure, processor change, GHCR, deployment, actual migration, formal GitHub review or merge. After C4 correction/re-review and owner merge, prioritize actual usage/demo/release.


## PR #51 merged — C3 closure and narrow C4 handoff (2026-12-13 local)

Observed PR #51 squash-merged into main `a2c5fe821ba81e8ef1d9f1ee6469302f50e3221d`; approved head `544139515f37dd9c13e69507e2b0d0eebb2c9d4b`. Compared against common baseline `1e1cb4a`: same ten changed paths and all ten blob SHAs match. No open PRs. C3 closed; F148–F153 resolved. Planning before reconciliation `9991d0bf542c87d3e957ce7d957d767d1c89eeb2`.

Next assignment C4, subject to owner issuing prompt: §14/§18 migration rehearsal only on a disposable synthetic systemd installation and a separate copy. Prefer a documented operator procedure and reuse C1–C3 tools; recommend deferring a dedicated migrate helper/guard implementation if an explicit manual maintenance fence is sufficient (report design deviation for owner review, no weakened safety). Preserve server key, repository IDs, grants, jobs, reports, enrollments/checkpoints, runner and existing team credentials; verify unchanged Cloudflare origin/Host configuration without real tunnel credentials; test pre-cutover rollback and source data checksums, record simulated cutover time. No real server access, pilot data, production tunnel, deployment or real cutover authorized. F142 native Ubuntu LTS cgroup v2 actual reboot mandatory before migration/real data; report blocker if suitable disposable host unavailable, do not claim certification from WSL. No broad tests or speculative infrastructure; after C4 prioritize actual usage/demo/release.


## PR #51 — C3 third review (2026-12-13 local)

Main `1e1cb4a638c7194c82844622614199f8bae8df38` unchanged; sole open #51 head `544139515f37dd9c13e69507e2b0d0eebb2c9d4b`, 3 ahead/0 behind, mergeable on recheck, 10 files +1866/-60 overall. Revision from e5b8b43: 4 files +63/-41. Planning before review `cee3d2db093a6885be1e6c47e21e78511298e385`. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/51#issuecomment-7668040227.

Technical review passes for narrowed C3. F149 residual resolved: rollback_mode (lorehub:2307–2318) preserves recorded restore mode before any store replacement, never reclassifies it as image-only on retry, and checks restore leftovers at 2280 before repeating the restore. F153 resolved: removed unsafe manual upgrade fallback and failed-restore abandonment shortcut, including helper continuation text and design/operations docs; any begun restore must reach reconciliation before activation. F148–F153 resolved at source/reported test level pending merge. No new findings or requested changes.

Recommend owner merge exact reviewed head, accepting disclosed deviations and narrower C3 scope (no drain, restore abandonment, manual upgrade bypass, or processor-version changes). No formal GitHub review or merge performed. After observed exact-tree merge and separate owner authorization, C4 limited to §14/§18 migration rehearsal on a copy, F142 before migration/real data, no source mutation or actual cutover without explicit approval. Prioritize real usage/demo/release; freeze speculative infrastructure. No additional C3 work or broad test campaign.

F142 and validation limitations remain as recorded in reviews.md.


## PR #51 — C3 re-review and narrowed scope (2026-12-13 local)

Main `1e1cb4a638c7194c82844622614199f8bae8df38` unchanged; sole open PR #51 head `e5b8b434be4ebc958d445608e0f8bf5d610779b0`, 2 ahead/0 behind, mergeable on recheck; revision touches 4 files +339/-140. Planning before re-review `caa47790fcc9d96edda8ef71f87a5eeb3f6340f1`.

Owner direction (2026-12-13): finish C3 narrowly, prioritize real product use and release over speculative infrastructure. Manual recovery is acceptable if safe; prefer removal/deferment to additional orchestration. Require a justification for each new requirement: needed at all, needed now, simpler alternative. Recommend accepting removal of restore --continue and upgrade --drain, deferral of processor-version changes (mismatch refused), new-host setup --restore, and documented snapshot interruption recovery. No additional feature work or broad test matrix. Finish C3, then separately authorized C4 and supported-target gate F142 before migration/real data; freeze infrastructure expansion and prioritize real game PR workflow/demo/release.

C3 remains open for two narrow recovery safety corrections (F149 residual rollback and F153 unsafe manual recovery documentation); see reviews.md. F150/F151/F152 source and reported regression evidence sufficient for narrow scope, F148 resolved pending merge. Author reports 25 focused tests, typecheck, dash syntax, killed restore after swap and killed resume after runner activation, new-root recovery with restored runner token (same host/daemon), manual upgrade fallback and processor mismatch refusal. No independent Docker execution or Actions runs at head. WSL2/cgroup v1 only; cloudflare and physically different host untested. F142 unchanged; no migration, deployment, C4 or merge authorized by reviewer.


## PR #51 — Compose C3 independent review (2026-12-12 local)

Main `1e1cb4a638c7194c82844622614199f8bae8df38` unchanged; sole open #51 at `868aed435332ab5738f16a682b675e4510bab61d`, 1 ahead/0 behind, mergeable, 10 files +1642/-57. Planning before review `0c2a942cea3a43fa4191b653c94500335d27eb9d`.

C3 scope passes; changes requested F149–F152 (restore outcome/reconciliation, interrupted resume fencing, durable original ingress/identity record, new-host recovery bootstrap). F148 resolved at source/test level pending merge. Correct existing PR with narrow regressions and relevant typecheck, no full-suite repeat under D028/D030. F142 remains mandatory native Ubuntu LTS cgroup v2 and real reboot pre-migration/real-data gate. Owner disposition of implementation deviations, especially deferred processor-version change, remains separate. No C4, deployment, migration or real data authorized.

## PR #50 merged — C2 closure and C3 handoff (2026-12-12 local)

Observed #50 merged into main `1e1cb4a638c7194c82844622614199f8bae8df38`, tree `a5be14f43c972242f6fc8700fba87f8fb0ae2126` exactly equals reviewed head `125861e90e586f32029937db77807eb218fed2e3`; no open PRs. C2 review/merge closed. Next assignment C3 only: §13 and §18 backup, snapshot, restore/resume, restore-config, upgrade/rollback and synthetic containerized drill. Owner authorizes by issuing handoff. Preserve C1/C2, reconcile checkout-side .env/compose archive/restore layout and strict identity checks with guarded upgrade continuations. F148 low fix while touching helper; F142 remains mandatory before migration/real data. C4 separately authorized; no production migration/deployment.

## PR #50 — Compose C2 third review (2026-12-12 local)

Main `6ad9e9a` unchanged; sole open #50 revised head `125861e90e586f32029937db77807eb218fed2e3`, one correction commit (3 files +120/-49), REST mergeable clean on recheck. Planning before review `5ceea68`. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/50#issuecomment-7664063556. C2 technical review passes, conditional on owner accepting disclosed deviations (especially F146 bounded activation); recommend merging exact reviewed head. F148 low diagnostic follow-up not a gate. C3/C4 separately authorized only after observed C2 merge and owner direction; F142 unchanged.

## PR #50 — Compose C2 second review (2026-12-12 local)

Main `6ad9e9a` unchanged; sole open #50 revised head `4903278badc18b31b614b4aebe7def4c375b362a`, one correction commit (5 files +410/-70), REST mergeable clean on recheck. Planning before review `6b3a267`. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/50#issuecomment-7662544132. F143/F144/F145/F147 resolved sufficiently; F146 narrow interruption/recovery truthfulness correction remains blocking, plus owner disposition of activation deviation. No wrapper redesign or broad retest. C3/C4 not authorized; F142 unchanged.

## PR #50 — Compose C2 independent review (2026-12-12 local)

Main `6ad9e9a96c66c01951f5a93a53ad92a2330e8d98` (#49 merged, reviewed tree); sole open #50 at `b4a8ffc6c45ec854d57fe078225ad019a96d4d24`, mergeable, 8 files +1688/-43. Planning before review `e2c9a4c`. C2 authorization reported by PR author. C2 scope passes; changes requested F143–F147 (see reviews.md). Correct same-project/mount/daemon identity and locking, non-mutating unlock refusal, recoverable activation interruption and preflight. D028/D030 targeted regressions/typecheck only. F142 remains mandatory pre-migration verification by prior owner deferral, no target certification. C3/C4 separately assigned only after reviewed C2 merge and owner direction.

## PR #49 merged — C1 closure and C2 handoff (2026-12-12 local)

Observed #49 merged into main `6ad9e9a96c66c01951f5a93a53ad92a2330e8d98`, tree `e5ba73af0407f539b37c06588f00b2f7977dbc73` exactly matches approved head `8102ecc`; no open PRs. Owner accepted F140 topology and F142 deferral in `7f97ad4`.

C1 merged, next recommended stage C2 initialization, credentials and helper (setup, mint-token, admin, unlock), pending owner issuance of handoff. C2 follows exact design acceptance and approved C1 deviations. F142 mandatory final target validation after C2/C3 before migration or real data. C3/C4 separately assigned.


## PR #49 — Owner disposition (2026-12-12 local)

Owner explicitly accepts both reviewer recommendations: the revised Cloudflare-only ingress architecture and deferral of F142. PR #49 remains open and mergeable at exact reviewed head `8102ecc6f1ce9fee7df7a1b3819e2f01bab1669e`; main remains `e0e305a`.

C1 is approved for merge at exact reviewed head. After observed merge, separately authorize C2. F142 target smoke is deferred to final pre-migration validation following C2/C3; no real-data use or migration before it passes.


## PR #49 — Compose C1 re-review (2026-12-12 local)

Main `e0e305a` unchanged, sole open #49 revised head `8102ecc6f1ce9fee7df7a1b3819e2f01bab1669e`, mergeable, three commits ahead of previously reviewed `b3c213a` (eight revised files). Planning before review `a105e44`. Author response https://github.com/VThatRandomGuyV/LoreHub/pull/49#issuecomment-7661081366.

F140/F141 technically resolved at revised head 8102ecc; F142 target environment acceptance outstanding. Recommend owner accept the optional ingress topology deviation and explicitly defer F142 if no clean target host, then merge exact reviewed head. Retain mandatory native cgroup v2/reboot gate before migration or real-data use. C2 requires separately authorized assignment after observed merge; no repeat full suite, deployment or further C1 testing campaign requested.


## PR #49 — Compose C1 independent review (2026-12-12 local)

Main `e0e305ac34d3237c349fc1febd71bd8156b6377a` (#48 merged, exact reviewed tree); sole open #49 head `b3c213a12560c5808070bc2f6758167827ee86ab`, mergeable, 19 files +1533/-6. Planning before review `dc262cd`.

Observed #48 merged as e0e305a, tree identical to reviewed af5b273; owner accepted OD-1–OD-15 as revised and assigned C1 only. #49 is in scope; changes requested F140/F141 and C1 acceptance hold F142. Targeted lifecycle ingress and safe build-context checks, one target host smoke or explicit owner deferral. No repeat full suite, C2, C3, C4, real-data use or deployment before separate review/authorization. See reviews.md.


## PR #48 — Compose design revision 3 re-review (2026-12-12 local)

Main `3d6b6ab` unchanged; sole open #48 revised head `af5b273bb61df37a3b80ed4a5b4898451c590850`, mergeable/clean on REST recheck (initial normalized metadata false). Revision 3 changes six files +385/-157. Planning before review `d1f15f5`; author response https://github.com/VThatRandomGuyV/LoreHub/pull/48#issuecomment-7657568638.

F136 resolved at design level: host-only exclusive operation guard distinct from per-role hold flags, retained through ordered image checks and both ingress paths; explicit held failure state, resume/abort/rollback and C3 guard acceptance. F139 resolved sufficiently for disposable research scope: per-directory unique Compose project/image tag, explicit project/directory in commands, working-directory ownership and port checks before down, port checks before restart, normalized quoted paths; no fixed-path deletion. F134/F135/F137/F138 remain resolved. No new blocker or research round. Recommend owner merge exact head and accept OD-1–OD-15 as revised (OD-12 authenticated mode with separate credential only); decisions remain owner-controlled. C1 separately authorized after observed merge. No production edits, merge, formal GitHub review, deployment, real-data access or report regeneration.


## PR #48 — Compose design re-review (2026-12-12 local)

Main `3d6b6ab` unchanged, sole open #48 revised head `605dd3457e83db99706240890f9610bec60499fc`, mergeable. Revision 2 changes four files (+825/-238); author response https://github.com/VThatRandomGuyV/LoreHub/pull/48#issuecomment-7657116137. Planning before review `9b34454`.

Correction to prior planning entry: recovered earlier independent #47 review at `96c6f1a` recommending merge, all blockers resolved (duplicate placeholder refs excluded bilaterally, override coverage, hierarchy fallback and missing-list validation corrected; reported 78/78 focused tests and typecheck). Previously verified merge tree equality with `3d6b6ab`; #47 was independently reviewed before merge, not a retrospective certification. No formal GitHub approval by reviewer.

F134/F135/F137/F138 resolved; F136/F139 narrow correction required before #48 merge. C1–C4 remain proposed and separately owner-authorized. No new feasibility round, full suite, deployment or migration.


## PR #48 — Compose distribution review (2026-12-12 local)

Observed #46 merged as `770dfff` (tree identical to reviewed `c84ee00`); #47 merged as `3d6b6ab` (tree identical to PR head `96c6f1a`, not independently reviewed before merge). Main `3d6b6ab`, processor 5 as reported/observed in merged release description; sole open #48 `ee651e7`, mergeable. Planning previously `535aca7`. Do not infer retroactive approval of #47 or Y decisions from merge; implementer reports owner acceptance.

Changes requested on #48, design/probe only. Correct F134–F139, no C1 until re-review, owner decision and separate assignment. C1 image/Compose, C2 setup/helper, C3 backup/upgrade, C4 migration remain proposed stages; no real-data use or migration until separate approval and recovery gates. No full-suite repeat; targeted source/design correction under D028/D030. Unity Y2 merge observed, independent implementation review not recorded.


## PR #46 — Track Y1 re-review (2026-12-12 local)

PR #46 revised head `c84ee0080eee6c31a4cd6472ae47db42ce991fdc` (2 ahead/0 behind main `35ee245`, sole open, mergeable on recheck). F129–F133 resolved sufficiently for Y1 research/design gate. Recommend owner merge exact head and accept Y-D1–Y-D14 (D12 provisional), subject to Y2 implementation conditions in reviews.md. No additional research correction or repeat full suite. Y2 only after observed merge and separate owner authorization; no deployment, regeneration or new runtime/dependency.


## PR #46 — Track Y1 research review (2026-12-12 local)

Observed PR #45 merged as `35ee245` (reviewed head `fd339e4`; exact tree equality reported by author, not independently verified). Track G is on main; F121–F128 close. Sole open PR #46 Track Y1 head `d78018e`, one ahead/zero behind, mergeable. Reuse-first research passes; recommend option C, standalone TypeScript, no new dependency. Changes requested F129–F133 before Y1 merge; narrow design and research-oracle correction only, not Y2 production code. Owner decisions remain pending; Y2 requires observed reviewed merge and separate assignment. No deployment, regeneration or plugin installation.


## PR #44 — Stage 3 re-review (2026-12-11)

Main 3f2d946 unchanged; sole open #44 revised head 1e3e199, mergeable, F117–F120 resolved at source/test level. Recommend owner merge Stage 3 after accepting disclosed choices (including R=400 vs reviewer recommendation 300). No further correction round or routine full-suite rerun requested. Stage 3 is not merged yet; Stage 4 requires separate owner assignment after merge. No deployment, regeneration or plugin installation authorized.

## PR #44 — Stage 3 review (2026-12-11)

Main 3f2d946 unchanged; sole open #44 Stage 3 head 29f70a3. Changes requested F117–F118 (single-side rewire focus and saved relative positions); F119/F120 defensive follow-ups. Correct existing branch with focused regressions under D028/D030; no routine repeat full suite. Recommend R=300, owner decides and accepts disclosed choices. Stage 3 not complete until re-review and owner merge. No Stage 4 assignment, deployment, regeneration or editor plugin installation.

## PR #43 — Merge reconciliation (2026-12-10)

PR #43 merged into main at 3f2d946, with a tree identical to reviewed head 2cebf6b. Stage 2 complete at the reviewed source/test level. No open PRs at inspection. Next recommended assignment: Stage 3 Blueprint graph viewer, strictly per design §7, with D028/D030. The owner requested a next-task prompt; actual implementation authorization is supplied by the owner when they issue it. No deployment, regeneration, plugin installation, or Stage 4 authorization.

## PR #43 — Stage 2 re-review (2026-12-10)

PR #43 revised head 2cebf6b: recommend owner merge Stage 2; F113–F116 resolved at source and regression-test level. No new blockers or test rounds requested. Main e440025 unchanged; Stage 3 still requires separate owner assignment after merge. No deployment, report regeneration or plugin installation. Historical current-state references below superseded.

## PR #43 — Stage 2 review (2026-12-10)

#42 merged e440025, identical reviewed tree. Sole open #43 Stage 2 at f381195, changes requested F113–F115; F116 nonblocking. Owner approval of Stage 2 and D1–D10 including D7(a) reported by implementer. Correct existing branch, targeted regressions/typecheck only under D028; no routine repeated full/platform suite. Stage 3 requires separate assignment after owner merge. No deployment, regeneration or plugin installation authorized. Historical current-state references below superseded.

## Deployment scope — single-host distribution (owner-directed, 2026-12-09)

One Linux host and one Docker Compose configuration are the supported distribution target. Keep the API, local runner and isolated processing workers logically separate on that host; retain SQLite and persistent repository/report storage. Remove optional second-host runner deployment/validation from the active product roadmap and release gates; existing runner protocol stays intact. Separate-machine experiments may be done in the owner's homelab, outside product scope, without a support promise. No new distributed orchestration. Packaging acceptance: documented configuration and credentials, persistent data across restart, ordinary push-to-report smoke, recovery/upgrade guidance and applicable security/resource bounds. Exact container layout is a later design decision; no implementation or deployment authorized here. This overrides conflicting older remote-runner milestones; diff-first order and #40 scope are unchanged.

## Active roadmap — diff-first direction (2026-12-09)

**Mission:** Make game assets as reviewable as source code. LoreHub is a free, open-source, self-hostable semantic game asset diff and analysis project. Its lightweight Lore frontend is the first practical home for the technology, not a general GitHub competitor. Owner wants a polished, usable frontend, no unrelated expansion, and no commercial hosting/subscription goal.

Current inspection: main `758b3cf` (#41 merged); open #42 design/feasibility, changes requested F108–F112. F107 closed. Track U, S1–S3 and item 2 merged. No Stage 2 authorization.

| Order | Work | Exit / scope |
|---|---|---|
| 0 | Finish S3 — merged #40 | F103–F106 closed on identical-tree merge `9e33a44`. |
| 1 | Bounded frontend usability closure, if needed | Existing repo/history/changes/report, sharing/creation and processing flows usable; concrete fixes and representative smoke only. Skip if acceptable; no unrelated features or indefinite polish. |
| 2 | Engine-neutral report integration — merged #41 | Reuse report/handler/job/API contracts; remove Unreal-specific assumptions where necessary, preserve versioning, identities, coverage and older reports; existing Unreal plus representative second-handler contract check. |
| 3 | Deeper Unreal diffing and presentation | Candidate: graph snapshots and navigable before/after/diff/highlight visualization, separate movement from logic; controlled real fixtures, explicit partial/unsupported coverage. Dedicated asset classes evidence-driven. Scope separately. |
| 4 | Godot scene/resource diffing | Bounded .tscn/.tres slice, conservative identities, references and ordering, editor-saved fixtures. |
| 5 | Unity serialized scene/prefab/asset diffing | Bounded text slice, stable fileIDs, conservative references/overrides, editor-saved fixtures. |
| 6 | Advanced semantic analysis | Demand-led handlers, dependency/reference indexing and possible impact diagnostics; qualify heuristics; no speculative broad analyzer. |
| Parallel / before distribution | Reproducible self-hosting | Single-host Docker Compose, persistent data, configuration, recovery and upgrade instructions; local runner; remote runner is homelab-only. Existing operational gates before real-data use/external access. Optional public sample-only demo. |

Stages 3–6 are reviewer-proposed sequencing, not fixed release gates or implementation authorization. Choose next highest-value bounded asset slice after integration; packaging may be scheduled earlier. G/Y and graph rendering are not mandatory for first usable Unreal release. Maintain independent local before/after differ and typed/versioned outputs, no parser dependency on Lore/web/storage. Other VCSs and integration with other projects remain possibilities, not assignments. No AWS deployment or public repository hosting authorized.

Discovery latency follow-up (proposal only, not #40 scope): main docs/discovery.md documents a Lore 0.15 notificationSubscribe probe delivering NOTIFICATION_BRANCH_PUSHED in ~0.5 s; notifications are not durable and reconnect/auth behaviour remains unverified. Consider notification-triggered early reconciliation for enrolled/configured repositories, retaining checkpointed polling, existing immutable idempotent job keys, bounded coalescing/no overlapping passes, restart catch-up and scoped credentials. No custom hooks were needed for that approach; native post hooks are now the preferred candidate to evaluate in the 2026-12-17 follow-up above. No implementation authorized.

Preserve D028/D029/D030, safety and authorization gates, owner approval of assignments and merges. This section supersedes conflicting historical product priorities; existing technical acceptance conditions and history remain. No private assets, report regeneration, deployment or external access authorized.

## Active roadmap — small-team MVP reset (2026-12-06)

This section supersedes conflicting historical sequence and verification gates below and in pipeline design §18. See decisions.md for the active policy. Preserve existing implementation and safety contracts. Target one small Unreal team, one primary host, one local runner by default, optional second host.

| Order | Work | Minimum acceptance | Estimated focused implementation sessions |
|---|---|---|---|
| 1 | Stage 5 / PR #24 — merged | F063–F065 resolved; merged edb7cbc. | Complete |
| 2 | Stage 7a: local automatic discovery — merged in #25 (cb78ebc) | Configured repo/branch scope, supported Lore SDK reads, bounded periodic discovery if no suitable event mechanism, immutable revision/baseline keys and existing deduplication; detect multiple pushes between scans within documented scope; no silent loss at scan limit; ordinary restart/retry and repository ID changes safe. Demonstrate owner-authorized scratch push -> queue -> runner -> readable report without manual generation; duplicate scan and ordinary failure/restart. No historical backfill, new broker or generic webhook service. | 2–3 |
| 3 | Private single-host sandbox pilot — merged #26; parser follow-up #29 merged | 5/5 jobs on target Linux; real partial Blueprint/Blackboard diffs, restart/retry and browsing under load demonstrated by implementer. Minor UI findings F066/F067. No real project data yet. | Complete; #29 merged 99d4540 |
| 4 (active, owner-reported) | Minimal operational readiness / first real team use | Existing PD-10, containment/resource bounds, authenticated Lore/TLS, backups/restore and target smoke; managed human identity and repository grants (see item 4 below). No public deployment. | Original 1–2 estimate; access-control follow-up may add scope |
| 3a (proposed, next) | Ref visibility and branch-head Commits | Explicit branch/pinned indicator and branch list; stale pinned banner + View latest; current branch head on Commits entry, stable pinned pagination and links; existing identity checks. See item 3a below. | 1 (owner estimate) |
| 5 | Stage 6: optional second-host runner | Existing protocol over authenticated TLS with scoped/revocable runner credential and runner-local Lore credentials. One remote job and ordinary disconnect/reconnect or lease retry; verify browsing remains usable. Document service setup. No new scheduler, HA or distributed DB. | 1–2 |
| 6 | Stage 7b and polish | Backfill, retention automation, advanced reconciliation, previews, packaging and wider parser support as actual use warrants. | Unscheduled |

Historical forecast after owner merges #24: local automatic workflow in 2–3 focused sessions; private sandbox pilot in 3–5; first real team use in 4–7; optional second host in 5–9 cumulative sessions. At one session per active development day, roughly 1–2 working weeks through the optional runner. D028's 30-minute routine test/debug stop rule now applies. This is a private proof of concept, not a commercial release; prioritize the demo workflow. Estimates depend on developer availability, SDK behavior and access to host/credentials, not commitments. No new milestone assigned automatically. Stage labels are historical identifiers, not a mandatory order. Stage 7a before Stage 6 replaces PD-14's remaining sequence. Local automatic processing is the first functional MVP; optional remote processing is not its prerequisite.

Use §17 discovery outline only as a starting point; verify upstream capabilities, do not invent webhooks. Prefer existing store, API and runner; bounded history traversal needs a continuation/checkpoint or equivalent to avoid silently missing revisions. No speculative redesign.

Owner must authorize each implementation assignment and merge. This policy alone does not authorize scratch pushes, criterion 28, persistent-server upgrade, real-data access, external exposure or deployment. Obtain authorization for scratch validation and report blockers; fake-only tests are not live integration evidence.

Current direction: #29 merged (F069–F072 resolved). Owner reports item 4 implementation underway; continue and reconcile the updated managed identity/repository access plan. If necessary split access work into a focused item 4 follow-up; no restart. Item 3a follows item 4, pending explicit next assignment. Operational readiness mandatory before real team use; optional remote runner later. Community preview conditional and separately authorized. No deployment authorization.

This is a reviewer-maintained working plan, not release documentation. See architecture.md, decisions.md, technical-debt.md and reviews.md. The owner approves scope and decisions. Implementation agents read but do not edit this branch.

## Item 4 — External identity and repository access (owner-directed, 2026-12-07)

The owner reports Claude Code is already implementing item 4 from the earlier operational-readiness assignment. Continue that work; do not restart or discard completed work. Refresh planning and reconcile the current branch. The new access-control direction supplements the existing operational gate. If it would materially enlarge the in-flight PR, finish its coherent existing scope and propose a focused authorization follow-up within item 4, with the unmet security gate explicit. No private real-data or community rollout until the relevant gates are actually met and separately authorized.

Preferred human ingress: Cloudflare Tunnel + Access with Google sign-in. Delegate login, MFA/account recovery and sessions to established providers; no custom passwords or registration. Verify signed Access JWTs using maintained libraries, trusted issuer/keys, expected audience, expiry and signature; do not trust raw identity headers. Stable principal = verified issuer + subject (Cloudflare subject for Access tokens; Google sub only for verified Google tokens). Email for display/invitation, not permanent identity. Block direct origin bypass, fail closed on missing/invalid identity in operational mode, retain explicitly isolated local/synthetic test mode. Tunnel is transport, not authentication. Confirm provider configuration, connectivity and applicable hosting terms before external access; no real provider credentials in repository.

Minimal authorization: reuse SQLite with principal and grant records keyed to existing stable server/repository identity, not mutable names alone. Private by default; explicit repository read grants; trusted administrator for grants/visibility and operations. Optional community visibility allows authenticated visitors read-only access to explicitly enabled sample repositories; default off. New identities get no private access or admin grants automatically. Minimal protected admin interface or documented admin operation; no groups, custom identity service or enterprise RBAC. Enforce in API before data retrieval, not merely UI: repository/server listing, resolution, branches, tree/blob/download, revision/history, reports and job status/actions; avoid private metadata leaks through errors, aggregate counts or caches. Deny by default, enforce revocation on subsequent requests, keep caches isolated or authorize every retrieval. Human read access is not runner or administrator authority; community users cannot initiate expensive jobs or change configuration. Preserve scoped/revocable runner credentials and least-privilege Lore credentials separately. Preserve original Lore read-only and API-owned queue/store and report publication.

Minimum acceptance for private operation: existing PD-10 2 GiB download budget, reasonable resource bounds, separate service user/systemd containment, authenticated least-privilege Lore, protected human/admin/runner access, verified TLS, backups/restore including grants, representative authorized Ubuntu smoke. For access control, demonstrate permitted and denied repository listing and direct URL/API access (including blob/report), invalid identity rejection, role separation and grant revocation using focused tests; no broad permission matrix or repeated suite runs. Verify configured ingress cannot be bypassed before operational use. Under D028 use targeted tests, one normal full-suite milestone run where applicable, 30-minute routine test/debug stop; no claims of deployed provider verification if only local fixtures run. D030 UI exception remains. No new architecture services beyond necessary managed ingress.

Community preview (future, separately authorized): read-only sample data with redistribution rights and precomputed reports, no visitor jobs/admin/runner access, rate/resource bounds and verified private-data separation. Shared instance with explicit grants reasonable for invited testers after private gates and targeted authorization checks; prefer separate isolated demo deployment for unrestricted public access. Confirm ISP/hosting terms and owner approval before external exposure. Community sharing is not a prerequisite for finishing the existing item 4 implementation PR and is not authorized by this plan.

## Item 3a — Revision visibility and branch-head Commits (proposed, owner request 2026-12-07)

Owner reports a basic usability defect on the deployed pilot at 99d4540: from r3 reached via main, Commits uses /history/:rev and lists only r1–r3 although main is at r5. The small grey revision/branch line does not make the historical snapshot unmistakable. This promotes the existing branch-head Commits technical debt into a scoped proposal.

Scope (web only, Primer, GitHub conventions):
- Ref indicator on Code and Commits: branch icon and branch name when following a branch; commit icon, short hash and revision number when pinned (e.g. 7efab1f · r3). Open a branch list for one-click return to a branch.
- On a pinned revision that is not the known branch head, show a conspicuous banner: “You're viewing r3 (7efab1f), not the latest on main”, with working View latest navigation.
- Branch-based Commits route resolves current branch head on each visit, like the existing Files branch route. From any page reached via a branch, the Commits tab follows that branch, even if the Code page is pinned to an older snapshot. Pagination remains pinned to the resolved immutable head and cursor, so pushes cannot shift pages. Deliberate /history/:rev links remain pinned and show the appropriate banner.
- Preserve existing revision, tree, blob and pinned history/cursor link meanings, repository/revision identity validation and explicit branch provenance. Reviewer clarification: do not guess a branch or assert stale/latest if branch context or head cannot be established; show the pinned identity regardless.

Minimum acceptance: every Code/Commits view indicates branch-following versus pinned state; branch-context Commits starts at current branch head; a known non-head pinned snapshot shows the banner and View latest works; existing pinned links and pagination remain stable. No API changes unless existing /resolve is demonstrably insufficient; report that blocker before expanding scope.

Validation under D028/D030: focused pure web src/lib route/ref-state tests (including stable pagination), typecheck and web build; short owner-authorized pilot manual check of branch → Commits, pinned r3 → banner → View latest, and paging. Component suite stays suspended under D030; preserve existing tests and identity checks. No full-suite rerun or platform matrix solely for this UI correction.

Out of scope: other UI redesign, dark mode, branch creation/management, tags, API/report changes. Estimate: one focused implementation session (owner proposal, not a commitment). Owner now prefers a separate PR after the in-flight item 4 work; this supersedes the prior reviewer suggestion to do it before item 4. Not authorized for implementation or deployment. Operational safety gates unchanged.

## Mission
Make a game commit as readable as a web-app commit. LoreHub is an unofficial, open-source, self-hosted web UI for Epic Games' Lore version control, with meaningful binary change summaries. Initial audience: small Unreal teams, students and indies. Prioritize readable changes over general GitHub parity.

## Status vocabulary
- Implemented: code exists on the integration branch or main (state which).
- Verified: behaviour tested; record who tested it and under what conditions.
- Deployed: actually running in the target environment.
- Proposed: not an approved design decision.
- Deferred: deliberately outside the current milestone.

## Completed foundation
- [x] Competitive research and Unreal parser feasibility.
- [x] Standalone TypeScript Blueprint/Blackboard semantic differ; properties, graphs, nodes, pins and links; typed events and separate text rendering.
- [x] Identity validation, partial/unsupported/error outcomes, regression tests.
- [x] npm workspace monorepo; independent differ, core, Lore client, CLI.
- [x] Official Lore SDK integration (0.14.0; 0.15.0 upgrade under PR #20 review); revision changes and lazy content reads; versioned JSON commit reports.
- [x] Both spikes merged into main (PRs #1 and #2).
- [x] Fresh-session and review-response rules persisted in CLAUDE.md (PR #10, merged `08bab8b`).
- [x] Persistent test Lore server available; owner/implementation session reports live tests against it and a Lore-staged move (PR #3).
- [ ] Independently reproduce test results, including Linux runner compatibility. Existing test evidence is reported, not reviewer-executed.

## Completed implementation milestone — Read-only Lore repository browser
Owner approved product-first sequencing on 2026-11-30. Build a usable private sandbox application before a distributed processing system. Approve the minimal application design before implementation.
1. **Merged — PR #5:** SDK experiments and repository browser design (`docs/design/repository-browser.md`). Remote branch heads, hash-based inclusive history pagination and existing-clone freshness were demonstrated by the implementation session.
2. **Merged — PR #6 (`f4c06de`):** read-only lore-client browser, identity-keyed bare clones, checked storage/tree cleanup, operation/queue limits, deadline guards and draining shutdown. Native cancellation remains unresolved (T002).
3. **Merged — PRs #7 and #8 (`a34d802`, `f554572`):** shared API types and loopback-only Fastify read API. #8 corrected HTTP cache identity and startup ownership blockers from #7. All HTTP responses are no-store; repository IDs accompany data.
4. **Merged — PR #9 (`324420e`):** React/Vite repository browser, branch selection, pinned folders, file view, history, revision details, static serving. F011–F015 addressed. Reported 187 offline passes/4 skipped, 208 live passes and sandbox smoke; no reviewer execution.
5. **Merged — PR #11 (`82dbb35`):** browser follow-ups F016/F017, component tests, revised semantic report design. SD approvals reported in PR #12; SD-9 deferred.

Acceptance: navigate a real repository from list to branch to directory/history to revision detail, with actual metadata from Lore and explicit treatment of unsupported operations. No mock data as evidence of integration. Bound requests/results and avoid fetching unrelated file content. Keep the prototype private, restricted to trusted targets, and free of real project data until operational security is addressed.

## Subsequent milestones (in order; scope/design subject to owner approval)
- Merged: PR #13 report API (`8a77088`), PR #14 revision-page report UI/text diff (`2771a3b`). Manual report integration complete at implementation/source-review level; no HTTP generation or distributed pipeline.
- Proposed next PR: targeted browsing/report-processing measurements and design proposal for durable jobs and optional remote runner. Add only persistence/caching justified by evidence; implementation follows separate approval.
- Durable report jobs and optional remote runner: revisit the existing report-pipeline design proposal, including leases, heartbeats, immutable revision/base and processor-version keys, idempotency, per-file and job resource limits, and interrupted-runner recovery.
- Automatic revision discovery, deduplication, backfill and reconciliation.
- Added/removed asset metadata and thumbnails; image/audio previews and a few lint rules.
- Basic accounts and authorization; public read-only demo with intentionally public test content.
- Single-host Docker Compose deployment with optional remote runner, documentation and recovery tests.
- Release v1 with documented supported formats, known limits and a reproducible example.

Do not implement a durable queue, database schema for jobs, runner registration, general CI/build orchestration, or automatic revision detection during the repository browser milestone. The browser stack is owner-approved (D010); database, ORM, and durable job choices remain proposals/deferred.

## Parallel infrastructure work
Private operational details stay outside the public repository. Before real projects or external exposure: verify backups and restore, harden access, validate authenticated Lore connections and TLS, check Linux SDK compatibility and bound runner resource use.

## Later / not in current milestone
Review comments, visual graph rendering, arbitrary builds and general CI orchestration are deferred. Broader Unreal asset/property support is now a v1 target; Godot and Unity are planned future milestones, not v1 gates (owner-approved staged roadmap below). Full GitHub parity and hosted multi-tenant service are not goals for v1. Keep the standalone differ usable outside Lore.

## Semantic report milestone status (PR #13 review)
- Merged — PR #12 generator (main `784e424`), F026–F029 resolved at source level; owner acceptance reported in PR #13.
- Open — PR #13 report API, head `66e697a`, criteria 14–20. First review requests fixes F030/F031, then re-review; not merged/independently runtime verified.
- Next after owner-approved merge/authorization: separate revision-page UI and text-diff PR, including report/authoritative revision identity, baseline and file reconciliation, visit-scoped refresh and bounded text diff. No DB, queue, runner or automatic discovery in this milestone.

## PR #13 second-review status
Open PR #13 `c711aa7`: F030/F031 resolved at source level; recommend owner merge. Step 3 remains separate: revision-page report panel, identity/baseline/file reconciliation, replacement/refresh and bounded text diff, criteria 21 onward. Start only after merge and owner authorization. No database/runner/automatic discovery added.

## PR #14 first-review status (2026-12-03)
PR #13 merged as `8a77088`; F030/F031 resolved in merged source. Step 3 PR #14 `e4cf5d0` is the only open PR; targets current main and is mergeable. Criteria 21–27 in scope; criterion 28 remains unauthorized and unrun. **Changes requested (F032):** reload feedback must use reconciled availability, not raw lookup availability; regress valid/missing/wrong-base transitions. Architecture and package scope pass. Do not merge or begin another milestone until re-review and owner decision. Runtime evidence remains implementer-reported. No durable jobs, automatic discovery, database, runner or external exposure authorized.

## PR #14 second-review status
Revised open PR #14 `c0b4f47`: F032 resolved at source level, timing corrections implemented with regression tests, no outstanding merge blockers. Recommend owner merge for the private sandbox. Criteria 21–27 source-reviewed with implementer-reported runtime evidence; optional criterion 28 not authorized/run. After observed owner merge, reconcile milestone status; next design/scope only with owner authorization. No distributed jobs, database, runner, automatic discovery or public deployment authorized.

## PR #14 merge reconciliation and proposed next PR
Verified PR #14 merged as `2771a3b`, current main; no open PRs at inspection. Read-only repository browser and manual semantic report integration are implemented/merged; criteria 21–27 have source review and implementer-reported runtime evidence. F032 resolved in merged source. Criterion 28 remains unauthorized/unrun; private sandbox only, no deployment verification. Proposed PR #15: targeted workload measurement and design-only durable report processing/optional remote runner proposal, not implementation. Reuse prior benchmark evidence; measure missing bottlenecks and compare alternatives with explicit decision gates before storage/protocol implementation. Owner authorization required for this PR and subsequent implementation separately.

## PR #15 review gate (2026-12-04)
- Open design/measurement PR #15 at `2c6d1d6`; changes requested F033–F038; no code milestone advanced. Current main `2771a3b` (PR #14).
- After revised design review and explicit owner authorization: stage 1 generator cleanup/stdio and producer split (existing Windows defects), optional independent tree reuse optimization, pure lifecycle, SQLite metadata store, local protocol and fenced publication, page status, remote runner, discovery/backfill/retention. Each stage separately reviewed and authorized.
- Before remote/real use: authenticated Lore and TLS verification, target Linux and containment tests, approved redistributable large assets and mixed browsing/publication benchmarks. Do not enable browser generation or scratch pushes without explicit authorization.

## PR #15 second review gate (2026-12-04 local)
Head `3f57013`, design and measurement scope only. Request narrow revision of F033/F034/F035/F037; F036/F038 resolved as design. No new milestone advanced. Stage 1 remains first after revised review and explicit owner authorization. No scope expansion, real data, scratch push or criterion 28 authorization.

## PR #15 third review gate
Open PR `53bb766`: conditional merge recommendation for design/measurements only after narrow documentation corrections (no further full review required if only these change). Stage 1 generator fixes and producer split remains first, following owner merge and explicit approval; stage 2/4 must test startup cancellation/expiry ordering, retryable 409 and spool admission/ownership. No remote exposure, real data, scratch push or criterion 28 authorization.

## PR #15 final review gate
PR #15 open at `6f2d833`, mergeable clean, main `2771a3b`. Final documentation corrections verified; recommend owner merge and accept design decisions. Stage 1 generator cleanup/stdio/environment allow-list and producer/publication split is next only after explicit authorization; no SQLite, scheduler, runner or API endpoint implementation in stage 1. Subsequent stages and their acceptance gates remain separate. No scratch push, real data, external deployment or criterion 28 authorization.

## PR #15 merge reconciliation and PR #16 first-review gate (2026-12-04 local)
PR #15 merged at main `332f4ae`; PR #16 reports owner acceptance of PD-1–18 and explicit authorization of Stage 1 only (not separately inspected). PR #16 is open, mergeable, head `fd0dfe9`, one commit ahead, no other open PR. Stage 1 scope appropriate; **changes requested** for F039/F040 (bounded output and exception-safe producer lifecycle); F041 small cleanup-contract correction. Do not advance to Stage P/2/4 or deployment on this review. A36.1 Windows exception requires owner acceptance; prior target-host, auth/TLS, real-data, scratch push and criterion 28 gates unchanged.

## PR #16 second-review gate
Main `332f4ae`, PR #16 only open/mergeable at `e06396f` (2 commits), planning `1b64591` at inspection. F040/F041 resolved for reviewed cases; F039 unbounded queue corrected but termination still depends on stderr pipe capacity. **Changes requested**, one narrow blocker. Do not advance Stage 1 or authorize Stage P/2/4 or deployment. Windows A36.1 exception and disclosed decisions require owner approval; prior gates unchanged.

## PR #16 third-review gate (2026-12-04 local)
Main `332f4ae`, PR #16 sole open PR at `83a088b` (3 commits), REST mergeable true/clean. Recommend owner merge Stage 1: F039–F041 resolved at source-review level. Windows A36.1 documented exception and D1–D8/N1–N7 decisions require owner acceptance; print-mode limitations remain. Stage P/2/4 or later implementation requires separate owner authorization. No target deployment, real data, scratch pushes or criterion 28 authorized.

## PR #17 Stage P review gate (2026-12-04 local)
PR #16 merged at `7b6ad78`; F039–F041 source-review resolutions now in main. Open PR #17 `c4b4243` is sole open PR, mergeable, Stage P only. Recommend owner merge subject to P1–P5 acceptance and explicit P4(a) Windows target exception (1.30 s vs under 1 s; WSL2 0.92 s); same-report and handle lifecycle evidence reported, no independently run suite. No blocking implementation findings. After owner merges, next proposed PR is Stage 2 pure job lifecycle/in-memory store/fake clock, no SQLite or runner/API, separately authorized under design section 18. Target host, resource limits, auth/TLS, real data, backup/restore, scratch pushes and criterion 28 gates remain unchanged.

## PR #17 merge reconciliation and PR #18 Stage 2 first review (2026-12-05 local)
PR #17 merged at main `b15de55`; P1–P5 including P4(a) and separate Stage 2 authorization reported in PR #18, not independently inspected. PR #18 sole open PR, mergeable, head `6f12205`, 22 files. Stage 2 scope appropriate; **changes requested F043/F044** (cancellation invariant and recovery ownership/commit ordering). F045 audit attribution follow-up. Resolve I3 admission write/read-only contract before Stage 3; remaining interpretations recommendations in decisions.md. No SQLite, HTTP, runner, discovery or UI expansion requested. Stage 3 only after re-review, owner merge and separate authorization; A33.9 and all actual filesystem recovery and protocol tests remain future gates. No real data, target deployment, scratch push or criterion 28 authorization.

## PR #18 Stage 2 second-review gate (2026-12-05 local)
Main `b15de55`, PR #18 sole open PR at `122f2d8`, 2 commits, 23 files, REST mergeable true/clean. **Recommend owner merge Stage 2**, F043–F045 and I3 resolved at source/contract level. No new blocking finding. Remaining interpretations require owner acceptance; I10/429 decision before Stage 4 protocol. Next Stage 3 SQLite store, migrations, FULL durability, backup and shared/multiprocess suite A33.9 only after owner merge and separate authorization. No filesystem recovery, HTTP, runner, UI, discovery or deployment expansion. Stage 4 must verify actual recovery crash/cleanup ownership, including durability across power loss and listener gating. No real data, scratch push, target deployment or criterion 28 authorization.

## PR #19 — Stage 3 review (2026-12-05)
PR #18 merged `8ee84de`; PR #19 sole open PR at `f6cd4b2`, Stage 3 scope passes. Changes requested F046–F048; F049 concurrent acceptance gap. Re-review after corrections, owner merge and separately authorized Stage 4 only. Actual filesystem recovery, spool/HTTP, publisher, status, remote runner, discovery, retention, target host, auth/TLS, real data and criterion 28 remain separate gates.

## PR #19 — Second review (2026-12-05)
PR #19 revised `5d40ca1`, main `8ee84de`. F046/F049 resolved; F047 normal paths resolved. Changes requested for narrow F048 schema filter and F050 verified backup publication. No additional scheduler feature or Stage 4 work requested. Owner merge and separate authorization only after review; previous deployment and recovery gates unchanged.

## PR #19 — Third review (2026-12-05)
PR #19 `d094d0c` sole open PR, main `8ee84de`. All F046–F050 resolved at source/test level; recommend owner merge and accept disclosed decisions. After observed merge and separate owner authorization, Stage 4 local protocol, actual filesystem recovery/reconciliation, bounded upload/spool and fenced publication according to approved design §18; settle I10/429 before protocol. Stage 5+ and target deployment remain separate. No real data, scratch push, external exposure or criterion 28 authorization.

## PR #19 merge reconciliation and PR #20 — Stage 3.5 review (2026-12-05)
PR #19 merged at `b4bfefe`; F046–F050 resolved at source/test level in merged Stage 3, D1–D10/N1–N5 merged behavior (owner acceptance not separately inspected). Owner explicitly assigned Stage 3.5 before Stage 4. PR #20 is sole open PR at `811cb05`, mergeable clean, nine files; SDK 0.15 pin and remote flag appropriate. **Changes requested F051:** default 0.15 shared branch-list results break existing immediate post-push freshness; choose and document supported configuration (recommend window 0), or preserve freshness end-to-end including Files page, or explicitly approve a weaker contract. Keep strict test until decision. Report build evidence and clarify version support. No mirror redesign, SQLite changes, Stage 4 or deployment. After owner decision, revision/re-review and merge, Stage 4 separately authorized; I10/429, real recovery/reconciliation, bounded spool and fenced publication remain gates. No persistent-server upgrade, real data, external exposure or criterion 28 authorization.

## PR #20 — Owner direction: follow Lore 0.15 (2026-12-05)
Owner prefers keeping current with Lore 0.15 unless a genuine downgrade is demonstrated and adapting our implementation to upstream direction. This supersedes the reviewer's window-0 recommendation; proceed with F051 option B in the existing Stage 3.5 PR, not a separate milestone. Use default 0.15 server settings, fresh single-branch resolution and end-to-end Files page changes; require strict sequential post-push freshness with default window and pinned/identity regressions. 0.14 compatibility is useful where incidental, not a reason to constrain new design or maintain a dual implementation; document tested support honestly. Preserve existing architecture outside this correction. No merge, Stage 4, persistent-server upgrade, real data or external exposure authorized by this direction.

## PR #20 — Second review (2026-12-05)
Main `b4bfefe`, PR #20 sole open PR, revised head `62dd2ee`, 29 changed files, REST mergeable true/clean. F051 resolved at source level with reported default-window live and UI evidence; **minor correction F052 before merge**: missing branch plus empty cached enumeration suppresses recovery actions and incorrectly implies no branches currently exist. Keep retry/default link and test recovery after branch creation with frozen empty list. No further architecture change requested. After narrow correction, owner acceptance of disclosed decisions and merge, Stage 4 separately authorized (I10/429, actual recovery/reconciliation, bounded spool and fenced publication). No persistent server upgrade, real data, external exposure or criterion 28 authorization.

## PR #20 — Third review (2026-12-05)
Main `b4bfefe`, PR #20 sole open at `5bad6ef`, REST mergeable true/clean; one corrective commit, three changed files since `62dd2ee`. F051/F052 resolved at source/test level; recommend owner merge Stage 3.5. Owner acceptance of graph resolve and branch_empty reported by implementation agent. After observed merge and separate authorization, Stage 4 local protocol, actual recovery/reconciliation, bounded spool/upload and fenced publication; settle I10/429 first. Reviewer proposes target-hardware performance validation after Stage 4 and before distributed runner implementation: controlled Linux-to-Linux 0.14/0.15 comparison, local/remote workload and resource/concurrency measurements as feasible; remote-runner-specific end-to-end validation necessarily after implementation. Proposed gate placement awaits owner acceptance; not a blocker for PR #20. No persistent-server migration, target deployment, real data, external exposure or criterion 28 authorization.

## PR #20 merge reconciliation and next assignment proposal (2026-12-05)
PR #20 merged into main `a63e925`; no open PRs at inspection. Stage 3.5 complete, F051/F052 merged resolutions; Lore 0.15 SDK/development baseline, upstream default branch-list window retained. Planning branch tip now documentation-only (five planning files, planning README, LICENSE); historical application snapshots remain in Git history; main untouched. Next recommended PR: Stage 4a (API side and scripted/fake runner), the optional split expressly provided in design §18 of `docs/design/report-processing-pipeline.md` on main. Stage 4b real local runner/supervision and runner-side acceptance remains a separate PR after 4a review and owner authorization; complete whole Stage 4 acceptance before later stages. I10: recommend treating HTTP 429 from runner rate limits as transient while lease remains valid, preserving same bytes/digest, respecting Retry-After and heartbeat/lease deadlines; unknown responses otherwise retain existing fail-closed contract. Implementation authorization and I10 acceptance to be conveyed by owner in next assignment, not inferred from this entry. Target Linux performance gate after Stage 4/before distributed processing remains proposed. No persistent server migration, real data, external exposure, or criterion 28 authorization.

## Owner scope clarification — automatic semantic diffs, optional second machine (2026-12-05)
Owner clarified the product goal: automatic diff generation with optional offloading to a second machine so the website remains responsive. Narrow v1 scope accordingly. Complete the single-host report pipeline (Stage 4), minimal status/visibility (Stage 5), optional secure single remote processing host (reduced Stage 6), and automatic discovery/queueing of new revisions (reduced Stage 7). Basic automatic discovery may be implemented before remote deployment if useful; exact ordering remains a reviewer proposal. Existing essential identity/recovery and safety requirements remain. Defer historical bulk backfill, automatic retention, sophisticated scheduling and multi-runner management unless a demonstrated need arises. No general-purpose CI/CD, arbitrary scripts, workflow language, marketplace or generalized action execution; optional predefined game-engine builds are a separate far-future possibility, not a v1 requirement. No new stage authorization or deployment inferred. Main `a63e925`, no open PR at inspection; Stage 4a may be in local development, unknown.

## Owner clarification — on-push processing is the final workflow (2026-12-05)
Owner clarified that manual triggering in earlier stages is acceptable for development and testing, but automatic processing of newly pushed revisions is the intended final behavior. Stage 4a/4b may use manual enqueue and scripted tests; Stage 5 may show status for manually enqueued jobs; Stage 6 may verify the same flow remotely. Reduced Stage 7 must demonstrate that a new push in a configured repository leads to automatic queueing, generation and report availability without a manual enqueue or a browser visit, in both supported local and optional remote configurations. Keep operator actions for diagnostics/retry/regeneration; they are not the normal workflow. No requirement for historical bulk backfill or general-purpose workflows. Use a verified upstream event mechanism if appropriate, otherwise bounded polling; on-push outcome is required, not a specific webhook or zero detection latency. No new implementation assignment or server changes authorized.

## PR #21 — Stage 4a first-review gate (2026-12-05)
PR #20 merged at main `a63e925`; PR #21 sole open, mergeable, head `65fb1b8`. Stage 4a scope passes; **changes requested F053–F057** (post-rename/cleanup ownership and durability, incomplete recovery observations, idle waiter retention, revoked long-poll claims, full-body disconnect/spool ownership). Re-review after narrow corrections, owner merge and separate 4b authorization. 4b still owns actual runner/supervision and remaining A35/A36, profile B and live sandbox E2E; whole Stage 4 not complete. Windows A35.4 exceptions and D1–D21 decisions pending owner acceptance; target hardware gate remains proposed. No remote deployment, UI/discovery work, persistent-server upgrade, real data or criterion 28 authorization.

## PR #21 — Second-review gate (2026-12-06)

Head `067edfa`, main `a63e925`. F054–F056 and reconciliation fence resolved at source/test level; F053 residual durability barrier blocking (fresh R2 plan omits already-unlinked files and may commit with no sync); F057 writer close and fully-counted gap corrected, parser-complete vs application-received backpressure boundary must be tested and clarified (owner decision if weaker contract needed). See reviews.md. Narrow re-review required; no merge recommendation or Stage 4b authorization. Reported Windows/WSL2 test failures disclosed; target hardware, actual runner, real Lore and deployment gates unchanged. Do not expand into other stages.

## PR #21 — Third-review gate (2026-12-06)

Head `679fe8c`, main `a63e925`. All F053–F057 technically resolved at source/test level; reconciliation fence resolved. Recommend owner accept application receipt contract (decision 30), other disclosed decisions and merge. No new blocking implementation changes requested. Canonical design §10.4/A35.13 should record accepted boundary; preserve rename warning exception. Stage 4a not merged at review; Stage 4b separately assigned after owner approval/merge. Real local runner/supervision, remaining A34/A35/A36 and profile B, live read-only sandbox E2E and mixed load still due. Target host gate remains proposed; no remote deployment, UI/discovery, server upgrade, real data or criterion 28 authorization.

## PR #21 merge reconciliation; PR #22/#23 gates (2026-12-06)

PR #21 merged as `55aa78f` (tree identical to reviewed head); Stage 4a merged. #22 `977e997` docs-only recommend merge first, then incorporate into #23. #23 `44dcc1b` Stage 4b **changes requested F058–F062**: attempt-abort/lease guards, hard attempt wall clock, supervised force-stop detached worker group, spawn error settlement, malformed owner fail-closed. See reviews.md. Actual runner/profile A/B and live sandbox reported, but full Stage 4 not accepted until corrected and owner accepts disclosed limitations. PD-10 budget missing requires explicit disposition before operational rollout; A35.4 Windows misses not waived. Stage 5/6/7 not authorized; target hardware gate, authenticated Lore, larger approved assets, no scratch push or production upgrade remain.

## PR #23 — Second-review gate (2026-12-06)

PR #22 merged as `fe15a9a`, tree verified; receipt/rename warning amendments preserved in sole open #23 `d8e3b8f`. F058/F059/F061/F062 resolved; F060 remains narrow blocker (forced-stop verification can treat unreadable/missing observations or failed taskkill as success). Require fail-closed uncertainty/identity handling and regression tests; do not require general process containment, retain Profile A sandbox and Profile B operational recommendation. See reviews.md. Stage 4b not accepted until re-review and owner decisions. No Stage 5 authorization. PD-10 explicit disposition, clean target-host performance, large approved assets/auth/TLS, no persistent upgrade or scratch push gates retained.

## PR #23 — Third-review gate (2026-12-06)

Head `905766d`, main `fe15a9a`. F058–F062 all technically resolved within Stage 4b sandbox scope; F057 receipt wording accepted. Recommend owner accept disclosed decisions/limitations and merge. No remaining implementation blocker, but Stage 4 not merged at review and Stage 5 not authorized. PD-10 2 GiB budget remains explicit owner deferral to before target-hardware/operational gate; clean target Linux/systemd/profile B performance validation, large approved assets/auth/TLS remain outstanding, Windows A35.4 miss retained. No scratch push or persistent upgrade. After owner approval and merge, separately assign minimal Stage 5 status/progress UI per existing roadmap; keep remote and automatic discovery separate.

## PR #29 — Current gate (2026-12-06)
Pilot #26 merged; #27 UI corrections and #28 Primer/tree merged. #29 parser/product follow-up open, changes requested F069–F071. Correct locally, targeted tests/typecheck under D028; no new feature assignment. After owner acceptance/merge, minimal operational readiness before real project use remains next recommendation; remote host optional later. No pilot report replacement, real-data use or deployment authorized.

## PR #29 — Second review gate (2026-12-07)
F069–F071 resolved at e0f1b93; only F072 remains: preserve root CDO decode-error guard. One focused test and typecheck, no repeated full-suite gate. After owner acceptance/merge, minimal operational readiness remains next proposed assignment. No new milestone authorized.

## PR #29 — Final gate (2026-12-07)
F069–F072 resolved at 7f6f2ff; recommend owner merge; no more tests/review required. Next proposed assignment after merge and explicit owner authorization: item 4 minimal operational readiness, including PD-10 per-job download budget, bounded resources, separate service/systemd containment, authenticated least-privilege Lore, protected UI/admin/runner access, TLS on network connections, backup/restore and representative target-host smoke. Keep current single-host default and private sandbox until actual gates met; optional second-host runner later. Do not infer deployment authorization.

## PR #30 — First review gate (2026-12-07)

Main 99d4540; sole open #30 head 470c9fc, planning 05d80f1. Item 4 operational foundation scope passes, **changes requested F073–F076** (credential diagnostics, secure token provisioning, guarded/staged restore, operational fault-injection guard). See reviews.md. PD-10, Lore auth/TLS, profile B systemd limits and Ubuntu pilot smoke implemented/reported, not merged or independently executed; no live download cutoff. Reuse milestone suite under D028, focused corrections and typecheck only as relevant. SSH-only interim access and focused D031 managed access follow-up are compatible with owner direction as reported. After correction, reviewer re-review and owner merge, remaining item 4 human/admin/runner separation and repository grants before real data; no public exposure, real team rollout or item 3a authorization. Item 3a remains after item 4, remote runner optional later.

## PR #30 — Second review gate (2026-12-07)
Main 99d4540 unchanged; sole open #30 at 0f37279, mergeable. F073, F074 and F076 resolved at source/test evidence level; F075 largely corrected, remaining incomplete-rollback failure path F077 blocks merge. Preserve staging/rollback and ownership lock if rollback cannot complete; document manual verification/recovery and add one focused regression. No new scope or full-suite rerun under D028. Item 4 managed identity/repository grants follow-up remains after owner merge and separate authorization; item 3a afterward. No deployment or real-data authorization.

## PR #30 — Final review gate (2026-12-07)
Main 99d4540 unchanged; sole open #30 at 9ee3dd991010a9298cb6628eb889ce6fa695a229, mergeable. F073–F077 resolved at source/test evidence level; recommend owner merge exact reviewed head, no additional testing or correction requested. Operational foundation is ready for merge, not deployed or whole item 4 complete. Next proposed assignment after confirmed merge and explicit owner authorization: focused item 4 access-control follow-up under D031 (Cloudflare Tunnel/Access with Google identity, verified JWT, stable principal, private default, SQLite repository grants, backend enforcement including caches and job routes, separate roles and revocation; see item 4 acceptance above). No public exposure, real team use, actual provider setup or persistent deployment inferred. Item 3a afterward, remote runner optional later.

## PR #31 — First review gate (2026-12-07)
Main 12b3f7e (#30 merged, tree matches reviewed head); sole open #31 1276487, planning a3e3bd7. Item 4 D031 scope passes but **changes requested F078–F079**: pre-read authorization on actual id including name remaps/retries/error paths, and remove instance-wide health metrics from authenticated browser clients. Focused corrections/tests and relevant typecheck only; reuse reported full milestone suite under D028. Real Cloudflare/Tunnel configuration, representative Ubuntu smoke of combined operational setup, bypass checks, original Lore backup/restore and separate authorization before real team use remain outstanding. No community rollout or deployment authorized. Item 3a after item 4, explicit owner assignment; remote runner optional later.

## PR #31 — Final review gate (2026-12-07)
Main 12b3f7e unchanged, sole open #31 4661dcd, mergeable. F078/F079 resolved; recommend owner merge, no further correction/testing cycle under D028/D030. Item 4 managed identity/grants implementation ready for merge, not operationally verified. Real provider configuration, authorized combined target Ubuntu smoke and ingress bypass checks, original Lore backup/restore and separate real-use authorization remain required. Community rollout separate, no exposure authorization. Item 3a remains next feature assignment after merge and explicit owner direction; operational verification separately authorized. Optional remote runner later.

## PR #32 — First review gate (2026-12-07)
Main b828eb9 (#31 merged, tree identical to reviewed head); sole open #32 f714093, mergeable. Item 3a web scope passes; **changes requested F080**: a hash-pinned route must remain visibly pinned even when its hash equals the resolved branch head. Correct ref-state test and docs; retain branch-context Commits, anchored pagination and identity checks. D028/D030 focused correction tests/typecheck/build; authorized short pilot check still pending, no full suite/component rerun. No deployment or real data authorized. F078/F079 closed on merge; remaining item 4 operational gates unchanged. No new feature assignment before correction/re-review/owner decision.

## PR #32 — Final review gate (2026-12-07)
Main b828eb9 unchanged, sole open #32 1a19dbd, mergeable. F080 resolved at source/test evidence level; recommend owner merge exact reviewed head. Item 3a implementation ready for merge, not deployed/pilot-verified. No further correction or test cycle under D028/D030. After confirmed merge and separate owner authorization, recommend outstanding operational verification of combined item 4 and item 3a (real Cloudflare/Tunnel, target Ubuntu smoke with short ref/navigation checks, ingress bypass, original Lore backup/restore) before real team use. No public exposure, persistent deployment or real-data authorization inferred. Remote runner remains optional later.

## PR #33 — Operational validation review (2026-12-07)
Main 39cee8a (#32 merged); F080 closed. Sole open #33 at 989252858a53d7d9f56fbe9458f7a2edef94d14d (operational validation, five files, no product code). Changes requested F081/F082: isolate the real snapshot behind latest and fail closed when taking/publishing backups. Reported live Cloudflare Access, role separation/grants/revocation, target Ubuntu service containment and TLS, automatic r6/r7 processing, concurrent browsing and item 3a UI smoke support the scoped pilot; multi-page paging not exercised. Original Lore backup gate remains open pending corrected independent-copy drill and failure-safe publication; clarify recovery when live server is unavailable. No full suite or new milestone requested. Owner decision remains necessary for actual real-team data, hosting terms and community exposure. Off-host backup still needed for host-loss recovery.

## Future milestone — Self-service repository ownership (owner direction, 2026-12-07)

Owner wants signed-in users to see repositories they created automatically and a New repository action; explicitly defer this until after additional parsing/semantic diff improvements, not immediately after Item 4. Prioritize finishing current operational corrections, then useful asset coverage and truthful semantic diffs from actual Unreal samples. Exact next parser scope and later repository-management implementation require separate owner assignment; optional remote runner remains optional.

Future proposal: reuse verified issuer+subject identity and existing SQLite repository grants; private by default, automatic owner grant for a successfully provisioned repository, own/shared repository list, then scoped collaborator management if needed. For CLI-created repositories, use verified upstream creator/ownership metadata only if available, otherwise administrator import/assignment. Verify Lore SDK/server creation and native authorization support first. Keep a narrowly privileged provisioning path separate from read-only browser/runner credentials; Lore itself must enforce direct CLI permissions. Handle provisioning/grant consistency, creation restrictions and resource bounds before enabling self-service. No organizations, public hosting, deletion, generalized write access or new identity system implied. No implementation/deployment authorization now.

## PR #33 — Final re-review (2026-12-07)
F081/F082 resolved at source and reported focused-test level at dbc767e07cc84aea323013aa6d189da38b7779f5; recommend owner merge exact head. Item 4 repository-side operational milestone ready; corrected nightly snapshot script is not deployed and off-host backup remains outstanding. Before irreplaceable team data, adopt corrected script under owner authority and establish off-host recovery; no automatic deployment or real data authorization. Owner wants additional parser/semantic coverage next, self-service repository management later. Proposed next assignment after merge and explicit authorization: one focused evidence-driven Unreal parser improvement, inspect existing pilot reports and authorized samples for highest-value unsupported/partial/noisy Blueprint or related graph changes; select one coherent format/limitation, preserve truthful partial/unsupported semantics and GUID identity, regression on representative fixture and small before/after report comparison. Do not expand every asset class in one PR. No remote runner, repo creation or public exposure now.

## PR #34 — First review (2026-12-07)
Main 802988e (#33 merged); F081/F082 closed on merge, corrected live nightly-script adoption and off-host recovery remain separate. Sole open #34 fdbf0aa, one ahead/zero behind, mergeable. Evidence-driven Anim Blueprint parser scope passes. Changes requested F083/F084: retain semantic transition endpoint changes when derived title suppression and matched-node-only link comparison would hide them; preserve undecoded-property warnings for source nodes rather than filtering via broad compiler class suffixes. Focused regressions and typecheck under D028, no full-suite repeat. No deployment, pilot report replacement, real-data use, self-service or new assignment inferred.

## PR #34 — Second review (2026-12-07)
Main 802988e unchanged; sole open #34 head f6dd37a, two ahead/zero behind, REST mergeable/clean. F084 resolved, F083 partially resolved; residual bound transition-rule graph/title-source confusion blocks merge. Correct only title-source dispatch and representative synthetic fixture, focused tests/typecheck under D028. No new scope or deployment/report replacement authorization.

## PR #34 — Final re-review (2026-12-07)
Main 802988e unchanged; sole open #34 at abd639f687a2f374bc0037f33dd97057cdb9b8af, three ahead/zero behind, mergeable/clean. F083/F084 resolved; recommend owner merge exact reviewed head. No further tests/correction required under D028. After observed merge and separate owner assignment, select next evidence-driven parser improvement from authorized samples or owner-directed self-service design when desired; no automatic next assignment, pilot replacement, deployment, real-data use or exposure. Corrected nightly snapshot adoption and off-host recovery remain outstanding.

## PR #35 — Proposal review (2026-12-07)
Main 809c0ae (#34 merged); F083/F084 closed on observed merge. Sole open #35 at a404ad1, docs-only. Direction supported, proposal revisions F085–F089 requested before acceptance as implementation plan: truthful Unreal comparison domain/bulk coverage; engine-neutral summary integration; Godot conservative identities/resources/order; Unity serialized override/reference identity; processor-version upgrade policy. Recommend U first as one evidence-driven bounded slice, G then Y as separately authorized future milestones, not all v1 release blockers. Owner scope/sequence decisions ES-1–ES-7 pending; self-service sequence remains owner-directed after parser work, no automatic indefinite deferral. No implementation, deployment, report regeneration, real data or exposure authorized. Existing backup adoption/off-host recovery remain separate.

## PR #35 — Final proposal re-review (2026-12-07)
Main 809c0ae unchanged, sole open #35 99135995ef196a825dcf8aded4051de5b9254c00, two ahead/zero behind, mergeable clean. F085–F089 addressed at proposal level; recommend owner merge as proposal only, not final implementation spec. Track U first only upon separate explicit authorization; settle residual status precedence and evidence accounting within Track U design/acceptance before coding, plus upgrade safety. G/Y separate future milestones and integration gate; do not defer self-service indefinitely. No implementation, deployment, regeneration, actual pilot use or exposure authorized.

## Owner-approved roadmap and next assignment (2026-12-07)
PR #35 merged at f3677359b730ec75c6a6d37abecdb7445ee12e71, reviewed head 99135995ef196a825dcf8aded4051de5b9254c00; no open PRs at verification. Owner approved the seven-stage roadmap and requested next implementation prompt. This supersedes the old broader-Unreal v1 non-goal and the earlier U/G/Y-only sequencing. Approved order:
1. Track U generic Unreal properties and bounded opaque comparisons, version upgrade safeguards.
2. Self-service repository management (private creation, creator visibility/ownership, scoped sharing; detailed security/provisioning design separately reviewed).
3. Engine-neutral report integration.
4. Godot text scene/resource support.
5. Unity serialized text asset support.
6. Demand-driven dedicated advanced semantic handlers.
7. Production readiness/distribution, with operational safety gates completed before real-data reliance or external use regardless of stage. Backups/off-host recovery are not deferred until stage 7.
V1 target: usable Unreal-focused product with browsing/history, Blueprint/generic asset diffs, self-service and permissions, reliable recovery. G/Y, remote processing and visual graph rendering not v1 gates. Rough PR estimates are not commitments. Remote processing remains independent and demand-driven. Assign only Track U now via D029 fresh-session handoff. Remaining stages are roadmap approval, not immediate implementation/deployment authority; review each separately. Track U follows merged proposal §§1–2, 6–7 and final-review conditions, reconcile count error, settle conservative status precedence, representative scratch edit/resave evidence, version bump and guarded upgrade procedure. No live report replacement, deployment or irreversible real-data work.

## PR #36 — Track U first review (2026-12-07)
Main f367735 (#35 merged), sole open #36 867c21c, mergeable clean. Track U/ES-6 authorized scope passes; **changes requested F090–F092**: validate decoded byte boundaries, retain undecoded information through large-array hashing, expose parser event truncation accurately in existing API/UI. Narrow upgrade documentation corrections and honest evidence limitations; verified class list stays empty and exclusions off. Focused correction tests/typecheck per D028, no full-suite repeat. No deployment, report regeneration, self-service or subsequent track assignment before reviewed merge and explicit owner authorization.

## PR #36 — Final re-review (2026-12-07)
Main f367735 unchanged; sole open #36 f2a3245dd6570250e5ffdffb333ecfc9f9a001d0, mergeable clean. F090–F092 resolved at source/reported test level; recommend owner merge exact head, no further correction or routine full suite under D028. Accept bounded generic partial coverage as a useful slice subject to owner decision, not complete §2.7 editor evidence. Keep verified list empty and exclusions off. Next proposed task conditional on merge and explicit owner assignment: self-service repository creation/ownership/sharing feasibility and design PR, verify native Lore creator identity/permissions and provisioning, consistency and recovery before implementation. No broader write access, real-data mutation, deployment or regeneration authorized. Integration, Godot/Unity and remote processing remain separately assigned later.

## PR #37 — Self-service design first review (2026-12-08)
Main 82e5655 (#36 merged); #37 fa7c3de open, docs-only. Stage 2 scope passes; changes requested F093–F097 before design merge (zero-grant creation eligibility, fenced provisioning, transactional stable-id ownership, conditional recovery, quota/discovery accounting). Retain S1 ownership/sharing, S2 provisioning, S3 discovery, optional S4 only for trusted-team limitation; no CLI privacy claim until native enforcement. Owner decisions SS-1–SS-14 pending; no code or tests for docs correction, no implementation/merge/deployment authority. Integration/G/Y unchanged; existing operational gates remain.

## PR #37 — Final design re-review (2026-12-08)
Main 82e5655 unchanged; #37 69ffc32 mergeable, docs-only. F093–F097 addressed at proposal level; recommend owner merge exact reviewed head. Next S1 ownership/sharing only after merge and explicit assignment (role migration, stable-ID collaborator routes, transactional owner invariants, CSRF, admin commands, owned/shared UI, docs); no Lore writes, creators/provisioning/discovery or S4. S2/S3 separate stages and S4 optional for trusted-team scope only. D028 focused tests and one milestone full suite, D030 UI exception, D029 handoff. Existing operational gates and integration/G/Y sequencing unchanged.

## PR #38 — S1 review checkpoint (2026-12-08)
#37 proposal merged as d1980cc; #38 S1 open, changes requested F098/F099 (see reviews.md). Role migration, owner/read sharing and administrator assignment only; no Lore creation, discovery or deployment. SS-1–SS-14 acceptance reported by implementer, not independently confirmed by reviewer. Correct narrow UI access wording and concealed-server malformed request handling, focused checks under D028/D030. S2 remains separate after observed S1 merge and explicit owner assignment; preserve all #37 residual implementation conditions.

## PR #38 — Final S1 re-review (2026-12-08)
F098/F099 resolved; recommend owner merge exact 1e14927c49d200f529c7a2d87f5a76a17564ea2b, not yet merged. Next proposed assignment S2 only: explicitly enabled per-server creator eligibility, migration 6 reservation/intents and limits, separate provisioning token, ID-first single-flight bounded recovery, admin controls, create UI, docs and focused disposable-server validation; preserve #37 conditions. Confirm relevant SS acceptance and explicit assignment after merge. S3 discovery, S4 native auth, integration/G/Y, deployment and pilot mutations excluded. D028/D029/D030 unchanged.

## S1 merged — 2026-12-08
PR #38 merged as 10acc945 (tree identical to reviewed 1e14927); S1 complete on main, not evidence of deployment. F098/F099 closed. No open PRs. S2 next proposed assignment, only on explicit owner authorization with applicable SS decisions confirmed. Prior #37 constraints, D028/D029/D030 and operational gates unchanged.

## PR #39 — Observed S2 merge (2026-12-09)
PR #39 is closed/merged at head 648003d725d03121dc89402b7887f4570f405f5d as main c9de4acef3c6c46bcc34b15c1b1f058d0346941d (identical trees). Its correction discussion records F100–F102: deleted-ID/provenance and fail-closed authorization restore rules, identical-token refusal, historical creation/ownership notice. Reconcile the omitted S2 checkpoint; no independent prior test execution or owner operational approval inferred. F100–F102 closed on observed merge; S3 is the active separate implementation review.

## PR #40 — S3 first review (2026-12-09)
Main c9de4ac; sole open #40 at c97912984f5d8b849d99b8679b50155c41d6afce, mergeable. S3 scope/architecture pass; **changes requested F103–F106**: invalidate stale configured-ID coverage on authoritative name disappearance; defer irreversible backlog admission until coverage resolved; pause discovery on restore until enrollment reconciliation and require tombstones even when off; allow operator cleanup of removed-server enrollment keys. See reviews.md. Focused regressions and relevant typecheck under D028/D030, no repeated full suite. Owner decision on disclosed implementation choices remains separate. No merge, deployment, real-data use or next milestone assignment; engine-neutral integration remains subsequent separately authorized stage.

## PR #40 — Second S3 review (2026-12-09)
Main c9de4ac unchanged; sole open #40 head d137e8b81c92381ac130f5ef69bfa788e5306fb4, two ahead/zero behind, REST mergeable clean. F103/F104/F106 resolved at source/reported focused-test level; F105 substantially corrected but residual restore replay ordering blocks merge: replay the final effective enrollment decision per server key/id, not all historical enrolls after all unenrolls; deleted/uncertain identities must remain suppressed until verified, and audit configured targets separately because config wins. Narrow documentation correction and worked replay example only unless a product defect is identified; no full-suite repeat. No merge, deployment, real-data use or new assignment.

## PR #40 — Final S3 re-review (2026-12-09)
Main c9de4ac unchanged; sole open #40 head b0a08f15c06ac68da56229ed60b93d9ade49ce8a, three ahead/zero behind, REST mergeable clean. F103–F106 resolved; recommend owner merge exact reviewed head. Latest incremental commit changes only three documentation files and resolves F105 final-decision replay, suppression and configured-target reconciliation. No further correction or test cycle under D028/D030. After observed merge and separate explicit assignment, recommend engine-neutral report integration next per owner-approved roadmap (not Godot/Unity implementation yet); optional native S4 separately authorized if native user isolation required. No deployment, migration, report regeneration, real-data use or exposure authorized; retain operational gates.

## PR #41 — Engine-neutral report integration review (2026-12-09)
Observed #40 merged as 9e33a44c0480ca347128ac25d81e6e702f7cc5d3; tree fc2322da5385820ddde2ed7eef6fa1b79b961449 identical to reviewed b0a08f15. F103–F106 closed on observed merge; no deployment or migration 7 execution inferred. Sole open #41, head da9b4c3835b91a1979a778f1245c9f4eaf856ebc, one ahead/zero behind main, mergeable. Item 2 in review: architecture and scope pass; **changes requested F107** (reject byte-identical results with nonempty changes for the two new ids). Narrow validator and focused tests/documentation only, no repeated full suite under D028/D030. No processor bump, parser registration, support claim, regeneration, merge or next assignment authorized. Keep subsequent roadmap sequence owner-controlled.

## PR #41 — Final engine-neutral re-review (2026-12-09)
Main 9e33a44 unchanged; sole open #41 head a3aa522bcce82e73f347e4e1068f185bdfb362b9, two ahead/zero behind, mergeable. F107 resolved at source and reported focused regression level; recommend owner merge exact reviewed head. Item 2 review gate satisfied, pending observed merge. No additional correction or test cycle under D028/D030. After merge and explicit owner assignment, recommend a bounded deeper Unreal diff/presentation slice per active roadmap item 3, with graph snapshots/visualization scoped separately; Godot/Unity and packaging sequencing remain owner-controlled. No parser registration, engine support claim, regeneration, deployment, real-data use or next-stage authorization inferred.

## PR #41 merge / next proposed assignment (2026-12-09)
Observed PR #41 merged as 758b3cf238457715f48d58c2dfba699fcf30bd0e; tree c5d2d11df835f8c6a1a6cfaa951959a1e687bd2a identical to reviewed a3aa522. No open PRs. F107 closed. Item 2 complete on main. Owner requested next prompt. Reviewer recommends item 3 first as bounded Blueprint graph visualization design/feasibility PR: audit existing graph/node/pin/link/nested snapshots, verify saved layout fields on authorized scratch assets, define conservative identity and movement-vs-logic contract, bounded report/API and read-only viewer alternatives, staged extraction/integration then UI acceptance. No production changes or dependency selection finalized by this assignment; subsequent implementation requires review and owner authorization. G/Y, packaging and operational gates retained.

## Item 3 — Reuse-first research clarification (2026-12-09)
Owner explicitly requests research of existing MCPs and tools instead of starting from zero. Next design/feasibility assignment prioritizes existing Unreal web renderers (ueblueprint, BlueprintUE Self-Hosted, Klee/Klee Redux), React Flow as comparison/fallback, and graph extraction/MCP/offline tools. Read existing docs/mcp-research.md before extending it. Inspect pinned source and license/dependency/asset provenance, test small snapshot adapters and diff highlighting in scratch, compare against editor export oracles where useful. No renderer choice or production dependency approved; no runtime editor/MCP requirement. Recommend integration/adaptation over custom renderer when evidence supports it. Subsequent implementation remains separately authorized.

## PR #42 design review gate (2026-12-09)
Head `0193147`, main `758b3cf`. Research scope passes; request narrow design revision F108–F112 (result transport/publication, highlight identity, additional exposure, layout-only eligibility, deterministic focused-view bounds). No implementation or additional research required for correction. Owner decisions D1–D6 and corrected design require approval; Stage 2 separately assigned after reviewed merge. No report regeneration, pilot change or deployment authorized.

## PR #42 — Second design review gate (2026-12-09)
Correction efdae3f verified by exact SHA and branch comparison (two ahead); PR metadata still reports old head, recheck before merge. F109/F110/F112 design resolved; F108 single-envelope and F111 layout policy resolved, residual near-capacity/forbidden-content/sanitizer and incomplete/duplicate graph eligibility clarifications only. Request narrow docs correction, not new research or code. D1–D10 recommended subject to owner approval and F108/F111; Stage 2 only after reviewed merge and explicit assignment.

## PR #42 — Final design review gate (2026-12-09)
Verified sole open #42 head 1b7278945951e5e8f4d57b210eed25414f672ad3, main 758b3cf, three ahead/zero behind and mergeable. F108–F112 resolved at design level; recommend owner merge and D1–D10 approval (D7(a)). Stage 2 snapshot fields, bounded optional envelope views, existing producer/publisher, graph-specific read routes and identity/coverage tests is next only after observed merge and separate owner authorization; no viewer vendoring until Stage 3, no regeneration/deployment. Follow D028/D029/D030 and reviews.md implementation checkpoints.

## PR #44 observed merge / PR #45 research gate (2026-12-11 local)
#44 Stage 3 merged on main 7c72096; no deployment inferred. #45 Track G at 0704be0: F121–F125 resolved; external implementation audit requests narrow F126–F128 corrections (reviews.md). Keep standalone TypeScript, no replacement or new runtime. Track Y and all future engine parser milestones require a documented reuse-first evaluation before implementation: inspect existing source, tests, issues, licenses/dependencies, format coverage, identity, safety, precision and integration cost; justify build versus adapt, pin candidates and verify fixture provenance. This is a gate, not authorization to start Unity. D028/D030 unchanged.

## PR #45 — Final research re-review (2026-12-11 local)
Main 7c72096 unchanged; #45 fd339e4 three ahead/zero behind, mergeable, sole open PR. F121–F128 resolved; recommend owner merge exact reviewed head. Track G review gate satisfied pending observed merge; no further correction or test cycle. Track Y remains separately authorized, with reuse-first source/test/license/issue evaluation before parser implementation. No deployment, report regeneration or new assignment.
