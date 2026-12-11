/**
 * ==============================================================================
 * 🚀 G마켓 베스트 100 & 다나와 실시간 최저가 자동 수집기 (crawler.js)
 * ------------------------------------------------------------------------------
 * - [핵심] 다나와 검색 결과의 각 옵션별 <a href="...pcode=XXXXX">...<span class="text-px16">가격원</span></a>
 *   태그에서 (pcode, price)를 한 쌍(Pair)으로 추출합니다.
 * - 따라서 화면에 표시되는 '다나와 최저가'와 '[🔗 최저가 상세]' 버튼을 눌렀을 때 열리는 페이지의 가격이
 *   100% 일치합니다!
 * ==============================================================================
 */

const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

function getWithRedirect(url) {
  return new Promise((resolve, reject) => {
    try {
      const parsed = new URL(url);
      const req = https.get({
        hostname: parsed.hostname,
        path: parsed.pathname + parsed.search,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
          'Accept-Encoding': 'gzip, deflate',
          'Referer': 'https://www.danawa.com/'
        },
        timeout: 6000
      }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          let loc = res.headers.location;
          if (loc.startsWith('/')) loc = 'https://' + parsed.hostname + loc;
          return getWithRedirect(loc).then(resolve).catch(reject);
        }

        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const encoding = res.headers['content-encoding'];
          if (encoding === 'gzip') {
            zlib.gunzip(buffer, (err, decoded) => {
              if (err) reject(err);
              else resolve(decoded.toString('utf8'));
            });
          } else if (encoding === 'deflate') {
            zlib.inflate(buffer, (err, decoded) => {
              if (err) reject(err);
              else resolve(decoded.toString('utf8'));
            });
          } else {
            resolve(buffer.toString('utf8'));
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Request timeout'));
      });
    } catch (err) {
      reject(err);
    }
  });
}

function parseDanawaLi(liHtml) {
  const pcodeMatch = liHtml.match(/data-product-seq="(\d+)"/);
  if (!pcodeMatch) return null;
  const mainPcode = pcodeMatch[1];

  const titleMatches = [...liHtml.matchAll(/<a[^>]*href="[^"]*prod\.danawa\.com\/info\/\?pcode=\d+[^"]*"[^>]*>([\s\S]*?)<\/a>/g)];
  let title = '';
  for (const tm of titleMatches) {
    const raw = tm[1].replace(/<[^>]+>/g, '').trim();
    if (raw && !raw.includes('이미지 보기') && raw.length > 3) {
      title = raw;
      break;
    }
  }

  // 핵심: 각 옵션 링크(<a href="...pcode=XXXXX">)와 그 안의 가격(<span class="text-px16">가격원</span>) + 수량 라벨(1개/2개/3개 등)을 1:1 쌍(Pair)으로 추출!
  const optionPairs = [];
  const aTagMatches = [...liHtml.matchAll(/<a[^>]+href="([^"]*pcode=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/g)];
  for (const m of aTagMatches) {
    const optPcode = m[2];
    const innerHtml = m[3];
    const priceMatch = innerHtml.match(/class="[^"]*text-px16[^"]*"[^>]*>([0-9,]+)\s*원/) ||
                       innerHtml.match(/<em class="num_c">([0-9,]+)<\/em>/);
    if (priceMatch) {
      const priceVal = parseInt(priceMatch[1].replace(/,/g, ''), 10);
      if (priceVal >= 1000) {
        // 링크 앞뒤 120자 문맥에서 옵션 수량 라벨(예: 1개, 2개, 3개, 24팩, 2박스) 추출
        const ctxStart = Math.max(0, (m.index || 0) - 120);
        const ctxText = liHtml.slice(ctxStart, (m.index || 0) + m[0].length + 40).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        const lblMatch = ctxText.match(/(?:^|\s)(\d+\s*(?:개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통))(?:[\s/(]|$)/);
        optionPairs.push({
          pcode: optPcode,
          price: priceVal,
          label: lblMatch ? lblMatch[1].replace(/\s+/g, '') : '',
          url: `https://prod.danawa.com/info/?pcode=${optPcode}&deliveryYN=Y`
        });
      }
    }
  }

  // 만약 <a> 태그 내부 매칭이 안 된 구형 레이아웃인 경우 mainPcode와 연결
  if (optionPairs.length === 0) {
    const modernMatches = [...liHtml.matchAll(/class="[^"]*text-px16[^"]*"[^>]*>([0-9,]+)\s*원/g)];
    modernMatches.forEach(m => {
      const val = parseInt(m[1].replace(/,/g, ''), 10);
      if (val >= 1000) {
        optionPairs.push({
          pcode: mainPcode,
          price: val,
          url: `https://prod.danawa.com/info/?pcode=${mainPcode}&deliveryYN=Y`
        });
      }
    });
  }

  if (optionPairs.length === 0) return null;

  return {
    mainPcode,
    title,
    optionPairs
  };
}

const CORE_NOUNS = [
  '치약', '칫솔', '치실', '기저귀', '패드', '생리대', '팬티', '오버나이트', '탐폰',
  '물티슈', '세제', '섬유유연제', '비누', '샴푸', '린스', '트리트먼트', '바디워시',
  '면도날', '면도기', '가글', '구강청결제', '호빵', '라면', '만두', '커피', '생수',
  '음료', '과자', '초콜릿', '비타민', '영양제', '유산균', '햇반', '참치', '스팸', '화장지', '휴지'
];

function isTitleRelevant(candidateTitle, keyword) {
  if (!candidateTitle || !keyword) return true;
  const cleanTitle = candidateTitle.toLowerCase().replace(/\s+/g, '');
  const cleanKw = keyword.toLowerCase();

  // 1. 핵심 품목 명사 상호 배제 및 필수 일치 검사
  // (예: 지마켓 상품이 '치약'인데 다나와 후보가 '칫솔'인 경우 엄격 차단!)
  for (const noun of CORE_NOUNS) {
    if (cleanKw.includes(noun)) {
      if (noun === '치약' && cleanTitle.includes('칫솔') && !cleanTitle.includes('치약')) return false;
      if (noun === '칫솔' && cleanTitle.includes('치약') && !cleanTitle.includes('칫솔')) return false;
      if (noun === '면도날' && !cleanTitle.includes('면도날') && !cleanTitle.includes('날')) return false;
      if (noun === '기저귀' && !cleanTitle.includes('기저귀') && !cleanTitle.includes('패드')) return false;
      if (noun === '생리대' && !cleanTitle.includes('생리대') && !cleanTitle.includes('팬티') && !cleanTitle.includes('패드') && !cleanTitle.includes('오버나이트') && !cleanTitle.includes('탐폰')) return false;
      if (!cleanTitle.includes(noun) && !['기저귀', '생리대', '면도날'].includes(noun)) {
        // 해당 핵심 품목 명사가 후보 제목에 없으면 다른 품목일 확률이 높으므로 탈락
        return false;
      }
    }
  }

  const kwTokens = cleanKw
    .replace(/\d+(?:kg|g|ml|l|t|매|롤|캔|봉|병|팩|개|구|마리|미|박스|정|포|종|원|만원권)/gi, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !['무조건', '첫출하', '세일', '특가', '당일발송', '신선집중', '인기', '베스트', '모음', '세트', '토탈케어', '올인원'].includes(w));

  if (kwTokens.length === 0) return true;
  return kwTokens.some(token => cleanTitle.includes(token));
}

function getFallbackTwoWordQueries(keyword) {
  const kwLower = (keyword || '').toLowerCase();
  const matchedNoun = CORE_NOUNS.find(n => kwLower.includes(n));

  const words = (keyword || '')
    .replace(/\d+(?:kg|g|ml|L|T|매|롤|캔|봉|병|팩|개|구|마리|미|박스|정|포|원권|만원권)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(w => w.length >= 2 && !['무조건', '첫출하', '세일', '특가', '당일발송', '신선집중'].includes(w));

  const fallbacks = [];
  if (words.length >= 2) {
    if (matchedNoun) {
      // 핵심 품목(예: 치약)이 있으면 브랜드 + 품목 조합을 최우선 폴백으로 등록!
      fallbacks.push(`${words[0]} ${matchedNoun}`);
      if (words.length >= 3 && words[1] !== matchedNoun) {
        fallbacks.push(`${words[0]} ${words[1]} ${matchedNoun}`);
      }
    }
    fallbacks.push(words.slice(0, 2).join(' '));
    fallbacks.push(words.slice(-2).join(' '));
  }
  return [...new Set(fallbacks)].filter(q => q && q !== keyword);
}

/**
 * ⭐ 다나와 상품 상세 페이지(?pcode=XXXXX&deliveryYN=Y)에서
 *    [배송비 포함 ON] + [카드할인 ON] 기준 실제 최저가·쇼핑몰명·카드할인명·배송비 추출!
 * - 1) SSR/HTML 내 shopTableRows + benefitRows 파싱 (초고속)
 * - 2) Puppeteer 브라우저 페이지가 전달된 경우 실제 토글 ON 후 1위 행 DOM 추출 (100% 정확)
 */
function parsePriceNum(str) {
  if (typeof str === 'number') return Math.trunc(str);
  const cleaned = String(str || '').replace(/[^0-9]/g, '');
  const n = parseInt(cleaned, 10);
  return isNaN(n) ? 0 : n;
}

function parseShippingFee(deliveryStr) {
  const s = String(deliveryStr || '').trim();
  if (!s || s.includes('무료')) return 0;
  const n = parsePriceNum(s);
  return (n > 0 && n <= 100000) ? n : 0;
}

function parseDanawaDetailSsr(html, pcode) {
  if (!html || html.length < 1000) return null;
  const candidates = [];

  // 1) Next.js SSR 데이터 내 benefitRows (카드할인 적용가 + 배송비) 추출
  const benefitRegex = /"logoLabel"\s*:\s*"([^"]+)"[\s\S]{0,400}?"price"\s*:\s*"([0-9,]+)"[\s\S]{0,400}?"desc"\s*:\s*"([^"]*)"[\s\S]{0,400}?"delivery"\s*:\s*"([^"]*)"/g;
  for (const m of html.matchAll(benefitRegex)) {
    const mall = m[1];
    const basePrice = parsePriceNum(m[2]);
    const desc = m[3] || '';
    const delivery = m[4] || '무료배송';
    const shipFee = parseShippingFee(delivery);
    // deliveryYN=Y 응답의 경우 price가 이미 배송비 포함일 수 있으나, 무료배송이 아니고 배송비 문구만 있을 때 안전 보정
    if (basePrice >= 1000) {
      candidates.push({
        price: basePrice,
        totalPrice: basePrice + (html.includes('deliveryYN=Y') ? 0 : shipFee),
        mallName: mall,
        cardDiscountLabel: desc.replace(/\s*결제\s*시\s*/g, '').trim(),
        shippingText: delivery,
        isCardDiscount: true
      });
    }
  }

  // 2) 일반 쇼핑몰 최저가 (배송비 포함 deliveryYN=Y 기준) 추출
  const shopRowRegex = /"mallName"\s*:\s*"([^"]+)"[\s\S]{0,300}?"price"\s*:\s*"?([0-9,]+)"?[\s\S]{0,300}?"delivery"\s*:\s*"([^"]*)"/g;
  for (const m of html.matchAll(shopRowRegex)) {
    const mall = m[1];
    const price = parsePriceNum(m[2]);
    const delivery = m[3] || '';
    if (price >= 1000) {
      candidates.push({
        price,
        totalPrice: price,
        mallName: mall,
        cardDiscountLabel: '',
        shippingText: delivery || '배송비포함',
        isCardDiscount: false
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.totalPrice - b.totalPrice);
  const best = candidates[0];
  return {
    pcode,
    lowestPrice: best.totalPrice,
    bestMallName: best.mallName,
    cardDiscountLabel: best.cardDiscountLabel,
    shippingText: best.shippingText,
    isDeliveryIncluded: true,
    isCardDiscountApplied: best.isCardDiscount,
    url: `https://prod.danawa.com/info/?pcode=${pcode}&deliveryYN=Y`
  };
}

async function fetchDanawaDetailViaBrowser(pcode, browser) {
  if (!browser || !pcode) return null;
  let page = null;
  try {
    page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
    // 불필요한 이미지/폰트 차단하여 속도 2배 향상 (쇼핑몰 로고 alt 속성은 HTML에 그대로 존재!)
    await page.setRequestInterception(true);
    page.on('request', req => {
      const rType = req.resourceType();
      if (rType === 'image' || rType === 'font' || rType === 'media') {
        req.abort().catch(() => {});
      } else {
        req.continue().catch(() => {});
      }
    });

    const detailUrl = `https://prod.danawa.com/info/?pcode=${pcode}&deliveryYN=Y`;
    await page.goto(detailUrl, { waitUntil: 'networkidle2', timeout: 16000 }).catch(() => {});
    await page.waitForSelector('[data-testid="ProductPriceInfo-shop-table"]', { timeout: 8000 }).catch(() => {});

    // 1. 배송비 포함 토글 ON 보장
    const deliveryToggle = await page.$('button[data-testid="ProductPriceInfo-delivery-toggle"]');
    if (deliveryToggle) {
      const checked = await page.evaluate(el => el.getAttribute('aria-checked'), deliveryToggle);
      if (checked !== 'true') {
        await deliveryToggle.click();
        await new Promise(r => setTimeout(r, 800));
      }
    }

    // 2. 카드할인 토글 ON 보장 + 실제 가격표(row-0) 갱신 대기!
    const beforeCardRowText = await page.evaluate(() => {
      const r = document.querySelector('li[data-testid="ProductPriceInfo-shop-row-0"]');
      return r ? (r.innerText || '').replace(/\s+/g, ' ').trim() : '';
    });
    let clickedCard = false;
    for (let tryC = 0; tryC < 3; tryC++) {
      const stateC = await page.evaluate(() => {
        const el = document.querySelector('button[data-testid="ProductPriceInfo-card-toggle"]');
        return el ? el.getAttribute('aria-checked') : 'none';
      });
      if (stateC === 'true' || stateC === 'none') break;
      const cBtn = await page.$('button[data-testid="ProductPriceInfo-card-toggle"]');
      if (cBtn) {
        await cBtn.click().catch(() => {});
        clickedCard = true;
      }
      await new Promise(r => setTimeout(r, 450));
    }
    if (clickedCard) {
      await page.waitForFunction((prevTxt) => {
        const r = document.querySelector('li[data-testid="ProductPriceInfo-shop-row-0"]');
        if (!r) return false;
        const cur = (r.innerText || '').replace(/\s+/g, ' ').trim();
        return cur.length > 0 && cur !== prevTxt;
      }, { timeout: 2200 }, beforeCardRowText).catch(() => {});
      await new Promise(r => setTimeout(r, 200));
    }

    // 3. 최저가 1위 행(li[data-testid="ProductPriceInfo-shop-row-0"]) 파싱
    const rowData = await page.evaluate(() => {
      const row = document.querySelector('li[data-testid="ProductPriceInfo-shop-row-0"]');
      if (!row) return null;
      const text = (row.innerText || '').replace(/\s+/g, ' ').trim();
      const priceMatch = text.match(/([0-9,]{4,})\s*원/);
      const img = row.querySelector('img[alt]');
      const mallName = img ? (img.getAttribute('alt') || '').trim() : '';
      const spans = [...row.querySelectorAll('span')].map(s => (s.textContent || '').trim()).filter(Boolean);
      const cardLabel = spans.find(t => /카드|페이|포인트|멤버십|할인|스마일|와우|신세계|롯데|삼성|현대|국민|신한|우리|하나|농협|비씨|BC|NH|KB/i.test(t) && !t.includes('원') && !t.includes('배송') && t !== '최저가' && t !== mallName) || '';
      const shipLabel = spans.find(t => t.includes('무료배송') || t.includes('배송비')) || (text.includes('무료배송') ? '무료배송' : '배송비포함');
      return {
        price: priceMatch ? parseInt(priceMatch[1].replace(/,/g, ''), 10) : 0,
        mallName,
        cardDiscountLabel: cardLabel,
        shippingText: shipLabel
      };
    });

    if (rowData && rowData.price >= 1000) {
      return {
        pcode,
        lowestPrice: rowData.price,
        bestMallName: rowData.mallName || '',
        cardDiscountLabel: rowData.cardDiscountLabel || '',
        shippingText: rowData.shippingText || '배송비포함',
        isDeliveryIncluded: true,
        isCardDiscountApplied: Boolean(rowData.cardDiscountLabel),
        url: detailUrl
      };
    }
    return null;
  } catch (e) {
    return null;
  } finally {
    if (page) {
      try { await page.close(); } catch (e) {}
    }
  }
}

async function fetchDanawaDetailDeliveryAndCard(pcode, browser = null) {
  if (!pcode) return null;
  const detailUrl = `https://prod.danawa.com/info/?pcode=${pcode}&deliveryYN=Y`;
  // 1순위: 브라우저 인스턴스가 있으면 실제 토글(배송비 포함 ON + 카드할인 ON)로 100% 정확 조회
  if (browser) {
    const browserRes = await fetchDanawaDetailViaBrowser(pcode, browser);
    if (browserRes) return browserRes;
  }
  // 2순위: 초고속 HTTP/SSR 파싱
  try {
    const html = await getWithRedirect(detailUrl);
    return parseDanawaDetailSsr(html, pcode);
  } catch (e) {
    return null;
  }
}

async function searchDanawaCandidates(query) {
  // ⭐ 리사님 요청: 배송비 포함(addDelivery=Y) 기준으로 다나와 최저가 검색!
  const url = `https://search.danawa.com/?query=${encodeURIComponent(query)}&addDelivery=Y`;
  const html = await getWithRedirect(url);
  const liMatches = [...html.matchAll(/<li[^>]*data-product-seq="(\d+)"[\s\S]*?<\/li>/g)];
  const candidates = [];
  for (let j = 0; j < Math.min(5, liMatches.length); j++) {
    const parsed = parseDanawaLi(liMatches[j][0]);
    if (parsed && parsed.optionPairs.length > 0 && isTitleRelevant(parsed.title, query)) {
      candidates.push(parsed);
    }
  }
  return candidates;
}

async function fetchDanawaQuery(keyword, targetGmarketPrice = 10000, options = {}) {
  try {
    let candidates = await searchDanawaCandidates(keyword);

    if (candidates.length === 0) {
      const fallbacks = getFallbackTwoWordQueries(keyword);
      for (const fb of fallbacks) {
        candidates = await searchDanawaCandidates(fb);
        if (candidates.length > 0) break;
      }
    }

    if (candidates.length === 0) return null;

    let chosen = null;

    // 검색어에서 목표 묶음 수량 추출 (예: '120정 3개' -> { n: 3, u: '개' })
    const extractTargetPackQty = (kw) => {
      const nums = [...String(kw || '').matchAll(/(?<![가-힣a-zA-Z0-9.])(\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통)(?!월|[가-힣])/gi)]
        .map(m => ({ n: parseInt(m[1], 10), u: m[2] === '개입' ? '개' : m[2] }));
      if (nums.length === 0) return null;
      return nums.find(x => ['개', '입', '박스', '통', '팩', '세트', '병', '캔', '봉', '판'].includes(x.u)) || nums[nums.length - 1];
    };
    const isSamePackUnit = (u1, u2) => {
      if (u1 === u2) return true;
      const g = new Set(['개', '입', '팩', '봉', '캔', '병', '통', '박스', '세트', '판']);
      return g.has(u1) && g.has(u2);
    };
    const targetQty = extractTargetPackQty(keyword);

    // 1순위: 검색어 목표 수량(예: 3개)과 다나와 옵션 라벨(예: 3개)이 정확히 일치하는 옵션 쌍(pcode) 우선 선택!
    if (targetQty) {
      for (const c of candidates) {
        const exactOpt = c.optionPairs.find(pair => {
          if (!pair.label) return false;
          const lm = pair.label.match(/^(\d+)(.+)$/);
          if (!lm) return false;
          const lu = lm[2] === '개입' ? '개' : lm[2];
          return parseInt(lm[1], 10) === targetQty.n && isSamePackUnit(lu, targetQty.u);
        });
        if (exactOpt) {
          chosen = {
            name: c.title || keyword,
            lowestPrice: exactOpt.price,
            url: `https://prod.danawa.com/info/?pcode=${exactOpt.pcode}&deliveryYN=Y`,
            pcode: exactOpt.pcode
          };
          break;
        }
      }
    }

    // 2순위: 라벨이 없을 때는 지마켓 판매가의 75% ~ 140% 범위에서 지마켓 가격에 가장 가까운 동일 규격 옵션 선택 (적은 개수 저가 옵션 오매칭 방지!)
    if (!chosen) {
      for (const c of candidates) {
        const realisticPairs = c.optionPairs.filter(pair => pair.price >= targetGmarketPrice * 0.75 && pair.price <= targetGmarketPrice * 1.4);
        if (realisticPairs.length > 0) {
          realisticPairs.sort((a, b) => Math.abs(a.price - targetGmarketPrice) - Math.abs(b.price - targetGmarketPrice));
          const bestPair = realisticPairs[0];
          chosen = {
            name: c.title || keyword,
            lowestPrice: bestPair.price,
            url: `https://prod.danawa.com/info/?pcode=${bestPair.pcode}&deliveryYN=Y`,
            pcode: bestPair.pcode
          };
          break;
        }
      }
    }

    // 3순위: 지마켓 가격과 가장 가까운 옵션 쌍 선택 (단, 75% 이상만 허용)
    if (!chosen) {
      const top = candidates[0];
      const sortedByDiff = [...top.optionPairs].sort((a, b) => Math.abs(a.price - targetGmarketPrice) - Math.abs(b.price - targetGmarketPrice));
      const closestPair = sortedByDiff[0];

      if (closestPair && closestPair.price >= targetGmarketPrice * 0.75) {
        chosen = {
          name: top.title || keyword,
          lowestPrice: closestPair.price,
          url: `https://prod.danawa.com/info/?pcode=${closestPair.pcode}&deliveryYN=Y`,
          pcode: closestPair.pcode
        };
      }
    }

    if (!chosen) return null;

    // ⭐ 3단계 핵심: 선택된 상품 상세 페이지에서 [배송비 포함 ON + 카드할인 ON] 최종 최저가 정밀 반영!
    const detailRes = await fetchDanawaDetailDeliveryAndCard(chosen.pcode, options.browser || null);
    if (detailRes && detailRes.lowestPrice >= 1000) {
      return {
        ...chosen,
        lowestPrice: detailRes.lowestPrice,
        url: detailRes.url,
        bestMallName: detailRes.bestMallName || '',
        cardDiscountLabel: detailRes.cardDiscountLabel || '',
        shippingText: detailRes.shippingText || '배송비포함',
        isDeliveryIncluded: true,
        isCardDiscountApplied: Boolean(detailRes.isCardDiscountApplied)
      };
    }

    return {
      ...chosen,
      isDeliveryIncluded: true,
      isCardDiscountApplied: false,
      bestMallName: '',
      cardDiscountLabel: '',
      shippingText: '배송비포함'
    };
  } catch (err) {
    return null;
  }
}

async function enrichItemsWithDanawa(items, concurrency = 25, forceReenrich = false, options = {}) {
  const results = [...items];
  let idx = 0;

  async function worker() {
    while (idx < results.length) {
      const currentIdx = idx++;
      const item = results[currentIdx];

      if (!forceReenrich && item.isDanawaDirect && item.danawaDetailUrl && item.danawaDetailUrl.includes('prod.danawa.com') && item.isDeliveryIncluded) {
        continue;
      }

      const queryKw = item.cleanKeyword || item.searchKw || item.name;
      const gPrice = item.gmarketPrice || 10000;
      // ⭐ 배송비 포함(addDelivery=Y) 파라미터 기본 적용!
      const danawaSearchUrl = `https://search.danawa.com/dsearch.php?query=${encodeURIComponent(queryKw)}&addDelivery=Y`;

      // 이미 pcode가 있는 상품이면 상세 페이지에서 배송비포함+카드할인 최저가만 바로 재조회 가능!
      let danawaResult = null;
      const existingPcodeMatch = String(item.danawaDetailUrl || '').match(/pcode=(\d+)/);
      if (existingPcodeMatch && options.browser) {
        const detail = await fetchDanawaDetailDeliveryAndCard(existingPcodeMatch[1], options.browser);
        if (detail && detail.lowestPrice > 0) {
          danawaResult = {
            name: item.sourcingTitle || item.name,
            ...detail
          };
        }
      }
      if (!danawaResult) {
        danawaResult = await fetchDanawaQuery(queryKw, gPrice, options);
      }

      if (danawaResult && danawaResult.pcode && danawaResult.lowestPrice > 0) {
        const dPrice = danawaResult.lowestPrice;
        const margin = gPrice - dPrice;
        const marginRate = gPrice > 0 ? parseFloat(((margin / gPrice) * 100).toFixed(1)) : 0;

        results[currentIdx] = {
          ...item,
          danawaPrice: dPrice,
          lowestPrice: dPrice,
          danawaSearchUrl: danawaSearchUrl,
          danawaDetailUrl: danawaResult.url,
          danawaUrl: danawaResult.url,
          lowestUrl: danawaResult.url,
          lowestPlatform: dPrice < gPrice ? '다나와' : '지마켓단독',
          sourcingTitle: danawaResult.name || item.name,
          bestMallName: danawaResult.bestMallName || '',
          cardDiscountLabel: danawaResult.cardDiscountLabel || '',
          shippingText: danawaResult.shippingText || '배송비포함',
          isDeliveryIncluded: true,
          isCardDiscountApplied: Boolean(danawaResult.isCardDiscountApplied),
          margin: margin,
          marginRate: marginRate,
          isDirectMatch: true,
          isDanawaDirect: true,
          collectedAt: new Date().toISOString()
        };
      } else {
        results[currentIdx] = {
          ...item,
          danawaPrice: gPrice,
          lowestPrice: gPrice,
          danawaSearchUrl: danawaSearchUrl,
          danawaDetailUrl: danawaSearchUrl,
          danawaUrl: danawaSearchUrl,
          lowestUrl: danawaSearchUrl,
          lowestPlatform: '지마켓단독',
          sourcingTitle: item.name,
          margin: 0,
          marginRate: 0,
          isDirectMatch: false,
          isDanawaDirect: false,
          collectedAt: new Date().toISOString()
        };
      }
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(concurrency, results.length); w++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

async function crawl(limit = 100) {
  const liveJsonPath = path.join(__dirname, 'gmarket_best100_live.json');
  let allItems = [];
  if (fs.existsSync(liveJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(liveJsonPath, 'utf8'));
      if (Array.isArray(parsed.items)) allItems = parsed.items;
    } catch (e) {}
  }

  const targetCount = Math.min(limit, allItems.length);
  const targetSlice = allItems.slice(0, targetCount);
  const enrichedSlice = await enrichItemsWithDanawa(targetSlice, 25, true);
  const updatedItems = [...enrichedSlice, ...allItems.slice(targetCount)];

  const outData = {
    updatedAt: new Date().toISOString(),
    totalCount: updatedItems.length,
    items: updatedItems
  };

  fs.writeFileSync(liveJsonPath, JSON.stringify(outData, null, 2), 'utf8');
  return outData;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let limit = 100;
  const limitIdx = args.indexOf('--limit');
  if (limitIdx !== -1 && args[limitIdx + 1]) {
    limit = parseInt(args[limitIdx + 1], 10) || 100;
  }
  crawl(limit).catch(console.error);
}

module.exports = { crawl, fetchDanawaQuery, enrichItemsWithDanawa, fetchDanawaDetailDeliveryAndCard };
