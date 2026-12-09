const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { fetchDanawaDetailDeliveryAndCard } = require('./crawler.js');

const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const LIVE_JSON_PATH = path.join(__dirname, 'gmarket_best100_live.json');
const CACHE_JSON_PATH = path.join(__dirname, 'gmarket_categories_cache.json');

const FOOD_CAT_KEYS = [
  '100000000_ALL',
  '100000005_ALL',
  '100000005_200000037',
  '100000005_200000038',
  '100000005_200000036',
  '100000005_200000034'
];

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
  const mode = process.argv[2] || 'live'; // 'test' | 'live' | 'food' | 'all'
  const { browser, proc, profileDir } = await launchEdge();

  try {
    if (mode === 'test') {
      const res = await fetchDanawaDetailDeliveryAndCard('14368739', browser);
      console.log('TEST RESULT:', JSON.stringify(res, null, 2));
      return;
    }

    const liveData = JSON.parse(fs.readFileSync(LIVE_JSON_PATH, 'utf8'));
    const cacheObj = fs.existsSync(CACHE_JSON_PATH) ? JSON.parse(fs.readFileSync(CACHE_JSON_PATH, 'utf8')) : {};

    const pcodeSet = new Set();
    const collectPcodes = (arr, onlyOutdated = false) => {
      (arr || []).forEach(it => {
        if (!it) return;
        if (onlyOutdated && it.isDeliveryIncluded) return;
        const m = String(it.danawaDetailUrl || '').match(/pcode=(\d+)/);
        if (m) pcodeSet.add(m[1]);
      });
    };

    if (mode === 'live') {
      collectPcodes(liveData.items, false);
    } else if (mode === 'food') {
      collectPcodes(liveData.items, true);
      FOOD_CAT_KEYS.forEach(k => {
        if (cacheObj[k]) collectPcodes(cacheObj[k].items, true);
      });
    } else if (mode === 'all') {
      collectPcodes(liveData.items, true);
      Object.values(cacheObj).forEach(cat => collectPcodes(cat.items, true));
    }

    const pcodes = [...pcodeSet];
    console.log(`[Mode: ${mode}] Starting Danawa [배송비포함 ON + 카드할인 ON] live price crawl for ${pcodes.length} unique pcodes...`);

    const pcodeResultMap = new Map();

    const applyUpdate = (item) => {
      const m = String(item.danawaDetailUrl || '').match(/pcode=(\d+)/);
      if (!m) return item;
      const pcode = m[1];
      const info = pcodeResultMap.get(pcode);
      if (!info) return item;

      const searchUrl = item.danawaSearchUrl && !item.danawaSearchUrl.includes('addDelivery=')
        ? item.danawaSearchUrl + (item.danawaSearchUrl.includes('?') ? '&' : '?') + 'addDelivery=Y'
        : item.danawaSearchUrl;
      const detailUrl = `https://prod.danawa.com/info/?pcode=${pcode}&deliveryYN=Y`;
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

    const saveAll = () => {
      liveData.items = (liveData.items || []).map(applyUpdate);
      liveData.updatedAt = new Date().toISOString();
      fs.writeFileSync(LIVE_JSON_PATH, JSON.stringify(liveData, null, 2), 'utf8');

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
        }
      });
      fs.writeFileSync(CACHE_JSON_PATH, JSON.stringify(cacheObj, null, 2), 'utf8');
      return updatedCatItems;
    };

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
        if (done % 20 === 0 || done === pcodes.length) {
          console.log(`Progress: ${done}/${pcodes.length} (success: ${successCount})`);
        }
        if (done % 100 === 0 && done < pcodes.length) {
          saveAll();
          console.log(`💾 Checkpoint saved at ${done}/${pcodes.length}`);
        }
      }
    }

    const CONCURRENCY = 4;
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    const updatedCatItems = saveAll();
    console.log(`\nDONE! Updated ${successCount}/${pcodes.length} pcodes (${updatedCatItems} category entries).`);

    // 38위 확인
    const cat37 = cacheObj['100000005_200000037'];
    const r38 = cat37 && (cat37.items || []).find(x => x.name && x.name.includes('오메가3트리플(6개월분)'));
    if (r38) {
      console.log('Verified 38위:', {
        name: r38.name,
        gmarketPrice: r38.gmarketPrice,
        danawaPrice: r38.danawaPrice,
        cardDiscountLabel: r38.cardDiscountLabel,
        shippingText: r38.shippingText,
        margin: r38.margin,
        marginRate: r38.marginRate
      });
    }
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
