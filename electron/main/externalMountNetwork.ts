import { readFile } from "node:fs/promises";

export type MountLocation = "local" | "network" | "unknown";

export interface MountLocationDeps {
  platform: NodeJS.Platform;
  readMountInfo(): Promise<string>;
}

type MountLocationClassifier = (absPath: string) => Promise<MountLocation>;

const DEFAULT_DEPS: MountLocationDeps = {
  platform: process.platform,
  readMountInfo: () => readFile("/proc/self/mountinfo", "utf8"),
};

const NETWORK_FS_TYPES = new Set([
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
  // KDE（Dolphin）の共有（kio-fuse）と、ceph-fuse の共有。既定の起動で表に出る種類は fuse.ceph-fuse で、
  // fuse.ceph は -o subtype=ceph を付けた時だけ出るので念のため入れる。種類名はソースの読みによる
  // （実機の mountinfo での表示は未確認）。
  "fuse.kio-fuse",
  "fuse.ceph-fuse",
  "fuse.ceph",
]);

/**
 * 種類がちょうど `fuse`（subtype の無い fuse）で、mount 元が URL（http(s)://）か host の形（host/path、
 * host:port/path、[v6]/path）の行を共有とする。davfs2 は scheme を省いた URL も受け付け、その文字列を
 * mount 元として渡す（davfs2 のソースの読み。実機の mountinfo での表示は未確認）。`fuse` を一覧に入れると
 * subtype の無い fuse の mount がすべて network になるため、一覧ではなく mount 元で判定する。
 */
const DAVFS_MOUNT_SOURCE = /^(?:https?:\/\/|\[|[^/:]+(?:\/|:\d))/i;

function decodeMountPoint(value: string): string {
  return value.replace(/\\(040|011|012|134)/g, (_, code: string) => {
    switch (code) {
      case "040":
        return " ";
      case "011":
        return "\t";
      case "012":
        return "\n";
      case "134":
        return "\\";
      default:
        return _;
    }
  });
}

/**
 * mountinfo の 1 行。mountPoint は解読後の path、fsType は「-」の後の 1 番目、
 * source は 2 番目（空のことがある）。
 */
type Mount = readonly [mountPoint: string, fsType: string, source: string];

/** 解釈できない行が 1 つでもあれば null（表全体を unknown にする）。 */
function parseMountInfo(mountInfo: string): Mount[] | null {
  const mounts: Mount[] = [];
  for (const line of mountInfo.split("\n")) {
    if (line.trim() === "") continue;
    const separator = line.indexOf(" - ");
    if (separator < 0) return null;
    // 左の欄は半角空白だけで区切る。path の空白は \040 で書かれ、全角空白は path の一部として読む。
    const mountFields = line.slice(0, separator).trim().split(" ");
    // fstype・mount 元・super options は空白 1 つずつで区切られる。mount 元が空の行は空白が続くので、
    // 連続する空白をまとめずに区切る。
    const fsFields = line
      .slice(separator + 3)
      .trim()
      .split(" ");
    if (mountFields.length < 6 || fsFields.length < 3 || !fsFields[0]) {
      return null;
    }
    const mountPoint = decodeMountPoint(mountFields[4]);
    if (!mountPoint.startsWith("/")) return null;
    mounts.push([mountPoint, fsFields[0], fsFields[1]]);
  }
  return mounts.length > 0 ? mounts : null;
}

function classifyWindowsPath(absPath: string): MountLocation {
  if (absPath.startsWith("\\\\") || absPath.startsWith("//")) return "network";
  if (/^[A-Za-z]:[\\/]/.test(absPath)) return "local";
  return "unknown";
}

/**
 * path の祖先（自身を含む）に当たる mount のどれかが network なら network。重ね mount や、後から
 * 浅い側に被せた network の下に隠れた mount の判別をしない（拒む側に倒す）。
 */
function classifyLinuxPath(
  absPath: string,
  mounts: readonly Mount[] | null,
): MountLocation {
  if (!absPath.startsWith("/") || !mounts) return "unknown";
  let matched = false;
  for (const [mountPoint, fsType, source] of mounts) {
    if (
      mountPoint === "/" ||
      absPath === mountPoint ||
      absPath.startsWith(`${mountPoint}/`)
    ) {
      matched = true;
      if (NETWORK_FS_TYPES.has(fsType)) return "network";
      if (fsType === "fuse" && DAVFS_MOUNT_SOURCE.test(source)) {
        return "network";
      }
    }
  }
  return matched ? "local" : "unknown";
}

/** Creates one mount-table snapshot for a complete scan or watcher flush. */
export async function createMountLocationChecker(
  deps: MountLocationDeps = DEFAULT_DEPS,
): Promise<MountLocationClassifier> {
  let mounts: Mount[] | null = null;
  if (deps.platform === "linux") {
    try {
      mounts = parseMountInfo(await deps.readMountInfo());
    } catch {
      mounts = null;
    }
  }
  return async (absPath) => {
    if (deps.platform === "win32") return classifyWindowsPath(absPath);
    if (deps.platform === "linux") return classifyLinuxPath(absPath, mounts);
    return "local";
  };
}

export async function classifyMountLocation(
  absPath: string,
  deps: MountLocationDeps = DEFAULT_DEPS,
): Promise<MountLocation> {
  const classify = await createMountLocationChecker(deps);
  return classify(absPath);
}
