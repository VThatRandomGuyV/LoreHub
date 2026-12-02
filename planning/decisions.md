# LoreHub — Decision log
Last reviewed: 2026-12-01.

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
| D010 | Accepted (browser stack only) | Node.js, TypeScript, Fastify, React/Vite, Tailwind, TanStack Query, React Router, official Lore SDK | Owner approved browser stack on 2026-12-01; PostgreSQL/JSONB, Drizzle and durable processing stack remain deferred proposals. |
| D011 | Deferred proposal | Database-backed durable jobs and authenticated API polling/leases | Avoid extra broker and direct worker DB access; revisit after usable browser and measured needs. |
| D012 | Deferred | Blackboard key ordering and inferred function replacements | Document limitations; preserve accurate raw events first. |

| D013 | Accepted | Product-first milestone: read-only repository browser, history and commit pages before durable distributed jobs | Owner agreed on 2026-11-30. Validate actual user workflow and SDK/metadata needs before committing to infrastructure. |
| D014 | Accepted | Browser-facing API may use lore-client for read-only metadata; heavy semantic report processing stays separate | A runner-only SDK design would unnecessarily complicate browsing; preserve the existing SDK wrapper boundary. |

| D015 | Accepted into main | All HTTP responses no-store; return repository identity on data responses, including branch list and blob header | PR #8 resolves cache identity issue with name-based URLs. No durable response cache yet. |
| D016 | Accepted into main | Identity-keyed, server-owned bare clones; fail-closed directory locks; guarded deadlines, draining shutdown; loopback bind/peer/Host checks | PRs #6–8 implement the browser proposal; limits are provisional, native cancellation remains open. |
| D017 | Proposed | PR #9 choices: pinned tree route, plain-text README, reserved api/assets IDs, bounded custom static serving, combined small follow-ups, 5 s slow-call warning, Router 7 | Reviewer recommends acceptance; owner confirmation pending. |
| D018 | Proposed | Frontend component tests with Vitest and React Testing Library | Reviewer recommends approval for lifecycle regressions; dependency choice not yet approved. |
| D019 | Accepted | Reviewer pushes planning updates after each substantive PR review and reconciles after observed merges; record open PRs separately from merged/verified/deployed work | Owner directed ongoing maintenance on 2026-12-01. |

| D020 | Proposed | PR #9 second-round choices: visit-scoped metadata including back/forward; refetch repository lists on entry; retry superseded queries once; server-wide epoch for recovery | Reviewer recommends owner acceptance for current private browser. No new dependencies. |
| D021 | Proposed | Preserve reproducible browser regression checks in repository (CDP script or equivalent committed component/browser tests) | Reviewer does not recommend keeping all browser evidence permanently uncommitted. Owner approval of D018 still pending. |

| D022 | Accepted into main | Fresh Claude session per PR; fetch latest main/planning and check relevant PRs; one consolidated evidence-based review response per revised head | Owner requested persistent CLAUDE.md instructions; PR #10 merged as `08bab8b`. Protected planning and owner authority unchanged. |

## Governance
Owner has final authority. Reviewer maintains planning, records evidence and proposals; implementation agent may propose changes but not edit planning. Public implementation docs live on main and evolve via normal feature/docs PRs. Do not publish private infrastructure data, credentials or private game assets. Record decisions explicitly before changing approved boundaries. At each review, refresh main and open PRs, record head/verdict/findings/evidence, update the five living documents as applicable, and push only to planning. After a merge is observed, reconcile the baseline and outstanding findings. Do not treat a reviewer recommendation as owner approval.
