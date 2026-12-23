# LoreHub technical debt

This register tracks unresolved risks and the evidence needed to retire them. A release requirement does not automatically block an unrelated parser PR. See [reviews](reviews.md) for observed results and [the archive](archive/2026-12-19-58ce2f6/technical-debt.md) for prior findings.

## Next parser change

**T010 · Output bounds and compatibility.** New handlers must bound memory, serialized bytes and row counts as well as input sizes. Exercise the changed path through the report and UI. Prove that a newly supported file recorded as `no_handler` in an older report is correctly flagged for regeneration. Large combined results can still hit the 16 MiB report ceiling. Preserve explicit truncation and monitor a representative large revision before adding complexity.

## Review confidence

**Pre-v1.** Follow the [review sequence](roadmap.md#review-sequence) for the baseline walkthrough, repeated examples and owner check. Keep a fresh-clone demonstration independent of private assets. The broad automated work below follows the first usable release.

- **T016 · Component coverage.** The older suite expects pre-Primer markup and lacks browser APIs such as `matchMedia`. Restore browser stubs and repair behavior tests against the existing fake API. Prioritize report loading, incomplete results, grouping, pinned navigation, repository mismatch refusal and graph navigation. Include build status and authorized downloads once implemented. Keep slow tests separate and measure the fast subset. [Test setup](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/web-app.md#tests)
- **T006 · Reproducible examples.** Unreal tests requiring local `samples/` can skip on a fresh clone. Add a redistributable, synthetic editor-saved Blueprint pair with a documented edit and expected summary. Keep synthetic graph tests distinct from package decoding.
- **T007, T012 · Correct wording.** Retain the separation of job status, generic confidence and missing coverage. Verify any residual duplicate-ID wording before scheduling work. An empty partial report must never claim no change.
- **F059 · Runner timing.** If the reported heartbeat risk recurs, capture the exact failure and distinguish product failure from scheduling. Apply the same approach to port and SDK cleanup flakes. Follow [D028](decisions.md#d028--testing-and-review).

## Semantic gaps

Use the [replay breakdown](reviews.md#replay-evidence) to choose work. Count affected files and actionable changes separately from successful jobs.

| Gap | Smallest useful result |
| --- | --- |
| Unreal opaque bytes and undecoded properties | Split the limitations by asset class and changed region. Demonstrate one meaningful decoded edit against a resave. Keep byte-change evidence wherever meaning is still unknown. |
| Unreal class verification | The [existing pairs](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/format-support.md#evidence-ue-58-lorehubtest-editor-through-the-unreal-mcp) include reverted edits. Collect clean same-editor resaves and named edits before proposing verification. Keep derived-property noise visible until justified per class. |
| Unity references and override noise | Historical GUID labels with explicit unresolved cases first. Later test a prefab swap and one genuine override edit without matching unrelated objects. Retain flat fallback under record limits. |
| Godot removals and inherited scenes | Present known removal kinds without inventing IDs. Keep uncertain references and effective inherited values separate from directly observed file changes. |
| T008 · Added and removed assets | Show a bounded single-side summary where supported. Keep the current skipped-comparison semantics clear. |
| T013 · Blackboard key order | Revisit with a real user case and a reliable reorder fixture. Avoid speculative replacement inference. |
| T014 · Comparison base | Keep first-parent and root labels explicit. Require a chosen baseline before supporting net change since a passing build. |

## Before distribution

**Cross-version Compose upgrades are the main release gap.** The [current helper](https://github.com/VThatRandomGuyV/LoreHub/blob/da892c5482430bed59f4bfa8e50895369e7097bb/docs/operations-compose.md#processor-version-change) refuses a processor mismatch. The [proposed procedure](https://github.com/VThatRandomGuyV/LoreHub/blob/da892c5482430bed59f4bfa8e50895369e7097bb/docs/design/docker-compose-distribution.md#133-upgrades) has yet to be implemented. Keep the refusal until a guarded replacement is implemented. A version bump on a development branch does not require touching an installed system.

For a dedicated operational PR, rehearse on disposable data with a known prior installation.

1. Record identities and old and new versions, enter maintenance, pause discovery and account for outstanding jobs. Drain or explicitly cancel under operator control.
2. Take a verified offline backup. Switch matching API and runner images under the existing guard. Verify health, claims and absence of unfinished work from a different processor.
3. Preserve grants, repository IDs, history, reports and checkpoints. Resume discovery, check one new push and verify an unaffected old report plus one that requires regeneration. Regenerate only selected revisions with separate authority.
4. Exercise interruption and rollback to a consistent prior installation. Document recovery and any data-loss boundary before a real cutover.

**T003–T005 · Target readiness.** Prior Ubuntu and synthetic Compose exercises provide evidence for tested configurations only. Before relying on a real installation, verify least-privilege Lore access and denials, TLS, the intended ingress and grants, resource and download limits, service isolation and a tested off-host restore. Preserve operational controls for test-only fault hooks. Check enrollment records after restore and suppress uncertain identities. Prior synthetic migration and reboot evidence does not certify a specific host.

## Monitor during use

- **PR 71 replay defects (author-reported, pre-existing).** Git import stops at a case-only filename rename (one public history stopped after 66 of 267 commits); Linux report publication rejects ordinary changed paths containing `/tmp` case-insensitively (six reports with Unity TextMesh Pro paths refused). Reproduce narrowly when assigned, preferably before distribution if normal game imports are affected. Preserve precise name identity and the private-path leakage guard; do not disable it to accept reports. Record affected history and clear failure diagnostics. See [#71](reviews.md#pr-71--lore-016-upgrade). No fix or regeneration authorized.

- **T001, T009, T015.** Measure aggregate page memory, long commits, stale mirrors and browsing responsiveness during a real job. Keep per-file limits. Add lazy rendering or cache eviction only for demonstrated pressure.
- **T002.** Browser deadlines do not cancel every native operation. Preserve bounded admission, safe draining and diagnostics. Prioritize recovery if fresh clones or native calls repeatedly stall real use.
- **T017.** Recheck immutable repository identity across shared links and reloads. Guard against repository recreation under the same name. Reject ambiguous links rather than choosing a similarly named file.
- **T011.** Keep test seeding separate from production credentials. Reassess the shared session surface when that code changes.
- **Graph rendering.** Preserve caps, omitted-view counts, honest focus failures and original events. Avoid expanding the vendored renderer or broadening the performance matrix until representative graphs justify it.

## Open questions for game builds

[Track B](roadmap.md#track-b-for-game-builds-and-playtesting) follows the differ and completes the v1 feature set. Resolve each issue in its own stage.

- **B0.** Prove a clean pinned checkout can produce a standalone package runnable without the source tree or editor. Measure time, peak memory, workspace size and package size. The earlier probe used data packs only.
- **B1.** Decide the smallest durable build record and trigger. Demonstrate that opt-in survives ordinary restart, duplicate discovery cannot duplicate a build and a stale attempt cannot replace a newer success. Verify isolation from checkout and publishing credentials. Tier 1 tokens can reach multiple repositories.
- **B2.** Demonstrate storage limits, access revocation for enabled downloads and preservation of the last passing artifact. Keep local delivery available when the operator disables downloads. Document operator prerequisites and costs without requiring a centrally hosted service.
