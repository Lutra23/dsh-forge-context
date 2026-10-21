'use strict';
// Old probes need physical peer shims. Keep those shims in disposable copies:
// this source checkout is also the live desktop installation through a junction.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function createProbeCopy(source, entries = ['package.json', 'dist']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-probe-'));
  const realRoot = fs.realpathSync(root);
  const tempRoot = fs.realpathSync(os.tmpdir());
  function cleanup() {
    if (!fs.existsSync(root)) return;
    const relative = path.relative(tempRoot, fs.realpathSync(root));
    if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync(root) !== realRoot ||
        !relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Refusing cleanup outside the owned probe directory');
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
  process.once('exit', cleanup);
  for (const entry of entries) {
    if (path.isAbsolute(entry) || entry.split(/[\\/]/).includes('..')) throw new Error('Invalid probe entry');
    fs.cpSync(path.join(source, entry), path.join(root, entry), {
      recursive: true,
      filter(file) {
        if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Probe copies cannot follow installation links');
        return true;
      },
    });
  }
  return root;
}
module.exports = { createProbeCopy };
