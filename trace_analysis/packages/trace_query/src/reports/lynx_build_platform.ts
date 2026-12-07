// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import {
  classifyTracePlatform,
  conflictsWithKernel,
  queryTracePlatform,
  type TracePlatform,
} from '../queries/query_trace_platform';
import type { TraceQuery } from '../utils/trace_query';

export interface CapturePlatform extends TracePlatform {
  traceSha256: string;
}

export async function readCapturePlatform(tq: TraceQuery): Promise<CapturePlatform> {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(tq.sourceTracePath!)) hash.update(bytes);
  return { traceSha256: hash.digest('hex'), ...(await queryTracePlatform(tq)) };
}

export interface LynxBuildPlatform {
  capture: CapturePlatform;
  target: string;
  commit: string;
  /** A committed SDK consumer line is required when it invokes a differently named JS target. */
  sdkRule?: string;
  /** Only used to resolve absent evidence, never to override contradictory Trace evidence. */
  userCapture?: { platform: string; statement: string };
}

const token = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]*$/.test(value);
const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();

/** Shared by the pre-build gate and manifest (re)validation. Never use the host, URL or filename. */
export function checkBuildPlatform(proof: LynxBuildPlatform | undefined, target: string, root: string, head: string) {
  const fail = (reason: string): never => {
    throw new Error(`Lynx build platform blocked: ${reason}`);
  };
  if (
    !proof ||
    !proof.capture ||
    !Array.isArray(proof.capture.evidence) ||
    proof.capture.evidence.some((fact) => !fact || typeof fact.key !== 'string' || typeof fact.value !== 'string') ||
    !/^[a-f0-9]{64}$/.test(proof.capture.traceSha256)
  )
    return fail('missing Trace evidence; run lynx-source-version --path and lynx-build-check before building.');
  const { capture, userCapture, sdkRule } = proof;
  if (proof.commit !== head) return fail('SDK checkout changed since lynx-build-check.');
  if (!token(target) || target !== proof.target)
    return fail(`planned target ${proof.target} differs from manifest target ${target}.`);
  const { platform, status } = classifyTracePlatform(capture.evidence);
  if (status !== capture.status || platform !== capture.platform || status === 'conflict')
    return fail('conflicting capture evidence; resolve the Trace/device scope before building.');
  if (userCapture && (status !== 'unknown' || !token(userCapture.platform) || !userCapture.statement?.trim()))
    return fail('a user capture statement can only resolve unknown Trace evidence.');
  const captured = platform ?? userCapture?.platform;
  if (!captured) return fail('unknown capture platform; obtain the recording device/platform before building.');
  if (userCapture && conflictsWithKernel(capture.evidence, captured))
    return fail('the stated recording device conflicts with the recorded kernel.');
  if (!sdkRule && captured === target) return;
  const match = /^([\w./-]+):([1-9]\d*)$/.exec(sdkRule ?? '');
  if (!match || match[1]!.split('/').some((p) => !p || p === '..' || p === '.'))
    return fail(
      `capture=${captured}, target=${target}; a committed capture-platform SDK rule (path:line) is required.`,
    );
  // A line in an unrelated platform's packager cannot justify the mismatch. Read the selected commit, not local edits.
  const segments = match[1]!.toLowerCase().split('/');
  const scopes =
    captured === 'harmony'
      ? ['harmony', 'harmonyos', 'ohos']
      : captured === 'macos'
        ? ['mac', 'macos', 'osx']
        : [captured];
  if (!scopes.some((name) => segments.includes(name))) return fail(`${sdkRule} is not scoped to the ${captured} SDK.`);
  const line = git(root, 'show', `${head}:${match[1]}`).split('\n')[Number(match[2]) - 1] ?? '';
  if (
    /^\s*(?:#|\/\/|\/\*|\*)/.test(line) ||
    !new RegExp(`(?:--platform(?:=|\\s+|["']\\s*,\\s*)["']?|\\bbuild:)${target}(?=[\\s"'\\x60,;)]|$)`).test(line)
  )
    return fail(`${sdkRule} at ${head} does not invoke target ${target}.`);
}

export function prepareBuildPlatform(
  capture: CapturePlatform,
  target: string,
  root: string,
  sdkRule?: string,
  userCapture?: LynxBuildPlatform['userCapture'],
): LynxBuildPlatform {
  if (realpathSync(root) !== realpathSync(git(root, 'rev-parse', '--show-toplevel')))
    throw new Error('lynx-build-check --checkout must be the selected SDK repository root.');
  const commit = git(root, 'rev-parse', 'HEAD');
  const proof = { capture, target, commit, ...(sdkRule && { sdkRule }), ...(userCapture && { userCapture }) };
  checkBuildPlatform(proof, target, root, commit);
  return proof;
}

export function checkBuildTrace(
  projects: { lynx?: { buildPlatform?: LynxBuildPlatform } }[],
  trace: string | CapturePlatform,
) {
  for (const project of projects) {
    const capture = project.lynx?.buildPlatform?.capture;
    if (!capture || capture.traceSha256 !== (typeof trace === 'string' ? trace : trace.traceSha256))
      throw new Error(
        'Lynx build platform evidence belongs to a different Trace; repeat source preflight for this Trace.',
      );
    if (typeof trace !== 'string' && !isDeepStrictEqual(capture, trace))
      throw new Error('Lynx capture platform does not match the live Trace metadata; repeat source preflight.');
  }
}
