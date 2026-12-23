# Lore 0.16.0

LoreHub moves from `@lore-vcs/sdk` 0.15.0 to 0.16.0, and the Compose distribution from Epic's
`loreserver:0.15.0` image to `0.16.0`. No LoreHub code had to change. This page says what was
checked and what an operator should know. The 0.15 notes are in [lore-0.15.md](lore-0.15.md).

## Upgrading

- **Order doesn't matter.** SDK 0.16 works with a 0.15 server, and SDK 0.15 with a 0.16 server.
  Upgrade LoreHub first or the server first.
- **The server's store needs no migration.** A 0.16 server opened a copy of a 0.15 store and served
  it. Take a snapshot first all the same ([operations.md](operations.md#lore-server-backup-and-restore)).
  Going back (a 0.15 server on a store 0.16 has written to) was not tested: roll back to the snapshot.
- **Stored reports stay valid.** The processor version is unchanged, so nothing is regenerated. New
  reports say `@lore-vcs/sdk 0.16.0`; that is metadata, not part of the report key.
- **Compose:** `net` and `lore` use the new pinned digest. Its entry point, ports, volume, environment
  and `docker.toml` are the same as in 0.15. `docker compose up -d` recreates `net` and everything that
  joins it ([operations-compose.md](operations-compose.md)).
- **Lore CLIs:** Epic asks for clients, programs that link Lore and the Lore *service* to be upgraded
  together. LoreHub does not use the Lore service.

## Upstream changes that touch LoreHub

| Change in 0.16 | Effect on LoreHub |
|---|---|
| C structs grew (`revision info` and `revision diff` arguments, file, link and branch events) | None: the SDK ships the matching library, and the calls LoreHub makes keep their arguments and results. |
| The server fetches the token issuer's keys again (`[server.auth.jwk] max_age_seconds`, 600 s) and refuses tokens signed by a withdrawn key | Replacing the issuer key now takes effect within about ten minutes without a server restart. An unreachable issuer does not lock anyone out: the server keeps the keys it has. It still needs the issuer at its own start. |
| Creating a repository with an existing id no longer replaces its metadata | None: a repeated create with the same id and name still succeeds, and a name or id held by another repository is still refused, which provisioning relies on ([repository-provisioning.md](repository-provisioning.md)). |
| Repository URLs with `?`, `#`, `.` or `..` are refused instead of naming another repository | None seen: LoreHub looks repositories up in the server's list by exact name. |
| Pushes that introduce invalid node names are refused | A Git import of such a name would stop instead of publishing it. Not exercised. |

New and not used: `lore repository rename`, per-file unmergeable marks, `--file-diff` patches from
Lore, cancel tokens, and the server's `command` hook (a program run at chosen points, such as after a
push). The hook could shorten the wait for discovery; polling stays the mechanism
([discovery.md](discovery.md#why-polling)).

## What was checked (2026-12-23)

Official release binaries on Ubuntu 26.04, loopback, Node 22.23.5. Client and server on the same host.

| Check | Result |
|---|---|
| Live tests (browsing, API, reports, CLI, runner, Git import): SDK 0.16 on a 0.16 server | pass |
| The same tests on `main` with SDK 0.15 on a 0.15 server, before this change | the same results, test by test |
| Browsing, API and Git import tests: SDK 0.16 on 0.15, and SDK 0.15 on a 0.16 server with a copied 0.15 store | pass |
| One revision's report from all four SDK and server pairs | identical except the SDK version and the server URL |
| The Compose `local.toml` (TLS, JWT) on a 0.16 server, with `max_age_seconds` lowered to 2 | valid token accepted, unknown key refused (17), accepted while the issuer was down, old token refused and new one accepted after a key change without a restart |
| Git import of 13 public game repositories (691 revisions: Unity, Godot, Unreal) and their reports | 12 imported as far as asked, 1 stopped early; 685 reports stored, 6 refused (see below) |

Four live-test files expected results that `main` had already changed (a Material is now compared
generically instead of being unsupported, and a work directory keeps its progress file). They failed the
same way on 0.15 and were corrected.

Two defects showed up in the import run. Neither comes from the upgrade, and neither is fixed here:

- The import stops at a commit that only changes the case of a file name (`grid.gd` to `Grid.gd`).
  One repository stopped there after 66 of 267 commits. It does the same on 0.15.
- On Linux, a report is refused (`forbidden_content`) when a changed path contains `/tmp` in any case,
  as in `TMP Settings.asset` from Unity's TextMesh Pro. The check compares paths with the runner's
  temporary directory. All 6 refused reports are of this kind.

**Not checked:** the new image running under Docker (its layout was compared with the 0.15 image's
and its binary run directly), live tests from a Windows or macOS client, and upgrading a real
installation.
