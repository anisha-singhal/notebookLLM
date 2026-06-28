/**
 * Corrective RAG retrieval.
 *
 * Upgrades single-shot vector search into a multi-stage pipeline:
 *
 *   1. Query rewrite       - small model fixes typos / makes the query explicit
 *   2. Sub-query expansion - generate N diverse rephrasings for wider coverage
 *   3. HyDE (optional)     - embed a hypothetical answer instead of the question
 *   4. Retrieve + RRF      - search each query, fuse the ranked lists
 *   5. LLM-as-judge        - grade candidates, keep only the relevant ones
 *   6. Corrective loop     - if nothing survives, rewrite with feedback & retry
 *
 * Every stage is individually toggleable via env, and every auxiliary stage
 * fails OPEN: if rewriting or sub-query generation errors, the pipeline simply
 * proceeds with what it has rather than failing the whole request.
 */

import { chatComplete } from "./providers.js";

const bool = (v, dflt) => (v === undefined ? dflt : /^(1|true|yes|on)$/i.test(String(v)));
const int = (v, dflt) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : dflt;
};

const CONFIG = {
  enableRewrite: bool(process.env.ENABLE_QUERY_REWRITE, true),
  enableSubqueries: bool(process.env.ENABLE_SUBQUERIES, true),
  enableHyde: bool(process.env.ENABLE_HYDE, false),
  enableJudge: bool(process.env.ENABLE_LLM_JUDGE, true),
  k: int(process.env.RETRIEVAL_K, 4),
  fetchK: int(process.env.RETRIEVAL_FETCH_K, 6),
  subqueryCount: int(process.env.SUBQUERY_COUNT, 3),
  maxIterations: int(process.env.CORRECTIVE_MAX_ITERATIONS, 1),
  rrfK: int(process.env.RRF_K, 60),
};

function firstJson(text) {
  // Extract the first JSON array/object from a model response that may be
  // wrapped in prose or ```json fences.
  if (!text) return null;
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const match = cleaned.match(/[[{][\s\S]*[\]}]/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

/* ---------------- Stage 1: query rewrite ---------------- */
async function rewriteQuery(question, feedback) {
  const system =
    "You rewrite a user's question into a single clear, self-contained search query. " +
    "Fix typos and resolve vague references. Output ONLY the rewritten query, no quotes, no explanation.";
  const prompt = feedback
    ? `Original question: ${question}\n\nThe previous search found nothing relevant. Reformulate it differently to surface the answer.\nFeedback: ${feedback}`
    : `Question: ${question}`;
  const { text } = await chatComplete({ system, prompt, fast: true, temperature: 0.1 });
  const rewritten = text.trim().split("\n")[0].trim();
  return rewritten || question;
}

/* ---------------- Stage 2: sub-query expansion ---------------- */
async function expandSubqueries(question, count) {
  const system =
    `Generate ${count} alternative search queries that capture different angles of the user's question. ` +
    `Return ONLY a JSON array of strings, e.g. ["...","..."].`;
  const { text } = await chatComplete({ system, prompt: question, fast: true, temperature: 0.4 });
  const arr = firstJson(text);
  if (!Array.isArray(arr)) return [];
  return arr.filter((s) => typeof s === "string" && s.trim()).slice(0, count);
}

/* ---------------- Stage 3: HyDE ---------------- */
async function hydePassage(question) {
  const system =
    "Write a short, plausible passage (2-4 sentences) that would directly answer the question, " +
    "as if it were an excerpt from the source document. Output only the passage.";
  const { text } = await chatComplete({ system, prompt: question, fast: true, temperature: 0.3 });
  return text.trim();
}

/* ---------------- Stage 4: reciprocal rank fusion ---------------- */
function docKey(doc) {
  return (doc.metadata?._id ?? doc.metadata?.id ?? doc.pageContent).toString().slice(0, 256);
}

function reciprocalRankFusion(resultLists, rrfK) {
  const scores = new Map();
  const docs = new Map();
  for (const list of resultLists) {
    list.forEach((doc, rank) => {
      const key = docKey(doc);
      scores.set(key, (scores.get(key) || 0) + 1 / (rrfK + rank + 1));
      if (!docs.has(key)) docs.set(key, doc);
    });
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, score]) => ({ doc: docs.get(key), score }));
}

/* ---------------- Stage 5: LLM-as-judge ---------------- */
async function judgeRelevance(question, candidates) {
  const list = candidates
    .map((c, i) => `[#${i}] ${c.doc.pageContent.slice(0, 500).replace(/\s+/g, " ")}`)
    .join("\n\n");
  const system =
    "You grade whether each passage is relevant to answering the question. " +
    'Return ONLY a JSON array of the indices (numbers) of passages that are relevant, e.g. [0,2,3]. ' +
    "If none are relevant, return [].";
  const prompt = `Question: ${question}\n\nPassages:\n${list}`;
  const { text } = await chatComplete({ system, prompt, fast: true, temperature: 0 });
  const arr = firstJson(text);
  if (!Array.isArray(arr)) return null; // judging failed -> caller falls back
  const keep = new Set(arr.filter((n) => Number.isInteger(n)));
  return candidates.filter((_, i) => keep.has(i));
}

/* ---------------- Orchestrator ---------------- */

/**
 * @param {object} opts
 * @param {import("@langchain/qdrant").QdrantVectorStore} opts.store
 * @param {string} opts.question
 * @param {object} [opts.embeddings] - pre-built embeddings (for HyDE vector search)
 * @returns {Promise<{ docs: any[], trace: object }>}
 */
export async function correctiveRetrieve({ store, question, embeddings }) {
  const trace = {
    config: { ...CONFIG },
    iterations: [],
  };

  let searchQuery = question;
  let docsOut = [];

  for (let iter = 0; iter <= CONFIG.maxIterations; iter++) {
    const step = { iteration: iter, queries: [], rewritten: null, hyde: false, candidates: 0, judged: null };

    // Stage 1: rewrite (with corrective feedback on retries)
    if (CONFIG.enableRewrite) {
      try {
        searchQuery = await rewriteQuery(question, iter > 0 ? "previous attempt returned no relevant passages" : null);
        step.rewritten = searchQuery;
      } catch (e) {
        console.warn(`[retrieval] rewrite failed (fail-open): ${e?.message}`);
      }
    }

    // Build the set of queries to search.
    const queries = [searchQuery];

    // Stage 2: sub-queries
    if (CONFIG.enableSubqueries) {
      try {
        const subs = await expandSubqueries(question, CONFIG.subqueryCount);
        queries.push(...subs);
      } catch (e) {
        console.warn(`[retrieval] subquery expansion failed (fail-open): ${e?.message}`);
      }
    }
    step.queries = queries;

    // Run text-based searches for every query.
    const resultLists = [];
    for (const q of queries) {
      try {
        resultLists.push(await store.similaritySearch(q, CONFIG.fetchK));
      } catch (e) {
        // A search failure here is a real service/db error - propagate it.
        throw e;
      }
    }

    // Stage 3: HyDE - search by a hypothetical answer's embedding.
    if (CONFIG.enableHyde && embeddings) {
      try {
        const passage = await hydePassage(question);
        if (passage) {
          const vec = await embeddings.embedQuery(passage);
          resultLists.push(await store.similaritySearchVectorWithScore(vec, CONFIG.fetchK).then((r) => r.map(([d]) => d)));
          step.hyde = true;
        }
      } catch (e) {
        console.warn(`[retrieval] HyDE failed (fail-open): ${e?.message}`);
      }
    }

    // Stage 4: fuse.
    const fused = reciprocalRankFusion(resultLists, CONFIG.rrfK);
    const candidates = fused.slice(0, CONFIG.fetchK);
    step.candidates = candidates.length;

    // Stage 5: judge.
    let kept = candidates;
    if (CONFIG.enableJudge && candidates.length) {
      try {
        const judged = await judgeRelevance(question, candidates);
        if (judged !== null) {
          kept = judged;
          step.judged = judged.length;
        }
      } catch (e) {
        console.warn(`[retrieval] judge failed (fail-open): ${e?.message}`);
      }
    }

    trace.iterations.push(step);

    docsOut = kept.map((c) => c.doc).slice(0, CONFIG.k);

    // Stage 6: corrective loop - retry only if judging wiped everything out.
    if (docsOut.length > 0 || iter >= CONFIG.maxIterations) {
      // If the judge rejected all candidates on the final pass, fall back to the
      // top fused candidates so the model still gets *some* context to reason over.
      if (docsOut.length === 0) {
        docsOut = candidates.slice(0, CONFIG.k).map((c) => c.doc);
        trace.fallbackToFused = true;
      }
      break;
    }
  }

  trace.returned = docsOut.length;
  return { docs: docsOut, trace };
}
