// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
// Exercise preparation, resolution, packaging and offline rendering without a Trace processor.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { SourceMapGenerator } = require('source-map-js');
const { prepareFrontend, FrontendSourceResolver } = require('../dist/reports/frontend_sources');
const { generateMemoryAnalysisArtifacts } = require('../dist/reports/memory_analysis_artifacts');
const { generateMemoryAnalysisReport } = require('../dist/reports/memory_analysis_report');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'source-inventory-report-'));
const root = path.join(directory, 'project');
const output = path.join(root, 'dist');
const cache = path.join(directory, 'cache.json');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const count = (text, marker) => text.split(marker).length - 1;
const section = (html) =>
  html.slice(html.indexOf('<section id="snapshots">'), html.indexOf('<h3 id="snapshot-inventory">'));
const pageResources = (html) =>
  html.slice(html.indexOf('<h3 id="page-resource-metadata">'), html.indexOf('<h3 id="source-origins">'));

async function main() {
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(path.join(root, 'src'));
  const original = 'export function first() {}\n';
  fs.writeFileSync(path.join(root, 'src/app.ts'), original);
  const script = 'function first(){}\nfunction second(){}\n';
  const map = new SourceMapGenerator({ file: 'app.js' });
  map.addMapping({ generated: { line: 1, column: 0 }, source: '../src/app.ts', original: { line: 1, column: 0 } });
  map.addMapping({ generated: { line: 2, column: 0 } });
  map.setSourceContent('../src/app.ts', original);
  for (const name of ['app', 'unused']) {
    fs.writeFileSync(path.join(output, `${name}.js`), script);
    fs.writeFileSync(path.join(output, `${name}.js.map`), map.toString());
  }
  const project = { id: 'page<script>', root, origin: { kind: 'local' } };
  const manifest = prepareFrontend(
    {
      version: 1,
      projects: [
        project,
        { id: 'skipped', root: '', abandoned: { reason: 'Explicit fixture opt-out <reason>', userConfirmed: true } },
      ],
    },
    directory,
  );
  const heap = {
    snapshot: {
      node_count: 4,
      meta: {
        node_fields: ['type', 'name', 'id'],
        location_fields: ['object_index', 'script_id', 'source_offset'],
      },
    },
    strings: ['Function', 'file://view/app.js', 'file://view/missing<script>.js'],
    nodes: [0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0, 4],
    locations: [0, 1, 0, 3, 1, script.indexOf('function second'), 6, 1, 10000, 9, 3, 0],
    primjs_sources: { version: 1, fields: ['script_id', 'name'], scripts: [1, 1, 2, 1, 3, 2] },
  };
  const resolver = new FrontendSourceResolver(manifest, cache);
  const resolved = resolver.snapshot(JSON.stringify(heap));
  assert.deepEqual(Object.keys(resolved.bindings), ['1', '2', '3']);
  assert.equal(resolved.bindings[1].selected.projectId, project.id);
  assert.equal(resolved.bindings[2].selected, undefined, 'Unused script-table entries are unchecked');
  assert.equal(resolved.bindings[2].candidates.length, 1);
  assert.deepEqual(resolved.bindings[3].candidates, []);
  const noLocations = structuredClone(heap);
  delete noLocations.locations;
  delete noLocations.snapshot.meta.location_fields;
  assert.equal(Object.keys(resolver.snapshot(JSON.stringify(noLocations)).bindings).length, 3);
  const unnamed = structuredClone(heap);
  delete unnamed.primjs_sources;
  assert.equal(resolver.snapshot(JSON.stringify(unnamed)).bindings[1].script, 'script_id:1');
  const ambiguous = prepareFrontend({ version: 1, projects: [project, { ...project, id: 'second' }] }, directory);
  const ambiguousLocations = new FrontendSourceResolver(ambiguous, cache).snapshot(JSON.stringify(heap));
  assert.equal(ambiguousLocations.bindings[1].candidates.length, 2);
  assert.equal(ambiguousLocations.bindings[1].selected, undefined);
  assert.match(ambiguousLocations.nodes[0].error, /Ambiguous/);

  const content = JSON.stringify(heap);
  fs.writeFileSync(path.join(directory, 'input.heapsnapshot'), content);
  fs.writeFileSync(path.join(directory, 'input.pftrace'), 'Synthetic report packaging fixture');
  const page = {
    url: '',
    realCreateTsMs: 0,
    classification: 'independent',
    selected: false,
    analysis: { notes: [], trends: [], trendCharts: [] },
  };
  const release = { gecko_channel: 'mobile', gecko_bundle: 'cards/home', res_version: '7631398844076441609' };
  const download = (kind, name, bytes, savedBytes = bytes) => {
    const localFile = path.join(root, 'downloaded', name);
    fs.mkdirSync(path.dirname(localFile), { recursive: true });
    if (savedBytes !== null) fs.writeFileSync(localFile, savedBytes);
    return { kind, path: name, sizeBytes: Buffer.byteLength(bytes), sha256: hash(bytes), localFile };
  };
  const result = {
    schemaVersion: 4,
    valid: true,
    options: {},
    trace: { startTsMs: 0, endTsMs: 1, memoryTraceEnabled: true, processUpids: [] },
    pages: [
      { ...page, instanceId: -1, processUpid: 7, realCreateTsMs: 0 },
      { ...page, instanceId: 2, processUpid: 7, realCreateTsMs: 1 },
      { ...page, instanceId: 3, resourceProcessUpid: 7, realCreateTsMs: 2 },
      { ...page, instanceId: 4, processUpid: 7, realCreateTsMs: 3 },
      { ...page, instanceId: 5, processUpid: 8, realCreateTsMs: 4, metadata: { ...release, page_id: 'home' } },
      { ...page, instanceId: 6, processUpid: 7, realCreateTsMs: 5, metadata: { ...release, page_id: 'details' } },
      { ...page, instanceId: 7, processUpid: 7, realCreateTsMs: 6, metadata: { ...release, page_id: 'details' } },
      { ...page, instanceId: 8, processUpid: 7, realCreateTsMs: 7, metadata: { ...release, res_version: '2' } },
      { ...page, instanceId: 9, processUpid: 7, realCreateTsMs: 8, metadata: { ...release, gecko_bundle: 'cards/Home' } },
      {
        ...page,
        instanceId: 1,
        processUpid: 7,
        selected: true,
        metadata: {
          page_id: 'home<script>',
          gecko_channel: 'mobile',
          gecko_bundle: null,
          res_version: '7631398844076441609',
        },
      },
    ],
    sourcePreparation: {
      version: 1,
      gecko: {
        region: 'row',
        resources: [
          {
            ...release,
            state: 'partial',
            projectId: project.id,
            instances: [
              { instanceId: 1, processUpid: 7 },
              { instanceId: 3, processUpid: 7 },
              { instanceId: 5, processUpid: 7 },
              { instanceId: 6, processUpid: 7 },
              { instanceId: 7, processUpid: 7 },
              { instanceId: 9, processUpid: 7 },
            ],
            artifacts: [
              download('template', 'template.js', 'template'),
              download('javascript', 'pages/<entry>/app.js', script),
              download('sourcemap', 'pages/<entry>/app.js.map', map.toString()),
              download('javascript', 'wrong.js', 'correct', 'changed'),
              download('javascript', 'missing.js', 'missing', null),
            ],
            sourceMapFailures: [
              {
                jsPath: 'wrong.js',
                gecko: { status: 'not_found', releaseId: 'exact-version' },
                scm: { stage: 'download', repo: 'foo/bar', version: 'exact-version', message: 'HTTP 403 <forbidden>' },
              },
              {
                jsPath: 'missing.js',
                gecko: { status: 'missing_release' },
                scm: { stage: 'download', repo: 'foo/bar', version: 'exact-version', message: 'HTTP 403 <forbidden>' },
              },
            ],
          },
          {
            ...release,
            res_version: '2',
            state: 'failed',
            instances: [
              { instanceId: 2, processUpid: 7 },
              { instanceId: 8, processUpid: 7 },
            ],
            error: { stage: 'download', message: 'HTTP 503 <response>', attemptedRegions: ['row'] },
          },
          {
            ...release,
            res_version: '3',
            state: 'failed',
            instances: [{ instanceId: 4, processUpid: 8 }],
            error: { stage: 'lookup', message: 'Unrelated process error' },
          },
        ],
      },
    },
    vms: [],
    mtsPoolGrowthEvents: [],
    sharedBtsSlotCharts: [],
    sharedBtsVmAnalyses: [],
    residualAnalyses: [],
    issues: [],
    warnings: [],
    snapshots: [
      {
        sliceId: 1,
        snapshotId: 's1',
        vmId: 'vm',
        index: 1,
        captureTsMs: 0,
        instanceId: 1,
        kind: 'manual',
        integrity: 'complete',
        chunkCount: 1,
        memory: {},
        outputPath: 'input.heapsnapshot',
        sha256: hash(content),
      },
    ],
    summary: {
      pageCount: 9,
      analyzedPageCount: 1,
      vmCount: 1,
      snapshotCount: 1,
      issueCount: 0,
      confirmedLeakPageCount: 0,
      suspectedPageCount: 0,
      incompletePageCount: 0,
      conclusion: 'Fixture',
    },
  };
  const first = path.join(directory, 'first');
  await generateMemoryAnalysisArtifacts(result, first, {
    tracePath: path.join(directory, 'input.pftrace'),
    baseDirectory: directory,
    frontend: manifest,
  });
  assert.equal(result.frontendSources.artifacts.length, 2);
  assert.equal(result.frontendSources.artifacts[0].sources, undefined, 'Full maps and sources are not copied');
  assert.equal(result.frontendSources.artifacts[0].sourceFileCount, 1);
  assert.equal(result.frontendSources.projects[0].root, fs.realpathSync(root));
  assert.equal(result.frontendSources.projects[1].abandoned.userConfirmed, true);
  const html = fs.readFileSync(path.join(first, 'report.html'), 'utf8');
  const table = section(html);
  const {startAnalysis,finishAnalysis} = require('../dist/reports/analysis_run');
  assert.match(html, /class="subtitle analysis-run"[^]*?未记录/);
  const timed={...result,analysisRun:startAnalysis('2026-01-02T15:04:05+08:00')};
  const step = (id,label,start,end) => ({id,label,startedAt:`2026-01-02T15:04:${start}+08:00`,
    endedAt:`2026-01-02T15:04:${end}+08:00`,status:'ok'});
  timed.analysisRun.steps = [step('a','构建 <core>','05','20'),step('b','并行获取 JS','10','25')];
  finishAnalysis(timed,'test-model<one>','2026-01-02T15:09:12+08:00');
  finishAnalysis(timed,'different-model','2026-01-03T15:04:05+08:00');
  const replay=fs.readFileSync(generateMemoryAnalysisReport(timed,path.join(directory,'timed.html')),'utf8');
  assert.match(replay,/<\/h1>[^]*?class="subtitle analysis-run"[^]*?2026-01-02 15:04:05[^]*?5 分 7 秒[^]*?test-model&lt;one&gt;/);
  assert.ok(!replay.includes('different-model'));
  assert.match(html, /未记录步骤耗时/);
  assert.ok(replay.indexOf('<details id="step-timings">') > replay.indexOf('<section id="conclusion"'));
  assert.match(replay,/已记录时段 20\.000s；未覆盖 4m 47\.000s/);
  assert.match(replay,/构建 &lt;core&gt;/);
  assert.throws(()=>finishAnalysis({analysisRun:startAnalysis(timed.analysisRun.startedAt)},'test-model','2020-01-01T00:00:00Z'),/precedes/);
  assert.equal(count(table, 'data-source-artifact'), 2);
  assert.equal(count(table, 'data-source-project'), 1);
  assert.equal(count(table, 'data-source-binding'), 0);
  assert.equal(count(table, 'data-source-artifact class="source-bound"'), 1);
  assert.equal(count(table, 'data-source-artifact class="source-unbound"'), 1);
  assert.equal(count(table, 'data-source-project class="source-unbound"'), 1);
  assert.ok(!html.includes('各快照脚本的绑定与可用性'));
  assert.ok(!html.includes('id="source-bindings"'));
  for (const text of [
    '已在 1 份快照中绑定 1 个脚本 ID',
    '绑定快照的 instance_id（1 个）</span>: <code>1</code>',
    '已提供，未引用',
    '已跳过（用户同意）',
    'page&lt;script&gt;',
    'Explicit fixture opt-out &lt;reason&gt;',
  ]) {
    assert.ok(table.includes(text), text);
  }
  assert.ok(!html.slice(html.indexOf('<header>'), html.indexOf('</header>')).includes('source-inventory'));
  assert.ok(html.includes('data-snapshot-viewer'));
  assert.ok(table.includes('data-en="Bound 1 script ID across 1 snapshot"'));
  for (const id of ['page-resource-metadata', 'source-origins', 'snapshot-inventory']) {
    assert.ok(html.includes(`<h3 id="${id}">`));
    assert.ok(html.includes(`data-report-target="${id}"`));
  }
  const resources = pageResources(html);
  assert.match(resources, /<h3 id="page-resource-metadata">.*页面资源元信息/);
  assert.doesNotMatch(resources, /<th scope="row">-1<\/th>/);
  assert.match(resources, /<th scope="row">1<\/th>.*home&lt;script&gt;.*metadata-conflict.*7631398844076441609/);
  assert.match(resources, /<th scope="row">2<\/th><td><span class="badge metadata-missing">.*data-en="Missing"/);
  const cards = html.slice(html.indexOf('<section id="page-analysis"'), html.indexOf('<section id="mts-pool"'));
  assert.match(cards, /gecko_bundle<\/span><\/th><td><span class="badge metadata-conflict">/);
  assert.match(cards, /page_id<\/span><\/th><td><span class="badge metadata-missing">/);
  assert.ok(cards.includes('7631398844076441609'));
  assert.match(cards, /Gecko 产物获取结果<\/span><\/th>/);
  assert.match(resources, /Gecko 产物获取结果<\/span><\/th>/);
  const pageResult = (html, start, end) => html.slice(html.indexOf(start)).split(end, 1)[0];
  for (const [id, indicators] of [
    [1, ['部分获取成功', 'template.js', 'pages/&lt;entry&gt;/app.js', 'pages/&lt;entry&gt;/app.js.map']],
    [2, ['获取失败，已跳过', 'download (ROW): HTTP 503 &lt;response&gt;']],
    [3, ['部分获取成功', 'template.js', 'pages/&lt;entry&gt;/app.js', 'pages/&lt;entry&gt;/app.js.map']],
    [4, ['未记录获取结果']],
  ]) {
    for (const entry of [
      pageResult(resources, `<th scope="row">${id}</th>`, '</tr>'),
      pageResult(cards, `<details id="page-instance-${id}"`, '</table>'),
    ]) {
      for (const indicator of indicators) assert.ok(entry.includes(indicator), `instance ${id}: ${indicator}`);
      assert.ok(!entry.includes('Unrelated process error'));
    }
  }
  const sharedRelease = pageResult(resources, '<th scope="row">5, 6, 7</th>', '</tr>');
  assert.match(sharedRelease, /home<\/code> <small>\(instance_id: 5\)<\/small>/);
  assert.match(sharedRelease, /details<\/code> <small>\(instance_id: 6, 7\)<\/small>/);
  assert.equal(count(sharedRelease, '<div class="gecko-result">'), 1);
  assert.equal(count(sharedRelease, ' download="app.js"'), 1);
  assert.match(sharedRelease, /badge gecko-partial/);
  assert.match(sharedRelease, /gecko-map-failure[\s\S]*not_found[\s\S]*foo\/bar@exact-version[\s\S]*HTTP 403 &lt;forbidden&gt;/);
  assert.match(sharedRelease, /gecko-map-failure[\s\S]*missing_release/);
  assert.doesNotMatch(resources, /<th scope="row">[567]<\/th>/);
  assert.match(pageResult(resources, '<th scope="row">8</th>', '</tr>'), /获取失败，已跳过/);
  const differentBundle = pageResult(resources, '<th scope="row">9</th>', '</tr>');
  assert.match(differentBundle, /cards\/Home.*未记录获取结果/);
  assert.match(pageResult(cards, '<details id="page-instance-5"', '</table>'), /未记录获取结果/);
  assert.match(pageResult(cards, '<details id="page-instance-6"', '</table>'), /部分获取成功[\s\S]*HTTP 403 &lt;forbidden&gt;/);
  const firstRelease = result.sourcePreparation.gecko.resources[0];
  for (const asset of firstRelease.artifacts) {
    assert.equal(asset.localFile, undefined);
    const expected = `gecko-artifacts/${asset.sha256}/${path.posix.basename(asset.path)}.bin`;
    const file = result.artifacts.geckoDownloads[expected];
    if (asset.path === 'wrong.js' || asset.path === 'missing.js') {
      assert.equal(file, undefined);
      assert.ok(!resources.includes(`href="${expected}"`));
    } else {
      assert.ok(resources.includes(`href="${expected}" download="${path.posix.basename(asset.path)}"`));
      assert.equal(hash(fs.readFileSync(path.join(first, file))), asset.sha256);
    }
  }
  assert.ok(resources.includes('报告未包含下载文件'));

  // Multiple script IDs and captures may refer to one page, and VM-only captures have no page ID.
  const bindingCounts = structuredClone(result);
  const savedBinding = bindingCounts.frontendSources.snapshots.s1;
  savedBinding.locations.bindings[2].selected = savedBinding.locations.bindings[1].selected;
  for (const [snapshotId, instanceId] of [['s2', 3], ['s3', 3], ['s4', undefined]]) {
    bindingCounts.snapshots.push({ ...result.snapshots[0], snapshotId, instanceId });
    bindingCounts.frontendSources.snapshots[snapshotId] = result.frontendSources.snapshots.s1;
  }
  const countsHtml = fs.readFileSync(
    generateMemoryAnalysisReport(bindingCounts, path.join(directory, 'binding-counts.html')),
    'utf8',
  );
  assert.match(section(countsHtml), /已在 4 份快照中绑定 5 个脚本 ID/);
  assert.match(section(countsHtml), /绑定快照的 instance_id（2 个）<\/span>: <code>1, 3<\/code>/);

  const failedBindings = structuredClone(result);
  failedBindings.frontendSources.snapshots.s1.locations = ambiguousLocations;
  const failedHtml = fs.readFileSync(
    generateMemoryAnalysisReport(failedBindings, path.join(directory, 'ambiguous.html')),
    'utf8',
  );
  assert.ok(section(failedHtml).includes('未绑定'));
  assert.equal(count(section(failedHtml), 'data-source-artifact class="source-bound"'), 0);
  assert.equal(count(section(failedHtml), 'data-source-artifact class="source-unbound"'), 2);

  // Persist separate acquisition provenance and render a mapless artifact honestly.
  const external = path.join(directory, 'download');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'app.js'), script);
  const supplied = prepareFrontend(
    {
      version: 1,
      projects: [
        {
          ...project,
          artifactFiles: [{ script: path.join(external, 'app.js') }],
          artifactOrigin: { kind: 'url', locator: 'https://example.test/build.js?name=<artifact>' },
        },
      ],
    },
    directory,
  );
  const suppliedResult = structuredClone(result);
  suppliedResult.snapshots[0].outputPath = 'input.heapsnapshot';
  await generateMemoryAnalysisArtifacts(suppliedResult, path.join(directory, 'supplied'), {
    tracePath: path.join(directory, 'input.pftrace'),
    baseDirectory: directory,
    frontend: supplied,
  });
  assert.equal(suppliedResult.frontendSources.projects[0].artifactOrigin.kind, 'url');
  const suppliedHtml = fs.readFileSync(path.join(directory, 'supplied/report.html'), 'utf8');
  assert.ok(section(suppliedHtml).includes('仅生成 JS；未提供 sourcemap'));
  assert.ok(section(suppliedHtml).includes('build.js?name=&lt;artifact&gt;'));
  const suppliedNode = suppliedResult.frontendSources.snapshots.s1.locations.nodes[0];
  assert.ok(suppliedNode.generatedUrl);
  assert.equal(suppliedNode.url, undefined);

  // Moving the checkout proves rerendering uses saved evidence, not current source files.
  fs.renameSync(root, `${root}-offline`);
  const second = path.join(directory, 'second');
  const saved = JSON.parse(fs.readFileSync(path.join(first, 'analysis.json'), 'utf8'));
  assert.deepEqual(saved.sourcePreparation.gecko, result.sourcePreparation.gecko);
  await generateMemoryAnalysisArtifacts(saved, second, { baseDirectory: first });
  assert.equal(section(fs.readFileSync(path.join(second, 'report.html'), 'utf8')), table);
  for (const file of Object.values(saved.artifacts.geckoDownloads)) {
    assert.equal(hash(fs.readFileSync(path.join(second, file))), path.basename(path.dirname(file)));
  }
  const legacy = structuredClone(result);
  delete legacy.frontendSources.artifacts;
  delete legacy.frontendSources.snapshots.s1.locations.bindings;
  const legacyHtml = fs.readFileSync(generateMemoryAnalysisReport(legacy, path.join(directory, 'legacy.html')), 'utf8');
  assert.ok(section(legacyHtml).includes('旧分析数据未保存完整产物清单'));
  assert.ok(section(legacyHtml).includes('产物清单未保存'));
  const noSources = structuredClone(result);
  delete noSources.frontendSources;
  const noSourcesHtml = fs.readFileSync(
    generateMemoryAnalysisReport(noSources, path.join(directory, 'no-sources.html')),
    'utf8',
  );
  assert.ok(noSourcesHtml.includes('未提供源码绑定资料'));
  assert.ok(noSourcesHtml.includes('快照清单'));
  result.frontendSources.snapshots.s1.sha256 = 'stale';
  await generateMemoryAnalysisArtifacts(result, path.join(directory, 'stale'), { baseDirectory: second });
  assert.equal(result.frontendSources.snapshots.s1, undefined, 'Stale source evidence is not displayed');
  console.log(
    'Page metadata, single source table, binding styles, navigation, escaping and offline report checks passed.',
  );
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(directory, { recursive: true, force: true }));
