'use strict';
let pending = null;
function modulePromise() {
  if (!pending) {
    pending = import('music-metadata').then(m => {
      if (!m || typeof m.parseFile !== 'function') throw new Error('music-metadata does not expose parseFile');
      return m;
    }).catch(e => {
      pending = null;
      throw e;
    });
  }
  return pending;
}
async function parseFile(filePath, options) {
  const m = await modulePromise();
  return m.parseFile(filePath, options);
}
module.exports = { parseFile };
