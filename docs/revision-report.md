# Semantic reports and text diffs on the revision page

The revision page shows what a commit changed inside its files. This is step 3
of section 15 in
[design/semantic-diff-integration.md](design/semantic-diff-integration.md), the
approved design. The page only reads reports. It never makes one, and there is
no button that starts it ([report-generator.md](report-generator.md) does,
[report-api.md](report-api.md) serves them). When the API processes reports
(stage 5), the page also shows what the report's job is doing; see
[The report's job](#the-reports-job-stage-5).

![A revision with its semantic report](images/revision-report.png)

## The page from the top

1. **The header**: the message, who and when, parents and the commit.
2. **A "Semantic report" box, only when there is something to act on**: a job
   in progress, a missing or unusable report, the report's own warnings, or a
   mismatch with the details ([The panel](#the-panel)). An available report with
   nothing to say has no box.
3. **One amber line when changes may be missing**, such as "5 files are only
   partly supported, so some changes may be missing below."
   ([below](#when-changes-may-be-missing)).
4. **The changed files**, source files first, then generated and local files in
   a group of their own, under a bar that searches and filters them
   ([below](#finding-files-search-type-filters-and-the-tree-pr-64)), beside a tree
   that stays in view on desktop. "Reload report" sits at the end of the
   files' header, beside "Expand all"; the processor, time and generation are
   its tooltip.

The owner walkthrough on real projects (December 20, 2026) removed the
revision summary ("What changed") and the "Report details" box: the list of
changed files already shows every change, and the versions were clutter.

## Short messages, details on request

A message about what LoreHub can't show is short and plain on the page: "Not
supported", "Partly supported", "Not compared", "Failed". **Show details** beside
it opens the rest (`src/components/Explained.tsx`): the exact reason, the reader's
notes, sizes, codes and which reader read the file. The details are only drawn
while open. A short message has to be true without its details: it never says that
nothing changed, and always that something may be missing. Raw shows the exact
records, as before.

## When changes may be missing

What the page says about a file comes from typed evidence only (`supportOf` in
`src/lib/support.ts`):

| Label | When | In the file's box |
|---|---|---|
| Partly supported | Some of its changes are shown; others can't be, or parts of it could not be read | "Some changes in this file are not supported, so they may be missing here." |
| Not supported | LoreHub does not read the file ([why](#why-a-file-is-not-supported)), or everything that was found is in data it can't read | "The changes in this file are not supported." |
| Not all listed | It is supported, but has more changes than the report keeps | "1,000 of 3,512 changes are listed." |

One line above the files adds the files up in the same words (`gapLine` in
`src/lib/filefilter.ts`), files that failed or were not compared included: "2 files
are only partly supported and 1 file could not be compared, so some changes may be
missing below." It is there whenever some file was not compared completely, also
when the report's own status is `ok`. Its details list the typed reasons
(`incompleteReasons` in `src/lib/report.ts`):

- each kind of gap with its number of files ("3 files: some data that LoreHub
  can't read changed."); a file can have several;
- files that failed, are not supported or were not compared, and the report's limits;
- details that could not be classified;
- a report that doesn't match the details;
- a response the API shortened.

Its button, "Show only these files", turns on the coverage filter
([below](#finding-files-search-type-filters-and-the-tree-pr-64)). A short list of
changes is never presented as a complete one.

**Folder entries are not warnings.** Lore lists each added or removed folder
as `<path>: directory added` (or `removed`) among the details' and the report's
warnings. One real Unreal revision listed dozens. The page leaves those lines
out (`withoutFolderNotes`); every other warning stays. A folder renamed only in
letter case (`Props: directory moved from props`) is left out when a file in it
is listed; an empty one keeps its line. The report's box repeats no warning that
the details give above it (`reportWarnings`).

**Generated and local files** are counted in the files' header; the count is a
button that opens their group. `src/lib/summary.ts` still classes every changed
path into exactly one bucket (`bucketOf`, checked by `test/summary.test.ts`);
the page uses its generated count.

## Generated and local files

`src/lib/generated.ts` classes a changed path by its path only. It is
conservative: when in doubt, a file is source.

| Engine | Folders, directly under the project root | Evidence that a folder is a project root |
|---|---|---|
| Engine | Folders, directly under the project root | Strong evidence that a folder is a project root | Weak evidence |
|---|---|---|---|
| Unity | `Library/`, `Temp/`, `obj/` (generated); `Logs/`, `UserSettings/`, `MemoryCaptures/` (local) | `ProjectSettings/ProjectVersion.txt`, a `.unity` or `.prefab` under `Assets/` | `ProjectSettings/*.asset`, `Packages/manifest.json`, a `.meta` under `Assets/` |
| Unreal | `Intermediate/`, `DerivedDataCache/` (generated); `Saved/` (local) | a `.uproject`, a package under `Content/`, `Source/**/*.Build.cs` or `*.Target.cs`, `Saved/Config/<platform>/<name>.ini`, a `DerivedDataCache/` folder | `Config/Default*.ini` |
| Godot | `.godot/`, `.import/`, `.mono/` (generated) | `project.godot`, or a `.godot/` folder | |

The evidence must be among the same revision's changed paths, before or after a
move. When engines disagree, the page stays with source: weak evidence does not
count if another engine has any evidence at the same folder, or at a folder
inside or above it. Strong evidence does not count if another engine has
strong evidence at the same folder. So `project.godot` beside
`Config/DefaultControls.ini` leaves `Saved/Player.gd` as source, while a
`.uproject` with its `Saved/` still classes `Saved/` as local. A few paths count
wherever they are: `.godot/`, `DerivedDataCache/`, Visual Studio's `.vs/`,
`.DS_Store` and `Thumbs.db`.

A file moved from a source folder into a generated or local one stays a source
file. Its box carries a label saying so. A copy is classed by
where it lands, since the source file is still there.

The following are always source: config files, metadata and sidecars (`.meta`,
`.import`, `.uid`), and build outputs a team may commit on purpose (`Binaries/`,
`Build/`, `Builds/`). Folders named `Library/`, `Saved/` or `Temp/` in a project
of another engine are also source. A revision that touches only cache files and
none of the project's evidence leaves them as source.

On the page, generated and local files follow the source files in a group that
starts closed. Its header always shows the file count, the changes and how many
files are not fully shown. Each box inside starts collapsed and carries a
"Generated" or "Local" label whose title says which folder rule matched. Their
text diffs are never loaded automatically. Every file is still listed in the
tree, counted, openable and keeps its warnings.

## File types and compact headers (PR #63)

Each changed file is shown by its type first, in the changed-file tree and in its
header, sidecars included. One classifier decides it (`classifyFile` in
`src/lib/filetypes.ts`), so a later type filter can use the same answer. A type
says what kind of file it is, never what its change means. Whether a file is
generated or local is a separate flag (`src/lib/generated.ts`).

**How a type is decided**, first rule that applies:

1. **Engine metadata** by extension: `.meta`, `.import`, `.uid`.
2. **Fixed paths**: `project.godot`, Unity `ProjectSettings/*.asset` and
   `ProjectSettings/ProjectVersion.txt`, `Packages/manifest.json` and
   `packages-lock.json`.
3. **The asset class of the matched report entry**, only for containers whose
   extension says nothing (`.uasset` from `uasset-diff`, `.tres` and `.res` from
   `godot-diff`), and only when the whole class is on a short list
   (`UNREAL_CLASSES`, `GODOT_CLASSES`). A shortened, unknown or Blueprint-generated
   class (`…_C`) is no evidence. Unity `.asset` files are never refined: the
   class unity-diff reports names only the file's first object (PR #60 review,
   R60-1).
4. **The extension** (`BY_EXTENSION`, case-insensitive).
5. **The handler** that compared it, when the extension is unknown.
6. **Other.**

It needs nothing but the path, so every file has a type before the report
arrives and when the report is missing, invalid or partial. A matched report can
only refine an Unreal package or a Godot resource. Names are never read for
meaning: `BP_Enemy.uasset` stays a generic Unreal asset until its report says
`Blueprint`. No request or file read is made for a type.

| Category | Icon (Octicons) | Examples (label) |
|---|---|---|
| Scenes and levels | `GlobeIcon` | `.unity`, `.tscn`, `.scn` (Scene); `.umap`, class `World` (Level) |
| Prefabs and Blueprints | `PackageIcon` | `.prefab` (Prefab); class `Blueprint`, `WidgetBlueprint`, `AnimBlueprint` |
| Scripts and code | `FileCodeIcon` | `.cs`, `.gd`, `.cpp`, `.h`, `.py` … (Code) |
| Animation | `PlayIcon` | `.anim` (Animation), `.controller` (Animator); class `AnimSequence`, `AnimMontage`; Godot `Animation`, `SpriteFrames` |
| Materials and shaders | `PaintbrushIcon` | `.mat` (Material), `.shader`, `.gdshader`, `.hlsl` (Shader); class `Material`, `MaterialInstanceConstant` |
| Models | `DiamondIcon` | `.fbx`, `.blend`, `.gltf`, `.obj` (Model); class `StaticMesh`, `SkeletalMesh` |
| Textures and images | `ImageIcon` | `.png`, `.psd`, `.svg` (Image); class `Texture2D` |
| Audio | `UnmuteIcon` | `.wav`, `.ogg` (Audio); class `SoundWave`, `SoundCue` |
| Configuration and settings | `GearIcon` | `.ini`, `.cfg` (Config), `project.godot`, `ProjectSettings/` (Settings), `.uproject` (Project) |
| Data and resources | `DatabaseIcon` | `.tres`, `.res` (Resource), `.json`, `.csv` (Data); class `DataTable`, `BlackboardData` |
| Engine metadata | `TagIcon` (muted) | `.meta`, `.import`, `.uid` (Metadata) |
| Generic Unity assets | `FileBadgeIcon` | `.asset` (Unity asset) |
| Generic Unreal assets | `FileBadgeIcon` | `.uasset` without a listed class (Unreal asset) |
| Other | `FileIcon` | `.md`, `.txt` (Text), fonts, anything else (File) |

**Change status** is secondary (`STATUS` in `src/components/FileType.tsx`): a
modification is a grey `DiffModifiedIcon`, named by a tooltip and screen-reader
text only. An addition (`DiffAddedIcon`, green), removal (`DiffRemovedIcon`,
red), move (`DiffRenamedIcon`) and copy (`CopyIcon`) also show their word.
Moves and copies keep `old → new`. Yellow is left for warnings such as
"Partly supported".

**The tree** leads each file with its type icon, named by a hidden label, and ends
it with its semantic change count and status icon, named together ("Modified, 14
semantic changes").

**A header** reads: type icon, path (folder muted, file name bold; the link's
title and text are the full path), then the type label, the status and a short
summary, then the existing labels and buttons. The summary is:

- for a compared file with changes, `semanticHeadline` (`src/lib/headline.ts`):
  "3 nodes added, 5 properties changed, 2 other changes", or the total ("4
  changes") when the evidence doesn't support named counts. It replaces the old
  "N changes" label; every other outcome (not compared, failed, no changes, not
  in the report …) keeps its label. "Partly supported", "Not supported" and "Not all
  listed" stand beside the summary, in place of an outcome that says no more;
- for a text file, "+24 −8" once its text diff has loaded, with the page or on a
  click (`onTotals` in `TextDiff.tsx`). Nothing is fetched for the header, so a
  text diff that hasn't loaded shows no totals;
- a quiet "No semantic diff" for a file type without one, and no label that only
  repeats the status ("Added", "Removed", "Moved from …, content unchanged").

**Named counts** come from typed records only, and only when the comparison is
complete or only generic, the stored report kept every change, the response
sent every row and every row has a valid record. A part that names a thing counts
distinct identities: a full, uncut id chain, plus the uncut field for a property,
setting or curve. The nouns are few: nodes (Godot), objects (Unity, Unreal
object chains), curves (Unity clips), settings (`project.godot`, Unreal config)
and properties (changed fields, but not Godot's `@groups`, `@flags` and the
like). Up to three parts are named; every other row, and every row without a full
identity, is counted in "N other changes", so the parts add up to the rows.
Missing evidence never reads as zero: an incomplete file shows its total and its
"Partly supported" label.

In a Unity file a GameObject and each of its components are rows of their own, so
an objects part says what it counts (#81): "15 GameObjects (43 components) added",
never "58 objects added". What a row is comes from its typed ids, not its text
(`unityThings` in `src/lib/changeview.ts`): a component's section names its
GameObject, and an object is a GameObject when a component was added or removed
with it, since every GameObject has at least its Transform. The rest, such as a
prefab instance or a material, are "objects". When a part names three kinds, the
parts are separated by semicolons: "15 GameObjects (43 components) added; 1
GameObject (4 components), 8 objects and 1 component removed".

## Finding files: search, type filters and the tree (PR #64)

A bar above the changed files narrows the list in a large revision. Its state
belongs to the visit: nothing goes into the address, and a new visit starts with
every file listed. The rules are in `src/lib/filefilter.ts` (pure); the bar is
`src/components/FileFilters.tsx`.

**Search.** Each word, case-insensitive, must appear in the file's path or in its
previous path (moves and copies), so `old/menu` finds a menu scene that moved out
of `old/`. A word written as an extension, `.gd` or `*.gd`, matches the file's
extension exactly: it finds `player.gd` but not `player.gd.uid` or
`water.gdshader`. Only paths the page already has are searched: no request, no
file content.

**Types.** One toggle per file type present in the revision, from the classifier
above, with the same icons. Several selected types are combined with *or*.

**Coverage.** With a usable report, one toggle per group that some file falls
in: *Partly supported*, *Not supported* and *Not all listed*
([above](#when-changes-may-be-missing)), *Failed* (could not be read) and *Not
compared* (over a size or file limit, missing from the report or contradicted by
it). The groups come from the summary's gap reasons (`gapOf`). Generic comparisons
are complete and have no toggle.

**With semantic changes** keeps its place beside the bar and combines with the
rest. Filters of different kinds are combined with *and*.

**Counts.** Each toggle's count is the number of files it would list with every
other filter kept, so with a search for `enemy` the Code toggle counts the
enemy's scripts. A selected toggle stays at zero rather than vanishing. With any
filter on, a line under the bar says how many files are shown, how many are
hidden and by which filters, and offers *Clear filters*; an empty result says so
with the same reset. Escape clears the search.

**What the filters never do.** They don't read names for meaning, rank files or
guess what matters in a game. They only hide boxes: the amber line, the report
panel, warnings and every file's labels are unchanged, and the folder order stays
the default. The generated group's header counts the files it lists, so its
changes and "not fully shown" agree with the filters.

**Reports that come and go.** Search and types need only the paths, so they work
before the report arrives and when it is missing or unusable. Coverage and "With
semantic changes" need a usable report: when a reload finds none, both are
switched off, as in F068. A report that arrives later can refine a type (an
Unreal package's class), and the counts follow.

**The tree.** It lists the files the filters list, in folders, with generated
and local files last in a branch of their own that opens and closes with their
group in the list. On desktop it stays in view while the list scrolls, scrolls on
its own when long, and marks the file whose box is at the top of the screen
(`aria-current`), bringing that item into view inside the tree without moving the
page.

**Opening a hidden file.** The tree only holds listed files. A summary link can
point at a hidden one: opening it switches off exactly the filters that hide it,
keeps the others, says so, and offers *Restore filters*. The "N generated or local"
count in the files' header does the same for the whole group, and the
amber line has *Show only these files*, which sets the
coverage toggles and clears the rest. The list draws the filters a render later
than they are set, so the page scrolls to and focuses the destination once, on
the first render where it is on the page and visible (`navigationReady`).

**Sidecars.** A sidecar is listed by its own path and type. When both it and its
asset are listed it is drawn inside the asset's box, as before; when only the
sidecar is, it is drawn on its own.

**Line endings and byte order marks (R63-1).** A loaded text diff that changed
no line's text says what changed in the collapsed header, "Line endings only",
"Byte order mark only" or a combination with the final newline, in place of
"+0 −0" (`formattingOnly` in `src/lib/sidecars.ts`, from the diff's own fields).

## The details come first

- **The revision's details** decide which files changed. They come first and
  never wait for the report.
- **The report** only adds to a changed file it agrees with.

| Check | If it fails |
|---|---|
| The report and the details have the same repository id | The conflict page replaces everything. Nothing of either is shown. |
| The report compared against the same base revision | The report is not used; its details say that it "compared against a different revision" |
| A report entry has the same kind, path and previous path as a changed path | The entry is listed in a warning and not used |
| The entry and the changed path agree on whether the content changed | That file says "Not shown", with the reason in its details |
| A changed path is listed only once | Its entry is not used, because it could belong to either |

The response itself is checked before any of this (`src/lib/api.ts`): its
shape, its revision, that coverage adds up, that counts fit, that each code
fits its status, and that no entry appears twice. A response that fails is an
error in the panel.

## The panel

| State | What you see |
|---|---|
| Loading | "Looking for a semantic report…", beside the files' header |
| Available | No box, unless the report has warnings (folder entries aside) or it disagrees with the details; both are one line with details. "Reload report" is beside the files' header; its tooltip has the processor, time and full generation id |
| Missing | "No semantic report for this revision", how to make one (not while a job makes it), "Check again"; that another version of LoreHub made one, with its processor version in the details |
| Invalid | "The semantic report can't be used", why in the details, "Check again" |
| API error | The usual error box, inside the panel |
| Different repository | The conflict page |

A job in progress, or one that ended without a usable report, also shows the
box, with the job's state. Why a job failed is in the details.

**The command.** The repository's name is untrusted text that people copy into
a shell. It is filled in only if it has nothing but letters, digits, `.`, `_`
and `-`. Otherwise the command has a placeholder.

## Each file

Every outcome is worded from its code, never from stored text: a few words, and
the exact reason in the details (`outcome` in `src/lib/report.ts`). Three rules hold for all of them:

- Only a complete comparison can say that nothing changed.
- Limits read as "Not compared", never as "Failed".
- A file without an entry says "Not in the report".

The headline, "N changes in M files", counts only the changes of entries matched
to this revision's changed paths, and only files that have any; unmatched and
disagreeing entries never count (`usedChanges`). With none it reads "No semantic
changes listed". The coverage line under it still counts every entry of the report.
A compared file's header says what it found: named counts where the records
support them, otherwise its count ("3 changes"); see
[File types and compact headers](#file-types-and-compact-headers-pr-63). A partial
comparison with no change reads "0 changes listed", never "No changes".
Completeness is a separate signal (see [The change view](#the-change-view-g15)).

### Why a file is not supported

A file its handler could not read is "Not supported"; its details say why (#77), from the typed reason the report stores for each
side (`semantic.unreadable`, [report-api.md](report-api.md#why-a-file-was-not-compared)), and what
helps where something does (`UNREADABLE_WORDING` in `src/lib/report.ts`):

| Reason | In the file's details |
|---|---|
| `unity_binary` | This Unity file is saved as binary. With Force Text, later changes can be compared. |
| `unity_old_prefab` | This file uses Unity's prefab format from before 2018.3. Saved again in a newer Unity version, later changes can be compared. |
| `godot_3` | This file is in the Godot 3 format. LoreHub compares scenes and resources saved by Godot 4. |
| `unreal_before_5_4` | This asset was saved by an Unreal Engine version before 5.4. Saved again in 5.4 or newer, later changes can be compared. |
| `other`, or none stored | LoreHub does not support this file's format or type. |

For a Unity `.asset` file the first one says "can usually be compared": Unity keeps some of them,
such as lighting data and navigation meshes, binary whatever the setting. When only the previous
version could not be read, the text is about that one: "The previous version is in the Godot 3
format. Later changes can be compared." The details of the page's amber line count the files by the
same reasons.

### Changes by handler

Unity, Godot and Unreal files are shown by the change view below. For other
handlers, the first three changes and warnings are on the page right away. "Show
details" adds the rest, 200 events at first. Blueprint and Blackboard changes are
grouped for reading (also inside the change view):

| File | Groups |
|---|---|
| Blueprint | Class and defaults, Variables, Components, Widgets and Animations (Widget Blueprints), Graphs, then one group per graph, then Compiled copy: what the compiled copy of the widgets has differently, and how many changes it shares |
| Blackboard | Keys, Properties |
| Both | "Other changes" for kinds the page doesn't know |

A graph's group is found by its id. Two graphs with one name stay apart, and
their titles get a short id. Every change has a text marker (`+` added, `−`
removed, `•` anything else; never an arrow or a tilde), and a word for screen
readers.

If the API left events out, the page says how many it got and how many exist. If the
report itself keeps only part of the changes, the page says how many were found and kept,
and (`notStoredByKind`, processor version 14) what is not listed: how many edits to existing
objects, and how many objects were added and removed, with their most frequent types.

## The change view (G1.5)

The approved design is sections 6 to 9 and 11 of
[design/replay-findings-bulk-plan.md](design/replay-findings-bulk-plan.md). The
change view (`src/components/ChangeView.tsx` over the pure `src/lib/changeview.ts`)
answers "what changed in this asset?" from the processor version 7 change records
(`semantic.records`) beside each file's rows. It never reads a label to decide
anything: labels are only shown.

**Sections.** A row is placed by its record's section chain, and only when every
segment of the chain has a valid id for its handler (decimal fileID for Unity;
`node:`, `sub:`, `ext:`, `conn:` … for Godot; `object:` paths for Unreal).

| Handler | Layout |
|---|---|
| Unity | GameObject → component → property, in one tree |
| Godot | "Nodes", "Resources", "Connections" (and "File"), each a tree |
| Unreal | "Objects" (actor → component → property, by outer chain); Blueprint and Blackboard events keep their existing groups |

A section with one row and nothing under it is drawn inline: the row carries its
section's label (`Player › Transform`). Sections keep the order in which their
first row appears. Anything that can't be placed (no record, a chain with a
missing or invalid id, which includes every Godot removal by the handler's design)
goes under **Other changes**, in its original order.

Unreal events keep the existing Blueprint and Blackboard groups (Class and
defaults, Variables, Components, graphs…) only when they are Blueprint or
Blackboard events: a kind only that comparison emits, an event in a graph, or a
property whose record section is a Blueprint owner (`blueprint`, `defaults`,
`variable:`…). Without a usable record, a property event counts as one only in a
file that has such events at all. Generic object and package rows that can't be
placed (a chain too deep for its section, package data, rows of a file without
usable records) are Other changes, and a generic file without usable records is
flat with its reason (F175).

**Readable and Raw (PR #62).** A segmented control above the changed files
("Semantic changes: Readable | Raw", Primer `SegmentedControl`) switches every
engine file's change view. Readable is the default; the choice lasts for the visit
and keeps which boxes are open, "Show all" in each, and the box at the top of the
screen where it was. Neither mode is the source text diff, which stays under each
box ("Show source text diff").

![Unity scene in Readable: one context line per object, previous above new](images/change-view-unity.png)

*Readable* is a unified diff as on GitHub (`src/lib/unified.ts`,
`src/components/UnifiedDiff.tsx`), with Primer's own diff colours
(`diffBlob-*` tokens), so it follows the theme:

- Each object gets one **context line** with its whole path (`Player › Transform`),
  on the hunk colour, instead of nested, indented headings; rows under it don't
  repeat it. Categories (Nodes, Settings, Repeated changes, a Blueprint group,
  Other changes) stay as compact headings with counts. A one-row section that keeps
  its original wording names its object itself and gets a context line only to end
  the previous object's. Two objects whose paths read the same show their ids.
- A **worded row** (below) is its previous value on a removed line (`−`, light red)
  above its new value on an added line (`+`, light green): `− Sorting Order: 0`,
  `+ Sorting Order: 10`. An addition or removal gives one line. A change with
  one side absent (the file does not save that side, so the engine's default
  applies there; docs/report-api.md) gives two lines, the absent side as a muted
  placeholder: "not saved in the file (the default)". The part of the value that
  differs is on the stronger background (`valuePieces`: tokens shared at the start
  and end stay plain; a number, hash or name is one token and never split).
  Settings keep the original's meaning as a note: "(set)", "(unset)", "(set in
  this file)", "(no longer set in this file)".
- A value the reader marks as display-only (not `exact`), or that the handler
  shortened, is still a pair, shown as sent: its tooltip says it is not exact,
  and a shortened one says "(shortened)".
- **What a pair leaves unsaid** is a remark after the new value (`pairRemark`, #73), in Raw too.
  The two sides of a long value are cut around their first difference, which need not be the only
  one: "(shortened; there may be more differences)". Two different values that read the same say so:
  "they differ in a part that is not shown" (past the part that is searched for a difference), "a
  different object with the same name" (references), "the same path with another id" (Godot's
  `ExtResource`) or "the values differ, but read the same here".
  A row in its original text gets the same remark after it.
- **Undecoded data** (Unreal native serialization, `$native`; values the reader
  marks "(undecoded)"; package payloads) is one amber note line, "Engine data:
  changed (not supported)", whose details give each side's size: "LoreHub can't
  read this data (214 bytes before, 258 bytes after)." Two or more of one object
  share a line after its other changes, "Base Color, Metallic, Normal and 9 more:
  changed (not supported)", which opens to each one with its sizes. In an Unreal
  level, all of a file's `$native` notes are one collapsed line instead (Readable
  change groups, below).
- **Any other row** keeps its original text on one line: `+` and green when its op
  is `added`, `−` and red when `removed`, otherwise neutral with `•`. Values are
  never taken from a row's text.
- A Blueprint event drawn in its graph whose record names a node, component,
  widget or defaults section gets a context line with that name (`Widget Title`; in the
  compiled copy, `Compiled copy › Widget Title`), and is worded like any
  other row (pin defaults and types, class defaults, component and widget properties). Its
  identity is the whole id chain: two nodes of one name in one graph show their
  ids, also when one comes back after the other and when only the first is in
  the preview.
- Lines wrap at spaces at the visible width of the box; a token that can't fit
  scrolls inside the box, and only its own line is wider (rows in a size
  container rather than a table). The marker and a screen-reader word ("before:",
  "after:", "added:" …) say what each line is; colour never does on its own.

*Raw* shows every row with its stored values, in the plain view's sections
(without Readable's change groups, below). A record
with a field is red and green lines (`rawValueLines`): the label is the exact
field path, the values exactly as stored, any type, display-only included; a
`changed` record with one side absent has "not saved in the file" in its place.
Below them, its section with ids and its record field by field (op, kind, the
`parent` id of a whole object when it has one, both values with type, `exact` and
cut flags, cut and editor-only flags; `recordFacts`, `sectionFacts`), where an
absent side reads "not provided". A
record without a field (a whole object added or removed, a connection) keeps
its original text. A fold is listed row by row. Nothing in Raw is reworded. The
owner asked for red and green lines in Raw too (December 20, 2026).

![The same file in Raw](images/unified-diff/after-raw-scene.png)

**Readable values.** A row drawn in its section, whose record allows a template,
gets the pair above (`src/lib/valueformat.ts`): vectors as `(1, 2, 3)`, colours
with a swatch (an SVG `fill`, which the `style-src 'self'` policy allows), large
integers with separators; references and everything else as sent. Titles come
only from handler- and kind-specific templates (F174):

| Handler | Kinds worded | Label |
|---|---|---|
| Unity | `property`; `override` (one prefab override, added, removed or changed); `key` (a changed value of one animation key) | Unity's `ObjectNames.NicifyVariableName`: `m_LocalPosition.y` → `Local Position.y`, `m_Materials[0].m_Color` → `Materials[0] › Color`; an override's property path by the same rule (`saleItems.Array.data[0]` → `Sale Items[0]`), noted "prefab override", its target in the tooltip; "none or empty" for an override that sets neither a value nor a reference; "Sprite key at 0.25 s", noted "animation key" |
| Godot | `node`, `sub_resource`, `resource` (not `@` attributes, except a `@name` rename); `group` on `@groups`; `setting`; a changed `@type`, `@instance`, external resource `@path` or file `@uid` | the inspector's `capitalize` for snake_case (`linear_velocity` → `Linear Velocity`); "Name" for a rename; "Groups"; settings keep their key; "Type", "Instance of", "Path", "UID" |
| Unreal | `property`; `default` (class defaults); `pin` (a pin's default or type, or what an input uses when it was linked or unlinked); `widget`, `animation` (a new name, "Parent", "Order of children"); `package` (undecoded payloads, a note) | `FName::NameToDisplayString`: `RelativeLocation.Z` → `Relative Location.Z`, a bool's `b` dropped; the pin's name, noted "pin default", "pin default, not in use", "pin value" (`10.0` → `from Get Limit`) or "pin type"; "Engine data" for `$native`; "Package payloads" |
| Unreal config | `setting` | the key as stored |

Labels (`src/lib/labels.ts`) are each engine's own mechanical display rule, no
dictionary, applied only to segments that are plain identifiers; anything else is
shown as stored. A label that two different fields of one file would share is not
used (`distinctLabels`; a prefab override's is compared within its own prefab
instance, together with the repeated changes that instance is part of). The exact
field path is the label's tooltip and is in Raw.
A row keeps its original text when:
- it is not drawn in its section (Other changes, editor-only), so only its text
  names its object (package data, which names no object, is the exception);
- its record is missing, its text or field is cut, or it has no field (a changed row whose text is
  cut because of a long value is worded all the same: its record has both values, cut where they
  differ);
- an addition or removal has a value that is not exact (a prefab override's may
  be: what it sets is often a reference, shown by its object's name), or a value
  is untyped display text (`other`, such as "(3 elements)" or a tilemap summary);
- its kind or field shape has no template (list and set rows, connections,
  build scene rows, other external resource and file header fields, Blueprint events outside a
  node, component or defaults section, animation curves and controller rows,
  config array commands);
- or both values would read the same.

**Folding** (§7.3). "Repeated changes" holds rows that are the same change on
different objects: same op, kind and field, uncut, with exact uncut values of the
same type and text (or none), on at least `FOLD_MIN` = 3 distinct valid chains.
Additions and removals fold only with their own op, so they are never shown as
equivalent. In Readable a fold is the change once, then "on N objects" with the
objects on request; one without a pair names its field ("LightGuid changed"). Whole objects added or removed (op `added` or `removed`, no field or
values, nothing cut) fold only among siblings of one parent section, from
`ENTITY_FOLD_MIN` = 10, and are drawn inside that parent; any other op, such as a
reordered Godot node, stays listed (`entityFoldable`). Every fold opens to its original rows, each with its
breadcrumb.

**Readable change groups** (roadmap, December 20, 2026). Readable builds its view
with `buildFileView(file, { groups: true })`; Raw and the revision summary keep
the plain view above, unchanged. Each engine file's Readable table runs:

1. **Edits**: the sections of every row that is not a whole object added or
   removed or a level's engine data (decoded property and reference changes,
   renames, rows in their original wording), with category headings as before.
2. **Repeated changes**, when the file has any.
3. **Objects added or removed**, per category ("Objects added or removed",
   "Nodes added or removed", "Connections added or removed" …; in a Unity file
   "Objects and components added or removed"), in the same sections and context
   lines. A whole object added or removed is drawn once with what was added or
   removed inside it (`FileView.nested`): "· 14 GameObjects and 43 components
   added inside it" for Unity, "· N more added inside it" for Unreal. Only complete
   typed ids put a row inside another: the id chain of its own section (a Unity
   component under its GameObject, an Unreal sub-object under its actor) or, for a
   Unity object, the `parent` its record names (#81, processor version 13). It
   goes under the highest such object with the same op. An id chain that two
   whole-object rows share proves nothing, cut or editor-only ones included, so
   neither row is nested nor takes others in; neither do parents that go round in
   a loop. "Show them" lists the nested rows as a tree, each object's components
   before the objects inside it, indented by up to `NEST_LEVELS` = 8 steps. A
   Unity row there shows the part of its original text that its place does not
   say: under `Volume`, "Canvas: added (GameObject)" for "Volume/Canvas: added
   (GameObject)". The whole text is its tooltip, a screen reader reads all of it,
   and it is drawn whole when the part is not certain. When another object of the
   file reads the same (its whole path), a nest gets its context line with its id
   and a nested row shows its id, also when the other object is past the preview;
   a unique name gets nothing extra. Godot ids are one segment (a node path is a
   label, not an id chain), so nothing nests there. Sibling folds
   (`ENTITY_FOLD_MIN`) work as before and never include a nested row.
4. **Engine data**: in an Unreal level (asset class `World`), every `$native`
   change that has its undecoded note is one amber line, "85 changes not
   supported", which opens to each object's path and sizes. The line stays when it
   is the file's only content; the file's label and its notes are unchanged. Other
   Unreal assets keep their notes in the object's section.

Blueprint groups and Other changes follow as before. A nest counts as its row and
the rows nested in it, the engine data line as all of its rows, so "Show all N
changes" and the headings count every row, as in Raw. Across the 98 level
comparisons of the replay histories this halved the change lines (4,769 to 2,306;
median 30 to 19 per file) and put the first decoded edit within a median of 2
lines of the file's top, down from 7.

**Accounting.** Every row the API sent is either placed, folded, in "Other
changes", in a Blueprint group or in the editor-only list, exactly once
(`accountsForEveryRow`). What is drawn is one plan (`planOf`, `editorOnlyLines`):
every row is in exactly one line, and each line carries its row's cut flag
("(text shortened)"), fold members included; rows whose text was cut never fold.
The tests and the replay checker check both. The first 25 lines are drawn, then
"Show all N changes (M not shown yet)", where N and M count change rows, the rows
of a fold included (`previewOf`). Events the API left out are counted as before,
and rows sent without their record are named where they are drawn.

**Flat files.** A file is drawn flat, with "These changes are listed as recorded,
without grouping." above its rows and the reason in its details, when:

| Reason | Wording of the details |
|---|---|
| Older report (processor < 7) | "Older report: regenerate it for the sectioned view…" |
| Records failed validation | "The stored change records for this file failed validation…" |
| No records stored for this file | "No change records were stored for this file (a report leaves them out when it runs out of record space or a file's records fail its checks)…" |
| No records in the response | "The server sent no change records…" |
| No row has a complete identity | "None of these changes has a complete identity to group by…" |

The client checks records again (`recordsOf`): one record per row it annotates, and
for Unreal the record's op and kind must equal the event's. A failed check makes
the file "invalid" and flat; nothing is dropped.

**Completeness and confidence** (`fileSignals`, `commitSignals` in
`src/lib/report.ts`) are derived from typed evidence only, separately from the
outcome:

| Signal | From | Shown |
|---|---|---|
| Complete | status ok and no events left unstored | nothing extra |
| Generic | partial, nothing unstored, and every limitation `unverified_class` | no label; the file's details say that this type's comparison is not verified yet and that nothing is known to be missing |
| Incomplete | any other partial (typed codes, or none: legacy reports) | "Partly supported", "Not supported" or "Not all listed" ([above](#when-changes-may-be-missing)), with the reasons in the file's details, and the page's amber line |

A legacy partial report has no codes, so it reads Incomplete. The list is
checked whole by the server's rules (`validLimitations`, F177): known codes, each
once, counts from 1 to 1,000,000, at most 16 entries, none on a result that is not
partial. A list that breaks any rule is read as none, so it can never make a file
Generic. The reader's warnings are in the file's details, grouped by message, with
"Every note as written" below them. Rows flagged editor-only by
the handler (`editorOnly`) go into a collapsed block, in Blueprints too, that keeps
them in the counts; nothing is inferred from property names. No handler flags any
yet.

**Files beside each other.** `.meta`, `.import` and `.uid` files are drawn inside
the box of the asset they belong to when that asset changed in the same revision
(`src/lib/sidecars.ts`), with their own outcome and text diff; the file tree and
counts still list them. A text file with no semantic details shows its diff
headline ("text diff +2 −1"); diffs of up to 50 changed lines are open at first.
Only the first 20 such files load on their own; the rest keep "Show source text diff".

**Authors and times** (§9, `src/lib/authors.ts`, `src/components/Byline.tsx`).
"Authored by X", with "committed by Y" when different, or "Author unknown". A
name is a recorded claim, never a verified account: the hover note says so, and a
name with control or bidi characters, or shaped like an email address, is not
shown. Git author and committer times are shown when both are valid, with their
original offset and the local time; otherwise the Lore timestamp. Valid means whole
seconds, an offset of at most ±14:00, and the time both as recorded and shifted by
its offset inside the Date range (F176). No email,
revision metadata or Git commit id is shown.

**Merges imported from Git** (owner walkthrough W1; `src/lib/merge.ts`,
`src/components/MergeOrigin.tsx`). The byline names whoever made the merge. A panel under the
header says so in plain words and names the authors of the merged commits: "Imported from a Git
merge of 3 commits from another branch, written by Bea Example. Alex Example made the merge, not
necessarily its changes." It lists the merged commits (short Git id, author, time, subject; open
when there are at most 10) and, folded, where each changed file came from: combined in the merge
(none of the parents' versions; whether Git combined both sides or someone resolved a conflict,
and who wrote it, is not recorded, so no one is named), or taken from the merged branch, with the
commit and author that produced that whole file version when exactly one did (lines in it may be
older, by others), or why that is not known. For a merge from an older import
that did not record its merged commits, the panel says who wrote the merged changes is not known
here. The history list notes "merge of N commits by …" or "merge · merged commits not recorded".
Names follow the same rules as the byline. See docs/git-import.md, "Merges".

**Merges made in Lore** (issue #79). The same panel says how many commits the merge brought in and
who wrote them, and lists them with links (the newest 100; open when there are at most 10). Which of
them a changed file came from is not worked out. The panel replaces the revision's note "merge
revision: changes are listed against the first parent …" on the page; the API and the report still
have it. For either kind of merge the panel says "This merge left the files as they were" only when
the API has proven it ([browser-api.md](browser-api.md#merges)).

![Byline, panel signals and the first files](images/change-view-revision.png)

![Unreal level compared generically](images/change-view-unreal.png)
![Godot scene: Nodes, Resources and Connections](images/change-view-godot.png)
![Godot project.godot: one Settings group, by section](images/change-view-godot-project.png)
![Unreal config files: one Settings group, by section; array commands keep their text](images/change-view-unreal-config.png)
![Unity animation clip: key counts and keys by curve and time; curve, key and event rows keep their text](images/change-view-unity-animation-clip.png)
![Unity animator controller: states, transitions and conditions by name](images/change-view-unity-animation-controller.png)

**Screenshots and checks.** `scripts/g15/change-view-serve.ts` serves synthetic
processor-10 reports for screenshots. They are built from committed fixtures and
synthetic edits, with the real handlers, API and CSP. There are five revisions:

- the mixed revision above;
- a noisy Unreal revision, with `Saved/`, `Intermediate/` and
  `DerivedDataCache/` beside a level edit, a config edit, code, and an added and
  a removed asset;
- an incomplete Unity revision: a duplicate identity, a file that fails to
  parse, one over the size limit, and `Library/` and `UserSettings/` beside
  `ProjectSettings/` and `Packages/`;
- a Godot revision whose scene sorts last, behind `.godot/`, scripts and the
  game's own `Library/` and `Saved/` folders;
- a Unity revision with a `.meta` sidecar in the details but not in the report,
  to check that the tree opens it under the "With semantic changes" filter.

Images of the former revision summary are in `images/revision-summary/`
(kept for the history of PR #61), and of the unified diff (desktop, 390 px, Readable and
Raw) in `images/unified-diff/`. The rig's history link is `/local/smoke/history`
(`/history/<rev>` takes a full hash), and its Code tab lists the files the rig
holds at each revision. `scripts/g15/change-view-check.ts` reads a running
API's reports for a list of revisions and prints aggregate counts only: files by
mode and reason, rows placed against `eventCount`, folds, reworded rows, signals,
sidecars.

## When a report is looked up

- On every entry to the page, back and forward included.
- When you choose "Reload report", "Check again" or "Try again".
- Once after the report's job ended (stage 5, below). Its message is said only
  when there is news: replaced, new, or gone.
- Never otherwise. Focus or reconnect does nothing. Only the job's status is
  polled, never the report.

After a reload the panel says what happened: the same report, a replaced one
(with both generation ids), a new one, or none. It only counts a report the page
can use. A report with a different baseline counts as no report, even though the
API sent it. So it is never called new, current or replaced. If the reload
fails, the page keeps what it had and says that it may be out of date.

Each entry has its own cache key (`useEntry`), and the answer is dropped when
the page is left. Starting over drops it with everything else about the
repository. An answer that was on its way is refused, as for every request
([web-app.md](web-app.md), Repository identity).

## The report's job (stage 5)

When the API processes reports ([processing.md](processing.md)), a lookup
carries `processing`: the state of the job for the report's key, if there is
one ([report-api.md](report-api.md#processing-stage-5)). The report and the job
are separate. The panel shows the report as before, and the job beside it
(design section 16.2):

![A replacement being made beside the current report](images/revision-report-job.png)

| Report | Job | What you see |
|---|---|---|
| any | queued, running, publishing | "A report is being made" (or "A new report is being made") with the state, the attempt after a failure, the time a retry waits for, and while running the worker's progress |
| available | queued, running, publishing | The report as the current one, usable (summaries, details, text diffs), with "The report below stays the current one until the new one is published" |
| available | succeeded | The new report, and "This report was replaced: generation a → b" |
| available | failed or cancelled, replacing | The earlier report, usable, with "Replacement failed: (reason). This is the earlier report." or "Replacement cancelled" |
| available | failed or cancelled, not replacing | Nothing more: the report came some other way |
| missing | failed or cancelled | "No semantic report", with "Generating a report failed" and the reason, or "was cancelled"; how to make one |
| invalid | any | The invalid view, with the job's state; no `--replace` advice while a job is active |

![A replacement that failed: the earlier report stays](images/revision-report-replacement-failed.png)

- **States and reasons are worded by code** (`src/lib/processing.ts`, a
  record over the 21 codes). Nothing the API or a runner could send as text is
  shown, so no path, stack or credential reaches the page.
- **Progress is the worker's own count:** "Opening the revision on the Lore
  server…", then "n of m changed files processed" with a progress bar of those
  counts. Files differ in cost, so it is a count, not a share of the time.
  Before the first count there is no bar. It can be up to one heartbeat (15 s)
  old.
- **The retry time** is the API's clock, shown in the browser's time zone.

**Polling** (design 16.1, `useProcessingStatus` in `src/queries.ts`):
- Only while the state is in `ACTIVE` from `@lorehub/jobs/states` (queued,
  running, publishing): every 3 s, one request at a time, to
  `GET …/revisions/{rev}/processing?repositoryId=`, with the repository id of
  the lookup the page holds. The endpoint reads the job store only; no Lore
  call, no report read.
- On a terminal state it stops and makes **one** report lookup. If that lookup
  shows a job active again, polling starts again from it.
- Each request gets at most 10 s. Then it is aborted and counts as a failure,
  and an answer that still comes is ignored. Every request has its own number,
  never reused while the page polls; only the request in flight is answered
  to. A late answer to an earlier request, even one that comes while the next
  is in flight, can't change the state shown, the timer or the lookup.
- It stops when the page is left (the request in flight is aborted and its
  answer ignored), when a new lookup arrives (it starts over from that one), on
  an identity conflict or a start-over, 30 minutes after it started ("Still not
  finished after 30 minutes…"), and 2 minutes after the first of a run of
  failures, backing off 3, 6, 12, then 30 s ("The status can't be checked at
  the moment…"; a success ends the run). "Check again" starts it again.
- **The deadlines are kept by the clock, not by answers** (F063). The poller
  has one timer, for the next request or for the end of the one in flight, and
  never sets it past the earlier deadline. A stalled request is aborted at a
  deadline, so it can't keep the page asking. Every answer is checked against
  both deadlines before it is accepted: a timer can run late (browsers throttle
  background tabs), and an answer after a deadline stops the polling instead.
  The time is the browser's monotonic clock (`performance.now()`), so a change
  of the computer's clock moves no deadline.
- A failure in between says "The status could not be checked just now. Trying
  again…" and keeps the last state known.
- **Only a lookup confirms the report** (F065). When polling sees the job end,
  or finds no job any more, the page says only what the status says until the
  lookup after it arrives: "A report was generated. Loading it…" or "The
  report's job is no longer listed. Looking for the report…". If that lookup
  fails, it says that the report could not be loaded, or that whether there is
  one could not be checked, and that what is shown was loaded earlier. It never
  says that a report is gone, or shows the earlier "being made" state as
  current. "A report was generated, but it is no longer there" comes only from
  a lookup that says so.

## Text diffs

"Show text diff" is offered for modified files, and for moved or copied files
whose content changed. For the first 20 text files without semantic details, the
diff loads with the page and its headline gives the line counts; diffs of up to 50
changed lines are open (see the change view above). Opening one reads that file's two versions, and nothing
else. A moved file's old version is read at its previous path. Text diffs work
without a report. A file box with neither semantic details nor a text diff
to offer has nothing to expand.

`src/lib/textdiff.ts` makes the diff, in this order:

1. **Size in bytes**, before looking at any content.
2. **Identical bytes.**
3. **Binary** (a NUL byte), then the **number of lines**, both on raw bytes.
4. **Byte order mark**, then decoding (strict UTF-8, in 64 KiB pieces), then
   splitting into lines.
5. **Common start and end** are taken off. What is left goes through Myers'
   algorithm.
6. **Hunks** with three lines of context, cut to the output limit.

Line endings never make a line count as changed. They are counted next to the
diff. A missing final newline does make the last line a change, as in git.
Byte order marks are reported on their own. If only such things changed, the
page says "No changes to the text: only …".

| Limit | Value | Past it |
|---|---|---|
| Bytes per side | 2 MiB | "Too large for an inline diff" |
| Lines per side, before decoding | 50,000 | "Too large for an inline diff" |
| Lines per side, after the common start and end | 10,000 | "Too large for an inline diff" |
| Lines removed plus added | 2,000 | "Too many changes for an inline diff" |
| Search memory | 2,003,001 numbers (8 MB) | "Too many changes for an inline diff" |
| Time | 150 ms | "Too many changes for an inline diff" |
| Output | 4,000 lines, 1,000,000 characters | The diff is cut, and says so |
| One line | 2,000 characters | Cut, with a count |
| On the page at first | 500 lines | "Show all" |

**The time limit is a budget the diff checks itself, not a hard guarantee.**
Nothing outside the diff can stop it. Instead, every loop counts its work and
reads the clock after at most 4,096 units, in every step: comparing bytes,
counting, decoding, splitting, preparing, searching, going back, and output
(including merging nearby changes into one block). The clock is read once more
just before the result is returned, so a diff that finishes late is not shown.

A diff can still run past 150 ms:

- One built-in call can't be stopped halfway: looking for a NUL byte or a
  bidirectional character, decoding one piece, or comparing or hashing one
  line. The byte limit keeps these short.
- The browser's garbage collector can pause it.
- Putting the rows on the page comes after the diff and isn't part of the
  150 ms.

## Untrusted text

Everything from the repository is shown as plain text. Invisible and
direction-changing characters are written out as `‹U+XXXX›`, in events, names,
warnings and also in diff lines. A diff with direction-changing characters gets
a warning. In the change view, values and change lines also keep runs of spaces
and leading spaces (HTML would collapse them), and show tabs and other space
characters as `‹U+XXXX›`, so values that differ only in white space read apart
(`showSpaces`).

## Measurements

Measured on 2026-12-03 with `scripts/report-browser-check.ts`: one Windows 11
PC, headless Chrome, Node 22.12. These are single runs, not promises.

**Real report.** Sandbox Lore server, `lorehub-test` revision 2, 9 files.

| What | Result |
|---|---|
| Report lookup in the page, 5 lookups | 11 to 19 ms |
| Repeat lookup (API cache), median of 10 | 16 ms |
| Repository list alone, median of 10 | 16 ms |
| Parsing the response | 0.006 ms |
| Report size on disk, and as sent | 6,912 bytes, 3,164 bytes |
| Making the report (whole process) | about 1.2 s |
| Text diff of the edited file, with both reads | 83 ms |

Almost all of a lookup is the repository list that every lookup asks for.

**Made-up data near the limits.** A fake API, so this says nothing about Lore.

| What | Result |
|---|---|
| Report of 3.91 MiB with 2,000 files: parsing in the page | 9.9 ms |
| The same report: parsing and all checks (Node) | 32 to 57 ms |
| Longest pauses while that page loaded | 80, 245 and 178 ms |
| Opening a file with 1,000 events, then showing all | 145 ms, 174 ms |
| Text diff, 10,000 lines, 1,800 edits: click to shown | 298 ms |
| The same diff: showing all its rows | 342 ms |

**The text diff alone.** Node, median and worst of 15 runs.

| What | Median | Worst |
|---|---|---|
| 200 lines, one changed | 0.3 ms | 0.9 ms |
| 10,000 lines, 1,800 edits | 33 ms | 40 ms |
| 1,000 lines, all replaced (2,000 edits) | 23 ms | 26 ms |
| 9,000 lines, all replaced (stopped by the edit limit) | 42 ms | 43 ms |
| About 2 MiB in 30,000 lines, one changed | 29 ms | 41 ms |
| 2 MiB in one line | 29 ms | 31 ms |

## Files and tests

| File | Role |
|---|---|
| `src/lib/report.ts` | Matching, wording, grouping, the command |
| `src/lib/textdiff.ts` | The text diff |
| `src/components/ReportPanel.tsx` | The panel, and the job beside it (stage 5) |
| `src/lib/processing.ts` | Stage 5: the polling policy, the words for states, codes and progress |
| `src/components/SemanticDetails.tsx` | One file's outcome, changes and warnings |
| `src/lib/changeview.ts`, `src/components/ChangeView.tsx` | G1.5: sections, folding, wording, flat reasons, accounting |
| `src/lib/valueformat.ts` | G1.5: vectors, colours, numbers and references for the values |
| `src/lib/unified.ts`, `src/components/UnifiedDiff.tsx` | PR #62: unified diff lines, the changed part of a value, context lines, Raw facts |
| `src/lib/labels.ts` | PR #62: readable property labels by each engine's display rule |
| `src/lib/sidecars.ts` | G1.5: sidecar owners, text diff headlines, which diffs open |
| `src/lib/authors.ts`, `src/components/Byline.tsx` | G1.5: recorded names and Git or Lore times |
| `src/components/TextDiff.tsx` | Reading the two versions, showing the diff |
| `src/lib/summary.ts` | Buckets for every changed path; the generated count |
| `src/lib/generated.ts` | Generated and local files by path |
| `src/lib/filetypes.ts`, `src/components/FileType.tsx` | PR #63: file types, their icons, change status marks |
| `src/lib/headline.ts` | PR #63: the header's change summary and named counts |
| `src/lib/filefilter.ts`, `src/components/FileFilters.tsx` | PR #64: search, type and coverage filters, their counts, the bar |
| `src/lib/reveal.ts` | Opening a file from the tree, under the filters |
| `src/pages/Revision.tsx` | The page |

| Test | Covers |
|---|---|
| `test/support.test.ts` | How far a file's changes are supported, from typed evidence; the plain words never say that nothing changed; the reasons with their files |
| `test/report.test.ts` | Response checks, matching, wording, groups, cache, late answers |
| `test/changeview.test.ts` | G1.5: grouping and ambiguous identities, fold eligibility and rejection, wording and original-text fallback, value formatting, flat reasons, row accounting, legacy and unavailable records. Readable change groups: an Unreal level (edits first, a removed actor with its parts nested, engine data collapsed with sizes, the preview count, Raw unchanged, other assets not collapsed), nesting only by complete ids (same op, highest ancestor, a shared chain never nested), Godot flat ids and sibling folds, many parts nested without a fold, same-named nests and nested rows told apart by id in the preview (F1), a cut competing row preventing nesting (F2) |
| `test/unity-objects.test.ts` | #81: Unity objects added or removed as a tree (only by proven parents; loops, missing, competing and older rows stay apart), the text a place in the tree leaves out, what the header and headings count, prefab overrides in words and their labels |
| `test/unified.test.ts` | PR #62: previous above new from typed records only, the changed part (numbers, vectors, references), context lines and duplicate names, labels and clashes, summary lines, Raw facts |
| `test/summary.test.ts` | Generated and local classes and their evidence, source look-alikes, the summary's buckets, order, bounds, counts and coverage |
| `test/filetypes.test.ts` | PR #63: each category from the path, names not read for meaning, exact asset classes and their handlers, independence from generated files; named counts of distinct identities, other changes, fallback to the total |
| `test/filefilter.test.ts` | PR #64: search over paths and previous paths, exact extensions, combined filters and what hides a file, counts with other filters kept, coverage groups, a script among 490 noisy Godot paths; R63-1 labels from real diffs |
| `test/signals.test.ts` | G1.5: completeness and confidence, commit signals, recorded names, Git and Lore times, sidecars, text headlines |
| `test/textdiff.test.ts` | Criterion 25, 3,000 made-up files against a simple reference, every time check |
| `test/ui/report-panel.test.tsx` | Criteria 21 to 24, in the rendered app |
| `test/ui/text-diff.test.tsx` | Criterion 26, in the rendered app |
| `test/ui/processing.test.tsx` | Stage 5, A38.2 to A38.5: every state and the 16.2 table, polling through publishing, one lookup after each terminal state, leaving the page, a late answer after leaving and after a newer lookup, an identity change, the 30-minute and 2-minute bounds with the back-off, recovery, progress, retries, every code's words, a malformed job state. F063: a stalled request ended at 10 s with its late answer ignored; requests that all stall stopping exactly 2 minutes after the first failure; the error window and the 30-minute deadline each ending a request in flight; a timed-out request answering while the next is in flight (a terminal and an active answer) changes neither the state, the timer nor the lookups; an answer after either deadline, its timer late, is not accepted; the system clock is monotonic. F065: a succeeded job and a job no longer listed, each followed by a lookup that fails, with and without an earlier report; a lookup that confirms the report is gone. A manual clock drives the polling |
| `scripts/report-browser-check.ts` | Criterion 27, in a real browser, against a Lore server. Not part of `npm test` |

## Known limits

- **One thread.** The diff and the report's checks run on the page's main
  thread.
- **No limit for the whole page (open technical debt).** Each diff has its own
  limits, but the page as a whole has none. File versions fetched for diffs,
  open diffs, rows on the page and the answers kept for the visit all add up.
  Opening many large diffs in one visit can use a lot of memory.
- **Drawing time is not limited (open technical debt).** Putting rows and events
  on the page is not counted in the 150 ms. A page with thousands of files
  pauses while it draws. See Measurements.
- **Long commits.** All changed paths are on the page at once. Only the events
  and diff lines inside them are limited.
- **Blackboard or Blueprint.** If the API left the asset class out, the page
  decides by the kinds of events it got.
- **File types are by extension and path.** A file with an unusual extension is
  Other, a generic Unity asset is never refined, and a generic Unreal asset is
  refined only from a matched report with a listed class.
- **Filters reset a box's own state.** A box the filters hide is taken off the
  page; showing it again starts with its text diff closed and its "Show all"
  undone. Which boxes are open is kept.
- **Search is a plain substring.** No fuzzy matching or globs beyond `*.ext`.
  The search does not look at type names (use the toggles) or file content.
- **The current-file mark** follows the box at the top of the screen; with
  sticky headers it can name the box whose header is pinned, not the one below.
- **Named counts cover a few kinds.** Blueprint graphs, keyframes, overrides, list
  entries and connections are "other changes" in the header; the change view
  below still lists each.
- **Added and removed graphs** share one "Graphs" group, because the API sends
  no graph id with such an event.
- **Windows only.** Chrome was used on Windows. See the PR for what ran on
  Linux.
- **Change view (G1.5):**
  - Godot removals carry no id by the handler's design, so they are under "Other changes";
  - Unity list and placeholder rows keep their original text;
  - the tree of Unity objects needs a report of processor version 13; an older one lists each object with its components. An object below one that was already there, or that only changed, starts a tree of its own;
  - a prefab instance added or removed counts as an "object": its record does not say what it is, only its text does;
  - Godot signal connections and Blueprint links are named by the handler with a direction arrow (`Timer.timeout → Main._on_timeout`); the name is free text, so the page shows it as sent. Changing that is a handler change;
  - floats are shown as the handler wrote them, and references in full;
  - no handler flags editor-only changes yet, so that block never appears;
  - only the first 20 text diffs load with the page.
