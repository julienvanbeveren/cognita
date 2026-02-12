import type { LanguageModel, ModelMessage } from "ai";
import { generateText, tool } from "ai";
import type { Page } from "playwright";
import { z } from "zod";
import {
  type CachedIteration,
  type CachedRun,
  type CachedToolCall,
  compareScreenshots,
  getCacheKey,
  hashScreenshot,
  loadAllRuns,
  loadRunScreenshot,
  saveRun,
} from "./cache";
import type { AgentResult, DOMElementData, InteractiveTree } from "./types";
import { getUniqueSelectorCode } from "./unique-selector";

function sleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

// ANSI color helpers for debug output
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const magenta = (s: string) => `\x1b[35m${s}\x1b[0m`;
const blue = (s: string) => `\x1b[34m${s}\x1b[0m`;

export async function runAgent(
  page: Page,
  model: LanguageModel,
  testDescription: string,
  options?: {
    maxIterations?: number;
    debug?: boolean;
    cache?: boolean;
    baseUrl?: string;
    userName?: string | null;
  },
): Promise<AgentResult> {
  const {
    maxIterations = 50,
    debug = false,
    cache: cacheEnabled = true,
    baseUrl = page.url(),
    userName = null,
  } = options ?? {};

  const log = (...args: any[]) => {
    if (debug) console.log(cyan("[cognita]"), ...args);
  };

  const steps: AgentResult["steps"] = [];
  let stepCount = 0;
  let interactiveTree = await extractInteractiveTree(page);

  // Verdict — set by setTestStatus tool (mutable wrapper to allow mutation from tool handlers)
  const verdict = { value: null as { status: "success" | "failure"; message: string } | null };
  // Helper to read verdict without TypeScript's control-flow narrowing interfering
  const getVerdict = () => verdict.value;

  // ─── Cache setup ─────────────────────────────────────────────────────────
  const cacheKey = cacheEnabled ? getCacheKey(baseUrl, userName, testDescription) : null;

  // Candidate pool: all cached runs that could still be replayed.
  // Narrowed at each iteration by screenshot match.
  let candidates: CachedRun[] = cacheKey ? loadAllRuns(cacheKey) : [];
  let replayStep = 0;

  if (candidates.length > 0) {
    log(blue(bold("⚡ Cache loaded")), dim(`| ${candidates.length} cached run(s) | key: ${cacheKey}`));
  } else if (cacheEnabled) {
    log(dim("No cache found"), dim(`| key: ${cacheKey}`));
  }

  // Recording: we always record the current run so we can save it to cache
  const recordedIterations: CachedIteration[] = [];
  const recordedScreenshots = new Map<string, Buffer>();

  // ─── Tool handlers (plain functions for both AI-driven and replay) ───────
  const toolHandlers: Record<string, (args: any) => Promise<any>> = {
    clickElement: async ({ elementId }: { elementId: string }) => {
      const element = interactiveTree.find((el) => el.id === elementId);
      if (!element) {
        log(red("✗ clickElement"), `element ${yellow(elementId)} not found`);
        return { success: false, error: "Element not found" };
      }
      log(
        magenta("● clickElement"),
        `<${element.tag}>`,
        element.text ? `"${element.text.substring(0, 50)}"` : dim("(no text)"),
        dim(element.selector),
      );
      await page.click(element.selector);
      await sleep(0.5);
      return { success: true };
    },
    fillInput: async ({ elementId, value }: { elementId: string; value: string }) => {
      const element = interactiveTree.find((el) => el.id === elementId);
      if (!element) {
        log(red("✗ fillInput"), `element ${yellow(elementId)} not found`);
        return { success: false, error: "Element not found" };
      }
      const displayValue = value.length > 30 ? `${value.substring(0, 30)}...` : value;
      log(magenta("● fillInput"), `<${element.tag}>`, dim(element.selector), `→ "${displayValue}"`);
      await page.click(element.selector);
      await sleep(0.5);
      // Clear the input by selecting all text and deleting, before typing
      await page.focus(element.selector);
      await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await page.keyboard.press("Delete");
      await page.keyboard.type(value);
      await sleep(0.5);
      return { success: true };
    },
    reloadPage: async ({ reason }: { reason?: string }) => {
      log(magenta("● reloadPage"), reason ? dim(reason) : "");
      await page.reload();
      await sleep(2);
      return { success: true };
    },
    wait: async ({ seconds }: { seconds: number }) => {
      log(magenta("● wait"), `${seconds}s`);
      await sleep(seconds);
      return { success: true };
    },
    setTestStatus: async ({ status, message }: { status: "success" | "failure"; message: string }) => {
      if (verdict.value) {
        log(yellow("⚠ setTestStatus called again, ignoring"), dim(`(already ${verdict.value.status})`));
        return {
          success: false,
          error: `Test status was already set to "${verdict.value.status}". Cannot change it.`,
        };
      }
      verdict.value = { status, message };
      const icon = status === "success" ? green("✓") : red("✗");
      log(icon, bold(`Test ${status}:`), message);
      return { success: true };
    },
  };

  // ─── AI SDK tool definitions (wrap handlers) ─────────────────────────────
  const tools = {
    clickElement: tool({
      description:
        "Click on an element and wait for the page to load. Use the id field from the interactive tree to find the element.",
      inputSchema: z.object({ elementId: z.string() }),
      execute: toolHandlers.clickElement,
    }),
    fillInput: tool({
      description:
        "Fill in an input field with a value. Use the id field from the interactive tree to find the element.",
      inputSchema: z.object({ elementId: z.string(), value: z.string() }),
      execute: toolHandlers.fillInput,
    }),
    reloadPage: tool({
      description:
        "Reload the page. This is useful when you need to reload the page to clear the cache or for a fresh start.",
      inputSchema: z.object({ reason: z.string().optional() }),
      execute: toolHandlers.reloadPage,
    }),
    wait: tool({
      description:
        "Wait for a period of time. Use the seconds field to specify the number of seconds to wait. This is useful when you need to wait for a page to load or for an element to be visible.",
      inputSchema: z.object({ seconds: z.number().min(1).max(15).default(2) }),
      execute: toolHandlers.wait,
    }),
    setTestStatus: tool({
      description:
        'Call this exactly once when the test is complete. Set status to "success" if the test passed, or "failure" if it did not. Provide a clear message explaining the result. After calling this tool, stop — do not take any more actions.',
      inputSchema: z.object({
        status: z.enum(["success", "failure"]),
        message: z.string(),
      }),
      execute: toolHandlers.setTestStatus,
    }),
  };

  // ─── System prompt ───────────────────────────────────────────────────────
  const systemMessage = `
You are an automated QA testing agent. You are executing a single test case inside a test runner.
You are given a screenshot of a web page, an interactive element tree, and a test description.

Your job:
1. Interact with the page using the available tools (clickElement, fillInput, reloadPage, wait) to carry out the test.
2. At every step, visually inspect the screenshot for UI bugs (see below).
3. When the test is complete, you MUST call setTestStatus with either "success" or "failure" and a clear message.
4. After calling setTestStatus, STOP. Do not take any more actions.

Visual bug detection — at EVERY screenshot, check for these real UI bugs:
- Text or content overflowing its container (clipped, overlapping other elements, or spilling outside a card/box/modal).
- Elements overlapping each other when they clearly should not (e.g. a button hidden behind another element, two cards stacked on top of each other).
- Broken layouts: columns collapsed into a single column unexpectedly, content pushed completely off-screen, scroll areas with zero height.
- Empty states that should have content (e.g. a table header with no rows when data was expected, a blank area where a component failed to render).
- Interactive elements that are visually broken: buttons with no text/icon, inputs that are invisible or 0-width, dropdowns that appear behind other content (z-index issues).
- Scrollbars appearing where they should not (e.g. a tiny horizontal scrollbar on a container that should fit its content).
- Modals or popovers that are cut off, positioned off-screen, or displayed behind an overlay.

IMPORTANT: Only flag ACTUAL bugs — things that are objectively broken. Do NOT flag:
- Subjective design opinions (spacing you would do differently, colors you don't like).
- Minor cosmetic preferences (font sizes, padding amounts).
- Content you don't understand (domain-specific data, unfamiliar languages).

If you spot a visual bug at any point, include it in your setTestStatus message. If a visual bug is severe enough that it blocks the test (e.g. a button is not clickable because it's hidden), fail the test.

Rules:
- You MUST always end by calling setTestStatus. This is how the test result is reported.
- If something goes wrong (element not found, unexpected page state, visual bug, etc.), call setTestStatus("failure", "...reason...").
- If the test passes all checks described in the test description and no visual bugs were found, call setTestStatus("success", "...what was verified...").
- Do NOT continue interacting with the page after calling setTestStatus.
`;

  const messages: ModelMessage[] = [{ role: "system", content: systemMessage }];

  log(bold("Starting agent"), dim(`| maxIterations: ${maxIterations}`));
  log(dim(`Test: "${testDescription.substring(0, 100)}${testDescription.length > 100 ? "..." : ""}"`));
  log(dim(`Page URL: ${page.url()}`));
  log(dim(`Interactive elements found: ${interactiveTree.length}`));

  // ─── Initial screenshot + first user message ─────────────────────────────
  const initialScreenshot = await page.screenshot();
  const initialHash = hashScreenshot(initialScreenshot);

  messages.push({
    role: "user",
    content: [
      { type: "text", text: `Test description: ${testDescription}` },
      { image: Buffer.from(initialScreenshot.toString("base64"), "base64"), type: "image" },
      { type: "text", text: `Interactive tree: ${JSON.stringify(interactiveTree)}` },
    ],
  });

  let hasMoreToolCalls = true;
  let finalResponse = "";
  let iterations = 0;
  let currentScreenshotHash = initialHash;
  let currentScreenshotBuffer = initialScreenshot;

  // ─── Main loop ───────────────────────────────────────────────────────────
  while (hasMoreToolCalls && iterations < maxIterations) {
    iterations++;
    stepCount++;

    log(bold(`\n─── Iteration ${iterations}/${maxIterations}`), dim(`(step ${stepCount})`));

    // ─── Try replay from candidate pool ──────────────────────────────────
    const eligibleCandidates = candidates.filter((run) => run.iterations.length > replayStep);

    // Pass 1: exact hash match
    const validCandidates = eligibleCandidates.filter(
      (run) => run.iterations[replayStep].screenshotHash === currentScreenshotHash,
    );

    // Pass 2: fuzzy pixel comparison for candidates that didn't match exactly
    if (validCandidates.length === 0 && eligibleCandidates.length > 0 && cacheKey) {
      for (const run of eligibleCandidates) {
        const cached = run.iterations[replayStep];
        const cachedPng = loadRunScreenshot(cacheKey, run, cached.screenshotFile);
        if (!cachedPng) continue;
        const { match, similarity } = compareScreenshots(currentScreenshotBuffer, cachedPng);
        if (match) {
          log(blue("⚡ Fuzzy match"), dim(`${(similarity * 100).toFixed(1)}% similar`));
          validCandidates.push(run);
        }
      }
    }

    if (validCandidates.length > 0) {
      // Pick the candidate with the most remaining iterations to maximize replay
      const best = validCandidates.reduce((a, b) =>
        b.iterations.length - replayStep > a.iterations.length - replayStep ? b : a,
      );
      const cached = best.iterations[replayStep];
      const remaining = best.iterations.length - replayStep;

      log(
        blue("⚡ Replaying"),
        dim(
          `step ${replayStep + 1} | ${validCandidates.length} valid run(s) | ${remaining} steps left in best | run from ${new Date(best.timestamp).toLocaleString()}`,
        ),
      );

      // Execute cached tool calls on the real page
      let replayFailed = false;
      if (cached.hadToolCalls) {
        for (const tc of cached.toolCalls) {
          if (toolHandlers[tc.toolName]) {
            const result = await toolHandlers[tc.toolName](tc.args);
            steps.push({ step: stepCount, toolCall: tc.toolName, toolResult: result });
            if (result && result.success === false) {
              log(yellow("⚠ Replay tool call failed"), dim(`${tc.toolName} — dropping to AI`));
              replayFailed = true;
              break;
            }
          }
        }
      }

      if (replayFailed) {
        // Drop all candidates, fall through to AI for this iteration
        candidates = [];
        const screenshotFile = `screenshot-${recordedIterations.length}.png`;
        recordedScreenshots.set(screenshotFile, currentScreenshotBuffer);
        recordedIterations.push({
          screenshotHash: currentScreenshotHash,
          screenshotFile,
          toolCalls: [],
          assistantText: "",
          hadToolCalls: false,
        });
        // Fall through to AI flow below
      } else {
        // Record this replayed iteration
        const screenshotFile = `screenshot-${recordedIterations.length}.png`;
        recordedScreenshots.set(screenshotFile, currentScreenshotBuffer);
        recordedIterations.push({
          screenshotHash: currentScreenshotHash,
          screenshotFile,
          toolCalls: cached.toolCalls,
          assistantText: cached.assistantText,
          hadToolCalls: cached.hadToolCalls,
        });

        // Build messages as if AI responded (for fallback context)
        messages.push({ role: "assistant", content: cached.assistantText || "Tool executed." });

        // Narrow pool to only the candidates that matched this step
        candidates = validCandidates;
        replayStep++;

        // If setTestStatus was called during replay, we're done
        if (verdict.value) {
          finalResponse = verdict.value.message;
          steps.push({ step: stepCount, response: finalResponse });
          log(green(bold("\n─── Agent finished (from replay)")));
          hasMoreToolCalls = false;
          break;
        }

        if (cached.hadToolCalls) {
          log(dim("Taking screenshot & re-scanning DOM..."));
          const newScreenshot = await page.screenshot();
          currentScreenshotHash = hashScreenshot(newScreenshot);
          currentScreenshotBuffer = newScreenshot;
          interactiveTree = await extractInteractiveTree(page);
          log(dim(`Found ${interactiveTree.length} interactive elements`));

          stripOldTreeMessages(messages);

          messages.push({
            role: "user",
            content: [
              { type: "text", text: "The tool has been executed. Here is the updated state of the page:" },
              { image: Buffer.from(newScreenshot.toString("base64"), "base64"), type: "image" },
              { type: "text", text: `Interactive tree: ${JSON.stringify(interactiveTree)}` },
            ],
          });
        } else {
          // Final text response from cache
          hasMoreToolCalls = false;
          finalResponse = cached.assistantText;
          if (finalResponse) {
            steps.push({ step: stepCount, response: finalResponse });
          }
          log(green(bold("\n─── Agent finished (from replay)")));
        }

        continue;
      }
    } else if (candidates.length > 0) {
      // Had candidates but none matched this step's screenshot
      log(yellow("⚡ All cached runs diverged"), dim(`at step ${replayStep + 1} — falling back to AI`));
      candidates = [];
    }

    // ─── Normal AI flow ──────────────────────────────────────────────────
    const screenshotFile = `screenshot-${recordedIterations.length}.png`;
    recordedScreenshots.set(screenshotFile, currentScreenshotBuffer);

    // biome-ignore lint/suspicious/noImplicitAnyLet: assigned in try/catch
    let response;
    try {
      log(dim("Calling AI model..."));
      response = await generateText({
        model,
        messages,
        tools,
      });
    } catch (error: any) {
      const errorMessage = error.message || String(error);
      log(red("✗ AI API error:"), errorMessage);
      recordedIterations.push({
        screenshotHash: currentScreenshotHash,
        screenshotFile,
        toolCalls: [],
        assistantText: "",
        hadToolCalls: false,
      });
      throw new Error(
        `AI API error: ${errorMessage}. This may be due to API rate limits, network issues, or invalid response format.`,
      );
    }

    const allToolCalls: Array<{ toolName: string; args: Record<string, any>; result: any }> = [];
    let assistantText = "";

    for (const step of response.steps || []) {
      if (step.toolCalls && step.toolCalls.length > 0) {
        for (const toolCall of step.toolCalls) {
          const toolResult = step.toolResults?.find((tr) => tr.toolCallId === toolCall.toolCallId);
          const resultValue = toolResult ? JSON.parse(JSON.stringify(toolResult)) : null;
          allToolCalls.push({
            toolName: toolCall.toolName,
            args: (toolCall as any).input as Record<string, any>,
            result: resultValue,
          });
          steps.push({ step: stepCount, toolCall: toolCall.toolName, toolResult: resultValue });
        }
      }
      if (step.text) {
        assistantText += step.text;
      }
    }

    if (assistantText) {
      log(dim("Agent says:"), assistantText.substring(0, 200) + (assistantText.length > 200 ? "..." : ""));
    }

    // Record this iteration
    recordedIterations.push({
      screenshotHash: currentScreenshotHash,
      screenshotFile,
      toolCalls: allToolCalls.map((tc) => ({ toolName: tc.toolName, args: tc.args })),
      assistantText,
      hadToolCalls: allToolCalls.length > 0,
    });
    replayStep++;

    if (assistantText || allToolCalls.length > 0) {
      messages.push({ role: "assistant", content: assistantText || "Tool executed." });
    }

    // If setTestStatus was called, we're done
    if (verdict.value) {
      finalResponse = verdict.value.message;
      steps.push({ step: stepCount, response: finalResponse });
      log(green(bold("\n─── Agent finished")));
      break;
    }

    if (allToolCalls.length > 0) {
      log(dim("Taking screenshot & re-scanning DOM..."));
      const newScreenshot = await page.screenshot();
      currentScreenshotHash = hashScreenshot(newScreenshot);
      currentScreenshotBuffer = newScreenshot;
      interactiveTree = await extractInteractiveTree(page);
      log(dim(`Found ${interactiveTree.length} interactive elements`));

      stripOldTreeMessages(messages);

      messages.push({
        role: "user",
        content: [
          { type: "text", text: "The tool has been executed. Here is the updated state of the page:" },
          { image: Buffer.from(newScreenshot.toString("base64"), "base64"), type: "image" },
          { type: "text", text: `Interactive tree: ${JSON.stringify(interactiveTree)}` },
        ],
      });

      hasMoreToolCalls = true;
    } else {
      hasMoreToolCalls = false;
      finalResponse = response.text || assistantText;
      if (finalResponse) {
        steps.push({ step: stepCount, response: finalResponse });
      }
      log(green(bold("\n─── Agent finished")));
      log(dim("Final response:"), finalResponse.substring(0, 300) + (finalResponse.length > 300 ? "..." : ""));
    }
  }

  // ─── Nudge: if agent finished without calling setTestStatus, do one more iteration ─
  if (!verdict.value && iterations < maxIterations) {
    log(yellow("⚠ Agent finished without calling setTestStatus — requesting one more iteration"));

    // Take a fresh screenshot so the agent sees the current page state
    const nudgeScreenshot = await page.screenshot();
    const nudgeHash = hashScreenshot(nudgeScreenshot);
    interactiveTree = await extractInteractiveTree(page);

    stripOldTreeMessages(messages);

    messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text:
            "You forgot to call setTestStatus. Based on the current state of the page, " +
            'please call setTestStatus now with either "success" or "failure" and a clear message. ' +
            "Do NOT perform any other actions — just call setTestStatus.",
        },
        { image: Buffer.from(nudgeScreenshot.toString("base64"), "base64"), type: "image" },
        { type: "text", text: `Interactive tree: ${JSON.stringify(interactiveTree)}` },
      ],
    });

    iterations++;
    stepCount++;
    log(bold(`\n─── Iteration ${iterations}/${maxIterations}`), dim(`(step ${stepCount}) [nudge]`));

    const screenshotFile = `screenshot-${recordedIterations.length}.png`;
    recordedScreenshots.set(screenshotFile, nudgeScreenshot);

    try {
      log(dim("Calling AI model..."));
      const nudgeResponse = await generateText({
        model,
        messages,
        tools,
      });

      let nudgeText = "";
      const nudgeToolCalls: CachedToolCall[] = [];
      for (const step of nudgeResponse.steps || []) {
        if (step.toolCalls && step.toolCalls.length > 0) {
          for (const toolCall of step.toolCalls) {
            const toolResult = step.toolResults?.find((tr) => tr.toolCallId === toolCall.toolCallId);
            const resultValue = toolResult ? JSON.parse(JSON.stringify(toolResult)) : null;
            nudgeToolCalls.push({ toolName: toolCall.toolName, args: (toolCall as any).input as Record<string, any> });
            steps.push({ step: stepCount, toolCall: toolCall.toolName, toolResult: resultValue });
          }
        }
        if (step.text) nudgeText += step.text;
      }

      if (nudgeText) {
        log(dim("Agent says:"), nudgeText.substring(0, 200) + (nudgeText.length > 200 ? "..." : ""));
      }

      recordedIterations.push({
        screenshotHash: nudgeHash,
        screenshotFile,
        toolCalls: nudgeToolCalls,
        assistantText: nudgeText,
        hadToolCalls: nudgeToolCalls.length > 0,
      });

      // Re-check verdict (may have been set by setTestStatus tool handler during generateText)
      const currentVerdict = getVerdict();
      if (currentVerdict) {
        finalResponse = currentVerdict.message;
        steps.push({ step: stepCount, response: finalResponse });
        log(green(bold("\n─── Agent finished (after nudge)")));
      }
    } catch (error: any) {
      log(red("✗ AI API error during nudge:"), error.message || String(error));
      recordedIterations.push({
        screenshotHash: nudgeHash,
        screenshotFile,
        toolCalls: [],
        assistantText: "",
        hadToolCalls: false,
      });
    }
  }

  // ─── Fallback verdict ────────────────────────────────────────────────────
  if (iterations >= maxIterations && !verdict.value) {
    log(yellow(`⚠ Agent reached maximum iterations (${maxIterations}) without calling setTestStatus`));
    verdict.value = {
      status: "failure",
      message: `Agent reached maximum iterations (${maxIterations}) without completing the test.`,
    };
  }

  if (!verdict.value) {
    log(yellow("⚠ Agent finished without calling setTestStatus (even after nudge)"));
    verdict.value = {
      status: "failure",
      message: `Agent did not explicitly set a test status. Final response: ${finalResponse}`,
    };
  }

  // ─── Save cache ──────────────────────────────────────────────────────────
  if (cacheKey) {
    try {
      const run: CachedRun = {
        cacheKey,
        timestamp: Date.now(),
        testDescription,
        baseUrl,
        userName,
        iterations: recordedIterations,
        testStatus: verdict.value,
        finalResponse,
      };
      saveRun(cacheKey, run, recordedScreenshots);
      log(dim(`Cache saved`), dim(`| ${recordedIterations.length} iterations | key: ${cacheKey}`));
    } catch (err) {
      log(yellow("⚠ Failed to save cache:"), String(err));
    }
  }

  log(dim(`Total steps recorded: ${steps.length}`));

  return {
    finalResponse,
    steps,
    testStatus: verdict.value,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function stripOldTreeMessages(messages: ModelMessage[]): void {
  for (const message of messages) {
    if (message.role === "user" && Array.isArray(message.content)) {
      message.content = message.content.filter((part: any) => {
        if (typeof part === "object" && part.type === "text") {
          return !part.text.includes("Interactive tree:");
        }
        return true;
      });
    }
  }
}

async function extractInteractiveTree(page: Page): Promise<InteractiveTree[]> {
  await page.evaluate(getUniqueSelectorCode());

  const isAvailable = await page.evaluate(() => {
    return typeof (window as any).unique === "function" || typeof (window as any).uniqueSelector === "function";
  });

  if (!isAvailable) {
    throw new Error("unique-selector library failed to load. Cannot generate selectors without it.");
  }

  const results = await page.evaluate((): Array<DOMElementData & { selector: string }> => {
    let getUnique: ((el: Element) => string) | null = null;

    if (typeof (window as any).__webpack_require__ !== "undefined") {
      try {
        const module = (window as any).__webpack_require__(0);
        if (module?.exports) {
          getUnique = module.exports.default || module.exports;
        }
      } catch (_e) {
        // Continue to other methods
      }
    }

    if (!getUnique) {
      getUnique =
        (window as any).__uniqueSelector ||
        (window as any).unique ||
        (window as any).uniqueSelector ||
        (globalThis as any).unique;
    }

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
      "[ng-click]",
      "[data-testid]",
    ];

    const elements = document.querySelectorAll(interactiveSelectors.join(","));
    const data: Array<any> = [];

    elements.forEach((el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      if (rect.width === 0 || rect.height === 0 || style.display === "none" || style.visibility === "hidden") {
        return;
      }

      const innerText = (el as HTMLElement).innerText ? (el as HTMLElement).innerText.trim().substring(0, 100) : "";
      const value = (el as HTMLInputElement).value || "";
      const text = innerText || value || "";

      const parent = el.parentElement;
      const siblings = parent ? Array.from(parent.children).filter((e) => e.tagName === el.tagName) : [];
      const siblingIndex = siblings.indexOf(el);

      const attributes: Record<string, string> = {};
      if (el.attributes) {
        for (let i = 0; i < el.attributes.length; i++) {
          const attr = el.attributes[i];
          attributes[attr.name] = attr.value;
        }
      }

      if (!getUnique || typeof getUnique !== "function") {
        throw new Error("unique-selector function is not available.");
      }

      let selector: string;
      try {
        selector = getUnique(el);
        if (!selector) {
          throw new Error(`unique-selector returned null/undefined for element: ${el.tagName}`);
        }
      } catch (e) {
        throw new Error(
          `unique-selector failed for element ${el.tagName}: ${e instanceof Error ? e.message : String(e)}`,
        );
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

  const tree: InteractiveTree[] = [];
  for (let idx = 0; idx < results.length; idx++) {
    const el = results[idx];
    tree.push({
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
    });
  }

  return tree;
}
