/**
 * Widget Blueprints: widgets and animations by name, and the compiled copy in the generated class
 * (issue #75). The packages are made by hand, with the objects and references the editor saves.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareSnapshots } from "../src/files.ts";
import { eventRecord } from "../src/records.ts";
import { buildSnapshot, type Snapshot } from "../src/snapshot.ts";
import type { Package, UObject } from "../src/uasset/package.ts";
import type { Props } from "../src/uasset/props.ts";

interface Widget { name: string; class: string; props: Props; slot: Props; children?: Widget[] }
/** A design: the root widget, the animations in order, and the ids the Blueprint keeps for their variables. */
interface Design { root?: Widget; animations?: [name: string, props?: Props][]; ids?: Record<string, string> }

const text = (name: string, props: Props = {}, slot: Props = {}): Widget => ({ name, class: "TextBlock", props, slot });
const panel = (name: string, children: Widget[], cls = "CanvasPanel", slot: Props = {}): Widget => ({ name, class: cls, props: {}, slot, children });

interface Options {
  /** The compiled copy's design, null when it was saved without its widgets. Default: the Blueprint's. */
  compiled?: Design | null;
  asset?: string;
  edit?: (byPath: Map<string, UObject>) => void;
}

function widgetBlueprint(design: Design, { compiled = design, asset = "WBP_Menu", edit }: Options = {}): Snapshot {
  const objects: UObject[] = [];
  const add = (name: string, className: string, outer: UObject | null, props: Props, module = "UMG"): UObject => {
    const o: UObject = {
      index: objects.length + 1, name, className, classPath: `/Script/${module}.${className}`,
      path: outer ? `${outer.path}.${name}` : name, outer, props, range: { start: 0, scriptStart: 0, scriptEnd: 0, end: 0 },
    };
    objects.push(o);
    return o;
  };
  const fill = (owner: UObject, d: Design | null, suffix: string) => {
    const tree = add("WidgetTree", "WidgetTree", owner, {});
    owner.props.WidgetTree = tree.path;
    const all: string[] = [];
    const put = (w: Widget): UObject => {
      const o = add(w.name, w.class, tree, { ...w.props });
      all.push(o.path);
      w.children?.forEach((c, i) => {
        const child = put(c);
        const slot = add(`${w.class}Slot_${i}`, `${w.class}Slot`, o, { ...c.slot, Parent: o.path, Content: child.path });
        child.props.Slot = slot.path;
        (o.props.Slots ??= [] as string[] as never);
        (o.props.Slots as string[]).push(slot.path);
      });
      return o;
    };
    if (d?.root) tree.props.RootWidget = put(d.root).path;
    // What the editor leaves in the copy of a class it saved without its widgets.
    tree.props.AllWidgets = d ? all : ["None", "None"];
    if (d?.animations) owner.props.Animations = d.animations.map(([name, props]) => add(`${name}${suffix}`, "WidgetAnimation", owner, { ...props }).path);
  };
  const cls = `${asset}_C`;
  const bp = add(asset, "WidgetBlueprint", null, { GeneratedClass: cls }, "UMGEditor");
  if (design.ids) bp.props.WidgetVariableNameToGuidMap = Object.entries(design.ids).map(([key, value]) => ({ key, value }));
  fill(bp, design, "");
  fill(add(cls, "WidgetBlueprintGeneratedClass", null, {}), compiled, "_INST");
  const byPath = new Map(objects.map(o => [o.path, o]));
  edit?.(byPath);
  const pkg: Package = {
    packageName: `/Game/UI/${asset}`, engineVersion: "5.7.2", fileVersionUE5: 1017, objects, byPath,
    bytes: new Uint8Array(0), offsets: { exportOffset: 0, bulkDataStartOffset: 0, payloadTocOffset: 0, totalHeaderSize: 0 },
  };
  return buildSnapshot(pkg);
}

const changes = (a: Snapshot, b: Snapshot) => compareSnapshots(a, b, false).changes;
const lines = (a: Snapshot, b: Snapshot) => changes(a, b).map(c => c.text);
const id = (n: number) => `${String(n).repeat(8)}-00000000-00000000-00000000`;

test("a widget inserted between others is one line, and the compiled copy of it is counted", () => {
  const bars = (extra: Widget[]) => ({ root: panel("Canvas", [text("Title"), ...extra, text("Health"), text("Stamina")]) });
  const [a, b] = [widgetBlueprint(bars([])), widgetBlueprint(bars([panel("Frame", [text("Glow")], "Overlay")]))];
  assert.deepEqual(lines(a, b), [
    "Widget added: Frame (Overlay, in Canvas after Title)",
    "Widget added: Glow (TextBlock, in Frame)",
    "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
  ]);
  assert.deepEqual(lines(b, a), [
    "Widget removed: Frame (Overlay, in Canvas after Title)",
    "Widget removed: Glow (TextBlock, in Frame)",
    "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
  ]);
  assert.deepEqual(changes(a, b)[2], {
    op: "changed", kind: "compiled", name: "Compiled copy", same: 2, of: 2,
    text: "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
  });
});

test("widgets: properties, place in the panel, another panel, order and class", () => {
  const root = (children: Widget[]) => ({ root: panel("Canvas", children) });
  const at = (Left: number) => ({ LayoutData: { Offsets: { Left } } });
  const a = widgetBlueprint(root([text("Title", { Text: "Hi" }, at(10)), text("Score"), panel("Box", [], "VerticalBox")]));
  assert.deepEqual(lines(a, widgetBlueprint(root([text("Title", { Text: "Hello" }, at(20)), text("Score"), panel("Box", [], "VerticalBox")]))), [
    "Widget Title: Slot.LayoutData.Offsets.Left 10 → 20",
    "Widget Title: Text Hi → Hello",
    "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
  ]);
  assert.deepEqual(lines(a, widgetBlueprint(root([text("Title", { Text: "Hi" }, at(10)), panel("Box", [text("Score")], "VerticalBox")]))), [
    "Widget Score: parent Canvas → Box",
    "Widget Score: Slot.$class CanvasPanelSlot → VerticalBoxSlot",
    "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
  ]);
  // Only the part that moved; the last child stayed where it was.
  const swapped = changes(a, widgetBlueprint(root([text("Score"), text("Title", { Text: "Hi" }, at(10)), panel("Box", [], "VerticalBox")])));
  assert.deepEqual(swapped.map(c => c.text), [
    "Widget Canvas: order of children Title, Score → Score, Title",
    "Compiled copy: has the same change to widgets and animations, not listed again",
  ]);
  assert.deepEqual(eventRecord(swapped[0]!), {
    op: "changed", kind: "widget", section: [{ label: "Canvas", id: "widget:Canvas" }], field: ["order of children"],
    before: { type: "list", text: "Title, Score" }, after: { type: "list", text: "Score, Title" },
  });
  // The same name, now another class: said once, never as one widget turning into the next.
  assert.deepEqual(lines(a, widgetBlueprint(root([{ ...text("Title", { Text: "Hi" }, at(10)), class: "RichTextBlock" }, text("Score"), panel("Box", [], "VerticalBox")]))), [
    "Widget Title: class TextBlock → RichTextBlock",
    "Compiled copy: has the same change to widgets and animations, not listed again",
  ]);
});

test("a renamed widget is a rename only when the asset's ids prove it, and its id is not a change of its own", () => {
  const design = (name: string, Text: string, ids?: Record<string, string>): Design => ({ root: panel("Canvas", [text(name, { Text }), text("Score")]), ...(ids && { ids }) });
  const proven = changes(widgetBlueprint(design("Energy", "Eng", { Canvas: id(1), Energy: id(2), Score: id(3) })), widgetBlueprint(design("Stamina", "Sta", { Canvas: id(1), Stamina: id(2), Score: id(3) })));
  assert.deepEqual(proven.map(c => c.text), [
    "Widget renamed: Energy → Stamina (TextBlock)",
    "Widget Stamina: Text Eng → Sta",
    "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
  ]);
  // Older assets save no ids. One id for two widgets, or an empty one, proves nothing either.
  for (const [x, y] of [[undefined, undefined], [{ Energy: id(2), Score: id(2) }, { Stamina: id(2), Score: id(2) }], [{ Energy: id(0) }, { Stamina: id(0) }]] as const) {
    assert.deepEqual(lines(widgetBlueprint(design("Energy", "Eng", x)), widgetBlueprint(design("Stamina", "Sta", y))).slice(0, 2), [
      "Widget removed: Energy (TextBlock, first in Canvas)",
      "Widget added: Stamina (TextBlock, first in Canvas)",
    ]);
  }
  // The old name went to a new widget, or the new name was another widget's: the ids still say which is which.
  const bar = (name: string, cls = "ProgressBar"): Widget => ({ name, class: cls, props: { Percent: 0.5 }, slot: {} });
  const bars = (ids: Record<string, string>, ...children: Widget[]) => widgetBlueprint({ root: panel("Canvas", children), ids: { Canvas: id(1), ...ids } });
  assert.deepEqual(lines(bars({ Bar: id(2) }, bar("Bar")), bars({ HealthBar: id(2), Bar: id(3) }, bar("HealthBar"), bar("Bar", "Overlay"))), [
    "Widget added: Bar (Overlay, in Canvas after HealthBar)",
    "Widget renamed: Bar → HealthBar (ProgressBar)",
    "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
  ]);
  const old = panel("Bar", [text("Label")], "Overlay");
  assert.deepEqual(lines(bars({ Bar: id(2), NewBar: id(3), Label: id(4) }, old, bar("NewBar")), bars({ Bar: id(3), Label: id(4) }, bar("Bar"), text("Label"))), [
    "Widget removed: Bar (Overlay, first in Canvas)",
    "Widget Label: parent Bar → Canvas (after Bar)",
    "Widget Label: Slot.$class OverlaySlot → CanvasPanelSlot",
    "Widget renamed: NewBar → Bar (ProgressBar)",
    "Compiled copy: has the same 4 changes to widgets and animations, not listed again",
  ]);
  // The copy was not compiled again: what the ids say of the Blueprint is not said of the copy.
  const stale = { root: panel("Canvas", [bar("Bar"), bar("HealthBar")]) };
  assert.deepEqual(lines(widgetBlueprint({ root: panel("Canvas", [bar("Bar")]), ids: { Bar: id(2) } }, { compiled: stale }), widgetBlueprint({ root: panel("Canvas", [bar("HealthBar")]), ids: { HealthBar: id(2) } }, { compiled: stale })),
    ["Widget renamed: Bar → HealthBar (ProgressBar)"]);
  // Deleted and made again under its old name: the id is all that says so.
  assert.deepEqual(lines(widgetBlueprint(design("Energy", "Eng", { Energy: id(2) })), widgetBlueprint(design("Energy", "Eng", { Energy: id(4) }))), [
    `Blueprint: WidgetVariableNameToGuidMap[Energy] ${id(2)} → ${id(4)}`,
  ]);
});

test("animations by name: inserted, edited, reordered", () => {
  const design = (...animations: [string, Props?][]): Design => ({ root: panel("Canvas", []), animations });
  const a = widgetBlueprint(design(["FadeIn", { Length: 1 }], ["FadeOut"]));
  assert.deepEqual(lines(a, widgetBlueprint(design(["Bump"], ["FadeIn", { Length: 2 }], ["FadeOut"]))), [
    "Animation added: Bump",
    "Animation FadeIn: Length 1 → 2",
    "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
  ]);
  assert.deepEqual(lines(a, widgetBlueprint(design(["FadeOut"], ["FadeIn", { Length: 1 }]))), [
    "Blueprint: order of animations FadeIn, FadeOut → FadeOut, FadeIn",
    "Compiled copy: has the same change to widgets and animations, not listed again",
  ]);
});

test("a compiled animation named otherwise goes by its label; one only the copy has stays listed", () => {
  // As UE 5.7 saves some copies: "WidgetAnimation_<n>", with the Blueprint's name as the label.
  const numbered = (o: Map<string, UObject>) => {
    const cls = o.get("WBP_Menu_C")!;
    cls.props.Animations = (cls.props.Animations as string[]).map((path, i) => {
      const animation = o.get(path)!;
      o.delete(path);
      Object.assign(animation, { name: `WidgetAnimation_${609 + i}`, path: `WBP_Menu_C.WidgetAnimation_${609 + i}` });
      o.set(animation.path, animation);
      return animation.path;
    });
  };
  const design = (Length: number, labels = ["Show", "Hide"]): Design => ({ root: panel("Canvas", []), animations: labels.map(l => [l, { DisplayLabel: l, Length }]) });
  const a = widgetBlueprint(design(1)), b = widgetBlueprint(design(2), { edit: numbered });
  assert.deepEqual(lines(a, b), [
    "Animation Show: Length 1 → 2",
    "Animation Hide: Length 1 → 2",
    "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
  ]);
  assert.deepEqual(lines(a, widgetBlueprint(design(1), { compiled: design(1, ["Show", "Hide", "Old"]), edit: numbered })), ["Compiled copy: Animation added: Old"]);
  // Two of one name: nothing says which is which.
  const twice = widgetBlueprint(design(1), { compiled: { root: panel("Canvas", []), animations: [["Show", { DisplayLabel: "Show" }], ["Hide", { DisplayLabel: "Show" }]] }, edit: numbered });
  assert.equal(twice.blueprint!.compiledWidgets!.animations, undefined);
});

test("an animation's bindings go by the widget they animate and their tracks by the property, not by their place", () => {
  const track = (property: string, props: Props = {}): Props => ({ $class: `${property}Track`, PropertyBinding: { PropertyPath: property }, ...props });
  const bound = (widget: string, n: number, Tracks: Props[] = [], SlotWidgetName = "None") => ({ id: id(n), widget: { ...(widget && { WidgetName: widget }), SlotWidgetName }, Tracks });
  const animation = (...bindings: ReturnType<typeof bound>[]) => {
    // As the engine keeps them: one entry per id, sorted by it.
    const scene = [...new Map(bindings.map(b => [b.id, b])).values()].sort((x, y) => (x.id < y.id ? -1 : 1));
    return widgetBlueprint({ root: panel("Canvas", []), animations: [["Fade", {
      AnimationBindings: bindings.map(({ id, widget }) => ({ ...widget, AnimationGuid: id })),
      MovieScene: { Possessables: scene.map(b => ({ Guid: b.id, Name: b.widget.WidgetName ?? "" })), ObjectBindings: scene.map(b => ({ ObjectGuid: b.id, Tracks: b.Tracks })) },
    }]] });
  };
  const told = (a: Snapshot, b: Snapshot) => changes(a, b).flatMap(c => (c.kind === "property" ? [`${c.op} ${c.name.replace("MovieScene.", "")}`] : []));
  const move = track("RenderTransform"), fade = track("RenderOpacity");
  const a = animation(bound("Image", 2, [move]));
  // One more animated widget, sorted before the other, and one more track before the one that was there.
  assert.deepEqual(told(a, animation(bound("Image", 2, [fade, { ...move, DisplayName: "Move" }]), bound("Title", 1, [fade]))), [
    "added AnimationBindings[Title]", "added ObjectBindings[Image].Tracks[RenderOpacity]", "changed ObjectBindings[Image].Tracks[RenderTransform].DisplayName", "added ObjectBindings[Title]", "added Possessables[Title]",
  ]);
  // Bound again: another id for the same widget. A widget's place in its panel is a binding of its own.
  assert.deepEqual(told(a, animation(bound("Image", 5, [move]))), ["changed AnimationBindings[Image].AnimationGuid", "changed ObjectBindings[Image].ObjectGuid", "changed Possessables[Image].Guid"]);
  assert.deepEqual(told(a, animation(bound("Image", 2, [move]), bound("Image", 1, [], "CanvasPanelSlot_0"))), ["added AnimationBindings[Image.Slot]", "added ObjectBindings[Image.Slot]", "added Possessables[Image.Slot]"]);
  // A name that is not one and the same binding on both sides proves nothing: the id does.
  assert.deepEqual(told(a, animation(bound("Photo", 2, [move]))), [`changed AnimationBindings[${id(2)}].WidgetName`, `changed Possessables[${id(2)}].Name`]);
  const added = (n: number) => ["AnimationBindings", "ObjectBindings", "Possessables"].map(list => `added ${list}[${id(n)}]`);
  assert.deepEqual(told(a, animation(bound("Image", 2, [move]), bound("Image", 1))), added(1));
  assert.deepEqual(told(a, animation(bound("Image", 2, [move]), bound("", 1))), added(1));
  // Two widgets that share a binding: what is animated is neither one's own.
  assert.deepEqual(told(animation(bound("Image", 2), bound("Title", 2)), animation(bound("Image", 2), bound("Title", 2, [fade]))), [`added ObjectBindings[${id(2)}].Tracks[RenderOpacity]`]);
  // Entries that nothing tells apart are compared by their place, as saved.
  assert.deepEqual(told(animation(bound("Image", 2), bound("Title", 2)), animation(bound("Image", 2), bound("Title", 2), bound("Logo", 3))), ["added AnimationBindings[2]", "added ObjectBindings[Logo]", "added Possessables[Logo]"]);
  assert.deepEqual(told(animation(bound("Image", 2, [move, move])), animation(bound("Image", 2, [move, move, fade]))), ["added ObjectBindings[Image].Tracks[2]"]);
});

test("the compiled copy: what only it has is listed as its own, never counted as the same", () => {
  const menu = (Text: string, extra: Widget[] = []): Design => ({ root: panel("Canvas", [text("Title", { Text }), ...extra]) });
  // The Blueprint was not compiled again: nothing in the copy changed, and nothing says it did.
  assert.deepEqual(lines(widgetBlueprint(menu("A")), widgetBlueprint(menu("B"), { compiled: menu("A") })), ["Widget Title: Text A → B"]);
  // Compiled again later: only the copy changed.
  const late = changes(widgetBlueprint(menu("B"), { compiled: menu("A") }), widgetBlueprint(menu("B")));
  assert.deepEqual(late.map(c => c.text), ["Compiled copy: Widget Title: Text A → B"]);
  assert.deepEqual(eventRecord(late[0]!).section, [{ label: "Compiled copy", id: "compiled" }, { label: "Title", id: "widget:Title" }]);
  // Another value before, and a widget added to both that is not the same widget.
  const both = changes(widgetBlueprint(menu("B"), { compiled: menu("A") }), widgetBlueprint(menu("C", [text("Hint", { Text: "x" }), text("Tip")]), { compiled: menu("C", [text("Hint", { Text: "y" }), text("Tip")]) }));
  assert.deepEqual(both.map(c => c.text), [
    "Widget added: Hint (TextBlock, in Canvas after Title)",
    "Widget added: Tip (TextBlock, in Canvas after Hint)",
    "Widget Title: Text B → C",
    "Compiled copy: has 1 of the 3 changes to widgets and animations, not listed again",
    "Compiled copy: Widget added: Hint (TextBlock, in Canvas after Title), not the same as the Blueprint's",
    "Compiled copy: Widget Title: Text A → C",
  ]);
  // Only the copy still had it, so nothing is said of the Blueprint's.
  assert.deepEqual(lines(widgetBlueprint(menu("A"), { compiled: menu("A", [text("Old")]) }), widgetBlueprint(menu("A"))), ["Compiled copy: Widget removed: Old (TextBlock, in Canvas after Title)"]);
});

test("the compiled copy: a widget at another place in its panel is not the same change", () => {
  const box = (...names: string[]): Design => ({ root: panel("Box", names.map(n => text(n)), "VerticalBox") });
  assert.deepEqual(lines(widgetBlueprint(box("A", "B")), widgetBlueprint(box("S", "A", "B"), { compiled: box("A", "B", "S") })), [
    "Widget added: S (TextBlock, first in Box)",
    "Compiled copy: Widget added: S (TextBlock, in Box after B)",
  ]);
  const moved = (...names: string[]): Design => ({ root: panel("Canvas", [...(names.includes("S") ? [] : [text("S")]), panel("Box", names.map(n => text(n)))]) });
  const told = changes(widgetBlueprint(moved("A", "B")), widgetBlueprint(moved("S", "A", "B"), { compiled: moved("A", "B", "S") }));
  assert.deepEqual(told.map(c => c.text), ["Widget S: parent Canvas → Box (first in it)", "Compiled copy: Widget S: parent Canvas → Box (after B)"]);
  assert.deepEqual(told.map(c => eventRecord(c).after), [{ type: "ref", text: "Box (first in it)" }, { type: "ref", text: "Box (after B)" }]);
});

test("a compiled copy saved without its widgets is one line, not every widget gone", () => {
  const menu: Design = { root: panel("Canvas", [text("Title"), text("Score")]) };
  const gone = changes(widgetBlueprint(menu), widgetBlueprint(menu, { compiled: null }));
  assert.deepEqual(gone.map(c => c.text), [
    "Compiled copy: saved widgets 3 → 0",
    "Compiled copy: WidgetTree.RootWidget reset to the default (was Canvas)",
  ]);
  // A copy that never had one is as empty as before.
  assert.deepEqual(lines(widgetBlueprint({}), widgetBlueprint(menu, { compiled: null })).filter(l => l.includes("saved widgets")), []);
  assert.deepEqual(gone.map(c => eventRecord(c).section), [[{ label: "Compiled copy", id: "compiled" }], [{ label: "Compiled copy", id: "compiled" }]]);
});

test("a renamed asset does not change its widgets", () => {
  const menu: Design = { root: panel("Canvas", [text("Title"), panel("Box", [text("Score")], "VerticalBox")]), animations: [["FadeIn"]] };
  assert.deepEqual(lines(widgetBlueprint(menu), widgetBlueprint(menu, { asset: "WBP_MainMenu" })), []);
});

test("a widget's own variable called Slots is a property, not the children of a panel", () => {
  const design = (extra: Widget[], Slots: Props[string]): Design => ({ root: panel("Canvas", [...extra, { name: "Bag", class: "WBP_Bag_C", props: { Slots }, slot: {} }, text("Title")]) });
  for (const [was, now, change] of [[20, 24, "Slots 20 → 24"], [["Sword"], ["Bow"], "Slots[0] Sword → Bow"]] as const) {
    assert.deepEqual(lines(widgetBlueprint(design([], was as Props[string])), widgetBlueprint(design([text("Hint")], now as Props[string]))), [
      "Widget added: Hint (TextBlock, first in Canvas)",
      `Widget Bag: ${change}`,
      "Compiled copy: has the same 2 changes to widgets and animations, not listed again",
    ]);
  }
});

test("lists that don't prove which widget is which are compared as saved", () => {
  const menu = (Text: string): Design => ({ root: panel("Canvas", [text("Title", { Text }), text("Score")]) });
  const [tree, canvas] = ["WBP_Menu.WidgetTree", "WBP_Menu.WidgetTree.Canvas"];
  const edits: Record<string, (o: Map<string, UObject>) => void> = {
    "a widget the list does not have": o => { o.get(tree)!.props.AllWidgets = [canvas, `${tree}.Title`]; },
    "a widget listed twice": o => { (o.get(tree)!.props.AllWidgets as string[]).push(canvas); },
    "a reference that leads nowhere": o => { (o.get(tree)!.props.AllWidgets as string[])[2] = `${tree}.Gone`; },
    "a slot of another panel": o => { o.get(`${canvas}.CanvasPanelSlot_1`)!.props.Parent = `${tree}.Title`; },
    "two slots with one widget": o => { o.get(`${canvas}.CanvasPanelSlot_1`)!.props.Content = `${tree}.Title`; },
    "a panel whose slot is gone": o => { (o.get(canvas)!.props.Slots as string[])[1] = `${canvas}.Gone`; },
    "slots that could not be decoded": o => { o.get(canvas)!.props.Slots = { $unparsed: "ArrayProperty", bytes: 12, hash: "h" }; },
    "a list that could not be decoded": o => { o.get(tree)!.props.AllWidgets = { $unparsed: "ArrayProperty", bytes: 12, hash: "h" }; },
  };
  for (const [why, edit] of Object.entries(edits)) {
    const s = widgetBlueprint(menu("A"), { edit });
    assert.equal(s.blueprint!.widgets!.tree, undefined, why);
    // One side is enough: what both sides save is then compared where it is saved, and nothing is lost.
    const told = lines(s, widgetBlueprint(menu("B")));
    assert.ok(told.some(t => t.startsWith("Blueprint: WidgetTree.")), why);
    assert.ok(told.every(t => !t.startsWith("Widget ")), why);
    assert.ok(told.includes("Compiled copy: Widget Title: Text A → B"), why);
  }
});
