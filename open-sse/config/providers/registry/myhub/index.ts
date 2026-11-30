import type { RegistryEntry } from "../../shared.ts";

/**
 * MyHUB.IA (myhub.ia.br) — Brazilian multi-model subscription (Grupo Primo).
 *
 * Model ids map to MyHub `selectedModelKey` values by upper-snake conversion
 * (`gpt-6-luna` → `GPT_6_LUNA`); see `toModelKey()` in open-sse/executors/myhub.ts.
 * The list mirrors the model picker at myhub.ia.br/chat (2026-11).
 */
export const myhubProvider: RegistryEntry = {
  id: "myhub",
  alias: "mhub",
  format: "openai",
  executor: "myhub",
  baseUrl: "https://myhub.ia.br/api/chats",
  authType: "apikey",
  authHeader: "bearer",
  models: [
    // Mais usados
    { id: "myhub-nitro", name: "MyHUB Nitro" },
    { id: "gpt-6-luna", name: "GPT-6 Luna (via MyHub)" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5 (via MyHub)" },
    { id: "gemini-3-8-flash", name: "Gemini 3.8 Flash (via MyHub)" },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro (via MyHub)", supportsReasoning: true },
    { id: "qwen-3-7-plus", name: "Alibaba Qwen 3.7 Plus (via MyHub)" },
    { id: "kimi-k2-6", name: "Kimi K2.6 (via MyHub)" },
    // Rápidos
    { id: "gemini-2-5-flash", name: "Gemini 2.5 Flash (via MyHub)" },
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash (via MyHub)" },
    { id: "grok-4-fast", name: "Grok 4 Fast (via MyHub)" },
    { id: "mistral-large", name: "Mistral Large (via MyHub)" },
    { id: "muse-ember", name: "Muse Ember (via MyHub)" },
    { id: "glm-5-3-flash", name: "GLM 5.3 Flash (via MyHub)" },
    // Raciocínio
    { id: "gpt-6-sol", name: "GPT-6 Sol (via MyHub)", supportsReasoning: true },
    { id: "gpt-6-1-sol", name: "GPT-6.1 Sol (via MyHub)", supportsReasoning: true },
    { id: "gpt-6-2-sol", name: "GPT-6.2 Sol (via MyHub)", supportsReasoning: true },
    { id: "gpt-6-1-terra", name: "GPT-6.1 Terra (via MyHub)", supportsReasoning: true },
    { id: "claude-sonnet-5", name: "Claude Sonnet 5 (via MyHub)", supportsReasoning: true },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5 (via MyHub)", supportsReasoning: true },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5 (via MyHub)", supportsReasoning: true },
    { id: "gemini-2-5-pro", name: "Gemini 2.5 Pro (via MyHub)", supportsReasoning: true },
    { id: "gemini-3-1-pro", name: "Gemini 3.1 Pro (via MyHub)", supportsReasoning: true },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen (via MyHub)", supportsReasoning: true },
    { id: "deepseek-r1", name: "DeepSeek R1 (via MyHub)", supportsReasoning: true },
    { id: "grok-4-7", name: "Grok 4.7 (via MyHub)", supportsReasoning: true },
    { id: "qwen-3-8-max", name: "Alibaba Qwen 3.8 Max (via MyHub)", supportsReasoning: true },
    { id: "muse-spark-open", name: "Muse Spark Open (via MyHub)", supportsReasoning: true },
    { id: "glm-5-3", name: "GLM 5.3 (via MyHub)", supportsReasoning: true },
    // Especializados
    { id: "perplexity-sonar", name: "Perplexity Sonar (via MyHub)" },
    { id: "kimi-k2-7-code", name: "Kimi K2.7 Code (via MyHub)" },
    { id: "kimi-k2", name: "Kimi K2 (via MyHub)" },
    { id: "llama-4-scout", name: "Llama 4 Scout (via MyHub)" },
    { id: "gpt-oss-120b", name: "GPT-OSS 120B (via MyHub)" },
  ],
};
