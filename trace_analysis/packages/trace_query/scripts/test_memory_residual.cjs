// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0 that can be found in the
// LICENSE file in the root directory of this source tree.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { residualAnalyzerContext } = require('../dist/reports/memory_residual_analysis');
const { importCacheBreakdown } = require('../dist/reports/memory_cache_retention');
{
  const root = { ord: 0, id: 1, type: 'synthetic', self: 0 };
  const holder = { ord: 1, id: 2, type: 'object', self: 0 };
  const target = { ord: 3, id: 4, type: 'string', self: 80 };
  const edges = [
    { index: 1, from_ord: 1, to_ord: 2, type: 'property', name: 'cache' },
    { index: 2, from_ord: 2, to_ord: 3, type: 'property', name: 'value' },
  ];
  const pointer = '/snapshots/0/residual/cache_retention', selection = '/queries/0/node';
  const sources = [{ label: 'registry', evidence_ref: selection }];
  const finding = { evidence_refs: [pointer, selection], allocation_breakdown: { evidence_ref: pointer, node_ids: [4], holders: sources } };
  function read(version, tree = edges) {
    const owner = { node: holder, labels: ['registry'], sources, identity_edges: [0],
      root_path: [{ from: root, to: holder, edge: { type: 'property' } }], edges: tree };
    const allocation = { node: target, other_root: false, gc_atom: true,
      ...(version === 'holder-retention-3' ? { owner_ords: [1] } : { owner_paths: [{ owner_ord: 1, edges }] }) };
    const residual = { target_bytes: 80, known_non_leak_bytes: 0, unclassified_bytes: 80, unclassified: [target],
      cache_retention: { version, owners: [owner], allocations: [allocation] } };
    return importCacheBreakdown({ analysis: { findings: [finding] }, snapshots: [{ sha256: 'snapshot', node_count: 4, residual }],
      queries: [{ snapshot_sha256: 'snapshot', node: holder }] }, finding, finding.evidence_refs,
      { engineMode: 'gc', snapshots: [{ snapshotId: 'capture', sha256: 'snapshot' }] });
  }
  const compact = read('holder-retention-3');
  assert.deepEqual(compact, read('holder-retention-2'));
  assert.deepEqual(compact, read('vm-cache-retention-1'));
  assert.deepEqual(compact.rows[0].samples[0].paths, ['registry → cache → value']);
  assert.throws(() => read('holder-retention-3', edges.slice(1)), /holder tree/);
}
const { objectMention, objectIdLabel } = require('../dist/reports/retention_coverage');
assert.deepEqual(objectMention('Page@19 holds Page@1', 'Page', 1), { index: 14, length: 6 });
assert.equal(objectMention('Page@19', 'Page@1', 1), undefined);
assert.equal(objectIdLabel('Page@1', 1), 'Page@1');
const {
  applyMemoryResidualResults,
  prepareMemoryResidualAnalysis,
  residualInputDigest,
  extractMemorySnapshot,
} = require('../dist');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-residual-check-'));
const content = JSON.stringify({ snapshot: { meta: {} }, nodes: [], edges: [], strings: ['中文😀'] });
const sha256 = createHash('sha256').update(content).digest('hex');
const metadata = {
  capture_count: 1,
  scope_id: 'bts_residual/1/slot_4',
  total_length: Buffer.byteLength(content),
  chunk_count: 2,
};
const chunks = [
  { chunk_index: 0, chunk_offset: 0, scope_id: metadata.scope_id, content: content.slice(0, -3) },
  {
    chunk_index: 1,
    chunk_offset: Buffer.byteLength(content.slice(0, -3)),
    scope_id: metadata.scope_id,
    content: content.slice(-3),
  },
];
const query = (meta = metadata, rows = chunks) => ({
  query: async (sql) => (sql.includes('COUNT(DISTINCT') ? [meta] : rows),
});
function fixture() {
  const snapshot = {
    snapshotId: 's1',
    sliceId: 1,
    vmId: metadata.scope_id,
    kind: 'bts_residual',
    assignedVmId: 'vm',
    instanceId: 1,
    slotId: 4,
    index: 1,
    captureTsMs: 20,
    totalLength: metadata.total_length,
    chunkCount: 2,
    integrity: 'complete',
    retainedBytes: 100,
    sha256,
  };
  const residual = {
    id: 'r1',
    vmId: 'vm',
    instanceId: 1,
    slotId: 4,
    destroyTsMs: 10,
    snapshotIds: ['s1'],
    latestSnapshotId: 's1',
    residualBytes: 100,
    tailComplete: true,
    status: 'pending',
    findings: [],
    gaps: [],
    reportAnchor: 'residual-instance-1',
  };
  const result = {
    schemaVersion: 4,
    valid: true,
    options: {},
    trace: { startTsMs: 0, endTsMs: 40 },
    pages: [{ instanceId: 1, url: 'example', btsCreateTsMs: 1 }],
    vms: [{ id: 'vm', generation: 0, createTsMs: 0 }],
    snapshots: [snapshot],
    residualAnalyses: [residual],
    issues: [],
    summary: {},
    sharedBtsVmAnalyses: [{ vmId: 'vm', chartId: 'chart' }],
    sharedBtsSlotCharts: [{ id: 'chart', events: [{ name: 'VM_GC', tsMs: 15 }], series: [] }],
  };
  residual.inputDigest = residualInputDigest(result, residual);
  return result;
}
function evidence(status = 'final', refs = ['/snapshots/0']) {
  return {
    residual_context: residualAnalyzerContext(fixture(), fixture().residualAnalyses[0]),
    inquiry: { question: 'Synthetic validation fixture' },
    snapshots: [{ sha256 }],
    analysis: {
      status,
      scope: 'Import contract verification only',
      gaps: [],
      findings: [
        {
          id: 'f1',
          title: 'Synthetic finding',
          conclusion: 'Synthetic fixture, not a trace conclusion.',
          evidence_refs: refs,
          limitations: [],
        },
      ],
    },
  };
}
const evidenceFile = path.join(directory, 'evidence.json');
fs.writeFileSync(path.join(directory, 'report.html'), '<!doctype html><html>Synthetic report</html>');
const writeEvidence = (value) => fs.writeFileSync(evidenceFile, JSON.stringify(value));
function manifest(result, disposition = 'retained') {
  return {
    schemaVersion: 1,
    translations: {
      'Synthetic finding': { zh: '测试发现', en: 'Synthetic finding' },
      'Synthetic fixture, not a trace conclusion.': {
        zh: '仅用于测试，不是 Trace 结论。',
        en: 'Synthetic fixture, not a trace conclusion.',
      },
      'Synthetic rule': { zh: '测试规则', en: 'Synthetic rule' },
    },
    pages: [
      {
        analysisId: 'r1',
        inputDigest: residualInputDigest(result, result.residualAnalyses[0]),
        analyzerVersion: 'fixture',
        rulesVersion: 'none',
        evidencePath: 'evidence.json',
        reportPath: 'report.html',
        decisions: [{ findingId: 'f1', disposition, confidence: 'high' }],
      },
    ],
  };
}

(async () => {
  const output = path.join(directory, 'unicode.heapsnapshot');
  const extracted = await extractMemorySnapshot(query(), 's1', output);
  assert.equal(extracted.sha256, sha256);
  assert.equal(fs.readFileSync(output, 'utf8'), content);
  assert.equal(extracted.totalLength, Buffer.byteLength(content));
  for (const rows of [
    chunks.slice(0, 1),
    [chunks[0], { ...chunks[1], chunk_index: 0 }],
    [chunks[0], { ...chunks[1], chunk_offset: 999 }],
    [chunks[0], { ...chunks[1], scope_id: 'another-page' }],
  ])
    await assert.rejects(extractMemorySnapshot(query(metadata, rows), 's1', output));
  await assert.rejects(extractMemorySnapshot(query({ ...metadata, capture_count: 2 }), 's1', output));
  await assert.rejects(extractMemorySnapshot(query({ ...metadata, total_length: content.length }), 's1', output));

  const prepared = fixture();
  await prepareMemoryResidualAnalysis(query(), prepared, directory);
  assert.equal(prepared.residualAnalyses[0].tailComplete, true);
  assert.equal(prepared.residualAnalyses[0].status, 'pending');
  prepared.snapshots.push({ ...prepared.snapshots[0], snapshotId: 's2', sliceId: 2, captureTsMs: 30 });
  prepared.residualAnalyses[0].snapshotIds.push('s2');
  const partialQuery = {
    query: async (sql) => (sql.includes("'s2'") && !sql.includes('COUNT(DISTINCT') ? [] : query().query(sql)),
  };
  await prepareMemoryResidualAnalysis(partialQuery, prepared, directory);
  assert.equal(prepared.residualAnalyses[0].latestSnapshotId, 's1');
  assert.equal(prepared.residualAnalyses[0].residualBytes, 100);
  assert.equal(prepared.residualAnalyses[0].tailComplete, false);
  prepared.snapshots[1] = { ...prepared.snapshots[1], integrity: 'metadata-only', retainedBytes: 0 };
  await prepareMemoryResidualAnalysis(query(), prepared, directory);
  assert.equal(prepared.residualAnalyses[0].status, 'cleared');
  prepared.snapshots.push({ ...prepared.snapshots[0], snapshotId: 's3', sliceId: 3, captureTsMs: 35 });
  prepared.residualAnalyses[0].snapshotIds.push('s3');
  await prepareMemoryResidualAnalysis(query(), prepared, directory);
  assert.equal(prepared.residualAnalyses[0].status, 'pending');
  assert.equal(prepared.residualAnalyses[0].residualBytes, 100);

  writeEvidence(evidence());
  const result = fixture();
  const untranslated = manifest(result);
  delete untranslated.translations['Synthetic finding'];
  assert.throws(() => applyMemoryResidualResults(result, untranslated, directory), /Missing Chinese\/English/);
  assert.equal(result.residualAnalyses[0].status, 'pending');
  applyMemoryResidualResults(result, manifest(result), directory);
  assert.equal(result.residualAnalyses[0].findings[0].title, 'Synthetic finding');
  assert.equal(result.residualAnalyses[0].translations['Synthetic finding'].zh, '测试发现');
  assert.equal(result.summary.confirmedLeakPageCount, 0);
  assert.equal(result.summary.suspectedPageCount, 1);
  assert.equal(result.issues.length, 0);
  assert.equal(result.sharedBtsSlotCharts[0].events.length, 1);
  const anchored = evidence('final', ['/queries/0']);
  anchored.snapshots[0].node_count = 10;
  anchored.queries = [{ samples: [{ snapshot_sha256: sha256, path: [{ to: { ord: 0, id: 42, self: 0 } }] }] }];
  anchored.analysis.findings[0].representative_objects = [
    { label: 'cache', evidence_ref: '/queries/0/samples/0/path/0/to' },
  ];
  writeEvidence(anchored);
  applyMemoryResidualResults(result, manifest(result), directory);
  assert.deepEqual(result.residualAnalyses[0].findings[0].representativeObjects, [
    { label: 'cache', snapshotId: 's1', nodeIndex: 0, nodeId: 42 },
  ]);
  const proof = structuredClone(anchored),
    pathRef = '/queries/0/samples/0/path';
  const root = { ord: 0, id: 1, type: 'synthetic', name: '(root)' },
    from = { ord: 1, id: 17, type: 'object', name: 'Observer [holder slot=7]' },
    to = { ord: 3, id: 42, type: 'closure', name: 'Callback [slot=4]' };
  Object.assign(proof.queries[0].samples[0], {
    node: to,
    dominator_chain: [from, root],
    path: [
      { from: root, to: from, edge: { index: 0, type: 'property', name: 'observer' } },
      { from, to, edge: { index: 3, type: 'property', name: 'listener' } },
    ],
  });
  proof.analysis.findings[0].representative_objects[0].evidence_ref = '/queries/0/samples/0/node';
  proof.source_evidence = [
    {
      target_id: 42,
      snapshot_sha256: sha256,
      file: 'app.ts',
      display_file: 'release/main:9',
      source_sha256: 'a'.repeat(64),
      provenance: 'release_correlated',
      verification: 'file-position-and-quote',
      line: 9,
      column: 1,
      quote: 'subscribe(cb)',
      source_line_count: 10,
      excerpt: ['function attach(cb) {','  if (!cb) return;','  // Store the subscription.','subscribe(cb);','}']
        .map((text,i)=>({line:6+i,text})),
    },
  ];
  const pf = proof.analysis.findings[0];
  proof.snapshots[0].page_object_search = {
    version: 1,
    trace_sha256: sha256,
    snapshot_sha256: sha256,
    vm_id: 'vm',
    instance_id: 1,
    slot_id: 4,
    live_captures: [],
    additional_ids: [],
    candidates: [],
  };
  pf.evidence_refs.push(pathRef, '/source_evidence/0', '/snapshots/0/page_object_search');
  pf.page_object_review = { candidates: [], gap: 'Synthetic fixture, not a trace conclusion.' };
  proof.snapshots[0].residual = { unclassified: [], unclassified_bytes: 0 };
  proof.snapshots[0].business_impact_searches = {
    42: {
      version: 1,
      snapshot_sha256: sha256,
      slot_id: 4,
      holder_id: 42,
      holder_allocations: 0,
      holder_dominated_slot_bytes: 0,
      candidate_count: 0,
      candidates: [],
    },
  };
  pf.business_impact_review = { decisions: [] };
  pf.evidence_refs.push('/snapshots/0/business_impact_searches/42');
  pf.limitations.push(pf.page_object_review.gap);
  pf.retention_path = {
    path_ref: pathRef,
    from_id: 17,
    root_context: {
      path_ref: pathRef,
      from_id: 1,
      steps: [{ to_id: 17, text: 'Synthetic finding', source_indices: [], source_gap: 'Synthetic finding' }],
    },
    origin_gaps: { trigger: 'Synthetic finding' },
    steps: [
      {
        to_id: 42,
        text: 'Synthetic finding',
        source_indices: [0],
        origin_annotations: [
          { role: 'site', edge_index: 3, text: 'Synthetic finding', source_indices: [0] },
          { role: 'candidate', text: 'Synthetic finding', source_indices: [0] },
        ],
      },
    ],
  };
  writeEvidence(proof);
  applyMemoryResidualResults(result, manifest(result), directory);
  const imported = result.residualAnalyses[0].findings[0].retentionPath;
  assert.equal(imported.snapshotId, 's1');
  const cutsProof = structuredClone(proof);
  cutsProof.schema_version = '1.5';
  writeEvidence(cutsProof);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /representative_cuts/);
  const cuts = (cutsProof.analysis.findings[0].representative_cuts = {
    version: 1,
    snapshot_sha256: sha256,
    slot_id: 4,
    rows: [
      { blocked_ids: [], reachable_count: 0, reachable_bytes: 0 },
      { blocked_ids: [42], reachable_count: 0, reachable_bytes: 0 },
    ],
  });
  writeEvidence(cutsProof);
  applyMemoryResidualResults(result, manifest(result), directory);
  assert.deepEqual(result.residualAnalyses[0].findings[0].retentionPath.representativeCuts, cuts);
  cuts.rows[1].blocked_ids = [17];
  writeEvidence(cutsProof);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /representative_cuts/);
  const unchecked = structuredClone(proof);
  delete unchecked.analysis.findings[0].page_object_review;
  writeEvidence(unchecked);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /supply page_object_review/);
  const missingImpact = structuredClone(proof);
  delete missingImpact.analysis.findings[0].business_impact_review;
  writeEvidence(missingImpact);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /business_impact_review/);
  assert.deepEqual(
    imported.rootContext[0].nodes.map((n) => n.nodeId),
    [1, 17],
  );
  assert.equal(imported.originGaps.trigger, 'Synthetic finding');
  for (const [change, pattern] of [
    [(p) => delete p.root_context, /supply root_context/],
    [(p) => (p.root_context.steps[0].to_id = 42), /exact causal entry/],
    [(p) => delete p.origin_gaps, /origin_gaps.trigger/],
    [(p) => (p.origin_gaps.site = 'Synthetic finding'), /origin_gaps.site/],
  ]) {
    const bad = structuredClone(proof);
    change(bad.analysis.findings[0].retention_path);
    writeEvidence(bad);
    assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), pattern);
  }
  assert.deepEqual(
    imported.steps[0].nodes.map((n) => [n.nodeIndex, n.nodeId]),
    [
      [1, 17],
      [3, 42],
    ],
  );
  assert.deepEqual(imported.steps[0].edges, ['property:listener']);
  assert.equal(imported.steps[0].sources[0].rows.find(r=>r.line===9).text, 'subscribe(cb);');
  const truncated=structuredClone(proof);
  truncated.source_evidence[0].excerpt=[{line:9,text:'subscribe(cb);'}];
  writeEvidence(truncated);
  assert.throws(()=>applyMemoryResidualResults(result,manifest(result),directory),/Incomplete retention source context/);
  writeEvidence(proof);
  assert.equal(imported.steps[0].sources[0].file, 'app.ts');
  assert.equal(imported.origins[0].sources[0].displayFile, 'release/main:9');
  assert.equal(imported.origins[0].sources[0].quote, 'subscribe(cb)');
  assert.equal(imported.origins[0].witness.to.nodeId, 42);
  assert.equal(imported.origins[1].witness, undefined);
  const downstream = structuredClone(proof),
    df = downstream.analysis.findings[0];
  const leaf = { ord: 2, id: 63, name: 'Child [slot=4]', type: 'object' };
  const branchRef = '/queries/1/samples/0/path';
  downstream.queries.push({
    samples: [
      {
        snapshot_sha256: sha256,
        node: leaf,
        dominator_chain: [to, from, root],
        path: [
          ...downstream.queries[0].samples[0].path,
          { from: to, to: leaf, edge: { index: 4, type: 'property', name: 'child' } },
        ],
      },
    ],
  });
  df.evidence_refs.push(branchRef, '/queries/1/samples/0/node');
  df.representative_objects.push({ label: 'Child', evidence_ref: '/queries/1/samples/0/node' });
  writeEvidence(downstream);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /Child.*not on the displayed/);
  df.retention_path.branches = [
    { from_id: 42, path_ref: branchRef, steps: [{ to_id: 63, text: 'Synthetic finding', source_indices: [0] }] },
  ];
  // The role is independent of wording: this candidate must be visible even
  // when the conclusion does not mention it and there is already a business path.
  const roleProof = structuredClone(downstream),
    rf = roleProof.analysis.findings[0];
  roleProof.snapshots[0].page_object_search.candidates = [
    { id: 63, ord: 2, name: 'Child [slot=4]', rooted: true, dominators: [42, 17, 1] },
  ];
  roleProof.analysis.observations = [
    {
      kind: 'page-identity',
      node_id: 63,
      snapshot_sha256: sha256,
      node_ref: '/queries/1/samples/0/node',
      source: 'Synthetic lifecycle registration',
      excerpt: 'Slot-specific ownership and the captured receiver match.',
    },
  ];
  rf.evidence_refs.push('/analysis/observations/0');
  rf.page_object_review = { candidates: [{ id: 63, role: 'page', identity_ref: '/analysis/observations/0' }] };
  rf.representative_objects.pop();
  writeEvidence(roleProof);
  applyMemoryResidualResults(result, manifest(result), directory);
  delete rf.retention_path.branches;
  writeEvidence(roleProof);
  assert.throws(
    () => applyMemoryResidualResults(result, manifest(result), directory),
    /exited page @63 requires a visible/,
  );
  const businessProof = structuredClone(downstream),
    bf = businessProof.analysis.findings[0],
    bs = businessProof.snapshots[0];
  bs.residual = { unclassified: [{ ord: 2, id: 63, type: 'object', self: 64 }], unclassified_bytes: 64 };
  Object.assign(bs.business_impact_searches[42], {
    holder_allocations: 1,
    holder_dominated_slot_bytes: 64,
    candidate_count: 1,
    candidates: [{ id: 63, ord: 2, name: 'Child', dominated_slot_bytes: 64, allocations: 1, distance_from_holder: 1 }],
  });
  bf.representative_objects.pop();
  writeEvidence(businessProof);
  applyMemoryResidualResults(result, manifest(result), directory);
  delete bf.retention_path.branches;
  writeEvidence(businessProof);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /investigate Child@63/);
  writeEvidence(downstream);
  applyMemoryResidualResults(result, manifest(result), directory);
  const hidden = structuredClone(downstream),
    hf = hidden.analysis.findings[0].retention_path;
  hf.path_ref = branchRef;
  hf.steps[0].to_id = 63;
  delete hf.branches;
  writeEvidence(hidden);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /split steps at @42/);
  assert.deepEqual(
    result.residualAnalyses[0].findings[0].retentionPath.branches[0].steps[0].nodes.map((n) => n.nodeId),
    [42, 63],
  );
  // Only one route is exported; a full-graph idom at the root proves there is another.
  const mixed = structuredClone(downstream);
  mixed.queries[1].samples[0].dominator_chain = [root];
  writeEvidence(mixed);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /@17 is bypassed.*@63/);
  delete mixed.queries[1].samples[0].dominator_chain;
  writeEvidence(mixed);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /incomplete full-graph.*@63/);
  downstream.queries[1].samples[0].path[0] = {
    ...downstream.queries[1].samples[0].path[0],
    edge: { index: 9, type: 'property', name: 'other' },
  };
  writeEvidence(downstream);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /measured root path/);
  // A registration or caller may have code even when a holding step has no JS site.
  const originOnly = structuredClone(proof);
  const holdingStep = originOnly.analysis.findings[0].retention_path.steps[0];
  const sourceGap = 'The heap records the native handle but has no JS write site.';
  for (const [indices, gap] of [
    [undefined, undefined],
    [[], undefined],
    [[], ' '],
    [[], sourceGap],
    [[0], sourceGap],
  ]) {
    holdingStep.source_indices = indices;
    holdingStep.source_gap = gap;
    writeEvidence(originOnly);
    assert.throws(
      () => applyMemoryResidualResults(result, manifest(result), directory),
      /f1, step 1 .*@17.*@42.*step\.source_indices/,
    );
  }
  holdingStep.source_indices = [];
  holdingStep.text += ' ' + sourceGap;
  writeEvidence(originOnly);
  const gapProofManifest = manifest(result);
  gapProofManifest.translations[holdingStep.text] = {
    zh: '堆记录了 native handle，但没有 JS 写入位置。',
    en: holdingStep.text,
  };
  applyMemoryResidualResults(result, gapProofManifest, directory);
  const heapOnly = result.residualAnalyses[0].findings[0].retentionPath;
  assert.deepEqual(heapOnly.steps[0].sources, []);
  assert.ok(heapOnly.steps[0].text.includes(sourceGap));
  assert.equal(heapOnly.origins[0].sources[0].quote, 'subscribe(cb)');
  for (const mutate of [
    (r) => {
      r.analysis.findings[0].retention_path.steps[0].origin_annotations[1].edge_index = 3;
    },
    (r) => {
      r.analysis.findings[0].retention_path.steps[0].origin_annotations[0].edge_index = 4;
    },
    (r) => {
      r.source_evidence[0].generated_site = {
        script_id: 7,
        line: 1,
        column: 1,
        byte_offset: 0,
        token: 'subscribe',
        map_source: 'app.ts',
      };
    },
    (r) => {
      r.source_evidence[0].snapshot_sha256 = 'b'.repeat(64);
    },
    (r) => {
      r.source_evidence[0].target_id = 99;
    },
    (r) => {
      r.queries[0].samples[0].path[1].edge.type = 'weak';
    },
    (r) => {
      r.analysis.findings[0].retention_path.steps[0].to_id = 999;
    },
  ]) {
    const bad = structuredClone(proof);
    mutate(bad);
    writeEvidence(bad);
    assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /retention path/);
  }
  const missingAnchor = structuredClone(anchored);
  delete missingAnchor.analysis.findings[0].representative_objects;
  for (const anchors of [undefined, []]) {
    missingAnchor.analysis.findings[0].representative_objects = anchors;
    writeEvidence(missingAnchor);
    const previous = JSON.stringify(result);
    assert.throws(
      () => applyMemoryResidualResults(result, manifest(result), directory),
      /representative objects.*object_anchor_gap/,
    );
    assert.equal(JSON.stringify(result), previous, 'Missing anchors leave the previous report intact');
  }
  const gapReason = 'Only aggregate retention is discussed; no representative object was selected.';
  missingAnchor.analysis.findings[0].object_anchor_gap = gapReason;
  writeEvidence(missingAnchor);
  const gapManifest = manifest(result);
  gapManifest.translations[gapReason] = { zh: '该项仅讨论汇总保活量，未选择单个代表对象。', en: gapReason };
  applyMemoryResidualResults(result, gapManifest, directory);
  assert.ok(result.residualAnalyses[0].findings[0].limitations.includes(gapReason));
  assert.equal(result.residualAnalyses[0].translations[gapReason].zh, gapManifest.translations[gapReason].zh);
  missingAnchor.analysis.findings[0].object_anchor_gap = ' ';
  writeEvidence(missingAnchor);
  assert.throws(() => applyMemoryResidualResults(result, gapManifest, directory), /nonempty text/);
  const tenObjects = structuredClone(anchored);
  tenObjects.queries[0].samples[0].path = Array.from({ length: 10 }, (_, ord) => ({ to: { ord, id: ord + 42 } }));
  tenObjects.analysis.findings[0].representative_objects = Array.from({ length: 10 }, (_, index) => ({
    label: `cache${index}`,
    evidence_ref: `/queries/0/samples/0/path/${index}/to`,
  }));
  writeEvidence(tenObjects);
  const limitResult = fixture();
  applyMemoryResidualResults(limitResult, manifest(limitResult), directory);
  assert.equal(limitResult.residualAnalyses[0].findings[0].representativeObjects.length, 10);
  tenObjects.snapshots[0].node_count = 11;
  tenObjects.queries[0].samples[0].path.push({ to: { ord: 10, id: 52 } });
  tenObjects.analysis.findings[0].representative_objects.push({
    label: 'cache10',
    evidence_ref: '/queries/0/samples/0/path/10/to',
  });
  writeEvidence(tenObjects);
  assert.throws(() => applyMemoryResidualResults(limitResult, manifest(limitResult), directory), /at most 10/);
  assert.equal(limitResult.residualAnalyses[0].findings[0].representativeObjects.length, 10);
  for (const change of [
    (item) => {
      item.queries[0].samples[0].snapshot_sha256 = 'f'.repeat(64);
    },
    (item) => {
      item.queries[0].samples[0].path[0].to.ord = 10;
    },
    (item) => {
      item.analysis.findings[0].evidence_refs = ['/snapshots/0'];
    },
    (item) => {
      item.analysis.findings[0].representative_objects[0].evidence_ref = '/queries/0/samples/0';
    },
    (item) => {
      item.analysis.findings[0].representative_objects.push(item.analysis.findings[0].representative_objects[0]);
    },
  ]) {
    const invalid = structuredClone(anchored);
    change(invalid);
    writeEvidence(invalid);
    const previous = JSON.stringify(result);
    assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /[Rr]epresentative object/);
    assert.equal(JSON.stringify(result), previous, 'Invalid anchors leave the previous report intact');
  }
  const wrongMode = evidence();
  wrongMode.residual_context.engineMode = 'gc';
  writeEvidence(wrongMode);
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /engine mode/);
  writeEvidence(evidence());
  const stale = manifest(result);
  result.snapshots[0].sha256 = 'b'.repeat(64);
  assert.throws(() => applyMemoryResidualResults(result, stale, directory), /Stale/);
  result.snapshots[0].sha256 = sha256;
  writeEvidence(evidence('draft'));
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /finalized/);
  writeEvidence(evidence('final', ['/queries/100']));
  assert.throws(() => applyMemoryResidualResults(result, manifest(result), directory), /Unresolved/);
  writeEvidence(evidence());
  applyMemoryResidualResults(result, manifest(result, 'confirmed'), directory);
  assert.equal(result.summary.confirmedLeakPageCount, 1);
  assert.equal(result.issues.length, 1);
  assert.deepEqual(result.issues[0].titleText, { zh: '测试发现', en: 'Synthetic finding' });
  assert.equal(result.issues[0].messageText.en, 'Synthetic fixture, not a trace conclusion.');
  assert.equal(result.sharedBtsSlotCharts[0].events[1].reportAnchor, 'residual-instance-1');
  applyMemoryResidualResults(result, manifest(result, 'confirmed'), directory);
  assert.equal(result.issues.length, 1);
  assert.equal(result.sharedBtsSlotCharts[0].events.length, 2);
  const excluded = manifest(result, 'excluded');
  assert.throws(() => applyMemoryResidualResults(result, excluded, directory), /versioned/);
  excluded.pages[0].decisions[0].exclusion = {
    ruleId: 'fixture-rule',
    version: '1',
    reason: 'Synthetic rule',
    evidenceRefs: ['/snapshots/0'],
  };
  result.residualAnalyses[0].gaps.push('Obsolete analyzer gap from an earlier run');
  applyMemoryResidualResults(result, excluded, directory);
  assert.deepEqual(result.residualAnalyses[0].gaps, []);
  assert.equal(result.summary.confirmedLeakPageCount, 0);
  assert.equal(result.issues.length, 0);
  assert.equal(result.sharedBtsSlotCharts[0].events.length, 1);
  result.residualAnalyses[0].residualBytes = 0;
  assert.throws(() => applyMemoryResidualResults(result, manifest(result, 'confirmed'), directory), /cleared/);
  const knownResult = fixture();
  const ruleRef = '/snapshots/0/residual/rules/0';
  const knownEvidence = evidence('final', [ruleRef]);
  knownEvidence.snapshots[0].residual = { rules: [{ rule_id: 'debugger', version: 'bts-residual-1', bytes: 100 }] };
  writeEvidence(knownEvidence);
  const knownManifest = manifest(knownResult, 'known-non-leak');
  knownManifest.pages[0].rulesVersion = 'bts-residual-1';
  knownManifest.pages[0].decisions[0].exclusion = {
    ruleId: 'debugger',
    version: 'bts-residual-1',
    reason: 'Synthetic rule',
    bytes: 100,
    evidenceRefs: [ruleRef],
  };
  applyMemoryResidualResults(knownResult, knownManifest, directory);
  assert.equal(knownResult.residualAnalyses[0].status, 'known-non-leak');
  assert.equal(knownResult.residualAnalyses[0].knownNonLeakBytes, 100);
  assert.equal(knownResult.summary.suspectedPageCount, 0);
  assert.equal(knownResult.summary.confirmedLeakPageCount, 0);
  assert.equal(knownResult.issues.length, 0);
  knownManifest.pages[0].decisions[0].exclusion.bytes = 101;
  assert.throws(() => applyMemoryResidualResults(knownResult, knownManifest, directory), /latest analyzer rule/);
  knownManifest.pages[0].decisions[0].exclusion.bytes = 100;
  knownEvidence.snapshots[0].residual.rules[0].rule_id = 'gc-atom-string';
  knownManifest.pages[0].decisions[0].exclusion.ruleId = 'gc-atom-string';
  writeEvidence(knownEvidence);
  assert.throws(() => applyMemoryResidualResults(knownResult, knownManifest, directory), /engine mode/);
  applyMemoryResidualResults(
    result,
    {
      schemaVersion: 1,
      translations: { 'Analyzer unavailable': { zh: '分析器不可用', en: 'Analyzer unavailable' } },
      pages: [],
      failures: [
        {
          analysisId: 'r1',
          inputDigest: residualInputDigest(result, result.residualAnalyses[0]),
          error: 'Analyzer unavailable',
        },
      ],
    },
    directory,
  );
  assert.equal(result.residualAnalyses[0].status, 'failed');
  assert.equal(result.residualAnalyses[0].reportHtml, undefined);
  assert.deepEqual(Object.keys(result.residualAnalyses[0].translations), ['Analyzer unavailable']);
  assert.equal(result.summary.incompletePageCount, 1);
  console.log(
    'Memory residual checks passed: extraction, sequence tails, reappearance, stale/final evidence, markers, exclusions, failures.',
  );
})()
  .finally(() => fs.rmSync(directory, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
