const readButton = document.querySelector('#read');
const result = document.querySelector('#result');
const format = value => new Intl.NumberFormat('ru-RU').format(value) + ' ₽';

const historyList = document.querySelector('#history');
const formatTime = time => new Date(time).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';

function showHistory(history) {
  const entries = history.slice(0, 10).map(card => {
    const item = document.createElement('li');
    item.textContent = [
      formatTime(card.readAt),
      card.source === 'automatic' ? 'автозамер' : 'вручную',
      card.sku + ' · серая ' + format(card.grayRub),
      card.greenRub === null ? 'зелёная не подтверждена' : 'зелёная ' + format(card.greenRub),
      card.isMoscow ? 'Москва' : 'регион не подтверждён',
    ].join(' · ');
    return item;
  });
  if (!entries.length) {
    const item = document.createElement('li');
    item.textContent = 'Замеров пока нет.';
    entries.push(item);
  }
  historyList.replaceChildren(...entries);
}

loadHistory().then(showHistory).catch(() => {
  historyList.textContent = 'Не удалось загрузить историю.';
});

readButton.addEventListener('click', async () => {
  readButton.disabled = true;
  result.textContent = 'Читаю открытую карточку…';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const [{ result: card }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readOzonCard,
    });
    if (card.error) {
      result.textContent = card.error;
      return;
    }
    const lines = [
      'Артикул: ' + card.sku,
      '«С другими банками»: ' + format(card.grayRub),
      '«С банками»: ' + (card.greenRub === null ? 'не подтверждена' : format(card.greenRub)),
      card.isMoscow ? 'В данных страницы найден признак Москвы.' : 'Москва не подтверждена. Проверь выбранный ПВЗ.',
      'Прочитано: ' + formatTime(card.readAt),
      card.source === 'automatic' ? 'автозамер' : 'вручную',
    ];
    try {
      showHistory(await saveMeasurement(card));
      lines.push('Замер сохранён.');
      if (card.isMoscow) {
        try{await observerRequest('/measurements',{...card,collectionMode:'catalog_read_only'});lines.push('Замер отправлен на сайт.');}
        catch(error){lines.push('Сайт не принял замер: '+error.message);}
      }
    } catch {
      lines.push('Замер прочитан, но сохранить его не удалось.');
    }
    result.textContent = lines.join('\n');
  } catch {
    result.textContent = 'Открой карточку Ozon в активной вкладке и повтори.';
  } finally {
    readButton.disabled = false;
  }
});


const scheduleButton = document.querySelector('#schedule');
const testStatus = document.querySelector('#test-status');
chrome.storage.local.get('ozonTestStatus').then(saved => {
  testStatus.textContent = saved.ozonTestStatus || '';
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.ozonTestStatus) testStatus.textContent = changes.ozonTestStatus.newValue || '';
  if (changes[historyKey]) showHistory(changes[historyKey].newValue || []);
});
function bindSchedule(button, action) {
button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    const response = await chrome.runtime.sendMessage({action, tabId: tab.id});
    testStatus.textContent = response.status;
  } catch {
    testStatus.textContent = 'Не удалось запланировать автозамер.';
  } finally {
    button.disabled = false;
  }
});


}
bindSchedule(scheduleButton, 'scheduleOzonTest');
bindSchedule(document.querySelector('#recurring'), 'scheduleOzonRecurring');
bindSchedule(document.querySelector('#stop'), 'stopOzonRecurring');

const pilotStatus=document.querySelector('#pilot-status');
function showPilot(state){
  pilotStatus.textContent=state?.status||'Обход ещё не запускался.';
  document.querySelector('#pilot-start').disabled=Boolean(state?.enabled);
  document.querySelector('#pilot-stop').disabled=!state?.enabled;
  document.querySelector('#pilot-new').disabled=Boolean(state?.enabled);
  document.querySelector('#pilot-progress').textContent=state?.targets?'Обработано '+((state.stats?.sent||0)+(state.stats?.skipped||0))+' / '+state.targets.length+' · с ценами '+(state.stats?.sent||0)+' · пропуски '+(state.stats?.skipped||0):'Каталог загрузится с сайта при запуске.';
  document.querySelector('#pilot-retry').disabled=Boolean(state?.enabled)||!state?.failedTargets?.length;
}
chrome.storage.local.get('ozonPilotQueue').then(saved=>{const state=saved.ozonPilotQueue;showPilot(state);if([15,30,60].includes(state?.intervalSeconds))document.querySelector('#interval').value=String(state.intervalSeconds);document.querySelector('#repeat').checked=Boolean(state?.repeat);});
chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&changes.ozonPilotQueue)showPilot(changes.ozonPilotQueue.newValue);});
document.querySelector('#pilot-start').addEventListener('click',async()=>{
  const button=document.querySelector('#pilot-start');button.disabled=true;
  try{
    const allowed=await chrome.permissions.request({origins:['https://www.ozon.ru/*','https://ozon.ru/*']});
    if(!allowed)throw Error('Для обхода нужен доступ к карточкам Ozon.');
    const result=await chrome.runtime.sendMessage({action:'startOzonPilot',intervalSeconds:Number(document.querySelector('#interval').value),repeat:document.querySelector('#repeat').checked});
    pilotStatus.textContent=result.status;
  }catch(error){pilotStatus.textContent=error.message;}
  finally{const saved=await chrome.storage.local.get('ozonPilotQueue');button.disabled=Boolean(saved.ozonPilotQueue?.enabled);}
});
document.querySelector('#pilot-new').addEventListener('click',async()=>{
  try{const allowed=await chrome.permissions.request({origins:['https://www.ozon.ru/*','https://ozon.ru/*']});if(!allowed)return;
    const result=await chrome.runtime.sendMessage({action:'startOzonPilot',newRun:true,intervalSeconds:Number(document.querySelector('#interval').value),repeat:document.querySelector('#repeat').checked});pilotStatus.textContent=result.status;
  }catch(error){pilotStatus.textContent=error.message;}
});
document.querySelector('#pilot-retry').addEventListener('click',async()=>{
  try{const result=await chrome.runtime.sendMessage({action:'startOzonPilot',retryFailed:true,intervalSeconds:Number(document.querySelector('#interval').value)});pilotStatus.textContent=result.status;}
  catch(error){pilotStatus.textContent=error.message;}
});
document.querySelector('#pilot-stop').addEventListener('click',async()=>{
  try{const result=await chrome.runtime.sendMessage({action:'stopOzonPilot'});pilotStatus.textContent=result.status;}
  catch{pilotStatus.textContent='Не удалось остановить обход. Повторите.';}
});
