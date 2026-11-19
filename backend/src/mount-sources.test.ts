import { expect, it } from "vitest";
import { legacyShareMounts } from "./mount-sources";

it("discovers only read-only directory mounts directly under /share", () => {
  const mountInfo = [
    "20 1 8:1 /media /share/Mediathek ro,nosuid - ext4 /dev/sda rw",
    "21 1 8:1 /files /share/FE ro - ext4 /dev/sda rw",
    "22 1 8:1 /photos /sources/Photos-2 ro - ext4 /dev/sda rw",
    "23 1 8:1 /data /data ro - ext4 /dev/sda rw",
    "24 1 8:1 /scratch /share/Scratch rw - ext4 /dev/sda ro",
    "25 1 8:1 /nested /share/FE/Nested ro - ext4 /dev/sda rw",
    "26 1 8:1 /file /share/File ro - ext4 /dev/sda rw",
  ].join("\n");

  expect(legacyShareMounts(mountInfo, (path) => path !== "/share/File")).toEqual([
    { name: "Mediathek", root: "/share/Mediathek" },
    { name: "FE", root: "/share/FE" },
  ]);
});
