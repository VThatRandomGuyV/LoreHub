/**
 * Load a .uasset into a flat list of objects with decoded properties.
 *
 * The package summary and the name, import and export tables come from the
 * vendored uassets parser. Each export's tagged properties are decoded by
 * ./props.ts. Native data after the properties is decoded for graph nodes
 * (their pins); for every other object only a hash of it is kept.
 */
import type { UnreadableCode } from "@lorehub/core";
import { parsePackageTables } from "../../vendor/uassets/src/parser/parser.ts";
import { Cursor, hashBytes } from "./cursor.ts";
import { readSoftPathInline, readTaggedProps, textHasDevNotes, type DecodeContext, type Props } from "./props.ts";
import { readNodePins, type Pin } from "./pins.ts";

export interface UObject {
  /** FPackageIndex of this export (1-based). */
  index: number;
  /** Object name including its FName number, e.g. "BlackboardKeyType_Bool_0". */
  name: string;
  /** Class name, e.g. "K2Node_CallFunction". */
  className: string;
  /** Full class path, e.g. "/Script/BlueprintGraph.K2Node_CallFunction". */
  classPath: string;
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
  /**
   * Where the export's bytes are (absolute file offsets), as its export table entry gives them:
   * [start, scriptStart) native data before the tagged properties, [scriptStart, scriptEnd) the
   * tagged properties, [scriptEnd, end) native data after them. Not validated here: see layout.ts.
   */
  range: { start: number; scriptStart: number; scriptEnd: number; end: number };
  /** Where reading the tagged properties stopped (absolute), when they were read without an error. */
  propsEnd?: number;
}

export interface Package {
  packageName: string;
  engineVersion: string;
  fileVersionUE5: number;
  objects: UObject[];
  byPath: Map<string, UObject>;
  /** The package's bytes, for comparisons that hash regions the decoder does not read (generic.ts). */
  bytes: Uint8Array;
  /** Summary offsets the byte layout check uses (layout.ts). */
  offsets: { exportOffset: number; bulkDataStartOffset: number; payloadTocOffset: number; totalHeaderSize: number };
}

/**
 * Package formats this decoder reads (see docs/format-support.md). FileVersionUE5
 * 1012 (PROPERTY_TAG_COMPLETE_TYPE_NAME) is UE 5.4; 1018 is the newest seen, in
 * the UE 5.8.4 samples. Outside that range the layouts are unverified, so the
 * file is refused instead of decoded on a guess.
 */
export const SUPPORTED_UE5_VERSIONS = { min: 1012, max: 1018 } as const;
const PKG_UNVERSIONED_PROPERTIES = 0x00002000;
const PKG_FILTER_EDITOR_ONLY = 0x80000000;

/**
 * A readable package in a format this decoder deliberately does not decode (see
 * checkFormat). Unlike a corrupt or unreadable file, this is a known limit, so the
 * diff reports it as unsupported, with the reason, rather than as a failure.
 */
export class UnsupportedPackageError extends Error {
  /** The asset as the package tables describe it, when they could be read. */
  asset: { path: string; class: string; engine: string } | null = null;
  /** The reason as a typed code (#77). */
  code: UnreadableCode = "other";
}

/**
 * Throws UnsupportedPackageError when the package is not an editor-saved,
 * versioned-property package in the supported range.
 */
export function checkFormat(header: { fileVersionUE5: number; packageFlags: number; savedEngineVersionStr?: string }): void {
  const v = header.fileVersionUE5;
  if ((header.packageFlags & PKG_FILTER_EDITOR_ONLY) !== 0) {
    throw new UnsupportedPackageError("cooked package (editor-only data stripped); only editor-saved assets can be diffed");
  }
  if ((header.packageFlags & PKG_UNVERSIONED_PROPERTIES) !== 0) {
    throw new UnsupportedPackageError("unversioned properties (cooked package); only editor-saved assets can be diffed");
  }
  const saved = header.savedEngineVersionStr ? ` (UE ${header.savedEngineVersionStr.split(" ")[0]})` : "";
  if (v < SUPPORTED_UE5_VERSIONS.min) {
    const e = new UnsupportedPackageError(`package format UE5 ${v}${saved} is older than UE 5.4 (${SUPPORTED_UE5_VERSIONS.min}) and not supported`);
    e.code = "unreal_before_5_4";
    throw e;
  }
  if (v > SUPPORTED_UE5_VERSIONS.max) {
    throw new UnsupportedPackageError(`package format UE5 ${v}${saved} is newer than the newest verified format (${SUPPORTED_UE5_VERSIONS.max}, UE 5.8.4)`);
  }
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

  try {
    checkFormat(header);
  } catch (e) {
    if (e instanceof UnsupportedPackageError) {
      // Name the asset as the tables do, so an unsupported result still says what it is.
      const assetName = header.packageName.split("/").pop() ?? "";
      const i = exports.findIndex(x => x.outerIndex === 0 && fname(x.objectName, x.objectNameNumber) === assetName);
      // Older summaries may not name the package ("None"): then nothing is claimed.
      if (i >= 0) {
        const cls = exports[i].classIndex === 0 ? "Class" : objectPath(exports[i].classIndex).split(".").pop()!;
        e.asset = { path: header.packageName, class: cls, engine: header.savedEngineVersionStr };
      }
    }
    throw e;
  }

  const cursor = new Cursor(bytes);
  const ctx: DecodeContext = {
    names, fileVersionUE5: header.fileVersionUE5, ref: objectPath, softPaths: [],
    textDevNotes: textHasDevNotes(header.customVersions),
  };
  if (header.softObjectPathsCount > 0) {
    cursor.pos = header.softObjectPathsOffset;
    for (let i = 0; i < header.softObjectPathsCount; i++) ctx.softPaths.push(readSoftPathInline(cursor, ctx));
  }

  const objects: UObject[] = exports.map((exp, i) => {
    const index = i + 1;
    const classIndex = exp.classIndex;
    const classPath = classIndex === 0 ? "Class" : objectPath(classIndex);
    const className = classPath.split(".").pop()!;
    const serial = Number(exp.serialOffset);
    const obj: UObject = {
      index,
      name: fname(exp.objectName, exp.objectNameNumber),
      className,
      classPath,
      path: objectPath(index),
      outer: null,
      props: {},
      range: {
        start: serial,
        scriptStart: serial + Number(exp.scriptSerializationStartOffset),
        scriptEnd: serial + Number(exp.scriptSerializationEndOffset),
        end: serial + Number(exp.serialSize),
      },
    };
    const start = Number(exp.serialOffset) + Number(exp.scriptSerializationStartOffset);
    const end = Number(exp.serialOffset) + Number(exp.scriptSerializationEndOffset);
    if (end > start) {
      try {
        cursor.pos = start;
        obj.props = readTaggedProps(cursor, ctx, end, true);
        obj.propsEnd = cursor.pos;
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
    bytes,
    offsets: {
      exportOffset: header.exportOffset,
      bulkDataStartOffset: Number(header.bulkDataStartOffset),
      payloadTocOffset: Number(header.payloadTocOffset),
      totalHeaderSize: header.totalHeaderSize,
    },
  };
}
