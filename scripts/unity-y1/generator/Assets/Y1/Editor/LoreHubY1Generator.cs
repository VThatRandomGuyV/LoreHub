// LoreHub Track Y1 research: drives the Unity editor through ordinary edits and copies
// every saved file after each step, so consecutive steps are consecutive editor saves.
//
//   Unity -batchmode -nographics -projectPath <copy of generator/> \
//         -executeMethod LoreHubY1Generator.Base   -quit -logFile <log>   (LOREHUB_OUT=<dir>)
//   Unity ... -executeMethod LoreHubY1Generator.Resave -quit ...           (second session)
//
// Original code and content; nothing external. Steps that the editor refuses are logged
// to steps.log as "REFUSED" instead of failing the run.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEditorInternal;
using UnityEngine;
using UnityEngine.SceneManagement;
using Object = UnityEngine.Object;

public static class LoreHubY1Generator
{
    const string Dir = "Assets/Y1/Out";
    const string ScenePath = Dir + "/Main.unity";
    const string CratePath = Dir + "/Crate.prefab";
    const string VariantPath = Dir + "/CrateVariant.prefab";
    const string MaterialPath = Dir + "/Red.mat";
    const string DataPath = Dir + "/Data.asset";

    static string outRoot;
    static StreamWriter log;

    static void Begin()
    {
        outRoot = Environment.GetEnvironmentVariable("LOREHUB_OUT");
        if (string.IsNullOrEmpty(outRoot)) throw new Exception("LOREHUB_OUT is not set");
        Directory.CreateDirectory(outRoot);
        log = new StreamWriter(Path.Combine(outRoot, "steps.log"), true);
        Log($"unity {Application.unityVersion}; serialization {EditorSettings.serializationMode}; " +
            $"meta {VersionControlSettings.mode}");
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
        Debug.Log("[LoreHubY1] " + line);
    }

    static void Snapshot(string step)
    {
        AssetDatabase.SaveAssets();
        var dest = Path.Combine(outRoot, step);
        Directory.CreateDirectory(dest);
        foreach (var file in Directory.GetFiles(Dir))
        {
            var ext = Path.GetExtension(file);
            if (ext == ".unity" || ext == ".prefab" || ext == ".mat" || ext == ".asset" || ext == ".meta")
                File.Copy(file, Path.Combine(dest, Path.GetFileName(file)), true);
        }
        Log("snapshot " + step);
    }

    static void SaveScene()
    {
        var scene = SceneManager.GetActiveScene();
        EditorSceneManager.MarkSceneDirty(scene);
        if (!EditorSceneManager.SaveScene(scene, ScenePath)) throw new Exception("scene save failed");
    }

    static GameObject Find(string path)
    {
        var parts = path.Split('/');
        var root = SceneManager.GetActiveScene().GetRootGameObjects().FirstOrDefault(g => g.name == parts[0]);
        if (root == null) throw new Exception("not found: " + path);
        var t = root.transform;
        for (int i = 1; i < parts.Length; i++)
        {
            t = t.Find(parts[i]);
            if (t == null) throw new Exception("not found: " + path);
        }
        return t.gameObject;
    }

    static void Try(string what, Action action)
    {
        try
        {
            action();
            Log("ok " + what);
        }
        catch (Exception e)
        {
            Log("REFUSED " + what + ": " + e.GetType().Name + ": " + e.Message);
        }
    }

    static void Record(Object o) => PrefabUtility.RecordPrefabInstancePropertyModifications(o);

    static readonly string[] ProbeStrings =
    {
        "World Pass Contract #1", "#hash first", "010", "No", "yes", "y", "~", "null", "true",
        "- dash", "a: b", ": colon first", " leading space", "trailing space ", "tab\there",
        "line1\nline2", "üñí 日本", "'single'", "\"double\"", "{brace}",
        "[bracket]", "*star", "&amp", "!bang", "%pct", "@at", "`tick", "", "---",
        "--- !u!1 &5", "0x3F800000", "1e5", "0e000000000000000", "back\\slash",
        string.Join(" ", Enumerable.Repeat("long words wrap", 30)),
        "emoji 😀 here", "cr\rhere", new string('x', 300),
        " quoted " + string.Join(" ", Enumerable.Repeat("long words wrap", 20)),
        "key: value # not a comment", "ends with colon:",
    };

    [MenuItem("LoreHub/Y1 Base")]
    public static void Base()
    {
        Begin();
        try { RunBase(); }
        finally { End(); }
    }

    [MenuItem("LoreHub/Y1 Resave")]
    public static void Resave()
    {
        Begin();
        try
        {
            EditorSceneManager.OpenScene(ScenePath, OpenSceneMode.Single);
            SaveScene();
            AssetDatabase.ForceReserializeAssets(new[] { ScenePath, CratePath, VariantPath, MaterialPath, DataPath });
            Snapshot("20-session2-resave");
        }
        finally { End(); }
    }

    static void RunBase()
    {
        if (AssetDatabase.IsValidFolder(Dir)) AssetDatabase.DeleteAsset(Dir);
        AssetDatabase.CreateFolder("Assets/Y1", "Out");

        // 00: material, data asset, source prefab, scene
        var material = new Material(Shader.Find("Sprites/Default")) { name = "Red", color = Color.red };
        AssetDatabase.CreateAsset(material, MaterialPath);

        var data = ScriptableObject.CreateInstance<LoreHubY1Data>();
        data.probes = ProbeStrings.ToList();
        data.floats = new List<float> { 0.1f, 1e-10f, 1e20f, float.NaN, float.PositiveInfinity,
            float.NegativeInfinity, -0.0f, float.MaxValue, 1.0f, 16777217f, 0.333333343f };
        data.longs = new List<long> { long.MaxValue, long.MinValue, 9007199254740993L, -1L };
        data.bigValue = 9007199254740993L;
        data.material = material;
        AssetDatabase.CreateAsset(data, DataPath);

        var crate = new GameObject("Crate");
        crate.AddComponent<BoxCollider>();
        var lid = new GameObject("Lid");
        lid.transform.SetParent(crate.transform, false);
        lid.transform.localPosition = new Vector3(0, 1, 0);
        lid.AddComponent<BoxCollider>();
        var body = new GameObject("Body");
        body.transform.SetParent(crate.transform, false);
        body.AddComponent<SphereCollider>();
        PrefabUtility.SaveAsPrefabAsset(crate, CratePath);
        Object.DestroyImmediate(crate);

        EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
        var player = new GameObject("Player");
        player.AddComponent<BoxCollider>();
        var reference = player.AddComponent<LoreHubY1Ref>();
        reference.material = material;
        reference.data = data;
        reference.note = "World Pass Contract #1";
        var eye = new GameObject("Eye");
        eye.transform.SetParent(player.transform, false);
        var enemy = new GameObject("Enemy");
        enemy.AddComponent<SphereCollider>();
        reference.other = enemy;
        SaveScene();
        Snapshot("00-created");

        // 01: unchanged resave of everything
        SaveScene();
        AssetDatabase.ForceReserializeAssets(new[] { ScenePath, CratePath, MaterialPath, DataPath });
        Snapshot("01-resave");
        // reserializing reloads the assets: reacquire them
        material = AssetDatabase.LoadAssetAtPath<Material>(MaterialPath);
        data = AssetDatabase.LoadAssetAtPath<LoreHubY1Data>(DataPath);

        // 02: rename
        Find("Enemy").name = "Boss";
        SaveScene();
        Snapshot("02-rename");

        // 03: reparent Eye to the root, Boss under Player
        Find("Player/Eye").transform.SetParent(null, true);
        Find("Boss").transform.SetParent(Find("Player").transform, true);
        SaveScene();
        Snapshot("03-reparent");

        // 04: property changes in the scene, the material and the data asset
        Find("Player").transform.position = new Vector3(1, 2, 3);
        Find("Player").GetComponent<BoxCollider>().size = new Vector3(2, 1, 1);
        material.color = Color.green;
        EditorUtility.SetDirty(material);
        data.count = 4;
        data.label = "World Pass Contract #2";
        EditorUtility.SetDirty(data);
        SaveScene();
        Snapshot("04-props");

        // 05: add and remove components
        Find("Player/Boss").AddComponent<Rigidbody>();
        Object.DestroyImmediate(Find("Player").GetComponent<BoxCollider>());
        SaveScene();
        Snapshot("05-components");

        // 06: two instances of the same prefab with independent overrides
        var cratePrefab = AssetDatabase.LoadAssetAtPath<GameObject>(CratePath);
        var a = (GameObject)PrefabUtility.InstantiatePrefab(cratePrefab, SceneManager.GetActiveScene());
        a.transform.position = new Vector3(5, 0, 0);
        Record(a.transform);
        var b = (GameObject)PrefabUtility.InstantiatePrefab(cratePrefab, SceneManager.GetActiveScene());
        b.name = "CrateB";
        Record(b);
        b.transform.position = new Vector3(-5, 0, 0);
        Record(b.transform);
        var bLid = b.transform.Find("Lid").GetComponent<BoxCollider>();
        bLid.size = new Vector3(3, 1, 1);
        Record(bLid);
        SaveScene();
        Snapshot("06-instances");

        // 07: added and removed objects and components inside instances
        Try("add GameObject Extra under Crate/Lid", () =>
        {
            var extra = new GameObject("Extra");
            extra.transform.SetParent(Find("Crate/Lid").transform, false);
        });
        Try("add Rigidbody to instance root Crate", () => Find("Crate").AddComponent<Rigidbody>());
        Try("remove BoxCollider from CrateB/Lid", () =>
            Undo.DestroyObjectImmediate(Find("CrateB/Lid").GetComponent<BoxCollider>()));
        Try("remove GameObject CrateB/Body", () => Undo.DestroyObjectImmediate(Find("CrateB/Body")));
        SaveScene();
        Snapshot("07-instance-edits");

        // 08: a scene reference into an instance (stripped placeholder)
        Find("Player").GetComponent<LoreHubY1Ref>().target = Find("Crate/Lid").transform;
        SaveScene();
        Snapshot("08-stripped");

        // 09: a variant of Crate, saved from an instance with overrides
        var v = (GameObject)PrefabUtility.InstantiatePrefab(cratePrefab, SceneManager.GetActiveScene());
        var vBody = v.transform.Find("Body").gameObject;
        vBody.name = "BodyV";
        Record(vBody);
        v.transform.Find("Lid").localScale = new Vector3(2, 2, 2);
        Record(v.transform.Find("Lid"));
        PrefabUtility.SaveAsPrefabAsset(v, VariantPath);
        Object.DestroyImmediate(v);
        SaveScene();
        Snapshot("09-variant");

        // 10: edit the variant: change an override, add a component and a child
        var vr = PrefabUtility.LoadPrefabContents(VariantPath);
        vr.transform.Find("Lid").localScale = new Vector3(3, 3, 3);
        Record(vr.transform.Find("Lid"));
        Try("variant: add Rigidbody to root", () => vr.AddComponent<Rigidbody>());
        Try("variant: add child Handle", () =>
        {
            var handle = new GameObject("Handle");
            handle.transform.SetParent(vr.transform, false);
        });
        PrefabUtility.SaveAsPrefabAsset(vr, VariantPath);
        PrefabUtility.UnloadPrefabContents(vr);
        Snapshot("10-variant-edit");

        // 11: edit the source prefab; then resave the scene that instances it
        var src = PrefabUtility.LoadPrefabContents(CratePath);
        src.transform.Find("Lid").GetComponent<BoxCollider>().center = new Vector3(0, 0.5f, 0);
        PrefabUtility.SaveAsPrefabAsset(src, CratePath);
        PrefabUtility.UnloadPrefabContents(src);
        Snapshot("11a-source-edit");
        SaveScene();
        Snapshot("11b-scene-resave-after-source-edit");

        // 12: sibling and component order
        Find("Eye").transform.SetSiblingIndex(0);
        Try("move Boss Rigidbody up", () =>
            ComponentUtility.MoveComponentUp(Find("Player/Boss").GetComponent<Rigidbody>()));
        SaveScene();
        Snapshot("12-reorder");

        // 13: revert one override on instance Crate (position) and rename instance root
        Try("revert Crate position override", () =>
        {
            var so = new SerializedObject(Find("Crate").transform);
            PrefabUtility.RevertPropertyOverride(so.FindProperty("m_LocalPosition"), InteractionMode.AutomatedAction);
        });
        Find("CrateB").name = "CrateC";
        Record(Find("CrateC"));
        SaveScene();
        Snapshot("13-revert-rename-instance");

        // 14: delete an instance and a scene object
        Object.DestroyImmediate(Find("CrateC"));
        Object.DestroyImmediate(Find("Eye"));
        SaveScene();
        Snapshot("14-delete");
    }
}
