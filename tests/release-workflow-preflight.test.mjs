import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8').replace(/\r\n/g,'\n');
const workflow=name=>read('.github/workflows/'+name);
const job=(s,id)=>{const jobs=s.split(/^jobs:\s*$/m)[1];assert.ok(jobs);const start=jobs.indexOf('  '+id+':\n');assert.ok(start>=0,id);return jobs.slice(start+id.length+4).split(/^  [\w-]+:\s*$/m)[0];};
test('reusable integrity gate checks exact source without retaining checkout credentials',()=>{
 const s=workflow('source-integrity.yml');
 assert.match(s,/workflow_call:/);
 assert.match(s,/permissions:\n  contents: read/);
 assert.ok(s.includes('ref: ${{ github.sha }}'));
 assert.match(s,/persist-credentials: false/);
 assert.match(s,/run: node scripts\/release-integrity-gate\.mjs/);
 assert.doesNotMatch(s,/npm ci|npm install|secrets:/);
});
for(const [name,ids] of Object.entries({"ci.yml":["unit","windows-process-cleanup","e2e","windows-e2e"],"publish.yml":["test"],"docker.yml":["docker"],"telemetry-deploy.yml":["deploy"],"clawhub-publish.yml":["dry-run","publish"]})){
 test(name+' gates execution and notifications',()=>{
  const s=workflow(name);
  assert.match(job(s,'source-integrity'),/uses: \.\/\.github\/workflows\/source-integrity\.yml/);
  for(const id of ids)assert.match(job(s,id),/^    needs: source-integrity$/m,id);
  assert.match(job(s,'notify-agenthook'),/needs: \[source-integrity,/);
  assert.match(job(s,'notify-agenthook'),/needs\.source-integrity\.result == 'success'/);
  if(name==='publish.yml')assert.match(job(s,'publish'),/needs: test/);
 });
}
test('CI Dockerfile uses the same pinned archive digests and verifies before extracting',()=>{
 const s=read('Dockerfile.ci'),local=read('Dockerfile');
 for(const arch of ['AMD64','ARM64']){
  const m=local.match(new RegExp('ARG CAMOUFOX_SHA256_'+arch+'=([a-f0-9]{64})'));assert.ok(m);assert.ok(s.includes(m[0]));
  assert.ok(s.includes('CAMOUFOX_SHA256="$CAMOUFOX_SHA256_'+arch+'"'));
 }
 const verify=s.indexOf('sha256sum -c -');assert.ok(verify>s.indexOf('curl -fSL'));assert.ok(verify<s.indexOf('(unzip -q'));
 assert.match(s,/test -x \/root\/\.cache\/camoufox\/camoufox-bin;/);
});
test('CI archive pipeline refuses changed bytes and fatal unzip errors',t=>{
 const s=read('Dockerfile.ci'),dir=mkdtempSync(join(tmpdir(),'ci-archive-qa-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const archive=join(dir,'archive.zip'),expected=createHash('sha256').update('synthetic').digest('hex');
 const line=s.split('\n').find(l=>l.includes('sha256sum -c -'));assert.ok(line);
 const cmd=line.trim().replace(/;\s*\\$/,'').replace('/tmp/camoufox.zip','"$QA_ARCHIVE"');
 for(const [bytes,ok] of [['synthetic',true],['changed',false]]){writeFileSync(archive,bytes);const result=spawnSync('sh',['-c','set -e; '+cmd+'; printf accepted'],{env:{...process.env,CAMOUFOX_SHA256:expected,QA_ARCHIVE:archive},encoding:'utf8'});assert.equal(result.status===0,ok);assert.equal(result.stdout.includes('accepted'),ok);}
 const unzip=s.split('\n').find(l=>l.includes('(unzip -q')).trim().replace(/;\s*\\$/,'');
 for(const [code,ok] of [[0,true],[1,true],[2,false],[9,false]]){assert.equal(spawnSync('sh',['-c','unzip(){ return '+code+'; }; set -e; '+unzip]).status===0,ok);}
});
