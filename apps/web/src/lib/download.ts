/**
 * Download links for file bytes already fetched and identity-checked (F013).
 *
 * A link is created for one (bytes, fileName) pair and remembers both. A page shows a link
 * only when it was made for exactly the bytes and name on screen (`linkFor`), so after
 * navigating to another file (cached or not) the previous file's link is never offered
 * under the new name, not even for the one render before the new link exists. A link is
 * revoked when it is replaced or the page unmounts.
 */

export interface DownloadLink {
  readonly url: string;
  readonly bytes: Uint8Array;
  readonly fileName: string;
}

export function createDownloadLink(bytes: Uint8Array, fileName: string): DownloadLink {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/octet-stream" }));
  return { url, bytes, fileName };
}

export function revokeDownloadLink(link: DownloadLink): void {
  URL.revokeObjectURL(link.url);
}

/** `link` if it was created for exactly these bytes (the same array) and this name; otherwise null. */
export function linkFor(link: DownloadLink | null, bytes: Uint8Array, fileName: string): DownloadLink | null {
  return link !== null && link.bytes === bytes && link.fileName === fileName ? link : null;
}
