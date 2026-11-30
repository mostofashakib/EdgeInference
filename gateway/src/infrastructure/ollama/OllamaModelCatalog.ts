/**
 * OllamaModelCatalog: Infrastructure station for discovering installed models from Ollama.
 * Isolates upstream HTTP discovery and fallback behavior away from the HTTP routing shell.
 */
export interface OpenAiModelList {
  object: "list";
  data: Array<{ id: string; object: string }>;
}

export class OllamaModelCatalog {
  constructor(
    private readonly baseUrl: string,
    private readonly fallbackModels: string[]
  ) {}

  /**
   * Fetches installed model names via `/api/tags`, falling back to configured models when offline.
   */
  async listModelNames(timeoutMs: number = 2000): Promise<string[]> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) {
        const data = (await res.json()) as { models?: Array<{ name: string }> };
        if (Array.isArray(data?.models) && data.models.length > 0) {
          return data.models.map((m) => m.name);
        }
      }
    } catch {
      // Graceful fallback to configured models when Ollama is offline or in mock test harness
    }
    return this.fallbackModels;
  }

  /**
   * Fetches OpenAI-compatible model catalog via `/v1/models`, falling back to configured models.
   */
  async listOpenAiModels(timeoutMs: number = 3000): Promise<OpenAiModelList | unknown> {
    try {
      const res = await fetch(`${this.baseUrl}/v1/models`, {
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Graceful fallback to configured models when Ollama is offline or in mock test harness
    }

    return {
      object: "list",
      data: this.fallbackModels.map((id) => ({ id, object: "model" }))
    };
  }
}
