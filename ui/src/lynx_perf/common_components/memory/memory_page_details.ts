// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0 that can be found in the
// LICENSE file in the root directory of this source tree.

import {Engine} from '../../../trace_processor/engine';
import {
  LONG,
  NUM,
  NUM_NULL,
  STR,
  STR_NULL,
} from '../../../trace_processor/query_result';
import {BtsVmInstance, loadBtsVmInstances} from './bts_vm_generations';
import {
  assignBtsVmMemoryTracks,
  loadBtsVmMemoryTracks,
} from './bts_vm_memory_tracks';
import {isBtsVmPageSlot} from './bts_vm_slot_memory';
import {
  MemorySnapshot,
  isVmMemorySnapshot,
  loadMemorySnapshots,
} from './memory_snapshots';

export interface MemoryPageInfo {
  instanceId: number;
  url?: string;
  // null means that distinct nonempty metadata values were observed.
  pageId?: string | null;
  createTs?: bigint;
  destroyTs?: bigint;
  mtsVmType?: string;
  btsUseTs?: bigint;
  btsVm?: BtsVmInstance;
}

export interface MemoryPageDetails {
  page: MemoryPageInfo;
  totalPeakBytes?: number;
  mtsPeakBytes?: number;
  btsPeakBytes?: number;
  btsPageSlotPeakBytes?: number;
  tasmElementPeakCount?: number;
  snapshots: ReadonlyArray<MemorySnapshot>;
}

const pagesByEngine = new WeakMap<
  Engine,
  Promise<ReadonlyMap<number, MemoryPageInfo>>
>();

// Key by counter track, since instance IDs can repeat across processes.
export function loadMemoryPagesByTrack(
  engine: Engine,
): Promise<ReadonlyMap<number, MemoryPageInfo>> {
  let pages = pagesByEngine.get(engine);
  if (pages === undefined) {
    pages = queryMemoryPageInfos(engine);
    pagesByEngine.set(engine, pages);
  }
  return pages;
}

export async function loadMemoryPageUrl(
  engine: Engine,
  trackId: number,
): Promise<string | undefined> {
  const page = (await loadMemoryPagesByTrack(engine)).get(trackId);
  if (page?.url !== undefined) {
    return page.url;
  }
  const result = await engine.query(`
    SELECT a.display_value AS url
    FROM counter c
    JOIN args a ON a.arg_set_id = c.arg_set_id
      AND a.flat_key IN ('url', 'debug.url', 'args.url')
    WHERE c.track_id = ${trackId} AND trim(a.display_value) != ''
    ORDER BY c.ts, c.id LIMIT 1
  `);
  const row = result.iter({url: STR});
  return row.valid() ? row.url : undefined;
}

function parseRecord(
  value: string | null,
): Record<string, unknown> | undefined {
  if (value === null) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function vmType(desc: string | null): string | undefined {
  if (desc === null || desc.trim() === '') {
    return undefined;
  }
  const record = parseRecord(desc);
  return record === undefined
    ? desc
    : typeof record.vm_type === 'string'
      ? record.vm_type
      : undefined;
}

export function memoryPageBtsVmType(page: MemoryPageInfo): string | undefined {
  return page.btsVm === undefined ? undefined : vmType(page.btsVm.desc);
}

export function formatBtsVmTrackHeader(vm: BtsVmInstance): {
  title: string;
  subtitle: string;
} {
  const type = vmType(vm.desc)?.trim() || 'unknown';
  const label = vm.monitoringGroupLabel?.trim();
  return {
    title: `bts_vm: ${vm.name}(generation ${vm.generation})`,
    subtitle: label ? `type: ${type}, label: ${label}` : `type: ${type}`,
  };
}

async function queryMemoryPageInfos(
  engine: Engine,
): Promise<ReadonlyMap<number, MemoryPageInfo>> {
  const result = await engine.query(`
    WITH memory_tracks AS (
      SELECT ct.id, substr(ct.name, 8) AS instanceId,
        coalesce(pct.upid, t.upid) AS upid
      FROM counter_track ct
      LEFT JOIN process_counter_track pct USING (id)
      LEFT JOIN thread_counter_track tct USING (id)
      LEFT JOIN thread t ON t.utid = tct.utid
      WHERE ct.name GLOB 'memory_[0-9]*'
        AND substr(ct.name, 8) NOT GLOB '*[^0-9]*'
    ), events AS MATERIALIZED (
      SELECT
        s.id,
        s.name,
        s.ts,
        s.dur,
        coalesce(pt.upid, t.upid) AS upid,
        (
          SELECT display_value FROM args
          WHERE arg_set_id = s.arg_set_id
            AND flat_key IN ('instance_id', 'debug.instance_id', 'args.instance_id')
          LIMIT 1
        ) AS instanceId,
        (
          SELECT display_value FROM args
          WHERE arg_set_id = s.arg_set_id
            AND flat_key IN ('url', 'debug.url', 'args.url')
          LIMIT 1
        ) AS url,
        CASE WHEN s.name = 'LynxPageMetadata' THEN (
          SELECT display_value FROM args WHERE arg_set_id = s.arg_set_id
            AND flat_key IN ('page_id', 'debug.page_id', 'args.page_id')
          LIMIT 1
        ) END AS pageId,
        (
          SELECT display_value FROM args
          WHERE arg_set_id = s.arg_set_id
            AND flat_key IN ('desc', 'debug.desc', 'args.desc')
          LIMIT 1
        ) AS desc
      FROM slice s
      LEFT JOIN process_track pt ON pt.id = s.track_id
      LEFT JOIN thread_track tt ON tt.id = s.track_id
      LEFT JOIN thread t ON t.utid = tt.utid
      WHERE s.name IN (
        'LynxPageMetadata', 'LynxShell::Create', 'LynxShell::~LynxShell',
        'page_uses_mts_vm', 'page_uses_bts_vm',
        'LynxView::loadTemplateBundle', 'LynxTemplateRender::loadTemplateBundle',
        'LynxDevtool::onLoadFromBundle', 'LynxEngine::LoadTemplateBundle',
        'LynxEngine::LoadTemplate', 'LynxLoadTemplate',
        'TemplateAssembler::OnJSPrepared', 'NativeFacadeDarwin::OnTemplateLoaded',
        'LynxViewLifecycle::didLoadFinishedWithUrl'
      )
    ), owners AS (
      SELECT instanceId, count(DISTINCT upid) AS knownOwners FROM (
        SELECT instanceId, upid FROM memory_tracks UNION ALL
        SELECT instanceId, upid FROM events
      ) GROUP BY instanceId
    )
    SELECT m.id AS trackId, CAST(m.instanceId AS INT) AS instanceId,
      e.name, e.ts, e.dur, e.url, e.pageId, e.desc
    FROM memory_tracks m JOIN events e USING (instanceId)
    JOIN owners USING (instanceId)
    WHERE m.upid = e.upid
      OR ((m.upid IS NULL OR e.upid IS NULL) AND knownOwners <= 1)
    -- Preserve the existing preference for template/lifecycle URLs, then VM
    -- URLs. Metadata fills gaps in either recording format.
    ORDER BY CASE e.name WHEN 'LynxPageMetadata' THEN 2
      WHEN 'page_uses_mts_vm' THEN 1 WHEN 'page_uses_bts_vm' THEN 1 ELSE 0 END,
      e.ts, e.id
  `);
  const pages = new Map<number, MemoryPageInfo>();
  for (
    const row = result.iter({
      trackId: NUM,
      name: STR,
      ts: LONG,
      dur: LONG,
      instanceId: NUM,
      url: STR_NULL,
      pageId: STR_NULL,
      desc: STR_NULL,
    });
    row.valid();
    row.next()
  ) {
    let page = pages.get(row.trackId);
    if (page === undefined) {
      page = {instanceId: row.instanceId};
      pages.set(row.trackId, page);
    }
    if (row.name === 'LynxShell::Create') {
      page.createTs ??= row.ts;
    } else if (row.name === 'LynxShell::~LynxShell' && row.dur >= 0n) {
      page.destroyTs ??= row.ts + row.dur;
    } else if (row.name === 'page_uses_mts_vm') {
      page.mtsVmType ??= vmType(row.desc);
    } else if (row.name === 'page_uses_bts_vm') {
      page.btsUseTs ??= row.ts;
    }
    page.url ??= row.url?.trim() || undefined;
    const pageId = row.pageId?.trim();
    if (pageId) {
      page.pageId =
        page.pageId === undefined || page.pageId === pageId ? pageId : null;
    }
  }
  return pages;
}

function numberValue(value: unknown): number | undefined {
  if (
    typeof value !== 'number' &&
    (typeof value !== 'string' || value.trim() === '')
  ) {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function maxValue(
  previous: number | undefined,
  value: number | undefined,
): number | undefined {
  return value === undefined
    ? previous
    : previous === undefined
      ? value
      : Math.max(previous, value);
}

export async function loadMemoryPageDetails(
  engine: Engine,
  trackId: number,
  instanceId: number,
  traceStart: bigint,
  traceEnd: bigint,
): Promise<MemoryPageDetails> {
  const [pages, snapshots, result] = await Promise.all([
    loadMemoryPagesByTrack(engine),
    loadMemorySnapshots(engine),
    engine.query(`
      SELECT
        c.id,
        c.value,
        MAX(CASE WHEN a.flat_key IN (
          'mainThreadScriptingEngine', 'debug.mainThreadScriptingEngine',
          'args.mainThreadScriptingEngine'
        ) THEN a.display_value END) AS mts,
        MAX(CASE WHEN a.flat_key IN (
          'backgroundThreadScriptingEngine', 'debug.backgroundThreadScriptingEngine',
          'args.backgroundThreadScriptingEngine'
        ) THEN a.display_value END) AS bts,
        MAX(CASE WHEN a.flat_key IN (
          'lynxTasmElement', 'debug.lynxTasmElement', 'args.lynxTasmElement'
        ) THEN a.display_value END) AS elements,
        MAX(CASE WHEN a.flat_key IN ('url', 'debug.url', 'args.url')
          THEN a.display_value END) AS url
      FROM counter c
      LEFT JOIN args a ON a.arg_set_id = c.arg_set_id
      WHERE c.track_id = ${trackId}
      GROUP BY c.id
      ORDER BY c.ts, c.id
    `),
  ]);
  // Keep counter-only fallback information local to this panel.
  const page: MemoryPageInfo = {...(pages.get(trackId) ?? {instanceId})};
  const details: MemoryPageDetails = {
    page,
    snapshots: snapshots.filter(
      (snapshot) =>
        !isVmMemorySnapshot(snapshot) && snapshot.instanceId === instanceId,
    ),
  };
  for (
    const row = result.iter({
      id: NUM,
      value: NUM,
      mts: STR_NULL,
      bts: STR_NULL,
      elements: STR_NULL,
      url: STR_NULL,
    });
    row.valid();
    row.next()
  ) {
    details.totalPeakBytes = maxValue(
      details.totalPeakBytes,
      numberValue(row.value),
    );
    const mts = parseRecord(row.mts);
    details.mtsPeakBytes = maxValue(
      details.mtsPeakBytes,
      numberValue(mts?.sizeBytes),
    );
    const bts = parseRecord(row.bts);
    details.btsPeakBytes = maxValue(
      details.btsPeakBytes,
      numberValue(bts?.sizeBytes),
    );
    details.tasmElementPeakCount = maxValue(
      details.tasmElementPeakCount,
      numberValue(parseRecord(row.elements)?.instanceCount),
    );
    if (row.url?.trim()) {
      page.url ??= row.url;
    }
  }
  if (page.btsUseTs !== undefined) {
    const [vms, tracks] = await Promise.all([
      loadBtsVmInstances(engine),
      loadBtsVmMemoryTracks(engine),
    ]);
    page.btsVm = vms.find((vm) =>
      vm.uses.some(
        (use) => use.instanceId === instanceId && use.ts === page.btsUseTs,
      ),
    );
    const assignment =
      page.btsVm && assignBtsVmMemoryTracks([page.btsVm], tracks)[0];
    if (assignment !== undefined) {
      const start = page.createTs ?? traceStart;
      const end = page.destroyTs ?? traceEnd;
      const use = assignment.vm.uses.find(
        (item) => item.instanceId === instanceId && item.ts === page.btsUseTs,
      );
      const slotKey = isBtsVmPageSlot(use?.slot)
        ? `slot_${use.slot}`
        : undefined;
      const peaks = await engine.query(`
        WITH samples AS (
          SELECT id, ts, value, arg_set_id FROM counter
          WHERE track_id = ${assignment.track.id}
            AND ts >= ${start} AND ts <= ${end}
          UNION ALL
          SELECT id, ts, value, arg_set_id FROM counter
          WHERE id = (
            SELECT id FROM counter
            WHERE track_id = ${assignment.track.id} AND ts < ${start}
              AND ts >= ${assignment.vm.createTs}
            ORDER BY ts DESC, id DESC LIMIT 1
          )
        )
        SELECT
          MAX(value) AS vmPeak,
          ${
            slotKey === undefined
              ? 'NULL'
              : `MAX((
                  SELECT CAST(display_value AS REAL) FROM args
                  WHERE arg_set_id = samples.arg_set_id
                    AND flat_key IN ('${slotKey}', 'debug.${slotKey}', 'args.${slotKey}')
                  LIMIT 1
                ))`
          } AS slotPeak
        FROM samples
      `);
      const peak = peaks.firstRow({vmPeak: NUM_NULL, slotPeak: NUM_NULL});
      details.btsPeakBytes = peak.vmPeak ?? undefined;
      details.btsPageSlotPeakBytes = peak.slotPeak ?? undefined;
    } else if (page.btsVm?.shared) {
      // A page-level statistic is not a substitute for a shared VM heap.
      details.btsPeakBytes = undefined;
    }
  }
  return details;
}
