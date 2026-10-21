'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

test('legacy shim probes write only into disposable copies and leave installed peers absent', () => {
  for (const peer of ['dsh-compaction', 'dsh-compaction-basic']) {
    assert(!fs.existsSync(path.join(root, 'node_modules/@deepseek-ai', peer)), 'installed kernel peer must come from host');
  }
  const helper = path.join(root, 'scripts/lib/probe-copy.cjs');
  const before = fs.readFileSync(path.join(root, 'dist/index.js'));
  const result = spawnSync(process.execPath, ['-e', `
    const fs=require('node:fs'),path=require('node:path');
    const dir=require(${JSON.stringify(helper)}).createProbeCopy(${JSON.stringify(root)});
    const peer=path.join(dir,'node_modules/@deepseek-ai/dsh-compaction-basic');
    fs.mkdirSync(peer,{recursive:true});fs.writeFileSync(path.join(peer,'index.js'),'synthetic shim');
    fs.writeFileSync(path.join(dir,'dist/index.js'),'changed copy');
    console.log(dir);
  `], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert(!fs.existsSync(result.stdout.trim()), 'copy is cleaned after process exit');
  assert.deepEqual(fs.readFileSync(path.join(root, 'dist/index.js')), before);
  assert(!fs.existsSync(path.join(root, 'node_modules/@deepseek-ai/dsh-compaction-basic')));
});
