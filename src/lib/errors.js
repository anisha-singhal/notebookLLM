/**
 * Error classification.
 *
 * Maps raw provider / database exceptions to an HTTP status and a short,
 * user-facing message. The goal is that a rate limit reads as "try again in a
 * moment" rather than surfacing as "no document found" or a raw stack trace.
 *
 * Internal details (stack traces, provider URLs, keys) are never sent to the
 * client - only the curated `message` below.
 */

function haystack(err) {
  const parts = [
    err?.message,
    err?.code,
    err?.status,
    err?.statusCode,
    err?.response?.status,
    err?.error?.message,
    err?.error?.type,
  ].filter((v) => v !== undefined && v !== null);
  return parts.join(" ").toLowerCase();
}

/**
 * @param {unknown} err
 * @returns {{ status: number, message: string, kind: string }}
 */
export function classifyError(err) {
  const text = haystack(err);

  // Rate limit / quota exhausted -> ask the user to slow down.
  if (/\b429\b|rate.?limit|too many requests|quota|resource_exhausted/.test(text)) {
    return {
      status: 429,
      kind: "rate_limit",
      message: "The AI service is currently rate-limited. Please wait a few seconds and try again.",
    };
  }

  // Auth / missing credentials -> a server misconfiguration, not the user's fault.
  if (/\b401\b|\b403\b|api.?key|unauthor|permission.?denied|invalid.?key|authentication/.test(text)) {
    return {
      status: 503,
      kind: "auth",
      message: "The server's AI credentials are missing or invalid. Please contact the administrator.",
    };
  }

  // Timeouts / transient network problems -> reachable later.
  if (/timeout|timed out|etimedout|econnreset|econnrefused|enotfound|network|socket hang up|fetch failed/.test(text)) {
    return {
      status: 504,
      kind: "timeout",
      message: "The AI service is temporarily unreachable. Please try again in a moment.",
    };
  }

  // Upstream overload / 5xx from the provider.
  if (/\b500\b|\b502\b|\b503\b|overloaded|unavailable|service is currently/.test(text)) {
    return {
      status: 503,
      kind: "overloaded",
      message: "The AI service is overloaded right now. Please try again shortly.",
    };
  }

  return {
    status: 500,
    kind: "unknown",
    message: "Something went wrong. Please try again.",
  };
}

/**
 * True when the error indicates a vector collection does not exist yet, i.e.
 * the user has not uploaded a document (vs. a real service failure).
 */
export function isMissingCollectionError(err) {
  const text = haystack(err);
  return /\b404\b|not.?found|doesn'?t exist|does not exist|no such collection|collection.*not.*found/.test(text);
}
