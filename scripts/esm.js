// Writes the ESM entry: a thin wrapper over the CommonJS build, so both module systems
// share one copy of the library (no dual-package hazard: one telemetry, instanceof works).
const fs = require('fs');
const path = require('path');

const dist = path.join(__dirname, '..', 'dist');
const names = Object.keys(require(path.join(dist, 'index.js'))).filter(k => k !== 'default' && k !== '__esModule');

fs.writeFileSync(path.join(dist, 'index.mjs'),
  `import cjs from './index.js';\nexport const { ${names.join(', ')} } = cjs;\nexport default cjs.default;\n`);
fs.writeFileSync(path.join(dist, 'index.d.mts'),
  // From ESM, a CommonJS module's default is its whole exports object, so name exports.default explicitly
  `import cjs from './index.js';\nexport * from './index.js';\ndeclare const _default: typeof cjs.default;\nexport default _default;\n`);
console.log(`esm: ${names.length} exports`);
