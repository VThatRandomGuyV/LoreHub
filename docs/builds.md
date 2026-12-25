# Game builds

LoreHub can build a game from a Lore revision and keep the finished package. An operator opts one repository in; a build then checks out that exact revision, exports the game with the engine the operator installed, and stores the ZIP with its log and SHA-256. The operator starts builds by hand, or lets LoreHub build every new head of a trusted branch it sees ([Automatic builds](#automatic-builds)). Everyone who can read the repository sees its builds in the browser, and can download them if the operator allows it ([Builds in the browser](#builds-in-the-browser)). The operator can also let a repository's owners choose there what is built ([Letting owners set up builds](#letting-owners-set-up-builds)).

Builds are **off** until the API's configuration has a `builds` section, and nothing is built until a repository is configured.

| | Now | Later |
|---|---|---|
| Engines | Godot 4.3 and later (checked with 4.8 and 4.4.1), standard edition. [Unity 6](#unity) as an experiment, only without isolation | Unity in isolation |
| Targets | Godot: Windows x86-64, Linux x86-64 and the [Web](#godot-for-the-web), all from a Linux builder. Unity: Windows x86-64; Linux x86-64 unchecked | |
| Started by | the operator, for a branch's head or a given revision; a new head of a trusted branch, once the operator turns that on; a repository's owner, for a revision of the trusted branch | |
| Seen in | `lorehub-admin`, the revision page and the repository's Builds page | |
| Configured in | `lorehub-admin`; for Godot also the Builds page, by owners of a repository for which the operator [allowed it](#letting-owners-set-up-builds) | |

LoreHub does not run, test or host the finished game. A build succeeds when the engine finished and produced the expected files.

**Building a game runs the project's own code** (editor plugins, tool scripts, import scripts). Opting a repository in means: everyone who can push to it may run code in the engine process. [Security](#security) says what that process can and cannot reach.

## Contents

- [How it works](#how-it-works)
- [With Docker Compose](#with-docker-compose)
- [For development](#for-development)
- [Configurations and builds](#configurations-and-builds)
- [Automatic builds](#automatic-builds)
- [Last successful build](#last-successful-build)
- [Builds in the browser](#builds-in-the-browser)
- [Letting owners set up builds](#letting-owners-set-up-builds)
- [States and failures](#states-and-failures)
- [Checkout](#checkout)
- [Engine process](#engine-process)
- [Engines](#engines)
- [Godot](#godot)
- [Godot for the Web](#godot-for-the-web)
- [Unity](#unity) (experimental)
- [Builder](#builder)
- [Builder configuration](#builder-configuration)
- [Builder protocol](#builder-protocol)
- [Files](#files)
- [Logs](#logs)
- [Disk use](#disk-use)
- [Security](#security)
- [Measurements](#measurements)
- [Limitations](#limitations)
- [Tests](#tests)

## How it works

```text
 API  ── queue, records, logs, packages (jobs.db and the builds directory)
  ▲
  │  builder listener, 127.0.0.1:4303: claim, heartbeat, log, package, result
  ▼
 builder  ── holds the builder token and a read-only Lore token; never runs project code
  │  1. checks the revision out in a private directory
  │  2. moves it into the exchange directory, a new one for every build
  ▼  3. asks for the build over a local socket
 engine process  ── no credential, no network, gone after every build
     runs the engine, packs its output, leaves package.zip in the exchange directory
```

Builds share the job store's file with report processing and nothing else. A failed report does not stop a build, and a build is never part of a report.

A build's identity is the Lore server, the repository **id**, the revision hash and the recipe (engine and exact version, project directory, target, options, and the version of LoreHub's own build commands). At most one build of an identity is queued or running. Each run is a record of its own, so history stays as it was.

The shared parts (queue, protocol, checkout, isolation, logs, packages, retention) know nothing about engines. An engine is one entry in [`recipe.ts`](../packages/builds/src/recipe.ts) (which versions and options a recipe accepts) and one adapter in the builder ([`godot.ts`](../apps/builder/src/godot.ts), [`unity.ts`](../apps/builder/src/unity.ts)) that finds the installed engine and runs its commands.

## With Docker Compose

For an installation made as in [operations-compose.md](operations-compose.md), as root in its checkout. Both containers run as host UID and GID 10007, which nobody else on the host may have (`getent passwd 10007; getent group 10007` prints nothing). [`compose.builds.yaml`](../compose.builds.yaml) is a project of its own (`lorehub-builds`) with two containers, `builder` and `engine`. `compose.yaml` and `./lorehub` don't change.

```sh
. ./.env; R=$LOREHUB_ROOT
```

1. **Engines.** Put each Godot version in its own directory under `$R/engines`: the Linux x86-64 editor and the unpacked export templates of the same version, both from godotengine.org (the `.tpz` is a ZIP; its `templates` folder is the one meant). Of the templates, `version.txt` and one file per target are used: `windows_release_x86_64.exe`, `linux_release.x86_64`, and for the Web `web_nothreads_release.zip` ([others](#godot-for-the-web) for games with threads or extensions). LoreHub ships no engine.

   ```text
   $R/engines/engines.json
   $R/engines/godot-4.8/godot
   $R/engines/godot-4.8/templates/version.txt, windows_release_x86_64.exe, linux_release.x86_64, web_nothreads_release.zip
   ```

   `engines.json` ([Engines](#engines)), readable by everyone, like the rest of the directory (`chmod -R a+rX "$R/engines"`):

   ```json
   { "godot": { "4.8": { "editor": "godot-4.8/godot", "templates": "godot-4.8/templates" } } }
   ```

2. **Directories, configuration and the builder's own Lore token**, which can only read:

   ```sh
   install -d -m 0750 -o 0 -g 10007 "$R/config/builder"
   install -d -m 0700 -o 10007 -g 10007 "$R/secrets/builder" "$R/data/builder" "$R/data/builder/work" "$R/data/builder/work/exchange"
   install -m 0640 -o 0 -g 10007 deploy/container/config/builder.config.json "$R/config/builder/builder.config.json"
   docker run --rm --network none -u 0 --entrypoint node -v "$R/secrets:/secrets" "$LOREHUB_IMAGE" \
     --experimental-strip-types --no-warnings scripts/ops/lore-token.ts mint /secrets/issuer/issuer-key.pem \
     --issuer http://127.0.0.1:41340 --audience lore --days 90 \
     --subject lorehub-builder --actions read --out /secrets/builder/lore.token --owner 10007:10007
   ```

3. **Turn builds on in the API.** Add this to `$R/config/api/lorehub.config.json`, then `docker compose restart api`:

   ```json
   "builds": { "dir": "/var/lib/lorehub/builds" }
   ```

4. **Register the builder.** Its token is shown once; this stores it without showing it:

   ```sh
   ./lorehub admin runner add builder-1 --servers main --kind builds |
     (umask 077; sed -n 's/^ *"token": "\([0-9a-f]*\)".*/\1/p' > "$R/secrets/builder/builder.token")
   chown 10007:10007 "$R/secrets/builder/builder.token"
   ```

5. **Start both containers**, then opt a repository in ([Configurations and builds](#configurations-and-builds)):

   ```sh
   docker compose -f compose.builds.yaml up -d
   docker compose -f compose.builds.yaml logs builder    # "ready to build with godot 4.8"
   ```

`LOREHUB_BUILD_MEMORY` (default `4g`) and `LOREHUB_BUILD_CPUS` (default `4`) in `.env` limit the engine container.

- **After an upgrade** of the LoreHub image: `docker compose -f compose.builds.yaml up -d`. Do this before you configure a target that the older version didn't have: a builder still running it can't read such a build, which then ends as `builder_lost`.
- **After `net` was recreated** (a Lore image change), or whenever the builder can't reach the API although it runs: `docker compose -f compose.builds.yaml up -d --force-recreate builder`. It joins the network namespace of the `net` container that existed when it was made.
- **After changing the engines**: `docker compose -f compose.builds.yaml restart engine`.
- **A builder that needs an operator** (a refused token, for example) stays up, unhealthy and doing nothing, like the API and the runner ([held services](operations-compose.md#the-entry-point-wrapper-and-held-services)). Its log says why. Restart the container once that is fixed.

## For development

One machine, Lore without sign-in, the API from a checkout. The engine then runs **as you, without isolation**: only build projects whose code you would run yourself.

1. Add `"builds": {}` to `lorehub.config.json` (it needs a `processing` section) and restart the API.
2. Copy [`builder.config.example.json`](../apps/builder/builder.config.example.json) to `builder.config.json` and [`engines.example.json`](../apps/builder/engines.example.json) to `engines.json`, and set the paths.
3. `npm run admin -- runner add builder-1 --servers local --kind builds`, and put the token in `builder.token` (0600).
4. `LOREHUB_BUILDER_CONFIG=builder.config.json npm run builder`

## Configurations and builds

All commands go through `lorehub-admin` (`npm run admin --`, or `./lorehub admin` with Compose).

```sh
lorehub-admin build configure main orbit --engine godot --engine-version 4.8 --project-dir game
lorehub-admin build configure main orbit --engine godot --engine-version 4.8 --project-dir game --platform linux-x86_64
lorehub-admin build configure main orbit --engine godot --engine-version 4.8 --project-dir game --platform web
lorehub-admin build automatic 1 on              # build new heads of the trusted branch; off by default
lorehub-admin build run 1                       # the head of the trusted branch
lorehub-admin build run 1 --revision <hash>     # one immutable revision
lorehub-admin build list
lorehub-admin build show 3                      # state, times, failure, checksum, packagePath
lorehub-admin build log 3
lorehub-admin build cancel 3
lorehub-admin build retry 3
lorehub-admin build configurations
lorehub-admin build remove 1
lorehub-admin build allow main orbit            # owners may set up targets in the browser; see below
```

`build configure` is the opt-in. It fixes one target:

| Flag | Default | |
|---|---|---|
| `--engine`, `--engine-version` | required | `godot` or [`unity`](#unity), and an exact release as the engine names it (`4.8`, `4.4.1`; `6000.3.19f1`). It must be installed on the builder. |
| `--platform` | `windows-x86_64` | or `linux-x86_64`, or `web` (Godot only) |
| `--project-dir` | the repository's root | The engine project's directory. |
| `--preset` | see [Godot](#godot) | A Godot export preset, by name. |
| `--profile` | the project's own build settings | A Unity build profile, as its path in the project: `Assets/Settings/Build Profiles/Windows.asset`. |
| `--branch` | the repository's default branch | The branch the operator trusts. `build run` without `--revision` takes its head. |
| `--name` | the platform | Part of the package's file name. The same name for the same repository changes that configuration, but not whether it builds automatically. |
| `--timeout-minutes` | 60 | Up to 720, for the whole build. |

A configuration belongs to the repository's **id**. If the repository is deleted and another one is made under its name, the new one was never opted in. Enrolling a repository in automatic report discovery never turns builds on. There is no way to add a command, a flag or an environment variable: the commands are LoreHub's.

`--revision` takes any revision of the repository, whatever its branch: by naming it you vouch for its code.

`build run` returns the existing build when the same revision and recipe is queued, running, or built with its package still kept. If that build was waiting because of an [automatic](#automatic-builds) request, it is now yours: a newer head no longer skips it. `build retry` builds an ended build's revision again, with its configuration as it is now. `build remove` stops new builds, cancels waiting and running ones, and makes the configuration's packages the first to be removed when room is needed.

`build show` prints the package's path on the API's disk (in Compose, under `$LOREHUB_ROOT/data/lorehub`). That works whether or not [downloads in the browser](#downloads) are on.

## Automatic builds

```sh
lorehub-admin build automatic 1 on
lorehub-admin build configurations     # automatic, head, lastCheck, lastSuccessfulBuildId
lorehub-admin build automatic 1 off
```

The switch belongs to one configuration and is **off** until the operator turns it on, for new configurations and for those that existed before LoreHub had it. With it on, everyone who can push to the trusted branch starts builds, and so runs code in the [engine process](#engine-process), without asking anybody.

**Finding new heads.** About once a minute, the API asks the Lore server where the trusted branch is. Turning the switch on asks at once and builds the present head, never older revisions. Reports have nothing to do with it: their [discovery](discovery.md) may be off, not follow the repository, or fail.

The question is about the repository's id. A renamed repository is still followed. If the id is gone, another repository has its name, the branch is missing or Lore doesn't answer, nothing is recorded or queued. `lastCheck.code` in `build configurations` says why, `lorehub-admin status` prints it, and the next check tries again.

**One build per head.** A branch that is at another revision than at the last check has a new head. LoreHub records it and, in the same transaction, decides on its build: one with the same revision and recipe that is queued, running, or built with its package still kept is reused, otherwise one is queued. After that, the head is settled. More checks, a restart, a failed or cancelled build, another recipe, or turning the switch off and on don't queue it again. Use `build run` or `build retry` for that.

- **A branch moved back** to an older revision has a new head too. If that revision's package is still there, nothing needs to be built.
- **Another trusted branch** (`build configure` with another `--branch`): its head is new if it is at another revision.
- **Pushes between two checks** are not all seen. If three revisions arrive within a minute, only the last one is built, and the others have no record. To build one of them, name it: `build run 1 --revision <hash>`.

**A newer head goes first.** When a new head is found, the configuration's automatic builds that still wait end as `skipped`, and `summary` names the revision that replaced them. These stay:

- a running build, which finishes;
- a build the operator asked for, with `build run` or `build retry`, also if it was queued automatically before that;
- a build that another configuration's newest head waits for ([Configurations that share builds](#configurations-that-share-builds)).

A build that [lost its builder](#builder) is queued again once, as always. An automatic one is not if its branch has moved on by then.

**Turning it off** ends the checks. A build that waits already stays in the queue; `build cancel` removes it.

**Existing installations.** The first start with this version changes the job store (migration 9), and older versions can't open it afterwards: [back it up](operations.md#backup-and-restore) first. Every configuration stays manual, and keeps the package it had protected.

**The first Web target** needs a backup of the job store too. LoreHub versions without Web builds refuse to start with a store that has one ("the platform must be one of …"), also after `build remove`, because its builds stay in the list. To go back to such a version, restore that backup.

### Configurations that share builds

Two configurations of a repository with the same recipe, for `main` and `release` for example, share the build of a revision both have. A success counts for both, whichever of them it was started for, and each keeps its own [last successful build](#last-successful-build). When one of them is removed:

- A build that was stopped by that, and that the other one's newest head needs, is queued again for the other one at the next check. One that somebody had cancelled is not.
- A build that waited only for the removed one's head is skipped.

## Last successful build

Each configuration has one build whose package is never removed, `lastSuccessfulBuildId` in `build configurations`:

- **With automatic builds**, it is the success of the newest head that has one. The order is the one in which the heads were seen, not the one in which builds finished: an older revision that finishes later, or is retried, doesn't take its place. Nor does a build of a revision that was never seen as a head; it is in the list like any other. After a branch was moved back, the revision it moved back to counts as the newest.
- **Without**, it is the one that finished last. If automatic builds were on before, an older head still doesn't replace a newer one.
- **When the switch is turned**, it stays what it is until the next one qualifies. The first automatic build that fails therefore costs nothing.

A failed, cancelled or skipped build never changes it, and a new one takes over only after its package has been stored. If its file is missing on the disk, the next best package that is there is protected meanwhile.

## Builds in the browser

Everyone who can read a repository sees its builds, in every sign-in mode. A repository without builds shows nothing about them.

![The Builds page: the last successful package of each target, and the newest build, which failed](images/builds/builds.png)

**The Builds page** (`/<server>/<repository>/builds`, the Builds tab) starts with one card per target: its [last successful build](#last-successful-build), with revision, age, size, SHA-256 and download. If a newer build failed or still runs, the card says so separately; the good package stays where it is. Below are all builds, 20 to a page, those of removed targets included. A successful build whose package is gone says "Package expired" (removed to make room, [Disk use](#disk-use)) or "Package file missing" (it should be there and isn't).

**The revision page** has one line per target: state, duration, download and log. If the revision was built both with the target's present settings and with earlier ones, the line shows the build with the present ones. It appears whether or not the revision has a report. A failed build also shows the reason, the lines that matter, and:

- **the last successful build before it**, with its package, and the revisions since. LoreHub looks for the nearest successful revision by following first parents through Lore, through at most 1,000 revisions, this one included. It lists the newest 50 of the revisions in between.
- If the last successful build is **not in this revision's history** (another branch, or a branch that was moved), the page says so and lists nothing. It also says so when the history could not be followed to its start.
- If what the target builds was changed in the meantime, the page says that the cause may not be in these revisions.

### After a target was changed

The operator can change what a target builds, from Linux to Windows for example (`build configure` with the same name), and [allowed owners](#letting-owners-set-up-builds) its engine version, directory and preset. Its earlier packages stay, with everything that applies to them: the last successful one is still protected, and the others expire as before.

![A revision built for Linux, on a target that now builds Windows](images/builds/earlier-settings.png)

- **Every build shows the platform and engine it was made with**, never the target's present ones. The download button of such a build names the platform ("Download for Linux").
- **A build made with other settings than the target has now says so**: "Made with this target's earlier settings. It now builds Windows · Godot 4.8." This is also the case if only the project directory or the preset changed.
- **Owners get "Build with current settings"** next to the old package. Once that is queued, the revision page shows the new build; the old package is then in the list of all builds, for as long as it is kept. The new one becomes the last successful build by the [usual rules](#last-successful-build).
- **After the target is set back**, the revision page shows the old package again, and nothing needs to be built. The card on the Builds page keeps its last successful build, now the one marked as made with earlier settings, until the next success.

### While a page is open

Pages with a waiting or running build ask again every 5 seconds, and the Builds page of an automatic target every 30. That reads LoreHub's own records only, never Lore.

### Downloads

Off by default. The operator turns them on for the whole installation and restarts the API:

```json
"builds": { "dir": "/var/lib/lorehub/builds", "downloads": true }
```

With downloads off, the pages still show size and SHA-256. `build show` prints the package's path either way.

- **Who may download**: whoever may read the repository at that moment, readers of a [community](access-control.md#community-visibility) repository included. Every request is checked against the repository's id. A link that was passed on is of no use to anybody else. Turning on downloads for a community repository gives its packages to everyone who can sign in.
- **During a download** access is not checked again: one that has started finishes.
- **What is sent**: the stored ZIP, streamed from the disk, with `Cache-Control: no-store`. Compare its SHA-256 with the one shown. LoreHub does not scan or sign packages.
- **An interrupted download starts over**: parts of a package can't be requested.

**Before turning it on**, consider:

- **Bandwidth.** Each download takes the full package from the server's upload link. Twenty players of a 500 MB game are 10 GB; at 20 Mbit/s that is more than an hour, during which the pages are slower too. LoreHub sets no limit on download speed or on how many run at once.
- **The provider in front.** Behind Cloudflare, every byte also goes through Cloudflare's network. Its [service-specific terms](https://www.cloudflare.com/service-specific-terms-application-services/) (CDN section) let it limit a site that serves "a disproportionate percentage of pictures, audio files, or other large files". They name no number, and don't say how that applies to a tunnel. A few private playtests are a different matter from publishing a game: use a store page or a file host for that. Other providers have rules of their own.
- **Storage.** Downloads need no extra disk space. How long packages stay is set by `keepPackages` and `maxStoredMiB`; the Builds page shows both numbers to its readers.

### What owners can do

An [owner](access-control.md#owners-and-collaborators) of the repository gets these buttons. Everybody else, and everyone in development mode, only reads.

| | |
|---|---|
| **Build**, **Build newest revision** | Builds this revision, or the trusted branch's head now, for one target. If that is waiting, running, or built with its package still kept, nothing new is queued. |
| **Build again** | For an ended build without a package: builds its revision with the target as it is configured now. |
| **Build with current settings** | For a build made with [earlier settings](#after-a-target-was-changed), whether or not its package is kept. If the revision is already waiting, running or built with the present settings, nothing new is queued. |
| **Cancel** | Stops a waiting or running build of the repository, whoever started it. |

Before anything is queued, LoreHub asks Lore where the trusted branch is and follows its first parents. The revision must be among the newest 1,000 on that line, the head included, and the person must still be an owner once Lore has answered. If any of this can't be shown, nothing is queued. So an owner can't have code built that the operator's choice of branch doesn't cover. A revision that came in through a merge is not on that line: build the merge, or ask the operator, who can name any revision.

Owners add and change targets only where the operator [allowed it](#letting-owners-set-up-builds). The trusted branch, time limits, automatic builds, removing a target and retention always stay with the operator. There is no limit on how often an owner builds, apart from one build per revision and recipe at a time and `limits.concurrent`. The API's log says who started or stopped a build; the build's record does not.

## Letting owners set up builds

```sh
lorehub-admin build allow main orbit                                  # every platform, the default branch, 60 minutes, by hand
lorehub-admin build allow main orbit --platforms windows-x86_64,web --branch main --timeout-minutes 30 --automatic
lorehub-admin build configurations                                    # permissions, and ownersCanChange for each configuration
lorehub-admin build disallow main orbit
```

With `build allow`, the operator lets the [owners](access-control.md#owners-and-collaborators) of one repository add Godot build targets on the Builds page and change them, without a command for each. It never covers [Unity](#where-it-can-run). No repository is allowed until then. Development mode has no owners, so there it has no effect.

![The form for a new target on the Builds page](images/builds/owner-setup.png)

| The operator decides, with `build allow` | An owner chooses, for each target |
|---|---|
| the repository, by its **id** | one of the allowed platforms (new targets only) |
| the trusted branch (default: the repository's default branch) | the Godot version, from those on connected builders that may build this repository |
| the platforms (default: all that LoreHub has now) | the project directory |
| the time limit of a build (default: 60 minutes) | an export preset, if they want a certain one |
| whether targets that owners add build every new head (`--automatic`; default: no) | |

**What you give away.** Owners can have any directory of the trusted branch built, with any preset it has, by any engine version you installed on a builder. That runs the same code as before, with the same [isolation](#security): whatever is on the trusted branch. With `--automatic`, everyone who can push to that branch starts builds, as described under [Automatic builds](#automatic-builds). Each target also keeps packages of its own ([Disk use](#disk-use)).

**A new target** is named after its platform, and there can be one for each. LoreHub doesn't look whether the directory exists; the first build says so if it doesn't. Without `--automatic`, nothing is built until somebody asks. With it, the present head is built at once and every new one from then on.

**A changed target** keeps its name, branch, time limit, automatic switch, builds and packages. What happens to its earlier packages is under [After a target was changed](#after-a-target-was-changed). Saving builds nothing, also with automatic builds: the new settings apply from the next build.

**Targets that you made** with `build configure` can be changed by owners only if there is no doubt that the permission is about them:

- the target has the permission's repository id, branch, engine, time limit and one of its platforms, and it is the only one that has;
- if it builds automatically, the permission has `--automatic`;
- it doesn't carry the name of another platform.

All others stay yours: the page shows them to owners without the button and says that only an administrator can change them. They also stand in the way of a new target if they have its name, or build the same platform from the same branch, whatever their time limit. Nothing an owner does replaces or removes a target.

**Which versions there are.** A builder counts as connected if it asked for work within the last 30 seconds or is building. One that you revoke (`runner revoke`) stops counting at once, also while its build still runs and after a restart of the API; a version that another connected builder has stays available. If a builder starts while the form is open, "Refresh versions" finds it: what was typed and the chosen version stay.

**When it is refused.** Everything is checked when the owner saves: that they still own the repository, the permission, the platform, that a connected builder has the version (also if it wasn't changed), and that neither the permission nor any target of the repository has changed since they opened the form. If one of these fails, nothing is saved and the page says which.

**Changing or ending the permission.** Another `build allow` replaces the first one completely, so name every flag again. `build disallow` also takes the repository's id, and works if the repository is gone or Lore doesn't answer. Neither changes a target:

- After `build disallow`, the targets that owners added stay and automatic ones go on building. Use `build automatic <id> off` or `build remove <id>` for those you don't want.
- After `build allow` with another branch or time limit, existing targets no longer match and are yours to change. A target can then be added for the new branch only if the platform's name is free.

If a repository is deleted and another one is made under its name, the new one's owners are not allowed anything.

Removing a target, its branch, its time limit and its automatic switch are the operator's, also for targets that owners added. The API's log says which owner added or changed a target; the target does not.

**Existing installations.** The first start with this version changes the job store (migration 10), and older versions can't open it afterwards: [back it up](operations.md#backup-and-restore) first. No configuration changes, and no repository is allowed.

## States and failures

`queued` → `running` → `succeeded`, `failed` or `cancelled`. An automatic build can also go from `queued` to `skipped` ([why](#automatic-builds)). While a build is queued, `waiting` says why: `queued` (its turn will come) or `no_builder` (no connected builder has this engine version and may build this repository). While it runs, `phase` is the step: `checkout`, `import`, `export`, `package`, `upload`.

A failure has a code, one sentence that explains it, and `summary`: the lines that matter from the engine, bounded and as plain text.

| Code | Meaning |
|---|---|
| `script_errors` | The game's scripts don't compile. `summary` lists file, line and message. |
| `project_not_found`, `preset_not_found` | The project directory, or the export preset or build profile, isn't in this revision or is for another platform. `summary` says what is there. |
| `engine_version_mismatch` | Godot: a project saved by a newer minor version. Unity: by any other version. |
| `unsupported_project` | A C# or Godot 3 project; a Unity project with IL2CPP or with settings saved as binary. |
| `scenes_missing` | Unity: no scene is enabled, or an enabled one isn't in this revision. |
| `packages_unavailable` | Unity: packages the project needs can't be had. `summary` names them and says why. |
| `engine_not_installed` | The version, its export templates (Godot) or its platform module (Unity) is missing on the builder. |
| `engine_not_licensed` | Unity found no valid [license](#your-license) on the builder. |
| `engine_failed`, `output_missing` | The engine stopped with an error (also: killed for using too much memory), or ended without a game that can start. |
| `revision_not_found`, `checkout_failed`, `checkout_too_large`, `unsupported_content` | The [checkout](#checkout). |
| `timeout`, `disk_full`, `output_too_large`, `storage_full` | Limits. |
| `sandbox_failed` | The engine process ended before the build did. |
| `builder_lost` | The builder stopped responding. LoreHub queues such a build again, once. |
| `internal_error` | A fault in LoreHub; the builder's log has the details. |

No other failure is retried by itself. A failed build never touches the packages of earlier ones.

## Checkout

The builder asks Lore for the repository by id and the revision by its full hash, never for a name or a branch, so it can't get another repository's files or a newer revision's. There is no clone: the SDK reads through an in-memory store and checks every piece of content against its hash. The checkout holds the revision's files, empty directories and executable bits, and no `.lore` directory or credential.

It is complete or it fails. A link to another repository, a name the builder's system can't store, two names that differ only in case on Windows, or more than the configured size are errors that name the path. Nothing is left out quietly.

It runs in a child process that gets the Lore token over its IPC channel and has ended before the engine starts.

## Engine process

`apps/builder/src/engine-main.ts` is the only part that runs project code. With `sandbox.kind: "socket"` it runs in the `engine` container and listens on a socket in the exchange directory; with `"none"` the builder starts it as a child.

It serves one build, and ends when the builder closes the connection. It is the container's first process, so everything else in the container ends with it, and nothing in there can stop or kill it. Docker then starts the container again, with a new `/tmp`. The builder claims a build only once an engine process is ready for it.

**Every build gets a new exchange directory.** The builder renames the used one before it closes the connection and puts an empty one in its place. A container is bound to the directory that is there when it starts, so only one started after the build can answer in the new directory. Should a project still find a way to keep its container from ending, it sees the old directory only. The builder then claims no build and says so in its log, until `docker compose -f compose.builds.yaml restart engine` ends that container. The old directory is deleted once a new engine process has answered.

With `"none"`, the builder tells the engine process where the new directory is, so the used one is not renamed: Windows refuses that while a program still uses it. What can't be deleted yet doesn't keep the builder from its next build. It says so once in its log and tries again after each build.

The engine gets a home directory and a temporary directory of its own per build, and an environment with `PATH`, `LANG` and `TZ` only.

What comes back over the socket is untrusted: anything but a well-formed message ends the connection and fails the build. The builder opens the package without following links and accepts only a regular file.

## Engines

`engines.json` names what is installed, by engine and exact version, with paths relative to the file:

```json
{
  "godot": {
    "4.8": { "editor": "godot-4.8/godot", "templates": "godot-4.8/templates" },
    "4.4.1": { "editor": "godot-4.4.1/godot", "templates": "godot-4.4.1/templates" }
  }
}
```

The engine process checks each entry at its start: the editor runs, reports this version, and the templates are for it. An entry that fails is named in its log and left out; the others still build. Entries for Unity look [different](#setting-it-up) and count in development mode only.

## Godot

```text
godot --headless --path <project> --import
godot --headless --path <project> --export-release <preset> <output>/<game>.exe
```

- **Preset.** `--preset` names one of the project's export presets. Without it, the first x86-64 preset for the platform in `export_presets.cfg` is used; if there is none, a plain one that exports every resource. The preset's own export path is not used.
- **Script errors fail the build.** Godot exports a game whose scripts don't compile, prints the errors and exits with 0. LoreHub fails such a build. It counts only errors of the export step, which reports the scripts the game uses.
- **Other engine errors** (a missing texture, a broken import) don't fail a build that still produced a game. They are counted (`warnings`) and are in the log.
- **Versions.** A project last saved by a newer Godot minor version is refused, because Godot opens it without complaint and may lose data. An older project is built and a line in its log says so.
- **Not supported:** C# projects (Godot's .NET edition), encrypted packs (Godot keeps their key outside the project), code signing, and 32-bit or ARM targets.

## Godot for the Web

```text
godot --headless --path <project> --export-release <preset> <output>/index.html
```

The package is a ZIP with `index.html` at its root and everything the game needs beside it, ready to be unpacked on a web server or uploaded to a site such as itch.io. Godot names the other files after the page, so don't rename them. LoreHub doesn't host or show the game: opening `index.html` from the disk doesn't start it either, it must come from a web server.

**Preset.** As for the desktop: `--preset`, else the project's first Web preset, else a plain one with Godot's defaults, which is without threads. The preset's options apply (threads, extensions, PWA, icons, texture formats, HTML shell and head). Its own export path is not used: the page is always `index.html`.

**Templates.** The preset's options decide which file the builder needs from the export templates. A build that lacks it fails with `engine_not_installed` and names it.

| Thread Support | Extensions Support | Template |
|---|---|---|
| off (Godot's default) | off | `web_nothreads_release.zip` |
| on | off | `web_release.zip` |
| off | on | `web_dlink_nothreads_release.zip` |
| on | on | `web_dlink_release.zip` |

A project can bring its own (`custom_template/release` with a `res://` path); one outside the project isn't there on the builder.

**What is checked** before a package is stored, because Godot's exit code doesn't cover it:

- `index.html`, `index.js`, `index.wasm`, `index.pck` and `index.audio.worklet.js` are there and not empty, `index.side.wasm` with Extensions Support, and the manifest, service worker and offline page with the PWA option;
- the `.wasm` and `.pck` files start as such files do;
- `index.html` loads, sets up and starts the engine (below).

If any of this is wrong, the build fails with `output_missing`. Scripts that don't compile fail it as for every target.

**Custom HTML shells.** Godot's own page always passes. A shell of the project's own has to do what Godot [documents](https://docs.godotengine.org/en/stable/tutorials/platform/web/customizing_html5_shell.html), in the page itself:

1. include the engine's script as an element: `<script src="$GODOT_URL"></script>`;
2. have the export's settings, `$GODOT_CONFIG`, or name the exported files (`index.wasm`, `index.pck`) in its script;
3. create the engine with `new Engine(…)` and call its `startGame()` or `start()`, in a script or in an attribute such as `onclick`.

Only what a browser would run counts. An element or a line that is commented out, in a `<template>` or in a string does not.

**What this can't tell you.** LoreHub reads the page and never runs it. So:

- **A page can pass and still not start the game**: its script has an error, starts the engine before the engine's script is there or under a condition that never comes true, or changes the settings to wrong ones. The same goes for an error in the game itself. Such a build counts as successful: it becomes the [last successful build](#last-successful-build), and older packages can expire for it. Open the first package of a new or changed shell in a browser before you rely on it.
- **A shell can work and still be refused**, if it does one of the three steps another way: it adds the engine's script by code, for example, or starts the engine from a script file elsewhere. Put these steps in the page.

### Hosting a Web build

A line near the end of the build's log, "Hosting: …", says which of these two the game is.

| | Without threads | With threads |
|---|---|---|
| Web server | any | must send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` |
| HTTPS | not needed to start; some browser features ask for it | required, except on `localhost` |
| itch.io | works as it is | turn on [SharedArrayBuffer support](https://itch.io/t/2025776/experimental-sharedarraybuffer-support) in the project's embed options |
| If that is missing | | the page stays on "The following features required to run Godot projects on the Web are missing" |

- **Prefer no threads** unless the game needs them. That is Godot's [advice](https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_web.html) too, as such a game runs in more places. Sound then has limits, such as no audio effects.
- **Extensions Support**: Godot's documentation asks for the same two headers, and LoreHub's log repeats that. Each GDExtension also needs a library built for the Web.
- **PWA with threads**: Godot's service worker can add the headers itself on a server that doesn't send them. When we checked with Chrome, the game started only after the first visit's page was reloaded once. Real headers avoid that.
- **File types**: `.wasm` should be sent as `application/wasm`. Compressing `.wasm` and `.pck` makes the download much smaller.
- **Browsers** need WebGL 2. Godot uses its Compatibility renderer on the Web, whatever the project uses on the desktop.
- **itch.io** [limits](https://itch.io/docs/creators/html5) an uploaded ZIP to 1,000 files, 500 MB unpacked, and 200 MB for one file. LoreHub doesn't check that; the log says how large the package is unpacked.

To try a package on your own computer, unpack it and run Godot's test server ([`serve.py`](https://raw.githubusercontent.com/godotengine/godot/master/platform/web/serve.py)) in its directory: `python serve.py --root .`. It sends both headers.

## Unity

**Experimental, and only for a builder in [development mode](#for-development).** Unity then runs as you: without isolation, with your files, your network and your Unity license. Use it for projects whose code you would run yourself, and read [Your license](#your-license) first. There is no isolated way to run it yet, and LoreHub never picks the one without isolation by itself.

```text
Unity -batchmode -nographics -quit -projectPath <project> -buildTarget win64 -buildWindows64Player <output>/<game>.exe -logFile -
Unity -batchmode -nographics -quit -projectPath <project> -activeBuildProfile <profile> -build <output>/<game>.exe -logFile -
```

The first command builds with the project's own settings, the second with a build profile. Both are Unity's own: LoreHub adds no script to the project.

| | |
|---|---|
| **Demonstrated** | Unity 6000.3.19f1 on Windows 11 with a Personal license, building for Windows x86-64 (Mono): with the project's settings, with a build profile, and with a profile that compresses the data. From a Lore revision to a package that was downloaded and started. Failed and cancelled builds, which left the packages before them. [Builds beside an open editor](#beside-your-open-editor), whichever started first, that finished, were cancelled or reached the time limit. The projects were small and synthetic. |
| **Experimental** | All of it. Not checked with a real editor: builds for Linux x86-64, other Unity 6 versions, and real game projects. The log of a Linux build says so. |
| **Not supported** | The Web, macOS, mobile and server targets, IL2CPP, 32-bit and ARM, Unity before version 6, alpha, beta and China releases, signing, a project's own build scripts, Unity version upgrades. Owners of a repository can't set Unity up. Nothing is cached between builds. |
| **Blocked** | Unity on a Linux builder, isolated or not: the Linux editor starts there without privileges or network and then stops, because it finds no license. Unity supports containers from 6000.7 on, with a floating license, which Unity Personal can't have. Whether a Personal license may be used for automatic builds at all is a question for Unity. |

### Setting it up

1. A builder [for development](#for-development), on the computer where you use Unity. Give it an engines file with Unity only, and limit it to the repositories you trust: `runner add unity-1 --servers local --repositories <id> --kind builds`. Your isolated builder for Godot stays as it is.
2. In Unity Hub, install the exact version the project is saved with, with Windows Build Support (Mono) or Linux Build Support (Mono).
3. Add it to `engines.json`:

   ```json
   {
     "unity": {
       "6000.3.19f1": {
         "editor": "C:/Program Files/Unity/Hub/Editor/6000.3.19f1/Editor/Unity.exe",
         "license": "C:/Users/<you>/AppData/Local/Unity/licenses",
         "experimental": true
       }
     }
   }
   ```

   `experimental` must be `true`; it says that you have read this section. `license` is the directory where Unity Hub put your license. On Windows it is required, and must be `AppData/Local/Unity/licenses` of the user the builder runs as: it says which user's license Unity finds. On Linux the editor is `…/Editor/Unity` and the directory `~/.config/unity3d/Unity/licenses`.
4. Configure a target. That is always the operator's command:

   ```sh
   lorehub-admin build configure local jam --engine unity --engine-version 6000.3.19f1 --project-dir game
   lorehub-admin build configure local jam --engine unity --engine-version 6000.3.19f1 --project-dir game --name demo --profile "Assets/Settings/Build Profiles/Windows.asset"
   ```

[Back up the job store](operations.md#backup-and-restore) before the first Unity target. LoreHub versions without Unity refuse to start with a store that has one ("the engine must be one of …"), also after `build remove`. To go back to such a version, restore that backup. Without a Unity target you can go back and forth. A builder that is older than the API ignores the `unity` entry and builds Godot games as before.

### Your license

A build in development mode is the project's code running as you. Editor scripts, packages and build callbacks in the repository all run. So whoever can push to the branch can:

- **use, read, copy, change or delete your Unity license.** Unity finds it where it always is: on Windows it is started with your real user directory, on Linux your licenses directory appears in the build's home as a link. LoreHub makes no copy;
- do the same with everything else your user can reach: files, saved sign-ins, the network, the builder's token and its Lore token.

**Leaving `license` out is no protection.** On Windows, the builder then doesn't offer Unity. On Linux it does, and the build may still get a license while another Unity of the same user is open, as was seen on Windows: Unity runs one licensing process per user and shares it. The code could also just open the directory.

What LoreHub does: it tells Unity where your license is, and nothing more. It doesn't activate or return licenses, ask for a Unity account, or store or change anything of the license, and it doesn't imitate another machine. There is no setting for a license in the isolated setup, and Compose mounts none.

Which plan allows automatic builds is between you and Unity. A Unity seat is for one person on one computer at a time, so a builder on a second computer that works while you use the editor on the first may not be covered.

### Beside your open editor

You can open, use and close the Unity editor while the builder works, on Windows checked with both starting first. A build and your editor never have the same project open: the build has its own checkout.

**They share Unity's licensing process.** Windows has one `Unity.Licensing.Client.exe` per user. Whichever Unity comes first starts it, and it ends by itself once no Unity uses it. So your editor may be using one that a build has started:

- Ending a build, by a cancel, the time limit or a lost connection, spares this process, also when [something goes wrong](#when-a-build-cant-be-ended). Your editor keeps its connection to it.
- A build starts it as your editor would: with your user directory, and outside the build's own directories. So it holds nothing that has to be deleted after the build, and finds your license also when the build is gone.

Your own Unity settings are not a build's, though it knows your user directory: the package cache, the sign-ins to package registries, and the Git and .NET settings are in the build's home, as before. Other programs that look for your user directory, a project's own code included, find the real one.

A compiler process that Unity starts (`VBCSCompiler`) can live on for a while after a build and keep a file of it. The rest of that build's directory is deleted at once, and this file after a later build.

### Where it can run

Three things must come together, and nothing falls back from one to another:

- **The target**, which only the operator makes. [Letting owners set up builds](#letting-owners-set-up-builds) is for Godot: with it, owners can't add a Unity target, change one, or turn a Godot target into one. They can start, repeat and cancel the builds of a Unity target you made, as for any target, from its trusted branch.
- **A builder with `sandbox.kind: "none"`.** An isolated engine process doesn't offer Unity, whatever its engines file says, and its log says why. With only isolated builders, a Unity build stays `queued` with `no_builder`.
- **`"experimental": true`** in that builder's engines file.

### What is checked first

Before Unity starts, the build fails if:

- **the version differs** (`engine_version_mismatch`). The project must be saved with exactly the configured version: Unity would otherwise convert it, and could lose data. The builder also asks each editor for its version at its start, and leaves out one that isn't what `engines.json` says;
- **the module is missing** (`engine_not_installed`);
- **the profile can't be used** (`preset_not_found`). `--profile` is a path in the project's `Assets` folder, written with `/` and ending in `.asset`. Anything that leads elsewhere (`..`, a drive, an absolute path, `\`) is refused when you configure the target. In the revision, it must be a file of exactly that name, upper and lower case included, reached without a link, and a profile for the target's platform;
- **the scripting backend isn't Mono** (`unsupported_project`), in the project or in the profile's own Player settings;
- **a scene is missing** (`scenes_missing`): none is enabled, or an enabled one isn't in the revision. Unity itself leaves such a scene out of the game and reports success;
- **the settings are saved as binary** (`unsupported_project`). Unity 6 projects save them as text unless that was changed.

If Unity then fails, the first cause counts: no license (`engine_not_licensed`), packages that can't be had (`packages_unavailable`), scripts that don't compile (`script_errors`), or its last words (`engine_failed`). An export that ends without a complete game is `output_missing`: the program, `UnityPlayer.dll` or `UnityPlayer.so`, `boot.config`, and `globalgamemanagers` or `data.unity3d` must each be a file with something in it.

`Library` and `Temp` directories in the repository are not used, and the folders that Unity names `…_DoNotShip` and `…_BackUpThisFolder_ButDontShipItWithYourGame` don't go into the package.

**Packages.** Unity's package manager fetches what the project needs from the internet in every build. A Git package needs `git` on the builder's `PATH`; packages from private registries were not tried.

**The log and the reason of a failure** leave out Unity's lines about the license and its lines with your computer's name and addresses, because everyone who can read the repository can read both. What the project's own code prints is not filtered beyond the [usual](#logs).

**Unity writes outside the build's directories**, for example a lighting cache under `AppData/LocalLow/Unity`, and on Windows its licensing log and some usage data in your user directory. Builds therefore share them with each other and with your own editor.

## Builder

`apps/builder` claims one build at a time. It asks for work every 5 seconds, sends a heartbeat every 5 seconds while it builds, and holds a build for 60 seconds after its last heartbeat.

- **Cancel and time limit**: the builder ends the connection, and with it the engine process and what that has started. Without isolation on Windows, this takes a few seconds, spares [Unity's licensing process](#beside-your-open-editor), and [can fail](#when-a-build-cant-be-ended). A cancel takes up to one heartbeat to arrive. A running build that was asked to stop, by `build cancel` or `build remove`, never succeeds: if its package has arrived by then, the API deletes it and the build ends as `cancelled`.
- **The API restarts**: running builds keep their builder; it repeats its calls until the API answers.
- **The builder stops** (SIGTERM, SIGINT, or its terminal closes) or dies: its build ends as `builder_lost` once the 60 seconds are over, and is queued again once. A killed builder leaves its lock, as the [report runner](runner.md#the-work-root-and-leftovers) does.
- **Late answers change nothing**: a build belongs to the claim that holds its lease token.

Exit codes are the report runner's: 0 stopped, 1 failed, 2 configuration, 3 refused (token, protocol version, or the work root is in use), 4 an operator must look.

### When a build can't be ended

This is about builders without isolation on Windows. A container ends with everything in it.

To end a build, the builder has Windows PowerShell list what the build has started, and ends all of it except Unity's licensing process. If PowerShell is missing, forbidden, fails, or gives no answer within 15 seconds, nobody can tell which programs belong to the build. The builder then ends **only the engine itself** (Unity or Godot). It never ends the whole tree blindly, because that would take the license from your open editor.

| The builder's log says | What it means | What to do |
|---|---|---|
| `WARNING: …`, saying that not all could be ended or that programs may still run. The reason is in it or in the line before. | The engine has ended, but programs it had started may still run, with your rights. The builder goes on: the next build has a directory of its own. | Look in Task Manager for programs of the build, and end them. Leave `Unity.Licensing.Client.exe` alone while a Unity editor is open. If it happens again, find out why PowerShell doesn't work. |
| `exits: … could not be ended`, with exit code 4 | The engine itself (Unity or Godot), the engine process or the checkout still runs although Windows was told to end it. After a minute at most, the builder stops waiting for it, and it builds nothing beside it. | End it, or restart the computer. Then start the builder again. |

The build itself ends as usual, as `cancelled` for example. Its directory is deleted once nothing uses it any more.

Two things are never noticed: a program whose own parent had already ended when the build was stopped, and what a build leaves running after it has finished by itself.

## Builder configuration

[`builder.config.example.json`](../apps/builder/builder.config.example.json) (development) and [`deploy/container/config/builder.config.json`](../deploy/container/config/builder.config.json) (Compose). Relative paths are relative to the file.

| Setting | Default | |
|---|---|---|
| `api` | required | The API's builder listener, a loopback URL. |
| `tokenFile` | required | The builder token, 0600. |
| `workRoot` | required | The builder's own directory, 0700. The engine process shares one directory in it, `exchange/` in a container, of which every build gets [a new one](#engine-process). |
| `servers` | required | The Lore servers, `[{ "url": "lore://127.0.0.1:41337" }]`. The API sends a server's key, never a URL. |
| `loreAccessTokenFile` | none | A Lore token that may read the repositories to build. |
| `sandbox` | required | `{ "kind": "socket" }`: the engine process runs elsewhere and listens in `exchange/` (not on Windows). `{ "kind": "none", "engines": "engines.json" }`: the builder starts it, for development. |
| `limits.maxCheckoutMiB`, `maxFiles` | 20480, 200000 | One revision. |
| `limits.minFreeMiB` | 10240 | No build is claimed with less free disk space. A running build ends as `disk_full` below 1 GiB. |

**The builder belongs on the API's machine.** LoreHub's builder listener is on that machine's loopback interface only, and it answers only requests for its own address and port. SSH can forward it, but not Lore: a checkout needs QUIC, which runs over UDP, and SSH does not forward UDP. A builder on another machine is therefore not supported yet.

The API's side, in `lorehub.config.json`:

| Setting | Default | |
|---|---|---|
| `builds.dir` | `.lorehub-builds` | Logs and packages; outside the report store. |
| `builds.listen` | `127.0.0.1:4303` | The builder listener, loopback only. |
| `builds.downloads` | `false` | [Downloads](#downloads) in the browser. |
| `builds.limits.concurrent` | 1 | Builds running at once, on all builders together. |
| `builds.limits.maxPackageMiB` | 2048 | One package. |
| `builds.limits.keepPackages` | 5 | Packages kept per configuration. |
| `builds.limits.maxStoredMiB` | 20480 | All packages together. |

## Builder protocol

Version 1, in [`protocol.ts`](../packages/builds/src/protocol.ts). `POST` requests under `/builder/v1/` with the builder's bearer token and `x-lorehub-protocol: 1`:

| Request | |
|---|---|
| `claim` | The builder's servers and installed engines; the answer is a build and its lease token, or 204. |
| `builds/<id>/heartbeat` | Renews the lease, names the phase; the answer says whether to cancel. |
| `builds/<id>/log`, `/package` | One part of at most 256 KiB or 8 MiB, at an offset. A part sent twice is not added twice: 409 `offset` says where to go on. |
| `builds/<id>/result` | Size and SHA-256 of the package. The API compares both with the bytes it has before the build succeeds. The answer says how it ended: `succeeded`, or `cancelled` if that was asked for first. |
| `builds/<id>/failure` | The code and summary. |

A builder is a runner record of kind `builds`. Its token works only on this listener, a report runner's only on theirs. `runner add … --repositories <id,…>` limits a builder to those repositories.

## Files

```text
<builds.dir>/                       0700, the API's
  logs/<build id>.log
  incoming/<build id>.part          a package being received; never offered
  packages/<build id>.zip           a finished package, moved here whole after its checksum matched
```

A package holds exactly what the engine put in its output directory, and Linux programs in it are executable. Its download name is `<repository>-<configuration>-<platform>-<revision>.zip`, without the platform if that is the configuration's name.

At its start the API removes files without a record. A package whose file is missing or has another size is not offered, and `build run` builds it again. Its record stays, so it is offered again once the file is back (for example, when the disk was not mounted).

**Backups.** Build records and configurations are in the job store and its backups. Logs and packages are not backed up: they can be built again. After a restore, the API removes the logs and packages of builds the restored store doesn't know. A restore also brings back the build configurations, the permissions for owners and the waiting builds of its backup, also permissions you have withdrawn since. Automatic builds go on from the heads it knew. Stop the builder first, and look at `build configurations` and `build list` before you start it again.

## Logs

The log of a build has LoreHub's steps with their times and the engine's own output. It is plain text without escape sequences, arrives about once a second, and shows `<project>`, `<output>`, `<editor>`, `<templates>` and, for Unity on Windows, `<user>` instead of the builder's paths. Lines in which [Unity](#what-is-checked-first) names the license or the computer are left out, also of a failure's summary. The browser gets it as plain text that it may not interpret, also while the build runs. At most 4 MiB are kept: a longer log keeps its beginning and its last 512 KiB, and says how much is missing. The logs of the newest 200 builds are kept.

**Paths in the browser.** The builder only replaces the directories it knows, and builders from before the browser showed logs replaced fewer of them. So the API also hides every absolute path in what it sends to the browser, in logs and in failure summaries: `<hidden path>` stands for the path and the rest of its line. This covers records from before an upgrade and builders that were not upgraded, and doesn't depend on `builds.downloads`. Nothing stored is changed: `build log`, `build show` and the files give the operator everything.

A path is recognized by its form (`/opt/…`, `C:\…`, `\\host\…`, `~/…`, `file:/…`), because nobody knows which directories an older builder had. That has two consequences:

- **Too much is hidden** when harmless text looks like a path, such as Godot's node paths (`/root/Main`), and whatever follows a path on its line, such as the reason of an error. The operator's log has it.
- **Something can be missed** if it doesn't look like a path: one that is written without its beginning, that is split over two lines, or that the project's own code prints in another form. Lines of more than 4,000 characters are split by the builder. A directory's name by itself is not recognized either.

## Disk use

- **Packages**: `keepPackages` per configuration and `maxStoredMiB` in total, oldest first. The [last successful](#last-successful-build) package of a configuration in use is **never** removed, whatever has failed since. It counts as one of `keepPackages`: with `1`, a package that isn't the last successful one is removed as soon as it is stored. If a new package doesn't fit without that, its build fails with `storage_full`. Builds that finish at the same time are stored one after the other, each checked against what is there by then. The package before it stays until the new one is published. The API leaves 1 GiB of its disk free.
- **The builder** needs room for one checkout, the engine's import cache and the output. Everything is removed before the next build is claimed.

## Security

Game projects are treated as code, although LoreHub's commands are fixed. In the Compose setup, checked from inside a running build with a project that tried:

| | |
|---|---|
| Network | Only an own, empty loopback interface: LoreHub, Lore, the host and the internet are unreachable. |
| Credentials | None in the container: no token, key, configuration file or Docker socket is mounted or in the environment. |
| Files | Reads the LoreHub image and the engines (both read-only). Writes only to the exchange directory and small temporary file systems. |
| Rights | An own UID, no capabilities, `no-new-privileges`, Docker's seccomp profile. |
| Resources | Memory, CPU, process count and time are limited, and LoreHub gets the CPU first. |
| Afterwards | Nothing it leaves running gets another build or sees its files ([why](#engine-process)). |

Owners can start builds in the browser, but only of what is already on the trusted branch ([What owners can do](#what-owners-can-do)). This runs no code that a push could not run. The same goes for targets they set up where you [allowed it](#letting-owners-set-up-builds): they choose a directory, a preset and an installed engine version, never a branch, a command, a flag or a path outside the repository.

What remains with whoever may push to a trusted branch: they decide what is in the package, so it is as trustworthy as they are. They can use up the build's time, memory and disk space. On a host where a process may trace another one of its user (`kernel.yama.ptrace_scope` 0; Ubuntu sets 1), they can also keep the container from ending, and other builds waiting until you restart it. And Docker shares the host's kernel: a container is not a virtual machine.

The builder holds a Lore token that can read, but it never runs project code. Lore's tokens reach every repository of their server; `runner add --repositories` limits what the builder is given to build, not what its token could read.

`sandbox.kind: "none"` has none of this isolation. It is the only mode that runs [Unity](#unity), where it also exposes [your Unity license](#your-license).

## Measurements

One machine (16 threads, WSL 2, Docker 29.1.3, cgroup v1), 2026-12-23. The project is synthetic and small: 32 files, 3.4 MiB, saved with Godot 4.4.

| Build (in the isolated containers) | Time | Engine memory, peak | Work directory, peak | Package |
|---|---|---|---|---|
| Godot 4.8, Windows | 11 s | 722 MiB | 142 MiB | 37.5 MiB |
| Godot 4.8, Linux | 14 s | 715 MiB | 108 MiB | 30.5 MiB |

The Web was measured without the containers, on Windows 11 with the same kind of project:

| Build | Time | Unpacked | Package |
|---|---|---|---|
| Godot 4.8, Web | 9 s | 31.7 MiB | 10.2 MiB |
| Godot 4.8, Web with threads | 8 s | 31.5 MiB | 10.2 MiB |
| Godot 4.4.1, Web | 12 s | 42.9 MiB | 10.0 MiB |

Their packages were downloaded, unpacked, served from `127.0.0.1` and played in Chrome 159, where the game started and answered the mouse and the keyboard: without threads from a server that sends no special headers, with threads from one that sends both. The same was done with packages that the builder's engine step made on Linux with Godot 4.8's Linux editor.

Almost all of the package is Godot's own program. Both games started without the editor or the project, the Windows one on Windows 11 and the Linux one in a bare container. While another build used up its 4 GiB of memory, LoreHub answered in 2 ms (median) and 59 ms (slowest).

Unity 6000.3.19f1 for Windows, in development mode on Windows 11 (16 threads, 32 GB), 2026-12-24, with synthetic projects and nothing cached:

| Build | Time | Memory, peak | Package |
|---|---|---|---|
| A small project (built-in render pipeline), from claim to stored package | 26 to 28 s | 1.0 GiB | 32.2 MiB |
| An almost empty project with the Universal Render Pipeline, engine step only | 3 min | 3.6 GiB | 37.2 MiB |
| Scripts that don't compile | 6 s | | |

A checkout of 1 GB with one 700 MB file took 9 to 12 s and 138 MiB of memory from a local Lore server; 2,359 files (89 MB) took 3 to 5 s.

## Limitations

- Every build starts from nothing: Godot's import cache is not kept between builds.
- One build at a time per builder.
- New heads are found by asking once a minute, not by a message from Lore.
- Whether a Web page starts its game is judged by [reading it](#godot-for-the-web), not by running it.
- Web builds were not run in the containers yet, and their games only in Chrome. A game that uses a GDExtension was not tried.
- The isolated setup was checked on cgroup v1 (WSL 2). There is no systemd unit for it yet.
- Bind mounts have no size limit of their own: the free-space checks bound a build's disk use.
- Real game projects have not been built yet, only synthetic ones.
- Unity is [experimental](#unity): without isolation, for Windows checked with one version, without a cache, and with Mono only.
- A builder must run on the API's machine ([why](#builder)).
- Without isolation on Windows, programs of a stopped build can go on running. The builder says so when it [knows](#when-a-build-cant-be-ended).
- What the browser shows of a log hides whatever looks like an absolute path, and only that ([Logs](#logs)).
- A download can't be resumed, and access that is taken away doesn't end one that has started.
- A build's record doesn't say which owner started it, nor a target who set it up; the API's log does.
- Owners can't remove a target, and can add only one for each platform. A project directory is not checked before the first build.

## Tests

| File | |
|---|---|
| `packages/builds/test/builds.test.ts` | Recipes and their key, plain text, hidden paths, retention. |
| `packages/jobs-sqlite/test/builds.test.ts` | The store: identity, claims, leases, retries, removal; observed heads, skipping, shared builds, the last successful build; what the pages ask; which targets owners may add and change, and stale changes; migrations. |
| `packages/lore-client/test/checkout.test.ts` | The checkout with a fake Lore session. |
| `apps/api/test/builds.test.ts` | Commands, protocol, late cancels, limits, builds that finish together, restart, a lost builder; automatic builds without report discovery, a replaced repository, which package stays; real listeners, no engine. |
| `apps/api/test/build-pages.test.ts` | The browser's side: a failure after a success, the download and its checksum, proven and unproven history and its limit, a target that was changed, logs and summaries without local paths, downloads off, removed and missing packages, who may read and who may start, revocation; targets set up by owners, every refusal, and rights withdrawn while Lore is asked; versions of a revoked builder. |
| `apps/web/test/ui/build-setup.test.tsx` | Refreshing the versions in an owner's form keeps the draft (`npm run test:web`). |
| `apps/web/test/builds.test.ts` | The words for each state, and the requests an owner's buttons send. |
| `apps/builder/test/engine.test.ts` | The Godot adapter with Godot's real output, the Web's templates, checks and HTML shells, packaging, messages; on Windows, that ending a build spares shared programs, also when PowerShell is missing, fails or gives no answer and when nothing can end the engine, and that a file in use doesn't stop the cleanup. |
| `apps/builder/test/unity.test.ts` | The Unity adapter with Unity's real settings files and output: commands, build profiles, everything refused before Unity runs, the order of causes, how Unity finds the license, the lines that neither the log nor a failure's summary has, what a complete game needs, and that only a development builder offers it. With a stand-in for the editor from end to end (not on Windows). |
| `apps/builder/test/builder.test.ts` | The builder against a real API with a scripted engine process: success, each failure, cancel, timeout, lost lease, stop, an exchange directory that is still in use, a build whose programs could not all be ended, an engine, an engine process or a checkout that can't be ended, and a process that a build leaves behind (not on Windows). |

No test runs an engine or a Lore server. The real builds are listed under [Measurements](#measurements).
