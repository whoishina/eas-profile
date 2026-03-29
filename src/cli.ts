#!/usr/bin/env node

import { createInterface } from "node:readline/promises";
import { basename } from "node:path";
import { spawn } from "node:child_process";
import { Command, Option } from "commander";
import { applyProfile, listProfiles, getCurrentProfile, createProfile, getDefaults, migrate, ensureGitignore } from "./core.js";
import type { BuildProfile } from "./types.js";

const VERSION = "1.0.4";

// --- Helpers ---

function jsonOut(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function jsonErr(error: string, exitCode: number = 1): never {
  console.log(JSON.stringify({ ok: false, error }));
  process.exit(exitCode);
}

async function ask(
  rl: import("node:readline/promises").Interface,
  label: string,
  defaultVal: string,
): Promise<string> {
  const suffix = defaultVal ? ` \x1b[2m(${defaultVal})\x1b[0m` : "";
  const answer = await rl.question(`  ${label}${suffix}: `);
  return answer.trim() || defaultVal;
}

function printProfileSummary(label: string, profileName: string, profile: BuildProfile): void {
  console.log(`\n${label} "${profileName}":`);
  console.log(`  name:             ${profile.name}`);
  console.log(`  slug:             ${profile.slug}`);
  console.log(`  scheme:           ${profile.scheme}`);
  console.log(`  bundleIdentifier: ${profile.ios.bundleIdentifier}`);
  console.log(`  package:          ${profile.android.package}`);
  console.log(`  ascAppId:         ${profile.ios.appId}`);
}

// --- Shared options ---

interface GlobalOpts {
  nonInteractive?: true;
  profileDir?: string;
  appJson?: string;
  easJson?: string;
}

function resolveOpts(gopts: GlobalOpts, extra?: Record<string, unknown>) {
  return {
    profileDir: gopts.profileDir,
    appJsonPath: gopts.appJson,
    easJsonPath: gopts.easJson,
    ...extra,
  };
}

// --- Program ---

const program = new Command();

program
  .name("easp")
  .description("Manage Expo/EAS build profiles — one codebase, multiple distributions")
  .version(VERSION, "-v, --version")
  .addOption(new Option("--non-interactive", "Output JSON to stdout (for scripts/LLM)"))
  .addOption(new Option("--profile-dir <path>", "Profile directory").default("./.eas-profiles"))
  .addOption(new Option("--app-json <path>", "Path to app.json").default("./app.json"))
  .addOption(new Option("--eas-json <path>", "Path to eas.json").default("./eas.json"));

// --- list ---

program
  .command("list")
  .description("List all profiles and highlight the active one")
  .action(async () => {
    const gopts = program.opts<GlobalOpts>();
    const ni = gopts.nonInteractive;
    const opts = resolveOpts(gopts);

    const profiles = await listProfiles(opts);

    if (ni) {
      jsonOut({
        ok: true,
        profiles: profiles.map(({ name, profile, active }) => ({
          profileName: name,
          active,
          ...profile,
        })),
      });
      return;
    }

    if (profiles.length === 0) {
      console.log("No profiles found.");
      return;
    }
    console.log("\nAvailable profiles:");
    for (const { name, profile, active } of profiles) {
      const marker = active ? " \x1b[32m(active)\x1b[0m" : "";
      console.log(
        `  ${name}${marker} — ${profile.ios.bundleIdentifier} / ${profile.android.package}`,
      );
    }
    console.log();
  });

// --- use ---

program
  .command("use")
  .description("Apply a profile to app.json and eas.json")
  .argument("<name>", "Profile name to apply")
  .addOption(new Option("--dry-run", "Preview changes without writing files"))
  .addOption(new Option("--backup", "Create .bak files before overwriting"))
  .action(async (name: string, cmdOpts: { dryRun?: true; backup?: true }) => {
    const gopts = program.opts<GlobalOpts>();
    const ni = gopts.nonInteractive;
    const opts = resolveOpts(gopts, { dryRun: cmdOpts.dryRun, backup: cmdOpts.backup });

    const result = await applyProfile(name, opts);

    if (ni) {
      jsonOut({
        ok: true,
        profileName: result.profileName,
        dryRun: result.dryRun,
        backedUp: result.backedUp,
        appJsonUpdated: result.appJsonUpdated,
        easJsonUpdated: result.easJsonUpdated,
        envUpdated: result.envUpdated,
        profile: result.profile,
        ...(result.changes ? { changes: result.changes } : {}),
      });
      return;
    }

    if (result.dryRun) {
      console.log(`[dry-run] Changes for profile "${name}":\n`);
      for (const c of result.changes ?? []) {
        if (c.changed) {
          console.log(`  ${c.field}: ${c.from} \x1b[33m→\x1b[0m ${c.to}`);
        } else {
          console.log(`  ${c.field}: ${c.from} \x1b[2m(no change)\x1b[0m`);
        }
      }
      console.log("\nNo files were modified (dry-run mode).");
      return;
    }

    if (result.backedUp) {
      console.log("Backup created (.bak files).");
    }
    console.log("app.json updated.");
    if (result.easJsonUpdated) {
      console.log("eas.json updated.");
    }
    if (result.envUpdated) {
      console.log(".env updated.");
    }

    printProfileSummary("Profile applied", result.profileName, result.profile);
  });

// --- current ---

program
  .command("current")
  .description("Show the currently active profile name")
  .action(async () => {
    const gopts = program.opts<GlobalOpts>();
    const ni = gopts.nonInteractive;
    const opts = resolveOpts(gopts);

    const current = await getCurrentProfile(opts);

    if (ni) {
      if (current) {
        jsonOut({ ok: true, current });
      } else {
        jsonErr("No matching profile found for current configuration");
      }
      return;
    }

    if (current) {
      console.log(current);
    } else {
      console.error("No matching profile found for current configuration.");
      process.exit(1);
    }
  });

// --- create ---

program
  .command("create")
  .description("Create a new profile (interactive by default)")
  .argument("<name>", "Profile name to create")
  .addOption(new Option("--from-current", "Copy directly from current app.json, skip prompts"))
  .addOption(new Option("--name <value>", "App display name"))
  .addOption(new Option("--slug <value>", "Expo slug"))
  .addOption(new Option("--scheme <value>", "Deep link scheme"))
  .addOption(new Option("--bundle-id <value>", "iOS bundle identifier"))
  .addOption(new Option("--package <value>", "Android package name"))
  .addOption(new Option("--app-id <value>", "App Store Connect App ID"))
  .action(async (profileName: string, cmdOpts: {
    fromCurrent?: true;
    name?: string;
    slug?: string;
    scheme?: string;
    bundleId?: string;
    package?: string;
    appId?: string;
  }) => {
    const gopts = program.opts<GlobalOpts>();
    const ni = gopts.nonInteractive;
    const opts = resolveOpts(gopts);

    const defaults = await getDefaults(opts);
    let profileData: BuildProfile;

    if (cmdOpts.fromCurrent) {
      profileData = defaults;
    } else if (ni) {
      profileData = {
        name: cmdOpts.name ?? defaults.name,
        slug: cmdOpts.slug ?? defaults.slug,
        scheme: cmdOpts.scheme ?? defaults.scheme,
        ios: {
          appId: cmdOpts.appId ? Number(cmdOpts.appId) : defaults.ios.appId,
          bundleIdentifier: cmdOpts.bundleId ?? defaults.ios.bundleIdentifier,
        },
        android: {
          package: cmdOpts.package ?? defaults.android.package,
        },
      };
    } else {
      console.log(`\nCreating profile "${profileName}". Press Enter to keep default.\n`);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const pName = cmdOpts.name ?? await ask(rl, "App name", defaults.name);
        const pSlug = cmdOpts.slug ?? await ask(rl, "Expo slug", defaults.slug);
        const pScheme = cmdOpts.scheme ?? await ask(rl, "Deep link scheme", defaults.scheme);
        const pBundleId = cmdOpts.bundleId ?? await ask(rl, "iOS bundle identifier", defaults.ios.bundleIdentifier);
        const pAppId = cmdOpts.appId ?? await ask(rl, "App Store Connect App ID", String(defaults.ios.appId || ""));
        const pPackage = cmdOpts.package ?? await ask(rl, "Android package name", defaults.android.package);

        profileData = {
          name: pName,
          slug: pSlug,
          scheme: pScheme,
          ios: {
            bundleIdentifier: pBundleId,
            appId: Number(pAppId) || 0,
          },
          android: {
            package: pPackage,
          },
        };
      } finally {
        rl.close();
      }
    }

    const profile = await createProfile(profileName, profileData, opts);
    const gitignoreUpdated = await ensureGitignore(opts);

    if (ni) {
      jsonOut({ ok: true, profileName, profile, gitignoreUpdated });
      return;
    }

    printProfileSummary("Profile created", profileName, profile);
    if (gitignoreUpdated) {
      console.log("\n.gitignore updated — added .eas-profiles");
    }
  });

// --- build ---

program
  .command("build")
  .description("Apply a profile then run eas build (defaults to current profile)")
  .argument("[name]", "Profile name to apply before building")
  .addOption(new Option("-p, --profile <profile>", "EAS build profile").choices(["production", "preview", "development"]).default("production"))
  .addOption(new Option("-t, --target <platform>", "Target platform").choices(["ios", "android"]))
  .addOption(new Option("--local", "Run build locally"))
  .addOption(new Option("--backup", "Create .bak files before applying profile"))
  .action(async (nameArg: string | undefined, cmdOpts: {
    profile: string;
    target?: string;
    local?: true;
    backup?: true;
  }) => {
    const gopts = program.opts<GlobalOpts>();
    const ni = gopts.nonInteractive;
    const opts = resolveOpts(gopts, { backup: cmdOpts.backup });

    // Resolve profile name: explicit arg or current
    let name = nameArg;
    if (!name) {
      const current = await getCurrentProfile(opts);
      if (!current) {
        const msg = "No profile specified and no active profile detected.";
        if (ni) { jsonErr(msg); }
        console.error(msg);
        process.exit(1);
      }
      name = current;
    }

    // Step 1: Apply profile
    const result = await applyProfile(name, opts);

    if (!ni) {
      console.log("app.json updated.");
      if (result.easJsonUpdated) {
        console.log("eas.json updated.");
      }
      if (result.envUpdated) {
        console.log(".env updated.");
      }
      printProfileSummary("Profile applied", result.profileName, result.profile);
    }

    // Step 2: Build eas command
    const easArgs = ["build", "--profile", cmdOpts.profile];
    if (cmdOpts.target) {
      easArgs.push("--platform", cmdOpts.target);
    }
    if (cmdOpts.local) {
      easArgs.push("--local");
    }

    if (ni) {
      jsonOut({
        ok: true,
        profileApplied: result.profileName,
        easCommand: `eas ${easArgs.join(" ")}`,
        easArgs,
        appJsonUpdated: result.appJsonUpdated,
        easJsonUpdated: result.easJsonUpdated,
        envUpdated: result.envUpdated,
        profile: result.profile,
      });
      return;
    }

    // Step 3: Execute eas build
    console.log(`\nRunning: eas ${easArgs.join(" ")}\n`);

    const exitCode = await new Promise<number>((resolve) => {
      const child = spawn("eas", easArgs, {
        stdio: "inherit",
        shell: true,
      });
      child.on("close", (code) => resolve(code ?? 1));
      child.on("error", () => resolve(1));
    });

    process.exit(exitCode);
  });

// --- migrate ---

program
  .command("migrate")
  .description("Migrate from build-profile/ to .eas-profiles/ and update .gitignore")
  .action(async () => {
    const gopts = program.opts<GlobalOpts>();
    const ni = gopts.nonInteractive;
    const opts = resolveOpts(gopts);

    const result = await migrate(opts);

    if (ni) {
      jsonOut({ ok: true, ...result });
      return;
    }

    console.log(`Migrated ${result.files.length} profile(s): ${result.from} → ${basename(result.to)}`);
    for (const f of result.files) {
      console.log(`  ${f}`);
    }
    if (result.gitignoreUpdated) {
      console.log(`\n.gitignore updated — added ${basename(result.to)}`);
    }
  });

// --- Error handling ---

program.exitOverride();

try {
  await program.parseAsync();
} catch (err) {
  if (err instanceof Error && "code" in err) {
    const code = (err as { code: string }).code;
    // commander internal exit codes — already printed help/version
    if (code === "commander.helpDisplayed" || code === "commander.version") {
      process.exit(0);
    }
  }

  const ni = process.argv.includes("--non-interactive");
  const message = err instanceof Error ? err.message : String(err);
  if (ni) {
    console.log(JSON.stringify({ ok: false, error: message }));
  } else {
    console.error(message);
  }
  process.exit(1);
}
