import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as downloads from '../../lib/downloads.js';

const dispose=downloads.disposeTabDownloads??downloads.clearTabDownloads;
function fixture(){
 let handler;
 const events=[];
 const tab={downloads:[],visitedUrls:new Set(),page:{on:(_event,cb)=>{handler=cb;}}};
 downloads.attachDownloadListener(tab,'synthetic-tab',()=>{}, {emit:(name)=>events.push(name)},'synthetic-owner');
 let target;
 const make=(save=async()=>{},failure=null)=>({
  suggestedFilename:()=> 'synthetic.txt',
  url:()=> 'https://example.invalid/synthetic.txt',
  saveAs:async p=>{target=p;await save();await fs.writeFile(p,'fixture');},
  failure:async()=>failure,
 });
 return {tab,events,make,handle:d=>handler(d),path:()=>target};
}
test('late save after disposal never resurrects a download or leaves a file',async t=>{
 const f=fixture();let release;const pending=new Promise(r=>{release=r;});
 const work=f.handle(f.make(()=>pending));t.after(async()=>{if(f.path())await fs.unlink(f.path()).catch(()=>{});});
 await dispose(f.tab);release();await work;
 assert.deepEqual(f.tab.downloads,[]);assert.ok(!f.events.includes('tab:download:complete'));
 await assert.rejects(fs.stat(f.path()),{code:'ENOENT'});
});
test('new download events after disposal never start a capture',async t=>{
 const f=fixture();t.after(async()=>{if(f.path())await fs.unlink(f.path()).catch(()=>{});});
 await dispose(f.tab);await f.handle(f.make());
 assert.equal(f.path(),undefined);assert.deepEqual(f.events,[]);assert.deepEqual(f.tab.downloads,[]);
});
test('reported download failure deletes saved bytes',async t=>{
 const f=fixture();t.after(async()=>{if(f.path())await fs.unlink(f.path()).catch(()=>{});});
 await f.handle(f.make(async()=>{},'synthetic failure'));
 assert.equal(f.tab.downloads.length,1);assert.equal(f.tab.downloads[0].filePath,null);
 assert.ok(!f.events.includes('tab:download:complete'));
 await assert.rejects(fs.stat(f.path()),{code:'ENOENT'});
});
test('consuming completed records does not disable later download capture',async t=>{
 const f=fixture();t.after(()=>dispose(f.tab));
 await f.handle(f.make());await downloads.clearTabDownloads(f.tab);
 await f.handle(f.make());assert.equal(f.tab.downloads.length,1);
 assert.equal((await downloads.getDownloadsList(f.tab,{includeData:true}))[0].dataBase64,Buffer.from('fixture').toString('base64'));
});
