import { normalizeSlug } from "./links";

export interface DirectDownloadTarget {
  slug: string;
  itemId: string;
}

export function parseDirectDownloadPaths(value: string | undefined): ReadonlyMap<string, DirectDownloadTarget> {
  const paths = new Map<string, DirectDownloadTarget>();
  if (!value?.trim()) return paths;

  try {
    const entries: unknown = JSON.parse(value);
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error();
    for (const [path, itemId] of Object.entries(entries)) {
      const match = /^\/([a-z0-9-]+)\/([a-z0-9-]+)$/i.exec(path);
      if (!match || match[0] !== path || normalizeSlug(match[1], true) !== match[1] ||
          !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(match[2]) ||
          typeof itemId !== "string" ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(itemId) ||
          itemId.length !== 36) throw new Error();
      paths.set(path, { slug: match[1], itemId });
    }
  } catch {
    throw new Error("DIRECT_DOWNLOAD_PATHS must map /<share-slug>/<alias> paths to item UUIDs");
  }
  return paths;
}
