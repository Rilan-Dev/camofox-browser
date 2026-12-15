import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';

const dockerfile=readFileSync(new URL('../Dockerfile',import.meta.url),'utf8');
test('both upstream browser release architectures require a digest before extraction',()=>{
 for(const arch of ['AMD64','ARM64'])assert.match(dockerfile,new RegExp('ARG CAMOUFOX_SHA256_'+arch+'=[a-f0-9]{64}'));
 assert.match(dockerfile,/CAMOUFOX_ARCH="x86_64"; CAMOUFOX_SHA256="\$CAMOUFOX_SHA256_AMD64"/);
 assert.match(dockerfile,/CAMOUFOX_ARCH="arm64"; CAMOUFOX_SHA256="\$CAMOUFOX_SHA256_ARM64"/);
 const verify=dockerfile.indexOf('sha256sum -c -');
 assert.ok(verify>dockerfile.indexOf('curl -fL -o /tmp/camoufox.zip'));
 assert.ok(verify<dockerfile.indexOf('&& (unzip -q /tmp/camoufox.zip'));
});
test('exact checksum pipeline rejects tampered bytes before the next command',t=>{
 const dir=mkdtempSync(join(tmpdir(),'browser-archive-qa-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const archive=join(dir,'camoufox.zip'),bytes='synthetic archive';
 const expected=createHash('sha256').update(bytes).digest('hex');
 const line=dockerfile.split('\n').find(l=>l.includes('&& printf')&&l.includes('sha256sum -c -'));
 assert.ok(line);
 const command=line.trim().replace(/^&& /,'').replace(/\\$/,'').replace('/tmp/camoufox.zip','"$QA_ARCHIVE"');
 const run=value=>{writeFileSync(archive,value);return spawnSync('sh',['-c',command+' && printf accepted'],{env:{...process.env,CAMOUFOX_SHA256:expected,QA_ARCHIVE:archive},encoding:'utf8'});};
 const good=run(bytes);assert.equal(good.status,0);assert.match(good.stdout,/accepted/);
 const bad=run(bytes+' changed');assert.notEqual(bad.status,0);assert.doesNotMatch(bad.stdout,/accepted/);
});
test('unzip allows warnings but not fatal errors',()=>{
 const line=dockerfile.split('\n').find(l=>l.includes('&& (unzip -q /tmp/camoufox.zip'));
 assert.ok(line);
 const cmd=line.trim().replace(/^&& /,'').replace(/\\$/,'');
 for(const [code,expected] of [[0,0],[1,0],[2,1],[9,1]])assert.equal(spawnSync('sh',['-c','unzip(){ return '+code+'; }; '+cmd]).status,expected);
});
