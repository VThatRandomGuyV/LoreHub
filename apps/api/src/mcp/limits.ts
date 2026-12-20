/** Read-only MCP limits (docs/mcp.md, "Limits"). The configuration can lower these, not raise them. */
export interface McpLimits {
  /** Revisions one search call examines. */
  searchRevisionsPerCall: number;
  /** The largest range a search may cover (`last_revisions`, or a from/to range), over all its calls. */
  searchRangeRevisions: number;
  /** Rows one search call examines (checked between revisions). */
  searchRowsPerCall: number;
  /** Bytes of projected reports one search call reads (checked between revisions). */
  searchReportBytesPerCall: number;
  /** Changed text files one `search_text` call diffs (checked between files). */
  textSearchFilesPerCall: number;
  /** Bytes of file content one `search_text` call reads (checked between files). */
  textSearchBytesPerCall: number;
  /** Milliseconds one `search_text` call spends before it stops with a cursor (checked between files). */
  textSearchMsPerCall: number;
  /** Bytes of matches, rows or files in one answer. */
  answerBytes: number;
  /** Tool calls running at once in this process; one more answers `busy`. */
  concurrentCalls: number;
  /** Revisions walked back from a branch head to find a revision given by its number. */
  numberWalk: number;
}

export const MCP_LIMITS: Readonly<McpLimits> = {
  searchRevisionsPerCall: 50,
  searchRangeRevisions: 1000,
  searchRowsPerCall: 200_000,
  searchReportBytesPerCall: 256 * 1024 * 1024,
  textSearchFilesPerCall: 200,
  textSearchBytesPerCall: 64 * 1024 * 1024,
  textSearchMsPerCall: 20_000,
  answerBytes: 64 * 1024,
  concurrentCalls: 4,
  numberWalk: 1000,
};

/** The smallest configurable value of each limit. */
export const MIN_MCP_LIMITS: Readonly<McpLimits> = {
  searchRevisionsPerCall: 1, searchRangeRevisions: 1, searchRowsPerCall: 1, searchReportBytesPerCall: 1024, textSearchFilesPerCall: 1, textSearchBytesPerCall: 1024, textSearchMsPerCall: 1000, answerBytes: 4096, concurrentCalls: 1, numberWalk: 1,
};
