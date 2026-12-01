const fs=require('node:fs'),path=require('node:path');
const {StringDecoder}=require('node:string_decoder');
const products=require('./pilot-products.cjs');
const {readSellerPrice}=require('./dry-run.cjs');
const {money,defaults,validatePolicy,assessPilot}=require('./pilot-rules.cjs');
function createPilot(data,contextFor,configure,allTargets=()=>products) {
  const cardFile=path.join(data,'pilot-measurements.jsonl'),decisionFile=path.join(data,'pilot-decisions.jsonl');
  const latestCards=new Map(),history=new Map(),latestIssues=new Map(),cardIds=new Map(),issueIds=new Map();
  const cutoff=()=>Date.now()-10800000;
  const rememberCard=row=>{
    const previous=latestCards.get(row.sku);if(!previous||Date.parse(row.readAt)>Date.parse(previous.readAt))latestCards.set(row.sku,row);
    if(Date.parse(row.readAt)>=cutoff()){if(!cardIds.has(row.sku))cardIds.set(row.sku,new Map());cardIds.get(row.sku).set(row.readAt,row);}
  };
  const rememberDecision=row=>{const list=history.get(row.sku)||[];list.push(row);if(list.length>50)list.shift();history.set(row.sku,list);};
  const rememberIssue=row=>{
    const previous=latestIssues.get(row.sku);if(!previous||Date.parse(row.at)>Date.parse(previous.at))latestIssues.set(row.sku,row);
    if(Date.parse(row.at)>=cutoff()){if(!issueIds.has(row.sku))issueIds.set(row.sku,new Map());issueIds.get(row.sku).set(row.at,row);}
  };
  function loadRecords(file,visit){
    if(!fs.existsSync(file))return;
    const fd=fs.openSync(file,'r'),buffer=Buffer.alloc(65536),decoder=new StringDecoder('utf8');let pending='';
    try{let count;while((count=fs.readSync(fd,buffer,0,buffer.length,null))>0){pending+=decoder.write(buffer.subarray(0,count));let end;while((end=pending.indexOf('\n'))>=0){const line=pending.slice(0,end).trim();pending=pending.slice(end+1);if(line)visit(JSON.parse(line));}}pending+=decoder.end();if(pending.trim())visit(JSON.parse(pending));}finally{fs.closeSync(fd);}
  }
  const issueFile=path.join(data,'collection-results.jsonl');
  loadRecords(cardFile,rememberCard);loadRecords(decisionFile,rememberDecision);loadRecords(issueFile,rememberIssue);
  function context(sku) {
    const expected=products.find(p=>p.sku===sku);
    const result=contextFor(sku);
    if(result.product.sku!==sku||(expected&&(result.product.sellerProductId!==expected.sellerProductId||result.product.sellerOfferId!==expected.sellerOfferId)))throw Error('Идентификаторы товара не совпадают с каталогом.');
    return {...result,policy:{...defaults,...result.product.pilotPolicy}};
  }
  const latest=sku=>latestCards.get(sku)||null;
  const lastDecision=sku=>history.get(sku)?.at(-1)||null;
  function targets(){return products.map(p=>{context(p.sku);return {...p};});}
  function collectionTargets(){return allTargets();}
  function snapshot() {
    return {mode:'dry_run',products:allTargets().map(p=>{
      try{const c=context(p.sku);return {...p,grayTargetRub:c.product.grayTargetRub,floorRub:c.product.floorRub,policy:c.policy,settingsUpdatedAt:c.product.pilotSettingsUpdatedAt??null,
        measurement:latest(p.sku),decision:lastDecision(p.sku),current:c.current,collectionIssue:latestIssues.get(p.sku)||null,blocked:c.blocked};}
      catch(error){return {...p,error:error.message,policy:{...defaults},measurement:null,decision:null,decisions:[]};}
    })};
  }
  function accept(input) {
    const c=context(input?.sku);
    if((input.sellerOfferId!==undefined&&input.sellerOfferId!==c.product.sellerOfferId)||(input.sellerProductId!==undefined&&input.sellerProductId!==c.product.sellerProductId))throw Error('Каталог изменился. Обновите список обхода.');
    let url;
    try{url=new URL(input.pageUrl);}catch{throw Error('Адрес карточки не подтверждён.');}
    const pageSku=url.pathname.match(/^\/product\/(?:[^/]+-)?(\d+)\/?$/)?.[1];
    const age=Date.now()-Date.parse(input.readAt);
    if(url.protocol!=='https:'||!['www.ozon.ru','ozon.ru'].includes(url.hostname)||pageSku!==input.sku||
        input.isMoscow!==true||input.isAvailable!==true||!Number.isSafeInteger(input.grayRub)||input.grayRub<=0||
        !(input.greenRub===null||(Number.isSafeInteger(input.greenRub)&&input.greenRub>0&&input.greenRub<=input.grayRub))||
        !(age>=-60000&&age<10800000))throw Error('Товар, Москва, доступность, цены или свежесть замера не подтверждены.');
    const row={sku:input.sku,grayRub:input.grayRub,greenRub:input.greenRub,isMoscow:true,isAvailable:true,
      pageUrl:url.origin+url.pathname,readAt:input.readAt,source:input.source==='automatic'?'automatic':'manual'};
    const ids=cardIds.get(row.sku);if(ids)for(const [id,value] of ids)if(Date.parse(value.readAt)<cutoff())ids.delete(id);
    const previous=ids?.get(row.readAt);
    if(previous){if(previous.grayRub!==row.grayRub||previous.greenRub!==row.greenRub)throw Error('Замер с этим временем уже сохранён с другими ценами.');return {saved:true,duplicate:true,evaluate:false};}
    fs.appendFileSync(cardFile,JSON.stringify(row)+'\n','utf8');rememberCard(row);
    return {saved:true,duplicate:false,evaluate:latest(row.sku)===row};
  }
  function recordIssue(input){
    const c=context(input?.sku),age=Date.now()-Date.parse(input.at);
    if(input.sellerOfferId!==c.product.sellerOfferId||input.sellerProductId!==c.product.sellerProductId||!['unavailable','price_unconfirmed','failed'].includes(input.status)||!(age>=-60000&&age<10800000))throw Error('Результат обхода не подтверждён.');
    const row={sku:input.sku,status:input.status,at:input.at,...(input.status==='unavailable'?{comment:'Нет в наличии на момент проверки. Карточка пропущена.'}:{})};
    const ids=issueIds.get(row.sku);if(ids)for(const [id,value]of ids)if(Date.parse(value.at)<cutoff())ids.delete(id);
    if(!ids?.has(row.at)){fs.appendFileSync(issueFile,JSON.stringify(row)+'\n','utf8');rememberIssue(row);}
    return {saved:true};
  }
  async function evaluate(sku,source='automatic') {
    const c=context(sku),card=latest(sku);
    const issue=latestIssues.get(sku);
    const issueCurrent=issue&&(!card||Date.parse(issue.at)>=Date.parse(card.readAt));
    let seller,sellerError;
    if(card&&!issueCurrent&&money(c.product.grayTargetRub)&&money(c.product.floorRub)&&money(c.policy.greenFloorRub)&&Date.now()-Date.parse(card.readAt)<10800000){
      try{seller=await readSellerPrice(undefined,c.product);}
      catch(error){sellerError=/^seller_(?:not_configured|http_\d{3}|price_unconfirmed)$/.test(error.message)?error.message:'seller_unreachable';}
    }
    const priceHistory=(history.get(sku)||[]).filter(d=>money(d.sellerPriceRub));
    const prior=priceHistory.at(-1);
    let externalPriceChangedAt=prior?.externalPriceChangedAt??null;
    if(seller&&prior){
      let first=priceHistory.length-1;
      while(first>0&&priceHistory[first-1].sellerPriceRub===seller.priceRub)first--;
      if(prior.sellerPriceRub!==seller.priceRub)externalPriceChangedAt=new Date().toISOString();
      else if(!externalPriceChangedAt&&first>0)externalPriceChangedAt=priceHistory[first].checkedAt;
      const lastOwn=c.writes.at(-1);
      if(lastOwn&&lastOwn.price===seller.priceRub&&lastOwn.min_price===seller.limitRub&&Date.parse(lastOwn.at)>=Date.parse(priceHistory[Math.max(0,first-1)]?.checkedAt))externalPriceChangedAt=null;
    }
    const decision={...assessPilot({...c,product:c.product,card,seller,sellerError}),source,settingsUpdatedAt:c.product.pilotSettingsUpdatedAt??null,externalPriceChangedAt};
    if(issueCurrent){decision.reason=issue.status==='unavailable'?'collection_unavailable':'collection_failed';decision.proposal=null;}
    else if(externalPriceChangedAt&&card&&Date.parse(card.readAt)<=Date.parse(externalPriceChangedAt)){decision.reason='waiting_for_external_measurement';decision.proposal=null;}
    fs.appendFileSync(decisionFile,JSON.stringify(decision)+'\n','utf8');rememberDecision(decision);
    return decision;
  }
  async function handle(req,res,url) {
    const send=(code,value)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
    try {
      if(req.method==='GET'&&url==='/pilot/api')return send(200,snapshot());
      if(req.method==='GET'&&/^\/pilot\/api\/history\/[1-9]\d*$/.test(url)){
        const sku=url.split('/').at(-1);context(sku);return send(200,(history.get(sku)||[]).slice(-30).reverse());
      }
      if(req.method==='GET'&&url==='/pilot/api/export')return send(200,{products:allTargets().map(p=>{const c=context(p.sku);return {sku:p.sku,sellerOfferId:p.sellerOfferId,grayTargetRub:c.product.grayTargetRub,floorRub:c.product.floorRub,policy:c.policy};})});
      if(req.method!=='POST')return send(405,{error:'Метод не поддерживается.'});
      let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>2000000)return send(413,{error:'Запрос слишком большой.'});}
      const input=JSON.parse(raw||'{}');
      if(url==='/pilot/api/check'){context(input.sku);return send(200,await evaluate(input.sku,'manual'));}
      let settings;
      if(url==='/pilot/api/settings')settings=[input];
      else if(url==='/pilot/api/import'&&Array.isArray(input.products)&&input.products.length>0&&input.products.length<=5000)settings=input.products;
      else return send(404,{error:'Маршрут не найден.'});
      if(new Set(settings.map(p=>p.sku)).size!==settings.length)throw Error('SKU повторяется в настройках.');
      const profiles=settings.map(p=>{
        const c=context(p.sku);
        if(p.sellerOfferId!==undefined&&p.sellerOfferId!==c.product.sellerOfferId)throw Error('Артикул продавца не совпадает.');
        const grayTargetRub=p.grayTargetRub===undefined?c.product.grayTargetRub:p.grayTargetRub;
        const floorRub=p.floorRub===undefined?c.product.floorRub:p.floorRub;
        const greenFloorRub=p.greenFloorRub!==undefined?p.greenFloorRub:(p.policy&&Object.hasOwn(p.policy,'greenFloorRub')?p.policy.greenFloorRub:c.policy.greenFloorRub);
        const policy=validatePolicy({...c.policy,...p.policy,greenFloorRub});
        if((grayTargetRub!==null&&!money(grayTargetRub))||(floorRub!==null&&!money(floorRub))||(policy.greenFloorRub!==null&&grayTargetRub!==null&&policy.greenFloorRub>grayTargetRub))throw Error('Проверьте ориентир серой цены и оба минимума.');
        return {sku:p.sku,grayTargetRub,floorRub,pilotPolicy:policy};
      });
      configure(profiles);
      return send(200,{saved:true,count:profiles.length,mode:'dry_run'});
    }catch(error){return send(400,{error:error instanceof SyntaxError?'Не удалось прочитать JSON настроек.':error.message});}
  }
  const pending=()=>allTargets().filter(p=>latest(p.sku)&&lastDecision(p.sku)?.readAt!==latest(p.sku).readAt).map(p=>p.sku);
  return {targets,collectionTargets,snapshot,accept,recordIssue,evaluate,handle,pending};
}
module.exports={createPilot};
