import "dotenv/config";

const KEY = process.env.GOOGLE_API_KEY;
if (!KEY) {
  console.error("GOOGLE_API_KEY missing in .env");
  process.exit(1);
}

const res = await fetch(
  `https://generativelanguage.googleapis.com/v1beta/models?key=${KEY}&pageSize=200`,
);
if (!res.ok) {
  console.error("HTTP", res.status, await res.text());
  process.exit(1);
}

const data = await res.json();
const embedders = (data.models || []).filter((m) =>
  (m.supportedGenerationMethods || []).includes("embedContent"),
);

console.log("\nEmbedding models available to your key:\n");
for (const m of embedders) {
  console.log("  •", m.name.replace(/^models\//, ""), "—", m.displayName || "");
}
console.log("\nUse the name on the left as EMBEDDING_MODEL in .env.\n");
