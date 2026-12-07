// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.

import { geckoTupleKey, PAGE_METADATA_FIELDS, type GeckoTuple, type PageMetadata } from '../types/page_metadata';
import type { TraceQuery } from '../utils/trace_query';

export interface GeckoPageScope {
  instanceId: number;
  processUpid?: number;
}

const geckoKeys = ['gecko_channel', 'gecko_bundle', 'res_version'] as const;

/** Inventory and merge repeated observations within the same page instance and process. */
export async function queryPageMetadata(trace: TraceQuery, explicit?: GeckoTuple & { instance_id?: string }) {
  if (
    explicit &&
    ![explicit.gecko_channel, explicit.gecko_bundle, explicit.res_version].every(
      (v) => typeof v === 'string' && v.trim(),
    )
  ) {
    throw new Error('A Gecko tuple requires three nonempty strings.');
  }
  if (explicit?.instance_id !== undefined && !/^\d+$/.test(explicit.instance_id))
    throw new Error('Invalid explicit instance ID.');
  const keys = ['instance_id', 'url', ...PAGE_METADATA_FIELDS] as const;
  // Keep identifiers in SQLite TEXT; a Gecko version can exceed Number.MAX_SAFE_INTEGER.
  const fields = keys.map(
    (k) => `MAX(CASE WHEN a.key IN ('${k}', 'debug.${k}', 'args.${k}') THEN a.display_value END) AS ${k}`,
  );
  const rows = await trace.query(`
    SELECT s.id AS slice_id, s.track_id, CAST(s.ts AS TEXT) AS ts_ns, COALESCE(t.upid, pt.upid) AS upid, ${fields.join(', ')}
    FROM slice s LEFT JOIN args a ON a.arg_set_id = s.arg_set_id
    LEFT JOIN thread_track tt ON tt.id = s.track_id LEFT JOIN thread t ON t.utid = tt.utid
    LEFT JOIN process_track pt ON pt.id = s.track_id
    WHERE s.name = 'LynxPageMetadata' GROUP BY s.id ORDER BY s.ts, s.id`);

  const events = rows.map((row) => ({
    slice_id: Number(row['slice_id']),
    track_id: Number(row['track_id']),
    ts_ns: String(row['ts_ns']),
    upid: row['upid'] === null || row['upid'] === undefined ? null : Number(row['upid']),
    ...(Object.fromEntries(keys.map((k) => [k, row[k]?.toString().trim() ?? ''])) as Record<
      (typeof keys)[number],
      string
    >),
  }));
  type Event = (typeof events)[number];
  const pages = new Map<string, [Event, ...Event[]]>();
  type Resource = GeckoTuple & { slice_ids: number[]; explicit?: true; requested_instance_id?: string };
  const resources = new Map<string, Resource>();
  function resource(tuple: GeckoTuple) {
    const key = geckoTupleKey(tuple);
    const existing = resources.get(key);
    if (existing) return existing;
    const { gecko_channel, gecko_bundle, res_version } = tuple;
    const entry: Resource = { gecko_channel, gecko_bundle, res_version, slice_ids: [] };
    resources.set(key, entry);
    return entry;
  }
  function addCompleteEvent(event: Event) {
    if (geckoKeys.every((key) => event[key])) resource(event).slice_ids.push(event.slice_id);
  }
  for (const event of events) {
    if (!event.instance_id) {
      addCompleteEvent(event);
      continue;
    }
    const key = JSON.stringify([event.upid, event.upid === null ? event.track_id : null, event.instance_id]);
    const page = pages.get(key);
    if (page) page.push(event);
    else pages.set(key, [event]);
  }
  const instances = [...pages.values()].map((page) => {
    const metadata: PageMetadata = {};
    for (const event of page) {
      for (const key of PAGE_METADATA_FIELDS) {
        const value = event[key];
        if (!value) continue;
        const previous = metadata[key];
        metadata[key] = previous === undefined || previous === value ? value : null;
      }
    }
    const missing = geckoKeys.filter((key) => metadata[key] === undefined);
    const conflicts = geckoKeys.filter((key) => metadata[key] === null);
    const { gecko_channel, gecko_bundle, res_version } = metadata;
    if (gecko_channel && gecko_bundle && res_version) {
      const result = resource({ gecko_channel, gecko_bundle, res_version });
      for (const event of page) {
        if (geckoKeys.some((key) => event[key])) result.slice_ids.push(event.slice_id);
      }
    } else if (conflicts.length) {
      // Multiple releases may be present. Only a tuple observed together is unambiguous.
      page.forEach(addCompleteEvent);
    }
    const { upid, track_id, instance_id } = page[0];
    return {
      upid,
      ...(upid === null ? { track_id } : {}),
      instance_id,
      slice_ids: page.map((e) => e.slice_id),
      missing_fields: missing,
      conflicting_fields: conflicts,
      metadata,
    };
  });
  if (explicit) {
    const row = resource({
      gecko_channel: explicit.gecko_channel.trim(),
      gecko_bundle: explicit.gecko_bundle.trim(),
      res_version: explicit.res_version.trim(),
    });
    row.explicit = true;
    if (explicit.instance_id !== undefined) row.requested_instance_id = explicit.instance_id;
  }
  const eventsBySlice = new Map(events.map((event) => [event.slice_id, event]));
  return {
    events,
    instances,
    resources: [...resources.values()].map((entry) => {
      const scopes = new Map<string, GeckoPageScope>();
      for (const slice of entry.slice_ids) {
        const event = eventsBySlice.get(slice);
        if (!event || event.upid === null || !/^\d+$/.test(event.instance_id)) continue;
        const instanceId = Number(event.instance_id);
        if (!Number.isSafeInteger(instanceId)) continue;
        scopes.set(`${event.upid}:${instanceId}`, { instanceId, processUpid: event.upid });
      }
      return { ...entry, instances: [...scopes.values()] };
    }),
  };
}
