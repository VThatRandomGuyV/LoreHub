# LoreHub review log

Use this page for the latest review evidence and unresolved findings. The [full pre-consolidation log](archive/2026-12-19-58ce2f6/reviews.md) is historical. See the [roadmap](roadmap.md) for priority, [decisions](decisions.md) for current policy and [debt register](technical-debt.md) for remaining risks.

## Current baseline

December 19, 2026 · [main at da892c5](https://github.com/VThatRandomGuyV/LoreHub/commit/da892c5482430bed59f4bfa8e50895369e7097bb) · processor 9 · no open PR at the last check. Refresh both branches and PR state before acting.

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

For the next affected format record processor, project or fixture version, revision and file denominators, formerly unsupported cases, errors, partial reasons, omitted rows and a value spot check. Keep private content and paths out. Reuse prior evidence for untouched paths.

## Game CI/CD feasibility

In a local synthetic Godot 4.8 experiment, two scenes both exported as data packs. LoreHub's core and Godot handler returned `ok` and correctly described the changed spawn position. Headless loading of the packs passed the original gameplay assertion and failed the modified one. Only the passing pack reached the local QA folder. This tested the diff and a local promotion rule. Live Lore checkout, standalone executables, web delivery, Unreal and Unity builds remain unverified. See [B0](roadmap.md#first-experiment-b0).

The [current v1 plan](roadmap.md#track-b-for-game-builds-and-playtesting) expands the original experiment into an opt-in automated build and private delivery flow. The earlier probe establishes feasibility for only the behavior described above.
