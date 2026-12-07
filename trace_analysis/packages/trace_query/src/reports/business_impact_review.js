// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
'use strict';

const natural = (x) => Number.isSafeInteger(x) && x >= 0;
const text = (x) => typeof x === 'string' && x.trim().length > 0;
const rankOrder = (a, b) =>
  b.dominated_slot_bytes - a.dominated_slot_bytes ||
  a.distance_from_holder - b.distance_from_holder ||
  a.id - b.id ||
  a.ord - b.ord;
// A triage floor, not a number of branches or a definition of a leak.
const needsReview = (row, index, bytes) => index < 10 || row.dominated_slot_bytes >= bytes / 100;

function impactEntries(witnesses, slot) {
  const owned = (n) => n.name.endsWith(` [slot=${slot}]`);
  const entries = new Set();
  for (const { path, end } of witnesses) {
    // Branches share the main prefix. Include the crossing into the main start
    // if the explanation itself starts inside the exited slot.
    let start = witnesses[0].start;
    while (start > 0 && owned(path[start].from)) start--;
    for (let i = start; i < end; i++) {
      if (!owned(path[i].from) && owned(path[i].to)) entries.add(path[i].to.id);
    }
  }
  return entries;
}

// New finalizations verify the complete ranking against the raw graph separately.
// Offline Trace import checks the same scope, ranking policy and per-object decisions.
function checkBusinessImpactReview(evidence, finding, witnesses) {
  const ctx = evidence.residual_context;
  if (ctx?.kind !== 'bts_residual' || !witnesses.length) return;
  const fail = (msg) => {
    throw new Error(`Invalid business impact review for ${finding.id}: ${msg}`);
  };
  const hash = witnesses[0].hash,
    index = evidence.snapshots.findIndex((s) => s.sha256 === hash);
  const snap = evidence.snapshots[index],
    review = finding.business_impact_review;
  const scopes = impactEntries(witnesses, ctx.slotId);
  if (!Array.isArray(review?.decisions))
    fail('supply business_impact_review.decisions; rank the escaped allocation before selecting business endpoints');
  if (!scopes.size && (!text(review.scope_gap) || !finding.limitations.includes(review.scope_gap)))
    fail('no measured target-slot crossing; explain the scope gap in a visible limitation');
  if (scopes.size && review.scope_gap !== undefined) fail('a scope gap cannot replace a measured crossing');
  const visible = new Map();
  for (const w of witnesses) {
    const ends = new Set(w.endpoints);
    visible.set(w.path[w.start].from.id, w.path[w.start].from.ord);
    for (const { to } of w.path.slice(w.start, w.end)) if (ends.has(to.id)) visible.set(to.id, to.ord);
  }
  const required = new Map();
  for (const id of scopes) {
    const scan = snap?.business_impact_searches?.[id],
      ref = `/snapshots/${index}/business_impact_searches/${id}`;
    if (
      scan?.version !== 1 ||
      scan.snapshot_sha256 !== hash ||
      scan.slot_id !== ctx.slotId ||
      scan.holder_id !== id ||
      !finding.evidence_refs.includes(ref) ||
      !Array.isArray(scan.candidates) ||
      scan.candidates.length !== scan.candidate_count ||
      !natural(scan.holder_dominated_slot_bytes) ||
      !natural(scan.holder_allocations) ||
      !Array.isArray(snap.residual?.unclassified) ||
      !natural(snap.residual.unclassified_bytes) ||
      scan.holder_dominated_slot_bytes > snap.residual.unclassified_bytes ||
      scan.holder_allocations > snap.residual.unclassified.length
    )
      fail(`run rank-retained-objects.js for the measured escape @${id} with --output and cite ${ref}`);
    const ids = new Set(),
      ords = new Set();
    for (const [i, c] of scan.candidates.entries()) {
      if (
        !c ||
        !natural(c.id) ||
        c.id === id ||
        ids.has(c.id) ||
        !natural(c.ord) ||
        c.ord >= snap.node_count ||
        ords.has(c.ord) ||
        !text(c.name) ||
        !natural(c.dominated_slot_bytes) ||
        !c.dominated_slot_bytes ||
        c.dominated_slot_bytes > scan.holder_dominated_slot_bytes ||
        !natural(c.allocations) ||
        !c.allocations ||
        c.allocations > scan.holder_allocations ||
        !natural(c.distance_from_holder) ||
        !c.distance_from_holder ||
        (i && rankOrder(scan.candidates[i - 1], c) > 0)
      )
        fail('invalid measured candidate identity, size or rank');
      ids.add(c.id);
      ords.add(c.ord);
      if (needsReview(c, i, scan.holder_dominated_slot_bytes) && visible.get(c.id) !== c.ord) required.set(c.id, c);
    }
  }
  for (const row of review.decisions) {
    const c = required.get(row?.id);
    if (!c || !['excluded', 'unresolved'].includes(row.status))
      fail('unexpected, duplicated or already displayed candidate decision');
    const m = /^\/analysis\/observations\/(\d+)$/.exec(row.observation_ref);
    const obs = m && evidence.analysis?.observations?.[+m[1]];
    if (
      !obs ||
      obs.kind !== 'business-impact' ||
      obs.node_id !== c.id ||
      obs.snapshot_sha256 !== hash ||
      !text(obs.source) ||
      !text(obs.excerpt) ||
      !finding.evidence_refs.includes(row.observation_ref)
    )
      fail(`bind @${c.id} to its own business-impact observation and explain its disposition`);
    // A rank is not evidence of function or ownership. Exclusion needs a measured
    // object/edge endpoint; a failed lookup stays unresolved with a visible gap.
    if (row.status === 'excluded' || obs.node_ref !== undefined) {
      const p = /^\/queries\/(\d+)\/samples\/(\d+)\/(node|(?:path|paths\/(\d+))\/(\d+)\/(from|to))$/.exec(obs.node_ref);
      const s = p && evidence.queries?.[+p[1]]?.samples?.[+p[2]];
      const edge = s && p[3] !== 'node' && (p[4] === undefined ? s.path : s.paths?.[+p[4]])?.[+p[5]];
      const n = s && (p[3] === 'node' ? s.node : edge?.[p[6]]);
      if (
        s?.snapshot_sha256 !== hash ||
        n?.id !== c.id ||
        n.ord !== c.ord ||
        n.type !== 'object' ||
        n.name !== `${c.name} [slot=${ctx.slotId}]`
      )
        fail(`explain @${c.id} using a measured node_ref in this capture`);
      if (row.status === 'excluded' && (!edge?.edge || edge.edge.type === 'weak' || edge.bookkeeping)) {
        const m = /^\/source_evidence\/(\d+)$/.exec(obs.source_ref),
          src = m && evidence.source_evidence?.[+m[1]];
        if (
          src?.snapshot_sha256 !== hash ||
          src.target_id !== c.id ||
          src.verification !== 'file-position-and-quote' ||
          !['snapshot_exact', 'release_correlated'].includes(src.provenance) ||
          !finding.evidence_refs.includes(obs.source_ref)
        )
          fail(`an object name alone cannot exclude @${c.id}; cite an observed strong edge or aligned source_ref`);
      }
    }
    if (
      row.status === 'unresolved' &&
      (!finding.limitations.includes(obs.excerpt) || !new RegExp(`@${c.id}(?!\\d)`).test(obs.excerpt))
    )
      fail(`record the specific unresolved @${c.id} gap in limitations`);
    required.delete(c.id);
  }
  if (required.size)
    fail(
      `investigate ${[...required.values()].map((c) => `${c.name}@${c.id}`).join(', ')}: supply visible endpoints or evidenced decisions`,
    );
}
module.exports = { rankOrder, needsReview, impactEntries, checkBusinessImpactReview };
