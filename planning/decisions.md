# LoreHub decisions

The owner sets product scope, assignments and merges. The reviewer maintains this branch. These rules preserve the active decisions and point to the [original record](archive/2026-12-19-58ce2f6/decisions.md) for history. Historic proposals, schedules and per-PR instructions in the archive do not override the current plan. This consolidation grants no new operational or implementation permissions.

## Product direction

- **D001–D005.** Unofficial, AGPL-3.0-only and self-hosted. Make game changes understandable without running an editor. Unreal was the initial focus. Unity and Godot now share the same independent, deterministic handler model with typed events and separate presentation. Use stable identity, disclose uncertainty and avoid speculative matching.
- **D006–D008, D011, D013–D014, D024.** Use the pinned official Lore SDK, immutable first-parent comparisons, lazy reads and precomputed reports. The project now has durable SQLite jobs, automatic discovery and a local runner. The December 9 single-host decision supersedes older second-host milestones. No broker, distributed database or supported remote runner is planned.
- **D010, D015–D017, D020.** Keep the existing TypeScript npm workspaces, Node, Fastify, React/Vite, Primer, Tailwind, TanStack Query and React Router. Preserve repository-identity checks, no-store responses, bounded reads, guarded mirrors, pinned navigation and visit-scoped browser state. D017 and D020 include merged implementation choices without individual approval for broader use.
- **D012.** Blackboard key order and inferred function replacements remain deferred. Report actual removals and additions conservatively.
- **D023, D025–D027.** Optimize for a small team and one developer. Protect source integrity, semantic accuracy, access control and ordinary recovery. Prioritize observed performance issues. Avoid speculative scaling and repeated validation campaigns.
- **D031.** Keep provider-managed identity, API verification, private defaults, explicit repository grants and separate runner/admin credentials. Preserve [native access limitations](architecture.md#distribution-and-access) and real-use safety checks. No public exposure follows from an implementation merge.

## Semantic coverage and compatibility

The owner approved the [G1.5 design](https://github.com/VThatRandomGuyV/LoreHub/blob/da892c5482430bed59f4bfa8e50895369e7097bb/docs/design/replay-findings-bulk-plan.md#11-owner-decisions-on-this-design), including nested Unity sequences, typed records and limitations, the change view, all three coverage slices and the §10 order. On December 19 the owner prioritized finishing the differ and asked to incorporate the audit. The [roadmap](roadmap.md) separates that work from release requirements and optional follow-ups.

1. **Reuse first.** Check existing implementations, licenses, prior research and version-pinned engine behavior before writing a parser. Preserve attribution. Prefer small, synthetic engine-saved fixtures and representative edits. Keep version claims as narrow as the evidence.
2. **Tell the truth about coverage.** Keep confidence and completeness distinct. Retain typed reasons and explicit omissions. A missing or ambiguous identity cannot prove equality. Keep original text available. Collapse proven editor-only changes, never silently discard them. Document the engine evidence before flagging a property.
3. **Protect older installations.** Version changes to semantic output as required by ES-6. Retain prior reports. Serve an older version as current only when equivalence for the affected input is established. Keep compatibility predicates consistent with handler paths. Expose regeneration needs. Never regenerate production history automatically.
4. **Keep identity local.** Unity GUID labels are a separate display-only follow-up. Resolve each side at its own pinned revision under the correct repository grants. Preserve existing matching. Class verification requires the agreed evidence and owner approval.
5. **Keep evidence scoped.** The design permits bounded local replays of the three previously authorized repositories under the original conditions. Share aggregate results only. Retain the disposable stack until G1.5 acceptance under owner control. A prior approval for coordinated regeneration does not establish execution or permit a new live operation.

## Planning and handoffs

**D009, D019, D022.** Follow [CLAUDE.md](https://github.com/VThatRandomGuyV/LoreHub/blob/main/CLAUDE.md). Implementation agents fetch current `main` and `planning`, read all five active documents with `git show` and check relevant open PRs and current heads. Never check out planning for implementation, merge it into code branches or edit it as an implementation agent. Continue corrections on the existing feature branch. Make one consolidated evidence-based response per revised head.

The independent reviewer refreshes branch and PR state after substantive reviews and reconciles observed merges. Use a single planning commit for related edits when possible. If the branch advances, reread and integrate the new work without overwriting it.

| Update this file | Only when |
| --- | --- |
| [Reviews](reviews.md) | A review, correction or merge changes status, findings or evidence. Keep the current head and link earlier rounds. |
| [Roadmap](roadmap.md) | The next assignment, scope, finish line or priority changes. |
| [Architecture](architecture.md) | An implemented boundary changes or a proposal needs a specific boundary documented. |
| [Decisions](decisions.md) | A durable choice is made, superseded or explicitly deferred. Identify proposals as such. |
| [Technical debt](technical-debt.md) | A concrete unresolved risk, priority, exit criterion or disposition changes. |

Preserve outstanding findings and decisions. Archive closed review history in batches before it crowds out current work. The archive is reference material, outside the five-file startup read. Keep one authoritative entry per fact and link to it. Record implementation, reported tests, independent verification and deployment separately.

## D028 — Testing and review

**Owner update, December 19.** Prioritize a usable first release. AI-assisted implementation can be substantially faster than repeated validation. This supersedes the routine pre-v1 full-suite milestone requirement in the [earlier policy](archive/2026-12-19-58ce2f6/decisions.md#d028--owner-approved-proof-of-concept-testing-stop-rules-2026-12-06). Broad regression campaigns, suite restoration, coverage targets and infrastructure for testing LoreHub itself move after v1. Game builds for users are a separate v1 feature.

- **Before v1**, show the behavior changed in the smallest practical example. Use an existing focused check, a fixture with a known answer or a brief UI walkthrough. For a parser, verify the actual changed value and visible limits. For the game build path, demonstrate a pass and a rejected failure. Documentation-only changes need content and link checks.
- No automatic full-suite gate, platform matrix, repeated green runs or blanket test-writing requirement per PR. Run relevant builds or type checks where they establish the change works. Do not build the web app concurrently with tests reading its output. Reuse valid evidence and identify its head.
- Use one supported Node 22.x version (minimum 22.13) and a normal user. Check Ubuntu where deployment behavior matters. Preserve existing meaningful tests. Record skipped, failing or unverified behavior honestly. Never weaken an assertion to hide a regression.
- **At 30 minutes of routine validation and debugging**, stop expanding or repeating it. Treat this as an upper bound. Report elapsed time, exact problem, product impact and the smallest next step. Ask before spending more time on nonessential testing.
- Keep material semantic errors, source integrity, unauthorized access, leaked credentials, unsafe execution, data loss and broken core workflows blocking. Investigate the affected path proportionately. Verify operational safeguards before real use. These checks do not justify unrelated test campaigns.
- **After the first usable release**, restore high-value automated coverage in small steps. Separate quick default checks from slower live, platform and release suites. Measure elapsed time before making a broad run routine. Debug a failure in isolation and preserve a focused regression where useful.

## D029 — Fresh-session handoff

When recommending a merge, include a compact copy-ready prompt for a fresh Claude Code session. Name `VThatRandomGuyV/LoreHub`, the reviewed PR and exact head, observed merge and authorization status and the next proposed or approved assignment. Include the goal, boundaries, minimal acceptance, D028 stop rule and evidence expectations. Require current `CLAUDE.md`, both remote branches, the five active files and a check for existing work. Stop on material conflict. A review recommendation grants no merge or follow-on authority.

## D030 — Temporary UI exception

D018 and D021 retain Vitest, React Testing Library, jsdom and reproducible browser checks. `npm test` currently runs Node suites including pure web tests. Report component-suite results separately if `npm run test:web` is used. Use a short manual check of affected behavior before v1. Keep the [component repair list](technical-debt.md#review-confidence) for after release. Preserve identity, reconciliation and coverage guarantees.

## D032 — Terminology for readable diffs

**December 20 revision.** The owner dropped the dedicated plain-English terminology pass from v1. Keep the mechanical formatting shipped in #62, meaningful engine terms, colour swatches and exact Raw evidence. Resolve references where identity can be established. Preserve ambiguous identifiers. The independent reviewer can verify individual labels against editor documentation without asking the owner for terminology approval. Keep editor curves visible. No extensive glossary or runtime AI translation.

## D033 — Structured game changes and optional MCP

LoreHub is a self-hosted development platform for Lore. Its parsers identify changes to game objects and properties. The browser lets a developer inspect those facts directly. A read-only Model Context Protocol adapter exposes the same evidence to user-selected agents. The primary reason for MCP is to spare reviewers from copying large diffs into chat. A reviewer can name a revision and ask their agent to find relevant edits across many files, then verify them in the browser. Build and test results provide separate evidence about behaviour.

The owner approved this [v1 sequence](roadmap.md#current-milestone) on December 20. Address concrete review obstacles, add opt-in [MCP](roadmap.md#read-only-mcp), then finish game CI/CD. Human readability remains a requirement even for large, noisy revisions. Evaluate the browser independently with MCP disabled. Leave inference, model choice and cost with the user's client. No built-in model hosting, mandatory AI dependency or agent write access. See the [adapter boundary](architecture.md#read-only-mcp).

## Core game CI/CD scope

On December 19 the owner made self-hosted game CI/CD the final v1 feature after a readable differ. This supersedes the earlier optional B0-only plan. Lore community interest is owner-reported. Success means an operator can build a pinned game revision, see the outcome beside the change and deliver a private playtest package using their own resources.

The project is open source and noncommercial. An individual maintainer's hosting capacity does not define other installations' capabilities. No central build or download service is required. On December 23 the owner resumed [Track B](roadmap.md#track-b-for-game-builds-and-playtesting). Windows x86-64 is the primary output from the Linux host. B0 and B1 cover Godot and shared infrastructure, B2 automatic builds, B3 pages and private downloads, B4 Unity and B5 real projects. Unity is part of v1. Export and package publication suffice without launching the game. Enabling execution or downloads on a real installation remains an operator decision. Keep general-purpose CI out of scope.
