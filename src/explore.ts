import * as fs from "node:fs";
import * as path from "node:path";
import type { LanguageModel } from "ai";
import { generateText } from "ai";
import type { Page } from "playwright";
import { chromium } from "playwright";
import { runAgent } from "./agent";
import { createModel } from "./model";
import type { CognitaConfig, DOMElementData, InteractiveTree, SiteMap } from "./types";
import { getUniqueSelectorCode } from "./unique-selector";

// ─── ANSI helpers ────────────────────────────────────────────────────────────
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const magenta = (s: string) => `\x1b[35m${s}\x1b[0m`;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function extractInteractiveTree(page: Page): Promise<InteractiveTree[]> {
  await page.evaluate(getUniqueSelectorCode());

  const results = await page.evaluate((): Array<DOMElementData & { selector: string }> => {
    let getUnique: ((el: Element) => string) | null = null;
    getUnique =
      (window as any).__uniqueSelector ||
      (window as any).unique ||
      (window as any).uniqueSelector ||
      (globalThis as any).unique;

    const interactiveSelectors = [
      "a",
      "button",
      "input",
      "select",
      "textarea",
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      "[onclick]",
      "[data-testid]",
    ];

    const elements = document.querySelectorAll(interactiveSelectors.join(","));
    const data: Array<any> = [];

    elements.forEach((el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      if (rect.width === 0 || rect.height === 0 || style.display === "none" || style.visibility === "hidden") return;

      const innerText = (el as HTMLElement).innerText ? (el as HTMLElement).innerText.trim().substring(0, 100) : "";
      const value = (el as HTMLInputElement).value || "";
      const text = innerText || value || "";

      const parent = el.parentElement;
      const siblings = parent ? Array.from(parent.children).filter((e) => e.tagName === el.tagName) : [];
      const siblingIndex = siblings.indexOf(el);

      const attributes: Record<string, string> = {};
      for (let i = 0; i < el.attributes.length; i++) {
        const attr = el.attributes[i];
        attributes[attr.name] = attr.value;
      }

      if (!getUnique || typeof getUnique !== "function") return;

      let selector: string;
      try {
        selector = getUnique(el);
        if (!selector) return;
      } catch {
        return;
      }

      data.push({
        tag: el.tagName.toLowerCase(),
        id: el.id || null,
        type: (el as HTMLInputElement).type || null,
        text,
        ariaLabel: el.getAttribute("aria-label"),
        role: el.getAttribute("role"),
        placeholder: (el as HTMLInputElement).placeholder || null,
        href: (el as HTMLAnchorElement).href || null,
        name: (el as HTMLInputElement).name || null,
        dataTestId: el.getAttribute("data-testid"),
        position: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        parentTag: parent ? parent.tagName.toLowerCase() : null,
        className: el.className || null,
        attributes,
        siblings: { tag: el.tagName.toLowerCase(), index: siblingIndex },
        selector,
      });
    });

    return data;
  });

  return results.map((el, idx) => ({
    id: `el-${idx}`,
    tag: el.tag,
    type: el.type,
    text: el.text,
    ariaLabel: el.ariaLabel,
    role: el.role,
    placeholder: el.placeholder,
    href: el.href,
    position: el.position,
    parent: el.parentTag,
    selector: el.selector,
  }));
}

// ─── Page snapshot ───────────────────────────────────────────────────────────

interface PageSnapshot {
  url: string;
  title: string;
  screenshot: Buffer;
  tree: InteractiveTree[];
}

async function collectPageSnapshot(page: Page): Promise<PageSnapshot> {
  const screenshot = await page.screenshot();
  const tree = await extractInteractiveTree(page);
  const url = page.url();
  const title = await page.title();
  return { screenshot, tree, url, title };
}

// ─── Programmatic link crawling ──────────────────────────────────────────────

async function crawlPages(page: Page, baseUrl: string, debug: boolean): Promise<PageSnapshot[]> {
  const log = (...args: any[]) => {
    if (debug) console.log(cyan("[explore]"), ...args);
  };

  const snapshots: PageSnapshot[] = [];
  const visitedPaths = new Set<string>();

  log(bold("Discovering navigation structure..."));

  // Collect the current (post-login) page
  const mainSnapshot = await collectPageSnapshot(page);
  snapshots.push(mainSnapshot);
  visitedPaths.add(new URL(mainSnapshot.url).pathname);

  // Find all internal navigation links
  const pendingLinks = new Map<string, string>(); // pathname → href

  function discoverLinks(tree: InteractiveTree[]) {
    for (const el of tree) {
      if (!el.href) continue;
      try {
        const url = new URL(el.href);
        const base = new URL(baseUrl);
        if (url.hostname !== base.hostname) continue;
        if (el.href.includes("logout")) continue;
        const pathname = url.pathname;
        if (!visitedPaths.has(pathname) && !pendingLinks.has(pathname)) {
          pendingLinks.set(pathname, el.href);
        }
      } catch {
        // skip
      }
    }
  }

  discoverLinks(mainSnapshot.tree);

  log(dim(`Found ${pendingLinks.size} unique navigation links to explore`));

  // Visit each discovered page — iterate over the map (which can grow)
  for (const [pathname, href] of pendingLinks) {
    if (visitedPaths.has(pathname)) continue;
    visitedPaths.add(pathname);

    log(magenta("● navigating"), dim(pathname));

    try {
      await page.goto(href, { waitUntil: "networkidle", timeout: 15000 });
      await sleep(1000);

      const snapshot = await collectPageSnapshot(page);
      snapshots.push(snapshot);

      // Discover sub-navigation links
      discoverLinks(snapshot.tree);
    } catch (err) {
      log(yellow("⚠ failed to visit"), pathname, dim(String(err)));
    }
  }

  log(green(`✓ Explored ${snapshots.length} pages`));
  return snapshots;
}

// ─── Main explore function ───────────────────────────────────────────────────

export async function explore(config: CognitaConfig): Promise<SiteMap> {
  const { baseUrl, debug = false } = config;
  const headless = config.browser?.headless ?? true;

  const log = (...args: any[]) => {
    if (debug) console.log(cyan("[explore]"), ...args);
  };

  // Resolve model
  let model: LanguageModel;
  if (config.modelInstance) {
    model = config.modelInstance;
  } else {
    model = createModel(config.model);
  }

  const testUser = config.testUsers?.[0];

  // Launch browser
  log(bold("Launching browser"), dim(headless ? "(headless)" : "(headed)"));
  const browser = await chromium.launch({ headless });
  const page = await browser.newPage();

  try {
    await page.goto(baseUrl, { waitUntil: "networkidle", timeout: 30000 });
    await sleep(1000);

    // ── Step 1: login using the existing agent ───────────────────────────
    if (testUser) {
      log(bold("Logging in"), dim(`as ${testUser.username}`));

      const loginDescription =
        `Log in to the application using these credentials:\n` +
        `Username/Email: ${testUser.username}\n` +
        `Password: ${testUser.password}\n\n` +
        `Fill in the login form and submit. Once you see the main dashboard or home page ` +
        `(i.e. you are no longer on the login page), call setTestStatus with "success".`;

      await runAgent(page, model, loginDescription, {
        maxIterations: 15,
        debug,
        cache: false,
        baseUrl,
        userName: testUser.username,
      });

      await sleep(1000);
      log(green("✓ Logged in"), dim(`now at ${page.url()}`));
    }

    // ── Step 2: programmatically crawl pages ─────────────────────────────
    const snapshots = await crawlPages(page, baseUrl, debug);

    // ── Step 3: use generateText to analyze and produce site map ─────────
    log(bold("Analyzing collected pages with AI..."));

    const pageDescriptions = snapshots.map((s, i) => ({
      index: i,
      url: s.url,
      title: s.title,
      interactiveElements: s.tree.length,
      links: s.tree
        .filter((el) => el.tag === "a" && el.href)
        .map((el) => ({ text: el.text.substring(0, 80), href: el.href })),
      buttons: s.tree
        .filter((el) => el.tag === "button" || el.role === "button")
        .map((el) => ({ text: el.text.substring(0, 80), ariaLabel: el.ariaLabel })),
      inputs: s.tree
        .filter((el) => ["input", "select", "textarea"].includes(el.tag))
        .map((el) => ({ type: el.type, placeholder: el.placeholder, ariaLabel: el.ariaLabel })),
    }));

    // Include screenshots for the first several pages
    const screenshotParts: Array<{ type: "image"; image: Buffer } | { type: "text"; text: string }> = [];
    const maxScreenshots = Math.min(snapshots.length, 10);
    for (let i = 0; i < maxScreenshots; i++) {
      screenshotParts.push({ type: "text", text: `\n--- Page ${i + 1}: ${snapshots[i].url} ---` });
      screenshotParts.push({ type: "image", image: snapshots[i].screenshot });
    }

    const { text: analysisText } = await generateText({
      model,
      messages: [
        {
          role: "system",
          content: `You are an expert QA engineer analyzing a web application to create a comprehensive test plan.

You will receive screenshots and structured data from multiple pages of the application.
Your job is to identify all the distinct MODULES (major sections/areas) and within each module, the FEATURES a user can interact with.
For each feature, suggest concrete E2E test ideas — things that can be automated and verified.

You MUST respond with ONLY a valid JSON object (no markdown, no code fences, no explanation) matching this exact schema:
{
  "modules": [
    {
      "name": "Module Name",
      "description": "One-line description",
      "basePath": "/path",
      "features": [
        {
          "name": "Feature Name",
          "description": "What this feature does",
          "path": "/path/to/feature",
          "testIdeas": [
            {
              "name": "Short test name",
              "description": "What to verify in this test"
            }
          ]
        }
      ]
    }
  ]
}

Guidelines:
- A MODULE is a top-level section like "Messages", "Automations", "Settings", "Integrations", etc.
- A FEATURE is a specific capability within a module, like "Create new automation", "Filter messages by tag".
- TEST IDEAS should be specific, actionable, and testable. Each one describes ONE thing to verify.
- Use the URL paths to determine module boundaries.
- Don't include login/auth as a module (it's infrastructure, not a feature).
- Be thorough — identify every visible module and feature.
- Respond ONLY with the JSON object. No other text.`,
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `Here is the structured data from ${snapshots.length} pages I explored:\n\n${JSON.stringify(pageDescriptions, null, 2)}`,
            },
            ...screenshotParts,
            {
              type: "text",
              text: "\nAnalyze all pages and generate the site map JSON.",
            },
          ],
        },
      ],
    });

    // Parse the JSON from the text response
    let siteMapResult: { modules: any[] };
    try {
      // Strip markdown code fences if present
      let jsonText = analysisText.trim();
      if (jsonText.startsWith("```")) {
        jsonText = jsonText.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, "");
      }
      siteMapResult = JSON.parse(jsonText);
    } catch (_err) {
      log(yellow("⚠ Failed to parse AI response as JSON, attempting extraction..."));
      // Try to extract JSON from the response
      const jsonMatch = analysisText.match(/\{[\s\S]*"modules"[\s\S]*\}/);
      if (jsonMatch) {
        siteMapResult = JSON.parse(jsonMatch[0]);
      } else {
        throw new Error(`Could not parse site map from AI response. Raw text:\n${analysisText.substring(0, 500)}`);
      }
    }

    const siteMap: SiteMap = {
      baseUrl,
      exploredAt: new Date().toISOString(),
      modules: siteMapResult.modules,
    };

    // Write the site map file
    const outputPath = path.join(process.cwd(), "cognita-map.json");
    fs.writeFileSync(outputPath, JSON.stringify(siteMap, null, 2));

    const totalFeatures = siteMap.modules.reduce((sum, m) => sum + m.features.length, 0);
    const totalTests = siteMap.modules.reduce(
      (sum, m) => sum + m.features.reduce((s, f) => s + f.testIdeas.length, 0),
      0,
    );

    console.log("");
    console.log(green(bold("✓ Exploration complete!")));
    console.log(dim(`  Modules:  ${siteMap.modules.length}`));
    console.log(dim(`  Features: ${totalFeatures}`));
    console.log(dim(`  Test ideas: ${totalTests}`));
    console.log(dim(`  Written to: ${outputPath}`));
    console.log("");

    return siteMap;
  } finally {
    await browser.close();
  }
}
