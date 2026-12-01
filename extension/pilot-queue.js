const pilotAlarm='ozonThreeProductPilot',pilotStateKey='ozonPilotQueue';
const pilotOrigins=['https://www.ozon.ru/*','https://ozon.ru/*'];
let pilotRunning=false,fastPilotTimer;
const pilotState=async()=> (await chrome.storage.local.get(pilotStateKey))[pilotStateKey];
const pilotSave=state=>chrome.storage.local.set({[pilotStateKey]:state});
function pilotSku(url){try{const u=new URL(url);return u.protocol==='https:'&&['www.ozon.ru','ozon.ru'].includes(u.hostname)?u.pathname.match(/^\/product\/(?:[^/]+-)?(\d+)\/?$/)?.[1]:null;}catch{return null;}}
function pilotSearchSku(url){try{const u=new URL(url),ids=u.searchParams.getAll('product_id');return u.protocol==='https:'&&['www.ozon.ru','ozon.ru'].includes(u.hostname)&&/^\/search\/?$/.test(u.pathname)&&ids.length===1&&/^[1-9]\d*$/.test(ids[0])?ids[0]:null;}catch{return null;}}
const pilotTabAllowed=(tab,state)=>tab.url==='about:blank'||[state.ownedSku,state.previousOwnedSku].filter(Boolean).includes(pilotSku(tab.url)||pilotSearchSku(tab.url));
async function currentPilot(runId){const state=await pilotState();return state?.enabled&&state.runId===runId?state:null;}
function pilotError(message){const error=Error(message);error.pause=true;return error;}
function validTargets(targets){return Array.isArray(targets)&&targets.length>0&&targets.length<=5000&&targets.every(p=>typeof p.sku==='string'&&/^[1-9]\d{0,17}$/.test(p.sku)&&Number.isSafeInteger(p.sellerProductId)&&p.sellerProductId>0&&typeof p.sellerOfferId==='string'&&p.sellerOfferId.length>0&&typeof p.name==='string')&&['sku','sellerProductId','sellerOfferId'].every(key=>new Set(targets.map(p=>p[key])).size===targets.length);}
async function schedulePilot(state){
  clearTimeout(fastPilotTimer);
  if(!state.enabled){await chrome.alarms.clear(pilotAlarm);return;}
  // The timer is only an optimisation; persisted state + alarm recover the job.
  await chrome.alarms.create(pilotAlarm,{when:Math.max(Date.now()+30000,state.nextAt),periodInMinutes:.5});
  const delay=state.nextAt-Date.now();
  if(delay>=0&&delay<=30000)fastPilotTimer=setTimeout(()=>{void runPilotStep();},delay);
}
async function navigatePilotTab(tabId,sku){
  return new Promise((resolve,reject)=>{
    let done=false;
    const finish=error=>{if(done)return;done=true;clearTimeout(timer);chrome.tabs.onUpdated.removeListener(listener);error?reject(error):resolve();};
    const listener=(id,change)=>{if(id===tabId&&change.status==='complete')finish();};
    const timer=setTimeout(()=>{const e=Error('Карточка не успела загрузиться.');e.navigationTimeout=true;finish(e);},22000);
    chrome.tabs.onUpdated.addListener(listener);
    (async()=>{const tab=await chrome.tabs.get(tabId);if(pilotSku(tab.url)===sku)await chrome.tabs.reload(tabId,{bypassCache:true});else await chrome.tabs.update(tabId,{url:'https://www.ozon.ru/product/'+sku+'/'});})().catch(finish);
  });
}
async function recoverPilotSchedule(){
  const state=await pilotState();
  if(!state?.enabled)return;
  if(!validTargets(state.targets)){await pilotSave({...state,enabled:false,status:'Расширение обновлено. Запустите обход всего каталога.'});await chrome.alarms.clear(pilotAlarm);return;}
  await schedulePilot(state);
}
function issuePayload(target,status){return {sku:target.sku,sellerOfferId:target.sellerOfferId,sellerProductId:target.sellerProductId,status,at:new Date().toISOString()};}
async function runPilotStep(){
  if(pilotRunning)return;
  pilotRunning=true;let runId;
  try{
    let state=await pilotState();
    if(!state?.enabled||Date.now()<state.nextAt)return;
    runId=state.runId;
    if(state.newCycle){state.newCycle=false;state.stats={sent:0,skipped:0};state.failedTargets=[];state.completed=false;state.cycleStartedAt=Date.now();}
    if(!validTargets(state.targets))throw pilotError('Список товаров повреждён. Начните новый обход.');
    if(!await chrome.permissions.contains({origins:pilotOrigins}))throw pilotError('Доступ к Ozon отключён. Разрешите его и продолжите обход.');
    const target=state.targets[state.index];
    if(!target)throw pilotError('Товар очереди не найден. Начните новый обход.');
    if(!state.slot?.payload){
      if(state.index===0&&!state.slot)state.cycleStartedAt=Date.now();
      if(state.tabId!=null){
        let tab;try{tab=await chrome.tabs.get(state.tabId);}catch{throw pilotError('Вкладка обхода закрыта. Нажмите «Продолжить обход».');}
        if(!pilotTabAllowed(tab,state))throw pilotError('Вкладка изменена вручную. Нажмите «Продолжить обход» для создания новой.');
      }else{const tab=await chrome.tabs.create({url:'about:blank',active:false});state=await currentPilot(runId);if(!state)return;state.tabId=tab.id;}
      state.previousOwnedSku=state.ownedSku;state.ownedSku=target.sku;
      state.slot={sku:target.sku,phase:'loading'};state.status='Читаю '+(state.index+1)+' / '+state.targets.length+': '+target.name;await pilotSave(state);
      let timeout=false;
      try{await navigatePilotTab(state.tabId,target.sku);}catch(error){if(!error.navigationTimeout)throw error;timeout=true;}
      state=await currentPilot(runId);if(!state)return;
      if(timeout){state.slot={sku:target.sku,phase:'outbox',kind:'issue',payload:issuePayload(target,'failed')};}
      else{
        const tab=await chrome.tabs.get(state.tabId);
        if((pilotSku(tab.url)||pilotSearchSku(tab.url))!==target.sku)throw pilotError('Ozon перенаправил вкладку. Проверьте её и продолжите обход.');
        const [{result:card}]=await chrome.scripting.executeScript({target:{tabId:state.tabId},func:readOzonCard,args:[target.sku]});
        state=await currentPilot(runId);if(!state)return;
        if(card?.code==='blocked')throw pilotError('Ozon запросил проверку. Выполните её вручную во вкладке обхода.');
        if(card?.code==='identity_unconfirmed'||(pilotSearchSku(tab.url)&&card?.code!=='unavailable'))throw pilotError('Перенаправление Ozon не подтвердило наличие этого товара. Проверьте вкладку обхода.');
        if(card?.error){state.slot={sku:target.sku,phase:'outbox',kind:'issue',payload:issuePayload(target,card.code==='unavailable'?'unavailable':'price_unconfirmed')};}
        else{
          if(card?.sku!==target.sku||card.isMoscow!==true||card.isAvailable!==true)throw pilotError('Товар, Москва или доступность не подтверждены. Проверьте вкладку обхода.');
          const payload={...card,source:'automatic',collectionMode:'catalog_read_only',sellerProductId:target.sellerProductId,sellerOfferId:target.sellerOfferId};
          state.slot={sku:target.sku,phase:'outbox',kind:'measurement',payload,card:payload};
        }
      }
      await pilotSave(state);
      if(state.slot.kind==='measurement')await saveMeasurement(state.slot.payload);
    }
    state=await currentPilot(runId);if(!state)return;
    if(state.slot?.payload?.sku!==target.sku)throw pilotError('Незавершённый результат не совпадает с товаром. Начните новый обход.');
    await observerRequest(state.slot.kind==='issue'?'/collection-results':'/measurements',state.slot.payload);
    state=await currentPilot(runId);if(!state)return;
    const kind=state.slot.kind,issue=kind==='issue'?state.slot.payload.status:null;
    state.stats ||= {sent:0,skipped:0};state.stats[kind==='measurement'?'sent':'skipped']++;
    state.schemaFailures=(issue==='price_unconfirmed'||issue==='failed')?(state.schemaFailures||0)+1:0;
    if(issue)state.failedTargets=[...new Set([...(state.failedTargets||[]),target.sku])];
    state.events=[{sku:target.sku,at:new Date().toISOString(),status:issue||'sent',...(issue==='unavailable'?{comment:'Нет в наличии на момент проверки. Карточка пропущена.'}:{})},...(state.events||[])].slice(0,100);
    state.failures=0;state.slot=null;state.previousOwnedSku=null;state.index++;
    const total=state.targets.length;
    if(state.index>=total){
      state.completedAt=new Date().toISOString();state.status='Обход завершён: '+state.stats.sent+' с ценами, '+state.stats.skipped+' с пропуском, всего '+total+'.';
      if(state.repeat){state.index=0;state.nextAt=Math.max(Date.now()+state.intervalSeconds*1000,state.cycleStartedAt+180*60000);state.newCycle=true;}
      else{state.enabled=false;state.completed=true;}
    }else{state.nextAt=Date.now()+state.intervalSeconds*1000;state.status='Обработано '+state.index+' / '+total+'. С ценами: '+state.stats.sent+', пропуски: '+state.stats.skipped+'.';}
    if(issue==='unavailable')state.status+=' SKU '+target.sku+': нет в наличии на момент проверки — пропущено.';
    if(state.schemaFailures>=3){state.enabled=false;state.status+=' Три карточки подряд не прочитаны. Проверьте вкладку Ozon и продолжите обход.';}
    await pilotSave(state);await schedulePilot(state);
  }catch(error){
    const state=runId&&await currentPilot(runId);
    if(state){state.failures=(state.failures||0)+1;state.nextAt=Date.now()+60000;
      if(error.pause||state.failures>=3)state.enabled=false;
      state.status=(state.enabled?'Повтор через минуту: ':'Обход приостановлен: ')+error.message;
      await pilotSave(state);await schedulePilot(state);
    }
  }finally{pilotRunning=false;}
}
chrome.alarms.onAlarm.addListener(alarm=>{if(alarm.name===pilotAlarm)void runPilotStep();});
chrome.runtime.onStartup.addListener(()=>{void recoverPilotSchedule();});
chrome.runtime.onInstalled.addListener(()=>{void recoverPilotSchedule();});
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(!['startOzonPilot','stopOzonPilot'].includes(message?.action))return;
  if(sender.id!==chrome.runtime.id||sender.url!==chrome.runtime.getURL('popup.html'))return;
  (async()=>{
    let state=await pilotState();
    if(message.action==='stopOzonPilot'){
      if(state)await pilotSave({...state,enabled:false,runId:crypto.randomUUID(),status:'Обход остановлен. Прогресс сохранён.'});
      clearTimeout(fastPilotTimer);await chrome.alarms.clear(pilotAlarm);return {status:'Обход остановлен. Прогресс сохранён.'};
    }
    if(state?.enabled)return {status:'Обход уже включён. '+state.status};
    if(!await chrome.permissions.contains({origins:pilotOrigins}))throw Error('Разрешите доступ к карточкам Ozon.');
    const resume=validTargets(state?.targets)&&!state.completed&&!message.newRun&&!message.retryFailed;
    let targets;
    if(resume)targets=state.targets;
    else{
      const result=await observerRequest('/collection-products');
      if(result.mode!=='dry_run'||!validTargets(result.products))throw Error('Сайт не подтвердил каталог. Обновите сайт и проверьте импорт товаров.');
      targets=result.products;
      if(message.retryFailed){const failed=new Set(state?.failedTargets||[]);targets=targets.filter(p=>failed.has(p.sku));if(!targets.length)throw Error('Нет пропущенных карточек для повтора.');}
    }
    let tabId=state?.tabId??null;
    if(tabId!=null){try{if(!pilotTabAllowed(await chrome.tabs.get(tabId),state))tabId=null;}catch{tabId=null;}}
    const intervalSeconds=Number(message.intervalSeconds??state?.intervalSeconds??30);
    if(!Number.isSafeInteger(intervalSeconds)||intervalSeconds<15||intervalSeconds>300)throw Error('Интервал должен быть от 15 до 300 секунд.');
    state={...(resume?state:{}),enabled:true,runId:crypto.randomUUID(),targets,index:resume?state.index:0,tabId,ownedSku:state?.ownedSku,previousOwnedSku:state?.previousOwnedSku,
      slot:resume?state.slot:null,stats:resume?state.stats:{sent:0,skipped:0},failedTargets:resume?state.failedTargets:[],events:state?.events||[],repeat:message.retryFailed?false:Boolean(message.repeat??state?.repeat),
      cycleStartedAt:resume?state.cycleStartedAt:Date.now(),nextAt:Date.now(),intervalSeconds,failures:0,schemaFailures:0,status:'Запущен обход '+targets.length+' товаров. Цены не изменяются.'};
    await pilotSave(state);await schedulePilot(state);void runPilotStep();return {status:state.status};
  })().then(reply,error=>reply({status:'Обход не запущен: '+error.message}));return true;
});
void recoverPilotSchedule();
