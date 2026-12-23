# Lore 0.16.0

LoreHub moves from `@lore-vcs/sdk` 0.15.0 to 0.16.0, and the Compose distribution from Epic's
`loreserver:0.15.0` image to `0.16.0`. No LoreHub code had to change. This page says what was
checked and what an operator should know. The 0.15 notes are in [lore-0.15.md](lore-0.15.md).

## Upgrading

- **LoreHub and the server can be upgraded one after the other.** SDK 0.15 works with a 0.16 server,
  and SDK 0.16 with a 0.15 server.
- **The server's store needs no migration, but take a snapshot first.** A 0.16 server opened a copy of
  a 0.15 store and served it. A 0.15 server on a store that 0.16 has written to was not tested, so the
  way back is the snapshot ([operations.md](operations.md#lore-server-backup-and-restore)), without what
  was pushed after it.
- **Stored reports stay valid.** The processor version is unchanged, so nothing is regenerated. New
  reports say `@lore-vcs/sdk 0.16.0`; that is metadata, not part of the report key.
- **Lore CLIs:** Epic asks for clients, programs that link Lore and the Lore *service* to be upgraded
  together. LoreHub does not use the Lore service.

**With Docker Compose**, follow
[Upgrading the Lore server](operations-compose.md#upgrading-the-lore-server) in its order. The snapshot
comes before the checkout changes: with the new `compose.yaml` in place, `./lorehub snapshot-lore`
refuses. `docker compose up -d` switches the server only; the new SDK comes with a new LoreHub image,
through `build.sh` and `./lorehub upgrade`. For this release:

| | Before | After |
|---|---|---|
| Lore image (`net`, `lore`, `edge`) | `loreserver:0.15.0@sha256:b4b52227…` | `loreserver:0.16.0@sha256:7a2fb1ba…` |
| `loreserver --version` in step 4 | `loreserver 0.15.0` | `loreserver 0.16.0` |
| `@lore-vcs/sdk` in step 6 | `0.15.0` | `0.16.0` |
| Processor version (`admin status`) | 11 | 11 |

The new Lore image has the same entry point, ports, volume, environment and `docker.toml` as 0.15's, so
the installed `config/lore/local.toml` stays as it is.

### The image's signature

Epic's release workflow signs the image without a stored key. With [cosign](https://github.com/sigstore/cosign):

```sh
cosign verify ghcr.io/epicgames/lore/loreserver@sha256:7a2fb1ba6e68f4e1a3dff8583aabf9e345d8d535b75e3517f9043af620b9fbe2 \
  --certificate-identity https://github.com/EpicGames/lore/.github/workflows/publish-loreserver-image.yml@refs/tags/v0.16.0 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Verified on 2026-12-23 with cosign 3.1.7: the digest that `compose.yaml` pins was signed by that workflow
for the tag `v0.16.0`. The image's label `com.epicgames.lore.asset.amd64.sha256` equals the digest of
the release's `loreserver-v0.16.0-x86_64-unknown-linux-gnu.tar.gz`.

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
  temporary directory. All 6 refused reports are of this kind. (Fixed since, in #72.)

**The Compose upgrade**, run once with the documented commands on a disposable WSL2 Ubuntu 22.04 host
(Docker 29.1.3, Compose 2.40.3, cgroup v1). It started from `main` at `8a0b461` (Lore 0.15), with the
`local` profile and one synthetic repository:

| Check | Result |
|---|---|
| The checkout switched before the snapshot | `snapshot-lore`, `backup --config`, `admin` and `upgrade` refused, no container was touched, and everything worked again on the old checkout |
| Steps 1 to 4: the server | 0.16.0, all services healthy, `admin status` accepted; the web app was away for about 9 seconds |
| SDK 0.15 on the new server, between steps 3 and 5 | the report from before the upgrade opened |
| Steps 5 and 6: LoreHub's image | SDK 0.16.0; a new push got its report, which names `@lore-vcs/sdk 0.16.0` |
| Going back: LoreHub's image | image-only, nothing lost, SDK 0.15.0 |
| Going back: the Lore server | 0.15.0, the branch at the snapshot's head, the report from before the upgrade opened |
| Pushing after going back | works from a new clone and from a working copy that had pushed nothing since the snapshot; refused from the one whose push was lost, on 0.15 alone too |

**Not checked:** the Compose upgrade with the `cloudflare` profile, on cgroup v2 or with a large store;
live tests from a Windows or macOS client; upgrading a real installation.
