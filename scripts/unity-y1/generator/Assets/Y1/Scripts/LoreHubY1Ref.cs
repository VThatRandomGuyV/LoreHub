// LoreHub Track Y1 research: a component holding references, used to make the editor write
// local references, references into prefab instances (stripped placeholders) and
// cross-file references. Original code, no external content.
using UnityEngine;

public class LoreHubY1Ref : MonoBehaviour
{
    public Transform target;
    public GameObject other;
    public Material material;
    public LoreHubY1Data data;
    public string note = "";
}
