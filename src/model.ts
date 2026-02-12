import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";

const DEFAULT_MODEL = "anthropic/claude-3.7-sonnet";

/**
 * Create an AI model instance from an OpenRouter model name.
 * Reads OPENROUTER_API_KEY from environment.
 */
export function createModel(modelName?: string): LanguageModel {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error(
      "cognita: OPENROUTER_API_KEY environment variable is required. " +
        "Set it in your .env file or export it in your shell.",
    );
  }

  const openrouter = createOpenRouter({ apiKey });
  return openrouter(modelName ?? DEFAULT_MODEL);
}
