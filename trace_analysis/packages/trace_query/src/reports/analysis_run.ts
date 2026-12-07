// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AnalysisStep, MemoryAnalysisResult } from '../types/memory_analysis';

type Run = NonNullable<MemoryAnalysisResult['analysisRun']>;
export function wallTime(date = new Date()): string {
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + offset * 60000).toISOString().slice(0, -1);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${local}${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}
export function startAnalysis(startedAt: string): Run {
  if (
    typeof startedAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(startedAt) ||
    !Number.isFinite(Date.parse(startedAt))
  )
    throw new Error('Analysis start must be a wall-clock timestamp with timezone from memory-paths');
  return { startedAt };
}
export function finishAnalysis(result: MemoryAnalysisResult, model?: string, completedAt = wallTime()) {
  const run = result.analysisRun;
  if (!run || run.completedAt) return; // Offline rendering never restarts the clock or changes authorship.
  if (
    !Number.isFinite(Date.parse(completedAt)) ||
    Date.parse(completedAt) < Date.parse(startAnalysis(run.startedAt).startedAt)
  )
    throw new Error('Analysis completion precedes the recorded start');
  if (model !== undefined && (!model.trim() || model.length > 200 || /[\r\n]/.test(model)))
    throw new Error('Invalid analysis model name');
  run.completedAt = completedAt;
  if (model) run.model = model.trim();
}

/** One atomic record per interval: concurrent delegates never rewrite each other's data. */
export class AnalysisTiming {
  readonly run: Run;
  private readonly directory: string;

  constructor(file: string, expected?: Run) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    this.run = { ...startAnalysis(saved.startedAt), runId: saved.runId };
    if (expected && (expected.startedAt !== saved.startedAt || expected.runId !== saved.runId))
      throw new Error('The timing record belongs to a different analysis run');
    this.directory = `${file}.steps`;
    fs.mkdirSync(this.directory, { recursive: true });
  }

  private save(step: AnalysisStep) {
    const temp = path.join(this.directory, `${randomUUID()}.tmp`);
    fs.writeFileSync(temp, JSON.stringify(step), { flag: 'wx' });
    fs.renameSync(temp, path.join(this.directory, `${step.id}.json`));
  }

  start(label: string, startedAt = wallTime(), skipped = false): string {
    if (!label.trim() || label.length > 200 || /[\x00-\x1f\x7f]/.test(label))
      throw new Error('Expected a short, single-line step label');
    const id = randomUUID();
    this.save({ id, label: label.trim(), startedAt, status: skipped ? 'skipped' : 'unfinished' });
    return id;
  }

  end(id: string, status: 'ok' | 'failed', endedAt = wallTime()) {
    if (!/^[\da-f-]{36}$/.test(id) || !['ok', 'failed'].includes(status)) throw new Error('Invalid step ID or status');
    const step: AnalysisStep = JSON.parse(fs.readFileSync(path.join(this.directory, `${id}.json`), 'utf8'));
    if (step.status !== 'unfinished') throw new Error('Analysis step already ended');
    this.save({ ...step, status, endedAt });
  }

  measure<T>(label: string, action: () => T): T {
    const id = this.start(label);
    try {
      const value = action();
      this.end(id, 'ok');
      return value;
    } catch (error) {
      this.end(id, 'failed');
      throw error;
    }
  }

  snapshot(): AnalysisStep[] {
    return fs
      .readdirSync(this.directory)
      .filter((f) => f.endsWith('.json'))
      .map((f): AnalysisStep => JSON.parse(fs.readFileSync(path.join(this.directory, f), 'utf8')))
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.id.localeCompare(b.id));
  }
}
