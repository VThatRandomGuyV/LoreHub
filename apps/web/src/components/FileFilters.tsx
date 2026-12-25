/**
 * The filter bar above a revision's changed files (PR #64): a search over names, paths and
 * extensions, one toggle per file type present in the revision and, with a usable report, one per
 * coverage group, each with its count. A line under it says what is shown, what is hidden and by
 * which filters, with one reset. What is listed is decided by lib/filefilter.ts; this file only
 * draws it. The state belongs to the revision page and lasts for the visit.
 */
import type { ReactNode } from "react";
import { TextInput } from "@primer/react";
import { AlertIcon, SearchIcon, XCircleFillIcon } from "@primer/octicons-react";
import { CATEGORIES, type FileCategory } from "../lib/filetypes.ts";
import { COVERAGE_GROUPS, COVERAGE_NAME, filtersActive, toggled, type FilterCounts, type Filters } from "../lib/filefilter.ts";
import { plural } from "../lib/report.ts";
import { visibleName } from "../lib/text.ts";
import { TYPE_ICONS } from "./FileType.tsx";

const CATEGORY = Object.fromEntries(CATEGORIES.map(c => [c.category, c])) as Record<FileCategory, (typeof CATEGORIES)[number]>;
const COVERAGE = Object.fromEntries(COVERAGE_GROUPS.map(c => [c.group, c])) as Record<string, (typeof COVERAGE_GROUPS)[number]>;

/** A filter that a reveal switched off, so the reviewer can put it back. */
export interface FilterNotice { shown: string; restore: Filters }

function Toggle({ pressed, onClick, title, attention = false, children }: {
  pressed: boolean; onClick: () => void; title: string; attention?: boolean; children: ReactNode;
}) {
  const tone = pressed
    ? attention ? "border-chg bg-chg-soft font-semibold text-fg" : "border-link bg-blue-50 font-semibold text-fg"
    : "border-line bg-canvas text-fg hover:bg-hover";
  return (
    <button type="button" aria-pressed={pressed} onClick={onClick} title={title}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-1 ${tone}`}>
      {children}
    </button>
  );
}

const Count = ({ n }: { n: number }) => (
  <span className={`tabular-nums ${n === 0 ? "text-muted" : ""}`}>{n.toLocaleString("en-US")}<span className="sr-only"> {n === 1 ? "file" : "files"}</span></span>
);

/** The active filters in words: `search “gd”`, `types Code, Scenes` … */
function activeParts(f: Filters): string[] {
  const parts: string[] = [];
  if (f.query.trim()) parts.push(`search “${visibleName(f.query.trim())}”`);
  if (f.types.size > 0) parts.push(`${f.types.size === 1 ? "type" : "types"} ${CATEGORIES.filter(c => f.types.has(c.category)).map(c => c.short).join(", ")}`);
  if (f.coverage.size > 0) parts.push(COVERAGE_GROUPS.filter(c => f.coverage.has(c.group)).map(c => `“${c.name}”`).join(", "));
  if (f.onlyChanges) parts.push("with semantic changes");
  return parts;
}

export function FileFilters({ filters: f, onChange, counts, total, notice, onRestore }: {
  filters: Filters;
  onChange: (next: Filters) => void;
  counts: FilterCounts;
  /** Changed paths in the revision. */
  total: number;
  notice: FilterNotice | null;
  onRestore: () => void;
}) {
  const active = filtersActive(f);
  const hidden = total - counts.shown;
  return (
    <div className="mb-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <TextInput
          aria-label="Filter changed files by name, path or extension" placeholder="Filter files: name, path or .ext"
          leadingVisual={SearchIcon} size="small" value={f.query} className="w-full sm:w-72"
          onChange={e => onChange({ ...f, query: e.target.value })}
          onKeyDown={e => { if (e.key === "Escape" && f.query) { e.preventDefault(); onChange({ ...f, query: "" }); } }}
          trailingAction={f.query ? <TextInput.Action onClick={() => onChange({ ...f, query: "" })} icon={XCircleFillIcon} aria-label="Clear the search" /> : undefined}
        />
        {counts.types.length > 1 || f.types.size > 0 ? (
          <div role="group" aria-label="File types" className="flex flex-wrap items-center gap-1.5">
            {counts.types.map(({ category, count }) => {
              const Icon = TYPE_ICONS[category];
              const c = CATEGORY[category];
              return (
                <Toggle key={category} pressed={f.types.has(category)} title={c.name} onClick={() => onChange({ ...f, types: toggled(f.types, category) })}>
                  <Icon aria-hidden="true" size={14} className={category === "metadata" ? "text-muted" : ""} />
                  <span>{c.short}</span>
                  <Count n={count} />
                </Toggle>
              );
            })}
          </div>
        ) : null}
        {counts.coverage.length > 0 && (
          <div role="group" aria-label="Files not fully shown" className="flex flex-wrap items-center gap-1.5">
            <span aria-hidden="true" className="hidden h-4 border-l border-line sm:inline-block" />
            {counts.coverage.map(({ group, count }) => (
              <Toggle key={group} attention pressed={f.coverage.has(group)} title={COVERAGE[group]!.title} onClick={() => onChange({ ...f, coverage: toggled(f.coverage, group) })}>
                <AlertIcon aria-hidden="true" size={12} className="text-chg" />
                <span>{COVERAGE_NAME[group]}</span>
                <Count n={count} />
              </Toggle>
            ))}
          </div>
        )}
      </div>
      <p role="status" className="mt-2 text-sm text-muted empty:mt-0">
        {active && (
          <>
            <span>Showing <strong className="text-fg">{counts.shown.toLocaleString("en-US")}</strong> of {plural(total, "file")}</span>
            {hidden > 0 && <span> · {hidden.toLocaleString("en-US")} hidden by {activeParts(f).join(" and ")}</span>}
            {" · "}
            <button type="button" onClick={() => onChange({ query: "", types: new Set(), coverage: new Set(), onlyChanges: false })} className="text-link hover:underline">Clear filters</button>
          </>
        )}
        {notice && (
          <>
            {active && <br />}
            <span>Filters switched off to show {notice.shown}. </span>
            <button type="button" onClick={onRestore} className="text-link hover:underline">Restore filters</button>
          </>
        )}
      </p>
    </div>
  );
}
