const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const targets=require('../app/pilot-products.cjs');
const {assessPilot,defaults}=require('../app/pilot-rules.cjs');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ozon-pilot-test-'));
for(const f of fs.readdirSync(path.resolve(__dirname,'../app')))if(/\.(cjs|html|css|png)$/.test(f))fs.copyFileSync(path.resolve(__dirname,'../app',f),path.join(dir,f));
fs.mkdirSync(dir+'/data');
fs.writeFileSync(dir+'/server.cjs',fs.readFileSync(dir+'/server.cjs','utf8').replace("hosted ? '/data' : __dirname","hosted ? path.join(__dirname,'data') : __dirname"));
fs.writeFileSync(dir+'/runtime.cjs',fs.readFileSync(dir+'/runtime.cjs','utf8').replace('const port = 8765;','const port = 18767;'));
fs.writeFileSync(dir+'/mock.cjs',`
const fs=require('node:fs'),products=require('./pilot-products.cjs');
global.fetch=async(url,options)=>{
 if(!url.endsWith('/v5/product/info/prices')){fs.writeFileSync('UNEXPECTED-WRITE',url);throw Error('Write forbidden in pilot');}
 if(options.headers['Api-Key']!=='test-read')throw Error('Read key required');
 const ids=JSON.parse(options.body).filter.product_id;
 const price=fs.existsSync('mock-price')?Number(fs.readFileSync('mock-price','utf8')):7000;
 return new Response(JSON.stringify({items:ids.map(id=>({product_id:id,offer_id:products.find(p=>p.sellerProductId===id)?.sellerOfferId,price:{currency_code:'RUB',price,min_price:price}}))}));
};`);
const env={...process.env,OZON_OBSERVER_MODE:'hosted',OZON_OBSERVER_ORIGIN:'https://pilot.test',OZON_DASHBOARD_USER:'observer',OZON_DASHBOARD_PASSWORD:'test-pilot-dashboard-long-password',OZON_INGEST_TOKEN:'z'.repeat(40),OZON_PRODUCT_JSON:JSON.stringify({sellerProductId:81269020,sellerOfferId:'M3',grayTargetRub:4008,greenFloorRub:2672}),OZON_ENABLE_M3_AUTO_PILOT:'0',OZON_AUTO_DRY_RUN:'1',OZON_CATALOG_MANUAL_WRITE:'1',OZON_OBSERVER_CLIENT_ID:'test',OZON_OBSERVER_READ_KEY:'test-read',OZON_OBSERVER_WRITE_KEY:'must-never-use'};
const dashboard={authorization:'Basic '+Buffer.from('observer:'+env.OZON_DASHBOARD_PASSWORD).toString('base64'),origin:'https://pilot.test'};
const extension={authorization:'Bearer '+env.OZON_INGEST_TOKEN,origin:'chrome-extension://'+'a'.repeat(32)};
let child;
async function start(){child=spawn(process.execPath,['--require','./mock.cjs','server.cjs'],{cwd:dir,env,stdio:['ignore','pipe','inherit']});await Promise.race([new Promise(r=>child.stdout.once('data',r)),new Promise((_,r)=>setTimeout(()=>r(Error('startup timeout')),5000).unref())]);}
async function stop(){if(child.exitCode===null)await new Promise(r=>{child.once('exit',r);child.kill();});}
function call(route,body,headers=dashboard){return new Promise((resolve,reject)=>{const req=http.request('http://127.0.0.1:18767'+route,{method:body===undefined?'GET':'POST',headers:{host:'pilot.test','x-forwarded-proto':'https',...headers,...(body===undefined?{}:{'content-type':'application/json'})}},res=>{let data='';res.on('data',c=>data+=c);res.on('end',()=>resolve({status:res.statusCode,data:res.headers['content-type']?.includes('application/json')?JSON.parse(data):data}));});req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));});}
async function decision(sku,readAt){for(let i=0;i<100;i++){const p=(await call('/pilot/api')).data.products.find(p=>p.sku===sku);if(p.decision?.readAt===readAt)return p;await new Promise(r=>setTimeout(r,10));}throw Error('Automatic evaluation timed out');}
(async()=>{
 await start();assert.equal((await call('/pilot/api',undefined,{})).status,401);
 assert.equal((await call('/pilot-products')).status,403);
 assert.equal((await call('/pilot-products',undefined,extension)).status,422);
 assert.equal((await call('/catalog/api/import',{products:targets.map(p=>({...p,grayTargetRub:4500,floorRub:6000}))})).status,200);
 assert.equal((await call('/pilot-products',undefined,extension)).data.products.length,3);
 const workerGet={authorization:extension.authorization};
 assert.equal((await call('/pilot-products',undefined,workerGet)).status,200,'Extension GET without Origin is authenticated by its bearer token');
 assert.equal((await call('/pilot-products',undefined,{})).status,403);
 assert.equal((await call('/pilot-products',undefined,{authorization:'Bearer wrong-token'})).status,403);
 for(const origin of ['https://untrusted.test','null',''])assert.equal((await call('/pilot-products',undefined,{...workerGet,origin})).status,403);
 assert.equal((await call('/measurements',{},workerGet)).status,403,'Missing Origin is still rejected for measurement POSTs');
 const profiles=targets.map(p=>({sku:p.sku,sellerOfferId:p.sellerOfferId,grayTargetRub:4500,greenFloorRub:3360}));
 assert.equal((await call('/pilot/api/import',{products:profiles})).status,200);
 assert.equal((await call('/pilot/api/import',{products:profiles.map((p,i)=>i===2?{...p,greenFloorRub:9000}:{...p,grayTargetRub:9999})})).status,400);
 assert.equal((await call('/pilot/api')).data.products[0].grayTargetRub,4500);
 const now=Date.now();
 for(const [i,p] of targets.entries()){
  const card={sku:p.sku,pageUrl:'https://www.ozon.ru/product/'+p.sku+'/',grayRub:4600,greenRub:3500,isMoscow:true,isAvailable:true,source:'automatic',readAt:new Date(now+i).toISOString()};
  assert.equal((await call('/measurements',{...card,isMoscow:false},extension)).status,422);
  assert.equal((await call('/measurements',{...card,pageUrl:'https://www.ozon.ru/product/123/'},extension)).status,422);
  assert.equal((await call('/measurements',card,extension)).status,200);
  const result=await decision(p.sku,card.readAt);assert.equal(result.decision.proposal.priceRub,6990);assert.equal(result.decision.mode,'dry_run');
  assert.equal((await call('/measurements',card,extension)).data.duplicate,true);
  assert.equal((await call('/measurements',{...card,grayRub:4700},extension)).status,422);
 }
 assert.equal((await call('/measurements',{sku:'999'},extension)).status,422);
 const newest=(await call('/pilot/api')).data.products[0].measurement;
 assert.equal((await call('/measurements',{...newest,readAt:new Date(now-1000).toISOString(),grayRub:9999},extension)).status,200);
 assert.equal((await call('/pilot/api')).data.products[0].measurement.readAt,newest.readAt);
 const p=targets[0],before=(await call('/pilot/api')).data.products[0];
 fs.writeFileSync(dir+'/mock-price','6950');
 const changed=(await call('/pilot/api/check',{sku:p.sku})).data;
 assert.equal(changed.reason,'waiting_for_external_measurement');assert.equal(changed.proposal,null);
 const fresh={...newest,readAt:new Date(Date.now()+1).toISOString()};
 assert.equal((await call('/measurements',fresh,extension)).status,200);
 assert.equal((await decision(p.sku,fresh.readAt)).decision.proposal.priceRub,6940,'Only a measurement taken after the external price change permits a new proposal');
 await call('/pilot/api/settings',{sku:p.sku,grayTargetRub:4500,floorRub:null,greenFloorRub:3360});
 assert.equal((await call('/pilot/api/check',{sku:p.sku})).data.reason,'seller_floor_unset');
 assert.notEqual((await call('/pilot/api')).data.products[0].settingsUpdatedAt,before.settingsUpdatedAt);
 await stop();
 const interrupted={...newest,readAt:new Date(Date.now()+2).toISOString()};
 fs.appendFileSync(dir+'/data/pilot-measurements.jsonl',JSON.stringify(interrupted)+'\n');
 await start();assert.equal((await call('/pilot/api')).data.products[1].measurement.sku,targets[1].sku);
 await decision(p.sku,interrupted.readAt);
 assert.equal(fs.existsSync(dir+'/UNEXPECTED-WRITE'),false);
 assert.equal(fs.existsSync(dir+'/data/price-writes.jsonl'),false);
 const card={sku:p.sku,isMoscow:true,isAvailable:true,grayRub:4600,greenRub:3500,readAt:new Date().toISOString()};
 const base={product:{...p,grayTargetRub:4500,floorRub:6000},policy:{...defaults,greenFloorRub:3360},card,seller:{priceRub:7000,limitRub:7000}};
 assert.equal(assessPilot({...base,card:{...card,greenRub:3360}}).reason,'green_at_floor');
 assert.equal(assessPilot({...base,card:{...card,greenRub:3359}}).reason,'green_below_floor');
 assert.equal(assessPilot({...base,card:{...card,grayRub:4501}}).reason,'at_target');
 assert.equal(assessPilot({...base,card:{...card,readAt:new Date(Date.now()-10800000).toISOString()}}).reason,'measurement_stale');
 assert.equal(assessPilot({...base,seller:{priceRub:7000,limitRub:6990}}).reason,'seller_fields_differ');
 assert.equal(assessPilot({...base,blocked:true}).reason,'write_unconfirmed');
 assert.equal(assessPilot({...base,card:{...card,grayRub:4400}}).proposal.priceRub,7010);
 // Expand the same server to a complete catalog, including legacy M3.
 const more=[{sku:'275647765',sellerProductId:81269020,sellerOfferId:'M3',name:'Legacy M3'},...Array.from({length:266},(_,i)=>({sku:String(9000000+i),sellerProductId:5000000+i,sellerOfferId:'extra-'+i,name:'Extra '+i}))].map(p=>({...p,grayTargetRub:null,floorRub:null}));
 assert.equal((await call('/catalog/api/import',{products:more})).status,200);
 assert.equal((await call('/collection-products',undefined,{authorization:extension.authorization})).data.products.length,270);
 assert.equal((await call('/collection-products',undefined,{})).status,403);
 for(const [i,target] of more.entries()){
  const readAt=new Date(Date.now()+i).toISOString();
  const card={sku:target.sku,pageUrl:'https://www.ozon.ru/product/'+target.sku+'/',grayRub:4600,greenRub:3500,isMoscow:true,isAvailable:true,readAt,collectionMode:'catalog_read_only',sellerProductId:target.sellerProductId,sellerOfferId:target.sellerOfferId};
  assert.equal((await call('/measurements',{...card,sellerOfferId:'wrong'},extension)).status,422);
  assert.equal((await call('/measurements',card,extension)).status,200);
 }
 await decision(more.at(-1).sku,(await call('/pilot/api')).data.products.at(-1).measurement.readAt);
 assert.equal((await call('/pilot/api')).data.products.length,270);
 assert.equal(fs.existsSync(dir+'/data/measurements.jsonl'),false,'Catalog-only M3 collection must not enter the legacy automatic writer');
 const at=new Date(Date.now()+1000).toISOString();
 const issue={sku:more[0].sku,sellerProductId:more[0].sellerProductId,sellerOfferId:more[0].sellerOfferId,status:'unavailable',at};
 assert.equal((await call('/collection-results',issue,extension)).status,200);
 assert.equal((await call('/collection-results',issue,extension)).status,200);
 assert.equal((await call('/pilot/api')).data.products.find(p=>p.sku===issue.sku).collectionIssue.comment,'Нет в наличии на момент проверки. Карточка пропущена.');
 assert.equal((await call('/collection-results',issue,{})).status,403);
 assert.equal((await call('/pilot/api/check',{sku:more[0].sku})).data.reason,'collection_unavailable');
 assert.equal((await call('/pilot/api/export')).data.products.length,270);
 const exported=(await call('/pilot/api/export')).data;
 assert.equal((await call('/pilot/api/import',exported)).status,200,'Incomplete profiles round trip without invented thresholds');
 const cleared={...exported.products[0],grayTargetRub:null,policy:{...exported.products[0].policy,greenFloorRub:null}};
 assert.equal((await call('/pilot/api/import',{products:[cleared]})).status,200);
 assert.equal((await call('/pilot/api')).data.products[0].policy.greenFloorRub,null,'An explicitly empty floor must not silently retain the old value');
 assert.ok(Array.isArray((await call('/pilot/api/history/'+more[0].sku)).data));
 assert.equal(fs.existsSync(dir+'/UNEXPECTED-WRITE'),false);
 await stop();await start();assert.equal((await call('/pilot/api')).data.products.length,270);
 assert.equal((await call('/pilot/api')).data.products.find(p=>p.sku===more[0].sku).collectionIssue.status,'unavailable');
 console.log('PASS: 270-SKU intake/authentication, identity, bulk profiles, read-only M3 isolation, issue reporting, export/import, deduplication, indexed restart and zero writes.');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(stop);
