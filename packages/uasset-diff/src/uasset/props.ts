/**
 * Tagged-property value decoder for UE 5.4+ packages
 * (FileVersionUE5 >= PROPERTY_TAG_COMPLETE_TYPE_NAME, 1012).
 *
 * The vendored uassets parser reads the property *tags* but keeps nested
 * struct values as raw bytes. This decoder returns real values, recursing
 * into structs, arrays, sets and maps. Any property it cannot decode is kept
 * as `{ $unparsed: <type>, bytes: <n>, hash }`, so one unknown struct never hides
 * the rest of an object.
 *
 * Wire format (per tag): FName name ("None" ends the list), FPropertyTypeName
 * type, int32 size, uint8 flags, [int32 arrayIndex], [FGuid propertyGuid],
 * [extension bytes], then `size` bytes of value.
 */
import { Cursor, hashBytes } from "./cursor.ts";

export type Value = null | boolean | number | string | Value[] | { [key: string]: Value };
export type Props = { [key: string]: Value };

export interface DecodeContext {
  names: string[];
  fileVersionUE5: number;
  /** Resolve an FPackageIndex to a readable object path ("None" for 0). */
  ref(index: number): string;
  /** The package's soft object path table (UE5 stores soft paths as an index into it). */
  softPaths: string[];
}

const UE5_ADD_SOFTOBJECTPATH_LIST = 1008;

interface TypeName { name: string; params: TypeName[] }

const UE5_PROPERTY_TAG_EXTENSION_AND_OVERRIDABLE_SERIALIZATION = 1011;
const UE5_PROPERTY_TAG_COMPLETE_TYPE_NAME = 1012;

const TAG_HAS_ARRAY_INDEX   = 0x01;
const TAG_HAS_PROPERTY_GUID = 0x02;
const TAG_HAS_EXTENSIONS    = 0x04;
const TAG_NATIVE_SERIALIZE  = 0x08;
const TAG_BOOL_TRUE         = 0x10;

export function readFName(c: Cursor, ctx: DecodeContext): string {
  const index = c.i32();
  const number = c.i32();
  const base = ctx.names[index];
  if (base === undefined) throw new RangeError(`name index ${index} out of range`);
  return number === 0 ? base : `${base}_${number - 1}`;
}

function readTypeName(c: Cursor, ctx: DecodeContext): TypeName {
  const name = readFName(c, ctx);
  const count = c.i32();
  const params: TypeName[] = [];
  for (let i = 0; i < count; i++) params.push(readTypeName(c, ctx));
  return { name, params };
}

function typeString(t: TypeName): string {
  return t.params.length ? `${t.name}<${t.params.map(typeString).join(",")}>` : t.name;
}

/**
 * Read a None-terminated tagged-property list ending at or before `end`.
 * `isObject` is true for a UObject's own properties (they carry a one-byte
 * serialization-control preamble) and false for a struct's properties.
 */
export function readTaggedProps(c: Cursor, ctx: DecodeContext, end: number, isObject: boolean): Props {
  if (ctx.fileVersionUE5 < UE5_PROPERTY_TAG_COMPLETE_TYPE_NAME) {
    throw new Error(`package format UE5 ${ctx.fileVersionUE5} is older than 5.4 and not supported`);
  }
  if (isObject && ctx.fileVersionUE5 >= UE5_PROPERTY_TAG_EXTENSION_AND_OVERRIDABLE_SERIALIZATION) {
    const control = c.u8();
    if (control & 0x02) c.u8(); // overridable operation
  }

  const out: Props = {};
  while (c.pos < end) {
    const name = readFName(c, ctx);
    if (name === "None") break;
    const type = readTypeName(c, ctx);
    const size = c.i32();
    const flags = c.u8();
    const arrayIndex = flags & TAG_HAS_ARRAY_INDEX ? c.i32() : 0;
    if (flags & TAG_HAS_PROPERTY_GUID) c.bytesOf(16);
    if (flags & TAG_HAS_EXTENSIONS) {
      const ext = c.u8();
      if (ext & 0x02) { c.u8(); c.u8(); } // overridable info
    }

    const valueStart = c.pos;
    const valueEnd = valueStart + size;
    let value: Value;
    if (type.name === "BoolProperty") {
      value = (flags & TAG_BOOL_TRUE) !== 0;
    } else {
      try {
        value = readValue(c, ctx, type, valueEnd, (flags & TAG_NATIVE_SERIALIZE) !== 0, false);
        if (c.pos !== valueEnd) throw new Error("size mismatch");
      } catch {
        // Keep a hash so a change to a value we cannot read is still detected.
        value = { $unparsed: typeString(type), bytes: size, hash: hashBytes(c.bytes.subarray(valueStart, valueEnd)) };
      }
    }
    c.pos = valueEnd;
    out[arrayIndex ? `${name}[${arrayIndex}]` : name] = value;
  }
  return out;
}

/** FArchive writes bool as uint32. Anything but 0/1 means we are misaligned. */
export function readBool32(c: Cursor): boolean {
  const v = c.u32();
  if (v > 1) throw new Error(`expected bool32 at 0x${(c.pos - 4).toString(16)}, got ${v}`);
  return v === 1;
}

export interface PinType {
  category: string;
  subCategory: string;
  subCategoryObject: string;
  /** 0 none, 1 array, 2 set, 3 map */
  container: number;
  isReference: boolean;
  isConst: boolean;
  /** Map value type (container === 3). */
  value?: { category: string; subCategory: string; subCategoryObject: string };
}

/**
 * FEdGraphPinType::Serialize (native layout, UE 5.8): used both for
 * Blueprint variable types and for graph pin types.
 */
export function readPinType(c: Cursor, ctx: DecodeContext): PinType {
  const category = readFName(c, ctx);
  const subCategory = readFName(c, ctx);
  const subCategoryObject = ctx.ref(c.i32());
  const container = c.u8();
  let value: PinType["value"];
  if (container === 3) {
    // FEdGraphTerminalType. Layout from engine source; no map pin in the samples yet.
    value = { category: readFName(c, ctx), subCategory: readFName(c, ctx), subCategoryObject: ctx.ref(c.i32()) };
    readBool32(c); readBool32(c); readBool32(c); // const, weak pointer, UObject wrapper
  }
  const isReference = readBool32(c);
  readBool32(c);          // bIsWeakPointer
  c.i32();                // member reference: MemberParent
  readFName(c, ctx);      //                   MemberName
  c.bytesOf(16);          //                   MemberGuid
  const isConst = readBool32(c);
  readBool32(c);          // bIsUObjectWrapper
  readBool32(c);          // bSerializeAsSinglePrecisionFloat
  return { category, subCategory, subCategoryObject, container, isReference, isConst, value };
}

type NativeReader = (c: Cursor, ctx: DecodeContext) => Value;
const xyz = (c: Cursor) => ({ X: c.f64(), Y: c.f64(), Z: c.f64() });

/** Structs with a native binary layout instead of tagged properties. */
const NATIVE_STRUCTS: Record<string, NativeReader> = {
  Guid:        c => c.guid(),
  Vector:      xyz,
  Vector2D:    c => ({ X: c.f64(), Y: c.f64() }),
  Vector4:     c => ({ X: c.f64(), Y: c.f64(), Z: c.f64(), W: c.f64() }),
  Rotator:     c => ({ Pitch: c.f64(), Yaw: c.f64(), Roll: c.f64() }),
  Quat:        c => ({ X: c.f64(), Y: c.f64(), Z: c.f64(), W: c.f64() }),
  LinearColor: c => ({ R: c.f32(), G: c.f32(), B: c.f32(), A: c.f32() }),
  Color:       c => { const [B, G, R, A] = [c.u8(), c.u8(), c.u8(), c.u8()]; return { R, G, B, A }; },
  IntPoint:    c => ({ X: c.i32(), Y: c.i32() }),
  IntVector:   c => ({ X: c.i32(), Y: c.i32(), Z: c.i32() }),
  Box:         c => ({ Min: xyz(c), Max: xyz(c), IsValid: c.u8() !== 0 }),
  DateTime:    c => c.i64(),
  Timespan:    c => c.i64(),
  FrameNumber: c => c.i32(),
  DeprecateSlateVector2D: c => ({ X: c.f32(), Y: c.f32() }),
  EdGraphPinType: (c, ctx) => JSON.parse(JSON.stringify(readPinType(c, ctx))) as Value,
};

/** An FSoftObjectPath written out in full (the soft path table's own format). */
export function readSoftPathInline(c: Cursor, ctx: DecodeContext): string {
  const pkg = readFName(c, ctx);
  const asset = readFName(c, ctx);
  const sub = c.fstring();
  if (pkg === "None") return "None";
  return `${pkg}.${asset}${sub ? ":" + sub : ""}`;
}

/** An FSoftObjectPath inside property data: an index into the soft path table since UE5 1008. */
function readSoftPath(c: Cursor, ctx: DecodeContext): string {
  if (ctx.fileVersionUE5 < UE5_ADD_SOFTOBJECTPATH_LIST) return readSoftPathInline(c, ctx);
  const i = c.i32();
  const path = ctx.softPaths[i];
  if (path === undefined) throw new RangeError(`soft object path index ${i} out of range`);
  return path;
}

/**
 * FText: uint32 flags, int8 history type, then history data. Only None (-1)
 * and Base (0) are decoded. In 5.8 a Base history is followed by a uint32 we
 * don't interpret; it was 0 in every sample, so anything else is treated as
 * an unknown layout.
 */
export function readText(c: Cursor): string {
  c.u32(); // flags
  const history = c.i8();
  if (history === -1) {
    // FArchive serializes bool as 4 bytes.
    return c.u32() ? c.fstring() : "";
  }
  if (history === 0) {
    c.fstring(); // namespace
    c.fstring(); // key
    const source = c.fstring();
    if (c.u32() !== 0) throw new Error("unexpected data after FText Base history");
    return source;
  }
  throw new Error(`FText history ${history} not decoded`);
}

/**
 * Decode one value. `end` bounds the value. `native` is the tag's
 * HasBinaryOrNativeSerialize flag. `inContainer` is true for array, set and
 * map elements, which have no per-element size.
 */
function readValue(c: Cursor, ctx: DecodeContext, t: TypeName, end: number, native: boolean, inContainer: boolean): Value {
  switch (t.name) {
    case "BoolProperty":    return c.u8() !== 0; // only reached inside containers
    case "Int8Property":    return c.i8();
    case "Int16Property":   return c.i16();
    case "UInt16Property":  return c.u16();
    case "IntProperty":     return c.i32();
    case "UInt32Property":  return c.u32();
    case "Int64Property":   return c.i64();
    case "UInt64Property":  return c.u64();
    case "FloatProperty":   return c.f32();
    case "DoubleProperty":  return c.f64();
    case "StrProperty":     return c.fstring();
    case "NameProperty":    return readFName(c, ctx);
    case "TextProperty":    return readText(c);

    case "ByteProperty":
      // A byte that names an enum value is stored as an FName in a tag.
      return !inContainer && end - c.pos === 8 ? readFName(c, ctx) : c.u8();
    case "EnumProperty":
      return readFName(c, ctx);

    case "ObjectProperty":
    case "ClassProperty":
    case "WeakObjectProperty":
    case "InterfaceProperty":
      return ctx.ref(c.i32());
    case "LazyObjectProperty":
      return c.guid();
    case "SoftObjectProperty":
    case "SoftClassProperty":
      return readSoftPath(c, ctx);

    case "DelegateProperty":
      return { object: ctx.ref(c.i32()), function: readFName(c, ctx) };
    case "MulticastInlineDelegateProperty":
    case "MulticastSparseDelegateProperty": {
      const n = c.i32();
      const out: Value[] = [];
      for (let i = 0; i < n; i++) out.push({ object: ctx.ref(c.i32()), function: readFName(c, ctx) });
      return out;
    }

    case "StructProperty": {
      const structName = t.params[0]?.name ?? "";
      const reader = NATIVE_STRUCTS[structName];
      if (reader) return reader(c, ctx);
      if (structName === "SoftObjectPath" || structName === "SoftClassPath") return readSoftPath(c, ctx);
      if (native) throw new Error(`native struct ${structName} not decoded`);
      return readTaggedProps(c, ctx, end, false);
    }

    case "ArrayProperty": {
      const inner = t.params[0];
      const n = c.i32();
      const out: Value[] = [];
      for (let i = 0; i < n; i++) out.push(readValue(c, ctx, inner, end, native, true));
      return out;
    }
    case "SetProperty": {
      const inner = t.params[0];
      const removed = c.i32();
      for (let i = 0; i < removed; i++) readValue(c, ctx, inner, end, false, true);
      const n = c.i32();
      const out: Value[] = [];
      for (let i = 0; i < n; i++) out.push(readValue(c, ctx, inner, end, false, true));
      return out;
    }
    case "MapProperty": {
      const [k, v] = t.params;
      const removed = c.i32();
      for (let i = 0; i < removed; i++) readValue(c, ctx, k, end, false, true);
      const n = c.i32();
      const out: Value[] = [];
      for (let i = 0; i < n; i++) {
        out.push({ key: readValue(c, ctx, k, end, false, true), value: readValue(c, ctx, v, end, false, true) });
      }
      return out;
    }
    case "OptionalProperty":
      return c.u8() ? readValue(c, ctx, t.params[0], end, native, true) : null;

    default:
      throw new Error(`property type ${t.name} not decoded`);
  }
}
