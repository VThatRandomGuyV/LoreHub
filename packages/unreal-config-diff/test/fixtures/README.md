# unreal-config-diff fixtures

Original files made for LoreHub's tests: no external or private content. They are
redistributable under the repository's licence.

## Editor

Unreal Engine 5.8.4 (`Build.version`: changelist 58902052, `++UE5+Release-5.8`), the Epic Games
Launcher install, run headless (`UnrealEditor-Cmd.exe`, `-NullRHI`).

## How they were made

`generator/` holds an empty project (`CfgFixture.uproject`, Python plugin enabled) and
`generate.py`. The script runs in the editor's Python commandlet and sets the World Bookmark
category list six times with the console command `SET`. For each edit the engine itself writes
`Config/DefaultEditor.ini` (`UWorldBookmarkEditorSettings::PostEditChangeProperty` calls
`TryUpdateDefaultConfigFile`), and the script copies the written bytes out. So each pair of steps
is two consecutive engine saves of one file, as they would appear in version control.

```sh
# from a copy of generator/ (the editor writes Saved/, Intermediate/ and Config/ into it)
LOREHUB_FIXTURE_OUT=<empty dir> UnrealEditor-Cmd.exe CfgFixture.uproject -run=pythonscript \
  -script=generate.py -unattended -NullRHI
```

`ue-5.8/default-editor-<step>.ini`: two categories, one added, one recoloured, one removed, one
renamed, and the list emptied (the section header with no entries). The files keep the CRLF line
ends the editor wrote (`.gitattributes`: `-text`).

The script also copies the saved layer (`Saved/Config/WindowsEditor/Editor.ini`); it is not kept
here, as the tests use the default layer.
