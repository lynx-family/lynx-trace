// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0 that can be found in the
// LICENSE file in the root directory of this source tree.

import type {SnapshotSourceLocation} from './snapshot_graph';

const IDENTIFIER = String.raw`[#$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*`;
const MODIFIERS =
  /^\s*(?:(?:export|default|declare|abstract|public|private|protected|static|override|readonly|async|return)\s+)*/;
const NAMED_DECLARATION = new RegExp(
  String.raw`^(?:async\s+)?(?:function\s*\*?\s*|class\s+)(${IDENTIFIER})(?=\s|[({<]|$)`,
  'u',
);
const METHOD = new RegExp(
  String.raw`^(?:(?:get|set)\s+)?\*?\s*(${IDENTIFIER})\s*(?:<[^<>]*>)?\s*\(`,
  'u',
);
const ASSIGNMENT = new RegExp(
  String.raw`^\s*(?:(?:export|const|let|var|public|private|protected|static|readonly|override)\s+)*(${IDENTIFIER}(?:\s*\.\s*${IDENTIFIER}|\s*\[\s*['"]${IDENTIFIER}['"]\s*\])*)(?:\s*:\s*[^=]+)?\s*=\s*(?:async\s+)?$`,
  'u',
);
const PROPERTY = new RegExp(String.raw`^\s*(${IDENTIFIER})\s*:\s*$`, 'u');
const TYPED_VARIABLE = new RegExp(
  String.raw`(?:^|\n)[ \t]*(?:export\s+)?(?:const|let|var)\s+(${IDENTIFIER})\s*:\s*${IDENTIFIER}(?:\s*\.\s*${IDENTIFIER})*\s*$`,
  'u',
);
const MEMBER_NAME = new RegExp(
  String.raw`(${IDENTIFIER})(?:['"]\s*\])?\s*$`,
  'u',
);
const NON_METHODS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'with',
  'function',
  'import',
  'super',
]);

function nameAt(
  line: string,
  column: number,
  lines?: readonly string[],
  row = 0,
): string | undefined {
  if (!Number.isInteger(column) || column < 1 || column > line.length + 1) {
    return undefined;
  }
  const offset = column - 1;
  const prefix = MODIFIERS.exec(line)![0];
  const declaration = line.slice(prefix.length);
  const match = NAMED_DECLARATION.exec(declaration) ?? METHOD.exec(declaration);
  if (match && !NON_METHODS.has(match[1])) {
    const nameEnd =
      prefix.length + match[0].lastIndexOf(match[1]) + match[1].length;
    // A later column may point to an anonymous callback on the same line.
    if (offset <= nameEnd) return match[1];
  }

  const after = line.slice(offset).trimStart();
  const named = NAMED_DECLARATION.exec(after);
  if (named) return named[1];

  // Only infer anonymous functions from an immediately adjacent assignment.
  // In `const onTap = useCallback(() => ...)`, onTap names the call result.
  if (
    !/^(?:async\s+)?(?:function\b|[(<]|[$_\p{ID_Start}][$_\p{ID_Continue}]*\s*=>)/u.test(
      after,
    )
  ) {
    return undefined;
  }
  const before = line.slice(0, offset);
  const assigned = ASSIGNMENT.exec(before) ?? PROPERTY.exec(before);
  if (assigned) return MEMBER_NAME.exec(assigned[1])?.[1];
  if (!lines || row === 0) return undefined;

  // Follow a multiline type argument back from `> =` at this exact initializer.
  // Require the declaration in the saved snippet; never infer it from the filename.
  const end = />\s*=\s*(?:async\s*)?$/.exec(before);
  if (!end) return undefined;
  const prefixText =
    lines.slice(0, row).join('\n') + '\n' + before.slice(0, end.index);
  let depth = 1;
  for (let i = prefixText.length - 1; i >= 0; i--) {
    const ch = prefixText[i];
    // Do not interpret angle brackets in comments or string literal types.
    if (ch === '/' || ch === '"' || ch === "'" || ch === '`') return undefined;
    if (ch === '>' && prefixText[i - 1] !== '=') depth++;
    if (ch === '<' && --depth === 0) {
      return TYPED_VARIABLE.exec(prefixText.slice(0, i))?.[1];
    }
  }
  return undefined;
}

/** Best-effort name of the declaration at the exact mapped position. */
export function sourceFunctionName(
  source: SnapshotSourceLocation,
): string | undefined {
  if (source.snippet !== undefined) {
    if (
      source.line === undefined ||
      source.column === undefined ||
      source.snippetStartLine === undefined
    ) {
      return undefined;
    }
    const lines = source.snippet.split('\n');
    const row = source.line - source.snippetStartLine;
    const line = lines[row];
    return line === undefined
      ? undefined
      : nameAt(line, source.column, lines, row);
  }
  const generated = source.generatedSnippet;
  if (!generated) return undefined;
  const before = generated.before.slice(generated.before.lastIndexOf('\n') + 1);
  const after = generated.after.split('\n', 1)[0];
  return nameAt(before + after, before.length + 1);
}
