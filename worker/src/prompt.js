/* ─────────────────────────────────────────────────────────────
   prompt.js — 시술 항목 배열 → 이미지 편집 프롬프트 조립
   ------------------------------------------------------------------
   설계 원칙
   1) 결과는 "같은 사람의 진짜 시술 후 사진" — 한국 성형외과·피부과 공식 전후 사례 수준.
   2) 선택한 시술이 바꾸는 부위는 1초 만에 눈에 띄게 바꾼다(작은 보정 금지).
   3) 대신 눈·눈썹·코·입술·표정·수염·헤어·옷·배경·각도는 100% 고정한다.
   4) 모델별 프롬프트 관례가 달라도 되도록 영어 1종으로 통일한다(3개 제공자 모두 영어 지시에 강함).

   v33 (2026-12-10) 재구성
   - 순서를 "무엇을 바꾸는가 → 얼마나 → 무엇을 지키는가"로 바꿨다. 앞에 보존 목록이 길게
     깔리면 모델이 '거의 그대로' 돌려주는 경향이 있었다(실측: 원본 대비 평균 차이 3/255).
   - 'Pixel alignment' 항목 추가: 출력이 입력과 픽셀 단위로 겹쳐야 슬라이더 정렬이 정확하다.
   - 새 붉은 기·잡티·광을 만들지 말 것, 모공·수염 결을 지킬 것을 명시.
   ───────────────────────────────────────────────────────────── */

/** 지원하는 시술 키 (app.js TREATMENTS[].key 와 1:1) */
export const TREATMENT_KEYS = [
  'eye_fat', 'eye_filler', 'eye_rejuran', 'botox3',
  'shurink', 'ulthera', 'inmode', 'thread',
  'filler_naso', 'juvelook',
  'pico', 'potenza', 'rejuran', 'skintox'
];

/** 시술별 편집 지시. zone=변경 허용 부위, effect=변경, avoid=금지 */
const T = {
  eye_fat: {
    ko: '눈밑지방재배치',
    zone: 'the lower eyelids and the under-eye area, from the lash line down to the top of the cheek',
    effect:
      'erase the infraorbital fat bags completely: flatten the bulging pads under both lower lids, remove the deep tear-trough hollow and the dark crescent shadow the bulge casts, ' +
      'and make that whole strip of skin flat, bright, even and taut, sitting at the same level as the cheek. The under-eye must read clean, light and well rested — no bag, no groove, no shadow.',
    avoid:
      'Do not hollow or cave in the under-eye, do not leave a remaining groove or dark band, do not change eye shape, eyelid crease, lash line, iris or gaze direction.'
  },
  eye_filler: {
    ko: '눈밑 필러',
    zone: 'the tear-trough hollow directly under the lower eyelid',
    effect:
      'fill the hollow under the lower lid so the skin sits level with the cheek and catches light evenly, and the dark groove fades to almost nothing.',
    avoid:
      'No puffiness, no lumps, no shiny or stretched skin, no lifting or reshaping of the eyelid, no change in eye shape.'
  },
  eye_rejuran: {
    ko: '리쥬란 아이',
    zone: 'the thin skin within 2-3 mm under the lower lashes',
    effect: 'make that skin visibly denser and smoother: fine crepe lines and tiny wrinkles under the lashes disappear and the surface looks firm and even.',
    avoid: 'No volume change, no change in dark circles or pigmentation, no change in eye shape or eyelid crease.'
  },
  botox3: {
    ko: '주름 보톡스 3부위',
    zone: 'forehead, glabella and outer eye corners',
    effect:
      'smooth away the horizontal forehead lines, the vertical frown lines between the brows and the crow\u2019s feet at the outer eye corners, and relax the bunched muscle bulge above the brows: ' +
      'the forehead is flat, taut and even, the space between the brows is clear, and the outer eye corners are smooth, as if those muscles were fully relaxed. ' +
      'In the after photo the vertical glabellar frown lines (11 lines) and horizontal forehead creases are completely smoothed out \u2014 flat, even skin with no groove or line left at rest.',
    avoid:
      'Do not move, raise, lower or reshape the eyebrows, do not change eyebrow hair, do not widen the eyes, do not change the eyelid crease, do not smooth the rest of the face.'
  },
  shurink: {
    ko: '슈링크 유니버스',
    zone: 'jawline and submental area',
    effect: 'tighten the jawline and the area under the chin clearly: the jaw border becomes a clean slim line and the loose skin under the chin firms up so the chin-to-neck angle sharpens.',
    avoid: 'No volume loss in the cheeks, no narrowing beyond the jaw, no change to chin shape or bite line, no pulled look.'
  },
  ulthera: {
    ko: '울쎄라피',
    zone: 'mid and lower face',
    effect:
      'give a clearly visible non-surgical lift: raise the sagging deep-cheek and mid-cheek soft tissue back up toward the cheekbone, smooth away the heavy jowl fullness beside the mouth, ' +
      'pull the jawline into a defined, slim V-line from the ear down to the chin, and tighten the submental fullness under the chin so the neck is clean. ' +
      'The lower face reads lifted, slim, elastic and younger.',
    avoid:
      'Do not hollow the cheekbone, do not erase the smile folds completely, do not change chin projection, mouth position or bite line, no windswept pulled-back look, no over-softening of the skin.'
  },
  inmode: {
    ko: '인모드 FX+FORMA',
    zone: 'under the chin, along the jaw and the lower cheek',
    effect: 'melt the fullness directly under the chin and along the lower jaw so the double chin disappears and the jaw-to-neck line is sharply defined and slim.',
    avoid: 'Do not slim the cheeks, do not change the chin projection, do not change the mouth or bite line.'
  },
  thread: {
    ko: '실리프팅',
    zone: 'outer cheek and jawline',
    effect:
      'a clear upward lift along the jawline and outer cheek: the jowls are pulled up, the lower face is visibly narrower and the jaw edge is a crisp line, ' +
      'with the corner of the mouth and the outer cheek sitting 3-5 mm higher than in the original.',
    avoid: 'No pulled, tight or windswept look, no dimpling, no change in upper-face width, no change in cheek volume.'
  },
  filler_naso: {
    ko: '팔자 필러',
    zone: 'nasolabial folds, from the side of the nose down to the corner of the mouth',
    effect:
      'restore volume along the fold so its shadow becomes at least 70% lighter: the groove turns into a shallow, soft crease instead of a cut line, ' +
      'and the light on the mid-face runs continuously from the cheek into the upper lip.',
    avoid:
      'Do not add cheek volume, do not lift the mid-face, do not erase the folds completely \u2014 a faint line must remain, and the upper lip must not look puffy.'
  },
  juvelook: {
    ko: '쥬베룩 볼륨',
    zone: 'cheek and temple skin quality',
    effect:
      'the mid-face looks replumped and supported: the cheek volume lost under the cheekbone comes back, the hollow beside the nose fills slightly, ' +
      'and at the same time the skin looks firmer, denser and finer, with smaller-looking pores and a tighter surface.',
    avoid: 'No whitening, no change in jaw contour, no over-filled or puffy cheek.'
  },
  pico: {
    ko: '피코토닝',
    zone: 'the whole face skin, especially the cheeks, nose and the area around the mouth',
    effect:
      'even out the skin tone dramatically: remove the red flush and visible capillaries on the cheeks and nose, clear the scattered pigment spots, freckles, sun spots and post-acne marks, ' +
      'shrink and refine the pores, and lift the whole face to a brighter, clearer, more uniform tone \u2014 about 1.5 shades lighter and cleaner, with the translucent glass-skin look of a Korean dermatology tone-up case.',
    avoid:
      'Do not change the person\u2019s ethnic undertone or turn the skin grey or white, do not erase moles, birthmarks or beauty marks, do not plastic-smooth the texture or lose the natural skin grain, do not change lip colour.'
  },
  potenza: {
    ko: '포텐자 니들RF',
    zone: 'cheeks and the skin beside the nose',
    effect: 'visibly refine the skin: enlarged pores shrink, shallow acne scars flatten, and the surface looks smoother and more even.',
    avoid: 'Keep natural skin texture and oiliness, do not erase all pores, do not change skin colour.'
  },
  rejuran: {
    ko: '리쥬란 힐러',
    zone: 'cheeks, jaw and the fine lines of the lower face',
    effect: 'the skin looks tighter and more elastic: dehydration lines and fine creases soften clearly and the surface looks plump and even.',
    avoid: 'No volume change, no whitening, no change in facial contours.'
  },
  skintox: {
    ko: '스킨보톡스',
    zone: 'T-zone and cheeks',
    effect: 'refine the pores of the T-zone and cheeks and cut the shine so the skin looks matte, tight and clean.',
    avoid: 'No colour change, no smoothing away of texture, no change in facial shape.'
  }
};

/** 서로 상충하는 조합에 대한 추가 지시 */
const CONFLICTS = [
  {
    pair: ['eye_fat', 'eye_filler'],
    note:
      'Under-eye: reduce the fat-pad bulge first, and fill ONLY the tear-trough hollow below it. ' +
      'Do not overfill; the area must not look puffy or "filled".'
  },
  {
    pair: ['shurink', 'thread'],
    note: 'Lifting treatments combined: apply one clear lift, not two stacked lifts that distort the face.'
  },
  {
    pair: ['ulthera', 'inmode'],
    note: 'Both tighten the lower face: apply a single, strong tightening of the jaw and chin \u2014 do not double the effect into a pulled look.'
  },
  {
    pair: ['eye_fat', 'eye_rejuran'],
    note: 'Under-eye: fix the structural bulge/shadow first; skin-quality change stays secondary and must not look airbrushed.'
  }
];

const INTENSITY_TEXT = {
  subtle:
    'Apply the change at a conservative, clinically plausible level: about 20-25% of a fully healed result. Someone who knows the person should notice "they look better rested", not "this is retouched".',
  normal:
    'Apply a clear, natural result: about 45-60% of a fully healed result. In a before/after side-by-side the treated areas must read as visibly improved, still believable as the same person on the same day.',
  strong:
    'This is the "after" photo of a real clinic case, fully healed: apply the result at 80-95% of what the treatment can achieve. ' +
    'The difference must be obvious at a glance \u2014 one second, no zooming, no explanation \u2014 exactly like the official before-and-after photos on a Korean dermatology or plastic-surgery website. ' +
    'Go bold on the treated areas: remove the whole bag, lift the whole jawline, smooth the whole wrinkle, clear the whole tone. ' +
    'It must still be a photograph of the same person, not a beauty filter and not a different face.'
};

/** 시술 키에서 사람이 읽는 부위 설명 (프롬프트용) */
function label(k) {
  return k.replace(/_/g, ' ');
}

/** 리프팅 계열 — 얼굴 '윤곽'이 실제로 바뀌어야 하는 시술 */
const LIFT_KEYS = ['ulthera', 'shurink', 'inmode', 'thread'];

/** '측정 가능한 최소 변화' — 이 정도도 안 되면 실패 */
const MINIMUM = {
  eye_fat: '- under-eye: the fat bulge and the dark crescent are gone; that strip now matches the cheek brightness (no grey band left).',
  eye_filler: '- tear trough: the hollow is filled level with the cheek; no groove shadow remains in normal room light.',
  eye_rejuran: '- under-lash skin: fine crepe lines gone; surface reads dense and even at 100% zoom.',
  botox3: '- forehead and glabella: every horizontal forehead line and both vertical frown lines are flattened; at rest the skin is smooth, not just softened.',
  shurink: '- jaw: the jawline is drawn in and up; the soft pad under the chin is smaller and the neck angle sharper.',
  ulthera: '- lower face: the jawline is a slim V, the jowl beside the mouth is lifted, and the double chin under the jaw is reduced to a flat plane.',
  inmode: '- submental: the fullness under the chin is visibly smaller and the jaw-to-neck line is a defined edge.',
  thread: '- outer cheek and jaw: lifted upward; the lower face is narrower and the jaw edge crisp.',
  filler_naso: '- nasolabial fold: shadow reduced by at least 70%, a faint soft line only.',
  juvelook: '- mid-face: cheek support restored and skin finer; the hollow beside the nose is shallower.',
  pico: '- tone: redness and scattered spots cleared across cheeks and nose; the whole face reads 1-1.5 shades brighter and more even.',
  potenza: '- pores and shallow scars on the cheeks and beside the nose are visibly smaller and flatter.',
  rejuran: '- dehydration lines and fine creases on the cheeks and lower face are clearly softened; skin looks plumper.',
  skintox: '- T-zone pores refined and shine cut; the skin looks matte and tight.'
};

/**
 * @param {object} o
 * @param {string[]} o.treatments  시술 키 배열 (1~5개)
 * @param {'subtle'|'normal'|'strong'} [o.intensity]
 * @param {string} [o.aspectRatio] 출력 비율 (예: '4:5')
 * @param {boolean} [o.sameFrame]  원본과 같은 프레임/구도 유지 (기본 true)
 * @returns {string} 영어 편집 프롬프트
 */
export function buildPrompt({ treatments, intensity = 'strong', aspectRatio = '4:5', sameFrame = true }) {
  const keys = [...new Set((treatments || []).filter(k => T[k]))];
  if (!keys.length) throw new Error('no_treatments');
  const liftSel = keys.filter(k => LIFT_KEYS.includes(k));

  const L = [];
  const push = (...xs) => xs.forEach(x => L.push(x));

  /* ── 0. 역할 ── */
  push(
    'You are a senior retoucher at a Korean dermatology and plastic-surgery clinic, preparing the official "after" photo of a before-and-after case.',
    'Input: one photograph of a real patient. Output: the same photograph, same moment in the same room, same crop, after the treatments listed below have fully healed. ' +
      'It must look like a real clinical result photo \u2014 not a retouched beauty image and not a different person.',
    ''
  );

  /* ── 1. 무엇을 바꾸는가 (맨 앞) ── */
  push('CHANGE THESE AREAS — this is the whole point of the image');
  keys.forEach((k, i) => {
    const t = T[k];
    push(`${i + 1}. ${label(k)} \u2014 area: ${t.zone}. Change: ${t.effect} Do not: ${t.avoid}`);
  });
  push('');

  const notes = CONFLICTS.filter(c => c.pair.every(p => keys.includes(p))).map(c => '- ' + c.note);
  if (notes.length) {
    push('COMBINATION RULES');
    notes.forEach(n => push(n));
    push('');
  }

  if (liftSel.length) {
    push('LOWER-FACE LIFT \u2014 THE SILHOUETTE MUST CHANGE');
    push(
      '- Compare the face outline, not just the skin: the widest point of the lower face must become clearly narrower than in the original, ' +
      'roughly 8-12% narrower at the jaw angle on both sides, and the chin-to-neck line must become a clean, sharp angle instead of a soft slope.'
    );
    push(
      '- On an image about 900 pixels wide that means the new jaw edge sits roughly 15-25 pixels inside the old one at the jaw angle, on both sides. ' +
      'If you measure less than that, widen the correction.'
    );
    push(
      '- The soft tissue hanging below the jawbone and under the chin (double-chin fullness, jowls beside the mouth) is drawn up and back: in the after photo there is no rounded pad under the chin, ' +
      'no shadow under the jaw, and the jawbone edge reads as one continuous line from the ear to the chin.'
    );
    push(
      '- The cheek mass sits slightly higher and flatter, the nasolabial shadow is lighter, and the mouth corners sit no lower than in the original.'
    );
    push(
      '- This is a contour change, not a blur: keep the same skin texture, the same stubble and the same beard shadow on the jaw, and keep the ears, sideburns and hairline in exactly the same place. ' +
      'The result must look like the same man photographed after a real lifting course \u2014 slimmer, tighter lower face, same face.'
    );
    push(
      '- The new outline is one smooth curve from the ear, past the jaw angle, to the chin: no notch, step, kink or doubled edge anywhere along it, ' +
      'and the skin-to-background edge keeps its natural soft shadow instead of a cut-out or pasted look. ' +
      'Everything behind the face (chair, wall, collar, hair) must stay exactly where it was \u2014 only the face outline moves.'
    );
    push('');
  }

  push('MEASURABLE MINIMUM (a treated area that still looks like the original is a failed result)');
  keys.forEach(k => { if (MINIMUM[k]) push(MINIMUM[k]); });
  push('');

  push('HOW MUCH');
  push(INTENSITY_TEXT[intensity] || INTENSITY_TEXT.strong);
  push(
    '- Never return the input unchanged. If your result could pass as the untouched photo, you have failed: redo the treated areas at full strength.'
  );
  push(
    '- When in doubt between "too subtle" and "slightly too strong", choose slightly too strong, then check that identity and the crop still hold.'
  );
  push('');

  /* ── 2. 무엇을 지키는가 ── */
  push('KEEP EVERYTHING ELSE EXACTLY AS IT IS');
  push(
    '- Identity: same person, same face, same bone structure, same facial proportions, same age, same ethnicity and skin undertone. The patient must be instantly recognisable as the same individual.'
  );
  push(
    '- Eyes: same eye shape, size and opening, same eyelid crease, same inner corner, same lash line, same iris colour and pattern, same catchlights, same gaze direction.'
  );
  push('- Eyebrows: exactly the same position, height, arch, thickness, shape, hair direction and stray hairs.');
  push('- Nose: same length, width, bridge, tip, nostril shape and shadow.');
  push('- Lips: same shape, thickness, cupid\u2019s bow, corners, colour and the same slight parting.');
  push('- Expression: same mouth position (closed stays closed), same cheek position, no new teeth.');
  push(
    '- Hair and facial hair: same hairstyle, hairline, parting and flyaways; every stubble hair, the grey mix and the patchy pattern on the moustache area, chin and jaw. ' +
      'Do not blur, smudge, lighten or fill in the stubble, and never let it turn into a grey stain.'
  );
  push(
    '- Camera and scene: same framing, crop, zoom, perspective, head angle and tilt; same background, furniture, clothing and collar, lighting direction, colour temperature, white balance and shadows.'
  );
  push(
    '- Pixel alignment: the output is the same frame at the same size. The pupils, the nostrils, the mouth corners and the outer eye corners must sit at the same pixel position as in the input. ' +
      'Do not zoom in, zoom out, pan, rotate, crop tighter or add empty space \u2014 the two images must overlay exactly.'
  );
  push(
    '- Skin colour and marks: keep the same tone, the same redness, the same moles, freckles and blemishes exactly where they are. ' +
      'Do not add new redness, flushing, rashes, veins, shine or spots, and do not remove ones that already exist unless a treatment above says so.'
  );
  push('- Skin texture: keep real pores and the fine skin grain at 100% zoom. No airbrushing, no plastic skin, no beauty-filter look, no added glow.');
  push(
    '- Do not slim, widen, lengthen or shorten the face, do not enlarge the eyes, do not reshape the nose, lips, ears or chin \u2014 beyond what the listed treatments require.'
  );
  push('- Do not add makeup, false lashes, teeth whitening, a tan, a vignette, text, logo or watermark; do not change body weight, neck width or shoulders.');
  push('');

  /* ── 3. 출력 규격 ── */
  push('FRAMING AND OUTPUT');
  push(
    `- Output aspect ratio: ${aspectRatio}. Keep the subject at exactly the same size and position inside the frame; do not zoom, crop, re-frame, mirror or add empty space.`
  );
  push(
    '- Photorealistic, matching the input resolution' +
      (sameFrame ? ', with exactly the same crop (no zoom, no re-framing)' : '') + '. No split screen, no border, no collage.'
  );
  push('');

  push('FINAL CHECK (do this silently before returning the image)');
  push('1. Look at the treated areas only: are they obvious at a glance? If a treated area still looks like the original, apply it more strongly and produce the image again.');
  push('2. Compare jaw, under-eye, forehead and skin tone with the input at thumbnail size: if the two photos look the same, you have not done the job.');
  push('3. Now check the KEEP list: identity, eyes, brows, nose, lips, hair, clothes, background and crop must be unchanged.');
  push('- If a requested change cannot be applied convincingly, apply less of it rather than inventing detail.');

  return L.join('\n');
}

/** 프롬프트에 실제로 반영된 시술만 돌려준다 (응답 meta용) */
export function normalizeTreatments(list, max = 5) {
  const out = [];
  for (const k of Array.isArray(list) ? list : []) {
    if (typeof k === 'string' && T[k] && !out.includes(k)) out.push(k);
    if (out.length >= max) break;
  }
  return out;
}

export function treatmentNameKo(key) {
  return T[key] ? T[key].ko : key;
}
