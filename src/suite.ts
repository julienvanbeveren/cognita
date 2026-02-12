import type { LanguageModel } from "ai";
import type { Browser, BrowserContext, Page } from "playwright";
import { chromium } from "playwright";
import { runAgent } from "./agent";
import { createModel } from "./model";
import type { AgentResult, CognitaConfig, TestUser } from "./types";

interface SuiteState {
  browser: Browser | null;
  context: BrowserContext | null;
  page: Page | null;
}

export interface CognitaSuite {
  /**
   * Register Jest lifecycle hooks (beforeAll/afterAll/beforeEach/afterEach).
   * Call this inside a describe() block.
   */
  setup(): void;

  /**
   * Returns an async test function for use with Jest's `it()`.
   * The AI agent will execute the given description against the browser.
   *
   * @param description - Natural language description of what to test
   * @param options - Optional overrides for this specific test
   */
  test(
    description: string,
    options?: {
      /** Use a specific test user by name (must be defined in config.testUsers) */
      user?: string;
      timeout?: number;
      maxIterations?: number;
    },
  ): () => Promise<AgentResult>;
}

export function createSuite(config: CognitaConfig): CognitaSuite {
  const { baseUrl, browser: browserConfig = {}, timeout = 120_000, maxIterations = 50 } = config;

  const scope = browserConfig.scope ?? "describe";
  const headless = browserConfig.headless ?? true;

  // Resolve the AI model once
  let resolvedModel: LanguageModel;
  if (config.modelInstance) {
    resolvedModel = config.modelInstance;
  } else {
    resolvedModel = createModel(config.model);
  }

  const state: SuiteState = {
    browser: null,
    context: null,
    page: null,
  };

  // Track whether login has been performed for this context
  let loggedIn = false;

  function setup(): void {
    if (scope === "describe") {
      // One browser + one context for the entire describe block.
      // The shared context preserves cookies/session across tests.
      beforeAll(async () => {
        state.browser = await chromium.launch({ headless });
        state.context = await state.browser.newContext();
      }, timeout);

      afterAll(async () => {
        if (state.context) {
          await state.context.close();
          state.context = null;
        }
        if (state.browser) {
          await state.browser.close();
          state.browser = null;
        }
        loggedIn = false;
      }, timeout);

      // Fresh page per test — from the SHARED context (cookies persist)
      beforeEach(async () => {
        if (!state.context) {
          throw new Error("cognita: Browser context not initialized. Did you call suite.setup() inside a describe()?");
        }
        state.page = await state.context.newPage();
        await state.page.goto(baseUrl);
        await state.page.waitForLoadState("networkidle");
      }, timeout);

      afterEach(async () => {
        if (state.page) {
          await state.page.close();
          state.page = null;
        }
      }, timeout);
    } else {
      // scope === "it": fresh browser, context, and page per test
      beforeEach(async () => {
        state.browser = await chromium.launch({ headless });
        state.context = await state.browser.newContext();
        state.page = await state.context.newPage();
        await state.page.goto(baseUrl);
        await state.page.waitForLoadState("networkidle");
        loggedIn = false;
      }, timeout);

      afterEach(async () => {
        if (state.page) {
          await state.page.close();
          state.page = null;
        }
        if (state.context) {
          await state.context.close();
          state.context = null;
        }
        if (state.browser) {
          await state.browser.close();
          state.browser = null;
        }
        loggedIn = false;
      }, timeout);
    }
  }

  function resolveTestUser(userName?: string): TestUser | undefined {
    if (!userName) return config.testUsers?.[0]; // default to first user
    const user = config.testUsers?.find((u) => u.name === userName);
    if (!user) {
      throw new Error(
        `cognita: Test user "${userName}" not found. Available users: ${
          config.testUsers?.map((u) => u.name).join(", ") ?? "(none)"
        }`,
      );
    }
    return user;
  }

  function buildDescription(description: string, user?: TestUser): string {
    // In "describe" scope, login is handled once in beforeAll — don't ask the agent to log in again
    if (loggedIn || !user) return description;
    return (
      description +
      `\n\nTest User Credentials:\nUsername/Email: ${user.username}\nPassword: ${user.password}\n\nPlease log in using these credentials before proceeding with the test.`
    );
  }

  function test(
    description: string,
    options?: { user?: string; timeout?: number; maxIterations?: number },
  ): () => Promise<AgentResult> {
    const testTimeout = options?.timeout ?? timeout;
    const testMaxIterations = options?.maxIterations ?? maxIterations;

    const fn = async (): Promise<AgentResult> => {
      if (!state.page) {
        throw new Error("cognita: No page available. Make sure suite.setup() is called inside the describe() block.");
      }

      // Override Jest timeout for this individual test
      if (typeof jest !== "undefined") {
        jest.setTimeout(testTimeout);
      }

      const testUser = resolveTestUser(options?.user);
      const fullDescription = buildDescription(description, testUser);

      const result = await runAgent(state.page, resolvedModel, fullDescription, {
        maxIterations: testMaxIterations,
        debug: config.debug ?? false,
        cache: config.cache ?? true,
        baseUrl,
        userName: testUser?.name ?? null,
      });

      // Use the explicit test status set by the agent
      if (result.testStatus.status === "failure") {
        throw new Error(`cognita: ${result.testStatus.message}`);
      }

      return result;
    };

    return fn;
  }

  return { setup, test };
}
