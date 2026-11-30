/**
 * Load a .uasset into a flat list of objects with decoded properties.
 *
 * The package summary and the name, import and export tables come from the
 * vendored uassets parser. Each export's tagged properties are decoded by
 * ./props.ts. Native data after the properties is decoded for graph nodes
 * (their pins); for every other object only a hash of it is kept.
 */
import { parsePackageTables } from "../../vendor/uassets/src/parser/parser.ts";
import { Cursor, hashBytes } from "./cursor.ts";
import { readSoftPathInline, readTaggedProps, type DecodeContext, type Props } from "./props.ts";
import { readNodePins, type Pin } from "./pins.ts";

export interface UObject {
  /** FPackageIndex of this export (1-based). */
  index: number;
  /** Object name including its FName number, e.g. "BlackboardKeyType_Bool_0". */
  name: string;
  /** Class name, e.g. "K2Node_CallFunction". */
  className: string;
  /** Path inside the package, e.g. "BP_Foo.EventGraph.K2Node_Event_0". */
  path: string;
  outer: UObject | null;
  props: Props;
  /** Graph-node pins (only for objects inside a graph). */
  pins?: Pin[];
  /** Hash of the native data after the properties, for objects whose native data is not decoded. */
  native?: string;
  /** Set when the property block or the pins could not be decoded. */
  error?: string;
}

export interface Package {
  packageName: string;
  engineVersion: string;
  fileVersionUE5: number;
  objects: UObject[];
  byPath: Map<string, UObject>;
}

export function loadPackage(bytes: Uint8Array): Package {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const { header, names, imports, exports } = parsePackageTables(buffer);

  const fname = (index: number, number: number) =>
    (names[index] ?? `<name#${index}>`) + (number ? `_${number - 1}` : "");

  const pathCache = new Map<number, string>();
  const objectPath = (index: number): string => {
    if (index === 0) return "None";
    const cached = pathCache.get(index);
    if (cached !== undefined) return cached;
    const entry = index > 0 ? exports[index - 1] : imports[-index - 1];
    if (!entry) return `<bad index ${index}>`;
    const own = fname(entry.objectName, entry.objectNameNumber);
    const path = entry.outerIndex === 0 ? own : `${objectPath(entry.outerIndex)}.${own}`;
    pathCache.set(index, path);
    return path;
  };

  const cursor = new Cursor(bytes);
  const ctx: DecodeContext = { names, fileVersionUE5: header.fileVersionUE5, ref: objectPath, softPaths: [] };
  if (header.softObjectPathsCount > 0) {
    cursor.pos = header.softObjectPathsOffset;
    for (let i = 0; i < header.softObjectPathsCount; i++) ctx.softPaths.push(readSoftPathInline(cursor, ctx));
  }

  const objects: UObject[] = exports.map((exp, i) => {
    const index = i + 1;
    const classIndex = exp.classIndex;
    const className = classIndex === 0 ? "Class" : objectPath(classIndex).split(".").pop()!;
    const obj: UObject = {
      index,
      name: fname(exp.objectName, exp.objectNameNumber),
      className,
      path: objectPath(index),
      outer: null,
      props: {},
    };
    const start = Number(exp.serialOffset) + Number(exp.scriptSerializationStartOffset);
    const end = Number(exp.serialOffset) + Number(exp.scriptSerializationEndOffset);
    if (end > start) {
      try {
        cursor.pos = start;
        obj.props = readTaggedProps(cursor, ctx, end, true);
      } catch (e) {
        obj.error = (e as Error).message;
      }
    }
    return obj;
  });
  exports.forEach((exp, i) => {
    if (exp.outerIndex > 0) objects[i].outer = objects[exp.outerIndex - 1];
  });

  // Nodes are the objects whose outer is a graph (EdGraph and its subclasses).
  exports.forEach((exp, i) => {
    const obj = objects[i];
    if (obj.error || !obj.outer?.className.endsWith("Graph")) return;
    const start = Number(exp.serialOffset) + Number(exp.scriptSerializationEndOffset);
    const end = Number(exp.serialOffset) + Number(exp.serialSize);
    try {
      obj.pins = readNodePins(bytes, start, end, ctx);
    } catch (e) {
      obj.error = `pins: ${(e as Error).message}`;
    }
  });

  exports.forEach((exp, i) => {
    const obj = objects[i];
    if (obj.pins) return;
    const start = Number(exp.serialOffset) + Number(exp.scriptSerializationEndOffset);
    const end = Number(exp.serialOffset) + Number(exp.serialSize);
    if (end > start && end <= bytes.byteLength) obj.native = hashBytes(bytes.subarray(start, end));
  });

  return {
    packageName: header.packageName,
    engineVersion: header.savedEngineVersionStr,
    fileVersionUE5: header.fileVersionUE5,
    objects,
    byPath: new Map(objects.map(o => [o.path, o])),
  };
}
