// Node 20+. Read only. Do not print matched values or untrusted paths in CI.
import { openSync, readSync, closeSync, lstatSync, readdirSync } from 'node:fs';
import { basename, join, resolve, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

function classify(name, data, asset) {
  if (/(^|\/)(\.git|\.env(?:\..*)?|\.npmrc|\.pypirc|id_rsa|id_ed25519|credentials\.json)(\/|$)|\.(p12|pfx|key|jks|sqlite3?|db|pem)$/i.test(name)
      && !/^\.env\.(example|sample|template)$/.test(basename(name))) return 'private-file';
  if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-proj-|AIza|xox[baprs]-|lin_api_)[\w-]{30,}|AKIA[A-Z0-9]{16}/.test(data)) return 'credential';
  if (!asset) return;
  if (/\.(map|pdb|dSYM|bak|orig|tsbuildinfo|pyc|log)(\.gz|\.br)?$/i.test(name)
      || /[#@]\s*sourceMappingURL\s*=/.test(data)) return 'debug-data';
  if (/\.(tsx?|jsx|go|rs|py|java|cpp|vue|svelte|astro|zip|tar|tgz|7z|rar|gz|br)$/i.test(name)) return 'source-or-archive';
}

if (process.argv[2] === '--test') {
  assert.equal(classify('a.js','//# sourceMapping'+'URL=data:',true),'debug-data');
  assert.equal(classify('a.map.gz','',true),'debug-data');
  assert.equal(classify('app.js','ghp_'+'x'.repeat(36),false),'credential');
  assert.equal(classify('a/.env.local','',true),'private-file');
  assert.equal(classify('a.ts','',true),'source-or-archive');
  assert.equal(classify('a.ts','',false),undefined);
  assert.equal(classify('bundle.js','hello',true),undefined);
  console.log('7 release policy cases passed');
  process.exit(0);
}
let count = 0;
const summary = createHash('sha256');
function inspect(name, asset) {
  const stat = lstatSync(name);
  if (stat.isSymbolicLink()) throw new Error('symlink');
  if (stat.isDirectory() && asset) {
    for (const file of readdirSync(name).sort()) inspect(join(name,file), true);
    return;
  }
  if (!stat.isFile()) throw new Error('not a regular file');
  const fd = openSync(name,'r');
  const chunk = Buffer.alloc(65536);
  const hash = createHash('sha256');
  let tail = '';
  try {
    let size;
    do {
      size = readSync(fd,chunk,0,chunk.length,null);
      const piece = chunk.subarray(0,size);
      hash.update(piece);
      const data = tail + piece.toString('latin1');
      const risk = classify(name,data,asset);
      if (risk) throw new Error(risk + " " + createHash("sha256").update(name).digest("hex").slice(0,12));
      tail = data.slice(-1024);
    } while (size);
  } finally { closeSync(fd); }
  summary.update(name).update('\0').update(hash.digest());
  count++;
}

let current = '';
try {
  if (process.argv[2] === '--tracked') {
    const names = execFileSync('git',['ls-files','-z'],{encoding:'utf8',maxBuffer:64*1024*1024});
    for (current of names.split('\0').filter(Boolean)) inspect(current,false);
  } else {
    for (current of process.argv.slice(2)) {
      const path = relative(process.cwd(),resolve(current));
      if (!path || path.startsWith('..')) throw new Error('invalid root');
      let parent = '.';
      for (const part of path.split('/')) {
        parent = join(parent,part);
        if (lstatSync(parent).isSymbolicLink()) throw new Error('symlink');
      }
      const before = count;
      inspect(path,true);
      if (count === before) throw new Error('empty target');
    }
  }
  if (!count) throw new Error('no files');
  console.log('checked',count,'files sha256',summary.digest('hex'));
} catch (error) {
  console.error('Release blocked:',error.code || error.message.split('\n')[0].slice(0,40),
    'target-id',createHash('sha256').update(current).digest('hex').slice(0,12));
  process.exitCode = 1;
}
