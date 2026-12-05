/* ============================================================================
   viz.js — Deterministic diagram renderers for Mofie.
   Each block type maps to an ENGINE that produces accurate output.
   Depends on: window.App (for esc / showToast).
   Load order: after app.js assigns window.App (safe — App is only used at render time).
   ============================================================================ */
window.VIZ = (() => {
  const depCache = {};
  let _vizUid = 0;

  function need(global, url) {
    if (window[global]) return Promise.resolve(true);
    if (depCache[url]) return depCache[url];
    depCache[url] = new Promise(resolve => {
      const s = document.createElement('script');
      s.src = url; s.async = true; s.crossOrigin = 'anonymous';
      s.onload = () => resolve(!!window[global]);
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
    return depCache[url];
  }

  /* ── Wikimedia Commons: real labelled diagram ── */
  async function commonsImage(query, width = 900) {
    if (!query) return null;
    try {
      const url = 'https://commons.wikimedia.org/w/api.php?action=query'
        + '&generator=search'
        + '&gsrsearch=' + encodeURIComponent(query)
        + '&gsrnamespace=6&gsrlimit=4'
        + '&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=' + width
        + '&format=json&origin=*';
      const res = await fetch(url);
      const data = await res.json();
      const list = Object.values(data?.query?.pages || {})
        .sort((a, b) => (a.index || 0) - (b.index || 0));
      for (const p of list) {
        const ii = p.imageinfo?.[0];
        if (ii?.thumburl && /\.(jpg|jpeg|png|gif|webp|svg)$/i.test(ii.url || ii.thumburl)) {
          return {
            src: ii.thumburl,
            page: ii.descriptionurl,
            title: (p.title || '').replace(/^File:/, '')
          };
        }
      }
    } catch {}
    return null;
  }

  /* ── PubChem: real chemical structure ── */
  async function pubchemImage(nameOrSmiles) {
    if (!nameOrSmiles) return null;
    const q = encodeURIComponent(nameOrSmiles.trim());
    const candidates = [
      `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/${q}/PNG?record_type=2d&image_size=500x500`,
      `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/smiles/${q}/PNG?record_type=2d&image_size=500x500`
    ];
    for (const u of candidates) {
      try { const r = await fetch(u, { method: 'HEAD' }); if (r.ok) return u; } catch {}
    }
    return null;
  }

  /* ── Function plot (real math) ── */
  async function renderPlot(el, spec) {
    const ok = await need('functionPlot',
      'https://cdn.jsdelivr.net/npm/function-plot@1.24.4/dist/function-plot.js');
    if (!ok) return false;
    const fns = (spec.functions || []).map(f => ({
      fn: f.fn, color: f.color || '#3b82f6',
      graphType: 'polyline', sampler: 'builtIn',
      title: f.label || f.fn
    }));
    if (!fns.length) return false;
    try {
      const w = Math.max(320, Math.min(el.clientWidth || el.parentElement?.clientWidth || 640, 720));
      functionPlot({
        target: el,
        width: w,
        height: 360,
        grid: true,
        xAxis: { domain: spec.domain || [-5, 5], label: spec.xLabel || 'x' },
        yAxis: { label: spec.yLabel || 'y' },
        data: fns
      });
      return true;
    } catch { return false; }
  }

  /* ── Free-body diagram (correct vector drawing) ── */
  function renderFBD(spec) {
    const uid = ++_vizUid;
    const W = 520, H = 400, cx = W / 2, cy = H / 2;
    const body = spec.body || { shape: 'box', w: 90, h: 60 };
    const forces = spec.forces || [];
    const len = 140;
    const palette = ['#ef4444','#3b82f6','#22c55e','#f59e0b','#a855f7','#06b6d4','#ec4899'];

    let bodyEl = '';
    if (body.shape === 'circle') {
      bodyEl = `<circle cx="${cx}" cy="${cy}" r="${body.r || 45}" fill="rgba(255,255,255,0.08)" stroke="#94a3b8" stroke-width="2"/>`;
    } else if (body.shape === 'incline') {
      const a = (body.angle || 30) * Math.PI / 180, L = 220;
      const dx = Math.cos(a) * L / 2, dy = Math.sin(a) * L / 2;
      bodyEl = `<polygon points="${cx - dx},${cy + dy} ${cx + dx},${cy - dy} ${cx - dx},${cy - dy}"
                fill="rgba(255,255,255,0.08)" stroke="#94a3b8" stroke-width="2"/>`;
    } else {
      bodyEl = `<rect x="${cx - body.w/2}" y="${cy - body.h/2}"
                width="${body.w}" height="${body.h}" rx="4"
                fill="rgba(255,255,255,0.08)" stroke="#94a3b8" stroke-width="2"/>`;
    }

    const markers = palette.map((c, i) =>
      `<marker id="fbd-${uid}-arr-${i}" viewBox="0 0 10 10" refX="9" refY="5"
         markerWidth="6" markerHeight="6" orient="auto">
         <path d="M0,0 L10,5 L0,10 z" fill="${c}"/></marker>`).join('');

    const arrows = forces.map((f, i) => {
      const color = palette[i % palette.length];
      const mag = (f.magnitude ?? 1) || 1;
      const dx = (f.dx || 0) * len * mag;
      const dy = (f.dy || 0) * len * mag;
      if (!dx && !dy) return '';
      const x2 = cx + dx, y2 = cy + dy;
      const angle = Math.atan2(dy, dx);
      const tx = x2 + Math.cos(angle) * 18;
      const ty = y2 + Math.sin(angle) * 18 + 4;
      return `<line x1="${cx}" y1="${cy}" x2="${x2}" y2="${y2}"
                stroke="${color}" stroke-width="2.5"
                marker-end="url(#fbd-${uid}-arr-${i % palette.length})"/>
              <text x="${tx}" y="${ty}" fill="${color}" font-size="14"
                    font-weight="700" text-anchor="middle">${App.esc(f.label || '')}</text>`;
    }).join('');

    return `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg"
              style="max-width:100%;height:auto;background:rgba(255,255,255,0.03);border-radius:8px">
              <defs>${markers}</defs>${bodyEl}${arrows}</svg>`;
  }

  /* ── Lens / mirror ray diagram (real thin-lens math) ── */
  function renderOptics(spec) {
    const type = spec.type || 'convex-lens';
    if (!/lens/i.test(type)) return null;         // only lenses handled here
    const W = 760, H = 440, cx = W / 2, cy = H / 2;
    const uid = ++_vizUid;
    const f = Math.abs(spec.focal || 100);
    const dObj = Math.abs(spec.objectDist || 150);
    const hObj = spec.objectHeight || 45;
    const scale = Math.min(2.2, 300 / Math.max(f, dObj));
    const fs = f * scale, ds = dObj * scale;
    const diverging = /concave|diverging/i.test(type);
    const sign = diverging ? -1 : 1;

    // 1/f = 1/do + 1/di  →  di = 1 / (1/f − 1/do)
    const di = 1 / (1 / (fs * sign) - 1 / ds);
    const hi = -hObj * (di / ds);
    const lensX = cx;
    const objX = lensX - ds;
    const imgX = lensX + di;
    const xEnd = W - 20;

    // Ray 1: parallel to axis → refracts through F'
    const r1y = cy - hObj;
    const r1Slope = (cy - r1y) / (fs * sign || 1);
    const r1EndY = r1y + r1Slope * (xEnd - lensX);

    // Ray 2: through optical centre, undeviated
    const r2Slope = (r1y - cy) / (objX - lensX);
    const r2EndY = cy + r2Slope * (xEnd - lensX);

    return `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg"
              style="max-width:100%;height:auto;background:rgba(255,255,255,0.03);border-radius:8px">
              <defs>
                <marker id="opt-${uid}-g" viewBox="0 0 10 10" refX="9" refY="5"
                  markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0,0 L10,5 L0,10 z" fill="#22c55e"/></marker>
                <marker id="opt-${uid}-r" viewBox="0 0 10 10" refX="9" refY="5"
                  markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0,0 L10,5 L0,10 z" fill="#ef4444"/></marker>
              </defs>
              <line x1="0" y1="${cy}" x2="${W}" y2="${cy}" stroke="#64748b" stroke-dasharray="4 4"/>
              <ellipse cx="${lensX}" cy="${cy}" rx="8" ry="130"
                       fill="rgba(59,130,246,0.18)" stroke="#3b82f6" stroke-width="2"/>
              <line x1="${lensX - fs}" y1="${cy - 10}" x2="${lensX - fs}" y2="${cy + 10}" stroke="#f59e0b" stroke-width="2.5"/>
              <text x="${lensX - fs}" y="${cy + 28}" fill="#f59e0b" font-size="12" text-anchor="middle">F</text>
              <line x1="${lensX + fs}" y1="${cy - 10}" x2="${lensX + fs}" y2="${cy + 10}" stroke="#f59e0b" stroke-width="2.5"/>
              <text x="${lensX + fs}" y="${cy + 28}" fill="#f59e0b" font-size="12" text-anchor="middle">F′</text>
              <line x1="${objX}" y1="${cy}" x2="${objX}" y2="${cy - hObj}"
                    stroke="#22c55e" stroke-width="3" marker-end="url(#opt-${uid}-g)"/>
              <text x="${objX}" y="${cy - hObj - 10}" fill="#22c55e" font-size="13" text-anchor="middle">Object</text>
              <line x1="${objX}" y1="${cy - hObj}" x2="${lensX}" y2="${cy - hObj}" stroke="#fbbf24" stroke-width="1.5"/>
              <line x1="${lensX}" y1="${cy - hObj}" x2="${xEnd}" y2="${r1EndY}" stroke="#fbbf24" stroke-width="1.5"/>
              <line x1="${objX}" y1="${cy - hObj}" x2="${xEnd}" y2="${r2EndY}" stroke="#fbbf24" stroke-width="1.5" opacity="0.6"/>
              <line x1="${imgX}" y1="${cy}" x2="${imgX}" y2="${cy - hi}"
                    stroke="#ef4444" stroke-width="3" marker-end="url(#opt-${uid}-r)"/>
              <text x="${imgX}" y="${cy - hi + (hi < 0 ? 22 : -10)}"
                    fill="#ef4444" font-size="13" text-anchor="middle">Image</text>
            </svg>`;
  }

  /* ── Geometry (law of cosines — real math) ── */
  function renderGeometry(spec) {
    const W = 520, H = 420;
    if (spec.type === 'triangle') {
      const [a, b, c] = (spec.sides || [3, 4, 5]).map(Number);
      const s = (a + b + c) / 2;
      const area = Math.sqrt(Math.max(0, s * (s - a) * (s - b) * (s - c)));
      if (!area) return null;
      const scale = Math.min(180 / c, 300 / (2 * area / c));
      const baseY = H - 80, baseX = (W - c * scale) / 2;
      const Ax = baseX, Ay = baseY;
      const Bx = baseX + c * scale, By = baseY;
      const Cx = baseX + ((b * b + c * c - a * a) / (2 * c)) * scale;
      const Cy = baseY - (2 * area / c) * scale;
      const L = spec.labels || { a: String(a), b: String(b), c: String(c) };
      return `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg"
                style="max-width:100%;height:auto;background:rgba(255,255,255,0.03);border-radius:8px">
                <polygon points="${Ax},${Ay} ${Bx},${By} ${Cx},${Cy}"
                         fill="rgba(59,130,246,0.15)" stroke="#3b82f6" stroke-width="2.5"/>
                <text x="${(Ax+Bx)/2}" y="${Ay + 24}" fill="#e2e8f0" font-size="14" text-anchor="middle">${App.esc(L.c)}</text>
                <text x="${(Ax+Cx)/2 - 14}" y="${(Ay+Cy)/2}" fill="#e2e8f0" font-size="14" text-anchor="end">${App.esc(L.b)}</text>
                <text x="${(Bx+Cx)/2 + 14}" y="${(By+Cy)/2}" fill="#e2e8f0" font-size="14" text-anchor="start">${App.esc(L.a)}</text>
              </svg>`;
    }
    if (spec.type === 'circle') {
      const r = 120, cx = W / 2, cy = H / 2;
      let extra = '';
      if (spec.radius !== undefined) {
        extra = `<line x1="${cx}" y1="${cy}" x2="${cx + r}" y2="${cy}" stroke="#22c55e" stroke-width="2"/>
                 <text x="${cx + r/2}" y="${cy - 10}" fill="#22c55e" font-size="13" text-anchor="middle">${App.esc(String(spec.radius))}</text>`;
      }
      return `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg"
                style="max-width:100%;height:auto;background:rgba(255,255,255,0.03);border-radius:8px">
                <circle cx="${cx}" cy="${cy}" r="${r}" fill="rgba(59,130,246,0.12)" stroke="#3b82f6" stroke-width="2.5"/>
                <circle cx="${cx}" cy="${cy}" r="3" fill="#e2e8f0"/>${extra}
              </svg>`;
    }
    return null;
  }

  /* ── Dispatcher ── */
  async function renderBlock(el, kind, spec) {
    if (!spec) return false;
    try {
      switch (kind) {
        case 'plot':     return await renderPlot(el, spec);
        case 'fbd':      { const s = renderFBD(spec);     if (!s) return false; el.innerHTML = s; return true; }
        case 'optics':   { const s = renderOptics(spec);  if (!s) return false; el.innerHTML = s; return true; }
        case 'geometry': { const s = renderGeometry(spec);if (!s) return false; el.innerHTML = s; return true; }
        case 'molecule': {
          const img = await pubchemImage(spec.name || spec.smiles || '');
          if (!img) return false;
          el.innerHTML = `<figure style="margin:16px 0;text-align:center">
            <img src="${img}" alt="${App.esc(spec.name || 'structure')}"
                 style="max-width:400px;border-radius:8px;background:#fff;padding:8px"/>
            <figcaption style="margin-top:6px;font-size:12px;color:#8890a0">
              Structure from PubChem — ${App.esc(spec.name || '')}
            </figcaption></figure>`;
          return true;
        }
        case 'photo': {
          const img = await commonsImage(spec.query || spec.title || '');
          if (!img) return false;
          el.innerHTML = `<figure style="margin:16px 0;text-align:center">
            <img src="${img.src}" alt="${App.esc(img.title)}" style="max-width:100%;border-radius:8px"/>
            <figcaption style="margin-top:6px;font-size:12px;color:#8890a0">
              ${App.esc(img.title)} — <a href="${img.page}" target="_blank" rel="noopener">Wikimedia Commons</a>
            </figcaption></figure>`;
          return true;
        }
        default: return false;
      }
    } catch { return false; }
  }

  return { renderBlock, commonsImage, pubchemImage };
})();
