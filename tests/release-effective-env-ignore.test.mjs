import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
const gate = new URL('../scripts/release-integrity-gate.mjs',import.meta.url);
function fixture(t){
 const d=mkdtempSync(join(tmpdir(),'env-policy-qa-'));t.after(()=>rmSync(d,{recursive:true,force:true}));
 const put=(p,s)=>writeFileSync(join(d,p),s);
 const git=(...args)=>execFileSync('git',args,{cwd:d});
 git('init','-q','--template=');
 mkdirSync(join(d,'tools/windows-utm'),{recursive:true});
 mkdirSync(join(d,'nested'));
 put('package.json','{}');put('postcss.config.mjs','const config = {\n  plugins: ["@tailwindcss/postcss"],\n};\n\nexport default config;\n');
 put('tools/windows-utm/build-fat-bootstrap.py','# harmless\n');
 put('nested/marker.txt','fixture');put('.gitignore','.env\n.env.*\n!.env.example\n');put('.env.example','SYNTHETIC=example\n');
 git('add','.');
 return {put,git,run:()=>spawnSync(process.execPath,[gate.pathname],{cwd:d,encoding:'utf8',timeout:10000})};
}
test('effective ignore policy permits committed example template',t=>assert.equal(fixture(t).run().status,0));
test('later root negation is rejected',t=>{const f=fixture(t);f.put('.gitignore','.env\n.env.*\n!.env\n');assert.notEqual(f.run().status,0);});
test('nested override is rejected',t=>{const f=fixture(t);f.put('nested/.gitignore','!.env.local\n');f.git('add','nested/.gitignore');assert.notEqual(f.run().status,0);});
test('force-added synthetic environment file is rejected without reading values',t=>{const f=fixture(t);f.put('nested/.env.production','SYNTHETIC=fixture\n');f.git('add','-f','nested/.env.production');assert.notEqual(f.run().status,0);});
