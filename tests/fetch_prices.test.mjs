import test from 'node:test';
import assert from 'node:assert/strict';
import {parseName,parseEcb,parseUsdCents,parseMarketRow,normalizePage,marketRequests,fetchMarketPage,collectPrices} from '../scripts/fetch_prices.mjs';
const row=(name,amount='$0.43',extra={})=>({strHash:name,eCurrency:1,cSellOrders:4,strMinSellSubtotal:amount,unSteamFee:1,unPublisherFee:3,...extra});
const resp=(value,status=200)=>({ok:status===200,status,json:async()=>value,text:async()=>''});
const page=(start,total,results)=>({data:{start,total_count:total,grouping:1,results}});
const wait=async()=>{},now=()=>Date.parse('2026-12-11T12:00:00Z');
test('market names and souvenir mapping remain compatible',()=>{
  assert.deepEqual(parseName('AK-47 | Redline (Field-Tested)'),{sv:false,name:'AK-47 | Redline',wear:2});
  assert.deepEqual(parseName('Souvenir AWP | Dragon Lore (Factory New)'),{sv:true,name:'AWP | Dragon Lore',wear:0});
  assert.deepEqual(parseName('★ Karambit | Doppler (Factory New)'),{sv:false,name:'★ Karambit | Doppler',wear:0});
  assert.equal(parseName('StatTrak™ AK-47 | Redline (Factory New)'),null);
  assert.equal(parseName('Sticker | Titan (Holo)'),null);
});
test('ECB XML and USD buyer prices are parsed safely',()=>{
  assert.deepEqual(parseEcb("<Cube time='2026-12-10'><Cube currency='USD' rate='1.0855'/></Cube>"),{rate:1.0855,date:'2026-12-10'});
  assert.equal(parseEcb('<html>error</html>'),null);
  assert.equal(parseUsdCents('$1,234.56'),123456);
  assert.equal(parseUsdCents('€12.00'),null);
  assert.deepEqual(parseMarketRow(row('AK-47 | Redline (Field-Tested)')),{sv:false,name:'AK-47 | Redline',wear:2,cents:47});
  assert.equal(parseMarketRow(row('AK-47 | Redline (Field-Tested)','$1.00',{eCurrency:3})),null);
  assert.equal(parseMarketRow(row('AK-47 | Redline (Field-Tested)','$1.00',{unSteamFee:null})),null);
});
test('new market requests use filters, USD and the Steam action header',()=>{
  const requests=marketRequests(15,2);
  const q=JSON.parse(new URL(requests[0].url).searchParams.get('qp'))[0];
  assert.equal(q.appid,730);assert.equal(q.start,15);assert.equal(q.price.eCurrency,1);
  assert.deepEqual(q.filters.Quality,['normal','tournament','unusual']);
  assert.deepEqual(q.filters.Exterior,['WearCategory2']);
  assert.equal(requests[0].options.headers['x-valve-request-type'],'queryAction');
  assert.equal(requests[1].options.method,'POST');
  assert.ok(requests[2].options.headers.Cookie.includes('bMarketOptOut=1'));
});
test('legacy opt-out may still supply cents if new APIs are unavailable',async()=>{
  const fetchFn=async(url,opts)=>opts.headers.Cookie ? resp({success:true,start:0,total_count:1,results:[{hash_name:'AK-47 | Redline (Field-Tested)',sell_listings:1,sell_price:221}]}) : resp({},404);
  const p=await fetchMarketPage(0,0,{fetchFn,wait,retries:1});
  assert.equal(parseMarketRow(p.results[0]).cents,221);
});
test('wrong offset or empty page fails instead of skipping records',()=>{
  assert.throws(()=>normalizePage(page(5,20,[]),5),/Invalid/);
  assert.throws(()=>normalizePage(page(10,20,[row('AK-47 | Redline (Field-Tested)')]),5),/Invalid/);
});
test('stale cursor resets and old prices survive a partial refresh',async()=>{
  const seen=[];
  const old={next:17500,total:12562,usdPerEur:1.08,usd:{'M4A4 | Howl':[6000,null,null,null,null]}};
  const fetchFn=async(url)=>{
    if(url.includes('ecb.europa.eu'))return {ok:false};
    const q=JSON.parse(new URL(url).searchParams.get('qp'))[0];seen.push(q.start);
    return resp(page(q.start,2,[row('AK-47 | Redline (Factory New)'),row('Souvenir AWP | Dragon Lore (Factory New)','$7.00')]));
  };
  const out=await collectPrices(old,{fetchFn,wait,now,retries:1,maxRequests:2});
  assert.deepEqual(seen,[0]);assert.equal(out.next,0);
  assert.equal(out.scanVersion,2);assert.equal(out.nextWear,1);
  assert.equal(out.usd['AK-47 | Redline'][0],47);
  assert.equal(out.sv['AWP | Dragon Lore'][0],704);
  assert.equal(out.usd['M4A4 | Howl'][0],6000);
  assert.equal(out.usdPerEur,1.08);
  assert.equal(out.updated,'2026-12-11T12:00:00.000Z');
});
test('404s on every API fail the run; never publish an unchanged old file',async()=>{
  const fetchFn=async()=>resp({},404);
  await assert.rejects(()=>collectPrices({updated:'2026-11-24',next:0,usd:{}},{fetchFn,wait,now,maxRequests:1,retries:1}),/Could not refresh/);
});
test('search advances the exterior cursor only when one wear completes',async()=>{
  const seen=[];
  const fetchFn=async(url)=>{
    if(url.includes('ecb.europa.eu'))return {ok:false};
    const q=JSON.parse(new URL(url).searchParams.get('qp'))[0];
    seen.push([q.start,q.filters.Exterior[0]]);
    return resp(page(0,1,[row('AK-47 | Redline ('+(q.filters.Exterior[0]==='WearCategory0'?'Factory New':'Minimal Wear')+')')]));
  };
  const out=await collectPrices({nextWear:0,scanVersion:2,next:0,total:1},{fetchFn,wait,now,maxRequests:2,retries:1});
  assert.deepEqual(seen,[[0,'WearCategory0'],[0,'WearCategory1']]);
  assert.equal(out.nextWear,2);
  assert.equal(out.usd['AK-47 | Redline'][0],47);
  assert.equal(out.usd['AK-47 | Redline'][1],47);
});
test('Steam ignoring the wear filter aborts publication',async()=>{
  const fetchFn=async()=>resp(page(0,1,[row('AK-47 | Redline (Field-Tested)')]));
  await assert.rejects(()=>collectPrices({}, {fetchFn,wait,now,maxRequests:1,retries:1}),/ignored the exterior/);
});
test('no recognized prices is an error, even if the HTTP call succeeded',async()=>{
  const fetchFn=async()=>resp(page(0,1,[row('Sticker | Titan (Holo)')]));
  await assert.rejects(()=>collectPrices({},{fetchFn,wait,now,maxRequests:1,retries:1}),/No usable new/);
});
