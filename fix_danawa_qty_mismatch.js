const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { fetchDanawaDetailDeliveryAndCard } = require('./crawler.js');

const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const LIVE_JSON_PATH = path.join(__dirname, 'gmarket_best100_live.json');
const CACHE_JSON_PATH = path.join(__dirname, 'gmarket_categories_cache.json');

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
  // 다나와는 팩/봉/캔/병/통/박스/입/세트를 괄호 옵션에서 '(10개)' 또는 '(10팩)' 등으로 혼용 표기함!
  const packUnits = new Set(['개', '입', '팩', '봉', '캔', '병', '통', '박스', '세트', '판']);
  return packUnits.has(u1) && packUnits.has(u2);
}

// 검색어에서 다나와 옵션 수량으로 매칭해야 할 핵심 개수 추출 (예: '120정 3개' -> {n:3, u:'개'}, '70매 20팩' -> {n:20, u:'팩'})
function extractTargetPackQty(kw) {
  const nums = extractUnitNums(kw);
  if (nums.length === 0) return null;
  const outer = nums.find(x => ['팩', '박스', '통', '세트', '병', '캔', '봉', '판', '개', '입'].includes(x.u));
  if (outer) return outer;
  return nums[nums.length - 1];
}

// 다나와 실제 h1 제목과 검색어 수량 일치 여부 판정
function isDanawaH1QtyMismatch(kw, h1) {
  if (!kw || !h1) return false;
  const kwNums = extractUnitNums(kw);
  const h1Nums = extractUnitNums(h1);
  if (kwNums.length === 0) return false;

  // 1) 다나와 h1 끝에 '(2개)', '(1개)', '(3개)' 같은 괄호 수량이 있으면 검색어의 묶음 수량과 정확히 비교!
  const parenQty = h1.match(/\((\d+)\s*(개입|개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|판|통)\)/);
  if (parenQty) {
    const hn = parseInt(parenQty[1], 10);
    const hu = normUnit(parenQty[2]);
    const target = extractTargetPackQty(kw);
    if (target && sameUnitGroup(target.u, hu) && target.n !== hn) {
      // 단, 60구 vs 20구 (3개) = 60구 같은 곱셈 총합이 맞으면 통과!
      const h1Inner = h1Nums.find(x => x.u === target.u && x.n !== hn);
      if (!(h1Inner && h1Inner.n * hn === target.n)) {
        return true;
      }
    }
  }

  // 2) 같은 세부단위(정, 캡슐, 포, 구, 캔, 팩, 롤, 매, T 등)의 숫자가 명백히 다른 경우 (예: 60구 vs 20구(1개), 240포 vs 50포, 120정 vs 60정)
  for (const kc of kwNums) {
    const sameInH1 = h1Nums.filter(hc => hc.u === kc.u);
    if (sameInH1.length > 0 && !sameInH1.some(hc => hc.n === kc.n)) {
      // 예: 60구 vs 20구 (3개) -> 20*3 = 60 이면 일치!
      const parenN = parenQty ? parseInt(parenQty[1], 10) : 1;
      if (!sameInH1.some(hc => hc.n * parenN === kc.n)) {
        return true;
      }
    }
  }
  return false;
}

async function launchEdge() {
  const profileDir = path.join(os.tmpdir(), 'edge-fix-qty-' + Date.now());
  const port = 9360 + Math.floor(Math.random() * 20);
  const proc = spawn(EDGE_PATH, [
    '--headless=new',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1280,900',
    'about:blank'
  ]);
  await new Promise(r => setTimeout(r, 2500));
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${port}`,
    defaultViewport: { width: 1280, height: 900 }
  });
  return { browser, proc, profileDir };
}

async function inspectDetailH1(pcode, browser) {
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
    await page.goto(`https://prod.danawa.com/info/?pcode=${pcode}&deliveryYN=Y`, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
    await page.waitForSelector('h1, .prod_tit', { timeout: 2200 }).catch(() => {});
    return await page.evaluate(() => {
      const h1 = document.querySelector('h1, .prod_tit, .top_summary h3');
      return (h1 && h1.textContent ? h1.textContent : document.title || '').replace(/상품비교/g, '').replace(/: 다나와 가격비교/g, '').replace(/\s+/g, ' ').trim();
    });
  } catch (e) {
    return '';
  } finally {
    if (page) try { await page.close(); } catch (e) {}
  }
}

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
    await page.goto(detailUrl, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
    await page.waitForSelector('[data-testid="ProductPriceInfo-shop-table"]', { timeout: 5000 }).catch(() => {});

    const deliveryToggle = await page.$('button[data-testid="ProductPriceInfo-delivery-toggle"]');
    if (deliveryToggle) {
      const checked = await page.evaluate(el => el.getAttribute('aria-checked'), deliveryToggle);
      if (checked !== 'true') {
        await deliveryToggle.click();
        await new Promise(r => setTimeout(r, 500));
      }
    }
    const cardToggle = await page.$('button[data-testid="ProductPriceInfo-card-toggle"]');
    if (cardToggle) {
      const checked = await page.evaluate(el => el.getAttribute('aria-checked'), cardToggle);
      if (checked !== 'true') {
        await cardToggle.click();
        await new Promise(r => setTimeout(r, 700));
      }
    }

    const res = await page.evaluate(() => {
      const h1El = document.querySelector('h1, .prod_tit, .top_summary h3');
      const h1 = (h1El && h1El.textContent ? h1El.textContent : document.title || '').replace(/상품비교/g, '').replace(/: 다나와 가격비교/g, '').replace(/\s+/g, ' ').trim();
      const row = document.querySelector('li[data-testid="ProductPriceInfo-shop-row-0"]');
      if (!row) return { h1, price: 0 };
      const text = (row.innerText || '').replace(/\s+/g, ' ').trim();
      const priceMatch = text.match(/([0-9,]{4,})\s*원/);
      const img = row.querySelector('img[alt]');
      const mallName = img ? (img.getAttribute('alt') || '').trim() : '';
      const spans = [...row.querySelectorAll('span')].map(s => (s.textContent || '').trim()).filter(Boolean);
      const cardLabel = spans.find(t => /카드|페이|포인트|멤버십|할인|스마일|와우|신세계|롯데|삼성|현대|국민|신한|우리|하나|농협|비씨|BC|NH|KB/i.test(t) && !t.includes('원') && !t.includes('배송') && t !== '최저가' && t !== mallName) || '';
      const shipLabel = spans.find(t => t.includes('무료배송') || t.includes('배송비')) || (text.includes('무료배송') ? '무료배송' : '배송비포함');
      return {
        h1,
        price: priceMatch ? parseInt(priceMatch[1].replace(/,/g, ''), 10) : 0,
        mallName,
        cardDiscountLabel: cardLabel,
        shippingText: shipLabel
      };
    });

    if (res && res.price >= 1000) {
      return {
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
    await page.waitForSelector('li[data-product-seq], li.prod_item', { timeout: 4200 }).catch(() => {});

    const candidates = await page.evaluate(() => {
      const lis = [...document.querySelectorAll('li[data-product-seq], li.prod_item')].slice(0, 5);
      return lis.map(li => {
        const mainPcode = li.getAttribute('data-product-seq') || '';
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
          if (qtyM && !entry.label) {
            entry.label = qtyM[1].replace(/\s+/g, '');
          }
          optMap.set(pc, entry);
        }
        return {
          mainPcode,
          title,
          options: [...optMap.values()].filter(o => o.price >= 1000)
        };
      }).filter(c => c.options.length > 0);
    });

    if (candidates.length === 0) return null;

    const targetQty = extractTargetPackQty(query);

    // 1순위: 검색어 목표 수량(예: 3개)과 정확히 일치하는 라벨을 가진 옵션 선택!
    for (const c of candidates) {
      if (targetQty) {
        const exactOpt = c.options.find(o => {
          if (!o.label) return false;
          const m = o.label.match(/^(\d+)(.+)$/);
          if (!m) return false;
          return parseInt(m[1], 10) === targetQty.n && sameUnitGroup(normUnit(m[2]), targetQty.u);
        });
        if (exactOpt) {
          return { pcode: exactOpt.pcode, title: c.title, label: exactOpt.label, price: exactOpt.price };
        }
      }
    }

    // 2순위: 후보 제목 자체가 검색어 수량과 모순되지 않고 가격이 지마켓가 75%~140% 사이인 옵션
    for (const c of candidates) {
      if (isDanawaH1QtyMismatch(query, c.title)) continue;
      const close = c.options.filter(o => o.price >= gPrice * 0.75 && o.price <= gPrice * 1.4);
      if (close.length > 0) {
        close.sort((a, b) => Math.abs(a.price - gPrice) - Math.abs(b.price - gPrice));
        return { pcode: close[0].pcode, title: c.title, label: close[0].label, price: close[0].price };
      }
    }

    return null;
  } catch (e) {
    return null;
  } finally {
    if (page) try { await page.close(); } catch (e) {}
  }
}

async function run() {
  const liveOnly = process.argv.includes('--live-only');
  const allQty = process.argv.includes('--all-qty');
  const live = JSON.parse(fs.readFileSync(LIVE_JSON_PATH, 'utf8'));
  const cache = JSON.parse(fs.readFileSync(CACHE_JSON_PATH, 'utf8'));

  const candidateMap = new Map();
  const addIfSuspect = (it) => {
    if (!it || !it.name || !it.goodsCode) return;
    const m = String(it.danawaDetailUrl || '').match(/pcode=(\d+)/);
    if (!m) return;
    if (candidateMap.has(it.goodsCode)) return;

    const kw = it.cleanKeyword || '';
    const title = it.sourcingTitle || '';
    const hasTitleMismatch = isDanawaH1QtyMismatch(kw, title);
    const hasAnyQty = /\d+\s*(?:개|입|팩|봉|캔|병|롤|매|구|포|정|캡슐|스틱|T|박스|세트|통|판|알)(?![가-힣])/.test(kw);
    const hasMulti = /(?:[2-9]|\d{2,})\s*(?:개|입|팩|봉|캔|병|롤|매|구|포|박스|세트|통|판)(?![가-힣])/.test(kw);
    const hasPositiveMargin = (it.danawaPrice || 0) > 0 && (it.danawaPrice || 0) < (it.gmarketPrice || 0);
    const alreadyVerifiedH1 = Boolean(it.qtyVerified) || /\(\d+\s*(?:개|팩|박스|통|병|캔|봉|입|포|정|캡슐|롤|매|구|세트)\)/.test(title);

    const shouldCheck = allQty
      ? (hasTitleMismatch || (hasAnyQty && !alreadyVerifiedH1))
      : (hasTitleMismatch || (hasMulti && hasPositiveMargin && !alreadyVerifiedH1));

    if (shouldCheck) {
      candidateMap.set(it.goodsCode, {
        goodsCode: it.goodsCode,
        name: it.name,
        kw,
        gPrice: it.gmarketPrice || 0,
        oldPcode: m[1],
        oldPrice: it.danawaPrice || 0,
        oldTitle: title
      });
    }
  };

  (live.items || []).forEach(addIfSuspect);
  if (!liveOnly) {
    Object.values(cache).forEach(cat => (cat.items || []).forEach(addIfSuspect));
  }

  const targets = [...candidateMap.values()];
  console.log(`Mode: ${allQty ? 'ALL-QTY (including negative/zero margin)' : (liveOnly ? 'LIVE-ONLY' : 'POSITIVE-MARGIN')} | Total items to verify via Edge: ${targets.length}`);

  const { browser, proc, profileDir } = await launchEdge();
  const fixMap = new Map();
  const pcodeH1Cache = new Map();

  const saveCheckpoint = () => {
    const applyFix = (it) => {
      if (!it || !it.goodsCode || !fixMap.has(it.goodsCode)) return it;
      const fx = fixMap.get(it.goodsCode);
      const searchUrl = `https://search.danawa.com/dsearch.php?query=${encodeURIComponent(it.cleanKeyword || it.name)}&addDelivery=Y`;
      const gPrice = it.gmarketPrice || 0;

      if (fx.action === 'confirm') {
        return { ...it, sourcingTitle: fx.newTitle || it.sourcingTitle, qtyVerified: true };
      }

      if (fx.action === 'replace') {
        const dPrice = fx.detail.lowestPrice;
        const margin = gPrice - dPrice;
        const marginRate = gPrice > 0 ? parseFloat(((margin / gPrice) * 100).toFixed(1)) : 0;
        const detailUrl = `https://prod.danawa.com/info/?pcode=${fx.pcode}&deliveryYN=Y`;
        return {
          ...it,
          danawaPrice: dPrice,
          lowestPrice: dPrice,
          danawaSearchUrl: searchUrl,
          danawaDetailUrl: detailUrl,
          danawaUrl: detailUrl,
          lowestUrl: detailUrl,
          isDanawaDirect: true,
          sourcingTitle: fx.newTitle,
          qtyVerified: true,
          lowestPlatform: dPrice < gPrice ? '다나와' : '지마켓단독',
          bestMallName: fx.detail.bestMallName || '',
          cardDiscountLabel: fx.detail.cardDiscountLabel || '',
          shippingText: fx.detail.shippingText || '배송비포함',
          isDeliveryIncluded: true,
          isCardDiscountApplied: Boolean(fx.detail.isCardDiscountApplied),
          margin,
          marginRate,
          collectedAt: new Date().toISOString()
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
          isDanawaDirect: false,
          sourcingTitle: '',
          qtyVerified: true,
          lowestPlatform: '지마켓단독',
          bestMallName: '',
          cardDiscountLabel: '',
          isCardDiscountApplied: false,
          margin: 0,
          marginRate: 0
        };
      }
    };

    live.items = (live.items || []).map(applyFix);
    live.updatedAt = new Date().toISOString();
    fs.writeFileSync(LIVE_JSON_PATH, JSON.stringify(live, null, 2), 'utf8');

    Object.keys(cache).forEach(k => {
      if (cache[k] && Array.isArray(cache[k].items)) {
        cache[k].items = cache[k].items.map(applyFix);
      }
    });
    fs.writeFileSync(CACHE_JSON_PATH, JSON.stringify(cache, null, 2), 'utf8');
  };

  try {
    let idx = 0;
    let checked = 0;
    let replaced = 0;
    let detached = 0;
    let confirmedOk = 0;

    async function worker() {
      while (idx < targets.length) {
        const t = targets[idx++];
        let mismatch = isDanawaH1QtyMismatch(t.kw, t.oldTitle);
        let realH1 = t.oldTitle || '';
        if (!mismatch) {
          if (pcodeH1Cache.has(t.oldPcode)) {
            realH1 = pcodeH1Cache.get(t.oldPcode);
          } else {
            realH1 = await inspectDetailH1(t.oldPcode, browser);
            if (realH1 && !realH1.includes('Access Denied')) {
              pcodeH1Cache.set(t.oldPcode, realH1);
            }
          }
          mismatch = realH1 && !realH1.includes('Access Denied') && isDanawaH1QtyMismatch(t.kw, realH1);
        }

        if (mismatch) {
          const found = await searchCorrectPcodeViaBrowser(t.kw, t.gPrice, browser);
          if (found && found.pcode && found.pcode !== t.oldPcode) {
            const detail = await fetchFastDetailAndH1(found.pcode, browser);
            if (detail && detail.lowestPrice >= 1000 && !isDanawaH1QtyMismatch(t.kw, detail.h1 || found.title)) {
              fixMap.set(t.goodsCode, {
                action: 'replace',
                pcode: found.pcode,
                newTitle: detail.h1 || found.title,
                detail
              });
              replaced++;
            } else {
              fixMap.set(t.goodsCode, { action: 'detach', reason: `불일치(${realH1})` });
              detached++;
            }
          } else {
            fixMap.set(t.goodsCode, { action: 'detach', reason: `불일치(${realH1})` });
            detached++;
          }
        } else {
          fixMap.set(t.goodsCode, { action: 'confirm', newTitle: (realH1 && !realH1.includes('Access Denied')) ? realH1 : t.oldTitle });
          confirmedOk++;
        }

        checked++;
        if (checked % 25 === 0 || checked === targets.length) {
          console.log(`Progress: ${checked}/${targets.length} | ok:${confirmedOk} replaced:${replaced} detached:${detached}`);
        }
        if (checked % 100 === 0 && checked < targets.length) {
          saveCheckpoint();
          console.log(`💾 Checkpoint saved at ${checked}/${targets.length}`);
        }
      }
    }

    const CONCURRENCY = 10;
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    saveCheckpoint();
    console.log(`\nDONE! ok=${confirmedOk}, replaced=${replaced}, detached=${detached}`);
  } finally {
    await browser.close().catch(() => {});
    try { proc.kill(); } catch (e) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
