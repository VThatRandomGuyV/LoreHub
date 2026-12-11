/**
 * Synthetic Blueprint comparisons with graph views, for the producer's graph-view tests and the
 * fake worker's "views" modes: real uasset-diff output (events, text and views) from snapshots
 * built in memory. No samples, no assets.
 */
import type { HandlerOutput } from "@lorehub/core";
import { buildGraphViews, compareSnapshots, formatText, type Snapshot } from "@lorehub/uasset-diff";

const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");
export const G = (n: number, tag = "A") => `${tag.repeat(8)}-00000000-00000000-${hex(n)}`;

type Node = NonNullable<Snapshot["blueprint"]>["graphs"][number]["nodes"][number];
const pin = (node: string, i: number, name: string, direction: "in" | "out", defaultValue = "") =>
  ({ id: G(Number.parseInt(node.slice(-8), 16) * 10 + i, "B"), name, direction, type: "exec", defaultValue, links: [] as string[], linkedPins: [] as { node: string; pinId: string }[] });

function node(id: string, title: string, x: number, comment: string, value: string): Node {
  return {
    id, path: `BP_Synthetic.Graph.${title}`, class: "K2Node_CallFunction", title, pos: [x, 0], comment, enabled: true, props: {},
    pins: [pin(id, 1, "execute", "in"), pin(id, 2, "then", "out"), pin(id, 3, "Value", "in", value)],
  };
}

/**
 * A Blueprint with `graphs` function graphs of `nodes` chained nodes each. `changed` sets a comment on
 * the first node of every graph (one event per graph). `value` is the default of every node's
 * Value pin: unchanged between sides, so it appears in views and never in events.
 */
export function blueprint(opts: { graphs: number; nodes: number; changed: boolean; value?: string; file?: number }): Snapshot {
  const base = (opts.file ?? 0) * 100_000;
  const graphs = Array.from({ length: opts.graphs }, (_, g) => {
    const nodes = Array.from({ length: opts.nodes }, (_, i) =>
      node(G(base + g * 1000 + i + 1), `N${g}_${i}`, i * 300, opts.changed && i === 0 ? "changed" : "", opts.value ?? ""));
    for (let i = 0; i + 1 < nodes.length; i++) {
      const out = nodes[i]!.pins[1]!, inp = nodes[i + 1]!.pins[0]!;
      out.links.push(`${nodes[i + 1]!.id}/execute`); out.linkedPins!.push({ node: nodes[i + 1]!.id, pinId: inp.id! });
      inp.links.push(`${nodes[i]!.id}/then`); inp.linkedPins!.push({ node: nodes[i]!.id, pinId: out.id! });
    }
    return { id: G(base + g + 1, "C"), name: `F${g}`, kind: "function", nodes };
  });
  return {
    asset: { path: "/Game/BP_Synthetic", class: "Blueprint", engine: "5.8.4" },
    blueprint: { parentClass: "Actor", interfaces: [], variables: [], components: [], graphs, defaults: {} },
    errors: [], warnings: [],
  };
}

/** uasset-diff's handler output for a synthetic comparison: one semantic view per graph. */
export function viewOutput(opts: { graphs: number; nodes: number; value?: string; file?: number }): HandlerOutput {
  const a = blueprint({ ...opts, changed: false }), b = blueprint({ ...opts, changed: true });
  const result = compareSnapshots(a, b, false);
  const views = buildGraphViews(a, b, result.changes);
  return { status: result.status, summary: formatText(result), warnings: result.warnings, result, ...(views && { graphViews: views }) };
}
