/**
 * NovelAI text completion (xialong-v1). Callers are responsible for running calls
 * sequentially with >= 1500 ms between them (CLAUDE.md hard rule #1).
 */

const ENDPOINT = "https://text.novelai.net/oa/v1/completions";

/**
 * Sampler preset. The endpoint silently ignores unknown fields, so only use names verified
 * in docs/decisions/0001-prompt-engine.md ("Sampler preset"). Notably, repetition_penalty
 * is ignored; frequency/presence penalties are the working anti-repetition controls.
 */
export const SAMPLER = {
  temperature: 0.85,
  min_p: 0.05,
  frequency_penalty: 0.2,
  presence_penalty: 0.2
} as const;

export interface Completion {
  text: string;
  /** True when generation stopped because it hit max_tokens. */
  truncated: boolean;
}

export async function complete(
  token: string,
  prompt: string,
  stop: string[],
  maxTokens: number
): Promise<Completion> {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ model: "xialong-v1", prompt, max_tokens: maxTokens, stop, ...SAMPLER })
  });

  if (!response.ok) {
    throw new Error(`NovelAI API Error (${response.status}): ${await response.text()}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ text?: string; finish_reason?: string }>;
  };
  const choice = data.choices?.[0];
  return { text: choice?.text ?? "", truncated: choice?.finish_reason === "length" };
}
