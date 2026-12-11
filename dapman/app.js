/* 답만 (Dapman) — 화면과 AI 실행. 순수 로직은 core.js.
   모든 계산은 브라우저 안에서. 문서는 어디로도 전송되지 않는다. */
(() => {
  'use strict';
  const C = window.DapmanCore;

  const state = {
    docs: [],          // {id, name, text, chunks}
    chunks: [],
    mode: 'lexical',
    aiState: 'idle',   // idle | loading | ready | failed
    vectors: null,
    dim: 0,
    modelId: 'Xenova/multilingual-e5-small',
    extractor: null,
    lastQuery: '',
    todos: [],
  };
  let uid = 0;

  const $ = (s) => document.querySelector(s);
  const el = {
    status: $('#aiStatus'), statusText: $('#aiStatusText'),
    file: $('#file'), sample: $('#sample'), clear: $('#clearDocs'), drop: $('#drop'),
    paste: $('#paste'), pasteName: $('#pasteName'), addPaste: $('#addPaste'),
    doclist: $('#doclist'), docMeta: $('#docMeta'),
    form: $('#askForm'), q: $('#q'), chips: $('#chips'),
    answer: $('#answer'), resultMeta: $('#resultMeta'),
    todoPanel: $('#todoPanel'), todoList: $('#todoList'), icsBtn: $('#icsBtn'), todoClose: $('#todoClose'),
  };

  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const docName = (id) => (state.docs.find((d) => d.id === id) || { name: '문서' }).name;

  // ───────────── 문서
  function reindex() {
    state.chunks = [];
    for (const d of state.docs) state.chunks.push(...d.chunks);
    state.vectors = null;
    el.docMeta.textContent = state.docs.length
      ? `문서 ${state.docs.length}개 · 문장 ${state.chunks.length}개`
      : '아직 없음';
    renderDocs();
  }

  function addDoc(name, text) {
    text = (text || '').replace(/\r\n/g, '\n').trim();
    if (!text) return;
    const id = ++uid;
    state.docs.push({ id, name: name || `붙여넣은 문서 ${state.docs.length + 1}`, text, chunks: C.chunkText(text, id) });
    reindex();
    if (state.aiState === 'ready') embedAll();
  }

  function renderDocs() {
    el.doclist.innerHTML = '';
    if (!state.docs.length) {
      const li = document.createElement('li');
      li.style.cssText = 'border:0;background:transparent;padding:0;color:#4a5a54;font-size:13px';
      li.textContent = '넣은 문서가 없습니다. 위 버튼이나 붙여넣기로 추가하세요.';
      el.doclist.appendChild(li);
      return;
    }
    for (const d of state.docs) {
      const li = document.createElement('li');
      li.innerHTML = `<span class="nm">${esc(d.name)}</span><span class="sz">${d.text.length.toLocaleString()}자 · 문장 ${d.chunks.length}</span>`;
      const b = document.createElement('button');
      b.className = 'del'; b.type = 'button'; b.textContent = '빼기';
      b.addEventListener('click', () => {
        state.docs = state.docs.filter((x) => x.id !== d.id);
        reindex();
        if (state.aiState === 'ready') embedAll();
      });
      li.appendChild(b);
      el.doclist.appendChild(li);
    }
  }

  // ───────────── AI 모델 (브라우저 안에서)
  function setStatus(kind, text) {
    el.status.className = 'pill' + (kind ? ' ' + kind : '');
    el.statusText.textContent = text;
  }

  async function loadModel() {
    if (state.aiState === 'loading' || state.aiState === 'ready') return;
    state.aiState = 'loading';
    setStatus('loading', 'AI 모델 준비 중…');
    try {
      const mod = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.5');
      mod.env.allowLocalModels = false;
      const files = new Map();
      state.extractor = await mod.pipeline('feature-extraction', state.modelId, {
        dtype: 'q8',
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) {
            files.set(p.file, [p.loaded, p.total]);
            let loaded = 0, total = 0;
            for (const [, v] of files) { loaded += Math.min(v[0], v[1]); total += v[1]; }
            setStatus('loading', `AI 모델 준비 중 ${Math.min(99, Math.round((loaded / total) * 100))}% · 한 번만 받습니다`);
          }
        },
      });
      state.aiState = 'ready';
      setStatus('ai', 'AI 모드 · 이 기기 안에서 실행 중');
      if (state.chunks.length) await embedAll();
      if (state.lastQuery) run(state.lastQuery);
    } catch (e) {
      state.aiState = 'failed';
      state.lastError = (e && (e.message || String(e))) || 'unknown';
      setStatus('fallback', '빠른 검색 모드 · AI 모델을 받지 못했습니다');
      el.status.title = state.lastError;
      console.warn('[답만] 모델 로드 실패 → 낱말 기반 검색으로 계속합니다.', e);
      if (window.__dapman) window.__dapman.lastError = state.lastError;
    }
  }

  async function embedAll() {
    if (state.aiState !== 'ready' || !state.chunks.length) return;
    const texts = state.chunks.map((c) => 'passage: ' + c.text);
    const parts = [];
    const B = 8;
    for (let i = 0; i < texts.length; i += B) {
      const t = await state.extractor(texts.slice(i, i + B), { pooling: 'mean', normalize: true });
      state.dim = t.dims[1];
      parts.push(Float32Array.from(t.data));
      if (state.chunks.length > 24) {
        setStatus('loading', `문서 읽는 중 ${Math.min(100, Math.round(((i + B) / texts.length) * 100))}%`);
      }
    }
    const all = new Float32Array(state.chunks.length * state.dim);
    parts.forEach((arr, k) => all.set(arr, k * state.dim));
    state.vectors = all;
    setStatus('ai', 'AI 모드 · 이 기기 안에서 실행 중');
  }

  async function aiRank(query) {
    const t = await state.extractor(['query: ' + query], { pooling: 'mean', normalize: true });
    const qv = Float32Array.from(t.data);
    const dim = state.dim;
    const ranked = state.chunks.map((c, i) => {
      let s = 0;
      const off = i * dim;
      for (let k = 0; k < dim; k++) s += qv[k] * state.vectors[off + k];
      return { chunk: c, score: s, norm: Math.max(0, s) };
    });
    ranked.sort((a, b) => b.score - a.score);
    return ranked.slice(0, 5);
  }

  // ───────────── 표시
  function highlightQuery(sentence, query) {
    const qs = [...new Set(C.tokens(query))].filter((w) => w.length >= 2).sort((a, b) => b.length - a.length);
    let html = esc(sentence);
    for (const w of qs.slice(0, 6)) {
      const re = new RegExp('(' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
      html = html.replace(re, '<mark>$1</mark>');
    }
    return html.replace(/<\/mark>(\s*)<mark>/g, '$1');
  }

  function excerptFor(chunk) {
    const doc = state.docs.find((d) => d.id === chunk.docId);
    if (!doc) return '';
    const a = Math.max(0, chunk.start - 160);
    const b = Math.min(doc.text.length, chunk.end + 120);
    return (a > 0 ? '…' : '') + esc(doc.text.slice(a, chunk.start)) + '<mark>' +
      esc(doc.text.slice(chunk.start, chunk.end)) + '</mark>' + esc(doc.text.slice(chunk.end, b)) +
      (b < doc.text.length ? '…' : '');
  }

  async function run(query) {
    query = (query || '').trim();
    state.lastQuery = query;
    if (!query) return;
    if (!state.chunks.length) {
      el.answer.className = 'answer empty';
      el.answer.innerHTML = '<p>먼저 문서를 넣어 주세요. 위의 <strong>예시 문서 넣기</strong>를 눌러도 됩니다.</p>';
      return;
    }
    el.resultMeta.textContent = '';
    el.answer.className = 'answer empty';
    el.answer.innerHTML = '<p>찾는 중…</p>';

    let used = 'lexical';
    let ranked = [];
    if (state.aiState === 'ready' && state.vectors) {
      ranked = await aiRank(query);
      used = 'ai';
    } else {
      ranked = C.lexicalRank(state.chunks, query);
    }
    const cut = used === 'ai'
      ? Math.max(0.70, (ranked[0] ? ranked[0].score : 0) - 0.10)
      : 0.45;
    const usable = (used === 'ai' ? ranked.filter((r) => r.score >= cut) : ranked.filter((r) => r.norm >= cut)).slice(0, 3);
    renderAnswer(query, usable, used);
    el.todoPanel.hidden = true;
  }

  function renderAnswer(query, list, used) {
    el.answer.className = 'answer';
    el.answer.innerHTML = '';
    if (!list.length) {
      const p = document.createElement('p');
      p.className = 'nores';
      p.textContent = state.aiState === 'ready'
        ? '이 문서에서는 그 질문에 답하는 문장을 찾지 못했습니다. 묻는 말을 조금 바꾸거나 문서를 더 넣어 주세요.'
        : '아직은 낱말이 겹치는 문장을 찾지 못했습니다. AI 모델이 준비되면 뜻이 통하는 문장까지 찾습니다.';
      el.answer.appendChild(p);
      el.resultMeta.textContent = '결과 없음';
      return;
    }
    if (used === 'lexical') {
      const n = document.createElement('p');
      n.className = 'mode-note';
      n.textContent = state.aiState === 'loading'
        ? '지금은 낱말 기반 빠른 검색입니다. AI 모델이 준비되면 자동으로 다시 찾아 드립니다.'
        : 'AI 모델을 받지 못해 낱말 기반으로 찾았습니다. 같은 낱말이 쓰인 문장만 나옵니다.';
      el.answer.appendChild(n);
    }

    list.forEach((r, i) => {
      const card = document.createElement('article');
      card.className = 'card' + (i === 0 ? ' top' : '');
      const pct = used === 'ai' ? Math.round(Math.max(0, Math.min(1, r.score)) * 100) : Math.round(r.norm * 100);
      const bs = C.bestSentence(r.chunk.text, query, r.chunk.start);
      const shown = { start: bs.start, end: bs.end, docId: r.chunk.docId };
      card.innerHTML = `
        <p class="sent">${highlightQuery(bs.text, query)}</p>
        <div class="meta">
          <span class="score">${used === 'ai' ? '뜻이 가까운 정도' : '낱말 일치'} ${pct}%</span>
          <span class="src">${esc(docName(r.chunk.docId))} · ${bs.start + 1}번째 글자</span>
          <span class="acts">
            <button class="linkish" type="button" data-act="copy">문장 복사</button>
            <button class="linkish" type="button" data-act="more">앞뒤 문맥</button>
          </span>
        </div>`;
      const ex = document.createElement('p');
      ex.className = 'excerpt';
      ex.hidden = true;
      ex.innerHTML = excerptFor(shown);
      card.appendChild(ex);
      card.addEventListener('click', (ev) => {
        const act = ev.target.closest('[data-act]');
        if (!act) return;
        if (act.dataset.act === 'copy') {
          navigator.clipboard.writeText(bs.text).then(() => {
            act.textContent = '복사됨';
            setTimeout(() => (act.textContent = '문장 복사'), 1400);
          });
        } else {
          ex.hidden = !ex.hidden;
          act.textContent = ex.hidden ? '앞뒤 문맥' : '문맥 접기';
        }
      });
      el.answer.appendChild(card);
    });
    el.resultMeta.textContent = `‘${query}’ · ${used === 'ai' ? 'AI 모드' : '빠른 검색'}`;
  }

  // ───────────── 할 일
  function renderTodos() {
    state.todos = C.extractTodos(state.chunks, docName);
    el.todoList.innerHTML = '';
    if (!state.todos.length) {
      el.todoList.innerHTML = '<li><span class="what">이 문서들에서는 시한이 있는 요구 문장을 찾지 못했습니다.</span></li>';
      el.icsBtn.hidden = true;
    } else {
      state.todos.forEach((t) => {
        const li = document.createElement('li');
        li.innerHTML = `<span class="when">${esc(t.when || '시한 없음')}</span>
          <span class="what">${esc(t.text.length > 120 ? t.text.slice(0, 118) + '…' : t.text)}
          <span class="where">${esc(t.doc)}${t.phone ? ' · ' + esc(t.phone) : ''}</span></span>`;
        el.todoList.appendChild(li);
      });
      el.icsBtn.hidden = !state.todos.some((t) => t.full);
    }
    el.todoPanel.hidden = false;
  }

  function downloadIcs() {
    const blob = new Blob([C.buildIcs(state.todos)], { type: 'text/calendar;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '답만-일정.ics';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  }

  // ───────────── 예시 문서
  const SAMPLE = `[관리사무소 공지] 2026년 동절기 시설물 안전점검 및 주차 등록 안내

입주민 여러분께 안내드립니다. 이번 동절기 안전점검은 12월 18일(금) 오전 9시부터 오후 4시까지 진행되며, 점검 당일에는 각 세대의 보일러실과 배관 밸브 확인을 위해 세대 방문이 필요합니다. 부재 시 관리사무소(02-2204-5179)로 미리 연락 주시면 다른 시간으로 조정해 드립니다.

세대 방문이 어려운 경우, 현관문 앞에 '점검 동의' 스티커를 붙여 주시면 입주민 부재 중에도 점검을 진행합니다. 스티커는 관리사무소에서 받으실 수 있습니다.

주차 등록은 입주 후 30일 이내에 관리사무소에 차량 등록증 사본과 함께 신청해야 합니다. 등록하지 않은 차량은 12월 31일부터 지하주차장 출입이 제한됩니다. 등록비는 무료이며, 세대당 최대 2대까지 등록할 수 있습니다.

관리비는 매월 25일까지 자동이체 또는 가상계좌로 납부해 주시기 바랍니다. 25일이 지나면 연체료 2%가 부과됩니다. 관리비 내역은 매월 10일 이후 홈페이지에서 확인하실 수 있습니다.

재활용품 배출은 매주 화요일 저녁 8시 이후, 지정된 장소에 내놓아 주세요. 스티로폼과 비닐은 반드시 분리해서 배출해야 하며, 문의는 관리사무소로 연락 주시면 됩니다.`;

  // ───────────── 이벤트
  function readFiles(list) {
    [...list].forEach((f) => {
      if (f.size > 2_000_000) { alert(`${f.name}: 2MB가 넘는 파일은 넣을 수 없습니다.`); return; }
      const r = new FileReader();
      r.onload = () => addDoc(f.name.replace(/\.[^.]+$/, ''), String(r.result));
      r.readAsText(f, 'utf-8');
    });
  }

  el.file.addEventListener('change', (e) => { readFiles(e.target.files); e.target.value = ''; });
  el.sample.addEventListener('click', () => addDoc('관리사무소 공지 (예시)', SAMPLE));
  el.clear.addEventListener('click', () => {
    state.docs = []; reindex();
    el.answer.className = 'answer empty';
    el.answer.innerHTML = '<p>문서를 넣고 질문을 하면, 답이 되는 문장이 여기에 나옵니다.</p>';
    el.resultMeta.textContent = ''; el.todoPanel.hidden = true;
  });
  el.addPaste.addEventListener('click', () => {
    if (!el.paste.value.trim()) { el.paste.focus(); return; }
    addDoc(el.pasteName.value.trim(), el.paste.value);
    el.paste.value = ''; el.pasteName.value = '';
  });
  el.form.addEventListener('submit', (e) => {
    e.preventDefault();
    run(el.q.value);
    document.getElementById('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  el.chips.addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    el.q.value = b.dataset.q || b.textContent;
    run(el.q.value);
    document.getElementById('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  el.icsBtn.addEventListener('click', downloadIcs);
  el.todoClose.addEventListener('click', () => { el.todoPanel.hidden = true; });

  ['dragenter', 'dragover'].forEach((ev) => el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.style.borderColor = '#0f6b5c'; }));
  ['dragleave', 'drop'].forEach((ev) => el.drop.addEventListener(ev, () => { el.drop.style.borderColor = ''; }));
  el.drop.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer && e.dataTransfer.files.length) readFiles(e.dataTransfer.files); });

  const todoBtn = document.createElement('button');
  todoBtn.type = 'button';
  todoBtn.className = 'btn small';
  todoBtn.textContent = '이 문서에서 해야 할 일 뽑기';
  todoBtn.style.marginTop = '4px';
  todoBtn.addEventListener('click', renderTodos);
  document.getElementById('ask').appendChild(todoBtn);

  renderDocs();
  (window.requestIdleCallback || ((f) => setTimeout(f, 800)))(() => loadModel());

  // 검증용(읽기 전용) 노출
  window.__dapman = { state, run };
})();
