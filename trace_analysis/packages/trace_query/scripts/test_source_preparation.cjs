// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
// CLI checkpoint regression: no network; optional local Trace exercises offline rerender.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { prepareFrontend } = require('../dist/reports/frontend_sources');
const { checkSourcePreparation, discardOptedOutSources } = require('../dist/reports/source_preparation');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'source-preparation-'));
const cli = path.resolve(process.env.TRACE_QUERY_CLI || path.join(__dirname, '../dist/cli/index.js'));
const write = (name, value) => {
  const file = path.join(directory, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
};
let checks = 0;
const run = (args, expected, realTrace = false) => {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', maxBuffer: 20 * 1024 * 1024,
    // Negative cases stop before launching a processor and must never download one.
    env: realTrace ? process.env : { ...process.env, TRACE_PROCESSOR_SHELL_URL: process.execPath },
  });
  const text = result.stdout + result.stderr;
  if (expected) {
    assert.notEqual(result.status, 0, text);
    assert.match(text, expected);
  } else assert.equal(result.status, 0, text);
  checks++;
  return result;
};
const optOut = { state: 'opted-out', reason: 'Synthetic fixture excludes runtime', userStatement: 'Test without runtime sources' };
const base = { version: 1, frontend: { state: 'not-provided' }, lynx: optOut };
try {
  // Allocate real, separate run directories without touching a source repository or a report.
  const invocation = fs.realpathSync(directory);
  const systemTemp = fs.mkdtempSync(path.join(invocation, 'temporary-'));
  const workspace = path.join(invocation, 'work space');
  const plan = (...args) => {
    const proc = spawnSync(process.execPath, [cli, 'memory-paths', ...args], {
      cwd: invocation, encoding: 'utf8', env: { ...process.env, TMPDIR: systemTemp, TMP: systemTemp, TEMP: systemTemp },
    });
    assert.equal(proc.status, 0, proc.stderr);
    const paths = JSON.parse(proc.stdout);
    assert.equal(path.dirname(paths.tempDir), paths.workDir);
    assert.ok(fs.statSync(paths.tempDir).isDirectory());
    return paths;
  };
  const onlyWork = plan('--workspace', 'work space');
  const clock = JSON.parse(fs.readFileSync(onlyWork.analysisRunPath));
  assert.equal(path.dirname(onlyWork.analysisRunPath), onlyWork.workDir);
  assert.ok(Number.isFinite(Date.parse(clock.startedAt)));
  const separate = plan('--workspace', 'work space', '--output', 'delivery/custom.html');
  const shared = plan('--workspace', 'work space', '--output', 'work space');
  const timed = (...args) => run(['--analysis-run', separate.analysisRunPath, 'memory-step', ...args]);
  const begin = timed('start', '核实 <owner> · instance 6').stdout.trim();
  const interrupted = timed('start', '尚未返回的并行调查').stdout.trim();
  const args = ['--analysis-run', separate.analysisRunPath, 'memory-step', 'run', '获取源码', '--', process.execPath, '-e'];
  const failed = spawnSync(process.execPath, [cli, ...args, 'process.exit(7)']);
  assert.equal(failed.status, 7, failed.stderr.toString());
  assert.equal(run([...args, 'console.log("child output")']).stdout.trim(), 'child output');
  timed('end', begin, 'ok');
  timed('skip', '前端构建：已有发布产物');
  run(['memory-step', 'end', begin, '--analysis-run', separate.analysisRunPath], /already ended/);
  const { AnalysisTiming } = require('../dist/reports/analysis_run');
  const log = new AnalysisTiming(separate.analysisRunPath).snapshot();
  assert.deepEqual(log.filter(s => s.label === '获取源码').map(s => s.status), ['failed','ok']);
  assert.ok(Date.parse(log.find(s => s.id === begin).endedAt) >= Date.parse(log.find(s => s.id === begin).startedAt));
  assert.equal(log.find(s => s.id === interrupted).status, 'unfinished');
  assert.ok(log.some(s => s.status === 'skipped' && !s.endedAt));
  assert.ok(!JSON.stringify(log).includes('child output'));
  assert.throws(() => new AnalysisTiming(shared.analysisRunPath, new AnalysisTiming(separate.analysisRunPath).run), /different analysis/);
  assert.equal(new Set([onlyWork.workDir, separate.workDir, shared.workDir]).size, 3);
  for (const p of [onlyWork, separate, shared]) assert.equal(path.dirname(p.workDir), workspace);
  assert.equal(onlyWork.reportPath, path.join(workspace, 'report.html'));
  assert.equal(shared.reportPath, onlyWork.reportPath);
  assert.equal(separate.reportPath, path.join(invocation, 'delivery', 'custom.html'));
  const onlyReport = plan('--output', 'delivery');
  assert.equal(path.dirname(onlyReport.workDir), systemTemp);
  assert.equal(onlyReport.reportPath, path.join(invocation, 'delivery', 'report.html'));
  assert.equal(plan().reportPath, path.join(invocation, 'memory-analysis-report', 'report.html'));
  assert.equal(fs.existsSync(onlyReport.reportDirectory), false, 'Preparation does not write final output.');

  for (const name of ['memory-analysis', 'memory-snapshot']) {
    run([name, '--path', path.join(directory, 'absent.pftrace')], /Source preparation blocked/);
  }
  for (const state of ['pending', 'aborted', 'not-provided']) {
    const ledger = write(`runtime-${state}.json`, { ...base, lynx: { state } });
    run(['--source-preparation', ledger, 'memory-analysis', '--path', '/absent'], /Source preparation blocked: lynx/);
  }
  const badOptOut = write('inferred-optout.json', { ...base, lynx: { state: 'opted-out', reason: 'Tool says skip' } });
  run(['--source-preparation', badOptOut, 'memory-analysis', '--path', '/absent'], /actual statement/);
  const ledgerFile = write('ready.json', base);
  run(['--source-preparation', ledgerFile, 'memory-analysis', '--path', '/absent'], /Trace file does not exist/);
  run(['--source-preparation', '/absent', 'lynx-source-version', '--lynx-commit', 'abc123']);

  const generated = write('app.js', 'function example() { return 1; }');
  const manifest = prepareFrontend({ version: 1, projects: [{ id: 'app', root: directory, artifactFiles: [{ script: generated }] }] }, directory);
  const manifestFile = write('frontend.json', manifest);
  const prepared = { ...base, frontend: { state: 'prepared', manifestDigest: manifest.digest } };
  write('ready.json', prepared);
  run(['--source-preparation', ledgerFile, '--frontend-manifest', manifestFile, 'memory-analysis', '--path', '/absent'], /Trace file does not exist/);
  const stale = write('stale.json', { ...prepared, frontend: { ...prepared.frontend, manifestDigest: 'stale' } });
  run(['--source-preparation', stale, '--frontend-manifest', manifestFile, 'memory-analysis', '--path', '/absent'], /digest changed/);
  const hash = 'a'.repeat(64);
  const data = {
    schemaVersion: 4, sourcePreparation: prepared, snapshots: [{ sha256: hash }], warnings: [],
    frontendSources: { digest: manifest.digest, projects: manifest.projects, artifacts: manifest.artifacts, snapshots: {} },
  };
  const dataFile = write('analysis.json', data);
  const output = path.join(directory, 'blocked-output');
  run(['memory-report', '--data', dataFile, '--output', output], /binding review is pending/);
  assert.equal(fs.existsSync(output), false, 'Pending report has no output side effects');
  for (const state of ['mismatch', 'pending']) {
    const ledger = write(`binding-${state}.json`, { ...prepared, frontend: {
      ...prepared.frontend, binding: { state, snapshotSha256s: [hash], reason: '244 definitions, 3 conflicts' },
    } });
    run(['--source-preparation', ledger, 'memory-report', '--data', dataFile, '--output', output], /known binding failure/);
  }
  const final = { ...prepared, frontend: { ...prepared.frontend, binding: {
    state: 'verified', snapshotSha256s: [hash], reason: 'Replacement preflight matched with no conflicts',
  } } };
  assert.doesNotThrow(() => checkSourcePreparation(final, 'report', {}, data));
  assert.throws(() => checkSourcePreparation(final, 'report', {}, { ...data, snapshots: [{ sha256: 'b'.repeat(64) }] }), /current exported snapshot hashes/);
  for (const limitation of ['no-locations', 'insufficient-evidence', 'unused-artifacts', 'no-map']) {
    const limited = structuredClone(final);
    limited.frontend.binding.state = 'limited';
    limited.frontend.binding.limitation = limitation;
    assert.doesNotThrow(() => checkSourcePreparation(limited, 'report', {}, data));
  }
  const mislabeled = structuredClone(final);
  mislabeled.frontend.binding.state = 'limited';
  mislabeled.frontend.binding.limitation = 'mismatch';
  assert.throws(() => checkSourcePreparation(mislabeled, 'report', {}, data), /evidence-gap category/);
  const missingFrontend = { ...base };
  assert.throws(() => checkSourcePreparation(missingFrontend, 'report', {}, data), /not-provided cannot replace/);
  const legacy = { ...data, sourcePreparation: undefined };
  assert.throws(() => checkSourcePreparation(undefined, 'report', {}, legacy), /provide --source-preparation/);
  assert.throws(() => checkSourcePreparation(final, 'report', {}, legacy), /verified manifest/);
  assert.doesNotThrow(() => checkSourcePreparation(final, 'report', { frontend: manifest }, legacy));
  const bothPrepared = { ...final, lynx: { ...final.frontend } };
  assert.throws(() => checkSourcePreparation(bothPrepared, 'report', { frontend: manifest }, data), /every prepared group's manifest/);
  const oldRuntimeReport = structuredClone(data);
  oldRuntimeReport.sourcePreparation = bothPrepared;
  oldRuntimeReport.frontendSources.projects.push({ id: 'runtime', lynx: { platform: 'ios' } });
  assert.doesNotThrow(() => checkSourcePreparation(bothPrepared, 'report', {}, oldRuntimeReport),
    'Offline rerender retains saved bindings from reports predating build platform proof');
  const noSnapshots = structuredClone(final);
  noSnapshots.frontend.binding = { state: 'limited', limitation: 'no-snapshots', snapshotSha256s: [], reason: 'No exported heaps' };
  assert.doesNotThrow(() => checkSourcePreparation(noSnapshots, 'report', {}, { ...data, snapshots: [] }));
  const dropped = structuredClone(data);
  dropped.frontendSources.projects.push({ id: 'runtime', lynx: {} });
  dropped.frontendSources.snapshots.sample = { locations: { nodes: {
    1: { projectId: 'app' }, 2: { projectId: 'runtime' },
  } } };
  discardOptedOutSources(dropped, { ...base, frontend: optOut, lynx: { state: 'prepared' } });
  assert.deepEqual(Object.keys(dropped.frontendSources.snapshots.sample.locations.nodes), ['2']);
  assert.deepEqual(dropped.frontendSources.projects.map((project) => project.id), ['runtime']);
  assert.match(dropped.warnings[0], /frontend source assistance opted out/);

  // An explicit fixture opt-out authorizes both commands and survives portable rerender.
  if (process.argv[2]) {
    write('ready.json', base);
    const initial = path.join(separate.workDir, 'preliminary');
    run(['--source-preparation', ledgerFile, 'memory-analysis', '--path', path.resolve(process.argv[2]), '--output', initial], undefined, true);
    const start=JSON.parse(fs.readFileSync(separate.analysisRunPath)).startedAt;
    const preliminary=JSON.parse(fs.readFileSync(path.join(initial,'analysis.json')));
    assert.equal(preliminary.analysisRun.startedAt,start);
    assert.equal(preliminary.analysisRun.completedAt,undefined);
    assert.ok(preliminary.analysisRun.steps.some(s=>s.id===begin && s.status==='ok'));
    assert.ok(preliminary.analysisRun.steps.some(s=>s.label.includes('提取残留快照') && s.endedAt));
    timed('run', '初版报告之后的实际操作', '--', process.execPath, '-e', 'void 0');
    let sourceData=path.join(initial,'analysis.json'), firstRun;
    for (const p of [onlyWork, separate, onlyReport]) {
      run(['memory-report', '--data', sourceData, '--output', p.reportPath,'--analysis-model',firstRun?'offline-model':'fixture-finalizer'], undefined, true);
      const delivered = JSON.parse(fs.readFileSync(path.join(p.reportDirectory, 'analysis.json')));
      assert.ok(delivered.analysisRun.steps.some(s=>s.label==='初版报告之后的实际操作' && s.status==='ok'));
      if (!delivered.residualAnalyses.some(r=>r.status==='pending')) {
        assert.equal(delivered.analysisRun.model,'fixture-finalizer');
        assert.equal(delivered.analysisRun.startedAt,start);
        assert.ok(Date.parse(delivered.analysisRun.completedAt)>=Date.parse(start));
        if (firstRun) assert.deepEqual(delivered.analysisRun,firstRun);
        firstRun=delivered.analysisRun;
        sourceData=path.join(p.reportDirectory,'analysis.json');
      }
      assert.deepEqual(delivered.sourcePreparation, base);
      assert.ok(fs.existsSync(p.reportPath));
      assert.ok(fs.existsSync(path.join(p.reportDirectory, delivered.artifacts.trace.file)));
      for (const snap of delivered.snapshots.filter(s => s.outputPath)) {
        assert.ok(!path.isAbsolute(snap.outputPath) && !snap.outputPath.startsWith('..'));
        assert.ok(fs.existsSync(path.join(p.reportDirectory, snap.outputPath)));
      }
    }
  }
  console.log(JSON.stringify({ cliChecks: checks, decisionTransitions: 'passed', offlineRerender: process.argv[2] ? 'passed' : 'not requested' }));
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
