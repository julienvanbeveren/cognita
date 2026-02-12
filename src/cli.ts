import * as fs from "node:fs";
import * as path from "node:path";

// ─── ANSI helpers ────────────────────────────────────────────────────────────
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

// ─── Config loading ──────────────────────────────────────────────────────────

function loadConfig() {
  const candidates = ["cognita.config.ts", "cognita.config.js", "cognita.config.mjs"];

  for (const candidate of candidates) {
    const fullPath = path.join(process.cwd(), candidate);
    if (fs.existsSync(fullPath)) {
      try {
        // Use require with ts-node/swc for .ts files
        const mod = require(fullPath);
        return mod.default ?? mod;
      } catch (err) {
        console.error(red(`✗ Failed to load config from ${candidate}:`), String(err));
        process.exit(1);
      }
    }
  }

  console.error(red(bold("✗ No config file found.")));
  console.error(dim(`  Looked for: ${candidates.join(", ")}`));
  console.error(dim(`  Create one of these files in your project root.`));
  process.exit(1);
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    printHelp();
    process.exit(0);
  }

  if (command === "--version" || command === "-v") {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8"));
    console.log(pkg.version);
    process.exit(0);
  }

  // Load .env if dotenv is available
  try {
    require("dotenv").config();
  } catch {
    // dotenv not available, that's fine
  }

  const config = loadConfig();

  switch (command) {
    case "explore": {
      const { explore } = await import("./explore");
      console.log("");
      console.log(cyan(bold("cognita explore")));
      console.log(dim(`  Base URL: ${config.baseUrl}`));
      console.log(dim(`  Navigating and mapping your application...`));
      console.log("");
      await explore(config);
      break;
    }

    case "generate": {
      const { generate } = await import("./generate");
      await generate(config);
      break;
    }

    default:
      console.error(red(`Unknown command: "${command}"`));
      console.error("");
      printHelp();
      process.exit(1);
  }
}

function printHelp() {
  console.log("");
  console.log(`${bold("cognita")} — AI-powered E2E test generation & execution`);
  console.log("");
  console.log(bold("Usage:"));
  console.log(`  cognita ${cyan("<command>")}`);
  console.log("");
  console.log(bold("Commands:"));
  console.log(`  ${cyan("explore")}    Launch a browser, log in, and map your application's`);
  console.log(`             modules, features, and testable scenarios.`);
  console.log(`             Outputs: ${dim("cognita-map.json")}`);
  console.log("");
  console.log(`  ${cyan("generate")}   Read the site map and interactively select a module`);
  console.log(`             to generate a test file for.`);
  console.log(`             Outputs: ${dim("<testDir>/<module-name>.test.ts")}`);
  console.log("");
  console.log(bold("Options:"));
  console.log(`  ${cyan("--help, -h")}     Show this help message`);
  console.log(`  ${cyan("--version, -v")}  Show the version number`);
  console.log("");
  console.log(bold("Workflow:"));
  console.log(dim(`  1. cognita explore     → maps your app into cognita-map.json`));
  console.log(dim(`  2. cognita generate    → pick a module, generate test file`));
  console.log(dim(`  3. npm run test:qa     → run the generated tests`));
  console.log("");
}

main().catch((err) => {
  console.error(red(bold("✗ Fatal error:")), err.message || String(err));
  if (err.stack) {
    console.error(dim(err.stack));
  }
  process.exit(1);
});
