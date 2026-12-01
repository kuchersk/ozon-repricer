function readOzonCard(expectedSku) {
  const url = new URL(location.href);
  if (url.protocol !== 'https:' || !['www.ozon.ru', 'ozon.ru'].includes(url.hostname)) {
    return { error: 'Открой карточку товара на ozon.ru.' };
  }
  if(/captcha|challenge/i.test(url.pathname)||/проверка безопасности|подтвердите.*не робот/i.test(document.title||''))return {error:'Ozon запросил проверку.',code:'blocked'};
  const lines=(document.body?.innerText||'').split(/\n+/).map(text=>text.trim().replace(/\s+/g,' '));
  if(lines.some(text=>/^(доступ ограничен|проверка безопасности|проверка браузера|подтвердите,? что вы не робот)[.!]?$/iu.test(text)))return {error:'Ozon запросил проверку.',code:'blocked'};
  const productSku=url.pathname.match(/^\/product\/(?:[^/]+-)?(\d+)\/?$/)?.[1];
  const ids=url.searchParams.getAll('product_id');
  const searchSku=/^\/search\/?$/.test(url.pathname)&&ids.length===1&&/^[1-9]\d*$/.test(ids[0])?ids[0]:null;
  const sku=productSku||searchSku;
  if(!sku||(expectedSku!==undefined&&sku!==expectedSku))return {error:'Товар в адресе страницы не подтверждён.',code:'identity_unconfirmed'};
  const unavailable=()=>({error:'Нет в наличии на момент проверки. Карточка пропущена.',code:'unavailable',sku,isAvailable:false});
  // Sold-out products can redirect to /search?product_id=<original SKU>.
  // Never read recommendation prices from that page, even if they look valid.
  const soldOutText=text=>/^(товар закончился|нет в наличии|товар недоступен|товар в архиве|товар снят с продажи)[.!]?$/iu.test(text);
  const soldOut=[...document.querySelectorAll('h1,h2,h3,[role="heading"]')].some(node=>soldOutText(node.textContent.trim()))||
    (lines.some(soldOutText)&&lines.some(text=>/^узнать о поступлении[.!]?$/iu.test(text)));
  if(searchSku)return soldOut?unavailable():{error:'Перенаправление не подтвердило отсутствие товара.',code:'identity_unconfirmed'};
  if(soldOut)return unavailable();

  function parseRub(text) {
    const formatted = text?.trim();
    if (!formatted || !/^\d+(?:[ \u00a0\u2009\u202f]\d{3})*\s*₽$/.test(formatted)) return null;
    const amount = Number(formatted.replace(/\D/g, ''));
    return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
  }

  const matches = [];
  for (const node of document.querySelectorAll('[id^="state-webPrice-"][data-state]')) {
    let state;
    try { state = JSON.parse(node.dataset.state); } catch { continue; }
    if (!state?.link) continue;
    try {if (new URL(state.link, url).searchParams.get('product_id') === sku) matches.push(state);}catch{continue;}
  }
  if (matches.length !== 1) return { error: 'Не удалось однозначно найти блок цен этого артикула.',code:'price_unconfirmed' };
  const state = matches[0];
  if (state.isAvailable === false) return unavailable();
  if (state.isAvailable !== true) return {error:'Наличие товара не подтверждено.',code:'price_unconfirmed'};

  const grayRub = state.lexemes?.withoutOzonCard === 'С другими банками' ? parseRub(state.price) : null;
  if (grayRub === null) return { error: 'Цена «С другими банками» не найдена.',code:'price_unconfirmed' };
  const greenRub = state.lexemes?.withOzonCard === 'С банками' ? parseRub(state.cardPrice) : null;

  const isMoscow = [...document.querySelectorAll('script:not([src])')].some(node => {
    return node.textContent.includes("window.__NUXT__.state=") && /"fullName":"[^"]*Москва[^"]*","name":"Москва"/u.test(node.textContent);
  });
  return { sku, grayRub, greenRub, isMoscow, isAvailable:true,pageUrl:url.origin+url.pathname,readAt: new Date().toISOString() };
}
