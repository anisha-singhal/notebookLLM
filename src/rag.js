import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { PDFLoader } from "@langchain/community/document_loaders/fs/pdf";
import { TextLoader } from "langchain/document_loaders/fs/text";
import { CSVLoader } from "@langchain/community/document_loaders/fs/csv";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { QdrantVectorStore } from "@langchain/qdrant";
import { GoogleGenerativeAI } from "@google/generative-ai";

const QDRANT_URL = process.env.QDRANT_URL || "http://localhost:6333";
const QDRANT_API_KEY = process.env.QDRANT_API_KEY || undefined;
const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL || "gemini-embedding-001";
const CHAT_MODEL = process.env.CHAT_MODEL || "gemini-2.5-flash";
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;

if (!GOOGLE_API_KEY) {
  console.warn("[rag] GOOGLE_API_KEY is not set. Get one at https://aistudio.google.com/apikey");
}

function getEmbeddings() {
  return new GoogleGenerativeAIEmbeddings({
    model: EMBEDDING_MODEL,
    apiKey: GOOGLE_API_KEY,
  });
}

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
  const rawDocs = await loadDocument(filePath);

  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: 1000,
    chunkOverlap: 200,
  });
  const chunks = await splitter.splitDocuments(rawDocs);

  for (const c of chunks) {
    c.metadata = { ...c.metadata, source: originalName };
  }

  await QdrantVectorStore.fromDocuments(chunks, getEmbeddings(), qdrantConfig(collectionName));

  await fs.unlink(filePath).catch(() => {});

  return { chunks: chunks.length, pages: rawDocs.length };
}

export async function answerQuestion({ collectionName, question, k = 4 }) {
  const store = await QdrantVectorStore.fromExistingCollection(
    getEmbeddings(),
    qdrantConfig(collectionName),
  );
  const retriever = store.asRetriever({ k });
  const docs = await retriever.invoke(question);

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

  const genAI = new GoogleGenerativeAI(GOOGLE_API_KEY);
  const model = genAI.getGenerativeModel({
    model: CHAT_MODEL,
    systemInstruction: systemPrompt,
    generationConfig: { temperature: 0.2 },
  });

  const result = await model.generateContent(question);
  const answer = result.response.text();

  return {
    answer,
    sources: docs.map((d, i) => ({
      id: i + 1,
      page: d.metadata?.loc?.pageNumber ?? d.metadata?.page ?? null,
      source: d.metadata?.source ?? null,
      preview: d.pageContent.slice(0, 240),
    })),
  };
}
