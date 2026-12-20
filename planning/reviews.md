# LoreHub review log

Use this page for the latest review evidence and unresolved findings. The [full pre-consolidation log](archive/2026-12-19-58ce2f6/reviews.md) is historical. See the [roadmap](roadmap.md) for priority, [decisions](decisions.md) for current policy and [debt register](technical-debt.md) for remaining risks.

## Current baseline

December 20, 2026 · main at [c3a2256](https://github.com/VThatRandomGuyV/LoreHub/commit/c3a22561154e7c770e2c75a53e5f7f3a245e9e69) · processor 10 · [#65](https://github.com/VThatRandomGuyV/LoreHub/pull/65) merged.

### PR 66 — Readable change groups

**December 20, 2026 · Recommend merge** on [#66](https://github.com/VThatRandomGuyV/LoreHub/pull/66) at [b1fb841](https://github.com/VThatRandomGuyV/LoreHub/commit/b1fb84167be9c93327cd972a9c8756aad79e5896) against c3a2256. Open, awaiting owner approval.

- **F1 and F2 resolved.** The full plan supplies IDs for ambiguous parents and expanded members even across preview boundaries. Competing whole-object rows count before nesting eligibility, including cut and editor-only records.
- **Independent verification.** Reviewed the five-file correction. Both new tests failed against e94edaf and all 44 focused tests passed at b1fb841. The original two probes also confirmed distinct parent IDs and no nesting under the ambiguous parent. No independent browser, build or private replay run.

**Earlier review · Request changes** on [#66](https://github.com/VThatRandomGuyV/LoreHub/pull/66) at [e94edaf](https://github.com/VThatRandomGuyV/LoreHub/commit/e94edaf75145ac9c9622fedfb5a24723ba5a6a38) against c3a2256. Resolved above.

- **F1 · Same-named objects lose their IDs.** Two added Unity GameObjects named Box (10 and 20), each with a Transform (11 and 21), produce all four disambiguating contexts in the plain view. Grouping emits two identical parent lines with no contexts. In unified.ts:202 a nest after a category skips context, so ambiguousPaths never sees it. ChangeView.tsx also renders expanded children as text alone. Preserve distinguishing IDs for collisions across the full plan, including previews and expanded members.
- **F2 · A cut duplicate can make a shared chain appear unique.** In changeview.ts:359 the eligibility filter precedes the uniqueness check. With an addition and a rowCut removal on the same Unity ID plus an added child, the child nests under the addition. Count competing whole-object rows before filtering nesting candidates. Keep ambiguous parents and children separate.
- **Verification.** Reviewed five files. All 42 changeview and unified tests passed locally with Node 24.24.0. Reproduced both findings with focused inputs. Browser, build and private replay evidence came from the implementer.

### PR 65 — Revision page cleanup

**December 20, 2026 · Recommend merge** at [8a76811](https://github.com/VThatRandomGuyV/LoreHub/commit/8a768118a86d56a08b1a00fe1ea8f753a236695c) against 1ece9a8. Merged as c3a2256.

- **Walkthrough findings.** The owner still finds individual change rows hard to follow. The implementer reports 2,180 undecoded native changes and 1,962 object additions or removals among 5,932 rows in 98 Unreal level comparisons. Unity script GUIDs obscure 1,049 of 4,009 rows. These are aggregate observations from the three private histories. No independent replay or deployment verification. The proposed grouping and handler changes await owner direction.

- **F1 and F2 resolved.** Explicit Godot attribute maps exclude inherited names. Blueprint context headings now retain the node ID when labels collide, including in previews. Repeated headings get distinct React keys.
- **Independent verification.** Both new regression tests failed against 9564353 and passed at 8a76811. All 38 changeview and unified tests passed locally on Node 24.24.0. Reviewed the complete four-file correction. No independent web build or browser run.
- **[Author verification](https://github.com/VThatRandomGuyV/LoreHub/pull/65#issuecomment-7883035876).** 185 tests passed on Node 22.23.5, typecheck and build passed, no duplicate item keys across 616 engine-compared files, and no JS errors in the browser walkthrough. Component suite deferred under T016.

**First review · Changes requested** on [#65](https://github.com/VThatRandomGuyV/LoreHub/pull/65) at [9564353](https://github.com/VThatRandomGuyV/LoreHub/commit/956435391c287daf8e5e384ca0a8427b59872365) against 1ece9a8. Web only. The author reports owner feedback from the three real game jam histories.

- **F1 · Blocking.** [Godot attribute lookup](https://github.com/VThatRandomGuyV/LoreHub/blob/956435391c287daf8e5e384ca0a8427b59872365/apps/web/src/lib/changeview.ts#L540) accepts inherited properties. A changed node field named `constructor` gives `visibleName` a function and throws. Restrict the lookup to own header attributes and verify ordinary properties still render.
- **F2 · Fix in this pass.** [Event context](https://github.com/VThatRandomGuyV/LoreHub/blob/956435391c287daf8e5e384ca0a8427b59872365/apps/web/src/lib/unified.ts#L198) drops the ID needed to distinguish two Delay nodes in one graph. Carry the matching section ID into ambiguous headings. Give each context occurrence a unique React key while retaining stable identity for comparison. Verify n1, n2, n1 and the preview boundary.
- **Independent evidence.** Reproduced both in the presentation functions. 36/36 changeview and unified tests passed on Node 24.24.0, outside the supported Node 22 line. The report test could not load React Query in the isolated checkout. No independent build or browser run.
- **Author evidence.** 183 pure tests, typecheck, web build and browser checks across 21 revisions reported passing. Component suite blocked by T016. The author reports 60 failures with a temporary matchMedia stub, all also failing on main. No merge or deployment.

### PR 64 — Revision search and filters

**December 20, 2026 · Recommend merge** at [9f00539](https://github.com/VThatRandomGuyV/LoreHub/commit/9f005390c17fc47720dd98f9b5df0c696f112d9f) against 557776d. Squash merged as 1ece9a8. Web only.

- **Resolved.** F1 waits for deferred filtering and a visible destination before scrolling and focusing once. F3 gives source and generated folders distinct IDs. R63-1 now names formatting-only changes in loaded text diffs.
- **F2 · Minor follow-up.** Coverage counts now follow filters. The group total still counts top-level boxes while coverage includes nested sidecars. Independently reproduced one box with two coverage gaps. Count the same listed paths for the group total, tree and coverage in the next relevant UI change.
- **Evidence.** Independent re-review passed 26/26 focused tests. The [author](https://github.com/VThatRandomGuyV/LoreHub/pull/64#issuecomment-7882145863) reported 180/180 pure web tests, typecheck, web build and 24/24 browser checks including focus and scroll comparisons against the previous head. The reviewer did not rerun the browser checks or build.
- **Follow-up.** The owner walkthrough informed #65.

### PR 63 — File types and compact headers

**December 20, 2026 · Recommend merge** of [#63](https://github.com/VThatRandomGuyV/LoreHub/pull/63) at [798bfea](https://github.com/VThatRandomGuyV/LoreHub/commit/798bfea5bcfa7c31da95f7ff4387c7016d6bcb2e). Reviewed against 7f198df. Merged as 557776d. No blocking findings.

- The tree and headers share a classifier, preserve sidecars and distinguish file type from change status. Named counts use typed records with fallback totals. No parser, API or storage change.
- **R63-1 · Resolved in #64.** A line-ending-only or UTF-8 BOM-only edit produces a real diff with zero lines added and removed. The collapsed header shows +0 −0 without saying what changed. Prefer a short line-ending or BOM label using the existing diff fields. The expanded diff retains the evidence.
- **Independent review.** Inspected the code and supplied desktop and 390 px screenshots, including missing and incomplete reports and relocated files. Ran the seven new tests on Node 24.24.0, all passed. Reproduced both zero-line cases with diffText and traced the header rendering. No independent browser run.
- **Author evidence.** Reported 170 passing pure web tests, successful typecheck and web build, Chrome walkthrough and keyboard checks. Unreal class refinement was unit-tested only. No component suite or real screen reader check. No deployment reported.

### PR 62 — Unified semantic diff and Readable/Raw views

**December 20, 2026 · Re-review · Recommend merge** on [#62](https://github.com/VThatRandomGuyV/LoreHub/pull/62) at [f5ce914](https://github.com/VThatRandomGuyV/LoreHub/commit/f5ce9147faf0f958c2b1339280783d6d8fda5762). Merged as 7f198df. Both [first review findings](https://github.com/VThatRandomGuyV/LoreHub/blob/32587306ca82cae73842008af107bc4647e8a22e/planning/reviews.md#pr-62--unified-semantic-diff-and-readableraw-views) are resolved.

- The original Unity reproduction now gives separate summary headings for Cube IDs 2 and 3. Multiple edits on one object share a heading. A partial preview retains IDs for ambiguous names.
- Raw lists only the operation and kind for the added Boss node. A missing side on a one-sided field reads “not provided”. The original sentence is preserved.
- Independent Linux verification on Node 24.24.0 passed all 50 unified, change view and summary tests. Rechecked both original cases directly and reviewed the correction diff. Browser and private replay checks were not independently repeated. The component suite remains deferred under T016.
- Owner walkthrough on 7f198df found the unified view improved. The modification letter gives little information about file type, making it hard to find scenes, scripts, settings and animations in mixed revisions.

### PR 61 — Revision summary and generated files

**Re-review · Recommend merge** at [3c177eb](https://github.com/VThatRandomGuyV/LoreHub/commit/3c177eb76800f9de0b0a9ecca8fccb67602894de). All three [first review findings](https://github.com/VThatRandomGuyV/LoreHub/blob/ec1e0ba8bfb5e058fddf0bd127fd24d7e11cbad2/planning/reviews.md#pr-61--revision-summary-and-generated-files) are resolved. [Author response](https://github.com/VThatRandomGuyV/LoreHub/pull/61#issuecomment-7878914181).

- Moves from source into generated folders remain visible as source changes. Copies follow their destination. Conflicting weak engine hints no longer override the Godot project in the reproduction. Filtered sidecar navigation now uses the same visibility rule as the file list.
- Independent verification on Linux with Node 24 passed all 16 summary tests, including five new regressions. Reviewed the correction diff and UI wiring. The author reports 153 web Node tests, typecheck, build, a keyboard check with the fifth demo revision and unchanged aggregate classification counts. Browser and private data checks were not independently repeated.
- The baseline walkthrough showed path ordering burying gameplay edits. The author reports improved visibility on the repeat walkthrough. Reading times remain estimates. The owner checked the demo rig and a Unity jam replay. Semantic content was close to the goal. Unlabelled columns, wrapping, raw vocabulary and repetition made the page difficult to read. The demo history URL failed and its Code tab returned a server error. Real browsing worked. Godot connection churn and narrow table overflow remain known limitations.

### PR 60 — Unity animation clips and controllers

**Re-review · Recommend merge** at [76007ce](https://github.com/VThatRandomGuyV/LoreHub/commit/76007ce7aed94497c9d1b2d5f3c28aaccfed2ebe) for [G1.5 PR 4c](roadmap.md#pr-4c). All five original cases are resolved. [Author response](https://github.com/VThatRandomGuyV/LoreHub/pull/60#issuecomment-7876464673) · [First review](https://github.com/VThatRandomGuyV/LoreHub/blob/97b6aee4ea2b2b06247ca7151dc7ab65fb99f069/planning/reviews.md#pr-60--unity-animation-clips-and-controllers). GitHub confirms the reviewed PR merged into main. No live deployment or regeneration is implied.

- **R60-1.** A report built with the actual v9 handler for the mixed asset now fails the [compatibility check](https://github.com/VThatRandomGuyV/LoreHub/blob/76007ce7aed94497c9d1b2d5f3c28aaccfed2ebe/packages/report-store/src/key.ts#L97-L125). The one-document MonoBehaviour control still passes. Keep the conservative rule and embedded clip support. The author reports that 17 of 60 older replay reports remain usable, down from 57. The other 43 stay on disk and need regeneration to appear as current. No automatic regeneration.
- **R60-2 and R60-3.** The Jump insertion now gives three explicit slot rows. The simple Speed edit still shows its threshold. Missing key lists produce a typed partial result with one whole-curve change. Extra vector fields remain visible.
- **R60-4 and R60-5.** Event strings of 200, 201 and 240 characters each retained all three records through attachment and API projection. Counts now precede the key edits. The 1,200-addition case accounts for 1,000 displayed rows and 201 omitted including the extra count row in the total.
- **Independent checks.** Linux, Node 24.24.0. All 26 focused tests passed. Fixture comparisons agreed on 20 exact changed rows, skipped 52 and detected all 20 deliberate swaps. Reused the author's Node 22 checks. No independent browser, editor, live replay or full-suite run.
- **Residual limits.** Confirmed that malformed single-document `.asset` files with class number 74 but a MonoBehaviour type line can still reuse v9 `ok` where v10 reports `partial`. Old metadata omits class numbers. This synthetic mismatch is outside ordinary editor output and does not warrant invalidating every single-object asset for v1. The [replay script](https://github.com/VThatRandomGuyV/LoreHub/blob/76007ce7aed94497c9d1b2d5f3c28aaccfed2ebe/scripts/g15/unity-animation-check.ts#L94-L99) should await the handler's sync-or-async result when next touched. It runs synchronously today and the standalone script falls outside the root TypeScript include list.
- **Owner choices.** Recommend accepting the Unity 6000.3.19f1 editor fixtures for this slice with the 2022.3 fixture gap disclosed. Keep original row wording and both editor and runtime curves. Follow the [review sequence](roadmap.md#review-sequence) for the walkthrough and owner check.

#### First review at 0c330a1

The original findings below describe the superseded head.

- **R60-1 · P1 · [Report compatibility](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/packages/report-store/src/key.ts#L93-L100).** In a synthetic `.asset` with a MonoBehaviour first and the fixture clip second, the v9 report passed validation and `servableAsCurrent`. Both displayed sides of each whole-list row looked identical after truncation. V10 showed the actual alpha change from 0.5 to 0.25 at time 0.5. The [file class](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/packages/unity-diff/src/model.ts#L418-L434) describes only the extension or first object. Check both sides and refuse older results when the stored evidence cannot exclude affected subassets. Demonstrate the mixed case and an unaffected control. Keep the old report on disk.
- **R60-2 · P2 · [Controller lists](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/packages/unity-diff/src/diff.ts#L915-L934).** Prepending Jump to the fixture's Speed and Crouch conditions yielded seven rows, including a Speed threshold change from 0 to 0.2 and an added Crouch. Neither happened to those conditions. Preserve the original list when correspondence is uncertain, or show explicit old and new slots without attributing both values to the new name. Apply the same rule to layers and blend children. Check a front insertion and keep a simple threshold edit readable.
- **R60-3 · P2 · [Curve validation](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/packages/unity-diff/src/diff.ts#L369-L375) and [comparison](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/packages/unity-diff/src/diff.ts#L897-L907).** Removing `m_Curve` on both sides of a position curve and changing only `m_PreInfinity` gave `ok` and a second, invented `(not stored) → (not stored)` change. Also, path-only vector matching skips `classID`, `attribute` and `script` even when present. A synthetic extra `classID` edit gave zero rows and `ok`. Validate the expected curve shape, preserve unmodelled fields, use a typed partial fallback for malformed data and never emit an absent-to-absent row.
- **R60-4 · P2 · [Event records](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/packages/unity-diff/src/diff.ts#L852-L859).** On a clip with two key edits and a changed Footstep `data` string, 200 ASCII characters kept all three records. At 201 or 240 characters the store dropped all three. The existing [scalar renderer](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/packages/unity-diff/src/records.ts#L86-L92) can return 200 characters plus an ellipsis. [Attachment](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/apps/cli/src/report/records-section.ts#L49-L57) rejects the entire file's records. The API still projects the text. Fit the ellipsis inside the 200-unit record limit and mark the value cut. Check the boundary through attachment.
- **R60-5 · P2 · [Key counts](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/packages/unity-diff/src/diff.ts#L901-L906).** Counts appear for added and removed curves only. In clip steps 02 → 03 the Body position curve grows from 3 to 4 keys and editor Y shrinks from 3 to 2. Include the counts for changed lengths on matched curves as well. Preserve individual edits and exact omission accounting.

**Evidence.** On Linux with Node 24.24.0, 13 animation and oracle checks, four focused existing Unity checks and five Unreal oracle checks passed. Independent checks compared base and head output on fixture variants and traced the results through sanitization, record attachment, validation and API projection. No editor, live replay, browser or full-suite rerun. The author reports successful typecheck and web build, 1,592 passes, 46 skips and one crash-harness failure that passed in isolation. The version fixture fix and #59 oracle correction are present.

**Scope.** Keep document fileIDs, exact curve bindings and key times, parameters by name, and both runtime and editor rows visible. The committed editor fixtures establish Unity 6000.3.19f1 only. The [design](https://github.com/VThatRandomGuyV/LoreHub/blob/da892c5482430bed59f4bfa8e50895369e7097bb/docs/design/replay-findings-bulk-plan.md#11-owner-decisions-on-this-design) names 2022.3. Accepting a different fixture version remains an owner decision. No merge or operational change.

### PR 59 — Unreal Config

GitHub shows [#59](https://github.com/VThatRandomGuyV/LoreHub/pull/59) merged on December 19. Its final head [2fe7afd](https://github.com/VThatRandomGuyV/LoreHub/commit/2fe7afdcf8ba963f939bc07c841d09ec2190dedc) and merge commit have the same Git tree `ecbdf6348bd34604ecd656bd24b0a1655377deb8`. G1.5 PR 4b is on main. No open #59 work is required for the 4c handoff.

The [author's correction report](https://github.com/VThatRandomGuyV/LoreHub/pull/59#issuecomment-7872847990) covers bounded row output, continued comments, significant whitespace and the empty-key replay checker. It reports 1,577 passes, 46 skipped and zero failures in the Node suite, plus successful typecheck and web build. Component tests were outside this run. This entry reconciles the merge. It does not claim independent execution, a live upgrade or production regeneration.

The reader describes file commands. Its rules were checked against Unreal 5.8.4 source. The replay used a 5.6 project, so keep version-specific assumptions explicit. [Format notes](https://github.com/VThatRandomGuyV/LoreHub/blob/da892c5482430bed59f4bfa8e50895369e7097bb/docs/unreal-config-diff.md)

## Replay evidence

Use these as author-reported snapshots from one project per engine. Numbers describe file comparisons across history, not unique assets or engine-wide accuracy. The latest common table is the [processor 7 change-view replay](https://github.com/VThatRandomGuyV/LoreHub/pull/57). Later per-format checks follow below.

| Project | Revisions | Comparisons | Complete | Generic only | Incomplete | Rows accounted for |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Unity 2022.3 | 60 | 120 | 113 | 0 | 7 | 4,549 |
| Godot 4.4 | 68 | 165 | 165 | 0 | 0 | 4,397 |
| Unreal 5.6 | 53 | 297 | 117 | 26 | 154 | 9,139 |

- **Unity denominator.** The [initial G1.4 table](https://github.com/VThatRandomGuyV/LoreHub/blob/da892c5482430bed59f4bfa8e50895369e7097bb/docs/design/replay-findings-bulk-plan.md#41-report-outcomes) lists 79 modified files and 41 failures. [#55](https://github.com/VThatRandomGuyV/LoreHub/pull/55) reports 120 engine-file outcomes under processor 5, comprising 79 successful and 41 failed results. Processor 6 recovered those 41 as 34 complete and 7 partial. Use 120 for the #55 to #57 comparison. Keep the earlier denominator separate until the counting difference is reproduced.
- **Unreal priorities.** #57 counted 134 opaque-data and 41 undecoded-property limitations. Counts can overlap. Verifying classes alone will not resolve these cases.
- **Presentation.** In #57, 1,474 Godot removals landed under Other changes, including 1,282 removed connections. Two Unity files exceeded the record budget. All 18,085 rows were accounted for in the reported replay. This leaves readability for a person to assess. Later targeted corrections did not repeat the full replay.
- **Processor 8.** [#58](https://github.com/VThatRandomGuyV/LoreHub/pull/58) added `project.godot`. Reported 23 comparisons and 62 changed settings matched. The replay lacked the reorder cases covered by synthetic examples. [Final review](archive/2026-12-19-58ce2f6/reviews.md#pr-58--final-g15-pr-4a-re-review-2026-12-15-local)
- **Processor 9.** #59 reports 53 successful Unreal jobs, 297 unchanged asset comparison outcomes and summaries, and five newly compared config files. Four were complete. One committed `Saved/Config` file hit the 1,000-row cap with 546 omitted. Preserve this example for checking noise and omissions.
- **Processor 10 at 0c330a1.** [#60](https://github.com/VThatRandomGuyV/LoreHub/pull/60) reports 60 Unity revisions, six previously unhandled comparisons (three clips and three controllers), all six complete, 86 rows, and unchanged outcomes and summaries on 120 other comparisons. The [oracle](https://github.com/VThatRandomGuyV/LoreHub/blob/0c330a1a9e926be1bced952b0a97ffeb9278bf32/scripts/g15/unity-animation-oracle.ts#L115-L160) matched 44 of 44 changed documents, curves or events by identity. In an independent fixture check, substituting wrong before and after values still scored 2/2. This measured coverage only.
- **Processor 10 at 76007ce.** The author recomputed the same six file pairs from the 60-revision replay. All six were complete, with 87 rows including one new count row. Coverage was 44/44 units. The separate direct check agreed on 31 exact changed rows and skipped 56. The earlier 86-row stored reports were left in place.

For the next affected format record processor, project or fixture version, revision and file denominators, formerly unsupported cases, errors, partial reasons, omitted rows and a value spot check. Keep private content and paths out. Reuse prior evidence for untouched paths.

## Game CI/CD feasibility

In a local synthetic Godot 4.8 experiment, two scenes both exported as data packs. LoreHub's core and Godot handler returned `ok` and correctly described the changed spawn position. Headless loading of the packs passed the original gameplay assertion and failed the modified one. Only the passing pack reached the local QA folder. This tested the diff and a local promotion rule. Live Lore checkout, standalone executables, web delivery, Unreal and Unity builds remain unverified. See [B0](roadmap.md#first-experiment-b0).

The [current v1 plan](roadmap.md#track-b-for-game-builds-and-playtesting) expands the original experiment into an opt-in automated build and private delivery flow. The earlier probe establishes feasibility for only the behavior described above.
