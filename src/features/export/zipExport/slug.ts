const WINDOWS_FORBIDDEN = /[<>:"/\\|?*]/g;
const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** Sanitize a title into a filesystem-safe slug (Japanese preserved). */
export function slugifyTitle(title: string): string {
  let slug = title.trim();
  if (!slug) slug = "untitled";
  slug = slug.replace(WINDOWS_FORBIDDEN, "_");
  slug = slug
    .split("")
    .map((ch) => (ch.charCodeAt(0) < 32 ? "_" : ch))
    .join("");
  slug = slug.replace(/[\s.]+$/g, "");
  if (WINDOWS_RESERVED.test(slug)) slug = `${slug}_`;
  if (!slug) slug = "untitled";
  return slug;
}

/** Names that differ only in case or Unicode form share a file on some disks. */
function pathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/**
 * Reserve one namespace at a time. Sidecars share the selected stem.
 * `used` holds comparison keys, not the paths themselves.
 */
export function reservePaths(
  used: Set<string>,
  stems: string[],
  suffixes: string[],
): string[] {
  // A generated suffix must never take another item's original name.
  const originals = new Set(stems.map(pathKey));
  const next = new Map<string, number>();
  return stems.map((stem) => {
    let candidate = stem;
    let n = next.get(pathKey(stem)) ?? 2;
    while (suffixes.some((suffix) => used.has(pathKey(candidate + suffix)))) {
      do {
        candidate = `${stem}-${n++}`;
      } while (originals.has(pathKey(candidate)));
      next.set(pathKey(stem), n);
    }
    for (const suffix of suffixes) used.add(pathKey(candidate + suffix));
    return candidate;
  });
}

export function resolveSlugs(titles: string[]): string[] {
  return reservePaths(new Set(), titles.map(slugifyTitle), [""]);
}

/** Zero-pad a sort index for file prefixes (01, 02, …). */
export function padIndex(index: number, width = 2): string {
  return String(index).padStart(width, "0");
}
