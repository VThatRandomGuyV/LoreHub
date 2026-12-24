/**
 * Icons: GitHub's Octicons (MIT, @primer/octicons-react), under the names the pages use.
 * Octicons are decorative by default (aria-hidden). Only LoreHub's own mark is drawn here.
 */
import { ChevronDownIcon, ChevronRightIcon, FileDirectoryFillIcon, FileSymlinkFileIcon } from "@primer/octicons-react";

export {
  CodeIcon, FileIcon, GitBranchIcon as BranchIcon, GitCommitIcon as CommitIcon, HistoryIcon as ClockIcon, RepoIcon, PackageIcon as BuildIcon,
} from "@primer/octicons-react";

export const LinkIcon = ({ className }: { className?: string }) => <FileSymlinkFileIcon className={className} />;

/** A folder, in the colour of Primer's tree views. */
export const FolderIcon = ({ className = "" }: { className?: string }) => (
  <FileDirectoryFillIcon className={`text-[var(--treeViewItem-leadingVisual-iconColor-rest)] ${className}`} />
);

export const ChevronIcon = ({ open, className }: { open: boolean; className?: string }) =>
  open ? <ChevronDownIcon className={className} /> : <ChevronRightIcon className={className} />;

export const LogoMark = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false" className={`inline-block shrink-0 ${className ?? ""}`}>
    <rect x="2" y="2" width="20" height="20" rx="6" fill="currentColor" />
    <path d="M8 6.5v11h8" fill="none" stroke="var(--header-bgColor)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
