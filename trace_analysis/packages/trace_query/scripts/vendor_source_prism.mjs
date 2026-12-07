// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
// Usage: npm pack prismjs@1.30.0; extract it, then pass the extracted package directory.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root = process.argv[2];
const {name, version} = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (name !== 'prismjs' || version !== '1.30.0') throw new Error('Expected prismjs@1.30.0');
const components = ['core', 'markup', 'clike', 'javascript', 'jsx', 'typescript', 'tsx'];
const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8');
const dist = new URL('../../../../ui/src/plugins/lynx.memory/vendor/', import.meta.url);
fs.mkdirSync(dist, {recursive:true});
// Hide host globals: only the tokenizer is needed, never Prism's DOM scan or worker listener.
const code = components.map(id => fs.readFileSync(path.join(root, `components/prism-${id}.min.js`), 'utf8')).join('\n');
fs.writeFileSync(fileURLToPath(new URL('prism-tokenizer.js', dist)),
  `/*! PrismJS ${version} · ${components.join(', ')}\n${license}*/\n` +
  `module.exports = (function(window, document, WorkerGlobalScope, global, module) {\n${code}\nreturn Prism;\n})();\n`);
