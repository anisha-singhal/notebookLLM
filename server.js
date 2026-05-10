import "dotenv/config";
import express from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { ingestFile, answerQuestion } from "./src/rag.js";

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
    res.status(500).json({ error: err.message || "Failed to ingest file" });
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
    res.status(500).json({ error: err.message || "Failed to answer" });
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
