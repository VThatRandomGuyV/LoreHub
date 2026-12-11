/**
 * The graph renderer, loaded only when a graph is opened (pages/Graph.tsx imports it dynamically,
 * so it and the vendored ueblueprint are a separate chunk). It draws the chosen stored nodes of one
 * side, read-only, and applies the route's marks; it decides nothing about changes.
 *
 * - Mount: a `<ueb-blueprint data-readonly>` made with its constructor (no markup is parsed), then
 *   the side's T3D (lib/t3d.ts) handed straight to the renderer's paste parser. Asset text never
 *   passes through an HTML parser; the renderer draws it with Lit text bindings.
 * - Read-only (vendored patch 1): the only inputs are pan (drag with either mouse button) and wheel
 *   zoom; nodes, pins and links are inert.
 * - Titles: LoreHub's own title for node classes the renderer has no title for (anim state
 *   machines and their states, transitions, conduits; Enhanced Input events), and for any node it
 *   would otherwise name after its synthetic object name.
 * - Marks: nodes by GUID, wires by both ends (node GUID and PinId), from the route's marks only.
 *   Each drawn node carries its GUID (`data-lh-guid`); the host, the counts drawn (`data-drawn-*`).
 */
import { Blueprint, type LinkElement, type NodeElement, type PinElement } from "ueblueprint";
import type { GraphNodeView, GraphSideView } from "@lorehub/api-types";
import "../../vendor/ueblueprint/ueb-style.css";
import "./graph.css";
import { wireKey, type SideHighlights } from "../lib/graph.ts";
import { GENERIC_CLASS, nodeClass, sideToT3D, storedGuid } from "../lib/t3d.ts";

/** Classes ueblueprint has no title logic for: LoreHub's deterministic title names them (design 5.1, criterion 6). */
const OWN_TITLE: ReadonlySet<string> = new Set([
  "AnimGraphNode_StateMachine", "AnimStateNode", "AnimStateTransitionNode", "AnimStateConduitNode", "AnimStateEntryNode", "AnimStateAliasNode",
  "K2Node_EnhancedInputAction",
]);
/** The renderer's fallback title for a node it can't name is its object name, ours being synthetic. */
const FALLBACK_TITLE = /^lore\s*hub\s*node/i;

export interface MountedSide {
  /** Centres a drawn node; false when it isn't drawn here. */
  focus(guid: string): Promise<boolean>;
  /** Milliseconds from mounting until every node and wire finished rendering. */
  readonly renderMs: number;
  readonly drawn: { nodes: number; links: number; markedNodes: number; markedWires: number };
  destroy(): void;
}

const objectIndex = (el: NodeElement): number => {
  const m = /^LoreHubNode_(\d+)$/.exec(el.entity.getObjectName());
  return m ? Number(m[1]) : -1;
};

/** Draws `drawn` (indexes into `side.nodes`) of one side into `host`, which it empties first. */
export async function mountSide(host: HTMLElement, side: GraphSideView, drawn: readonly number[], highlights: SideHighlights): Promise<MountedSide> {
  const started = performance.now();
  host.replaceChildren();
  const blueprint = new Blueprint();
  blueprint.setAttribute("data-readonly", "");
  host.append(blueprint);
  await blueprint.updateComplete;
  // Paste centres the nodes' average position in the view.
  const [w, h] = blueprint.template.viewportSize;
  blueprint.mousePosition = [Math.round(w / 2), Math.round(h / 2)];
  const elements = blueprint.template.getPasteInputObject().pasted(sideToT3D(side, drawn));
  blueprint.unselectAll();
  await Promise.all(elements.map(e => e.updateComplete));
  await Promise.all(blueprint.getLinks().map(l => l.updateComplete));
  await blueprint.updateComplete;

  const stored = (el: NodeElement): GraphNodeView | undefined => side.nodes[objectIndex(el)];
  const byGuid = new Map<string, NodeElement>();
  let markedNodes = 0, markedWires = 0;
  for (const el of blueprint.getNodes()) {
    const n = stored(el);
    if (!n) continue;
    if (OWN_TITLE.has(n.class) || nodeClass(n) === GENERIC_CLASS || FALLBACK_TITLE.test(el.nodeDisplayName ?? "")) el.nodeDisplayName = n.title;
    if (n.id === undefined || n.ambiguousId) continue;
    byGuid.set(n.id, el);
    el.dataset.lhGuid = n.id;
    const mark = highlights.nodes.get(n.id);
    if (mark) { el.setAttribute("data-lh-mark", mark); markedNodes++; }
  }
  /** A pin's end: its node's GUID and its PinId, in the stored form. */
  const end = (p: PinElement | undefined): [string, string] | null => {
    const n = p?.nodeElement ? stored(p.nodeElement) : undefined;
    const pin = p ? storedGuid(p.entity.PinId.toString()) : null;
    return n?.id !== undefined && !n.ambiguousId && pin ? [n.id, pin] : null;
  };
  const links: LinkElement[] = blueprint.getLinks();
  for (const link of links) {
    const a = end(link.origin), b = end(link.target);
    if (!a || !b) continue;
    // The renderer's origin may be either end; the route's wires run from output to input.
    const mark = highlights.wires.get(wireKey(a[0], a[1], b[0], b[1])) ?? highlights.wires.get(wireKey(b[0], b[1], a[0], a[1]));
    if (mark) { link.setAttribute("data-lh-mark", mark); markedWires++; }
  }
  await Promise.all(blueprint.getNodes().map(e => e.updateComplete));
  const renderMs = performance.now() - started;
  // For the smoke checks (scripts/graph-viewer) and anyone inspecting the page.
  Object.assign(host.dataset, { renderMs: renderMs.toFixed(1), drawnNodes: blueprint.getNodes().length, drawnLinks: links.length, markedNodes, markedWires });

  return {
    renderMs,
    drawn: { nodes: blueprint.getNodes().length, links: links.length, markedNodes, markedWires },
    async focus(guid: string) {
      const el = byGuid.get(guid);
      if (!el) return false;
      for (const f of blueprint.querySelectorAll(".lh-focus")) f.classList.remove("lh-focus");
      el.classList.add("lh-focus");
      // The grid can expand while scrolling, so correct until centred (as in the prototype).
      for (let i = 0; i < 4; i++) {
        const vp = blueprint.template.viewportElement.getBoundingClientRect(), r = el.getBoundingClientRect();
        const dx = r.left + r.width / 2 - (vp.left + vp.width / 2), dy = r.top + r.height / 2 - (vp.top + vp.height / 2);
        if (Math.abs(dx) < 2 && Math.abs(dy) < 2) break;
        blueprint.scrollDelta(dx, dy);
        await blueprint.updateComplete;
      }
      return true;
    },
    destroy() { host.replaceChildren(); },
  };
}
