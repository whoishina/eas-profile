import { rm } from "node:fs/promises";

// Clean dist
await rm("dist", { recursive: true, force: true });

// Build with Bun — outputs .js files, rewrites .ts imports to .js
await Bun.build({
  entrypoints: ["./src/cli.ts", "./src/index.ts"],
  outdir: "./dist",
  target: "node",
  format: "esm",
  splitting: true,
  sourcemap: "external",
});

// Generate .d.ts with tsc
const tsc = Bun.spawn(["bunx", "tsc", "-p", "tsconfig.build.json", "--emitDeclarationOnly"], {
  stdout: "inherit",
  stderr: "inherit",
});

const exitCode = await tsc.exited;
if (exitCode !== 0) {
  process.exit(exitCode);
}

console.log("Build complete.");
