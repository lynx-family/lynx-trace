// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
/** Escaped HTML fragments; preserves each input string's text and UTF-16 boundaries. */
export function highlightParts(
  file: string | undefined,
  parts: string[],
  separator?: string,
): string[];
export function sourceFileLabel(file: string, line: number): string;
