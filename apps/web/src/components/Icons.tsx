/** Small 16px line icons drawn for LoreHub (no external icon set). Decorative: hidden from screen readers. */
import type { ReactNode } from "react";

function Icon({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" className={`inline-block shrink-0 ${className}`}
      fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
}

export const RepoIcon = ({ className }: { className?: string }) => (
  <Icon className={className}><path d="M3 2.5h8.5a1 1 0 0 1 1 1V13a.5.5 0 0 1-.5.5H4.5A1.5 1.5 0 0 1 3 12V2.5Z" /><path d="M3 12a1.5 1.5 0 0 1 1.5-1.5h8" /></Icon>
);
export const CodeIcon = ({ className }: { className?: string }) => (
  <Icon className={className}><path d="m5.5 4.5-3.5 3.5 3.5 3.5M10.5 4.5 14 8l-3.5 3.5" /></Icon>
);
export const CommitIcon = ({ className }: { className?: string }) => (
  <Icon className={className}><circle cx="8" cy="8" r="2.5" /><path d="M1 8h4.5M10.5 8H15" /></Icon>
);
export const BranchIcon = ({ className }: { className?: string }) => (
  <Icon className={className}><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="5" r="1.5" /><path d="M4.5 5v6M11.5 6.5c0 3-7 2-7 4.5" /></Icon>
);
export const FileIcon = ({ className }: { className?: string }) => (
  <Icon className={className}><path d="M4 1.75h5.25L12.5 5v9.25H4Z" /><path d="M9 1.75V5.25h3.5" /></Icon>
);
export const FolderIcon = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" className={`inline-block shrink-0 ${className ?? ""}`}>
    <path fill="#54aeff" d="M1.5 3.25c0-.41.34-.75.75-.75h3.6c.2 0 .39.08.53.22l1.28 1.28h6.09c.41 0 .75.34.75.75v7.75c0 .41-.34.75-.75.75H2.25a.75.75 0 0 1-.75-.75Z" />
  </svg>
);
export const LinkIcon = ({ className }: { className?: string }) => (
  <Icon className={className}><path d="M6.5 9.5 9.5 6.5M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1" /></Icon>
);
export const ClockIcon = ({ className }: { className?: string }) => (
  <Icon className={className}><circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" /></Icon>
);
export const ChevronIcon = ({ open, className }: { open: boolean; className?: string }) => (
  <Icon className={`transition-transform ${open ? "rotate-90" : ""} ${className ?? ""}`}><path d="m6 3.5 4.5 4.5L6 12.5" /></Icon>
);
export const LogoMark = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false" className={`inline-block shrink-0 ${className ?? ""}`}>
    <rect x="2" y="2" width="20" height="20" rx="6" fill="currentColor" />
    <path d="M8 6.5v11h8" fill="none" stroke="#1f2328" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
