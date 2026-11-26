function triggerAnchorDownload(anchor: HTMLAnchorElement): void {
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

/**
 * Triggers a browser file download for an in-memory Blob and always revokes the
 * temporary object URL afterwards.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  try {
    triggerAnchorDownload(anchor);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Triggers a browser download from a URL, optionally opening in a new tab.
 */
export function downloadUrl(
  url: string,
  filename: string,
  opts?: { newTab?: boolean },
): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  if (opts?.newTab) {
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
  }
  triggerAnchorDownload(anchor);
}
