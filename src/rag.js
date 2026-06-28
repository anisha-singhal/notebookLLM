import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { PDFLoader } from "@langchain/community/document_loaders/fs/pdf";
import { TextLoader } from "langchain/document_loaders/fs/text";
import { CSVLoader } from "@langchain/community/document_loaders/fs/csv";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { QdrantVectorStore } from "@langchain/qdrant";
import { getEmbeddings, chatComplete, embeddingProvider } from "./lib/providers.js";
import { correctiveRetrieve } from "./lib/retrieval.js";

const QDRANT_URL = process.env.QDRANT_URL || "http://localhost:6333";
const QDRANT_API_KEY = process.env.QDRANT_API_KEY || undefined;

function qdrantConfig(collectionName) {
  return {
    url: QDRANT_URL,
    apiKey: QDRANT_API_KEY,
    collectionName,
  };
}

async function loadDocument(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") return new PDFLoader(filePath).load();
  if (ext === ".csv") return new CSVLoader(filePath).load();
  if (ext === ".txt" || ext === ".md") return new TextLoader(filePath).load();
  throw new Error(`Unsupported file type: ${ext}. Upload a .pdf, .csv, .txt, or .md file.`);
}

/**
 * Chunking strategy: RecursiveCharacterTextSplitter
 *   - chunkSize 1000 chars, chunkOverlap 200 chars
 *   - splits on paragraph -> line -> sentence -> word boundaries in that order,
 *     so semantic units stay intact when possible.
 *   - overlap preserves cross-chunk context so an answer that straddles a
 *     boundary still has both sides retrievable.
 */
export async function ingestFile({ filePath, originalName, collectionName }) {
  // Parsing is wrapped separately so a corrupt/unreadable file is reported as a
  // file problem, not an embedding or database failure.
  let rawDocs;
  try {
    rawDocs = await loadDocument(filePath);
  } catch (err) {
    await fs.unlink(filePath).catch(() => {});
    const e = new Error(`Could not read "${originalName}". It may be corrupt or password-protected.`);
    e.cause = err;
    e.status = 422;
    throw e;
  }

  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: 1000,
    chunkOverlap: 200,
  });
  const chunks = await splitter.splitDocuments(rawDocs);

  // Guard against empty or image-only documents (e.g. a scanned PDF with no
  // extractable text). Without this they'd index zero vectors and every later
  // question would silently return "not found".
  const hasText = chunks.some((c) => c.pageContent && c.pageContent.trim().length > 0);
  if (!chunks.length || !hasText) {
    await fs.unlink(filePath).catch(() => {});
    const e = new Error(
      `No readable text found in "${originalName}". If it's a scanned or image-only document, it needs OCR first.`,
    );
    e.status = 422;
    throw e;
  }

  for (const c of chunks) {
    c.metadata = { ...c.metadata, source: originalName };
  }

  await QdrantVectorStore.fromDocuments(chunks, getEmbeddings(), qdrantConfig(collectionName));

  await fs.unlink(filePath).catch(() => {});

  return { chunks: chunks.length, pages: rawDocs.length };
}

export async function answerQuestion({ collectionName, question }) {
  const embeddings = getEmbeddings();
  const store = await QdrantVectorStore.fromExistingCollection(
    embeddings,
    qdrantConfig(collectionName),
  );

  // Advanced corrective retrieval: rewrite -> expand -> fuse -> judge -> retry.
  const { docs, trace } = await correctiveRetrieve({ store, question, embeddings });

  const contextBlocks = docs.map((d, i) => {
    const page = d.metadata?.loc?.pageNumber ?? d.metadata?.page ?? "n/a";
    const source = d.metadata?.source ?? "document";
    return `[#${i + 1} | source: ${source} | page: ${page}]\n${d.pageContent}`;
  });

  const systemPrompt = `You are a NotebookLM-style assistant. Answer the user's question STRICTLY using the context below.

Rules:
- Use ONLY the provided context. Do not use outside knowledge.
- If the answer is not in the context, reply exactly: "I couldn't find that in the document."
- Cite the chunks you used inline using [#1], [#2], etc.
- Be concise and accurate. Quote short phrases when helpful.

Context:
${contextBlocks.join("\n\n---\n\n")}`;

  const { text: answer, provider, model } = await chatComplete({
    system: systemPrompt,
    prompt: question,
    temperature: 0.2,
  });

  return {
    answer,
    provider: { name: provider, model, embeddings: embeddingProvider() },
    trace,
    sources: docs.map((d, i) => ({
      id: i + 1,
      page: d.metadata?.loc?.pageNumber ?? d.metadata?.page ?? null,
      source: d.metadata?.source ?? null,
      preview: d.pageContent.slice(0, 240),
    })),
  };
}
