// Individual, per-wear Steam Community Market prices for SKINGUESS.
// Steam's post-November-2026 grouped Search response shows only one arbitrary
// wear per skin. Read the exact Market hash name from the order book instead.
// The previous prices are preserved on transient failures; a run without new
// quotes cannot overwrite the published file.
import fs from 'node:fs';
const [, , OLD, OUT] = process.argv;
const WEARS = ['Factory New', 'Minimal Wear', 'Field-Tested', 'Well-Worn', 'Battle-Scarred'];
const BASE = process.env.STEAM_BASE || 'https://steamcommunity.com';
const MANIFEST = JSON.parse(fs.readFileSync(new URL('./skin-manifest.json', import.meta.url), 'utf8'));
const sleep = ms => new Promise(r=>setTimeout(r,ms));
const HEADERS = {'Accept':'application/json','Accept-Language':'en-US,en;q=0.9',
  'User-Agent':'Mozilla/5.0 (compatible; skinguess-prices/3.0; +https://skinguess.eu)'};

export function parseUsdCents(value) {
  const m = typeof value==='string' ? /^\$\s?((?:\d{1,3}(?:,\d{3})+|\d+))(?:\.(\d{2}))?$/.exec(value.trim()) : null;
  if(!m)return null;
  const cents=Number(m[1].replaceAll(',',''))*100+Number(m[2]||0);
  return Number.isSafeInteger(cents)?cents:null;
}
export function parseEcb(xml) {
  const r=Number((/currency=['"]USD['"]\s+rate=['"]([\d.]+)['"]/.exec(xml||'')||[])[1]);
  const date=(/time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(xml||'')||[])[1]||null;
  return r>0.5&&r<2?{rate:r,date}:null;
}
export function buildTasks(manifest=MANIFEST) {
  if(manifest.format!==1 || typeof manifest.dataSha!=='string'||!Array.isArray(manifest.skins))throw new Error('Invalid skin manifest');
  const out=[];
  for(const entry of manifest.skins) {
    const [name,mask,sv,normal]=entry;
    if(typeof name!=='string'||!Number.isInteger(mask)||mask<1||mask>31||![0,1].includes(sv)||![0,1].includes(normal))throw new Error('Invalid manifest skin row');
    for(let wear=0;wear<5;wear++)if(mask&(1<<wear)){
      if(normal)out.push([name,wear,0]);
      if(sv)out.push([name,wear,1]);
    }
  }
  return out;
}
export function hashName([name,wear,sv]) {
  return (sv?'Souvenir ':'')+name+' ('+WEARS[wear]+')';
}
export function parseOrderbook(body) {
  const wrapper=body?.data;
  const book=wrapper?.data??wrapper;
  if(!wrapper||wrapper.success!==true||!book||book.eCurrency!==1)throw new Error('Unexpected Steam orderbook schema/currency');
  if(book.cSellOrders===0 && book.amtMinSellOrder==null)return null;
  const value=book.amtMinSellOrder;
  if(!Number.isSafeInteger(value)||value<=0)throw new Error('Invalid Steam orderbook price');
  return value;
}
export function parseOverview(body) {
  if(!body || typeof body.success!=='boolean')throw new Error('Invalid priceoverview response');
  if(!body.success || !body.lowest_price)return null;
  const cents=parseUsdCents(body.lowest_price);
  if(cents===null||cents<=0)throw new Error('Invalid USD priceoverview quote');
  return cents;
}
export function quoteRequests(hash) {
  const book=new URL('/market/orderbook',BASE);
  book.search=new URLSearchParams({q:'Load',qp:JSON.stringify([730,hash])}).toString();
  const overview=new URL('/market/priceoverview/',BASE);
  overview.search=new URLSearchParams({country:'US',currency:'1',appid:'730',market_hash_name:hash}).toString();
  return [{name:'orderbook',url:book.toString(),parse:parseOrderbook},
    {name:'priceoverview',url:overview.toString(),parse:parseOverview}];
}
export async function fetchQuote(hash,{fetchFn=fetch,wait=sleep,retries=3,retryMs=20000}={}) {
  let lastError, notFound=0;
  for(const api of quoteRequests(hash)){
    for(let attempt=0;attempt<retries;attempt++){
      try {
        const r=await fetchFn(api.url,{headers:HEADERS,signal:AbortSignal.timeout(20000)});
        if(!r.ok) {
          const err=new Error(api.name+' HTTP '+r.status);
          err.status=r.status;
          throw err;
        }
        return api.parse(await r.json());
      } catch(e) {
        lastError=e;
        if(e.status===404)notFound++;
        console.warn('Steam '+api.name+' '+hash+': '+e.message+' ('+(attempt+1)+'/'+retries+')');
        if([400,404,405,410].includes(e.status))break;
        if(attempt+1<retries)await wait(retryMs*(attempt+1));
      }
    }
  }
  // Both valid APIs returned item-specific 404: the wear is not listed on Steam.
  // If the entire API becomes unavailable the batch still fails (zero new quotes).
  if(notFound===quoteRequests(hash).length)return null;
  throw new Error('No valid quote for '+hash+': '+(lastError?.message||'unknown error'));
}
async function exchangeRate(fetchFn,old){
  try{
    const r=await fetchFn(process.env.ECB_URL || 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml',{signal:AbortSignal.timeout(15000)});
    const parsed=r.ok?parseEcb(await r.text()):null;
    return {usdPerEur:parsed?.rate||old.usdPerEur||null,rateDate:parsed?.date||old.rateDate||null};
  }catch {return {usdPerEur:old.usdPerEur||null,rateDate:old.rateDate||null};}
}
export async function collectPrices(old={},{
  fetchFn=fetch,wait=sleep,now=()=>Date.now(),
  maxMinutes=45,maxRequests=Infinity,pauseMs=4000,retries=3,retryMs=20000,
  manifest=MANIFEST
}={}){
  const tasks=buildTasks(manifest);
  const usd=structuredClone(old.usd||{}),sv=structuredClone(old.sv||{});
  let next=Number(old.next);
  if(old.scanVersion!==3||old.manifestId!==manifest.dataSha||!Number.isSafeInteger(next)||next<0||next>=tasks.length){
    console.log('Resetting price cursor for exact-wear Steam API: '+old.next+' -> 0');
    next=0;
  }
  const first=next,deadline=now()+maxMinutes*60_000;
  let checked=0,quoted=0,notListed=0,complete=false;
  while(next<tasks.length && checked<maxRequests && (checked===0||now()<deadline)){
    const task=tasks[next],hash=hashName(task);
    // No skipped pages: throw before advancing on an HTTP error, invalid JSON or rate limit.
    const cents=await fetchQuote(hash,{fetchFn,wait,retries,retryMs});
    const [name,wear,isSouv]=task;
    const book=isSouv?sv:usd;
    (book[name] ||= [null,null,null,null,null])[wear]=cents;
    checked++;
    if(cents==null)notListed++;else quoted++;
    next++;
    if(checked<maxRequests && next<tasks.length && now()<deadline)await wait(pauseMs);
  }
  if(next>=tasks.length){next=0;complete=true;}
  if(!quoted)throw new Error('Zero active prices returned; refusing to republish the previous data');
  const nowIso=new Date(now()).toISOString();
  const rate=await exchangeRate(fetchFn,old);
  console.log('done: '+checked+' exact wear listings checked, '+quoted+' quotes, '+notListed+' without listings; cursor '+first+' -> '+next+' of '+tasks.length);
  return {updated:nowIso,next,total:tasks.length,scanVersion:3,manifestId:manifest.dataSha,
    lastComplete:complete?nowIso:(old.lastComplete||null),currency:'USD',...rate,
    source:'Steam exact-wear orderbook lowest buyer price (USD cents); ECB euro rate',
    usd,sv};
}
async function main(){
  if(!OLD||!OUT)throw new Error('Usage: node scripts/fetch_prices.mjs old.json out.json');
  let old={};try{old=JSON.parse(fs.readFileSync(OLD,'utf8'));}catch{}
  const result=await collectPrices(old,{
    maxMinutes:Number(process.env.MAX_MINUTES||45),
    maxRequests:Number(process.env.MAX_REQUESTS||Infinity),
    pauseMs:Number(process.env.PAUSE_MS??4000),
    retries:Number(process.env.RETRIES||3),
    retryMs:Number(process.env.RETRY_MS??20000)
  });
  const temp=OUT+'.tmp';fs.writeFileSync(temp,JSON.stringify(result));fs.renameSync(temp,OUT);
}
if(process.argv[1]&&import.meta.url===new URL('file://'+process.argv[1]).href){
  main().catch(e=>{console.error('PRICE UPDATE FAILED:',e.message);process.exitCode=1;});
}
