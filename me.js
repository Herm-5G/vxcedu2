/* ============================================================================
   me.js — Mofie Learning Engine
   Learner model · AI quizzes · auto-marking · SRS · mastery · progress · exports.
   Depends on window.App (from fam.js).
   ============================================================================ */

window.ME = (() => {
  let db = null;
  const bind = (database) => { db = database; };

  function extendSchema(database) {
    database.version(2).stores({
      docs: '++id, source, page', documents: 'name, uploadedAt', settings: 'key',
      concepts: 'id, name, subject, difficulty',
      mastery: '++id, concept, level, attempts, correct, updated',
      cards: '++id, concept, front, back, due, interval, ease, reps',
      mistakes: '++id, concept, question, wrongAnswer, correctAnswer, ts',
      sessions: '++id, topic, ts, score, total, mode',
      quizzes: '++id, ts, topic, score, total, data',
    });
  }

  /* ── JSON helpers ── */
  function parseJSON(raw) {
    let s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) s = s.slice(a, b + 1);
    return JSON.parse(s);
  }
  const now = () => Date.now();

  /* ── Concept extraction (post-answer, background) ── */
  const EXTRACT_PROMPT = `Extract structured learning data from this exchange. Return ONLY valid JSON.
{"concepts":[{"name":"2-4 words","difficulty":"easy|medium|hard","prerequisites":["..."]}],"cards":[{"front":"...","back":"...","concept":"..."}]}
Rules: concepts must be specific (not "math"). cards are recall prompts, one fact each. Never invent — only what the answer actually teaches.`;
  async function onAnswer(query, answer) {
    if (!db) return;
    try {
      const userPrompt = `Student asked: "${String(query).slice(0, 400)}"\n\nMofie answered: "${String(answer).slice(0, 3000)}"`;
      const { text } = await App.callProvider(App.settings.activeModel, EXTRACT_PROMPT, userPrompt, null, 0, 800, true);
      const data = parseJSON(text);
      if (Array.isArray(data.concepts)) {
        for (const c of data.concepts.slice(0, 6)) {
          if (!c.name || String(c.name).length < 2) continue;
          const id = String(c.name).toLowerCase().trim();
          const existing = await db.concepts.get(id);
          if (!existing) await db.concepts.put({ id, name: c.name, difficulty: c.difficulty || 'medium', subject: '', prerequisites: c.prerequisites || [], created: now() });
        }
      }
      if (Array.isArray(data.cards)) {
        for (const c of data.cards.slice(0, 6)) {
          if (!c.front || !c.back) continue;
          await db.cards.add({ concept: c.concept || '', front: c.front, back: c.back, due: now(), interval: 0, ease: 2.5, reps: 0 });
        }
      }
    } catch {}
  }

  /* ── Mastery (EMA, difficulty-weighted) ── */
  async function recordMastery(concept, correct, difficulty) {
    if (!db || !concept) return;
    const weight = difficulty === 'hard' ? 1.4 : difficulty === 'easy' ? 0.7 : 1;
    const delta = (correct ? 8 : -6) * weight;
    const existing = await db.mastery.where('concept').equals(concept).first();
    if (existing) {
      const level = Math.max(0, Math.min(100, (existing.level || 0) + delta));
      await db.mastery.update(existing.id, { level, attempts: (existing.attempts || 0) + 1, correct: (existing.correct || 0) + (correct ? 1 : 0), updated: now() });
    } else {
      await db.mastery.add({ concept, level: Math.max(0, Math.min(100, correct ? 8 : 0)), attempts: 1, correct: correct ? 1 : 0, updated: now() });
    }
  }

  /* ── SRS (SM-2) ── */
  async function addCard({ front, back, concept }) {
    if (!db || !front || !back) return;
    await db.cards.add({ concept: concept || '', front, back, due: now() + 24 * 3600 * 1000, interval: 1, ease: 2.5, reps: 0 });
  }
  async function scheduleCard(card, rating) {
    const r = rating === 'again' ? 0 : rating === 'hard' ? 3 : rating === 'good' ? 4 : 5;
    let ease = card.ease || 2.5, interval = card.interval || 0, reps = card.reps || 0;
    if (r < 3) { reps = 0; interval = 1; ease = Math.max(1.3, ease - 0.2); }
    else {
      reps += 1;
      ease = Math.max(1.3, ease + (0.1 - (5 - r) * 0.08));
      interval = reps === 1 ? 1 : reps === 2 ? 6 : Math.round(interval * ease);
    }
    await db.cards.update(card.id, { ease, interval, reps, due: now() + interval * 24 * 3600 * 1000 });
  }
  async function getDueCards(limit = 20) {
    if (!db) return [];
    const all = await db.cards.where('due').belowOrEqual(now()).toArray();
    return all.sort((a, b) => a.due - b.due).slice(0, limit);
  }
  async function addMistake({ concept, question, wrong, correct }) {
    if (!db) return;
    await db.mistakes.add({ concept, question, wrongAnswer: wrong, correctAnswer: correct, ts: now() });
  }

  /* ── Quiz engine ── */
  const QUIZ_SYSTEM = `You are a top exam setter for secondary and university levels. Generate multiple-choice questions at the requested difficulty. Return ONLY valid JSON.

Rules:
- Exactly 4 options per question (A, B, C, D). Exactly one correct.
- **Syllabus Target:** If a syllabus (e.g., UNEB, IGCSE) is specified, you MUST generate questions modeled exactly on actual past paper questions from that syllabus, spanning from 2010 up to the current year.
- Every wrong option must target a real misconception — never filler.
- Progress: recall → application → analysis.
- Math in $...$ inline or $$...$$ display.
- Use exam-style language.`;

  const quiz = { root: null, body: null, state: null, cssInjected: false };
  let quizGenerateController = null;

  function injectCSS() {
    if (quiz.cssInjected || document.getElementById('quiz-css')) return;
    quiz.cssInjected = true;
    const style = document.createElement('style');
    style.id = 'quiz-css';
    style.textContent = `
      .quiz-modal { position: fixed; inset: 0; background: rgba(0,0,0,.8); backdrop-filter: blur(4px); z-index: 9000; display: flex; align-items: center; justify-content: center; padding: 20px; animation: quizFadeIn 0.2s ease-out; }
      .quiz-modal.hidden { display: none; }
      @keyframes quizFadeIn { from { opacity: 0; } to { opacity: 1; } }
      @keyframes quizSlideUp { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
      .quiz-panel { background: var(--surface); border: 1px solid rgba(255,255,255,0.1); color: var(--text); width: 100%; max-width: 580px; max-height: 90dvh; overflow-y: auto; border-radius: 18px; padding: 24px; box-shadow: 0 20px 40px rgba(0,0,0,0.6); font-family: var(--font); animation: quizSlideUp 0.3s cubic-bezier(0.16, 1, 0.3, 1); scrollbar-width: thin; scrollbar-color: var(--border) transparent; }
      .quiz-panel::-webkit-scrollbar { width: 6px; }
      .quiz-panel::-webkit-scrollbar-thumb { background: var(--border); border-radius: 10px; }
      .quiz-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; border-bottom: 1px solid rgba(255,255,255,0.05); padding-bottom: 14px; }
      .quiz-title { font-size: 1.15rem; font-weight: 700; color: var(--text); letter-spacing: -0.01em; }
      .quiz-close { background: rgba(255,255,255,0.05); border: none; color: var(--muted); font-size: 1.4rem; cursor: pointer; padding: 4px 12px; line-height: 1; border-radius: 8px; transition: all .2s ease; }
      .quiz-close:hover { background: rgba(255,85,85,0.15); color: var(--danger); }
      .quiz-progress { font-size: 0.8rem; color: var(--muted); margin-bottom: 16px; display: flex; justify-content: space-between; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; }
      .quiz-stem { font-size: 1.05rem; line-height: 1.65; margin: 16px 0 20px; color: var(--text); font-weight: 500; }
      .quiz-options { display: flex; flex-direction: column; gap: 10px; }
      .quiz-option { display: flex; align-items: flex-start; gap: 14px; padding: 14px 18px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; color: var(--text); text-align: left; font-size: 0.95rem; cursor: pointer; transition: all 0.2s ease; font-family: var(--font); line-height: 1.5; }
      .quiz-option:hover:not(:disabled) { background: rgba(255,255,255,0.06); border-color: rgba(0,196,140,0.5); transform: translateY(-1px); }
      .quiz-option.correct { background: rgba(0,196,140,0.12); border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
      .quiz-option.wrong { background: rgba(255,85,85,0.12); border-color: var(--danger); box-shadow: 0 0 0 1px var(--danger) inset; }
      .quiz-option.dim { opacity: 0.4; pointer-events: none; }
      .opt-letter { font-weight: 800; min-width: 18px; color: var(--accent); flex-shrink: 0; font-size: 1rem; }
      .quiz-option.wrong .opt-letter { color: var(--danger); }
      .opt-text { flex: 1; word-break: break-word; }
      .quiz-feedback { margin-top: 18px; padding: 16px; background: rgba(255,255,255,0.03); border-radius: 12px; border: 1px solid rgba(255,255,255,0.08); animation: quizFadeIn 0.3s ease; }
      .quiz-feedback.hidden { display: none; }
      .fb-title { font-weight: 800; margin-bottom: 10px; font-size: 1.05rem; }
      .fb-title.ok { color: var(--accent); }
      .fb-title.bad { color: var(--danger); }
      .fb-why, .fb-misconception { margin: 8px 0; line-height: 1.6; font-size: 0.9rem; color: var(--text); }
      .fb-misconception { color: var(--warning); background: rgba(251, 191, 36, 0.1); padding: 10px; border-radius: 8px; border-left: 3px solid var(--warning); }
      .fb-actions { margin-top: 12px; }
      .quiz-actions { display: flex; gap: 12px; justify-content: flex-end; margin-top: 22px; flex-wrap: wrap; }
      .quiz-config label { display: block; margin-bottom: 16px; font-size: 0.85rem; font-weight: 600; color: var(--muted); letter-spacing: 0.02em; }
      .quiz-config input { display: block; width: 100%; margin-top: 8px; padding: 12px 14px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; color: var(--text); font-size: 0.95rem; font-family: var(--font); transition: all 0.2s ease; }
      .quiz-config input:focus { outline: none; border-color: var(--accent); background: rgba(0,196,140,0.05); }
      .custom-select-wrapper { position: relative; }
      .custom-select-trigger { display: flex; align-items: center; justify-content: space-between; width: 100%; margin-top: 8px; padding: 12px 14px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; color: var(--text); font-size: 0.95rem; font-family: var(--font); text-align: left; cursor: pointer; transition: all .2s ease; }
      .custom-select-trigger::after { content: '▾'; margin-left: 10px; color: var(--muted); font-size: 0.8rem; }
      .custom-select-trigger:hover { border-color: var(--accent); }
      .custom-select-options { position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 50; max-height: 240px; overflow-y: auto; background: #1a1a1f; border: 1px solid rgba(255,255,255,0.12); border-radius: 10px; box-shadow: 0 12px 28px rgba(0,0,0,0.5); padding: 4px; }
      .custom-select-options.hidden { display: none; }
      .custom-select-option { display: block; width: 100%; padding: 10px 12px; background: transparent; border: none; border-radius: 7px; color: var(--text); font-size: 0.9rem; font-family: var(--font); text-align: left; cursor: pointer; transition: all .15s ease; }
      .custom-select-option:hover { background: rgba(0,196,140,0.1); color: var(--accent); }
      .custom-select-option.selected { background: rgba(0,196,140,0.15); color: var(--accent); font-weight: 600; }
      .quiz-score { font-size: 3rem; font-weight: 800; line-height: 1; color: var(--text); letter-spacing: -0.03em; margin-bottom: 4px; }
      .quiz-pct { color: var(--accent); font-size: 1.2rem; font-weight: 700; margin: 0 0 16px; }
      .quiz-missed { padding-left: 20px; margin: 10px 0 16px; color: var(--text); }
      .quiz-missed li { margin: 6px 0; font-size: 0.9rem; }
      .quiz-missed li::marker { color: var(--warning); }
      .quiz-panel details summary { list-style: none; cursor: pointer; }
      .quiz-panel details summary::-webkit-details-marker { display: none; }
      .quiz-panel details summary::before { content: '▸ '; color: var(--muted); }
      .quiz-panel details[open] summary::before { content: '▾ '; color: var(--accent); }
      .quiz-panel .quiz-discuss-btn { background: transparent; border: 1px solid var(--border); color: var(--muted); padding: 8px 14px; border-radius: 8px; font-size: 0.8rem; font-weight: 600; cursor: pointer; font-family: var(--font); transition: all .2s ease; }
      .quiz-panel .quiz-discuss-btn:hover { border-color: var(--accent); color: var(--accent); background: rgba(0,196,140,0.05); }
      @media (max-width: 480px) { .quiz-panel { padding: 20px; border-radius: 16px; max-height: 95dvh; } .quiz-stem { font-size: 1rem; } .quiz-option { padding: 12px 14px; font-size: 0.9rem; } .quiz-score { font-size: 2.5rem; } }
    `;
    document.head.appendChild(style);
  }

  function buildModal() {
    if (quiz.root) return;
    injectCSS();
    const m = document.createElement('div');
    m.id = 'quizModal'; m.className = 'quiz-modal hidden';
    m.innerHTML = `<div class="quiz-panel"><div class="quiz-head"><div class="quiz-title" id="quizTitle">Practice Quiz</div><button class="quiz-close" id="quizClose" aria-label="Close">×</button></div><div id="quizBody"></div></div>`;
    document.body.appendChild(m);
    quiz.root = m; quiz.body = m.querySelector('#quizBody');
    m.querySelector('#quizClose').onclick = closeQuiz;
    m.addEventListener('click', e => { if (e.target === m) closeQuiz(); });
  }

  function renderInline(md) {
    try {
      const { html, stash } = App.renderMarkdownWithMath(md);
      let safe = window.DOMPurify ? window.DOMPurify.sanitize(html, { ADD_TAGS: ['span'], ADD_ATTR: ['class'] }) : App.esc(md);
      return safe.replace(/%%MATH(\d+)%%/g, (_, i) => stash[+i] ?? '');
    } catch { return App.esc(md); }
  }

  async function openQuiz(opts = {}) {
    buildModal();
    quiz.state = {
      status: 'config',
      opts: {
        topic: opts.topic || '',
        count: Number(opts.count) || 10,
        difficulty: opts.difficulty || 'medium',
        syllabus: opts.syllabus || '',
        concepts: opts.concepts || [],
      },
      questions: [], answers: [], current: 0, score: 0,
      currentAnswer: null, startedAt: 0,
    };
    quiz.root.classList.remove('hidden');
    render();
  }
  function closeQuiz() {
    if (quizGenerateController) { quizGenerateController.abort(); quizGenerateController = null; }
    if (quiz.root) quiz.root.classList.add('hidden');
  }

  function render() {
    if (!quiz.state) return;
    const s = quiz.state;
    if (s.status === 'config') renderConfig();
    else if (s.status === 'loading') renderLoading();
    else if (s.status === 'question') renderQuestion();
    else if (s.status === 'results') renderResults();
  }

  function renderConfig() {
    const s = quiz.state;
    const makeCustomSelect = (id, options, currentValue) => {
      const selectedOpt = options.find(o => o.value === currentValue) || options[0];
      return `
        <div class="custom-select-wrapper" id="${id}Wrapper">
          <button type="button" class="custom-select-trigger" id="${id}Trigger">${selectedOpt.label}</button>
          <div class="custom-select-options hidden" id="${id}Options">
            ${options.map(o => `<button type="button" class="custom-select-option ${o.value === currentValue ? 'selected' : ''}" data-val="${o.value}">${o.label}</button>`).join('')}
          </div>
        </div>`;
    };

    const countOptions = [
      { value: '5', label: '5 — quick' },
      { value: '10', label: '10 — standard' },
      { value: '15', label: '15 — deep' },
    ];
    const diffOptions = [
      { value: 'easy', label: 'Easy — foundations' },
      { value: 'medium', label: 'Medium — exam-style' },
      { value: 'hard', label: 'Hard — challenge' },
    ];
    const countries = App.COUNTRIES || {};
    const currentBoard = countries[App.countryCode]?.board || 'UNEB';
    const syllabusOptions = [
      { value: '', label: `Auto (${currentBoard})` },
      ...Object.values(countries).map(c => ({ value: c.board, label: `${c.board} — ${c.name}` })),
    ];

    quiz.body.innerHTML = `
      <div class="quiz-config">
        <label>Topic<input id="quizTopic" placeholder="e.g. Quadratic equations" value="${App.esc(s.opts.topic || '')}"></label>
        <label>Number of questions${makeCustomSelect('quizCount', countOptions, String(s.opts.count))}</label>
        <label>Difficulty${makeCustomSelect('quizDifficulty', diffOptions, s.opts.difficulty)}</label>
        <label>Syllabus (optional)${makeCustomSelect('quizSyllabus', syllabusOptions, s.opts.syllabus)}</label>
        <div class="quiz-actions">
          <button class="modal-btn cancel-btn" id="quizCancel">Cancel</button>
          <button class="modal-btn confirm-btn" id="quizStart">Start quiz</button>
        </div>
      </div>`;

    setupCustomSelect('quizCount', v => { s.opts.count = parseInt(v, 10); });
    setupCustomSelect('quizDifficulty', v => { s.opts.difficulty = v; });
    setupCustomSelect('quizSyllabus', v => { s.opts.syllabus = v; });

    quiz.body.querySelector('#quizCancel').onclick = closeQuiz;
    quiz.body.querySelector('#quizStart').onclick = () => {
      s.opts.topic = quiz.body.querySelector('#quizTopic').value.trim();
      if (!s.opts.topic && !s.opts.concepts?.length) { App.showToast('Please enter a topic', 'error'); return; }
      generate();
    };
  }

  function setupCustomSelect(id, onChange) {
    const wrap = quiz.body.querySelector(`#${id}Wrapper`);
    const trigger = quiz.body.querySelector(`#${id}Trigger`);
    const optionsContainer = quiz.body.querySelector(`#${id}Options`);

    trigger.onclick = (e) => {
      e.stopPropagation();
      quiz.body.querySelectorAll('.custom-select-options').forEach(el => {
        if (el !== optionsContainer) el.classList.add('hidden');
      });
      optionsContainer.classList.toggle('hidden');
    };

    optionsContainer.querySelectorAll('.custom-select-option').forEach(opt => {
      opt.onclick = (e) => {
        e.stopPropagation();
        const val = opt.dataset.val;
        trigger.textContent = opt.textContent.trim();
        optionsContainer.querySelectorAll('.custom-select-option').forEach(o => o.classList.remove('selected'));
        opt.classList.add('selected');
        optionsContainer.classList.add('hidden');
        onChange(val);
      };
    });
    void wrap;
  }

  // Single delegated listener — no per-render leaks
  document.addEventListener('click', e => {
    if (!e.target.closest('.custom-select-wrapper')) {
      document.querySelectorAll('.custom-select-options').forEach(el => el.classList.add('hidden'));
    }
  });

  function renderLoading() {
    quiz.body.innerHTML = `<div style="text-align:center;padding:32px 0"><div style="font-size:1.05rem;font-weight:600;margin-bottom:8px">Mofie is setting your questions…</div><div style="color:var(--muted);font-size:.9rem">Tailored to your level and syllabus</div></div>`;
  }

  async function generate() {
    const s = quiz.state;

    // Quota check — closes free-tier bypass on quiz generation
    if (App.consumeQuota) {
      const quota = await App.consumeQuota();
      if (!quota.allowed) {
        if (quota.paywall && App.showPaywall) App.showPaywall(quota.paywall);
        else if (quota.error) App.showToast(quota.error, 'error');
        return;
      }
    }

    if (quizGenerateController) quizGenerateController.abort();
    const ctrl = new AbortController();
    quizGenerateController = ctrl;
    const sig = ctrl.signal;

    s.status = 'loading'; render();

    const defaultCountry = App.COUNTRIES?.[App.countryCode] ||
      { board: 'UNEB', name: 'Uganda', boardFull: 'Uganda National Examinations Board', since: 2010 };
    let country = defaultCountry;
    if (s.opts.syllabus && s.opts.syllabus !== defaultCountry.board) {
      const match = Object.values(App.COUNTRIES || {}).find(c => c.board === s.opts.syllabus);
      if (match) country = match;
    }
    const level = App.LEVELS?.[App.educationLevel] || { label: 'O-Level', sub: 'S1–S4' };
    const board = s.opts.syllabus || country.board;
    const yearNow = new Date().getFullYear();
    const conceptsList = s.opts.concepts?.length ? `Weak concepts: ${s.opts.concepts.join(', ')}` : '';

    const enhancedSystem = QUIZ_SYSTEM + `\n\n## Active Syllabus Context (MANDATORY)
- **Level:** ${level.label} — ${level.sub}
- **Country:** ${country.name}
- **Board:** ${board} (${country.boardFull || ''})
- **Past-paper window:** ${country.since || 2010}–${yearNow}
- ALL questions MUST be drawn from, or closely modelled on, real ${board} past papers.
- Match ${board} question wording, mark allocation, and difficulty band for ${level.label}.`;

    const userPrompt = `Topic: ${s.opts.topic || 'recent study'}
Level: ${level.label}
Count: ${s.opts.count}
Difficulty: ${s.opts.difficulty}
Syllabus: ${board} — You MUST pull questions directly from actual ${board} past papers ${country.since || 2010}–${yearNow}. Use exact exam terminology and formats.
${conceptsList}

Return JSON: {"questions":[{"concept":"short concept name","difficulty":"easy|medium|hard","stem":"question text (markdown ok, $math$ ok)","options":["A) ...","B) ...","C) ...","D) ..."],"correct":"A|B|C|D","why":"2-4 sentence step-by-step explanation of the correct answer","misconception":"why the most tempting wrong answer looks right"}]}`;

    try {
      const { text } = await App.callProvider(App.settings.activeModel, enhancedSystem, userPrompt, sig, 1, 4096, true);
      if (ctrl !== quizGenerateController) return;
      const data = parseJSON(text);
      const qs = Array.isArray(data.questions)
        ? data.questions.filter(q => q.stem && Array.isArray(q.options) && q.options.length === 4 && /^[A-D]$/.test(q.correct))
        : [];
      if (!qs.length) throw new Error('AI returned no valid questions');
      s.questions = qs.slice(0, s.opts.count);
      s.current = 0; s.score = 0; s.answers = []; s.currentAnswer = null;
      s.startedAt = now();
      s.status = 'question'; render();
    } catch (e) {
      if (e.name === 'AbortError' || sig.aborted) return;
      s.status = 'config'; render();
      App.showToast('Could not generate quiz: ' + (e.message || 'try again'), 'error');
    } finally {
      if (ctrl === quizGenerateController) quizGenerateController = null;
    }
  }

  const stripPrefix = opt => String(opt).replace(/^[A-D][).]\s*/, '');

  function renderQuestion() {
    const s = quiz.state;
    const q = s.questions[s.current];
    if (!q) { s.status = 'results'; render(); return; }
    quiz.body.innerHTML = `
      <div class="quiz-progress"><span>Question ${s.current + 1} of ${s.questions.length}</span><span>Score ${s.score}</span></div>
      <div class="quiz-stem">${renderInline(q.stem)}</div>
      <div class="quiz-options">${q.options.map((opt, i) => `<button class="quiz-option" data-letter="${'ABCD'[i]}"><span class="opt-letter">${'ABCD'[i]}</span><span class="opt-text">${renderInline(stripPrefix(opt))}</span></button>`).join('')}</div>
      <div class="quiz-feedback hidden" id="quizFeedback"></div>
      <div class="quiz-actions"><button class="modal-btn cancel-btn" id="quizQuit">Quit</button><button class="modal-btn confirm-btn hidden" id="quizNext">Next</button></div>`;
    quiz.body.querySelectorAll('.quiz-option').forEach(b => { b.onclick = () => answer(b.dataset.letter); });
    quiz.body.querySelector('#quizQuit').onclick = () => { if (s.answers.length) finish(); else closeQuiz(); };
    quiz.body.querySelector('#quizNext').onclick = next;
  }

  function answer(letter) {
    const s = quiz.state;
    if (s.currentAnswer !== null) return;
    const q = s.questions[s.current];
    const correct = letter === q.correct;
    s.currentAnswer = { letter, correct };
    if (correct) s.score++;
    s.answers.push({ concept: q.concept, difficulty: q.difficulty, letter, correct, correctLetter: q.correct });
    quiz.body.querySelectorAll('.quiz-option').forEach(b => {
      b.disabled = true;
      const l = b.dataset.letter;
      if (l === q.correct) b.classList.add('correct');
      else if (l === letter) b.classList.add('wrong');
      else b.classList.add('dim');
    });
    const fb = quiz.body.querySelector('#quizFeedback');
    fb.classList.remove('hidden');
    fb.innerHTML = `<div class="fb-title ${correct ? 'ok' : 'bad'}">${correct ? '✓ Correct' : '✗ Not quite'}</div><div class="fb-why"><strong>Why:</strong> ${renderInline(q.why || '')}</div>${!correct && q.misconception ? `<div class="fb-misconception"><strong>Why "${letter}" is tempting:</strong> ${renderInline(q.misconception)}</div>` : ''}<div class="fb-actions"><button class="quiz-discuss-btn" id="quizDiscuss">Discuss in chat</button></div>`;
    fb.querySelector('#quizDiscuss').onclick = () => {
      closeQuiz();
      App.handleQuery(`I just answered "${letter}" but the correct answer is "${q.correct}" for: "${q.stem}". Explain why my choice was wrong and what I should have noticed.`);
    };
    const nx = quiz.body.querySelector('#quizNext');
    nx.classList.remove('hidden');
    nx.textContent = s.current + 1 === s.questions.length ? 'See results' : 'Next question';
    recordMastery(q.concept, correct, q.difficulty).catch(() => {});
    if (!correct) {
      addCard({ front: q.stem, back: q.why || q.correct, concept: q.concept }).catch(() => {});
      addMistake({ concept: q.concept, question: q.stem, wrong: letter, correct: q.correct }).catch(() => {});
    }
  }

  function next() {
    const s = quiz.state;
    s.current++;
    s.currentAnswer = null;
    if (s.current >= s.questions.length) { finish(); return; }
    renderQuestion();
  }

  async function finish() {
    const s = quiz.state;
    s.status = 'results';
    try { await db.sessions.add({ topic: s.opts.topic, ts: now(), score: s.score, total: s.questions.length, mode: 'quiz' }); } catch {}
    try { await db.quizzes.add({ ts: now(), topic: s.opts.topic, score: s.score, total: s.questions.length, data: s.answers }); } catch {}
    render();
  }

  function renderResults() {
    const s = quiz.state;
    const total = s.questions.length, pct = Math.round((s.score / total) * 100);
    const missed = s.answers.filter(a => !a.correct);
    const missedConcepts = [...new Set(missed.map(a => a.concept).filter(Boolean))];
    const verdict = pct >= 80 ? "Excellent — that concept is solid." : pct >= 50 ? "Decent. Review the missed ones." : "Needs work. Let's drill the basics.";
    quiz.body.innerHTML = `
      <div class="quiz-results">
        <div class="quiz-score">${s.score}/${total}</div>
        <div class="quiz-pct">${pct}%</div>
        <p style="color:#bbb">${App.esc(verdict)}</p>
        ${missedConcepts.length ? `<h3 style="margin-top:18px;font-size:1rem">Concepts to review</h3><ul class="quiz-missed">${missedConcepts.map(c => `<li>${App.esc(c)}</li>`).join('')}</ul>` : ''}
        ${missed.length ? `<details style="margin:10px 0"><summary style="cursor:pointer;color:#888;font-size:.9rem">See all missed questions (${missed.length})</summary><ol style="padding-left:22px;margin:10px 0;font-size:.88rem;color:#bbb">${missed.map(m => `<li>${App.esc(m.concept || 'Question')} — picked ${m.letter}, correct ${m.correctLetter}</li>`).join('')}</ol></details>` : ''}
        <div class="quiz-actions">
          ${missedConcepts.length ? `<button class="modal-btn confirm-btn" id="quizReview">Review missed (${missedConcepts.length})</button>` : ''}
          <button class="modal-btn confirm-btn" id="quizNew">New quiz</button>
          <button class="modal-btn cancel-btn" id="quizCloseResults">Back to chat</button>
        </div>
      </div>`;
    quiz.body.querySelector('#quizCloseResults').onclick = closeQuiz;
    quiz.body.querySelector('#quizNew').onclick = () => {
      quiz.state = { ...s, status: 'config', questions: [], answers: [], current: 0, score: 0, currentAnswer: null, startedAt: 0, opts: { ...s.opts, concepts: [] } };
      render();
    };
    const rev = quiz.body.querySelector('#quizReview');
    if (rev) rev.onclick = () => {
      quiz.state = { ...s, status: 'config', questions: [], answers: [], current: 0, score: 0, currentAnswer: null, startedAt: 0, opts: { ...s.opts, topic: `Review: ${missedConcepts.slice(0, 3).join(', ')}`, concepts: missedConcepts, count: Math.min(missedConcepts.length * 2, 10) } };
      render();
    };
    App.addMessage('assistant', `**Quiz complete — ${s.score}/${total} (${pct}%)**\n\n${missedConcepts.length ? `Missed: ${missedConcepts.map(c => `\`${c}\``).join(', ')}\n\n_I've added these to your review queue._` : '_Nothing missed. Excellent work._'}`, { hideCopy: true });
    App.pushHistory('assistant', `Took a ${total}-question quiz on ${s.opts.topic}: ${s.score}/${total}.`);
  }

  /* ── Progress dashboard ── */
  async function openProgress() {
    buildModal();
    quiz.root.classList.remove('hidden');
    quiz.body.innerHTML = `<div style="text-align:center;padding:32px 0">Loading progress…</div>`;
    const due = await getDueCards(50);
    const mastery = await db.mastery.toArray();
    const sessions = await db.sessions.orderBy('ts').reverse().limit(10).toArray();
    const strong = mastery.filter(m => m.level >= 70).sort((a, b) => b.level - a.level).slice(0, 5);
    const weak = mastery.filter(m => m.level < 40 && m.attempts > 0).sort((a, b) => a.level - b.level).slice(0, 5);
    const totalAttempts = mastery.reduce((s, m) => s + (m.attempts || 0), 0);
    const totalCorrect = mastery.reduce((s, m) => s + (m.correct || 0), 0);
    const accuracy = totalAttempts ? Math.round((totalCorrect / totalAttempts) * 100) : 0;
    quiz.body.innerHTML = `
      <div style="margin-bottom:16px"><div style="font-size:1.6rem;font-weight:800">Your progress</div><div style="color:#888;font-size:.9rem">${mastery.length} concepts tracked · ${accuracy}% overall accuracy</div></div>
      ${due.length ? `<div style="background:rgba(99,102,241,.15);border:1px solid rgba(99,102,241,.4);border-radius:10px;padding:14px;margin-bottom:14px"><strong>${due.length} card${due.length === 1 ? '' : 's'} due for review</strong><div style="margin-top:8px"><button class="modal-btn confirm-btn" id="startReview">Start review</button></div></div>` : ''}
      ${strong.length ? `<h3 style="font-size:.95rem;margin:14px 0 8px">Strong</h3><ul style="padding-left:20px;margin:0 0 12px">${strong.map(m => `<li style="margin:3px 0">${App.esc(m.concept)} — <span style="color:#34d399">${m.level}%</span></li>`).join('')}</ul>` : ''}
      ${weak.length ? `<h3 style="font-size:.95rem;margin:14px 0 8px">Needs work</h3><ul style="padding-left:20px;margin:0 0 12px">${weak.map(m => `<li style="margin:3px 0">${App.esc(m.concept)} — <span style="color:#fbbf24">${m.level}%</span></li>`).join('')}</ul>` : ''}
      ${sessions.length ? `<h3 style="font-size:.95rem;margin:14px 0 8px">Recent quizzes</h3><ul style="padding-left:20px;margin:0 0 12px">${sessions.map(x => `<li style="margin:3px 0;font-size:.88rem">${App.esc(x.topic || 'Quiz')} — <strong>${x.score}/${x.total}</strong> <span style="color:#888">(${new Date(x.ts).toLocaleDateString()})</span></li>`).join('')}</ul>` : ''}
      <div class="quiz-actions"><button class="modal-btn cancel-btn" id="progressClose">Close</button><button class="modal-btn confirm-btn" id="progressNewQuiz">New quiz</button></div>`;
    quiz.body.querySelector('#progressClose').onclick = closeQuiz;
    quiz.body.querySelector('#progressNewQuiz').onclick = () => openQuiz({});
    const review = quiz.body.querySelector('#startReview');
    if (review) review.onclick = () => startCardReview();
  }

  async function startCardReview() {
    const due = await getDueCards(20);
    if (!due.length) { App.showToast('Nothing due — come back later!', 'success'); closeQuiz(); return; }
    let i = 0;
    const step = () => {
      if (i >= due.length) { App.showToast('Review complete!', 'success'); closeQuiz(); return; }
      const card = due[i];
      quiz.body.innerHTML = `<div class="quiz-progress"><span>Review ${i + 1} of ${due.length}</span><span>${App.esc(card.concept || '')}</span></div><div class="quiz-stem">${renderInline(card.front)}</div><details style="margin:16px 0;background:rgba(255,255,255,.04);border-radius:10px;padding:14px"><summary style="cursor:pointer;color:#888">Reveal answer</summary><div style="margin-top:12px;line-height:1.55">${renderInline(card.back)}</div></details><div class="quiz-actions"><button class="modal-btn cancel-btn" data-r="again">Again</button><button class="modal-btn cancel-btn" data-r="hard">Hard</button><button class="modal-btn confirm-btn" data-r="good">Good</button><button class="modal-btn confirm-btn" data-r="easy">Easy</button></div>`;
      quiz.body.querySelectorAll('[data-r]').forEach(b => b.onclick = async () => { await scheduleCard(card, b.dataset.r); i++; step(); });
    };
    step();
    quiz.root.classList.remove('hidden');
  }

  /* ── Chat intercept: "quiz me on X" / "show progress" ── */
  function maybeIntercept(query) {
    const q = String(query || '').trim();
    const m = q.match(/^(?:please\s+)?(?:quiz me|test me|give me (?:a )?quiz|ask me (?:some )?questions?|test my (?:knowledge|understanding))(?: on| about| in)?\s*(.*)$/i);
    if (m) { openQuiz({ topic: m[1].trim() }); return true; }
    if (/^show (?:my )?progress$/i.test(q) || /^my (?:progress|stats|weakness)$/i.test(q)) { openProgress(); return true; }
    return false;
  }

  /* ── Wire: inject Quiz + Progress buttons ── */
  function wire() {
    const upg = document.getElementById('upgradeBtn');
    const camera = document.getElementById('imageInput')?.parentElement;
    const anchor = upg || camera;
    if (!anchor?.parentNode || document.getElementById('quizMeBtn')) return;

    const btn = document.createElement('button');
    btn.id = 'quizMeBtn';
    btn.type = 'button';
    btn.className = 'teach-btn';
    btn.title = 'Practice quiz';
    btn.style.cssText = 'color:var(--accent);border-color:var(--accent);';
    btn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"></path><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg><span>Quiz</span>`;
    btn.onclick = () => openQuiz({});
    anchor.parentNode.insertBefore(btn, anchor);

    const prog = document.createElement('button');
    prog.id = 'progressBtn';
    prog.type = 'button';
    prog.className = 'teach-btn';
    prog.title = 'Your progress';
    prog.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"></line><line x1="12" y1="20" x2="12" y2="4"></line><line x1="6" y1="20" x2="6" y2="14"></line></svg>`;
    prog.onclick = () => openProgress();
    anchor.parentNode.insertBefore(prog, anchor);
  }

  /* ── Export (PDF / Word) ── */
  const PDF_CSS = `.pdf-wrap{width:210mm;padding:14mm 16mm;background:#fff;color:#000;font:10.5pt/1.55 Arial,sans-serif}.pdf-wrap *{color:#000!important;-webkit-text-fill-color:#000!important;box-sizing:border-box}.pdf-wrap h1{font-size:19pt;font-weight:800;margin:0 0 10pt;padding-bottom:6pt;border-bottom:2px solid #000;page-break-after:avoid}.pdf-wrap h2{font-size:14.5pt;font-weight:700;margin:16pt 0 8pt;padding-bottom:4pt;border-bottom:1px solid #444;page-break-after:avoid}.pdf-wrap h3{font-size:12pt;font-weight:700;margin:12pt 0 6pt;page-break-after:avoid}.pdf-wrap p{margin:6pt 0;orphans:3;widows:3}.pdf-wrap ul,.pdf-wrap ol{padding-left:22pt;margin:8pt 0}.pdf-wrap li{margin:3pt 0;line-height:1.55}.pdf-wrap blockquote{border-left:3px solid #000;margin:10pt 0;padding:6pt 12pt;background:#f5f5f5;font-style:italic}.pdf-wrap code{background:#f0f0f0;padding:1pt 5pt;border-radius:3pt;font-family:'Courier New',monospace;font-size:9.5pt;border:1px solid #ddd}.pdf-wrap pre{background:#f5f5f5;border:1px solid #ddd;border-radius:4pt;padding:8pt 10pt;margin:8pt 0;overflow-x:auto;page-break-inside:avoid}.pdf-wrap pre code{background:transparent;border:none;padding:0;font-size:9pt;white-space:pre-wrap;word-wrap:break-word}.pdf-wrap table{width:100%;table-layout:fixed;border-collapse:collapse;margin:10pt 0;font-size:9.5pt}.pdf-wrap th,.pdf-wrap td{border:1px solid #333;padding:6pt 8pt;text-align:left;vertical-align:top;word-break:break-word;overflow-wrap:break-word}.pdf-wrap th{background:#e8e8e8!important;font-weight:700;font-size:9pt}.pdf-wrap img{max-width:100%!important;height:auto!important;display:block;margin:10pt auto}.pdf-wrap .katex{color:#000!important;font-size:1em!important}`;

  async function ensureExportDeps() {
    const need = [];
    if (!window.marked) need.push(loadDep('marked', ['https://cdn.jsdelivr.net/npm/marked@12/marked.min.js']));
    if (!window.katex) need.push(loadDep('katex', ['https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js']));
    if (!window.DOMPurify) need.push(loadDep('DOMPurify', ['https://cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js']));
    if (need.length) await Promise.all(need);
  }
  async function loadDep(globalName, urls) {
    if (window[globalName]) return true;
    for (const url of (Array.isArray(urls) ? urls : [urls])) {
      try {
        await new Promise((res, rej) => { const s = document.createElement('script'); s.src = url; s.async = true; s.crossOrigin = 'anonymous'; s.referrerPolicy = 'no-referrer'; s.onload = res; s.onerror = () => rej(new Error('failed')); document.head.appendChild(s); });
        if (window[globalName]) return true;
      } catch {}
    }
    return false;
  }

  async function fetchChartDataURI(config, timeoutMs = 6000) {
    try {
      const url = 'https://quickchart.io/chart?w=800&h=400&c=' + encodeURIComponent(JSON.stringify(config));
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) return null;
      const blob = await res.blob();
      return await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.onerror = () => r(null); fr.readAsDataURL(blob); });
    } catch { return null; }
  }
  async function fetchMermaidDataURI(code, timeoutMs = 6000) {
    try {
      const b64 = btoa(unescape(encodeURIComponent(code))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const url = `https://mermaid.ink/img/${b64}?bgColor=FFFFFF`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) return null;
      const blob = await res.blob();
      return await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.onerror = () => r(null); fr.readAsDataURL(blob); });
    } catch { return null; }
  }

  function preprocessMathForWord(md) {
    let t = String(md || '');
    t = t.replace(/\\\[([\s\S]+?)\\\]/g, (_m, x) => App.latexToUnicode(x));
    t = t.replace(/\$\$([\s\S]+?)\$\$/g, (_m, x) => App.latexToUnicode(x));
    t = t.replace(/\\\(([\s\S]+?)\\\)/g, (_m, x) => App.latexToUnicode(x));
    // Handles both "$x$" (single char) and "$ab$" (multi char) without matching plain numbers
    t = t.replace(/\$([^\s$](?:[^$\n]*?[^\s$])?)\$/g, (m, x) =>
      /^[\d.,\s]+$/.test(x) ? m : App.latexToUnicode(x));
    return t;
  }

  async function exportToPDF(md, title, btn) {
    if (!window.html2pdf) { App.showToast('PDF generator loading...', 'error'); return; }
    await ensureExportDeps();
    const orig = btn.innerHTML; btn.innerHTML = `<span>Generating…</span>`;
    const clean = md.replace(/^(Sure|Here is|I can help|Absolutely|Certainly|Let's|Of course)[^\n]*\n+/i, '').replace(/## Check Yourself[\s\S]*/i, '').replace(/## Memory Hook[\s\S]*/i, '').trim();
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;top:0;left:-9999px;width:210mm;opacity:1;pointer-events:none;';
    const c = document.createElement('div'); c.className = 'pdf-wrap';
    c.innerHTML = `<style>${PDF_CSS}</style><div style="border-bottom:1.5px solid #000;padding-bottom:12pt;margin-bottom:16pt;"><div style="display:flex;justify-content:space-between;font-size:9pt;"><div><strong>Name:</strong> _________________________</div><div><strong>Date:</strong> ${App.esc(new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }))}</div></div><div style="margin-top:8pt;font-size:10pt;"><strong>Topic:</strong> ${App.esc(String(title).replace(/\?/g, '').trim())}</div></div><div class="pdf-body"></div>`;
    const body = c.querySelector('.pdf-body');
    const { html, stash } = App.renderMarkdownWithMath(clean);
    let safe = window.DOMPurify ? window.DOMPurify.sanitize(html, { ADD_TAGS: ['svg', 'path', 'g', 'rect', 'circle', 'line', 'polygon', 'text', 'tspan'], ADD_ATTR: ['class'] }) : App.esc(clean);
    body.innerHTML = safe.replace(/%%MATH(\d+)%%/g, (_, i) => stash[+i] ?? '');
    const imgs = [];
    body.querySelectorAll('pre code.language-quickchart').forEach(b => {
      try { const cfg = JSON.parse(b.textContent.trim()); const img = document.createElement('img'); img.src = 'https://quickchart.io/chart?c=' + encodeURIComponent(JSON.stringify(cfg)); img.crossOrigin = 'anonymous'; imgs.push(new Promise(r => { img.onload = r; img.onerror = r; })); b.parentElement.replaceWith(img); } catch {}
    });
    body.querySelectorAll('code.language-mermaid').forEach(block => {
      const pre = block.parentElement;
      const md = document.createElement('div'); md.className = 'mermaid'; md.textContent = block.textContent;
      pre.replaceWith(md);
    });
    wrap.appendChild(c); document.body.appendChild(wrap);
    if (window.mermaid && body.querySelectorAll('.mermaid').length) {
      try {
        window.mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict' });
        await window.mermaid.run({ nodes: body.querySelectorAll('.mermaid') });
        window.mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict' });
      } catch {}
    }
    await Promise.all(imgs); await new Promise(r => setTimeout(r, 400));
    const h = c.scrollHeight || c.offsetHeight;
    let scale = h > 35000 ? 1 : h > 25000 ? 1.25 : h > 15000 ? 1.5 : h > 8000 ? 1.75 : 2;
    try {
      await html2pdf().set({ margin: 0, filename: `${String(title).replace(/[^a-z0-9]/gi, '_')}.pdf`, image: { type: 'jpeg', quality: 0.98 }, html2canvas: { scale, useCORS: true, letterRendering: true, scrollY: 0, backgroundColor: '#fff', windowWidth: c.scrollWidth }, jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }, pagebreak: { mode: ['css', 'legacy'], avoid: ['tr', 'img', '.mermaid', 'h1', 'h2', 'h3', 'blockquote', 'pre'] } }).from(c).save();
      App.showToast('PDF downloaded!', 'success');
    } catch { App.showToast('PDF generation failed', 'error'); }
    finally { document.body.removeChild(wrap); btn.innerHTML = orig; }
  }

  async function exportToWord(md, title, btn) {
    const orig = btn.innerHTML; btn.innerHTML = `<span>Generating…</span>`;
    await ensureExportDeps();
    try {
      const clean = md.replace(/^(Sure|Here is|I can help|Absolutely|Certainly|Let's|Of course)[^\n]*\n+/i, '').replace(/## Check Yourself[\s\S]*/i, '').replace(/## Memory Hook[\s\S]*/i, '').trim();
      const unicode = preprocessMathForWord(clean);
      const html = window.marked ? window.marked.parse(unicode) : App.esc(unicode);
      const safe = window.DOMPurify ? window.DOMPurify.sanitize(html, { ADD_TAGS: ['svg', 'path', 'g', 'rect', 'circle', 'line', 'polygon', 'text', 'tspan'], ADD_ATTR: ['class'] }) : App.esc(unicode);
      const contentDiv = document.createElement('div');
      contentDiv.innerHTML = safe;

      for (const block of contentDiv.querySelectorAll('pre code.language-quickchart')) {
        try {
          const cfg = JSON.parse(block.textContent.trim());
          const uri = await fetchChartDataURI(cfg);
          const img = document.createElement('img');
          img.alt = 'Chart';
          img.style.cssText = 'max-width:100%;display:block;margin:10pt auto;';
          img.src = uri || ('https://quickchart.io/chart?c=' + encodeURIComponent(JSON.stringify(cfg)));
          block.parentElement.replaceWith(img);
        } catch {}
      }
      for (const block of contentDiv.querySelectorAll('pre code.language-mermaid')) {
        const code = block.textContent;
        const uri = await fetchMermaidDataURI(code);
        const holder = document.createElement('div');
        if (uri) holder.innerHTML = `<img src="${uri}" alt="Diagram" style="max-width:100%;display:block;margin:10pt auto;">`;
        else holder.innerHTML = `<p style="font-size:9pt;color:#666;font-style:italic;">[Diagram]</p><pre style="background:#f5f5f5;border:1px solid #ddd;padding:8pt;font-size:9pt;white-space:pre-wrap;">${App.esc(code)}</pre>`;
        block.parentElement.replaceWith(holder);
      }

      const full = `<html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'><head><meta charset='utf-8'><title>${App.esc(title)}</title><style>@page { size: A4; margin: 2cm 1.9cm; } body { font-family: 'Calibri','Helvetica Neue',Arial,sans-serif; font-size: 11pt; line-height: 1.55; color: #000; } h1 { font-size: 20pt; font-weight: 800; margin: 18pt 0 10pt; padding-bottom: 6pt; border-bottom: 2px solid #000; } h2 { font-size: 15pt; font-weight: 700; margin: 16pt 0 8pt; padding-bottom: 4pt; border-bottom: 1px solid #444; } h3 { font-size: 12.5pt; font-weight: 700; margin: 12pt 0 6pt; } p { margin: 7pt 0; } ul, ol { padding-left: 24pt; margin: 8pt 0; } li { margin: 3pt 0; line-height: 1.55; } code { background: #f2f2f2; padding: 1pt 4pt; font-family: 'Consolas','Courier New',monospace; font-size: 10pt; border: 1px solid #ddd; } pre { background: #f5f5f5; padding: 8pt 10pt; font-family: 'Consolas',monospace; font-size: 9.5pt; white-space: pre-wrap; word-wrap: break-word; border: 1px solid #ddd; } table { border-collapse: collapse; width: 100%; margin: 10pt 0; font-size: 10pt; } th, td { border: 1px solid #333; padding: 6pt 8pt; text-align: left; vertical-align: top; } th { background: #e8e8e8; font-weight: 700; }</style></head><body><div style="display:flex;justify-content:space-between;margin-bottom:6pt;"><p style="margin:0;"><strong>Name:</strong> _________________________</p><p style="margin:0;"><strong>Date:</strong> ${App.esc(new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }))}</p></div><p style="margin:0 0 8pt;"><strong>Subject / Topic:</strong> ${App.esc(String(title).replace(/\?/g, '').trim())}</p><hr>${contentDiv.innerHTML}</body></html>`;
      const blob = new Blob(['\ufeff', full], { type: 'application/msword' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${String(title).replace(/[^a-z0-9]/gi, '_')}.doc`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      App.showToast('Word document downloaded!', 'success');
    } catch { App.showToast('Failed to generate Word document', 'error'); }
    finally { btn.innerHTML = orig; }
  }

  return {
    bind, extendSchema, onAnswer, recordMastery, addCard, scheduleCard, getDueCards,
    openQuiz, openProgress, startCardReview, maybeIntercept, wire,
    exportToPDF, exportToWord,
  };
})();
