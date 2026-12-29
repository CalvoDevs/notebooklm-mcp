import type { Stats } from "node:fs";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, parse } from "node:path";

function isPrivateOwner(stat: Stats): boolean {
  return stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
}

/** Allocate only a new root or reopen one this integration previously provisioned. */
export async function prepareBrowserProfile(root: string): Promise<string> {
  if (
    !isAbsolute(root) ||
    normalize(root) !== root ||
    root === parse(root).root ||
    root.endsWith("/")
  ) {
    throw new Error("Invalid profile root");
  }
  const parent = dirname(root);
  if ((await realpath(parent)) !== parent) throw new Error("Profile parent must be canonical");

  const profile = join(root, "browser");
  const marker = join(root, ".gentle-notebooklm-profile-v1");
  let created = false;
  try {
    await mkdir(root, { mode: 0o700 });
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || !isPrivateOwner(rootStat)) throw new Error("Unsafe profile root");
  if (created) {
    await mkdir(profile, { mode: 0o700 });
    await writeFile(marker, "", { mode: 0o600, flag: "wx" });
  }

  const markerStat = await lstat(marker);
  if (!markerStat.isFile() || !isPrivateOwner(markerStat))
    throw new Error("Unprovisioned profile root");
  const profileStat = await lstat(profile);
  if (!profileStat.isDirectory() || !isPrivateOwner(profileStat))
    throw new Error("Unsafe profile directory");
  return profile;
}
