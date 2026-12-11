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

/**
 * A shared gate limits all outgoing Steam requests, including retries and
 * fallback calls. Only two workers can be in flight at once; the gate keeps
 * their request starts spaced apart. A 429/503 slows EVERY worker down.
 */
export function createRequestGate({pauseMs=2500,now=()=>Date.now(),wait=sleep}={}) {
  if(!Number.isFinite(pauseMs)||pauseMs<0)throw new Error('Invalid request spacing');
  let queue=Promise.resolve(),nextAllowed=0,rateHits=0;
  return {
    enter(){
      const turn=queue.then(async()=>{
        const slot=Math.max(now(),nextAllowed);
        nextAllowed=slot+pauseMs;
        if(slot>now())await wait(slot-now());
      });
      queue=turn.catch(()=>{});
      return turn;
    },
    response(status,retryAfter=null){
      if(status===429||status===503||status===502){
        rateHits=Math.min(6,rateHits+1);
        const backoff=Math.min(120_000,Math.max(15_000*2**(rateHits-1),retryAfter||0));
        nextAllowed=Math.max(nextAllowed,now()+backoff);
        console.warn('Steam rate limit / server busy (HTTP '+status+'); global cooldown '+Math.round(backoff/1000)+'s');
      } else if(status>=200&&status<300) rateHits=Math.max(0,rateHits-1);
    }
  };
}
function retryAfterMs(headers) {
  const value=headers?.get?.('retry-after');
  if(!value)return null;
  const seconds=Number(value);
  const ms=Number.isFinite(seconds)?seconds*1000:Date.parse(value)-Date.now();
  return Number.isFinite(ms)&&ms>0?Math.min(ms,120_000):null;
}
export async function fetchQuote(hash,{fetchFn=fetch,wait=sleep,retries=3,retryMs=15000,gate=null}={}) {
  let lastError,notFound=0;
  for(const api of quoteRequests(hash)){
    for(let attempt=0;attempt<retries;attempt++){
      try{
        if(gate)await gate.enter();
        const r=await fetchFn(api.url,{headers:HEADERS,signal:AbortSignal.timeout(20000)});
        gate?.response(r.status,retryAfterMs(r.headers));
        if(!r.ok){
          const err=new Error(api.name+' HTTP '+r.status);
          err.status=r.status;
          throw err;
        }
        return api.parse(await r.json());
      }catch(e){
        lastError=e;
        if(e.status===404)notFound++;
        console.warn('Steam '+api.name+' '+hash+': '+e.message+' ('+(attempt+1)+'/'+retries+')');
        if([400,403,404,405,410].includes(e.status))break;
        // All workers have already been slowed by the shared gate for 429s.
        if(attempt+1<retries&&!(gate&&[429,502,503].includes(e.status)))await wait(retryMs*(attempt+1));
      }
    }
  }
  // Both APIs reported item-specific 404: treat as no active Steam listing.
  if(notFound===quoteRequests(hash).length)return null;
  const error=new Error('No valid quote for '+hash+': '+(lastError?.message||'unknown error'));
  error.status=lastError?.status||null;
  throw error;
}
async function exchangeRate(fetchFn,old){
  try{
    const r=await fetchFn(process.env.ECB_URL || 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml',{signal:AbortSignal.timeout(15000)});
    const parsed=r.ok?parseEcb(await r.text()):null;
    return {usdPerEur:parsed?.rate||old.usdPerEur||null,rateDate:parsed?.date||old.rateDate||null};
  }catch {return {usdPerEur:old.usdPerEur||null,rateDate:old.rateDate||null};}
}

/**
 * The queue is crash-safe: next is the first unassigned task and failedIndexes
 * stores every request that could not be refreshed. The branch is only written
 * after a batch with real prices; a failed item keeps its previously saved price.
 *
 * Retries are interleaved with new scans (one per five assigned tasks) so a
 * permanently bad market listing cannot prevent all other skins from updating.
 */
export async function collectPrices(old={},{
  fetchFn=fetch,wait=sleep,now=()=>Date.now(),maxMinutes=45,
  maxRequests=Infinity,pauseMs=2500,concurrency=2,retries=2,retryMs=15000,
  maxFailureStreak=5,manifest=MANIFEST
}={}){
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>4)throw new Error('Concurrency must be 1–4');
  if(!(maxRequests>0)||!(maxMinutes>0)||!Number.isInteger(maxFailureStreak)||maxFailureStreak<1)throw new Error('Invalid run limits');
  const tasks=buildTasks(manifest),usd=structuredClone(old.usd||{}),sv=structuredClone(old.sv||{});
  let next=Number(old.next);
  const compatible=[3,4].includes(old.scanVersion)&&old.manifestId===manifest.dataSha;
  if(!compatible||!Number.isSafeInteger(next)||next<0||next>tasks.length){
    console.log('Resetting invalid or legacy scan cursor '+old.next+' -> 0');
    next=0;
  }
  const previousFailures=(compatible&&Array.isArray(old.failedIndexes)
    ? [...new Set(old.failedIndexes.filter(i=>Number.isSafeInteger(i)&&i>=0&&i<tasks.length&&i<next))]
    : []).sort((a,b)=>a-b);
  if(next===tasks.length&&previousFailures.length===0)next=0;
  const first=next,deadline=now()+maxMinutes*60_000,gate=createRequestGate({pauseMs,now,wait});
  let retryCursor=0,assigned=0,successful=0,quoted=0,notListed=0,errorCount=0,failureStreak=0,halt=false;
  const newFailures=[];
  function takeTask(){
    if(halt||assigned>=maxRequests||(assigned>0&&now()>=deadline))return null;
    let index=null;
    const retry=retryCursor<previousFailures.length;
    if(retry&&(next>=tasks.length||(assigned+1)%5===0)) index=previousFailures[retryCursor++];
    else if(next<tasks.length) index=next++;
    else if(retry) index=previousFailures[retryCursor++];
    if(index===null)return null;
    assigned++;
    return index;
  }
  async function worker(){
    while(true){
      const index=takeTask();
      if(index===null)return;
      const task=tasks[index],hash=hashName(task);
      try{
        const cents=await fetchQuote(hash,{fetchFn,wait,retries,retryMs,gate});
        const [name,wear,isSouvenir]=task;
        const book=isSouvenir?sv:usd;
        (book[name] ||= [null,null,null,null,null])[wear]=cents;
        successful++;
        if(cents===null)notListed++;
        else quoted++;
        failureStreak=0;
      }catch(e){
        newFailures.push(index);
        errorCount++;
        failureStreak++;
        console.warn('Deferred '+hash+' to next run ('+e.message+')');
        if(failureStreak>=maxFailureStreak){
          console.error('Stopping early after '+failureStreak+' consecutive failures to avoid hammering Steam');
          halt=true;
        }
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency,Math.ceil(maxRequests===Infinity?concurrency:maxRequests))},()=>worker()));
  // Retain retries not attempted due to the time budget or a circuit break.
  newFailures.push(...previousFailures.slice(retryCursor));
  const failedIndexes=[...new Set(newFailures)].sort((a,b)=>a-b);
  if(!quoted)throw new Error('No new Steam prices ('+successful+' valid responses, '+errorCount+' failures); refusing to republish stale data');
  const finished=next>=tasks.length&&failedIndexes.length===0;
  const nowIso=new Date(now()).toISOString();
  const rate=await exchangeRate(fetchFn,old);
  console.log('done: '+assigned+' tasks, '+quoted+' prices, '+notListed+' unlisted, '+errorCount+
    ' errors, '+failedIndexes.length+' pending; cursor '+first+' -> '+(finished?0:next)+' of '+tasks.length);
  return {updated:nowIso,next:finished?0:next,total:tasks.length,scanVersion:4,manifestId:manifest.dataSha,
    failedIndexes,lastBatch:{checked:assigned,quoted,unlisted:notListed,failed:errorCount},
    lastComplete:finished?nowIso:(compatible?old.lastComplete||null:null),currency:'USD',...rate,
    source:'Steam exact-wear orderbook lowest buyer price (USD cents); ECB euro rate',usd,sv};
}
async function main(){
  if(!OLD||!OUT)throw new Error('Usage: node scripts/fetch_prices.mjs old.json out.json');
  let old={};try{old=JSON.parse(fs.readFileSync(OLD,'utf8'));}catch{}
  const result=await collectPrices(old,{
    maxMinutes:Number(process.env.MAX_MINUTES||45),
    maxRequests:Number(process.env.MAX_REQUESTS||Infinity),
    pauseMs:Number(process.env.PAUSE_MS??2500),
    concurrency:Number(process.env.CONCURRENCY??2),
    maxFailureStreak:Number(process.env.MAX_FAILURE_STREAK??5),
    retries:Number(process.env.RETRIES||3),
    retryMs:Number(process.env.RETRY_MS??20000)
  });
  const temp=OUT+'.tmp';fs.writeFileSync(temp,JSON.stringify(result));fs.renameSync(temp,OUT);
}
if(process.argv[1]&&import.meta.url===new URL('file://'+process.argv[1]).href){
  main().catch(e=>{console.error('PRICE UPDATE FAILED:',e.message);process.exitCode=1;});
}
