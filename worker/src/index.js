// Quote relay: aggregates Yahoo Finance + TAIFEX into one JSON for the dashboard.

const CACHE_SECONDS = 110;
const DELAY_GRACE_MIN = 20;

// delayMin: typical Yahoo feed delay, measured; shown when the market is not open.
const YAHOO = {
  sox: { name: '費半', symbol: '^SOX', digits: 2, k30: true },
  kospi: { name: '韓股', symbol: '^KS11', digits: 2, delayMin: 20 },
  // Yahoo's trading period ignores the TSE lunch break (11:30-12:30 JST = 02:30-03:30 UTC).
  nikkei: { name: '日經', symbol: '^N225', digits: 2, delayMin: 15, breaksUtc: [[150, 210]] },
  // Front-month contract, the one news and other sites quote. BZ=F rolls to the next month about a week
  // before expiry (10/23: BZ=F 111.70 = Jan, news 116 = Dec), which in backwardation is several dollars off.
  // Yahoo only has the NYMEX copy, which closes an hour before ICE, so CNBC's ICE quote comes first (fetchBrent).
  brent: { name: '布蘭特原油', get symbol() { return brentFront(); }, fallback: 'BZ=F', digits: 2, delayMin: 10 },
  // Yahoo 的外匯日以倫敦午夜（台北 08:00 / 夏令 07:00）切，昨收不是台北收盤；改成台北 16:00 收盤、之後算夜盤（fxSession）
  usdtwd: { name: 'USD/TWD', symbol: 'TWD=X', digits: 3, twClose: true, k30: true },
  us10y: { name: '美債 10Y', symbol: '^TNX', digits: 3, unit: 'yield' },
};

// Brent month M expires on the last business day of M-2 (Dec contract → last business day of October),
// so until then the front month is two months ahead, afterwards three. UK holidays are ignored; if the
// symbol is wrong Yahoo has no data and fetchYahoo falls back to BZ=F.
function brentFront(now = new Date()) {
  const y = now.getUTCFullYear(), m = now.getUTCMonth();
  let last = new Date(Date.UTC(y, m + 1, 0));
  while (last.getUTCDay() === 0 || last.getUTCDay() === 6) last = new Date(last - 86400000);
  const d = new Date(Date.UTC(y, m + (now.getUTCDate() > last.getUTCDate() ? 3 : 2), 1));
  return `BZ${'FGHJKMNQUVXZ'[d.getUTCMonth()]}${String(d.getUTCFullYear()).slice(2)}.NYM`;
}

// Yahoo Taiwan: real-time TW indices and 台指期近一 (WTX&), fetched in one request.
const YAHOO_TW = {
  twii: { name: '加權指數', symbol: '^TWII', digits: 2 },
  txf: { name: '台指期', symbol: 'WTX&', digits: 0 },
  // Holdings card (tw2330 also feeds the TSM ADR premium).
  tw2330: { name: '台積電', symbol: '2330.TW', digits: 0 },
  tw0056: { name: '元大高股息', symbol: '0056.TW', digits: 2 },
  tw00878: { name: '國泰永續高股息', symbol: '00878.TW', digits: 2 },
  tw00685L: { name: '群益臺灣加權正2', symbol: '00685L.TW', digits: 2 },
};

const BREADTH = { breadth: { name: '漲跌家數(上市)' } };

const CHIPS = {
  foreignOi: { name: '外資淨OI' },
  retailRatio: { name: '小台散戶多空比' },
};

const ORDER = ['twii', 'txf', 'breadth', 'usdtwd', 'sox', 'kospi', 'nikkei', 'brent', 'us10y', 'foreignOi', 'retailRatio'];

const NAMES = Object.fromEntries(
  Object.entries({ ...YAHOO, ...YAHOO_TW, ...BREADTH, ...CHIPS }).map(([id, cfg]) => [id, cfg.name]),
);

// TAIFEX publishes institutional positions once a day after the close (~15:00 Taipei).
const CHIPS_RETRY_SECONDS = 600;  // retry every 10 min after 14:00 until the day's data is in
const HOLIDAYS_CACHE_SECONDS = 86400;

import S2T from './s2t.json';
import { FLASH_HEADERS, FLASH_URL, NEWS_URLS, makeConverter, newsExcluded, newsMatch, parseImportant, parseJin10 } from './jin10.js';
import { checkTyphoon } from './typhoon.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// Per-isolate fallback when an upstream call fails.
const lastGood = {};
let lastSnapshotSaved = 0;

// TWSE holidays ("YYYY-MM-DD"), refreshed at the start of each build. The cache TTL helpers treat
// them like weekends, so nothing TW-only is refetched on a day with no new data.
let twHolidays = new Set();

function twMarketClosedToday() {
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  return tw.getUTCDay() === 0 || tw.getUTCDay() === 6 || twHolidays.has(tw.toISOString().slice(0, 10));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(env) });
    if (url.pathname === '/guess') { ENV = env; return withCors(await guess(request, env, url.origin, ctx), env); }
    if (url.pathname !== '/quotes') return new Response('Not found', { status: 404 });

    ENV = env;  // 新聞快訊用 KV
    return withCors(await sharedQuotes(url.origin, env, ctx), env);
  },
  // 颱風停班（wrangler.toml 的 crons，每晚 21:30）：查人事總處，臺北市全日停班就記成台股休市日
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkTyphoon(env, UA));
  },
};

// 全球只有一份報價：所有機房都跟同一個 Durable Object 拿，手機和電腦看到的才會一樣（以前各機房各抓各的）。
// 它出任何錯就退回這個機房自己抓。X-Quotes-From：hub＝全球那份，local＝退回自己抓
async function sharedQuotes(origin, env, ctx) {
  try {
    const hub = env.QUOTES_HUB.get(env.QUOTES_HUB.idFromName('quotes'), { locationHint: 'apac' });
    const res = await hub.fetch(`${origin}/quotes`);
    if (!res.ok) throw new Error(`hub HTTP ${res.status}`);
    return tagged(res, 'hub');
  } catch (err) {
    console.error('QuotesHub', err);
    return tagged(await quotesResponse(origin, ctx), 'local');
  }
}
function tagged(response, from) {
  const r = new Response(response.body, response);
  r.headers.set('X-Quotes-From', from);
  return r;
}

// 這個機房快取裡的整份報價；過期就重抓
async function quotesResponse(origin, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(`${origin}/quotes`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  const response = new Response(JSON.stringify(await buildQuotes(origin, ctx)), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${CACHE_SECONDS}`,
    },
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

export class QuotesHub {
  constructor(state, env) {
    this.ctx = { waitUntil: (p) => state.waitUntil(p) };
    ENV = env;
  }

  async fetch(request) {
    const { origin } = new URL(request.url);
    // 同時來的請求共用同一次抓取
    this.pending ??= this.load(origin).finally(() => { this.pending = null; });
    const { body, headers } = await this.pending;
    return new Response(body, { headers });
  }

  async load(origin) {
    // 各來源的請求量全靠 Cache API 控制：這裡用不了快取就不抓（回錯誤，讓機房自己抓），免得每 2 分鐘重抓大檔
    if (!this.cacheOk) {
      const key = new Request(`${origin}/_hub_probe`);
      await caches.default.put(key, new Response('ok', { headers: { 'Cache-Control': 'public, max-age=60' } }));
      if (!(await caches.default.match(key))) throw new Error('Cache API unavailable');
      this.cacheOk = true;
    }
    const res = await quotesResponse(origin, this.ctx);
    return { body: await res.text(), headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } };
  }
}

async function buildQuotes(origin, ctx) {
  twHolidays = new Set((await fetchHolidays(origin, ctx).catch(() => [])).map((h) => h.date ?? h));
  // On a TW market holiday or weekend, once the previous night session has closed (05:00) nothing
  // on Yahoo TW changes until the next trading day, so the batch and breadth are fetched hourly.
  const twNow = new Date(Date.now() + 8 * 3600 * 1000);
  const quiet = twMarketClosedToday() && twNow.getUTCHours() >= 5;
  const day = twNow.toISOString().slice(0, 10);
  const tw = quiet ? cached(origin, ctx, `/_tw_quiet2/${day}`, () => 3600, fetchYahooTw) : fetchYahooTw();
  const chips = fetchChips(origin, ctx);
  const pick = (promise, id) => promise.then((m) => m[id] ?? Promise.reject(new Error(`${id} no data`)));
  const jobs = {
    ...Object.fromEntries(Object.entries(YAHOO).map(([id, cfg]) => [id, id === 'brent' ? fetchBrent(cfg) : fetchYahoo(cfg)])),
    twii: pick(tw, 'twii'),
    txf: pick(tw, 'txf').catch(() => fetchTaifex()),
    breadth: quiet ? cached(origin, ctx, `/_breadth_quiet/${day}`, () => 3600, fetchBreadth) : fetchBreadth(),
    // 名稱以程式碼為準：快取裡的舊資料（休市時會一直沿用）可能帶著改名前的名稱
    foreignOi: pick(chips, 'foreignOi').then((q) => ({ ...q, name: CHIPS.foreignOi.name })),
    retailRatio: pick(chips, 'retailRatio'),
  };

  // 最後成功的報價：整份存成一筆快取（免費方案每次請求最多 50 個子請求，Cache API 讀寫也算在內，
  // 不能每張卡片各寫一次——10/12 就是超過上限，排在最後的金十和外資投信抓取直接失敗）
  let snapshot;
  const lastSnapshot = () => (snapshot ??= loadLast(origin, 'quotes').then((v) => v ?? {}));
  const quotes = await Promise.all(
    ORDER.map(async (id) => {
      try {
        let q = { id, ...(await jobs[id]) };
        if (YAHOO_TW[id]) q = await keepSessionQuote(origin, ctx, q);
        lastGood[id] = q;
        return q;
      } catch (err) {
        // 上游故障（例如 Yahoo HTTP 500）：沿用最後一次成功的報價，標 fault，網頁顯示「故障」而不是錯誤卡片
        const last = lastGood[id] ?? (await lastSnapshot())[id];
        if (last) return { ...last, stale: true, fault: true };
        return { id, name: NAMES[id], error: String(err.message || err) };
      }
    }),
  );

  const [holidays, institutional, margin] = await Promise.all([
    fetchHolidays(origin, ctx).catch(() => []),
    fetchInstitutional(origin, ctx).catch(() => null),
    fetchMargin(origin, ctx).catch(() => null),
  ]);
  // 法人成交比重的分母用加權指數當天的成交金額（Yahoo 分鐘量加總，跟加權卡片的 badge 同一個數字，
  // 也跟 PTT 等常見算法一致）。收盤後記下當天的值，隔天開盤後還能算前一天的比重；沒有就用 FMTQIK 的總成交金額
  if (institutional?.both) {
    const twii = quotes.find((q) => q.id === 'twii');
    const twiiDay = twii?.time ? new Date(twii.time + 8 * 3600 * 1000).toISOString().slice(0, 10) : null;
    let turnover = null;
    if (twiiDay === institutional.date && twii.state !== 'open' && twii.turnover) {
      turnover = twii.turnover;
      if (savedTurnover[twiiDay] !== turnover) { savedTurnover[twiiDay] = turnover; saveLast(origin, ctx, `turnover_${twiiDay}`, turnover); }
    } else {
      turnover = await loadLast(origin, `turnover_${institutional.date}`);
    }
    if (turnover) institutional.share = (institutional.both / (turnover * 1e6 * 2)) * 100;
  }
  // 互不相依的來源一起抓：快取同時過期時不必一個等一個；任何一個失敗都只回 null，不影響其他
  const [announcements, vix, jin10, flows, govBanks] = await Promise.all([
    fetchAnnouncements(origin, ctx, holidays).catch(() => null),
    fetchVix(origin, ctx).catch(() => null),
    fetchJin10(origin, ctx).catch(() => null),
    fetchStockFlows(origin, ctx).catch(() => null),
    fetchGovBanks(origin, ctx).catch(() => null),
  ]);
  let holdings = (await Promise.all(['tw2330', 'tw0056', 'tw00878', 'tw00685L'].map(async (id) => {
    const q = await pick(tw, id).catch(() => null);
    return q && { code: q.symbol.replace('.TW', ''), name: q.name, price: q.price, change: q.change, changePct: q.changePct, time: q.time, auction: q.auction, prev: q.prev, candles: q.candles };
  }))).filter(Boolean);
  if (holdings.length) lastGood.holdings = holdings;
  else holdings = (lastGood.holdings ?? (await lastSnapshot()).holdings ?? []).map((h) => ({ ...h, fault: true }));
  // 一次寫入所有成功的報價（最多每 10 分鐘一次，同一個 isolate 內）
  if (Date.now() - lastSnapshotSaved > 600000) {
    lastSnapshotSaved = Date.now();
    saveLast(origin, ctx, 'quotes', Object.fromEntries(Object.entries(lastGood).filter(([, v]) => !v?.fault && !v?.stale)));
  }
  return { updated: Date.now(), quotes, holidays, institutional, margin, announcements, vix, holdings, jin10, flows, govBanks };
}

// 持股的外資（TWT38U，16:30 起每 10 分鐘試一次）、投信（TWT44U，約 15:00）個股買賣超，單位：張。
// 每張表一天只成功抓一次：拿到當天的就快取到隔天公布時間；還沒公布就每 10 分鐘試一次；
// 抓不到（還沒公布、錯誤）時回傳上一個交易日的，網頁再決定要不要顯示（開盤後到公布前隱藏）
const FLOW_CODES = ['2330', '0056', '00878', '00685L'];
const flowErrors = {};
const savedTurnover = {};

// 八大行庫買賣超（HiStock broker8，robots.txt 允許）：每晚排程存長期歷史，但 GitHub 排程常延遲到半夜，
// 所以 Worker 另外抓當天的。HiStock 約 20:30 更新，20:30 前不抓；拿到當天的就快取到隔天 20:30，還沒更新每 5 分鐘試一次。
// 抓到的存 KV（全球共用）：別的機房已經有今天的就直接用，不再去抓，手機和電腦也不會一個有一個沒有。
// 只回最近 10 天，網頁跟 gov_banks.json 合併
async function fetchGovBanks(origin, ctx) {
  const key = new Request(`${origin}/_govbanks_v2`);
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const kv = ENV?.NEWS_KV;
  const dayOf = (v) => v?.days?.at(-1)?.date ?? '';
  const shared = await kv?.get('govbanks', 'json').catch(() => null);
  let value = await loadLast(origin, 'govbanks');
  if (dayOf(shared) >= dayOf(value)) value = shared ?? value;
  const twToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  const mins = tw.getUTCHours() * 60 + tw.getUTCMinutes();
  const due = !twMarketClosedToday() && mins >= 20 * 60 + 30;
  if (due && value?.days?.at(-1)?.date !== twToday) {
    try {
      const res = await fetch('https://histock.tw/stock/broker8.aspx', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HiStock HTTP ${res.status}`);
      const html = await res.text();
      const m = html.match(/loadChart\(([\s\S]*?)\);/);
      const series = m ? JSON.parse(JSON.parse(m[1]).SumMoney) : [];
      // 沒交易的日子是 0（真實交易日不會剛好 0）
      const days = series.filter(([, v]) => v !== 0)
        .map(([t, v]) => ({ date: new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10), net: Math.round(v * 100) / 100 }))
        .slice(-10);
      // 台積電：同一頁的買超／賣超前 30 名裡有它才有數字（萬元 → 億元），沒上榜就是 null
      const g = html.match(/title="(\d{4}-\d\d-\d\d) [^"]*?\(2330\)[^"]*?(-?[\d,]+)萬/);
      const tsmc = g ? { date: g[1], net: Math.round(Number(g[2].replace(/,/g, '')) / 1000) / 10 } : null;
      if (days.length) { value = { days, tsmc }; saveLast(origin, ctx, 'govbanks', value); }
    } catch (err) {
      flowErrors.govbanks = `${new Date().toISOString()} ${err?.message || err}`;
    }
  }
  // 只有比 KV 新的日期才寫（一天大約一次）
  if (kv && dayOf(value) > dayOf(shared)) ctx.waitUntil(kv.put('govbanks', JSON.stringify(value)).catch(() => {}));
  // dailyTtl 只認整點，20:30 自己算：已有今天的 → 到明天 20:30；還沒到 20:30 → 到今天 20:30；否則 15 分鐘後再試
  const until = (dayOffset) => Math.max(60, Math.round((Date.UTC(tw.getUTCFullYear(), tw.getUTCMonth(), tw.getUTCDate() + dayOffset, 20, 30) - tw.getTime()) / 1000));
  const lastDate = value?.days?.at(-1)?.date;
  const ttl = lastDate === twToday || twMarketClosedToday() ? until(1) : mins < 20 * 60 + 30 ? until(0) : 300;
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
  })));
  return value;
}

async function fetchStockFlows(origin, ctx) {
  const [foreign, trust] = await Promise.all([
    flowTable(origin, ctx, 'TWT38U', 16.5, (r) => r[11]),
    flowTable(origin, ctx, 'TWT44U', 15, (r) => r[5]),
  ]);
  return { foreign, trust };
}
async function flowTable(origin, ctx, table, publishHour, netOf) {
  const key = new Request(`${origin}/_flows_v2/${table}`);
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const get = async (day) => {
    const ymd = day.replace(/-/g, '');
    const res = await fetch(`https://www.twse.com.tw/rwd/zh/fund/${table}?date=${ymd}&response=json`,
      { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`${table} HTTP ${res.status}`);
    const data = await res.json();
    if (data.stat !== 'OK' || data.date !== ymd) return null;
    const net = Object.fromEntries(FLOW_CODES.map((c) => [c, 0]));  // 沒出現在表上＝當天沒買賣
    for (const r of data.data ?? []) {
      const code = String(r[1]).trim();
      if (code in net) net[code] = Math.round(Number(String(netOf(r)).replace(/,/g, '')) / 1000);
    }
    return { date: day, net };
  };
  let value = await loadLast(origin, `flows_${table}`);
  try {
    const [today, prev] = await recentTradingDays(origin, ctx, 2);
    const twToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    if (value?.date !== twToday) {
      const got = (today === twToday ? await get(today) : null) ?? (value?.date >= (today === twToday ? prev : today) ? null : await get(today === twToday ? prev : today));
      if (got) { value = got; saveLast(origin, ctx, `flows_${table}`, got); }
    }
  } catch (err) {
    // 證交所暫時抓不到：沿用上次的，10 分鐘後再試
    flowErrors[table] = `${new Date().toISOString()} ${err?.message || err}`;
  }
  const ttl = value ? dailyTtl(value.date.replace(/-/g, ''), publishHour, 600) : 600;
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
  })));
  return value;
}

// Last successful copy of each quote (Cache API, kept a day), so an upstream outage shows the last
// numbers marked 故障 instead of an error card. Isolates are short-lived, so memory alone isn't enough.
function saveLast(origin, ctx, id, value) {
  ctx.waitUntil(caches.default.put(new Request(`${origin}/_last_v1/${id}`), new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' },
  })));
}
async function loadLast(origin, id) {
  const hit = await caches.default.match(new Request(`${origin}/_last_v1/${id}`));
  return hit ? hit.json() : null;
}

// TAIFEX 臺指選擇權波動率指數: daily 13:45 closes from TAIFEX's monthly files (a few hundred
// bytes each). Returns the latest ~10 closes; the nightly vix_history.json supplies the rest.
async function fetchVix(origin, ctx) {
  const key = new Request(origin + '/_vix');
  const cached = await caches.default.match(key);
  if (cached) return cached.json();

  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  const ym = (y, m) => `${y}${String(m).padStart(2, '0')}`;
  const [y, m] = [tw.getUTCFullYear(), tw.getUTCMonth() + 1];
  const months = [m === 1 ? ym(y - 1, 12) : ym(y, m - 1), ym(y, m)];
  const closes = [];
  for (const month of months) {
    const res = await fetch(`https://www.taifex.com.tw/file/taifex/Dailydownload/vix/log2data/${month}new.txt`, { headers: { 'User-Agent': UA } });
    if (!res.ok) continue;
    for (const [, d, v] of (await res.text()).matchAll(/^(\d{8})\s+\d+\s+([\d.]+)/gm)) {
      closes.push({ date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`, close: Number(v) });
    }
  }
  if (!closes.length) throw new Error('TAIFEX VIX no data');
  const out = { closes: closes.slice(-10) };
  const last = out.closes.at(-1).date.replace(/-/g, '');
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(out), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${dailyTtl(last, 14, 600)}` },
  })));
  return out;
}

// ---- Same-day announcements for the calendar ----
// Each check runs only in its window and caches its own result, so most refreshes make no
// upstream request at all.

const MOPS = 'https://mops.twse.com.tw/mops/api/';
const ETF_DIVIDEND_MONTHS = { '0056': [1, 4, 7, 10], '00878': [2, 5, 8, 11] };

async function cached(origin, ctx, path, ttlFor, compute) {
  const key = new Request(origin + path);
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const value = await compute();
  ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttlFor(value)}` },
  })));
  return value;
}

// 新聞快訊：金十 xnews 首頁＋特朗普專題＋有標題的快訊，標題含關鍵字的（簡轉繁），標題相同只留一則、依時間新到舊。
// 清單存在 Cloudflare KV（NEWS_KV，全球共用一份）：30 分鐘以上沒更新才重抓，所有機房、手機電腦看到同一份。
// 沒綁 KV 時退回每個機房自己的快取。
// 時間：快訊有精確時間；xnews 列表只有「N小时前」（只代表至少 N 小時前），新文章另外抓一次內頁拿精確發布時間
// （每次最多 3 篇；快訊型文章和外部連結抓不到，就沿用看過最早的估計值）
let toTw = null;
let ENV = null;
const NEWS_KEEP = 30;
const NEWS_REFRESH = 30 * 60 * 1000;
const normTitle = (t) => t.replace(/[\s"“”‘’'「」『』]/g, '');

async function articleTime(url) {
  const m = url.match(/^https:\/\/xnews\.jin10\.com\/details\/(\d+)$/);
  if (!m) return null;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    // 頁面裡的資料：發布時間緊接在文章 id 前面（"2026-10-17 13:17:45",232581）
    const t = (await res.text()).match(new RegExp(String.raw`"(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})",${m[1]}[,)\]]`));
    return t ? Date.UTC(t[1], t[2] - 1, t[3], t[4] - 8, t[5], t[6]) : null;
  } catch {
    return null;
  }
}

// 快訊一頁約 20 則（不到 1 小時）：從 since（上次更新）往前補，最多 3 頁，中間有空檔也不會漏
async function flashSince(since) {
  const all = [];
  let maxTime = '';
  for (let page = 0; page < 3; page++) {
    const url = FLASH_URL + (maxTime ? `&max_time=${encodeURIComponent(maxTime)}` : '');
    const res = await fetch(url, { headers: { 'User-Agent': UA, ...FLASH_HEADERS }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`flash HTTP ${res.status}`);
    const data = (await res.json())?.data ?? [];
    all.push(...data);
    const oldest = data.at(-1)?.time;  // 北京時間 "YYYY-MM-DD HH:MM:SS"
    if (!oldest || Date.parse(`${oldest.replace(' ', 'T')}+08:00`) <= since) break;
    maxTime = oldest;
  }
  return parseImportant({ data: all });
}

async function refreshNews(kept, since = Date.now() - 3600000) {
  const pages = await Promise.allSettled([
    ...NEWS_URLS.map(async (url) => {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parseJin10(await res.text());
    }),
    flashSince(since),
  ]);
  if (!pages.some((p) => p.status === 'fulfilled')) return { error: String(pages[0].reason), items: kept };
  toTw ??= makeConverter(S2T);
  const fresh = pages.filter((p) => p.status === 'fulfilled').flatMap((p) => p.value).filter((x) => newsMatch(x.title))
    .map((x) => ({ id: x.url, title: toTw(x.title), time: x.time, ...(x.approx ? { approx: true } : {}) }));
  // 合併：標題相同只留一則；精確時間不變，估的取看過最早的，拿到精確時間就換
  const byTitle = new Map();
  // 之前轉好的標題也補上後來修的用字（「報道」→「報導」、「萬億」→「兆」）
  const fixTw = (x) => ({ ...x, title: x.title.replace(/報道/g, '報導').replace(/萬億/g, '兆').replace(/([計規策籌謀刻])划/g, '$1劃') });
  for (const x of [...kept.filter((k) => !newsExcluded(k.title, toTw)).map(fixTw), ...fresh]) {
    const key = normTitle(x.title);
    const old = byTitle.get(key);
    if (!old) byTitle.set(key, x);
    else if (old.approx && !x.approx) byTitle.set(key, { ...old, time: x.time, approx: undefined });
    else if (old.approx && x.time < old.time) byTitle.set(key, { ...old, time: x.time });
  }
  let items = [...byTitle.values()];
  // 還是估的 xnews 文章：抓內頁拿精確時間（每篇只試一次，每次最多 3 篇）
  await Promise.all(items.filter((y) => y.approx && !y.tried).slice(0, 3).map(async (x) => {  // 同時抓，不一篇篇等
    const t = await articleTime(x.id);
    x.tried = true;
    if (t) { x.time = t; delete x.approx; }
  }));
  items = items.sort((a, b) => b.time - a.time).slice(0, NEWS_KEEP);
  return { items };
}

async function fetchJin10(origin, ctx) {
  const kv = ENV?.NEWS_KV;
  if (kv) {
    const stored = await kv.get('news', 'json').catch(() => null);
    // v2：快訊會往前補抓；舊格式的清單重抓一次（往前補 3 小時，找回換版時漏掉的）
    if (stored?.v === 9 && Date.now() - stored.at < NEWS_REFRESH) return { src: 'kv', items: stored.items.slice(0, 10) };
    const since = stored?.v >= 2 ? stored.at - 5 * 60000 : Date.now() - 3 * 3600000;  // 版本號：排除字改了就重整一次
    // 已經有清單（只是過期）：先回舊的，在背景重抓寫回 KV，不讓整個 /quotes 等新聞（閒置後回來常因此逾時）
    if (stored?.items?.length && stored.v === 9) {
      ctx.waitUntil(refreshNews(stored.items, since).then((out) => {
        if (!out.error) return kv.put('news', JSON.stringify({ v: 9, at: Date.now(), items: out.items }));
      }).catch(() => {}));
      return { src: 'kv-stale', items: stored.items.slice(0, 10) };
    }
    try {
      // KV 第一次用（還是空的）：拿這個機房原本記住的清單當底，不從零開始
      const out = await refreshNews(stored?.items ?? (await loadLast(origin, 'news4')) ?? [], since);
      if (!out.error) ctx.waitUntil(kv.put('news', JSON.stringify({ v: 9, at: Date.now(), items: out.items })));
      return { ...out, src: 'kv-refresh', items: out.items.slice(0, 10) };
    } catch (err) {
      return { error: String(err), items: (stored?.items ?? []).slice(0, 10) };
    }
  }
  // 沒綁 KV：每個機房自己的快取（抓失敗或沒東西時只快取 5 分鐘）
  return cached(origin, ctx, '/_jin10_v10', (v) => (v?.items?.length && !v.error ? 1800 : 300), async () => {
    const kept = (await loadLast(origin, 'news4')) ?? [];
    try {
      const out = await refreshNews(kept);
      if (!out.error && out.items.length) saveLast(origin, ctx, 'news4', out.items);
      return { ...out, src: 'cache', items: out.items.slice(0, 10) };
    } catch (err) {
      return { error: String(err), items: kept.slice(0, 10) };
    }
  });
}

async function mops(api, body) {
  const res = await fetch(MOPS + api, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`MOPS ${api} HTTP ${res.status}`);
  const data = await res.json();
  if (data.code !== 200) throw new Error(`MOPS ${api}: ${data.message}`);
  return data.result;
}

async function fetchAnnouncements(origin, ctx, holidays) {
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  const [y, m, d] = [tw.getUTCFullYear(), tw.getUTCMonth() + 1, tw.getUTCDate()];
  const mins = tw.getUTCHours() * 60 + tw.getUTCMinutes();
  const today = tw.toISOString().slice(0, 10);
  const holidaySet = new Set(holidays.map((h) => h.date ?? h));
  const isBusinessDay = (t) => ![0, 6].includes(t.getUTCDay()) && !holidaySet.has(t.toISOString().slice(0, 10));
  const out = { date: today, revenue: null, dividends: [] };

  // TSMC monthly revenue: released on the 10th (or the previous business day) at ~13:30.
  let revDay = new Date(Date.UTC(y, m - 1, 10));
  while (!isBusinessDay(revDay)) revDay = new Date(revDay.getTime() - 86400000);
  if (revDay.toISOString().slice(0, 10) === today && mins >= 13 * 60 + 45) {
    out.revenue = await cached(origin, ctx, `/_ann/rev/${today}`, (v) => (v ? 2 * 86400 : 600), async () => {
      const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1];
      const [qy, qm] = pm === 1 ? [py - 1, 12] : [py, pm - 1];
      const revenue = (yy, mm) => mops('t05st10_ifrs', {
        companyId: '2330', dataType: '2', season: '', year: String(yy - 1911), month: String(mm), subsidiaryCompanyId: '',
      });
      try {
        const cur = await revenue(py, pm);
        const prev = await revenue(qy, qm);
        const num = (s) => Number(String(s).replace(/,/g, ''));
        const thisMonth = num(cur.data.find((r) => r[0] === '本月')[1]);
        const lastMonth = num(prev.data.find((r) => r[0] === '本月')[1]);
        const yoy = num(cur.data.find((r) => r[0] === '增減百分比')[1]);  // first one: vs same month last year
        return { month: pm, yoy, mom: (thisMonth / lastMonth - 1) * 100 };
      } catch {
        return null;  // not published yet: retry in 10 min
      }
    });
  }

  // TSMC dividend: a board resolution on 股利 in today's MOPS material news, weekdays 14:00-19:00.
  if (isBusinessDay(new Date(Date.UTC(y, m - 1, d))) && mins >= 14 * 60 && mins < 19 * 60) {
    const div = await cached(origin, ctx, `/_ann/tsmcdiv/${today}`, (v) => (v.amount ? 86400 : 3600), async () => {
      const news = await mops('t146sb05', { companyId: '2330' });
      const rocToday = `${y - 1911}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
      const item = (news.recent_important_news?.data ?? [])
        .find(([date, title]) => date === rocToday && title.includes('股利') && title.includes('決議'));
      if (!item) return {};
      const detail = await mops('t05st01_detail', item[2].parameters);
      const text = detail.data?.[0]?.at(-1) ?? '';
      const amount = text.match(/每股(?:配發|現金股利)?\s*(?:新台幣)?\s*([\d.]+)\s*元/)?.[1];
      return amount ? { amount: Number(amount) } : {};
    }).catch(() => ({}));
    if (div.amount) out.dividends.push(`台積電宣布配息${+div.amount.toFixed(2)}元`);
  }

  // ETF distributions: announced on the first business day of the distribution month (around 17:00
  // when that is the 1st). Shown only on that day, once the amount is on the Yahoo TW calendar page.
  let firstBiz = 1;
  while (firstBiz <= 7 && !isBusinessDay(new Date(Date.UTC(y, m - 1, firstBiz)))) firstBiz++;
  for (const [code, months] of Object.entries(ETF_DIVIDEND_MONTHS)) {
    if (!months.includes(m) || d !== firstBiz || (d === 1 && mins < 17 * 60)) continue;
    const found = await cached(origin, ctx, `/_ann/etf/${code}/${today}`, (v) => (v.cash ? 86400 : 1800), async () => {
      const html = await fetch(`https://tw.stock.yahoo.com/quote/${code}.TW/calendar`, { headers: { 'User-Agent': UA } }).then((r) => r.text());
      for (const chunk of html.split('"eventType":"').slice(1)) {
        if (!chunk.startsWith('dividend"')) continue;
        const detail = chunk.match(/"detail":(\{[^}]*\})/);
        if (!detail) continue;
        const dv = JSON.parse(detail[1]);
        const ex = (dv.exDate ?? '').slice(0, 10);
        if (dv.cash && ex.slice(0, 7) === today.slice(0, 7) && ex >= today) return { cash: Number(dv.cash), exDate: ex };
      }
      return {};
    }).catch(() => ({}));
    if (found.cash) out.dividends.push(`${code}宣布配息${+found.cash.toFixed(4)}元`);
  }
  return out;
}

// TWSE (上市) margin maintenance ratio and balance change, from the website reports published
// ~21:00 Taipei. ratio = sum(margin lots * 1000 * close) / total margin amount.
async function fetchMargin(origin, ctx) {
  const cache = caches.default;
  const key = new Request(origin + '/_margin');
  const lastKey = new Request(origin + '/_margin_last');
  const cached = await cache.match(key);
  if (cached) return cached.json();

  const last = await cache.match(lastKey).then((r) => (r ? r.json() : null));
  const get = async (url) => {
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`TWSE HTTP ${res.status}`);
    return res.json();
  };
  const table = (report, title) => report.tables?.find((t) => (t.title ?? '').includes(title));
  const num = (s) => Number(String(s).replace(/,/g, ''));

  // Without a date the report returns the latest day that has margin data.
  const margin = await get('https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?selectType=ALL&response=json');
  if (margin.stat !== 'OK') throw new Error('TWSE MI_MARGN no data');
  const ymd = margin.date;
  if (last?.date === `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`) {
    // Nothing new yet: keep serving the last result and check again later.
    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(last), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${dailyTtl(ymd, 21, 900)}` },
    })));
    return last;
  }

  const amountRow = table(margin, '信用交易統計').data.find((r) => r[0].startsWith('融資金額'));
  const amount = num(amountRow[5]) * 1000;      // 今日餘額 (仟元 -> 元)
  const amountPrev = num(amountRow[4]) * 1000;  // 前日餘額
  const lots = table(margin, '融資融券彙總').data.map((r) => [r[0], num(r[6])]);  // 融資今日餘額 (張)

  const quotes = await get(`https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymd}&type=ALLBUT0999&response=json`);
  const closeTable = table(quotes, '每日收盤行情');
  if (quotes.date !== ymd || !closeTable) throw new Error('TWSE MI_INDEX not ready');
  const price = new Map(closeTable.data.map((r) => [r[0], num(r[8])]));
  const marketValue = lots.reduce((s, [code, n]) => s + (price.get(code) > 0 ? n * 1000 * price.get(code) : 0), 0);

  const out = {
    date: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`,
    ratio: Math.round((marketValue / amount) * 10000) / 100,
    balance: Math.round(amount / 1e6) / 100,                       // 億元
    balanceChange: Math.round((amount - amountPrev) / 1e6) / 100,  // 億元
    prev: last?.ratio ?? null,  // previous trading day's ratio, if this colo still has it
  };
  const store = (k, ttl) => cache.put(k, new Response(JSON.stringify(out), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
  }));
  ctx.waitUntil(store(key, dailyTtl(ymd, 21, 900)));
  ctx.waitUntil(store(lastKey, 7 * 86400));
  return out;
}

// TWSE 三大法人買賣金額 (BFI82U), latest trading day, in NT$ 億. Published ~15:00 Taipei.
async function fetchInstitutional(origin, ctx) {
  const cache = caches.default;
  const key = new Request(origin + '/_institutional_v4');
  const cached = await cache.match(key);
  if (cached) return cached.json();

  const res = await fetch('https://www.twse.com.tw/rwd/zh/fund/BFI82U?type=day&response=json', { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`TWSE BFI82U HTTP ${res.status}`);
  const data = await res.json();
  if (data.stat !== 'OK') throw new Error('TWSE BFI82U no data');

  const net = Object.fromEntries(data.data.map((r) => [r[0], Number(r[3].replace(/,/g, '')) / 1e8]));
  const sum = (prefix) => Object.entries(net).filter(([k]) => k.startsWith(prefix)).reduce((s, [, v]) => s + v, 0);
  const out = {
    date: `${data.date.slice(0, 4)}-${data.date.slice(4, 6)}-${data.date.slice(6, 8)}`,
    foreign: sum('外資'),   // 外資及陸資 + 外資自營商
    trust: sum('投信'),
    dealer: sum('自營商'),  // 自行買賣 + 避險
    total: net['合計'],
  };
  // 法人成交比重 = (三大法人買進 + 賣出) / (大盤成交金額 × 2)；大盤成交金額取證交所 FMTQIK（每月一張表）
  try {
    const row = data.data.find((r) => r[0] === '合計');
    const both = Number(row[1].replace(/,/g, '')) + Number(row[2].replace(/,/g, ''));
    const fm = await fetch(`https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${data.date}&response=json`,
      { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) }).then((r) => r.json());
    const roc = `${Number(data.date.slice(0, 4)) - 1911}/${data.date.slice(4, 6)}/${data.date.slice(6, 8)}`;
    const day = fm?.data?.find((r) => r[0] === roc);
    const turnover = day ? Number(day[2].replace(/,/g, '')) : 0;
    out.both = both;  // 元；網頁上的比重改用加權指數的成交金額（跟加權卡片的「成交XXXX億」同一個數字），見下方
    if (turnover) out.share = (both / (turnover * 2)) * 100;
  } catch {
    // 拿不到成交金額就不顯示比重，其他照常
  }

  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${institutionalTtl(data.date)}` },
  })));
  return out;
}

// TWSE sometimes corrects the day's numbers in the evening (e.g. 投信), so after today's data is
// in, recheck once at 18:00 and once at 21:00, then hold it until the next afternoon.
function institutionalTtl(dataDate) {
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  const today = tw.toISOString().slice(0, 10).replace(/-/g, '');
  if (dataDate !== today) return dailyTtl(dataDate, 15, 120);  // 15:00 後還沒拿到今天的：2 分鐘再試
  const untilHour = (h) => Math.max(60, Math.round((Date.UTC(tw.getUTCFullYear(), tw.getUTCMonth(), tw.getUTCDate(), h) - tw.getTime()) / 1000));
  if (tw.getUTCHours() < 18) return untilHour(18);
  if (tw.getUTCHours() < 21) return untilHour(21);
  return dailyTtl(dataDate, 15);
}

// Cache TTL for data published once per trading day at publishHour (Taipei).
function dailyTtl(dataDate, publishHour, retrySeconds = 300) {
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  const today = tw.toISOString().slice(0, 10).replace(/-/g, '');
  const secondsUntil = (dayOffset, hour) =>
    Math.round(Math.max(60, (Date.UTC(tw.getUTCFullYear(), tw.getUTCMonth(), tw.getUTCDate() + dayOffset, 0, Math.round(hour * 60)) - tw.getTime()) / 1000));
  // Weekends and TWSE holidays bring nothing new: check again at the next day's publish hour.
  if (dataDate === today || twMarketClosedToday()) return secondsUntil(1, publishHour);
  if (tw.getUTCHours() + tw.getUTCMinutes() / 60 < publishHour) return secondsUntil(0, publishHour);  // publishHour 可以是 16.5（16:30）
  return retrySeconds;
}

// TWSE market holidays as [{ date: "YYYY-MM-DD", name }], used by the calendar.
// 颱風假（KV 的 typhoon，cron 查到臺北市全日停班時寫入）也併進來，所有「是不是交易日」的判斷跟著連動
let holidaysMemo = null;
async function fetchHolidays(origin, ctx) {
  if (holidaysMemo && Date.now() - holidaysMemo.at < 600000) return holidaysMemo.value;
  const [twse, typhoon] = await Promise.all([
    fetchHolidaysCached(origin, ctx),
    ENV?.NEWS_KV.get('typhoon', 'json').catch(() => null),
  ]);
  const extra = (typhoon?.days ?? []).filter((d) => !twse.some((h) => (h.date ?? h) === d.date));
  const value = [...twse, ...extra];
  holidaysMemo = { at: Date.now(), value };
  return value;
}
async function fetchHolidaysCached(origin, ctx) {
  const cache = caches.default;
  const key = new Request(origin + '/_holidays_v3');
  const cached = await cache.match(key);
  if (cached) return cached.json();

  // 一次只給一年，而且 12 月中下旬預設就換成隔年的表（2026-12-24 因此漏掉 12/25，夜盤被當成收盤），
  // 所以指定年份；離年底、年初 60 天內再加抓相鄰那一年
  const yearAt = (days) => new Date(Date.now() + (8 + days * 24) * 3600000).getUTCFullYear();
  const year = yearAt(0);
  const out = await fetchHolidayYear(year);
  if (!out.length) throw new Error(`TWSE holidays ${year} empty`);
  let complete = true;
  for (const y of new Set([yearAt(-60), yearAt(60)])) {
    if (y === year) continue;
    try { out.push(...await fetchHolidayYear(y)); } catch { complete = false; }  // 沒抓齊就不存，下次再抓
  }
  if (complete) {
    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${HOLIDAYS_CACHE_SECONDS}` },
    })));
  }
  return out;
}

// 還沒公布的年份回空陣列
async function fetchHolidayYear(year) {
  const res = await fetch(`https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule?response=json&date=${year}0101`, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`TWSE HTTP ${res.status}`);
  // Rows like 國曆新年開始交易日 / 農曆春節前最後交易日 are trading days.
  return ((await res.json()).data ?? [])
    .filter(([date, name]) => date.startsWith(`${year}-`) && !name.includes('交易日'))
    .map(([date, name, description]) => {
      const [m, d] = [Number(date.slice(5, 7)), Number(date.slice(8, 10))];
      // e.g. "國慶日為10月10日適逢星期六，於10月9日（星期五）補假。"
      const bridge = (description ?? '').includes(`於${m}月${d}日`) && description.includes('補假');
      // "市場無交易，僅辦理結算交割作業" (days around Lunar New Year) has no holiday name.
      return { date, name: name.includes('無交易') ? '' : name.replace(/\s+/g, '') + (bridge ? '補假' : '') };
    });
}

async function fetchYahoo(cfg) {
  try {
    return await fetchYahooOne(cfg);
  } catch (e) {
    if (!cfg.fallback) throw e;
    return fetchYahooOne({ ...cfg, symbol: cfg.fallback });
  }
}

// 布蘭特：CNBC 的 ICE 報價（不用金鑰，一次請求拿近兩個月份），抓不到或格式不對就退回 Yahoo 的 NYMEX。
// ICE 比 NYMEX 晚一小時收盤（台灣 06:00），這一小時兩邊可以差到 1 美元。
const CNBC_BRENT = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol'
  + '?symbols=%40LCO.1%7C%40LCO.2&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json';
let brentPrev = null;  // { symbol, prev }：盤中看到的昨收，存在 KV，CNBC 收盤後重設時拿來算漲跌

async function fetchBrent(cfg) {
  try {
    return await fetchCnbcBrent(cfg);
  } catch {
    return fetchYahoo(cfg);
  }
}

async function fetchCnbcBrent(cfg) {
  const { name, digits, delayMin } = cfg;
  const res = await fetch(CNBC_BRENT, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`CNBC HTTP ${res.status}`);
  const list = [].concat((await res.json())?.FormattedQuoteResult?.FormattedQuote ?? []);
  // CNBC 的 @LCO.1 到期後不會馬上換月：取第一個還沒過到期日的（到期日當天還算它，跟 brentFront 一樣）
  const today = new Date().toISOString().slice(0, 10);
  const q = list.find((x) => x.expiration_date >= today);
  const price = Number(q?.last);
  if (!(price > 0)) throw new Error('CNBC Brent no data');
  // 收盤後（週末一整個週末）CNBC 把當天重設：開高低 0、UNCH、昨收＝結算價、時間是固定的假時間。
  // 這時昨收用盤中記下的
  const reset = Number(q.open) === 0 && q.change === 'UNCH';
  const kv = ENV?.NEWS_KV;
  let prev = Number(q.previous_day_closing);
  let time = Date.parse(q.last_time);
  if (reset) {
    brentPrev ??= await kv?.get('brent_prev', 'json').catch(() => null);
    if (brentPrev?.symbol !== q.altSymbol) {
      // 還沒記過（例如剛部署）：借 Yahoo 同一口 NYMEX 合約的昨收（照 ICE 結算）。LCOF7 ↔ BZF27.NYM
      const y = await fetchYahoo(cfg).catch(() => null);
      if (!(y?.prev > 0) || y.symbol[2] !== q.altSymbol[3] || y.symbol[4] !== q.altSymbol[4]) {
        throw new Error('CNBC Brent reset, no saved previous close');
      }
      brentPrev = { symbol: q.altSymbol, prev: y.prev };
      await kv?.put('brent_prev', JSON.stringify(brentPrev)).catch(() => {});
    }
    prev = brentPrev.prev;
    time = nyClose(q.settleDate);
  } else if (prev > 0 && (brentPrev?.symbol !== q.altSymbol || brentPrev.prev !== prev)) {
    brentPrev = { symbol: q.altSymbol, prev };
    await kv?.put('brent_prev', JSON.stringify(brentPrev)).catch(() => {});  // 一天大約只寫一次
  }
  if (!(prev > 0) || !time) throw new Error('CNBC Brent bad fields');
  return {
    name,
    symbol: q.altSymbol,
    source: 'CNBC',
    digits,
    delayMin,
    price,
    prev,
    change: price - prev,
    changePct: ((price - prev) / prev) * 100,
    time,
    state: !reset && Date.now() - time < 30 * 60 * 1000 ? 'open' : 'closed',
  };
}

// ICE 布蘭特在紐約時間 18:00 收盤（台灣 06:00 或 07:00，看美國夏令時間）
function nyClose(day) {
  const hour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' });
  for (const utc of [22, 23]) {
    const t = Date.parse(`${day}T${utc}:00:00Z`);
    if (Number(hour.format(t)) === 18) return t;
  }
  return null;
}

async function fetchYahooOne({ name, symbol, digits, unit, delayMin, breaksUtc, k30, twClose }) {
  const range = twClose ? 'interval=30m&range=5d' : 'interval=5m&range=1d';
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${range}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Yahoo ${symbol} HTTP ${res.status}`);
  const chart = (await res.json())?.chart?.result?.[0];
  const meta = chart?.meta;
  if (!meta || meta.regularMarketPrice == null) throw new Error(`Yahoo ${symbol} no data`);

  const price = meta.regularMarketPrice;
  const prev = (twClose && taipeiClose(chart)) ?? meta.chartPreviousClose ?? meta.previousClose;
  // 30 分 K（設定 k30 的才算）：同一個回應裡的 5 分 K（range=1d 只含一般交易時段）每 30 分鐘合成一根，不多抓
  const candles = !k30 ? undefined : twClose ? fxCandles(chart) : candles30(chart);
  return {
    candles,
    name,
    symbol,
    source: 'Yahoo',
    digits,
    unit,
    delayMin,
    price,
    prev,
    change: prev != null ? price - prev : null,
    changePct: prev ? ((price - prev) / prev) * 100 : null,
    time: meta.regularMarketTime * 1000,
    // Yahoo's trading period for futures (=F, or a contract month like BZZ26.NYM) spans the whole day, so after
    // the 05:00 Taipei close it still says open; judge them by the last trade instead (30 min allows for the ~10 min delay).
    state: /=F$|\.NYM$/.test(symbol)
      ? (Date.now() - meta.regularMarketTime * 1000 < 30 * 60 * 1000 ? 'open' : 'closed')
      : marketState(meta, breaksUtc),
    sessionStart: (meta.currentTradingPeriod?.regular?.start ?? 0) * 1000,
  };
}

// USD/TWD 比照台指期分盤：平日台北 16:00 收盤，之後到隔天 08:00 是夜盤，08:00–16:00 是日盤；週五夜盤接週一日盤。
// 回傳現在這一盤的起點（上一個平日 16:00）和終點（下一個平日 16:00），單位秒
function fxSession(now = Date.now()) {
  const end = new Date(now + 16 * 3600000);  // 台北 16:00＝08:00 UTC，加 16 小時後剛好在 UTC 午夜換日
  const weekend = (d) => [0, 6].includes(d.getUTCDay());
  while (weekend(end)) end.setUTCDate(end.getUTCDate() + 1);
  const start = new Date(end);
  do start.setUTCDate(start.getUTCDate() - 1); while (weekend(start));
  const close = (d) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8) / 1000;
  return { start: close(start), end: close(end) };
}

// 上一個平日台北 16:00 的價格（30 分 K 裡 16:00 前最後一根的收盤）
function taipeiClose(chart, now) {
  const { start } = fxSession(now);
  const closes = chart.indicators?.quote?.[0]?.close ?? [];
  let best = null;
  (chart.timestamp ?? []).forEach((t, i) => {
    if (t < start && t >= start - 6 * 3600 && closes[i] != null) best = closes[i];
  });
  return best == null ? null : Math.round(best * 1000) / 1000;  // 去掉浮點尾數，平盤才不會變成 -0.000
}

// 'open' | 'lunch' | 'closed' (outside the session) | 'holiday' (in session, no trades yet).
// Breaks are [startMin, endMin] in minutes after 00:00 UTC.
function marketState(meta, breaksUtc = []) {
  const period = meta.currentTradingPeriod?.regular;
  if (!period) return undefined;
  const now = Date.now() / 1000;
  if (now < period.start || now >= period.end) return 'closed';
  const d = new Date();
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
  // Delayed feeds keep showing pre-break trades for a while, so stretch the break
  // until a post-break trade shows up (at most DELAY_GRACE_MIN).
  const inBreak = breaksUtc.some(([s, e]) =>
    mins >= s && (mins < e || (mins < e + DELAY_GRACE_MIN && meta.regularMarketTime < midnight + e * 60)));
  if (inBreak) return 'lunch';
  // No trade since the session started means a holiday (or delayed data not yet past the open).
  if (meta.regularMarketTime < period.start) return 'holiday';
  return 'open';
}

// TWSE tick size for a stock price.
function tickSize(p) {
  return p < 10 ? 0.01 : p < 50 ? 0.05 : p < 100 ? 0.1 : p < 500 ? 0.5 : p < 1000 ? 1 : 5;
}

// Yahoo Taiwan works from Cloudflare egress, unlike TAIFEX MIS. Returns { id: quote }.
async function fetchYahooTw() {
  const symbols = encodeURIComponent(JSON.stringify(Object.values(YAHOO_TW).map((c) => c.symbol)));
  const url = `https://tw.stock.yahoo.com/_td-stock/api/resource/FinanceChartService.ApacLibraCharts;symbols=${symbols};type=tick`;
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Yahoo TW HTTP ${res.status}`);
  const bySymbol = Object.fromEntries((await res.json()).map((x) => [x.symbol, x.chart]));

  const out = {};
  for (const [id, { name, symbol, digits }] of Object.entries(YAHOO_TW)) {
    const chart = bySymbol[symbol];
    const meta = chart?.meta;
    if (!meta || meta.regularMarketPrice == null) continue;
    const price = meta.regularMarketPrice;
    const prev = meta.previousClose ?? meta.chartPreviousClose;
    // Yahoo puts a trading day's night session on the calendar day before it (Monday's starts "Sun
    // 15:00"), but the real night session starts on the previous trading day (Fri 15:00). Night bars
    // then look days ahead and were dropped, and each Cloudflare location fell back to its own old
    // copy (10/16-17). Shift only the night part (start .. start+14h) back to the previous trading
    // day; 0 on Mon-Thu nights, 2 days after a Friday, more after holidays. Day-session bars are right.
    const fix = nightFix(id === 'txf' ? meta.tradingPeriods?.[0]?.[0]?.start : null);
    meta.regularMarketTime -= fix(meta.regularMarketTime);
    out[id] = {
      name,
      symbol,
      source: 'Yahoo TW',
      digits,
      price,
      prev,
      change: prev != null ? price - prev : null,
      changePct: prev ? ((price - prev) / prev) * 100 : null,
      // Yahoo TW stamps the end of the current minute bar (up to a minute ahead), but after a
      // session it can jump to the next session's end (e.g. 10/12 05:00 on the 10/9 holiday):
      // anything more than 2 minutes ahead is not a trade time.
      time: meta.regularMarketTime * 1000 <= Date.now() + 120000 ? Math.min(meta.regularMarketTime * 1000, Date.now()) : 0,
      state: marketState(meta),
    };
    // regularMarketTime is sometimes stale or stamped ahead (10/12: TXF stuck at 12:16 all afternoon,
    // so the remembered 12:16 quote was shown as 收盤). The minute bars are the ground truth: use the
    // last bar that actually traded, if it is newer than what the meta says.
    {
      const ts = (chart.timestamp ?? []).map((t) => t - fix(t));
      const closes = chart.indicators?.quote?.[0]?.close ?? [];
      let i = ts.length - 1;
      while (i >= 0 && (closes[i] == null || ts[i] * 1000 > Date.now() + 60000)) i--;
      if (i >= 0 && ts[i] * 1000 > out[id].time) {
        out[id].time = Math.min(ts[i] * 1000, Date.now());
        out[id].price = closes[i];
        out[id].change = prev != null ? closes[i] - prev : null;
        out[id].changePct = prev ? ((closes[i] - prev) / prev) * 100 : null;
      }
    }
    // Yahoo's trading period for WTX& covers only the day session, so judge TXF by its last
    // trade instead: trading if it printed within 10 minutes, and 15:00-05:00 is the night session.
    if (id === 'txf') {
      // Between sessions (13:45-15:00, 05:00-08:45) it is closed even while the last print is under
      // 10 minutes old; otherwise 13:45-13:55 showed 「慢N分」 instead of 收盤.
      const recent = out[id].time && Date.now() - out[id].time < 10 * 60 * 1000;
      const tw = new Date(Date.now() + 8 * 3600 * 1000);
      const hour = tw.getUTCHours();
      const mins = hour * 60 + tw.getUTCMinutes();
      const gap = (mins >= 13 * 60 + 45 && mins < 15 * 60) || (mins >= 5 * 60 && mins < 8 * 60 + 45);
      out[id].state = !recent || gap ? 'closed' : hour >= 15 || hour < 5 ? 'night' : 'open';
    }
    // Holdings: TSMC's closing call auction (for the 尾盤拉雞/殺雞 badge).
    if (id.startsWith('tw')) {
      const q = chart.indicators?.quote?.[0] ?? {};
      // Closing call auction (13:25-13:30): the 13:30 bar against the last continuous trade, in ticks.
      const ts = chart.timestamp ?? [];
      const last = ts.length - 1;
      const hhmm = (t) => new Date((t + 8 * 3600) * 1000).toISOString().slice(11, 16);
      // The auction minutes (13:26-13:29) have no trades, so look back for the last one that did.
      let prev = last - 1;
      while (prev >= 0 && !q.close?.[prev]) prev--;
      if (prev >= 0 && hhmm(ts[last]) === '13:30' && q.close?.[last]) {
        const before = q.close[prev];
        out[id].auction = { ticks: Math.round((q.close[last] - before) / tickSize(before)), volume: q.volume?.[last] ?? 0 };
      }
    }
    // TAIEX per-minute volume is turnover in NT$ millions; the sum is today's cumulative turnover.
    if (id === 'twii') {
      out[id].turnover = (chart.indicators?.quote?.[0]?.volume ?? []).reduce((sum, v) => sum + (v || 0), 0);
    }
    // 15 分 K：加權卡片和持股方塊（盤中）都用，同一個 Yahoo 請求裡的分鐘線，不多抓
    if (id === 'twii' || id.startsWith('tw')) out[id].candles = candles15(chart);
    // 台指期 60 分K（夜盤＋日盤，同一個請求的分鐘線），點卡片下半部才看得到
    if (id === 'txf') out[id].k60 = candles60(chart, fix);
  }
  return out;
}

// After a session ends Yahoo TW rolls WTX& over to the next one: no trade time yet and the
// settlement price as the new reference, so the day's change collapses to a few points.
// Remember the last quote that had a trade time and serve it until the new session trades.
async function keepSessionQuote(origin, ctx, q) {
  const key = new Request(`${origin}/_session2/${q.id}`);
  if (q.time) {
    ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(q), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=345600' },  // 4 days: covers long weekends
    })));
    return q;
  }
  const lastHit = await caches.default.match(key);
  const last = lastHit ? await lastHit.json() : null;
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  const mins = tw.getUTCHours() * 60 + tw.getUTCMinutes();
  // TXF between the 13:45 day close and the 15:00 night open: Yahoo's meta price is already the day's
  // close, but its time points at the night session. The remembered copy lives in this Cloudflare
  // location's cache only and may be hours old if nobody opened the page here (10/12: one location
  // still had 12:16), so take the price from Yahoo and only the previous close from memory.
  if (q.id === 'txf' && q.price != null && mins >= 13 * 60 + 45 && mins < 15 * 60) {
    const [lastTradingDay] = await recentTradingDays(origin, ctx, 1);
    const today = tw.toISOString().slice(0, 10);
    if (lastTradingDay === today) {
      const close = Date.UTC(tw.getUTCFullYear(), tw.getUTCMonth(), tw.getUTCDate(), 13 - 8, 45);
      const prev = last?.prev;
      return { ...q, prev: prev ?? null, change: prev != null ? q.price - prev : null,
        changePct: prev ? ((q.price - prev) / prev) * 100 : null, time: close, state: 'closed' };
    }
  }
  if (last) return { ...last, state: 'closed' };
  // Nothing remembered. Between the 13:45 day close and the 15:00 night open Yahoo compares the
  // close with that day's settlement (a few points, not the day's change), so hide it then.
  // After the 05:00 night close the change vs the day settlement is the night session's change.
  // On holidays there is no day session, so Yahoo's change is still the last night session's.
  if (mins < 13 * 60 + 45 || mins >= 15 * 60) return q;
  const [lastTradingDay] = await recentTradingDays(origin, ctx, 1);
  if (lastTradingDay !== tw.toISOString().slice(0, 10)) return q;
  return { ...q, change: null, changePct: null };
}

// 5-minute bars of the latest regular US session -> 30-minute [open, high, low, close] slots (13 for
// 09:30-16:00; null where there are no trades). Slots count from the session's first bar, so DST
// doesn't matter. Returns undefined when there is nothing usable (the card then shows no chart).
// USD/TWD 的 K 線，固定 17 格：第 1 格是整個夜盤（16:00–08:00）併成一根，後 16 格是日盤 30 分 K（08:00–16:00），還沒到的留空。
// Yahoo 最後一筆是即時價，時間不在整點上，也併進所屬那一格
function fxCandles(chart, now) {
  const { start, end } = fxSession(now);
  const q = chart?.indicators?.quote?.[0] ?? {};
  const dayOpen = end - 8 * 3600;
  const slots = Array(17).fill(null);
  (chart?.timestamp ?? []).forEach((t, i) => {
    const [o, h, l, c] = [q.open?.[i], q.high?.[i], q.low?.[i], q.close?.[i]];
    if (t < start || t >= end || [o, h, l, c].some((v) => v == null)) return;
    const k = t < dayOpen ? 0 : 1 + Math.floor((t - dayOpen) / 1800);
    const s = slots[k];
    slots[k] = s ? [s[0], Math.max(s[1], h), Math.min(s[2], l), c] : [o, h, l, c];
  });
  return slots.some(Boolean) ? slots : undefined;
}

function candles30(chart) {
  const ts = chart?.timestamp ?? [];
  const q = chart?.indicators?.quote?.[0] ?? {};
  const start = chart?.meta?.currentTradingPeriod?.regular?.start;
  const first = ts.find((t, i) => q.close?.[i] != null);
  if (first == null) return undefined;
  // The session start: Yahoo's regular period if it matches these bars' day, else the first bar.
  const t0 = start && start <= first && first - start < 6.5 * 3600 ? start : first;
  const slots = Array(13).fill(null);
  ts.forEach((t, i) => {
    const [o, h, l, c] = [q.open?.[i], q.high?.[i], q.low?.[i], q.close?.[i]];
    if ([o, h, l, c].some((v) => v == null)) return;
    const k = Math.floor((t - t0) / 1800);
    if (k < 0 || k >= 13) return;
    const s = slots[k];
    slots[k] = s ? [s[0], Math.max(s[1], h), Math.min(s[2], l), c] : [o, h, l, c];
  });
  return slots.some(Boolean) ? slots : undefined;
}

// 1-minute bars -> 15-minute [open, high, low, close] for the 09:00-13:30 session (18 slots,
// null where no trades yet). The 13:30 closing auction is folded into the last slot.
// TXF 1-minute bars of the trading day (15:00 night open .. 13:45 day close) -> 19 hourly
// [open, high, low, close] slots: 14 for the night (15:00-05:00), 5 for the day (08:45-13:45).
// fix(t): seconds Yahoo stamped a night bar ahead (see nightFix).
function candles60(chart, fix) {
  const ts = chart.timestamp ?? [];
  const q = chart.indicators?.quote?.[0] ?? {};
  const slots = Array(19).fill(null);
  ts.forEach((t, i) => {
    const [o, h, l, c] = [q.open?.[i], q.high?.[i], q.low?.[i], q.close?.[i]];
    if ([o, h, l, c].some((v) => v == null)) return;
    const tw = new Date((t - fix(t) + 8 * 3600) * 1000);
    const m = tw.getUTCHours() * 60 + tw.getUTCMinutes();
    const slot = m >= 15 * 60 ? Math.floor((m - 900) / 60) : m < 5 * 60 ? 9 + Math.floor(m / 60)
      : m >= 8 * 60 + 45 && m <= 13 * 60 + 45 ? 14 + Math.min(4, Math.floor((m - 525) / 60)) : -1;
    if (slot < 0) return;
    const s = slots[slot];
    slots[slot] = s ? [s[0], Math.max(s[1], h), Math.min(s[2], l), c] : [o, h, l, c];
  });
  return slots.map((s) => s && s.map((v) => Math.round(v)));
}

const isTwTradingDay = (ymd) => {
  const wd = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  return wd >= 1 && wd <= 5 && !twHolidays.has(ymd);
};

// start: Yahoo's trading-period start for TXF (the night session, stamped on the day before the
// trading day). Returns t -> seconds to subtract: the days back to the previous real trading day for
// bars inside the night session, 0 for everything else.
function nightFix(start) {
  if (!start) return () => 0;
  let day = new Date((start + 8 * 3600) * 1000);
  let k = 0;
  while (k < 15 && !isTwTradingDay(day.toISOString().slice(0, 10))) { day = new Date(day - 86400000); k++; }
  const shift = k * 86400;
  return (t) => (t >= start && t <= start + 14 * 3600 ? shift : 0);  // 05:00 close included
}

function candles15(chart) {
  const ts = chart.timestamp ?? [];
  const q = chart.indicators?.quote?.[0] ?? {};
  const slots = Array(18).fill(null);
  ts.forEach((t, i) => {
    const [o, h, l, c] = [q.open?.[i], q.high?.[i], q.low?.[i], q.close?.[i]];
    if ([o, h, l, c].some((v) => v == null)) return;
    const tw = new Date((t + 8 * 3600) * 1000);
    const slot = Math.min(17, Math.floor((tw.getUTCHours() * 60 + tw.getUTCMinutes() - 540) / 15));
    if (slot < 0) return;
    const s = slots[slot];
    slots[slot] = s ? [s[0], Math.max(s[1], h), Math.min(s[2], l), c] : [o, h, l, c];
  });
  return slots.map((s) => s && s.map((v) => Math.round(v * 100) / 100));
}

// Listed (TWSE) advancers/decliners from Yahoo TW's index metadata, intraday.
async function fetchBreadth() {
  const url = 'https://tw.stock.yahoo.com/_td-stock/api/resource/StockServices.stockList;fields=indexMeta;symbols=%5ETWII';
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Yahoo TW breadth HTTP ${res.status}`);
  const [row] = await res.json();
  const im = row?.indexMeta;
  if (!im?.upCount) throw new Error('Yahoo TW breadth no data');
  const n = (k) => Number(im[k]?.raw ?? 0);
  return {
    name: BREADTH.breadth.name,
    symbol: '^TWII',
    source: 'Yahoo TW',
    kind: 'breadth',
    up: n('upCount'),
    down: n('downCount'),
    flat: n('unchangeCount'),
    limitUp: n('limitUpCount'),
    limitDown: n('limitDownCount'),
    time: Math.min(Date.parse(row.regularMarketTime), Date.now()),
  };
}

// TAIFEX OpenAPI daily data: foreign net OI in TX, and the MTX retail long/short ratio
// = -(institutional MTX net OI) / (MTX total OI). Cached separately since it changes daily.
async function fetchChips(origin, ctx) {
  const cache = caches.default;
  const key = new Request(origin + '/_chips_v5');
  const lastKey = new Request(origin + '/_chips_last_v3');
  const cached = await cache.match(key);
  if (cached) return cached.json();

  const last = await cache.match(lastKey).then((r) => (r ? r.json() : null));
  const lastDate = last?.foreignOi?.time ? new Date(last.foreignOi.time + 8 * 3600 * 1000).toISOString().slice(0, 10) : null;
  const days = await recentTradingDays(origin, ctx, 3);
  // The newest trading day whose data should already be out (due from 14:30).
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  // 外資淨OI、散戶多空比：14:30 起就開始找當天的（期交所盤後公布後才拿得到，沒拿到每 10 分鐘再試）
  const beforeDue = tw.getUTCHours() * 60 + tw.getUTCMinutes() < 14 * 60 + 30;
  const expected = days[0] === tw.toISOString().slice(0, 10) && beforeDue ? days[1] : days[0];

  // Already holding the newest published day (e.g. on a market holiday): don't refetch.
  if (last && lastDate >= expected) {
    delete last.foreignOi.stale; delete last.retailRatio.stale;
    // Don't let this "already newest" answer outlive 15:00 on a trading day, when the newer day is due
    // (10/12: a copy cached at 14:5x kept serving 10/8 after another location already had 10/12).
    let ttl = CHIPS_RETRY_SECONDS * 3;
    const todayTw = tw.toISOString().slice(0, 10);
    if (days[0] === todayTw && beforeDue) {
      ttl = Math.max(60, Math.min(ttl, Math.floor((Date.UTC(tw.getUTCFullYear(), tw.getUTCMonth(), tw.getUTCDate(), 14, 30) - tw.getTime()) / 1000)));
    }
    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(last), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
    })));
    return last;
  }

  try {
    const { out, date } = await computeChips(days.filter((d) => !lastDate || d > lastDate), !last);
    // Day-over-day change, against the previous trading day's numbers.
    const prev = await previousChips(origin, ctx, date).catch(() => null);
    if (prev) {
      out.foreignOi.change = out.foreignOi.price - prev.foreignOi;
      out.retailRatio.change = out.retailRatio.price - prev.ratio;
    }
    const store = (k, ttl) => cache.put(k, new Response(JSON.stringify(out), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
    }));
    // The daily report is ~800KB, so avoid refetching it once today's data is in hand.
    ctx.waitUntil(store(key, dailyTtl(date, 14, CHIPS_RETRY_SECONDS)));
    ctx.waitUntil(store(lastKey, 7 * 86400));
    return out;
  } catch (err) {
    // Fall back to the last good result so a bad upstream response does not blank the cards.
    if (!last) throw err;
    const out = structuredClone(last);
    // Yesterday's numbers while today's aren't out yet are normal; only older data is stale.
    const isStale = !lastDate || lastDate < days[1];
    for (const q of Object.values(out)) {
      if (isStale) q.stale = true;
      q.staleReason = String(err?.message || err);
    }
    // Serve the fallback for 10 min instead of retrying TAIFEX on every refresh.
    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600' },
    })));
    return out;
  }
}

// One CSV line -> fields. Handles quoted fields with commas ("1,234") and doubled quotes; a plain
// split(',') would shift every later column when a quoted number has a thousands separator.
function csvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

// TAIFEX OpenAPI serves JSON or CSV (Chinese headers) depending on the edge.
// fields: { name: [jsonKey, csvHeaderRegex] } -> rows of { name: string }.
function parseTaifex(text, fields) {
  text = text.replace(/^﻿/, '').trim();
  const entries = Object.entries(fields);
  if (text.startsWith('[')) {
    return JSON.parse(text).map((r) => Object.fromEntries(entries.map(([k, [jsonKey]]) => [k, String(r[jsonKey] ?? '')])));
  }
  const [header, ...rows] = text.split(/\r?\n/).filter((l) => l.trim()).map(csvLine);
  const idx = entries.map(([k, [, re]]) => [k, header.findIndex((h) => re.test(h))]);
  const missing = idx.filter(([, i]) => i < 0).map(([k]) => k);
  if (missing.length) throw new Error(`TAIFEX CSV missing ${missing.join(',')}`);
  return rows.map((r) => Object.fromEntries(idx.map(([k, i]) => [k, r[i] ?? ''])));
}

// TAIFEX website CSV downloads (Big5). They publish ~15:00, hours before the OpenAPI catches up.
async function taifexWebCsv(path, form) {
  const res = await fetch(`https://www.taifex.com.tw/cht/3/${path}`, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  });
  if (!res.ok) throw new Error(`TAIFEX web HTTP ${res.status}`);
  const text = new TextDecoder('big5').decode(await res.arrayBuffer());
  if (text.trim().split(/\r?\n/).length < 2) throw new Error('TAIFEX web: not published yet');
  return text;
}

// The trading day before `date` (YYYYMMDD): its foreign net OI and retail ratio, from the website
// CSVs for that date. Cached per date, so retries before the 15:00 publication don't refetch it.
async function previousChips(origin, ctx, date) {
  const holidays = new Set((await fetchHolidays(origin, ctx).catch(() => [])).map((h) => h.date ?? h));
  let t = Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8));
  let iso;
  do {
    t -= 86400000;
    iso = new Date(t).toISOString().slice(0, 10);
  } while ([0, 6].includes(new Date(t).getUTCDay()) || holidays.has(iso));

  const cache = caches.default;
  const key = new Request(`${origin}/_chips_day/${iso}`);
  const cached = await cache.match(key);
  if (cached) return cached.json();

  const { out } = parseChips(await fetchChipsWeb(iso.replace(/-/g, '/')));
  const prev = { foreignOi: out.foreignOi.price, ratio: out.retailRatio.price };
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(prev), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=259200' },
  })));
  return prev;
}

// One day's data from the website (default: today), day as "YYYY/MM/DD".
async function fetchChipsWeb(day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '/')) {
  const [inst, daily] = await Promise.all([
    taifexWebCsv('futContractsDateDown', { queryStartDate: day, queryEndDate: day, commodityId: '' }),
    taifexWebCsv('futDataDown', { down_type: '1', commodity_id: 'MTX', commodity_id2: '', queryStartDate: day, queryEndDate: day }),
  ]);
  return { inst, daily, source: 'TAIFEX web' };
}

// The OpenAPI, usually a day behind the website.
async function fetchChipsOpenApi() {
  const base = 'https://openapi.taifex.com.tw/v1/';
  const [instRes, dailyRes] = await Promise.all([
    fetch(base + 'MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate', { headers: { 'User-Agent': UA } }),
    fetch(base + 'DailyMarketReportFut', { headers: { 'User-Agent': UA } }),
  ]);
  if (!instRes.ok || !dailyRes.ok) throw new Error(`TAIFEX OpenAPI HTTP ${instRes.status}/${dailyRes.status}`);
  return { inst: await instRes.text(), daily: await dailyRes.text(), source: 'TAIFEX' };
}

// Trading days ("YYYY-MM-DD", newest first) from today back, skipping weekends and TWSE holidays.
async function recentTradingDays(origin, ctx, count) {
  const holidays = new Set((await fetchHolidays(origin, ctx).catch(() => [])).map((h) => h.date ?? h));
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  let t = Date.UTC(tw.getUTCFullYear(), tw.getUTCMonth(), tw.getUTCDate());
  const out = [];
  while (out.length < count) {
    const d = new Date(t);
    const iso = d.toISOString().slice(0, 10);
    if (![0, 6].includes(d.getUTCDay()) && !holidays.has(iso)) out.push(iso);
    t -= 86400000;
  }
  return out;
}

// Website CSVs for the given trading days, newest first, taking the first complete one. Before
// the ~15:00 publication the day's file is partial (open interest all zero) and is skipped.
// The OpenAPI (a day or more behind) is only a last resort when nothing is cached yet.
async function computeChips(days, allowOpenApi) {
  const errors = [];
  for (const day of days) {
    try {
      return parseChips(await fetchChipsWeb(day.replace(/-/g, '/')));
    } catch (err) {
      errors.push(`${day}: ${err.message}`);
    }
  }
  if (!allowOpenApi) throw new Error(`web ${errors.join('; ') || 'nothing newer'}`);
  try {
    return parseChips(await fetchChipsOpenApi());
  } catch (err) {
    throw new Error(`web ${errors.join('; ')}; openapi: ${err.message}`);
  }
}

function parseChips(src) {
  const inst = parseTaifex(src.inst, {
    date: ['Date', /^日期$/],
    contract: ['ContractCode', /^商品名稱$/],
    item: ['Item', /^身份/],
    oiLong: ['OpenInterest(Long)', /^多方未平倉口數$/],
    oiShort: ['OpenInterest(Short)', /^空方未平倉口數$/],
    oiNet: ['OpenInterest(Net)', /^多空未平倉口數淨額$/],
  });
  const foreign = inst.find((r) => r.contract === '臺股期貨' && r.item.startsWith('外資'));
  const mtxInstNet = inst
    .filter((r) => r.contract.startsWith('小型臺指'))
    .reduce((sum, r) => sum + Number(r.oiNet), 0);

  // After-hours rows carry "-" as OI and spreads have "/" in the month, so both drop out.
  const daily = parseTaifex(src.daily, {
    contract: ['Contract', /^契約/],
    month: ['ContractMonth(Week)', /^到期月份/],
    oi: ['OpenInterest', /^未沖銷契約數$/],
  });
  const mtxOi = daily
    .filter((r) => r.contract === 'MTX' && !r.month.includes('/') && /^\d+$/.test(r.oi))
    .reduce((sum, r) => sum + Number(r.oi), 0);
  const foreignOi = foreign ? Number(foreign.oiLong) + Number(foreign.oiShort) : 0;
  if (!foreignOi || !mtxOi || Number.isNaN(mtxInstNet)) throw new Error(`${src.source}: incomplete data`);

  // 外資台指期當天的多空成交（口數、契約金額千元）：網頁拿來把「外資空單成本（估）」推到當天。
  // 只有官網 CSV 有這幾欄，抓不到（OpenAPI 格式不同）就不帶
  let trade = null;
  try {
    const t = parseTaifex(src.inst, {
      contract: ['ContractCode', /^商品名稱$/], item: ['Item', /^身份/],
      longLots: ['-', /^多方交易口數$/], longAmt: ['-', /^多方交易契約金額/],
      shortLots: ['-', /^空方交易口數$/], shortAmt: ['-', /^空方交易契約金額/],
    }).find((r) => r.contract === '臺股期貨' && r.item.startsWith('外資'));
    const n = (v) => Number(String(v).replace(/,/g, ''));
    if (t && n(t.longLots) >= 0 && n(t.shortLots) >= 0) {
      trade = { longLots: n(t.longLots), longAmt: n(t.longAmt), shortLots: n(t.shortLots), shortAmt: n(t.shortAmt) };
    }
  } catch {}

  const date = foreign.date.replace(/\D/g, ''); // YYYYMMDD
  const dataDate = `${+date.slice(4, 6)}/${+date.slice(6, 8)}`;
  const time = Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8), 15 - 8);
  const ratio = (-mtxInstNet / mtxOi) * 100;
  const out = {
    foreignOi: {
      name: CHIPS.foreignOi.name,
      symbol: 'TX',
      source: src.source,
      kind: 'daily',
      unit: 'lots',
      digits: 0,
      price: Number(foreign.oiNet),
      detail: `多${wan(foreign.oiLong)} 空${wan(foreign.oiShort)}`,
      dataDate,
      time,
      ...(trade ? { trade } : {}),
    },
    retailRatio: {
      name: CHIPS.retailRatio.name,
      symbol: 'MTX',
      source: src.source,
      kind: 'daily',
      unit: 'ratio',
      digits: 2,
      price: ratio,
      detail: ratio >= 0 ? '散戶偏多' : '散戶偏空',
      dataDate,
      time,
    },
  };
  return { out, date };
}

// TAIFEX MIS (fallback): MarketType 0 = day session (08:45-13:45 TW), 1 = night session.
async function fetchTaifex() {
  const first = isDaySession() ? '0' : '1';
  const second = first === '0' ? '1' : '0';
  return (await queryTaifex(first)) ?? (await queryTaifex(second)) ?? Promise.reject(new Error('TAIFEX no data'));
}

async function queryTaifex(marketType) {
  const res = await fetch('https://mis.taifex.com.tw/futures/api/getQuoteList', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({
      MarketType: marketType,
      SymbolType: 'F',
      KindID: '1',
      CID: 'TXF',
      ExpireMonth: '',
      RowSize: '全部',
      PageNo: '',
      SortColumn: '',
      AscDesc: 'A',
    }),
  });
  if (!res.ok) throw new Error(`TAIFEX HTTP ${res.status}`);
  const list = (await res.json())?.RtData?.QuoteList ?? [];

  // First entry is the spot index (TXF-S); the next one is the near-month contract.
  const near = list.find((q) => q.SymbolID !== 'TXF-S' && !q.SymbolID.includes('/'));
  const price = parseFloat(near?.CLastPrice);
  if (!near || Number.isNaN(price)) return null;

  const prev = parseFloat(near.CRefPrice);
  return {
    name: marketType === '0' ? '台指期 近月' : '台指期 近月(夜)',
    symbol: near.SymbolID,
    source: 'TAIFEX',
    digits: 0,
    price,
    prev,
    change: price - prev,
    changePct: ((price - prev) / prev) * 100,
    time: taipeiTime(near.CDate, near.CTime),
  };
}

function isDaySession() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const weekday = now.getUTCDay();
  return weekday >= 1 && weekday <= 5 && mins >= 8 * 60 + 45 && mins <= 13 * 60 + 45;
}

// CDate "YYYYMMDD", CTime "HHMMSS" in Taipei time (UTC+8).
function taipeiTime(cdate, ctime) {
  const today = new Date(Date.now() + 8 * 3600 * 1000);
  const d = /^\d{8}$/.test(cdate ?? '')
    ? [+cdate.slice(0, 4), +cdate.slice(4, 6), +cdate.slice(6, 8)]
    : [today.getUTCFullYear(), today.getUTCMonth() + 1, today.getUTCDate()];
  const t = (ctime ?? '000000').padStart(6, '0');
  return Date.UTC(d[0], d[1] - 1, d[2], +t.slice(0, 2) - 8, +t.slice(2, 4), +t.slice(4, 6));
}

// 12968 -> "1.3萬", 8500 -> "8,500"
function wan(n) {
  n = Number(n);
  return n >= 10000 ? `${(n / 10000).toFixed(1)}萬` : n.toLocaleString('en-US');
}

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Sync',
    'Access-Control-Max-Age': '86400',
  };
}

// 台股競猜（主帳號）：押注存在 KV（guess:owner，{日期: 'up'|'down'}），手機電腦同一份。
// 請求要帶 X-Sync：登入時用密碼 PBKDF2 推出來的同步金鑰；這裡只存它的 SHA-256（GUESS_SYNC_HASH，
// scripts/make_guess_sync.py 產生，公開也沒關係，跟 private-verifier.json 一樣要先猜中密碼）。
// GET 讀全部；POST {pick} 只在交易日 08:30-08:44（台北時間）收，寫進今天，08:45（台指期開盤）後回 403
async function guess(request, env, origin, ctx) {
  const json = (o, status = 200) => new Response(JSON.stringify(o), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
  const token = request.headers.get('X-Sync') || '';
  if (!env.GUESS_SYNC_HASH || !token) return json({ error: 'auth' }, 401);
  const digest = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))));
  if (digest !== env.GUESS_SYNC_HASH) return json({ error: 'auth' }, 401);
  const picks = (await env.NEWS_KV.get('guess:owner', 'json')) ?? {};
  if (request.method === 'GET') return json({ picks });
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  const body = await request.json().catch(() => null);
  if (body?.pick !== 'up' && body?.pick !== 'down') return json({ error: 'pick' }, 400);
  twHolidays = new Set((await fetchHolidays(origin, ctx).catch(() => [])).map((h) => h.date ?? h));
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  const mins = tw.getUTCHours() * 60 + tw.getUTCMinutes();
  if (twMarketClosedToday() || mins < 8 * 60 + 30 || mins >= 8 * 60 + 45) return json({ error: 'closed', picks }, 403);
  picks[tw.toISOString().slice(0, 10)] = body.pick;
  await env.NEWS_KV.put('guess:owner', JSON.stringify(picks));
  return json({ picks });
}

function withCors(response, env) {
  const r = new Response(response.body, response);
  for (const [k, v] of Object.entries(corsHeaders(env))) r.headers.set(k, v);
  return r;
}
