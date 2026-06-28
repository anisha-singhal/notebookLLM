import "dotenv/config";
import express from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { ingestFile, answerQuestion } from "./src/rag.js";
import { classifyError, isMissingCollectionError } from "./src/lib/errors.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const UPLOAD_DIR = path.join(__dirname, "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const id = crypto.randomBytes(8).toString("hex");
      cb(null, `${id}${path.extname(file.originalname)}`);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if ([".pdf", ".csv", ".txt", ".md"].includes(ext)) cb(null, true);
    else cb(new Error("Only .pdf, .csv, .txt, .md files are allowed"));
  },
});

app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/api/upload", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const collectionName = `doc_${crypto.randomBytes(8).toString("hex")}`;
    const result = await ingestFile({
      filePath: req.file.path,
      originalName: req.file.originalname,
      collectionName,
    });

    res.json({
      collectionName,
      fileName: req.file.originalname,
      chunks: result.chunks,
      pages: result.pages,
    });
  } catch (err) {
    console.error("Upload error:", err);
    // File-level problems (corrupt / empty / image-only) carry their own status
    // and a user-friendly message; everything else is classified as a service error.
    if (err.status && err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: err.message });
    }
    const { status, message } = classifyError(err);
    res.status(status).json({ error: message });
  }
});

app.post("/api/ask", async (req, res) => {
  try {
    const { collectionName, question } = req.body || {};
    if (!collectionName || !question) {
      return res.status(400).json({ error: "collectionName and question are required" });
    }
    const result = await answerQuestion({ collectionName, question });
    res.json(result);
  } catch (err) {
    console.error("Ask error:", err);
    // Distinguish "you haven't uploaded a document yet" from a real service failure.
    if (isMissingCollectionError(err)) {
      return res.status(404).json({ error: "No document found. Please upload a document first." });
    }
    const { status, message } = classifyError(err);
    res.status(status).json({ error: message });
  }
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(400).json({ error: err.message || "Bad request" });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`NotebookLM RAG running on http://localhost:${PORT}`);
});
