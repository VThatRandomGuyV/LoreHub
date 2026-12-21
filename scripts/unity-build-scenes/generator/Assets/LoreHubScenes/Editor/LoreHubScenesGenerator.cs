// LoreHub W5: drives the Unity editor through ordinary edits of the build's scene list and copies
// ProjectSettings/EditorBuildSettings.asset after each step, so consecutive steps are
// consecutive editor saves (as the Track Y1 and animation generators do for their assets).
//
//   Unity -batchmode -nographics -projectPath <project> \
//         -executeMethod LoreHubScenesGenerator.Base   -quit -logFile <log>   (LOREHUB_OUT=<dir>)
//   Unity ... -executeMethod LoreHubScenesGenerator.Resave -quit ...          (second session)
//
// Original code and content; nothing external. Every edit goes through the editor's own API
// (EditorBuildSettings.scenes, AssetDatabase, EditorSceneManager). A step the editor refuses is
// logged to steps.log as "REFUSED" instead of failing the run. After each step the log also lists
// the scenes as the editor's API returns them: the known answer, independent of LoreHub's reader.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class LoreHubScenesGenerator
{
    const string Dir = "Assets/LoreHubScenes/Out";
    const string Settings = "ProjectSettings/EditorBuildSettings.asset";

    static string outRoot;
    static StreamWriter log;

    static string P(string name) => Dir + "/" + name + ".unity";

    static void Begin()
    {
        outRoot = Environment.GetEnvironmentVariable("LOREHUB_OUT");
        if (string.IsNullOrEmpty(outRoot)) throw new Exception("LOREHUB_OUT is not set");
        Directory.CreateDirectory(outRoot);
        log = new StreamWriter(Path.Combine(outRoot, "steps.log"), true) { NewLine = "\n" };
        Log($"unity {Application.unityVersion}; serialization {EditorSettings.serializationMode}");
        if (EditorSettings.serializationMode != SerializationMode.ForceText)
            throw new Exception("asset serialization mode is not Force Text");
    }

    static void End()
    {
        log.Flush();
        log.Dispose();
    }

    static void Log(string line)
    {
        log.WriteLine(line);
        log.Flush();
        Debug.Log("[LoreHubScenes] " + line);
    }

    static void Snapshot(string step)
    {
        AssetDatabase.SaveAssets();
        var dest = Path.Combine(outRoot, step);
        Directory.CreateDirectory(dest);
        File.Copy(Settings, Path.Combine(dest, "EditorBuildSettings.asset"), true);
        Log("snapshot " + step);
        foreach (var s in EditorBuildSettings.scenes) Log($"    {(s.enabled ? "on " : "off")} {s.guid} {s.path}");
    }

    static void Edit(string what, Action<List<EditorBuildSettingsScene>> edit)
    {
        Try(what, () =>
        {
            var list = EditorBuildSettings.scenes.ToList();
            edit(list);
            EditorBuildSettings.scenes = list.ToArray();
        });
    }

    static void Try(string what, Action action)
    {
        try
        {
            action();
            Log("  " + what);
        }
        catch (Exception e)
        {
            Log("  REFUSED " + what + ": " + e.GetType().Name + ": " + e.Message);
        }
    }

    static void CreateScene(string name)
    {
        var scene = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
        if (!EditorSceneManager.SaveScene(scene, P(name))) throw new Exception("could not save " + name);
    }

    static int At(List<EditorBuildSettingsScene> list, string name)
    {
        var i = list.FindIndex(s => s.path == P(name));
        if (i < 0) throw new Exception(name + " is not in the list");
        return i;
    }

    static void Move(List<EditorBuildSettingsScene> list, string name, int to)
    {
        var s = list[At(list, name)];
        list.Remove(s);
        list.Insert(to, s);
    }

    public static void Base()
    {
        Begin();
        if (AssetDatabase.IsValidFolder(Dir)) AssetDatabase.DeleteAsset(Dir);
        AssetDatabase.CreateFolder("Assets/LoreHubScenes", "Out");
        EditorBuildSettings.scenes = new EditorBuildSettingsScene[0];
        Snapshot("00-empty");

        foreach (var name in new[] { "Menu", "Level1", "Level2", "Boss", "Credits", "Bonus", "Secret" }) CreateScene(name);
        Edit("list Menu, Level1, Level2, Boss; Credits disabled", l =>
        {
            foreach (var name in new[] { "Menu", "Level1", "Level2", "Boss" }) l.Add(new EditorBuildSettingsScene(P(name), true));
            l.Add(new EditorBuildSettingsScene(P("Credits"), false));
        });
        Snapshot("01-created");

        Edit("the same list assigned again", l => { });
        Snapshot("02-resave");

        Edit("Level2 disabled", l => l[At(l, "Level2")].enabled = false);
        Snapshot("03-disable");

        Edit("Credits enabled", l => l[At(l, "Credits")].enabled = true);
        Snapshot("04-enable");

        Edit("Credits moved to the front", l => Move(l, "Credits", 0));
        Snapshot("05-reorder");

        Edit("Bonus inserted at index 1", l => l.Insert(1, new EditorBuildSettingsScene(P("Bonus"), true)));
        Snapshot("06-insert");

        Edit("Level1 removed", l => l.RemoveAt(At(l, "Level1")));
        Snapshot("07-remove");

        Edit("Boss moved to index 1 and disabled; Secret appended", l =>
        {
            Move(l, "Boss", 1);
            l[At(l, "Boss")].enabled = false;
            l.Add(new EditorBuildSettingsScene(P("Secret"), true));
        });
        Snapshot("08-combined");

        Try("Bonus.unity renamed FinalBonus.unity (the list not touched)", () =>
        {
            var error = AssetDatabase.MoveAsset(P("Bonus"), P("FinalBonus"));
            if (!string.IsNullOrEmpty(error)) throw new Exception(error);
        });
        Snapshot("09-rename-scene");

        Edit("a path with no scene file appended", l => l.Add(new EditorBuildSettingsScene(P("Missing"), true)));
        Snapshot("10-missing-path");

        Edit("Menu listed a second time", l => l.Add(new EditorBuildSettingsScene(P("Menu"), false)));
        Snapshot("11-duplicate");

        Edit("the second Menu removed", l => l.RemoveAt(l.FindLastIndex(s => s.path == P("Menu"))));
        Try("Secret.unity deleted (the list not touched)", () =>
        {
            if (!AssetDatabase.DeleteAsset(P("Secret"))) throw new Exception("not deleted");
        });
        Snapshot("12-delete-scene");

        Edit("every scene removed", l => l.Clear());
        Snapshot("13-cleared");
        End();
    }

    public static void Resave()
    {
        Begin();
        Edit("the same list assigned again, in a second session", l => { });
        Snapshot("20-session2-resave");
        End();
    }
}
