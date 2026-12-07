// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License, Version 2.0.
import { MappingItem, Position, SourceMapConsumer } from 'source-map-js';

interface DuplicateRange {
  start: number;
  end: number;
  source: string | null;
  line: number | null;
  column: number | null;
}

/** A GLB lookup picks one of tied segments. Keep only what all of them agree on. */
export class OriginalPositions {
  private readonly ranges = new Map<number, DuplicateRange[]>();
  private readonly columns = new Map<number, number[]>();
  constructor(readonly consumer: SourceMapConsumer) {
    let previous: MappingItem | undefined;
    let range: DuplicateRange | undefined;
    consumer.eachMapping((item) => {
      let columns = this.columns.get(item.generatedLine);
      if (!columns) this.columns.set(item.generatedLine, (columns = []));
      if (columns[columns.length - 1] !== item.generatedColumn) columns.push(item.generatedColumn);
      if (
        previous &&
        item.generatedLine === previous.generatedLine &&
        item.generatedColumn === previous.generatedColumn
      ) {
        if (!range) {
          range = {
            start: item.generatedColumn,
            end: Infinity,
            source: previous.source,
            line: previous.originalLine,
            column: previous.originalColumn,
          };
          const ranges = this.ranges.get(item.generatedLine) ?? [];
          ranges.push(range);
          this.ranges.set(item.generatedLine, ranges);
        }
        if (range.source !== item.source || range.line !== item.originalLine) range.source = null;
        if (range.column !== item.originalColumn) range.column = null;
      } else {
        if (range && item.generatedLine === previous!.generatedLine) range.end = item.generatedColumn;
        range = undefined;
      }
      previous = item;
    });
  }

  lookup(position: Position): { source: string; line: number; column: number | null; segment: number } {
    const ranges = this.ranges.get(position.line);
    if (ranges) {
      let low = 0,
        high = ranges.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (ranges[mid]!.start <= position.column) low = mid + 1;
        else high = mid;
      }
      const range = ranges[low - 1];
      if (range && position.column < range.end) {
        if (!range.source || !range.line)
          throw new Error('Overlapping map segments do not identify one original file and line.');
        return { source: range.source, line: range.line, column: range.column, segment: range.start };
      }
    }
    const original = this.consumer.originalPositionFor(position);
    if (!original.source || original.line == null || original.column == null)
      throw new Error('No source mapping for this position.');
    const columns = this.columns.get(position.line)!;
    let low = 0,
      high = columns.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (columns[mid]! <= position.column) low = mid + 1;
      else high = mid;
    }
    return { ...original, segment: columns[low - 1]! };
  }
}
