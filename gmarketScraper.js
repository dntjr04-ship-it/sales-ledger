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
  const modelMatch = name.match(/([A-Z0-9]{2,}-[A-Z0-9]{3,}[A-Z0-9]*)/i);
  if (modelMatch && !modelMatch[1].toLowerCase().includes('1+1')) {
    return modelMatch[1];
  }

  // 1. 증정/사은품 꼬리표 사전 제거 (예: +크림빵 2봉 증정, +토너 증정 등)
  let str = name.replace(/\+[\s가-힣0-9a-zA-Z]*(?:증정|사은품|덤)[\s]*/gi, ' ');

  // 2. 1kg+1kg, 500g+500g 등 동일 용량 더하기 패턴 감지 -> '1kg 2개'로 변환
  const plusMatch = str.match(/(\d+[\s]*(?:kg|g|ml|l|L))\s*\+\s*(\d+[\s]*(?:kg|g|ml|l|L))/i);
  let bundleMultiplier = '';
  if (plusMatch) {
    bundleMultiplier = plusMatch[1].replace(/\s+/g, '') + ' 2개';
  } else if (/1\+1/i.test(str)) {
    bundleMultiplier = '2개';
  }

  // 3. x 72입, x 24개 등 곱하기 수량 정규화 (예: x 72입 -> 72입)
  const xMatch = str.match(/x\s*(\d+[\s]*(?:입|개|팩|캔|봉|병|롤|매|박스|세트))/i);
  let xCount = xMatch ? xMatch[1].replace(/\s+/g, '') : '';

  // 4. 모든 용량 및 수량 스펙 추출
  const allSpecs = [...str.matchAll(/\d+[\s]*(?:kg|g|ml|l|L|T|매|롤|캔|봉|병|팩|개|구|마리|미|박스|정|포|입|P|조|세트)/gi)].map(m => m[0].replace(/\s+/g, ''));

  // 5. 불필요한 마케팅 노이즈 제거
  let clean = str
    .replace(/\([^)]*(?:할인|쿠폰|카드|주문폭주|발송|당일|특가|단독|행사|무배|사은|증정|옵션|마일리지|포인트)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*(?:할인|쿠폰|카드|주문폭주|발송|당일|특가|단독|행사|무배|사은|증정|옵션|마일리지|포인트)[^\]]*\]/gi, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/<[^>]*>/g, ' ');

  const noise = [
    '사은품', '증정', '특가', '1+1', '주문폭주', '예약발송', '창고대방출',
    '네이버페이', '포인트', '골라담기', '시리즈', '모음전', '첫수확', '로얄과',
    '신선직송', '단독', '앵콜행사', '선착순', '토너포함', '무료배송', '당일발송',
    '쿠폰', '할인', '행사', '라이브', '본사직영', '공식', '정품', '국내산', 'GAP획득',
    '랜덤', '가정용', '무라벨', '선택구매', '패밀리박스', '전국무료배송', '고객감사특가',
    '신세계강남점', '현대홈쇼핑', '김장용', '초특가', '핫딜', '옵션선택', '대용량',
    '기타브랜드', '브랜드', '프리미엄', '신선집중', '최대혜택', '최종', '카드할인',
    '온에어핫딜', '온에어', '추천', '업소용', '100% 천연펄프', '무형광'
  ];
  for (const w of noise) {
    clean = clean.split(w).join(' ');
  }
  clean = clean.replace(/[,\/\|\&~\!@#\$%\^_\=\+]/g, ' ').replace(/\s+/g, ' ').trim();

  // 필수 보존 품목 명사
  const coreCategoryNouns = ['치약', '칫솔', '기저귀', '물티슈', '화장지', '세제', '샴푸', '린스', '비누', '바디워시', '호빵', '라면', '햇반', '생수', '멸균우유', '치킨텐더', '빅파이', '커피', '김치', '참치', '스팸', '만두'];
  const foundNouns = coreCategoryNouns.filter(noun => name.includes(noun));

  const fillerSingleWords = new Set(['의', '신', '더', '및', '외', '용', '형', 'x', 'X', '총']);
  const tokens = clean.split(' ').filter(t => t.length > 0 && !fillerSingleWords.has(t));
  const nameTokens = tokens.filter(t => !/^\d+[\s]*(?:kg|g|ml|l|L|T|매|롤|캔|봉|병|팩|개|구|마리|미|박스|정|포|입|P|조|세트)?$/i.test(t));
  
  const unique = [...new Set(nameTokens)];
  const filteredTokens = unique.filter((t, idx) => {
    return !unique.some((other, oIdx) => oIdx !== idx && other.length > t.length && other.includes(t));
  });
  let baseKw = filteredTokens.slice(0, 4).join(' ');

  const coreForOpt = name
    .replace(/(?:사은품|증정품)\s*[:：].*$/gi, ' ')
    .replace(/\+[^+()\[\]]*(?:증정|사은품|덤|쇼핑백)[^+()\[\]]*/gi, ' ')
    .replace(/\([^)]*(?:골라담기|옵션|선택|증정|사은품|할인|쿠폰|카드)[^)]*\)/gi, ' ');
  const isPickChoice = /골라담기|택1|선택구매|옵션선택|중\s*택/i.test(name);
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

  // 스펙 결합 (1kg+1kg -> '1kg 2개', 30롤 2팩 등 복합 스펙 완벽 지원)
  let finalSpecs = [];
  if (bundleMultiplier) {
    finalSpecs.push(bundleMultiplier);
  } else {
    const vol = allSpecs.find(s => /\d+[\s]*(?:kg|g|ml|l|L|T)/i.test(s));
    if (vol) finalSpecs.push(vol);

    if (xCount) {
      finalSpecs.push(xCount);
    } else {
      const qtyList = allSpecs.filter(s => /\d+[\s]*(?:매|롤|캔|봉|병|팩|개|구|마리|미|박스|정|포|입|P|조|세트)/i.test(s));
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

  const baseResult = res.replace(/\s+/g, ' ').trim() || name.substring(0, 20);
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
    if (/(?:할인|쿠폰|카드|증정|사은품|덤|배송|적립|골라담기|선택|분리배송|외\s*\d|개월)/i.test(inner)) continue;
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
      plusExpr = ipm[0].replace(/\s*\+\s*/g, '+').replace(/\s+/g, ' ').trim();
    }
  }
  if (!plusExpr) {
    const specPlusRe = /(?<![가-힣a-zA-Z0-9.])(\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알)(?:\s*\+\s*\d+(?:\.\d+)?\s*(?:kg|g|ml|l|L|개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통|마리|미|알))+)(?![가-힣])/gi;
    const spm = coreName.match(specPlusRe);
    if (spm) plusExpr = spm[0].replace(/\s*\+\s*/g, '+').replace(/\s+/g, '');
  }
  if (!plusExpr) {
    const numPlusRe = /(?<![가-힣a-zA-Z0-9.])(\d+(?:\s*\+\s*\d+)+(?:팩|개|입|봉|병|캔|박스|세트)?)(?![가-힣a-zA-Z0-9.])/g;
    const npm = coreName.match(numPlusRe);
    if (npm) plusExpr = npm[0].replace(/\s+/g, '');
  }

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
          const wordOnly = pw.replace(/\d+\s*(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T).*/i, '').trim();
          if (wordOnly.length >= 2) {
            candidate = candidate.replace(new RegExp('(?:^|\\s)' + escapeRegExp(wordOnly) + '(?=\\s|$)', 'gi'), ' ');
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
    return kw.replace(/\s+/g, ' ').trim();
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
  if (defaultGroupLabel && defaultGroupLabel !== '전체') return defaultGroupLabel;
  if (/과일|귤|감귤|사과|배추|절임배추|대봉감|토마토|토망고|대파|쌀|햅쌀|수향미|삼겹살|한우|우삼겹|차돌박이|소고기|돼지|전복|방어회|과메기|오징어|구운란|계란|김치/.test(name)) return '신선식품';
  if (/국밥|육개장|미역국|만두|핫도그|라면|신라면|사발면|카라멜|초코파이|과자|젤리|하리보|커피|맥심|모카골드|화이트골드|카누|생수|스파클|삼다수|콜라|코카콜라|고추장|진미채|퓨레|치킨|케이크|효소|비타민|오메가/.test(name)) return '가공식품';
  if (/물티슈|화장지|휴지|핸드타올|핸드타월|기저귀|하기스|칫솔|치약|세제|바디워시|샴푸|장난감|레고|보드게임|루미큐브|블럭/.test(name)) return '생필품/육아';
  if (/차렵이불|이불|텀블러|스탠리|주방칼|핫팩|보온대|택배박스|피켓/.test(name)) return '생활/주방';
  if (/니트|티셔츠|바지|팬츠|와이드 진|데님|패딩|맨투맨|드로즈|언더웨어|키즈룩|아동복|셋업/.test(name)) return '패션/잡화';
  if (/세럼|크림|토너|로션|에센스|이니스프리|쿠션|화장품/.test(name)) return '뷰티';
  if (/노트북|옴니북|프린터|SL-M|듀얼센스|PS5|모니터|마우스|키보드/.test(name)) return '디지털/가전';
  if (/초등|중등|독해력|마더텅|글쓰기|수학|한글|도서|책|특공대/.test(name)) return '도서/음반';
  if (/기프트코드|기프트카드|상품권|쿠폰/.test(name)) return 'e쿠폰';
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
  closeSharedBrowser
};
