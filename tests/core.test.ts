import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  validateProfile,
  listProfiles,
  getCurrentProfile,
  applyProfile,
  createProfile,
  getDefaults,
  migrate,
  ensureGitignore,
} from "../src/core.ts";
import type { BuildProfile } from "../src/types.ts";

// --- Fixtures ---

const PROFILE_MAIN: BuildProfile = {
  name: "App Main",
  slug: "app-main",
  scheme: "app-main",
  ios: { appId: 1234567890, bundleIdentifier: "com.test.main" },
  android: { package: "com.test.main" },
};

const PROFILE_DTH: BuildProfile = {
  name: "App DTH",
  slug: "app-dth",
  scheme: "app-dth",
  ios: { appId: 9876543210, bundleIdentifier: "com.test.dth" },
  android: { package: "com.test.dth" },
};

function makeAppJson(profile: BuildProfile) {
  return {
    expo: {
      name: profile.name,
      slug: profile.slug,
      scheme: profile.scheme,
      version: "1.0.0",
      ios: { bundleIdentifier: profile.ios.bundleIdentifier, supportsTablet: true },
      android: { package: profile.android.package, adaptiveIcon: {} },
    },
  };
}

function makeEasJson(ascAppId: string) {
  return {
    cli: { version: ">= 5.0.0" },
    build: { production: { autoIncrement: true } },
    submit: { production: { ios: { ascAppId } } },
  };
}

async function writeJson(path: string, data: unknown) {
  await writeFile(path, JSON.stringify(data, null, 2) + "\n", "utf-8");
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf-8")) as T;
}

// --- Test setup ---

let tempDir: string;
let profileDir: string;
let appJsonPath: string;
let easJsonPath: string;

function opts(overrides?: Record<string, unknown>) {
  return { profileDir, appJsonPath, easJsonPath, ...overrides };
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "eas-profile-test-"));
  profileDir = join(tempDir, ".eas-profiles");
  appJsonPath = join(tempDir, "app.json");
  easJsonPath = join(tempDir, "eas.json");
  await mkdir(profileDir, { recursive: true });
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

// ============================================================
// validateProfile
// ============================================================

describe("validateProfile", () => {
  test("valid profile returns no errors", () => {
    const result = validateProfile(PROFILE_MAIN);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  test("null input returns error", () => {
    const result = validateProfile(null);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  test("missing fields returns errors", () => {
    const result = validateProfile({ name: "x" });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("slug"))).toBe(true);
    expect(result.errors.some((e) => e.includes("scheme"))).toBe(true);
    expect(result.errors.some((e) => e.includes("ios"))).toBe(true);
    expect(result.errors.some((e) => e.includes("android"))).toBe(true);
  });

  test("empty string fields returns errors", () => {
    const result = validateProfile({
      name: "",
      slug: "",
      scheme: "",
      ios: { appId: 123, bundleIdentifier: "" },
      android: { package: "" },
    });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

// ============================================================
// listProfiles
// ============================================================

describe("listProfiles", () => {
  test("returns profiles with active marker", async () => {
    await writeJson(join(profileDir, "main.json"), PROFILE_MAIN);
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));

    const profiles = await listProfiles(opts());
    expect(profiles).toHaveLength(2);

    const main = profiles.find((p) => p.name === "main");
    const dth = profiles.find((p) => p.name === "dth");
    expect(main?.active).toBe(true);
    expect(dth?.active).toBe(false);
  });

  test("empty directory returns empty array", async () => {
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    const profiles = await listProfiles(opts());
    expect(profiles).toHaveLength(0);
  });

  test("non-existent directory returns empty array", async () => {
    const profiles = await listProfiles(opts({ profileDir: join(tempDir, "nope") }));
    expect(profiles).toHaveLength(0);
  });
});

// ============================================================
// getCurrentProfile
// ============================================================

describe("getCurrentProfile", () => {
  test("returns matching profile name", async () => {
    await writeJson(join(profileDir, "main.json"), PROFILE_MAIN);
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_DTH));

    const current = await getCurrentProfile(opts());
    expect(current).toBe("dth");
  });

  test("returns null when no match", async () => {
    await writeJson(join(profileDir, "main.json"), PROFILE_MAIN);
    const fakeApp = makeAppJson(PROFILE_MAIN);
    fakeApp.expo.ios.bundleIdentifier = "com.unknown.app";
    await writeJson(appJsonPath, fakeApp);

    const current = await getCurrentProfile(opts());
    expect(current).toBeNull();
  });
});

// ============================================================
// applyProfile
// ============================================================

describe("applyProfile", () => {
  test("writes correct fields to app.json and eas.json", async () => {
    await writeJson(join(profileDir, "main.json"), PROFILE_MAIN);
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson(String(PROFILE_MAIN.ios.appId)));

    const result = await applyProfile("dth", opts());

    expect(result.appJsonUpdated).toBe(true);
    expect(result.easJsonUpdated).toBe(true);
    expect(result.dryRun).toBe(false);

    const appJson = await readJson<{ expo: Record<string, unknown> }>(appJsonPath);
    expect(appJson.expo.name).toBe(PROFILE_DTH.name);
    expect(appJson.expo.slug).toBe(PROFILE_DTH.slug);
    expect(appJson.expo.scheme).toBe(PROFILE_DTH.scheme);
    expect((appJson.expo.ios as Record<string, unknown>).bundleIdentifier).toBe(
      PROFILE_DTH.ios.bundleIdentifier,
    );
    expect((appJson.expo.android as Record<string, unknown>).package).toBe(
      PROFILE_DTH.android.package,
    );

    const easJson = await readJson<Record<string, unknown>>(easJsonPath);
    const submit = easJson.submit as Record<string, unknown>;
    const production = submit.production as Record<string, unknown>;
    const ios = production.ios as Record<string, unknown>;
    expect(ios.ascAppId).toBe(String(PROFILE_DTH.ios.appId));
  });

  test("preserves non-profile fields in app.json", async () => {
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson(String(PROFILE_MAIN.ios.appId)));

    await applyProfile("dth", opts());

    const appJson = await readJson<{ expo: Record<string, unknown> }>(appJsonPath);
    expect(appJson.expo.version).toBe("1.0.0");
    expect((appJson.expo.ios as Record<string, unknown>).supportsTablet).toBe(true);
  });

  test("throws on non-existent profile", async () => {
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await expect(applyProfile("ghost", opts())).rejects.toThrow('Profile "ghost" not found');
  });

  test("throws on invalid profile schema", async () => {
    await writeJson(join(profileDir, "bad.json"), { name: "only name" });
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson("0"));
    await expect(applyProfile("bad", opts())).rejects.toThrow("invalid");
  });

  test("dry-run does not modify files", async () => {
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson(String(PROFILE_MAIN.ios.appId)));

    const originalApp = await readFile(appJsonPath, "utf-8");
    const originalEas = await readFile(easJsonPath, "utf-8");

    const result = await applyProfile("dth", opts({ dryRun: true }));

    expect(result.dryRun).toBe(true);
    expect(result.appJsonUpdated).toBe(false);

    const afterApp = await readFile(appJsonPath, "utf-8");
    const afterEas = await readFile(easJsonPath, "utf-8");
    expect(afterApp).toBe(originalApp);
    expect(afterEas).toBe(originalEas);
  });

  test("backup creates .bak files", async () => {
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson(String(PROFILE_MAIN.ios.appId)));

    const result = await applyProfile("dth", opts({ backup: true }));

    expect(result.backedUp).toBe(true);

    // .bak files should exist (access resolves without throwing)
    await access(appJsonPath + ".bak");
    await access(easJsonPath + ".bak");

    // .bak should contain original data
    const bakApp = await readJson<{ expo: Record<string, unknown> }>(appJsonPath + ".bak");
    expect(bakApp.expo.name).toBe(PROFILE_MAIN.name);
  });

  test("copies .env when profile env file exists", async () => {
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson(String(PROFILE_MAIN.ios.appId)));
    await writeFile(join(profileDir, "dth.env"), "API_URL=https://dth.example.com\n", "utf-8");

    const result = await applyProfile("dth", opts());

    expect(result.envUpdated).toBe(true);
    const envContent = await readFile(join(tempDir, ".env"), "utf-8");
    expect(envContent).toBe("API_URL=https://dth.example.com\n");
  });

  test("skips .env when profile env file does not exist", async () => {
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson(String(PROFILE_MAIN.ios.appId)));

    const result = await applyProfile("dth", opts());

    expect(result.envUpdated).toBe(false);
  });

  test("backup includes .env when env file exists", async () => {
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson(String(PROFILE_MAIN.ios.appId)));
    await writeFile(join(tempDir, ".env"), "OLD_KEY=old\n", "utf-8");
    await writeFile(join(profileDir, "dth.env"), "NEW_KEY=new\n", "utf-8");

    const result = await applyProfile("dth", opts({ backup: true }));

    expect(result.backedUp).toBe(true);
    expect(result.envUpdated).toBe(true);

    const bakEnv = await readFile(join(tempDir, ".env.bak"), "utf-8");
    expect(bakEnv).toBe("OLD_KEY=old\n");

    const newEnv = await readFile(join(tempDir, ".env"), "utf-8");
    expect(newEnv).toBe("NEW_KEY=new\n");
  });

  test("dry-run shows env change without modifying", async () => {
    await writeJson(join(profileDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson(String(PROFILE_MAIN.ios.appId)));
    await writeFile(join(profileDir, "dth.env"), "X=1\n", "utf-8");

    const result = await applyProfile("dth", opts({ dryRun: true }));

    expect(result.dryRun).toBe(true);
    expect(result.envUpdated).toBe(false);
    const envChange = result.changes?.find((c) => c.field === ".env");
    expect(envChange).toBeDefined();
  });
});

// ============================================================
// createProfile
// ============================================================

describe("createProfile", () => {
  test("creates profile with provided data", async () => {
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));

    const profile = await createProfile("new-profile", PROFILE_DTH, opts());

    expect(profile.name).toBe(PROFILE_DTH.name);
    expect(profile.slug).toBe(PROFILE_DTH.slug);
    expect(profile.ios.bundleIdentifier).toBe(PROFILE_DTH.ios.bundleIdentifier);
    expect(profile.ios.appId).toBe(PROFILE_DTH.ios.appId);
    expect(profile.android.package).toBe(PROFILE_DTH.android.package);

    // File should exist
    const written = await readJson<BuildProfile>(join(profileDir, "new-profile.json"));
    expect(written.name).toBe(PROFILE_DTH.name);
  });

  test("throws if profile already exists", async () => {
    await writeJson(join(profileDir, "existing.json"), PROFILE_MAIN);

    await expect(createProfile("existing", PROFILE_MAIN, opts())).rejects.toThrow("already exists");
  });

  test("throws if profile data is invalid", async () => {
    const bad = { name: "", slug: "", scheme: "" } as BuildProfile;
    await expect(createProfile("bad", bad, opts())).rejects.toThrow("invalid");
  });
});

// ============================================================
// getDefaults
// ============================================================

describe("getDefaults", () => {
  test("reads defaults from app.json and eas.json", async () => {
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));
    await writeJson(easJsonPath, makeEasJson(String(PROFILE_MAIN.ios.appId)));

    const defaults = await getDefaults(opts());

    expect(defaults.name).toBe(PROFILE_MAIN.name);
    expect(defaults.slug).toBe(PROFILE_MAIN.slug);
    expect(defaults.ios.bundleIdentifier).toBe(PROFILE_MAIN.ios.bundleIdentifier);
    expect(defaults.ios.appId).toBe(PROFILE_MAIN.ios.appId);
  });

  test("returns empty defaults when files missing", async () => {
    const defaults = await getDefaults(opts());

    expect(defaults.name).toBe("");
    expect(defaults.ios.appId).toBe(0);
  });
});

// ============================================================
// ensureGitignore
// ============================================================

describe("ensureGitignore", () => {
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  test("creates .gitignore with entry when file does not exist", async () => {
    const updated = await ensureGitignore(opts());
    expect(updated).toBe(true);

    const content = await readFile(join(tempDir, ".gitignore"), "utf-8");
    expect(content).toContain(".eas-profiles");
  });

  test("appends entry to existing .gitignore", async () => {
    await writeFile(join(tempDir, ".gitignore"), "node_modules\n", "utf-8");

    const updated = await ensureGitignore(opts());
    expect(updated).toBe(true);

    const content = await readFile(join(tempDir, ".gitignore"), "utf-8");
    expect(content).toContain("node_modules");
    expect(content).toContain(".eas-profiles");
  });

  test("does not duplicate if already present", async () => {
    await writeFile(join(tempDir, ".gitignore"), ".eas-profiles\n", "utf-8");

    const updated = await ensureGitignore(opts());
    expect(updated).toBe(false);
  });
});

// ============================================================
// migrate
// ============================================================

describe("migrate", () => {
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  test("moves files from build-profile/ to .eas-profiles/", async () => {
    const legacyDir = join(tempDir, "build-profile");
    await mkdir(legacyDir, { recursive: true });
    await writeJson(join(legacyDir, "main.json"), PROFILE_MAIN);
    await writeJson(join(legacyDir, "dth.json"), PROFILE_DTH);
    await writeJson(appJsonPath, makeAppJson(PROFILE_MAIN));

    const result = await migrate(opts());

    expect(result.migrated).toBe(true);
    expect(result.files).toContain("main.json");
    expect(result.files).toContain("dth.json");
    expect(result.gitignoreUpdated).toBe(true);

    // Legacy dir should be gone
    await expect(access(legacyDir)).rejects.toThrow();

    // New dir should have files
    const newMain = await readJson<BuildProfile>(join(profileDir, "main.json"));
    expect(newMain.name).toBe(PROFILE_MAIN.name);
  });

  test("throws when legacy dir does not exist", async () => {
    await expect(migrate(opts())).rejects.toThrow("not found");
  });

  test("throws when target already has profiles", async () => {
    const legacyDir = join(tempDir, "build-profile");
    await mkdir(legacyDir, { recursive: true });
    await writeJson(join(legacyDir, "main.json"), PROFILE_MAIN);

    // Create target with existing file
    await mkdir(profileDir, { recursive: true });
    await writeJson(join(profileDir, "existing.json"), PROFILE_DTH);

    await expect(migrate(opts())).rejects.toThrow("already contains");
  });
});
