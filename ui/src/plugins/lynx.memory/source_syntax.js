// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
'use strict';
const Prism = require('./vendor/prism-tokenizer');

const languages = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
};
const classes = {
  'comment': 'comment',
  'hashbang': 'comment',
  'string': 'string',
  'template-string': 'string',
  'regex': 'string',
  'attr-value': 'string',
  'keyword': 'keyword',
  'boolean': 'literal',
  'number': 'literal',
  'constant': 'literal',
  'builtin': 'type',
  'class-name': 'type',
  'function': 'function',
  'function-variable': 'function',
  'tag': 'type',
  'attr-name': 'property',
  'property': 'property',
  'literal-property': 'property',
  'operator': 'operator',
  'template-punctuation': 'string',
  'interpolation-punctuation': 'operator',
};
const escapeText = (text) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Some older citation labels already contain the verified line (and optionally a column).
// Format the coordinates from evidence exactly once; do not strip numbers from arbitrary names.
function sourceFileLabel(file, line) {
  const suffix = /:(\d+)(?::\d+)?$/.exec(file);
  return suffix && Number(suffix[1]) === line
    ? file.slice(0, suffix.index)
    : file;
}

// Tokenize one excerpt, then split token text (never HTML) at the original row/offset boundaries.
// Returned fragments contain escaped text and only spans with fixed, grammar-selected classes.
function highlightParts(file, parts, separator = '\n') {
  const ext = /\.([cm]?[jt]s|[jt]sx)(?::\d+(?::\d+)?)?$/i.exec(
    (file || '').split(/[?#]/, 1)[0],
  );
  if (
    !ext ||
    !parts.length ||
    parts.reduce((n, s) => n + s.length + separator.length, 0) > 16384
  )
    return parts.map(escapeText);
  const code = parts.join(separator);
  const language = languages[ext[1].toLowerCase()];
  const output = parts.map(() => '');
  let part = 0,
    start = 0,
    offset = 0;
  function visit(token, inherited) {
    if (Array.isArray(token)) {
      for (const child of token) visit(child, inherited);
    } else if (typeof token !== 'string') {
      const kind = Object.hasOwn(classes, token.type)
        ? classes[token.type]
        : inherited;
      visit(token.content, token.type === 'interpolation' ? undefined : kind);
    } else {
      const stop = offset + token.length;
      while (part < parts.length && start < stop) {
        const end = start + parts[part].length;
        const lo = Math.max(offset, start),
          hi = Math.min(stop, end);
        if (lo < hi) {
          const text = escapeText(token.slice(lo - offset, hi - offset));
          output[part] += inherited
            ? `<span class="syn-${inherited}">${text}</span>`
            : text;
        }
        if (end > stop) break;
        part++;
        start = end + separator.length;
      }
      offset = stop;
    }
  }
  try {
    const env = {code, language, grammar: Prism.languages[language]};
    env.tokens = Prism.tokenize(code, env.grammar);
    Prism.hooks.run('after-tokenize', env);
    visit(env.tokens, undefined);
    return output;
  } catch {
    // Incomplete or deeply nested input is still valid evidence.
    return parts.map(escapeText);
  }
}
module.exports = {highlightParts, escapeText, sourceFileLabel};
