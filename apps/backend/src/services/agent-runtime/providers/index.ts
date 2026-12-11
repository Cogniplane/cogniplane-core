import { streamAnthropic } from "./anthropic.js";
import { streamGoogle } from "./google.js";
import { streamOpenAiChat } from "./openai-chat.js";
import { streamOpenAiResponses } from "./openai-responses.js";
import type { ModelTransport, ProviderCallRequest, ProviderStreamEvent } from "./types.js";

/**
 * Default zero-framework direct-fetch model transport routing by trusted
 * provider identity (never guessing Responses vs Chat Completions by model name):
 *   - anthropic  -> Anthropic Messages API (/v1/messages)
 *   - openai     -> OpenAI Responses API (/v1/responses)
 *   - openrouter -> OpenAI Chat Completions (/chat/completions)
 *   - zai        -> OpenAI Chat Completions (/chat/completions)
 *   - google     -> Gemini streamGenerateContent?alt=sse
 */
export function createDefaultModelTransport(): ModelTransport {
  return async function* routeProvider(req: ProviderCallRequest): AsyncIterable<ProviderStreamEvent> {
    switch (req.provider) {
      case "anthropic":
        yield* streamAnthropic(req);
        return;
      case "openai":
        yield* streamOpenAiResponses(req);
        return;
      case "openrouter":
      case "zai":
        yield* streamOpenAiChat(req);
        return;
      case "google":
        yield* streamGoogle(req);
        return;
      default: {
        const neverProvider: never = req.provider;
        throw new Error(`Unsupported model provider: ${String(neverProvider)}`);
      }
    }
  };
}
