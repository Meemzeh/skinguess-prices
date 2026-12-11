import test from 'node:test';
import assert from 'node:assert/strict';
import {buildTasks,hashName,parseUsdCents,parseEcb,parseOrderbook,parseOverview,quoteRequests,createRequestGate,fetchQuote,collectPrices} from '../scripts/fetch_prices.mjs';
const mini={format:1,dataSha:'test-sha',skins:[['AK-47 | Redline',5,0,1],['AWP | Dragon Lore',1,1,0]]};
const response=(data,status=200)=>({status,ok:status===200,json:async()=>data,text:async()=>''});
const orderbook=(cents)=>({data:{success:true,data:{eCurrency:1,cSellOrders:cents?42:0,amtMinSellOrder:cents}}});
const now=()=>Date.parse('2026-12-11T12:00:00.000Z'),wait=async()=>{};
test('manifest creates exactly the wanted normal, souvenir and wear combinations',()=>{
  const tasks=buildTasks(mini);
  assert.deepEqual(tasks,[['AK-47 | Redline',0,0],['AK-47 | Redline',2,0],['AWP | Dragon Lore',0,1]]);
  assert.equal(hashName(tasks[1]),'AK-47 | Redline (Field-Tested)');
  assert.equal(hashName(tasks[2]),'Souvenir AWP | Dragon Lore (Factory New)');
  assert.throws(()=>buildTasks({format:99,skins:[]}),/Invalid/);
  assert.ok(buildTasks().length>10_000);
});
test('live Steam orderbook schema yields price including fees, in USD cents',()=>{
  assert.equal(parseOrderbook(orderbook(2787)),2787);
  assert.equal(parseOrderbook(orderbook(null)),null);
  assert.throws(()=>parseOrderbook({data:{data:{success:true,eCurrency:3,amtMinSellOrder:900}}}),/schema/);
  assert.equal(parseOverview({success:true,lowest_price:'$27.87'}),2787);
  assert.equal(parseOverview({success:false}),null);
  assert.equal(parseUsdCents('$1,234.56'),123456);
  assert.equal(parseUsdCents('€12.00'),null);
});
test('ECB daily rate parses correctly',()=>{
  assert.deepEqual(parseEcb("<Cube time='2026-12-10'><Cube currency='USD' rate='1.0855'/></Cube>"),{rate:1.0855,date:'2026-12-10'});
  assert.equal(parseEcb('missing'),null);
});
test('exact-wear request uses the market hash name, not skin group',()=>{
  const [book,overview]=quoteRequests('AK-47 | Redline (Field-Tested)');
  const params=new URL(book.url).searchParams;
  assert.equal(params.get('q'),'Load');
  assert.deepEqual(JSON.parse(params.get('qp')),[730,'AK-47 | Redline (Field-Tested)']);
  assert.equal(new URL(overview.url).searchParams.get('market_hash_name'),'AK-47 | Redline (Field-Tested)');
});
test('uses orderbook then fallback priceoverview when needed',async()=>{
  const seen=[];
  const fetchFn=async(url)=>{
    seen.push(url);
    return url.includes('orderbook')?response({},404):response({success:true,lowest_price:'$27.87'});
  };
  const v=await fetchQuote('AK-47 | Redline (Field-Tested)',{fetchFn,wait,retries:1});
  assert.equal(v,2787);assert.equal(seen.length,2);
});
test('a market hash missing from both APIs has no quote instead of trapping the cursor',async()=>{
  const fetchFn=async()=>response({},404);
  assert.equal(await fetchQuote('Zeus x27 | Unlisted (Factory New)',{fetchFn,wait,retries:1}),null);
});
test('corrupt legacy cursor is reset; exact wear updates only its own slot',async()=>{
  const old={next:17500,total:12562,usdPerEur:1.08,usd:{'AK-47 | Redline':[null,1500,3000,null,null]}};
  const fetchFn=async(url)=>url.includes('ecb.europa.eu')?{ok:false}:response(orderbook(2500));
  const result=await collectPrices(old,{fetchFn,wait,now,manifest:mini,maxRequests:1,retries:1});
  assert.equal(result.next,1);
  assert.equal(result.usd['AK-47 | Redline'][0],2500);
  assert.equal(result.usd['AK-47 | Redline'][1],1500);
  assert.equal(result.usd['AK-47 | Redline'][2],3000);
  assert.equal(result.scanVersion,4);
  assert.equal(result.updated,'2026-12-11T12:00:00.000Z');
});
test('cursor progresses across normal and souvenir; lastComplete set after full cycle',async()=>{
  const fetchFn=async(url)=>url.includes('ecb.europa.eu')?{ok:false}:response(orderbook(42));
  const result=await collectPrices({}, {fetchFn,wait,now,manifest:mini,maxRequests:8,retries:1});
  assert.equal(result.next,0);
  assert.equal(result.total,3);
  assert.equal(result.sv['AWP | Dragon Lore'][0],42);
  assert.equal(result.lastComplete,'2026-12-11T12:00:00.000Z');
});
test('systematic 429s fail the batch without publishing a stale snapshot',async()=>{
  const fetchFn=async()=>response({},429);
  await assert.rejects(()=>collectPrices({next:1,scanVersion:3,manifestId:'test-sha',usd:{foo:[1]}},
    {fetchFn,wait,now,manifest:mini,maxRequests:1,retries:1,pauseMs:0}),/No new Steam prices/);
});
test('zero new quoted values cannot mark old data fresh',async()=>{
  const fetchFn=async()=>response(orderbook(null));
  await assert.rejects(()=>collectPrices({updated:'2026-11-24'},{fetchFn,wait,now,manifest:mini,maxRequests:1,retries:1}),/Zero active prices/);
});


test('the shared gate spaces requests and applies a global 429 cooldown',async()=>{
  let tick=1000;
  const waits=[];
  const gate=createRequestGate({pauseMs:2500,now:()=>tick,wait:async ms=>{waits.push(ms);tick+=ms;}});
  await Promise.all([gate.enter(),gate.enter()]);
  assert.deepEqual(waits,[2500]);
  gate.response(429,30000);
  await gate.enter();
  assert.ok(waits.at(-1)>=30000);
});
test('bounded parallelism processes exact-wear tasks without data races',async()=>{
  let active=0,maxActive=0;
  const fetchFn=async url=>{
    if(url.includes('ecb.europa.eu'))return {ok:false};
    active++;maxActive=Math.max(maxActive,active);
    await new Promise(resolve=>setImmediate(resolve));
    active--;
    return response(orderbook(110));
  };
  const out=await collectPrices({}, {fetchFn,wait,now,manifest:mini,maxRequests:3,
    retries:1,pauseMs:0,concurrency:2});
  assert.equal(maxActive,2);
  assert.equal(out.lastBatch.quoted,3);
  assert.equal(out.next,0);
  assert.equal(out.failedIndexes.length,0);
});
test('one unavailable skin gets queued without losing prices or blocking others',async()=>{
  let missing=true;
  const fetchFn=async url=>{
    if(url.includes('ecb.europa.eu'))return {ok:false};
    const hash=url.includes('orderbook')
      ? JSON.parse(new URL(url).searchParams.get('qp'))[1]
      : new URL(url).searchParams.get('market_hash_name');
    if(hash.includes('(Field-Tested)')&&missing)return response({},503);
    return response(orderbook(100));
  };
  const first=await collectPrices({}, {fetchFn,wait,now,manifest:mini,
    maxRequests:3,retries:1,pauseMs:0,concurrency:1,maxFailureStreak:5});
  assert.deepEqual(first.failedIndexes,[1]);
  assert.equal(first.next,3);
  assert.equal(first.lastComplete,null);
  assert.equal(first.usd['AK-47 | Redline'][2],undefined);
  missing=false;
  const second=await collectPrices(first, {fetchFn,wait,now,manifest:mini,
    maxRequests:2,retries:1,pauseMs:0,concurrency:1});
  assert.equal(second.lastComplete,'2026-12-11T12:00:00.000Z');
  assert.deepEqual(second.failedIndexes,[]);
  assert.equal(second.usd['AK-47 | Redline'][2],100);
});
test('a deferred failure is retried while the main scan is still progressing',async()=>{
  const long={format:1,dataSha:'long',skins:[['AK-47 | Redline',31,0,1],['AWP | Dragon Lore',31,0,1]]};
  const before={next:2,scanVersion:4,manifestId:'long',failedIndexes:[0],
    usd:{'AK-47 | Redline':[999,888,null,null,null]}};
  const seen=[];
  const fetchFn=async url=>{
    if(url.includes('ecb.europa.eu'))return {ok:false};
    const hash=JSON.parse(new URL(url).searchParams.get('qp'))[1];
    seen.push(hash);
    return response(orderbook(200));
  };
  const after=await collectPrices(before, {fetchFn,wait,now,manifest:long,
    maxRequests:5,retries:1,pauseMs:0,concurrency:1});
  assert.ok(seen.includes('AK-47 | Redline (Factory New)'));
  assert.equal(after.next,6);
  assert.deepEqual(after.failedIndexes,[]);
  assert.equal(after.usd['AK-47 | Redline'][0],200);
});
test('a run with consecutive Steam failures stops and retains retry indexes',async()=>{
  const long={format:1,dataSha:'long',skins:[['AK-47 | Redline',31,0,1],['AWP | Dragon Lore',31,0,1]]};
  let failures=0;
  const fetchFn=async url=>{
    if(url.includes('ecb.europa.eu'))return {ok:false};
    const hash=JSON.parse(new URL(url).searchParams.get('qp'))[1];
    if(!hash.includes('Factory New')){failures++;return response({},503);}
    return response(orderbook(100));
  };
  const out=await collectPrices({}, {fetchFn,wait,now,manifest:long,
    maxRequests:10,retries:1,pauseMs:0,concurrency:1,maxFailureStreak:2});
  assert.equal(out.next,3);
  assert.deepEqual(out.failedIndexes,[1,2]);
  assert.equal(out.lastComplete,null);
  assert.equal(failures>=2,true);
});
