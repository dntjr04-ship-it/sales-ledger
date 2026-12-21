/**
 * 🚀 오늘 기준 전체 31개 카테고리(지마켓 최신 베스트 1~100위 + 다나와 실시간 배송비포함·카드할인 최저가) 일괄 업데이트
 * 사용법:
 *   node update_all_today.js gmarket   -> 1단계: 31개 카테고리 지마켓 최신 순위·판매가 전수 수집 (~1~2분)
 *   node update_all_today.js danawa    -> 2단계: 전체 카테고리 다나와 실시간 배송비포함+카드할인 최저가 & 신규상품 매칭
 */
const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { deriveCleanKeyword, enrichKeywordWithCount, classifyGmarketItem } = require('./gmarketScraper.js');

const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const LIVE_JSON_PATH = path.join(__dirname, 'gmarket_best100_live.json');
const CACHE_JSON_PATH = path.join(__dirname, 'gmarket_categories_cache.json');

// 우선순위 순서대로 정렬 (전체베스트 -> 가공식품 -> 신선식품 -> 생필품 -> 뷰티 -> 생활/주방 -> 디지털 -> 스포츠 -> 패션 -> 가구/홈 -> 취미/문구/펫 -> 도서 -> e쿠폰)
const CATEGORY_PRIORITY = [
  '100000000_ALL',
  '100000005_ALL', '100000005_200000037', '100000005_200000038', '100000005_200000036', '100000005_200000034',
  '100000006_ALL', '100000006_200000042', '100000006_200000039', '100000006_200000041',
  '100000007_ALL', '100000007_200001001', '100000007_200006004', '100000007_200001003',
  '100000003_ALL', '100000003_200000017', '100000003_200014001', '100000003_200000019', '100000003_200003008',
  '100001001_ALL', '100001001_200001007', '100001001_200006006',
  '100001007_ALL', '100001007_200001047',
  '100001002_ALL', '100001002_200006009', '100001002_200006012', '100001002_200007001', '100001002_200006013',
  '100000001_ALL',
  '100001004_ALL',
  '100001003_ALL',
  '100001009_ALL',
  '100001011_ALL'
];

const EXTRA_CATEGORY_META = {
  '100001004_ALL': { groupCode: '100001004', subGroupCode: 'ALL', categoryLabel: '가구/홈' },
  '100001003_ALL': { groupCode: '100001003', subGroupCode: 'ALL', categoryLabel: '취미/문구/펫' },
  '100001011_ALL': { groupCode: '100001011', subGroupCode: 'ALL', categoryLabel: 'e쿠폰' }
};

function normUnit(u) {
  if (!u) return '개';
  const low = String(u).trim();
  if (low === '개입') return '개';
  if (/^ea$/i.test(low)) return '개';
  if (/^t$/i.test(low)) return 'T';
  if (/^box$/i.test(low)) return '박스';
  return low;
}

function extractUnitNums(text) {
  if (!text) return [];
  const s = String(text).replace(/\([^)]*(?:증정|사은품|덤|리뷰|개월|일분)[^)]*\)/gi, ' ');
  return [...s.matchAll(/(?<![가-힣a-zA-Z0-9.])(\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|알)(?!월|[가-힣])/gi)]
    .map(m => ({ n: parseInt(m[1], 10), u: normUnit(m[2]) }));
}

function sameUnitGroup(u1, u2) {
  if (u1 === u2) return true;
  const packUnits = new Set(['개', '입', '팩', '봉', '캔', '병', '통', '박스', '세트', '판']);
  return packUnits.has(u1) && packUnits.has(u2);
}

function extractTargetPackQty(kw) {
  const nums = extractUnitNums(kw);
  if (nums.length === 0) return null;
  return nums.find(x => ['팩', '박스', '통', '세트', '병', '캔', '봉', '판', '개', '입'].includes(x.u)) || nums[nums.length - 1];
}

function extractVolumes(text) {
  if (!text) return [];
  const res = [];
  for (const m of String(text).matchAll(/(?<![0-9.])(\d+(?:\.\d+)?)\s*(kg|g|ml|l)(?![a-z가-힣])/gi)) {
    let val = parseFloat(m[1]);
    let unit = m[2].toLowerCase();
    if (unit === 'kg') { val *= 1000; unit = 'g'; }
    if (unit === 'l') { val *= 1000; unit = 'ml'; }
    res.push({ val, unit });
  }
  return res;
}

function isDanawaH1QtyMismatch(kw, h1, name = '', gPrice = 0, dPrice = 0) {
  if (!kw || !h1) return false;
  const fullG = `${name} ${kw}`;

  // 0. 모음전/골라담기/옵션선택/맛선택/전상품/다중사이즈 모음은 단일 1:1 카탈로그 매칭 금지!
  if (name && /전상품|골라담기|택1|선택구매|모음전|옵션선택|맛선택|소\/중\/대|중형\/소형|소형\/대형/.test(name)) return true;
  if (name && /(?:^|\s)[2-9]종(?:\s|$)/.test(name) && !/\+/.test(name) && !h1.includes('종')) return true;

  // 1. 핵심 품종·맛·향·라인업·등급 양방향 엄격 충돌 검사!
  // 1-A. 지마켓 상품에 있는데 다나와 H1에 없는 필수 구분어
  const mustMatchInH1 = [
    '새청무쌀', '새청무', '수향미', '신동진', '삼광쌀', '삼광', '알찬미', '추청', '강화섬쌀', '고시히카리', '오대쌀',
    '백미', '현미', '찹쌀', '큰공기', '작은공기', '디카페인',
    '고소한맛', '구수한맛', '호두맛', '순한맛', '매운맛', '초코', '딸기', '요거트', '블루베리',
    '블루 브리즈', '미스티크', '라벤더', '에브리타임', '스텝1', '총각김치', 'E에너지', '이에너지',
    '특대', '중대과', '로얄과', '소과', '대형', '중형', '등심', '오징어짬뽕', '짜파게티', '안성탕면'
  ];
  for (const vt of mustMatchInH1) {
    if (fullG.includes(vt) && !h1.includes(vt)) {
      if (vt === '새청무쌀' && h1.includes('새청무')) continue;
      if (vt === '삼광쌀' && h1.includes('삼광')) continue;
      if (vt === '블루 브리즈' && h1.includes('블루')) continue;
      if (vt === '백미' && !h1.includes('현미') && !h1.includes('찹쌀') && !h1.includes('잡곡')) continue;
      if (vt === 'E에너지' && h1.includes('이에너지')) continue;
      if (vt === '이에너지' && h1.includes('E에너지')) continue;
      if (vt === '대형' && !h1.includes('중형') && !h1.includes('소형') && !h1.includes('숙면팬티') && !h1.includes('오버나이트')) continue;
      if (vt === '중형' && !h1.includes('대형') && !h1.includes('소형')) continue;
      if (vt === '중대과' && !h1.includes('주스용') && !h1.includes('소과') && !h1.includes('랜덤과')) continue;
      if (vt === '로얄과' && !h1.includes('중과') && !h1.includes('대과') && !h1.includes('소과')) continue;
      if (vt === '소과' && !h1.includes('중과') && !h1.includes('대과')) continue;
      if (vt === '특대' && !/(?:^|\s)대(?=\s|$)/.test(h1) && !h1.includes('중과') && !h1.includes('소과')) continue;
      return true;
    }
  }

  // 1-B. 다나와 H1에만 뜬금없이 붙은 다른 라인업/맛/등급/곡물 역방향 차단!
  const reverseBlockTokens = [
    '제로', '까르보', '화애락', '스위트아메리카노', '기억력+', '수면조끼', '아스타잔틴', '이지+',
    '현미찹쌀', '현미', '갓물김치', '파워젤', '숙면팬티', '주스용', '구미', '키즈', '치즈퀴노아',
    '소 한마리', 'C 플러스', '커피'
  ];
  for (const rt of reverseBlockTokens) {
    if (h1.includes(rt) && !fullG.includes(rt)) {
      if (rt === '커피' && /커피|카페|아메리카노|라떼|모카|카누|맥심|원두|캡슐|티오피|레쓰비|바리스타|G7/.test(fullG)) continue;
      if (rt === '현미' && fullG.includes('현미')) continue;
      if (rt === '키즈' && /키즈|어린이|유아|아동|초등/.test(fullG)) continue;
      if (rt === '제로' && /제로|zero|무설탕/i.test(fullG)) continue;
      if (rt === '이지+' && /이지/.test(fullG)) continue;
      if (rt === '파워젤' && /파워/.test(fullG)) continue;
      if (rt === '구미' && /구미|젤리/.test(fullG)) continue;
      return true;
    }
  }
  // 일반 비타민C인데 비타민D 복합제품이 매칭된 경우
  if (h1.includes('비타민D') && !fullG.includes('비타민D') && !fullG.includes('+D') && !fullG.includes('D ')) return true;
  // 일반 1종 상품인데 다나와 H1에 '+' 혼합세트(신라면+너구리+오징어짬뽕 등)가 매칭된 경우
  const cleanNameNoPromo = String(name || kw).replace(/\+[^+()\[\]]*(?:증정|사은품|덤|쇼핑백|쿠폰|적립|포인트|무배)[^+()\[\]]*/gi, '');
  if (/\+/.test(h1) && !/\+/.test(cleanNameNoPromo)) return true;

  // 2. 핵심 단어 교집합 최소 검증 (율무차->바지, 차돌박이->에센스, 서리태->고춧가루 원천 차단)
  const stopWords = new Set(['국내산', '국산', '냉동', '냉장', '오리지널', '프리미엄', '미니', '대용량', '기획', '선물세트', '세트', '박스', '증정', '무료배송', '할인', '특가', '2026년', '2026년산', '26년', '햅쌀', '신선']);
  const kwWords = String(kw)
    .replace(/\d+(?:\.\d+)?(?:kg|g|ml|l|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알|개월분|개월|년산|년)/gi, ' ')
    .split(/[\s+/()-]+/)
    .filter(w => w.length >= 2 && !stopWords.has(w) && !/^\d+$/.test(w));
  const h1NoSpace = String(h1).toLowerCase().replace(/\s+/g, '');
  if (kwWords.length >= 2) {
    let hit = 0;
    for (const w of kwWords) {
      const wl = w.toLowerCase();
      if (h1NoSpace.includes(wl)) hit++;
      else if (wl.length >= 4 && (h1NoSpace.includes(wl.slice(0, 3)) || h1NoSpace.includes(wl.slice(-3)))) hit += 0.5;
    }
    if (hit < 1) return true;
  }

  // 3. 용량(g/ml/kg/L) 불일치 검사 (단, 27g*40=1080g 같은 총중량==단위중량*수량 예외 허용)
  const kwVols = extractVolumes(kw);
  const h1Vols = extractVolumes(h1);
  const kwNums = extractUnitNums(kw);
  const h1Nums = extractUnitNums(h1);
  if (kwVols.length > 0 && h1Vols.length > 0) {
    const kv = kwVols[0];
    const sameU = h1Vols.filter(v => v.unit === kv.unit);
    if (sameU.length > 0) {
      const directVolMatch = sameU.some(v => Math.abs(v.val - kv.val) <= Math.max(5, kv.val * 0.02));
      const totalVolMatch = kwNums.some(kn => sameU.some(v => Math.abs(v.val * kn.n - kv.val) <= Math.max(10, kv.val * 0.03)));
      const h1TotalVolMatch = h1Nums.some(hn => sameU.some(v => Math.abs(v.val * hn.n - kv.val) <= Math.max(10, kv.val * 0.03)));
      if (!directVolMatch && !totalVolMatch && !h1TotalVolMatch) return true;
    }
  }

  // 4. 본품 A+B 묶음(1kg+1kg, 24입+24입 등)인데 H1이 단품(1개 또는 절반 수량)인 경우 차단
  if (/\d+\s*(?:입|팩|개|캔|병|봉|박스|kg|g|ml|L)\)?\s*\+/.test(cleanNameNoPromo) && !/\+/.test(h1)) {
    const sameVolPlus = cleanNameNoPromo.match(/(\d+(?:\.\d+)?)\s*(kg|g|ml|l)\)?\s*\+\s*\(?(\d+(?:\.\d+)?)\s*(kg|g|ml|l)/i);
    if (sameVolPlus && /\(1개\)/.test(h1)) return true;
    const twoQtyPlus = cleanNameNoPromo.match(/(\d+)\s*(입|개|팩|봉|캔|병)\)?\s*\+[^+]*?(\d+)\s*(입|개|팩|봉|캔|병)/i);
    if (twoQtyPlus) {
      const sumQ = parseInt(twoQtyPlus[1], 10) + parseInt(twoQtyPlus[3], 10);
      if (!h1.includes(String(sumQ))) return true;
    }
  }

  // 4-B. 쪽수/과수 충돌 검사 (과메기 20쪽 vs 40쪽, 사과 24~28과 vs 12~20과)
  const gJjok = fullG.match(/(\d+)\s*쪽/);
  const hJjok = h1.match(/(\d+)\s*쪽/);
  if (gJjok && hJjok && gJjok[1] !== hJjok[1]) return true;
  const gGwa = fullG.match(/(\d+)\s*과\s*[-~]\s*(\d+)\s*과/);
  const hGwa = h1.match(/(\d+)\s*[-~]\s*(\d+)\s*과/);
  if (gGwa && hGwa && (parseInt(gGwa[1], 10) > parseInt(hGwa[2], 10) || parseInt(hGwa[1], 10) > parseInt(gGwa[2], 10))) return true;
  // 본품1+리필2 vs (본품2개+리필4개)
  const hRefill = h1.match(/리필\s*(\d+)\s*개/);
  const gRefill = fullG.match(/리필\s*(\d+)\s*개/);
  if (hRefill && gRefill && hRefill[1] !== gRefill[1]) return true;

  // 5. '2박스' 단독 표기인데 H1이 '(2개)'이고 가격 차이가 1.8배 이상 벌어지는 경우 차단
  if (/(\d+)\s*박스/.test(kw) && !/\d+\s*(?:개|입|팩|봉|캔|병|정|포|캡슐|T)/.test(kw)) {
    const bm = kw.match(/(\d+)\s*박스/);
    const hm = h1.match(/\((\d+)\s*개\)/);
    if (bm && hm && bm[1] === hm[1] && gPrice > 0 && dPrice > 0 && gPrice / dPrice > 1.8) return true;
  }

  if (kwNums.length === 0) return false;

  const parenQty = h1.match(/\((\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통)\)/);
  if (parenQty) {
    const hn = parseInt(parenQty[1], 10);
    const hu = normUnit(parenQty[2]);
    const target = extractTargetPackQty(kw);
    if (target && sameUnitGroup(target.u, hu) && target.n !== hn) {
      const h1Inner = h1Nums.find(x => x.u === target.u && x.n !== hn);
      if (!(h1Inner && h1Inner.n * hn === target.n)) return true;
    }
  }
  for (const kc of kwNums) {
    const sameInH1 = h1Nums.filter(hc => hc.u === kc.u);
    if (sameInH1.length > 0 && !sameInH1.some(hc => hc.n === kc.n)) {
      const parenN = parenQty ? parseInt(parenQty[1], 10) : 1;
      if (!sameInH1.some(hc => hc.n * parenN === kc.n)) return true;
    }
    if (kc.u === 'T') {
      const h1Sticks = h1Nums.filter(hc => hc.u === 'T' || hc.u === '개' || hc.u === '입' || hc.u === '포');
      const largeH1 = h1Sticks.filter(hc => hc.n >= 20);
      if (largeH1.length > 0 && !largeH1.some(hc => hc.n === kc.n)) return true;
    }
  }
  return false;
}

async function launchEdge(headless = true) {
  const profileDir = path.join(os.tmpdir(), 'edge-today-' + Date.now() + '-' + Math.floor(Math.random() * 1000));
  const port = 9320 + Math.floor(Math.random() * 60);
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1280,900',
    'about:blank'
  ];
  if (headless) args.unshift('--headless=new');
  const proc = spawn(EDGE_PATH, args);
  await new Promise(r => setTimeout(r, 2200));
  let browser = null;
  for (let i = 0; i < 10; i++) {
    try {
      browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: { width: 1280, height: 900 } });
      break;
    } catch (e) {
      await new Promise(r => setTimeout(r, 400));
    }
  }
  if (!browser) throw new Error('Edge CDP 연결 실패');
  return { browser, proc, profileDir };
}

// =========================================================
// 1단계: 31개 카테고리 지마켓 오늘 최신 베스트 1~100위 전수 수집
// =========================================================
async function runGmarketRefresh() {
  const cacheObj = JSON.parse(fs.readFileSync(CACHE_JSON_PATH, 'utf8'));
  const liveData = fs.existsSync(LIVE_JSON_PATH) ? JSON.parse(fs.readFileSync(LIVE_JSON_PATH, 'utf8')) : { items: [] };

  // 기존 검증된 다나와 pcode 매칭 보존 맵 (goodsCode 기준)
  const prevMatchMap = new Map();
  const collectPrev = (arr) => (arr || []).forEach(it => {
    if (it && it.goodsCode && it.isDanawaDirect && String(it.danawaDetailUrl || '').includes('prod.danawa.com')) {
      const prev = prevMatchMap.get(String(it.goodsCode));
      if (!prev || (it.isDeliveryIncluded && !prev.isDeliveryIncluded) || (it.qtyVerified && !prev.qtyVerified)) {
        prevMatchMap.set(String(it.goodsCode), it);
      }
    }
  });
  collectPrev(liveData.items);
  Object.values(cacheObj).forEach(c => collectPrev(c.items));
  console.log(`Preserved verified Danawa pcode mappings: ${prevMatchMap.size}`);

  const allKeys = [...new Set([...CATEGORY_PRIORITY, ...Object.keys(cacheObj)])].filter(k => cacheObj[k] || EXTRA_CATEGORY_META[k]);
  // 지마켓은 일반 Edge 브라우저(non-headless)에서만 __NEXT_DATA__를 정상 내려줌 (gmarketScraper.js 동일 방식)
  const { browser, proc, profileDir } = await launchEdge(false);
  const nowIso = new Date().toISOString();
  const todayStr = nowIso.slice(0, 10);

  let okCats = 0;
  let failCats = 0;
  let totalItems = 0;
  let newGoodsCount = 0;

  try {
    const pages = await browser.pages();
    const page = pages[0] || await browser.newPage();

    for (let i = 0; i < allKeys.length; i++) {
      const key = allKeys[i];
      const meta = cacheObj[key] || EXTRA_CATEGORY_META[key];
      const groupCode = meta.groupCode || key.split('_')[0];
      const subGroupCode = meta.subGroupCode || key.split('_')[1] || 'ALL';
      const categoryLabel = meta.categoryLabel || key;

      let targetUrl = 'https://www.gmarket.co.kr/n/best';
      const q = [];
      if (groupCode && groupCode !== 'ALL' && groupCode !== '100000000') q.push(`groupCode=${encodeURIComponent(groupCode)}`);
      if (subGroupCode && subGroupCode !== 'ALL') q.push(`subGroupCode=${encodeURIComponent(subGroupCode)}`);
      if (q.length > 0) targetUrl += '?' + q.join('&');

      try {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        let rawJsonStr = '';
        for (let attempt = 0; attempt < 15; attempt++) {
          rawJsonStr = await page.evaluate(() => {
            const el = document.getElementById('__NEXT_DATA__');
            return el ? el.textContent : '';
          }).catch(() => '');
          if (rawJsonStr && rawJsonStr.includes('"itemPage"')) break;
          await new Promise(r => setTimeout(r, 350));
        }

        if (!rawJsonStr) throw new Error('__NEXT_DATA__ 없음');
        const nextJson = JSON.parse(rawJsonStr);
        const rawItems = nextJson.props?.pageProps?.initialStates?.itemPage?.items || [];
        if (!Array.isArray(rawItems) || rawItems.length === 0) throw new Error('상품 목록 0건');

        const cleanedItems = rawItems.slice(0, 100).map((it, idx) => {
          const parsePrice = (raw) => parseInt(String(raw || '').replace(/[^0-9]/g, ''), 10) || 0;
          let realGmarketPrice = parsePrice(it.couponAppliedInfo?.couponAppliedPrice);
          if (!realGmarketPrice || realGmarketPrice <= 0) realGmarketPrice = parsePrice(it.discountPrice);
          if (!realGmarketPrice || realGmarketPrice <= 0) realGmarketPrice = parsePrice(it.price) || parsePrice(it.sellPrice) || 0;

          let url = it.linkUrl || `https://item.gmarket.co.kr/Item?goodscode=${it.goodsCode}`;
          if (url.startsWith('//')) url = 'https:' + url;

          const name = (it.goodsName || '').trim();
          const prevMatch = prevMatchMap.get(String(it.goodsCode));
          if (!prevMatch) newGoodsCount++;

          const cleanKw = enrichKeywordWithCount(name, deriveCleanKeyword(name));
          const category = (categoryLabel && categoryLabel !== '전체 베스트 100위')
            ? categoryLabel.split('>')[0].trim()
            : (typeof classifyGmarketItem === 'function' ? classifyGmarketItem(name, '') : '생활/주방');

          const danawaSearchUrl = `https://search.danawa.com/dsearch.php?query=${encodeURIComponent(cleanKw)}&addDelivery=Y`;
          const hasValidPrev = Boolean(prevMatch && prevMatch.isDanawaDirect && String(prevMatch.danawaDetailUrl || '').includes('prod.danawa.com') && !isDanawaH1QtyMismatch(cleanKw, prevMatch.sourcingTitle, name, realGmarketPrice, prevMatch.danawaPrice));

          let danawaDetailUrl = hasValidPrev ? prevMatch.danawaDetailUrl : danawaSearchUrl;
          if (danawaDetailUrl.includes('prod.danawa.com/info/') && !danawaDetailUrl.includes('deliveryYN=')) {
            danawaDetailUrl += (danawaDetailUrl.includes('?') ? '&' : '?') + 'deliveryYN=Y';
          }
          const danawaPrice = hasValidPrev ? prevMatch.danawaPrice : realGmarketPrice;
          const margin = realGmarketPrice - danawaPrice;
          const marginRate = realGmarketPrice > 0 ? parseFloat(((margin / realGmarketPrice) * 100).toFixed(1)) : 0;

          return {
            rank: idx + 1,
            goodsCode: String(it.goodsCode),
            name,
            cleanKeyword: cleanKw,
            category,
            groupCode,
            subGroupCode,
            categoryPath: categoryLabel,
            badge: idx < 3 ? `HOT ${idx + 1}위` : (idx < 10 ? 'TOP 10' : '인기'),
            gmarketPrice: realGmarketPrice,
            gmarketUrl: url,
            danawaPrice,
            lowestPrice: danawaPrice,
            danawaSearchUrl,
            danawaDetailUrl,
            danawaUrl: danawaDetailUrl,
            lowestUrl: danawaDetailUrl,
            lowestPlatform: hasValidPrev && danawaPrice < realGmarketPrice ? '다나와' : '지마켓단독',
            sourcingTitle: hasValidPrev ? (prevMatch.sourcingTitle || '') : '',
            margin,
            marginRate,
            isDirectMatch: hasValidPrev,
            isDanawaDirect: hasValidPrev,
            qtyVerified: hasValidPrev ? Boolean(prevMatch.qtyVerified) : false,
            isDeliveryIncluded: hasValidPrev ? Boolean(prevMatch.isDeliveryIncluded && String(prevMatch.collectedAt || '').startsWith(todayStr)) : false,
            isCardDiscountApplied: hasValidPrev ? Boolean(prevMatch.isCardDiscountApplied) : false,
            bestMallName: hasValidPrev ? (prevMatch.bestMallName || '') : '',
            cardDiscountLabel: hasValidPrev ? (prevMatch.cardDiscountLabel || '') : '',
            shippingText: hasValidPrev ? (prevMatch.shippingText || '배송비포함') : '',
            imageUrl: it.imageUrl ? (it.imageUrl.startsWith('//') ? 'https:' + it.imageUrl : it.imageUrl) : '',
            deliveryFee: it.deliveryFee || 0,
            gmarketUpdatedAt: nowIso,
            collectedAt: hasValidPrev ? (prevMatch.collectedAt || '') : ''
          };
        });

        const updatedCat = {
          updatedAt: nowIso,
          categoryLabel,
          groupCode,
          subGroupCode,
          totalCount: cleanedItems.length,
          items: cleanedItems
        };
        cacheObj[key] = updatedCat;
        if (key === '100000000_ALL') {
          fs.writeFileSync(LIVE_JSON_PATH, JSON.stringify(updatedCat, null, 2), 'utf8');
        }
        okCats++;
        totalItems += cleanedItems.length;
        console.log(`[${i + 1}/${allKeys.length}] ✅ ${categoryLabel} (${cleanedItems.length}건) 오늘 순위·판매가 갱신 완료`);
      } catch (err) {
        failCats++;
        console.warn(`[${i + 1}/${allKeys.length}] ⚠️ ${categoryLabel} 실패: ${err.message}`);
      }
      await new Promise(r => setTimeout(r, 250));
    }

    // 33개 공식 카테고리 캐시로부터 goodsCode -> 공식 대분류 맵 구축 후 전체 베스트 100위(100000000_ALL) 카테고리 100% 정밀 보정!
    const officialCatMap = new Map();
    Object.entries(cacheObj).forEach(([k, v]) => {
      if (k === '100000000_ALL' || !v || !Array.isArray(v.items)) return;
      const topCat = String(v.categoryLabel || '').split('>')[0].trim();
      if (!topCat) return;
      v.items.forEach(item => {
        if (item && item.goodsCode && !officialCatMap.has(String(item.goodsCode))) {
          officialCatMap.set(String(item.goodsCode), topCat);
        }
      });
    });
    if (cacheObj['100000000_ALL'] && Array.isArray(cacheObj['100000000_ALL'].items)) {
      cacheObj['100000000_ALL'].items = cacheObj['100000000_ALL'].items.map(item => ({
        ...item,
        category: officialCatMap.get(String(item.goodsCode)) || classifyGmarketItem(item.name, '')
      }));
      fs.writeFileSync(LIVE_JSON_PATH, JSON.stringify(cacheObj['100000000_ALL'], null, 2), 'utf8');
    }

    fs.writeFileSync(CACHE_JSON_PATH, JSON.stringify(cacheObj, null, 2), 'utf8');
    console.log(`\n🎉 [1단계 지마켓 ${allKeys.length}개 카테고리 최신화 완료] 성공:${okCats}/${allKeys.length} 실패:${failCats} | 총 상품:${totalItems}건 | 신규 미매칭:${newGoodsCount}건`);
  } finally {
    await browser.close().catch(() => {});
    try { proc.kill(); } catch (e) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
  }
}

// =========================================================
// 2단계: 전체 카테고리 오늘 기준 다나와 실시간 [배송비포함 ON + 카드할인 ON] 최저가 & 신규상품 매칭
// =========================================================
async function fetchFastDetailAndH1(pcode, browser) {
  let page = null;
  try {
    page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
    await page.setRequestInterception(true);
    page.on('request', req => {
      const t = req.resourceType();
      if (t === 'image' || t === 'font' || t === 'media') req.abort().catch(() => {});
      else req.continue().catch(() => {});
    });
    const detailUrl = `https://prod.danawa.com/info/?pcode=${pcode}&deliveryYN=Y`;
    await page.goto(detailUrl, { waitUntil: 'domcontentloaded', timeout: 14000 }).catch(() => {});
    await page.waitForSelector('li[data-testid="ProductPriceInfo-shop-row-0"]', { timeout: 6500 }).catch(() => {});
    // React 하이드레이션 안정화 대기
    await new Promise(r => setTimeout(r, 350));

    // 1. 배송비 포함 ON 확실히 보장 (aria-checked === 'true' 될 때까지 최대 3회 클릭)
    for (let tryD = 0; tryD < 3; tryD++) {
      const stateD = await page.evaluate(() => {
        const el = document.querySelector('button[data-testid="ProductPriceInfo-delivery-toggle"]');
        return el ? el.getAttribute('aria-checked') : 'none';
      });
      if (stateD === 'true' || stateD === 'none') break;
      const dBtn = await page.$('button[data-testid="ProductPriceInfo-delivery-toggle"]');
      if (dBtn) await dBtn.click().catch(() => {});
      await new Promise(r => setTimeout(r, 450));
    }

    // 2. 카드할인 ON 확실히 보장 + 실제 가격표(row-0) 갱신 완료까지 스마트 대기!
    const beforeCardRowText = await page.evaluate(() => {
      const r = document.querySelector('li[data-testid="ProductPriceInfo-shop-row-0"]');
      return r ? (r.innerText || '').replace(/\s+/g, ' ').trim() : '';
    });

    let cardClicked = false;
    for (let tryC = 0; tryC < 3; tryC++) {
      const stateC = await page.evaluate(() => {
        const el = document.querySelector('button[data-testid="ProductPriceInfo-card-toggle"]');
        return el ? el.getAttribute('aria-checked') : 'none';
      });
      if (stateC === 'true' || stateC === 'none') break;
      const cBtn = await page.$('button[data-testid="ProductPriceInfo-card-toggle"]');
      if (cBtn) {
        await cBtn.click().catch(() => {});
        cardClicked = true;
      }
      await new Promise(r => setTimeout(r, 450));
    }

    if (cardClicked) {
      // 카드할인 API 응답이 DOM(row-0)에 반영될 때까지 최대 2.2초 스마트 대기 (변경 즉시 통과!)
      await page.waitForFunction((prevTxt) => {
        const r = document.querySelector('li[data-testid="ProductPriceInfo-shop-row-0"]');
        if (!r) return false;
        const cur = (r.innerText || '').replace(/\s+/g, ' ').trim();
        return cur.length > 0 && cur !== prevTxt;
      }, { timeout: 2200 }, beforeCardRowText).catch(() => {});
      await new Promise(r => setTimeout(r, 200));
    }

    const res = await page.evaluate(() => {
      const titleText = document.title || '';
      if (/Access Denied|접근이 거부/i.test(titleText)) return { blocked: true, h1: '', price: 0 };
      const h1El = document.querySelector('h1, .prod_tit, .top_summary h3');
      const h1 = (h1El && h1El.textContent ? h1El.textContent : titleText).replace(/상품비교|: 다나와 가격비교/g, '').replace(/\s+/g, ' ').trim();
      const row = document.querySelector('li[data-testid="ProductPriceInfo-shop-row-0"]');
      if (!row) return { h1, price: 0 };
      const text = (row.innerText || '').replace(/\s+/g, ' ').trim();
      const priceMatch = text.match(/([0-9,]{4,})\s*원/);
      const img = row.querySelector('img[alt]');
      let mallName = img ? (img.getAttribute('alt') || '').trim() : '';
      if (!mallName) {
        const mHit = text.match(/(롯데ON|G마켓|옥션|11번가|SSG\.COM|SSG닷컴|쿠팡|네이버|GS샵|현대Hmall|CJ온스타일|NS홈쇼핑|롯데홈쇼핑|홈앤쇼핑|공영쇼핑|이마트몰|홈플러스|신세계몰|하이마트|카카오|오늘의집|알리익스프레스|코스트코)/);
        if (mHit) mallName = mHit[1];
      }
      const spans = [...row.querySelectorAll('span')].map(s => (s.textContent || '').trim()).filter(Boolean);
      let cardLabel = spans.find(t => /카드|페이|포인트|멤버십|할인|스마일|와우|신세계|롯데|삼성|현대|국민|신한|우리|하나|농협|비씨|BC|NH|KB/i.test(t) && !t.includes('원') && !t.includes('배송') && t !== '최저가' && t !== mallName) || '';
      if (!cardLabel) {
        const cHit = text.match(/((?:KB국민|NH농협|신한|삼성|현대|롯데|우리|하나|BC|비씨|IBK기업|씨티|카카오뱅크|토스|스마일|네이버페이|카카오페이)[가-힣A-Za-z]*카드|[가-힣A-Za-z]+카드)/);
        if (cHit) cardLabel = cHit[1];
      }
      const shipLabel = spans.find(t => t.includes('무료배송') || t.includes('배송비')) || (text.includes('무료배송') ? '무료배송' : '배송비포함');
      return {
        h1,
        price: priceMatch ? parseInt(priceMatch[1].replace(/,/g, ''), 10) : 0,
        mallName,
        cardDiscountLabel: cardLabel,
        shippingText: shipLabel
      };
    });

    if (res && res.blocked) return { blocked: true };

    if (res && res.price >= 1000) {
      return {
        pcode,
        h1: res.h1,
        lowestPrice: res.price,
        bestMallName: res.mallName || '',
        cardDiscountLabel: res.cardDiscountLabel || '',
        shippingText: res.shippingText || '배송비포함',
        isDeliveryIncluded: true,
        isCardDiscountApplied: Boolean(res.cardDiscountLabel),
        url: detailUrl
      };
    }
    return null;
  } catch (e) {
    return null;
  } finally {
    if (page) try { await page.close(); } catch (e) {}
  }
}

async function searchCorrectPcodeViaBrowser(query, gPrice, browser) {
  let page = null;
  try {
    page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
    await page.setRequestInterception(true);
    page.on('request', req => {
      const t = req.resourceType();
      if (t === 'image' || t === 'font' || t === 'media' || t === 'stylesheet') req.abort().catch(() => {});
      else req.continue().catch(() => {});
    });
    const url = `https://search.danawa.com/dsearch.php?query=${encodeURIComponent(query)}&addDelivery=Y`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
    await page.waitForSelector('li[data-product-seq], li.prod_item', { timeout: 4000 }).catch(() => {});

    const pageTitle = await page.title().catch(() => '');
    if (/Access Denied|접근이 거부/i.test(pageTitle)) {
      return { blocked: true };
    }

    const candidates = await page.evaluate(() => {
      const lis = [...document.querySelectorAll('li[data-product-seq], li.prod_item')].slice(0, 4);
      return lis.map(li => {
        const aTags = [...li.querySelectorAll('a[href*="pcode="]')];
        let title = '';
        const optMap = new Map();
        for (const a of aTags) {
          const href = a.getAttribute('href') || '';
          const pm = href.match(/pcode=(\d+)/);
          if (!pm) continue;
          const pc = pm[1];
          const txt = (a.textContent || '').replace(/\s+/g, ' ').trim();
          if (!title && txt.length > 5 && !txt.includes('이미지 보기') && !/^[0-9,]+원/.test(txt) && !txt.includes('리뷰수')) {
            title = txt;
          }
          const entry = optMap.get(pc) || { pcode: pc, label: '', price: 0 };
          const priceM = txt.match(/([0-9,]{4,})\s*원/);
          if (priceM && !txt.includes('/1')) {
            const pVal = parseInt(priceM[1].replace(/,/g, ''), 10);
            if (pVal >= 1000 && (!entry.price || pVal < entry.price)) entry.price = pVal;
          }
          const rowTxt = (a.closest('li, div, tr, dd') || a.parentElement)?.textContent?.replace(/\s+/g, ' ').trim() || '';
          const qtyM = rowTxt.match(/(?:^|\s)(\d+\s*(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통))(?:[\s/(\d]|$)/);
          if (qtyM && !entry.label) entry.label = qtyM[1].replace(/\s+/g, '');
          optMap.set(pc, entry);
        }
        return { title, options: [...optMap.values()].filter(o => o.price >= 1000) };
      }).filter(c => c.options.length > 0);
    });

    if (candidates.length === 0) return null;
    const targetQty = extractTargetPackQty(query);

    for (const c of candidates) {
      if (targetQty) {
        const exactOpt = c.options.find(o => {
          if (!o.label) return false;
          const m = o.label.match(/^(\d+)(.+)$/);
          return m && parseInt(m[1], 10) === targetQty.n && sameUnitGroup(normUnit(m[2]), targetQty.u);
        });
        if (exactOpt) return { pcode: exactOpt.pcode, title: c.title };
      }
    }
    for (const c of candidates) {
      if (isDanawaH1QtyMismatch(query, c.title)) continue;
      const close = c.options.filter(o => o.price >= gPrice * 0.75 && o.price <= gPrice * 1.45);
      if (close.length > 0) {
        close.sort((a, b) => Math.abs(a.price - gPrice) - Math.abs(b.price - gPrice));
        return { pcode: close[0].pcode, title: c.title };
      }
    }
    return null;
  } catch (e) {
    return null;
  } finally {
    if (page) try { await page.close(); } catch (e) {}
  }
}

async function runDanawaRefresh(scope = 'all') {
  const cacheObj = JSON.parse(fs.readFileSync(CACHE_JSON_PATH, 'utf8'));
  const liveData = JSON.parse(fs.readFileSync(LIVE_JSON_PATH, 'utf8'));
  const todayStr = new Date().toISOString().slice(0, 10);

  const DONE_CORE6 = new Set([
    '100000000_ALL',
    '100000005_ALL', '100000005_200000037', '100000005_200000038', '100000005_200000036', '100000005_200000034'
  ]);

  const orderedKeys = [...new Set([...CATEGORY_PRIORITY, ...Object.keys(cacheObj)])].filter(k => cacheObj[k]);
  let targetKeys = orderedKeys;
  if (scope === 'core') {
    // 1차 주자(9:00): 이미 1:1 연결된 전체 상품 + 전체베스트 100위 + 핵심 3대 대분류(가공/신선/생필품)
    targetKeys = ['100000000_ALL', '100000005_ALL', '100000006_ALL', '100000007_ALL'];
  } else if (scope === 'relay') {
    // 2·3차 주자(9:40 / 10:20 이어달리기): 핵심 14개 카테고리(전체+가공5+신선4+생필품4) 중 오늘 아직 안 본 상품만 이어서 처리!
    targetKeys = orderedKeys.slice(0, 14);
  } else if (scope === 'rest') {
    targetKeys = orderedKeys.filter(k => !DONE_CORE6.has(k));
  }

  const taskMap = new Map();
  const enqueue = (it, priority = 2) => {
    if (!it || !it.goodsCode) return;
    const gc = String(it.goodsCode);
    const isToday = String(it.collectedAt || '').startsWith(todayStr);
    // 오늘 이미 확인 완료(매칭 성공 또는 검색 미매칭 확인)된 상품은 무조건 스킵 -> 이어달리기 시 남은 상품만 정확히 처리!
    if (isToday) return;
    if (scope === 'rest' && it.restSlowChecked === todayStr) return;
    const pm = String(it.danawaDetailUrl || '').match(/pcode=(\d+)/);
    const pcode = pm ? pm[1] : '';
    const effPriority = pcode ? 0 : priority;
    const prev = taskMap.get(gc);
    if (prev && prev.priority <= effPriority) return;
    taskMap.set(gc, {
      goodsCode: gc,
      name: it.name,
      kw: it.cleanKeyword || it.name,
      gPrice: it.gmarketPrice || 0,
      pcode,
      priority: effPriority
    });
  };

  // [1순위] 전체 카테고리에서 이미 1:1 매칭(pcode)된 상품 먼저 모두 큐에 등록 (빠르고 정확!)
  if (scope !== 'rest') {
    (liveData.items || []).forEach(it => { if (it && it.isDanawaDirect) enqueue(it, 0); });
    orderedKeys.forEach(k => (cacheObj[k].items || []).forEach(it => { if (it && it.isDanawaDirect) enqueue(it, 0); }));
    // [2순위] 전체 베스트 100위 신규 상품
    (liveData.items || []).forEach(it => enqueue(it, 1));
  }
  // [3순위] 대상 카테고리의 신규 상품
  targetKeys.forEach(k => (cacheObj[k].items || []).forEach(it => enqueue(it, 2)));

  const tasks = [...taskMap.values()].sort((a, b) => a.priority - b.priority);
  const maxRunMinutes = parseInt(process.env.DANAWA_MAX_MINUTES || '28', 10);
  const deadlineMs = Date.now() + maxRunMinutes * 60 * 1000;
  console.log(`[2단계 다나와 오늘(${todayStr}) 저속 안전모드 | scope=${scope} | max=${maxRunMinutes}분] 대상 고유상품: ${tasks.length}건 (1:1우선:${tasks.filter(t=>t.pcode).length}건)`);
  if (tasks.length === 0) return;

  let session = await launchEdge(true);
  const resultMap = new Map();
  const pcodeCache = new Map();

  const restartBrowserWithCooldown = async (waitSec = 30) => {
    console.log(`🧊 다나와 속도제한 감지! ${waitSec}초 쿨다운 후 새 브라우저 세션으로 재연결합니다...`);
    try { await session.browser.close(); } catch (e) {}
    try { session.proc.kill(); } catch (e) {}
    try { fs.rmSync(session.profileDir, { recursive: true, force: true }); } catch (e) {}
    await new Promise(r => setTimeout(r, waitSec * 1000));
    session = await launchEdge(true);
    console.log('🔄 새 Edge 세션 재연결 완료! 수집을 이어갑니다.');
  };

  const saveAll = () => {
    const nowIso = new Date().toISOString();
    const applyRes = (it) => {
      if (!it || !it.goodsCode || !resultMap.has(String(it.goodsCode))) return it;
      const r = resultMap.get(String(it.goodsCode));
      const gPrice = it.gmarketPrice || 0;
      const searchUrl = `https://search.danawa.com/dsearch.php?query=${encodeURIComponent(it.cleanKeyword || it.name)}&addDelivery=Y`;

      if (r.action === 'update') {
        const dPrice = r.detail.lowestPrice;
        const margin = gPrice - dPrice;
        const marginRate = gPrice > 0 ? parseFloat(((margin / gPrice) * 100).toFixed(1)) : 0;
        const detailUrl = `https://prod.danawa.com/info/?pcode=${r.detail.pcode}&deliveryYN=Y`;
        return {
          ...it,
          danawaPrice: dPrice,
          lowestPrice: dPrice,
          danawaSearchUrl: searchUrl,
          danawaDetailUrl: detailUrl,
          danawaUrl: detailUrl,
          lowestUrl: detailUrl,
          isDirectMatch: true,
          isDanawaDirect: true,
          qtyVerified: true,
          restSlowChecked: todayStr,
          sourcingTitle: r.detail.h1 || it.sourcingTitle || '',
          lowestPlatform: dPrice < gPrice ? '다나와' : '지마켓단독',
          bestMallName: r.detail.bestMallName || '',
          cardDiscountLabel: r.detail.cardDiscountLabel || '',
          shippingText: r.detail.shippingText || '배송비포함',
          isDeliveryIncluded: true,
          isCardDiscountApplied: Boolean(r.detail.isCardDiscountApplied),
          margin,
          marginRate,
          collectedAt: nowIso
        };
      } else {
        return {
          ...it,
          danawaPrice: gPrice,
          lowestPrice: gPrice,
          danawaSearchUrl: searchUrl,
          danawaDetailUrl: searchUrl,
          danawaUrl: searchUrl,
          lowestUrl: searchUrl,
          isDirectMatch: false,
          isDanawaDirect: false,
          qtyVerified: true,
          restSlowChecked: todayStr,
          sourcingTitle: '',
          lowestPlatform: '지마켓단독',
          bestMallName: '',
          cardDiscountLabel: '',
          isDeliveryIncluded: false,
          isCardDiscountApplied: false,
          margin: 0,
          marginRate: 0,
          collectedAt: nowIso
        };
      }
    };

    liveData.items = (liveData.items || []).map(applyRes);
    liveData.updatedAt = nowIso;
    fs.writeFileSync(LIVE_JSON_PATH, JSON.stringify(liveData, null, 2), 'utf8');

    Object.keys(cacheObj).forEach(k => {
      if (cacheObj[k] && Array.isArray(cacheObj[k].items)) {
        cacheObj[k].items = cacheObj[k].items.map(applyRes);
        cacheObj[k].updatedAt = nowIso;
      }
    });
    fs.writeFileSync(CACHE_JSON_PATH, JSON.stringify(cacheObj, null, 2), 'utf8');
  };

  const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise(resolve => setTimeout(() => resolve(null), ms))
  ]);

  try {
    let idx = 0;
    let done = 0;
    let updated = 0;
    let detached = 0;
    let consecutiveBlocks = 0;

    // 단일 순차 워커 + strict timeout + 자체 시간제한(타임아웃 강제취소 원천 방지!)
    while (idx < tasks.length) {
      if (Date.now() >= deadlineMs) {
        console.log(`⏰ 자체 안전 시간제한(${maxRunMinutes}분) 도달 (${done}/${tasks.length}건 완료). 지금까지 수집된 결과를 안전하게 저장하고 정상 종료합니다!`);
        break;
      }
      const t = tasks[idx++];
      let targetPcode = t.pcode;
      let detail = null;
      let wasBlocked = false;

      if (targetPcode) {
        detail = pcodeCache.has(targetPcode)
          ? pcodeCache.get(targetPcode)
          : await withTimeout(fetchFastDetailAndH1(targetPcode, session.browser), 18000);
        if (detail && detail.blocked) {
          wasBlocked = true;
          detail = null;
        } else {
          if (detail) pcodeCache.set(targetPcode, detail);
          if (detail && isDanawaH1QtyMismatch(t.kw, detail.h1, t.name, t.gPrice, detail.lowestPrice)) {
            detail = null;
            targetPcode = '';
          }
        }
      }

      if (!detail && !wasBlocked) {
        const found = await withTimeout(searchCorrectPcodeViaBrowser(t.kw, t.gPrice, session.browser), 15000);
        if (found && found.blocked) {
          wasBlocked = true;
        } else if (found && found.pcode) {
          detail = pcodeCache.has(found.pcode)
            ? pcodeCache.get(found.pcode)
            : await withTimeout(fetchFastDetailAndH1(found.pcode, session.browser), 18000);
          if (detail && detail.blocked) {
            wasBlocked = true;
            detail = null;
          } else {
            if (detail) pcodeCache.set(found.pcode, detail);
            if (detail && isDanawaH1QtyMismatch(t.kw, detail.h1, t.name, t.gPrice, detail.lowestPrice)) detail = null;
          }
        }
      }

      if (wasBlocked) {
        consecutiveBlocks++;
        if (consecutiveBlocks >= 2) {
          saveAll();
          await restartBrowserWithCooldown(35);
          consecutiveBlocks = 0;
          if (!t._retried) {
            t._retried = true;
            tasks.push(t);
          }
          continue;
        }
        done++;
        await new Promise(r => setTimeout(r, 1800));
        continue;
      }

      consecutiveBlocks = 0;

      if (detail && detail.lowestPrice >= 1000) {
        resultMap.set(t.goodsCode, { action: 'update', detail });
        updated++;
      } else {
        resultMap.set(t.goodsCode, { action: 'detach' });
        detached++;
      }

      done++;
      await new Promise(r => setTimeout(r, 500));
      if (done % 40 === 0 || done === tasks.length) {
        console.log(`Progress: ${done}/${tasks.length} | matched:${updated} searchOnly:${detached}`);
      }
      if (done % 40 === 0 && done < tasks.length) {
        saveAll();
        console.log(`💾 Checkpoint saved at ${done}/${tasks.length}`);
      }
    }

    saveAll();
    console.log(`\n🎉 [2단계 다나와 저속 안전모드 완료] matched:${updated} searchOnly:${detached} / total:${done}`);
  } finally {
    try { await session.browser.close(); } catch (e) {}
    try { session.proc.kill(); } catch (e) {}
    try { fs.rmSync(session.profileDir, { recursive: true, force: true }); } catch (e) {}
  }
}

async function main() {
  const cmd = process.argv[2] || 'gmarket';
  if (cmd === 'gmarket') {
    await runGmarketRefresh();
  } else if (cmd === 'danawa') {
    await runDanawaRefresh(process.argv[3] || 'all');
  } else if (cmd === 'full') {
    await runGmarketRefresh();
    await runDanawaRefresh('all');
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
