/* ─────────────────────────────────────────────────────────────
   legal.js — AI 응답 후처리 안전 필터
   ------------------------------------------------------------------
   왜 필요한가:
   AI는 프롬프트를 어기고 "진단·처방·질환·치료·의사" 같은 의료법상
   문제가 되는 단어를 섞어 쓸 수 있다. 프롬프트로 한 번 막고,
   응답을 받은 뒤 이 필터로 한 번 더 지운다(2중).

   설계:
   - 긴 표현 → 짧은 표현 순서로 치환한다(예: '피부과 전문의' → '상담').
   - 치환 후에도 남는 금지어가 있으면 같은 사전으로 한 번 더 돌린다.
   - 그래도 남으면 그 단어만 '·'로 지운다(빈 문자열이 되어 문장이
     붙어버리는 것보다 안전).
   - 문장을 통째로 버리지 않는다. 정보 손실이 크고, 사용자에게는
     "말이 빠진 리포트"가 더 이상하다.
   ───────────────────────────────────────────────────────────── */

/** 금지어 → 대체어. 배열 순서가 곧 적용 순서다(긴 것 먼저). */
export const REPLACEMENTS = [
  ['피부과 전문의', '상담'],
  ['피부 전문의', '상담'],
  ['전문의', '상담'],
  ['진단서', '분석 결과'],
  ['진단명', '피부 고민'],
  ['진단', '분석'],
  ['처방전', '권장안'],
  ['처방', '권장'],
  ['질환', '피부 고민'],
  ['치료제', '관리 제품'],
  ['치료', '관리'],
  ['진료', '상담'],
  ['병명', '피부 고민'],
  ['의사', '상담']
];

/** 남아 있으면 안 되는 단어(테스트·최종 검증용) */
export const BANNED = ['전문의', '진단', '처방', '질환', '치료', '진료', '병명', '의사'];

const BANNED_RE = new RegExp(BANNED.join('|'), 'g');

/** 문자열 하나 정리 */
export function sanitizeText(input, maxLen = 600) {
  let s = typeof input === 'string' ? input : '';
  for (const [from, to] of REPLACEMENTS) {
    if (s.includes(from)) s = s.split(from).join(to);
  }
  // 남은 금지어(사전에 없는 조합)는 한 번 더
  if (BANNED_RE.test(s)) {
    BANNED_RE.lastIndex = 0;
    for (const [from, to] of REPLACEMENTS) {
      if (s.includes(from)) s = s.split(from).join(to);
    }
    BANNED_RE.lastIndex = 0;
    s = s.replace(BANNED_RE, '·');
  }
  BANNED_RE.lastIndex = 0;
  s = s.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' ').trim();
  if (s.length > maxLen) s = s.slice(0, maxLen).replace(/[ ,·]+$/, '') + '…';
  return s;
}

/** 남은 금지어 목록 (없으면 빈 배열) */
export function findBanned(text) {
  const hits = String(text || '').match(new RegExp(BANNED.join('|'), 'g'));
  return hits ? [...new Set(hits)] : [];
}

/** 객체·배열 깊은 순회하며 문자열만 정리 */
export function sanitizeDeep(node, depth = 0) {
  if (depth > 6 || node == null) return node;
  if (typeof node === 'string') return sanitizeText(node);
  if (Array.isArray(node)) return node.map(v => sanitizeDeep(v, depth + 1));
  if (typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = sanitizeDeep(v, depth + 1);
    return out;
  }
  return node;
}
