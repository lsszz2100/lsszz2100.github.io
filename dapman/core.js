/* 답만 core — 화면과 무관한 순수 로직. tests/test.html에서 그대로 검사한다. */
(function (root) {
  'use strict';

  const STOP = new Set(('이 그 저 것 수 등 및 또는 그러나 하지만 그래서 왜냐하면 있다 없다 하다 되다 이다 에서 에게 으로 로써 부터 까지 보다 처럼 만큼 이나 도 만 의 가 은 는 을 를 와 과 께 란 이란 라고 하고 하는 합니다 입니다 습니다 그것 무엇 어디 언제 누가 어떻게 어떤 무슨 좀 잘 더 안 못 다').split(/\s+/));

  const JOSA = /(은|는|이|가|을|를|의|에|에서|에게|으로|로|와|과|도|만|께|부터|까지|보다|처럼|이다|입니다)$/u;

  /** 질의·문장을 비교 가능한 낱말로 */
  function tokens(str) {
    return (str || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .map((t) => t.replace(JOSA, ''))
      .filter((t) => t.length > 0 && !STOP.has(t));
  }

  const MAXCHUNK = 180, MINCHUNK = 22, IDEAL = 40;
  const BOUND = /[.!?。？！\n]/g;

  /** 문서 → 문장 후보(원문 오프셋 유지). 한 문장이 기본, 너무 짧은 문장은 앞뒤와 합친다. */
  function chunkText(text, docId) {
    const out = [];
    const n = text.length;
    let i = 0;
    while (i < n) {
      while (i < n && /\s/.test(text[i])) i++;
      if (i >= n) break;
      let end = Math.min(n, i + MAXCHUNK);
      // 슬라이스 안의 문장 경계 후보로 자른다: 욕심내지 않고 '한 문장'씩
      const slice = text.slice(i, end);
      const cuts = [];
      BOUND.lastIndex = 0;
      let m;
      while ((m = BOUND.exec(slice))) cuts.push(m.index + 1);
      const firstEnough = cuts.find((c) => c >= IDEAL);
      if (firstEnough) end = i + firstEnough;
      else if (cuts.length) end = i + cuts[cuts.length - 1];
      else if (end < n) end = i + MAXCHUNK;
      if (end <= i) end = Math.min(n, i + 1);
      const raw = text.slice(i, end);
      const start = i + (raw.length - raw.trimStart().length);
      const trimmed = raw.trim();
      if (trimmed) out.push({ text: trimmed, start, end: start + trimmed.length, docId });
      i = end;
    }
    const merged = [];
    for (const c of out) {
      const prev = merged[merged.length - 1];
      if (prev && prev.docId === c.docId && c.text.length < MINCHUNK && prev.text.length + c.text.length <= MAXCHUNK) {
        prev.text = prev.text + ' ' + c.text;
        prev.end = c.end;
      } else merged.push({ ...c });
    }
    return merged;
  }

  /** 낱말 기반 순위 (모델 준비 전·실패 시). IDF 가중 + 접두 일치 완화 */
  function lexicalRank(chunks, query) {
    const q = tokens(query);
    if (!q.length) return [];
    const N = chunks.length;
    const df = new Map();
    const sets = chunks.map((c) => {
      const s = new Set(tokens(c.text));
      for (const t of s) df.set(t, (df.get(t) || 0) + 1);
      return s;
    });
    const scored = [];
    chunks.forEach((c, i) => {
      let s = 0;
      for (const t of q) {
        const idf = Math.log((N + 1) / ((df.get(t) || 0) + 1)) + 1;
        for (const ct of sets[i]) {
          if (ct === t) { s += idf; break; }
          if (t.length >= 2 && (ct.startsWith(t) || t.startsWith(ct))) { s += 0.55 * idf; break; }
        }
      }
      if (s > 0) scored.push({ chunk: c, score: s });
    });
    scored.sort((a, b) => b.score - a.score);
    const max = scored[0] ? scored[0].score : 1;
    return scored.map((r) => ({ ...r, norm: r.score / max }));
  }

  const DATE_RE = /(20\d{2}\s*[.\-/년]\s*\d{1,2}\s*[.\-/월]\s*\d{1,2}\s*일?|\d{1,2}\s*월\s*\d{1,2}\s*일|\d{1,2}\s*\/\s*\d{1,2}|\d{1,2}\s*일\s*(?:이내|까지|전|후)|매월\s*\d{1,2}\s*일|매주\s*[월화수목금토일]요일|금주|차주|익월)/;
  const ACT_RE = /(신청|제출|납부|등록|접수|동의|작성|방문|점검|보내|연락|문의|반드시|필수|기한|마감|까지)/;
  const PHONE_RE = /(0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4})/;

  /** 문장에서 연·월·일이 모두 있는 날짜를 YYYY-MM-DD로. 연도가 없으면 baseYear. */
  function fullDate(text, baseYear) {
    baseYear = baseYear || 2026;
    let m = text.match(/(20\d{2})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/);
    if (m) return `${m[1]}-${p2(m[2])}-${p2(m[3])}`;
    m = text.match(/(?:^|[^\d])(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
    if (m) return `${baseYear}-${p2(m[1])}-${p2(m[2])}`;
    return '';
  }
  const p2 = (v) => String(v).padStart(2, '0');

  /** 문장 덩어리 안에서 질문에 가장 가까운 한 문장을 고른다(카드에 보여줄 문장).
      반환값은 원문 기준 위치(start/end)를 포함한다. */
  function bestSentence(chunkText, query, chunkStart) {
    const spans = [];
    const re = /[^.!?。？！\n]+[.!?。？！]?/g;
    let m;
    while ((m = re.exec(chunkText))) {
      if (m[0].trim()) spans.push({ t: m[0].trim(), s: m.index, e: m.index + m[0].length });
    }
    if (spans.length <= 1) return { text: chunkText.trim(), start: chunkStart, end: chunkStart + chunkText.length };
    const q = tokens(query).filter((w) => w.length >= 2);
    let best = spans[0], bestScore = -1;
    for (const sp of spans) {
      let sc = 0;
      for (const w of q) if (sp.t.includes(w)) sc += w.length;
      sc += sp.t.length * 0.002;           // 동점이면 긴 문장
      if (sc > bestScore) { bestScore = sc; best = sp; }
    }
    return { text: best.t, start: chunkStart + best.s, end: chunkStart + best.e };
  }

  /** 문장 후보를 문장 단위로 다시 나눈다(원문 위치 포함) */
  function splitSentences(text, base) {
    base = base || 0;
    const out = [];
    const re = /[^.!?。？！\n]+[.!?。？！]?/g;
    let m;
    while ((m = re.exec(text))) {
      if (m[0].trim()) out.push({ t: m[0].trim(), s: base + m.index, e: base + m.index + m[0].length });
    }
    return out;
  }
  const SENT_END = /(다|요|까|시오|십시오|합니다)[.!?。]?$/;

  /** 문서들에서 '시한이 있거나 요구가 분명한 문장'을 뽑아 정렬 */
  function extractTodos(chunks, nameOf) {
    const seen = new Set();
    const dated = [], plain = [];
    for (const c of chunks) {
      const sents = splitSentences(c.text, c.start);
      const pick = sents.find((sp) => DATE_RE.test(sp.t)) || sents.find((sp) => ACT_RE.test(sp.t));
      if (!pick || !SENT_END.test(pick.t)) continue;      // 제목·머리말은 제외
      const key = pick.t.slice(0, 60);
      if (seen.has(key)) continue;
      seen.add(key);
      const m = pick.t.match(DATE_RE);
      const phone = pick.t.match(PHONE_RE);
      const item = {
        when: m ? m[0].replace(/\s+/g, ' ').trim() : '',
        text: pick.t,
        doc: nameOf ? nameOf(c.docId) : '',
        phone: phone ? phone[1] : '',
        full: fullDate(pick.t),
      };
      if (item.when) dated.push(item); else plain.push(item);
    }
    dated.sort((a, b) => (a.full || '9999').localeCompare(b.full || '9999'));
    return dated.concat(plain.slice(0, 2)).slice(0, 12);
  }

  /** 일정 파일(.ics) 문자열 */
  function buildIcs(items, stampIso) {
    const now = (stampIso || new Date().toISOString()).replace(/[-:]/g, '').split('.')[0] + 'Z';
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Dapman//KO', 'CALSCALE:GREGORIAN'];
    items.filter((t) => t.full).forEach((t, i) => {
      const d = t.full.replace(/-/g, '');
      const next = new Date(t.full + 'T00:00:00Z');
      next.setUTCDate(next.getUTCDate() + 1);
      const d2 = next.toISOString().slice(0, 10).replace(/-/g, '');
      const summary = t.text.replace(/[\\;,]/g, ' ').slice(0, 60);
      lines.push(
        'BEGIN:VEVENT',
        `UID:dapman-${now}-${i}@local`,
        `DTSTAMP:${now}`,
        `DTSTART;VALUE=DATE:${d}`,
        `DTEND;VALUE=DATE:${d2}`,
        `SUMMARY:${summary}`,
        'DESCRIPTION:답만에서 추출',
        'END:VEVENT'
      );
    });
    lines.push('END:VCALENDAR');
    return lines.join('\r\n');
  }

  root.DapmanCore = { tokens, chunkText, lexicalRank, bestSentence, splitSentences, extractTodos, fullDate, buildIcs, STOP };
})(window);
