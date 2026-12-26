// Real authenticated driver/operator UI smoke against disposable API; no login behavior under test.
// Keep GPS position source from the tracker, never from simulated phone location.
const {chromium}=require('playwright');
const {createServer,request}=require('node:http');
const {readFile,stat}=require('node:fs/promises');
const {resolve,extname}=require('node:path');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const types={'.mjs':'application/javascript','.js':'application/javascript','.html':'text/html','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png'};
(async()=>{
 const root=resolve(process.env.PROXIMITY_DRIVER_BUILD??'');assert(root.includes('simulator-driver'));
 const apiPort=Number(process.env.PROXIMITY_API_PORT);assert(apiPort>1024&&apiPort<65536);
 const password=process.env.PROXIMITY_FIXTURE_PASSWORD;assert(password);
 const server=createServer(async(req,res)=>{
   if(req.url.startsWith('/api/')){
    const target=request({hostname:'127.0.0.1',port:apiPort,path:req.url,method:req.method,headers:{...req.headers,host:'127.0.0.1:'+apiPort}},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
    target.on('error',()=>res.writeHead(502).end());req.pipe(target);return;
   }
   try{
    const f=resolve(root,'.'+new URL(req.url,'http://127.0.0.1').pathname);assert(f===root||f.startsWith(root+'/'));
    let file=f;try{if(!(await stat(file)).isFile())file=resolve(root,'index.html');}catch{file=resolve(root,'index.html');}
    res.writeHead(200,{'content-type':types[extname(file)]??'application/octet-stream'});res.end(await readFile(file));
   }catch{res.writeHead(500).end();}
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');const origin='http://127.0.0.1:'+server.address().port;
 let browser;
 try{
  browser=await chromium.launch({...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{}),headless:true,args:['--no-sandbox','--enable-webgl','--use-gl=angle','--use-angle=swiftshader']});
  const context=await browser.newContext({viewport:{width:390,height:788}});const page=await context.newPage();const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('https://**/*',r=>r.request().url().includes('style')?r.fulfill({json:{version:8,sources:{},layers:[{id:'background',type:'background',paint:{'background-color':'#eee'}}]}}):r.abort());
  await page.goto(origin+'/auth/sign-in');
  await page.locator('ion-input[formcontrolname="email"] input').fill('dev.driver-a@valryde.test');
  await page.locator('ion-input[formcontrolname="password"] input').fill(password);
  await page.locator('ion-button[type="submit"]').click();await page.waitForURL('**/driver/home');
  await page.locator('ion-tab-button[tab="map"]').click();await page.waitForURL('**/driver/map');
  await page.getByRole('heading',{name:'Live route map'}).waitFor({timeout:30000});
  await page.locator('app-static-route-map').waitFor();
  assert((await page.locator('app-driver-route-map-page').innerText()).includes('not phone GPS'));
  await page.getByRole('button',{name:'Follow jeepney'}).waitFor({timeout:30000});
  await page.waitForFunction(expected=>{
   const host=document.querySelector('app-driver-route-map-page');
   const marker=window.ng.getComponent(host).mapVehicles().find(v=>v.own);
   return marker?.id===expected&&marker.plate==='DEV-ACTIVE-01'&&
    Math.abs(marker.latitude-10.2652)<0.001&&Math.abs(marker.longitude-123.8652)<0.001&&
    Date.now()-Date.parse(marker.fixTime)<30000;
  },process.env.PROXIMITY_JEEPNEY_ID,{timeout:30000});
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({result:'PASS',proof:'real authenticated driver route map uses server-owned geometry and a current assigned tracker marker, not phone location'}));
 }finally{await browser?.close();await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e.message);process.exitCode=1;});
