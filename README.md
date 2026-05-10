# NotebookLM RAG

A small NotebookLM-style app: upload a PDF / text file, the system chunks it, embeds it, stores it in a vector database, and answers your questions using only the document's content.

## What it does

1. **Ingest** — Upload a `.pdf`, `.txt`, or `.md` file via the web UI.
2. **Chunk** — Split the text with `RecursiveCharacterTextSplitter` (1000 chars, 200 overlap).
3. **Embed** — Embed each chunk with Google `text-embedding-004`.
4. **Store** — Push chunks into a fresh Qdrant collection per document.
5. **Retrieve** — On each question, embed the query and pull the top-k similar chunks.
6. **Generate** — Pass those chunks to `gemini-2.5-flash` with a strict "answer only from context" system prompt; cite chunk numbers inline.

If the answer isn't in the document, the model is instructed to say so instead of guessing.

## Chunking strategy

`RecursiveCharacterTextSplitter` with `chunkSize=1000`, `chunkOverlap=200`.

- Splits on paragraph → line → sentence → word boundaries in that order, so semantic units stay intact when possible.
- Overlap preserves cross-chunk context, so an answer that straddles a boundary still has both sides retrievable.
- Page numbers (from the PDF loader) and the original filename are attached as chunk metadata and surfaced as citations in the UI.

## Tech stack

- **Node.js + Express** — server and static UI
- **LangChain.js** loaders + text splitter
- **Google Gemini** — embeddings (`text-embedding-004`) and chat (`gemini-2.5-flash`)
- **Qdrant** — vector database (local via Docker, or Qdrant Cloud)
- **Vanilla HTML/CSS/JS** — chat UI

## Local setup

Prereqs: Node 20+, Docker (for Qdrant), a Google Gemini API key (free at https://aistudio.google.com/apikey).

```bash
# 1. Install
npm install

# 2. Start Qdrant locally
docker run -p 6333:6333 -p 6334:6334 qdrant/qdrant

# 3. Configure env
cp .env.example .env
# edit .env and put your GOOGLE_API_KEY

# 4. Run
npm start
# open http://localhost:3000
```

## Deployment

The app is one Node process + a Qdrant instance. Easiest path:

### 1. Qdrant — use Qdrant Cloud (free tier)

- Sign up at https://cloud.qdrant.io
- Create a free cluster
- Copy the cluster URL and API key

### 2. App — deploy to Render / Railway / Fly.io

Render example:
- New → Web Service → connect this GitHub repo
- Build command: `npm install`
- Start command: `npm start`
- Environment variables:
  - `GOOGLE_API_KEY` — your Gemini API key
  - `QDRANT_URL` — your Qdrant Cloud URL
  - `QDRANT_API_KEY` — your Qdrant Cloud API key
  - `EMBEDDING_MODEL` — `text-embedding-004` (optional, default)
  - `CHAT_MODEL` — `gemini-2.5-flash` (optional, default)

That's it. The same code runs locally and in production — only the `QDRANT_URL` / `QDRANT_API_KEY` change.

## API

- `POST /api/upload` — multipart with `file` field. Returns `{ collectionName, fileName, chunks, pages }`.
- `POST /api/ask` — JSON `{ collectionName, question }`. Returns `{ answer, sources: [{ id, page, source, preview }] }`.
- `GET /health` — health check.

## Project layout

```
.
├── server.js            # Express app, upload + ask endpoints
├── src/
│   └── rag.js           # ingest + answer (chunking, embedding, retrieval, generation)
├── public/
│   ├── index.html       # chat UI
│   ├── style.css
│   └── app.js
├── .env.example
└── README.md
```
