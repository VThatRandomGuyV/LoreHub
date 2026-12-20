/**
 * File type icons and change status marks (PR #63), for the changed-file tree and the file headers.
 * Octicons only (MIT, @primer/octicons-react). The type (lib/filetypes.ts) leads; the change status
 * is secondary: a modification is a neutral mark, and an addition, removal, move or copy has its
 * own icon and word. Every icon carries its meaning in text too, never in colour alone.
 */
import {
  CopyIcon, DatabaseIcon, DiamondIcon, DiffAddedIcon, DiffModifiedIcon, DiffRemovedIcon, DiffRenamedIcon, FileBadgeIcon, FileCodeIcon, FileIcon,
  GearIcon, GlobeIcon, ImageIcon, PackageIcon, PaintbrushIcon, PlayIcon, TagIcon, UnmuteIcon, type Icon,
} from "@primer/octicons-react";
import type { ChangeKind } from "@lorehub/api-types";
import { CATEGORY_NAME, type FileCategory, type FileType } from "../lib/filetypes.ts";

/** One icon per category, so a future type filter can show the same ones. */
export const TYPE_ICONS: Record<FileCategory, Icon> = {
  scene: GlobeIcon,
  prefab: PackageIcon,
  code: FileCodeIcon,
  animation: PlayIcon,
  material: PaintbrushIcon,
  model: DiamondIcon,
  image: ImageIcon,
  audio: UnmuteIcon,
  config: GearIcon,
  data: DatabaseIcon,
  metadata: TagIcon,
  unity: FileBadgeIcon,
  unreal: FileBadgeIcon,
  other: FileIcon,
};

/** The tooltip of a type: its label, and its category where that says more. */
export const typeTitle = (t: FileType): string => (CATEGORY_NAME[t.category] === t.label ? t.label : `${t.label} (${CATEGORY_NAME[t.category]})`);

/** A type's icon, decorative: the label beside it, or the tree item's hidden label, names it. */
export function FileTypeIcon({ type, className = "" }: { type: FileType; className?: string }) {
  const TypeIcon = TYPE_ICONS[type.category];
  return <TypeIcon aria-hidden="true" className={`shrink-0 ${type.category === "metadata" ? "text-muted" : ""} ${className}`} />;
}

export const STATUS: Record<ChangeKind, { word: string; icon: Icon; tone: string }> = {
  added: { word: "Added", icon: DiffAddedIcon, tone: "text-add" },
  modified: { word: "Modified", icon: DiffModifiedIcon, tone: "text-muted" },
  moved: { word: "Moved", icon: DiffRenamedIcon, tone: "text-mov" },
  copied: { word: "Copied", icon: CopyIcon, tone: "text-mov" },
  removed: { word: "Removed", icon: DiffRemovedIcon, tone: "text-del" },
};

/**
 * A change status in a file header: its icon, and its word except for a modification, the common
 * case, whose word is a tooltip and screen-reader text only.
 */
export function StatusMark({ kind }: { kind: ChangeKind }) {
  const s = STATUS[kind];
  const StatusIcon = s.icon;
  return (
    <span title={s.word} className={`inline-flex items-center gap-1 ${s.tone}`}>
      <StatusIcon aria-hidden="true" size={14} />
      {kind === "modified" ? <span className="sr-only">{s.word}</span> : <span>{s.word}</span>}
    </span>
  );
}
