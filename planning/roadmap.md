# LoreHub roadmap

**LoreHub is a self-hosted development platform for Lore.** It turns game asset edits into structured changes that developers can review in a browser, agents can inspect through optional [MCP](#read-only-mcp), and build workflows can associate with the same revision. A developer should be able to push, understand a change without an editor or AI, see whether the game builds and retrieve the last working playtest package.

LoreHub is an unofficial, open-source, self-hosted project for game developers and small teams. Each installation supplies its own compute, storage and bandwidth. A team can use all review features without enabling builds.

## Current milestone

[PR #67](reviews.md#pr-67--read-only-mcp-and-searchable-revision-history) shipped opt-in report-only MCP. The [owner Unity investigation](reviews.md#owner-unity-mcp-walkthrough-december-20) exposed Git import provenance, text-history, reliability and scene-list gaps. [#68](reviews.md#pr-68--git-merge-provenance-and-cross-revision-text-search), [#69](reviews.md#pr-69--unity-build-scene-list-w5) and [#70](reviews.md#pr-70--asset-history-w6) merged; main is 8a0b461 (processor 11). On December 21 the owner declined a dedicated W2/W3 reliability investigation for now; revisit if the issue recurs or obstructs normal use. The reviewer recommends a feature freeze for this phase and a short owner browser/MCP walkthrough on the real game jams, then demo/release preparation if acceptable. CI/CD remains paused until assigned. No deployment, upgrade or regeneration inferred. This supersedes the walkthrough sequencing below for the current state.

1. **Review usability.** The walkthrough found that opaque references and repetitive change rows still slow review. Browser acceptance remains open. [Readable change groups](#readable-change-groups) shipped in #66. The walkthrough led to a simpler revision header, actionable diagnostics and red and green value lines in both Readable and Raw. Preserve exact Raw facts, object identity and visible limits. Drop the dedicated glossary PR under [D032](decisions.md#d032--terminology-for-readable-diffs). Prioritize [reference resolution](#next-semantic-coverage) where opaque IDs block review and reduce noise in large revisions. Use the next walkthrough to decide when the browser is good enough. Keep editor curves visible.
2. **Read-only MCP.** Let reviewers give their agent a revision identifier and a question instead of copying a large diff into chat.
3. **Game CI/CD.** Keep the push-to-playtest workflow as the final v1 feature.

The owner sets assignments and approves merges. One task at a time. Items below describe priorities, with no authority to deploy, regenerate live reports, publish assets or start additional PRs.

### PR 4c

Unity animation clips and controllers shipped on [main](https://github.com/VThatRandomGuyV/LoreHub/blob/994fb4638104e279ad33297025269d277a395c79/docs/unity-diff.md#animation-clips-and-animator-controllers). See the [review findings](reviews.md#pr-60--unity-animation-clips-and-controllers), [replay results](reviews.md#replay-evidence) and [original scope](https://github.com/VThatRandomGuyV/LoreHub/blob/bdd99c71ded0e2539dccdf736748b3b301266c9b/planning/roadmap.md#pr-4c).

### Review sequence

1. **Baseline complete.** The #61 and #62 walkthroughs exposed two problems. Generated files buried source edits, and the yellow modification letter made different kinds of files look alike. See the [owner feedback](reviews.md#pr-62--unified-semantic-diff-and-readableraw-views).
2. **Repeat the examples.** Compare the same mixed, noisy and incomplete revisions after each relevant change. Can a reviewer locate a scene, script, config or animation without opening unrelated files? Can they find a script among hundreds of Godot signal changes and see where coverage is limited? Record what still slows them down. Separate push-to-ready latency from reading time.
3. **Owner walkthrough.** Use the owner's imported Unity, Godot and Unreal [game jam histories](https://github.com/VThatRandomGuyV/LoreHub/blob/1ece9a84e73f9a5f24c4e474238855f5b69993c5/docs/design/replay-findings-bulk-plan.md#3-replay-provenance-and-scope) on the disposable local stack. Verify report versions and provide local links to each history and a few real revisions without spoilers. Leave room for free exploration. If a project cannot be identified, ask the owner. Use real revisions throughout the owner walkthrough. Reserve synthetic fixtures for separate regression checks. Check whether they can find the affected object and explain the old and new values in roughly 30 seconds. Once the owner accepts browser review, proceed to MCP. Keep optional polish off the critical path.
4. **Revisit after game CI/CD if needed.** Check how build status, failures and playtest downloads fit with the existing revision page. Make a further UI pass only if the combined workflow needs one.

### Finish the differ in the web UI

Start with the existing [change view](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/revision-report.md#the-change-view-g15). Use a known broken revision, such as a camera losing its follow target, plus a noisy example. Show the explanation before the diagnostic details.

For example, when the evidence supports it, lead with **CameraRig → Follow target changed from Player to None**. Link to the exact property and keep the raw reference available. Let the reviewer judge whether that explains the bug.

1. Give the reader a concise account of the important edits, changed files and coverage. Use typed records. Separate observed changes from hypotheses about why a game broke.
2. Make it easy to find the file, see the object or graph in context and inspect before and after values. Tackle opaque GUIDs or noisy groups where they actually obscure a change. Use the [review improvements](#review-improvements) as small PRs.
3. Check whether the reader can explain the change directly from the ready revision page in roughly **30 seconds**, without editor, CLI or AI. Use this as a product target. Record push-to-ready latency separately. Keep original data, unsupported files and missing evidence visible.

Once the owner accepts that flow, proceed to [read-only MCP](#read-only-mcp), then [game CI/CD](#track-b-for-game-builds-and-playtesting). Further decoder work proceeds in the [coverage order](#next-semantic-coverage) when needed. Do not make exhaustive engine support a v1 condition.

### Readable change groups

**Assigned December 20 after #65.** Continue the walkthrough session on a fresh branch from current main. Open one PR for review.

- In Readable, put decoded property and reference edits ahead of collapsed groups. Preserve relevant object and graph context. Avoid claims about gameplay impact.
- For Unity, Unreal and Godot, nest whole-object additions and removals under the highest ancestor with the same operation only when complete typed section IDs prove that relationship. Preserve ambiguous rows separately. Keep every child accessible and avoid duplicating existing folds.
- In Unreal level diffs, group typed undecoded `$native` changes per file. Count changes accurately, retain byte sizes on expansion and preserve partial coverage, warnings and Incomplete filtering. Keep a visible summary even when every change is grouped.
- Keep Raw, source records and processing unchanged. Preserve counts across previews and expansion. No inferred recompiles, class guesses, new editor-only classifications, GUID lookup or unrelated polish.
- Verify focused examples and compare initial visible rows on the same 98 level diffs where available. Check that expansion accounts for every original row and spot-check Unity and Godot. Report aggregates only. Leave the PR open for independent review.

## Three-week focus

Plan for short AI-assisted sessions from December 19, 2026 through January 8, 2027. Several focused PRs can fit into a day. Give each session a specific user-visible result, a narrow scope and one way to check it. Advance as soon as the owner accepts the previous step and assigns the next. The dates are flexible checkpoints.

| Window | Aim | Evidence to move on |
| --- | --- | --- |
| Dec 19–25 | Finish the review improvements and demonstrate the read-only MCP flow. | The owner can explain the gameplay edit in the browser. An agent retrieves the same evidence. |
| Dec 26–Jan 1 | Prove the manual game build on a pinned revision, then connect it to discovery on an opted-in branch. | A push produces a build result for the right revision, independently of its diff. |
| Jan 2–8 | Finish private delivery and the build panel. Rehearse installation and upgrades and prepare the v1 demo. | The documented flow works on a clean installation. A failed build preserves the prior working package. |

If ahead, pull the next outcome forward. If behind, defer extra handlers, visual polish, Lore hooks and additional platforms. Keep the end-to-end build and delivery flow in v1. Follow [D028](decisions.md#d028--testing-and-review) for lightweight pre-release checks.

## Next semantic coverage

Preserve the [approved §10 order](https://github.com/VThatRandomGuyV/LoreHub/blob/da892c5482430bed59f4bfa8e50895369e7097bb/docs/design/replay-findings-bulk-plan.md#10-semantic-coverage-roadmap-after-g15). Each item gets a short design and a focused PR when assigned. New findings can narrow a slice. The owner decides changes to the order.

1. **Unity GUIDs to asset names.** Resolve bounded, permission-scoped `.meta` data at the exact revision on each side. Preserve the GUID, show unresolved or ambiguous references honestly and use names only for display. Never substitute the current branch head.
2. **Unreal verification and decoding.** Break down opaque changes and undecoded properties by class and cause before choosing the first decoder. Start with World, StaticMesh, DataTable, Material and MaterialInstance, SoundWave and Texture2D evidence. Require same-editor known-edit and plain-resave pairs and owner approval per verified class. Keep genuine gaps visible even after verification.
3. **Unreal gameplay changes.** DataTable rows keyed by row name, component additions, removals, type and root changes, then level actor summaries and readable external actor labels where proven. Consider Enhanced Input action and mapping changes with reproducible fixtures.
4. **Unity prefabs and lists.** Separate a prefab source change from genuine override edits. Show changed elements where identity is reliable. Preserve uncertain rows.
5. **Godot animations.** Show SpriteFrames and AnimationPlayer changes by animation, track and key. Keep inherited-scene resolution separate.
6. **Further coverage** needs a concrete replay finding or developer use case. Prefer depth in these engines before adding another.

## Review improvements

### File types and compact headers

**Merged · PR #63 · web only.** Make a mixed game revision easy to scan before opening a file. Use one shared classifier for the changed-file tree and file headers, including sidecars. Keep the existing folder order, expansion defaults and Readable/Raw views.

- Lead with a type icon using the installed Primer Octicons. Give the type a text equivalent and a visible compact label in the header. Make modification neutral and secondary. Keep addition, removal, move and copy distinguishable, including for keyboard and screen-reader users. Preserve old paths, warnings and coverage independently of colour.
- Use path, extension, existing handler and reliable structured asset class from a matched report. Work before reports arrive and when missing or incomplete. Never infer gameplay intent from naming prefixes or parse display sentences. Avoid extra requests, blob reads and changes to parsers, processor, API or storage.
- Distinguish scenes/levels, prefabs/Blueprints, scripts/code, animation, materials/shaders, models, textures/images, audio, configuration/settings, data/resources and engine metadata. Treat Godot `.tscn` as a scene. Keep ambiguous `.asset` and `.uasset` generic to Unity and Unreal respectively. Fall back to Other for unknown files. Generated/local remains a separate flag.
- Keep collapsed headers compact. Show existing text line totals or short, supported semantic counts. Count the unit named, distinguish partial evidence and fall back to a generic total or status when needed. Never imply zero changes from missing data. Keep complete paths accessible at narrow widths.
- Check a small representative fixture and compare the same mixed revision before and after on desktop and at 390 px. Include a missing report, ambiguous assets and visible incomplete coverage. Follow D028/D030 and record what was actually verified.

### Finding files and tracking review

**Merged · PR #64 · web only.** Search matches paths, previous paths and exact extensions. Type and coverage filters share the listing with the sticky tree. See the [review log](reviews.md#pr-64--revision-search-and-filters) for the remaining nested sidecar count issue.

**Reviewer recommendation pending owner feedback.** Keep Unreal’s Generic comparison label separate from coverage gaps. Consider a dedicated filter only if the owner needs to isolate these files. Keep folder order and type toggles. Revisit type grouping if comparing several categories at once proves difficult.

**Conditional follow-up · unassigned.** If the walkthrough still shows excessive scrolling or lost progress, consider bounded automatic expansion for small diffs, previews for large changes and visit-scoped Viewed checkboxes with progress and Hide viewed. Preserve explicit expand/collapse controls. Require a separate assignment for each follow-up.

### Other review improvements

Use the smallest change that addresses an observed review problem. Reference resolution remains a priority where opaque IDs prevent understanding a change.

| Priority | Improvement | Acceptance |
| --- | --- | --- |
| First | Summarize gameplay changes | Derive concise counts of variable, function, connection, setting or input changes from available typed records. Show coverage and omissions separately. Allow inspection of every underlying row. |
| Next | Copy a link to an asset change | Reopen the pinned revision, validate the path, expand and scroll to the correct file. A missing or ambiguous target falls back visibly. Extend to graph or event identities later. |
| First | Organize Godot removals | Use typed operation and kind for separate connection, node and resource removal groups. Preserve order, individual rows and counts without inventing identities. |
| Shipped in #61 | Reduce generated-file noise | Label likely generated or local files, such as Unreal `Saved/Config`, Unity `Library/` and Godot `.godot/`. Allow collapsing while keeping files, counts and warnings accessible. Require evidence for editor-only properties. |
| Next | Explain added and removed assets | Start with a bounded, single-side class and name summary for one supported format. Clearly distinguish an inventory from a comparison. Add counts or thumbnails only where reliable. |

## Read-only MCP

Planned for v1, optional for operators. A user can ask their own agent “What changed in this level in revision 184?” and check the response against the same revision in LoreHub. The web review works independently of AI.

**First slice.** Proposed tools are `list_revisions`, `get_revision`, `get_semantic_diff` and `get_file_diff`. Reuse existing reports and expose the revision, base, file paths, object identities, typed changes, before/after values when available, coverage gaps and links back to the revision. A possible follow-up tool, `get_file`, would let an agent check a hypothesis against a specific script. Restrict it to bounded, authorized text at the pinned revision. Keep it separate from the initial report-only demonstration. See [access boundaries](architecture.md#read-only-mcp).

**Acceptance.** Use a synthetic Godot revision to retrieve the Player group removal and collision shape size change. Compare the returned records with the web report. Check a partial or missing report, pagination and denied repository access. For a noisy revision, give an agent the repository, revision ID and a question. Check that it can retrieve the relevant evidence without pasted diffs and that the reviewer can verify it in the browser.

## Track B for game builds and playtesting

**Final v1 feature.** The owner reports demand for CI/CD from the Lore community. Start with a useful, self-hosted push-to-playtest flow. The proposed reference target is Godot on Linux because a small synthetic probe already exists. Document the exact target proven to work. See [build isolation](architecture.md#game-build-isolation) and [remaining evidence](technical-debt.md#open-questions-for-game-builds).

### First experiment (B0)

Start with one explicitly trusted synthetic project, one pinned Godot version with matching export templates, a Linux desktop preset and a manual command. Use a disposable environment.

1. Verify the server, repository ID and full revision. Materialize the complete project from Lore and import it in a clean workspace.
2. Export a standalone development build. Launch it away from the source and editor. Check the start scene and a known spawn position.
3. Record revision, engine, target, outcome and checksum. Promote the tested package to an operator-owned private folder. Record elapsed time, peak memory, workspace and package sizes.
4. Change the spawn point and confirm the diff explains it. Reject the failing build, show the failed step and confirm the previous package still launches. The [earlier probe](reviews.md#game-cicd-feasibility) used data packs. A standalone checkout-to-build run is still outstanding.

### Automatic builds (B1)

On one trusted branch explicitly enabled by its operator, reuse authoritative discovery to trigger a fixed build recipe. Begin with the latest eligible pushed head and a single build at a time. Mark older queued heads as skipped when a newer push supersedes them. Deduplicate repeated discovery and separate build identity from report processor versions. Persist enough state for restart, timeout, failure and a deliberate retry. No dependence on Lore 0.16 hooks.

Keep engine execution separate from the API and semantic worker. The revision page should show queued, running, passed, failed or skipped status, the target, duration and a bounded failure summary. Show the status of the diff independently. A failed export must leave normal review usable.

### Private delivery (B2)

Publish only a passing package for the selected revision to the operator's storage. Show the last successful revision, checksum, size and availability. Use a small configurable retention limit. Keep the last passing artifact through failures and reject stale completion. Support local retrieval on the host. Offer a private download to authorized readers when enabled, with access rechecked at download time. No upload to a central LoreHub service or public demo.

Link intervening first-parent revisions from the last passing ancestor. If history is incomplete or divergent, say so. This gives a reviewer the sequence of edits. A true net comparison is a later feature.

**Stop adding v1 features here.** After v1 consider Unreal compilation, asset validation, cooking, packaging and launch checks, then Unity batch builds if a project needs them. Keep the recipe model small.

## First self-hosted release

- [ ] Demonstrate the [read-only MCP](#read-only-mcp) example and document opt-in setup and access limits.
- [ ] The web review target above is met. With AI and MCP disabled, a reviewer can find the relevant edit in a noisy demo revision, identify the affected object and before/after values where available, and recognize incomplete coverage.
- [ ] A user can install on one supported Linux host, configure access, push and receive a report, with builds disabled by default.
- [ ] An operator can opt a trusted project into B0–B2. A good push produces a playable package. A failed build shows a reason and leaves the last passing package retrievable. Source, logs and downloads respect access boundaries.
- [ ] Verify backup, restart, [processor upgrade and rollback](technical-debt.md#before-distribution) on disposable data before offering supported upgrades. Confirm access and operating bounds before real use.
- [ ] Lead the README with the review and playtest workflow, a current screenshot, supported formats, verified engine versions, limits and an unofficial affiliation notice. Distinguish development from managed access. Expose the [existing synthetic demo](https://github.com/VThatRandomGuyV/LoreHub/blob/da892c5482430bed59f4bfa8e50895369e7097bb/scripts/g15/change-view-serve.ts) with one documented command and label the simulated Lore backend.

## After v1

Restore [automated UI coverage](technical-debt.md#review-confidence) incrementally, separate fast checks from slow integration work and revisit recurring failures. Continue the approved coverage order using real review feedback. Keep new engines and generic automation out of the release path.

## Later opportunities

- **Specialized visualizations after v1.** Evaluate animation keyframe timelines and other asset-specific views against actual review pain points. Preserve exact data and distinguish editor and runtime curves.
- **History and comparison.** Show changes to one asset across revisions first. Later compare two selected immutable revisions with an explicit base and target, including movement and missing sides. Preserve the existing first-parent view.
- **Media and lint.** Start with a side-by-side or slider comparison for source images. Consider audio previews, size warnings, repository hygiene and optional naming conventions when requested.
- **Change impact.** Start with one provable Blueprint reference type and revision. Distinguish observed references from possible effects and report unknown coverage. Defer a repository-wide dependency index until justified.
- **Other integrations.** Keep the standalone CLI usable as a future Git difftool or editor integration. Revisit only with a real workflow.

## Lore 0.16 and push hooks

Retain the [December 17 proposal](archive/2026-12-19-58ce2f6/roadmap.md#owner-direction--lore-0160-push-hook-integration-2026-12-17-local). Check SDK/server compatibility separately on a disposable stack, including packaging, timeouts and rewritten pushes. Measure current polling latency and cost first. The [interval](https://github.com/VThatRandomGuyV/LoreHub/blob/da892c5482430bed59f4bfa8e50895369e7097bb/docs/discovery.md) defaults to 60 seconds and is configurable.

If justified, evaluate a native `BranchPush` post-hook as an authenticated internal wake-up for existing enrolled targets. Resolve the authoritative head through Lore. Coalesce bursts and keep periodic polling, startup recovery, bounded catch-up and idempotent jobs. Test duplicate, missed, failed, multi-revision and rewritten pushes and downtime. A signal cannot grant access, enroll a project or run code. Keep the notification approach as an alternative, with no second pipeline.

## Scope limits

Keep single-host Compose, the local runner, existing grants, repository tools and one-way Git import. Freeze additional hosting, account management and infrastructure work absent a specific need. Defer runner fleets, multi-host support, HA, database or broker replacements, continuous Git mirroring, marketplaces, general issue tracking, LLM summaries and editor-scale 3D rendering. Keep arbitrary workflows, multi-platform build matrices, public game hosting and storefront deployment outside Track B.

[Architecture](architecture.md) · [Decisions](decisions.md) · [Open debt](technical-debt.md) · [Review log](reviews.md)
