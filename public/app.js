const $ = (id) => document.getElementById(id);

const fileInput   = $("file");
const dropzone    = $("dropzone");
const uploadBtn   = $("upload-btn");
const uploadStatus= $("upload-status");
const docCard     = $("doc-card");
const docName     = $("doc-name");
const docStats    = $("doc-stats");
const resetBtn    = $("reset-btn");
const chatTitle   = $("chat-title");
const chatSubtitle= $("chat-subtitle");
const chat        = $("chat");
const emptyState  = $("empty-state");
const askForm     = $("ask-form");
const questionEl  = $("question");
const askBtn      = $("ask-btn");

let collectionName = null;
let pendingFile = null;

/* ---------- File selection ---------- */
function setPendingFile(file) {
  pendingFile = file || null;
  uploadBtn.disabled = !pendingFile;
  const title = dropzone.querySelector(".dz-title");
  const sub   = dropzone.querySelector(".dz-sub");
  if (file) {
    dropzone.classList.add("has-file");
    title.textContent = file.name;
    sub.textContent = (file.size / 1024).toFixed(0) + " KB - ready to upload";
  } else {
    dropzone.classList.remove("has-file");
    title.textContent = "Drop a file or click to upload";
    sub.textContent = "PDF, CSV, TXT, or MD - max 25 MB";
  }
}

fileInput.addEventListener("change", (e) => setPendingFile(e.target.files[0]));

["dragenter", "dragover"].forEach(function (ev) {
  dropzone.addEventListener(ev, function (e) {
    e.preventDefault();
    dropzone.classList.add("drag");
  });
});
["dragleave", "drop"].forEach(function (ev) {
  dropzone.addEventListener(ev, function (e) {
    e.preventDefault();
    dropzone.classList.remove("drag");
  });
});
dropzone.addEventListener("drop", function (e) {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) {
    fileInput.files = e.dataTransfer.files;
    setPendingFile(f);
  }
});

/* ---------- Upload ---------- */
uploadBtn.addEventListener("click", async function () {
  if (!pendingFile) return;

  uploadBtn.classList.add("is-loading");
  uploadBtn.disabled = true;
  uploadStatus.className = "status";
  uploadStatus.textContent = 'Indexing "' + pendingFile.name + '"...';

  const fd = new FormData();
  fd.append("file", pendingFile);

  try {
    const res = await fetch("/api/upload", { method: "POST", body: fd });
    const data = await safeJson(res);
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));

    collectionName = data.collectionName;
    docName.textContent = data.fileName;
    docStats.textContent = data.chunks + " chunks - " + data.pages + " page" + (data.pages === 1 ? "" : "s");
    docCard.classList.remove("hidden");

    chatTitle.textContent = data.fileName;
    chatSubtitle.textContent = data.chunks + " chunks indexed - ask anything about this document";

    uploadStatus.className = "status success";
    uploadStatus.textContent = "Indexed successfully.";

    questionEl.disabled = false;
    askBtn.disabled = false;
    questionEl.focus();
  } catch (err) {
    uploadStatus.className = "status error";
    uploadStatus.textContent = err.message;
  } finally {
    uploadBtn.classList.remove("is-loading");
    uploadBtn.disabled = false;
  }
});

/* ---------- Reset ---------- */
resetBtn.addEventListener("click", function () {
  collectionName = null;
  pendingFile = null;
  fileInput.value = "";
  setPendingFile(null);
  docCard.classList.add("hidden");
  uploadStatus.textContent = "";
  chat.innerHTML = "";
  chat.appendChild(emptyState);
  emptyState.classList.remove("hidden");
  chatTitle.textContent = "Ready when you are";
  chatSubtitle.textContent = "Upload a document on the left to start asking questions.";
  questionEl.disabled = true;
  askBtn.disabled = true;
});

/* ---------- Suggestions click ---------- */
document.querySelectorAll(".chip").forEach(function (chip) {
  chip.addEventListener("click", function () {
    if (questionEl.disabled) return;
    questionEl.value = chip.textContent;
    questionEl.focus();
    autosize();
  });
});

/* ---------- Composer ---------- */
function autosize() {
  questionEl.style.height = "auto";
  questionEl.style.height = Math.min(questionEl.scrollHeight, 200) + "px";
}
questionEl.addEventListener("input", autosize);
questionEl.addEventListener("keydown", function (e) {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    askForm.requestSubmit();
  }
});

askForm.addEventListener("submit", async function (e) {
  e.preventDefault();
  if (!collectionName) return;
  const q = questionEl.value.trim();
  if (!q) return;

  emptyState.classList.add("hidden");
  appendUser(q);
  questionEl.value = "";
  autosize();
  askBtn.disabled = true;

  const assistant = appendAssistantThinking();

  try {
    const res = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ collectionName: collectionName, question: q }),
    });
    const data = await safeJson(res);
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    renderAnswer(assistant, data);
  } catch (err) {
    assistant.innerHTML = "";
    const errEl = document.createElement("div");
    errEl.className = "answer";
    errEl.style.color = "var(--danger)";
    errEl.textContent = "Error: " + err.message;
    assistant.appendChild(errEl);
  } finally {
    askBtn.disabled = false;
    questionEl.focus();
  }
});

/* ---------- Render helpers ---------- */
function appendUser(text) {
  const div = document.createElement("div");
  div.className = "msg user";
  div.textContent = text;
  chat.appendChild(div);
  scrollDown();
}

function appendAssistantThinking() {
  const div = document.createElement("div");
  div.className = "msg assistant";
  div.innerHTML =
    '<div class="thinking">' +
    '<span class="thinking-dot"></span>' +
    '<span class="thinking-dot"></span>' +
    '<span class="thinking-dot"></span>' +
    '<span>Searching the document...</span>' +
    '</div>';
  chat.appendChild(div);
  scrollDown();
  return div;
}

function renderAnswer(container, data) {
  container.innerHTML = "";

  const answer = document.createElement("div");
  answer.className = "answer";
  answer.innerHTML = formatMarkdown(data.answer || "");
  container.appendChild(answer);

  if (data.sources && data.sources.length) {
    const wrap = document.createElement("div");
    wrap.className = "sources";

    const lbl = document.createElement("div");
    lbl.className = "sources-label";
    lbl.textContent = "Sources (" + data.sources.length + ")";
    wrap.appendChild(lbl);

    const grid = document.createElement("div");
    grid.className = "sources-grid";
    for (const s of data.sources) {
      const card = document.createElement("div");
      card.className = "source-card";
      const pageLine = s.page
        ? '<div class="source-card-meta">Page ' + s.page + '</div>'
        : "";
      card.innerHTML =
        '<div class="source-card-head">' +
          '<span class="num">' + s.id + '</span>' +
          '<span>' + escapeHtml(s.source || "document") + '</span>' +
        '</div>' +
        pageLine +
        '<div class="source-card-preview">' + escapeHtml(s.preview || "") + '</div>';
      grid.appendChild(card);
    }
    wrap.appendChild(grid);
    container.appendChild(wrap);
  }
  scrollDown();
}

function scrollDown() {
  chat.scrollTop = chat.scrollHeight;
}

/* tiny markdown: bold, italics, code, code-blocks, lists, paragraphs, [#n] citations */
function formatMarkdown(src) {
  function esc(s) {
    return s.replace(/[&<>]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c];
    });
  }

  // pull out code blocks first so other rules can't touch them
  const blocks = [];
  src = src.replace(/```([\s\S]*?)```/g, function (_m, code) {
    blocks.push("<pre><code>" + esc(code.trim()) + "</code></pre>");
    return "@@CB" + (blocks.length - 1) + "@@";
  });

  let html = esc(src);
  html = html.replace(/`([^`]+)`/g, function (_m, c) { return "<code>" + c + "</code>"; });
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  // single-line italic, won't span across newlines or eat word chars
  html = html.replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, "$1<em>$2</em>");
  html = html.replace(/\[#(\d+)\]/g, '<span class="cite">#$1</span>');

  // basic paragraphs + bullets
  const lines = html.split("\n");
  const out = [];
  let inList = false;
  for (const line of lines) {
    const m = line.match(/^\s*[-*]\s+(.*)/);
    if (m) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push("<li>" + m[1] + "</li>");
    } else {
      if (inList) { out.push("</ul>"); inList = false; }
      if (line.trim() === "") out.push("");
      else out.push("<p>" + line + "</p>");
    }
  }
  if (inList) out.push("</ul>");
  html = out.join("\n").replace(/\n{2,}/g, "\n");

  // restore code blocks
  html = html.replace(/@@CB(\d+)@@/g, function (_m, i) { return blocks[Number(i)]; });
  return html;
}

async function safeJson(res) {
  const text = await res.text();
  if (!text) return { error: "Empty response from server (status " + res.status + "). Is the server running on the same origin? Check the server terminal." };
  try { return JSON.parse(text); }
  catch { return { error: text.slice(0, 400) }; }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
