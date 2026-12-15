import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const prefix="";
const root=["Dockerfile","Dockerfile.ci","package.json","package-lock.json","postinstall.js","server.js","camofox.config.json"];
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8').replace(/\r\n/g,'\n');
test('browser Docker context is a literal tracked-source allowlist',()=>{
 const lines=read(prefix+'.dockerignore').split('\n').filter(x=>x&&!x.startsWith('#'));
 assert.equal(lines.shift(),'**');
 assert.ok(lines.every(l=>/^![-\w./]+$/.test(l)));
 const actual=lines.map(l=>l.slice(1)).sort();
 assert.equal(new Set(actual).size,actual.length);
 const tracked=execFileSync('git',['ls-files','-z'],{cwd:new URL('../',import.meta.url),encoding:'utf8'}).split('\0').filter(p=>p.startsWith(prefix)).map(p=>p.slice(prefix.length));
 const expected=[...new Set([...root,...tracked.filter(p=>/^(lib|mcp|plugins|scripts)\//.test(p))])].sort();
 assert.deepEqual(actual,expected);
 assert.ok(actual.every(p=>tracked.includes(p)));
 assert.ok(!actual.includes('gmail-session.json'));
});
test('browser build COPY inputs are covered for both Dockerfiles',()=>{
 const allowed=new Set(read(prefix+'.dockerignore').split('\n').filter(l=>l.startsWith('!')).map(l=>l.slice(1)));
 for(const docker of ['Dockerfile','Dockerfile.ci']){
  for(const line of read(prefix+docker).split('\n').filter(l=>/^COPY\s/.test(l)&&!l.startsWith('COPY --from='))){
   const fields=line.trim().split(/\s+/).slice(1,-1);
   for(const field of fields){
    if(field.endsWith('/'))assert.ok([...allowed].some(p=>p.startsWith(field)),field);
    else assert.ok(allowed.has(field),field);
   }
  }
 }
});
