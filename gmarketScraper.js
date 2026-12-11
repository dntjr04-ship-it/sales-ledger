/**
 * ==============================================================================
 * 🤖 지마켓 베스트 100 초고속 자동 수집 & 분류별 캐시 엔진 (gmarketScraper.js)
 * ------------------------------------------------------------------------------
 * - 백그라운드 Edge 엔진을 웜(Warm) 상태로 유지하여 중분류/소분류 전환 시 0.5~1초 내 즉시 수집!
 * - 한 번 수집된 중분류/소분류별 100위 데이터는 gmarket_categories_cache.json 에 영구 캐싱되어
 *   탭만 클릭해도 추가 버튼 없이 즉시 100위를 보여줍니다.
 * ==============================================================================
 */

const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CACHE_FILE_PATH = path.join(__dirname, 'gmarket_categories_cache.json');
const LIVE_JSON_PATH = path.join(__dirname, 'gmarket_best100_live.json');

let sharedBrowser = null;
let sharedEdgeProcess = null;
let sharedProfileDir = null;
let sharedDebugPort = 9277;
let idleCloseTimer = null;
let scrapeLockPromise = Promise.resolve();

function resetIdleTimer() {
  if (idleCloseTimer) clearTimeout(idleCloseTimer);
  idleCloseTimer = setTimeout(async () => {
    await closeSharedBrowser();
  }, 10 * 60 * 1000); // 10분 유휴 시 자동 정리
}

async function closeSharedBrowser() {
  if (idleCloseTimer) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
  if (sharedBrowser) {
    try { await sharedBrowser.disconnect(); } catch (e) {}
    sharedBrowser = null;
  }
  if (sharedEdgeProcess) {
    try { sharedEdgeProcess.kill(); } catch (e) {}
    sharedEdgeProcess = null;
  }
  if (sharedProfileDir) {
    try { fs.rmSync(sharedProfileDir, { recursive: true, force: true }); } catch (e) {}
    sharedProfileDir = null;
  }
}

function isBrowserAlive(b) {
  if (!b) return false;
  if (typeof b.isConnected === 'function') return b.isConnected();
  return Boolean(b.connected);
}

async function getOrLaunchPage(initialUrl) {
  resetIdleTimer();
  if (isBrowserAlive(sharedBrowser)) {
    try {
      const page = await sharedBrowser.newPage();
      await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
      // 이전 불필요한 탭 정리 (새 탭 제외)
      const pages = await sharedBrowser.pages();
      for (const p of pages) {
        if (p !== page) {
          try { await p.close(); } catch (e) {}
        }
      }
      return page;
    } catch (e) {
      console.warn('웜 브라우저 재사용 실패, 새로 기동합니다:', e.message);
      await closeSharedBrowser();
    }
  }

  sharedProfileDir = path.join(os.tmpdir(), 'edge-gm-warm-' + Date.now());
  sharedDebugPort = 9250 + Math.floor(Math.random() * 40);

  sharedEdgeProcess = spawn(EDGE_PATH, [
    `--user-data-dir=${sharedProfileDir}`,
    `--remote-debugging-port=${sharedDebugPort}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1200,800',
    initialUrl
  ]);

  await new Promise(r => setTimeout(r, 3000));

  sharedBrowser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${sharedDebugPort}`,
    defaultViewport: null
  });

  const pages = await sharedBrowser.pages();
  return pages.find(p => p.url().includes('gmarket.co.kr')) || pages[0];
}

function deriveCleanKeyword(name) {
  if (!name) return '';
  let str = String(name);
  // 0. 구글 플레이 기프트카드 전용 정제
  if (str.includes('Google Play') || str.includes('구글')) {
    if (str.includes('10만원')) return '구글 플레이 기프트카드 10만원권';
    if (str.includes('5만원')) return '구글 플레이 기프트카드 5만원권';
    if (str.includes('3만원')) return '구글 플레이 기프트카드 3만원권';
  }

  // 1. 증정/사은품 꼬리표 + 판매자 관리번호(7~9자리 순수숫자 꼬리표) + 붙어있는 용량·수량 토큰(4.5G12EA, 180정2병, 5g54봉, x24팩 등) 사전 정규화
  str = str
    .replace(/(?:사은품|증정품)\s*[:：].*$/gi, ' ')
    .replace(/\+[\s가-힣0-9a-zA-Z]*(?:증정|사은품|덤)[\s]*/gi, ' ')
    // '4.5G12EA', '20g100봉', '5g54봉', '180정2병', '400T_m' 등 붙어있는 규격/단위 깔끔히 분리
    .replace(/(\d+(?:\.\d+)?)\s*(kg|g|ml|l)\s*(\d+)\s*(ea|입|개입|개|봉|팩|캔|병|정|포|캡슐)/gi, '$1$2 $3$4')
    .replace(/(\d+)\s*(정|캡슐|포|스틱)\s*(\d+)\s*(병|통|박스|개|팩)/gi, '$1$2 $3$4')
    .replace(/([가-힣])(\d+(?:\.\d+)?(?:kg|g|ml|l|입|개입|개|봉|팩|캔|병|정|포|구|롤|매|T))/gi, '$1 $2')
    .replace(/_[a-zA-Z0-9]{1,3}(?=\s|$)/g, ' ')
    // 상품명 끝이나 뒤에 붙은 7~10자리 판매자 상품번호(예: 35937497, 36301087) 제거
    .replace(/(?<![a-zA-Z0-9-])\d{7,10}(?=\s|$|\.)/g, ' ')
    .replace(/([가-힣a-zA-Z])\d{7,10}(?=\s|$|\.)/g, '$1 ')
    .replace(/^[\s]*(?:\([^)]*\)\s*)*([^()\[\]]{1,38})\)\s*(?=\S{2,})/g, (m, inner) => {
      const trimmed = inner.trim();
      if (/본사$|공식$|직영$|한정수량|타임딜|특가|할인|캐시|쿠폰|카드|무배|SET|증정|사은|오늘|단하루|만원|천원|원대|\d+~/i.test(trimmed)) {
        return ' ';
      }
      return trimmed + ' ';
    });

  // 2. 1kg+1kg, 500g+500g 등 동일 용량 더하기 패턴 감지 -> '1kg 2개'로 변환
  const plusMatch = str.match(/(\d+(?:\.\d+)?[\s]*(?:kg|g|ml|l|L))\s*\+\s*(\d+(?:\.\d+)?[\s]*(?:kg|g|ml|l|L))/i);
  let bundleMultiplier = '';
  if (plusMatch && plusMatch[1].replace(/\s+/g, '').toLowerCase() === plusMatch[2].replace(/\s+/g, '').toLowerCase()) {
    bundleMultiplier = plusMatch[1].replace(/\s+/g, '') + ' 2개';
  } else if (/(?<![0-9])1\+1(?![0-9%])/i.test(str)) {
    bundleMultiplier = '2개';
  }

  // 3. x 72입, x 24개, x 40PET 등 곱하기 수량 정규화
  const xMatch = str.match(/x\s*(\d+[\s]*(?:입|개|팩|캔|봉|병|롤|매|박스|세트|펫|PET|낱봉))/i);
  let xCount = xMatch ? xMatch[1].replace(/\s+/g, '') : '';

  // 4. 모든 용량 및 수량 스펙 추출 (소수점 용량 + 펫/PET/낱봉 포함)
  const allSpecs = [...str.matchAll(/(?<![0-9.])\d+(?:\.\d+)?[\s]*(?:kg|g|ml|l|L|T|매|롤|캔|봉|병|팩|개|구|마리|미|박스|정|포|입|P|조|세트|펫|PET|낱봉)(?![가-힣a-zA-Z])/gi)]
    .map(m => m[0].replace(/\s+/g, ''));

  // 5. 불필요한 마케팅 노이즈 및 괄호 제거
  let clean = str
    .replace(/\([^)]*(?:할인|쿠폰|카드|주문폭주|발송|당일|출고|특가|단독|행사|무배|사은|증정|옵션|마일리지|포인트|한정|세일|SALE|%)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*(?:할인|쿠폰|카드|주문폭주|발송|당일|출고|특가|단독|행사|무배|사은|증정|옵션|마일리지|포인트|한정|세일|SALE|%)[^\]]*\]/gi, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    // 남은 고아 괄호·대괄호 완전 제거
    .replace(/[()\[\]]/g, ' ');

  // '노브랜드' 보호 ('브랜드' 노이즈 제거 시 '노'로 훼손 방지!)
  clean = clean.replace(/노브랜드/g, 'NOBRANDTOKEN');

  const phraseNoise = [
    '100% 천연펄프', '특가끝나기전에', '고객감사특가', '전국무료배송', '무조건당일발송',
    '창고대방출', '생수전문배송', '홈쇼핑 방송상품', '판매자도정', '당일도정', '일반 아이스박스 포장',
    '아이스박스 포장', '박스포장', '리뷰이벤트', '네이버페이', '온에어핫딜', '패밀리박스',
    '신세계강남점', '현대홈쇼핑', '기타브랜드', '본사직영', '무료배송', '당일발송', '당일출고',
    '예약발송', '주문폭주', '앵콜행사', '신선직송', '신선집중', '최대혜택', '카드할인',
    '겨울한정', '오늘한정', '한정수량', '골라담기', '선택구매', '옵션선택', '도착보장',
    '사은품', '증정품', '모음전', '첫수확', '로얄과', '선착순', '토너포함', 'GAP획득',
    '김장용', '초특가', '업소용', '가정용', '무라벨', '무형광', '전상품', '겨울필수템',
    '대량특가', '타임딜', '단하루', '기획팩', '방송상품', '홈쇼핑', '겨울맞이SALE', '겨울맞이',
    '베스트템', '최저가', '1+1', '포인트', '시리즈', '라이브', '국내산', '프리미엄', '대용량',
    '온에어', '브랜드', '할인', '쿠폰', '특가', '행사', '단독', '증정', '공식', '정품',
    '랜덤', '핫딜', '최종', '추천', '무배', '인기', '베스트', '신상', '세일', '모음', '무조건', '본격'
  ];
  // 긴 구문부터 치환하되 한글 단어 내부를 부수지 않도록 주의
  for (const w of phraseNoise) {
    if (w.length <= 2 && /^[가-힣]+$/.test(w)) {
      // 2글자 한글 노이즈('모음', '인기', '신상', '특가', '할인', '단독', '증정', '공식', '정품', '랜덤', '핫딜', '최종', '추천', '무배', '세일', '행사', '쿠폰', '본격')는 단독 토큰일 때만 제거!
      clean = clean.replace(new RegExp('(?:^|[\\s,/|+~·:-])' + w + '(?=$|[\\s,/|+~·:-])', 'gi'), ' ');
    } else {
      clean = clean.split(w).join(' ');
    }
  }
  clean = clean.replace(/NOBRANDTOKEN/g, '노브랜드');
  clean = clean
    .replace(/\b(?:SALE|BEST|NEW|HOT|EVENT|FW|SS)\b/gi, ' ')
    .replace(/\d+(?:\.\d+)?\s*%\s*/g, ' ')
    .replace(/[,\/\|\&~\!@#\$%\^_\=\+:;'"`]/g, ' ')
    .replace(/(?:^|\s)-(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 필수 보존 품목 명사
  const coreCategoryNouns = ['치약', '칫솔', '기저귀', '물티슈', '화장지', '세제', '샴푸', '린스', '비누', '바디워시', '호빵', '라면', '햇반', '생수', '멸균우유', '치킨텐더', '빅파이', '커피', '김치', '참치', '스팸', '만두'];
  const foundNouns = coreCategoryNouns.filter(noun => str.includes(noun));

  // 핵심 함량/규격 순수 숫자 보존 판별 (예: 비타민C 1000, 콜라겐 3270, 비타민C 3000 등)
  const dosageNums = new Set();
  for (const dm of str.matchAll(/(?:비타민[A-Za-z0-9]*|비타|마그네슘|칼슘|아연|루테인|코엔자임Q?|Q10|프로폴리스|밀크씨슬|콜라겐|단백질|글루타치온|유산균|오메가)\s*(\d{2,4})(?=\s|$|\()/gi)) {
    dosageNums.add(dm[1]);
  }

  const fillerSingleWords = new Set(['의', '신', '더', '및', '외', '용', '형', 'x', 'X', '총', '초', '과', '중', '등', '각', '전', '대', '-']);
  const tokens = clean.split(' ').filter(t => t.length > 0 && !fillerSingleWords.has(t));
  const nameTokens = tokens.filter(t => {
    if (dosageNums.has(t)) return true; // 비타민C 1000 등 함량 숫자 보존!
    if (/^[xX×*]?\d+(?:\.\d+)?[\s]*(?:kg|g|ml|l|L|T|매|롤|캔|봉|병|팩|개|구|마리|미|박스|정|포|입|개입|P|조|세트|종|권|원|만원|천원|시|일|주|ea|EA|펫|PET|낱봉)?$/i.test(t)) return false;
    return true;
  });

  const unique = [...new Set(nameTokens)];
  const filteredTokens = unique.filter((t, idx) => {
    if (dosageNums.has(t)) return true;
    return !unique.some((other, oIdx) => oIdx !== idx && other.length > t.length && other.includes(t));
  });

  // 4단어까지 기본 보존하되, 마지막 단어가 '문제해결의'처럼 관형격 조사 '의'로 끝나면 5번째 단어('길잡이')까지 자연스럽게 포함!
  let takeCount = 4;
  if (filteredTokens.length > 4 && /의$/.test(filteredTokens[3]) && !/(?:주의|편의|동의|물의|상의|하의|내의|외의)$/.test(filteredTokens[3])) {
    takeCount = 5;
  }
  let baseKw = filteredTokens.slice(0, takeCount).join(' ');

  // 전자/패션 등 고유 모델코드(예: MWR-1502EF, SL-M2030W, DDR5-6000)가 4단어 밖에 있다면 브랜드명 뒤에 함께 보존
  const modelMatch = str.match(/(?<![가-힣a-zA-Z0-9])([A-Z]{2,}[0-9]*-[A-Z0-9]{3,}[A-Z0-9]*)(?![a-zA-Z0-9])/);
  if (modelMatch && !baseKw.includes(modelMatch[1]) && !/^(?:1\+1|20\+)/.test(modelMatch[1])) {
    baseKw = (baseKw + ' ' + modelMatch[1]).trim();
  }

  const coreForOpt = str
    .replace(/(?:사은품|증정품)\s*[:：].*$/gi, ' ')
    .replace(/\+[^+()\[\]]*(?:증정|사은품|덤|쇼핑백)[^+()\[\]]*/gi, ' ')
    .replace(/\([^)]*(?:골라담기|옵션|선택|증정|사은품|할인|쿠폰|카드)[^)]*\)/gi, ' ');
  const isPickChoice = /골라담기|택1|선택구매|옵션선택|중\s*택/i.test(str);
  const essentialOptionTokens = [
    '새청무쌀', '새청무', '수향미', '신동진', '삼광쌀', '고시히카리', '오대쌀', '향미쌀', '백진주', '큰공기', '작은공기',
    '특등급', '특대', '대과', '로얄과', '꿀사과', '타이벡', '노지',
    '유기농', '무항생제', '무농약', '저당', '무설탕', '무가당', '제로', '디카페인', '마일드', '다크', '오리지널',
    '순한맛', '매운맛', '얼큰한맛', '고소한맛', '구수한맛', '호두맛', '초코', '딸기', '바닐라', '라임', '레몬',
    '캡형', '리필', '드럼', '실내건조', '무향', '플러스', '트리플', '미니', '키즈', '시니어'
  ];
  if (/(?:^|\s|\()특(?=\s|\)|$)/.test(coreForOpt) && !/(?:^|\s)특(?=\s|$)/.test(baseKw)) {
    const afterTeuk = coreForOpt.match(/(?:^|\s|\()특\s+([가-힣a-zA-Z0-9]{2,})/);
    if (afterTeuk && baseKw.includes(afterTeuk[1])) {
      baseKw = baseKw.replace(afterTeuk[1], '특 ' + afterTeuk[1]);
    } else {
      baseKw += ' 특';
    }
  }
  if (!isPickChoice) {
    let addedOpts = 0;
    for (const opt of essentialOptionTokens) {
      if (addedOpts >= 2) break;
      if (coreForOpt.includes(opt) && !baseKw.includes(opt)) {
        if (opt === '새청무' && baseKw.includes('새청무쌀')) continue;
        if ((opt === '초코' || opt === '딸기' || opt === '라임' || opt === '레몬' || opt === '제로' || opt === '미니' || opt === '플러스') && !new RegExp('(?:^|\\s|/|\\()' + opt).test(coreForOpt)) continue;
        baseKw += ' ' + opt;
        addedOpts++;
      }
    }
  }

  foundNouns.forEach(noun => {
    if (!baseKw.includes(noun)) {
      baseKw += ' ' + noun;
    }
  });

  // 스펙 결합
  let finalSpecs = [];
  if (bundleMultiplier) {
    finalSpecs.push(bundleMultiplier);
  } else {
    const vol = allSpecs.find(s => /\d+(?:\.\d+)?[\s]*(?:kg|g|ml|l|L|T)/i.test(s));
    if (vol) finalSpecs.push(vol);

    if (xCount) {
      finalSpecs.push(xCount);
    } else {
      const qtyList = allSpecs.filter(s => /\d+[\s]*(?:매|롤|캔|봉|병|팩|개|구|마리|미|박스|정|포|입|P|조|세트|펫|PET|낱봉)/i.test(s));
      if (qtyList.length >= 2) {
        finalSpecs.push(qtyList[qtyList.length - 2]);
        finalSpecs.push(qtyList[qtyList.length - 1]);
      } else if (qtyList.length === 1) {
        finalSpecs.push(qtyList[0]);
      }
    }
  }

  let res = baseKw;
  finalSpecs.forEach(s => {
    if (!res.includes(s)) res += ' ' + s;
  });

  const baseResult = res.replace(/\s+/g, ' ').trim() || str.substring(0, 20);
  return enrichKeywordWithCount(name, baseResult);
}

function enrichKeywordWithCount(name, oldKw) {
  let kw = String(oldKw || '').trim();
  if (!name) return kw;

  const normUnit = (u) => {
    if (!u) return '개';
    const low = String(u).trim();
    if (low === '개입') return '개';
    if (/^ea$/i.test(low)) return '개';
    if (/^t$/i.test(low)) return 'T';
    if (/^p$/i.test(low)) return 'P';
    if (/^box$/i.test(low)) return '박스';
    return low;
  };
  const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const FINE_UNITS = new Set(['개', '입', '팩', '봉', '캔', '병', '롤', '매', '구', '포', '정', '캡슐', '스틱', 'T', '마리', '미', 'P', '조', '알', '장']);
  const PACK_UNITS = new Set(['박스', '세트', '판', '통', '묶음', '번들', '곽']);

  const coreName = String(name || '')
    .replace(/(?:사은품|증정품)\s*[:：].*$/gi, ' ')
    .replace(/\+\s*(?:네이버페이|N\s*pay|포인트|적립|쿠폰|사은품|추가특전|쇼핑백|증정|리뷰)[^+()\[\]]*/gi, ' ')
    .replace(/\+[^+()\[\]]*(?:증정|사은품|덤|무료|특전|쇼핑백)[^+()\[\]]*/gi, ' ')
    .replace(/\([^)]*(?:할인|쿠폰|카드|증정|사은품|덤|리뷰|배송|적립|혜택|사용기한|유통기한|네이버페이|N\s*pay|특가|단독|행사)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*(?:할인|쿠폰|카드|증정|사은품|덤|리뷰|배송|적립|혜택|사용기한|유통기한|네이버페이|N\s*pay|특가|단독|행사)[^\]]*\]/gi, ' ');

  const gaewolMatches = [...name.matchAll(/(\d+)\s*개월/g)];
  for (const gm of gaewolMatches) {
    const n = gm[1];
    const hasRealNCount = new RegExp('(?<!\\d)' + n + '\\s*개(?!월)').test(coreName);
    if (!hasRealNCount) {
      kw = kw.replace(new RegExp('(?:^|\\s)' + n + '개(?=\\s|$)', 'g'), ' ').replace(/\s+/g, ' ').trim();
    }
  }

  const decVol = coreName.match(/(?<![가-힣a-zA-Z0-9.])(\d+\.\d+)\s*(kg|g|ml|l|L)(?![가-힣a-zA-Z])/i);
  if (decVol) {
    const fullVol = decVol[1] + decVol[2];
    const brokenVol = decVol[1].split('.')[1] + decVol[2];
    if (!kw.toLowerCase().includes(fullVol.toLowerCase()) && kw.toLowerCase().includes(brokenVol.toLowerCase())) {
      kw = kw.replace(new RegExp('(?<![0-9.])' + escapeRegExp(brokenVol), 'i'), fullVol);
    }
  }

  const kwHasVol = /\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L)(?![가-힣a-zA-Z])/i.test(kw);
  if (!kwHasVol) {
    const vols = [...coreName.matchAll(/(?<![가-힣a-zA-Z0-9.])(\d+(?:\.\d+)?)\s*(kg|g|ml|l|L)(?![가-힣a-zA-Z])/gi)]
      .map(m => m[1] + m[2]);
    if (vols.length > 0) {
      kw = (kw + ' ' + vols[0]).replace(/\s+/g, ' ').trim();
    }
  }

  let plusExpr = '';
  const parenMatches = [...coreName.matchAll(/\(([^()]*\+[^()]*)\)/g)];
  for (const pm of parenMatches) {
    const inner = pm[1].trim();
    if (!inner || inner.length > 42) continue;
    if (/(?:할인|쿠폰|카드|증정|사은품|덤|배송|적립|골라담기|선택|분리배송|외\s*\d|개월|무배|즉시|%|원|천원|만원)/i.test(inner)) continue;
    const normalized = inner.replace(/\s*\+\s*/g, '+').replace(/\s+/g, ' ').trim();
    if (/\d+\s*(?:kg|g|ml|l|L|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알|장)?\s*\+\s*[가-힣a-zA-Z0-9.]+/i.test(normalized)) {
      plusExpr = normalized;
      break;
    }
  }
  if (!plusExpr) {
    const itemPlusRe = /([가-힣][가-힣a-zA-Z0-9]*\s*\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알)(?:\s*\+\s*[가-힣][가-힣a-zA-Z0-9]*\s*\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알))+)/gi;
    const ipm = coreName.match(itemPlusRe);
    if (ipm && ipm[0].length <= 45) {
      const cand = ipm[0].replace(/\s*\+\s*/g, '+').replace(/\s+/g, ' ').trim();
      // '개입 3개+주방세제 500ml'처럼 단위명으로 시작하는 깨진 패턴 제외!
      if (!/^(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|박스|세트|판|통)\s*\d/.test(cand)) {
        plusExpr = cand;
      }
    }
  }
  if (!plusExpr) {
    const specPlusRe = /(?<![가-힣a-zA-Z0-9.])(\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알)(?:\s*\+\s*\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알))+)(?![가-힣%])/gi;
    const spm = coreName.match(specPlusRe);
    if (spm) plusExpr = spm[0].replace(/\s*\+\s*/g, '+').replace(/\s+/g, '');
  }
  if (!plusExpr) {
    // 20+20%, 30+10% 같은 할인율 제외: 뒤에 %가 붙거나 10 이상+10 이상 숫자조합은 할인율로 간주!
    const numPlusRe = /(?<![가-힣a-zA-Z0-9.])(\d+(?:\s*\+\s*\d+)+(?:팩|개|입|봉|병|캔|박스|세트)?)(?![가-힣a-zA-Z0-9.%])/g;
    const npm = coreName.match(numPlusRe);
    if (npm) {
      const cleaned = npm[0].replace(/\s+/g, '');
      const numsOnly = cleaned.split('+').map(x => parseInt(x, 10));
      const isDiscountRate = numsOnly.every(n => !isNaN(n) && n >= 10) && !/(?:팩|개|입|봉|병|캔|박스|세트)$/.test(cleaned);
      if (!isDiscountRate) plusExpr = cleaned;
    }
  }

  const dedupFinal = (s) => {
    let out = String(s || '')
      .replace(/(\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L))\s*[xX\*×]\s*(\d+)/gi, '$1 $2')
      .replace(/[()\[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const parts = out.split(' ').filter(Boolean);
    const dedup = [];
    const seenSpec = new Set();
    for (const tok of parts) {
      const low = tok.toLowerCase();
      if (dedup.length > 0 && dedup[dedup.length - 1].toLowerCase() === low) continue;
      if (/^\d+(?:\.\d+)?(?:kg|g|ml|l|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|t|박스|세트|판|통|마리|미|알|개월분|개월)$/i.test(tok)) {
        if (seenSpec.has(low)) continue;
        seenSpec.add(low);
      }
      dedup.push(tok);
    }
    return dedup.join(' ').trim();
  };

  if (plusExpr) {
    if (!kw.includes('+')) {
      if (/^1\+1(?:\+1)*$/.test(plusExpr) && !/(?<!\d)2\s*개(?!월)/.test(coreName)) {
        kw = kw.replace(/(?:^|\s)2개(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
      }
      const sameVolPlus = plusExpr.match(/^(\d+(?:\.\d+)?(?:kg|g|ml|l|L))\+\1$/i);
      if (sameVolPlus) {
        kw = kw.replace(new RegExp('(?:^|\\s)' + escapeRegExp(sameVolPlus[1]) + '\\s+2개(?=\\s|$)', 'gi'), ' ');
        kw = kw.replace(new RegExp('(?:^|\\s)' + escapeRegExp(sameVolPlus[1]) + '(?=\\s|$)', 'gi'), ' ');
      }
      const volPlusParts = plusExpr.split('+').filter(p => /^\d+(?:\.\d+)?(?:kg|g|ml|l|L)$/i.test(p));
      if (volPlusParts.length >= 2) {
        volPlusParts.forEach(vp => {
          kw = kw.replace(new RegExp('(?:^|\\s)' + escapeRegExp(vp) + '(?=\\s|$)', 'gi'), ' ');
        });
      }
      const qtyParts = [...plusExpr.matchAll(/(\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T)/gi)];
      if (qtyParts.length >= 2) {
        const units = new Set(qtyParts.map(p => normUnit(p[2])));
        qtyParts.forEach(p => {
          const partTok = p[1] + normUnit(p[2]);
          kw = kw.replace(new RegExp('(?:^|\\s)' + escapeRegExp(partTok) + '(?=\\s|$)', 'gi'), ' ');
        });
        if (units.size === 1) {
          const sumVal = qtyParts.reduce((a, p) => a + parseInt(p[1], 10), 0);
          const u = normUnit(qtyParts[0][2]);
          kw = kw.replace(new RegExp('(?:^|\\s)' + sumVal + escapeRegExp(u) + '(?=\\s|$)', 'gi'), ' ');
        }
      }
      const plusWords = plusExpr.split('+').map(s => s.trim()).filter(Boolean);
      const isItemPlus = plusWords.length >= 2 && plusWords.every(w => /[가-힣]/.test(w) && /\d+/.test(w));
      if (isItemPlus) {
        let candidate = kw;
        plusWords.forEach(pw => {
          candidate = candidate.replace(new RegExp('(?:^|\\s)' + escapeRegExp(pw) + '(?=\\s|$)', 'gi'), ' ');
          const wordOnly = pw.replace(/\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T).*/i, '').trim();
          if (wordOnly.length >= 2) {
            candidate = candidate.replace(new RegExp('(?:^|\\s)' + escapeRegExp(wordOnly) + '(?=\\s|$)', 'gi'), ' ');
          }
          // 용량 단위 중복 제거 (예: '200g 꽃등심 200g+삼각로스 200g' -> 앞 200g 제거)
          const volOnly = pw.match(/\d+(?:\.\d+)?(?:kg|g|ml|l|L)/i);
          if (volOnly) {
            candidate = candidate.replace(new RegExp('(?:^|\\s)' + escapeRegExp(volOnly[0]) + '(?=\\s|$)', 'gi'), ' ');
          }
        });
        candidate = candidate.replace(/\s+/g, ' ').trim();
        if (!candidate) {
          kw = plusExpr;
        } else if (/^\d+\s*(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트)$/i.test(candidate)) {
          kw = plusExpr + ' ' + candidate;
        } else {
          kw = candidate + ' ' + plusExpr;
        }
      } else {
        kw = (kw + ' ' + plusExpr).replace(/\s+/g, ' ').trim();
      }
    }
    const extraQty = [...coreName.replace(plusExpr, ' ').matchAll(/(?<![가-힣a-zA-Z0-9.+])(\d+)\s*(개|병|박스|팩|세트|통)(?!월|[가-힣])/gi)];
    if (extraQty.length > 0 && /^(?:\d+(?:\.\d+)?(?:kg|g|ml|l|L)\+)+/i.test(plusExpr)) {
      const qTok = extraQty[0][1] + extraQty[0][2];
      if (!new RegExp('(?<!\\d)' + extraQty[0][1] + '(?!\\d)').test(kw)) {
        kw = kw.replace(/(?:^|\s)2개(?=\s|$)/g, ' ');
        kw = (kw + ' ' + qTok).replace(/\s+/g, ' ').trim();
      }
    }
    return dedupFinal(kw);
  }

  let rec = null;

  const totalMatches = [];
  const totalRe = /총\s*(?:(\d+(?:\.\d+)?)\s*(박스|세트|판|통|팩)(?![가-힣])\s*)?(\d+(?:\.\d+)?)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알|kg|g|ml|l|L)(?![가-힣])/gi;
  let m;
  while ((m = totalRe.exec(coreName)) !== null) {
    if (m[1] && m[2]) {
      totalMatches.push({ num: Number(m[1]), unit: normUnit(m[2]), raw: m[1] + normUnit(m[2]) });
    }
    totalMatches.push({ num: Number(m[3]), unit: normUnit(m[4]), raw: m[3] + normUnit(m[4]) });
  }
  const totalCountOnly = totalMatches.filter(x => !/^(kg|g|ml|l)$/i.test(x.unit));
  if (totalCountOnly.length > 0) {
    const fine = totalCountOnly.find(x => FINE_UNITS.has(x.unit));
    const best = fine || totalCountOnly[totalCountOnly.length - 1];
    rec = { type: 'total', token: best.raw, num: best.num, unit: best.unit };
  }

  if (!rec) {
    const multRe = /(?<![가-힣0-9.])(\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|알)(?![가-힣])\s*\)?\s*[xX\*×]\s*(\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|박스|box|세트|판|통|묶음|번들)?(?![가-힣])/i;
    const mm = coreName.match(multRe);
    if (mm) {
      const a = parseInt(mm[1], 10);
      const u1 = normUnit(mm[2]);
      const b = parseInt(mm[3], 10);
      const u2 = mm[4] ? normUnit(mm[4]) : '개';
      if (b === 1) {
        rec = { type: 'mult1', token: a + u1, num: a, unit: u1 };
      } else if (u1 === '정' || u1 === '캡슐') {
        rec = { type: 'multKeep', token: a + u1 + ' ' + b + u2, num: a * b, unit: u1 };
      } else if (a * b <= 1000) {
        rec = { type: 'multTotal', token: (a * b) + u1, num: a * b, unit: u1 };
      }
    }
  }

  if (!rec) {
    const pairRe = /(?<![가-힣0-9.])(\d+)\s*(캡슐|정|포|스틱|병|개입|개|입|팩|봉|캔|롤|매|구|T|알)(?![가-힣])\s+(\d+)\s*(박스|box|통|개|팩|세트|판)(?![가-힣])/i;
    const pm = coreName.match(pairRe);
    if (pm) {
      const a = parseInt(pm[1], 10);
      const u1 = normUnit(pm[2]);
      const b = parseInt(pm[3], 10);
      const u2 = normUnit(pm[4]);
      if (u1 === '캡슐' || u1 === '정' || u1 === '포' || u1 === '스틱') {
        rec = {
          type: 'pairKeep',
          token: b === 1 && u2 === '개' ? (a + u1) : (a + u1 + ' ' + b + u2),
          num: a,
          unit: u1,
          rightTok: b + u2
        };
      }
    }
  }

  if (!rec) {
    const allFine = [...coreName.matchAll(/(?<![가-힣a-zA-Z0-9.])(\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|알|마리|미)(?![가-힣])/gi)]
      .filter(x => !(x[2] === '개' && coreName.slice(x.index + x[0].length, x.index + x[0].length + 1) === '월'))
      .map(x => ({ num: parseInt(x[1], 10), unit: normUnit(x[2]), raw: x[1] + normUnit(x[2]) }));

    if (allFine.length > 0) {
      allFine.sort((x, y) => y.num - x.num);
      const top = allFine[0];
      const hasTopNum = new RegExp('(?<!\\d)' + top.num + '(?!\\d)').test(kw);
      if (!hasTopNum) {
        rec = { type: 'topFine', token: top.raw, num: top.num, unit: top.unit };
      }
    }
  }

  if (!rec) {
    const allPack = [...coreName.matchAll(/(?<![가-힣a-zA-Z0-9.])(\d+)\s*(박스|세트|판|통)(?![가-힣])/gi)]
      .map(x => ({ num: parseInt(x[1], 10), unit: normUnit(x[2]), raw: x[1] + normUnit(x[2]) }));
    const kwHasAnyCount = /\d+\s*(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알|개월분|개월)(?![가-힣])/i.test(kw);
    if (allPack.length > 0 && !kwHasAnyCount) {
      rec = { type: 'simple', token: allPack[0].raw, num: allPack[0].num, unit: allPack[0].unit };
    } else if (!kwHasAnyCount) {
      const monthOnly = name.match(/(?<![가-힣a-zA-Z0-9.])(\d+)\s*(개월분|개월)(?![가-힣])/);
      if (monthOnly) {
        rec = { type: 'simple', token: monthOnly[1] + monthOnly[2], num: parseInt(monthOnly[1], 10), unit: monthOnly[2] };
      }
    }
  }

  const finalizeKw = (s) => {
    let out = String(s || '')
      .replace(/(\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L))\s*[xX\*×]\s*(\d+)/gi, '$1 $2')
      .replace(/(?:^|\s)[xX×*](\d+(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|펫|PET))/gi, ' $1')
      .replace(/(?:^|\s)총(\d+(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|펫|PET))/gi, ' $1')
      .replace(/\s+/g, ' ')
      .trim();
    const parts = out.split(' ').filter(Boolean);
    const dedup = [];
    const seenSpec = new Set();
    for (const tok of parts) {
      const low = tok.toLowerCase();
      if (dedup.length > 0 && dedup[dedup.length - 1].toLowerCase() === low) continue;
      if (/^\d+(?:\.\d+)?(?:kg|g|ml|l|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|t|박스|세트|판|통|마리|미|알|개월분|개월)$/i.test(tok)) {
        if (seenSpec.has(low)) continue;
        seenSpec.add(low);
      }
      dedup.push(tok);
    }
    return dedup.join(' ').trim();
  };

  if (!rec) return finalizeKw(kw);

  const kwHasFineUnit = /\d+\s*(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|마리|미|알)(?![가-힣])/i.test(kw);
  if (PACK_UNITS.has(rec.unit) && kwHasFineUnit) {
    return finalizeKw(kw);
  }

  if (rec.type === 'total' || rec.type === 'multTotal' || rec.type === 'mult1' || rec.type === 'multKeep') {
    kw = kw
      .replace(/\b\d+\s*(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|알)\s*[xX\*×]\s*\d+\s*(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|박스|box|세트|판|통)?/gi, ' ')
      .replace(/\s+/g, ' ').trim();

    const trailingMult = coreName.match(/(?<![가-힣0-9.])(\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|알)(?![가-힣])\s*\)?\s*[xX\*×]\s*(\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|박스|box|세트|판|통)?(?![가-힣])/i);
    if (trailingMult) {
      const rightTok = trailingMult[3] + normUnit(trailingMult[4] || '개');
      const leftTok = trailingMult[1] + normUnit(trailingMult[2]);
      if (rightTok !== rec.token) {
        kw = kw.replace(new RegExp('(?:^|\\s)' + escapeRegExp(rightTok) + '(?=\\s|$)', 'gi'), ' ');
      }
      if (leftTok !== rec.token) {
        kw = kw.replace(new RegExp('(?:^|\\s)' + escapeRegExp(leftTok) + '(?=\\s|$)', 'gi'), ' ');
      }
    }

    if (rec.type === 'total') {
      const unitPattern = (rec.unit === '개' || rec.unit === '입') ? '(?:개입|개|입)' : escapeRegExp(rec.unit);
      kw = kw.replace(new RegExp('(?:^|\\s)(\\d+)' + unitPattern + '(?=\\s|$)', 'gi'), (m0, nStr) => {
        return Number(nStr) < rec.num ? ' ' : m0;
      });
    }

    kw = kw.replace(/\s+/g, ' ').trim();
    if (!new RegExp('(?<!\\d)' + escapeRegExp(rec.token).replace(/\\ /g, '\\s*') + '(?![0-9가-힣])', 'i').test(kw)) {
      kw = (kw + ' ' + rec.token).trim();
    }
    return finalizeKw(kw);
  }

  if (rec.type === 'pairKeep') {
    if (rec.rightTok) {
      kw = kw.replace(new RegExp('(?:^|\\s)' + escapeRegExp(rec.rightTok) + '(?=\\s|$)', 'gi'), ' ');
    }
    kw = kw.replace(new RegExp('(?:^|\\s)' + rec.num + escapeRegExp(rec.unit) + '(?=\\s|$)', 'gi'), ' ');
    return finalizeKw(kw + ' ' + rec.token);
  }

  if (rec.type === 'topFine') {
    const unitPattern = (rec.unit === '개' || rec.unit === '입') ? '(?:개입|개|입)' : escapeRegExp(rec.unit);
    kw = kw.replace(new RegExp('(?:^|\\s)(\\d+)' + unitPattern + '(?=\\s|$)', 'gi'), (m0, nStr) => {
      return Number(nStr) < rec.num ? ' ' : m0;
    });
    return finalizeKw(kw + ' ' + rec.token);
  }

  return finalizeKw(kw + ' ' + rec.token);
}

function classifyGmarketItem(name, defaultGroupLabel = '') {
  if (defaultGroupLabel && defaultGroupLabel !== '전체' && defaultGroupLabel !== '전체 베스트 100위') {
    return String(defaultGroupLabel).split('>')[0].trim();
  }
  const s = String(name || '');
  // 1. e쿠폰 / 상품권
  if (/기프트코드|기프트카드|Google\s*Play|구글\s*플레이|상품권|e쿠폰|모바일교환권|금액권|이용권|외식권/i.test(s)) return 'e쿠폰';
  // 2. 도서/음반
  if (/미래엔|마더텅|동양북스|키출판사|메가스터디|길벗|능률|비상교육|천재교육|디딤돌|다산\s*어린이|출판사|하루한장|문제해결|독해력|1일1독해|워크북|문제집|참고서|전집|그림책|팝업북|동화|원서|파닉스|초등\s*(?:수학|국어|영어|시리즈|독해|한자|과학)|중등\s*(?:수학|국어|영어)|도서|도서전|책\s*\(|Harry\s*Potter|Bluey|Box\s*of\s*Books|음반|앨범/i.test(s)) return '도서/음반';
  // 3. 디지털/가전
  if (/노트북|옴니북|레노버|LG그램|맥북|프린터|SL-M|듀얼센스|PS5|닌텐도|스위치|모니터|마우스|키보드|라이젠|인텔|DDR5|SSD|그래픽카드|메인보드|청소기|다이슨|드라이기|전자레인지|에어프라이어|커피머신|전기매트|전기요|온수매트|가습기|히터|공기청정기|제습기|이어폰|헤드폰|스피커|보조배터리|충전기|갤럭시|아이폰|아이패드|태블릿|스마트워치|블랙박스|면도기/i.test(s)) return '디지털/가전';
  // 4. 취미/문구/펫
  if (/A4용지|더블에이|복사용지|문구|볼펜|노트\s*\d|다이어리|캘린더|레고|보드게임|루미큐브|블럭|포켓몬|반려동물|강아지|고양이|사료|고양이모래|배변패드|간식.*(?:강아지|고양이|견)|캣타워/i.test(s)) return '취미/문구/펫';
  // 5. 가구/홈
  if (/차렵이불|극세사\s*이불|이불|침구|토퍼|매트리스|베개|커튼|블라인드|러그|카펫|책상|의자|행거|서랍장|수납장|식탁|소파|침대|조명|스탠드/i.test(s)) return '가구/홈';
  // 6. 뷰티
  if (/세럼|앰플|토너|스킨케어|수분크림|영양크림|아이크림|선크림|선스틱|로션|에센스|클렌징폼|클렌징오일|클렌징워터|마스크팩|쿠션|파운데이션|립스틱|립밤|틴트|마스카라|아이라이너|화장품|향수|이니스프리|설화수|헤라|에스트라|토리든|메디힐|바이오더마|라로슈포제|트리트먼트|헤어오일|헤어에센스|염색약|핸드크림|바디로션/i.test(s)) return '뷰티';
  // 7. 패션/잡화
  if (/니트|가디건|티셔츠|긴팔티|맨투맨|후드|셔츠|블라우스|원피스|스커트|바지|팬츠|슬랙스|와이드\s*진|데님|청바지|패딩|다운점퍼|점퍼|자켓|재킷|코트|조끼|트레이닝|상하복|잠옷|파자마|수면잠옷|드로즈|언더웨어|속옷|브라|양말|스타킹|스파오|폴햄|체이스컬트|베베쥬|나이키|아디다스|뉴발란스|푸마|노스페이스|내셔널지오그래픽|밀레|지오다노|탑텐|에잇세컨즈|꼼빠니아|인디안|트레몰로|운동화|스니커즈|부츠|어그|슬리퍼|가방|백팩|크로스백|지갑|모자|머플러|장갑/i.test(s)) return '패션/잡화';
  // 8. 생필품/육아
  if (/물티슈|화장지|휴지|키친타올|키친타월|핸드타올|핸드타월|기저귀|하기스|팸퍼스|보솜이|분유|이유식|젖병|생리대|좋은느낌|화이트\s*생리대|오버나이트|팬티라이너|칫솔|치약|가글|구강|식기세척기|주방세제|세탁세제|캡슐세제|섬유유연제|섬유탈취제|다우니|페브리즈|아우라|프로쉬|자연퐁|프릴|테크|퍼실|피죤|바디워시|샴푸|린스|비누|손세정제|물비누|탈모샴푸|크리넥스|코디|베베앙|브라운\s*물티슈/i.test(s)) return '생필품/육아';
  // 9. 신선식품
  if (/과일|귤|감귤|한라봉|천혜향|레드향|사과|부사|배\s*\d|딸기|설향|포도|샤인머스캣|블루베리|토마토|토망고|대봉감|곶감|감말랭이|바나나|오렌지|키위|망고|배추|절임배추|무\s*\d|대파|양파|감자|고구마|당근|마늘|버섯|시금치|채소|야채|쌀|햅쌀|백미|찹쌀|현미|수향미|새청무|신동진|삼광쌀|고시히카리|오대쌀|메뚜기쌀|이천쌀|잡곡|서리태|검은콩|알밤|군밤|견과|하루견과|아몬드|호두|땅콩|삼겹살|오겹살|목살|목전지|항정살|갈매기살|한우|소고기|차돌박이|우삼겹|등심|안심|채끝|제비추리|LA\s*갈비|꽃갈비|갈비|사태|국거리|불고기|돼지고기|한돈|돼지|오리|생닭|닭봉|전복|방어회|회\s*\d|과메기|오징어|새우|갈치|고등어|연어|굴|꼬막|조개|멸치|도시락김|재래김|김자반|구운란|계란|달걀|김치|배추김치|포기김치|총각김치/i.test(s)) return '신선식품';
  // 10. 가공식품 (음료, 커피, 생수, 간편식, 국/탕, 라면, 과자, 건강기능식품 포함 — G마켓 공식 분류 기준)
  if (/코카콜라|콜라|사이다|칠성사이다|밀키스|환타|펩시|탄산음료|탄산수|트레비|게토레이|포카리|파워에이드|이온음료|주스|매실|식혜|수정과|우유|멸균우유|두유|요구르트|요거트|생수|삼다수|스파클|백산수|아이시스|에비앙|커피|맥심|모카골드|화이트골드|카누|네스프레소|스타벅스|원두|아메리카노|라떼|율무차|녹차|홍차|보리차|옥수수수염차|티백|햇반|즉석밥|쌀밥|오뚜기밥|도가니탕|갈비탕|설렁탕|곰탕|육개장|미역국|국밥|부대찌개|김치찌개|된장찌개|삼계탕|추어탕|만두|교자|핫도그|피자|돈까스|치킨|닭가슴살|소시지|햄|스팸|리챔|참치|동원참치|라면|신라면|진라면|안성탕면|너구리|짜파게티|불닭볶음면|사발면|컵라면|비빔면|우동|파스타|떡볶이|어묵|김밥|죽\s*\d|카레|짜장|고추장|된장|간장|쌈장|식용유|올리브유|참기름|들기름|설탕|소금|케첩|마요네즈|소스|진미채|오징어채|육포|과자|초코파이|빅파이|빈츠|칙촉|마가렛트|포카칩|꼬북칩|홈런볼|새우깡|초콜릿|린트|페레로|하리보|젤리|마이쮸|카라멜|캔디|사탕|빵|케이크|카스테라|쿠키|약과|떡|호빵|퓨레|비타민|오메가3?|루테인|유산균|프로바이오틱스|홍삼|정관장|에브리타임|마그네슘|칼슘|아연|철분|콜라겐|단백질|프로틴|효소|코엔자임|코큐텐|밀크씨슬|프로폴리스|글루타치온|뉴케어|케어웰|영양식|건강기능식품|영양제|다이어트|에스란|서리태가루|미숫가루|꿀|벌꿀/i.test(s)) return '가공식품';
  // 11. 스포츠/건강
  if (/마스크|KF94|체온계|혈압계|안마기|마사지기|정수기|비데|등산|아웃도어|캠핑|텐트|침낭|랜턴|낚시|골프|골프공|자전거|헬스|아령|덤벨|요가매트|수영복|물안경|핫팩|손난로|보온대|파스|보호대/i.test(s)) return '스포츠/건강';
  // 12. 생활/주방
  if (/텀블러|스탠리|보온병|주방칼|식도|도마|프라이팬|후라이팬|냄비|식기|그릇|접시|컵|밀폐용기|락앤락|수세미|고무장갑|지퍼백|위생백|종이호일|택배박스|우체국박스|테이프|수납|정리함|옷걸이|빨래건조대|샤워기|필터|변기|청소솔|밀대|방향제|제습제|자동차|차량용|와이퍼|워셔액|공구|드릴/i.test(s)) return '생활/주방';
  return '생활/주방';
}

function loadCategoryCacheFile() {
  try {
    if (fs.existsSync(CACHE_FILE_PATH)) {
      return JSON.parse(fs.readFileSync(CACHE_FILE_PATH, 'utf8'));
    }
  } catch (e) {}
  return {};
}

function saveCategoryCacheFile(cacheObj) {
  try {
    fs.writeFileSync(CACHE_FILE_PATH, JSON.stringify(cacheObj, null, 2), 'utf8');
  } catch (e) {}
}

function getCachedCategoryBest(groupCode = '100000000', subGroupCode = 'ALL') {
  const key = `${groupCode || '100000000'}_${subGroupCode || 'ALL'}`;
  const cacheObj = loadCategoryCacheFile();
  if (cacheObj[key] && Array.isArray(cacheObj[key].items) && cacheObj[key].items.length > 0) {
    return cacheObj[key];
  }
  // 전체(100000000_ALL) 요청 시 기본 live 파일 반환
  if (key === '100000000_ALL' && fs.existsSync(LIVE_JSON_PATH)) {
    try {
      const liveData = JSON.parse(fs.readFileSync(LIVE_JSON_PATH, 'utf8'));
      if (Array.isArray(liveData.items) && liveData.items.length > 0) {
        return liveData;
      }
    } catch (e) {}
  }
  return null;
}

async function scrapeGmarketBest100(limit = 100, groupCode = '100000000', subGroupCode = 'ALL', categoryLabel = '전체') {
  // 동시 호출 시 순차 처리 보장
  const runTask = async () => {
    let targetUrl = 'https://www.gmarket.co.kr/n/best';
    const queryParams = [];
    if (groupCode && groupCode !== 'ALL' && groupCode !== '100000000') {
      queryParams.push(`groupCode=${encodeURIComponent(groupCode)}`);
    }
    if (subGroupCode && subGroupCode !== 'ALL') {
      queryParams.push(`subGroupCode=${encodeURIComponent(subGroupCode)}`);
    }
    if (queryParams.length > 0) {
      targetUrl += '?' + queryParams.join('&');
    }

    console.log(`\n🤖 [지마켓 100위 수집] 분류: ${categoryLabel} (${targetUrl})`);

    // 기존 다나와 매칭 정보 보존 맵 (goodsCode 기준)
    const existingMatchMap = new Map();
    try {
      if (fs.existsSync(LIVE_JSON_PATH)) {
        const prev = JSON.parse(fs.readFileSync(LIVE_JSON_PATH, 'utf8'));
        (prev.items || []).forEach(it => {
          if (it.goodsCode && it.isDanawaDirect) existingMatchMap.set(String(it.goodsCode), it);
        });
      }
      const cacheAll = loadCategoryCacheFile();
      Object.values(cacheAll).forEach(catData => {
        (catData.items || []).forEach(it => {
          if (it.goodsCode && it.isDanawaDirect) existingMatchMap.set(String(it.goodsCode), it);
        });
      });
    } catch (e) {}

    let browser = null;
    let edgeProcess = null;
    const tempProfileDir = path.join(os.tmpdir(), 'edge-gm-cdp-' + Date.now() + '-' + Math.floor(Math.random() * 1000));
    const debugPort = 9222 + Math.floor(Math.random() * 70);

    try {
      edgeProcess = spawn(EDGE_PATH, [
        `--user-data-dir=${tempProfileDir}`,
        `--remote-debugging-port=${debugPort}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1200,800',
        targetUrl
      ]);

      await new Promise(r => setTimeout(r, 1200));

      for (let cAttempt = 1; cAttempt <= 10; cAttempt++) {
        try {
          browser = await puppeteer.connect({
            browserURL: `http://127.0.0.1:${debugPort}`,
            defaultViewport: null
          });
          break;
        } catch (e) {
          await new Promise(r => setTimeout(r, 300));
        }
      }

      if (!browser) {
        throw new Error('브라우저 디버깅 포트 연결 실패');
      }

      let nextJson = null;
      for (let attempt = 1; attempt <= 15; attempt++) {
        const pages = await browser.pages();
        const gmPage = pages.find(p => p.url().includes('gmarket.co.kr')) || pages[0];
        if (gmPage) {
          const content = await gmPage.content();
          const nextDataMatch = content.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
          if (nextDataMatch && nextDataMatch[1]) {
            try {
              nextJson = JSON.parse(nextDataMatch[1]);
              if (nextJson.props?.pageProps?.initialStates?.itemPage?.items?.length > 0) {
                break;
              }
            } catch (e) {}
          }
        }
        await new Promise(r => setTimeout(r, 350));
      }

      if (!nextJson) {
        throw new Error('지마켓 베스트 데이터를 추출하지 못했습니다.');
      }

      const rawItems = nextJson.props?.pageProps?.initialStates?.itemPage?.items || [];
      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        throw new Error('상품 목록이 비어있습니다.');
      }

      const cleanedItems = rawItems.slice(0, limit).map((it, idx) => {
        const parsePrice = (raw) => parseInt(String(raw || '').replace(/[^0-9]/g, ''), 10) || 0;
        let realGmarketPrice = parsePrice(it.couponAppliedInfo?.couponAppliedPrice);
        if (!realGmarketPrice || realGmarketPrice <= 0) realGmarketPrice = parsePrice(it.discountPrice);
        if (!realGmarketPrice || realGmarketPrice <= 0) realGmarketPrice = parsePrice(it.price) || parsePrice(it.sellPrice) || 0;

        let url = it.linkUrl || `https://item.gmarket.co.kr/Item?goodscode=${it.goodsCode}`;
        if (url.startsWith('//')) url = 'https:' + url;

        const name = (it.goodsName || '').trim();
        const prevMatch = existingMatchMap.get(String(it.goodsCode));
        const cleanKw = (prevMatch && prevMatch.cleanKeyword) ? prevMatch.cleanKeyword : deriveCleanKeyword(name);
        const category = classifyGmarketItem(name, categoryLabel.split('>')[0].trim());

        const danawaSearchUrl = `https://search.danawa.com/dsearch.php?query=${encodeURIComponent(cleanKw)}&addDelivery=Y`;
        let danawaDetailUrl = (prevMatch && prevMatch.danawaDetailUrl) ? prevMatch.danawaDetailUrl : danawaSearchUrl;
        if (danawaDetailUrl.includes('prod.danawa.com/info/') && !danawaDetailUrl.includes('deliveryYN=')) {
          danawaDetailUrl += (danawaDetailUrl.includes('?') ? '&' : '?') + 'deliveryYN=Y';
        } else if (danawaDetailUrl.includes('search.danawa.com') && !danawaDetailUrl.includes('addDelivery=')) {
          danawaDetailUrl += (danawaDetailUrl.includes('?') ? '&' : '?') + 'addDelivery=Y';
        }
        const isDanawaDirect = Boolean(prevMatch && prevMatch.isDanawaDirect);
        const danawaPrice = (prevMatch && prevMatch.danawaPrice) ? prevMatch.danawaPrice : realGmarketPrice;

        const margin = realGmarketPrice - danawaPrice;
        const marginRate = realGmarketPrice > 0 ? parseFloat(((margin / realGmarketPrice) * 100).toFixed(1)) : 0;

        return {
          rank: idx + 1,
          goodsCode: it.goodsCode,
          name: name,
          cleanKeyword: cleanKw,
          category: category,
          groupCode: groupCode || '100000000',
          subGroupCode: subGroupCode || 'ALL',
          categoryPath: categoryLabel,
          badge: idx < 3 ? `HOT ${idx + 1}위` : (idx < 10 ? 'TOP 10' : '인기'),
          gmarketPrice: realGmarketPrice,
          gmarketUrl: url,
          danawaPrice: danawaPrice,
          lowestPrice: danawaPrice,
          danawaSearchUrl: danawaSearchUrl,
          danawaDetailUrl: danawaDetailUrl,
          danawaUrl: danawaDetailUrl,
          lowestUrl: danawaDetailUrl,
          lowestPlatform: isDanawaDirect ? '다나와' : '지마켓단독',
          sourcingTitle: (prevMatch && prevMatch.sourcingTitle) ? prevMatch.sourcingTitle : name,
          margin: margin,
          marginRate: marginRate,
          isDirectMatch: isDanawaDirect,
          isDanawaDirect: isDanawaDirect,
          imageUrl: it.imageUrl ? (it.imageUrl.startsWith('//') ? 'https:' + it.imageUrl : it.imageUrl) : '',
          deliveryFee: it.deliveryFee || 0,
          collectedAt: new Date().toISOString()
        };
      });

      // 1단계: 화면에 즉시 보여줄 상위 20개 상품만 초고속 병렬 매칭 (20개 동시 처리로 약 0.5초 소요!)
      let finalItems = [...cleanedItems];
      try {
        const { enrichItemsWithDanawa } = require('./crawler.js');
        if (typeof enrichItemsWithDanawa === 'function') {
          const top20 = await enrichItemsWithDanawa(finalItems.slice(0, 20), 4, false, { browser });
          finalItems = [...top20, ...finalItems.slice(20)];
        }
      } catch (danawaErr) {
        console.warn('다나와 1단계 자동 매칭 알림:', danawaErr.message);
      }

      const outputData = {
        updatedAt: new Date().toISOString(),
        categoryLabel: categoryLabel,
        groupCode: groupCode || '100000000',
        subGroupCode: subGroupCode || 'ALL',
        totalCount: finalItems.length,
        items: finalItems
      };

      // 1. 카테고리별 영구 캐시 파일에 즉시 저장 후 브라우저에 먼저 응답! (총 2~2.5초 내 화면 표시)
      const cacheKey = `${groupCode || '100000000'}_${subGroupCode || 'ALL'}`;
      const cacheObj = loadCategoryCacheFile();
      cacheObj[cacheKey] = outputData;
      saveCategoryCacheFile(cacheObj);

      // 2. 나머지 21위~100위 상품의 다나와 상세 링크(pcode)는 백그라운드에서 조용히 매칭하여 캐시 완성!
      setImmediate(async () => {
        try {
          const { enrichItemsWithDanawa } = require('./crawler.js');
          if (typeof enrichItemsWithDanawa === 'function' && finalItems.length > 20) {
            const rest80 = await enrichItemsWithDanawa(finalItems.slice(20), 25);
            const fullItems = [...finalItems.slice(0, 20), ...rest80];
            const fullOutput = {
              ...outputData,
              updatedAt: new Date().toISOString(),
              items: fullItems
            };
            const latestCache = loadCategoryCacheFile();
            latestCache[cacheKey] = fullOutput;
            saveCategoryCacheFile(latestCache);
            if (cacheKey === '100000000_ALL') {
              fs.writeFileSync(LIVE_JSON_PATH, JSON.stringify(fullOutput, null, 2), 'utf8');
            }
            console.log(`✨ [백그라운드 다나와 매칭 완료] [${categoryLabel}] 21위~100위 상세 링크 캐시 업데이트 완료!`);
          }
        } catch (bgErr) {}
      });

      // 2. 전체(100000000_ALL)인 경우에만 기본 live 파일(gmarket_best100_live.json)에 저장하여 다른 분류가 전체 목록을 덮어쓰지 않도록 보호!
      if (cacheKey === '100000000_ALL') {
        fs.writeFileSync(LIVE_JSON_PATH, JSON.stringify(outputData, null, 2), 'utf8');
      }
      console.log(`✅ [${categoryLabel}] ${cleanedItems.length}개 상품 수집 및 캐시 저장 완료!`);

      return outputData;
    } finally {
      if (browser) {
        try { await browser.disconnect(); } catch (e) {}
      }
      if (edgeProcess) {
        try { edgeProcess.kill(); } catch (e) {}
      }
      try {
        fs.rmSync(tempProfileDir, { recursive: true, force: true });
      } catch (e) {}
    }
  };

  const resultPromise = scrapeLockPromise.then(runTask, runTask);
  scrapeLockPromise = resultPromise.catch(() => {});
  return resultPromise;
}

module.exports = {
  scrapeGmarketBest100,
  getCachedCategoryBest,
  deriveCleanKeyword,
  enrichKeywordWithCount,
  classifyGmarketItem,
  closeSharedBrowser
};
