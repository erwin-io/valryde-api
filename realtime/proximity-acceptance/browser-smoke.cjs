// Real built Angular/Ionic UI bootstrap with browser-provided synthetic coordinate.
// No production variables or auth simulation. This is not adaptive-map E2E evidence.
const { chromium } = require('playwright');
const { createServer } = require('node:http');
const { readFile, stat } = require('node:fs/promises');
const { resolve, extname } = require('node:path');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const contentTypes={'.mjs':'application/javascript','.js':'application/javascript','.html':'text/html','.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2'};
async function serve(dir){
 const root=resolve(dir);
 const app=createServer(async(req,res)=>{
  try{
   const path=resolve(root,'.'+new URL(req.url,'http://127.0.0.1').pathname);
   if(path!==root&&!path.startsWith(root+'/')){res.writeHead(403).end();return;}
   if(req.url.startsWith('/api/')){res.writeHead(404).end();return;}
   let file=path;
   try {if(!(await stat(file)).isFile())file=resolve(root,'index.html');}catch{file=resolve(root,'index.html');}
   res.writeHead(200,{'content-type':contentTypes[extname(file)]??'application/octet-stream'});res.end(await readFile(file));
  }catch{res.writeHead(500).end();}
 });
 app.listen(0,'127.0.0.1');await once(app,'listening');
 return {app,url:'http://127.0.0.1:'+app.address().port};
}
(async()=>{
 const [commuter,driver]=process.argv.slice(2);assert(commuter&&driver,'Supply actual production build directories (browser)');
 const stacks=await Promise.all([serve(commuter),serve(driver)]);
 let browser;
 try { browser=await chromium.launch({...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{}),headless:true,args:['--no-sandbox','--enable-webgl','--use-gl=angle','--use-angle=swiftshader']});

  const context=await browser.newContext({viewport:{width:390,height:788},geolocation:{latitude:10.325,longitude:123.933,accuracy:8},permissions:['geolocation']});
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  // An isolated, local-map style verifies rendering without calling third parties.
  await page.route('https://**/*',route=>route.request().url().includes('style')?route.fulfill({json:{version:8,sources:{},layers:[{id:'background',type:'background',paint:{'background-color':'#efefef'}}]}}):route.abort());
  await page.goto(stacks[0].url+'/tabs/map');await page.getByRole('region',{name:'Transit map'}).waitFor();
  await page.locator('.maplibregl-canvas').waitFor({timeout:30000});
  const coords=await page.evaluate(()=>new Promise((resolve,reject)=>navigator.geolocation.getCurrentPosition(p=>resolve([p.coords.latitude,p.coords.longitude]),reject)));
  assert.deepEqual(coords,[10.325,123.933]);
  await context.setGeolocation({latitude:10.321,longitude:123.930,accuracy:8});
  const moved=await page.evaluate(()=>new Promise((resolve,reject)=>navigator.geolocation.getCurrentPosition(p=>resolve([p.coords.latitude,p.coords.longitude]),reject,{maximumAge:0})));
  assert.deepEqual(moved,[10.321,123.930]); assert.deepEqual(errors,[]);
  const driverPage=await context.newPage(),driverErrors=[];driverPage.on('pageerror',e=>driverErrors.push(e.message));
  await driverPage.goto(stacks[1].url+'/auth/sign-in');await driverPage.locator('ion-content').waitFor();
  assert.deepEqual(driverErrors,[]);
  console.log(JSON.stringify({commuter:'actual mobile map canvas startup and externally simulated GPS movement',driver:'actual mobile app startup; fleet map requires pre-established fixture session',adaptiveLiveMapE2E:false},null,2));
 }finally{await browser?.close();await Promise.all(stacks.map(({app})=>new Promise(r=>app.close(r))));}
})().catch(e=>{console.error(e);process.exitCode=1;});
