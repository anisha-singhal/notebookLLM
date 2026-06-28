/**
 * Provider abstraction with automatic fallback.
 *
 * Two distinct concerns:
 *
 *  1. Embeddings - MUST stay consistent between indexing and querying. A vector
 *     written with Gemini embeddings cannot be searched with OpenAI embeddings;
 *     the spaces are incompatible. So embeddings are pinned deterministically to
 *     a single provider (chosen by available keys) with no per-call fallback.
 *
 *  2. Chat / reasoning - safe to fall back per call. We try Gemini first, then
 *     Groq, then OpenAI, using the same prompt. If everything fails we surface
 *     the PRIMARY provider's error, which is the most actionable for the
 *     operator (e.g. "your Google key is invalid").
 */

import "dotenv/config";
import { GoogleGenerativeAIEmbeddings, ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { OpenAIEmbeddings, ChatOpenAI } from "@langchain/openai";
import { ChatGroq } from "@langchain/groq";

const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY;

// --- Model names (overridable via env) ---
const GOOGLE_EMBEDDING_MODEL = process.env.GOOGLE_EMBEDDING_MODEL || process.env.EMBEDDING_MODEL || "gemini-embedding-001";
const GOOGLE_LLM_MODEL = process.env.GOOGLE_LLM_MODEL || process.env.CHAT_MODEL || "gemini-2.5-flash";
const GOOGLE_SLM_MODEL = process.env.GOOGLE_SLM_MODEL || "gemini-2.5-flash-lite";

const OPENAI_EMBEDDING_MODEL = process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small";
const OPENAI_LLM_MODEL = process.env.OPENAI_LLM_MODEL || "gpt-4.1-mini";
const OPENAI_SLM_MODEL = process.env.OPENAI_SLM_MODEL || "gpt-4.1-nano";

const GROQ_LLM_MODEL = process.env.GROQ_LLM_MODEL || "llama-3.3-70b-versatile";
const GROQ_SLM_MODEL = process.env.GROQ_SLM_MODEL || "llama-3.1-8b-instant";

if (!GOOGLE_API_KEY && !OPENAI_API_KEY) {
  console.warn(
    "[providers] No embedding provider key set. Set GOOGLE_API_KEY (preferred) or OPENAI_API_KEY.",
  );
}

/* ------------------------------------------------------------------ */
/* Embeddings (pinned)                                                 */
/* ------------------------------------------------------------------ */

/**
 * Which embedding provider is active. Indexing and querying both call this, so
 * as long as the key set is unchanged a collection stays searchable.
 */
export function embeddingProvider() {
  if (GOOGLE_API_KEY) return "google";
  if (OPENAI_API_KEY) return "openai";
  return "google"; // will throw later with a clear auth error
}

export function getEmbeddings() {
  if (embeddingProvider() === "openai") {
    return new OpenAIEmbeddings({ model: OPENAI_EMBEDDING_MODEL, apiKey: OPENAI_API_KEY });
  }
  return new GoogleGenerativeAIEmbeddings({ model: GOOGLE_EMBEDDING_MODEL, apiKey: GOOGLE_API_KEY });
}

/* ------------------------------------------------------------------ */
/* Chat / reasoning (fallback chain)                                   */
/* ------------------------------------------------------------------ */

function buildChain(fast, temperature) {
  const chain = [];
  if (GOOGLE_API_KEY) {
    chain.push({
      name: "google",
      model: fast ? GOOGLE_SLM_MODEL : GOOGLE_LLM_MODEL,
      make: (m) => new ChatGoogleGenerativeAI({ model: m, apiKey: GOOGLE_API_KEY, temperature }),
    });
  }
  if (GROQ_API_KEY) {
    chain.push({
      name: "groq",
      model: fast ? GROQ_SLM_MODEL : GROQ_LLM_MODEL,
      make: (m) => new ChatGroq({ model: m, apiKey: GROQ_API_KEY, temperature }),
    });
  }
  if (OPENAI_API_KEY) {
    chain.push({
      name: "openai",
      model: fast ? OPENAI_SLM_MODEL : OPENAI_LLM_MODEL,
      make: (m) => new ChatOpenAI({ model: m, apiKey: OPENAI_API_KEY, temperature }),
    });
  }
  return chain;
}

/**
 * Run a chat completion, trying providers in priority order.
 *
 * @param {object} opts
 * @param {string} [opts.system]       system instruction
 * @param {string} opts.prompt         user prompt
 * @param {boolean} [opts.fast]        use the small/cheap model variant
 * @param {number} [opts.temperature]  sampling temperature (default 0.2)
 * @returns {Promise<{ text: string, provider: string, model: string }>}
 */
export async function chatComplete({ system, prompt, fast = false, temperature = 0.2 }) {
  const chain = buildChain(fast, temperature);
  if (chain.length === 0) {
    const err = new Error("No chat provider configured. Set GOOGLE_API_KEY, GROQ_API_KEY, or OPENAI_API_KEY.");
    err.status = 503;
    throw err;
  }

  const messages = [];
  if (system) messages.push(["system", system]);
  messages.push(["human", prompt]);

  let primaryErr = null;
  for (const provider of chain) {
    try {
      const llm = provider.make(provider.model);
      const res = await llm.invoke(messages);
      const text = typeof res?.content === "string" ? res.content : String(res?.content ?? "");
      return { text, provider: provider.name, model: provider.model };
    } catch (err) {
      if (!primaryErr) primaryErr = err;
      console.warn(`[providers] chat provider "${provider.name}" failed: ${err?.message}. Trying next...`);
    }
  }
  // Surface the primary provider's error - most actionable for the operator.
  throw primaryErr;
}
