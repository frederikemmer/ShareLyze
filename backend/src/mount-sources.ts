import { readFileSync, statSync } from "node:fs";

export function legacyShareMounts(
  mountInfo = readFileSync("/proc/self/mountinfo", "utf8"),
  isDirectory = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory(),
) {
  return mountInfo.split("\n").flatMap((line) => {
    // The mountpoint and per-mount options precede the variable-length fields.
    const [, , , , root, options] = line.split(" ");
    const match = root?.match(/^\/share\/([^/\\]+)$/);
    if (!match || !options?.split(",").includes("ro") || !isDirectory(root))
      return [];
    const name = match[1];
    return [{ name, root }];
  });
}
