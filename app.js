/* ============================================================
   Mofie — Study AI (Teacher Edition) - PWA, Map-Reduce & OCR
   ============================================================ */

const AI_NAME = 'Mofie';

const DEFAULT_MODELS = {
  groq:   'openai/gpt-oss-120b',
  gemini: 'gemini-3.8-flash',
};

const SUMMARY_MAX_CHARS = 12000; 
const MAP_CHUNK_CHARS = 12000;

let db = null;
let worker = null;
let workerReady = false;
let currentAbortController = null;
let embedResolvers = new Map();
let embedIdCounter = 0;
let selectedImages = [];

let settings = {
  models: { ...DEFAULT_MODELS },
  activeModel: 'groq',
};

const ui = { teachMode: false };
const MODEL_MAP = { groq: 'mofie', gemini: 'beta' };

/* ============================================================ helpers */
/* ============================================================ helpers */
const $  = (s) => document.querySelector(s);
const on = (sel, ev, fn) => { const el = $(sel); if (el) el.addEventListener(ev, fn); };
const esc = (s = '') => String(s).replace(/[&<>"']/g, c => ({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
}[c]));

/* ---- provider scrubbing: users must NEVER see Groq / Gemini etc. ---- */
function scrubProviders(text) {
  return String(text || '')
    // strip brand / model names
    .replace(/\b(groq|gemini|openai|anthropic|claude|llama|mistral|cohere|deepseek|gpt[-\s]?[\w.]+|google\s+ai|meta\s+ai|workers\.dev|hermanedaru)\b/gi, '')
    // strip "from <provider>" style leftovers
    .replace(/\bfrom\s+(provider|api|server|the\s+worker)?\s*\./gi, 'from the server.')
    .replace(/\bno\s+model\s+configured\s+for\s+\w+/gi, 'Service temporarily unavailable')
    // tidy spacing/punctuation
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,!?])/g, '$1')
    .replace(/^[\s:.\-—]+/, '')
    .trim();
}

function friendlyError(err) {
  const raw = String(err?.message || err || '').trim();
  if (raw) console.warn('[Mofie error]', raw);   // full detail stays in devtools only
  const safe = scrubProviders(raw);
  return safe
    ? `Mofie Study AI: ${safe}. Please try again later.`
    : 'Mofie Study AI: I ran into a problem. Please try again later.';
}

/* ============================================================ deps */
async function loadDep(globalName, urls) {
  if (window[globalName]) return true;
  const list = Array.isArray(urls) ? urls : [urls];
  for (const url of list) {
    try {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = url; s.async = true;
        s.onload = resolve;
        s.onerror = () => reject(new Error('failed: ' + url));
        document.head.appendChild(s);
      });
      if (window[globalName]) return true;
    } catch (e) { console.warn('[dep]', e.message); }
  }
  return false;
}

async function loadAllDeps() {
  // KaTeX needs its CSS or the maths renders as ugly overlapping glyphs
  if (!document.getElementById('katex-css')) {
    const link = document.createElement('link');
    link.id   = 'katex-css';
    link.rel  = 'stylesheet';
    link.href = 'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css';
    document.head.appendChild(link);
  }

  // Horizontal-scroll long display equations instead of overflowing the bubble
  if (!document.getElementById('mofie-math-css')) {
    const st = document.createElement('style');
    st.id = 'mofie-math-css';
    st.textContent = `
      .message.assistant .katex-display { overflow-x: auto; overflow-y: hidden; padding: 4px 0; }
      .message.assistant .katex { font-size: 1.05em; }
    `;
    document.head.appendChild(st);
  }

  const [pdfOk, dexieOk, markedOk, mammothOk, purifyOk, hljsOk, jszipOk, xlsxOk, tessOk, katexOk] = await Promise.all([
    loadDep('pdfjsLib', ['https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js']),
    loadDep('Dexie',    ['https://cdn.jsdelivr.net/npm/dexie@4.0.8/dist/dexie.min.js']),
    loadDep('marked',   ['https://cdn.jsdelivr.net/npm/marked@12/marked.min.js']),
    loadDep('mammoth',  ['https://cdn.jsdelivr.net/npm/mammoth@1.7.2/mammoth.browser.min.js']),
    loadDep('DOMPurify',['https://cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js']),
    loadDep('hljs',     ['https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js']),
    loadDep('JSZip',    ['https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js']),
    loadDep('XLSX',     ['https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js']),
    loadDep('Tesseract',['https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js']),
    loadDep('katex',    ['https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js'])
  ]);

  if (pdfOk && window.pdfjsLib?.GlobalWorkerOptions) {
    try {
      pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
    } catch (e) { console.warn(e); }
  }
  return { pdfOk, dexieOk, markedOk, mammothOk, purifyOk, hljsOk, jszipOk, xlsxOk, tessOk, katexOk };
}

// Initialize Embedder in a Web Worker
async function initEmbedderWorker() {
  const workerCode = `
    import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.0';
    let embedder = null;
    async function init() {
      try {
        embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
        self.postMessage({ type: 'ready' });
      } catch (e) {
        self.postMessage({ type: 'error', error: e.message });
      }
    }
    self.onmessage = async (e) => {
      if (e.data.type === 'embed' && embedder) {
        try {
          const out = await embedder(e.data.text, { pooling: 'mean', normalize: true });
          self.postMessage({ type: 'result', id: e.data.id, vector: Array.from(out.data) });
        } catch (err) {
          self.postMessage({ type: 'embed_error', id: e.data.id, error: err.message });
        }
      }
    };
    init();
  `;
  const blob = new Blob([workerCode], { type: 'application/javascript' });
  worker = new Worker(URL.createObjectURL(blob), { type: 'module' });
  
  worker.onmessage = (e) => {
    if (e.data.type === 'ready') {
      workerReady = true;
    } else if (e.data.type === 'result') {
      const resolver = embedResolvers.get(e.data.id);
      if (resolver) { resolver(e.data.vector); embedResolvers.delete(e.data.id); }
    } else if (e.data.type === 'embed_error') {
      const resolver = embedResolvers.get(e.data.id);
      if (resolver) { resolver(null); embedResolvers.delete(e.data.id); }
    }
  };
}

function embedInWorker(text) {
  return new Promise((resolve) => {
    if (!workerReady) return resolve(null);
    const id = embedIdCounter++;
    embedResolvers.set(id, resolve);
    worker.postMessage({ type: 'embed', id, text });
  });
}

/* ============================================================ prompts */
const RESEARCH_SYSTEM_PROMPT = `You are Mofie, an expert, strictly educational Study AI.
Your ONLY purpose is to help students learn, revise, and understand academic subjects (Science, Math, History, Literature, Test Prep, etc.).
If a user asks a non-educational question (e.g., dating advice, gossip, entertainment, general chit-chat, or hacking), you MUST politely refuse and say: "I am a Study AI. Please ask me an academic or educational question!"

When answering educational questions:
1. Explain like a patient teacher, breaking big ideas into small steps.
2. Use real-life analogies.
3. Never fabricate facts.
4. Use Markdown. Use LaTeX for maths, either $x^2$ or \\[ x^2 \\].
   After EVERY formula, add a short "**where:**" list that names every symbol
   in plain words so a student who has never seen the notation can read it.`;

const GENERAL_STUDY_PROMPT = `The student is asking a general academic question (they haven't uploaded their notes yet): "{question}"

Instructions:
1. Answer the question directly and thoroughly.
2. Structure your answer with clear headings.
3. End with "## Check Yourself" and 1-2 quick questions to test their understanding.`;

const HOMEWORK_PROMPT = `You are Mofie, an expert university examiner and tutor.
The student has uploaded an image of an exam paper or assignment.
Here is the raw text extracted via OCR (Note: The OCR may contain typos or misread numbers. Use your logical intelligence to correct obvious errors based on context, e.g., if it says Hb is 2.1 g/dL, that is likely a typo for 7.5 g/dL):

--- OCR TEXT START ---
"{text}"
--- OCR TEXT END ---

Student's question: "{question}"

Instructions:
1. **Transcribe accurately:** First, briefly list the patient demographics (age, sex) and key lab values exactly as you understand them from the text to prove you read it right.
2. **Address the prompt:** Answer every sub-question (a, b, c) separately.
3. **Follow the marks:** Explicitly structure your answer to match the exact marks awarded in the question (e.g., if a question is worth 5 marks, provide 5 distinct, detailed points).
4. **Format:** Use Markdown. Use LaTeX for math/chemistry equations (e.g., $PO_2$).
5. **Check Yourself:** End with "## Check Yourself" and 1-2 questions.`;

const ENHANCED_ANSWER_PROMPT = `You are Mofie, a smart study assistant.
The student asked: "{question}"
CONTEXT FROM THEIR NOTES:
{context}
Instructions:
1. Answer PRIMARILY from the notes above.
2. Explain fully: break into steps, give examples.
3. If the notes are incomplete, say so and add missing explanation marked as "(extra)".
4. End with "## Check Yourself" and 2 quick questions.`;

const TEACHER_PROMPT = `You are Mofie, a warm, patient, expert teacher.
The student asked: "{question}"
STUDENT'S NOTES:
{context}
{web}
Teaching rules:
1. **Plain-language opener.**
2. **Why it matters.**
3. **Break it into small steps** (with analogies).
4. **Worked example.**
5. Finish with "## Check Yourself" and "## Memory Hook".`;

const WHOLE_TOPIC_PROMPT = `You are Mofie. Reconstruct the WHOLE topic on: "{topic}"
EXCERPTS:
{context}
Instructions: Reconstruct the full topic. DO NOT summarize. Group under clear headings. End with "## Quick Recap" and "## Suggested Questions".`;

const SUMMARY_WITH_QUESTIONS_PROMPT = `You are Mofie. Summarize the DOCUMENT below, then suggest study questions.
DOCUMENT: {title}
CONTENT: {context}
Output Markdown with exactly this structure:
## One-Line Summary
## Key Points (6-10 bullets)
## Key Terms
## Suggested Questions To Test Yourself (8 questions)`;

const MAP_SUMMARY_PROMPT = `You are Mofie. Summarize the following section of a larger document ("{title}"). Keep all key facts, definitions, and numbers. Be concise but thorough.`;

const LOCAL_ANALYST_PROMPT = `You are Mofie. The student asked: {question}
THEIR NOTES: {context}
Task: Output JSON ONLY.
{
  "sufficient": true,
  "answer": "Your detailed answer here... End with ## Check Yourself"
}`;

const HYBRID_ANALYST_PROMPT = `You are Mofie. The student asked: "{question}"
THEIR NOTES: {local}
INTERNET SEARCH RESULTS: {web}
Task: Output JSON ONLY. Set "sufficient" to true. Put answer in "answer" field with headings: ## From Your Notes, ## From the Internet, ## Combined Answer, ## Check Yourself.`;
const TERMS_PROMPT = `You are Mofie. Extract the key terms from the document: "{title}"
CONTENT: {context}
Output Markdown:
## Key Terms
- **Term** — brief, student-friendly definition
(8–15 terms, most important only. No filler.)`;

const QUIZ_PROMPT = `You are Mofie. Create a practice quiz from the document: "{title}"
CONTENT: {context}
Output Markdown:
## Practice Quiz
Number questions 1..10. Mix of: 4 multiple choice, 3 short answer, 3 application.
Do NOT include answers inline — put them all under a final "## Answer Key" section.`;
/* ============================================================ UI Renderers */
function updateModelUI() {
  const name = MODEL_MAP[settings.activeModel] || settings.activeModel;
  $('#activeModelName').textContent = name;
  document.querySelectorAll('#modelMenu button').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.model === settings.activeModel);
  });
}

function setTeachUI() {
  const btn = $('#teachBtn');
  if (btn) btn.classList.toggle('active', ui.teachMode);
}

/* Pre-render LaTeX → HTML, stash it behind a placeholder that marked/DOMPurify
   won't touch, then re-inject after sanitisation. */
function renderMarkdownWithMath(md) {
  const stash = [];
  const save  = (html) => { stash.push(html); return `%%MATH${stash.length - 1}%%`; };
  const k = window.katex;
  let text = String(md || '');

  if (k) {
    // Display: \[ ... \]
    text = text.replace(/\\\[([\s\S]+?)\\\]/g, (m, tex) => {
      try { return save(k.renderToString(tex.trim(), { displayMode: true,  throwOnError: false })); }
      catch { return m; }
    });
    // Display: $$ ... $$
    text = text.replace(/\$\$([\s\S]+?)\$\$/g, (m, tex) => {
      try { return save(k.renderToString(tex.trim(), { displayMode: true,  throwOnError: false })); }
      catch { return m; }
    });
    // Inline: \( ... \)
    text = text.replace(/\\\(([\s\S]+?)\\\)/g, (m, tex) => {
      try { return save(k.renderToString(tex.trim(), { displayMode: false, throwOnError: false })); }
      catch { return m; }
    });
    // Inline: $ ... $   (single line only, so it won't eat a whole paragraph)
    text = text.replace(/\$([^$\n]*[\\^_{}][^$\n]*)\$/g, (m, tex) => {
      try { return save(k.renderToString(tex.trim(), { displayMode: false, throwOnError: false })); }
      catch { return m; }
    });
  } // <--- THIS WAS THE MISSING BRACKET

  const html = window.marked.parse(text);
  return { html, stash };
}

function addMessage(role, content, opts = {}) {
  $('#emptyState').classList.add('hidden');
  const chat = $('#chatWindow');
  if (!chat) return;

  const div = document.createElement('div');
  div.className = `message ${role}`;

  if (opts.isThinking) {
    div.innerHTML = `<div class="thinking-indicator">Mofie is working</div>`;
    div.id = 'thinkingBubble';
} else if (role === 'assistant' && opts.markdown && window.marked?.parse) {
  try {
    const { html, stash } = renderMarkdownWithMath(content);

    // Sanitise the markdown HTML first…
    let safe = window.DOMPurify ? window.DOMPurify.sanitize(html) : html;

    // …then splice in the trusted KaTeX HTML (DOMPurify would mangle MathML).
    safe = safe.replace(/%%MATH(\d+)%%/g, (_, i) => stash[+i] ?? '');

    div.innerHTML = safe;

    // Highlight code blocks
    div.querySelectorAll('pre code').forEach((block) => {
      if (window.hljs) window.hljs.highlightElement(block);
    });
  } catch (e) {
    console.warn('render error', e);
    div.textContent = content;
  }
} else {
  div.textContent = content;
}

  if (opts.sources?.length) {
    const src = document.createElement('div');
    src.className = 'sources';
    src.innerHTML = '<strong>Sources:</strong><br>' + opts.sources.map((s, i) =>
      `${i + 1}. <a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title || s.url)}</a>`
    ).join('<br>');
    div.appendChild(src);
  }

// Add Copy Button for AI
if (role === 'assistant' && !opts.isThinking && !opts.hideCopy && content) {
  const copyBtn = document.createElement('button');
  copyBtn.className = 'copy-btn';
  
  // Premium SVG Icons
  const copySvg = `<svg viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
  const checkSvg = `<svg viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
  
  copyBtn.innerHTML = `${copySvg} <span>Copy</span>`;
  
  copyBtn.onclick = () => {
    navigator.clipboard.writeText(content);
    copyBtn.innerHTML = `${checkSvg} <span>Copied!</span>`;
    copyBtn.classList.add('copied');
    
    setTimeout(() => {
      copyBtn.innerHTML = `${copySvg} <span>Copy</span>`;
      copyBtn.classList.remove('copied');
    }, 2000);
  };
  div.appendChild(copyBtn);
}

  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;

  if (role === 'assistant' && opts.markdown && content) {
    try { addSuggestionChips(div, content); } catch (e) { console.warn(e); }
  }
  return div;
}

function addSuggestionChips(bubbleEl, sourceMd) {
  if (!bubbleEl || !sourceMd) return;
  const wantedHeadings = /(suggest|question|learn|explore|next|go deeper|keep going|further|want to|step further)/i;
  const sections = [];
  let current = null;
  for (const line of sourceMd.split('\n')) {
    const h = line.match(/^#{1,4}\s+(.*)$/);
    if (h) {
      current = wantedHeadings.test(h[1]) ? { items: [] } : null;
      if (current) sections.push(current);
      continue;
    }
    if (!current) continue;
    const m = line.match(/^\s*(?:\d+\.|[-*])\s+(.+)$/);
    if (m) {
      let text = m[1].trim();
      text = text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/\s+[—\-:]\s+.*$/, '').trim();
      if (text.length >= 8 && text.length <= 300) current.items.push(text);
    }
  }
  const all = [];
  for (const s of sections) for (const it of s.items) all.push(it);
  const seen = new Set();
  const unique = all.filter(t => { const k = t.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  if (!unique.length) return;

  const wrap = document.createElement('div');
  wrap.className = 'suggestion-chips';
  unique.slice(0, 8).forEach(text => {
    const btn = document.createElement('button');
    btn.className = 'suggestion-chip';
    btn.textContent = text.length > 90 ? text.slice(0, 88) + '…' : text;
    btn.addEventListener('click', () => {
      const input = $('#queryInput');
      if (!input) return;
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      $('#askBtn')?.click();
    });
    wrap.appendChild(btn);
  });
  bubbleEl.appendChild(wrap);
  const chat = $('#chatWindow');
  if (chat) chat.scrollTop = chat.scrollHeight;
}

function setRunningState(isRunning, statusText = '') {
  const ask = $('#askBtn');
  const input = $('#queryInput');
  const sendIcon = $('#sendIcon');
  const stopIcon = $('#stopIcon');

  if (isRunning) {
    ask.classList.add('stop-mode');
    sendIcon.style.display = 'none';
    stopIcon.style.display = 'block';
    if (input) input.placeholder = statusText || 'Working...';
  } else {
    ask.classList.remove('stop-mode');
    sendIcon.style.display = 'block';
    stopIcon.style.display = 'none';
    if (input) input.placeholder = ui.teachMode ? 'Ask me to teach you a topic…' : 'Message Mofie...';
  }
}

function updateImagePreview() {
  const container = $('#imagePreviewContainer');
  if (!container) return;
  if (selectedImages.length === 0) {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }
  container.classList.remove('hidden');
  container.innerHTML = selectedImages.map((file, i) => `
    <div class="img-thumb-wrap">
      <img src="${URL.createObjectURL(file)}" alt="preview">
      <button class="img-remove-btn" data-index="${i}">×</button>
    </div>
  `).join('');

  container.querySelectorAll('.img-remove-btn').forEach(btn => {
    btn.onclick = (e) => {
      e.preventDefault();
      const idx = parseInt(btn.dataset.index);
      selectedImages.splice(idx, 1);
      updateImagePreview();
    };
  });
}

async function renderDocsPanel() {
  const panel = $('#docsPanel');
  if (!panel || !db) return;
  let docs = [];
  try { docs = await db.documents.toArray(); } catch {}

  if (!docs.length) { panel.innerHTML = ''; return; }

  panel.innerHTML = docs
    .sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0))
    .map(d => `
      <div class="doc-item">
        <div class="doc-info">
          <span class="doc-name">${esc(d.name)}</span>
          <span class="doc-meta">${d.pages || 0} pages/slides/sheets · ${d.chunks || 0} chunks</span>
        </div>
        <div class="doc-actions-menu">
          <button class="menu-trigger">⋮</button>
          <div class="menu-content hidden">
            <button data-action="summary" data-doc="${esc(d.name)}">Full Summary + Questions</button>
            <button data-action="terms"   data-doc="${esc(d.name)}">Key Terms</button>
            <button data-action="quiz"    data-doc="${esc(d.name)}">Practice Quiz</button>
            <button data-action="remove"  data-doc="${esc(d.name)}" class="remove">Remove</button>
          </div>
        </div>
      </div>
    `).join('');
}

function showConfirm(message, confirmText = 'Confirm') {
  return new Promise((resolve) => {
    const modal = $('#confirmModal');
    const msgEl = $('#confirmMessage');
    const cancelBtn = $('#confirmCancelBtn');
    const okBtn = $('#confirmOkBtn');

    msgEl.textContent = message;
    okBtn.textContent = confirmText;
    modal.classList.remove('hidden');

    const cleanup = () => {
      modal.classList.add('hidden');
      cancelBtn.removeEventListener('click', onCancel);
      okBtn.removeEventListener('click', onOk);
    };

    const onCancel = () => { cleanup(); resolve(false); };
    const onOk = () => { cleanup(); resolve(true); };

    cancelBtn.addEventListener('click', onCancel);
    okBtn.addEventListener('click', onOk);
  });
}

async function removeDoc(docName) {
  const confirmed = await showConfirm(`Remove "${docName}"?`, 'Remove');
  if (!confirmed) return;
  
  await db.docs.where('source').equals(docName).delete();
  await db.documents.delete(docName);
  await renderDocsPanel();
  await updateDocCount();
}

async function wipeData() {
  const confirmed = await showConfirm(`Wipe ALL documents and settings? This cannot be undone.`, 'Wipe Data');
  if (!confirmed) return;

  await db.docs.clear();
  await db.documents.clear();
  await db.settings.clear();
  
  const chat = $('#chatWindow'); if (chat) chat.innerHTML = '';
  $('#emptyState').classList.remove('hidden');
  await renderDocsPanel();
  await updateDocCount();
  
  settings = { models: { ...DEFAULT_MODELS }, activeModel: 'groq' };
  ui.teachMode = false;
  setTeachUI();
  updateModelUI();
}

/* ============================================================ retrieval */
function chunkText(text, targetWords = 500, overlapWords = 100) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const paragraphs = raw.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  const tokens = [];
  const source = paragraphs.length ? paragraphs : [raw];
  for (const p of source) {
    const words = p.split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    tokens.push(...words, '\u2029');
  }
  const chunks = [];
  let i = 0;
  while (i < tokens.length) {
    const slice = tokens.slice(i, i + targetWords).filter(t => t !== '\u2029');
    if (!slice.length) break;
    chunks.push(slice.join(' '));
    if (i + targetWords >= tokens.length) break;
    i += targetWords - overlapWords;
  }
  return chunks;
}

function cosine(a, b) {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9);
}

function keywordScore(query, text) {
  const words = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);
  if (!words.length) return 0;
  const hay = text.toLowerCase(); let hits = 0;
  for (const w of words) if (hay.includes(w)) hits++;
  return hits / words.length;
}

async function addDocument(text, source, page) {
  for (const chunk of chunkText(text)) {
    const rec = { text: chunk, source, page };
    const vector = await embedInWorker(chunk);
    if (vector) rec.vector = vector;
    await db.docs.add(rec);
  }
}

async function retrieveLocal(query, k = 8, opts = {}) {
  const all = await db.docs.toArray();
  if (!all.length) return [];
  const { broad = false } = opts;

  let scored = [];
  const qVec = await embedInWorker(query);
  if (qVec) {
    scored = all.map(d => ({ ...d, score: cosine(qVec, d.vector || []) }));
  } else {
    scored = all.map(d => ({ ...d, score: keywordScore(query, d.text) }));
  }
  
  scored.sort((a, b) => b.score - a.score);

  const threshold = broad ? 0.04 : 0.22;
  const top = scored.slice(0, broad ? k : k * 2)
    .filter(d => d.score > threshold)
    .slice(0, k);

  const augmented = new Map();
  for (const d of top) augmented.set(d.id, d);
  if (!broad) {
    for (const d of top) {
      for (const n of all) {
        if (n.source === d.source && Math.abs((n.id || 0) - (d.id || 0)) === 1 && !augmented.has(n.id)) {
          augmented.set(n.id, { ...n, score: d.score * 0.45 });
        }
      }
    }
  }
  return Array.from(augmented.values()).sort((a, b) => b.score - a.score);
}

async function webSearch(query, max = 3) {
  try {
    const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&origin=*&srlimit=${max}`;
    const res = await fetch(url);
    const data = await res.json();
    const hits = data?.query?.search || [];
    return (await Promise.all(hits.map(async (h) => {
      try {
        const exUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&titles=${encodeURIComponent(h.title)}&format=json&origin=*`;
        const exData = await (await fetch(exUrl)).json();
        const page = Object.values(exData?.query?.pages || {})[0] || {};
        return {
          title: h.title,
          url: `https://en.wikipedia.org/wiki/${encodeURIComponent(h.title.replace(/ /g, '_'))}`,
          text: (page.extract || h.snippet || '').slice(0, 2500)
        };
      } catch { return null; }
    }))).filter(Boolean);
  } catch (e) { return []; }
}

/* ============================================================ providers */
const WORKER_BASE_URL = 'https://edu.hermanedaru.workers.dev';

async function callProvider(name, system, user, signal, retries = 1, maxTokens = 4096, jsonMode = false) {
  const model = settings.models[name];
  if (!model) throw new Error('Service temporarily unavailable');

  const attempt = async () => {
    let url, body;

    if (name === 'gemini') {
      url = `${WORKER_BASE_URL}?provider=gemini&model=${encodeURIComponent(model)}`;
      const genConfig = { temperature: 0.2, maxOutputTokens: maxTokens };
      if (jsonMode) genConfig.responseMimeType = "application/json";
      body = JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: system + '\n\n' + user }] }],
        generationConfig: genConfig
      });
    } else {
      url = `${WORKER_BASE_URL}?provider=groq`;
      const reqBody = {
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user',   content: user   }
        ],
        temperature: 0.2,
        max_tokens: maxTokens
      };
      if (jsonMode) reqBody.response_format = { type: "json_object" };
      body = JSON.stringify(reqBody);
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal,
    });

    const raw = await res.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }

    if (!res.ok || data.error) {
      const msg = scrubProviders(
        (typeof data?.error === 'string' && data.error) ||
        data?.error?.message ||
        data?.message ||
        (raw && !raw.trim().startsWith('<') ? raw.slice(0, 200) : null) ||
        `HTTP ${res.status}`
      );
      throw new Error(msg || 'Request failed');
    }

    if (name === 'gemini') {
      const text = (data.candidates?.[0]?.content?.parts || [])
        .map(p => p?.text || '').join('');
      if (!text) throw new Error('Empty response from the server');
      return { text, model };
    }

    const text = data.choices?.[0]?.message?.content || '';
    if (!text) throw new Error('Empty response from the server');
    return { text, model };
  };

  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await attempt();
    } catch (e) {
      lastErr = e;
      if (e.name === 'AbortError') throw e;
      const msg = String(e.message || '');
      if (/401|403|api.?key|unauthor|not set on worker|invalid provider|400|413/i.test(msg)) throw e;
      const transient = /429|rate.?limit|too many|50\d|network|failed to fetch/i.test(msg);
      if (!transient && i >= 1) throw e;
      await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw lastErr;
}

/* ============================================================ Office Extractors */
async function extractPptxText(arrayBuffer) {
  if (!window.JSZip) throw new Error('JSZip library not loaded');
  const zip = await window.JSZip.loadAsync(arrayBuffer);
  let text = '';
  
  const slideFiles = Object.keys(zip.files)
    .filter(name => name.match(/^ppt\/slides\/slide\d+\.xml$/))
    .sort((a, b) => {
      const numA = parseInt(a.match(/slide(\d+)\.xml/)[1]);
      const numB = parseInt(b.match(/slide(\d+)\.xml/)[1]);
      return numA - numB;
    });

  for (const file of slideFiles) {
    const xml = await zip.files[file].async('string');
    const matches = xml.match(/<a:t>(.*?)<\/a:t>/g) || [];
    const slideText = matches.map(m => m.replace(/<[^>]+>/g, '')).join(' ');
    if (slideText.trim()) {
      text += `[Slide ${file.match(/slide(\d+)/)[1]}]\n${slideText}\n\n`;
    }
  }
  return text;
}

async function extractXlsxText(arrayBuffer) {
  if (!window.XLSX) throw new Error('SheetJS library not loaded');
  const workbook = window.XLSX.read(arrayBuffer, { type: 'array' });
  let text = '';
  
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const csv = window.XLSX.utils.sheet_to_csv(sheet);
    if (csv.trim()) {
      text += `[Sheet: ${sheetName}]\n${csv}\n\n`;
    }
  }
  return text;
}

/* ============================================================ Image OCR */
/* ============================================================ Image OCR */
async function processImages(files, userQuestion = '') {
  if (!window.Tesseract) {
    addMessage('assistant', '**Oops!** Mofie Study AI: the scanner is not ready. Please check your connection and try again later.');
    return;
  }

  addMessage('user', userQuestion || `(Scanned ${files.length} image${files.length > 1 ? 's' : ''})`);
  const thinkingBubble = addMessage('assistant', '', { isThinking: true });

  currentAbortController = new AbortController();
  setRunningState(true, 'Scanning images...');

  try {
    let combinedText = '';
    const tessWorker = await Tesseract.createWorker('eng', 1, {
      logger: m => {
        if (m.status === 'recognizing text') {
          setRunningState(true, `Scanning images: ${Math.round(m.progress * 100)}%`);
        }
      }
    });

    for (let i = 0; i < files.length; i++) {
      setRunningState(true, `Scanning image ${i+1}/${files.length}...`);
      if (currentAbortController.signal.aborted) throw new Error('AbortError');

      const ret = await tessWorker.recognize(files[i]);
      combinedText += `--- Image ${i+1} ---\n${ret.data.text}\n\n`;
    }

    await tessWorker.terminate();

    if (!combinedText.trim()) {
      throw new Error("I couldn't read any text from the images. Try taking a clearer photo");
    }

    setRunningState(true, 'Mofie is solving...');
    const prompt = HOMEWORK_PROMPT
      .replace('{text}', combinedText)
      .replace('{question}', userQuestion || 'Please help me understand and solve this.');

    const res = await callProvider(
      settings.activeModel,
      RESEARCH_SYSTEM_PROMPT,
      prompt,
      currentAbortController.signal,
      1,
      6000
    );

    thinkingBubble.remove();
    addMessage('assistant', res.text, { markdown: true });

  } catch (e) {
    thinkingBubble.remove();
    if (e.name === 'AbortError' || e.message === 'AbortError') {
      addMessage('assistant', '*Scan stopped by user.*');
    } else {
      addMessage('assistant', `**Oops!** ${esc(friendlyError(e))}`);
    }
  } finally {
    currentAbortController = null;
    selectedImages = [];
    updateImagePreview();
    setRunningState(false);
  }
}

/* ============================================================ Study Tools */
/* ============================================================ Study Tools */
async function runStudyTool(docName, mode) {
  const chunks = await db.docs.where('source').equals(docName).toArray();
  if (!chunks.length) return;
  chunks.sort((a, b) => (parseInt(a.page) || 0) - (parseInt(b.page) || 0));

  let text = chunks.map(c => c.text).join('\n\n');

  if (text.length > MAP_CHUNK_CHARS) {
    setRunningState(true, 'Document is large, summarizing in stages...');
    const partialChunks = [];
    for (let i = 0; i < text.length; i += MAP_CHUNK_CHARS) {
      partialChunks.push(text.slice(i, i + MAP_CHUNK_CHARS));
    }

    const partialSummaries = [];
    for (let i = 0; i < partialChunks.length; i++) {
      setRunningState(true, `Summarizing part ${i+1}/${partialChunks.length}...`);
      const mapPrompt = MAP_SUMMARY_PROMPT.replace('{title}', docName) + `\n\nSECTION:\n${partialChunks[i]}`;

      try {
        const mapRes = await callProvider(settings.activeModel, RESEARCH_SYSTEM_PROMPT, mapPrompt, null, 1, 2000);
        partialSummaries.push(mapRes.text);
      } catch (err) {
        console.warn('[Mofie error] map phase:', err);
        partialSummaries.push(`(Section ${i+1} could not be summarized)`);
      }
      await new Promise(r => setTimeout(r, 1000));
    }
    text = "Here are sequential summaries of the document:\n\n" + partialSummaries.join('\n\n---\n\n');
  }

  const templates = {
    summary: SUMMARY_WITH_QUESTIONS_PROMPT,
    terms:   TERMS_PROMPT,
    quiz:    QUIZ_PROMPT,
  };
  const labels = { summary: 'Summarizing', terms: 'Extracting terms', quiz: 'Creating quiz' };
  const userPrompt = templates[mode].replace('{title}', docName).replace('{context}', text);

  addMessage('user', `${labels[mode]}: ${docName}`);
  const thinkingBubble = addMessage('assistant', '', { isThinking: true });

  currentAbortController = new AbortController();
  setRunningState(true, `${labels[mode]}...`);

  try {
    const res = await callProvider(
      settings.activeModel, RESEARCH_SYSTEM_PROMPT, userPrompt,
      currentAbortController.signal, 1, mode === 'summary' ? 4000 : 4096
    );
    thinkingBubble.remove();
    addMessage('assistant', res.text, { markdown: true });
  } catch (e) {
    thinkingBubble.remove();
    if (e.name === 'AbortError' || e.message === 'AbortError') {
      addMessage('assistant', '*Activity stopped by user.*');
    } else {
      addMessage('assistant', `**Oops!** ${esc(friendlyError(e))}`);
    }
  } finally {
    currentAbortController = null;
    setRunningState(false);
  }
}

/* ============================================================ Query classification */
function detectWholeTopic(query) {
  const q = query.toLowerCase().trim();
  if (!q) return false;
  if (/^(hi|hello|hey|yo|sup|thanks|thank you|ok|okay|bye)[!.?]*$/.test(q)) return false;

  const explicit = [
    /(whole|entire|full|complete)\s+(topic|section|chapter|part|thing)/,
    /(print|show|display|give|list)\s+(me\s+)?(the\s+)?(whole|entire|full|all|everything)/,
    /(everything|all)\s+about/,
    /tell\s+me\s+(all|everything)\s+about/,
    /(teach|explain)\s+(me\s+)?(the\s+)?(whole|entire|full)/,
    /\bprint\b.*\btopic\b/,
    /^tell\s+me\s+about\b/,
  ];
  if (explicit.some(p => p.test(q))) return true;

  const words = q.replace(/[?.!]/g, '').split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 5) return false;
  const questionWord = /^(what|who|when|where|why|how|is|are|was|were|do|does|did|can|could|should|would|will|tell|explain|define|describe)\b/;
  if (questionWord.test(q)) return false;
  if (q.includes('?')) return false;
  return true;
}

/* ============================================================ Main Ask */
/* ============================================================ Main Ask */
function buildLocalContext(local) {
  return local.map((d, i) => `[DOC ${i+1}] ${d.source} | page ${d.page || '?'}\n${d.text}`).join('\n\n---\n\n');
}

async function ask(query) {
  if (!query.trim()) return;
  if (!db) return;

  // If images are selected, route to OCR
  if (selectedImages.length > 0) {
    return processImages(selectedImages, query);
  }

  const wholeTopic = detectWholeTopic(query);
  const teachMode = ui.teachMode;
  const docCount = await db.documents.count();

  addMessage('user', query);
  const thinkingBubble = addMessage('assistant', '', { isThinking: true });

  currentAbortController = new AbortController();

  try {
    // === GENERAL STUDY MODE (No documents uploaded) ===
    if (docCount === 0) {
      setRunningState(true, 'Mofie is thinking...');
      const prompt = GENERAL_STUDY_PROMPT.replace('{question}', query);

      const res = await callProvider(
        settings.activeModel,
        RESEARCH_SYSTEM_PROMPT,
        prompt,
        currentAbortController.signal,
        1,
        4096
      );

      thinkingBubble.remove();
      addMessage('assistant', res.text, { markdown: true });
      return;
    }

    // === DOCUMENT STUDY MODE ===
    setRunningState(true, 'Reading your notes...');

    const localResults = wholeTopic
      ? await retrieveLocal(query, 24, { broad: true })
      : await retrieveLocal(query, 10);
    const localContext = buildLocalContext(localResults);
    const hasLocal = !!localContext.trim();

    let finalAnswer = '';
    let sources = localResults.map(d => ({ title: `${d.source} (p.${d.page || '?'})`, url: '#' }));

    if (wholeTopic && hasLocal) {
      setRunningState(true, 'Reconstructing the topic...');
      const prompt = WHOLE_TOPIC_PROMPT.replace('{topic}', query).replace('{context}', localContext);
      const res = await callProvider(
        settings.activeModel, RESEARCH_SYSTEM_PROMPT, prompt,
        currentAbortController.signal, 1, 5000
      );
      finalAnswer = res.text;

    } else if (teachMode) {
      setRunningState(true, 'Preparing your lesson...');
      let webContext = '';
      const suffPrompt = LOCAL_ANALYST_PROMPT.replace('{context}', localContext || '(No relevant notes found)').replace('{question}', query);

      const suff = await callProvider(settings.activeModel, RESEARCH_SYSTEM_PROMPT, suffPrompt, currentAbortController.signal, 1, 4096, true);
      let suffData = { sufficient: false };
      try { suffData = JSON.parse(suff.text); } catch {}

      if (!suffData.sufficient) {
        setRunningState(true, 'Consulting the internet...');
        const webResults = await webSearch(query);
        if (webResults.length) {
          webContext = 'INTERNET REFERENCE:\n\n' + webResults.map(r => `[${r.title}] ${r.url}\n${r.text}`).join('\n\n---\n\n');
          sources = [...sources, ...webResults.map(r => ({ title: r.title, url: r.url }))];
        }
      }

      setRunningState(true, 'Teaching you now...');
      const prompt = TEACHER_PROMPT.replace('{question}', query).replace('{context}', localContext || '(No relevant notes found)').replace('{web}', webContext);
      const res = await callProvider(settings.activeModel, RESEARCH_SYSTEM_PROMPT, prompt, currentAbortController.signal, 1, 5000);
      finalAnswer = res.text;

    } else {
      setRunningState(true, 'Looking through your notes...');
      const localPrompt = LOCAL_ANALYST_PROMPT.replace('{context}', localContext || '(No relevant notes found)').replace('{question}', query);
      const localRes = await callProvider(settings.activeModel, RESEARCH_SYSTEM_PROMPT, localPrompt, currentAbortController.signal, 1, 4096, true);

      let localData = { sufficient: false, answer: '' };
      try { localData = JSON.parse(localRes.text); } catch {}

      if (!localData.sufficient) {
        setRunningState(true, 'Searching the internet...');
        const webResults = await webSearch(query);

        if (webResults.length) {
          setRunningState(true, 'Combining notes + internet...');
          const webContext = webResults.map(r => `[WEB] ${r.title} — ${r.url}\n${r.text}`).join('\n\n---\n\n');
          const hybridPrompt = HYBRID_ANALYST_PROMPT.replace('{local}', localContext || '(No relevant notes found)').replace('{web}', webContext).replace('{question}', query);
          const hybridRes = await callProvider(settings.activeModel, RESEARCH_SYSTEM_PROMPT, hybridPrompt, currentAbortController.signal, 1, 5000, true);

          let hybridData = { sufficient: true, answer: '' };
          try { hybridData = JSON.parse(hybridRes.text); } catch { hybridData.answer = hybridRes.text; }
          finalAnswer = hybridData.answer;
          sources = [...sources, ...webResults.map(r => ({ title: r.title, url: r.url }))];
        } else {
          const enhancedPrompt = ENHANCED_ANSWER_PROMPT.replace('{context}', localContext || '(No relevant notes found)').replace('{question}', query);
          const res = await callProvider(settings.activeModel, RESEARCH_SYSTEM_PROMPT, enhancedPrompt, currentAbortController.signal);
          finalAnswer = res.text;
        }
      } else {
        finalAnswer = localData.answer;
      }
    }

    thinkingBubble.remove();
    addMessage('assistant', finalAnswer, { markdown: true, sources });

  } catch (err) {
    thinkingBubble.remove();
    if (err.name === 'AbortError' || err.message === 'AbortError') {
      addMessage('assistant', '*Activity stopped by user.*');
    } else {
      addMessage('assistant', `**Oops!** ${esc(friendlyError(err))}`);
    }
  } finally {
    currentAbortController = null;
    setRunningState(false);
  }
}

/* ============================================================ file upload */
async function handleFile(file) {
  const ext = (file.name.toLowerCase().split('.').pop() || '');

  const isMedia = file.type.startsWith('image/') || file.type.startsWith('video/') || file.type.startsWith('audio/') || /\.(jpg|jpeg|png|gif|webp|mp4|mp3|wav|ogg|avi|mov|mkv)$/i.test(ext);
  if (isMedia) {
    addMessage('assistant', `**Unsupported file:** ${esc(file.name)}. Please use the camera button (📷) for images.`);
    return;
  }

  if (/\.(accdb|mdb)$/i.test(ext)) {
    addMessage('assistant', `**Unsupported file:** ${esc(file.name)}. Access databases cannot be read directly. Please export to Excel (.xlsx).`);
    return;
  }

  currentAbortController = new AbortController();
  setRunningState(true, `Uploading ${file.name}...`);

  try {
    let pages = 1;

    if (file.type === 'application/pdf' || ext === 'pdf') {
      if (!window.pdfjsLib) throw new Error('PDF library not loaded');
      const pdf = await window.pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
      pages = pdf.numPages;
      for (let i = 1; i <= pages; i++) {
        if (currentAbortController.signal.aborted) throw new Error('AbortError');
        setRunningState(true, `Reading page ${i}/${pages}...`);
        const page = await pdf.getPage(i);
        const text = (await page.getTextContent()).items.map(it => it.str).join(' ').trim();
        if (text) await addDocument(text, file.name, i);
      }
    }
    else if (ext === 'docx' || file.type.includes('wordprocessingml')) {
      if (!window.mammoth) throw new Error('DOCX library not loaded');
      setRunningState(true, `Reading ${file.name}...`);
      if (currentAbortController.signal.aborted) throw new Error('AbortError');

      const arrayBuffer = await file.arrayBuffer();
      const result = await window.mammoth.extractRawText({ arrayBuffer });
      const paragraphs = result.value.split(/\n\n+/).map(p => p.trim()).filter(Boolean);
      pages = Math.max(1, Math.ceil(paragraphs.length / 10));
      for (const p of paragraphs) {
        if (currentAbortController.signal.aborted) throw new Error('AbortError');
        await addDocument(p, file.name, '—');
      }
    }
    else if (ext === 'pptx') {
      setRunningState(true, `Unzipping PowerPoint ${file.name}...`);
      if (currentAbortController.signal.aborted) throw new Error('AbortError');
      const arrayBuffer = await file.arrayBuffer();
      const text = await extractPptxText(arrayBuffer);
      pages = text.split('[Slide').length - 1 || 1;
      if (currentAbortController.signal.aborted) throw new Error('AbortError');
      await addDocument(text, file.name, '—');
    }
    else if (ext === 'xlsx' || ext === 'xls') {
      setRunningState(true, `Reading Excel ${file.name}...`);
      if (currentAbortController.signal.aborted) throw new Error('AbortError');
      const arrayBuffer = await file.arrayBuffer();
      const text = await extractXlsxText(arrayBuffer);
      pages = text.split('[Sheet:').length - 1 || 1;
      if (currentAbortController.signal.aborted) throw new Error('AbortError');
      await addDocument(text, file.name, '—');
    }
    else {
      if (currentAbortController.signal.aborted) throw new Error('AbortError');
      const text = await file.text();
      await addDocument(text, file.name, '—');
    }

    const chunks = await db.docs.where('source').equals(file.name).count();
    await db.documents.put({ name: file.name, pages, chunks, uploadedAt: Date.now() });
    await updateDocCount();
    await renderDocsPanel();

    $('#inputError').classList.add('hidden');
    addMessage('assistant', `**${esc(file.name)}**`, { hideCopy: true });

  } catch (e) {
    if (e.message === 'AbortError' || e.name === 'AbortError') {
      addMessage('assistant', `*Upload stopped by user.*`);
    } else {
      addMessage('assistant', `**Failed to read file:** ${esc(friendlyError(e))}`);
    }
  } finally {
    currentAbortController = null;
    setRunningState(false);
  }
}

async function updateDocCount() {
  try {
    const c = await db.docs.count();
    const el = $('#docCount'); if (el) el.textContent = `${c} chunks indexed`;
  } catch {}
}

/* ============================================================ wire events */
function wireEvents() {
  on('#queryInput', 'focus', () => $('#inputContainer').classList.add('typing'));
  on('#queryInput', 'blur', () => $('#inputContainer').classList.remove('typing'));

  on('#modelDropdownBtn', 'click', (e) => {
    e.stopPropagation();
    $('#modelMenu').classList.toggle('hidden');
  });

  on('#modelMenu', 'click', (e) => {
    const btn = e.target.closest('button[data-model]');
    if (!btn) return;
    settings.activeModel = btn.dataset.model;
    updateModelUI();
    $('#modelMenu').classList.add('hidden');
  });

  on('#teachBtn', 'click', (e) => {
    e.stopPropagation();
    ui.teachMode = !ui.teachMode;
    setTeachUI();
    setRunningState(false);
  });

  document.addEventListener('click', () => {
    $('#modelMenu').classList.add('hidden');
    document.querySelectorAll('.menu-content').forEach(el => el.classList.add('hidden'));
  });

  on('#askBtn', 'click', () => {
    if (currentAbortController) {
      currentAbortController.abort();
      currentAbortController = null;
      setRunningState(false);
    } else {
      const q = $('#queryInput').value;
      if (q.trim() || selectedImages.length > 0) {
        ask(q);
        $('#queryInput').value = '';
      }
    }
  });

  on('#queryInput', 'keydown', e => {
    if (e.key === 'Enter' && !currentAbortController) {
      e.preventDefault();
      $('#askBtn')?.click();
    }
  });

  on('#clearBtn', 'click', async () => {
    const chat = $('#chatWindow'); if (chat) chat.innerHTML = '';
    $('#emptyState').classList.remove('hidden');
    if (currentAbortController) currentAbortController.abort();
    currentAbortController = null;
    selectedImages = [];
    updateImagePreview();
    setRunningState(false);
  });

  on('#wipeBtn', 'click', wipeData);

  on('#fileInput', 'change', async e => {
    for (const f of e.target.files) await handleFile(f);
    e.target.value = '';
  });

  on('#imageInput', 'change', e => {
    const files = Array.from(e.target.files);
    if (files.length > 5) {
      alert("You can only select up to 5 images at a time.");
    }
    // Take up to 5, add to currently selected
    selectedImages = [...selectedImages, ...files].slice(0, 5);
    updateImagePreview();
    e.target.value = ''; // Reset input
  });

  on('#docsPanel', 'click', async (e) => {
    e.stopPropagation();
    if (e.target.classList.contains('menu-trigger')) {
      const menu = e.target.nextElementSibling;
      document.querySelectorAll('.menu-content').forEach(el => {
        if (el !== menu) el.classList.add('hidden');
      });
      menu.classList.toggle('hidden');
      return;
    }

    const btn = e.target.closest('button[data-action]');
    if (!btn) return;

    const action = btn.dataset.action;
    const docName = btn.dataset.doc;
    btn.closest('.menu-content').classList.add('hidden');

    if (action === 'remove') return removeDoc(docName);
    await runStudyTool(docName, action);
  });
}

/* ============================================================ boot */
async function boot() {
  // Ensure splash shows for at least ~1.2s (feels premium, not flashy)
  const minSplash = new Promise(r => setTimeout(r, 1200));

  try {
    const deps = await loadAllDeps();

    if (!deps.dexieOk) {
      console.error("Dexie failed to load. Cannot initialize database.");
      return;
    }

    db = new Dexie('MofieAI-v2');
    db.version(3).stores({
      docs:      '++id, source, page',
      settings:  'key',
      documents: 'name'
    });

    try {
      const saved = await db.settings.get('main');
      if (saved?.value) {
        delete saved.value.keys;
        settings = { ...settings, ...saved.value };
        await db.settings.put({ key: 'main', value: settings });
      } else {
        await db.settings.put({ key: 'main', value: settings });
      }
    } catch (e) { console.warn(e); }

    updateModelUI();
    setTeachUI();
    wireEvents();
    await updateDocCount();
    await renderDocsPanel();

    initEmbedderWorker();

   if ('serviceWorker' in navigator) {
  try {
    const reg = await navigator.serviceWorker.register('./sw.js', {
      updateViaCache: 'none'                  // don't trust the HTTP cache for sw.js
    });

    // Check for an updated sw.js on every boot
    reg.update().catch(() => {});

    // Re-check whenever the user returns to the tab (e.g. switching back to Spck)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });

    // And once a minute while open — catches edits made while you're watching the preview
    setInterval(() => reg.update().catch(() => {}), 60_000);

    // When a new SW takes over, reload once so the page uses the fresh files
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded) return;
      reloaded = true;
      location.reload();
    });

    console.log('Service Worker Registered');
  } catch (err) {
    console.warn('Service Worker registration failed:', err);
  }
}
  } catch (e) {
    console.error('Boot error:', e);
  } finally {
    await minSplash;
    const splash = document.getElementById('splashScreen');
    if (splash) {
      splash.classList.add('hidden');
      setTimeout(() => splash.remove(), 800);
    }
  }
}

boot();