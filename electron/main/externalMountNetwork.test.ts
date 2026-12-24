import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  classifyMountLocation,
  createMountLocationChecker,
} from "./externalMountNetwork.js";
import type { MountLocationDeps } from "./externalMountNetwork.js";

const mount = (
  id: number,
  point: string,
  fsType: string,
  source = "source",
): string => {
  const encoded = point
    .replace(/\\/g, "\\134")
    .replace(/ /g, "\\040")
    .replace(/\t/g, "\\011")
    .replace(/\n/g, "\\012");
  return `${id} ${id - 1} 98:0 / ${encoded} rw - ${fsType} ${source} rw`;
};

const linuxDeps = (mountInfo: string): MountLocationDeps => ({
  platform: "linux",
  readMountInfo: vi.fn(async () => mountInfo),
});

describe("classifyMountLocation on Windows", () => {
  it.each([
    [String.raw`\\server\share\book.md`, "network"],
    [String.raw`\\?\UNC\server\share\book.md`, "network"],
    [String.raw`\\.\pipe\service`, "network"],
    ["//server/share/book.md", "network"],
    [String.raw`C:\work\book.md`, "local"],
    ["C:/work/book.md", "local"],
    ["relative/book.md", "unknown"],
    ["/root/book.md", "unknown"],
  ] as const)(
    "%s is %s without reading a filesystem",
    async (absPath, expected) => {
      const deps: MountLocationDeps = {
        platform: "win32",
        readMountInfo: vi.fn(async () => {
          throw new Error("must not read mounts");
        }),
      };
      await expect(classifyMountLocation(absPath, deps)).resolves.toBe(
        expected,
      );
      expect(deps.readMountInfo).not.toHaveBeenCalled();
    },
  );

  it("path.win32.resolve preserves an UNC prefix for classification", async () => {
    const resolved = path.win32.resolve(String.raw`\\server\share\book.md`);
    expect(resolved.startsWith("\\\\")).toBe(true);
    await expect(
      classifyMountLocation(resolved, {
        platform: "win32",
        readMountInfo: vi.fn(async () => ""),
      }),
    ).resolves.toBe("network");
  });
});

describe("classifyMountLocation on Linux", () => {
  it("treats ext4 and btrfs as local and the decided network filesystems as network", async () => {
    const networkTypes = [
      "nfs",
      "nfs4",
      "cifs",
      "smb3",
      "smbfs",
      "ncpfs",
      "9p",
      "ceph",
      "glusterfs",
      "lustre",
      "afs",
      "coda",
      "davfs",
      "autofs",
      "gpfs",
      "vboxsf",
      "fuse.sshfs",
      "fuse.davfs",
      "fuse.davfs2",
      "fuse.rclone",
      "fuse.s3fs",
      "fuse.gvfsd-fuse",
      "fuse.glusterfs",
      "fuse.curlftpfs",
      "fuse.kio-fuse",
      "fuse.ceph-fuse",
      "fuse.ceph",
    ];
    const table = [
      mount(1, "/", "ext4"),
      mount(2, "/local-btrfs", "btrfs"),
      ...networkTypes.map((fsType, index) =>
        mount(index + 3, `/share-${index}`, fsType),
      ),
      mount(40, "/unknown-fuse", "fuse.ntfs-3g"),
    ].join("\n");
    const deps = linuxDeps(table);

    await expect(classifyMountLocation("/book.md", deps)).resolves.toBe(
      "local",
    );
    await expect(
      classifyMountLocation("/local-btrfs/book.md", deps),
    ).resolves.toBe("local");
    for (const [index] of networkTypes.entries()) {
      await expect(
        classifyMountLocation(`/share-${index}/book.md`, deps),
      ).resolves.toBe("network");
    }
    await expect(
      classifyMountLocation("/unknown-fuse/book.md", deps),
    ).resolves.toBe("local");
  });

  it.each([
    ["an https URL", "https://dav.example.test/books"],
    ["an http URL", "http://dav.example.test/books"],
    ["an upper-case HTTPS URL", "HTTPS://dav.example.test/books"],
    ["a mixed-case Http URL", "Http://dav.example.test/books"],
    ["a host and path without a scheme", "dav.example.test/books"],
    ["a host, port and path without a scheme", "dav.example.test:8443/books"],
    ["an IPv6 literal in brackets", "[2001:db8::10]/books"],
  ] as const)(
    "treats a fuse mount with no subtype whose source is %s as network (davfs2 shape)",
    async (_label, source) => {
      const deps = linuxDeps(mount(1, "/dav", "fuse", source));
      await expect(classifyMountLocation("/dav/book.md", deps)).resolves.toBe(
        "network",
      );
    },
  );

  it.each([
    ["a source without the double slash", "https:/dav.example.test/books"],
    [
      "a source with a prefix before the scheme",
      "x-https://dav.example.test/books",
    ],
    ["a non-URL source", "vault"],
    ["an absolute path", "/srv/dav/books"],
    ["a device path", "/dev/fuse"],
  ] as const)(
    "keeps a fuse mount with no subtype local for %s",
    async (_label, source) => {
      const deps = linuxDeps(mount(1, "/vault", "fuse", source));
      await expect(classifyMountLocation("/vault/book.md", deps)).resolves.toBe(
        "local",
      );
    },
  );

  it("keeps the other subtype-less fuse mounts local when one fuse mount has a URL source", async () => {
    // URL の行が 1 つあっても、同じ表の別の fuse 行は、それぞれの mount 元で判定する。
    const deps = linuxDeps(
      [
        mount(1, "/", "ext4"),
        mount(2, "/dav", "fuse", "https://dav.example.test/books"),
        mount(3, "/vault", "fuse", "vault"),
        mount(4, "/dev-fuse", "fuse", "/dev/fuse"),
      ].join("\n"),
    );
    await expect(classifyMountLocation("/dav/book.md", deps)).resolves.toBe(
      "network",
    );
    await expect(classifyMountLocation("/vault/book.md", deps)).resolves.toBe(
      "local",
    );
    await expect(
      classifyMountLocation("/dev-fuse/book.md", deps),
    ).resolves.toBe("local");
  });

  it("reads a row with an empty mount source without rejecting the table", async () => {
    // mount 元が空の行は、空白が続く形で出る。その行だけを空の mount 元として読む。
    const deps = linuxDeps(
      [
        mount(1, "/", "ext4"),
        mount(2, "/empty-fuse", "fuse", ""),
        mount(3, "/empty-nfs", "nfs4", ""),
        mount(4, "/net", "nfs4"),
      ].join("\n"),
    );
    await expect(classifyMountLocation("/a.md", deps)).resolves.toBe("local");
    await expect(classifyMountLocation("/empty-fuse/b.md", deps)).resolves.toBe(
      "local",
    );
    await expect(classifyMountLocation("/empty-nfs/c.md", deps)).resolves.toBe(
      "network",
    );
    await expect(classifyMountLocation("/net/d.md", deps)).resolves.toBe(
      "network",
    );
  });

  it("keeps fuse types outside the network list local; the URL rule applies only to a fuse mount with no subtype", async () => {
    const localTypes = [
      "fuseblk",
      "fuse.Example.AppImage",
      "fuse.gocryptfs",
      "fuse.encfs",
      "fuse.cryfs",
      "fuse.veracrypt",
      "fuse.portal",
      "fuse.mergerfs",
    ];
    const table = [
      mount(1, "/", "ext4"),
      ...localTypes.map((fsType, index) =>
        mount(index + 2, `/local-${index}`, fsType),
      ),
      // URL による判定は、subtype の無い fuse（davfs2）の行だけに効く。
      mount(20, "/blk-url", "fuseblk", "https://dav.example.test/books"),
      mount(
        21,
        "/crypt-url",
        "fuse.gocryptfs",
        "https://dav.example.test/books",
      ),
    ].join("\n");
    const deps = linuxDeps(table);
    for (const [index] of localTypes.entries()) {
      await expect(
        classifyMountLocation(`/local-${index}/book.md`, deps),
      ).resolves.toBe("local");
    }
    await expect(classifyMountLocation("/blk-url/book.md", deps)).resolves.toBe(
      "local",
    );
    await expect(
      classifyMountLocation("/crypt-url/book.md", deps),
    ).resolves.toBe("local");
  });

  it("uses the longest mount point and respects path boundaries", async () => {
    const deps = linuxDeps(
      [
        mount(1, "/", "ext4"),
        mount(2, "/mnt/a", "nfs4"),
        mount(3, "/mnt/ab", "btrfs"),
      ].join("\n"),
    );
    await expect(classifyMountLocation("/mnt/a/file.md", deps)).resolves.toBe(
      "network",
    );
    await expect(classifyMountLocation("/mnt/ab/file.md", deps)).resolves.toBe(
      "local",
    );
    await expect(classifyMountLocation("/mnt/abc/file.md", deps)).resolves.toBe(
      "local",
    );
  });

  it("decodes mount-point spaces, tabs, newlines, and backslashes", async () => {
    const point = "/media/Book shelf\tpart\nline\\name";
    const deps = linuxDeps(mount(1, point, "cifs"));
    await expect(classifyMountLocation(`${point}/book.md`, deps)).resolves.toBe(
      "network",
    );
  });

  it("reads a mount point containing a full-width space as one path", async () => {
    // 全角空白（U+3000）は区切りではなく、path の一部として読む。
    const point = "/media/共有\u3000書庫";
    const deps = linuxDeps(
      [mount(1, "/", "ext4"), mount(2, point, "cifs")].join("\n"),
    );
    await expect(classifyMountLocation(`${point}/book.md`, deps)).resolves.toBe(
      "network",
    );
    await expect(
      classifyMountLocation("/media/共有/book.md", deps),
    ).resolves.toBe("local");
  });

  it("reads a root path containing a full-width space as one field", async () => {
    // mountinfo の root（元のフォルダー名）の全角空白も、区切りにしない。
    const deps = linuxDeps(
      [
        mount(1, "/", "ext4"),
        "2 1 0:50 /exports/books\u3000shelf /mnt/share rw - nfs4 server:/exports/books\u3000shelf rw",
      ].join("\n"),
    );
    await expect(
      classifyMountLocation("/mnt/share/book.md", deps),
    ).resolves.toBe("network");
    await expect(classifyMountLocation("/a.md", deps)).resolves.toBe("local");
  });

  it("denies when any ancestor mount is network (over-mounts are not resolved)", async () => {
    await expect(
      classifyMountLocation(
        "/mnt/book.md",
        linuxDeps(`${mount(1, "/mnt", "ext4")}\n${mount(2, "/mnt", "cifs")}`),
      ),
    ).resolves.toBe("network");
    await expect(
      classifyMountLocation(
        "/mnt/book.md",
        linuxDeps(`${mount(2, "/mnt", "cifs")}\n${mount(3, "/mnt", "ext4")}`),
      ),
    ).resolves.toBe("network");
    // 後から浅い側に被せた network の下に隠れた local の mount も拒む。
    await expect(
      classifyMountLocation(
        "/home/me/book.md",
        linuxDeps(
          `${mount(1, "/", "ext4")}\n${mount(2, "/home/me", "ext4")}\n${mount(3, "/home", "nfs4")}`,
        ),
      ),
    ).resolves.toBe("network");
  });

  it.each([
    ["read failure", undefined],
    ["empty table", ""],
    ["malformed table", "not mountinfo"],
    ["uninterpretable row", "1 2 3 / /mnt rw - ext4"],
    [
      "row with a source but no super options",
      "1 0 98:0 / /mnt rw - ext4 /dev/x",
    ],
    ["one bad row among good rows", `${mount(1, "/", "ext4")}\ngarbage`],
    ["no matching mount", mount(1, "/other", "ext4")],
  ] as const)("returns unknown for %s", async (_label, table) => {
    const deps: MountLocationDeps = {
      platform: "linux",
      readMountInfo:
        table === undefined
          ? vi.fn(async () => {
              throw new Error("unavailable");
            })
          : vi.fn(async () => table),
    };
    await expect(classifyMountLocation("/mnt/book.md", deps)).resolves.toBe(
      "unknown",
    );
  });

  it("loads mountinfo once for a scan or flush checker", async () => {
    const deps = linuxDeps(
      `${mount(1, "/", "ext4")}\n${mount(2, "/net", "nfs4")}`,
    );
    const checker = await createMountLocationChecker(deps);
    await expect(checker("/a.md")).resolves.toBe("local");
    await expect(checker("/net/b.md")).resolves.toBe("network");
    await expect(checker("/net/c.md")).resolves.toBe("network");
    expect(deps.readMountInfo).toHaveBeenCalledTimes(1);
  });
});

describe("classifyMountLocation on other platforms", () => {
  it.each(["darwin", "freebsd"] as const)(
    "treats %s as local",
    async (platform) => {
      const deps: MountLocationDeps = {
        platform,
        readMountInfo: vi.fn(async () => ""),
      };
      await expect(classifyMountLocation("any/path", deps)).resolves.toBe(
        "local",
      );
      expect(deps.readMountInfo).not.toHaveBeenCalled();
    },
  );
});
