import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import type { CognitaConfig, SiteMap, SiteMapModule } from "./types";

// ─── ANSI helpers ────────────────────────────────────────────────────────────
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

// ─── Interactive picker ──────────────────────────────────────────────────────

async function pickModule(modules: SiteMapModule[]): Promise<SiteMapModule> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve, reject) => {
    console.log("");
    console.log(bold("Select a module to generate tests for:"));
    console.log("");

    modules.forEach((mod, i) => {
      const featureCount = mod.features.length;
      const testCount = mod.features.reduce((s, f) => s + f.testIdeas.length, 0);
      console.log(
        `  ${cyan(`${i + 1})`)} ${bold(mod.name)} ${dim(`— ${featureCount} features, ${testCount} test ideas`)}`,
      );
      console.log(`     ${dim(mod.description)}`);
    });

    console.log("");

    rl.question(`${cyan("→")} Enter number (1-${modules.length}): `, (answer) => {
      rl.close();
      const idx = parseInt(answer.trim(), 10) - 1;
      if (Number.isNaN(idx) || idx < 0 || idx >= modules.length) {
        reject(new Error(`Invalid selection: "${answer}". Expected 1-${modules.length}.`));
        return;
      }
      resolve(modules[idx]);
    });
  });
}

// ─── Test file generation ────────────────────────────────────────────────────

function generateTestFile(mod: SiteMapModule, configPath: string): string {
  const lines: string[] = [];

  lines.push(`import { createSuite } from "cognita";`);
  lines.push(`import config from "${configPath}";`);
  lines.push(``);
  lines.push(`const suite = createSuite(config);`);
  lines.push(``);
  lines.push(`describe("${escapeString(mod.name)}", () => {`);
  lines.push(`  suite.setup();`);
  lines.push(``);

  for (const feature of mod.features) {
    lines.push(`  // ── ${feature.name} ──`);
    if (feature.description) {
      lines.push(`  // ${feature.description}`);
    }
    lines.push(``);

    for (const testIdea of feature.testIdeas) {
      lines.push(`  it(`);
      lines.push(`    "${escapeString(testIdea.name)}",`);
      lines.push(`    suite.test(`);
      lines.push(`      "${escapeString(testIdea.description)}",`);
      lines.push(`    )`);
      lines.push(`  );`);
      lines.push(``);
    }
  }

  lines.push(`});`);
  lines.push(``);

  return lines.join("\n");
}

function escapeString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

// ─── Main generate function ──────────────────────────────────────────────────

export async function generate(config: CognitaConfig): Promise<void> {
  const mapPath = path.join(process.cwd(), "cognita-map.json");

  if (!fs.existsSync(mapPath)) {
    console.error(red(bold("✗ No site map found.")));
    console.error(dim(`  Expected: ${mapPath}`));
    console.error(dim(`  Run "cognita explore" first to generate the site map.`));
    process.exit(1);
  }

  let siteMap: SiteMap;
  try {
    const raw = fs.readFileSync(mapPath, "utf-8");
    siteMap = JSON.parse(raw);
  } catch (err) {
    console.error(red(bold("✗ Failed to parse site map.")));
    console.error(dim(`  ${String(err)}`));
    process.exit(1);
  }

  if (!siteMap.modules || siteMap.modules.length === 0) {
    console.error(red(bold("✗ Site map has no modules.")));
    console.error(dim(`  Run "cognita explore" again to regenerate.`));
    process.exit(1);
  }

  console.log("");
  console.log(cyan(bold("cognita generate")));
  console.log(dim(`  Site map from: ${siteMap.exploredAt}`));
  console.log(dim(`  Modules: ${siteMap.modules.length}`));

  // Interactive module selection
  const selectedModule = await pickModule(siteMap.modules);

  console.log("");
  console.log(green("✓"), `Selected: ${bold(selectedModule.name)}`);

  // Determine output directory
  const testDir = config.testDir ?? "tests/qa";
  const outputDir = path.join(process.cwd(), testDir);
  fs.mkdirSync(outputDir, { recursive: true });

  // Compute relative path from outputDir to config file
  const configFileName = findConfigFile();
  const relativeConfigPath = path.relative(outputDir, path.join(process.cwd(), configFileName));
  // Ensure it starts with ./ or ../
  const configImportPath = relativeConfigPath.startsWith(".")
    ? relativeConfigPath.replace(/\.ts$/, "")
    : `./${relativeConfigPath.replace(/\.ts$/, "")}`;

  // Generate test file
  const testContent = generateTestFile(selectedModule, configImportPath);
  const filename = `${slugify(selectedModule.name)}.test.ts`;
  const outputPath = path.join(outputDir, filename);

  // Check if file already exists
  if (fs.existsSync(outputPath)) {
    console.log(yellow("⚠"), dim(`File already exists: ${outputPath}`));
    console.log(dim(`  Overwriting...`));
  }

  fs.writeFileSync(outputPath, testContent);

  const testCount = selectedModule.features.reduce((s, f) => s + f.testIdeas.length, 0);

  console.log("");
  console.log(green(bold("✓ Test file generated!")));
  console.log(dim(`  Module:   ${selectedModule.name}`));
  console.log(dim(`  Features: ${selectedModule.features.length}`));
  console.log(dim(`  Tests:    ${testCount}`));
  console.log(dim(`  File:     ${outputPath}`));
  console.log("");
  console.log(dim(`  Run with: npm run test:qa`));
  console.log("");
}

// ─── Config file discovery ───────────────────────────────────────────────────

function findConfigFile(): string {
  const candidates = ["cognita.config.ts", "cognita.config.js", "cognita.config.mjs"];

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(process.cwd(), candidate))) {
      return candidate;
    }
  }

  return "cognita.config";
}
