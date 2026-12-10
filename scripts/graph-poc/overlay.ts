/**
 * Feasibility prototype (not production code): which nodes and links of one graph a diff
 * touches, per side, from the differ's existing change events. Movement is computed here
 * from the snapshots' saved positions, and only for nodes no change event touches: it is
 * layout, never a semantic change.
 */
import type { Graph } from "../../packages/uasset-diff/src/snapshot.ts";
import type { Change } from "../../packages/uasset-diff/src/events.ts";

export type Mark = "added" | "removed" | "modified" | "rewired" | "moved";
export interface LinkMark { from: string; fromPin: string; to: string; toPin: string; mark: "added" | "removed" }
export interface SideOverlay { nodes: Record<string, Mark>; links: LinkMark[] }
export interface ListItem { text: string; mark: Mark; before?: string; after?: string }
export interface Overlay { before: SideOverlay; after: SideOverlay; list: ListItem[] }

const RANK: Record<Mark, number> = { added: 4, removed: 4, modified: 3, rewired: 2, moved: 1 };

export function buildOverlay(changes: Change[], before: Graph | undefined, after: Graph | undefined): Overlay {
  const graphId = after?.id ?? before?.id;
  const out: Overlay = { before: { nodes: {}, links: [] }, after: { nodes: {}, links: [] }, list: [] };
  const set = (side: SideOverlay, id: string | undefined, mark: Mark) => {
    if (!id) return;
    const cur = side.nodes[id];
    if (!cur || RANK[mark] > RANK[cur]) side.nodes[id] = mark;
  };
  const inBefore = new Set(before?.nodes.map(n => n.id)), inAfter = new Set(after?.nodes.map(n => n.id));
  const item = (text: string, mark: Mark, id?: string) =>
    out.list.push({ text, mark, ...(id && inBefore.has(id) && { before: id }), ...(id && inAfter.has(id) && { after: id }) });

  for (const c of changes) {
    if (c.graph?.id !== graphId) continue;
    if (c.kind === "node" && (c.op === "added" || c.op === "removed")) {
      set(c.op === "added" ? out.after : out.before, c.id, c.op);
      item(c.text, c.op, c.id);
    } else if (c.kind === "node" || ((c.kind === "pin" || c.kind === "property") && "owner" in c && c.owner?.kind === "node")) {
      const id = c.kind === "node" || !("owner" in c) ? c.id : c.owner!.id;
      set(out.before, id, "modified"); set(out.after, id, "modified");
      item(c.text, "modified", id);
    } else if (c.kind === "link") {
      const link = (side: SideOverlay, f: typeof c.from, t: typeof c.to, mark: "added" | "removed") => {
        side.links.push({ from: f.node, fromPin: f.pin, to: t.node, toPin: t.pin, mark });
        set(side, f.node, "rewired"); set(side, t.node, "rewired");
      };
      if (c.op === "added") link(out.after, c.from, c.to, "added");
      else if (c.op === "removed") link(out.before, c.from, c.to, "removed");
      else {
        link(out.after, c.from, c.to, "added");
        const old = c.before!;
        link(out.before, c.end === "from" ? old : c.from, c.end === "to" ? old : c.to, "removed");
      }
      item(c.text, "rewired", c.from.node);
    }
  }
  // Layout only: a matched node at another saved position, untouched by any event.
  const pos = new Map(before?.nodes.map(n => [n.id, n.pos] as const));
  for (const n of after?.nodes ?? []) {
    const p = pos.get(n.id);
    if (!p || (p[0] === n.pos[0] && p[1] === n.pos[1])) continue;
    if (out.after.nodes[n.id] || out.before.nodes[n.id]) continue;
    out.before.nodes[n.id] = "moved"; out.after.nodes[n.id] = "moved";
    item(`Moved (layout only): ${n.title} [${p.join(",")}] → [${n.pos.join(",")}]`, "moved", n.id);
  }
  return out;
}
