// A Git history of changes in letter case (issue #80), shared by the test against a fake Lore tree
// (case.test.ts) and the live one (import-live.test.ts). Synthetic files.
import type { GitFixture } from "./git-fixture.ts";

const many = (folder: string) => Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`${folder}/tile${i}.tres`, `tile ${i}\n`]));

/** Each commit's whole tree, and the files that must keep their Lore file id: path → path before. */
export const CASE_HISTORY: Array<{ message: string; files: Record<string, string>; kept?: Record<string, string> }> = [
  {
    message: "base",
    files: { "grid/grid.gd": "grid 1\n", "grid/actor.gd": "actor 1\n", "grid/pawn.gd": "pawn 1\n", "props/a.tres": "a 1\n", "props/b.tres": "b 1\n", "props/sub/x.tres": "x 1\n", "notes": "notes\n", "Café.txt": "menu\n", ...many("tiles") },
  },
  {
    message: "several files, only the case of their names",
    files: { "grid/Grid.gd": "grid 1\n", "grid/Actor.gd": "actor 1\n", "grid/Pawn.gd": "pawn 1\n", "props/a.tres": "a 1\n", "props/b.tres": "b 1\n", "props/sub/x.tres": "x 1\n", "notes": "notes\n", "CAFÉ.txt": "menu\n", ...many("tiles") },
    kept: { "grid/Grid.gd": "grid/grid.gd", "grid/Actor.gd": "grid/actor.gd", "grid/Pawn.gd": "grid/pawn.gd", "CAFÉ.txt": "Café.txt" },
  },
  {
    message: "a file's case and its content",
    files: { "grid/GRID.gd": "grid 2, longer\n", "grid/Actor.gd": "actor 1\n", "grid/Pawn.gd": "pawn 1\n", "props/a.tres": "a 1\n", "props/b.tres": "b 1\n", "props/sub/x.tres": "x 1\n", "notes": "notes\n", "CAFÉ.txt": "menu\n", ...many("tiles") },
    kept: { "grid/GRID.gd": "grid/Grid.gd" },
  },
  {
    message: "a folder's case, with many files in it",
    files: { "grid/GRID.gd": "grid 2, longer\n", "grid/Actor.gd": "actor 1\n", "grid/Pawn.gd": "pawn 1\n", "props/a.tres": "a 1\n", "props/b.tres": "b 1\n", "props/sub/x.tres": "x 1\n", "notes": "notes\n", "CAFÉ.txt": "menu\n", ...many("Tiles") },
    kept: { "Tiles/tile0.tres": "tiles/tile0.tres", "Tiles/tile299.tres": "tiles/tile299.tres" },
  },
  {
    message: "folders in folders, with a file changed, removed, added and renamed",
    files: { "grid/GRID.gd": "grid 2, longer\n", "grid/Actor.gd": "actor 1\n", "grid/Pawn.gd": "pawn 1\n", "Props/a.tres": "a 2\n", "Props/Sub/X.tres": "x 1\n", "Props/Sub/new.tres": "new\n", "notes": "notes\n", "CAFÉ.txt": "menu\n", ...many("Tiles") },
    kept: { "Props/a.tres": "props/a.tres", "Props/Sub/X.tres": "props/sub/x.tres" },
  },
  {
    message: "a file becomes a folder and a folder a file, under other spellings; two files trade names",
    files: { "Grid": "a file now\n", "Props/A.tres": "x 1\n", "Props/Sub/x.tres": "a 2\n", "Notes/one.txt": "one\n", "CAFÉ.txt": "menu\n", ...many("Tiles") },
    kept: { "Props/A.tres": "Props/a.tres", "Props/Sub/x.tres": "Props/Sub/X.tres" },
  },
  {
    message: "a folder left with none of its files, and another one under its name",
    files: { "props/other.tres": "other\n", "notes/One.txt": "one\n", "CAFÉ.txt": "menu\n", ...many("Tiles") },
    kept: { "notes/One.txt": "Notes/one.txt" },
  },
  {
    message: "back, one revision after the name was gone",
    files: { "notes/One.txt": "one\n", "café.txt": "menu\n", ...many("tiles") },
    kept: { "café.txt": "CAFÉ.txt", "tiles/tile7.tres": "Tiles/tile7.tres" },
  },
  {
    message: "a name used before, in another case",
    files: { "Props/Other.tres": "other\n", "notes/One.txt": "one\n", "café.txt": "menu\n", ...many("tiles") },
  },
];

/** Commits the history to `git`; returns the commits, oldest first. */
export function commitCaseHistory(git: GitFixture): string[] {
  return CASE_HISTORY.map(({ message, files }) => { git.stage(files); return git.commit(message); });
}
