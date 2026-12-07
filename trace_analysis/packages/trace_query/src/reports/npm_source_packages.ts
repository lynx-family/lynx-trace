// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { SourceMapConsumer } from 'source-map-js';
import type { MapLayer, SourceFile } from './frontend_sources';

type PnpmLock = {
  packages?: Record<string, unknown>;
  importers?: Record<string, { devDependencies?: Record<string, { version?: string }> }>;
};
const parseLock: (text: string) => PnpmLock = require('js-yaml').load;

type Rule = {
  name: string;
  repository: string;
  directory: string;
  revision: { tag: (version: string) => string } | { commitPrereleaseOf: string };
  /** Some packages ship the original JS/TS directly, including releases predating repository metadata. */
  publishedOriginals?: boolean;
  tsProjects?: string[];
  compilerInputs?: string[];
};
/** Dependency sources belong to their publisher, never to the consuming application. */
export const CORE_NPM_PACKAGES: Rule[] = [
  {
    name: '@lynx-js/react',
    repository: 'https://github.com/lynx-family/lynx-stack',
    directory: 'packages/react',
    revision: { tag: (version: string) => `@lynx-js/react@${version}` },
    tsProjects: ['runtime', 'worklet-runtime', 'components'],
    compilerInputs: ['typescript', '@tsconfig/node20', '@tsconfig/strictest'],
  },
  {
    name: '@byted-lynx/react',
    repository: 'https://code.byted.org/lynx/rspeedy',
    directory: 'packages/react',
    revision: { tag: (version: string) => `@byted-lynx/react@${version}` },
    publishedOriginals: true,
  },
  {
    name: '@hongzhiyuan/preact',
    repository: 'https://github.com/preactjs/preact',
    directory: '',
    revision: { commitPrereleaseOf: 'preact' },
  },
];
type Ref = { rule: Rule; version?: string; file: string };
type Archive = {
  work: string;
  registry: string;
  integrity: string;
  archive: string;
};
type GitRelease = Archive & {
  repository: string;
  ref: string;
  commit: string;
  builds: Record<string, { compiler: string } | { error: string }>;
};
type Release = GitRelease | (Archive & { source: 'tarball'; gitHead?: string });
type Failure = { error: string };
export type NpmReleases = Record<string, Release | Failure>;
export const NPM_MATERIALS_DIRECTORY = '.lynx-npm-sources';
type Pair = { source: SourceFile; layer?: MapLayer; stop?: string };
const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const exact =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;
const safePart = (p: string) => /^[\w@.+-]+$/.test(p) && p !== '.' && p !== '..' && p !== 'node_modules';

export function coreNpmSource(
  source: string,
  versions?: Record<string, string>,
  locked?: (name: string) => ReadonlySet<string> | undefined,
): Ref | undefined {
  let parts: string[];
  try {
    parts = decodeURIComponent(source).replace(/\\/g, '/').split('/');
  } catch {
    return;
  }
  const i = parts.lastIndexOf('node_modules');
  if (i < 0) return;
  for (const rule of CORE_NPM_PACKAGES) {
    const name = rule.name.split('/');
    if (!name.every((p, j) => parts[i + 1 + j] === p)) continue;
    const file = parts.slice(i + name.length + 1);
    const ext = rule.publishedOriginals ? /\.(?:[cm]?[jt]s|[jt]sx)$/ : /\.(?:[cm]?js|jsx)$/;
    if (!file.length || !file.every(safePart) || !ext.test(file[file.length - 1]!)) return;
    let version = versions?.[rule.name];
    if (parts[i - 2] === '.pnpm') {
      const prefix = rule.name.replace('/', '+') + '@';
      const locator = parts[i - 1]!;
      // Peer dependency versions are not the version of the owning package.
      version = locator.startsWith(prefix) ? locator.slice(prefix.length).split(/[_\(]/, 1)[0] : undefined;
      if (versions?.[rule.name] && versions[rule.name] !== version) version = undefined;
    } else {
      const pins = locked?.(rule.name);
      if (version && pins?.size && !pins.has(version)) version = undefined;
      else if (!version && pins?.size === 1) version = [...pins][0];
    }
    return { rule, version: version && exact.test(version) ? version : undefined, file: file.join('/') };
  }
  return;
}

function run(command: string, args: string[], cwd: string, label: string): Buffer {
  try {
    return execFileSync(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', npm_config_update_notifier: 'false' },
    });
  } catch (e) {
    // npm stderr can contain authenticated locators. Persist the operation and exit status only.
    const error = e as { status?: number; code?: string };
    throw new Error(`${label} failed (${error.code ?? error.status ?? 'unknown'}).`);
  }
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const normalizeRepo = (url: string) => {
  const normalized = url
    .replace(/^git\+/, '')
    .replace(/^git@([\w.-]+):/, 'https://$1/')
    .replace(/\.git\/?$/, '');
  return /^[\w.-]+\/[\w.-]+$/.test(normalized) ? `https://github.com/${normalized}` : normalized;
};
function requireEvidence(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}
function member(release: Archive, file: string) {
  return run('tar', ['-xzOf', release.archive, '--', `package/${file}`], release.work, `npm tarball member ${file}`);
}
function gitSource(r: GitRelease, repoPath: string) {
  const repo = path.join(r.work, 'repo'),
    file = path.join(repo, repoPath);
  const bytes = run('git', ['show', `${r.commit}:${repoPath}`], repo, `read npm Git blob ${repoPath}`);
  requireEvidence(
    fs.realpathSync(file).startsWith(fs.realpathSync(repo) + path.sep) && fs.readFileSync(file).equals(bytes),
    'npm checkout differs from pinned Git blob.',
  );
  const source: SourceFile = {
    file,
    sha256: hash(bytes),
    tracked: true,
    displayPath: repoPath,
    permalink: `${r.repository}/blob/${r.commit}/${repoPath.split('/').map(encodeURIComponent).join('/')}`,
  };
  return { bytes, source };
}
function upstreamVersion(version: string) {
  const match = /^(\d+\.\d+\.\d+)-([a-f0-9]{7,40})$/.exec(version);
  requireEvidence(match, 'Expected an exact upstream version with a Git commit suffix.');
  return { base: match[1]!, prefix: match[2]! };
}
function checkCommitSuffix(version: string, commit: string, gitHead?: string) {
  requireEvidence(
    typeof commit === 'string' &&
      /^[a-f0-9]{40}$/.test(commit) &&
      commit.startsWith(upstreamVersion(version).prefix) &&
      (gitHead === undefined || gitHead === commit),
    'Upstream commit does not match the npm version suffix or gitHead.',
  );
}
function packageIdentity(
  pkg: { name?: string; version?: string; repository?: string | { url?: string; directory?: string } },
  rule: Rule,
  version: string,
  checkout = false,
) {
  const repo = typeof pkg?.repository === 'string' ? { url: pkg.repository } : pkg?.repository;
  const upstream = checkout && 'commitPrereleaseOf' in rule.revision ? rule.revision.commitPrereleaseOf : undefined;
  requireEvidence(
    pkg?.name === (upstream ?? rule.name) &&
      pkg.version === (upstream ? upstreamVersion(version).base : version) &&
      ((!checkout && rule.publishedOriginals && pkg.repository === undefined) ||
        (normalizeRepo(repo?.url ?? '') === rule.repository && (repo?.directory ?? '') === rule.directory)),
    'Package name, version or repository directory differs from the allowlist.',
  );
}

/** Use exact refs only. An annotated tag's object ID is not the source commit. */
export function npmRevision(tag: string, listing: string, gitHead?: string) {
  const refs = new Map(
    listing
      .trim()
      .split('\n')
      .map((row) => row.split('\t'))
      .map(([id, name]) => [name, id]),
  );
  const tagCommit = refs.get(`${tag}^{}`) ?? refs.get(tag);
  requireEvidence(
    gitHead === undefined ||
      (typeof gitHead === 'string' && /^[0-9a-f]{40}$/.test(gitHead) && (!tagCommit || gitHead === tagCommit)),
    'npm gitHead and release tag conflict.',
  );
  const commit = tagCommit ?? gitHead;
  requireEvidence(typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit), 'No exact release tag or gitHead.');
  return { ref: tagCommit ? tag : commit, commit };
}

/** Online only during frontend-prepare. Manifest revalidation reads the same local evidence without fetching. */
export class CoreNpmSources {
  private readonly releases = new Map<string, Release | Failure>();
  private readonly pairs = new Map<string, Pair | Failure>();
  private readonly checked = new Set<string>();
  private readonly members = new Map<string, Set<string>>();
  private readonly tools = new Map<string, string | Failure>();
  private readonly locks = new Map<string, Set<string>>();
  constructor(
    private readonly outputDirectory?: string,
    private readonly registryOverride?: string,
  ) {}

  identify(source: string, root: string, versions?: Record<string, string>) {
    return coreNpmSource(source, versions, (name) => {
      const key = JSON.stringify([root, name]);
      if (!this.locks.has(key)) {
        const candidates = new Set<string>();
        try {
          const npm = path.join(root, 'package-lock.json'),
            pnpm = path.join(root, 'pnpm-lock.yaml');
          if (fs.existsSync(npm))
            for (const [dir, entry] of Object.entries(json(npm).packages ?? {})) {
              if (('/' + dir).endsWith(`/node_modules/${name}`)) candidates.add((entry as { version: string }).version);
            }
          if (fs.existsSync(pnpm)) {
            const lock = parseLock(fs.readFileSync(pnpm, 'utf8'));
            for (const locator of Object.keys(lock.packages ?? {})) {
              const id = locator.replace(/^\//, '');
              for (const separator of ['@', '/'])
                if (id.startsWith(name + separator)) {
                  candidates.add(id.slice(name.length + 1).split(/[_\(]/, 1)[0]!);
                }
            }
          }
        } catch {
          candidates.clear();
        }
        this.locks.set(key, candidates);
      }
      return this.locks.get(key);
    });
  }

  private acquire(rule: Rule, version: string): Release {
    const spec = `${rule.name}@${version}`;
    const materials = path.join(this.outputDirectory!, NPM_MATERIALS_DIRECTORY);
    fs.mkdirSync(materials, { recursive: true });
    const work = fs.mkdtempSync(path.join(materials, 'release-'));
    const scope = rule.name.split('/')[0]!;
    const scoped =
      this.registryOverride ??
      run('npm', ['config', 'get', `${scope}:registry`], work, 'npm registry selection')
        .toString()
        .trim();
    const registry =
      scoped && scoped !== 'undefined' && scoped !== 'null'
        ? scoped
        : run('npm', ['config', 'get', 'registry'], work, 'npm registry selection').toString().trim();
    const uri = new URL(registry);
    requireEvidence(
      uri.protocol === 'https:' && !uri.username && !uri.password && !uri.search && !uri.hash,
      'Expected an HTTPS npm registry without embedded credentials.',
    );
    const flags = [
      `--registry=${registry}`,
      `--${scope}:registry=${registry}`,
      '--ignore-scripts',
      '--fetch-retries=1',
    ];
    const data = JSON.parse(
      run(
        'npm',
        ['view', spec, 'name', 'version', 'repository', 'gitHead', 'dist.integrity', '--json', ...flags],
        work,
        'npm release metadata',
      ).toString(),
    );
    packageIdentity(data, rule, version);
    const integrity = data['dist.integrity'];
    requireEvidence(
      typeof integrity === 'string' && /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity),
      'Missing SHA-512 tarball integrity.',
    );
    const packed = JSON.parse(run('npm', ['pack', spec, '--json', ...flags], work, 'npm pack').toString());
    const filename = packed?.[0]?.filename;
    requireEvidence(typeof filename === 'string' && safePart(filename), 'Invalid npm tarball filename.');
    const archive = path.join(work, filename);
    requireEvidence(
      `sha512-${createHash('sha512').update(fs.readFileSync(archive)).digest('base64')}` === integrity,
      'npm tarball integrity mismatch.',
    );
    const receipt = { work, registry, archive, integrity };
    const published = JSON.parse(member(receipt, 'package.json').toString());
    packageIdentity(published, rule, version);
    requireEvidence(
      (data.repository === undefined) === (published.repository === undefined),
      'npm repository metadata conflicts with tarball.',
    );
    if (rule.publishedOriginals && published.repository === undefined) {
      // With no publisher repository, a gitHead alone cannot identify a repository or justify a Git link.
      return { ...receipt, source: 'tarball', ...(data.gitHead ? { gitHead: data.gitHead } : {}) };
    }
    const release: GitRelease = {
      ...receipt,
      repository: rule.repository,
      ref: '',
      commit: '',
      builds: {},
    };
    if ('tag' in rule.revision) {
      const tag = `refs/tags/${rule.revision.tag(version)}`;
      const remote = run(
        'git',
        ['ls-remote', '--tags', rule.repository, tag, `${tag}^{}`],
        work,
        'npm release tag lookup',
      );
      Object.assign(release, npmRevision(tag, remote.toString(), data.gitHead));
    } else {
      const { prefix } = upstreamVersion(version);
      const url = `https://api.github.com/repos${new URL(rule.repository).pathname}/commits/${prefix}`;
      const { sha } = JSON.parse(
        run('curl', ['-fsS', '--max-time', '30', url], work, 'resolve upstream commit').toString(),
      );
      checkCommitSuffix(version, sha, data.gitHead);
      checkCommitSuffix(version, sha, published.gitHead);
      release.ref = release.commit = sha;
    }
    const repo = path.join(work, 'repo');
    run('git', ['init', '-q', repo], work, 'initialize npm source checkout');
    run('git', ['remote', 'add', 'origin', rule.repository], repo, 'set allowlisted npm remote');
    run('git', ['fetch', '-q', '--depth=1', '--no-tags', 'origin', release.ref], repo, 'fetch pinned npm revision');
    run('git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], repo, 'checkout npm source');
    requireEvidence(
      run('git', ['rev-parse', 'HEAD'], repo, 'npm commit check').toString().trim() === release.commit,
      'Fetched npm revision does not match release.',
    );
    packageIdentity(json(path.join(repo, rule.directory, 'package.json')), rule, version, true);
    return release;
  }

  private build(rule: Rule, r: GitRelease, project: string): void {
    const recorded = r.builds[project];
    if (recorded) {
      if ('error' in recorded) throw new Error(recorded.error);
      return;
    }
    requireEvidence(this.outputDirectory, 'No saved npm compiler reproduction.');
    const repo = path.join(r.work, 'repo');
    try {
      let tool = this.tools.get(r.work);
      if (!tool) {
        try {
          const lock = parseLock(fs.readFileSync(path.join(repo, 'pnpm-lock.yaml'), 'utf8')).importers?.['.']
            ?.devDependencies;
          requireEvidence(rule.compilerInputs?.length, 'No allowlisted npm compiler inputs.');
          const pins = rule.compilerInputs.map((name) => {
            const v = lock?.[name]?.version;
            requireEvidence(typeof v === 'string' && exact.test(v), `Missing exact compiler input: ${name}.`);
            return `${name}@${v}`;
          });
          run(
            'npm',
            [
              'install',
              '--ignore-scripts',
              '--no-save',
              '--no-audit',
              '--no-fund',
              '--no-package-lock',
              `--registry=${r.registry}`,
              '--prefix',
              r.work,
              ...pins,
            ],
            r.work,
            'install locked compiler inputs',
          );
          const installed = json(path.join(r.work, 'node_modules/typescript/package.json')).version;
          requireEvidence(
            typeof installed === 'string' && installed === lock?.['typescript']?.version,
            'Installed compiler differs from the release lock.',
          );
          tool = installed;
        } catch (e) {
          tool = { error: message(e) };
        }
        this.tools.set(r.work, tool);
      }
      if (typeof tool !== 'string') throw new Error(tool.error);
      // A pre-existing lib directory or incremental build cannot witness an independent emit.
      requireEvidence(
        !fs.existsSync(path.join(repo, rule.directory, project, 'lib')),
        'npm compiler output directory already exists.',
      );
      run(
        process.execPath,
        [
          path.join(r.work, 'node_modules/typescript/bin/tsc'),
          '-p',
          `${rule.directory}/${project}/tsconfig.json`,
          '--noCheck',
          '--tsBuildInfoFile',
          path.join(r.work, `${project}.tsbuildinfo`),
        ],
        repo,
        `reproduce npm ${project} output`,
      );
      r.builds[project] = { compiler: tool };
    } catch (e) {
      r.builds[project] = { error: message(e) };
      throw e;
    }
  }

  private pair(ref: Ref, r: Release, js: Buffer): Pair {
    const { rule, file, version } = ref;
    const spec = `${rule.name}@${version}`,
      repo = path.join(r.work, 'repo');
    const writeMember = (relative: string, bytes: Buffer) => {
      const target = path.join(r.work, 'files', relative);
      if (this.outputDirectory && !fs.existsSync(target)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes, { flag: 'wx' });
      }
      requireEvidence(fs.readFileSync(target).equals(bytes), `Cached npm file differs from tarball: ${relative}`);
      return target;
    };
    const directive = /\/\/[#@][ \t]*sourceMappingURL=([^\s]+)\s*$/.exec(js.toString())?.[1];
    const mapRel = path.posix.join(path.posix.dirname(file), directive ?? path.posix.basename(file) + '.map');
    requireEvidence(
      (!directive || directive.split('/').every(safePart)) && mapRel.endsWith('.map'),
      'Unsupported npm map locator.',
    );
    if (rule.publishedOriginals && !directive) {
      if (!this.members.has(r.archive)) {
        const list = run('tar', ['-tzf', r.archive], r.work, 'list npm tarball members').toString().split('\n');
        this.members.set(r.archive, new Set(list));
      }
      if (!this.members.get(r.archive)!.has(`package/${mapRel}`)) {
        if ('source' in r)
          return {
            source: { file: writeMember(file, js), sha256: hash(js), displayPath: `${spec}/${file}` },
            stop: 'Verified published npm source; this release declares no Git repository.',
          };
        const { bytes, source } = gitSource(r, path.posix.join(rule.directory, file));
        requireEvidence(js.equals(bytes), 'Published npm source differs from the pinned Git blob.');
        return { source };
      }
    }
    requireEvidence(!('source' in r), 'No verified npm repository for the package source map.');
    const script = writeMember(file, js);
    const mapBytes = member(r, mapRel),
      map = writeMember(mapRel, mapBytes),
      raw = JSON.parse(mapBytes.toString());
    requireEvidence(
      Number(raw.version) === 3 && typeof raw.mappings === 'string' && raw.mappings,
      'Invalid npm source map.',
    );
    // Some releases ship the same module under two names and share the explicitly referenced map.
    requireEvidence(typeof raw.file === 'string' && safePart(raw.file), 'Invalid npm map.file.');
    const mappedScript = path.posix.join(path.posix.dirname(mapRel), raw.file);
    if (mappedScript !== file) {
      requireEvidence(
        directive && /\.(?:[cm]?js|jsx)$/.test(raw.file) && member(r, mappedScript).equals(js),
        'Mismatched npm map.file without a byte-identical published alias.',
      );
    }
    const consumer = new SourceMapConsumer(raw);
    consumer.eachMapping(() => {});
    const sources: Record<string, SourceFile> = Object.create(null);
    const project = file.split('/')[0]!;
    let reproduced = false;
    for (const src of consumer.sources) {
      requireEvidence(!/[:\\%?#]/.test(src) && !path.posix.isAbsolute(src), 'Non-local original in npm map.');
      const rel = path.posix.normalize(path.posix.join(path.posix.dirname(mapRel), src));
      requireEvidence(rel.split('/').every(safePart), 'npm source escapes its repository directory.');
      const { bytes: committed, source } = gitSource(r, path.posix.join(rule.directory, rel));
      const embedded = consumer.sourceContentFor(src, true);
      if (embedded != null)
        requireEvidence(committed.equals(Buffer.from(embedded)), 'npm original differs from sourcesContent.');
      else if (!reproduced) {
        requireEvidence(
          rule.tsProjects?.includes(project) && file.startsWith(`${project}/lib/`),
          'Missing sourcesContent and no allowlisted compiler project.',
        );
        this.build(rule, r, project);
        requireEvidence(
          fs.readFileSync(path.join(repo, rule.directory, file)).equals(js) &&
            fs.readFileSync(path.join(repo, rule.directory, mapRel)).equals(mapBytes),
          'npm compiler did not reproduce both JS and map bytes.',
        );
        reproduced = true;
      }
      sources[src] = source;
    }
    const sha256 = hash(js);
    return {
      source: { file: script, sha256, displayPath: `${spec}/${file}` },
      layer: { script, scriptSha256: sha256, map, mapSha256: hash(mapBytes), sources },
    };
  }

  lookup(ref: Ref, content: string | null, records: NpmReleases): Pair | Failure {
    if (!ref.version) return { error: 'Allowlisted npm package has no unambiguous exact version.' };
    if (content == null) return { error: 'Missing sourcesContent for the npm package input.' };
    const spec = `${ref.rule.name}@${ref.version}`;
    const mismatch = ref.rule.publishedOriginals
      ? 'npm tarball file differs from bundle sourcesContent.'
      : 'npm tarball JS differs from bundle sourcesContent.';
    try {
      let r = records[spec] ?? this.releases.get(spec);
      if (!r) {
        requireEvidence(this.outputDirectory, 'No saved allowlisted npm release.');
        try {
          r = this.acquire(ref.rule, ref.version);
        } catch (e) {
          r = { error: message(e) };
        }
        this.releases.set(spec, r);
      }
      records[spec] = r;
      if ('error' in r) return r;
      const releaseKey = JSON.stringify([
        spec,
        r.work,
        r.archive,
        'source' in r ? r.source : [r.repository, r.ref, r.commit],
        r.integrity,
      ]);
      if (!this.checked.has(releaseKey)) {
        requireEvidence(
          `sha512-${createHash('sha512').update(fs.readFileSync(r.archive)).digest('base64')}` === r.integrity,
          'npm tarball integrity mismatch.',
        );
        const published = JSON.parse(member(r, 'package.json').toString());
        packageIdentity(published, ref.rule, ref.version);
        if ('source' in r) {
          requireEvidence(
            r.source === 'tarball' && ref.rule.publishedOriginals && published.repository === undefined,
            'Invalid archive-only npm release.',
          );
        } else {
          const repo = path.join(r.work, 'repo');
          const revision = ref.rule.revision;
          requireEvidence(
            published.repository !== undefined &&
              r.repository === ref.rule.repository &&
              /^[0-9a-f]{40}$/.test(r.commit) &&
              (r.ref === r.commit || ('tag' in revision && r.ref === `refs/tags/${revision.tag(ref.version)}`)) &&
              normalizeRepo(run('git', ['remote', 'get-url', 'origin'], repo, 'npm remote check').toString().trim()) ===
                ref.rule.repository,
            'Saved npm checkout is not the allowlisted release.',
          );
          if ('commitPrereleaseOf' in revision) checkCommitSuffix(ref.version, r.commit, published.gitHead);
          packageIdentity(
            JSON.parse(
              run(
                'git',
                ['show', `${r.commit}:${path.posix.join(ref.rule.directory, 'package.json')}`],
                repo,
                'npm Git package identity',
              ).toString(),
            ),
            ref.rule,
            ref.version,
            true,
          );
          requireEvidence(
            run('git', ['rev-parse', 'HEAD'], path.join(r.work, 'repo'), 'npm commit check').toString().trim() ===
              r.commit,
            'npm commit changed.',
          );
        }
        this.checked.add(releaseKey);
      }
      const key = JSON.stringify([releaseKey, ref.file]);
      let pair = this.pairs.get(key);
      if (!pair) {
        const js = member(r, ref.file);
        // A different bundle can have a different build of the same name/version. Never cache this decision by path.
        if (!js.equals(Buffer.from(content))) return { error: mismatch };
        try {
          pair = this.pair(ref, r, js);
        } catch (e) {
          pair = { error: message(e) };
        }
        this.pairs.set(key, pair);
      }
      if (!('error' in pair) && pair.source.sha256 !== hash(content)) return { error: mismatch };
      return pair;
    } catch (e) {
      return { error: message(e) };
    }
  }
}
