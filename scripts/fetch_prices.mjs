// Collects the current lowest Steam Community Market price of every CS2 skin, per wear, into prices.json for
// SKINGUESS (skinguess.eu). Runs in GitHub Actions (.github/workflows/prices.yml) in this public repository; the
// result is force-pushed to the `prices` branch and the site reads it from raw.githubusercontent.com.
//
// Steam has no official market API. This walks the market's search results (100 listings per request, only the
// skin categories) slowly and politely. If Steam answers "too many requests", it waits and retries; pages that
// still fail keep the price from the previous run, so a bad run never wipes the list.
//
// Usage: node scripts/fetch_prices.mjs <old prices.json or missing> <new prices.json>
import fs from 'node:fs';

const [, , OLD, OUT] = process.argv;
const WEARS = ['Factory New', 'Minimal Wear', 'Field-Tested', 'Well-Worn', 'Battle-Scarred'];
const TYPES = ['CSGO_Type_Pistol','CSGO_Type_SMG','CSGO_Type_Rifle','CSGO_Type_SniperRifle','CSGO_Type_Shotgun','CSGO_Type_Machinegun','CSGO_Type_Knife','Type_Hands','CSGO_Tool_Taser'];
const QUALITY = ['normal','tournament','unusual']; // no StatTrak
const BASE = process.env.STEAM_BASE || 'https://steamcommunity.com';
const PAGE = 30; // grouped items on the rebuilt Steam Market
const sleep = ms => new Promise(r => setTimeout(r, ms));

// "Souvenir AWP | Dragon Lore (Factory New)" -> { sv: true, name: "AWP | Dragon Lore", wear: 0 }
export function parseName(hash) {
  const m = /^(.*) \(([^()]+)\)$/.exec(hash || '');
  if (!m) return null;
  const wear = WEARS.indexOf(m[2]);
  if (wear < 0) return null;
  let name = m[1], sv = false;
  if (name.includes('StatTrak')) return null;
  if (name.startsWith('Souvenir ')) { sv = true; name = name.slice(9); }
  return { sv, name, wear };
}

// The market search only answers in US dollars, so the euro rate of the European Central Bank is stored with
// the prices and the site converts. <Cube currency='USD' rate='1.0812'/> means 1 euro = 1.0812 dollar.
export function parseEcb(xml) {
  const r = Number((/currency=['"]USD['"]\s+rate=['"]([\d.]+)['"]/.exec(xml || '') || [])[1]);
  const d = (/time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(xml || '') || [])[1] || null;
  return r > 0.5 && r < 2 ? { rate: r, date: d } : null;
}
async function eurRate(fetchFn = fetch) {
  try {
    const r = await fetchFn(process.env.ECB_URL || 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml');
    return r.ok ? parseEcb(await r.text()) : null;
  } catch (e) { return null; }
}

// The new Steam Community Market (November 2026) uses /market/actions or structured
// /market/search; the old /market/search/render/ API started returning HTTP 404.
// Price is seller subtotal + Steam fee + publisher fee (buyer total), in USD cents.
export function parseUsdCents(value) {
  const m = typeof value === 'string' ? /^\$\s?((?:\d{1,3}(?:,\d{3})+|\d+))(?:\.(\d{2}))?$/.exec(value.trim()) : null;
  if (!m) return null;
  const cents = Number(m[1].replaceAll(',', '')) * 100 + Number(m[2] || 0);
  return Number.isSafeInteger(cents) ? cents : null;
}
export function parseMarketRow(it) {
  const p = parseName(it?.strHash) || parseName(it?.asset_description?.market_hash_name);
  if (!p) return null;
  if (Number.isInteger(it.sell_price_cents)) return { ...p, cents: it.sell_price_cents }; // opt-out legacy fallback
  if (it.eCurrency !== 1 || !Number.isInteger(it.cSellOrders) || it.cSellOrders < 0) return null;
  if (it.cSellOrders === 0) return { ...p, cents: null };
  const subtotal = parseUsdCents(it.strMinSellSubtotal);
  if (subtotal == null || !Number.isInteger(it.unSteamFee) || it.unSteamFee < 0 ||
      !Number.isInteger(it.unPublisherFee) || it.unPublisherFee < 0) return null;
  const cents = subtotal + it.unSteamFee + it.unPublisherFee;
  return Number.isSafeInteger(cents) && cents > 0 ? { ...p, cents } : null;
}
export function marketRequests(start, wear=0) {
  if(!Number.isInteger(wear)||wear<0||wear>=WEARS.length)throw new Error('Invalid wear filter');
  const q = [{ appid:730, count:PAGE, start, sort:1, direction:1,
    filters:{ Type:TYPES, Quality:QUALITY, Exterior:['WearCategory'+wear] }, accessoryFilters:{}, price:{eCurrency:1},
    bSearchDescriptions:false }];
  const params = new URLSearchParams({q:'Search',qp:JSON.stringify(q)});
  const headers = {Accept:'application/json','Accept-Language':'en-US,en;q=0.9',
    'User-Agent':'Mozilla/5.0 (compatible; skinguess-prices/2.0; +https://skinguess.eu)',
    Origin:BASE, Referer:BASE+'/market/search?appid=730'};
  const old = new URLSearchParams({query:'',start:String(start),count:String(PAGE),
    search_descriptions:'0',sort_column:'name',sort_dir:'asc',appid:'730',norender:'1'});
  ['Pistol','SMG','Rifle','SniperRifle','Shotgun','Machinegun','Knife'].forEach(t=>old.append('category_730_Type[]','tag_CSGO_Type_'+t));
  ['tag_Type_Hands','tag_CSGO_Tool_Taser'].forEach(t=>old.append('category_730_Type[]',t));
  ['tag_normal','tag_tournament','tag_unusual'].forEach(t=>old.append('category_730_Quality[]',t));
  old.append('category_730_Exterior[]','tag_WearCategory'+wear);
  return [
    {name:'actions',url:BASE+'/market/actions?'+params,options:{headers:{...headers,'x-valve-request-type':'queryAction'}}},
    {name:'POST search',url:BASE+'/market/search',options:{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(q)}},
    {name:'opt-out legacy',url:BASE+'/market/search/render/?'+old,options:{headers:{...headers,Cookie:'bMarketOptOut=1'}}},
  ];
}
export function normalizePage(body, start) {
  const data = body?.data ?? body;
  // Legacy opt-out is only used as a fallback. Its sell_price already includes fees.
  const legacy = data && data.success && Array.isArray(data.results) && data.results.every(r=>typeof r.hash_name==='string');
  const rows = legacy ? data.results.map(r=>({strHash:r.hash_name,
    sell_price_cents: r.sell_listings > 0 && Number.isSafeInteger(r.sell_price) ? r.sell_price : null})) : data?.results;
  if (!data || !Number.isSafeInteger(data.start) || data.start!==start ||
      !Number.isSafeInteger(data.total_count) || data.total_count<0 || !Array.isArray(rows) ||
      rows.length>PAGE || (start<data.total_count && rows.length===0)) {
    throw new Error('Invalid/empty Steam search page; refusing to skip data');
  }
  return { start:data.start, total_count:data.total_count, results:rows };
}
export async function fetchMarketPage(start, wear=0, {fetchFn=fetch, wait=sleep, retries=3, retryMs=30000}={}) {
  let lastError;
  for (const request of marketRequests(start,wear)) {
    for (let attempt=0;attempt<retries;attempt++) {
      try {
        const r=await fetchFn(request.url,{...request.options,signal:AbortSignal.timeout(25000)});
        if(!r.ok){const e=new Error(request.name+' HTTP '+r.status);e.status=r.status;throw e;}
        const body=await r.json();
        if(process.env.DEBUG_MARKET==='1' && start===0) {
          const data=body?.data??body;
          console.log('Market probe '+request.name+': '+JSON.stringify({
            grouping:data?.grouping,total:data?.total_count,
            rows:data?.results?.slice(0,5).map(x=>({
              strHash:x.strHash,market_hash_name:x.asset_description?.market_hash_name,
              group:x.asset_description?.market_bucket_group_name,
              price:x.strMinSellSubtotal,fees:[x.unSteamFee,x.unPublisherFee]
            })),
            exteriorFacet:data?.facets?.find?.(f=>String(f.name||f.key||f.category||'').includes('Exterior')),
          }));
        }
        return normalizePage(body,start);
      } catch(e) {
        lastError=e;
        console.warn('Steam page '+start+': '+e.message+' ('+request.name+', attempt '+(attempt+1)+'/'+retries+')');
        if([400,404,405,410,415].includes(e.status)) break;
        if(attempt+1<retries) await wait(retryMs*(attempt+1));
      }
    }
  }
  throw new Error('Could not refresh Steam page '+start+': '+(lastError?.message||'unknown error'));
}
export async function collectPrices(old={}, {
  fetchFn=fetch, wait=sleep, now=()=>Date.now(), maxMinutes=45,
  maxRequests=Infinity, pauseMs=8000, retries=3, retryMs=30000
}={}) {
  const usd=structuredClone(old.usd||{}),sv=structuredClone(old.sv||{});
  // New Market searches group all exteriors into one result per skin.
  // Search each exterior separately to actually collect all five wear prices.
  // Reset the cursor when upgrading from the unfiltered (scanVersion 1) feed.
  const valid = old.scanVersion===2 && Number.isInteger(old.nextWear) &&
    old.nextWear>=0 && old.nextWear<WEARS.length;
  let wear=valid?old.nextWear:0;
  let start=valid?Number(old.next):0;
  const previousTotal=Number(old.total);
  if(!Number.isSafeInteger(start)||start<0||
     (Number.isSafeInteger(previousTotal)&&previousTotal>0&&start>=previousTotal)) {
    console.log('Resetting invalid cursor '+old.next+' (previous total '+old.total+') to 0');
    start=0;
  }
  if(!valid)console.log('Starting five-wear scan from Factory New; previous cursor was unfiltered');
  const first=start,firstWear=wear,deadline=now()+maxMinutes*60000;
  let total=null,pages=0,recognized=0,priced=0,completed=false;
  while(pages<maxRequests && (pages===0||now()<deadline)) {
    let page=await fetchMarketPage(start,wear,{fetchFn,wait,retries,retryMs});
    if(start>0&&start>=page.total_count) {
      console.warn('Market shrank; restarting wear '+wear+' from 0');
      start=0;page=await fetchMarketPage(0,wear,{fetchFn,wait,retries,retryMs});
    }
    total=page.total_count;
    pages++;
    for(const row of page.results) {
      const p=parseMarketRow(row);
      if(!p)continue;
      if(p.wear!==wear)throw new Error('Steam ignored the exterior filter: expected '+WEARS[wear]+', got '+WEARS[p.wear]);
      recognized++;
      const map=p.sv?sv:usd;
      (map[p.name] ||= [null,null,null,null,null])[p.wear]=p.cents;
      if(p.cents!=null)priced++;
    }
    start+=page.results.length;
    if(start>=total) {
      start=0;wear=(wear+1)%WEARS.length;
      console.log('Completed '+WEARS[(wear+WEARS.length-1)%WEARS.length]+': '+total+' results');
      if(wear===0){completed=true;break;}
      total=null;
    }
    if(pages<maxRequests && now()<deadline)await wait(pauseMs);
  }
  if(!priced)throw new Error('No usable new Steam prices ('+pages+' pages, '+recognized+' rows); refusing to republish old data');
  const ecb=await eurRate(fetchFn);
  const updated=new Date(now()).toISOString();
  console.log('done: '+pages+' pages, '+priced+' priced entries, wear '+firstWear+' -> '+wear+', cursor '+first+' -> '+start);
  return {updated,next:start,nextWear:wear,scanVersion:2, total,
    lastComplete:completed?updated:(old.lastComplete||null),currency:'USD',
    usdPerEur:ecb?.rate||old.usdPerEur||null,rateDate:ecb?.date||old.rateDate||null,
    source:'Steam Community Market lowest sell listing including fees; ECB EUR rate',usd,sv};
}
async function main() {
  let old={};
  try{old=JSON.parse(fs.readFileSync(OLD,'utf8'));}catch{}
  const result=await collectPrices(old,{
    maxMinutes:Number(process.env.MAX_MINUTES||45),maxRequests:Number(process.env.MAX_REQUESTS||Infinity),
    pauseMs:Number(process.env.PAUSE_MS??8000),retries:Number(process.env.RETRIES||3),
    retryMs:Number(process.env.RETRY_MS??30000)});
  const temp=OUT+'.tmp';
  fs.writeFileSync(temp,JSON.stringify(result));
  fs.renameSync(temp,OUT);
}
if(process.argv[1]&&import.meta.url===new URL('file://'+process.argv[1]).href) {
  main().catch(e=>{console.error('PRICE UPDATE FAILED:',e.message);process.exitCode=1;});
}
