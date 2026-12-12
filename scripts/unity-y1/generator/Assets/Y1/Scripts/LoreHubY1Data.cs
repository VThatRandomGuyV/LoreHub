// LoreHub Track Y1 research: a ScriptableObject whose fields probe how the Unity editor
// writes scalars (quoting, '#', leading zeros, YAML 1.1 words, long and multi-line
// strings, floats, 64-bit integers) and references. Original code, no external content.
using System.Collections.Generic;
using UnityEngine;

public class LoreHubY1Data : ScriptableObject
{
    public int count = 3;
    public float speed = 1.5f;
    public long bigValue = 0;
    public string label = "start";
    public List<string> probes = new List<string>();
    public List<float> floats = new List<float>();
    public List<long> longs = new List<long>();
    public Vector3 offset = new Vector3(1, 2, 3);
    public Material material;
    public LoreHubY1Data other;
}
