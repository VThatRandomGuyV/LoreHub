# unreal-config-diff: Unreal Engine config files

`packages/unreal-config-diff` compares two versions of an Unreal Engine config file
(`Config/DefaultEngine.ini` and the like). It was added in G1.5 PR 4b
([design](design/replay-findings-bulk-plan.md), sections 4.4 and 8), processor version 9. It
is standalone: no editor, no VCS, no LoreHub service.

```sh
npm run diff -- before.ini after.ini          # one line per change
npm run diff -- --json before.ini after.ini   # the result as JSON
```

In reports, the handler (`unreal-config-diff`) takes any `.ini` file under a directory named
`Config`, at any depth: `Config/DefaultGame.ini`, `Config/Windows/WindowsEngine.ini`,
`Plugins/X/Config/DefaultX.ini`, `Saved/Config/WindowsEditor/Editor.ini`. The directory name must
be `Config` exactly, as Unreal names it; a lower-case `config/` is left alone. `lorehub-diff`
sends any `.ini` file to it.

## What a config file means

A config file is one layer of a hierarchy: `Base*.ini` in the engine, the project's
`Default*.ini`, platform files, plugin files and saved user files are combined in order, and code
defaults fill the rest. The engine reads each layer as a list of commands and applies them to the
layers below it only when the hierarchy is combined. So one file says which commands it adds, not
which values result.

LoreHub compares what the file says and never states an effective value: it does not have the
other layers, the code defaults, or the build's platform. A line the file no longer has reads "no
longer set in this file", never "unset" or "reset to the default".

## Reading rules (pinned to engine source)

Pinned to **Unreal Engine 5.8.4** (Build.version changelist 58902052), the source shipped with the
Launcher install, `Engine/Source/Runtime/Core`:

| Rule | Source |
|---|---|
| A `[Name]` line starts a section (first character `[`, last `]` after trailing whitespace is cut). Lines before the first section are skipped. | `Private/Misc/ConfigCacheIni.cpp`, `FillFileFromBuffer` |
| A line whose first character is `;` is a comment, and so is a line without `=`. Leading spaces stop `;` from starting a comment (`  ;X=1` is a key named `;X`). | same |
| The key is the text before the first `=`, without leading and trailing whitespace. A leading `~` is skipped (a packaging marker). Then one command character is taken: `+` add unique, `.` add, `-` remove, `!` clear, `^` initialize to empty, `@` array-of-structs key, `*` per-object array-of-structs key; none is a plain set. | same, `CommandLookup` |
| The value is the text after `=`, without leading and trailing whitespace. A value starting with `"` is unquoted: `\\ \" \' \n \r \t` and numeric escapes, text after the closing quote dropped, a value without a closing quote kept as read. | `FillFileFromBuffer`; `Private/Misc/Parse.cpp`, `ParseQuotedString` |
| An unquoted `//` starts a comment anywhere on a line (`Url=http://x` reads as `http:`). Unquoted `{` and `}` are dropped, and a line break between them joins the lines with a space. A `\` before a line break joins the lines with a space. | `Parse.cpp`, `ParseLineExtended` with the flags `FillFileFromBuffer` passes |
| A hierarchy layer keeps every command in file order, per section and key; a repeated section adds to the first. | `FConfigCommandStream::ProcessCommand`, `FConfigFile::ApplyFile` |
| Section names (FString map keys) and key names (FNames) match case-insensitively. | `FConfigCommandStream` is a `TMap<FString, …>` of `TMultiMap<FName, …>` |
| UTF-16 with a byte-order mark, else UTF-8 (a UTF-8 byte-order mark is skipped). The editor writes UTF-8 without a mark. | `Private/Misc/FileHelper.cpp`, `BufferToString`; `ConfigCacheIni.cpp`, `SaveConfigFileWrapper` |

The replay project is Unreal 5.6. The 5.6 source was not available here (the EpicGames
repository needs an account link), so the rules are pinned to 5.8.4 and were not checked
against 5.6: a 5.6-only difference would not be seen.

Deliberate differences, each of which can only show a change the engine would not see, never hide
one:
- Case folding is ASCII only; the engine also folds other letters.
- Whitespace is the ASCII set; the engine's `iswspace` can also strip other spaces.
- A quoted value with a numeric escape whose result depends on the platform's character width
  (`\x` or `\u` above U+FFFF, `\U` above U+10FFFF, a surrogate, more than 8 digits) is
  compared as written, with a warning.
- Text that is not valid UTF-8 or UTF-16 is an error (the engine converts it lossily), and a file
  with a NUL character is unsupported (the engine stops reading there).

## Comparison

Per section and key, the two command lists are compared in file order, value by value, exactly:

- **Not a change:** comments, blank lines, spacing, quoting that reads the same, the case of section
  and key names, the order of sections and of different keys, and a section split into blocks.
- **A setting** is a key that is one plain `Key=Value` line on each side it is on:
  - `[Section] Key: before → after`
  - `[Section] Key: set to value`
  - `[Section] Key: no longer set in this file (was value)`
- **Any other key** (array commands, repeated lines) is compared as a list of commands. The order
  is semantic: `+` and `.` append in order, `-`, `!` and `^` act on what came before.
  - The same commands in another order are one row:
    `[Section] Key: entries reordered (entries 2–3 of 4): +b, +c → +c, +b`.
  - Otherwise, rows for the commands added and removed, from a longest-common-subsequence edit
    script, with their positions: `[Section] added +Key=value (entry 2 of 3)`,
    `[Section] removed -Key=value (was entry 1 of 2)`. An edited array element is one removed and
    one added row: nothing is paired by position or content. Above 1,000,000 cells, a key's
    unmatched commands are listed as all removed, then all added (still correct, only longer).
- Rows come in the current version's section order, then sections only in the previous one; keys
  likewise.

Values are shown as written, quoted (JSON) when empty, with edge spaces, control characters or a
leading quote. Values and names are cut at 200 characters in a row (`textCut` on the record) and in
the row's `target`, `field`, `before` and `after`, and a row's text at 1,000. The two sides of a
changed setting are cut around their first difference (processor version 15, #73): see "Long changed
values" in [unity-diff.md](unity-diff.md#limits), which works the same way. So are the two rows of an
edited entry: one removed and one added right at its place, with the same operator, no other entry
removed or added there. They stay two rows. With more than one there, which became which is not
certain, and each is cut from its start. At most 1,000 rows a
file (`MAX_CHANGES`), and at most 2 MiB of rows (`MAX_RESULT_BYTES`: the rows as UTF-8 JSON, in the
result and in the summary), so one file can't take much of the 16 MiB stored-report limit; the rest
are counted (`omittedChanges`) and the file is partial with `changes_truncated`. Records are
budgeted by the report generator.

### Comments that continue

The engine reads a line in full, joining the next lines on a trailing `\` or an unclosed `{`, and
only then sees the `;` that makes it a comment (`FillFileFromBuffer` doesn't pass
`SwallowSemicolonComments`; `ParseLineExtended` counts braces in `//` comment text too). So a
comment ending in `\`, or with an unclosed `{`, takes in the lines after it, and settings written
there are not read:

```ini
; A comment ending in a backslash \
Homepage=not read
; A comment with an unclosed {brace
Description=not read
}
CopyrightNotice=kept // a trailing comment with an unclosed {brace
LicensingTerms=not read
}
```

This was confirmed by Unreal Engine 5.8.4 reading that file
(`test/fixtures/ue-5.8/comment-continuation.ini`, with what the engine loaded beside it). LoreHub
reads the same, so it shows no change for such lines, as the engine sees none. It warns instead,
per version, naming the comments' lines: `current version: the comment on line 3 continues onto the
next line (a trailing \ or an unclosed {): the engine reads the joined lines as part of the comment,
so settings written there are not read`.

## Records

One record per row (processor version 7 contract):
- section: one segment, id `section:<name>` with ASCII letters in lower case (the identity it was
  matched on), label `[Name]` as written in the current version;
- field: the key as written;
- kind `setting` (op `added`, `changed`, `removed`): `before` / `after` are strings, exact when
  complete and decoded. A long value of a changed setting is the same shortened text as in the row
  (`cut`, never exact);
- kind `entry` (op `added`, `removed`, `reordered`): the command as display text (`+value`), never
  exact.

White space in a value is significant. The change view keeps runs of spaces and leading spaces, and
shows other space characters and tabs as `‹U+XXXX›`, so `a b` and `a  b` read apart. A value that
is empty or has white space at an edge is not worded: its row keeps the original text, which quotes
the value.

The change view groups rows by section under one **Settings** category. Settings are worded
("GameDefaultMap", "EditorStartupMap no longer set in this file"); array commands keep their
original text, which names the command and its position.

![Unreal config files in the change view](images/change-view-unreal-config.png)

## Reuse research

No existing parser reads Unreal's config syntax as the engine does, in a form LoreHub can use:

| Candidate | Why not |
|---|---|
| `ini` (npm, ISC) | Generic INI: a repeated key overwrites the last, no command characters, no `//`, `{ }` or `\` rules. |
| `@ue-shed/config-explorer` 0.37.0 (npm, MIT, first published 2026-08) | Unreal-aware, but differs from the engine: treats `~` as an operator, trims leading spaces before `;` comments, refuses `\` and `{ }` multiline values, reads one section and key at a time, and depends on an editor-control package. |
| Wortex17/UE4Config (C#, MIT, last change 2023) | .NET only; reference only. |
| `unreal-ini-parser`, `ue5config` (PyPI) | Python; `ue5config` says it is not based on engine code. |
| IniParser-Unreal (editor plugin) | Runs inside the editor (UE 5.1). |

So the reader is a small TypeScript emulation of the pinned engine functions above.

## Not done

- Effective values: the hierarchy, code defaults, `ConfigRedirects.ini` section and key remaps,
  platform and per-object rules are not applied.
- Struct values (`(Name="A",Color=(…))`) are compared whole as text: a changed field shows the
  element removed and added, not the field.
- Arrays of structs keyed with `@` are compared as command lists, not by their key field.
- `.ini` files outside a `Config` directory (such as level `.ini` files in `Content/`).

## Fixtures

`packages/unreal-config-diff/test/fixtures` (see that folder's README):
- `DefaultEditor.ini` as Unreal Engine 5.8.4 wrote it after each of six edits;
- a hand-written `DefaultGame.ini` with comments that continue, and the settings Unreal Engine
  5.8.4 loaded from it.

Everything else is synthetic, in the tests.
