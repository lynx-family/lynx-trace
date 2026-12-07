// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
// CLI and artifact integration checks; no network or Trace processor is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { SourceMapConsumer, SourceMapGenerator } = require('source-map-js');
const { prepareFrontend, FrontendSourceResolver, combineSources } = require('../dist/reports/frontend_sources');
const { requestedLynxSource, queryLynxEngineVersions, traceLynxVersionInvalidReason } = require('../dist/reports/lynx_source_selection');
const { classifyTracePlatform } = require('../dist/queries/query_trace_platform');
const { prepareBuildPlatform, checkBuildTrace } = require('../dist/reports/lynx_build_platform');

async function main() {
  const capture = (...facts) => ({
    traceSha256: 'a'.repeat(64),
    ...classifyTracePlatform(facts.map(([key, value]) => ({ key, value }))),
  });
  const linux = ['system_name', 'Linux'], darwin = ['system_name', 'Darwin'], sdk = ['android_sdk_version', '37'];
  const android = capture(linux, sdk, ['lynx_process', 'com.example.app']);
  assert.equal(android.platform, 'android');
  assert.equal(capture(linux, ['android_build_fingerprint', 'Redmi/myron/myron:17/CP2A/test']).platform, 'android');
  assert.equal(capture(linux, ['system_machine', 'aarch64'], ['lynx_process', 'com.example.app']).status, 'unknown');
  assert.equal(capture(darwin, ['system_machine', 'arm64']).status, 'unknown');
  assert.equal(capture(darwin, ['system_machine', 'iPad14,5']).platform, 'ios');
  assert.equal(capture(darwin, ['system_machine', 'MacBookPro18,1']).platform, 'macos');
  assert.equal(capture(darwin, sdk).status, 'conflict');
  assert.equal(capture(['system_name', 'OpenHarmony'], sdk).status, 'conflict');
  assert.equal(capture().status, 'unknown');
  for (const version of ['1.4.0', '3.8.1', '4.4.999', '4.5.0-rc.1']) {
    assert.equal(traceLynxVersionInvalidReason(version), 'below-minimum', version);
  }
  for (const version of ['4.5.0', '4.5.0+build.7', '4.5.1-rc.1', '4.10.0', '5.0.0']) {
    assert.equal(traceLynxVersionInvalidReason(version), undefined, version);
  }
  for (const version of ['local-build', '4.5', '04.5.0', '4.5.0-01', '4.5.0junk']) {
    assert.equal(traceLynxVersionInvalidReason(version), 'invalid-format', version);
  }
  // The floor applies to metadata, not an explicit user revision selection.
  assert.equal(requestedLynxSource({ lynxVersion: '3.8.1' }).ref, 'A_3.8.1');
  assert.equal(requestedLynxSource({ lynxVersion: '3.8.1', lynxVersionRef: 'v3.8.1' }).ref, 'v3.8.1');
  assert.equal(requestedLynxSource({ lynxBranch: 'release/3.8' }).ref, 'release/3.8');
  assert.throws(() => requestedLynxSource({ lynxVersion: '1', lynxCommit: 'abc' }), /only one/);
  assert.throws(() => requestedLynxSource({ lynxBranch: '-bad' }), /Invalid/);
  assert.throws(() => requestedLynxSource({ lynxCommit: 'abc', lynxVersionRef: 'v1' }), /requires/);
  assert.throws(() => requestedLynxSource({ lynxVersion: '1', lynxVersionRef: '' }), /Invalid/);
  assert.deepEqual(
    await queryLynxEngineVersions({
      query: async (sql) => {
        assert.match(sql, /LynxEngineVersion/);
        return [
          { version: '3.8.1', slice_id: 4 },
          { version: '3.8.1', slice_id: 5 },
          { version: null },
          { version: 'local', slice_id: 6 },
          { version: '4.5.0', slice_id: 7 },
          { version: '4.5.0', slice_id: 8 },
          { version: '4.10.0', slice_id: 9 },
        ];
      },
    }),
    [
      { version: '3.8.1', ref: null, status: 'invalid', invalidReason: 'below-minimum', sliceIds: [4, 5] },
      { version: 'local', ref: null, status: 'invalid', invalidReason: 'invalid-format', sliceIds: [6] },
      { version: '4.5.0', ref: 'A_4.5.0', status: 'candidate', sliceIds: [7, 8] },
      { version: '4.10.0', ref: 'A_4.10.0', status: 'candidate', sliceIds: [9] },
    ],
  );
  const cli = spawnSync(
    process.execPath,
    [
      path.resolve(__dirname, '../dist/cli/index.js'),
      '--frontend-manifest',
      '/absent-manifest',
      'lynx-source-version',
      '--lynx-commit',
      'abc123',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(cli.status, 0, cli.stderr);
  const selection = JSON.parse(cli.stdout);
  assert.equal(selection.requiresConsent, false);
  assert.equal(selection.capture, undefined, 'Revision-only lookup without a Trace does not authorize a build');
  assert.equal(selection.repository, undefined, 'A bare revision must not select internal implicitly');
  assert.deepEqual(selection.repositories, [
    { kind: 'internal', url: 'https://code.byted.org/lynx/template-assembler', sourceRoot: 'lynx/' },
    { kind: 'oss', url: 'https://github.com/lynx-family/lynx.git', sourceRoot: './' },
  ]);
  const versionCli = spawnSync(
    process.execPath,
    [
      path.resolve(__dirname, '../dist/cli/index.js'),
      'lynx-source-version',
      '--lynx-version',
      '3.8.1',
      '--lynx-version-ref',
      'v3.8.1',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(versionCli.status, 0, versionCli.stderr);
  assert.deepEqual(JSON.parse(versionCli.stdout).selection, { kind: 'version', requested: '3.8.1', ref: 'v3.8.1' });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lynx-runtime-test-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'dist'));
    const source = 'export function alpha() { return 1; }\n';
    fs.writeFileSync(path.join(dir, 'src/runtime.ts'), source);
    const code = '/* 中😀 */\nfunction alpha(){} function beta(){} class Gamma { static run(){} }\n';
    const offsets = ['function alpha', 'function beta', 'class Gamma', 'run()'].map((token) =>
      Buffer.byteLength(code.slice(0, code.indexOf(token))),
    );
    const map = new SourceMapGenerator({ file: 'lynx_core_dev.js' });
    for (const offset of offsets) {
      const text = Buffer.from(code).subarray(0, offset).toString();
      map.addMapping({
        source: '../src/runtime.ts',
        generated: { line: 2, column: text.split('\n')[1].length },
        original: { line: 1, column: 7 },
      });
    }
    map.setSourceContent('../src/runtime.ts', source);
    fs.writeFileSync(
      path.join(dir, 'dist/lynx_core_dev.js'),
      code + '//# sourceMappingURL=data:application/json;base64,' + Buffer.from(map.toString()).toString('base64'),
    );
    fs.writeFileSync(path.join(dir, 'dist/lynx_core.js'), 'function x(){}');
    fs.writeFileSync(path.join(dir, 'dist/lynx_core.js.map'), map.toString());
    const manifest = prepareFrontend({ version: 1, projects: [{ id: 'runtime', root: dir }] }, dir);
    assert.equal(
      manifest.artifacts.find((a) => a.inlineMap).sources['../src/runtime.ts'].file,
      fs.realpathSync(path.join(dir, 'src/runtime.ts')),
    );
    // Synthetic runtime provenance for resolver testing; production manifests validate Git and selection evidence.
    manifest.projects[0].lynx = { platform: 'test' };
    manifest.projects[0].scriptAliases = { 'lynx_core_dev.js': ['lynx_core.js'] };
    const heap = (values) =>
      JSON.stringify({
        snapshot: {
          node_count: values.length,
          meta: {
            node_fields: ['type', 'name', 'id'],
            location_fields: ['object_index', 'script_id', 'source_offset'],
          },
        },
        strings: ['Function', 'file://shared/lynx_core.js'],
        nodes: values.flatMap((_, i) => [0, 0, i + 1]),
        locations: values.flatMap((offset, i) => [i * 3, 1, offset]),
        primjs_sources: { version: 1, fields: ['script_id', 'name'], scripts: [1, 1] },
      });
    const cache = path.join(dir, 'cache.json');
    const resolver = new FrontendSourceResolver(manifest, cache);
    const resolved = resolver.snapshot(heap(offsets));
    assert.match(resolved.runtimeMatches[1].selected, /lynx_core_dev\.js$/);
    assert.equal(resolved.runtimeMatches[1].candidates.find((c) => c.matched === 4).total, 4);
    assert.equal(resolved.nodes[0].line, 1);
    assert.equal(resolved.nodes[0].column, 8);
    assert.equal(resolved.nodes[0].error, undefined);
    // A shared prefix is a reason to rebuild, never a reason to map the conflicting snapshot.
    const partial = resolver.snapshot(heap([...offsets.slice(0, 3), offsets[3] + 1]));
    assert.equal(partial.runtimeMatches[1].nextAction, 'rebuild-core-from-revision');
    assert.equal(partial.runtimeMatches[1].selected, undefined);
    assert.equal(partial.nodes[0].file, undefined);
    assert.equal(resolved.runtimeMatches[1].nextAction, undefined);
    assert.equal(resolver.snapshot(heap(offsets.slice(0, 2))).runtimeMatches[1].nextAction, undefined);
    assert.match(resolver.snapshot(heap(offsets.slice(0, 2))).nodes[0].error, /at least three/);
    assert.match(resolver.snapshot(heap(offsets.map((x) => x + 1))).nodes[0].error, /does not match/);
    const duplicate = structuredClone(manifest);
    duplicate.digest = 'ambiguous';
    duplicate.artifacts.push({ ...duplicate.artifacts.find((a) => a.inlineMap) });
    assert.match(new FrontendSourceResolver(duplicate, cache).snapshot(heap(offsets)).nodes[0].error, /Ambiguous/);
    assert.throws(() => combineSources(manifest, manifest), /distinct/);

    // Real temporary Git checkouts exercise provenance and checkout-relative links without network.
    for (const repository of selection.repositories) {
      const root = path.join(dir, repository.kind);
      const relative = `${repository.kind === 'internal' ? 'lynx/' : ''}js_libraries/lynx-core/src/runtime.ts`;
      const sourceFile = path.join(root, relative);
      fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
      fs.mkdirSync(path.join(root, 'dist'));
      fs.writeFileSync(sourceFile, source);
      fs.writeFileSync(path.join(root, 'build.lock'), 'Original dependency state\n');
      const sdkRule = 'platform/harmony/build.py';
      fs.mkdirSync(path.join(root, 'platform/harmony'), { recursive: true });
      fs.writeFileSync(path.join(root, sdkRule), 'run("build.py --platform android --version 1")\n');
      const git = (...args) => {
        const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      git('init', '--quiet');
      git('add', relative, 'build.lock', sdkRule);
      git(
        '-c',
        'user.name=Source fixture',
        '-c',
        'user.email=source-fixture@example.test',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '-m',
        'Source fixture',
      );
      const commit = git('rev-parse', 'HEAD');
      const buildPlatform = prepareBuildPlatform(android, 'android', root);
      if (repository.kind === 'internal') {
        const harmony = capture(['system_name', 'HarmonyOS']);
        assert.equal(prepareBuildPlatform(harmony, 'android', root, sdkRule + ':1').target, 'android');
        assert.throws(() => prepareBuildPlatform(harmony, 'ios', root, sdkRule + ':1'), /does not invoke/);
        assert.throws(() => prepareBuildPlatform(android, 'ios', root, sdkRule + ':1'), /not scoped to the android/);
        assert.throws(() => prepareBuildPlatform(capture(darwin, sdk), 'android', root), /conflicting/);
        assert.throws(() => prepareBuildPlatform(capture(linux), 'ios', root), /unknown capture/);
        const user = { platform: 'ios', statement: 'This capture was recorded on my iPad simulator.' };
        assert.equal(prepareBuildPlatform(capture(darwin), 'ios', root, undefined, user).userCapture.statement, user.statement);
        assert.throws(() => prepareBuildPlatform(capture(linux), 'ios', root, undefined, user), /recorded kernel/);
        assert.throws(() => prepareBuildPlatform(android, 'ios', root, undefined, user), /only resolve unknown/);
        assert.throws(() => checkBuildTrace([{ lynx: { buildPlatform } }], 'b'.repeat(64)), /different Trace/);
        assert.throws(() => checkBuildTrace([{ lynx: { buildPlatform } }], harmony), /live Trace metadata/);

        const check = path.join(dir, 'check.json'), result = path.join(dir, 'proof.json');
        const marker = path.join(dir, 'build-invoked');
        fs.writeFileSync(check, JSON.stringify({ capture: android }));
        const launch = (...args) => spawnSync(process.execPath, [path.resolve(__dirname, '../dist/cli/index.js'),
          'lynx-build-check', '--checkout', root, '--source', check, '-o', result, ...args], { encoding: 'utf8' });
        const build = (target) => ['--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.cwd())`, '--', '--platform', target];
        assert.match(launch(...build('ios')).stderr, /capture=android, target=ios/);
        assert.match(launch('--platform', 'android', ...build('ios')).stderr, /matching the plan/);
        assert.equal(fs.existsSync(marker), false, 'Wrong platform must not start the external command');
        assert.equal(fs.existsSync(result), false, 'A rejected plan cannot issue build proof');
        const ok = launch(...build('android'));
        assert.equal(ok.status, 0, ok.stderr);
        assert.equal(fs.realpathSync(fs.readFileSync(marker, 'utf8')), fs.realpathSync(root));
        assert.deepEqual(JSON.parse(fs.readFileSync(result, 'utf8')), buildPlatform);
      }
      const ref = repository.kind === 'internal' ? 'A_4.5.0' : 'v4.5.0';
      git('tag', ref);
      git('remote', 'add', 'origin', repository.url);
      const raw = JSON.parse(map.toString());
      raw.sources = [`../${relative}`];
      fs.writeFileSync(
        path.join(root, 'dist/lynx_core_dev.js'),
        code +
          '//# sourceMappingURL=data:application/json;base64,' +
          Buffer.from(JSON.stringify(raw)).toString('base64'),
      );
      const url = new URL(repository.url);
      const config = {
        version: 1,
        projects: [
          {
            id: repository.kind,
            root,
            scriptAliases: { 'lynx_core_dev.js': ['lynx_core.js'] },
            origin: { kind: 'git', url: repository.url, ref, linkTemplate: '{repo}/blob/{commit}/{path}#L{line}' },
            lynx: {
              selection: { kind: 'version', requested: '4.5.0', ref },
              consent: 'trace-version-resolved',
              statement: `Synthetic Trace 4.5.0 -> ${ref} -> ${commit}`,
              platform: 'android', buildPlatform,
            },
          },
        ],
      };
      const project = config.projects[0];
      const wrongPlatform = structuredClone(config);
      wrongPlatform.projects[0].lynx.platform = 'ios';
      assert.throws(() => prepareFrontend(wrongPlatform, dir), /manifest target ios/);
      delete wrongPlatform.projects[0].lynx.buildPlatform;
      assert.throws(() => prepareFrontend(wrongPlatform, dir), /missing Trace evidence/);
      wrongPlatform.projects[0].lynx.buildPlatform = { ...buildPlatform, commit: '0'.repeat(40) };
      assert.throws(() => prepareFrontend(wrongPlatform, dir), /checkout changed/);
      if (repository.kind === 'internal') {
        const core = path.join(root, 'lynx/js_libraries/lynx-core');
        const script = path.join(root, 'dist/lynx_core_dev.js');
        const emitted = 'export function alpha() { return 1; }\n';
        const intermediate = path.join(core, 'dist/runtime.js');
        fs.mkdirSync(path.dirname(intermediate));
        fs.writeFileSync(intermediate, emitted + '//# sourceMappingURL=runtime.js.map');
        const second = new SourceMapGenerator({ file: 'runtime.js' });
        second.addMapping({
          source: '../src/runtime.ts',
          generated: { line: 1, column: 7 },
          original: { line: 1, column: 16 },
        });
        second.setSourceContent('../src/runtime.ts', source);
        fs.writeFileSync(`${intermediate}.map`, second.toString());
        const baseline = JSON.parse(map.toString());
        const first = new SourceMapGenerator({ file: 'lynx_core_dev.js' });
        const distSource = '../lynx/js_libraries/lynx-core/dist/runtime.js';
        const directSource = `../${relative}`;
        new SourceMapConsumer(baseline).eachMapping((mapping) => {
          first.addMapping({
            source: mapping.generatedColumn === 0 ? distSource : directSource,
            generated: { line: mapping.generatedLine, column: mapping.generatedColumn },
            original: { line: 1, column: 7 },
          });
        });
        first.addMapping({ generated: { line: 2, column: code.split('\n')[1].length } });
        first.setSourceContent(distSource, emitted);
        first.setSourceContent(directSource, source);
        const original = code + '//# sourceMappingURL=data:application/json;base64,' +
          Buffer.from(first.toString()).toString('base64');
        fs.writeFileSync(script, original);
        const compose = (suffix) => {
          const output = path.join(dir, 'maps', `${suffix}.map`);
          const args = [
            path.resolve(__dirname, '../dist/cli/index.js'),
            'lynx-core-map', '--script', script, '--core-dir', core, '--output', output,
          ];
          const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
          assert.equal(result.status, 0, result.stderr);
          const consumer = new SourceMapConsumer(JSON.parse(fs.readFileSync(output, 'utf8')));
          return { output, proof: JSON.parse(result.stdout), consumer };
        };
        const composed = compose('verified');
        assert.equal(composed.proof.status, 'composed');
        assert.equal(composed.proof.sources[0].bundleSourceSha256, composed.proof.sources[0].comparedSourceSha256);
        const explicit = structuredClone(config);
        explicit.projects[0].artifactFiles = [{ script, map: composed.output }];
        const prepared = prepareFrontend(explicit, dir);
        const nodes = new FrontendSourceResolver(prepared, cache).snapshot(heap(offsets)).nodes;
        assert.equal(nodes[0].file, relative);
        assert.equal(nodes[0].column, 17);
        assert.equal(nodes[1].column, 8, 'The direct source mapping still resolves to the original position');
        assert.equal(nodes[0].url, `${repository.url}/blob/${commit}/${relative}#L1`);
        assert.equal(
          composed.consumer.originalPositionFor({ line: 2, column: code.split('\n')[1].length }).source,
          null,
          'A generated-only segment still ends the original mapping',
        );
        delete explicit.projects[0].artifactFiles[0].map;
        const unflattened = new FrontendSourceResolver(prepareFrontend(explicit, dir), cache).snapshot(heap(offsets));
        const mapped = unflattened.nodes[0];
        assert.equal(mapped.url, nodes[0].url);
        const hops = unflattened.chains[mapped.chainId];
        assert.deepEqual(hops.map((h) => [h.inline === true, h.column]), [[true, 8], [false, 17]]);
        assert.equal(hops[0].inputMatch, 'without-map-comment');
        const expectFallback = (suffix, reason) => {
          const fallback = compose(suffix);
          assert.equal(fallback.proof.status, 'partial');
          assert.equal(fallback.proof.sources[0].reason, reason);
          const position = fallback.consumer.originalPositionFor({ line: 2, column: 0 });
          assert.equal(position.source, intermediate);
          assert.equal(position.column, 7);
        };
        fs.writeFileSync(intermediate, emitted.replace('return 1', 'return 2'));
        expectFallback('changed-js', 'intermediate-js-byte-mismatch');
        fs.writeFileSync(intermediate, emitted);
        fs.appendFileSync(sourceFile, '// Different TS source');
        expectFallback('changed-ts', 'missing-or-mismatched-typescript-sources');
        assert.equal(fs.readFileSync(script, 'utf8'), original);
        fs.writeFileSync(sourceFile, source);
        fs.writeFileSync(script, code + '//# sourceMappingURL=data:application/json;base64,' +
          Buffer.from(JSON.stringify(raw)).toString('base64'));
      }
      const oldRef = repository.kind === 'internal' ? 'A_4.4.999' : 'v4.4.999';
      git('tag', oldRef);
      assert.equal(git('rev-parse', oldRef), commit, 'The below-minimum tag really exists');
      const belowMinimum = structuredClone(config);
      belowMinimum.projects[0].origin.ref = oldRef;
      belowMinimum.projects[0].lynx.selection = { kind: 'version', requested: '4.4.999', ref: oldRef };
      for (const consent of ['trace-version-resolved', 'trace-version-approved']) {
        belowMinimum.projects[0].lynx.consent = consent;
        assert.throws(() => prepareFrontend(belowMinimum, dir), /minimum is 4\.5\.0.*missing tag/);
      }
      belowMinimum.projects[0].lynx.consent = 'user-specified';
      assert.equal(prepareFrontend(belowMinimum, dir).projects[0].commit, commit);
      const legacy = structuredClone(config);
      legacy.projects[0].lynx.consent = 'trace-version-approved';
      assert.equal(prepareFrontend(legacy, dir).projects[0].commit, commit);
      const missingComponent = structuredClone(config);
      missingComponent.projects[0].scriptAliases['krypton.js'] = ['krypton.js'];
      assert.throws(() => prepareFrontend(missingComponent, dir), /Declared runtime script.*krypton\.js/);
      for (const origin of [
        repository.url,
        `git@${url.host}:${url.pathname.slice(1)}`,
        `ssh://git@${url.host}${url.pathname}`,
        `ssh://git@${url.host}:22${url.pathname}`,
      ]) {
        project.origin.url = origin;
        const prepared = prepareFrontend(config, dir);
        assert.equal(prepared.projects[0].commit, commit);
        const located = new FrontendSourceResolver(prepared, cache).snapshot(heap(offsets)).nodes[0];
        assert.equal(located.error, undefined);
        assert.equal(located.url, `${repository.url.replace(/\.git$/, '')}/blob/${commit}/${relative}#L1`);
      }
      // Check normalization of the actual remote as well as the manifest URL.
      git('remote', 'set-url', 'origin', `ssh://git@${url.host}${url.pathname}`);
      project.origin.url = repository.url;
      assert.equal(prepareFrontend(config, dir).projects[0].commit, commit);
      if (repository.kind === 'oss') {
        delete project.origin.linkTemplate;
        const prepared = prepareFrontend(config, dir);
        assert.equal(
          new FrontendSourceResolver(prepared, cache).snapshot(heap(offsets)).nodes[0].url,
          `https://github.com/lynx-family/lynx/blob/${commit}/${relative}#L1`,
        );
      }
      project.origin.url = 'https://github.com/other/lynx.git';
      assert.throws(() => prepareFrontend(config, dir), /Invalid Lynx/);
      project.origin.url = selection.repositories.find((candidate) => candidate.kind !== repository.kind).url;
      assert.throws(() => prepareFrontend(config, dir), /origin does not match/);
      project.origin.url = repository.url;
      project.origin.ref = 'different-ref';
      assert.throws(() => prepareFrontend(config, dir), /Invalid Lynx/);
      project.origin.ref = ref;
      const beforeBuildChanges = prepareFrontend(config, dir);
      fs.appendFileSync(path.join(root, 'build.lock'), 'Generated dependency state\n');
      const afterBuildChanges = prepareFrontend(config, dir);
      assert.equal(
        afterBuildChanges.digest,
        beforeBuildChanges.digest,
        'Unrelated tracked build changes do not invalidate sources',
      );
      assert.ok(new FrontendSourceResolver(afterBuildChanges, cache).snapshot(heap(offsets)).nodes[0].url);

      fs.appendFileSync(sourceFile, '// Local changes must not produce remote source links.\n');
      const staleMap = prepareFrontend(config, dir);
      assert.match(
        new FrontendSourceResolver(staleMap, cache).snapshot(heap(offsets)).nodes[0].error,
        /differs from sourcesContent/,
        'Dirty-tree tolerance does not bypass source-map content matching',
      );
      raw.sourcesContent = [fs.readFileSync(sourceFile, 'utf8')];
      fs.writeFileSync(
        path.join(root, 'dist/lynx_core_dev.js'),
        code +
          '//# sourceMappingURL=data:application/json;base64,' +
          Buffer.from(JSON.stringify(raw)).toString('base64'),
      );
      git('add', relative);
      const rebuilt = prepareFrontend(config, dir);
      const localLocation = new FrontendSourceResolver(rebuilt, cache).snapshot(heap(offsets)).nodes[0];
      assert.equal(localLocation.line, 1);
      assert.ok(localLocation.snippet.includes('Local changes'));
      assert.equal(localLocation.url, undefined, 'Changed committed source has no misleading commit permalink');
      assert.match(localLocation.error, /matching committed file bytes/);
      git(
        '-c',
        'user.name=Source fixture',
        '-c',
        'user.email=source-fixture@example.test',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '-m',
        'Changed fixture',
      );
      assert.throws(() => prepareFrontend(config, dir), /Checkout does not match requested ref/);
    }
    console.log('Internal/OSS provenance, revision, inline-map and runtime-variant integration checks passed.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
