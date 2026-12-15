// Run only in the disposable engine image, with no external network or profile mounts.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import {firefox} from 'playwright-core';
import {attachDownloadListener,getDownloadsList,clearTabDownloads,disposeTabDownloads} from '../../lib/downloads.js';
assert.equal(process.env.CAMOFOX_QA_ISOLATED,'1');
const bytes=Buffer.from('Synthetic browser download fixture');
const server=createServer((req,res)=>{
 if(req.url==='/file'){res.setHeader('Content-Type','application/octet-stream');res.setHeader('Content-Disposition','attachment; filename="fixture.txt"');return res.end(bytes);}
 res.setHeader('Content-Type','text/html');res.end('<a href="/file">Download fixture</a>');
});
let browser,tab;
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 browser=await firefox.launch({headless:true,executablePath:'/root/.cache/camoufox/camoufox-bin'});
 const context=await browser.newContext({viewport:null,acceptDownloads:true});const page=await context.newPage();
 tab={page,downloads:[],visitedUrls:new Set()};
 attachDownloadListener(tab,'synthetic-tab',()=>{});
 const origin='http://127.0.0.1:'+server.address().port;
 await page.goto(origin);
 async function capture(){
  await page.getByRole('link',{name:'Download fixture'}).click();
  for(let i=0;i<100&&!tab.downloads.length;i++)await new Promise(r=>setTimeout(r,100));
  assert.equal(tab.downloads.length,1);
  const [record]=await getDownloadsList(tab,{includeData:true});
  assert.equal(record.failure,null);assert.equal(record.dataBase64,bytes.toString('base64'));assert.equal(record.suggestedFilename,'fixture.txt');
  assert.equal(record.filePath,undefined);
  return tab.downloads[0].filePath;
 }
 const first=await capture();await clearTabDownloads(tab);await assert.rejects(fs.stat(first),{code:'ENOENT'});
 const second=await capture();await disposeTabDownloads(tab);await assert.rejects(fs.stat(second),{code:'ENOENT'});assert.deepEqual(tab.downloads,[]);
 console.log('Real Camoufox download capture, content verification, consume/reuse and disposal PASS');
}finally{if(tab)await disposeTabDownloads(tab);await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
