/* ─────────────────────────────────────────────────────────────
   얼굴나이 랩 · AI 얼굴 차트·시세 참고 정보 · app.js
   사진은 이 파일 안에서만 처리됩니다 (서버 전송 없음).
   - 얼굴 인식: MediaPipe Face Landmarker (공개 CDN, 사진 데이터는 전송하지 않음)
   - 실패 시: 피부색 영역 기반 간이 측정으로 자동 대체
   - 보정: 얼굴 타원 안쪽 피부에만. 눈·눈썹·입술·콧구멍·목·옷·배경은 건드리지 않음.
   ───────────────────────────────────────────────────────────── */
(() => {
'use strict';

const CDN_VISION = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
const CDN_WASM   = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const MODEL_URL  = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

const ANALYSIS_FACE_W = 300;
const ANALYSIS_MAX    = 900;
const RENDER_FACE_W   = 620;
const RENDER_MAX      = 1350;
const RENDER_MAX_UP   = 1.7;

/* ── 0. 차트 데이터 ─────────────────────────────────────────── */

/* 측정 캘리브레이션 — 사진 신호 → 0~1 정규화 구간 */
const CAL = {
  darkDepth: [0.05, 0.18],   // 눈밑 가장 어두운 띠 깊이
  bag:       [4, 18],        // 눈밑 경계 대비(불룩)
  trough:    [0.02, 0.18],   // 눈물고랑 깊이
  wrinkle:   [2.4, 13.5],    // 이마·미간 주름 대비
  crow:      [5.0, 22],
  fold:      [3.0, 15.0],    // 팔자 그늘
  hollow:    [0.03, 0.13],    // 볼 꺼짐(같은 쪽 볼 대비)
  tex:       [6.0, 19.0],
  pore:      [7.0, 21.0],
  jawSharp:  [2.0, 13.0],
  jowl:      [0.80, 0.95],
  submental: [0.34, 0.56],   // 턱밑 그늘
  mottle:    [0.030, 0.110], // 색 불균일 폭
  dull:      [0.16, 0.42],   // 칙칙함(밝기 부족)
  red:       [0.24, 0.38],   // (R-G)/L
  redVar:    [0.020, 0.075],
  yellow:    [0.25, 0.40]
};

const AREA_WEIGHT = { eye: .24, wrinkle: .18, cheek: .16, jaw: .16, pore: .10, tone: .10, redness: .06 };

const AREAS = [
  { key: 'eye',     name: '눈밑',            sub: '지방·다크·꺼짐' },
  { key: 'wrinkle', name: '이마·미간·눈가',  sub: '표정 주름' },
  { key: 'cheek',   name: '팔자·중안부',     sub: '볼륨·그늘' },
  { key: 'jaw',     name: '턱선·이중턱',     sub: '하관 윤곽·처짐' },
  { key: 'pore',    name: '모공·피부결',      sub: '결·흉터' },
  { key: 'tone',    name: '색소·톤',         sub: '기미·잡티·칙칙함' },
  { key: 'redness', name: '홍조·장벽',       sub: '붉은기·민감' }
];

const CATS = [
  { id: 'all',    name: '전체' },
  { id: 'eye',    name: '눈밑' },
  { id: 'wrinkle',name: '주름·보톡스' },
  { id: 'lift',   name: '리프팅' },
  { id: 'volume', name: '윤곽·볼륨' },
  { id: 'skin',   name: '피부결·색소' }
];

/* 시술 14종 — 가격 단위: 만 원. p1=1회, ps=권장 횟수, pk=권장 코스 총액 */
const TREATMENTS = [
  {
    key: 'eye_fat', cat: 'eye', icon: '👁️', name: '눈밑지방재배치', short: '눈밑 재배치',
    tag: '구조 교정 · 수술', area: ['eye'],
    eff: { eye: 30 },
    pain: 2, time: '1시간 (수면마취)', down: '붓기 1~2주 · 멍 2주 (최종 안정 3개월)', downDays: 14,
    keep: '반영구(지방 이동)', keepM: 60, cycle: '재수술 시 300만 원 이상',
    range: '100만~250만 (결막 100~160 · 피부절개 150~250)',
    opts: [
      { id: 'conj', label: '결막 접근', note: '피부 절개 없음 · 흉터 없음', p1: 130, ps: 1, pk: 130 },
      { id: 'skin', label: '피부 절개(하안검 병행)', note: '피부 처짐까지 정리', p1: 200, ps: 1, pk: 200 }
    ],
    why: '눈밑이 불룩하고 그 아래가 꺼져 그늘이 길게 질 때',
    fact: '지방을 없애는 수술이 아니라 옮기는 구조 교정입니다. 지방 돌출과 눈물고랑 꺼짐이 같이 있어야 효과가 크고, 색소형·혈관형 다크서클이면 수술로 달라지지 않습니다. 40~50대는 피부 처짐이 겹치면 하안검을 함께 봐야 하고, 안검외반·복시는 드물지만 생길 수 있습니다.'
  },
  {
    key: 'eye_filler', cat: 'eye', icon: '💧', name: '눈밑 필러 (1cc)', short: '눈밑 필러',
    tag: '꺼짐 보충', area: ['eye'],
    eff: { eye: 16 },
    pain: 2, time: '20분 (마취 20분)', down: '멍·붓기 2~5일', downDays: 5,
    keep: '6~12개월', keepM: 9, cycle: '6~12개월마다 리터치',
    range: '20만~40만 (1cc)',
    opts: [
      { id: 'dom', label: '국산 1cc', note: '아띠에르·리쥬비엘급', p1: 25, ps: 1, pk: 25 },
      { id: 'imp', label: '수입 1cc', note: '레스틸렌·벨로테로급', p1: 38, ps: 1, pk: 38 }
    ],
    why: '꺼진 눈물고랑을 받쳐 그늘을 없앨 때',
    fact: '꺼짐 없이 색소만 있는 눈밑에는 채울 골이 없어 과하게 채워지고 비쳐 보입니다. 아침마다 눈밑이 잘 붓는 편이면 붓기가 오래갑니다. 지방이 크게 튀어나온 지방형은 필러가 아니라 재배치 영역입니다.'
  },
  {
    key: 'eye_rejuran', cat: 'eye', icon: '🌿', name: '리쥬란 아이 (1cc)', short: '리쥬란 아이',
    tag: '눈가 결·탄력', area: ['eye', 'pore'],
    eff: { eye: 11, pore: 5 },
    pain: 2, time: '10분 (마취 30분)', down: '엠보싱 1~3일 · 바늘자국 2~3일', downDays: 3,
    keep: '3~6개월', keepM: 4, cycle: '4주 간격 3회 → 3~6개월 유지',
    range: '18만~30만 (1cc) · 3회 50만~70만',
    opts: [
      { id: 'p1', label: '1회', note: '체험', p1: 22, ps: 3, pk: 60 },
      { id: 'p3', label: '3회 코스', note: '4주 간격', p1: 22, ps: 3, pk: 58 }
    ],
    why: '눈가 피부가 얇고 잔주름·건조가 같이 보일 때',
    fact: '리쥬란은 볼륨을 채우는 제품이 아닙니다. 꺼짐이 뚜렷하면 효과가 제한적이고 색소형 다크서클에도 큰 변화를 기대하기 어렵습니다. 눈가 진피는 0.5mm 안팎이라 깊이를 잘못 잡으면 엠보가 오래 갑니다.'
  },
  {
    key: 'botox3', cat: 'wrinkle', icon: '💉', name: '주름 보톡스 (이마·미간·눈가 3부위)', short: '주름 보톡스',
    tag: '표정 주름 · 가장 가성비', area: ['wrinkle', 'eye'],
    eff: { wrinkle: 34, eye: 5 },
    pain: 1, time: '10분', down: '거의 없음 (주사 자국 1~2시간)', downDays: 0,
    keep: '3~6개월', keepM: 4, cycle: '3~6개월 (3개월 이내 반복은 내성 위험)',
    range: '1부위 3만~8만 · 3부위 9만~20만',
    opts: [
      { id: 'core',  label: '코어톡스 (국산)', note: '복합단백질 제거 · 3부위 9.7만', p1: 9.7, ps: 1, pk: 9.7 },
      { id: 'xeomin',label: '제오민 (수입)', note: '순수톡신 · 3부위 15만', p1: 15, ps: 1, pk: 15 },
      { id: 'allergan', label: '엘러간 (오리지널)', note: '임상 데이터 최다 · 3부위 20만', p1: 20, ps: 1, pk: 20 }
    ],
    why: '표정 지을 때만 이마·미간에 주름이 서고, 무표정에서는 옅어질 때',
    fact: '내성은 국산·수입 차이보다 “3개월보다 짧은 간격, 3주 안 덧맞기, 많은 누적 용량”에서 갈립니다. 눈가 3부위를 한 번에 세게 넣으면 표정이 굳고 눈썹이 처져 보일 수 있어, 상담에서 눈썹 라인을 확인해야 합니다.'
  },
  {
    key: 'shurink', cat: 'lift', icon: '✨', name: '슈링크 유니버스 300샷', short: '슈링크',
    tag: '유지관리형 리프팅', area: ['jaw', 'cheek'],
    eff: { jaw: 15, cheek: 9 },
    pain: 2, time: '15~20분', down: '거의 없음 (붉은기 수시간)', downDays: 0,
    keep: '3~6개월', keepM: 4, cycle: '3~6개월마다',
    range: '10만~29만 (300샷) · 3회 45만~60만',
    opts: [
      { id: 'p1', label: '1회', note: '체험', p1: 18, ps: 3, pk: 45 },
      { id: 'p3', label: '3회 코스', note: '3~6개월 간격', p1: 18, ps: 3, pk: 45 }
    ],
    why: '처짐이 이제 시작됐고 3~6개월마다 관리할 수 있을 때',
    fact: '같은 300샷이라도 4.5mm(근막)에 몇 샷, 3.0mm(진피)에 몇 샷을 나눴는지가 결과를 가릅니다. 얕은 층에만 쓰면 윤곽은 거의 안 바뀝니다. 볼살이 적은 얼굴은 깊은 열이 몰리면 볼패임이 생겨 샷을 줄여야 합니다.'
  },
  {
    key: 'ulthera', cat: 'lift', icon: '🔦', name: '울쎄라피 프라임 300샷', short: '울쎄라',
    tag: '한 번에 정리', area: ['jaw', 'cheek'],
    eff: { jaw: 24, cheek: 13 },
    pain: 4, time: '40~60분 (마취 30분)', down: '붓기·뻐근함 3~7일', downDays: 7,
    keep: '6~12개월', keepM: 9, cycle: '1년 1회',
    range: '59만~130만 (300샷) · 일반가 90만~200만',
    opts: [
      { id: 'p1', label: '300샷 1회', note: '하관 위주', p1: 110, ps: 1, pk: 110 },
      { id: 'p600', label: '600샷 1회', note: '얼굴 전체+목', p1: 200, ps: 1, pk: 200 }
    ],
    why: '턱선이 이미 내려앉아 한 번에 정리하고 싶을 때',
    fact: '초음파 영상으로 층을 보며 쏘는 장비라 처짐이 뚜렷할 때 값어치가 있습니다. 300샷은 하관 위주라 얼굴 전체·목까지는 400~600샷이 필요합니다. 효과는 1~3개월에 걸쳐 서서히 나오므로 2주 뒤 사진에서는 차이가 작습니다.'
  },
  {
    key: 'inmode', cat: 'lift', icon: '🔥', name: '인모드 FX+FORMA (듀얼)', short: '인모드',
    tag: '지방+탄력', area: ['jaw', 'cheek', 'pore'],
    eff: { jaw: 14, cheek: 8, pore: 5 },
    pain: 2, time: '20분', down: '붉은 자국 1~3일 · 흡입 자국 3~7일', downDays: 7,
    keep: '3~6개월 (FX 지방 감소는 오래)', keepM: 4, cycle: '4주 간격 3회 → 3~6개월 유지',
    range: '26만~35만 (듀얼 1회) · 3회 89만~100만',
    opts: [
      { id: 'p1', label: '1회', note: '듀얼모드', p1: 30, ps: 3, pk: 89 },
      { id: 'p3', label: '3회 코스', note: '4주 간격', p1: 30, ps: 3, pk: 89 }
    ],
    why: '턱밑에 잡히는 지방과 피부 처짐이 같이 있을 때',
    fact: 'FORMA는 진피 탄력, FX는 지방세포 감소로 작용층이 다릅니다. 턱밑에 잡히는 게 지방이면 FX, 피부가 늘어진 게 원인이면 FORMA입니다. 볼 지방이 원래 얇으면 FX 뒤 볼패임이 생길 수 있습니다.'
  },
  {
    key: 'thread', cat: 'lift', icon: '🧵', name: '실리프팅 (민트실 8줄)', short: '실리프팅',
    tag: '즉시 당김', area: ['jaw', 'cheek'],
    eff: { jaw: 17, cheek: 11 },
    pain: 3, time: '30분', down: '붓기·멍 3~7일 · 당김 1~2주', downDays: 7,
    keep: '6~12개월', keepM: 8, cycle: '6개월 이후',
    range: '4줄 40만~49만 · 8줄 60만~74만',
    opts: [
      { id: 'n4', label: '4줄', note: '팔자·턱라인', p1: 42, ps: 1, pk: 42 },
      { id: 'n8', label: '8줄', note: '옆볼까지', p1: 60, ps: 1, pk: 60 }
    ],
    why: '즉시 당김이 필요하지만 수술은 피하고 싶을 때',
    fact: '후기 1,749건 정리에서 13줄 이상은 후회 비율이 2배 이상, 붓기 평균도 10일로 늘었습니다. 실 개수를 2배로 늘려도 개선 차이가 없었다는 비교 연구도 있습니다. 표정이 많은 팔자·입가에 단단한 실을 쓰면 돌출될 수 있습니다.'
  },
  {
    key: 'filler_naso', cat: 'volume', icon: '🫧', name: '팔자 필러 (1cc)', short: '팔자 필러',
    tag: '골 보충', area: ['cheek'],
    eff: { cheek: 13 },
    pain: 2, time: '15분', down: '멍·붓기 1~2주', downDays: 10,
    keep: '4~12개월 (국산 4~8 · 수입 6~12)', keepM: 6, cycle: '6~12개월마다',
    range: '국산 12만~18만 · 수입 29만~43만',
    opts: [
      { id: 'dom', label: '국산 1cc', note: '아띠에르·리쥬비엘', p1: 15, ps: 1, pk: 15 },
      { id: 'imp', label: '수입 1cc', note: '벨로테로·레스틸렌', p1: 32, ps: 1, pk: 32 }
    ],
    why: '볼륨이 빠져 골이 파인 팔자일 때',
    fact: '팔자만 과하게 채우면 입가가 두툼해 보입니다. 처짐 때문에 접힌 선이면 필러로는 한계고 리프팅이 맞습니다. 항응고제 복용 중이면 멍이 커지고, 같은 자리에 반복하면 뭉칠 수 있습니다.'
  },
  {
    key: 'juvelook', cat: 'volume', icon: '💠', name: '쥬베룩 볼륨 (1바이알)', short: '쥬베룩 볼륨',
    tag: '콜라겐 볼륨', area: ['cheek', 'pore', 'tone'],
    eff: { cheek: 15, pore: 6, tone: 4 },
    pain: 2, time: '20분', down: '붓기 2~5일', downDays: 5,
    keep: '12~18개월 (3회 시 1.5~2년)', keepM: 12, cycle: '1개월 간격 3회',
    range: '28만~59만 (1바이알) · 3회 75만~150만',
    opts: [
      { id: 'p1', label: '1회', note: '1바이알', p1: 45, ps: 3, pk: 100 },
      { id: 'p3', label: '3회 코스', note: '1개월 간격', p1: 45, ps: 3, pk: 100 }
    ],
    why: '볼·팔자가 꺼져 볼륨을 천천히 채우고 싶을 때',
    fact: '콜라겐 생성량을 예측하기 어려워 결절이 생길 수 있고, 생기면 녹일 수 없습니다. 한 바이알을 나눠 쓰는 곳은 감염→결절 위험이 커집니다. 코·입술·턱끝처럼 모양을 만드는 부위에는 맞지 않습니다.'
  },
  {
    key: 'pico', cat: 'skin', icon: '🌟', name: '피코토닝', short: '피코토닝',
    tag: '잡티·톤', area: ['tone', 'pore'],
    eff: { tone: 20, pore: 4 },
    pain: 1, time: '10~15분', down: '거의 없음 (붉은기 수시간)', downDays: 0,
    keep: '누적 (회차)', keepM: 3, cycle: '2~4주 간격 5~10회',
    range: '1회 6만~20만 · 5회 25만~85만',
    opts: [
      { id: 'p1', label: '1회', note: '체험', p1: 12, ps: 5, pk: 45 },
      { id: 'p5', label: '5회 코스', note: '2~4주 간격', p1: 12, ps: 5, pk: 45 }
    ],
    why: '잡티·기미가 넓게 퍼져 톤이 지저분할 때',
    fact: '1회로 끝나는 시술이 아닙니다. 색소가 단계적으로 부서지고 배출돼야 해서 5회 이상이 기본입니다. 홍조·혈관성 붉은기는 피코토닝이 아니라 혈관 레이저 영역이라, 같이 있으면 따로 설계해야 합니다.'
  },
  {
    key: 'potenza', cat: 'skin', icon: '🔬', name: '포텐자 니들RF', short: '포텐자',
    tag: '모공·흉터', area: ['pore', 'cheek'],
    eff: { pore: 17, cheek: 5 },
    pain: 3, time: '30분 (마취 30분)', down: '붉은기·딱지 2~4일', downDays: 4,
    keep: '누적', keepM: 3, cycle: '3~4주 간격 3회 이상',
    range: '1회 19만~25만 (팁값 별도 3만) · 3회 42만~60만',
    opts: [
      { id: 'p1', label: '1회', note: '팁값 별도', p1: 23, ps: 3, pk: 60 },
      { id: 'p3', label: '3회 코스', note: '3~4주 간격', p1: 23, ps: 3, pk: 60 }
    ],
    why: '모공·흉터·피부결이 함께 고민일 때',
    fact: '모공을 “없애는” 시술은 없습니다. 넓어진 모공은 결을 세우는 접근이고 3회 이상 쌓아야 보입니다. 팁값이 별도인 곳이 많아 1회 23만 원이 실제로는 26만 원이 될 수 있습니다.'
  },
  {
    key: 'rejuran', cat: 'skin', icon: '🐟', name: '리쥬란 힐러 2cc', short: '리쥬란 힐러',
    tag: '재생·장벽', area: ['pore', 'cheek', 'tone'],
    eff: { pore: 12, cheek: 7, tone: 4 },
    pain: 2, time: '10분 (마취 30분)', down: '엠보싱 2~3일 · 멍 3~7일', downDays: 3,
    keep: '3~6개월', keepM: 4, cycle: '2~4주 간격 3~4회',
    range: '15만~37만 (2cc) · 3회 55만~90만',
    opts: [
      { id: 'p1', label: '1회', note: '2cc', p1: 25, ps: 3, pk: 65 },
      { id: 'p3', label: '3회 코스', note: '2~4주 간격', p1: 25, ps: 3, pk: 65 }
    ],
    why: '속건조·장벽이 무너져 결이 거칠 때',
    fact: '맞은 자리가 볼록해지는 엠보는 2~3일이면 가라앉지만 중요한 일정은 1~2주 앞두고 받아야 합니다. 눈밑은 진피가 0.5mm라 눈가 전용 제품을 따로 씁니다.'
  },
  {
    key: 'skintox', cat: 'skin', icon: '💦', name: '스킨보톡스 (얼굴 전체)', short: '스킨보톡스',
    tag: '모공·잔주름', area: ['pore', 'cheek'],
    eff: { pore: 13, cheek: 4 },
    pain: 1, time: '10분', down: '거의 없음 (주사 자국)', downDays: 0,
    keep: '2~3개월', keepM: 3, cycle: '3개월 이후',
    range: '국산 10만~20만 · 수입 20만~35만',
    opts: [
      { id: 'dom', label: '국산', note: '코어톡스·나보타', p1: 20, ps: 1, pk: 20 },
      { id: 'imp', label: '수입', note: '제오민·엘러간', p1: 30, ps: 1, pk: 30 }
    ],
    why: '모공·잔주름·피지가 넓은 면에 퍼져 있을 때',
    fact: '피부층에 넣는 방식이라 항체 형성이 더 잘 될 수 있습니다. 2개월 안에 반복하면 내성 위험이 올라갑니다. 유지가 2~3개월로 짧아 “가성비”로 보면 반복 비용이 큽니다.'
  }
];
const TX = Object.fromEntries(TREATMENTS.map(t => [t.key, t]));

const PLANS = [
  {
    id: 'value', icon: '💡', name: '가성비 입문', sub: '당일 티 안 나고 50만 원 이하',
    pick: { botox3: 'core', pico: 'p1', skintox: 'dom' },
    why: '눈에 띄는 변화는 주름에서 먼저 옵니다. 이마·미간 보톡스(국산)에 톤·모공을 얹으면 다운타임이 사실상 0일이라, 중요한 일정 전에도 무리 없이 시작할 수 있습니다.',
    caveat: '보톡스는 3개월 지나면 힘이 돌아옵니다. 유지하려면 1년에 3~4회로 계산해야 실제 비용이 나옵니다.'
  },
  {
    id: 'balance', icon: '⭐', name: '밸런스 추천', sub: '가장 나이 어려 보이는 핵심 조합',
    pick: { eye_rejuran: 'p3', botox3: 'xeomin', shurink: 'p3' },
    why: '인상을 바꾸는 건 세 곳입니다 — 눈밑 그늘, 표정 주름, 턱선. 이 셋을 건드리는 조합이 같은 돈에서 가장 크게 보입니다. 리쥬란은 4주 간격 3회라 3개월이 걸리니, 보톡스·슈링크를 먼저 시작하세요.',
    caveat: '눈밑 꺼짐이 뚜렷하면 리쥬란만으로는 부족합니다. 그 경우 눈밑 필러나 재배치로 바꿔야 합니다.'
  },
  {
    id: 'full', icon: '💎', name: '집중 풀케어', sub: '눈밑·탄력·피부결까지 확실하게',
    pick: { eye_fat: 'conj', botox3: 'allergan', ulthera: 'p1', juvelook: 'p3', potenza: 'p3', pico: 'p5' },
    why: '구조(눈밑·하관)와 표면(모공·색소)을 같이 잡는 구성입니다. 다만 한 달에 다 하지 말고, 눈밑 재배치 → 6주 뒤 울쎄라 → 그 뒤 피코토닝 순으로 나눠야 붓기가 겹치지 않습니다.',
    caveat: '400만 원대입니다. 이 조합은 “지금 다 해야 하는 것”이 아니라 1년 계획으로 봐야 합니다.'
  }
];

/* 제품 3단계 비교 — 2026-12-09~10 올리브영 공개가·판매처 표시가 확인 */
const TIERS = [
  { k: 'low',  label: '저가',     span: '1만 원대',    tag: '가성비 데일리' },
  { k: 'mid',  label: '중저가',   span: '2~4만 원대',  tag: '밸런스' },
  { k: 'high', label: '프리미엄', span: '5만 원 이상', tag: '시술 후·고성능' }
];

const PGROUPS = [
  { k: 'care', icon: '🌙', tab: '홈케어', title: '홈케어 · 주름·탄력 (레티놀 계열)', sub: '같은 목적, 세 가격' },
  { k: 'sun',  icon: '☀️', tab: '선크림', title: '자외선 차단 · 선크림', sub: '시술 후 2주가 가장 중요' }
];

const PRODUCTS = [
  {
    g: 'care', tier: 'low', id: 'cosrx-retinol',
    brand: '코스알엑스', name: '더 레티놀 0.1 크림', vol: '20ml', en: 'COSRX The Retinol 0.1 Cream',
    list: '정가 25,000원', now: '평소 18,700원', pLow: '최저 14,030원 기록', price: 18700,
    key: '레티놀 0.1% · 판테놀 · 스쿠알란',
    good: '레티놀을 처음 쓰는 경우, 이마·눈가 잔주름, 피부결',
    limit: '깊게 파인 주름은 3~6개월에 “옅어짐”까지. 임신·수유 중에는 쓰지 않습니다.',
    diff: '저가인 이유는 농도(0.1%)와 제형입니다. 자극이 적은 대신 변화가 느립니다.',
    note: '2026-12-09 기준 올리브영 품절이었고, 재입고 때 1만 4천 원대까지 내려간 기록이 있습니다.'
  },
  {
    g: 'care', tier: 'mid', id: 'cellimax-retinal',
    brand: '셀리맥스', name: '더 비타 A 레티날 샷 타이트닝 부스터', vol: '15ml 기획(+3ml×2)', en: 'Cellimax Vitamin A Retinal Shot Booster',
    list: '정가 30,000원', off: '27%', now: '21,800원', pLow: '', price: 21800,
    key: '레티날 0.1% · 판테놀 · 마트릭실 · 나이아신아마이드',
    good: '이마·미간·눈가 초기 주름, 모공·결',
    limit: '레티날은 레티놀보다 빠르지만 자극도 큽니다. 첫 2주는 격일. 임신·수유 중 금지.',
    diff: '중저가인 이유는 “레티날”로 한 단계 빠른 작용 + 기획 용량입니다.',
    note: '같은 가격대 대안: 에스트라 아토베리어365 80ml(정가 33,000 → 25,400원)는 장벽 보습용입니다.'
  },
  {
    g: 'care', tier: 'high', id: 'skinceuticals-retinol',
    brand: '스킨수티컬즈', name: '레티놀 0.3 나이트 크림', vol: '30ml', en: 'SkinCeuticals Retinol 0.3 Night Cream',
    list: '', now: '15만~24만 원', pLow: '', price: 150000,
    key: '퓨어 레티놀 0.3% · 세라마이드 · 나이아신아마이드',
    good: '레티놀에 이미 적응된 피부, 깊은 표정 주름',
    limit: '0.3%는 초보에게 자극이 큽니다. 0.1%로 2~3개월 적응한 뒤 올리세요.',
    diff: '프리미엄인 이유는 농도·안정화 공정·임상 데이터입니다. 성분 자체는 위 두 제품과 같습니다.',
    note: '이 가격이면 3개월 뒤 시술 1회와 총비용을 나란히 놓고 비교해 볼 만합니다.'
  },
  {
    g: 'sun', tier: 'low', id: 'roundlab-sun',
    brand: '라운드랩', name: '자작나무 수분 선크림', vol: '50ml 기획(+크림 20ml)', en: 'Round Lab Birch Juice Moisturizing Sun Cream',
    list: '정가 25,000원', now: '17,500원', pLow: '', price: 17500,
    key: 'SPF50+ / PA++++ · 유기자차(하이브리드)',
    good: '건조한 피부, 매일 아침 빠르게 바르고 싶은 사람',
    limit: '초지성은 여름에 번들거릴 수 있고, 예민한 피부는 따갑다고 느낄 수 있습니다.',
    diff: '저가인 이유는 유기자차 필터와 기획 용량입니다. 백탁이 거의 없습니다.',
    note: '같은 가격대 대안: 라운드랩 1025 독도 선크림(17,500원), 소나무 진정 시카 40ml(15,900원).'
  },
  {
    g: 'sun', tier: 'mid', id: 'drg-mild-up',
    brand: '닥터지', name: '그린 마일드 업 선 플러스', vol: '50ml 기획(50+20ml)', en: 'Dr.G Green Mild Up Sun Plus',
    list: '정가 29,000원', off: '24%', now: '21,900원', pLow: '최저 19,710원 기록', price: 21900,
    key: 'SPF50+ / PA++++ · 무기자차(산화아연·이산화티탄)',
    good: '레이저·리프팅 직후, 민감·트러블 피부, 임신·수유',
    limit: '속건조가 올 수 있고 재도포 때 살짝 뻑뻑합니다. 백탁이 아예 없는 건 아닙니다.',
    diff: '중저가인 이유는 100% 무기자차라 시술 직후 장벽이 예민할 때 무난합니다.',
    note: '올리브영 판매가 21,900원(정가 29,000원), 최저 19,710원 기록.'
  },
  {
    g: 'sun', tier: 'high', id: 'skinceuticals-uv',
    brand: '스킨수티컬즈', name: '피지컬 퓨전 UV 디펜스', vol: '50ml', en: 'SkinCeuticals Physical Fusion UV Defense',
    list: '정가 65,000원', now: '54,400~58,500원', pLow: '', price: 58500,
    key: 'SPF50+ / PA++++ · 100% 미네랄(징크)',
    good: '시술 후 예민한 피부, 톤 보정, 재도포가 잦은 사람',
    limit: '가격이 높고, 미네랄 특유의 살짝 뜨는 느낌이 있습니다.',
    diff: '프리미엄인 이유는 미네랄 필터 배합과 톤 보정입니다. 차단력 자체는 위 제품과 같은 SPF50+입니다.',
    note: '차단력만 보면 2만 원대도 SPF50+입니다. 이 가격은 사용감·톤에 쓰는 돈입니다.'
  }
];

/* 화장품으로 되는 것 / 안 되는 것 */
const HOME_LIMITS = [
  ['초기 잔주름 (표정 주름)', '레티놀·레티날 12주 이상 → 옅어짐', 'ok'],
  ['피부결·모공', '나이아신아마이드·BHA·레티노이드 → 결 정돈', 'ok'],
  ['잡티 예방·톤', '비타민C·나이아신아마이드 + 자외선 차단', 'ok'],
  ['속건조·장벽', '세라마이드·콜레스테롤·지방산', 'ok'],
  ['홍조·민감', '진정 성분으로 “완화”까지 (원인 제거는 아님)', 'part'],
  ['이미 불룩한 눈밑 지방', '지방 자체는 화장품으로 줄지 않음 → 재배치 영역', 'no'],
  ['꺼진 눈물고랑', '볼륨은 채워야 함 → 필러·재배치', 'no'],
  ['처진 턱선·이중턱', '지방·근막 문제 → 리프팅·융해·수술', 'no'],
  ['깊은 팔자 골', '접힌 선은 당겨야 함 → 리프팅·볼륨', 'no'],
  ['진피 기미', '옅어질 수는 있어도 “제거”는 어려움', 'part']
];

const CHECKLIST = [
  ['눈밑 그늘이 색소형·혈관형·구조형 중 무엇인지 먼저 물어보기', '유형을 틀리면 토닝을 반복해도 효과가 0에 가깝습니다. 피부를 옆으로 당겼을 때 색이 남는지로 갈립니다.'],
  ['견적서에 마취비·부가세·팁값·사후관리가 포함인지 확인', '이벤트가로 상담하고 마취비·팁값이 붙어 30% 이상 올라가는 경우가 흔합니다.'],
  ['보톡스는 제품명과 유닛 수를 물어보기', '“국산/수입”보다 중요한 건 3개월 이내 재시술 여부와 누적 용량입니다.'],
  ['리프팅은 샷 수보다 깊이별 배분을 물어보기', '4.5mm(근막)와 3.0mm(진피)에 몇 샷인지가 결과를 가릅니다.'],
  ['필러·쥬베룩은 제품명과 바이알 개봉 여부 확인', '한 바이알을 나눠 쓰면 감염→결절 위험이 커집니다.'],
  ['이벤트가 조건(첫 방문·1회 한정·VAT 별도) 확인', '두 번째 방문부터 정가로 오르는 구조가 많습니다.'],
  ['중요한 일정은 다운타임 +2주 여유 두기', '붓기·멍은 예상보다 오래갑니다. 촬영·상견례는 최소 2주.'],
  ['담당자 자격과 표기된 과목이 같은지 확인', '“피부과”라는 간판과 담당자 자격은 별개입니다. 누가 시술하는지 물어보세요.'],
  ['임신·수유·항응고제·켈로이드 병력은 먼저 말하기', '레티노이드·필러·레이저 모두 금기가 갈립니다.'],
  ['“오늘 결제하면 할인”은 과잉 권유 신호로 보기', '다음 날 결정해도 되는지 물어보세요. 대부분 됩니다.']
];

const DEBUG = /[?&]debug=1/.test(location.search);
const EXP = DEBUG ? (new URLSearchParams(location.search).get('exp') || '').split(',') : [];  /* 점검용 스위치(debug일 때만) */
const els = {};
const S = {
  src: null, face: null, rois: null, masks: null, metrics: null, scores: null,
  baseAge: 0, toggles: {}, picks: {}, cat: 'all', open: {},
  actualAge: null, mode: 'mesh', afterCache: null, afterKey: '',
  clip: 0, busy: false, sample: false, lm: null, plan: null,
  cart: { care: null, sun: null }, pgroup: 'care', more: null
};

/* ── util ── */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, t) => { const x = clamp((t - a) / (b - a || 1e-6), 0, 1); return x * x * (3 - 2 * x); };
function norm(v, range, invert) {
  const [a, b] = range;
  const t = clamp((v - a) / (b - a), 0, 1);
  return invert ? 1 - t : t;
}
function mkCanvas(w, h, read) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  if (read) c.getContext('2d', { willReadFrequently: true });
  return c;
}
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}
function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath(); ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
function polyPath(ctx, pts) {
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
}
function centroid(pts) {
  let x = 0, y = 0;
  pts.forEach(p => { x += p.x; y += p.y; });
  return { x: x / pts.length, y: y / pts.length };
}
const tick = (ms) => new Promise(r => setTimeout(r, ms));
const fmt = (v) => (Math.round(v * 10) / 10).toLocaleString('ko-KR');

/* ── 1. 이미지 ── */
async function loadImageFromBlob(blob) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (e) {}
    try { return await createImageBitmap(blob); } catch (e) {}
  }
  return await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
    img.src = url;
  });
}
function drawToSource(img, maxDim) {
  const iw = img.width || img.naturalWidth;
  const ih = img.height || img.naturalHeight;
  const scale = Math.min(1, maxDim / Math.max(iw, ih));
  const W = Math.round(iw * scale), H = Math.round(ih * scale);
  const c = mkCanvas(W, H, true);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, W, H);
  return c;
}
function resizeCanvas(srcCanvas, W, H) {
  const c = mkCanvas(W, H, true);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(srcCanvas, 0, 0, W, H);
  return c;
}

/* ── 2. 얼굴 찾기 ── */
let landmarkerPromise = null;
async function getLandmarker() {
  if (landmarkerPromise) return landmarkerPromise;
  landmarkerPromise = (async () => {
    const vision = await import(CDN_VISION);
    const fileset = await vision.FilesetResolver.forVisionTasks(CDN_WASM);
    const opts = (delegate) => ({
      baseOptions: { modelAssetPath: MODEL_URL, delegate },
      runningMode: 'IMAGE',
      numFaces: 1
    });
    try { return await vision.FaceLandmarker.createFromOptions(fileset, opts('GPU')); }
    catch (e) { return await vision.FaceLandmarker.createFromOptions(fileset, opts('CPU')); }
  })();
  landmarkerPromise.catch(() => { landmarkerPromise = null; });
  return landmarkerPromise;
}
async function detectLandmarks(canvas) {
  const lm = await withTimeout(getLandmarker(), 16000);
  const res = lm.detect(canvas);
  const pts = res && res.faceLandmarks && res.faceLandmarks[0];
  return pts && pts.length > 400 ? pts : null;
}
function isSkin(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (r > 95 && g > 40 && b > 20 && mx - mn > 15 && Math.abs(r - g) > 12 && r > g && r > b) return true;
  if (r > 150 && g > 110 && b > 90 && mx - mn > 8 && r > g && g > b - 4) return true;
  if (r > 55 && r <= 150 && r >= g && g >= b - 6 && r - b > 12 && r - g > 4) return true;
  return false;
}
function detectFaceBySkin(canvas) {
  const W = canvas.width, H = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const colHist = new Float32Array(W), rowHist = new Float32Array(H);
  const step = Math.max(1, Math.round(Math.min(W, H) / 220));
  let total = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const p = (y * W + x) * 4;
      if (isSkin(d[p], d[p + 1], d[p + 2])) { colHist[x]++; rowHist[y]++; total++; }
    }
  }
  if (total < (W * H) / (step * step) * 0.012) return null;
  const bounds = (hist, len) => {
    const sum = hist.reduce((a, b) => a + b, 0);
    let acc = 0, lo = 0;
    for (let i = 0; i < len; i++) { acc += hist[i]; if (acc >= sum * 0.06) { lo = i; break; } }
    acc = 0;
    let hi = len - 1;
    for (let i = len - 1; i >= 0; i--) { acc += hist[i]; if (acc >= sum * 0.06) { hi = i; break; } }
    return [lo, hi];
  };
  const [x0, x1] = bounds(colHist, W);
  const [y0, y1] = bounds(rowHist, H);
  let w = x1 - x0, h = y1 - y0;
  if (w < W * 0.12 || h < H * 0.12) return null;
  if (h > w * 1.45) h = w * 1.45;
  return { cx: x0 + w / 2, cy: y0 + h / 2, w, h, top: y0, bottom: y0 + h, src: 'skin' };
}
function faceBoxFromLandmarks(lm, W, H) {
  const idx = [234, 454, 127, 356, 172, 397, 58, 288, 10, 152];
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  idx.forEach(i => {
    const x = lm[i].x * W, y = lm[i].y * H;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  });
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w, h, top: y0, bottom: y1, src: 'mesh' };
}
function normalizeToFace(canvasA, faceA, targetW, maxDim, maxUp) {
  let scale = clamp(targetW / faceA.w, 0.1, maxUp || 4);
  let W = Math.round(canvasA.width * scale);
  let H = Math.round(canvasA.height * scale);
  const cap = Math.max(W, H) > maxDim ? maxDim / Math.max(W, H) : 1;
  W = Math.round(W * cap); H = Math.round(H * cap);
  const c = resizeCanvas(canvasA, W, H);
  const k = scale * cap;
  return {
    canvas: c, k,
    face: { cx: faceA.cx * k, cy: faceA.cy * k, w: faceA.w * k, h: faceA.h * k, top: faceA.top * k, bottom: faceA.bottom * k }
  };
}

/* ── 3. 부위 영역 ── */
const rect = (cx, cy, w, h) => ({ x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 });
const midRect = (a, b, w, h) => rect((a.x + b.x) / 2, (a.y + b.y) / 2, w, h);

function roisFromLandmarks(lm, W, H, face) {
  const P = (i) => ({ x: lm[i].x * W, y: lm[i].y * H });
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const fw = face.w, fh = face.h, cx = face.cx;
  const p10 = P(10), p152 = P(152);
  const browY = (P(105).y + P(334).y) / 2;
  const noseY = P(168).y;
  const mouthY = (P(0).y + P(17).y) / 2;
  const chinY = p152.y;
  const topY = Math.min(p10.y, browY - fh * 0.16);
  const foreSpan = Math.max(fh * 0.12, browY - topY);

  const eyeLc = mid(P(33), P(133));
  const eyeRc = mid(P(263), P(362));
  const outL = Math.sign(eyeLc.x - cx) || -1;
  const outR = Math.sign(eyeRc.x - cx) || 1;
  const lidL = P(145), lidR = P(374);

  /* v30 미간 — 콧대(168) 기준이면 실제 11자 세로주름보다 위로 떠서 비껴갔고,
     107·336은 눈썹 '바깥쪽' 끝이라 미간보다 넓었다. 눈썹 '안쪽 끝'(70·300) 사이가 맞다. */
  const glabL = P(70), glabR = P(300);
  const gcx = (glabL.x + glabR.x) / 2;
  const gcw = clamp(Math.abs(glabR.x - glabL.x), fw * 0.085, fw * 0.22);
  const rois = {
    forehead: {
      x0: cx - fw * 0.25, x1: cx + fw * 0.25,
      y0: topY + foreSpan * 0.30, y1: browY - foreSpan * 0.18
    },
    glabella: rect(gcx, browY + fh * 0.048, gcw, fh * 0.135),
    eyeL: rect(lidL.x, lidL.y + fh * 0.055, fw * 0.14, fh * 0.040),
    eyeR: rect(lidR.x, lidR.y + fh * 0.055, fw * 0.14, fh * 0.040),
    bagL: rect(lidL.x, lidL.y + fh * 0.028, fw * 0.13, fh * 0.024),
    bagR: rect(lidR.x, lidR.y + fh * 0.028, fw * 0.13, fh * 0.024),
    troughL: rect(lidL.x, lidL.y + fh * 0.082, fw * 0.13, fh * 0.030),
    troughR: rect(lidR.x, lidR.y + fh * 0.082, fw * 0.13, fh * 0.030),
    crowL: rect(eyeLc.x + outL * fw * 0.155, eyeLc.y + fh * 0.020, fw * 0.06, fh * 0.05),
    crowR: rect(eyeRc.x + outR * fw * 0.155, eyeRc.y + fh * 0.020, fw * 0.06, fh * 0.05),
    cheekL: rect(eyeLc.x + outL * fw * 0.07, lerp(noseY, mouthY, 0.42), fw * 0.15, fh * 0.10),
    cheekR: rect(eyeRc.x + outR * fw * 0.07, lerp(noseY, mouthY, 0.42), fw * 0.15, fh * 0.10),
    sideL: rect(eyeLc.x + outL * fw * 0.185, lerp(noseY, mouthY, 0.34), fw * 0.085, fh * 0.10),
    sideR: rect(eyeRc.x + outR * fw * 0.185, lerp(noseY, mouthY, 0.34), fw * 0.085, fh * 0.10),
    nasoL: midRect(P(129), P(61), fw * 0.09, fh * 0.11),
    nasoR: midRect(P(358), P(291), fw * 0.09, fh * 0.11),
    jawL: rect(lerp(P(172).x, p152.x, 0.40), lerp(P(172).y, chinY, 0.40), fw * 0.13, fh * 0.085),
    jawR: rect(lerp(P(397).x, p152.x, 0.40), lerp(P(397).y, chinY, 0.40), fw * 0.13, fh * 0.085),
    submental: rect(cx, chinY + fh * 0.075, fw * 0.30, fh * 0.09),
    nose: rect(P(4).x, noseY + fh * 0.02, fw * 0.13, fh * 0.08)
  };
  rois.liftBand = { y0: lerp(noseY, mouthY, 0.55), y1: chinY + fh * 0.02 };
  rois.anchor = { browY, noseY, mouthY, chinY, chin: p152, eyeLc, eyeRc, lidL, lidR, outL, outR };
  return rois;
}

function roisProportional(face) {
  const { cx, cy, w: fw, h: fh } = face;
  const x = (t) => cx + fw * (t - 0.5);
  const y = (t) => cy + fh * (t - 0.5);
  const rois = {
    forehead: { x0: x(0.26), x1: x(0.74), y0: y(0.12), y1: y(0.27) },
    glabella: rect(cx, y(0.365), fw * 0.115, fh * 0.115),
    eyeL: rect(x(0.35), y(0.44), fw * 0.15, fh * 0.05),
    eyeR: rect(x(0.65), y(0.44), fw * 0.15, fh * 0.05),
    bagL: rect(x(0.35), y(0.415), fw * 0.13, fh * 0.03),
    bagR: rect(x(0.65), y(0.415), fw * 0.13, fh * 0.03),
    troughL: rect(x(0.35), y(0.485), fw * 0.13, fh * 0.035),
    troughR: rect(x(0.65), y(0.485), fw * 0.13, fh * 0.035),
    crowL: rect(x(0.20), y(0.44), fw * 0.09, fh * 0.08),
    crowR: rect(x(0.80), y(0.44), fw * 0.09, fh * 0.08),
    cheekL: rect(x(0.35), y(0.58), fw * 0.15, fh * 0.09),
    cheekR: rect(x(0.65), y(0.58), fw * 0.15, fh * 0.09),
    sideL: rect(x(0.20), y(0.57), fw * 0.085, fh * 0.10),
    sideR: rect(x(0.80), y(0.57), fw * 0.085, fh * 0.10),
    nasoL: rect(x(0.43), y(0.64), fw * 0.09, fh * 0.11),
    nasoR: rect(x(0.57), y(0.64), fw * 0.09, fh * 0.11),
    jawL: rect(x(0.31), y(0.83), fw * 0.16, fh * 0.10),
    jawR: rect(x(0.69), y(0.83), fw * 0.16, fh * 0.10),
    submental: rect(cx, y(0.995), fw * 0.30, fh * 0.09),
    nose: rect(cx, y(0.47), fw * 0.13, fh * 0.08)
  };
  rois.liftBand = { y0: y(0.60), y1: y(0.98) };
  rois.anchor = {
    browY: y(0.31), noseY: y(0.43), mouthY: y(0.66), chinY: y(0.94),
    chin: { x: cx, y: y(0.94) },
    eyeLc: { x: x(0.35), y: y(0.44) }, eyeRc: { x: x(0.65), y: y(0.44) },
    lidL: { x: x(0.35), y: y(0.45) }, lidR: { x: x(0.65), y: y(0.45) },
    outL: -1, outR: 1
  };
  return rois;
}

/* 간이 모드 보정 — 얼굴 박스 안의 세로 밝기 단면으로 눈·입 위치를 잡는다 */
function refineSimpleRois(canvas, face, rois) {
  const W = canvas.width, H = canvas.height;
  if (!W || !H) return;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const x0 = clamp(Math.round(face.cx - face.w * 0.30), 0, W - 1);
  const x1 = clamp(Math.round(face.cx + face.w * 0.30), 1, W);
  const yTop = clamp(Math.round(face.top), 0, H - 1);
  const yBot = clamp(Math.round(face.bottom), 1, H);
  const rows = new Float32Array(H);
  for (let y = yTop; y < yBot; y++) {
    let s = 0, n = 0;
    for (let x = x0; x < x1; x += 2) {
      const p = (y * W + x) * 4;
      s += 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
      n++;
    }
    rows[y] = n ? s / n : 0;
  }
  const r = Math.max(2, Math.round(face.h * 0.012));
  const sm = new Float32Array(H);
  for (let y = yTop; y < yBot; y++) {
    let s = 0, n = 0;
    for (let k = -r; k <= r; k++) {
      const yy = y + k;
      if (yy < yTop || yy >= yBot) continue;
      s += rows[yy]; n++;
    }
    sm[y] = n ? s / n : 0;
  }
  const findMin = (a, b) => {
    let best = -1, bv = 1e9; // 가장 어두운 행 (양 끝 3행은 경계값이라 제외)
    const yA = Math.round(face.top + face.h * a) + 3, yB = Math.round(face.top + face.h * b) - 3;
    for (let y = yA; y < yB; y++) {
      if (y <= yTop || y >= yBot) continue;
      if (sm[y] < bv) { bv = sm[y]; best = y; }
    }
    return best;
  };
  const eyeRaw = findMin(0.22, 0.52);
  const eyeY = eyeRaw > 0 ? Math.round(eyeRaw + face.h * 0.025) : -1;   /* 눈썹 아래 눈꺼풀 선 */
  const mouthY = findMin(0.56, 0.86);
  const gap = mouthY - eyeY;
  if (DEBUG) window.__faRefine = { eyeY, mouthY, gap: Math.round(gap), relEye: +((eyeY - face.top) / face.h).toFixed(3), relMouth: +((mouthY - face.top) / face.h).toFixed(3) };
  if (eyeY < 0 || mouthY < 0) return;
  if (gap < face.h * 0.24 || gap > face.h * 0.50) return;  // 단면이 이상하면 비율값 유지
  const fw = face.w, fh = face.h, cx = face.cx;
  const noseY = eyeY + gap * 0.58;
  const chinY = mouthY + gap * 0.55;
  const lidY = eyeY;
  const rect2 = (cx2, cy2, w2, h2) => ({ x0: cx2 - w2 / 2, y0: cy2 - h2 / 2, x1: cx2 + w2 / 2, y1: cy2 + h2 / 2 });
  rois.forehead = { x0: cx - fw * 0.25, x1: cx + fw * 0.25, y0: eyeY - fh * 0.22, y1: eyeY - fh * 0.10 };
  rois.glabella = rect2(cx, eyeY - fh * 0.085, fw * 0.105, fh * 0.105);
  rois.eyeL = rect2(cx - fw * 0.17, lidY + fh * 0.030, fw * 0.15, fh * 0.045);
  rois.eyeR = rect2(cx + fw * 0.17, lidY + fh * 0.030, fw * 0.15, fh * 0.045);
  rois.bagL = rect2(cx - fw * 0.17, lidY + fh * 0.030, fw * 0.13, fh * 0.026);
  rois.bagR = rect2(cx + fw * 0.17, lidY + fh * 0.030, fw * 0.13, fh * 0.026);
  rois.troughL = rect2(cx - fw * 0.17, lidY + fh * 0.080, fw * 0.13, fh * 0.030);
  rois.troughR = rect2(cx + fw * 0.17, lidY + fh * 0.080, fw * 0.13, fh * 0.030);
  rois.crowL = rect2(cx - fw * 0.32, lidY + fh * 0.015, fw * 0.09, fh * 0.07);
  rois.crowR = rect2(cx + fw * 0.32, lidY + fh * 0.015, fw * 0.09, fh * 0.07);
  rois.cheekL = rect2(cx - fw * 0.17, lerp(noseY, mouthY, 0.42), fw * 0.15, fh * 0.09);
  rois.cheekR = rect2(cx + fw * 0.17, lerp(noseY, mouthY, 0.42), fw * 0.15, fh * 0.09);
  rois.sideL = rect2(cx - fw * 0.32, lerp(noseY, mouthY, 0.34), fw * 0.085, fh * 0.10);
  rois.sideR = rect2(cx + fw * 0.32, lerp(noseY, mouthY, 0.34), fw * 0.085, fh * 0.10);
  rois.nasoL = rect2(cx - fw * 0.075, lerp(noseY, mouthY, 0.72), fw * 0.09, fh * 0.10);
  rois.nasoR = rect2(cx + fw * 0.075, lerp(noseY, mouthY, 0.72), fw * 0.09, fh * 0.10);
  rois.jawL = rect2(cx - fw * 0.19, lerp(mouthY, chinY, 0.55), fw * 0.16, fh * 0.09);
  rois.jawR = rect2(cx + fw * 0.19, lerp(mouthY, chinY, 0.55), fw * 0.16, fh * 0.09);
  rois.submental = rect2(cx, chinY + fh * 0.05, fw * 0.30, fh * 0.09);
  rois.nose = rect2(cx, noseY, fw * 0.13, fh * 0.08);
  rois.liftBand = { y0: lerp(noseY, mouthY, 0.55), y1: chinY + fh * 0.02 };
  rois.anchor = {
    browY: eyeY - fh * 0.10, noseY, mouthY, chinY,
    chin: { x: cx, y: chinY },
    eyeLc: { x: cx - fw * 0.17, y: eyeY }, eyeRc: { x: cx + fw * 0.17, y: eyeY },
    lidL: { x: cx - fw * 0.17, y: lidY }, lidR: { x: cx + fw * 0.17, y: lidY },
    outL: -1, outR: 1
  };
  rois.refined = true;
}

function clampRois(rois, W, H) {
  Object.values(rois).forEach(r => {
    if (!r || typeof r.x0 !== 'number') return;
    r.x0 = clamp(r.x0, 1, W - 4);
    r.x1 = clamp(r.x1, r.x0 + 4, W - 2);
    r.y0 = clamp(r.y0, 1, H - 4);
    r.y1 = clamp(r.y1, r.y0 + 4, H - 2);
  });
}

/* ── 4. 픽셀 지표 ── */
function prepPixels(canvas) {
  const W = canvas.width, H = canvas.height;
  const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const lum = new Float32Array(W * H);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    lum[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  const gx = new Float32Array(W * H), gy = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      gx[i] = lum[i + 1] - lum[i - 1];
      gy[i] = lum[i + W] - lum[i - W];
    }
  }
  return { W, H, data, lum, gx, gy };
}

function regionStats(px, r) {
  const { W, H, lum, gx, gy } = px;
  const x0 = clamp(Math.round(r.x0), 2, W - 3), x1 = clamp(Math.round(r.x1), x0 + 2, W - 2);
  const y0 = clamp(Math.round(r.y0), 2, H - 3), y1 = clamp(Math.round(r.y1), y0 + 2, H - 2);
  let sum = 0, n = 0;
  const hgx = new Uint32Array(256), hgy = new Uint32Array(256), hm = new Uint32Array(256);
  const hl = new Uint32Array(256);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * W + x;
      sum += lum[i]; n++;
      hl[Math.min(255, lum[i] | 0)]++;
      const ax = Math.min(255, Math.abs(gx[i]) * 2.2) | 0;
      const ay = Math.min(255, Math.abs(gy[i]) * 2.2) | 0;
      const am = Math.min(255, Math.hypot(gx[i], gy[i]) * 2.2) | 0;
      hgx[ax]++; hgy[ay]++; hm[am]++;
    }
  }
  const pct = (hist, q) => {
    let acc = 0; const target = n * q;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) return v / 2.2; }
    return 0;
  };
  const pctRaw = (hist, q) => {
    let acc = 0; const target = n * q;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) return v; }
    return 0;
  };
  return {
    lum: n ? sum / n : 0, p85x: pct(hgx, .85), p85y: pct(hgy, .85), p85m: pct(hm, .85),
    p25lum: pctRaw(hl, .28), p15lum: pctRaw(hl, .15), n
  };
}

/* 색(크로마) 통계 — 홍조·잡티·칙칙함 */
function chromaStats(px, r) {
  const { W, H, data } = px;
  const x0 = clamp(Math.round(r.x0), 2, W - 3), x1 = clamp(Math.round(r.x1), x0 + 2, W - 2);
  const y0 = clamp(Math.round(r.y0), 2, H - 3), y1 = clamp(Math.round(r.y1), y0 + 2, H - 2);
  let n = 0, sumRed = 0, sumYel = 0, sumL = 0;
  const vals = [];
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const p = (y * W + x) * 4;
      const R = data[p], G = data[p + 1], B = data[p + 2];
      const L = 0.299 * R + 0.587 * G + 0.114 * B;
      if (L < 12) continue;
      const red = (R - G) / L;
      const yel = (0.5 * (R + G) - B) / L;
      sumRed += red; sumYel += yel; sumL += L; n++;
      vals.push(red);
    }
  }
  if (!n) return { red: 0.28, yellow: 0.3, lum: 120, std: 0.025, spread: 0.03 };
  const meanRed = sumRed / n;
  let varSum = 0;
  for (let i = 0; i < vals.length; i++) { const d = vals[i] - meanRed; varSum += d * d; }
  vals.sort((a, b) => a - b);
  const q = (p) => vals[Math.min(vals.length - 1, Math.floor(vals.length * p))];
  return {
    red: meanRed, yellow: sumYel / n, lum: sumL / n,
    std: Math.sqrt(varSum / n), spread: q(0.85) - q(0.15)
  };
}

function buildMeasureMask(canvas) {
  const W = canvas.width, H = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const m = new Uint8ClampedArray(W * H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) m[i] = isSkin(d[p], d[p + 1], d[p + 2]) ? 255 : 0;
  const soft = new Uint8ClampedArray(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += m[i + dy * W + dx];
      soft[i] = s / 9;
    }
  }
  return { data: soft, width: W, height: H };
}

function jowlFromMask(mask, W, H, yTop, yJaw) {
  if (!mask) return 0.95;
  const width = (yy) => {
    yy = clamp(Math.round(yy), 1, H - 1);
    let first = -1, last = -1;
    for (let x = 0; x < W; x++) {
      if (mask[yy * W + x] > 140) { if (first < 0) first = x; last = x; }
    }
    return (first >= 0 && last > first) ? last - first : 0;
  };
  const a = width(yTop), b = width(yJaw);
  if (!a || !b) return 0.95;
  return clamp(b / a, 0.7, 1.3);
}

function measure(px, rois, face) {
  const st = (r) => regionStats(px, r);
  const f = st(rois.forehead), g = st(rois.glabella);
  const eL = st(rois.eyeL), eR = st(rois.eyeR);
  const tL = st(rois.troughL), tR = st(rois.troughR);
  const cL = st(rois.crowL), cR = st(rois.crowR);
  const chL = st(rois.cheekL), chR = st(rois.cheekR);
  const sL = st(rois.sideL), sR = st(rois.sideR);
  const nL = st(rois.nasoL), nR = st(rois.nasoR);
  const jL = st(rois.jawL), jR = st(rois.jawR);
  const sm = st(rois.submental);
  const nz = st(rois.nose);

  const cheekLum = (chL.lum + chR.lum) / 2 || 1;
  const undereyeLum = (eL.lum + eR.lum) / 2;
  const underDarkLum = (eL.p25lum + eR.p25lum) / 2;
  const troughLum = (tL.lum + tR.lum) / 2;

  /* 좌우 조명 차이를 없애기 위해 같은 쪽 볼과 비교 */
  const hollowL = clamp(1 - sL.lum / (chL.lum || 1), -0.2, 0.4);
  const hollowR = clamp(1 - sR.lum / (chR.lum || 1), -0.2, 0.4);

  const chC = chromaStats(px, rois.cheekL);
  const chC2 = chromaStats(px, rois.cheekR);
  const fC = chromaStats(px, rois.forehead);
  const red = (chC.red + chC2.red) / 2;
  const redSpread = (chC.spread + chC2.spread + fC.spread) / 3;

  const yTop = Math.round(lerp(rois.anchor.noseY, rois.anchor.mouthY, 0.30));
  const yJaw = Math.round(lerp(rois.anchor.mouthY, rois.anchor.chinY, 0.66));

  return {
    darkDepth: clamp(1 - underDarkLum / cheekLum, 0, 0.6),
    bag: Math.max(eL.p85y, eR.p85y),
    trough: clamp(1 - troughLum / cheekLum, 0, 0.6),
    crow: Math.max(cL.p85m, cR.p85m),
    fold: (nL.p85x + nR.p85x) / 2,
    hollow: (hollowL + hollowR) / 2,
    tex: (chL.p85m + chR.p85m) / 2,
    pore: nz.p85m,
    jawSharp: (jL.p85x + jR.p85x) / 2,
    wrinkle: f.p85y * 0.62 + g.p85x * 0.38,
    fore: f.p85y, glab: g.p85x,
    jowl: px.maskW ? jowlFromMask(px.maskW, px.W, px.H, yTop, yJaw) : 0.95,
    submental: clamp(1 - sm.lum / cheekLum, 0, 0.7),
    mottle: Math.max(chC.spread, chC2.spread, fC.spread),
    mottleSd: Math.max(chC.std, chC2.std, fC.std),
    dull: clamp(1 - cheekLum / 205, 0, 0.6),
    red, redVar: redSpread,
    cheekLum, undereyeLum, underDarkLum, troughLum,
    yellow: (chC.yellow + chC2.yellow) / 2
  };
}

function scoresFromMetrics(m) {
  return {
    eye:     clamp(100 - 52 * norm(m.darkDepth, CAL.darkDepth) - 24 * norm(m.bag, CAL.bag) - 18 * norm(m.trough, CAL.trough), 12, 98),
    wrinkle: clamp(100 - 68 * norm(m.wrinkle, CAL.wrinkle) - 26 * norm(m.crow, CAL.crow), 12, 98),
    cheek:   clamp(100 - 48 * norm(m.fold, CAL.fold) - 30 * norm(m.hollow, CAL.hollow) - 22 * norm(m.tex, CAL.tex), 12, 98),
    jaw:     clamp(64 + 20 * norm(m.jawSharp, CAL.jawSharp) - 16 * norm(m.jowl, CAL.jowl) - 16 * norm(m.submental, CAL.submental), 12, 98),
    pore:    clamp(100 - 52 * norm(m.tex, CAL.tex) - 30 * norm(m.pore, CAL.pore), 12, 98),
    tone:    clamp(100 - 46 * norm(m.mottle, CAL.mottle) - 22 * norm(m.dull, CAL.dull) - 18 * norm(m.yellow, CAL.yellow), 12, 98),
    redness: clamp(100 - 54 * norm(m.red, CAL.red) - 26 * norm(m.redVar, CAL.redVar), 12, 98)
  };
}
const overall = (s) => AREAS.reduce((a, k) => a + s[k.key] * AREA_WEIGHT[k.key], 0);
function ageFrom(score) {
  const t = clamp((100 - score) / 100, 0, 1);
  return Math.round(clamp(15 + 57 * Math.pow(t, 0.74), 18, 74));
}

/* ── 5. 보정 마스크 ── */
const OVAL_IDX = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378,
  400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
const EYE_L_IDX = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246];
const EYE_R_IDX = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466];
const BROW_L_IDX = [46, 53, 52, 65, 55, 107, 66, 105, 63, 70];
const BROW_R_IDX = [276, 283, 282, 295, 285, 336, 296, 334, 293, 300];
const LIP_IDX = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 308, 324, 318, 402,
  317, 14, 87, 178, 88, 95, 185, 40, 39, 37, 0, 267, 269, 270, 409];

/* 이목구비 보호 마스크 — 워프·보정이 눈·눈썹·입술을 건드리지 않게 */
function buildProtect(W, H, face, lm, rois) {
  const fw = face.w, fh = face.h;
  const c = mkCanvas(W, H, true);
  const x = c.getContext('2d');
  x.clearRect(0, 0, W, H);
  x.fillStyle = '#fff';
  x.filter = `blur(${Math.max(1.6, fw * 0.011)}px)`;
  if (lm) {
    const P2 = (i) => ({ x: lm[i].x * W, y: lm[i].y * H });
    const grow2 = (idx, k, dy) => {
      const pts = idx.map(P2);
      const cc = centroid(pts);
      return pts.map(p => ({ x: cc.x + (p.x - cc.x) * k, y: cc.y + (p.y - cc.y) * k + (dy || 0) * fh }));
    };
    /* v30: 눈·눈썹 주변 보호를 조금 줄였다. 1.18/1.16은 눈썹 아래·미간 옆까지 덮어
       그 부분만 원본이 남아 '시커먼 얼룩'처럼 보였다. 이목구비 자체는 6단계 복원(feat)이 지킨다. */
    polyPath(x, grow2(EYE_L_IDX, 1.09)); x.fill();
    polyPath(x, grow2(EYE_R_IDX, 1.09)); x.fill();
    polyPath(x, grow2(BROW_L_IDX, 1.05, -0.004)); x.fill();
    polyPath(x, grow2(BROW_R_IDX, 1.05, -0.004)); x.fill();
    polyPath(x, grow2(LIP_IDX, 1.16, 0.003)); x.fill();
    [98, 327].forEach(i => {
      const p = P2(i);
      x.beginPath();
      x.ellipse(p.x, p.y, fw * 0.032, fh * 0.015, 0, 0, Math.PI * 2);
      x.fill();
    });
  } else {
    /* 랜드마크가 없을 때 — 밝기 단면으로 잡은 눈·입 위치(anchor)를 쓰고, 없으면 비율 */
    const an = (rois && rois.anchor) || null;
    const px = (t) => face.cx + fw * (t - 0.5);
    const py = (t) => face.cy + fh * (t - 0.5);
    const eye = (cx, cy) => { x.beginPath(); x.ellipse(cx, cy, fw * 0.130, fh * 0.050, 0, 0, Math.PI * 2); x.fill(); };
    const brow = (cx, cy) => { x.beginPath(); x.ellipse(cx, cy, fw * 0.150, fh * 0.034, 0, 0, Math.PI * 2); x.fill(); };
    const lidL = an && an.lidL ? an.lidL : { x: px(0.34), y: py(0.45) };
    const lidR = an && an.lidR ? an.lidR : { x: px(0.66), y: py(0.45) };
    const mouthY = an && an.mouthY ? an.mouthY : py(0.70);
    const noseY = an && an.noseY ? an.noseY : py(0.48);
    eye(lidL.x, lidL.y); eye(lidR.x, lidR.y);
    brow(lidL.x, lidL.y - fh * 0.075); brow(lidR.x, lidR.y - fh * 0.075);
    x.beginPath(); x.ellipse(face.cx, mouthY, fw * 0.160, fh * 0.058, 0, 0, Math.PI * 2); x.fill();
    x.beginPath(); x.ellipse(face.cx, noseY + fh * 0.012, fw * 0.070, fh * 0.040, 0, 0, Math.PI * 2); x.fill();
  }
  const data = x.getImageData(0, 0, W, H).data;
  const out = new Float32Array(W * H);
  for (let i = 0, p = 3; i < W * H; i++, p += 4) out[i] = data[p] / 255;
  return out;
}

function buildMasks(canvas, face, lm, rois) {
  const W = canvas.width, H = canvas.height;
  const fw = face.w, fh = face.h;
  const feather = Math.max(2.5, fw * 0.026);

  const faceC = mkCanvas(W, H, true);
  const fx = faceC.getContext('2d');
  fx.fillStyle = '#000';
  fx.fillRect(0, 0, W, H);
  fx.save();
  fx.filter = `blur(${feather}px)`;
  fx.fillStyle = '#fff';
  if (lm) {
    polyPath(fx, OVAL_IDX.map(i => ({ x: lm[i].x * W, y: lm[i].y * H })));
    fx.fill();
  } else {
    fx.beginPath();
    fx.ellipse(face.cx, face.cy, fw * 0.5, fh * 0.5, 0, 0, Math.PI * 2);
    fx.fill();
  }
  fx.restore();

  const makeEx = (eyeK, eyeDy, featherK, lipFeather) => {
    const c = mkCanvas(W, H, true);
    const x = c.getContext('2d');
    x.fillStyle = '#000';
    x.fillRect(0, 0, W, H);
    if (!lm) return c;
    x.save();
    x.filter = `blur(${Math.max(1.6, fw * featherK)}px)`;
    x.fillStyle = '#fff';
    const P = (i) => ({ x: lm[i].x * W, y: lm[i].y * H });
    const grow = (idx, k, dy) => {
      const pts = idx.map(P);
      const cc = centroid(pts);
      return pts.map(p => ({ x: cc.x + (p.x - cc.x) * k, y: cc.y + (p.y - cc.y) * k + (dy || 0) * fh }));
    };
    polyPath(x, grow(EYE_L_IDX, eyeK, eyeDy)); x.fill();
    polyPath(x, grow(EYE_R_IDX, eyeK, eyeDy)); x.fill();
    polyPath(x, grow(BROW_L_IDX, 1.38, -0.006)); x.fill();
    polyPath(x, grow(BROW_R_IDX, 1.38, -0.006)); x.fill();
    x.filter = `blur(${Math.max(0.8, fw * (lipFeather || featherK))}px)`;
    polyPath(x, grow(LIP_IDX, 1.31, 0.004)); x.fill();
    [98, 327].forEach(i => {
      const p = P(i);
      x.beginPath();
      x.ellipse(p.x, p.y, fw * 0.034, fh * 0.016, 0, 0, Math.PI * 2);
      x.fill();
    });
    x.restore();
    return c;
  };
  /* 이목구비 원본 복원용 — 보정 결과 위에 원본을 다시 얹어 경계를 살린다 */
  const featC = mkCanvas(W, H, true);
  {
    const fx2 = featC.getContext('2d');
    /* 불투명 검정으로 채우면 알파가 255가 되어 마스크로 쓸 수 없다 — 투명 배경에 흰 이목구비만 */
    fx2.clearRect(0, 0, W, H);
    if (lm) {
      const P = (i) => ({ x: lm[i].x * W, y: lm[i].y * H });
      const grow2 = (idx, k, dy) => {
        const pts = idx.map(P);
        const cc = centroid(pts);
        return pts.map(p => ({ x: cc.x + (p.x - cc.x) * k, y: cc.y + (p.y - cc.y) * k + (dy || 0) * fh }));
      };
      fx2.save();
      fx2.filter = `blur(${Math.max(1, fw * 0.004)}px)`;
      fx2.fillStyle = '#fff';
      polyPath(fx2, grow2(EYE_L_IDX, 1.16)); fx2.fill();
      polyPath(fx2, grow2(EYE_R_IDX, 1.16)); fx2.fill();
      polyPath(fx2, grow2(BROW_L_IDX, 1.12, -0.004)); fx2.fill();
      polyPath(fx2, grow2(BROW_R_IDX, 1.12, -0.004)); fx2.fill();
      polyPath(fx2, grow2(LIP_IDX, 1.12, 0.003)); fx2.fill();
      [98, 327].forEach(i => {
        const p = P(i);
        fx2.beginPath();
        fx2.ellipse(p.x, p.y, fw * 0.03, fh * 0.014, 0, 0, Math.PI * 2);
        fx2.fill();
      });
      fx2.restore();
    } else {
      /* 간이 모드 — 눈·눈썹·입술 위치(anchor)를 써서 원본을 되살린다 */
      const an3 = (rois && rois.anchor) || null;
      const px2 = (t) => face.cx + fw * (t - 0.5);
      const py2 = (t) => face.cy + fh * (t - 0.5);
      const lidL2 = an3 && an3.lidL ? an3.lidL : { x: px2(0.34), y: py2(0.45) };
      const lidR2 = an3 && an3.lidR ? an3.lidR : { x: px2(0.66), y: py2(0.45) };
      const mouthY2 = an3 && an3.mouthY ? an3.mouthY : py2(0.70);
      fx2.save();
      fx2.fillStyle = '#fff';
      const ell = (cx2, cy2, rx2, ry2) => {
        fx2.beginPath(); fx2.ellipse(cx2, cy2, rx2, ry2, 0, 0, Math.PI * 2); fx2.fill();
      };
      ell(lidL2.x, lidL2.y, fw * 0.125, fh * 0.048);
      ell(lidR2.x, lidR2.y, fw * 0.125, fh * 0.048);
      ell(lidL2.x, lidL2.y - fh * 0.075, fw * 0.135, fh * 0.030);
      ell(lidR2.x, lidR2.y - fh * 0.075, fw * 0.135, fh * 0.030);
      ell(face.cx, mouthY2, fw * 0.130, fh * 0.052);
      fx2.restore();
    }
  }

  /* 눈 전체(눈꺼풀 포함) 제외 — 피부 보정용 */
  const exC = makeEx(1.12, -0.002, 0.014, 0.0035);
  /* 눈꺼풀 아래(애교살·다크서클)는 살린다 — 눈밑 전용 */
  const exUC = makeEx(0.86, -0.014, 0.006, 0.0035);

  const fd = fx.getImageData(0, 0, W, H).data;
  const ed = exC.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const edU = exUC.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const mask = new Uint8Array(W * H);
  const under = new Uint8Array(W * H);
  const img = new ImageData(W, H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const face = fd[p] / 255;
    const v = face * (1 - ed[p] / 255);
    mask[i] = (v * 255) | 0;
    under[i] = ((face * (1 - edU[p] / 255)) * 255) | 0;
    img.data[p] = 255; img.data[p + 1] = 255; img.data[p + 2] = 255;
    img.data[p + 3] = mask[i];
  }
  const maskC = mkCanvas(W, H, true);
  maskC.getContext('2d').putImageData(img, 0, 0);
  const protectM = buildProtect(W, H, face, lm, rois);
  return { data: mask, under, canvas: maskC, feat: featC, protect: protectM, simple: !lm };
}

/* ── 6. 보정 파이프라인 ── */
function blurCopy(src, radius) {
  const c = mkCanvas(src.width, src.height, true);
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.filter = `blur(${Math.max(0.5, radius)}px)`;
  x.drawImage(src, 0, 0);
  x.filter = 'none';
  return c;
}
function dirBlur(src, sx, sy, radius) {
  const w = src.width, h = src.height;
  const tw = Math.max(2, Math.round(w * sx)), th = Math.max(2, Math.round(h * sy));
  const small = mkCanvas(tw, th, true);
  const s = small.getContext('2d');
  s.imageSmoothingQuality = 'high';
  s.filter = `blur(${radius}px)`;
  s.drawImage(src, 0, 0, tw, th);
  const big = mkCanvas(w, h, true);
  const b = big.getContext('2d', { willReadFrequently: true });
  b.imageSmoothingQuality = 'high';
  b.drawImage(small, 0, 0, w, h);
  return big;
}
function maskCompose(layer, maskCanvas, out) {
  const c = out || mkCanvas(layer.width, layer.height, true);
  const x = c.getContext('2d');
  x.clearRect(0, 0, c.width, c.height);
  x.drawImage(layer, 0, 0);
  if (maskCanvas) {
    x.globalCompositeOperation = 'destination-in';
    x.drawImage(maskCanvas, 0, 0);
    x.globalCompositeOperation = 'source-over';
  }
  return c;
}
function radialLayer(scratch, cx, cy, rx, ry, stops) {
  const x = scratch.getContext('2d');
  x.clearRect(0, 0, scratch.width, scratch.height);
  x.save();
  x.translate(cx, cy);
  x.scale(Math.max(1, rx), Math.max(1, ry));
  const g = x.createRadialGradient(0, 0, 0, 0, 0, 1);
  stops.forEach(s => g.addColorStop(s[0], s[1]));
  x.fillStyle = g;
  x.beginPath();
  x.arc(0, 0, 1, 0, Math.PI * 2);
  x.fill();
  x.restore();
  return scratch;
}

/* 시술 조합 → 보정 강도 (v31: 시술군이 '담당 부위'만 만진다)
   v30까지는 시술 하나만 골라도 피부 톤·결 보정이 얼굴 전체에 걸려서,
   눈밑·보톡스만 골랐는데 볼·턱까지 같이 하얘지고 결이 지워졌다(정현님 지적).
   이제 보정 채널은 시술군별 구역(zSkin·zWrinkle·zEye·zLift·zFold) 안에서만 움직인다. */
function strengthMap(T) {
  const on = (k) => !!T[k];
  /* 피부 시술군 — 얼굴 전체 톤·결 (이 그룹을 골랐을 때만 전체가 바뀐다) */
  const skinTx = Math.min(1, (on('pico') ? .72 : 0) + (on('skintox') ? .65 : 0) +
    (on('rejuran') ? .50 : 0) + (on('juvelook') ? .45 : 0) + (on('potenza') ? .50 : 0));
  /* 리프팅군 — 하관·턱선·이중턱만 */
  const lift = on('ulthera') ? 1 : on('thread') ? .95 : on('shurink') ? .88 : on('inmode') ? .82 : 0;
  /* 눈밑군 — 눈밑 밴드만 */
  const eye = on('eye_fat') ? 1 : on('eye_filler') ? .85 : on('eye_rejuran') ? .6 : 0;
  return {
    skinTx, lift, eye,
    wrinkle: on('botox3') ? 1 : 0,
    red: on('pico') ? 1 : on('skintox') ? .5 : on('rejuran') ? .25 : 0,
    tex: on('potenza') ? 1 : on('skintox') ? .85 : on('rejuran') ? .55 : 0,
    bag: on('eye_fat') ? 1 : 0,
    pore: on('potenza') ? 1 : on('skintox') ? .9 : on('rejuran') ? .5 : on('juvelook') ? .3 : 0,
    tone: on('pico') ? 1 : on('juvelook') ? .55 : on('rejuran') ? .3 : 0,
    /* 팔자 골 — 필러·쥬베룩만 (인모드는 하관·턱선 전용) */
    fold: on('filler_naso') ? 1 : on('juvelook') ? .6 : 0,
    any: Object.values(T).some(Boolean)
  };
}

/* v31 — 시술군별 담당 구역 마스크.
   모든 좌표는 MediaPipe 랜드마크에서 얻은 anchor(browY·noseY·mouthY·chinY·chin)와
   얼굴 크기(fw·fh) 비율로만 계산한다. 픽셀 고정값을 쓰지 않으므로 어떤 해상도·카메라 사진에서도
   같은 부위가 잡힌다. */
function buildZones(W, H, face, rois, A, maskArr) {
  const N = W * H;
  const fw = face.w, fh = face.h, cx = face.cx;
  const a = rois.anchor || {};
  const browY = a.browY || (face.cy - fh * 0.15);
  const noseY = a.noseY || (face.cy + fh * 0.02);
  const chinY = a.chinY || (face.bottom || face.cy + fh * 0.45);
  const blurPx = Math.max(4, fw * 0.055);              /* 구역 경계가 보이지 않게 */
  const zoneC = (draw) => {
    const c = mkCanvas(W, H, true);
    const x = c.getContext('2d');
    x.clearRect(0, 0, W, H);
    x.fillStyle = '#fff';
    x.filter = `blur(${blurPx}px)`;
    draw(x);
    x.filter = 'none';
    return c;
  };
  const ell = (x, cx2, cy2, rx, ry) => {
    if (rx <= 0 || ry <= 0) return;
    x.beginPath(); x.ellipse(cx2, cy2, rx, ry, 0, 0, Math.PI * 2); x.fill();
  };
  const rrect = (x, r, kx, ky) => {
    if (!r) return;
    const w = (r.x1 - r.x0) * (kx || 1), h = (r.y1 - r.y0) * (ky || 1);
    x.fillRect((r.x0 + r.x1) / 2 - w / 2, (r.y0 + r.y1) / 2 - h / 2, w, h);
  };
  const alphaOf = (c) => {
    const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    const out = new Float32Array(N);
    for (let i = 0, p = 3; i < N; i++, p += 4) out[i] = d[p] / 255;
    return out;
  };
  const clipFace = (arr) => {                 /* 얼굴 밖(배경·옷)으로 새지 않게 */
    if (!maskArr) return arr;
    for (let i = 0; i < N; i++) arr[i] *= maskArr[i] / 255;
    return arr;
  };
  const maxInto = (dst, src) => {
    for (let i = 0; i < N; i++) if (src[i] > dst[i]) dst[i] = src[i];
    return dst;
  };

  const Z = { all: new Float32Array(N), canvas: null, lift: null, liftCanvas: null,
    liftFace: null, skin: null, skinCanvas: null };

  /* 피부 시술군 — 얼굴 전체 */
  if (A.skinTx > 0.02) {
    const arr = new Float32Array(N);
    for (let i = 0; i < N; i++) arr[i] = maskArr ? maskArr[i] / 255 : 1;
    Z.skin = arr;
    Z.skinCanvas = canvasFromAlpha(W, H, arr);
    maxInto(Z.all, arr);
  }

  /* 이마(눈썹 위) · 미간 · 눈가 — 보톡스 */
  if (A.wrinkle > 0.02) {
    const topY = Math.max(face.top !== undefined ? face.top + fh * 0.015 : browY - fh * 0.245,
      browY - fh * 0.245);
    const zWr = zoneC(x => {
      x.fillRect(cx - fw * 0.31, topY, fw * 0.62, Math.max(fh * 0.03, (browY - fh * 0.018) - topY));
      const g = rois.glabella;
      if (g) ell(x, (g.x0 + g.x1) / 2, (g.y0 + g.y1) / 2, (g.x1 - g.x0) * 0.95, (g.y1 - g.y0) * 1.20);
      [rois.crowL, rois.crowR].forEach(r => {
        if (!r) return;
        ell(x, (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, (r.x1 - r.x0) * 0.90, (r.y1 - r.y0) * 0.85);
      });
    });
    maxInto(Z.all, clipFace(alphaOf(zWr)));
  }

  /* 눈밑 밴드 — 눈밑 시술 */
  if (A.eye > 0.02) {
    const lids = [];
    if (a.lidL && a.lidR) lids.push([a.lidL, -1], [a.lidR, 1]);
    else if (rois.eyeL && rois.eyeR) {
      lids.push([{ x: (rois.eyeL.x0 + rois.eyeL.x1) / 2, y: rois.eyeL.y0 }, -1]);
      lids.push([{ x: (rois.eyeR.x0 + rois.eyeR.x1) / 2, y: rois.eyeR.y0 }, 1]);
    }
    if (lids.length) {
      const zEye = zoneC(x => lids.forEach(([p, o]) =>
        ell(x, p.x + o * fw * 0.008, p.y + fh * 0.105, fw * 0.165, fh * 0.092)));
      maxInto(Z.all, clipFace(alphaOf(zEye)));
    }
  }

  /* 하관·턱선·이중턱 — 리프팅 시술.
     눈밑·광대(눈 아래)는 리프팅 담당이 아니므로 입 위에서 시작한다.
     얼굴 높이 비율(mouthY)로만 잡아 어떤 사진에서도 눈을 건드리지 않는다. */
  if (A.lift > 0.02) {
    const mouthY = a.mouthY || lerp(noseY, chinY, 0.62);
    const y0 = mouthY - fh * 0.20;
    const zLift = zoneC(x => {
      x.fillRect(cx - fw * 0.62, y0, fw * 1.24,
        Math.max(fh * 0.10, (chinY + fh * 0.30) - y0));
    });
    const liftArr = alphaOf(zLift);
    Z.lift = liftArr;
    Z.liftCanvas = zLift;                                  /* 턱밑 목까지 포함 */
    Z.liftFace = clipFace(Float32Array.from(liftArr));      /* 얼굴 안만 */
    maxInto(Z.all, Z.liftFace);
  }

  /* 팔자 — 필러 */
  if (A.fold > 0.55) {
    const zFold = zoneC(x => {
      rrect(x, rois.nasoL, 1.25, 1.45);
      rrect(x, rois.nasoR, 1.25, 1.45);
    });
    maxInto(Z.all, clipFace(alphaOf(zFold)));
  }

  Z.canvas = canvasFromAlpha(W, H, Z.all);
  return Z;
}

/* 0..1 가중치 배열 → 알파 마스크 캔버스 (합성용) */
function canvasFromAlpha(W, H, arr) {
  const c = mkCanvas(W, H, true);
  const x = c.getContext('2d');
  const img = x.createImageData(W, H);
  const d = img.data;
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    d[p] = 255; d[p + 1] = 255; d[p + 2] = 255;
    d[p + 3] = arr[i] <= 0 ? 0 : arr[i] >= 1 ? 255 : (arr[i] * 255) | 0;
  }
  x.putImageData(img, 0, 0);
  return c;
}

/* 이중턱(턱밑 그늘) 밴드 — 턱끝 아래(또는 턱선 안쪽), 얼굴 폭·높이 비율로만 */
function buildSubmentalMask(W, H, face, rois, dyK, ryK) {
  const fw = face.w, fh = face.h, cx = face.cx;
  const a = rois.anchor || {};
  const chinY = a.chinY || (face.bottom || face.cy + fh * 0.45);
  const dy = (dyK === undefined ? 0.055 : dyK) * fh;
  const ry = (ryK === undefined ? 0.085 : ryK) * fh;
  const c = mkCanvas(W, H, true);
  const x = c.getContext('2d');
  x.clearRect(0, 0, W, H);
  x.save();
  x.filter = `blur(${Math.max(4, fw * 0.045)}px)`;
  x.fillStyle = '#fff';
  x.beginPath();
  x.ellipse(cx, chinY + dy, fw * 0.30, ry, 0, 0, Math.PI * 2);
  x.fill();
  x.restore();
  const d = x.getImageData(0, 0, W, H).data;
  const m = new Float32Array(W * H);
  for (let i = 0, p = 3; i < W * H; i++, p += 4) m[i] = d[p] / 255;
  return m;
}

/* 얼굴 안에서만, 코·수염 부위는 약하게 */
function buildGuards(W, H, face, rois) {
  /* 보정 강도를 낮추는 구역 — 경계가 보이지 않도록 모든 전이를 부드럽게 만든다 */
  const g = new Float32Array(W * H).fill(1);
  /* v31 — 수염(콧수염·턱수염) 밴드. 여기는 '결 평탄화'를 줄인다.
     수염을 블러로 뭉개면 피부와 섞여 회색 얼룩이 된다(정현님 지적).
     밝기 보정은 유지하고, 고주파(수염 알맹이)만 건드리지 않게 하는 용도. */
  const beard = new Float32Array(W * H);
  const fw = face.w, fh = face.h, cx = face.cx;
  const noseY = rois.anchor ? rois.anchor.noseY : face.cy;
  const chinY = rois.anchor ? rois.anchor.chinY : face.cy + fh * .45;
  const ncy = lerp(noseY, chinY, -0.02);
  const nrx = fw * 0.11, nry = fh * 0.13;
  for (let y = 0; y < H; y++) {
    const ny = (y - ncy) / nry;
    if (Math.abs(ny) > 1.4) continue;
    for (let x = Math.max(0, Math.floor(cx - nrx * 1.4)); x < Math.min(W, cx + nrx * 1.4); x++) {
      const nx = (x - cx) / nrx;
      const e = Math.sqrt(nx * nx + ny * ny);
      if (e >= 1.15) continue;
      const w = 1 - smooth(0.45, 1.15, e);
      g[y * W + x] *= 1 - 0.15 * w;      /* 코·인중은 조금만 덜 보정 */
    }
  }
  /* 콧수염·턱수염 — 수염 자체는 dotK 게이트가 지키므로 여기선 아주 약하게만
     v30: 콧수염 띠는 넓게(±0.30fw) 잡고 조금 더 지킨다. 좁게 잡아서 입가 수염이
     지워져 '지저분한 점'처럼 남았다. */
  const by0 = noseY + fh * 0.06, by1 = chinY - fh * 0.02;
  for (let y = Math.max(0, Math.floor(by0)); y < Math.min(H, by1); y++) {
    const t = smooth(0, 0.22, (y - by0) / Math.max(1, by1 - by0)) * smooth(0, 0.22, (by1 - y) / Math.max(1, by1 - by0));
    for (let x = Math.max(0, Math.floor(cx - fw * 0.42)); x < Math.min(W, cx + fw * 0.42); x++) {
      const lat = 1 - smooth(0.20, 0.40, Math.abs(x - cx) / fw);   /* 가로도 부드럽게 */
      g[y * W + x] *= 1 - 0.55 * t * lat;
      const b = t * lat;
      if (b > beard[y * W + x]) beard[y * W + x] = b;
    }
  }
  /* 얼굴 옆·턱밑의 원래 음영은 남긴다 — 여기를 밝히면 얼굴이 부어 보인다.
     v30: 턱 아래 전이는 훨씬 길게 잡았다. 전이가 짧으면 턱주름 바로 위에서 밝기가 꽉 바뀌어
     주름이 더 깊어 보이고 '한 줄 더' 생긴 것처럼 보였다(정현님 지적). */
  const ySub = chinY - fh * 0.06;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const nxv = Math.abs((x - cx) / (fw * 0.5));
      let k = 1 - 0.45 * smooth(0.80, 1.08, nxv);
      if (y >= ySub) {
        const t = smooth(0, 1, (y - ySub) / (fh * 0.075));
        k *= 1 - 0.62 * t;
      }
      if (k < 0.999) g[y * W + x] *= k;
    }
  }
  return { g, beard };
}

/* 국소 영역 가중치 캔버스 */
function roiWeight(W, H, items) {
  const c = mkCanvas(W, H, true);
  const x = c.getContext('2d');
  items.forEach(it => {
    const r = it.r;
    if (!r) return;
    const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
    const rx = Math.max(6, (r.x1 - r.x0) * (it.kx || 0.85));
    const ry = Math.max(6, (r.y1 - r.y0) * (it.ky || 0.95));
    x.save();
    x.translate(cx, cy);
    x.scale(rx, ry);
    const g = x.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, `rgba(255,255,255,${it.s})`);
    g.addColorStop(0.55, `rgba(255,255,255,${(it.s * 0.8).toFixed(3)})`);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g;
    x.beginPath(); x.arc(0, 0, 1, 0, Math.PI * 2); x.fill();
    x.restore();
  });
  return c;
}

/* 방향성 블러로 주름선만 눌러 펴기 */
function flattenLines(ctx, W, H, weightC, blurC, mask, strength, minDelta) {
  const wd = weightC.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const bd = blurC.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const w = wd[p + 3] / 255;
    if (w < 0.02) continue;
    const m = mask[i] / 255;
    if (m < 0.03) continue;
    const Y = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    const Yb = 0.299 * bd[p] + 0.587 * bd[p + 1] + 0.114 * bd[p + 2];
    const delta = Yb - Y;
    if (delta < minDelta) continue;
    const k = Math.min(1, delta / (minDelta * 2.6)) * strength * w * m;
    const add = delta * k * 0.92;
    d[p] += add; d[p + 1] += add; d[p + 2] += add;
  }
  ctx.putImageData(img, 0, 0);
}

/* 분리형 박스 블러 — Float32Array (rx, ry 반경) */
function boxBlurF(srcArr, W, H, rx, ry) {
  const rr = Math.max(0, Math.round(rx));
  const rv = Math.max(0, Math.round(ry === undefined ? rx : ry));
  const a = new Float32Array(W * H);
  if (rr === 0) a.set(srcArr);
  else {
    const win = rr * 2 + 1;
    for (let y = 0; y < H; y++) {
      const row = y * W;
      let sum = 0;
      for (let k = -rr; k <= rr; k++) sum += srcArr[row + clamp(k, 0, W - 1)];
      for (let x = 0; x < W; x++) {
        a[row + x] = sum / win;
        sum += srcArr[row + clamp(x + rr + 1, 0, W - 1)] - srcArr[row + clamp(x - rr, 0, W - 1)];
      }
    }
  }
  if (rv === 0) return a;
  const out = new Float32Array(W * H);
  const win2 = rv * 2 + 1;
  for (let x = 0; x < W; x++) {
    let sum = 0;
    for (let k = -rv; k <= rv; k++) sum += a[clamp(k, 0, H - 1) * W + x];
    for (let y = 0; y < H; y++) {
      out[y * W + x] = sum / win2;
      sum += a[clamp(y + rv + 1, 0, H - 1) * W + x] - a[clamp(y - rv, 0, H - 1) * W + x];
    }
  }
  return out;
}

/* 주름·팔자·고랑 — 국소에서 '주변보다 어두운 선'만 올려 편다 (밝은 하이라이트는 그대로) */
function softenLines(Y, W, H, items, maskArr, protect, fw, Ybig) {
  if (!items.length) return;
  const rS = Math.max(3, Math.round(fw * 0.018));
  let Yh = null, Yv = null, Yb = null;
  const blurs = {};
  items.forEach(it => {
    const ax = it.axis || 'b';
    if (ax === 'h') { if (!Yh) Yh = boxBlurF(Y, W, H, rS, 0); blurs.h = Yh; }
    else if (ax === 'v') { if (!Yv) Yv = boxBlurF(Y, W, H, 0, rS); blurs.v = Yv; }
    else { if (!Yb) Yb = boxBlurF(Y, W, H, rS, rS); blurs.b = Yb; }
  });
  items.forEach(it => {
    const r = it.r;
    if (!r) return;
    const pad = fw * 0.03;
    const x0 = clamp(Math.floor(r.x0 - pad), 0, W - 1), x1 = clamp(Math.ceil(r.x1 + pad), 1, W);
    const y0 = clamp(Math.floor(r.y0 - pad), 0, H - 1), y1 = clamp(Math.ceil(r.y1 + pad), 1, H);
    const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
    const rx = Math.max(5, (r.x1 - r.x0) * 0.5 * (it.kx || 1.2));
    const ry = Math.max(5, (r.y1 - r.y0) * 0.5 * (it.ky || 1.2));
    const B = blurs[it.axis || 'b'];
    const k0 = it.k || 0.8;
    for (let y = y0; y < y1; y++) {
      const ny = (y - cy) / ry;
      for (let x = x0; x < x1; x++) {
        const nx = (x - cx) / rx;
        const e = nx * nx + ny * ny;
        if (e >= 1) continue;
        const i = y * W + x;
        const m = maskArr[i] / 255;
        if (m < 0.02) continue;
        /* 큰 어두운 덩어리(수염·머리)는 주름이 아니다 — 건드리지 않는다 */
        if (Ybig && Y[i] < Ybig[i] - 20) continue;
        const pr = protect ? protect[i] : 0;
        const w = (1 - e) * (1 - e) * k0 * m * (1 - pr * 0.96);
        if (w < 0.012) continue;
        const diff = B[i] - Y[i];
        if (diff <= 0) continue;
        Y[i] += diff * Math.min(1, w);
      }
    }
  });
}

/* v29 — 영역을 '눈에 띄게' 평평하게: 주변 평균 쪽으로 밝기를 당겨 잔결·옅은 주름을 지운다.
   softenLines(어두운 선만 올림)로는 사진에서 옅게 잡힌 주름이 거의 안 바뀌어서,
   보톡스처럼 "그 부위가 매끈해졌다"가 보여야 하는 시술에 따로 쓴다. */
function smoothPatch(Y, W, H, items, maskArr, protect, fw, Ybig, rs = 0.032) {
  if (!items.length) return;
  const rS = Math.max(4, Math.round(fw * rs));
  const B = boxBlurF(Y, W, H, rS, rS);
  items.forEach(it => {
    const r = it.r;
    if (!r) return;
    const pad = fw * 0.035;
    const x0 = clamp(Math.floor(r.x0 - pad), 0, W - 1), x1 = clamp(Math.ceil(r.x1 + pad), 1, W);
    const y0 = clamp(Math.floor(r.y0 - pad), 0, H - 1), y1 = clamp(Math.ceil(r.y1 + pad), 1, H);
    const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
    const rx = Math.max(5, (r.x1 - r.x0) * 0.5 * (it.kx || 1.2));
    const ry = Math.max(5, (r.y1 - r.y0) * 0.5 * (it.ky || 1.2));
    for (let y = y0; y < y1; y++) {
      const ny = (y - cy) / ry;
      for (let x = x0; x < x1; x++) {
        const nx = (x - cx) / rx;
        const e = nx * nx + ny * ny;
        if (e >= 1) continue;
        const i = y * W + x;
        const m = maskArr[i] / 255;
        if (m < 0.02) continue;
        if (Ybig && Y[i] < Ybig[i] - 18) continue;   /* 머리·눈썹·수염 덩어리 보호 */
        const pr = protect ? protect[i] : 0;
        const w = (1 - e) * (1 - e) * (it.k || 0.8) * m * (1 - pr * 0.96);
        if (w < 0.02) continue;
        Y[i] += (B[i] - Y[i]) * Math.min(1, w) + (it.lift || 0) * w;
      }
    }
  });
}

/* 이목구비·머리카락을 구분하는 피부 마스크 — 간이 모드에서도 앞머리를 건드리지 않게 */
function skinSoftness(W, H, d) {
  const raw = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    raw[i] = isSkin(d[p], d[p + 1], d[p + 2]) ? 255 : 0;
  }
  const out = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    const row = y * W;
    for (let x = 1; x < W - 1; x++) {
      const i = row + x;
      const s = raw[i - W - 1] + raw[i - W] + raw[i - W + 1] +
        raw[i - 1] + raw[i] + raw[i + 1] +
        raw[i + W - 1] + raw[i + W] + raw[i + W + 1];
      out[i] = s / 2295;
    }
  }
  return out;
}

/* 눈밑 전용 밴드 — 애교살 아래부터 눈물고랑까지. 눈동자·속눈썹은 뺀다 */
function buildUnderMask(W, H, face, rois) {
  const fw = face.w, fh = face.h;
  const a = rois.anchor || {};
  const lids = [];
  if (a.lidL && a.lidR) lids.push([a.lidL, -1], [a.lidR, 1]);
  else if (rois.eyeL && rois.eyeR) {
    lids.push([{ x: (rois.eyeL.x0 + rois.eyeL.x1) / 2, y: rois.eyeL.y0 }, -1]);
    lids.push([{ x: (rois.eyeR.x0 + rois.eyeR.x1) / 2, y: rois.eyeR.y0 }, 1]);
  }
  if (!lids.length) return null;
  const c = mkCanvas(W, H, true);
  const x = c.getContext('2d');
  x.clearRect(0, 0, W, H);
  x.save();
  x.filter = `blur(${Math.max(4, fw * 0.030)}px)`;
  x.fillStyle = '#fff';
  lids.forEach(([p, out]) => {
    x.beginPath();
    x.ellipse(p.x + out * fw * 0.008, p.y + fh * 0.098, fw * 0.145, fh * 0.082, 0, 0, Math.PI * 2);
    x.fill();
  });
  /* 눈동자·속눈썹 자리는 밴드에서 빼 둔다 */
  x.globalCompositeOperation = 'destination-out';
  lids.forEach(([p]) => {
    x.beginPath();
    x.ellipse(p.x, p.y - fh * 0.008, fw * 0.100, fh * 0.034, 0, 0, Math.PI * 2);
    x.fill();
  });
  x.restore();
  const dd = x.getImageData(0, 0, W, H).data;
  const m = new Float32Array(W * H);
  for (let i = 0, p = 3; i < W * H; i++, p += 4) m[i] = dd[p] / 255;
  return m;
}

/* 하관 정리 (v35) — 리프팅 시술을 고르면 턱선이 자연스럽게 좁아진다.

   v34까지의 결함 (정현님 지적 2026-12-10: "턱부분 부자연스럽다. 아주아주 디테일하게 자연스럽게"):
     (1) 행마다 픽셀 피부경계를 다시 훑어 그 값(eL/eR)으로 이동량 t와 가로 램프 폭(0.34~0.98·e)을
         정했다. 경계가 두어 행 만에 8px씩 튀면(±4 클램프) 실루엣에 계단(단차)이 생기고,
         t = min(Tmax·A, e·0.72)라서 그 행만 e가 줄면 '>' 자로 턱이 움푹 들어갔다.
     (2) 변위본을 부분 알파로 섞어(1-a) 이중 윤곽(고스트)이 남았다.
     (3) 밴드 위 끝(턱끝-0.40·fh)이 입 높이보다 위라 입가·수염 옆까지 늘어났다.

   v35 방식 — 경계를 '찾지' 않고 좌표를 해석적으로 만든다:
     - 기준 턱선은 얼굴 타원 랜드마크로만 만들고 넓게(σ=0.030·fh) 스무딩, 행 간 변화도 제한.
       사진의 그림자·수염·옷깃이 기준선을 흔들 수 없다.
     - 이동량 t(y)는 턱각 위에서 최대, 턱끝에서 0인 **넓은 사다리꼴**(양 끝 smoothstep).
       뾰족한 봉우리가 없어 어느 높이도 푹 패이지 않고, 미분이 연속(C1)이다.
     - 가로 가중 Wh(s): 입가 안쪽 0 → 턱선 1(턱선 밖 0.055·fw까지 유지) → 얼굴 밖 0
       (0.28·fw에 걸쳐). 변위장이 모든 경계에서 0으로 수렴하므로 이음선·단차가 생길 수 없다.
     - 합성은 알파 블렌딩 없이 역매핑 한 번(출력 픽셀 = 원본의 한 점, 양선형). 이동량이 0인
       곳은 원본과 픽셀 단위로 같다(고스트 0). 접촉 그늘·옆 배경은 턱과 같은 비율로 따라온다.
     - 과축소 금지: 최대 이동 한쪽 0.042·fw(턱 폭 약 8%), 턱끝은 0. */
/* 1차원 가우시안 스무딩 (경계는 있는 값으로 유지) */
function blur1d(a, sigma) {
  const n = a.length, out = new Float32Array(n);
  if (!n || sigma <= 0.5) { out.set(a); return out; }
  const r = Math.max(1, Math.round(sigma * 1.5));
  const k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) { const v = Math.exp(-0.5 * (i / sigma) * (i / sigma)); k[i + r] = v; s += v; }
  for (let i = 0; i < n; i++) {
    let acc = 0, w = 0;
    for (let j = -r; j <= r; j++) {
      const ii = i + j;
      if (ii < 0 || ii >= n) continue;
      acc += a[ii] * k[j + r]; w += k[j + r];
    }
    out[i] = w ? acc / w : a[i];
  }
  return out;
}

/* 하관 정리 (v37) — 리프팅 시술을 고르면 턱선이 자연스럽게 좁아진다.

   v36 결함 (정현님 지적 2026-12-10 15:37 "이게된거냐 콱"):
     귀 바로 밑에서 턱선이 안으로 뚝 꺾이고(노치), 볼이 뭉개지고, 눈밑이 뿌옇게 번졌다.
   원인 (front 1536×2048 실측, 이동량 프로파일):
     (1) 이동량이 턱끝−0.36fh에서 0 → −0.26fh에서 최대(32px)로 **60px 만에** 올라갔다(기울기 0.53).
         사진의 턱선은 그 구간이 거의 수직이라 결과가 '뚝 꺾인 모서리'가 된다.
     (2) 가로 띠를 '턱각 폭'으로 고정(hRefK=1)해, 실제 피부 경계가 랜드마크 타원보다 밖인 행
         (귀밑·광대)에서는 이동량이 경계에 닿지 못하고 안쪽 피부만 밀려 접혔다(세로 이음선·볼 뭉개짐).
     (3) 이동량이 t(y) 하나로 정해져 실제 윤곽 위치와 무관 → 행마다 결과 폭이 달라짐.

   v37 방식 — 실제 윤곽에 붙이고, 이동량은 아주 길고 완만한 단봉(單峰)으로:
     - 행마다 피부 경계를 밝기 기울기로 **검출**하고 랜드마크 타원 ±edgeClampFw로 제한한 뒤
       세로로 넓게(σ=sigY·fh) 스무딩한다. 띠 기준(sIn·sPk·sFlat·sOut)이 모두 이 윤곽에 붙어
       어떤 행에서도 '경계에서의 이동량 = t(y)'가 정확히 성립한다(접힘·이중윤곽 0).
     - t(y): 귀밑(턱끝−0.40fh) 0 → −0.15fh 최대 → 턱끝+0.02fh까지 유지 → 턱끝+0.22fh에서 0.
       양 끝이 smoothstep이라 미분이 연속이고, **귀에 닿는 높이의 이동량이 0**이라 '귀밑 뚝'이 없다.
     - 가로: 윤곽에서 peakInFw 안쪽부터 최대, 윤곽 바깥 flatOutFw까지 유지 후 outFw에 걸쳐 0.
       램프 폭은 항상 1.7·t 이상(역매핑 단조 보장 → 접힘 0). 띠가 좁은 행(턱끝)은 t를 줄여
       입가·턱을 뭉개지 않는다.
     - 배경은 윤곽 밖 outFw 안에서만 같은 비율로 따라오고 그 밖은 픽셀 단위로 같다.
     - 이동량 상한 T=0.058·fw(한쪽, 얼굴 폭 약 11.6%) — 성형 전후로 보이되 뭉개지지 않는 선. */
const JAW37 = {
  T: 0.064,          /* 최대 이동량 (얼굴 폭 대비, 한쪽) */
  yTopK: 0.400,      /* 밴드 위 끝 — 이동 0 (턱끝에서 위로) */
  yPeakK: 0.150,     /* 최대 이동 시작 */
  yHoldK: -0.020,    /* 최대 이동 유지 끝 (턱끝 살짝 위) */
  yEndK: 0.100,      /* 이동 0 되는 높이 (턱끝 아래) — 목·옷깃은 건드리지 않는다 */
  inK: 0.520,        /* 가로 램프 시작 (그 행 반폭 대비) */
  peakInFw: 0.050,   /* 최대 이동 시작 = 윤곽에서 안쪽 이 거리 */
  flatOutFw: 0.140,  /* 윤곽 바깥 flat 이 거리까지 이동 유지(배경은 강체 이동, 그 밖에서만 완만히 압축) */
  dilK: 0.030,       /* 윤곽 팽창 반경 (얼굴 높이 대비) — 띠가 실제 윤곽을 덮게 */
  outFw: 0.350,      /* 얼굴 밖 감쇠 거리 — 넓게 퍼뜨려 배경 압축을 완만하게 */
  mouthK: 1.14,      /* 입꼬리 보호 배율 */
  hFloorK: 0.110,    /* 반폭 하한 */
  sigY: 0.022,       /* 윤곽 세로 스무딩 (얼굴 높이 대비) */
  sigX: 0.016,       /* 얼굴 중심선 스무딩 */
  edgeClampFw: 0.075,/* 검출 윤곽을 랜드마크 ± 이 거리로 제한 */
  edgeMinG: 6,       /* 검출 최소 기울기 (0~255) */
  edgeFadeK: 0.10,   /* 사진 프레임 가장자리에서 이동량을 0으로 푸는 폭 (가로 대비) */
  bg: 'drag',        /* 'drag' = 배경도 같은 비율로 따라옴(기본). 'mirror' = 윤곽 밖 배경을 거울로 채움(옷깃에서 얼룩) */
  mode: 'edge',      /* 'edge' = 실제 윤곽 검출 / 'oval' = 랜드마크 타원만 */
  simpleK: 0.72      /* 랜드마크 없는 간이 모드 세기 */
};

function taperLowerFace(srcCanvas, face, rois, k, maskArr, lm) {
  const W = srcCanvas.width, H = srcCanvas.height;
  const kk = clamp(k, 0, 1);
  if (kk <= 0.02) return srcCanvas;
  const P = Object.assign({}, JAW37, (DEBUG && window.__jawOverride) || {});
  const fw = face.w, fh = face.h;
  const an = (rois && rois.anchor) || {};
  const chinY = an.chinY || face.bottom || (face.cy + fh * 0.45);
  const yA = chinY - P.yTopK * fh, yB = chinY - P.yPeakK * fh;
  const yC = chinY + P.yHoldK * fh, yD = chinY + P.yEndK * fh;
  const y0 = Math.max(1, Math.floor(yA) - 2);
  const y1 = Math.min(H - 2, Math.ceil(yD) + 2);
  const n = y1 - y0 + 1;
  if (n < 12) return srcCanvas;

  const outC = mkCanvas(W, H, true);
  const ctx = outC.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(srcCanvas, 0, 0);
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const s0 = new Uint8ClampedArray(d);          /* 원본 픽셀(샘플 소스) */

  /* ── 1) 기준선: 얼굴 타원(OVAL_IDX) 좌·우 경계 → y에 대한 x 보간 ── */
  const Lx = new Float32Array(n), Rx = new Float32Array(n);
  let useLm = false;
  if (lm && lm.length >= 468 && !(DEBUG && window.__faForceSimple)) {
    const mx = (i) => lm[i].x * W, my = (i) => lm[i].y * H;
    const left = [], right = [];
    for (const i of OVAL_IDX) {
      const px = mx(i);
      if (Math.abs(px - face.cx) < fw * 0.10) continue;   /* 이마 정점·턱끝 제외 */
      (px < face.cx ? left : right).push({ x: px, y: my(i) });
    }
    left.sort((a, b) => a.y - b.y); right.sort((a, b) => a.y - b.y);
    if (left.length > 3 && right.length > 3) {
      useLm = true;
      const interp = (pts, y) => {
        if (y <= pts[0].y) return pts[0].x;
        for (let i = 1; i < pts.length; i++) {
          if (y <= pts[i].y) {
            const t = (y - pts[i - 1].y) / Math.max(1e-6, pts[i].y - pts[i - 1].y);
            return pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t;
          }
        }
        return pts[pts.length - 1].x;
      };
      for (let i = 0; i < n; i++) {
        const y = y0 + i;
        Lx[i] = interp(left, y); Rx[i] = interp(right, y);
      }
    }
  }
  if (!useLm) {
    /* 간이 모드: 얼굴 상자 비율 타원 — 픽셀 경계를 믿지 않는다 */
    for (let i = 0; i < n; i++) {
      const y = y0 + i;
      const t = clamp((y - (chinY - 0.46 * fh)) / (0.46 * fh), 0, 1);
      const hw = Math.max(0.47 * fw * (1 - 0.86 * Math.pow(t, 1.7)), fw * 0.10);
      Lx[i] = face.cx - hw; Rx[i] = face.cx + hw;
    }
  }
  const limitRows = (arr, lim) => {
    const o = new Float32Array(arr.length);
    o.set(arr);
    for (let i = 1; i < o.length; i++) o[i] = clamp(o[i], o[i - 1] - lim, o[i - 1] + lim);
    for (let i = o.length - 2; i >= 0; i--) o[i] = clamp(o[i], o[i + 1] - lim, o[i + 1] + lim);
    return o;
  };

  /* ── 2) 실제 윤곽 검출 — 랜드마크 타원 근처에서 밝기 기울기 최대점 ──
     랜드마크 타원은 근접 사진에서 실제 턱선보다 안쪽에 잡히고, 반대로 귀·머리카락은 밖에 있다.
     행마다 실루엣을 찾아 띠를 거기에 붙이면, 경계에서의 이동량이 정확히 t(y)가 된다.
     검출은 (a) 3행 평균 밝기 (b) ±edgeClampFw 제한 (c) 세로 넓은 스무딩으로 안정화한다. */
  let hwLmR = new Float32Array(n), hwLmL = new Float32Array(n);
  for (let i = 0; i < n; i++) { hwLmR[i] = Rx[i] - face.cx; hwLmL[i] = face.cx - Lx[i]; }
  const hwR = new Float32Array(n), hwL = new Float32Array(n);
  hwR.set(hwLmR); hwL.set(hwLmL);
  let edgeRows = 0;
  if (useLm && P.mode === 'edge') {
    const LM = new Float32Array(W * H);
    for (let i = 0, p = 0; i < W * H; i++, p += 4) LM[i] = 0.299 * s0[p] + 0.587 * s0[p + 1] + 0.114 * s0[p + 2];
    const gAt = (x, y) => {
      if (x < 3 || x > W - 4) return 0;
      let inA = 0, outA = 0;
      for (let k2 = -2; k2 <= 2; k2++) {
        const yy = clamp(y + k2, 0, H - 1), row = yy * W;
        inA += LM[row + x - 3] + LM[row + x - 2];
        outA += LM[row + x + 2] + LM[row + x + 3];
      }
      return Math.abs(outA - inA) / 20;
    };
    const cl = P.edgeClampFw * fw;
    for (let i = 0; i < n; i++) {
      const y = y0 + i;
      for (const side of [-1, 1]) {
        const hwLm = side > 0 ? hwLmR[i] : hwLmL[i];
        const c = side > 0 ? face.cx : face.cx;
        const xs = side > 0 ? Math.round(c + Math.min(hwLm * 0.92, hwLm - 2))
                            : Math.round(c - Math.min(hwLm * 0.92, hwLm - 2));
        const xe = side > 0 ? Math.round(c + Math.min(W - 3, hwLm + 0.11 * fw))
                            : Math.round(c - Math.min(W - 3, hwLm + 0.11 * fw));
        const step = side > 0 ? 1 : -1;
        let best = 0, bestX = 0;
        for (let x = xs; side > 0 ? x <= xe : x >= xe; x += step) {
          const g = gAt(x, y);
          if (g > best) { best = g; bestX = x; }
        }
        if (best < P.edgeMinG) continue;
        /* 가장 바깥쪽 강한 경계(실루엣)를 쓴다 — 안쪽 그림자·수염 선에 끌리지 않게 */
        let pick = 0;
        for (let x = xs; side > 0 ? x <= xe : x >= xe; x += step) {
          if (gAt(x, y) >= best * 0.62) { pick = x; break; }
        }
        if (!pick) pick = bestX;
        const hwDet = side > 0 ? pick - c : c - pick;
        const hwOut = clamp(hwLm + clamp(hwDet - hwLm, -cl, cl), P.hFloorK * fw, fw * 0.85);
        if (side > 0) hwR[i] = hwOut; else hwL[i] = hwOut;
        edgeRows++;
      }
    }
  }
  /* 띠는 실제 윤곽을 '덮도록' 잡는다 — 검출값이 안쪽 그림자로 조금 들어가도
     경계에서의 가중이 1로 유지되게 바깥쪽 최대값(팽창) 후 스무딩. */
  const sigC = Math.max(2, P.sigY * fh);
  const dilR = Math.max(1, Math.round(P.dilK * fh));
  const dilate = (arr) => {
    const o = new Float32Array(arr.length);
    for (let i = 0; i < arr.length; i++) {
      let m = 0;
      for (let j = -dilR; j <= dilR; j++) {
        const ii = i + j;
        if (ii >= 0 && ii < arr.length && arr[ii] > m) m = arr[ii];
      }
      o[i] = m;
    }
    return o;
  };
  const hS_R = blur1d(limitRows(dilate(hwR), 4), sigC);
  const hS_L = blur1d(limitRows(dilate(hwL), 4), sigC);
  const xcA = new Float32Array(n), hwA = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    hwA[i] = Math.max((hS_L[i] + hS_R[i]) / 2, P.hFloorK * fw);
    xcA[i] = face.cx + (hS_R[i] - hS_L[i]) / 2;
  }
  const xcS = blur1d(limitRows(xcA, 2), Math.max(1.5, P.sigX * fh));
  const hwS = blur1d(limitRows(hwA, 2), Math.max(1.5, P.sigX * fh));

  /* ── 3) 이동량 t(y): 단봉 완만 곡선 (위·아래 모두 smoothstep, 미분 연속) ── */
  const Tmax = P.T * fw * kk * (useLm ? 1 : P.simpleK);
  const Wy = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const y = y0 + i;
    Wy[i] = smooth(yA, yB, y) * (1 - smooth(yC, yD, y));
  }

  const fadeW = Math.max(60, P.edgeFadeK * W);

  /* 입가 보호: 입 높이 근처에서만 입꼬리 바깥 mouthK배까지 가로 이동 0 */
  const mouthHalf = (lm && lm[61] && lm[291]) ? Math.abs(lm[61].x - lm[291].x) * W / 2 : 0;
  const mouthY = an.mouthY || (chinY - 0.28 * fh);

  /* ── 4) 역매핑 (알파 합성 없음) ──
     bg='smear' (기본) — **배경은 한 픽셀도 움직이지 않는다.** 윤곽 E까지의 피부만 안으로 당기고,
       새 윤곽(E−t)과 옛 윤곽(E) 사이의 띠는 '윤곽 바로 바깥 배경'을 가로로 채운다(같은 행).
       배경을 끌어오면 의자 메쉬 같은 무늬가 부챗살로 늘어나는데(정현님 지적), 이 방식은
       배경 좌표가 그대로라 끌림이 0이다. 가로로 놓인 배경 결은 그대로 이어진다.
     bg='drag' — v36 방식(배경도 같은 비율로 따라옴). 비교용. */
  const smearMode = P.bg === 'mirror';
  /* 윤곽 추정(h)은 스무딩·팽창 값이라 아래턱·목처럼 피부가 넓게 이어지는 행에서는
     실제 경계보다 안쪽일 수 있다. 그대로 띠를 채우면 목 위에 배경색이 칠해진다(삼각 얼룩).
     → 행마다 '피부 경계'를 마스크로 한 번 더 확인해 바깥으로 밀어 준다(최대 0.16fw). */
  const edgeOut = (side, c, h, rowBase) => {
    if (!smearMode || !maskArr) return h;
    const lim = Math.min(0.16 * fw, Math.max(4, h * 0.9));
    let consec = 0;
    for (let k = 2; k <= lim; k += 1) {
      const xx = side > 0 ? Math.round(c + h + k) : Math.round(c - h - k);
      if (xx < 1 || xx > W - 2) break;
      if (maskArr[rowBase + xx] < 70) {
        consec++;
        if (consec >= 3) return h + k - 2;      /* 3px 연속 배경 = 실제 경계 */
      } else consec = 0;
    }
    return h;
  };
  for (let i = 0; i < n; i++) {
    const wy = Wy[i];
    if (wy < 0.004) continue;
    const y = y0 + i, rowBase = y * W;
    const c = xcS[i], h = hwS[i];
    const guard = 1 - smooth(mouthY + 0.010 * fh, mouthY + 0.130 * fh, y);
    const EL = edgeOut(-1, c, h, rowBase), ER = edgeOut(1, c, h, rowBase);
    let sIn = Math.max(P.inK * h, mouthHalf * P.mouthK * guard, 2);
    const sPkL = Math.max(2, EL - P.peakInFw * fw), sPkR = Math.max(2, ER - P.peakInFw * fw);
    /* 띠 폭이 좁으면 이동량을 줄인다 — 입가·턱끝으로 갈수록 완만하게 (역매핑 단조 보장) */
    let t = Tmax * wy;
    const spkMin = Math.min(sPkL, sPkR);
    if (sIn > spkMin - 1.7 * t) {
      t = clamp((spkMin - sIn) / 1.7, 0, t);
      if (t < 0.4) continue;
      sIn = Math.min(sIn, spkMin - 1.7 * t);
    }
    const sFlat = h + P.flatOutFw * fw;
    const sOut = sFlat + P.outFw * fw;
    const xa = Math.max(0, Math.floor(c - (smearMode ? EL + 1 : sOut)));
    const xb = Math.min(W - 1, Math.ceil(c + (smearMode ? ER + 1 : sOut)));
    for (let x = xa; x <= xb; x++) {
      const side = x < c ? -1 : 1;
      const E = side < 0 ? EL : ER, sPk = side < 0 ? sPkL : sPkR;
      const s = Math.abs(x - c);
      const po = (rowBase + x) * 4;
      if (smearMode && s > E - t) {
        if (s > E) continue;                                /* 배경(옛 윤곽 밖)은 손대지 않는다 */
        /* 띠 = 윤곽 바로 바깥 배경을 거울처럼 이어 붙인다 — 배경 좌표 이동 0.
           (색을 한 값으로 채우면 목 위에 배경색 얼룩이 남아 폐기. 거울은 실제 배경 픽셀이라 안전) */
        const u2 = 2 * E - s;
        const xs = x < c ? c - u2 : c + u2;
        if (xs < 0 || xs > W - 1.001) continue;
        const x0i = Math.floor(xs), fx = xs - x0i, x1p = Math.min(W - 1, x0i + 1);
        const p0 = (rowBase + x0i) * 4, p1 = (rowBase + x1p) * 4;
        d[po] = s0[p0] + (s0[p1] - s0[p0]) * fx;
        d[po + 1] = s0[p0 + 1] + (s0[p1 + 1] - s0[p0 + 1]) * fx;
        d[po + 2] = s0[p0 + 2] + (s0[p1 + 2] - s0[p0 + 2]) * fx;
        continue;
      }
      /* 사진 프레임 가장자리: 이동량을 0으로 서서히 풀어 캔버스 밖 샘플링을 막는다 */
      const eFade = smooth(0, fadeW, x) * smooth(0, fadeW, W - 1 - x);
      const w = smearMode ? smooth(sIn, sPk, s) * eFade
                          : smooth(sIn, sPk, s) * (1 - smooth(sFlat, sOut, s)) * eFade;
      if (w <= 0.0015) continue;
      const u = s + t * w;
      const xs = x < c ? c - u : c + u;
      if (xs < 0 || xs > W - 1.001) continue;
      const x0i = Math.floor(xs), fx = xs - x0i, x1p = Math.min(W - 1, x0i + 1);
      const p0 = (rowBase + x0i) * 4, p1 = (rowBase + x1p) * 4;
      d[po] = s0[p0] + (s0[p1] - s0[p0]) * fx;
      d[po + 1] = s0[p0 + 1] + (s0[p1 + 1] - s0[p0 + 1]) * fx;
      d[po + 2] = s0[p0 + 2] + (s0[p1 + 2] - s0[p0 + 2]) * fx;
    }
  }
  ctx.putImageData(img, 0, 0);

  if (DEBUG) {
    window.__faJaw = {
      y0, n, chinY, Tmax, useLm, edgeRows,
      yA: +yA.toFixed(1), yB: +yB.toFixed(1), yC: +yC.toFixed(1), yD: +yD.toFixed(1),
      xc: Array.from(xcS).map(v => Math.round(v * 10) / 10),
      hw: Array.from(hwS).map(v => Math.round(v * 10) / 10),
      hwDet: Array.from(hwR).map(v => Math.round(v * 10) / 10),
      wy: Array.from(Wy).map(v => Math.round(v * 1000) / 1000)
    };
  }
  return outC;
}

/* (구버전 호출 호환) */
function warpLowerFace(srcCanvas, face, rois, k, maskArr, lm) {
  return taperLowerFace(srcCanvas, face, rois, k, maskArr, lm);
}

/* 미간 세로주름(11자) 전용 마무리 (v30 → v34에서 복구)
   v32 하관 워프 전면 재작성 때 함수 본체가 함께 삭제되었는데 호출부(buildAfterCanvas 8단계)는
   남아 있어, 시술을 하나라도 고르면 ReferenceError로 drawPreview가 중단됐다.
   → '시술 후' 캔버스가 비고, applyClip이 실행되지 않아 compare-empty 오버레이(추천 플랜 버튼)가
   사라지지 않았다. 아래는 v31 보정판(밝히는 폭 18 축소판) 그대로다.
   방식: 미간 띠의 '그 줄의 맑은 톤'(70퍼센타일)까지 밝기를 끌어올린다 — 세로 주름도, 가로 잔선도
   같이 메워지고, 어둡게 덮는 일이 없어 얼룩이 생기지 않는다. 눈썹 털은 복원 마스크로 지킨다. */
function flattenGlabella(canvas, face, rois, k, featC) {
  const r = rois && rois.glabella;
  if (!r || k <= 0.03) return canvas;
  const W = canvas.width, H = canvas.height, N = W * H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const Y = new Float32Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) Y[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  const fd = featC ? featC.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data : null;
  const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
  const x0 = Math.max(0, Math.floor(r.x0)), x1 = Math.min(W, Math.ceil(r.x1));
  const y0 = Math.max(1, Math.floor(r.y0)), y1 = Math.min(H - 1, Math.ceil(r.y1));

  /* 줄마다 '맑은 톤' — 그 줄 밝기의 70퍼센타일(눈썹 털·그늘은 아래쪽에 깔린다) */
  const tone = new Float32Array(H);
  const hist = new Uint32Array(256);
  for (let y = y0; y < y1; y++) {
    hist.fill(0);
    let n = 0;
    for (let x = x0; x < x1; x++) {
      const i = y * W + x;
      if (fd && fd[i * 4 + 3] > 140) continue;      /* 눈썹 털 줄은 기준에서 뺀다 */
      hist[clamp(Y[i] | 0, 0, 255)]++; n++;
    }
    let acc = 0, v = 0;
    const target = n * 0.70;
    for (; v < 256; v++) { acc += hist[v]; if (acc >= target) break; }
    tone[y] = v;
  }
  /* 세로로 살짝 다듬어 줄 간 단차를 없앤다 */
  const toneS = new Float32Array(H);
  for (let y = y0; y < y1; y++) {
    let s2 = 0, c = 0;
    for (let k2 = -2; k2 <= 2; k2++) { s2 += tone[clamp(y + k2, 0, H - 1)]; c++; }
    toneS[y] = s2 / c;
  }

  const erx = (r.x1 - r.x0), ery = (r.y1 - r.y0);
  const xa = Math.max(0, Math.floor(cx - erx * 0.5)), xb = Math.min(W, Math.ceil(cx + erx * 0.5) + 1);
  const ya = Math.max(0, Math.floor(cy - ery * 0.5)), yb = Math.min(H, Math.ceil(cy + ery * 0.5) + 1);
  const fx0 = erx * 0.30, fy0 = ery * 0.30;   /* 가장자리 페더 */
  for (let y = ya; y < yb; y++) {
    const wy = smooth(0, 1, (y - ya) / fy0) * smooth(0, 1, (yb - 1 - y) / fy0);
    if (wy < 0.01) continue;
    const tgt = toneS[y];
    for (let x = xa; x < xb; x++) {
      const wx = smooth(0, 1, (x - xa) / fx0) * smooth(0, 1, (xb - 1 - x) / fx0);
      const w0 = wx * wy;
      if (w0 < 0.01) continue;
      const i = y * W + x;
      let w = w0 * k;
      if (fd) w *= 1 - (fd[i * 4 + 3] / 255) * 0.90;   /* 눈썹 털은 원본 유지 */
      if (w < 0.01) continue;
      const gap = tgt - Y[i];
      if (gap <= 0.4) continue;                        /* 밝히는 방향만 — 어둡게 덮지 않는다 */
      const delta = Math.min(gap, 18) * w;   /* v31: 밝히는 폭을 줄여 이마에 밝은 얼룩이 지지 않게 */
      if (delta < 0.15) continue;
      const p = i * 4;
      d[p] += delta; d[p + 1] += delta; d[p + 2] += delta;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function buildAfterCanvas() {
  const t0 = performance.now();
  const src = S.src, lm = S.lm;
  if (!src) return null;
  const A = strengthMap(S.toggles);
  if (!A.any) return src;

  const W = src.width, H = src.height, N = W * H;
  const face = S.face, rois = S.rois, fw = face.w, fh = face.h;
  const mk = S.masks;
  const out = mkCanvas(W, H, true);
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0);

  const maskA = mk.data;
  const protect = mk.protect || new Float32Array(N);
  const GD = buildGuards(W, H, face, rois);
  const guards = GD.g;
  const beard = GD.beard;          /* v31 수염 밴드 (0..1) */

  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const Y = new Float32Array(N), CR = new Float32Array(N), CB = new Float32Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    const y = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    Y[i] = y; CR[i] = d[p] - y; CB[i] = d[p + 2] - y;
  }

  /* ── 시술 조합 → 작업 강도 (v31: 시술군끼리 섞이지 않게 분리) ──
     v30은 sEye에 lift가, sLift에 피부 시술이, sSkin에 필러 볼륨이 섞여서
     '고르지 않은 부위까지' 변했다. 이제 각 강도는 자기 시술군에서만 나온다. */
  const sSkin = clamp(A.skinTx + 0.30 * A.tex + 0.25 * A.red, 0, 1);   /* 피부 시술군만 */
  const sEye  = clamp(A.eye, 0, 1);                                     /* 눈밑 시술만 */
  const sLift = clamp(A.lift, 0, 1);                                    /* 리프팅만 */
  const sTone = clamp(A.tone + 0.30 * A.skinTx, 0, 1);
  const sPore = clamp(A.pore + 0.25 * A.tex, 0, 1);
  const sFold = clamp(A.fold, 0, 1);

  /* 시술군별 담당 구역 — 모든 보정은 이 마스크 안에서만 */
  const ZONE = buildZones(W, H, face, rois, A, maskA);
  const zAll = ZONE.all;          /* 지금 고른 시술들이 담당하는 구역 전체 */
  const zSkin = ZONE.skin;        /* 피부 시술군 = 얼굴 전체 (없으면 null) */
  const zLift = ZONE.lift;        /* 리프팅 = 하관·턱선·이중턱 (없으면 null) */

  /* 다중 스케일 — 결 / 잡티 / 그늘 */
  const rs = (k) => Math.max(2, Math.round(fw * k));
  const Ym = boxBlurF(Y, W, H, rs(0.012));
  const Y2 = boxBlurF(Y, W, H, rs(0.028));
  const Yn = boxBlurF(Y, W, H, rs(0.045));
  const Yg = boxBlurF(Y, W, H, rs(0.240));
  const CRn = boxBlurF(CR, W, H, rs(0.035));
  const CBn = boxBlurF(CB, W, H, rs(0.035));

  const skinSoft = skinSoftness(W, H, d);
  const under = buildUnderMask(W, H, face, rois);

  /* 얼굴 피부의 '맑은 톤' 기준 — 붉은기가 가장 적은 쪽 */
  const boxMean = (arr, cx0, cy0, w0, h0) => {
    const x0 = clamp(Math.round(cx0 - w0 / 2), 0, W - 1), x1 = clamp(Math.round(cx0 + w0 / 2), 1, W);
    const y0 = clamp(Math.round(cy0 - h0 / 2), 0, H - 1), y1 = clamp(Math.round(cy0 + h0 / 2), 1, H);
    let s = 0, n = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { s += arr[y * W + x]; n++; }
    return n ? s / n : 0;
  };
  const crHist = new Uint32Array(512);
  let nFace = 0;
  for (let i = 0; i < N; i++) {
    if (maskA[i] > 180 && Y[i] > 70) {
      crHist[clamp((CR[i] + 128) | 0, 0, 511)]++;
      nFace++;
    }
  }
  let acc = 0, crClean = 30;
  for (let v = 0; v < 512; v++) { acc += crHist[v]; if (acc >= nFace * 0.35) { crClean = v - 128; break; } }
  crClean = clamp(crClean, 8, 60);

  /* 좌우 볼 기준 (조명이 달라 한쪽으로 몰아 밝히지 않는다) */
  const a0 = rois.anchor || {};
  const cL = {
    y: boxMean(Yn, rois.cheekL ? (rois.cheekL.x0 + rois.cheekL.x1) / 2 : face.cx - fw * 0.2,
      rois.cheekL ? (rois.cheekL.y0 + rois.cheekL.y1) / 2 : face.cy + fh * 0.12, fw * 0.16, fh * 0.10),
    cr: boxMean(CR, rois.cheekL ? (rois.cheekL.x0 + rois.cheekL.x1) / 2 : face.cx - fw * 0.2,
      rois.cheekL ? (rois.cheekL.y0 + rois.cheekL.y1) / 2 : face.cy + fh * 0.12, fw * 0.16, fh * 0.10)
  };
  const cR = {
    y: boxMean(Yn, rois.cheekR ? (rois.cheekR.x0 + rois.cheekR.x1) / 2 : face.cx + fw * 0.2,
      rois.cheekR ? (rois.cheekR.y0 + rois.cheekR.y1) / 2 : face.cy + fh * 0.12, fw * 0.16, fh * 0.10),
    cr: boxMean(CR, rois.cheekR ? (rois.cheekR.x0 + rois.cheekR.x1) / 2 : face.cx + fw * 0.2,
      rois.cheekR ? (rois.cheekR.y0 + rois.cheekR.y1) / 2 : face.cy + fh * 0.12, fw * 0.16, fh * 0.10)
  };

  /* 감마 밝기 LUT — 픽셀마다 pow()를 부르면 느리다 */
  const GAMMA = 1 / 1.11;
  const GLUT = new Float32Array(256);
  for (let v = 0; v < 256; v++) GLUT[v] = 255 * Math.pow(Math.max(4, v) / 255, GAMMA);
  const kBright = clamp((0.05 + 0.95 * Math.max(sSkin, sTone * 0.9)) * 1.18, 0, 0.98); /* 밝기 — 피부 시술만 (v36: 1.15→1.18) */
  const kTex  = clamp((0.08 + 0.92 * Math.max(sSkin, A.tex, sPore)) * 1.12, 0, 0.99);     /* 결·모공 */
  const kSpot = clamp(0.14 + 0.92 * Math.max(sSkin, sTone), 0, 0.95);                     /* 잡티 */
  const kRedB = clamp((0.35 + 0.55 * A.red) * 1.12, 0, 1);                                 /* 국소 붉은 얼룩 */
  const kRedT = clamp((0.10 + 0.85 * Math.max(sSkin, sTone)) * 1.18, 0, 1);                /* 전체 붉은기 (v36: 1.12→1.18) */

  /* (1) 피부 본처리 — 밝기·결·색.
     v31: 피부 시술군(피코·스킨보톡스·리쥬란·쥬베룩·포텐자)이 없으면 아예 돌지 않는다.
     눈밑·보톡스·리프팅만 골랐을 때 볼·이마·턱의 본래 톤·결을 그대로 두기 위해서다. */
  if (sSkin > 0.01 && !EXP.includes('nostep1')) for (let i = 0, p = 0; i < N; i++, p += 4) {
    const m0 = maskA[i] / 255;
    if (m0 < 0.02) continue;
    const pv = protect[i];
    if (pv > 0.985) continue;
    const zw = zSkin ? zSkin[i] : zAll[i];       /* 피부 시술 구역 밖은 안 건드린다 */
    if (zw < 0.02) continue;
    const g = guards[i];
    const y = Y[i], x0 = i % W, y0 = (i / W) | 0;
    const ratio = Yg[i] > 8 ? y / Yg[i] : 1;
    const hw = smooth(0.56, 0.86, ratio);          /* 머리·눈썹·수염 덩어리 보호 */
    const sk = 0.32 + 0.68 * skinSoft[i];
    /* 이목구비는 이미지 자체로도 보호 — 간이 모드에서 위치가 틀려도 안전 */
    const featK = smooth(0.58, 0.80, y / Math.max(8, Yn[i]));
    const redLip = CR[i] - CRn[i];
    const lipK = (redLip > 8 && y < Yn[i] * 1.02) ? smooth(8, 16, redLip) : 0;
    const keepOut = (0.08 + 0.92 * featK) * (1 - 0.85 * lipK);
    const bd = beard[i];                            /* 수염 밴드 가중 (0..1) */
    const w = m0 * (1 - pv * 0.96) * (0.35 + 0.65 * g) * sk * (0.10 + 0.90 * hw) * keepOut *
      Math.min(1, zw * 1.6);
    if (w < 0.02) continue;
    const hw2 = 0.25 + 0.75 * hw;
    /* 수염이 있는 자리에서는 '결 블러'를 멈춘다 — 보톡스·피코를 같이 골라도
       콧수염·턱수염이 회색으로 번지지 않게. 밝기만 살짝 올리고 대비는 보존. */
    const texBeard = 1 - 0.92 * bd;

    let ny = y;
    /* (a) 밝기 — 감마로 들고, 밝은 하이라이트는 건드리지 않는다 */
    const br = GLUT[y < 4 ? 4 : (y > 255 ? 255 : y | 0)];
    if (br > y) ny += Math.min(br - y, 30) * kBright * (1 - smooth(160, 215, y)) * (1 - 0.85 * bd);
    /* (b) 결 — 모공·잔주름만 눌러 고르게. 수염·모공 덩어리·진한 점은 그대로 둔다 */
    const dev = y - Ym[i];
    const dev2 = y - Y2[i];
    const edgeK = smooth(9, 26, Math.max(Math.abs(dev), Math.abs(dev2) * 0.8));
    const dotK = dev < -7 ? clamp(1 - (-dev - 7) / 13, 0, 1) : 1;   /* 수염·진한 잡티는 올리지 않는다 */
    ny -= dev * kTex * hw2 * (1 - edgeK) * dotK * texBeard;
    ny -= dev2 * 0.34 * hw2 * (1 - edgeK) * Math.max(sSkin, sPore) * dotK * texBeard;
    /* (c) 작은 그늘은 살짝만 채워 얼굴이 평평해지지 않게 */
    const dip = Yn[i] - y;
    if (dip > 1.5 && dip < 12 && y < 204) ny += (dip - 1.5) * 0.34 * hw2 * (1 - smooth(186, 204, y)) * texBeard;

    if (ny > 252) ny = 252; else if (ny < 3) ny = 3;
    Y[i] = y + (ny - y) * w;

    /* (d) 색 — 붉은 얼룩·전체 붉은기를 맑은 톤 쪽으로 (좌우 기준은 부드럽게 섞는다) */
    const bx = clamp((x0 - (face.cx - fw * 0.30)) / (fw * 0.60), 0, 1);
    const bxs = bx * bx * (3 - 2 * bx);
    const refCr = cL.cr + (cR.cr - cL.cr) * bxs;
    let ncr = CR[i], ncb = CB[i];
    const rx = ncr - CRn[i];
    if (rx > 0) ncr -= rx * kRedB;
    const clean = clamp(Math.min(crClean, refCr) - 2, 16, 60);
    if (ncr > clean) ncr -= (ncr - clean) * kRedT;
    ncb *= 1 - 0.03 * sSkin;
    const cw = w * (0.50 + 0.50 * hw) * dotK * (1 - 0.68 * bd);   /* 수염 자리 색보정은 줄인다 */
    CR[i] += (ncr - CR[i]) * cw;
    CB[i] += (ncb - CB[i]) * cw;

    /* (e) 잡티·톤 — 색 얼룩의 편차를 줄인다(톤·결 시술의 핵심 변화). 경계는 dotK·keepOut이 지킨다 */
    if (sTone > 0.04) {
      const dcr = CR[i] - CRn[i], dcb = CB[i] - CBn[i];
      const kk = w * (0.30 + 0.55 * sTone) * dotK * (1 - 0.62 * bd);
      CR[i] -= dcr * kk * 0.95;
      CB[i] -= dcb * kk * 0.80;
    }
  }

  /* (2) 주름·미간·눈가·팔자 — 어두운 선만 올려 펴기 (간이 모드도 동일) */
  const kL = clamp(1.00 + 0.38 * Math.max(A.wrinkle, A.tex, A.tone, A.fold, A.pore), 0, 1.45);
  /* 이마는 랜드마크 10번이 머리카락까지 잡혀 ROI가 위로 뜰 수 있다 → 눈썹 기준으로 다시 잡는다 */
  const browY = (rois.anchor && rois.anchor.browY) || (face.cy - fh * 0.15);
  const foreBand = {
    x0: face.cx - fw * 0.30, x1: face.cx + fw * 0.30,
    y0: browY - fh * 0.21, y1: browY - fh * 0.015
  };
  const lineItems = [];
  /* v31 — 고른 시술이 담당하는 선만 편다.
     v30은 피부 시술 하나만 골라도 눈가·팔자·입가까지 같이 펴서
     '고른 적 없는 부위'가 변했다. */
  if (A.wrinkle > 0) {                                  /* 보톡스: 이마·미간·눈가 */
    lineItems.push({ r: foreBand, axis: 'v', kx: 1.10, ky: 1.10, k: 1.36 * kL });
    lineItems.push({ r: rois.glabella, axis: 'h', kx: 1.60, ky: 1.55, k: 1.38 * kL });
    lineItems.push({ r: rois.crowL, axis: 'b', kx: 1.60, ky: 1.60, k: 1.15 * kL });
    lineItems.push({ r: rois.crowR, axis: 'b', kx: 1.60, ky: 1.60, k: 1.15 * kL });
  }
  if (sSkin > 0.30) {                                   /* 피부 시술: 얼굴 전체 잔주름 */
    lineItems.push({ r: foreBand, axis: 'v', kx: 1.05, ky: 1.05, k: 0.95 * kL });
    lineItems.push({ r: rois.glabella, axis: 'h', kx: 1.55, ky: 1.50, k: 0.95 * kL });
    lineItems.push({ r: rois.crowL, axis: 'b', kx: 1.60, ky: 1.60, k: 0.95 * kL });
    lineItems.push({ r: rois.crowR, axis: 'b', kx: 1.60, ky: 1.60, k: 0.95 * kL });
    lineItems.push({ r: rois.nasoL, axis: 'b', kx: 1.16, ky: 1.28, k: 0.85 * kL });
    lineItems.push({ r: rois.nasoR, axis: 'b', kx: 1.16, ky: 1.28, k: 0.85 * kL });
  }
  /* 팔자 깊은 골 — 필러·쥬베룩이 고르면 한 번 더 강하게 편다 */
  if (sFold > 0.05) {
    lineItems.push({ r: rois.nasoL, axis: 'b', kx: 1.30, ky: 1.38, k: 1.30 * sFold });
    lineItems.push({ r: rois.nasoR, axis: 'b', kx: 1.30, ky: 1.38, k: 1.30 * sFold });
  }
  if (!EXP.includes('nostep2')) softenLines(Y, W, H, lineItems, maskA, protect, fw, Yg);

  /* (2b) 보톡스 — 이마·미간·눈가가 '매끈해졌다'가 보이도록 영역 평탄화 */
  if (A.wrinkle > 0 && !EXP.includes('nostep2b')) {
    smoothPatch(Y, W, H, [
      { r: foreBand, kx: 1.20, ky: 1.26, k: 1.0, lift: 4 },
      { r: rois.glabella, kx: 1.65, ky: 1.70, k: 1.12, lift: 0 },
      { r: rois.crowL, kx: 1.65, ky: 1.65, k: 1.0, lift: 5 },
      { r: rois.crowR, kx: 1.65, ky: 1.65, k: 1.0, lift: 5 }
    ], maskA, protect, fw, Yg, 0.055);
  }

  /* (2c) 팔자·볼 — 필러·쥬베룩·인모드. 골을 '채운' 느낌: 국소를 밝게 + 평탄하게 */
  if (sFold > 0.05 && !EXP.includes('nostep2c')) {
    smoothPatch(Y, W, H, [
      { r: rois.nasoL, kx: 1.35, ky: 1.45, k: 1.0 * sFold, lift: 10 * sFold },
      { r: rois.nasoR, kx: 1.35, ky: 1.45, k: 1.0 * sFold, lift: 10 * sFold }
    ], maskA, protect, fw, Yg);
  }

  /* (2d) 모공·결 — 포텐자·스킨보톡스. 얼굴 전체가 아니라 코·볼 안쪽을 평탄화 */
  if (sPore > 0.05 && !EXP.includes('nostep2d')) {
    const cL2 = rois.cheekL, cR2 = rois.cheekR;
    const items = [];
    if (cL2) items.push({ r: cL2, kx: 1.2, ky: 1.2, k: 0.85 * sPore, lift: 2 * sPore });
    if (cR2) items.push({ r: cR2, kx: 1.2, ky: 1.2, k: 0.85 * sPore, lift: 2 * sPore });
    if (rois.nose) items.push({ r: rois.nose, kx: 1.3, ky: 1.3, k: 0.8 * sPore });
    smoothPatch(Y, W, H, items, maskA, protect, fw, Yg);
  }

  /* (3) 눈밑 — 다크서클·지방 그늘·눈물고랑을 '저주파만' 올려 편다 (v37)
     v36 결함 (정현님 지적 2026-12-10 15:37): 눈밑이 뿌옇게 뭉개지고 경계 보이는 원판이 남았다.
       원인 — (a) 목표 톤을 '눈 아래 볼 ×1.30+14'로 잡아 눈밑 밴드를 통째로 밝게 덮었고,
              (b) Ym(σ0.012fw)·Y2(σ0.028fw)로 갈아끼워 피부결을 지웠으며,
              (c) 밴드가 타원이라 밝기 차이가 타원 경계에서 끊겼다.
     v37 — 텍스처는 한 픽셀도 바꾸지 않고, '완만한 그늘'만 걷어낸다:
       기준 톤은 같은 쪽 광대의 아주 완만한 밝기(Yg, σ0.24fh) → 좌우 어디서나 자연스러운 볼 톤.
       보정량은 Yn(σ0.045fw)과 기준의 차이(저주파)뿐이라 모든 픽셀에 같은 값이 더해진다.
       그늘이 옅어지는 곳에서 보정량도 함께 0이 되므로 원판 경계가 생길 수 없다. */
  if (under && sEye > 0.03 && !EXP.includes('nostep3')) {
    const lids = [];
    if (a0.lidL && a0.lidR) lids.push([a0.lidL, -1], [a0.lidR, 1]);
    else if (rois.eyeL && rois.eyeR) {
      lids.push([{ x: (rois.eyeL.x0 + rois.eyeL.x1) / 2, y: rois.eyeL.y0 }, -1]);
      lids.push([{ x: (rois.eyeR.x0 + rois.eyeR.x1) / 2, y: rois.eyeR.y0 }, 1]);
    }
    const fbTone = (cL.y + cR.y) / 2 || 160;
    const cheekAt = (arr, p) => {
      const px = Math.max(0, Math.min(W - 1, p.x)), py = Math.max(0, Math.min(H - 1, p.y + fh * 0.20));
      return boxMean(arr, px, py, fw * 0.30, fh * 0.10);
    };
    const tgt = lids.map(([p]) => clamp(cheekAt(Yg, p) || fbTone, 50, 246));
    const tgtCr = lids.map(([p]) => cheekAt(CRn, p));
    const tgtCb = lids.map(([p]) => cheekAt(CBn, p));
    for (let i = 0; i < N; i++) {
      const w0 = under[i];
      if (w0 < 0.02) continue;
      const m0 = maskA[i] / 255;
      if (m0 < 0.05) continue;
      const left = (i % W) < face.cx;
      const ref = left ? tgt[0] : (tgt[1] || tgt[0]);
      const refCr = left ? tgtCr[0] : (tgtCr[1] || tgtCr[0]);
      const refCb = left ? tgtCb[0] : (tgtCb[1] || tgtCb[0]);
      const lowDark = ref - Yn[i];              /* 완만한 그늘 */
      const lowHi = Yn[i] - ref;                /* 완만한 하이라이트(지방 주머니) */
      if (lowDark < 1.0 && lowHi < 1.0) continue;
      const skinOk = 0.10 + 0.90 * skinSoft[i];                 /* 콧구멍·눈동자처럼 피부가 아닌 곳 제외 */
      const featOk = smooth(0.52, 0.76, Y[i] / Math.max(8, Yn[i])); /* 눈·눈썹처럼 확 어두운 곳 제외 */
      const w = w0 * m0 * (1 - protect[i] * 0.86) * (0.45 + 0.55 * guards[i]) * sEye * skinOk * featOk;
      if (w < 0.02) continue;
      const k = Math.min(1, w * 1.8);
      if (lowDark > 0) Y[i] += Math.min(lowDark * 0.85, 30) * k;   /* 그늘만 균일하게 걷어낸다 */
      else Y[i] -= Math.min(lowHi * 0.55, 18) * k;                 /* 불룩함은 저주파로만 평탄화 */
      CR[i] += (refCr - CRn[i]) * 0.30 * k;
      CB[i] += (refCb - CBn[i]) * 0.12 * k;
    }
  }

  /* (3b) 이중턱 그늘 리프팅 (v31)
     리프팅 시술에서 "턱선이 갸름해졌다"가 폰 화면에서도 보이려면 윤곽(가로)만으로는 부족하다.
     턱끝 아래·턱선 안쪽의 '그늘'을 국소적으로 밝혀 접힌 이중턱을 편다.
     세로로 당기지 않으므로(픽셀 이동 없음) 목 주름이 새로 생기지 않는다. */
  if (sLift > 0.02 && !EXP.includes('nostep3b')) {
    const chinLine = (a0 && a0.chinY) || face.bottom;
    const bands = [
      buildSubmentalMask(W, H, face, rois, 0.055, 0.085),   /* 턱끝 바로 아래 */
      buildSubmentalMask(W, H, face, rois, -0.030, 0.070)   /* 턱선 안쪽·하관 */
    ].filter(Boolean);
    /* 기준 톤 — 턱 앞면(얼굴 안)의 맑은 톤. 목·그늘이 이 선을 넘지 않는다 */
    const refTone = boxMean(Yn, face.cx, chinLine - fh * 0.055, fw * 0.26, fh * 0.045) || (cL.y + cR.y) / 2;
    const tgtTone = clamp(refTone * 0.995, 55, 232);
    for (let i = 0; i < N; i++) {
      const w0 = Math.max(bands[0] ? bands[0][i] : 0, bands[1] ? bands[1][i] : 0);
      if (w0 < 0.03) continue;
      const p = i * 4;
      /* 피부가 아닌 곳(옷깃·머리)은 건드리지 않는다 */
      if (maskA[i] < 24 && !isSkin(d[p], d[p + 1], d[p + 2])) continue;
      const skinOk = 0.15 + 0.85 * skinSoft[i];
      const y = Y[i];
      let ny = y;
      const dark = tgtTone - Yn[i];
      if (dark > 1.2) ny += Math.min(dark, 30) * 0.72 * sLift;   /* 그늘만 올린다 */
      /* 접힌 선·들뜬 결은 국소 톤으로 평탄화 */
      ny += (Y2[i] - ny) * 0.42 * sLift;
      ny += (Yn[i] - ny) * 0.22 * sLift;
      const w = w0 * skinOk * (0.45 + 0.55 * guards[i]);
      if (w < 0.02) continue;
      Y[i] = y + (ny - y) * Math.min(1, w);
    }
  }

  for (let i = 0, p = 0; i < N; i++, p += 4) {
    const y = Y[i], r = y + CR[i], b = y + CB[i];
    const g = (y - 0.299 * r - 0.114 * b) / 0.587;
    /* 안 바뀐 픽셀은 원본 바이트를 그대로 둔다(반올림 오차로도 번지지 않게) */
    if (Math.abs(r - d[p]) < 0.5 && Math.abs(g - d[p + 1]) < 0.5 && Math.abs(b - d[p + 2]) < 0.5) continue;
    d[p] = r < 0 ? 0 : r > 255 ? 255 : r;
    d[p + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
    d[p + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
  }
  ctx.putImageData(img, 0, 0);

  const maskSoftC = blurCopy(mk.canvas, Math.max(4, fw * 0.024));
  const scratch = mkCanvas(W, H, true);

  /* (4) 윤곽 — 볼 하이라이트와 '턱밑 그늘 채우기'만. 어두운 선을 덧칠하지 않는다 (v30)
     v29까지는 랜드마크 턱선·옆볼에 검은 스트로크를 multiply로 그려 넣어, 볼·광대 바깥과 턱에
     시커먼 자국이 남았다(정현님 지적). 이제 음영은 '더하기'만 한다 — 조명을 올려 그늘을 옅게.
     v31: 리프팅 구역(zLift) 밖으로 새지 않게 마음을 두 번 한다. */
  if (sLift > 0.05 && !EXP.includes('nostep4')) {
    const liftMaskC = ZONE.liftCanvas ? maskCompose(ZONE.liftCanvas, maskSoftC) : maskSoftC;
    const paint = (cx, cy, rx, ry, stops, comp, alpha) => {
      const layer = radialLayer(scratch, cx, cy, rx, ry, stops);
      const s = layer.getContext('2d');
      s.globalCompositeOperation = 'destination-in';
      s.drawImage(liftMaskC, 0, 0);
      s.globalCompositeOperation = 'source-over';
      ctx.save();
      ctx.globalCompositeOperation = comp;
      ctx.globalAlpha = alpha;
      ctx.drawImage(layer, 0, 0);
      ctx.restore();
    };
    const lightAmt = 0.12 + 0.16 * sLift;
    [rois.cheekL, rois.cheekR].forEach(r => {
      if (!r) return;
      const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2 + fh * 0.010;
      paint(cx, cy, (r.x1 - r.x0) * 1.50, (r.y1 - r.y0) * 1.55, [
        [0, 'rgba(255,251,246,.85)'],
        [0.55, 'rgba(255,249,242,.36)'],
        [1, 'rgba(255,247,240,0)']
      ], 'soft-light', lightAmt);
    });
  }

  /* (5) 광채 — 피부 시술군에서만 (눈밑·리프팅만 골랐을 때 얼굴 전체가 빛나지 않게) */
  if (sSkin > 0.02 && zSkin && !EXP.includes('nostep5')) {
    const bloom = blurCopy(out, Math.max(4, fw * 0.040));
    const bctx = bloom.getContext('2d');
    const bImg = bctx.getImageData(0, 0, W, H);
    const bd = bImg.data;
    for (let i = 0, p = 0; i < N; i++, p += 4) {
      const y = 0.299 * bd[p] + 0.587 * bd[p + 1] + 0.114 * bd[p + 2];
      const k = clamp((y - 158) / 100, 0, 1) * 0.9;
      bd[p] *= k; bd[p + 1] *= k; bd[p + 2] *= k;
      bd[p + 3] = clamp(y - 150, 0, 105) * 1.9 * (0.3 + 0.7 * guards[i]) * zSkin[i];
    }
    bctx.putImageData(bImg, 0, 0);
    const soft = maskCompose(bloom, maskSoftC);
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = 0.05 + 0.065 * A.skinTx;
    ctx.drawImage(soft, 0, 0);
    ctx.restore();
  }

  /* (6) 마무리 — 이목구비는 원본 그대로 되살린다.
     v31: 피부 시술군이 없으면 톤·채도 단계를 건너뛰고, 바뀐 구역만 원본 위에 얹는다. */
  const fid = mkCanvas(W, H, true);
  const fctx = fid.getContext('2d');
  fctx.drawImage(src, 0, 0);
  if (zSkin && ZONE.skinCanvas) {
    const satC = mkCanvas(W, H, true);
    const sctx = satC.getContext('2d');
    sctx.filter = 'saturate(1.03)';
    sctx.drawImage(out, 0, 0);
    sctx.filter = 'none';
    const satMask = maskCompose(blurCopy(mk.canvas, Math.max(2, fw * 0.012)), ZONE.skinCanvas);
    fctx.drawImage(maskCompose(satC, satMask), 0, 0);
    /* 얼굴 마스크 밖(턱밑 목)의 이중턱 리프팅도 살린다 — 피부 시술과 같이 골랐을 때 */
    if (zLift) fctx.drawImage(maskCompose(out, ZONE.liftCanvas), 0, 0);
  } else {
    /* 피부 시술은 없고 다른 군만 골랐다 — 3b에서 고친 턱밑(얼굴 밖)도 살려야 하므로
       바뀐 레이어를 구역 마스크로 얹는다 */
    const zc = ZONE.canvas || null;
    fctx.drawImage(zc ? maskCompose(out, zc) : out, 0, 0);
    /* 3b는 얼굴 마스크 밖(턱밑 목)까지 간다 — 그 밴드만 따로 */
    if (zLift) fctx.drawImage(maskCompose(out, ZONE.liftCanvas), 0, 0);
  }
  if (mk.feat && !EXP.includes('nostep6')) fctx.drawImage(maskCompose(src, mk.feat), 0, 0);

  /* (7) 하관 워프 — 리프팅 시술이면 턱선이 실제로 좁아진다 (v31: 최대 15.5%) */
  let fin = fid;
  if (sLift > 0.02 && !EXP.includes('nostep7')) {
    fin = taperLowerFace(fid, face, rois, clamp(sLift, 0, 1), maskA, lm);
  }

  /* (8) 미간 11자 세로주름 — 복원 뒤 마지막에 한 번 더 (v30) */
  if ((A.wrinkle > 0 || sSkin > 0.25) && !EXP.includes('nostep8')) {
    fin = flattenGlabella(fin, face, rois, clamp(0.55 + 0.40 * A.wrinkle, 0, 0.95), mk.feat);
  }

  if (DEBUG) {
    window.__faDebug = window.__faDebug || {};
    window.__faDebug.strength = A;
    window.__faDebug.masks = { simple: !!mk.simple };
    window.__faDebug.lm = lm;   /* 검증용 — 턱선 보정 입력 랜드마크 */
    window.__faDebug.after = {
      crClean, cL, cR, kBright: +kBright.toFixed(2), kTex: +kTex.toFixed(2), kRedT: +kRedT.toFixed(2)
    };
    window.__faAfter = fin; window.__faSrc = src; window.__faMasks = mk; window.__faRois = rois;
    window.__faStage = { buildMs: Math.round(performance.now() - t0), sSkin, sEye, sLift };
  }
  return fin;
}

function afterCanvas() {
  const key = TREATMENTS.map(t => t.key + (S.toggles[t.key] ? 1 : 0)).join('') + '|' + (S.masks ? 'm' : 'x');
  if (S.afterCache && S.afterKey === key) return S.afterCache;
  const t0 = performance.now();
  S.afterKey = key;
  S.afterCache = buildAfterCanvas();
  if (DEBUG) {
    window.__faDebug = window.__faDebug || {};
    window.__faDebug.buildMs = Math.round(performance.now() - t0);
    /* 점검용 — 파라미터 바꿔 다시 그리기 */
    window.__faRebuild = () => { S.afterCache = null; S.afterKey = ''; return afterCanvas(); };
  }
  return S.afterCache;
}

/* ── 7. 미리보기 ── */
function faceCrop(srcCanvas, face, aspect) {
  const W = srcCanvas.width, H = srcCanvas.height;
  let ch = face.h * 1.42;
  let cw = ch * aspect;
  if (cw < face.w * 1.34) { cw = face.w * 1.34; ch = cw / aspect; }
  if (cw > W * 0.99) { cw = W * 0.99; ch = cw / aspect; }
  if (ch > H * 0.99) { ch = H * 0.99; cw = ch * aspect; }
  const sx = clamp(face.cx - cw / 2, 0, Math.max(0, W - cw));
  const sy = clamp(face.cy + face.h * 0.04 - ch / 2, 0, Math.max(0, H - ch));
  return { sx, sy, sw: cw, sh: ch };
}

function drawPreview() {
  if (!S.src) return;
  const frame = els.compareFrame;
  const rectF = frame.getBoundingClientRect();
  const cssW = Math.max(240, rectF.width || 360);
  const aspect = cssW / Math.max(1, rectF.height || cssW * (5 / 4));
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const cw = Math.round(cssW * dpr);
  const chh = Math.round(cw / aspect);
  const crop = faceCrop(S.src, S.face, aspect);

  [els.cvBefore, els.cvAfter].forEach(cv => {
    if (cv.width !== cw || cv.height !== chh) { cv.width = cw; cv.height = chh; }
  });
  const bctx = els.cvBefore.getContext('2d');
  bctx.imageSmoothingQuality = 'high';
  bctx.clearRect(0, 0, cw, chh);
  bctx.drawImage(S.src, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, cw, chh);

  const actx = els.cvAfter.getContext('2d');
  actx.imageSmoothingQuality = 'high';
  actx.clearRect(0, 0, cw, chh);
  actx.drawImage(afterCanvas(), crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, cw, chh);

  applyClip();
  drawZooms();
  if (DEBUG) { window.__faSrc = S.src; window.__faAfter = afterCanvas(); window.__faRois = S.rois; }
}

function zoomBox(key) {
  const f = S.face, r = S.rois;
  if (key === 'eye') {
    const a = r.eyeL, b = r.eyeR;
    const x0 = Math.min(a.x0, b.x0) - f.w * 0.06, x1 = Math.max(a.x1, b.x1) + f.w * 0.06;
    const y0 = a.y0 - f.h * 0.075, y1 = a.y1 + f.h * 0.075;
    return { x0, x1, y0, y1 };
  }
  if (key === 'fore') {
    return {
      x0: r.forehead.x0 - f.w * 0.04, x1: r.forehead.x1 + f.w * 0.04,
      y0: r.forehead.y0 - f.h * 0.08, y1: r.glabella.y1 + f.h * 0.03
    };
  }
  return {
    x0: r.nasoL.x0 - f.w * 0.10, x1: r.jawR.x1 + f.w * 0.03,
    y0: r.nasoL.y0 - f.h * 0.02, y1: r.anchor.chinY + f.h * 0.06
  };
}

function drawZooms() {
  if (!S.src) return;
  const after = afterCanvas();
  const boxes = { eye: zoomBox('eye'), fore: zoomBox('fore'), jaw: zoomBox('jaw') };
  const cwW = 400, cwH = 285;
  ['eye', 'fore', 'jaw'].forEach(k => {
    const cv = els['zz_' + k];
    if (!cv) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = cwW * 2, ch = cwH;
    if (cv.width !== Math.round(cw * dpr) || cv.height !== Math.round(ch * dpr)) {
      cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr);
    }
    const x = cv.getContext('2d');
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, cw, ch);
    const b = boxes[k];
    let bw = b.x1 - b.x0, bh = b.y1 - b.y0;
    const targetAspect = cwW / cwH;
    if (bw / bh < targetAspect) { const nw = bh * targetAspect; b.x0 -= (nw - bw) / 2; bw = nw; }
    else { const nh = bw / targetAspect; b.y0 -= (nh - bh) / 2; bh = nh; }
    const sx = clamp(b.x0, 0, S.src.width - bw), sy = clamp(b.y0, 0, S.src.height - bh);
    x.imageSmoothingQuality = 'high';
    x.drawImage(S.src, sx, sy, bw, bh, 0, 0, cwW, cwH);
    x.drawImage(after, sx, sy, bw, bh, cwW, 0, cwW, cwH);
    x.fillStyle = 'rgba(24,20,22,.55)';
    x.fillRect(cwW - 1.5, 0, 3, cwH);
  });
}

function applyClip() {
  const v = S.clip;
  els.cvAfter.style.clipPath = `inset(0 0 0 ${100 - v}%)`;
  els.compareHandle.style.left = v + '%';
  els.compareHandle.style.opacity = (v > 2 && v < 98) ? 1 : 0;
  els.tagLeft.style.opacity = v < 45 ? 1 : 0.3;
  els.tagRight.style.opacity = v > 55 ? 1 : 0.3;
  els.compareRange.value = String(Math.round(v));
  const n = TREATMENTS.filter(t => S.toggles[t.key]).length;
  if (els.compareEmpty) els.compareEmpty.hidden = !(S.src && n === 0);
  if (els.zoomEmpty) els.zoomEmpty.hidden = !(S.src && n === 0);
  els.viewChip.textContent = v >= 98
    ? (n ? '시술 후 (시뮬레이션) · 탭하면 원본' : '원본 사진 · 시술 미선택')
    : v <= 2 ? '원본 사진 · 탭하면 시술 후' : '비포 · 애프터';
  els.viewChip.classList.add('show');
}

/* v33 — AI 시뮬레이션이 '화면에 보이는 것과 같은 얼굴 크롭'을 원본 해상도에서
   다시 잘라 보낼 수 있게 노출한다(2D 파이프라인은 그대로). */
window.FACE_QUOTE_HIRES = () => {
  if (!S.src || !S.face) return null;
  const r = els.compareFrame.getBoundingClientRect();
  const aspect = r.width && r.height ? r.width / r.height : 4 / 5;
  return { src: S.src, crop: faceCrop(S.src, S.face, aspect) };
};
function animateClip(to) {
  const from = S.clip;
  if (Math.abs(to - from) < 1) { applyClip(); return; }
  const t0 = performance.now(), dur = 320;
  const step = (now) => {
    const t = clamp((now - t0) / dur, 0, 1);
    const e = t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    S.clip = lerp(from, to, e);
    applyClip();
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ── 8. 항목 해설 텍스트 ── */
const GRADE = (s) => s >= 88 ? ['A+', '양호'] : s >= 78 ? ['A', '양호'] : s >= 68 ? ['B+', '경도'] : s >= 58 ? ['B', '경도'] : s >= 46 ? ['C+', '중등도'] : s >= 34 ? ['C', '중등도'] : ['D', '뚜렷'];

const AREA_TEXT = {
  eye: {
    lead: '눈밑은 그늘의 원인을 먼저 갈라야 답이 나옵니다. 색소·혈관·구조(꺼짐) 중 무엇인지에 따라 시술이 완전히 달라집니다.',
    g: [
      [80, '눈밑 그늘이 거의 없고 눈물고랑도 얕습니다. 여기는 시술보다 자외선 차단과 수면이 남는 장사입니다.'],
      [64, '아랫눈꺼풀 아래로 옅은 그늘이 앉았습니다. 색소형이면 토닝, 꺼짐이면 볼륨, 지방 돌출이면 재배치 — 상담에서 눈밑 피부를 옆으로 당겨보는 검사부터 하세요.'],
      [48, '눈물고랑을 따라 그늘이 길게 내려옵니다. 이 모양은 토닝으로 잘 안 바뀌고, 꺼진 자리를 받쳐야 합니다(필러·재배치). 리쥬란은 “결”만 좋아지고 꺼짐은 남습니다.'],
      [0, '눈밑 그늘이 짙게 앉아 피곤해 보이는 상태입니다. 불룩함(지방)이 원인이면 재배치, 꺼짐이면 필러·볼륨, 색소·혈관이면 토닝·결 — 원인을 갈라야 같은 돈으로 결과가 남습니다.']
    ],
    sub: (m, s) => [
      { label: '다크서클', state: m.darkDepth > 0.18 ? '뚜렷' : m.darkDepth > 0.11 ? '있음' : '옅음', note: '눈밑 가장 어두운 띠 / 볼 밝기' },
      { label: '눈밑 불룩(지방)', state: m.bag > 12 ? '뚜렷' : m.bag > 8 ? '약간' : '적음', note: '눈밑 경계의 밝기 낙차' },
      { label: '눈물고랑 꺼짐', state: m.trough > 0.12 ? '깊음' : m.trough > 0.06 ? '있음' : '얕음', note: '고랑 밝기 저하' }
    ]
  },
  wrinkle: {
    lead: '표정 주름은 근육이 만드는 것과 피부가 접히는 것이 섞여 있습니다. 근육성은 보톡스, 피부 접힘은 레티노이드·레이저가 맞습니다.',
    g: [
      [80, '무표정에서도 주름 대비가 거의 없습니다. 보톡스는 지금 단계에선 예방 목적이고, 굳이 안 해도 됩니다.'],
      [64, '표정 지을 때 이마·미간에 선이 남습니다. 근육성 초기라 보톡스 반응이 가장 좋은 구간입니다. 눈가 잔주름은 보톡스보다 레티놀·리쥬란 쪽이 자연스럽습니다.'],
      [48, '이마·미간 주름 대비가 뚜렷해졌습니다. 보톡스로 30~40%는 바로 펴지지만, 오래 접힌 선은 레티노이드 12주 이상을 같이 가야 합니다.'],
      [0, '주름이 깊게 고정됐습니다. 보톡스만으로는 다 펴지지 않아 필러·프락셀 병행을 상담하게 됩니다. 3개월 이내 재시술은 내성 위험이라 피해야 합니다.']
    ],
    sub: (m) => [
      { label: '이마 가로주름', state: m.fore > 11 ? '깊음' : m.fore > 7 ? '있음' : '옅음', note: '가로 방향 주름 대비' },
      { label: '미간(내천자)', state: m.glab > 7 ? '있음' : m.glab > 4.5 ? '약간' : '옅음', note: '세로 주름 대비' },
      { label: '눈가 잔주름', state: m.crow > 16 ? '뚜렷' : m.crow > 11 ? '약간' : '적음', note: '눈꼬리 결' }
    ]
  },
  cheek: {
    lead: '팔자 그늘은 “볼륨이 빠져서 파인 골”과 “처져서 접힌 선” 두 가지입니다. 전자는 채우고, 후자는 당겨야 합니다.',
    g: [
      [80, '팔자 그늘과 볼 결이 매끈합니다. 여기에 필러를 넣으면 오히려 입가가 두툼해 보일 수 있습니다.'],
      [64, '팔자 라인이 옅게 시작됐습니다. 볼륨이 아직 남아 있으면 리프팅, 꺼짐이 같이 보이면 볼륨이 먼저입니다.'],
      [48, '팔자 골이 파이고 옆볼이 어두워졌습니다. 중안부 볼륨이 빠진 신호라 필러·쥬베룩이 반응합니다. 다만 처짐이 원인이면 필러는 한계입니다.'],
      [0, '팔자 골과 볼 꺼짐이 뚜렷합니다. 이 경우 필러만 넣으면 입가만 볼록해지기 쉬워, 리프팅으로 위치를 올린 뒤 볼륨을 보태는 순서가 맞습니다.']
    ],
    sub: (m) => [
      { label: '팔자 그늘', state: m.fold > 12 ? '깊음' : m.fold > 8 ? '있음' : '옅음', note: '코옆–입가 음영' },
      { label: '볼 꺼짐', state: m.hollow > 0.085 ? '뚜렷' : m.hollow > 0.04 ? '약간' : '적음', note: '같은 쪽 볼 대비 옆볼' },
      { label: '볼 결', state: m.tex > 15 ? '거침' : m.tex > 11 ? '보통' : '고름', note: '피부결 대비' }
    ]
  },
  jaw: {
    lead: '하관은 지방(턱밑)과 피부 처짐, 두 가지가 겹칩니다. 잡히는 게 지방이면 태우는 쪽, 늘어진 게 문제면 조이는 쪽입니다.',
    g: [
      [80, '턱선 윤곽이 살아 있고 턱밑 그늘도 적습니다. 리프팅은 지금 단계에선 유지관리 목적입니다.'],
      [64, '턱선이 조금 부드러워졌습니다. 이 시기엔 3~6개월 간격 슈링크·인모드가 가성비가 좋습니다.'],
      [48, '턱밑에 그늘이 지고 턱선 경계가 무뎌졌습니다. 지방이 잡히면 인모드 FX, 피부가 늘어졌으면 울쎄라·실리프팅이 맞습니다.'],
      [0, '하관 처짐이 뚜렷합니다. 실리프팅은 즉시 효과가 크지만 6개월~1년이면 되돌아오고, 13줄 이상은 후회·붓기 비율이 올라갑니다. 지방이 두툼하면 융해·재배치 쪽을 먼저 상담하세요.']
    ],
    sub: (m) => [
      { label: '턱선 윤곽', state: m.jawSharp < 5 ? '흐림' : m.jawSharp < 8 ? '보통' : '뚜렷', note: '턱선 경계 대비' },
      { label: '아랫볼 처짐', state: m.jowl > 1.02 ? '뚜렷' : m.jowl > 0.98 ? '약간' : '적음', note: '턱 폭 / 볼 폭 비' },
      { label: '이중턱 그늘', state: m.submental > 0.20 ? '뚜렷' : m.submental > 0.13 ? '있음' : '적음', note: '턱밑 밝기 저하' }
    ]
  },
  pore: {
    lead: '모공은 “없애는” 시술이 없습니다. 결을 세우고 피지를 줄이는 방향이고, 3회 이상 쌓아야 눈에 보입니다.',
    g: [
      [80, '모공과 결이 정돈돼 있습니다. 여기에 비싼 니들RF를 얹는 건 과잉입니다.'],
      [64, '코·볼 모공이 눈에 띄기 시작했습니다. 스킨보톡스·피코 정도로도 충분한 구간입니다.'],
      [48, '결이 조금 거칠어지고 피지가 도드라지기 시작했습니다. 포텐자·피코 3회 또는 스킨보톡스부터가 적당하고, 홈케어로는 나이아신아마이드·저농도 레티노이드가 맞습니다.'],
      [0, '모공·흉터가 뚜렷합니다. 흉터는 레이저·서브시전 영역이라 화장품으로는 거의 안 바뀝니다. 최소 3회, 흉터 깊이에 따라 5회 이상을 각오해야 합니다.']
    ],
    sub: (m) => [
      { label: '모공', state: m.pore > 17 ? '넓음' : m.pore > 13 ? '보통' : '좁음', note: '코·볼 모공 대비' },
      { label: '피부결', state: m.tex > 15 ? '거침' : m.tex > 11 ? '보통' : '고름', note: '결 거칠기' },
      { label: '피지·광', state: m.dull < 0.24 ? '맑음' : '있음', note: '번들거림·칙칙함' }
    ]
  },
  tone: {
    lead: '색소는 종류가 다릅니다. 기미·잡티는 토닝, 붉은 자국은 혈관 레이저, 칙칙함은 톤 관리 — 섞여 있으면 순서를 나눠야 합니다.',
    g: [
      [80, '톤이 고르고 잡티가 적습니다. 피코토닝을 10회씩 받을 이유가 없는 상태입니다. 자외선 차단이 가장 남는 투자입니다.'],
      [64, '볼·이마에 옅은 불균일이 있습니다. 비타민C·나이아신아마이드로 3개월 관리하고, 남으면 피코토닝 5회가 맞습니다.'],
      [48, '잡티와 칙칙함이 같이 있습니다. 피코토닝 5회 이상이 기본이고, 홈케어로는 비타민C(아침)+나이아신아마이드가 조합입니다. 1회 체험으로는 변화를 못 느낍니다.'],
      [0, '색소 불균일이 넓게 퍼져 있습니다. 기미가 섞여 있으면 강한 레이저가 오히려 악화시킬 수 있어, 낮은 강도로 여러 번 나누는 설계가 안전합니다. 상담에서 기미 여부를 먼저 확인하세요.']
    ],
    sub: (m) => [
      { label: '잡티·불균일', state: m.mottle > 0.095 ? '뚜렷' : m.mottle > 0.055 ? '있음' : '옅음', note: '색 편차 폭(p85−p15)' },
      { label: '칙칙함', state: m.dull > 0.32 ? '있음' : m.dull > 0.25 ? '약간' : '맑음', note: '볼 평균 밝기' },
      { label: '노란 기', state: m.yellow > 0.34 ? '높음' : '보통', note: '멜라닌·톤 지수' }
    ]
  },
  redness: {
    lead: '홍조는 색소와 다릅니다. 피코토닝으로는 잘 안 빠지고, 혈관을 겨냥하는 레이저나 장벽 회복이 먼저입니다.',
    g: [
      [80, '붉은기가 적고 톤이 안정적입니다. 장벽 관리는 지금 루틴만 유지하면 됩니다.'],
      [64, '볼에 옅은 붉은기가 있습니다. 세안·온도 변화에 따라 달라진다면 혈관성일 가능성이 큽니다.'],
      [48, '볼·코 주변에 붉은기가 올라와 있습니다. 이건 피코토닝 영역이 아니라 혈관 레이저(577nm 계열)나 장벽 회복이 먼저입니다. 시술보다 보습·자외선 차단이 급합니다.'],
      [0, '홍조와 불균일이 심합니다. 피부장벽이 무너진 상태일 수 있어, 강한 레이저부터 시작하면 악화될 수 있습니다. 진정·보습 4주 후 시술 여부를 정하는 게 안전합니다.']
    ],
    sub: (m) => [
      { label: '붉은기', state: m.red > 0.335 ? '뚜렷' : m.red > 0.285 ? '있음' : '옅음', note: '볼 (R−G)/L 비' },
      { label: '불균일', state: m.redVar > 0.075 ? '심함' : m.redVar > 0.045 ? '보통' : '고름', note: '붉은기 편차' },
      { label: '민감·장벽', state: '사진 판정 불가', note: '따가움·당김 병력으로 확인' }
    ]
  }
};

function areaFinding(key, score) {
  const T = AREA_TEXT[key];
  for (const [th, text] of T.g) if (score >= th) return text;
  return T.g[T.g.length - 1][1];
}

/* 종합 분석 문장 */
function buildChart() {
  const rows = AREAS.map(a => ({ ...a, score: Math.round(S.scores[a.key]) }));
  const rank = [...rows].sort((a, b) => a.score - b.score);
  const worst = rank[0], second = rank[1];
  const best = rank[rank.length - 1];
  const m = S.metrics;
  const sel = TREATMENTS.filter(t => S.toggles[t.key]);
  const paras = [];

  paras.push(`차트부터 보시죠. 사진에서 계산한 7개 항목 중 <b>가장 낮은 곳은 ${worst.name}(${worst.score}점)</b>, 그다음이 ${second.name}(${second.score}점)입니다. 반대로 ${best.name}은 ${best.score}점으로 ${best.score >= 80 ? '지금 상태가 좋습니다' : '이 중에서는 가장 낫습니다'}. 순서는 이렇게 잡으면 됩니다 — <b>${worst.name} → ${second.name}</b>.`);

  const structural = [];
  if (rows.find(r => r.key === 'eye').score < 58) structural.push('눈밑 꺼짐');
  if (rows.find(r => r.key === 'jaw').score < 58) structural.push('하관 처짐');
  if (rows.find(r => r.key === 'cheek').score < 55) structural.push('중안부 볼륨');
  if (structural.length) {
    paras.push(`한 가지 분명히 말씀드리면, <b>${structural.join('·')}</b>은 표피 시술로 바뀌는 항목이 아닙니다. 토닝을 백 번 받아도 꺼진 자리는 안 채워지고, 처진 살은 안 올라갑니다. 여기는 리프팅·볼륨·재배치처럼 <b>구조를 건드리는 쪽</b>으로 가야 하고, 피부결·색소는 그다음에 얹는 겁니다. 순서를 바꾸면 같은 돈으로 절반의 결과만 얻습니다.`);
  } else {
    paras.push(`구조적으로 크게 무너진 부위는 없습니다. 이럴 때는 비싼 리프팅보다 <b>톤·결 정리와 표정 주름</b>이 체감이 큽니다. 지금 단계에서 울쎄라·실리프팅을 권하는 곳이 있으면, 그게 님 상태 때문인지 다른 사정인지 한 번 더 물어보세요.`);
  }

  /* 과잉 권유 차단 */
  const high = rows.filter(r => r.score >= 76).sort((a, b) => b.score - a.score);
  if (high.length) {
    const h = high[0];
    const map = {
      eye: ['리쥬란·눈밑 필러', '눈밑 그늘이 이미 옅어 넣을 자리가 애매합니다'],
      wrinkle: ['보톡스 정기 시술', '주름 대비가 적어 펼 것이 없습니다'],
      cheek: ['팔자 필러·쥬베룩', '골이 깊지 않아 넣으면 입가만 볼록해집니다'],
      jaw: ['울쎄라·실리프팅', '내려앉은 게 없어 당길 것이 없습니다'],
      pore: ['포텐자·피코프락셀 패키지', '모공이 이미 정돈돼 3회 패키지는 과합니다'],
      tone: ['피코토닝 10회 패키지', '톤이 고른 편이라 10회까지 갈 이유가 없습니다'],
      redness: ['혈관 레이저 패키지', '붉은기가 적어 반복할 근거가 약합니다']
    }[h.key];
    paras.push(`병원에서 패키지로 권하기 쉬운 것 중 하나가 <b>${map[0]}</b>인데, 지금 ${h.name}이 ${h.score}점이라 ${map[1]}. <b>굳이 안 하셔도 됩니다.</b> 그 예산은 ${worst.name}에 쓰는 게 남는 장사입니다.`);
  } else {
    paras.push(`다만 <b>한 번에 3개 이상</b>을 하지는 마세요. 부기가 겹치면 무엇이 효과였는지 판정이 안 되고, 다음에 무엇을 줄일지도 알 수 없게 됩니다. 우선순위 두 개만 하고 3개월 뒤 같은 조명·각도로 다시 찍어 비교하는 게 합리적입니다.`);
  }

  /* 시너지 */
  if (sel.length >= 2) {
    paras.push(`지금 고르신 조합은 <b>${sel.length}개 · ${fmt(totalPrice())}만 원</b>입니다. 같은 날 묶어도 되는 건 보톡스+필러, 피코토닝+스킨보톡스처럼 <b>작용층이 다른 조합</b>입니다. 반대로 울쎄라 직후 필러, 같은 날 필러+프락셀처럼 <b>부기가 겹치는 조합</b>은 결과 판정이 안 되니 2~4주 띄우세요.`);
  } else {
    paras.push(`조합을 고르실 때 기준은 “같은 층을 두 번 건드리지 않는 것”입니다. 보톡스(근육)·필러(볼륨)·리프팅(근막)·토닝(색소)은 층이 달라 같은 날 가능하고, 리프팅끼리·레이저끼리 겹치면 붓기와 자극이 두 배가 됩니다.`);
  }

  paras.push(`기대치는 솔직하게 말씀드립니다. 지금 상태에서 우선순위 두 개를 제대로 하면 <b>외관 나이 −4~−7세</b> 정도가 현실적입니다. 사진 시뮬레이션은 그 변화를 과장해서 보여주는 도구이지, 결과 보장이 아닙니다. 그리고 어떤 시술을 하든 <b>자외선 차단을 안 하면 3개월 안에 되돌아가기 쉽습니다</b> — 색소 시술에서 흔히 겪는 일이고, 그래서 시술 후 관리에서 차단을 먼저 말합니다.`);

  const rx = [
    { n: '01', t: `1순위 · ${worst.name}`, d: `${worst.score}점. ${shortRx(worst.key)}` },
    { n: '02', t: `2순위 · ${second.name}`, d: `${second.score}점. ${shortRx(second.key)}` },
    { n: '03', t: '지금은 보류', d: `${best.name} ${best.score}점 — 패키지 권유가 오면 “지금 필요하냐”고 한 번 물어보세요.` }
  ];
  return { paras, rx, worst, second, best, rows };
}
function shortRx(key) {
  return {
    eye: '꺼짐이면 필러, 돌출이면 재배치, 결만 문제면 리쥬란.',
    wrinkle: '근육성이면 보톡스 3부위, 접힌 선이면 레티노이드 병행.',
    cheek: '볼륨이 빠진 골이면 필러·쥬베룩, 처진 선이면 리프팅.',
    jaw: '지방이면 인모드 FX, 처짐이면 울쎄라·실리프팅.',
    pore: '포텐자·피코 3회 이상 + 나이아신아마이드 홈케어.',
    tone: '피코토닝 5회 이상 + 비타민C 아침 루틴.',
    redness: '혈관 레이저 또는 장벽 회복이 먼저. 토닝 아님.'
  }[key] || '';
}

/* ── 9. 가격 계산 ── */
function pickOf(t) {
  const id = S.picks[t.key];
  return t.opts.find(o => o.id === id) || t.opts[0];
}
function totalPrice() {
  return TREATMENTS.filter(t => S.toggles[t.key]).reduce((a, t) => a + pickOf(t).p1, 0);
}
function totalPkg() {
  return TREATMENTS.filter(t => S.toggles[t.key]).reduce((a, t) => a + pickOf(t).pk, 0);
}
const GAIN = 0.75;
function careAge() {
  const s = { ...S.scores };
  TREATMENTS.forEach(t => {
    if (!S.toggles[t.key]) return;
    Object.entries(t.eff).forEach(([k, v]) => { s[k] = Math.min(96, s[k] + v * GAIN); });
  });
  return ageFrom(overall(s));
}
function planTotal(plan) {
  return Object.entries(plan.pick).reduce((a, [k, id]) => {
    const t = TX[k];
    const o = t.opts.find(x => x.id === id) || t.opts[0];
    return a + o.p1;
  }, 0);
}

/* ── 10. 렌더 ── */
function renderDashboard() {
  const base = S.baseAge;
  const sel = TREATMENTS.filter(t => S.toggles[t.key]);
  const care = sel.length ? careAge() : base;
  const drop = base - care;

  els.ageNow.textContent = base;
  els.ageCare.textContent = care;
  els.ageCareDelta.textContent = drop > 0 ? `-${drop}세` : '변화 없음';
  els.ageCareDelta.classList.toggle('is-zero', drop <= 0);
  els.totalPrice.textContent = fmt(totalPrice());
  els.totalPkg.textContent = sel.length ? `권장 코스 기준 ${fmt(totalPkg())}만 원` : '권장 코스 기준 0만 원';
  els.totalCount.textContent = sel.length
    ? `${sel.length}개 선택 · ${sel.map(t => t.short).join(' · ')}`
    : '아직 시술을 고르지 않았습니다 — 아래 홈케어 대안도 함께 보세요';
  els.dashCount.textContent = String(sel.length);

  const maxDown = sel.reduce((a, t) => Math.max(a, t.downDays), 0);
  els.dashDown.textContent = sel.length ? (maxDown === 0 ? '당일 복귀' : `최대 ${maxDown}일`) : '–';
  const minKeep = sel.length ? sel.reduce((a, t) => Math.min(a, t.keepM), 999) : 0;
  els.dashKeep.textContent = sel.length ? (minKeep >= 12 ? `${Math.round(minKeep / 12)}년` : `${minKeep}개월`) : '–';

  els.careChips.innerHTML = sel.length
    ? sel.map(t => `<span>${t.icon} ${t.short}</span>`).join('')
    : '<span class="empty">선택 없음 · 시술 없이도 홈케어 섹션에서 대안을 볼 수 있습니다</span>';

  document.querySelectorAll('.tx').forEach(el => {
    const on = !!S.toggles[el.dataset.key];
    el.setAttribute('aria-checked', String(on));
    el.classList.toggle('is-on', on);
  });
  renderActualAge();
}

function renderActualAge() {
  const el = els.ageVsActual;
  if (!S.actualAge) { el.hidden = true; return; }
  const diff = S.baseAge - S.actualAge;
  el.hidden = false;
  el.classList.toggle('up', diff > 0);
  if (diff <= -2) el.textContent = `실제 나이 ${S.actualAge}세보다 ${-diff}세 어려 보이는 얼굴입니다.`;
  else if (diff >= 2) el.textContent = `실제 나이 ${S.actualAge}세보다 ${diff}세 성숙해 보입니다.`;
  else el.textContent = `실제 나이 ${S.actualAge}세와 거의 같은 또래로 보입니다.`;
}

function renderChart() {
  const c = buildChart();
  els.docBody.innerHTML = c.paras.map((p, i) => `<p${i === 0 ? ' class="first"' : ''}>${p}</p>`).join('');
  els.rxList.innerHTML = c.rx.map(r => `
    <li><span class="rx-n">${r.n}</span><div><b>${r.t}</b><p>${r.d}</p></div></li>`).join('');
}

function renderDx() {
  const rows = AREAS.map(a => ({ ...a, score: Math.round(S.scores[a.key]) }));
  els.dxList.innerHTML = rows.map(a => {
    const [grade, lvl] = GRADE(a.score);
    const tone = a.score >= 78 ? 'good' : a.score >= 58 ? 'warn' : 'low';
    const t = AREA_TEXT[a.key];
    const subs = t.sub(S.metrics, a.score).map(s => `
      <li><span class="sub-label">${s.label}</span><span class="sub-state" data-s="${s.state}">${s.state}</span><span class="sub-note">${s.note}</span></li>`).join('');
    const tx = TREATMENTS.filter(x => x.area.includes(a.key)).slice(0, 3)
      .map(x => `<button type="button" class="dx-chip" data-jump="${x.key}">${x.short} <i>${fmt(pickOf(x).p1)}만</i></button>`).join('');
    return `
      <li class="dx" data-key="${a.key}">
        <div class="dx-top">
          <div class="dx-name"><b>${a.name}</b><small>${a.sub}</small></div>
          <div class="dx-grade" data-tone="${tone}"><b>${grade}</b><span>${lvl}</span></div>
          <div class="dx-score"><b>${a.score}</b><small>/100</small></div>
        </div>
        <div class="dx-bar"><i data-tone="${tone}" style="width:${a.score}%"></i></div>
        <ul class="dx-subs">${subs}</ul>
        <p class="dx-find">${areaFinding(a.key, a.score)}</p>
        <div class="dx-chips">${tx}</div>
      </li>`;
  }).join('');
  els.dxList.querySelectorAll('[data-jump]').forEach(b => {
    b.addEventListener('click', () => {
      const key = b.dataset.jump;
      S.cat = 'all';
      renderTabs(); renderTreats();
      const el = document.querySelector(`.tx[data-key="${key}"]`);
      if (el) {
        S.open[key] = true; renderTreats();
        document.querySelector(`.tx[data-key="${key}"]`).scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  });
}

function renderTabs() {
  els.catTabs.innerHTML = CATS.map(c => `
    <button type="button" role="tab" data-cat="${c.id}" aria-selected="${S.cat === c.id}">${c.name}</button>`).join('');
  els.catTabs.querySelectorAll('button').forEach(b => {
    b.addEventListener('click', () => { S.cat = b.dataset.cat; renderTabs(); renderTreats(); });
  });
}

function renderTreats() {
  const list = TREATMENTS.filter(t => S.cat === 'all' || t.cat === S.cat);
  els.treatList.innerHTML = list.map(t => {
    const on = !!S.toggles[t.key];
    const o = pickOf(t);
    const open = !!S.open[t.key];
    const effTxt = Object.keys(t.eff).map(k => AREAS.find(a => a.key === k).name).join('·');
    return `
      <article class="tx${on ? ' is-on' : ''}" data-key="${t.key}" aria-checked="${on}" role="checkbox" tabindex="0">
        <div class="tx-head">
          <span class="tx-ico" aria-hidden="true">${t.icon}</span>
          <div class="tx-main">
            <b class="tx-name">${t.name}</b>
            <span class="tx-sub">${t.tag} · ${t.range}</span>
          </div>
          <button type="button" class="switch" data-sw="${t.key}" aria-pressed="${on}" aria-label="${t.name} 선택"></button>
        </div>
        <div class="tx-detail" ${open ? '' : 'hidden'}>
          <div class="tx-opts">
            ${t.opts.map(op => `<button type="button" class="opt${op.id === o.id ? ' is-sel' : ''}" data-opt="${t.key}:${op.id}">
              <b>${op.label}</b><span>${fmt(op.p1)}만</span><i>${op.note}</i></button>`).join('')}
          </div>
          <dl class="tx-facts">
            <div><dt>기대 효과</dt><dd>${effTxt} 개선</dd></div>
            <div><dt>통증</dt><dd>${'●'.repeat(t.pain)}${ '○'.repeat(5 - t.pain) } <small>${t.pain}/5</small></dd></div>
            <div><dt>시술 시간</dt><dd>${t.time}</dd></div>
            <div><dt>회복(다운타임)</dt><dd>${t.down}</dd></div>
            <div><dt>유지 기간</dt><dd>${t.keep}</dd></div>
            <div><dt>권장 주기</dt><dd>${t.cycle}</dd></div>
          </dl>
          <p class="tx-why"><b>이 부위에 왜</b> ${t.why}</p>
          <p class="tx-fact"><b>⚠ 팩트체크</b> ${t.fact}</p>
          <div class="tx-actions">
            <button type="button" class="mini-btn" data-preview="${t.key}">이 시술만 미리보기</button>
            <button type="button" class="mini-btn" data-pick="${t.key}">${on ? '선택 해제' : '이 시술 선택'}</button>
          </div>
        </div>
        <button type="button" class="tx-more" data-more="${t.key}" aria-expanded="${open}">${open ? '상세 접기' : '상세 · 팩트체크 보기'}</button>
      </article>`;
  }).join('');
}

function bindTreats() {
  els.treatList.addEventListener('click', (e) => {
    const sw = e.target.closest('[data-sw]');
    if (sw) { toggle(sw.dataset.sw); return; }
    const more = e.target.closest('[data-more]');
    if (more) { S.open[more.dataset.more] = !S.open[more.dataset.more]; renderTreats(); return; }
    const opt = e.target.closest('[data-opt]');
    if (opt) {
      const [k, id] = opt.dataset.opt.split(':');
      S.picks[k] = id;
      S.plan = null;
      renderTreats(); renderDashboard(); renderTotals(); drawPreview();
      return;
    }
    const prev = e.target.closest('[data-preview]');
    if (prev) { previewOnly(prev.dataset.preview); return; }
    const pick = e.target.closest('[data-pick]');
    if (pick) { toggle(pick.dataset.pick); return; }
  });
  els.treatList.addEventListener('keydown', (e) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    const card = e.target.closest('.tx');
    if (card && e.target === card) { e.preventDefault(); toggle(card.dataset.key); }
  });
}

function toggle(key) {
  S.toggles[key] = !S.toggles[key];
  S.plan = null;
  renderDashboard();
  renderChart();
  renderTreats();
  renderTotals();
  drawPreview();
  animateClip(Object.values(S.toggles).some(Boolean) ? 100 : 0);
}
function previewOnly(key) {
  const only = !(Object.values(S.toggles).filter(Boolean).length === 1 && S.toggles[key]);
  TREATMENTS.forEach(t => { S.toggles[t.key] = only ? t.key === key : false; });
  S.plan = null;
  renderDashboard(); renderChart(); renderTreats(); renderTotals(); drawPreview();
  animateClip(100);
  els.compareFrame.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function renderPlans() {
  els.planList.innerHTML = PLANS.map(p => `
    <button type="button" class="plan${S.plan === p.id ? ' is-on' : ''}" data-plan="${p.id}">
      <span class="plan-ico">${p.icon}</span>
      <b>${p.name}</b>
      <span class="plan-sub">${p.sub}</span>
      <span class="plan-price">${fmt(planTotal(p))}만 원</span>
      <span class="plan-keys">${Object.keys(p.pick).map(k => TX[k].short).join(' + ')}</span>
    </button>`).join('');
  els.planList.querySelectorAll('[data-plan]').forEach(b => {
    b.addEventListener('click', () => applyPlan(b.dataset.plan));
  });
}

/* 아직 아무것도 고르지 않은 사람에게 보여 줄 첫 플랜 — 약한 부위 기준 */
function recommendedPlan() {
  const sc = S.scores || {};
  if ((sc.eye ?? 100) <= 62) return 'balance';
  if ((sc.eye ?? 100) > 70 && (sc.wrinkle ?? 100) <= 60) return 'value';
  return 'balance';
}

function applyPlan(id) {
  const p = PLANS.find(x => x.id === id);
  const same = S.plan === id;
  TREATMENTS.forEach(t => { S.toggles[t.key] = same ? false : !!p.pick[t.key]; });
  Object.entries(p.pick).forEach(([k, v]) => { S.picks[k] = v; });
  S.plan = same ? null : id;
  renderPlans(); renderDashboard(); renderChart(); renderTreats(); renderTotals(); drawPreview();
  animateClip(same ? 0 : 100);
}

function renderTotals() {
  const sel = TREATMENTS.filter(t => S.toggles[t.key]);
  const base = S.baseAge, care = sel.length ? careAge() : base;
  const maxDown = sel.reduce((a, t) => Math.max(a, t.downDays), 0);
  const minKeep = sel.length ? sel.reduce((a, t) => Math.min(a, t.keepM), 999) : 0;
  els.totals.innerHTML = `
    <div class="tot"><span>예상 외관 나이</span><b>${base} → <em>${care}</em>세</b><small>${base - care > 0 ? `-${base - care}세` : '변화 없음'}</small></div>
    <div class="tot"><span>1회 기준 견적</span><b>${fmt(totalPrice())}만 원</b><small>VAT·마취·팁 별도인 곳 많음</small></div>
    <div class="tot"><span>권장 코스 견적</span><b>${fmt(totalPkg())}만 원</b><small>${sel.length}개 · ${sel.reduce((a, t) => Math.max(a, pickOf(t).ps), 1)}회 구성</small></div>
    <div class="tot"><span>가장 긴 다운타임</span><b>${sel.length ? (maxDown === 0 ? '당일 복귀' : `약 ${maxDown}일`) : '–'}</b><small>중요 일정은 +2주</small></div>
    <div class="tot"><span>최단 유지 기간</span><b>${sel.length ? (minKeep >= 12 ? `${Math.round(minKeep / 12)}년` : `${minKeep}개월`) : '–'}</b><small>가장 빨리 돌아오는 시술 기준</small></div>
    <div class="tot"><span>총 시술 횟수(권장)</span><b>${sel.reduce((a, t) => a + pickOf(t).ps, 0)}회</b><small>방문 1회에 다 못 끝냅니다</small></div>`;

  let note;
  if (!sel.length) {
    note = `<b>아직 아무것도 고르지 않으셨습니다.</b> 그게 합리적일 수 있습니다. 지금 상태에서 돈을 안 쓰고 할 수 있는 건 <a href="#homecare">홈케어 대안</a>과 <a href="#sun">자외선 차단</a>입니다. 레티노이드·나이아신아마이드·세라마이드로 3개월 버텨보고, 그 뒤에도 남는 고민만 시술로 가면 됩니다.`;
  } else {
    const slow = sel.filter(t => pickOf(t).ps >= 3).sort((a, b) => pickOf(b).ps - pickOf(a).ps)[0];
    const quick = sel.filter(t => t.downDays <= 1);
    note = `<b>${fmt(totalPrice())}만 원(1회)</b>, 권장 코스로는 <b>${fmt(totalPkg())}만 원</b>입니다. `;
    if (slow) note += `${slow.short}은 ${pickOf(slow).ps}회라 ${pickOf(slow).ps >= 3 ? '최소 두 달' : '한 달'}이 걸립니다 — 결과를 급하게 판단하지 마세요. `;
    if (quick.length) note += `${quick.map(t => t.short).join('·')}는 다운타임이 사실상 없어 첫 방문에 묶어도 됩니다. `;
    note += `결제 전에 <b>서면 견적</b>으로 마취비·팁값·VAT 포함 여부를 확인하세요.`;
  }
  els.planNote.innerHTML = note;
}

function renderChecks() {
  els.checks.innerHTML = CHECKLIST.map(([t, d], i) => `
    <li><label><input type="checkbox" id="chk${i}"><span class="chk-body"><b class="chk-t">${t}</b><span class="chk-d">${d}</span></span></label></li>`).join('');
}

function renderRoutine() {
  const s = S.scores;
  const weak = AREAS.map(a => ({ k: a.key, s: s[a.key] })).sort((a, b) => a.s - b.s).slice(0, 3).map(x => x.k);
  const cards = [];
  cards.push(['AM', '순한 세안 + 보습 3분', '미지근한 물로 30초. 세안 후 3분 안에 보습제를 발라야 증발을 막습니다. 아부다비는 실내 냉방으로 속건조가 심합니다.']);
  cards.push(['AM', '자외선 차단은 정량', 'SPF50+ PA++++를 500원 동전 크기만큼. 실내 창가·차 안도 UVA는 들어옵니다.']);
  if (weak.includes('wrinkle')) cards.push(['PM', '레티날은 격일부터', '저녁 콩알만큼. 첫 2주는 격일, 이후 매일. 낮에는 반드시 자외선 차단. 임신·수유 중 금지.']);
  if (weak.includes('tone')) cards.push(['AM', '비타민C + 나이아신아마이드', '아침 세안 후 2~3방울. 잡티가 새로 생기는 걸 막는 쪽이라 꾸준함이 핵심입니다.']);
  if (weak.includes('pore')) cards.push(['PM', '모공은 결부터', '나이아신아마이드·저농도 레티노이드로 결을 세우고, 피지는 살리실산으로 주 2회만.']);
  if (weak.includes('redness')) cards.push(['PM', '장벽이 먼저', '붉은기가 있으면 기능성 성분을 줄이고 세라마이드 크림으로 4주. 그래도 남으면 의료기관 상담.']);
  if (weak.includes('jaw') || weak.includes('cheek')) cards.push(['LIFE', '나트륨·수면·자세', '짠 음식과 늦은 음주는 다음 날 눈밑·턱밑 붓기로 나타납니다. 7시간 수면이 가장 값싼 리프팅입니다.']);
  cards.push(['LIFE', '눈 비비지 않기', '색소형 다크서클의 흔한 원인입니다. 알레르기·건조로 비비게 되면 원인부터 잡으세요.']);

  els.routineGrid.innerHTML = cards.slice(0, 6).map(c => `
    <article class="routine-card">
      <h4><span>${c[0]}</span>${c[1]}</h4>
      <p>${c[2]}</p>
    </article>`).join('');
}

/* 구매 링크 — 쿠팡 파트너스 제휴 링크 (2026-12-10 발급, 회원 ID AF2697866)
   정현님 지시: 제휴 수익이 붙지 않는 판매처 버튼(올리브영·네이버·해외배송)은 지우고 쿠팡 1개만.
   상품별 단축 링크가 있으면 그것을, 없으면 상품명 검색 링크를 쓴다.
   제휴 링크이므로 공정위 표시광고 지침에 따라 대가성 문구를 제품 비교 영역에 함께 표시한다(index.html). */
const COUPANG_PARTNER = {
  'cosrx-retinol':         'https://link.coupang.com/a/jlWe4PB3bU',
  'cellimax-retinal':      'https://link.coupang.com/a/jlWhBKC5Ey',
  'skinceuticals-retinol': 'https://link.coupang.com/a/jlWjSkksxw',
  'roundlab-sun':          'https://link.coupang.com/a/jlWl8EaAVw',
  'drg-mild-up':           'https://link.coupang.com/a/jlWpD4bhUO',
  'skinceuticals-uv':      'https://link.coupang.com/a/jlWs1DHpaC'
};
function shopLinks(id, nameKo) {
  const url = COUPANG_PARTNER[id] || `https://www.coupang.com/np/search?q=${encodeURIComponent(nameKo)}`;
  return `<div class="cmp-links"><a href="${url}" target="_blank" rel="noopener noreferrer sponsored" title="한국에서 로그인한 상태에서만 열립니다">쿠팡<sup>한국</sup></a></div>`;
}

function renderGroupTabs() {
  els.pgTabs.innerHTML = PGROUPS.map(g =>
    `<button type="button" role="tab" data-pg="${g.k}" aria-selected="${S.pgroup === g.k}"><span aria-hidden="true">${g.icon}</span>${g.tab}</button>`).join('');
}

/* 한 화면 비교 — 행 단위 그리드라 세 가격대의 같은 항목이 같은 높이에 놓인다 */
function renderProducts() {
  renderGroupTabs();
  const g = PGROUPS.find(x => x.k === S.pgroup) || PGROUPS[0];
  const cols = TIERS.map(t => {
    const p = PRODUCTS.find(x => x.g === g.k && x.tier === t.k);
    return p ? { t, p, on: S.cart[g.k] === p.id } : null;
  }).filter(Boolean);
  const row = (cls, fn) => `<div class="cmp-row ${cls}">${cols.map(c =>
    `<div class="cmp-c${c.on ? ' is-pick' : ''}">${fn(c)}</div>`).join('')}</div>`;

  els.productCmp.innerHTML = `
    <div class="cmp-top"><span aria-hidden="true">${g.icon}</span>${g.title}<small>${g.sub}</small></div>
    <div class="cmp">
      ${row('r-tier', c => `<span class="tier-badge t-${c.t.k}">${c.t.label}</span><i class="cmp-span">${c.t.span}</i>`)}
      ${row('r-name', c => `<b>${c.p.brand}</b>${c.p.name}<small>${c.p.vol}</small>`)}
      ${row('r-price', c => `<b>${c.p.now.replace(/~/g, '~<wbr>')}</b>${c.p.list ? `<s>${c.p.list.replace('정가 ', '')}</s>` : ''}${c.p.off ? `<em>${c.p.off}</em>` : ''}${c.p.pLow ? `<i>${c.p.pLow}</i>` : ''}`)}
      ${row('r-key', c => `<span class="cmp-lb">핵심</span>${c.p.key}`)}
      ${row('r-diff', c => `<span class="cmp-lb">차이</span>${c.p.diff}`)}
      ${row('r-more', c => `<button type="button" data-more="${c.p.id}" aria-expanded="${S.more === c.p.id}">자세히 ${S.more === c.p.id ? '−' : '+'}</button>`)}
      ${row('r-link', c => shopLinks(c.p.id, c.p.brand + ' ' + c.p.name))}
      ${row('r-pick', c => `<button type="button" class="cmp-pick" data-pick="${c.p.id}" aria-pressed="${c.on}">${c.on ? '선택됨 ✓' : '이걸로 선택'}</button>`)}
    </div>
    ${detailOf(cols)}`;
  renderPickBar();
}

function detailOf(cols) {
  const hit = cols.find(c => c.p.id === S.more);
  if (!hit) return '';
  const p = hit.p;
  return `<div class="cmp-detail">
    <div class="cmp-detail-h"><span class="tier-badge t-${hit.t.k}">${hit.t.label}</span><b>${p.brand} ${p.name}</b>
      <button type="button" data-more-close="1" aria-label="자세히 닫기">✕</button></div>
    <dl>
      <div><dt>맞는 경우</dt><dd>${p.good}</dd></div>
      <div><dt>한계</dt><dd>${p.limit}</dd></div>
      <div><dt>가격 차이</dt><dd>${p.diff}</dd></div>
      ${p.note ? `<div><dt>참고</dt><dd>${p.note}</dd></div>` : ''}
    </dl>
  </div>`;
}

function renderPickBar() {
  const picked = PGROUPS.map(g => ({ g, p: PRODUCTS.find(x => x.id === S.cart[g.k]) })).filter(x => x.p);
  if (!picked.length) { els.pickBar.hidden = true; els.pickBar.innerHTML = ''; return; }
  const total = picked.reduce((s2, x) => s2 + (x.p.price || 0), 0);
  els.pickBar.hidden = false;
  els.pickBar.innerHTML = `
    <div class="pickbar-row">
      <b>내 선택</b>
      ${picked.map(x => `<span>${x.g.icon} ${x.p.brand} ${x.p.name} <i>${x.p.now}</i></span>`).join('')}
    </div>
    <div class="pickbar-sum"><span>합계</span><strong>${fmt(total / 10000)}만 원</strong>
      <button type="button" id="pickClear">선택 초기화</button></div>`;
}

function bindProducts() {
  els.pgTabs.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pg]');
    if (!b || b.dataset.pg === S.pgroup) return;
    S.pgroup = b.dataset.pg;
    S.more = null;
    renderProducts();
  });
  els.productCmp.addEventListener('click', (e) => {
    if (e.target.closest('[data-more-close]')) { S.more = null; renderProducts(); return; }
    const mb = e.target.closest('[data-more]');
    if (mb) {
      S.more = S.more === mb.dataset.more ? null : mb.dataset.more;
      renderProducts();
      return;
    }
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    const p = PRODUCTS.find(x => x.id === b.dataset.pick);
    if (!p) return;
    S.cart[p.g] = S.cart[p.g] === p.id ? null : p.id;
    renderProducts();
  });
  els.pickBar.addEventListener('click', (e) => {
    if (e.target.id !== 'pickClear') return;
    S.cart = { care: null, sun: null };
    renderProducts();
  });
}

function renderHomeLimits() {
  els.homeLimits.innerHTML = HOME_LIMITS.map(([k, v, st]) =>
    `<li data-s="${st}"><b>${k}</b><span>${v}</span><i>${st === 'ok' ? '가능' : st === 'part' ? '부분적' : '어려움'}</i></li>`).join('');
}

function renderPriceTable() {
  const tb = els.priceTable.querySelector('tbody');
  tb.innerHTML = TREATMENTS.map(t => `
    <tr><th scope="row">${t.icon} ${t.name}</th><td>${t.range}</td><td>${t.down}</td><td>${t.keep}</td></tr>`).join('');
}

/* ── 11. 결과 카드 ── */
function buildCard() {
  const cw = 1080, chh = 1500;
  const c = mkCanvas(cw, chh);
  const ctx = c.getContext('2d');
  const FONT = '"Pretendard Variable",Pretendard,"Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",sans-serif';

  const bg = ctx.createLinearGradient(0, 0, cw, chh);
  bg.addColorStop(0, '#fdf8f3'); bg.addColorStop(.55, '#faf3ec'); bg.addColorStop(1, '#f7ece8');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, cw, chh);

  ctx.fillStyle = '#a95a72'; ctx.font = `700 26px ${FONT}`;
  ctx.fillText('얼굴나이 랩', 68, 92);
  ctx.fillStyle = '#938a8f'; ctx.font = `600 19px ${FONT}`;
  ctx.fillText('AI 얼굴 차트 · DERM CHART', 68, 124);

  const crop = faceCrop(S.src, S.face, 960 / 600);
  ctx.save(); roundRect(ctx, 60, 156, 960, 600, 34); ctx.clip();
  ctx.fillStyle = '#e8e0d8'; ctx.fillRect(60, 156, 960, 600);
  ctx.drawImage(afterCanvas(), crop.sx, crop.sy, crop.sw, crop.sh, 60, 156, 960, 600);
  ctx.restore();
  ctx.fillStyle = 'rgba(24,20,22,.55)'; roundRect(ctx, 84, 702, 178, 40, 20); ctx.fill();
  ctx.fillStyle = '#fffdf9'; ctx.font = `700 18px ${FONT}`;
  ctx.fillText('시뮬레이션', 106, 729);

  const base = S.baseAge;
  const sel = TREATMENTS.filter(t => S.toggles[t.key]);
  const care = sel.length ? careAge() : base;

  ctx.fillStyle = '#938a8f'; ctx.font = `600 21px ${FONT}`;
  ctx.fillText('추정 외관 나이', 68, 836);
  ctx.fillText('1회 기준 견적', 566, 836);
  ctx.font = `750 90px ${FONT}`;
  ctx.fillStyle = '#1d1a1c';
  const wBase = ctx.measureText(String(base)).width;
  ctx.fillText(String(base), 64, 926);
  ctx.fillStyle = '#6d6569'; ctx.font = `600 24px ${FONT}`;
  ctx.fillText('세', 64 + wBase + 10, 922);
  ctx.font = `750 90px ${FONT}`; ctx.fillStyle = '#a95a72';
  const tot = fmt(totalPrice());
  const wTot = ctx.measureText(tot).width;
  ctx.fillText(tot, 562, 926);
  ctx.fillStyle = '#6d6569'; ctx.font = `600 26px ${FONT}`;
  ctx.fillText('만 원', 562 + wTot + 10, 922);

  ctx.fillStyle = '#3a3438'; ctx.font = `600 24px ${FONT}`;
  ctx.fillText(sel.length ? `조합 적용 시 ${care}세 (${base - care > 0 ? '-' + (base - care) : '0'}세)` : '시술 미선택 · 홈케어 대안 참고', 68, 982);

  let y = 1030;
  const rows = AREAS.map(a => ({ n: a.name, s: Math.round(S.scores[a.key]) })).sort((a, b) => a.s - b.s);
  rows.forEach(r => {
    ctx.fillStyle = '#3a3438'; ctx.font = `650 20px ${FONT}`;
    ctx.fillText(r.n, 68, y + 8);
    ctx.fillStyle = '#efe6de'; roundRect(ctx, 300, y - 8, 520, 14, 7); ctx.fill();
    const col = r.s >= 78 ? ['#a9c19f', '#7d9a72'] : r.s >= 58 ? ['#e4c08c', '#c99a58'] : ['#e7b58f', '#c98095'];
    const g2 = ctx.createLinearGradient(300, 0, 820, 0);
    g2.addColorStop(0, col[0]); g2.addColorStop(1, col[1]);
    ctx.fillStyle = g2;
    roundRect(ctx, 300, y - 8, Math.max(6, 520 * (r.s / 100)), 14, 7); ctx.fill();
    ctx.fillStyle = '#1d1a1c'; ctx.font = `700 21px ${FONT}`;
    ctx.fillText(String(r.s), 852, y + 8);
    y += 40;
  });

  if (sel.length) {
    ctx.fillStyle = '#6d6569'; ctx.font = `600 18px ${FONT}`;
    ctx.fillText(sel.map(t => t.short).join(' · '), 68, y + 14);
  }

  const d = new Date();
  const dateStr = `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
  ctx.fillStyle = '#938a8f'; ctx.font = `500 18px ${FONT}`;
  ctx.fillText(dateStr + ' · 한국 평균 시장가 참고용 · 의료 진단 아님', 68, 1432);
  ctx.fillStyle = '#a95a72'; ctx.font = `600 18px ${FONT}`;
  ctx.fillText(location.host + location.pathname, 68, 1462);
  return c;
}

function saveCard() {
  try {
    buildCard().toBlob(blob => {
      if (!blob) { els.saveNote.textContent = '카드를 만들지 못했습니다. 다시 시도해 주세요.'; return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = '얼굴차트-견적-리포트.png';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      els.saveNote.textContent = '차트 카드를 저장했습니다. (사진은 서버로 전송되지 않았습니다)';
    }, 'image/png');
  } catch (e) {
    els.saveNote.textContent = '카드를 만들지 못했습니다. 다시 시도해 주세요.';
  }
}
async function shareResult() {
  try {
    const blob = await new Promise(r => buildCard().toBlob(r, 'image/png'));
    const file = new File([blob], '얼굴차트-견적-리포트.png', { type: 'image/png' });
    const text = `내 외관 나이 ${S.baseAge}세 · 선택 조합 시 ${careAge()}세 · 1회 기준 ${fmt(totalPrice())}만 원`;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: '얼굴나이 랩 · AI 얼굴 차트', text });
      els.saveNote.textContent = '공유 창을 열었습니다.';
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(location.href);
      els.saveNote.textContent = '링크를 복사했습니다. 카드는 [차트 카드 저장]으로 받을 수 있습니다.';
      return;
    }
    throw new Error('unsupported');
  } catch (e) {
    els.saveNote.textContent = '공유를 시작하지 못했습니다. [차트 카드 저장]을 이용해 주세요.';
  }
}

/* ── 12. 흐름 ── */
function showStage(name) {
  els.stageLoad.hidden = name !== 'load';
  els.stageResult.hidden = name !== 'result';
}
function progress(p, title, sub) {
  els.loadBar.style.width = p + '%';
  if (title) els.loadTitle.textContent = title;
  if (sub) els.loadSub.textContent = sub;
}

async function analyze(img, opts = {}) {
  S.sample = !!opts.sample;
  showStage('load');
  els.loadRing.style.display = 'grid';
  progress(8, '사진을 불러오는 중…', '사진은 이 브라우저 안에서만 처리됩니다. 잠시만 기다려 주세요.');
  els.stageLoad.scrollIntoView({ behavior: 'smooth', block: 'center' });
  await tick(40);

  const canvasS = drawToSource(img, ANALYSIS_MAX);
  progress(22, '얼굴을 찾는 중…');
  await tick(20);

  let lm = null;
  try { lm = await detectLandmarks(canvasS); } catch (e) { lm = null; }

  let faceS, mode;
  if (lm) {
    faceS = faceBoxFromLandmarks(lm, canvasS.width, canvasS.height);
    mode = 'mesh';
  } else {
    faceS = detectFaceBySkin(canvasS);
    mode = 'skin';
    if (!faceS) { const err = new Error('noface'); err.code = 'noface'; throw err; }
  }
  S.mode = mode; S.lm = lm;
  progress(44, '7개 항목을 재는 중…', mode === 'skin' ? '얼굴 인식이 어려워 간이 측정으로 분석합니다.' : '');

  const A = normalizeToFace(canvasS, faceS, ANALYSIS_FACE_W, 1100, 4);
  const roisA = lm ? roisFromLandmarks(lm, A.canvas.width, A.canvas.height, A.face) : roisProportional(A.face);
  if (!lm) refineSimpleRois(A.canvas, A.face, roisA);
  clampRois(roisA, A.canvas.width, A.canvas.height);
  const maskA = buildMeasureMask(A.canvas);

  progress(62, '그늘·주름·톤을 계산하는 중…');
  await tick(20);
  const px = prepPixels(A.canvas);
  px.maskW = maskA.data;
  S.metrics = measure(px, roisA, A.face);
  S.scores = scoresFromMetrics(S.metrics);
  S.baseAge = ageFrom(overall(S.scores));

  const canvasR = drawToSource(img, RENDER_MAX);
  const rk = canvasR.width / canvasS.width;
  const faceR = {
    cx: faceS.cx * rk, cy: faceS.cy * rk, w: faceS.w * rk, h: faceS.h * rk,
    top: faceS.top * rk, bottom: faceS.bottom * rk, src: faceS.src
  };
  const R = normalizeToFace(canvasR, faceR, RENDER_FACE_W, RENDER_MAX, RENDER_MAX_UP);
  S.src = R.canvas;
  S.face = R.face;
  S.rois = lm ? roisFromLandmarks(lm, R.canvas.width, R.canvas.height, R.face) : roisProportional(R.face);
  if (!lm) refineSimpleRois(R.canvas, R.face, S.rois);
  clampRois(S.rois, R.canvas.width, R.canvas.height);
  progress(78, '보정 마스크를 만드는 중…');
  await tick(10);
  S.masks = buildMasks(R.canvas, R.face, lm, S.rois);

  if (DEBUG) {
    window.__faDebug = {
      mode, face: S.face, render: { W: R.canvas.width, H: R.canvas.height },
      rois: S.rois, metrics: S.metrics, scores: S.scores, age: S.baseAge, lm,
      analysis: { W: A.canvas.width, H: A.canvas.height, face: A.face, rois: roisA }
    };
  }

  progress(90, '차트를 정리하는 중…');
  await tick(30);

  TREATMENTS.forEach(t => { S.toggles[t.key] = false; });
  S.picks = {}; S.plan = null; S.open = {};
  S.actualAge = null;
  const ai = document.getElementById('actualAge');
  if (ai) ai.value = '';
  S.afterCache = null; S.afterKey = ''; S.clip = 0;
  els.modeChip.textContent = S.sample ? '예시 사진' : (mode === 'skin' ? '간이 측정' : '얼굴 인식');

  renderChart();
  renderDx();
  renderPlans();
  renderTabs();
  renderTreats();
  renderDashboard();
  renderTotals();
  renderRoutine();
  renderHomeLimits();
  renderProducts();
  renderPriceTable();
  renderChecks();
  showStage('result');
  requestAnimationFrame(() => { drawPreview(); applyClip(); });
  setTimeout(() => els.stageResult.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
  progress(100, '완료');
}

function showError(msg) {
  showStage('load');
  els.loadRing.style.display = 'none';
  els.loadTitle.textContent = '사진을 분석하지 못했어요';
  els.loadSub.innerHTML = msg + '<br><br>정면을 바라본 밝은 사진이면 더 정확합니다.';
  els.loadBar.style.width = '0%';
  let row = document.getElementById('retryRow');
  if (!row) {
    row = document.createElement('div');
    row.id = 'retryRow';
    row.style.cssText = 'display:flex;gap:8px;justify-content:center;margin-top:18px;flex-wrap:wrap';
    row.innerHTML = `<label class="btn btn-primary" for="fileAlbum" style="min-height:46px;padding:11px 18px;font-size:14px">다른 사진 선택</label>
      <button class="btn btn-ghost" type="button" id="btnRetrySample" style="min-height:46px;padding:11px 18px;font-size:14px">예시로 보기</button>`;
    els.loadSub.parentElement.appendChild(row);
    row.querySelector('#btnRetrySample').addEventListener('click', loadSample);
  }
  row.hidden = false;
}

async function loadSample() {
  try {
    showStage('load');
    els.loadRing.style.display = 'grid';
    const row = document.getElementById('retryRow');
    if (row) row.hidden = true;
    const res = await fetch('assets/sample.jpg', { cache: 'force-cache' });
    if (!res.ok) throw new Error('sample');
    const img = await loadImageFromBlob(await res.blob());
    await analyze(img, { sample: true });
  } catch (e) {
    showError('예시 사진을 불러오지 못했습니다. 내 사진으로 시도해 주세요.');
  }
}

async function handleFile(file) {
  if (!file || S.busy) return;
  if (!/^image\//.test(file.type)) { showError('이미지 파일이 아닙니다. JPG·PNG 사진을 선택해 주세요.'); return; }
  if (file.size > 25 * 1024 * 1024) { showError('사진 용량이 너무 큽니다. 25MB 이하 사진을 선택해 주세요.'); return; }
  S.busy = true;
  try {
    const row = document.getElementById('retryRow');
    if (row) row.hidden = true;
    const img = await loadImageFromBlob(file);
    await analyze(img);
  } catch (e) {
    if (DEBUG) window.__faErr = (e && (e.stack || e.message)) || String(e);
    if (e && e.code === 'noface') showError('사진에서 얼굴을 찾지 못했습니다.');
    else showError('사진을 읽지 못했습니다. 다른 사진으로 시도해 주세요.');
  } finally {
    S.busy = false;
  }
}

/* ── 13. 이벤트 ── */
function bind() {
  const id = (x) => document.getElementById(x);
  const q = (x) => document.querySelector(x);
  els.stageLoad = id('stageLoad');
  els.stageResult = id('stageResult');
  els.loadTitle = id('loadTitle');
  els.loadSub = id('loadSub');
  els.loadBar = id('loadBar');
  els.loadRing = q('.load-ring');
  els.compareFrame = id('compareFrame');
  els.cvBefore = id('cvBefore');
  els.cvAfter = id('cvAfter');
  els.compareHandle = id('compareHandle');
  els.compareRange = id('compareRange');
  els.tagLeft = q('.compare-tag.left');
  els.tagRight = q('.compare-tag.right');
  els.ageNow = id('ageNow');
  els.ageCare = id('ageCare');
  els.ageCareDelta = id('ageCareDelta');
  els.ageVsActual = id('ageVsActual');
  els.totalPrice = id('totalPrice');
  els.totalPkg = id('totalPkg');
  els.totalCount = id('totalCount');
  els.dashDown = id('dashDown');
  els.dashKeep = id('dashKeep');
  els.dashCount = id('dashCount');
  els.careChips = id('careChips');
  els.docBody = id('docBody');
  els.rxList = id('rxList');
  els.dxList = id('dxList');
  els.catTabs = id('catTabs');
  els.treatList = id('treatList');
  els.planList = id('planList');
  els.totals = id('totals');
  els.planNote = id('planNote');
  els.checks = id('checks');
  els.homeLimits = id('homeLimits');
  els.pgTabs = id('pgTabs');
  els.pickBar = id('pickBar');
  els.productCmp = id('productCmp');
  els.zz_eye = id('zz-eye');
  els.zz_fore = id('zz-fore');
  els.zz_jaw = id('zz-jaw');
  els.routineGrid = id('routineGrid');
  els.priceTable = id('priceTable');
  els.modeChip = id('modeChip');
  els.saveNote = id('saveNote');

  els.compareEmpty = id('compareEmpty');
  els.zoomEmpty = id('zoomEmpty');
  els.btnPlanRecommended = id('btnPlanRecommended');
  els.viewChip = document.createElement('span');
  els.viewChip.className = 'view-chip';
  els.viewChip.setAttribute('aria-hidden', 'true');
  els.compareFrame.appendChild(els.viewChip);

  ['fileCamera', 'fileAlbum'].forEach(x => {
    id(x).addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      handleFile(f);
      e.target.value = '';
    });
  });

  id('btnSample').addEventListener('click', loadSample);
  if (els.compareEmpty) {
    els.compareEmpty.addEventListener('click', (e) => e.stopPropagation());
  }
  if (els.btnPlanRecommended) {
    els.btnPlanRecommended.addEventListener('click', (e) => {
      e.stopPropagation();
      applyPlan(recommendedPlan());
    });
  }

  els.compareFrame.setAttribute('role', 'button');
  els.compareFrame.setAttribute('tabindex', '0');
  els.compareFrame.setAttribute('aria-label', '사진을 눌러 시술 전과 후를 비교합니다');
  els.compareFrame.addEventListener('click', () => {
    if (!S.src) return;
    if (S.clip >= 98) { animateClip(0); return; }
    if (!Object.values(S.toggles).some(Boolean)) {
      TREATMENTS.forEach(t => { S.toggles[t.key] = true; });
      renderDashboard(); renderTreats(); renderTotals(); drawPreview();
    }
    animateClip(100);
  });
  els.compareFrame.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.compareFrame.click(); }
  });
  els.compareRange.addEventListener('input', (e) => {
    S.clip = Number(e.target.value);
    applyClip();
  });

  id('btnSave').addEventListener('click', saveCard);
  id('btnShare').addEventListener('click', shareResult);
  id('btnAgain').addEventListener('click', () => id('fileAlbum').click());

  const applyActual = () => {
    const v = Number(id('actualAge').value);
    S.actualAge = (v >= 10 && v <= 99) ? Math.round(v) : null;
    renderActualAge();
  };
  id('btnActualAge').addEventListener('click', applyActual);
  id('actualAge').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyActual(); });

  bindTreats();
  bindProducts();

  let rz;
  window.addEventListener('resize', () => {
    clearTimeout(rz);
    rz = setTimeout(() => { if (S.src) drawPreview(); }, 180);
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
else bind();
})();
