'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

module.exports = async function testReleaseFixes(t, {mod}) {
  await t.test('attachment stat-only read reports present; verified requires hashing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-context-attach-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    const bytes = Buffer.from('attachment bytes');
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const target = path.join(root, 'objects', digest.slice(0, 2), digest);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, bytes);
    const ref = {attachmentId: 'sha256:' + digest, mediaType: 'text/plain', name: null, bytes: bytes.length, width: null, height: null};
    assert.equal(mod.resolveAttachment(ref, {root}).state, 'present');
    const verified = mod.resolveAttachment(ref, {root, verify: true});
    assert.equal(verified.state, 'verified');
    assert.equal(verified.actualDigest, digest);
    fs.writeFileSync(target, Buffer.from('tampered'));
    assert.equal(mod.resolveAttachment(ref, {root, verify: true}).state, 'corrupt');
  });

  await t.test('BlueprintVault.commit refuses a changed document between plan and write', async () => {
    const vault = mod.createBlueprintVault();
    const current = [
      '# Plan',
      '',
      '| ID | 工作包 | 依赖 | 交付 |',
      '| --- | --- | --- | --- |',
      '| A1 | Keep this work | - | Acceptance text |',
      '',
    ].join('\n');
    const revised = current + '\nExtra prose that keeps the work item and deliverable intact.\n';
    const digest = mod.digestOf('doc-1', current);
    const plan = vault.plan('doc-1', current, digest.sourceHash, revised, 'tighten prose');
    let written = false;
    const changed = current + '\nExternal edit after plan.\n';
    await assert.rejects(
      vault.commit(plan, changed, {write: () => { written = true; }}),
      (error) => error.code === 'STALE_SNAPSHOT',
    );
    assert.equal(written, false, 'writer must not run when the optimistic lock is stale');
    assert.equal(vault.versions('doc-1').length, 0, 'a refused commit must not leave a version record');
  });
};
