# LoreHub architecture

Use this page for current boundaries. [Main](https://github.com/VThatRandomGuyV/LoreHub/tree/main) contains the source and implementation guides. The [roadmap](roadmap.md) distinguishes proposed work from capabilities already in the repository. For benchmark and deployment claims see [evidence](reviews.md).

## From a push to a review

1. **Discover.** The API polls configured or enrolled branches through `packages/lore-client` and the official Lore SDK. It checks repository identity, follows authoritative history and commits the checkpoint with the jobs in SQLite. First discovery ordinarily queues the head. Later passes catch up oldest first within explicit limits. Surface a missing checkpoint in bounded history instead of silently skipping revisions.
2. **Schedule.** The API owns durable job state and report publication. Each job identifies the server, repository ID, full revision, first parent or root, and processor version. Duplicates converge on the same key. Keep retries, leases, cancellation and stale-result rejection across restarts. A browser visit never starts analysis.
3. **Compare.** The local runner claims a job and starts a bounded worker. Fetch only the content required for eligible changed paths, under per-file and per-job budgets. Handler failures belong to the affected file wherever isolation permits. Preserve the original Lore source.
4. **Publish.** Validate output before storing it. The API fences late results and safely replaces a prior generation only after the replacement is ready. Jobs and metadata live in SQLite, versioned reports on the filesystem. The runner has no direct write access to either.
5. **Review.** The web app shows revision details independently of report readiness. It reconciles the report against the repository, revision, baseline, change kind, paths and content-change flag. Reject mismatches, show missing coverage and keep ordinary text diffs usable. Graph views and structured records enhance the underlying change events.

[Discovery](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/discovery.md) · [Jobs](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/jobs.md) · [Processing](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/processing.md) · [Runner](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/runner.md) · [Report API](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/report-api.md)

## Code boundaries

| Area | Responsibility |
| --- | --- |
| `packages/core` | VCS-neutral changes, file handlers, outcomes and report construction. Additions, removals and unchanged content currently skip two-sided semantic comparison. |
| `packages/uasset-diff` | Unreal Blueprint, AnimBlueprint, Blackboard, generic packages and optional graph snapshots. Preserve verified identities and byte-level fallbacks. |
| `packages/unreal-config-diff` | Unreal configuration commands in a single file. The CLI accepts `.ini` pairs. Reports target files below a directory named `Config`. Keep file edits distinct from runtime values. |
| `packages/godot-diff` | Text scenes, resources, tile data and `project.godot`. |
| `packages/unity-diff` | Unity text-serialized scenes, prefabs, assets, materials, animation clips and animator controllers, and the EditorBuildSettings scene list. |
| `packages/lore-client` and `packages/git-import` | Centralize Lore SDK calls. The optional importer replays one Git branch's first-parent history into a new repository and verifies content. No ongoing mirroring. |
| `packages/jobs`, `packages/jobs-sqlite`, `packages/report-store` | Job lifecycle, persistent checkpoints, immutable keys, safe report publication, validation and compatibility. |
| `apps/cli`, `apps/runner` | Standalone two-file diff, report worker, operator tools and fixed-purpose job execution. |
| `apps/api`, `packages/api-types`, `apps/web` | Fastify API, shared browser contracts and React/Primer change view. Keep asset parsing out of interactive requests. |

Each differ works on local inputs without Lore, a database, the web application, an editor or an LLM. Keep engine-specific parsing in its package. Supply optional context through a separate bounded layer if later approved. No direct Lore calls from the browser.

## What a change means

- Compare using evidence the format actually preserves. Duplicate or missing identities cannot justify a confident rename, rewire, addition or deletion. Keep references from different repositories and revisions distinct.
- A completed job says only that processing completed. Show semantic results, unsupported content, incomplete decoding, unverified classes, errors and omissions separately. A generic comparison can still contain useful changes. Only verification-only limitations qualify for the generic-only display.
- Bound input, decoding, allocations, output bytes, records and API projection. Keep counts of rows found, stored and sent distinct. Display shortened or unplaced data explicitly. Preserve original rows and never infer exactness from display text.
- Group and fold only when typed evidence supports it. Every sent row must be accounted for exactly once. Keep editor-only rows accessible and counted. Never classify by label alone. Treat missing optional graph views or records as display limitations.
- Use the actual first parent for revision reports. Show the baseline, pin pagination and deep links to immutable revisions, and distinguish following a branch from browsing history. Check identity on every response. Recorded author names are unverified metadata.
- New processor behavior must respect [compatibility decisions](decisions.md#semantic-coverage-and-compatibility). A readable old report and an upgradeable running installation are separate questions.

[Unreal assets](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/format-support.md) · [Unreal config](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/unreal-config-diff.md) · [Godot](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/godot-diff.md) · [Unity](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/unity-diff.md) · [Revision page](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/revision-report.md)

## Distribution and access

The supported distribution is one Linux amd64 host running a single Docker Compose project with persistent storage, separate API, runner and worker responsibilities, private listeners and scoped identities. The current Lore baseline is 0.15.0. Keep the existing runner protocol. Second-host experiments are personal and outside the supported product.

Development mode is for private loopback sandboxes. Managed access uses Cloudflare Tunnel and Access with Google sign-in, server-side token verification and repository grants keyed by immutable identity. Separate human, provisioning, runner, Lore and admin privileges. Keep provisioning explicitly enabled and creator-scoped. Preserve ownership, revocation and recovery checks. Community access is opt-in.

**A LoreHub grant controls the web application.** Tier 1 native Lore credentials can span repositories. Restrict this model to a trusted small team. Do not promise per-repository isolation for direct CLI access. Keep any public demonstration separate and limited to redistributable examples.

Before real use, verify authenticated Lore over TLS, denied access, non-root service containment, resource limits, offline backup, off-host recovery and restore on the target. Keep private infrastructure, credentials and game assets out of Git. Preserve operational guards during upgrade, rollback and migration.

[Access](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/access-control.md) · [Provisioning](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/repository-provisioning.md) · [Compose operations](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/operations-compose.md) · [Migration](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/migration-compose.md)

## Read-only MCP

**Planned, opt-in.** Use a thin Model Context Protocol adapter over authorized revision and report reads. Apply the caller's existing repository grants on every request. Pin the repository, revision and base across paginated results. Bound responses and distinguish missing, partial, unsupported and truncated data. Treat repository text as untrusted data. Never give agents worker or administrator credentials.

The client selects the model and handles interpretation. Document what leaves the installation when a client uses an external model. LoreHub supplies evidence without hosting inference. Exclude writes, job triggers, arbitrary filesystem access, command execution and automatic report regeneration. Transport and authentication details remain implementation decisions to review before enabling access.

## Game build isolation

[Track B](roadmap.md#track-b-for-game-builds-and-playtesting) is planned for v1. The reviewed #85 head provides manual builds. Automatic polling and web delivery remain planned.

**Reuse the existing discovery and review flow.** Lore already supplies repository and revision identity. The API has checkpointed discovery, job lifecycle code and a place to show status. The [current claim and result contract](https://github.com/VThatRandomGuyV/LoreHub/blob/main/docs/processing.md#runner-protocol-version-1) is specific to processor versions and stored semantic reports. Reuse suitable primitives after checking their assumptions. Do not pass executables through the report endpoint or couple a build to successful semantic analysis.

| Boundary | Minimum behavior for v1 |
| --- | --- |
| Operator control | Builds are disabled by default. An operator explicitly selects a trusted repository ID, branch and fixed recipe. Auto-enrollment for semantic reports never authorizes execution. A replacement repository under the same name loses build eligibility. |
| Checkout | A trusted step verifies the server, repository ID and immutable revision, materializes the complete project, and supplies a clean workspace without credentials. Never substitute a moving branch head or silently omit dependencies. |
| Execution | Run engine work in a separate, disposable environment. A fixed preset can still execute project code. Keep the API, runner and administrator credentials, source tokens, publishing credentials, host control sockets and unrelated projects inaccessible. Bound time, memory, CPU, disk, output and concurrency. Preserve browsing and diffs when builds are off or unavailable. |
| Identity | Key a build by server, repository ID, revision, pinned engine version, target, configuration and recipe version. Record attempts separately. A report processor change never triggers a rebuild. Reject repeated or stale completion. |
| Outcome | Require export and package publication. No launch or gameplay check is required. Present a small status record and a bounded, sanitized failure summary. A report may succeed while the game fails. Preserve the last successful result. |
| Delivery | Publish only the completed package with an artifact checksum to a private operator-owned directory outside the JSON report store. Keep the earlier passing package until the replacement is safely published. Enforce storage limits and current repository access for every enabled download. |

### Proposed build target delegation

Pending owner approval. Keep the fixed recipe policy until delegation is implemented. Default to no delegation after upgrade. An operator may opt in an immutable repository ID and trusted branch, set the time limit, allow specific Godot platforms and opt new targets into automatic builds. Revocation ends owner edits and leaves existing targets and schedules intact.

Managed owners may choose an installed Godot version reported by a connected eligible builder, a repository-relative project directory and an optional preset. Recheck ownership and eligibility on save and reject stale changes. Preserve operator settings and package history. Only edit an existing target if it unambiguously matches the authorized repository, branch, engine, platform and time limit. Require explicit permission for an automatic target. Leave ambiguous targets and name collisions to the operator. Removal stays operator-only.

Use one self-hosted machine as the first supported target. A fixed local build worker can have its own isolation and disk budget without requiring a second host or a generic orchestration service. Hosts with limited bandwidth may keep packages local. No central artifact hosting, shared runner fleet, arbitrary workflow language, automatic public release or external dependency for playtest delivery.
