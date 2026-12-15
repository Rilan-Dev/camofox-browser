// Manual visual streaming acceptance: run in disposable browser-engine image
// with --network none, no mounted profiles, and CAMOFOX_QA_ISOLATED=1.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {firefox} from 'playwright-core';
import {setTimeout as delay} from 'node:timers/promises';
import {existsSync} from 'node:fs';
assert.equal(process.env.CAMOFOX_QA_ISOLATED,'1','Disposable fixture only');
const exe='/root/.cache/camoufox/camoufox-bin';
const env={...process.env,VNC_RESOLUTION:'1024x768x24',VNC_PORT:'5900',NOVNC_PORT:'6080',VNC_BIND:'127.0.0.1',VNC_RFB_BIND:'127.0.0.1',VNC_STATUS_FILE:'/tmp/qa-vnc-status',VIEW_ONLY:'1',VNC_PASSWORD:''};
let x,watch,source,viewer;
async function until(f,label){for(let i=0;i<80;i++){try{if(await f())return;}catch{}await delay(250);}throw Error('Timeout '+label);}
try{
 x=spawn('Xvfb',['-displayfd','3','-screen','0',env.VNC_RESOLUTION,'-ac','-nolisten','tcp'],{stdio:['ignore','ignore','inherit','pipe']});
 const [n]=await once(x.stdio[3],'data');const display=':'+String(n).trim();
 watch=spawn('sh',['/app/plugins/vnc/vnc-watcher.sh'],{env,stdio:['ignore','ignore','inherit']});
 await until(async()=>existsSync(env.VNC_STATUS_FILE)&&(await fetch('http://127.0.0.1:6080/vnc.html')).ok,'VNC readiness');
 source=await firefox.launch({headless:false,executablePath:exe,env:{...process.env,DISPLAY:display}});
 const context=await source.newContext({viewport:null});
 const page=await context.newPage();
 await page.goto('data:text/html,'+encodeURIComponent('<html><body style="margin:0;background:rgb(25,150,80);height:100vh"><h1>STREAM QA FIRST</h1></body></html>'));
 await page.bringToFront();
 viewer=await firefox.launch({headless:true,executablePath:exe});
 const vc=await viewer.newContext({viewport:null});
 const vp=await vc.newPage();
 await vp.goto('http://127.0.0.1:6080/vnc.html?autoconnect=true&resize=off&view_only=true&path=websockify');
 async function pixels(rgb){return vp.evaluate(([r,g,b])=>{for(const c of document.querySelectorAll('canvas')){if(c.width<100||c.height<100)continue;const ctx=c.getContext('2d');if(!ctx)continue;let count=0;for(let y=60;y<c.height-30;y+=35)for(let x=30;x<c.width-30;x+=35){const a=ctx.getImageData(x,y,1,1).data;if(Math.abs(a[0]-r)<12&&Math.abs(a[1]-g)<12&&Math.abs(a[2]-b)<12)count++;}if(count>40)return count;}return 0;},rgb);}
 await until(async()=>await pixels([25,150,80]),'first streamed color');
 console.log('First noVNC streamed frame verified');
 await page.evaluate(()=>{document.body.style.background='rgb(235,90,30)';document.querySelector('h1').textContent='STREAM QA SECOND';});
 await until(async()=>await pixels([235,90,30]),'updated streamed color');
 console.log('Live changed noVNC frame verified');
 const png=await vp.screenshot();assert.ok(png.length>5000);console.log('Viewer PNG captured, bytes='+png.length);
}finally{await viewer?.close().catch(()=>{});await source?.close().catch(()=>{});watch?.kill();x?.kill();}
