import fs from "node:fs";
import path from "path";
import os from "os";

const APP_NAME = "9router";

function defaultDir() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), APP_NAME);
  }
  return path.join(os.homedir(), `.${APP_NAME}`);
}

export function getDataDir() {
  const configured = process.env.DATA_DIR;
  if (!configured) return defaultDir();

  // On Windows, ignore Unix-style absolute paths (e.g. /var/lib/...) that come
  // from a Linux-targeted .env or Docker config — they are not valid here.
  if (process.platform === "win32" && /^\//.test(configured)) {
    console.warn(`[DATA_DIR] '${configured}' is a Unix path on Windows → fallback to default`);
    return defaultDir();
  }

  try {
    fs.mkdirSync(configured, { recursive: true });
    return configured;
  } catch (e) {
    if (e?.code === "EACCES" || e?.code === "EPERM") {
      // Keep the historical fallback: it is what makes `DATA_DIR` pointing at a
      // read-only path still boot. The silent part is fixed elsewhere: the
      // health endpoint reports whether the directory is a real mount, so a
      // deployment that lost its volume is visible instead of invisible.
      console.warn(`[DATA_DIR] '${configured}' not writable → fallback ~/.${APP_NAME}`);
      return defaultDir();
    }
    throw e;
  }
}

export const DATA_DIR = getDataDir();

/**
 * Pure core of the mount detection, extracted so it can be tested without
 * mocking node:fs.
 *
 * @param {object} input
 * @param {string} input.mountTable - contents of /proc/mounts
 * @param {string} input.path - directory to test
 * @param {string} input.parentPath - its parent
 * @param {(p: string) => number} input.deviceOf - returns the st_dev of a path
 * @returns {boolean | null} true when mounted, false when not, null when unknown
 */
export function isPathMounted({ mountTable, path: target, parentPath, deviceOf }) {
  try {
    // /proc/mounts speaks POSIX paths. `path.resolve` would rewrite them to
    // Windows form on a Windows dev machine, so the comparison uses posix
    // explicitly — this also keeps the test host-independent.
    const mountPoint = path.posix.resolve(String(target)).replace(/\/+$/, "") || "/";
    const listed = mountTable
      .split("\n")
      .some((line) => line.split(" ")[1] === mountPoint);
    if (listed) return true;

    // A bind mount of the same filesystem may not appear with an exact path
    // match; comparing the device id catches it without touching the layout.
    return deviceOf(mountPoint) !== deviceOf(parentPath);
  } catch {
    return null;
  }
}

/**
 * Whether `DATA_DIR` is backed by its own mount (a volume) rather than by the
 * container's writable layer.
 *
 * This is the only reliable signal available inside a container, and it was
 * measured rather than assumed:
 *
 * - Without a volume, `/app/data` is a plain directory in the image layer.
 *   `/proc/mounts` has no entry for it and `stat().dev` equals the parent's.
 * - With a named volume, `/proc/mounts` lists the device at `/app/data` and
 *   `stat().dev` differs from `/app`'s.
 *
 * Why not "is DATA_DIR set": the Dockerfile itself sets `DATA_DIR=/app/data`
 * (Dockerfile:67), so that is always true. Why not "is it writable": the
 * Dockerfile creates the directory and chowns it (Dockerfile:89-96), so it is
 * always writable — writes simply land in the container layer and vanish on the
 * next deploy.
 *
 * Returns `null` when the answer is not meaningful (Windows dev, or a path that
 * does not exist yet).
 */
export function isDataDirMounted(directory = DATA_DIR) {
  if (process.platform === "win32") return null;
  let mountTable = "";
  try {
    mountTable = fs.readFileSync("/proc/mounts", "utf8");
  } catch {
    return null;
  }
  return isPathMounted({
    mountTable,
    path: directory,
    parentPath: path.posix.dirname(path.posix.resolve(directory)),
    deviceOf: (p) => fs.statSync(p).dev,
  });
}
