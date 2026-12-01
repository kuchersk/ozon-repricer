const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync(require('node:path').join(__dirname,'../extension/extract.js'),'utf8');
const sku='275647765',product='https://www.ozon.ru/product/'+sku+'/';
const search='https://www.ozon.ru/search/?deny_category_prediction=true&from_global=true&text='+encodeURIComponent('Шумоизоляция автомобильная')+'&product_id='+sku;
const price=(id=sku,available=true)=>({dataset:{state:JSON.stringify({link:'/modal?product_id='+id,isAvailable:available,lexemes:{withoutOzonCard:'С другими банками',withOzonCard:'С банками'},price:'4 008 ₽',cardPrice:'3 607 ₽'})}});
function read(url,{headings=[],prices=[price()],title='Ozon',body='',expected=sku}={}){
 let priceReads=0;
 const document={title,body:{innerText:body},querySelectorAll:selector=>{
  if(selector==='h1,h2,h3,[role="heading"]')return headings.map(textContent=>({textContent}));
  if(selector==='[id^="state-webPrice-"][data-state]'){priceReads++;return prices;}
  if(selector==='script:not([src])')return [{textContent:'window.__NUXT__.state={"fullName":"Москва","name":"Москва"}'}];
  throw Error('Unexpected selector '+selector);
 }};
 const context=vm.createContext({URL,location:{href:url},document,Date});
 vm.runInContext(source,context);context.expectedSku=expected;
 return {result:vm.runInContext('readOzonCard(expectedSku)',context),priceReads};
}
for(const heading of ['Товар закончился','Нет в наличии','Товар в архиве']){
 const sold=read(search,{headings:[heading],prices:[price('285796179'),price('410386632')]});
 assert.equal(sold.result.code,'unavailable');assert.equal(sold.result.sku,sku);assert.equal(sold.result.grayRub,undefined);
 assert.equal(sold.priceReads,0,'Recommendation prices must never be read on a redirected search page');
}
assert.equal(read(product,{prices:[price(sku,false)]}).result.code,'unavailable');
assert.equal(read(product,{headings:['Товар в архиве'],prices:[]}).result.code,'unavailable');
assert.equal(read(search,{body:'Товар закончился\nПлеяда М3\nУзнать о поступлении\nПохожие предложения'}).result.code,'unavailable','Ozon may use styled divs instead of semantic headings');
assert.equal(read(product).result.grayRub,4008);assert.equal(read(product).result.isMoscow,true);
const unknown=price();const parsed=JSON.parse(unknown.dataset.state);delete parsed.isAvailable;unknown.dataset.state=JSON.stringify(parsed);
assert.equal(read(product,{prices:[unknown]}).result.code,'price_unconfirmed','Missing availability is not evidence of zero stock');
assert.equal(read(search).result.code,'identity_unconfirmed','Ordinary search results do not prove zero stock');
assert.equal(read(search.replace(sku,'285796179'),{headings:['Товар закончился']}).result.code,'identity_unconfirmed');
assert.equal(read(search+'&product_id='+sku,{headings:['Товар закончился']}).result.code,'identity_unconfirmed');
assert.equal(read(search,{headings:['Товар закончился'],title:'Проверка безопасности'}).result.code,'blocked');
assert.equal(read(search,{headings:['Товар закончился'],body:'Доступ ограничен'}).result.code,'blocked');
assert.equal(read('https://www.ozon.ru/captcha/').result.code,'blocked');
assert.notEqual(read('https://other.example/search/?product_id='+sku,{headings:['Товар закончился']}).result.code,'unavailable');
console.log('PASS: sold-out search redirect, archived card, original SKU, recommendation isolation, normal prices, unknown availability and CAPTCHA protection.');
