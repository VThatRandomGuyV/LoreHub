# LoreHub fixture generator (unreal-config-diff). Run headless:
#   UnrealEditor-Cmd.exe <project>.uproject -run=pythonscript -script=<this file> -unattended -NullRHI
# with LOREHUB_FIXTURE_OUT set to an empty folder. Synthetic content only.
#
# The editor writes both files itself. The console command SET imports a property value into every
# live object of a class and:
# - notifies each one that is not the class default object (PostEditChangeProperty); for
#   UWorldBookmarkEditorSettings that calls TryUpdateDefaultConfigFile, which writes the object's
#   values to Config/DefaultEditor.ini (the default config layer);
# - calls SaveConfig on the class default object, which writes Saved/Config/WindowsEditor/Editor.ini
#   (the saved config layer).
# After each step both files are copied out.
import os, shutil, unreal

out = os.environ["LOREHUB_FIXTURE_OUT"]
project = unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir())
default_ini = os.path.join(project, "Config", "DefaultEditor.ini")
saved_ini = os.path.join(project, "Saved", "Config", "WindowsEditor", "Editor.ini")
cls = unreal.load_class(None, "/Script/WorldBookmark.WorldBookmarkEditorSettings")
instance = unreal.new_object(cls)
unreal.log("lorehub fixture: instance %s" % instance)

def cat(name, r, g, b, guid):
    return '(Name="%s",Color=(B=%d,G=%d,R=%d,A=255),Guid=%s)' % (name, b, g, r, guid)

G1, G2, G3 = "11111111AAAAAAAA11111111AAAAAAAA", "22222222BBBBBBBB22222222BBBBBBBB", "33333333CCCCCCCC33333333CCCCCCCC"

def step(tag, cats):
    unreal.SystemLibrary.execute_console_command(None, "SET WorldBookmarkEditorSettings Categories (%s)" % ",".join(cats))
    for src, name in ((default_ini, "default-editor"), (saved_ini, "saved-editor")):
        if os.path.exists(src):
            shutil.copyfile(src, os.path.join(out, "%s-%s.ini" % (name, tag)))
    unreal.log("lorehub fixture %s: default=%s saved=%s" % (tag, os.path.exists(default_ini), os.path.exists(saved_ini)))

step("01-two", [cat("Combat", 200, 40, 40, G1), cat("Puzzle", 40, 160, 60, G2)])
step("02-add", [cat("Combat", 200, 40, 40, G1), cat("Puzzle", 40, 160, 60, G2), cat("Secrets", 90, 60, 200, G3)])
step("03-recolor", [cat("Combat", 200, 40, 40, G1), cat("Puzzle", 250, 200, 0, G2), cat("Secrets", 90, 60, 200, G3)])
step("04-remove", [cat("Puzzle", 250, 200, 0, G2), cat("Secrets", 90, 60, 200, G3)])
step("05-rename", [cat("Arena", 250, 200, 0, G2), cat("Secrets", 90, 60, 200, G3)])
step("06-empty", [])
