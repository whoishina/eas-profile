import { readdir, readFile, writeFile, copyFile, access, rename, mkdir } from "node:fs/promises";
import { join, basename, resolve, dirname } from "node:path";
import type { BuildProfile, ProfileOptions, ProfileInfo, ApplyResult, DiffEntry } from "./types.js";

const DEFAULTS = {
  profileDir: "./.eas-profiles",
  appJsonPath: "./app.json",
  easJsonPath: "./eas.json",
} as const;

function resolvePaths(opts?: ProfileOptions) {
  const cwd = process.cwd();
  return {
    profileDir: resolve(cwd, opts?.profileDir ?? DEFAULTS.profileDir),
    appJsonPath: resolve(cwd, opts?.appJsonPath ?? DEFAULTS.appJsonPath),
    easJsonPath: resolve(cwd, opts?.easJsonPath ?? DEFAULTS.easJsonPath),
    dryRun: opts?.dryRun ?? false,
    backup: opts?.backup ?? false,
  };
}

async function readJson<T>(path: string): Promise<T> {
  const raw = await readFile(path, "utf-8");
  return JSON.parse(raw) as T;
}

async function writeJson(path: string, data: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(data, null, 2) + "\n", "utf-8");
}

// --- Validation ---

export function validateProfile(data: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (data === null || typeof data !== "object") {
    return { valid: false, errors: ["Profile must be a non-null object"] };
  }

  const obj = data as Record<string, unknown>;

  for (const field of ["name", "slug", "scheme"] as const) {
    if (typeof obj[field] !== "string" || (obj[field] as string).length === 0) {
      errors.push(`"${field}" must be a non-empty string`);
    }
  }

  // ios
  if (obj.ios === null || typeof obj.ios !== "object") {
    errors.push(`"ios" must be an object`);
  } else {
    const ios = obj.ios as Record<string, unknown>;
    if (typeof ios.appId !== "number" || !Number.isFinite(ios.appId)) {
      errors.push(`"ios.appId" must be a finite number`);
    }
    if (typeof ios.bundleIdentifier !== "string" || ios.bundleIdentifier.length === 0) {
      errors.push(`"ios.bundleIdentifier" must be a non-empty string`);
    }
  }

  // android
  if (obj.android === null || typeof obj.android !== "object") {
    errors.push(`"android" must be an object`);
  } else {
    const android = obj.android as Record<string, unknown>;
    if (typeof android.package !== "string" || android.package.length === 0) {
      errors.push(`"android.package" must be a non-empty string`);
    }
  }

  return { valid: errors.length === 0, errors };
}

// --- List ---

export async function listProfiles(opts?: ProfileOptions): Promise<ProfileInfo[]> {
  const { profileDir, appJsonPath } = resolvePaths(opts);

  let files: string[];
  try {
    files = await readdir(profileDir);
  } catch {
    return [];
  }

  const jsonFiles = files.filter((f) => f.endsWith(".json"));

  let currentBundle: string | null = null;
  try {
    const appJson = await readJson<{ expo: { ios?: { bundleIdentifier?: string } } }>(appJsonPath);
    currentBundle = appJson.expo?.ios?.bundleIdentifier ?? null;
  } catch {
    // app.json not readable — cannot determine active profile
  }

  const results: ProfileInfo[] = [];
  for (const file of jsonFiles) {
    const name = basename(file, ".json");
    const profile = await readJson<BuildProfile>(join(profileDir, file));
    results.push({
      name,
      profile,
      active: currentBundle !== null && profile.ios.bundleIdentifier === currentBundle,
    });
  }

  return results;
}

// --- Current ---

export async function getCurrentProfile(opts?: ProfileOptions): Promise<string | null> {
  const profiles = await listProfiles(opts);
  const active = profiles.find((p) => p.active);
  return active?.name ?? null;
}

// --- Apply ---

export async function applyProfile(
  profileName: string,
  opts?: ProfileOptions,
): Promise<ApplyResult> {
  const { profileDir, appJsonPath, easJsonPath, dryRun, backup } = resolvePaths(opts);
  const profilePath = join(profileDir, `${profileName}.json`);

  // Read and validate profile
  let profile: BuildProfile;
  try {
    profile = await readJson<BuildProfile>(profilePath);
  } catch {
    const available = await listProfiles(opts);
    const names = available.map((p) => p.name).join(", ");
    throw new Error(
      `Profile "${profileName}" not found at ${profilePath}.\nAvailable profiles: ${names || "(none)"}`,
    );
  }

  const validation = validateProfile(profile);
  if (!validation.valid) {
    throw new Error(
      `Profile "${profileName}" is invalid:\n${validation.errors.map((e) => `  - ${e}`).join("\n")}`,
    );
  }

  // Env file: .eas-profiles/{name}.env → .env
  const envSourcePath = join(profileDir, `${profileName}.env`);
  const envTargetPath = resolve(dirname(appJsonPath), ".env");
  const hasEnvSource = await fileExists(envSourcePath);

  if (dryRun) {
    // Read current state for comparison
    const appJson = await readJson<{ expo: Record<string, unknown> }>(appJsonPath);
    const expo = appJson.expo;
    const iosConfig = (expo.ios as Record<string, unknown>) ?? {};
    const androidConfig = (expo.android as Record<string, unknown>) ?? {};

    const changes: DiffEntry[] = [
      makeDiff("expo.name", String(expo.name ?? ""), profile.name),
      makeDiff("expo.slug", String(expo.slug ?? ""), profile.slug),
      makeDiff("expo.scheme", String(expo.scheme ?? ""), profile.scheme),
      makeDiff("expo.ios.bundleIdentifier", String(iosConfig.bundleIdentifier ?? ""), profile.ios.bundleIdentifier),
      makeDiff("expo.android.package", String(androidConfig.package ?? ""), profile.android.package),
    ];

    try {
      const easJson = await readJson<Record<string, unknown>>(easJsonPath);
      const submit = easJson.submit as Record<string, unknown> | undefined;
      const production = submit?.production as Record<string, unknown> | undefined;
      const ios = production?.ios as Record<string, unknown> | undefined;
      changes.push(
        makeDiff("submit.production.ios.ascAppId", String(ios?.ascAppId ?? ""), String(profile.ios.appId)),
      );
    } catch {
      // eas.json not readable
    }

    if (hasEnvSource) {
      changes.push(makeDiff(".env", envTargetPath, `← ${envSourcePath}`));
    }

    return {
      profileName,
      profile,
      appJsonUpdated: false,
      easJsonUpdated: false,
      envUpdated: false,
      backedUp: false,
      dryRun: true,
      changes,
    };
  }

  // Backup
  let backedUp = false;
  if (backup) {
    await copyFile(appJsonPath, appJsonPath + ".bak");
    try {
      await access(easJsonPath);
      await copyFile(easJsonPath, easJsonPath + ".bak");
    } catch {
      // eas.json does not exist — skip backup
    }
    if (hasEnvSource && await fileExists(envTargetPath)) {
      await copyFile(envTargetPath, envTargetPath + ".bak");
    }
    backedUp = true;
  }

  // Update app.json
  const appJson = await readJson<{ expo: Record<string, unknown> }>(appJsonPath);
  appJson.expo.name = profile.name;
  appJson.expo.slug = profile.slug;
  appJson.expo.scheme = profile.scheme;

  if (!appJson.expo.ios || typeof appJson.expo.ios !== "object") {
    appJson.expo.ios = {};
  }
  (appJson.expo.ios as Record<string, unknown>).bundleIdentifier = profile.ios.bundleIdentifier;

  if (!appJson.expo.android || typeof appJson.expo.android !== "object") {
    appJson.expo.android = {};
  }
  (appJson.expo.android as Record<string, unknown>).package = profile.android.package;

  await writeJson(appJsonPath, appJson);

  // Update eas.json
  let easJsonUpdated = false;
  try {
    await access(easJsonPath);
    const easJson = await readJson<Record<string, unknown>>(easJsonPath);
    const submit = easJson.submit as Record<string, unknown> | undefined;
    if (submit) {
      const production = submit.production as Record<string, unknown> | undefined;
      if (production) {
        const ios = production.ios as Record<string, unknown> | undefined;
        if (ios) {
          ios.ascAppId = String(profile.ios.appId);
          await writeJson(easJsonPath, easJson);
          easJsonUpdated = true;
        }
      }
    }
  } catch {
    // eas.json does not exist — skip
  }

  // Update .env
  let envUpdated = false;
  if (hasEnvSource) {
    await copyFile(envSourcePath, envTargetPath);
    envUpdated = true;
  }

  return {
    profileName,
    profile,
    appJsonUpdated: true,
    easJsonUpdated,
    envUpdated,
    backedUp,
    dryRun: false,
  };
}

// --- Create ---

export async function getDefaults(opts?: ProfileOptions): Promise<BuildProfile> {
  const { appJsonPath, easJsonPath } = resolvePaths(opts);

  let name = "";
  let slug = "";
  let scheme = "";
  let bundleIdentifier = "";
  let androidPackage = "";
  let ascAppId = 0;

  try {
    const appJson = await readJson<{ expo: Record<string, unknown> }>(appJsonPath);
    const expo = appJson.expo;
    const iosConfig = (expo.ios as Record<string, unknown>) ?? {};
    const androidConfig = (expo.android as Record<string, unknown>) ?? {};
    name = String(expo.name ?? "");
    slug = String(expo.slug ?? "");
    scheme = String(expo.scheme ?? "");
    bundleIdentifier = String(iosConfig.bundleIdentifier ?? "");
    androidPackage = String(androidConfig.package ?? "");
  } catch {
    // app.json not readable
  }

  try {
    const easJson = await readJson<Record<string, unknown>>(easJsonPath);
    const submit = easJson.submit as Record<string, unknown> | undefined;
    const production = submit?.production as Record<string, unknown> | undefined;
    const ios = production?.ios as Record<string, unknown> | undefined;
    if (ios?.ascAppId) {
      ascAppId = Number(ios.ascAppId);
    }
  } catch {
    // eas.json not readable
  }

  return {
    name,
    slug,
    scheme,
    ios: { appId: ascAppId, bundleIdentifier },
    android: { package: androidPackage },
  };
}

export async function createProfile(
  profileName: string,
  profileData: BuildProfile,
  opts?: ProfileOptions,
): Promise<BuildProfile> {
  const { profileDir } = resolvePaths(opts);
  const profilePath = join(profileDir, `${profileName}.json`);

  // Check if already exists
  try {
    await access(profilePath);
    throw new Error(`Profile "${profileName}" already exists at ${profilePath}`);
  } catch (err) {
    if (err instanceof Error && err.message.includes("already exists")) {
      throw err;
    }
    // File does not exist — proceed
  }

  const validation = validateProfile(profileData);
  if (!validation.valid) {
    throw new Error(
      `Profile data is invalid:\n${validation.errors.map((e) => `  - ${e}`).join("\n")}`,
    );
  }

  await writeJson(profilePath, profileData);
  return profileData;
}

// --- Migrate ---

const LEGACY_DIR = "build-profile";

export interface MigrateResult {
  migrated: boolean;
  from: string;
  to: string;
  files: string[];
  gitignoreUpdated: boolean;
}

export async function migrate(opts?: ProfileOptions): Promise<MigrateResult> {
  const cwd = process.cwd();
  const legacyDir = resolve(cwd, LEGACY_DIR);
  const { profileDir } = resolvePaths(opts);

  // Check if legacy dir exists
  let legacyFiles: string[];
  try {
    legacyFiles = await readdir(legacyDir);
  } catch {
    throw new Error(`Legacy directory "${LEGACY_DIR}" not found. Nothing to migrate.`);
  }

  const jsonFiles = legacyFiles.filter((f) => f.endsWith(".json"));
  if (jsonFiles.length === 0) {
    throw new Error(`No profile files found in "${LEGACY_DIR}".`);
  }

  // Check if target already exists with files
  try {
    const existing = await readdir(profileDir);
    if (existing.filter((f) => f.endsWith(".json")).length > 0) {
      throw new Error(
        `Target directory "${profileDir}" already contains profile files. Aborting to prevent data loss.`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("already contains")) {
      throw err;
    }
    // Target doesn't exist — fine
  }

  // Create target and copy files
  await mkdir(profileDir, { recursive: true });
  for (const file of jsonFiles) {
    await copyFile(join(legacyDir, file), join(profileDir, file));
  }

  // Remove legacy files then directory
  for (const file of legacyFiles) {
    const { unlink } = await import("node:fs/promises");
    await unlink(join(legacyDir, file));
  }
  const { rmdir } = await import("node:fs/promises");
  await rmdir(legacyDir);

  // Update .gitignore
  const gitignoreUpdated = await ensureGitignore(opts);

  return {
    migrated: true,
    from: LEGACY_DIR,
    to: profileDir,
    files: jsonFiles,
    gitignoreUpdated,
  };
}

// --- Gitignore ---

export async function ensureGitignore(opts?: ProfileOptions): Promise<boolean> {
  const cwd = process.cwd();
  const { profileDir } = resolvePaths(opts);
  const gitignorePath = resolve(cwd, ".gitignore");

  // Derive the entry relative to cwd
  const relative = profileDir.startsWith(cwd)
    ? profileDir.slice(cwd.length + 1)
    : basename(profileDir);
  const entry = relative.startsWith("/") ? relative : `/${relative}`;

  let content = "";
  try {
    content = await readFile(gitignorePath, "utf-8");
  } catch {
    // .gitignore doesn't exist — will create
  }

  // Check if already present
  const lines = content.split("\n");
  const normalizedEntry = entry.replace(/^\//, "");
  const alreadyPresent = lines.some((line) => {
    const trimmed = line.trim();
    return trimmed === entry || trimmed === normalizedEntry || trimmed === `${normalizedEntry}/`;
  });

  if (alreadyPresent) {
    return false;
  }

  // Append entry
  const separator = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  const block = content.length === 0
    ? `# eas-profile\n${entry}\n`
    : `${separator}\n# eas-profile\n${entry}\n`;

  await writeFile(gitignorePath, content + block, "utf-8");
  return true;
}

// --- Helpers ---

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function makeDiff(field: string, from: string, to: string): DiffEntry {
  return { field, from, to, changed: from !== to };
}
