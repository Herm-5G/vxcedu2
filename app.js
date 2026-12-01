/* ============================================================
   Mofie — Study AI (Teacher Edition) - FINAL COMPLETE
   ============================================================ */

const AI_NAME = 'Mofie';

const DEFAULT_MODELS = {
  groq:   'openai/gpt-oss-120b',
  gemini: 'gemini-3.8-flash',
};

const SUMMARY_MAX_CHARS = 60000;
let db = null;
let worker = null;
let workerReady = false;
let currentAbortController = null;
let embedResolvers = new Map();
let embedIdCounter = 0;

let settings = {
  models: { ...DEFAULT_MODELS },
  activeModel: 'groq',
};

const ui = { teachMode: false };
const MODEL_MAP = { groq: 'mofie', gemini: 'beta' };

/* ============================================================ helpers */
const $  = (s) => document.querySelector(s);
const on = (sel, ev, fn) => { const el = $(sel); if (el) el.addEventListener(ev, fn); };
const esc = (s = '') => String(s).replace(/[&<>"']/g, c => ({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
}[c]));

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
  const [pdfOk, dexieOk, markedOk, mammothOk, purifyOk, hljsOk, jszipOk, xlsxOk] = await Promise.all([
    loadDep('pdfjsLib', ['https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js']),
    loadDep('Dexie',    ['https://cdn.jsdelivr.net/npm/dexie@4.0.8/dist/dexie.min.js']),
    loadDep('marked',   ['https://cdn.jsdelivr.net/npm/marked@12/marked.min.js']),
    loadDep('mammoth',  ['https://cdn.jsdelivr.net/npm/mammoth@1.7.2/mammoth.browser.min.js']),
    loadDep('DOMPurify',['https://cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js']),
    loadDep('hljs',     ['https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js']),
    loadDep('JSZip',    ['https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js']),
    loadDep('XLSX',     ['https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js'])
  ]);

  if (pdfOk && window.pdfjsLib?.GlobalWorkerOptions) {
    try {
      pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
    } catch (e) { console.warn(e); }
  }
  return { pdfOk, dexieOk, markedOk, mammothOk, purifyOk, hljsOk, jszipOk, xlsxOk };
}

// Initialize Embedder in a Web Worker to prevent UI freezing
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
const RESEARCH_SYSTEM_PROMPT = `You are Mofie, a rigorous, warm, expert study assistant.
You help students deeply understand their own notes. You explain like a patient teacher,
break big ideas into small steps, and use real-life analogies.
Never fabricate facts about the student's notes. General knowledge is allowed only when clearly marked "(extra)".`;

const ENHANCED_ANSWER_PROMPT = `You are Mofie, a smart study assistant.

The student asked: "{question}"

CONTEXT FROM THEIR NOTES (retrieved; may include multiple chunks, possibly overlapping):
{context}

Instructions:
1. Understand what the student is truly asking.
2. Answer PRIMARILY from the notes above. When useful, quote short phrases directly from the notes.
3. Then apply your intelligence to explain fully: break it into logical steps, give real-life examples/analogies, and connect ideas. Assume the reader has zero background.
4. If the notes are incomplete, say so honestly, and add the missing explanation clearly marked as "(extra)". You may use reliable general knowledge for that extra part only.
5. Use short headings and bullet points. Bold key terms.
6. End with:
   ## Check Yourself
   2–3 quick questions with answers hidden in <details><summary>Show answer</summary>...</details>.
   ## Keep Going
   2–3 related topics from the notes the student could study next.
7. Never claim "your notes say X" unless X is actually in the context above.`;

const TEACHER_PROMPT = `You are Mofie, a warm, patient, expert teacher who makes any student understand — even a total beginner.

The student asked: "{question}"

STUDENT'S NOTES (source of truth):
{context}

{web}

Teaching rules (follow strictly, in order):
1. **Plain-language opener:** one sentence explaining it like to a curious 10-year-old.
2. **Why it matters:** one short line about why this is useful in real life.
3. **Break it into small steps.** For each step:
   - Use a short bold subheading.
   - Explain in 1–3 sentences with a real-life analogy (everyday object or experience).
   - If the notes give a definition, list, or example — quote or paraphrase them directly.
4. **Worked example:** one concrete scenario walking through it.
5. Only if the notes are missing key pieces, add them under a clearly-marked "(extra)" block.
6. Finish with:
   ## Check Yourself
   3 questions with answers hidden in <details><summary>Show answer</summary>...</details>.
   ## Memory Hook
   A mnemonic, rhyme, acronym, or one-line "rule of thumb".
   ## A Step Further
   One easy next topic from the notes.
7. Tone: patient, encouraging, no unexplained jargon. Never say "as you know".`;

const WHOLE_TOPIC_PROMPT = `You are Mofie. The student wants the WHOLE topic on: "{topic}"

EXCERPTS FROM THEIR NOTES (all chunks related to this topic, may overlap):
{context}

Instructions:
1. Reconstruct the FULL topic from these excerpts. DO NOT summarize or shorten — reproduce the content faithfully in a clean, organized form.
2. Group the content under clear headings/subheadings derived from the notes.
3. Preserve definitions, lists, numbers, examples, and details exactly as in the notes.
4. Merge duplicates without dropping distinct points.
5. If the notes are genuinely incomplete on a key sub-point, you may add a short "(extra)" clarification.
6. End with:
   ## Quick Recap
   5 crisp bullets.
   ## Suggested Questions
   6–8 questions a teacher might ask on this topic (mix of recall, understanding, and application).`;

const SUMMARY_WITH_QUESTIONS_PROMPT = `You are Mofie. Summarize the DOCUMENT below, then suggest study questions.

DOCUMENT: {title}
CONTENT: {context}

Output Markdown with exactly this structure:

## One-Line Summary
(one sentence)

## What This Document Is About
(2–4 sentences)

## Key Points
- bullet
- bullet
(6–10 bullets)

## Key Terms
**Term** — plain-English definition (one line each)

## How to Remember This
(a short mnemonic, structure, or mental model)

## Suggested Questions To Test Yourself
1. **Question** — what it tests (recall / understanding / apply)
2. …
(8 questions, escalating difficulty)

## Want to Learn a Specific Part?
(3–5 sub-topics from this document the student can ask to be taught in depth)`;

const LOCAL_ANALYST_PROMPT = `You are Mofie, a brilliant study assistant.
The student asked: {question}

THEIR NOTES (relevant chunks):
{context}

Task:
1. Decide if the notes contain ENOUGH information to substantially answer the question.
2. Output your response in JSON format ONLY.
3. If NOT ENOUGH, set "sufficient" to false.
4. If ENOUGH, set "sufficient" to true, and put your full, clear answer in the "answer" field. Briefly quote the notes when useful. You may add light clarification/analogy, but never fabricate facts about the notes. Structure with short headings or bullets, ending with "## Check Yourself" and 2–3 quick questions, answers hidden in <details><summary>Show answer</summary>…</details>.

Expected JSON format:
{
  "sufficient": true,
  "answer": "Your detailed answer here..."
}`;

const HYBRID_ANALYST_PROMPT = `You are Mofie, a research assistant.
The student asked: "{question}"

THEIR NOTES (may be partial or empty):
{local}

INTERNET SEARCH RESULTS:
{web}

Task:
Produce a clear, educational answer. Output in JSON format ONLY.
Set "sufficient" to true. Put your answer in the "answer" field with EXACTLY these headings inside the string:

## From Your Notes
(What the notes say. If nothing relevant: "Nothing specific found in your notes.")

## From the Internet
(A simple, structured explanation using the web results. Examples + analogies welcome.)

## Combined Answer
(The student's actual answer, blending both sources, broken into small steps.)

## Check Yourself
2–3 quick questions with <details><summary>Show answer</summary>…</details>.

Expected JSON format:
{
  "sufficient": true,
  "answer": "..."
}`;

const TERMS_PROMPT = `You are Mofie. Extract key terms from the DOCUMENT below.
DOCUMENT: {title}
CONTENT: {context}

Output Markdown:
## Key Terms
**Term** — plain-English definition.`;

const QUIZ_PROMPT = `You are Mofie. Create practice questions from the DOCUMENT below.
DOCUMENT: {title}
CONTENT: {context}

Output Markdown:
## Practice Quiz
1. Question text…
   <details><summary>Show answer</summary>Answer text</details>`;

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
      const rawHtml = window.marked.parse(content);
      div.innerHTML = window.DOMPurify ? window.DOMPurify.sanitize(rawHtml) : rawHtml;
      
      // Apply Highlight.js to code blocks
      div.querySelectorAll('pre code').forEach((block) => {
        if (window.hljs) window.hljs.highlightElement(block);
      });
    } catch { div.textContent = content; }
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
  
  settings = {
    models: { ...DEFAULT_MODELS },
    activeModel: 'groq',
  };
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
    // Use Web Worker for embedding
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
  if (!model) throw new Error(`No model configured for ${name}`);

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
      const msg =
        (typeof data?.error === 'string' && data.error) ||
        data?.error?.message ||
        data?.message ||
        (raw && !raw.trim().startsWith('<') ? raw.slice(0, 200) : null) ||
        `HTTP ${res.status}`;
      throw new Error(msg);
    }

    if (name === 'gemini') {
      const text = (data.candidates?.[0]?.content?.parts || [])
        .map(p => p?.text || '').join('');
      if (!text) throw new Error('Empty response from Gemini');
      return { text, model };
    }

    const text = data.choices?.[0]?.message?.content || '';
    if (!text) throw new Error('Empty response from Groq');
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
      if (/401|403|api.?key|unauthor|not set on worker|invalid provider|400/i.test(msg)) throw e;
      const transient = /429|rate.?limit|too many|50\d|network|failed to fetch/i.test(msg);
      if (!transient && i >= 1) throw e;
      await new Promise(r => setTimeout(r, 800 * (i + 1)));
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

/* ============================================================ Study Tools */
async function runStudyTool(docName, mode) {
  const chunks = await db.docs.where('source').equals(docName).toArray();
  if (!chunks.length) return;
  chunks.sort((a, b) => (parseInt(a.page) || 0) - (parseInt(b.page) || 0));

  let text = chunks.map(c => c.text).join('\n\n');
  
  // Map-Reduce for long docs
  if (text.length > SUMMARY_MAX_CHARS) {
    setRunningState(true, 'Document is large, summarizing in stages...');
    const partialChunks = [];
    for (let i = 0; i < text.length; i += SUMMARY_MAX_CHARS) {
      partialChunks.push(text.slice(i, i + SUMMARY_MAX_CHARS));
    }
    
    const partialSummaries = [];
    for (let i = 0; i < partialChunks.length; i++) {
      setRunningState(true, `Summarizing part ${i+1}/${partialChunks.length}...`);
      const mapPrompt = `Summarize this section of "${docName}" in detail:\n\n${partialChunks[i]}`;
      const mapRes = await callProvider(settings.activeModel, RESEARCH_SYSTEM_PROMPT, mapPrompt, null, 1, 2000);
      partialSummaries.push(mapRes.text);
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
      currentAbortController.signal, 1, mode === 'summary' ? 6000 : 4096
    );
    thinkingBubble.remove();
    addMessage('assistant', res.text, { markdown: true });
  } catch (e) {
    thinkingBubble.remove();
    if (e.name === 'AbortError') addMessage('assistant', '*Activity stopped by user.*');
    else addMessage('assistant', `**Oops!** I had trouble doing that: ${esc(e.message)}`);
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
function buildLocalContext(local) {
  return local.map((d, i) => `[DOC ${i+1}] ${d.source} | page ${d.page || '?'}\n${d.text}`).join('\n\n---\n\n');
}

async function ask(query) {
  if (!query.trim()) return;
  if (!db) return;

  const docCount = await db.documents.count();
  if (docCount === 0) {
    const err = $('#inputError');
    if (err) {
      err.textContent = 'Please upload a document first.';
      err.classList.remove('hidden');
      setTimeout(() => err.classList.add('hidden'), 3000);
    }
    return;
  }

  addMessage('user', query);
  const thinkingBubble = addMessage('assistant', '', { isThinking: true });

  currentAbortController = new AbortController();
  setRunningState(true, 'Reading your notes...');

  try {
    const wholeTopic = detectWholeTopic(query);
    const teachMode = ui.teachMode;

    const localResults = wholeTopic
      ? await retrieveLocal(query, 24, { broad: true })
      : await retrieveLocal(query, 10);
    const localContext = buildLocalContext(localResults);
    const hasLocal = !!localContext.trim();

    let finalAnswer = '';
    let sources = localResults.map(d => ({ title: `${d.source} (p.${d.page || '?'})`, url: '#' }));

    if (wholeTopic && hasLocal) {
      setRunningState(true, 'Reconstructing the topic...');
      const prompt = WHOLE_TOPIC_PROMPT
        .replace('{topic}', query)
        .replace('{context}', localContext);
      const res = await callProvider(
        settings.activeModel, RESEARCH_SYSTEM_PROMPT, prompt,
        currentAbortController.signal, 1, 6000
      );
      finalAnswer = res.text;

    } else if (teachMode) {
      setRunningState(true, 'Preparing your lesson...');

      let webContext = '';
      const suffPrompt = LOCAL_ANALYST_PROMPT
        .replace('{context}', localContext || '(No relevant notes found)')
        .replace('{question}', query);
      
      const suff = await callProvider(
        settings.activeModel, RESEARCH_SYSTEM_PROMPT, suffPrompt,
        currentAbortController.signal, 1, 4096, true
      );

      let suffData = { sufficient: false };
      try { suffData = JSON.parse(suff.text); } catch {}

      if (!suffData.sufficient) {
        setRunningState(true, 'Consulting the internet...');
        const webResults = await webSearch(query);
        if (webResults.length) {
          webContext = 'INTERNET REFERENCE (use ONLY as "(extra)"):\n\n' +
            webResults.map(r => `[${r.title}] ${r.url}\n${r.text}`).join('\n\n---\n\n');
          sources = [...sources, ...webResults.map(r => ({ title: r.title, url: r.url }))];
        }
      }

      setRunningState(true, 'Teaching you now...');
      const prompt = TEACHER_PROMPT
        .replace('{question}', query)
        .replace('{context}', localContext || '(No relevant notes found)')
        .replace('{web}', webContext);
      const res = await callProvider(
        settings.activeModel, RESEARCH_SYSTEM_PROMPT, prompt,
        currentAbortController.signal, 1, 5000
      );
      finalAnswer = res.text;

    } else {
      setRunningState(true, 'Looking through your notes...');
      const localPrompt = LOCAL_ANALYST_PROMPT
        .replace('{context}', localContext || '(No relevant notes found)')
        .replace('{question}', query);
      
      const localRes = await callProvider(
        settings.activeModel, RESEARCH_SYSTEM_PROMPT, localPrompt,
        currentAbortController.signal, 1, 4096, true
      );

      let localData = { sufficient: false, answer: '' };
      try { localData = JSON.parse(localRes.text); } catch {}

      if (!localData.sufficient) {
        setRunningState(true, 'Searching the internet...');
        const webResults = await webSearch(query);

        if (webResults.length) {
          setRunningState(true, 'Combining notes + internet...');
          const webContext = webResults.map(r => `[WEB] ${r.title} — ${r.url}\n${r.text}`).join('\n\n---\n\n');
          const hybridPrompt = HYBRID_ANALYST_PROMPT
            .replace('{local}', localContext || '(No relevant notes found)')
            .replace('{web}', webContext)
            .replace('{question}', query);
          
          const hybridRes = await callProvider(
            settings.activeModel, RESEARCH_SYSTEM_PROMPT, hybridPrompt,
            currentAbortController.signal, 1, 5000, true
          );
          
          let hybridData = { sufficient: true, answer: '' };
          try { hybridData = JSON.parse(hybridRes.text); } catch { hybridData.answer = hybridRes.text; }
          
          finalAnswer = hybridData.answer;
          sources = [...sources, ...webResults.map(r => ({ title: r.title, url: r.url }))];
        } else {
          const enhancedPrompt = ENHANCED_ANSWER_PROMPT
            .replace('{context}', localContext || '(No relevant notes found)')
            .replace('{question}', query);
          const res = await callProvider(
            settings.activeModel, RESEARCH_SYSTEM_PROMPT, enhancedPrompt,
            currentAbortController.signal
          );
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
    if (err.name === 'AbortError') {
      addMessage('assistant', '*Activity stopped by user.*');
    } else {
      addMessage('assistant', `**Oops!** I encountered an error while thinking: ${esc(err.message)}`);
    }
  } finally {
    currentAbortController = null;
    setRunningState(false);
  }
}

/* ============================================================ file upload */
async function handleFile(file) {
  const ext = (file.name.toLowerCase().split('.').pop() || '');
  
  // 1. Reject Images, Videos, and Audio
  const isMedia = file.type.startsWith('image/') || 
                  file.type.startsWith('video/') || 
                  file.type.startsWith('audio/') ||
                  /\.(jpg|jpeg|png|gif|webp|mp4|mp3|wav|ogg|avi|mov|mkv)$/i.test(ext);
                  
  if (isMedia) {
    addMessage('assistant', `**Unsupported file:** ${esc(file.name)}. Images, videos, and audio files are not supported.`);
    return;
  }

  // 2. Reject Access Databases
  if (/\.(accdb|mdb)$/i.test(ext)) {
    addMessage('assistant', `**Unsupported file:** ${esc(file.name)}. Access databases cannot be read directly in the browser. Please export your tables to Excel (.xlsx) or CSV and upload that instead.`);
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
      // Accept ALL other text-based files
      if (currentAbortController.signal.aborted) throw new Error('AbortError');
      const text = await file.text();
      await addDocument(text, file.name, '—');
    }

    const chunks = await db.docs.where('source').equals(file.name).count();
    await db.documents.put({ name: file.name, pages, chunks, uploadedAt: Date.now() });
    await updateDocCount();
    await renderDocsPanel();

    $('#inputError').classList.add('hidden');
    addMessage('assistant', `**${esc(file.name)}** indexed — ${chunks} chunks, ${pages} pages/slides/sheets.\n\nOpen the ⋮ menu on the document to run **Full Summary + Questions**, **Key Terms**, or **Practice Quiz**.`);

  } catch (e) {
    if (e.message === 'AbortError' || e.name === 'AbortError') {
      addMessage('assistant', `*Upload stopped by user.*`);
    } else {
      addMessage('assistant', `**Failed to read file:** ${esc(e.message)}`);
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
      if (q.trim()) {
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
    setRunningState(false);
  });

  on('#wipeBtn', 'click', wipeData);

  on('#fileInput', 'change', async e => {
    for (const f of e.target.files) await handleFile(f);
    e.target.value = '';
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
  
  // Initialize Embedding Web Worker
  initEmbedderWorker();
}

boot();