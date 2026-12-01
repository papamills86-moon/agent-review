// The one place the CLI builds a model client. The skill's bundled script is
// built without this file, so it has no network code and never reads a key.

import { AnthropicClient } from "../providers/anthropic.ts";
import { MockClient } from "../providers/mock.ts";
import type { ModelClient } from "../providers/types.ts";
import type { LoadedConfig } from "../storage/config.ts";
import { resolveAnthropicCredential, type ResolvedCredential } from "../storage/credentials.ts";

export interface ClientInfo {
  client: ModelClient;
  credential: ResolvedCredential | null;
  describe: string;
}

/**
 * The client for API mode. AGENT_REVIEW_PROVIDER=mock swaps in canned answers
 * (no network, no key) for trying the flow and for tests.
 */
export function makeClient(loaded: LoadedConfig): ClientInfo {
  if (process.env.AGENT_REVIEW_PROVIDER === "mock") {
    return { client: new MockClient(), credential: null, describe: "the mock provider (canned answers, nothing is sent anywhere)" };
  }
  const credential = resolveAnthropicCredential(loaded.config);
  const where = credential.source === "sdk-default" ? credential.display : `${credential.source.replace(":", " ")} (${credential.display})`;
  return { client: new AnthropicClient(credential.credential), credential, describe: `your Anthropic key from ${where}` };
}
