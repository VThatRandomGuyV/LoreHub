// LoreHub G1.5 PR 4c: drives the Unity editor through ordinary edits of an AnimationClip (.anim)
// and an AnimatorController (.controller), and copies every saved file after each step, so
// consecutive steps are consecutive editor saves (as the Track Y1 generator does for scenes).
//
//   Unity -batchmode -nographics -projectPath <project> \
//         -executeMethod LoreHubAnimGenerator.Base   -quit -logFile <log>   (LOREHUB_OUT=<dir>)
//   Unity ... -executeMethod LoreHubAnimGenerator.Resave -quit ...           (second session)
//
// Original code and content; nothing external. Every edit goes through the editor's own API
// (AnimationUtility, AnimatorController, AssetDatabase). A step the editor refuses is logged
// to steps.log as "REFUSED" instead of failing the run.
using System;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEditor.Animations;
using UnityEngine;

public static class LoreHubAnimGenerator
{
    const string Dir = "Assets/LoreHubAnim/Out";
    const string ClipPath = Dir + "/Walk.anim";
    const string ControllerPath = Dir + "/Player.controller";
    const string BlueMatPath = Dir + "/Blue.mat";
    const string GreenMatPath = Dir + "/Green.mat";

    static string outRoot;
    static StreamWriter log;

    static void Begin()
    {
        outRoot = Environment.GetEnvironmentVariable("LOREHUB_OUT");
        if (string.IsNullOrEmpty(outRoot)) throw new Exception("LOREHUB_OUT is not set");
        Directory.CreateDirectory(outRoot);
        log = new StreamWriter(Path.Combine(outRoot, "steps.log"), true);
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
        Debug.Log("[LoreHubAnim] " + line);
    }

    static void Snapshot(string step)
    {
        AssetDatabase.SaveAssets();
        var dest = Path.Combine(outRoot, step);
        Directory.CreateDirectory(dest);
        foreach (var file in Directory.GetFiles(Dir))
        {
            var ext = Path.GetExtension(file);
            if (ext == ".anim" || ext == ".controller" || ext == ".meta")
                File.Copy(file, Path.Combine(dest, Path.GetFileName(file)), true);
        }
        Log("snapshot " + step);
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
            Log("  REFUSED " + what + ": " + e.Message);
        }
    }

    static AnimationClip Clip => AssetDatabase.LoadAssetAtPath<AnimationClip>(ClipPath);
    static AnimatorController Controller => AssetDatabase.LoadAssetAtPath<AnimatorController>(ControllerPath);

    static EditorCurveBinding Pos(string axis) => EditorCurveBinding.FloatCurve("Body", typeof(Transform), "m_LocalPosition." + axis);
    static EditorCurveBinding Scale(string axis) => EditorCurveBinding.FloatCurve("Body", typeof(Transform), "m_LocalScale." + axis);
    static EditorCurveBinding Euler(string axis) => EditorCurveBinding.FloatCurve("Body", typeof(Transform), "localEulerAnglesRaw." + axis);
    static readonly EditorCurveBinding Alpha = EditorCurveBinding.FloatCurve("Body/Sprite", typeof(SpriteRenderer), "m_Color.a");
    static readonly EditorCurveBinding Red = EditorCurveBinding.FloatCurve("Body/Sprite", typeof(SpriteRenderer), "m_Color.r");
    static readonly EditorCurveBinding Material0 = EditorCurveBinding.PPtrCurve("Body", typeof(MeshRenderer), "m_Materials.Array.data[0]");

    static void EditCurve(EditorCurveBinding b, Func<AnimationCurve, AnimationCurve> edit)
    {
        var clip = Clip;
        AnimationUtility.SetEditorCurve(clip, b, edit(AnimationUtility.GetEditorCurve(clip, b)));
        EditorUtility.SetDirty(clip);
    }

    static AnimatorStateMachine Root => Controller.layers[0].stateMachine;
    static AnimatorState State(string name) => Root.states.Select(c => c.state).First(s => s.name == name);

    static void Dirty(params UnityEngine.Object[] objects)
    {
        foreach (var o in objects) EditorUtility.SetDirty(o);
    }

    public static void Base()
    {
        Begin();
        try { RunBase(); }
        finally { End(); }
    }

    public static void Resave()
    {
        Begin();
        try
        {
            AssetDatabase.ForceReserializeAssets(new[] { ClipPath, ControllerPath });
            Snapshot("20-session2-resave");
        }
        finally { End(); }
    }

    static void RunBase()
    {
        if (AssetDatabase.IsValidFolder(Dir)) AssetDatabase.DeleteAsset(Dir);
        AssetDatabase.CreateFolder("Assets/LoreHubAnim", "Out");
        var shader = Shader.Find("Sprites/Default");
        AssetDatabase.CreateAsset(new Material(shader) { color = Color.blue }, BlueMatPath);
        AssetDatabase.CreateAsset(new Material(shader) { color = Color.green }, GreenMatPath);
        var blue = AssetDatabase.LoadAssetAtPath<Material>(BlueMatPath);
        var green = AssetDatabase.LoadAssetAtPath<Material>(GreenMatPath);

        // ---- The clip: position (a vector curve), a float curve, an object reference curve, events.
        var clip = new AnimationClip { frameRate = 30 };
        AssetDatabase.CreateAsset(clip, ClipPath);
        clip = Clip;
        AnimationUtility.SetEditorCurve(clip, Pos("x"), new AnimationCurve(new Keyframe(0, 0), new Keyframe(0.5f, 1), new Keyframe(1, 0)));
        AnimationUtility.SetEditorCurve(clip, Pos("y"), new AnimationCurve(new Keyframe(0, 0), new Keyframe(0.5f, 0.25f), new Keyframe(1, 0)));
        AnimationUtility.SetEditorCurve(clip, Pos("z"), AnimationCurve.Constant(0, 1, 0));
        AnimationUtility.SetEditorCurve(clip, Alpha, new AnimationCurve(new Keyframe(0, 1), new Keyframe(0.5f, 0.5f), new Keyframe(1, 1)));
        AnimationUtility.SetObjectReferenceCurve(clip, Material0, new[] {
            new ObjectReferenceKeyframe { time = 0, value = blue },
            new ObjectReferenceKeyframe { time = 0.5f, value = green },
        });
        AnimationUtility.SetAnimationEvents(clip, new[] {
            new AnimationEvent { time = 0.5f, functionName = "Footstep", stringParameter = "left", floatParameter = 1 },
            new AnimationEvent { time = 0.8f, functionName = "Shout", intParameter = 2 },
        });
        Dirty(clip);

        // ---- The controller: three parameters, three states, transitions, an any-state transition.
        var c = AnimatorController.CreateAnimatorControllerAtPath(ControllerPath);
        c.AddParameter("Speed", AnimatorControllerParameterType.Float);
        c.AddParameter("Jump", AnimatorControllerParameterType.Trigger);
        c.AddParameter("Grounded", AnimatorControllerParameterType.Bool);
        var sm = c.layers[0].stateMachine;
        var idle = sm.AddState("Idle", new Vector3(300, 100, 0));
        var run = sm.AddState("Run", new Vector3(550, 100, 0));
        var jump = sm.AddState("Jump", new Vector3(425, 250, 0));
        idle.motion = Clip;
        run.motion = Clip;
        var toRun = idle.AddTransition(run);
        toRun.hasExitTime = false;
        toRun.duration = 0.25f;
        toRun.AddCondition(AnimatorConditionMode.Greater, 0.1f, "Speed");
        var toIdle = run.AddTransition(idle);
        toIdle.hasExitTime = false;
        toIdle.AddCondition(AnimatorConditionMode.Less, 0.1f, "Speed");
        sm.AddAnyStateTransition(jump).AddCondition(AnimatorConditionMode.If, 0, "Jump");
        jump.AddTransition(idle).hasExitTime = true;
        Dirty(c, sm, idle, run, jump);
        Snapshot("00-created");

        AssetDatabase.ForceReserializeAssets(new[] { ClipPath, ControllerPath });
        Snapshot("01-resave");

        Try("Walk: alpha key at 0.5 value 0.5 -> 0.25", () => EditCurve(Alpha, k => { var key = k.keys[1]; key.value = 0.25f; k.MoveKey(1, key); return k; }));
        Snapshot("02-key-value");

        Try("Walk: position x key added at 0.25", () => EditCurve(Pos("x"), k => { k.AddKey(new Keyframe(0.25f, 0.75f)); return k; }));
        Try("Walk: position y key at 1 removed", () => EditCurve(Pos("y"), k => { k.RemoveKey(2); return k; }));
        Try("Walk: alpha key at 0 out tangent 0 -> -2", () => EditCurve(Alpha, k => { var key = k.keys[0]; key.outTangent = -2; k.MoveKey(0, key); return k; }));
        Snapshot("03-keys");

        Try("Walk: scale and red curves added", () => {
            var cl = Clip;
            foreach (var a in new[] { "x", "y", "z" }) AnimationUtility.SetEditorCurve(cl, Scale(a), new AnimationCurve(new Keyframe(0, 1), new Keyframe(1, 1.5f)));
            AnimationUtility.SetEditorCurve(cl, Red, new AnimationCurve(new Keyframe(0, 1), new Keyframe(1, 0)));
            Dirty(cl);
        });
        Snapshot("04-curves-added");

        Try("Walk: red curve removed", () => { AnimationUtility.SetEditorCurve(Clip, Red, null); Dirty(Clip); });
        Snapshot("05-curve-removed");

        Try("Walk: Footstep float 1 -> 2, Shout removed, Land added at 0.9", () => {
            var cl = Clip;
            AnimationUtility.SetAnimationEvents(cl, new[] {
                new AnimationEvent { time = 0.5f, functionName = "Footstep", stringParameter = "left", floatParameter = 2 },
                new AnimationEvent { time = 0.9f, functionName = "Land", objectReferenceParameter = AssetDatabase.LoadAssetAtPath<Material>(GreenMatPath) },
            });
            Dirty(cl);
        });
        Snapshot("06-events");

        Try("Walk: loop time on, sample rate 30 -> 60", () => {
            var cl = Clip;
            var s = AnimationUtility.GetAnimationClipSettings(cl);
            s.loopTime = true;
            AnimationUtility.SetAnimationClipSettings(cl, s);
            cl.frameRate = 60;
            Dirty(cl);
        });
        Snapshot("07-settings");

        Try("Walk: material key at 0.5 green -> blue, key added at 1 green", () => {
            var cl = Clip;
            AnimationUtility.SetObjectReferenceCurve(cl, Material0, new[] {
                new ObjectReferenceKeyframe { time = 0, value = AssetDatabase.LoadAssetAtPath<Material>(BlueMatPath) },
                new ObjectReferenceKeyframe { time = 0.5f, value = AssetDatabase.LoadAssetAtPath<Material>(BlueMatPath) },
                new ObjectReferenceKeyframe { time = 1, value = AssetDatabase.LoadAssetAtPath<Material>(GreenMatPath) },
            });
            Dirty(cl);
        });
        Try("Walk: rotation curves added", () => {
            var cl = Clip;
            foreach (var a in new[] { "x", "y", "z" }) AnimationUtility.SetEditorCurve(cl, Euler(a), new AnimationCurve(new Keyframe(0, 0), new Keyframe(1, a == "z" ? 90 : 0)));
            Dirty(cl);
        });
        Snapshot("08-pptr-rotation");

        Try("Player: Speed default 0 -> 1, Crouch added, Grounded removed", () => {
            var ctl = Controller;
            var ps = ctl.parameters;
            ps.First(p => p.name == "Speed").defaultFloat = 1;
            ctl.parameters = ps;
            ctl.AddParameter("Crouch", AnimatorControllerParameterType.Bool);
            ctl.RemoveParameter(ctl.parameters.First(p => p.name == "Grounded"));
            Dirty(ctl);
        });
        Snapshot("09-parameters");

        Try("Player: Run renamed Sprint, speed 1 -> 1.5, tag Fast", () => {
            var s = State("Run");
            s.name = "Sprint";
            s.speed = 1.5f;
            s.tag = "Fast";
            Dirty(s, Root, Controller);
        });
        Snapshot("10-state-edit");

        Try("Player: Attack added, Jump removed", () => {
            var sm2 = Root;
            sm2.AddState("Attack", new Vector3(300, 250, 0));
            sm2.RemoveState(State("Jump"));
            Dirty(sm2, Controller);
        });
        Snapshot("11-states-added-removed");

        Try("Player: Idle -> Sprint threshold 0.1 -> 0.2, duration 0.25 -> 0.1, Crouch condition added", () => {
            var t = State("Idle").transitions.First(x => x.destinationState.name == "Sprint");
            var conds = t.conditions;
            conds[0].threshold = 0.2f;
            t.conditions = conds;
            t.duration = 0.1f;
            t.AddCondition(AnimatorConditionMode.IfNot, 0, "Crouch");
            Dirty(t, Controller);
        });
        Snapshot("12-transition-edit");

        Try("Player: Idle -> Attack added, Idle transitions reordered, Sprint -> Idle removed", () => {
            var idle2 = State("Idle");
            var toAttack = idle2.AddTransition(State("Attack"));
            toAttack.AddCondition(AnimatorConditionMode.If, 0, "Jump");
            idle2.transitions = idle2.transitions.Reverse().ToArray();
            var sprint = State("Sprint");
            sprint.RemoveTransition(sprint.transitions[0]);
            Dirty(idle2, sprint, Controller);
        });
        Snapshot("13-transitions");

        Try("Player: default state Sprint, layer Upper added", () => {
            var ctl = Controller;
            ctl.layers[0].stateMachine.defaultState = State("Sprint");
            ctl.AddLayer("Upper");
            var layers = ctl.layers;
            layers[1].defaultWeight = 0.5f;
            ctl.layers = layers;
            Dirty(ctl, ctl.layers[0].stateMachine);
        });
        Snapshot("14-default-layer");

        Try("Player: blend tree Locomotion and sub-state machine Air added", () => {
            var ctl = Controller;
            var state = ctl.CreateBlendTreeInController("Locomotion", out var tree, 0);
            tree.blendParameter = "Speed";
            tree.AddChild(Clip, 0);
            tree.AddChild(Clip, 1);
            Root.AddStateMachine("Air", new Vector3(550, 250, 0));
            Dirty(ctl, tree, state, Root);
        });
        Snapshot("15-blendtree-substate");

        Try("Player: Locomotion child 1 threshold 1 -> 2; Idle moved in the graph", () => {
            var tree = (BlendTree)State("Locomotion").motion;
            // With automatic thresholds the editor recomputes every threshold on save.
            tree.useAutomaticThresholds = false;
            var children = tree.children;
            children[1].threshold = 2;
            tree.children = children;
            var sm3 = Root;
            var states = sm3.states;
            for (var i = 0; i < states.Length; i++) if (states[i].state.name == "Idle") states[i].position = new Vector3(320, 120, 0);
            sm3.states = states;
            Dirty(tree, sm3, Controller);
        });
        Snapshot("16-threshold-position");
    }
}
