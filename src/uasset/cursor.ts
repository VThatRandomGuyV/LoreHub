/** Minimal little-endian byte cursor. Every read throws a RangeError past `end`. */
export class Cursor {
  readonly bytes: Uint8Array;
  private readonly view: DataView;
  pos: number;

  constructor(bytes: Uint8Array, pos = 0) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = pos;
  }

  private take(n: number): number {
    const at = this.pos;
    if (n < 0 || at + n > this.bytes.byteLength) {
      throw new RangeError(`read of ${n} bytes at 0x${at.toString(16)} is past the end of the file`);
    }
    this.pos += n;
    return at;
  }

  u8(): number  { return this.view.getUint8(this.take(1)); }
  i8(): number  { return this.view.getInt8(this.take(1)); }
  i16(): number { return this.view.getInt16(this.take(2), true); }
  u16(): number { return this.view.getUint16(this.take(2), true); }
  i32(): number { return this.view.getInt32(this.take(4), true); }
  u32(): number { return this.view.getUint32(this.take(4), true); }
  i64(): number { return Number(this.view.getBigInt64(this.take(8), true)); }
  u64(): number { return Number(this.view.getBigUint64(this.take(8), true)); }
  f32(): number { return this.view.getFloat32(this.take(4), true); }
  f64(): number { return this.view.getFloat64(this.take(8), true); }
  bytesOf(n: number): Uint8Array { const at = this.take(n); return this.bytes.subarray(at, at + n); }

  /**
   * FString (int32 length incl. NUL terminator; negative means UTF-16LE), or
   * FUtf8String (int32 byte length, no terminator), used e.g. for soft
   * object sub-paths in 5.8. The NUL is stripped only when present.
   */
  fstring(): string {
    const len = this.i32();
    if (len === 0) return "";
    const s = len > 0
      ? new TextDecoder("utf-8").decode(this.bytesOf(len))
      : new TextDecoder("utf-16le").decode(this.bytesOf(-len * 2));
    return s.endsWith("\0") ? s.slice(0, -1) : s;
  }

  /** FGuid as Unreal prints it: four uint32 in hex, e.g. 0860974A-54521909-1502F504-A7DF92C4. */
  guid(): string {
    const p = [this.u32(), this.u32(), this.u32(), this.u32()];
    return p.map(x => x.toString(16).toUpperCase().padStart(8, "0")).join("-");
  }
}
