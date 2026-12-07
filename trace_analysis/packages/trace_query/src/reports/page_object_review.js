// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
'use strict';

// The capture may belong to a sibling instance. Its timing, process and VM
// generation decide whether it can witness the target slot while it was live.
function livePageCaptures(trace, ctx, hash) {
  const pages = trace.pages.filter((p) => p.instanceId === ctx.instanceId && p.btsVmId === ctx.vmId);
  const vms = trace.vms.filter((v) => v.id === ctx.vmId && v.kind === 'bts');
  if (pages.length !== 1 || vms.length !== 1) return [];
  const [page] = pages,
    [vm] = vms;
  const upid = (p) => p.processUpid ?? p.resourceProcessUpid;
  const sameVm = (p) =>
    p &&
    vm &&
    p.btsVmId === vm.id &&
    p.btsVmGeneration === vm.generation &&
    !!vm.ptr &&
    p.btsVmPtr === vm.ptr &&
    Number.isSafeInteger(upid(page)) &&
    upid(page) >= 0 &&
    upid(p) === upid(page);
  if (
    !sameVm(page) ||
    page.btsSlot !== ctx.slotId ||
    !Number.isFinite(page.btsCreateTsMs) ||
    !Number.isFinite(page.btsDestroyTsMs) ||
    page.btsDestroyTsMs <= page.btsCreateTsMs
  )
    return [];
  const post = ctx.snapshots.find((s) => s.sha256 === hash)?.captureTsMs;
  if (
    !Number.isFinite(post) ||
    post < page.btsDestroyTsMs ||
    trace.pages.some(
      (p) =>
        p !== page &&
        sameVm(p) &&
        p.btsSlot === ctx.slotId &&
        (!Number.isFinite(p.btsCreateTsMs) || p.btsCreateTsMs <= post) &&
        (!Number.isFinite(p.btsDestroyTsMs) || p.btsDestroyTsMs > page.btsCreateTsMs),
    )
  )
    return [];
  return trace.snapshots
    .filter((s) => {
      const t = s.captureTsMs,
        owners = trace.pages.filter((p) => p.instanceId === s.instanceId && sameVm(p));
      return (
        ['bts_instance', 'bts_residual'].includes(s.kind) &&
        s.integrity === 'complete' &&
        !s.identityError &&
        s.assignedVmId === vm.id &&
        owners.length === 1 &&
        owners[0].btsSlot === s.slotId &&
        t >= page.btsCreateTsMs &&
        t < page.btsDestroyTsMs &&
        t >= vm.createTsMs &&
        (vm.destroyTsMs == null ? !vm.destroyed : t < vm.destroyTsMs)
      );
    })
    .sort((a, b) => a.captureTsMs - b.captureTsMs || a.sliceId - b.sliceId);
}

// Only selections corroborated for this exact capture, not every supplied build.
function traceSourceBindings(trace, ctx, hash) {
  const sid = ctx?.snapshots?.find((s) => s.sha256 === hash)?.snapshotId,
    sources = trace?.frontendSources;
  const saved = sources?.snapshots?.[sid];
  if (!saved || saved.sha256 !== hash) return [];
  const result = [];
  for (const [id, b] of Object.entries(saved.locations?.bindings || {})) {
    if (!b.selected) continue;
    const a = sources.artifacts?.find((a) => a.projectId === b.selected.projectId && a.script === b.selected.script);
    if (
      !a ||
      !(
        saved.locations.runtimeMatches?.[id]?.selected === a.script ||
        a.snapshotBindings?.some((x) => x.sha256 === hash && x.scriptId === Number(id) && x.filename === b.script)
      )
    )
      continue;
    const p = sources.projects?.find((p) => p.id === a.projectId);
    const decision = trace.sourcePreparation?.[p?.lynx ? 'lynx' : 'frontend'];
    const release =
      decision?.state === 'prepared' &&
      decision.binding?.state === 'verified' &&
      decision.binding.snapshotSha256s?.includes(hash) &&
      (p?.lynx
        ? /^[0-9a-f]{40}$/.test(p.commit) &&
          p.lynx.selection?.kind === 'version' &&
          !!p.origin?.ref &&
          p.lynx.selection.ref === p.origin.ref &&
          !!p.lynx.platform
        : /^gecko:\/\/.+\/\d+$/.test(p?.artifactOrigin?.locator || ''));
    result.push({
      script_id: Number(id),
      generated_sha256: a.scriptSha256,
      ...(a.mapSha256 ? { map_sha256: a.mapSha256 } : {}),
      ...(release ? { release_project: p.id } : {}),
    });
  }
  return result.sort((a, b) => a.script_id - b.script_id);
}

function checkSourceHandoff(evidence, snap, scan, expected) {
  const fail = (msg) => {
    throw new Error(
      `Source handoff: ${msg}; retain the symbolized draft's source_materials, or rerun symbolize-snapshot.js on the merged queries before finalizing`,
    );
  };
  const bindings = scan?.source_bindings;
  if (bindings === undefined && (expected?.length || (scan?.trace_sha256 && snap.source_scripts?.length)))
    fail('missing capture-specific binding inventory; rerun scan-page-objects with the preliminary Trace');
  if (bindings === undefined) return;
  if (
    !Array.isArray(bindings) ||
    (expected &&
      (bindings.length !== expected.length ||
        expected.some(
          (b) =>
            !bindings.some(
              (x) =>
                x?.script_id === b.script_id &&
                x.generated_sha256 === b.generated_sha256 &&
                x.map_sha256 === b.map_sha256 &&
                x.release_project === b.release_project,
            ),
        )))
  )
    fail('binding inventory differs from Trace selections');
  const materials = evidence.source_materials || [];
  for (const b of bindings) {
    const has = (kind, sha) =>
      materials.some(
        (m) =>
          m.kind === kind &&
          m.status === 'resolved' &&
          m.producer === 'symbolize-snapshot' &&
          m.snapshot_sha256 === snap.sha256 &&
          m.script_id === b.script_id &&
          m.sha256 === sha &&
          (kind !== 'generated-js' ||
            (m.preflight?.status === 'matched' &&
              m.preflight.confidence === 'high' &&
              m.preflight.script_id === b.script_id &&
              m.preflight.generated_sha256 === sha &&
              m.preflight.snapshot_sha256 === snap.sha256)),
      );
    if (
      !Number.isSafeInteger(b?.script_id) ||
      !/^[a-f0-9]{64}$/.test(b.generated_sha256) ||
      !has('generated-js', b.generated_sha256) ||
      (b.map_sha256 && !has('sourcemap', b.map_sha256))
    )
      fail(`missing verified JS/map materials for script ${b?.script_id} in ${snap.sha256}`);
  }
}

// Validate coverage against the discovery inventory, not a list reverse-engineered
// from the final prose. A named object on one path doesn't cover a different role.
function checkPageObjectReview(evidence, finding, witnesses, trace) {
  const ctx = evidence.residual_context;
  if (ctx?.kind !== 'bts_residual' || !witnesses.length) return;
  const fail = (msg) => {
    throw new Error(`Invalid page-object review for ${finding.id}: ${msg}`);
  };
  const hash = witnesses[0].hash,
    index = evidence.snapshots.findIndex((s) => s.sha256 === hash);
  const ref = `/snapshots/${index}/page_object_search`,
    scan = evidence.snapshots[index]?.page_object_search,
    review = finding.page_object_review;
  if (
    !scan ||
    scan.version !== 1 ||
    scan.snapshot_sha256 !== hash ||
    scan.instance_id !== ctx.instanceId ||
    scan.vm_id !== ctx.vmId ||
    scan.slot_id !== ctx.slotId ||
    (scan.trace_sha256 !== null && !/^[a-f0-9]{64}$/.test(scan.trace_sha256)) ||
    !Array.isArray(scan.live_captures) ||
    !Array.isArray(scan.candidates) ||
    !finding.evidence_refs.includes(ref)
  )
    fail(`run scan-page-objects.js before selecting downstream targets and cite ${ref}`);
  const peerIds = new Set(),
    liveRefs = new Map();
  checkSourceHandoff(evidence, evidence.snapshots[index], scan, trace && traceSourceBindings(trace, ctx, hash));
  for (const [pi, p] of scan.live_captures.entries()) {
    if (
      typeof p.snapshot_id !== 'string' ||
      peerIds.has(p.snapshot_id) ||
      !/^[a-f0-9]{64}$/.test(p.sha256) ||
      !Number.isFinite(p.capture_ts_ms) ||
      !['inspected', 'unavailable'].includes(p.status) ||
      (p.status === 'unavailable' ? !p.reason?.trim() : !Array.isArray(p.handles))
    )
      fail('invalid live capture inventory');
    peerIds.add(p.snapshot_id);
    for (const [hi, h] of (p.handles ?? []).entries()) {
      if (
        p.status !== 'inspected' ||
        !Number.isSafeInteger(h.id) ||
        h.id < 0 ||
        !Number.isSafeInteger(h.ord) ||
        h.ord < 0 ||
        !Number.isSafeInteger(h.edge_index) ||
        h.edge_index < 0 ||
        typeof h.name !== 'string' ||
        !(h.name.endsWith(` [slot=${ctx.slotId}]`) || h.name.endsWith(` [holder slot=${ctx.slotId}]`)) ||
        !Array.isArray(h.common_properties)
      )
        fail('invalid target-slot live handle');
      const key = `${h.id}:${h.name.replace(/ \[(?:holder )?slot=\d+\]$/, '')}`;
      if (!liveRefs.has(key)) liveRefs.set(key, new Set());
      liveRefs.get(key).add(`${ref}/live_captures/${pi}/handles/${hi}`);
    }
  }
  if (trace) {
    const rows = livePageCaptures(trace, ctx, hash);
    if (
      !scan.trace_sha256 ||
      (trace.artifacts?.trace?.sha256 && scan.trace_sha256 !== trace.artifacts.trace.sha256) ||
      rows.length !== peerIds.size ||
      rows.some(
        (s) =>
          !scan.live_captures.some(
            (p) => p.snapshot_id === s.snapshotId && p.sha256 === s.sha256 && p.capture_ts_ms === s.captureTsMs,
          ),
      )
    )
      fail('live capture inventory does not match this Trace and page lifetime');
  }
  if (!Array.isArray(review?.candidates))
    fail('supply page_object_review.candidates even if the conclusion names only a dispatcher or business object');
  const reviews = new Map(review.candidates.map((r) => [r?.id, r]));
  if (reviews.size !== review.candidates.length) fail('duplicate candidate decision');
  const endpoints = new Map();
  for (const s of witnesses) {
    const start = s.path[s.start].from,
      ends = new Set(s.endpoints);
    endpoints.set(start.id, start.ord);
    for (const e of s.path.slice(s.start, s.end)) if (ends.has(e.to.id)) endpoints.set(e.to.id, e.to.ord);
  }
  const holder = witnesses[0].path[witnesses[0].start].from.id,
    seen = new Set(),
    needsGap = [];
  let identified = false;
  for (const c of scan.candidates) {
    const { id, ord } = c;
    if (
      !Number.isSafeInteger(id) ||
      id < 0 ||
      seen.has(id) ||
      !Number.isSafeInteger(ord) ||
      ord < 0 ||
      ord >= evidence.snapshots[index].node_count ||
      !c.name?.endsWith(` [slot=${ctx.slotId}]`) ||
      typeof c.rooted !== 'boolean' ||
      !Array.isArray(c.dominators) ||
      c.dominators.some((d) => !Number.isSafeInteger(d) || d < 0) ||
      (c.rooted ? !c.dominators.length : !!c.dominators.length)
    )
      fail('invalid or duplicate measured target-slot candidate');
    seen.add(id);
    const row = reviews.get(id);
    if (!row) fail(`review lifecycle candidate @${id} independently of byte rank`);
    const m = /^\/analysis\/observations\/(\d+)$/.exec(row.identity_ref);
    const obs = m && evidence.analysis?.observations?.[+m[1]];
    if (
      !['page', 'other', 'unresolved'].includes(row.role) ||
      !obs ||
      obs.kind !== 'page-identity' ||
      obs.node_id !== id ||
      obs.snapshot_sha256 !== hash ||
      !obs.source?.trim() ||
      !obs.excerpt?.trim() ||
      !finding.evidence_refs.includes(row.identity_ref)
    )
      fail(`bind @${id} to its own page-identity observation and explain the role`);
    const pointer = /^\/queries\/(\d+)\/samples\/(\d+)\/(node|(?:path|paths\/(\d+))\/(\d+)\/(from|to))$/.exec(
      obs.node_ref,
    );
    const sample = pointer && evidence.queries?.[+pointer[1]]?.samples?.[+pointer[2]];
    const record =
      sample &&
      (pointer[3] === 'node'
        ? sample.node
        : (pointer[4] === undefined ? sample.path : sample.paths?.[+pointer[4]])?.[+pointer[5]]?.[pointer[6]]);
    if (
      sample?.snapshot_sha256 !== hash ||
      record?.id !== id ||
      record?.ord !== ord ||
      record.name !== c.name ||
      record.type !== 'object'
    )
      fail(
        `page-identity observation for @${id} needs a measured node_ref in this capture (an existing path endpoint is valid)`,
      );
    const options = liveRefs.get(`${id}:${c.name.replace(/ \[slot=\d+\]$/, '')}`);
    if (options ? !options.has(obs.live_ref) : obs.live_ref !== undefined)
      fail(
        `review the measured live handle for @${id} in its page-identity observation: ${options ? [...options].join(', ') : 'no matching live handle'}`,
      );
    if (row.role === 'page') {
      identified = true;
      if (c.rooted && (id === holder || c.dominators.includes(holder))) {
        if (endpoints.get(id) !== ord)
          fail(
            `verified exited page @${id} requires a visible main or downstream step endpoint; add its measured path`,
          );
      } else needsGap.push(id);
    } else if (row.role === 'unresolved') needsGap.push(id);
  }
  if (review.candidates.length !== seen.size)
    fail('review names a candidate outside the scan; supplement the scan with --candidates');
  if (!identified || needsGap.length) {
    const gap = review.gap,
      ids = new Set(typeof gap === 'string' ? [...gap.matchAll(/@(\d+)/g)].map((m) => Number(m[1])) : []);
    if (
      typeof gap !== 'string' ||
      !gap.trim() ||
      !finding.limitations.includes(gap) ||
      needsGap.some((id) => !ids.has(id))
    )
      fail(
        'record the search limits, unverified pages or pages with other roots in a visible limitation; absence from a slice is not collection',
      );
  }
}
module.exports = { livePageCaptures, checkPageObjectReview, traceSourceBindings, checkSourceHandoff };
