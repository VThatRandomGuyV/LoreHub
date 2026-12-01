# LoreHub — Decision log
Last reviewed: 2026-11-30.

Accepted entries describe existing owner-approved direction or implementation accepted into main. Proposed entries require owner approval; this file is not permission to expand scope.

| ID | Status | Decision | Rationale |
|---|---|---|---|
| D001 | Accepted | Unofficial, open-source, AGPL-3.0, self-hosted Lore web UI | Reviewable game commits; small-team and portfolio focus. |
| D002 | Accepted | Unreal first; editor-free deterministic semantic differ | Useful binary reviews without editor or LLM at runtime. |
| D003 | Accepted | Stable identities for matching; no speculative move/rename/replacement inference | Avoid confidently incorrect summaries. Flag incomplete or ambiguous data. |
| D004 | Accepted | Typed change events with separate text rendering | Stable machine-readable results for independent consumers. |
| D005 | Accepted | npm workspaces; separate core, uasset-diff, lore-client and CLI | VCS and file-format independence. |
| D006 | Accepted | Official Lore SDK pinned to 0.14.0; compare immutable revisions against first parent | Pre-1.0 compatibility; deterministic baseline, warn for merges. |
| D007 | Accepted | Lazy content retrieval; per-file processing outcomes and versioned reports | Avoid unnecessary downloads; isolate failures. |
| D008 | Accepted | Precompute reports in a background worker; optional separate host, single-host deployment remains supported | Responsive web UI and accessible self-hosting. |
| D009 | Accepted | Permanent planning branch; implementation branches never merge it; owner approves main merges | Independent review and clean main history. |
| D010 | Proposed | Fastify, PostgreSQL/JSONB, Drizzle, Node runner, React/Vite | Candidate minimal stack; not yet selected. |
| D011 | Deferred proposal | Database-backed durable jobs and authenticated API polling/leases | Avoid extra broker and direct worker DB access; revisit after usable browser and measured needs. |
| D012 | Deferred | Blackboard key ordering and inferred function replacements | Document limitations; preserve accurate raw events first. |

| D013 | Accepted | Product-first milestone: read-only repository browser, history and commit pages before durable distributed jobs | Owner agreed on 2026-11-30. Validate actual user workflow and SDK/metadata needs before committing to infrastructure. |
| D014 | Accepted | Browser-facing API may use lore-client for read-only metadata; heavy semantic report processing stays separate | A runner-only SDK design would unnecessarily complicate browsing; preserve the existing SDK wrapper boundary. |

## Governance
Owner has final authority. Reviewer maintains planning, records evidence and proposals; implementation agent may propose changes but not edit planning. Public implementation docs live on main and evolve via normal feature/docs PRs. Do not publish private infrastructure data, credentials or private game assets. Record decisions explicitly before changing approved boundaries.
