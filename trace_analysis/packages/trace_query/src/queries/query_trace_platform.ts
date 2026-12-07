// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.

import type { TraceQuery } from '../utils/trace_query';

export type PlatformFact = { key: string; value: string };
export type TracePlatform = ReturnType<typeof classifyTracePlatform>;

export function conflictsWithKernel(evidence: PlatformFact[], platform?: string) {
  const systems = evidence.filter((f) => f.key === 'system_name').map((f) => f.value.toLowerCase());
  return (
    (systems.includes('darwin') &&
      (systems.includes('linux') || (!!platform && !['ios', 'tvos', 'macos'].includes(platform)))) ||
    (systems.includes('linux') && !!platform && !['linux', 'android', 'harmony'].includes(platform))
  );
}

/** Only positive device/OS evidence selects a platform. A package name or CPU architecture is context. */
export function classifyTracePlatform(evidence: PlatformFact[]) {
  const candidates = new Set<string>();
  for (const { key, value } of evidence) {
    if (key === 'system_name') {
      if (/^(android|ios|windows|tvos)$/i.test(value)) candidates.add(value.toLowerCase());
      else if (/^(harmonyos|openharmony|ohos)$/i.test(value)) candidates.add('harmony');
      else if (/^(macos|mac os x)$/i.test(value)) candidates.add('macos');
      else if (/^windows[ _]nt$/i.test(value)) candidates.add('windows');
      else if (/^ipados$/i.test(value)) candidates.add('ios');
    } else if (
      (key === 'android_sdk_version' && /^[1-9]\d*$/.test(value)) ||
      (key === 'android_build_fingerprint' && /^[^/]+\/[^/]+\/[^:]+:[^/]+\//.test(value)) ||
      (key === 'system_release' && /(?:^|[-.])android\d+(?:[-.]|$)/i.test(value))
    ) {
      candidates.add('android');
    } else if (key === 'system_machine') {
      if (/^(iPhone|iPad|iPod)(?:\d+,\d+)?$/i.test(value)) candidates.add('ios');
      else if (/^AppleTV\d+,\d+$/i.test(value)) candidates.add('tvos');
      else if (/^i?Mac[A-Za-z]*\d+,\d+$/i.test(value)) candidates.add('macos');
    }
  }
  const [candidate] = candidates;
  const status =
    candidates.size > 1 || conflictsWithKernel(evidence, candidate) ? 'conflict' : candidate ? 'resolved' : 'unknown';
  return { status, platform: status === 'resolved' ? candidate! : null, evidence };
}

export async function queryTracePlatform(tq: TraceQuery): Promise<TracePlatform> {
  const rows = await tq.query(`
    SELECT name AS key, COALESCE(str_value, CAST(int_value AS TEXT)) AS value FROM metadata
    WHERE name IN ('system_name','system_machine','system_release','android_sdk_version',
                   'android_build_fingerprint','android_device_manufacturer')
    UNION
    SELECT 'lynx_process', p.name FROM slice s
    LEFT JOIN thread_track tt ON tt.id = s.track_id LEFT JOIN thread t ON t.utid = tt.utid
    LEFT JOIN process_track pt ON pt.id = s.track_id JOIN process p ON p.upid = COALESCE(t.upid, pt.upid)
    WHERE s.name = 'LynxEngineVersion' AND p.name IS NOT NULL
    ORDER BY key, value`);
  return classifyTracePlatform(
    rows.flatMap(({ key, value }) =>
      typeof key === 'string' && typeof value === 'string' && value.trim() ? [{ key, value: value.trim() }] : [],
    ),
  );
}
