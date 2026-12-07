// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { CoreNpmSources, coreNpmSource, npmRevision } = require('../dist/reports/npm_source_packages');
const { prepareFrontend, readFrontend, FrontendSourceResolver } = require('../dist/reports/frontend_sources');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-npm-source-test-')),
  at = (...parts) => path.join(temp, ...parts);
const put = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const name = '@lynx-js/react',
  version = '1.2.3',
  spec = `${name}@${version}`,
  repo = 'https://github.com/lynx-family/lynx-stack';
const rel = 'runtime/lib/lynx/tt.js',
  src = 'packages/react/runtime/src/lynx/tt.ts';
const pkg = { name, version, repository: { type: 'git', url: repo + '.git', directory: 'packages/react' } };
const base = 'file:///build/node_modules/.pnpm/@lynx-js+react@1.2.3_@lynx-js+types@3.4.11/node_modules/';
const source = base + name + '/' + rel,
  flat = '/build/node_modules/' + name + '/' + rel;
const js = 'function onLifecycleEvent() {}\n//# sourceMappingURL=tt.js.map',
  ts = 'function onLifecycleEvent(): void {}';
const map = (file, source, body) => ({
  version: 3,
  file,
  names: [],
  sources: [source],
  mappings: 'AAAA',
  ...(body === undefined ? {} : { sourcesContent: [body] }),
});
const git = (...args) =>
  execFileSync('git', ['-C', at('repo'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function checkScopedRepack() {
  const work = at('repack'),
    checkout = path.join(work, 'repo');
  const upstream = { name: 'preact', version: '10.24.0', repository: 'preactjs/preact' };
  const repo = 'https://github.com/preactjs/preact',
    src = 'src/diff/index.js';
  const body = 'export function diff() {}';
  put(path.join(checkout, 'package.json'), upstream);
  put(path.join(checkout, src), body);
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('remote', 'add', 'origin', repo);
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'repack',
  );
  const commit = git('rev-parse', 'HEAD'),
    name = '@hongzhiyuan/preact',
    version = `10.24.0-${commit.slice(0, 8)}`;
  const archive = path.join(work, 'package.tgz'),
    file = 'dist/preact.mjs';
  const target = (entry) => path.join(work, 'package', entry);
  const js = 'export function d() {}\n//# sourceMappingURL=preact.module.js.map';
  const ref = (v) => coreNpmSource(`/app/node_modules/.pnpm/@hongzhiyuan+preact@${v}/node_modules/${name}/${file}`);
  const verify = (v, script, alias, directiveFile = 'preact.module.js', gitHead) => {
    put(target('package.json'), { ...upstream, name, version: v, gitHead });
    put(target(file), script);
    put(target('dist/preact.module.js'), alias);
    put(target('dist/preact.module.js.map'), map(directiveFile, '../' + src, body));
    put(target(file + '.map'), map(directiveFile, '../' + src, body));
    execFileSync('tar', ['-czf', archive, '-C', work, 'package']);
    const integrity = 'sha512-' + createHash('sha512').update(fs.readFileSync(archive)).digest('base64');
    const releases = {
      [`${name}@${v}`]: {
        work,
        registry: 'https://registry.npmjs.org/',
        archive,
        repository: repo,
        commit,
        ref: commit,
        integrity,
        builds: {},
      },
    };
    fs.rmSync(path.join(work, 'files'), { recursive: true, force: true });
    const prepared = new CoreNpmSources(work).lookup(ref(v), script, releases);
    if (!prepared.error)
      assert.deepEqual(new CoreNpmSources().lookup(ref(v), script, releases), prepared, 'offline checks agree');
    return prepared;
  };
  const layer = verify(version, js, js).layer;
  assert.equal(layer.sources['../' + src].permalink, `${repo}/blob/${commit}/${src}`);
  assert.match(verify(version, js, js + ' ').error, /byte-identical/);
  assert.match(
    verify(version, 'same', 'same').error,
    /byte-identical/,
    'an explicit map directive is required for aliases',
  );
  assert.match(verify(version, js, js, '../preact.module.js').error, /map.file/);
  assert.match(verify(version, js, js, undefined, 'f'.repeat(40)).error, /gitHead/);
  assert.match(verify(`10.24.1-${commit.slice(0, 8)}`, js, js).error, /Package name, version/);
  assert.match(
    verify(`10.24.0-${commit[0] === 'a' ? 'b' : 'a'}${commit.slice(1, 8)}`, js, js).error,
    /commit does not match/,
  );
  assert.match(verify('10.24.0', js, js).error, /commit suffix/);
}

function checkPublishedOriginals() {
  const name = '@byted-lynx/react',
    repo = 'https://code.byted.org/lynx/rspeedy';
  const work = at('published'),
    checkout = path.join(work, 'repo'),
    archive = path.join(work, 'release.tgz');
  const file = 'src/react/hooks.ts',
    js = 'export function useRef() {}';
  const pathFor = (version) => `/deps/.pnpm/@byted-lynx+react@${version}_peer@1/node_modules/${name}/${file}`;
  assert.equal(coreNpmSource(pathFor('0.15.0')).version, '0.15.0');
  assert.equal(
    coreNpmSource(`/deps/.pnpm/other@1.0.0_@byted-lynx+react@0.115.6/node_modules/other/hooks.js`),
    undefined,
  );
  assert.equal(coreNpmSource('/node_modules/@byted-lynx/react-runtime/index.js'), undefined);
  const pack = (pkg, bytes) => {
    put(path.join(work, 'package/package.json'), pkg);
    put(path.join(work, 'package', file), bytes);
    execFileSync('tar', ['-czf', archive, '-C', work, 'package']);
    return {
      work,
      archive,
      registry: 'https://bnpm.byted.org/',
      integrity: 'sha512-' + createHash('sha512').update(fs.readFileSync(archive)).digest('base64'),
    };
  };
  const legacy = { name, version: '0.15.0' };
  const spec = `${name}@${legacy.version}`,
    src = pathFor(legacy.version);
  const record = { ...pack(legacy, js), source: 'tarball', gitHead: 'a'.repeat(40) };
  put(path.join(work, 'files', file), js);
  const main = path.join(work, 'app.js');
  put(main, 'function f(){}');
  put(main + '.map', map('app.js', src, js));
  const project = { id: 'published', root: work, artifactFiles: [{ script: main }], npmReleases: { [spec]: record } };
  const prepare = () => prepareFrontend({ version: 1, projects: [project] }, work);
  const manifest = prepare();
  const out = path.join(work, 'manifest.json');
  put(out, manifest);
  assert.equal(readFrontend(out).digest, manifest.digest);
  const layer = manifest.artifacts[0];
  assert.equal(layer.sources[src].displayPath, `${spec}/${file}`);
  assert.equal(layer.sources[src].permalink, undefined);
  assert.match(layer.stops[src], /no Git repository/);
  assert(!layer.intermediateMaps?.[layer.sources[src].file], 'an original does not invent a map hop');
  const heap = JSON.stringify({
    snapshot: {
      node_count: 1,
      meta: { node_fields: ['id'], location_fields: ['object_index', 'script_id', 'source_offset'] },
    },
    nodes: [1],
    strings: ['file://app/app.js'],
    locations: [0, 3, 0],
    primjs_sources: { version: 1, fields: ['script_id', 'name'], scripts: [3, 0] },
  });
  const locate = (m) => new FrontendSourceResolver(m, path.join(work, 'unused')).snapshot(heap).nodes[0];
  const local = locate(manifest);
  assert.equal(local.line, 1);
  assert.equal(local.file, `${spec}/${file}`);
  assert.match(local.url, /^file:.*hooks\.ts#L1:1$/);
  put(main + '.map', map('app.js', src, js + ' // changed'));
  const mismatched = prepare();
  assert(mismatched.warnings.some((w) => w.includes('differs from bundle')));
  assert.equal(locate(mismatched).embeddedSource, true);
  assert.equal(locate(mismatched).url, undefined);
  assert.throws(() => readFrontend(out), /changed/);
  const current = { name, version: '0.115.6', repository: { url: repo + '.git', directory: 'packages/react' } };
  put(path.join(checkout, 'packages/react/package.json'), current);
  put(path.join(checkout, 'packages/react', file), js);
  const git = (...a) => execFileSync('git', ['-C', checkout, ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@code.byted.org:lynx/rspeedy.git');
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'published',
  );
  const commit = git('rev-parse', 'HEAD'),
    currentSpec = `${name}@${current.version}`,
    ref = coreNpmSource(pathFor(current.version));
  const verify = (bytes, pkg = current) => {
    put(path.join(work, 'files', file), bytes);
    const receipts = {
      [currentSpec]: { ...pack(pkg, bytes), repository: repo, ref: `refs/tags/${currentSpec}`, commit, builds: {} },
    };
    return new CoreNpmSources().lookup(ref, bytes, receipts);
  };
  const direct = verify(js);
  assert.equal(direct.source.permalink, `${repo}/blob/${commit}/packages/react/${file}`);
  assert.equal(direct.layer, undefined);
  assert.match(verify(js + ' ').error, /pinned Git blob/);
  assert.match(
    verify(js, { ...current, repository: { url: 'https://example.test/other', directory: 'packages/react' } }).error,
    /allowlist/,
  );
  assert.match(
    verify(js + '\n//# sourceMappingURL=missing.map').error,
    /missing.map/,
    'a declared package map cannot be silently skipped',
  );
}
try {
  checkScopedRepack();
  checkPublishedOriginals();
  const tag = 'refs/tags/' + spec,
    object = 'a'.repeat(40),
    head = 'b'.repeat(40);
  assert.deepEqual(npmRevision(tag, `${object}\t${tag}\n${head}\t${tag}^{}`), { ref: tag, commit: head });
  assert.deepEqual(npmRevision(tag, `${head}\t${tag}`, head), { ref: tag, commit: head });
  assert.deepEqual(npmRevision(tag, '', head), { ref: head, commit: head });
  assert.throws(() => npmRevision(tag, `${object}\t${tag}`, head), /conflict/);
  assert.throws(() => npmRevision(tag, ''), /No exact/);
  assert.equal(coreNpmSource(source).version, version);
  assert.equal(coreNpmSource(source, { [name]: '2.0.0' }).version, undefined, 'conflicting explicit pin');
  assert.equal(coreNpmSource(source.replace('+react@', '+other@')).version, undefined, 'locator must name the owner');
  for (const s of [
    source.replace('/@lynx-js/react/', '/@lynx-js/react-extra/'),
    source + '/node_modules/other/x.js',
    flat.replace('/runtime/', '/%2e%2e/'),
    '/app/runtime/lib/lynx/tt.js',
  ])
    assert.equal(coreNpmSource(s), undefined);
  put(at('app/package-lock.json'), { packages: { ['node_modules/' + name]: { version } } });
  assert.equal(new CoreNpmSources().identify(flat, at('app')).version, version);
  assert.equal(
    new CoreNpmSources().identify(flat, at('app'), { [name]: '3.0.0' }).version,
    undefined,
    'pin conflicts with lockfile',
  );
  put(at('app/pnpm-lock.yaml'), `packages:\n  '${name}@2.0.0': {}\n`);
  assert.equal(
    new CoreNpmSources().identify(flat, at('app')).version,
    undefined,
    'ambiguous flat path is not resolved',
  );
  const offline = new CoreNpmSources();
  assert.match(offline.lookup(coreNpmSource(flat), js, {}).error, /exact version/);
  assert.match(offline.lookup(coreNpmSource(source), null, {}).error, /sourcesContent/);

  put(at('repo/packages/react/package.json'), pkg);
  put(at('repo', src), ts);
  git('init', '-q');
  git('remote', 'add', 'origin', repo);
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture',
  );
  const commit = git('rev-parse', 'HEAD'),
    originalMap = map('tt.js', '../../src/lynx/tt.ts');
  put(at('archive/package/package.json'), pkg);
  for (const prefix of ['archive/package', 'files', 'repo/packages/react']) {
    put(at(prefix, rel), js);
    put(at(prefix, rel + '.map'), originalMap);
  }
  execFileSync('tar', ['-czf', at('package.tgz'), '-C', at('archive'), 'package']);
  const release = {
    work: temp,
    registry: 'https://registry.npmjs.org/',
    archive: at('package.tgz'),
    integrity:
      'sha512-' +
      createHash('sha512')
        .update(fs.readFileSync(at('package.tgz')))
        .digest('base64'),
    repository: repo,
    ref: 'refs/tags/' + spec,
    commit,
    builds: { runtime: { compiler: 'test-fixture' } },
  };
  const records = { [spec]: release };
  const ref = coreNpmSource(source);
  const matched = offline.lookup(ref, js, records);
  assert.equal(matched.layer.sources['../../src/lynx/tt.ts'].permalink, `${repo}/blob/${commit}/${src}`);
  assert.match(
    offline.lookup(ref, js + '\n', records).error,
    /differs from bundle/,
    'cache hit must still verify upstream bytes',
  );
  put(at('resources/main.js'), 'function observed(){}');
  put(at('resources/main.js.map'), map('main.js', source, js));
  const project = {
    id: 'app',
    root: at('app'),
    npmReleases: records,
    artifactFiles: [{ script: at('resources/main.js') }],
  };
  const manifest = prepareFrontend({ version: 1, projects: [project] }, temp);
  put(at('manifest.json'), manifest);
  assert.equal(readFrontend(at('manifest.json')).digest, manifest.digest);
  const heap = JSON.stringify({
    snapshot: {
      node_count: 1,
      meta: { node_fields: ['id'], location_fields: ['object_index', 'script_id', 'source_offset'] },
    },
    nodes: [1],
    strings: ['file://app/main.js'],
    locations: [0, 3, 0],
    primjs_sources: { version: 1, fields: ['script_id', 'name'], scripts: [3, 0] },
  });
  const locate = (m) => {
    const res = new FrontendSourceResolver(m, at('unused-cache')).snapshot(heap);
    return [res.nodes[0], res.chains[res.nodes[0].chainId]];
  };
  const [node, hops] = locate(manifest);
  assert.equal(node.url, `${repo}/blob/${commit}/${src}#L1`);
  assert.deepEqual(
    hops.map((h) => h.file),
    [spec + '/' + rel, src],
  );
  assert.equal(manifest.artifacts.length, 1, 'dependency material does not become a runtime artifact');
  put(at('repo/packages/react', rel + '.map'), map('tt.js', 'changed.ts'));
  assert.throws(() => readFrontend(at('manifest.json')), /changed/);
  const [partial] = locate(prepareFrontend({ version: 1, projects: [project] }, temp));
  assert.equal(partial.file, source);
  assert.equal(partial.embeddedSource, true);
  assert.equal(partial.url, undefined);
  assert.match(partial.error, /reproduce both JS and map/);
  put(at('repo/packages/react', rel + '.map'), originalMap);
  put(at('repo', src), 'different source');
  assert.match(new CoreNpmSources().lookup(ref, js, records).error, /Git blob/);
  assert.match(
    new CoreNpmSources().lookup(ref, js, { [spec]: { ...release, integrity: 'sha512-wrong' } }).error,
    /integrity/,
  );
  const ignored = { ...project, npmReleases: undefined };
  put(at('resources/main.js.map'), map('main.js', source.replace('/@lynx-js/react/', '/unlisted/'), js));
  const noNetwork = at('must-not-be-created');
  const plain = prepareFrontend({ version: 1, projects: [ignored] }, temp, undefined, new CoreNpmSources(noNetwork));
  assert(!fs.existsSync(noNetwork));
  assert(!plain.projects[0].npmReleases);
  const [thirdParty] = locate(plain);
  assert.equal(thirdParty.embeddedSource, true);
  assert.equal(thirdParty.url, undefined);
  console.log(
    'Allowlist identity, lock conflicts, scoped matching, byte proofs, offline revalidation, source links and fallback passed.',
  );
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
