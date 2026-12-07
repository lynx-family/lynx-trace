// Copyright 2026 The Lynx Authors. All rights reserved.
// Local acquisition/selection integration checks. Pass a trace_processor_shell to exercise the SQL too.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { prepareFrontend, FrontendSourceResolver } = require('../dist/reports/frontend_sources');
const { checkSourcePreparation,checkGeckoPageAssociations } = require('../dist/reports/source_preparation');
const {checkFrontendCoverage}=require('../dist/reports/frontend_coverage');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gecko-sources-'));
const sha = (s) => createHash('sha256').update(s).digest('hex');
const write = (name, data) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  return file;
};
try {
  const tuple = { gecko_channel: 'demo', gecko_bundle: 'cards/activity', res_version: '7631398844076441609' };
  const rawTuple = {...tuple,gecko_bundle:'cards/activity/template.js'};
  const pageWithTuple = {instanceId:7,resourceProcessUpid:3,metadata:rawTuple};
  const acquisition = {...rawTuple,state:'failed',error:{stage:'lookup',message:'Fixture failure'},instances:[{instanceId:7,processUpid:3}]};
  assert.doesNotThrow(()=>checkGeckoPageAssociations([acquisition],[pageWithTuple]));
  for (const change of [{gecko_bundle:'cards/activity'},{res_version:'2'},{gecko_channel:'other'}])
    assert.throws(()=>checkGeckoPageAssociations([{...acquisition,...change}],[pageWithTuple]),/expected.*cards\/activity\/template\.js/);
  assert.doesNotThrow(()=>checkGeckoPageAssociations([acquisition],[pageWithTuple,{instanceId:7,processUpid:4,metadata:tuple}]));
  assert.doesNotThrow(()=>checkGeckoPageAssociations([acquisition],[{...pageWithTuple,metadata:{...rawTuple,gecko_bundle:null}}]));
  if (process.argv[2]) {
    const events = [
      [12, '1', tuple],
      [12, '1', tuple],
      [12, '2', tuple],
      [13, '1', tuple],
      [12, '3', { page_id: '', gecko_channel: 'partial', gecko_bundle: 'a' }],
      [12, '3', { page_id: 'split-page-id', gecko_channel: '', res_version: '42' }],
      [12, '3', { page_id: '' }],
      [12, '4', { gecko_channel: 'partial', gecko_bundle: 'a' }],
      [13, '4', { res_version: '99' }],
      [12, '5', { page_id: 'first', gecko_channel: 'x', gecko_bundle: 'b' }],
      [12, '5', { page_id: 'second', gecko_channel: 'y', res_version: '10' }],
      [12, '6', { gecko_channel: 'x', gecko_bundle: 'b', res_version: '11' }],
      [12, '6', { gecko_channel: 'z' }],
    ].map(([pid, instance_id, data], i) => ({
      pid,
      tid: pid,
      ts: i + 1,
      ph: 'i',
      s: 't',
      name: 'LynxPageMetadata',
      cat: 'lynx',
      args: { instance_id, page_id: 'page', url: 'file://page', ...data },
    }));
    const query = (events, more = []) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            path.join(__dirname, '../dist/cli/index.js'),
            'page-metadata',
            '--path',
            write('events.json', { traceEvents: events }),
            ...more,
          ],
          { encoding: 'utf8', env: { ...process.env, TRACE_PROCESSOR_SHELL_URL: path.resolve(process.argv[2]) } },
        ),
      );
    const ledgerPath=path.join(dir,'gecko-outcomes.json'), rawEvents=[{...events[0],args:{instance_id:7,...rawTuple}}];
    const worklist=query(rawEvents,['--gecko-ledger',ledgerPath]);
    const pending=JSON.parse(fs.readFileSync(ledgerPath));
    assert.deepEqual(pending.resources,[{...rawTuple,instances:worklist.resources[0].instances,state:'pending'}]);
    assert.throws(()=>query(rawEvents,['--gecko-ledger',ledgerPath]),/EEXIST/);
    const out = query(events, [
      '--gecko-channel',
      'demo',
      '--gecko-bundle',
      'cards/activity',
      '--res-version',
      tuple.res_version,
    ]);
    assert.equal(out.events.length, events.length);
    assert.equal(out.instances.length, 8);
    assert.equal(out.resources.length, 3);
    assert.equal(out.resources[0].res_version, tuple.res_version);
    assert.equal(out.resources[0].slice_ids.length, 4);
    assert.equal(out.resources[0].explicit, true);
    assert.deepEqual(out.resources[0].instances, [
      { instanceId: 1, processUpid: out.events[0].upid },
      { instanceId: 2, processUpid: out.events[2].upid },
      { instanceId: 1, processUpid: out.events[3].upid },
    ]);
    const combined = out.resources.find((r) => r.gecko_channel === 'partial');
    const partialEvents = out.events.filter((e) => e.instance_id === '3');
    assert.deepEqual(combined, {
      gecko_channel: 'partial',
      gecko_bundle: 'a',
      res_version: '42',
      slice_ids: partialEvents.slice(0, 2).map((e) => e.slice_id),
      instances: [{ instanceId: 3, processUpid: partialEvents[0].upid }],
    });
    assert.deepEqual(out.instances.find((p) => p.instance_id === '3').missing_fields, []);
    assert.deepEqual(out.instances.find((p) => p.instance_id === '3').metadata, {
      page_id: 'split-page-id',
      gecko_channel: 'partial',
      gecko_bundle: 'a',
      res_version: '42',
    });
    // Two processes reuse instance 4. Neither page has the whole tuple.
    assert.deepEqual(
      out.instances.filter((p) => p.instance_id === '4').map((p) => p.missing_fields),
      [['res_version'], ['gecko_channel', 'gecko_bundle']],
    );
    assert.deepEqual(out.instances.find((p) => p.instance_id === '5').conflicting_fields, ['gecko_channel']);
    assert.equal(out.instances.find((p) => p.instance_id === '5').metadata.page_id, null);
    assert.equal(out.instances.find((p) => p.instance_id === '5').metadata.gecko_channel, null);
    assert.equal(
      out.resources.some((r) => r.res_version === '10' || r.res_version === '99'),
      false,
    );
    assert.deepEqual(out.resources.find((r) => r.res_version === '11').slice_ids, [
      out.events.find((e) => e.instance_id === '6').slice_id,
    ]);
    const old = [{ ...events[0], name: 'UnrelatedEvent' }];
    assert.deepEqual(query(old), { events: [], instances: [], resources: [] });
    assert.deepEqual(
      query(old, [
        '--gecko-channel',
        'demo',
        '--gecko-bundle',
        'cards/activity',
        '--res-version',
        tuple.res_version,
        '--instance-id',
        '7',
      ]).resources,
      [{ ...tuple, slice_ids: [], explicit: true, requested_instance_id: '7', instances: [] }],
    );
    const optOut = { state: 'opted-out', userStatement: 'Run the test without source assistance', reason: 'Fixture' };
    const failure = (resource, message) => ({
      gecko_channel: resource.gecko_channel,
      gecko_bundle: resource.gecko_bundle,
      res_version: resource.res_version,
      instances: resource.instances,
      state: 'failed',
      error: { stage: 'setup', message },
    });
    const failures = [
      failure(combined, 'perf_infra checkout unavailable'),
      failure(out.resources[0], 'Setup blocked lookup'),
    ];
    const preparation = write('preparation.json', {
      version: 1,
      frontend: { state: 'not-provided' },
      lynx: optOut,
      gecko: { resources: failures },
    });
    const traceEvents = [
      ...events,
      ...[3, 4, 5, 7].map((instance_id) => ({
        ...events[0],
        name: 'LynxShell::Create',
        args: { instance_id },
      })),
      { ...events[0], name: 'LynxShell::Create', pid: 13, tid: 13, args: { instance_id: 7 } },
      { ...events[0], args: { instance_id: 7, ...tuple } },
    ];
    const output = path.join(dir, 'memory');
    execFileSync(
      process.execPath,
      [
        path.join(__dirname, '../dist/cli/index.js'),
        '--source-preparation',
        preparation,
        'memory-analysis',
        '--path',
        write('memory.json', { traceEvents }),
        '--output',
        output,
      ],
      { encoding: 'utf8', env: { ...process.env, TRACE_PROCESSOR_SHELL_URL: path.resolve(process.argv[2]) } },
    );
    const dataPath = path.join(output, 'analysis.json');
    const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    const { pages } = data;
    const page = (id) => pages.find((item) => item.instanceId === id);
    assert.equal(page(3).metadata.page_id, 'split-page-id');
    assert.equal(page(3).resourceProcessUpid, partialEvents[0].upid);
    assert.equal(page(4).metadata.gecko_bundle, 'a');
    assert.equal(page(4).metadata.res_version, undefined, 'Do not fill from another process');
    assert.equal(page(7).metadata, undefined, 'Do not attribute metadata without a unique process');
    assert.deepEqual(data.sourcePreparation.gecko.resources, failures);
    const offline = path.join(dir, 'offline');
    execFileSync(process.execPath, [
      path.join(__dirname, '../dist/cli/index.js'),
      'memory-report',
      '--data',
      dataPath,
      '--output',
      offline,
    ]);
    for (const folder of [output, offline]) {
      const report = fs.readFileSync(path.join(folder, 'report.html'), 'utf8');
      assert.match(report, /<th scope="row">3<\/th>[\s\S]*?setup: perf_infra checkout unavailable<\/div>/);
      assert.match(report, /<details id="page-instance-3"[\s\S]*?setup: perf_infra checkout unavailable<\/div>/);
    }
  }
  const url = 'file://shared/app-service.js';
  const heap = JSON.stringify({
    snapshot: {
      node_count: 2,
      meta: { node_fields: ['type', 'id'], location_fields: ['object_index', 'script_id', 'source_offset'] },
    },
    strings: [url],
    locations: [0, 4, 0, 2, 5, 0],
    primjs_sources: { version: 1, fields: ['script_id', 'name'], scripts: [4, 0, 5, 0] },
  });
  const script = write('a/app-service.js', 'function first(){}');
  const other = write('b/app-service.js', 'function other(){}');
  const proof = {
    status: 'matched',
    confidence: 'high',
    snapshot_sha256: sha(heap),
    generated_sha256: sha(fs.readFileSync(script)),
    filename: url,
    script_id: 4,
  };
  const file = write('check.json', proof);
  const config = {
    version: 1,
    projects: [
      { id: 'release-A', root: dir, artifactFiles: [{ script, snapshotChecks: [] }] },
      { id: 'release-B', root: dir, artifactFiles: [{ script: other, snapshotChecks: [] }] },
    ],
  };
  let frontend = prepareFrontend(config, dir);
  const resolve = (manifest) => new FrontendSourceResolver(manifest, path.join(dir, 'cache.json'));
  assert.equal(resolve(frontend).snapshot(heap, 7).bindings[4].selected, undefined);
  config.projects[0].artifactFiles[0].snapshotChecks.push({ instanceId: 7, preflight: file });
  frontend = prepareFrontend(config, dir);
  const resolver = resolve(frontend);
  assert.equal(resolver.snapshot(heap, 7).nodes[0].projectId, 'release-A');
  assert.equal(resolver.snapshot(heap, 7).nodes[1].projectId, undefined); // identical URL, different script ID
  resolver.save();
  for (const [data, id] of [
    [heap, 8],
    [heap, undefined],
    [heap + '\n', 7],
  ]) {
    assert.equal(resolve(frontend).snapshot(data, id).nodes[0].projectId, undefined);
  }
  const template = 'template file';
  const resource = {
    ...tuple,
    state: 'partial',
    projectId: 'release-A',
    instances: [
      { instanceId: 7, processUpid: 3 },
      { instanceId: 8, processUpid: 3 },
    ],
    artifacts: [
      { kind: 'template', path: 'template.js', sizeBytes: Buffer.byteLength(template), sha256: sha(template) },
      {
        kind: 'javascript',
        path: 'app-service.js',
        sizeBytes: fs.statSync(script).size,
        sha256: proof.generated_sha256,
      },
    ],
    sourceMapFailures: [
      {
        jsPath: 'app-service.js',
        gecko: { status: 'missing_release' },
        scm: { stage: 'download', repo: 'a/project', version: '1.0.0.7', message: 'HTTP 403' },
      },
    ],
  };
  const ledger = {
    version: 1,
    frontend: { state: 'prepared', manifestDigest: frontend.digest },
    lynx: { state: 'opted-out', userStatement: 'test without runtime', reason: 'fixture' },
    gecko: { region: 'cn', resources: [resource, { ...tuple, res_version: '2', state: 'pending' }] },
  };
  // Two deliveries of identical bytes remain two inventory and snapshot identities.
  {
    const templateFile = write('same/template.js', template);
    const twin = write('twin/app-service.js', fs.readFileSync(script, 'utf8'));
    const mapText = JSON.stringify({version:3, sources:['node_modules/@test/rpc/dist/bridge.js'],
      names:[], sourcesContent:['const hybridCallback = (res) => {};'], mappings:'AAAA,AAAC'});
    const mapFile = write('twin/paired.map', mapText);
    const files = resource.artifacts.map((a,i) => ({...a,localFile:i===0?templateFile:script}));
    const owner = {...resource,artifacts:files};
    const donor = {...resource,projectId:'release-twin',res_version:'20',artifacts:[
      files[0], {...files[1],localFile:twin},
      {kind:'sourcemap',path:'paired.map',jsPath:'app-service.js',sha256:sha(mapText),sizeBytes:Buffer.byteLength(mapText),localFile:mapFile},
    ]};
    const prepare = (...peers) => prepareFrontend(config, dir, {region:'cn',resources:[owner,...peers]});
    const paired = prepare(donor);
    const location = resolve(paired).snapshot(heap,7).nodes[0];
    assert.equal(paired.artifacts[0].mapFromResVersion,'20');
    assert.equal(location.projectId,'release-A');
    assert.equal(location.line,1);
    assert.equal(location.column,undefined);
    assert.equal(location.embeddedSource,true);
    assert.equal(location.url,undefined);
    assert.match(location.snippet,/hybridCallback/);
    assert.equal(resolve(paired).snapshot(heap,8).nodes[0].file,undefined);
    const unchanged = structuredClone(donor);
    unchanged.artifacts[1].path='other/app-service.js';
    for(const peer of [unchanged,{...donor,gecko_channel:'other'},{...donor,gecko_bundle:'other'}])
      assert.equal(prepare(peer).artifacts[0].map,undefined);
    const mismatch = structuredClone(donor);
    mismatch.artifacts[0].sha256=sha('another template');
    assert.equal(prepare(mismatch).artifacts[0].map,undefined);
    const fork = structuredClone(donor);
    fork.res_version='21';
    fork.artifacts[2].sha256=sha('different map');
    assert.equal(prepare(donor,fork).artifacts[0].map,undefined);
    fs.appendFileSync(twin,'//different bytes');
    assert.equal(prepare(donor).artifacts[0].map,undefined);
  }
  const verify = () => checkSourcePreparation(ledger, 'analysis', { frontend });
  assert.throws(verify, /finish the acquisition or record its failure/);
  const failed = { ...tuple, res_version: '2', state: 'failed', instances: [{ instanceId: 9, processUpid: 3 }] };
  ledger.gecko.resources[1] = failed;
  assert.throws(verify, /record the failing step and actual error/);
  failed.error = { stage: 'download', message: 'HTTP 503 for app-service.js', attemptedRegions: ['cn'] };
  assert.deepEqual(verify().gecko.resources, [resource, failed]);
  ledger.gecko.resources[0] = { ...resource, state: 'prepared' };
  assert.throws(verify, /verified SourceMap or a recorded SCM fallback failure/);
  ledger.gecko.resources[0] = { ...resource, sourceMapFailures: [] };
  assert.throws(verify, /partial acquisition requires SourceMap failures/);
  ledger.gecko.resources[0] = {
    ...resource,
    sourceMapFailures: [{ ...resource.sourceMapFailures[0], scm: undefined }],
  };
  assert.throws(verify, /record the Gecko status and exact SCM fallback failure/);
  ledger.gecko.resources[0] = resource;
  const inventory = resource.artifacts;
  resource.artifacts = [];
  assert.throws(verify, /downloaded artifact inventory/);
  resource.artifacts = inventory;
  const saved = {
    sourcePreparation: structuredClone(ledger),
    snapshots: [],
    frontendSources: { projects: frontend.projects, artifacts: frontend.artifacts, snapshots: {} },
  };
  saved.sourcePreparation.frontend.binding = {
    state: 'limited',
    limitation: 'no-snapshots',
    snapshotSha256s: [],
    reason: 'No exported snapshots',
  };
  const offline = () => checkSourcePreparation(saved.sourcePreparation, 'report', {}, saved);
  // A complete list of reviewed hashes must not hide missing script checks in
  // an earlier capture or a page excluded from the leak write-up.
  {
    const s1={instanceId:7,integrity:'complete',sha256:sha('early'),sliceId:1,snapshotId:'early'};
    const s2={...s1,sha256:sha('late'),sliceId:2,snapshotId:'late'};
    const s3={...s1,instanceId:8,sha256:sha('other'),sliceId:3,snapshotId:'other'};
    const snapshots=[s1,s2,s3], ids=[5,2,4], projectId='release-A';
    const capture=(s,i)=>[s.snapshotId,{sha256:s.sha256,locations:{bindings:{[ids[i]]:{script:url},9:{script:'file://unused.js'}},
      nodes:Object.fromEntries((i===2?[0]:[0,14,29]).map((offset,j)=>[j,{scriptId:ids[i],offset}]))}}];
    const r={snapshots,pages:[{instanceId:7,processUpid:3},{instanceId:8,processUpid:3}],frontendSources:{snapshots:Object.fromEntries(snapshots.map(capture))}};
    const bind=(s,id)=>({instanceId:s.instanceId,sha256:s.sha256,scriptId:id,filename:url});
    const artifact={projectId,script,scriptSha256:proof.generated_sha256,snapshotBindings:[bind(s2,2)]};
    const inventory={projects:frontend.projects,artifacts:[artifact]};
    const l=structuredClone(saved.sourcePreparation);
    l.frontend.binding.snapshotSha256s=snapshots.map(s=>s.sha256);
    assert.throws(()=>checkFrontendCoverage(r,l,inventory),/slice 1, script 5/);
    artifact.snapshotBindings.push(bind(s1,2)); // Copying the later capture's script ID is not a proof.
    assert.throws(()=>checkFrontendCoverage(r,l,inventory),/slice 1, script 5/);
    artifact.snapshotBindings.push(bind(s1,5));
    assert.throws(()=>checkFrontendCoverage(r,l,inventory),/slice 3, script 4/);
    const negative={instanceId:8,snapshotSha256:s3.sha256,scriptId:4,filename:url,projectId,generatedSha256:proof.generated_sha256,
      failure:'insufficient-evidence',matched:1,mismatched:0,minPositionsWithoutNames:10,reason:'One distinct definition; no corroborating witness.'};
    l.frontend.binding.unboundScripts=[negative];
    assert.doesNotThrow(()=>checkFrontendCoverage(r,l,inventory));
    negative.generatedSha256=sha('different bytes');
    assert.throws(()=>checkFrontendCoverage(r,l,inventory),/slice 3/);
    negative.generatedSha256=proof.generated_sha256;negative.matched=0;
    assert.throws(()=>checkFrontendCoverage(r,l,inventory),/slice 3/);
    delete r.frontendSources.snapshots.other.locations.bindings;
    r.frontendSources.snapshots.other.locations.nodes={};  // No object location to bind.
    assert.doesNotThrow(()=>checkFrontendCoverage(r,l,inventory));
  }
  assert.deepEqual(offline().gecko.resources, [resource, failed]);
  saved.pages=[pageWithTuple];
  assert.throws(offline,/does not match instance 7/);
  saved.sourcePreparation.gecko.resources[0].gecko_bundle=rawTuple.gecko_bundle;
  assert.doesNotThrow(offline);
  delete saved.pages;
  saved.sourcePreparation.gecko.resources[0].state = 'prepared';
  delete saved.sourcePreparation.gecko.resources[0].sourceMapFailures;
  assert.equal(offline().gecko.resources[0].state, 'prepared', 'Legacy saved JS-only acquisition still rerenders');
  delete saved.sourcePreparation.gecko.resources[0].instances;
  delete saved.sourcePreparation.gecko.resources[0].artifacts;
  assert.equal(offline().gecko.resources[0].state, 'prepared', 'Allow offline rerenders of legacy source records');
  write('check.json', { ...proof, status: 'unresolved' });
  assert.throws(() => prepareFrontend(config, dir), /Invalid or stale snapshot preflight/);
  write('check.json', { ...proof, generated_sha256: sha('different bytes') });
  assert.throws(() => prepareFrontend(config, dir), /Invalid or stale snapshot preflight/);
  const cross = {
    target_instance_id: 7,
    trace_sha256: sha('trace'),
    witness_snapshot_sha256: sha('another heap'),
    witness_script_id: 9,
    shared_definitions: [
      { node_id: 11, source_offset: 0 },
      { node_id: 13, source_offset: 10 },
      { node_id: 15, source_offset: 20 },
    ],
  };
  write('check.json', { ...proof, cross_snapshot: cross });
  frontend = prepareFrontend(config, dir);
  assert.equal(frontend.artifacts[0].snapshotBindings[0].crossSnapshot.witnessSha256, cross.witness_snapshot_sha256);
  const corroborated = resolve(frontend);
  assert.equal(corroborated.snapshot(heap, 7, cross.trace_sha256).nodes[0].projectId, 'release-A');
  assert.equal(corroborated.snapshot(heap, 7, cross.trace_sha256).nodes[1].projectId, undefined);
  for (const traceHash of [undefined, sha('different trace')]) {
    assert.equal(corroborated.snapshot(heap, 7, traceHash).nodes[0].projectId, undefined);
  }
  for (const invalid of [
    { target_instance_id: 8 },
    { witness_snapshot_sha256: proof.snapshot_sha256 },
    { shared_definitions: [cross.shared_definitions[0], ...cross.shared_definitions.slice(0, 2)] },
    { shared_definitions: cross.shared_definitions.map((item) => ({ ...item, node_id: 11 })) },
  ]) {
    write('check.json', { ...proof, cross_snapshot: { ...cross, ...invalid } });
    assert.throws(() => prepareFrontend(config, dir), /Invalid cross-snapshot preflight/);
  }
  console.log(
    'Passed: scoped frontend bindings, stale and cross-snapshot proofs, resource-local decisions' +
      (process.argv[2] ? ', page metadata SQL and explicit inputs.' : '.'),
  );
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
