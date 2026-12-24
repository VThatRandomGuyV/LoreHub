/**
 * The reader's hard limits and the comparison's output bounds (docs/unity-diff.md, "Limits").
 *
 * Hard limits are checked while reading. Exceeding one makes the file `error` with a fixed
 * message: nothing is ever compared from a file that was not read completely. Output bounds
 * apply after reading: they cut or count what is shown, never what is matched, and the result
 * says so (a count, a warning or partial).
 *
 * Values follow the Y1 contract (docs/design/unity-diff-research.md, 9.2.2; owner decision
 * Y-D12). Measured in Y2 (scripts/measure/unity-diff.ts; docs/unity-diff.md, "Measurements"):
 * every case at these bounds fits in 512 MiB of heap, half the worker's, so none was lowered.
 */
export interface Limits {
  /** Bytes per file, checked before any decoding (as `DEFAULT_REPORT_LIMITS.maxFileBytes`). */
  maxFileBytes: number;
  /** Documents per file. */
  maxDocuments: number;
  /** Values (mappings, sequences, scalars, references) per file. */
  maxNodes: number;
  /** Values for both sides of one comparison together: bounds the two-sided memory. */
  maxNodesTotal: number;
  /** Collection nesting, block and flow alike. */
  maxDepth: number;
  /**
   * Sequences in a run of the compact nested form (`- - …`), counting the outer one: Unity's
   * PolygonCollider2D `m_Paths` is 2 (G1.5 D2). Deeper is an error, as every other hard limit.
   * Flow sequences (`[[…]]`) and the indented nested form, which processor version 5 already
   * read, are bounded by `maxDepth`, as before (F167).
   */
  maxSequenceDepth: number;
  /** Characters per source line. */
  maxLineLength: number;
  /** Characters per decoded scalar, checked before each piece is appended. */
  maxScalarLength: number;
  /** Characters per mapping key, block and flow. */
  maxKeyLength: number;
  /** Source characters of one flow collection (outermost bracket to its closing bracket). */
  maxFlowSource: number;
  /** Entries per flow collection. */
  maxFlowEntries: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxFileBytes: 64 * 1024 * 1024,
  maxDocuments: 262_144,
  maxNodes: 2_097_152,
  maxNodesTotal: 2_097_152 * 2,
  maxDepth: 64,
  maxSequenceDepth: 8,
  maxLineLength: 16 * 1024 * 1024,
  maxScalarLength: 16 * 1024 * 1024,
  maxKeyLength: 1024,
  maxFlowSource: 64 * 1024,
  maxFlowEntries: 1024,
});

/** Bytes searched for a NUL byte (binary sniff). */
export const SNIFF_BYTES = 8 * 1024;

// ---- Output bounds (graceful: counted or cut, never an error) --------------------------------

/** Changes kept per file; further ones are counted (`omittedChanges`) and the result is partial. */
export const MAX_CHANGES = 1000;
/** Above this many cells (members before × members after), an order line names no members. */
export const MAX_ORDER_CELLS = 4_000_000;
/** Members order-compared in one file, all lists together; later lists name no members. */
export const MAX_ORDER_MEMBERS = 4_000_000;
/** Steps of one hierarchy walk (m_Father chain). */
export const MAX_HIERARCHY_DEPTH = 1024;
/** Labels, values and property paths in a change line. */
export const MAX_VALUE_TEXT = 200;
/** How much of two long values that have to be written out (lists, quoted text) is compared to find where they differ (#73); past it, each is cut from its start. */
export const MAX_COMPARED_TEXT = 1024 * 1024;
/** How much text is written out for that in one file, all its values together; past it, each value is cut from its start. */
export const MAX_COMPARED_TOTAL = 16 * MAX_COMPARED_TEXT;
/** A mapping key inside a property path or label. */
export const MAX_KEY_TEXT = 40;
/**
 * A change's `field` (a property path, an override's path and target, a list): cut as it is
 * built and again when the change is kept (F137). Display only: matching uses exact keys.
 */
export const MAX_FIELD_TEXT = 300;
/** One example in a partial reason or warning. */
export const MAX_EXAMPLE_TEXT = 500;
/** One summary line. */
export const MAX_CHANGE_TEXT = 1000;
/** Members named in one membership or order line. */
export const MAX_NAMED_MEMBERS = 10;
/** Example labels kept per partial reason or warning. */
export const MAX_EXAMPLES = 3;

// ---- Nested sequences (G1.5 D2) --------------------------------------------------------------

/**
 * Leaf elements (values that are not sequences) of one side's nested-sequence value compared
 * position by position. Above it, the field is not compared on either side and the file is
 * partial (`field not compared: …`).
 */
export const MAX_NESTED_ELEMENTS = 10_000;
/** Rows listed for one nested-sequence field; the rest are counted in its summary line. */
export const MAX_NESTED_ROWS = 50;
/** Distinct `field not compared` reasons listed per file; the rest are counted in one more. */
export const MAX_FIELD_REASONS = 10;
