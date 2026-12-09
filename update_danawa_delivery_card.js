const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { fetchDanawaDetailDeliveryAndCard } = require('./crawler.js');

const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const LIVE_JSON_PATH = path.join(__dirname, 'gmarket_best100_live.json');
const CACHE_JSON_PATH = path.join(__dirname, 'gmarket_categories_cache.json');

async function launchEdge() {
  const profileDir = path.join(os.tmpdir(), 'edge-danawa-card-' + Date.now());
  const port = 9310 + Math.floor(Math.random() * 40);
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

async function run() {
  const mode = process.argv[2] || 'test';
  const { browser, proc, profileDir } = await launchEdge();

  try {
    if (mode === 'test') {
      console.log('Testing pcode=103479440 (Rank 41)...');
      const res = await fetchDanawaDetailDeliveryAndCard('103479440', browser);
      console.log('TEST RESULT:', JSON.stringify(res, null, 2));
      return;
    }

    // Full update for all items with pcode in gmarket_best100_live.json
    const liveData = JSON.parse(fs.readFileSync(LIVE_JSON_PATH, 'utf8'));
    const items = liveData.items || [];
    const pcodeSet = new Set();
    items.forEach(it => {
      const m = String(it.danawaDetailUrl || '').match(/pcode=(\d+)/);
      if (m) pcodeSet.add(m[1]);
    });

    const pcodes = [...pcodeSet];
    console.log(`Starting Danawa [배송비포함 ON + 카드할인 ON] crawl for ${pcodes.length} products...`);

    const pcodeResultMap = new Map();
    let idx = 0;
    let done = 0;
    let successCount = 0;

    async function worker() {
      while (idx < pcodes.length) {
        const pcode = pcodes[idx++];
        const res = await fetchDanawaDetailDeliveryAndCard(pcode, browser);
        done++;
        if (res && res.lowestPrice > 0) {
          pcodeResultMap.set(pcode, res);
          successCount++;
        }
        if (done % 10 === 0 || done === pcodes.length) {
          console.log(`Progress: ${done}/${pcodes.length} (success: ${successCount})`);
        }
      }
    }

    const CONCURRENCY = 5;
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    const applyUpdate = (item) => {
      const m = String(item.danawaDetailUrl || '').match(/pcode=(\d+)/);
      const searchUrl = item.danawaSearchUrl && !item.danawaSearchUrl.includes('addDelivery=')
        ? item.danawaSearchUrl + (item.danawaSearchUrl.includes('?') ? '&' : '?') + 'addDelivery=Y'
        : item.danawaSearchUrl;

      if (!m) {
        return {
          ...item,
          danawaSearchUrl: searchUrl || item.danawaSearchUrl
        };
      }
      const pcode = m[1];
      const info = pcodeResultMap.get(pcode);
      const detailUrl = `https://prod.danawa.com/info/?pcode=${pcode}&deliveryYN=Y`;

      if (!info) {
        return {
          ...item,
          danawaSearchUrl: searchUrl || item.danawaSearchUrl,
          danawaDetailUrl: detailUrl,
          danawaUrl: detailUrl,
          lowestUrl: detailUrl
        };
      }

      const gPrice = item.gmarketPrice || 0;
      const dPrice = info.lowestPrice;
      const margin = gPrice - dPrice;
      const marginRate = gPrice > 0 ? parseFloat(((margin / gPrice) * 100).toFixed(1)) : 0;

      return {
        ...item,
        danawaPrice: dPrice,
        lowestPrice: dPrice,
        danawaSearchUrl: searchUrl || item.danawaSearchUrl,
        danawaDetailUrl: detailUrl,
        danawaUrl: detailUrl,
        lowestUrl: detailUrl,
        lowestPlatform: dPrice < gPrice ? '다나와' : '지마켓단독',
        bestMallName: info.bestMallName || '',
        cardDiscountLabel: info.cardDiscountLabel || '',
        shippingText: info.shippingText || '배송비포함',
        isDeliveryIncluded: true,
        isCardDiscountApplied: Boolean(info.isCardDiscountApplied),
        margin,
        marginRate,
        collectedAt: new Date().toISOString()
      };
    };

    // 1. Update gmarket_best100_live.json
    liveData.items = items.map(applyUpdate);
    liveData.updatedAt = new Date().toISOString();
    fs.writeFileSync(LIVE_JSON_PATH, JSON.stringify(liveData, null, 2), 'utf8');

    // 2. Update gmarket_categories_cache.json (matching pcodes across all categories!)
    if (fs.existsSync(CACHE_JSON_PATH)) {
      const cacheObj = JSON.parse(fs.readFileSync(CACHE_JSON_PATH, 'utf8'));
      let updatedCatItems = 0;
      Object.keys(cacheObj).forEach(k => {
        if (cacheObj[k] && Array.isArray(cacheObj[k].items)) {
          cacheObj[k].items = cacheObj[k].items.map(it => {
            const m = String(it.danawaDetailUrl || '').match(/pcode=(\d+)/);
            if (m && pcodeResultMap.has(m[1])) {
              updatedCatItems++;
              return applyUpdate(it);
            }
            return it;
          });
          if (k === '100000000_ALL') {
            cacheObj[k].items = liveData.items;
            cacheObj[k].updatedAt = liveData.updatedAt;
          }
        }
      });
      fs.writeFileSync(CACHE_JSON_PATH, JSON.stringify(cacheObj, null, 2), 'utf8');
      console.log(`Updated gmarket_categories_cache.json (${updatedCatItems} matching items across categories).`);
    }

    const r41 = liveData.items.find(x => x.rank === 41);
    console.log('VERIFY RANK 41:', r41 ? `${r41.name} => ${r41.danawaPrice}원 (${r41.bestMallName} / ${r41.cardDiscountLabel} / ${r41.shippingText})` : 'not found');
  } finally {
    try { await browser.disconnect(); } catch (e) {}
    try { proc.kill(); } catch (e) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
