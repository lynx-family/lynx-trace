// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.

import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { RawSourceMap, SourceMapConsumer } from 'source-map-js';
import { parse } from 'acorn';
import { OriginalPositions } from './original_position';
import { pairGeckoMaps } from './gecko_map_pairing';
import { CoreNpmSources, NpmReleases, NPM_MATERIALS_DIRECTORY } from './npm_source_packages';
import type { SourcePreparation } from './source_preparation';
import type { UnboundScript } from './frontend_coverage';
import { checkBuildPlatform, type LynxBuildPlatform } from './lynx_build_platform';
import {
  canonicalRepositoryUrl,
  isLynxSourceRepository,
  LynxSourceSelection,
  MINIMUM_TRACE_LYNX_VERSION,
  requestedLynxSource,
  traceLynxVersionInvalidReason,
} from './lynx_source_selection';

export interface FrontendProject {
  id: string;
  root: string;
  outputDirs?: string[];
  /** Explicit prebuilt inputs, relative to the config directory; replaces output scanning. */
  artifactFiles?: {
    script: string;
    map?: string;
    mapFromResVersion?: string;
    /** When present, bind only where a high-confidence source-preflight result applies. [] means prepared, not bound. */
    snapshotChecks?: { instanceId: number; preflight: string }[];
  }[];
  /** Non-adjacent maps for intermediate files in this checkout. Never runtime binding candidates. */
  intermediateMaps?: { script: string; map: string }[];
  /** For plain node_modules paths only: exact package versions established from this project's lockfile. */
  npmPackageVersions?: Record<string, string>;
  /** Preparation output: local immutable release material for offline revalidation. */
  npmReleases?: NpmReleases;
  /** Acquisition provenance, independent of the original source repository. */
  artifactOrigin?: { kind: 'local' | 'git' | 'url'; locator: string; ref?: string; commit?: string };
  /** Exact runtime URL prefixes; use when pages produce identical script names. */
  scriptPrefixes?: string[];
  /** Public runtime names can hide prod/dev variants; aliases always require offset verification. */
  scriptAliases?: Record<string, string[]>;
  lynx?: {
    selection: LynxSourceSelection;
    /** Source-selection provenance; automatic Trace resolution needs no user approval. */
    consent: 'user-specified' | 'trace-version-resolved' | 'trace-version-approved';
    statement: string;
    platform: string;
    buildPlatform: LynxBuildPlatform;
  };
  origin?: { kind: 'local' | 'git'; url?: string; ref?: string; linkTemplate?: string };
  abandoned?: { reason: string; userConfirmed: true };
}

interface FrontendConfig {
  version: 1;
  projects: FrontendProject[];
}

export interface SourceFile {
  file: string;
  sha256: string;
  /** File bytes match project.commit, so a remote permalink is accurate. */
  tracked?: boolean;
  inputMatch?: 'without-map-comment';
  /** Dependency path and immutable Git URL, independent of the application checkout. */
  displayPath?: string;
  permalink?: string;
}

export interface MapLayer {
  script: string;
  map?: string;
  inlineMap?: true;
  scriptSha256: string;
  mapSha256?: string;
  sources: Record<string, SourceFile>;
  stops?: Record<string, string>;
}

interface FrontendArtifact extends MapLayer {
  projectId: string;
  intermediateMaps?: Record<string, MapLayer>;
  snapshotBindings?: {
    instanceId: number;
    sha256: string;
    scriptId: number;
    filename: string;
    crossSnapshot?: {
      traceSha256: string;
      witnessSha256: string;
      witnessScriptId: number;
      sharedDefinitions: number;
      proofSha256: string;
    };
  }[];
  mapFromResVersion?: string;
}

export interface PreparedFrontend {
  version: 1;
  projects: (FrontendProject & { commit?: string })[];
  artifacts: FrontendArtifact[];
  warnings: string[];
  digest: string;
  confirmation?: { digest: string; statement: string; at: string };
}

export interface NodeSourceLocation {
  script: string;
  scriptId: number;
  offset?: number;
  generatedLine?: number;
  generatedColumn?: number;
  generatedUrl?: string;
  projectId?: string;
  file?: string;
  line?: number;
  column?: number;
  /** Text from the paired map, not a verified file in the project checkout. */
  embeddedSource?: boolean;
  url?: string;
  snippet?: string;
  snippetStartLine?: number;
  generatedSnippet?: {
    before: string;
    after: string;
    truncatedBefore: boolean;
    truncatedAfter: boolean;
  };
  error?: string;
  chainId?: number;
}

export interface SourceHop {
  map: string;
  mapSha256: string;
  inline?: true;
  file: string;
  line: number;
  column?: number;
  origin: 'repository' | 'local' | 'sourcesContent';
  exact: boolean;
  inputMatch?: 'without-map-comment';
  url?: string;
  /** Bounded excerpt for intermediate layers; the terminal excerpt lives on the location. */
  excerpt?: string;
  /** One-based. Older reports have only the hit line. */
  excerptStartLine?: number;
}

export interface SnapshotSourceLocations {
  nodes: Record<string, NodeSourceLocation>;
  chains?: SourceHop[][];
  /** Snapshot-scoped script inventory, including entries without object locations. */
  bindings?: Record<
    string,
    {
      script: string;
      candidates: { projectId: string; script: string }[];
      selected?: { projectId: string; script: string };
    }
  >;
  runtimeMatches?: Record<
    string,
    {
      selected?: string;
      error?: string;
      nextAction?: 'rebuild-core-from-revision';
      candidates: { script: string; sha256: string; bytes: number; matched: number; total: number }[];
    }
  >;
}

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const SOURCE_CACHE_VERSION = 12;
const hashFile = (file: string) => hash(fs.readFileSync(file));
const git = (root: string, args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function contained(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function filesIn(directory: string): string[] {
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error(`Frontend output directory is missing: ${directory}`);
  }
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      if (entry.isDirectory() && entry.name === NPM_MATERIALS_DIRECTORY) return [];
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? filesIn(file) : entry.isFile() ? [file] : [];
    });
}

/** Build machines often embed absolute paths. Require a unique suffix and matching content. */
function sourceCandidates(root: string, source: string, expected?: string | null, mapFile?: string): string[] {
  let normalized: string;
  try {
    normalized = source.startsWith('file:') ? fileURLToPath(source) : decodeURIComponent(source);
  } catch {
    return [];
  }
  const segments = normalized.replace(/\\/g, '/').split('/').filter(Boolean);
  const matches = new Set<string>();
  if (mapFile) {
    const candidate = path.resolve(path.dirname(mapFile), normalized);
    // The map may be reached via a symlink to the checkout or its parent (e.g. macOS /var).
    // Compare canonical paths before reading any candidate bytes.
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const real = fs.realpathSync(candidate);
      // A workspace symlink may traverse node_modules but resolve to tracked repository source.
      // Installed dependencies remain excluded, even when their store lives under the root.
      if (
        contained(root, real) &&
        !path.relative(root, real).split(path.sep).includes('node_modules') &&
        (expected == null || fs.readFileSync(real, 'utf8') === expected)
      )
        matches.add(real);
    }
  }
  // Maps acquired separately still refer to their original build layout (e.g. ../src/App.tsx).
  // Rebase only leading traversal; every candidate must remain inside the specified source root.
  while (segments[0] === '..' || segments[0] === '.') segments.shift();
  if (segments.includes('..') || segments.includes('node_modules')) return [...matches];
  for (let start = 0; start < segments.length; start++) {
    const candidate = path.resolve(root, ...segments.slice(start));
    if (!contained(root, candidate) || !fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
    const real = fs.realpathSync(candidate);
    if (!contained(root, real) || path.relative(root, real).split(path.sep).includes('node_modules')) continue;
    if (expected !== undefined && expected !== null && fs.readFileSync(real, 'utf8') !== expected) continue;
    matches.add(real);
  }
  return [...matches];
}

export function findSource(
  root: string,
  source: string,
  expected?: string | null,
  mapFile?: string,
): string | undefined {
  const matches = sourceCandidates(root, source, expected, mapFile);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Inline maps belong to the unchanged generated script; never strip their data URL. */
export function loadSourceMap(
  script: string,
  explicitMap?: string,
): { raw: RawSourceMap; file: string; inlineMap?: true } | undefined {
  if (explicitMap) return { raw: JSON.parse(fs.readFileSync(explicitMap, 'utf8')), file: explicitMap };
  const text = fs.readFileSync(script, 'utf8');
  const inline = /\/\/[#@]\s*sourceMappingURL=(data:application\/json[^\r\n]*)\s*$/.exec(text)?.[1];
  if (inline) {
    const comma = inline.indexOf(',');
    const payload = inline.slice(comma + 1).trim();
    const json = inline.slice(0, comma).includes(';base64')
      ? Buffer.from(payload, 'base64').toString('utf8')
      : decodeURIComponent(payload);
    return { raw: JSON.parse(json), file: script, inlineMap: true };
  }
  const file = `${script}.map`;
  return fs.existsSync(file) ? { raw: JSON.parse(fs.readFileSync(file, 'utf8')), file } : undefined;
}

/** Discover the graph at preparation time so the manifest digest covers every eligible hop. */
function prepareLayers(
  project: PreparedFrontend['projects'][number],
  first: MapLayer,
  raw: RawSourceMap,
  fileInfo: (file: string) => SourceFile,
  npm: CoreNpmSources | undefined,
  warnings: string[],
  savedOnly: boolean,
): Record<string, MapLayer> | undefined {
  const layers: Record<string, MapLayer> = Object.create(null);
  const pending: [MapLayer, RawSourceMap][] = [[first, raw]];
  const declared = new Map<string, string | null>();
  for (const { script, map } of project.intermediateMaps ?? []) {
    declared.set(script, !declared.has(script) || declared.get(script) === map ? map : null);
  }
  for (let i = 0; i < pending.length; i++) {
    const [layer, map] = pending[i]!;
    const consumer = new SourceMapConsumer(map);
    consumer.eachMapping(() => {}); // Force validation of lazy mappings.
    for (const source of consumer.sources) {
      const stop = (reason: string) => ((layer.stops ??= Object.create(null))[source] = reason);
      const content = consumer.sourceContentFor(source, true);
      const dependency = npm?.identify(source, project.root, project.npmPackageVersions);
      // An older manifest may know other packages but predate this allowlist entry.
      const saved = dependency && project.npmReleases?.[`${dependency.rule.name}@${dependency.version}`];
      if (npm && dependency && (!savedOnly || saved || !dependency.version || content == null)) {
        const matched = npm.lookup(dependency, content, (project.npmReleases ??= {}));
        if ('error' in matched) {
          if (content != null && !/\.(?:[cm]?js|jsx)$/.test(source))
            warnings.push(`${project.id}: ${source}: ${matched.error}`);
          else stop(matched.error);
        } else {
          layer.sources[source] = matched.source;
          if (matched.layer) layers[matched.source.file] = matched.layer;
          if (matched.stop) stop(matched.stop);
        }
        continue;
      }
      if (layer !== first && content == null) {
        stop('Missing sourcesContent for the next mapped source.');
        continue;
      }
      const candidates = sourceCandidates(project.root, source, undefined, layer.map);
      if (!candidates.length) continue; // May still use sourcesContent offline.
      const js = /\.(?:[cm]?js|jsx)$/i.test(source);
      const expected = content == null ? undefined : Buffer.from(content);
      const matches = candidates.flatMap((file) => {
        const bytes = fs.readFileSync(file);
        if (!expected || bytes.equals(expected)) return [{ file, stripped: false }];
        if (
          js &&
          bytes.subarray(0, expected.length).equals(expected) &&
          /[\r\n]$/.test(content!) &&
          /^\/\/[#@][ \t]*sourceMappingURL=[^\r\n]+(?:\r\n|\r|\n)?$/.test(
            bytes.subarray(expected.length).toString('utf8'),
          )
        ) {
          return [{ file, stripped: true }];
        }
        return [];
      });
      if (matches.length !== 1) {
        stop(matches.length ? 'Ambiguous checkout source.' : 'Checkout source differs from sourcesContent.');
        continue;
      }
      const { file, stripped } = matches[0]!;
      layer.sources[source] = {
        ...fileInfo(file),
        ...(stripped ? { inputMatch: 'without-map-comment' as const } : {}),
      };
      const explicit = declared.get(file);
      if (explicit === null) {
        stop('Multiple intermediate maps supplied for this source.');
        continue;
      }
      const directive = /(?:^|[\r\n])\/\/[#@]\s*sourceMappingURL=([^\r\n]+)\s*$/
        .exec(stripped ? fs.readFileSync(file, 'utf8') : (content ?? ''))?.[1]
        ?.trim();
      if (!explicit && !js && !directive && !fs.existsSync(`${file}.map`)) continue;
      if (!expected) {
        stop('Missing sourcesContent to verify the next map input.');
        continue;
      }
      if (layers[file]) continue;
      try {
        let sidecar = explicit;
        if (!sidecar && !directive?.startsWith('data:')) {
          if (directive && (/^[\w+.-]+:/.test(directive) || directive.startsWith('//'))) {
            stop('External map URL is not a prepared local artifact.');
            continue;
          }
          sidecar = directive ? path.resolve(path.dirname(file), decodeURIComponent(directive)) : `${file}.map`;
          if (
            !fs.statSync(sidecar, { throwIfNoEntry: false })?.isFile() ||
            !contained(project.root, fs.realpathSync(sidecar))
          ) {
            stop('No further local source map was supplied.');
            continue;
          }
        }
        const next = loadSourceMap(file, sidecar);
        if (
          !next ||
          Number(next.raw.version) !== 3 ||
          !next.raw.mappings ||
          !Array.isArray(next.raw.sources) ||
          (!explicit && !directive && !next.raw.file) ||
          (next.raw.file && path.basename(next.raw.file) !== path.basename(file))
        ) {
          stop('Invalid intermediate map or mismatched map.file.');
          continue;
        }
        new SourceMapConsumer(next.raw).eachMapping(() => {});
        const child: MapLayer = {
          script: file,
          scriptSha256: layer.sources[source]!.sha256,
          map: next.file,
          ...(next.inlineMap ? { inlineMap: true } : {}),
          mapSha256: hashFile(next.file),
          sources: Object.create(null),
        };
        layers[file] = child;
        pending.push([child, next.raw]);
      } catch {
        stop('Cannot read or decode the intermediate map.');
      }
    }
  }
  return Object.keys(layers).length ? layers : undefined;
}

function manifestDigest(manifest: Omit<PreparedFrontend, 'digest'>): string {
  return hash(
    JSON.stringify({
      version: manifest.version,
      projects: manifest.projects,
      artifacts: manifest.artifacts,
      warnings: manifest.warnings,
    }),
  );
}

export function prepareFrontend(
  config: FrontendConfig,
  base: string,
  gecko?: SourcePreparation['gecko'],
  npm?: CoreNpmSources,
): PreparedFrontend {
  if (config.version !== 1 || !Array.isArray(config.projects) || !config.projects.length) {
    throw new Error('Expected frontend config version 1 with at least one project.');
  }
  const projects: PreparedFrontend['projects'] = [];
  const artifacts: FrontendArtifact[] = [];
  const warnings: string[] = [];
  const ids = new Set<string>();
  const offlineNpm = new CoreNpmSources();
  for (const input of pairGeckoMaps(config.projects, base, gecko)) {
    if (!input.id || ids.has(input.id)) throw new Error('Frontend project IDs must be nonempty and unique.');
    ids.add(input.id);
    if (input.abandoned) {
      if (input.abandoned.userConfirmed !== true || !input.abandoned.reason?.trim()) {
        throw new Error(`Abandoning ${input.id} requires the user's explicit agreement and reason.`);
      }
      projects.push(input);
      continue;
    }
    if (!input.root || (input.origin && !['local', 'git'].includes(input.origin.kind))) {
      throw new Error(`Frontend project ${input.id} requires a root and a valid origin kind.`);
    }
    const root = fs.realpathSync(path.resolve(base, input.root));
    if (input.artifactFiles !== undefined) {
      if (
        !Array.isArray(input.artifactFiles) ||
        !input.artifactFiles.length ||
        input.artifactFiles.some(
          (file) =>
            !file ||
            typeof file.script !== 'string' ||
            !file.script.trim() ||
            (file.map !== undefined && (typeof file.map !== 'string' || !file.map.trim())) ||
            (input.lynx && file.snapshotChecks !== undefined) ||
            (file.snapshotChecks !== undefined &&
              (!Array.isArray(file.snapshotChecks) ||
                file.snapshotChecks.some(
                  (c) =>
                    !c ||
                    !Number.isSafeInteger(c.instanceId) ||
                    c.instanceId < 0 ||
                    typeof c.preflight !== 'string' ||
                    !c.preflight.trim(),
                ))),
        )
      ) {
        throw new Error(
          `Explicit artifactFiles require nonempty script paths; Lynx entries require a map and use runtime offset checks: ${input.id}`,
        );
      }
    }
    if (
      input.artifactOrigin &&
      (!['local', 'git', 'url'].includes(input.artifactOrigin.kind) ||
        !input.artifactOrigin.locator?.trim() ||
        (input.artifactOrigin.kind === 'git' && !input.artifactOrigin.ref?.trim()))
    ) {
      throw new Error(`Invalid artifact acquisition provenance: ${input.id}`);
    }
    if (input.lynx) {
      const { selection, consent, statement, platform } = input.lynx;
      if (
        consent !== 'user-specified' &&
        selection.kind === 'version' &&
        traceLynxVersionInvalidReason(selection.requested)
      ) {
        throw new Error(
          `Invalid Trace-derived Lynx version ${selection.requested}; minimum is ${MINIMUM_TRACE_LYNX_VERSION}. Treat it as a missing tag even if the tag exists and request source/revision input.`,
        );
      }
      const requested = requestedLynxSource({
        lynxVersion: selection.kind === 'version' ? selection.requested : undefined,
        lynxVersionRef: selection.kind === 'version' ? selection.ref : undefined,
        lynxCommit: selection.kind === 'commit' ? selection.requested : undefined,
        lynxBranch: selection.kind === 'branch' ? selection.requested : undefined,
      });
      if (
        !requested ||
        requested.ref !== selection.ref ||
        !['user-specified', 'trace-version-resolved', 'trace-version-approved'].includes(consent) ||
        !statement?.trim() ||
        !platform?.trim() ||
        (consent !== 'user-specified' && selection.kind !== 'version') ||
        input.origin?.kind !== 'git' ||
        !isLynxSourceRepository(input.origin.url ?? '') ||
        input.origin.ref !== selection.ref
      ) {
        throw new Error(`Invalid Lynx revision, source provenance or origin for ${input.id}.`);
      }
    } else if (input.scriptAliases) {
      throw new Error('Runtime script aliases require Lynx build provenance.');
    }
    const project: PreparedFrontend['projects'][number] = {
      ...input,
      root,
      outputDirs: input.artifactFiles ? [] : (input.outputDirs ?? ['dist']).map((dir) => path.resolve(root, dir)),
      ...(input.intermediateMaps
        ? {
            intermediateMaps: input.intermediateMaps.map(({ script, map }) => ({
              script: fs.realpathSync(path.resolve(base, script)),
              map: path.resolve(base, map),
            })),
          }
        : {}),
      ...(input.artifactFiles
        ? {
            artifactFiles: input.artifactFiles.map((file) => ({
              script: path.resolve(base, file.script),
              ...(file.map ? { map: path.resolve(base, file.map) } : {}),
              ...(file.mapFromResVersion ? { mapFromResVersion: file.mapFromResVersion } : {}),
              ...(file.snapshotChecks !== undefined
                ? {
                    snapshotChecks: file.snapshotChecks.map((check) => ({
                      instanceId: check.instanceId,
                      preflight: path.resolve(base, check.preflight),
                    })),
                  }
                : {}),
            })),
          }
        : {}),
    };
    // Release receipts are output from this acquisition, not online acquisition instructions.
    if (npm) delete project.npmReleases;
    if (input.origin?.kind === 'git') {
      if (!input.origin.url || !input.origin.ref) throw new Error(`Git project ${input.id} requires URL and ref.`);
      if (fs.realpathSync(git(root, ['rev-parse', '--show-toplevel'])) !== root) {
        throw new Error(`${root} must be the requested repository root.`);
      }
      if (
        canonicalRepositoryUrl(git(root, ['remote', 'get-url', 'origin'])) !== canonicalRepositoryUrl(input.origin.url)
      ) {
        throw new Error(`Git origin does not match the requested URL: ${input.id}`);
      }
      project.commit = git(root, ['rev-parse', 'HEAD']);
      const requested = git(root, ['rev-parse', '--verify', `${input.origin.ref}^{commit}`]);
      if (requested !== project.commit) throw new Error(`Checkout does not match requested ref: ${input.id}`);
      if (input.lynx) checkBuildPlatform(input.lynx.buildPlatform, input.lynx.platform, root, project.commit);
      if (!input.lynx && git(root, ['status', '--porcelain', '--untracked-files=no'])) {
        throw new Error(`Git project ${input.id} has tracked changes; remote source links would be inaccurate.`);
      }
    }
    projects.push(project);
    const fileInfos = new Map<string, SourceFile>();
    const fileInfo = (file: string): SourceFile => {
      let info = fileInfos.get(file);
      if (!info) {
        const sha256 = hashFile(file);
        let tracked = false;
        if (project.commit) {
          try {
            tracked =
              hash(
                execFileSync('git', ['-C', root, 'show', `${project.commit}:${path.relative(root, file)}`], {
                  stdio: ['ignore', 'pipe', 'pipe'],
                }),
              ) === sha256;
          } catch {
            /* Generated or changed files do not get commit links. */
          }
        }
        info = { file, sha256, tracked };
        fileInfos.set(file, info);
      }
      return info;
    };
    let count = 0;
    const entries: NonNullable<FrontendProject['artifactFiles']> =
      project.artifactFiles ??
      [...new Set(project.outputDirs!.flatMap(filesIn).filter((file) => /\.(?:c|m)?js$/.test(file)))].map((script) => ({
        script,
        map: undefined,
      }));
    if (new Set(entries.map((entry) => entry.script)).size !== entries.length) {
      throw new Error(`Duplicate generated script in artifactFiles: ${input.id}`);
    }
    for (const entry of entries) {
      const { script, map } = entry;
      const loaded = loadSourceMap(script, map);
      if (!loaded && project.lynx && project.artifactFiles) throw new Error(`Lynx entries require a map: ${script}`);
      if (!loaded && !project.artifactFiles) continue;
      const scriptSha256 = hashFile(script);
      const checks = entry.snapshotChecks;
      const scope =
        checks === undefined
          ? {}
          : {
              snapshotBindings: checks.map(({ instanceId, preflight }) => {
                const bytes = fs.readFileSync(preflight);
                const proof = JSON.parse(bytes.toString('utf8'));
                if (
                  proof?.status !== 'matched' ||
                  proof.confidence !== 'high' ||
                  proof.generated_sha256 !== scriptSha256 ||
                  !/^[a-f0-9]{64}$/.test(proof.snapshot_sha256) ||
                  !Number.isSafeInteger(proof.script_id) ||
                  proof.script_id < 0 ||
                  typeof proof.filename !== 'string' ||
                  !proof.filename
                ) {
                  throw new Error(`Invalid or stale snapshot preflight for ${input.id}: ${preflight}`);
                }
                const cross = proof.cross_snapshot;
                if (
                  cross !== undefined &&
                  (!cross ||
                    cross.target_instance_id !== instanceId ||
                    typeof cross.trace_sha256 !== 'string' ||
                    !/^[a-f0-9]{64}$/.test(cross.trace_sha256) ||
                    typeof cross.witness_snapshot_sha256 !== 'string' ||
                    !/^[a-f0-9]{64}$/.test(cross.witness_snapshot_sha256) ||
                    cross.witness_snapshot_sha256 === proof.snapshot_sha256 ||
                    !Number.isSafeInteger(cross.witness_script_id) ||
                    cross.witness_script_id < 0 ||
                    !Array.isArray(cross.shared_definitions) ||
                    cross.shared_definitions.some(
                      (definition: { source_offset: number; node_id: number } | null) =>
                        !definition ||
                        !Number.isSafeInteger(definition.source_offset) ||
                        definition.source_offset < 0 ||
                        !Number.isSafeInteger(definition.node_id) ||
                        definition.node_id < 0,
                    ) ||
                    new Set(
                      cross.shared_definitions.map((definition: { source_offset: number }) => definition.source_offset),
                    ).size < 3 ||
                    new Set(cross.shared_definitions.map((definition: { node_id: number }) => definition.node_id))
                      .size !== cross.shared_definitions.length)
                ) {
                  throw new Error(`Invalid cross-snapshot preflight for ${input.id}: ${preflight}`);
                }
                return {
                  instanceId,
                  sha256: String(proof.snapshot_sha256),
                  scriptId: Number(proof.script_id),
                  filename: String(proof.filename),
                  ...(cross
                    ? {
                        crossSnapshot: {
                          traceSha256: cross.trace_sha256,
                          witnessSha256: String(cross.witness_snapshot_sha256),
                          witnessScriptId: Number(cross.witness_script_id),
                          sharedDefinitions: cross.shared_definitions.length,
                          proofSha256: hash(bytes),
                        },
                      }
                    : {}),
                };
              }),
            };
      if (!loaded) {
        if (!fs.statSync(script).size) throw new Error(`Empty generated script: ${script}`);
        artifacts.push({ projectId: input.id, script, scriptSha256, ...scope, sources: {} });
        warnings.push(`${input.id}: no sourcemap for ${script}; generated JavaScript locations only.`);
        count++;
        continue;
      }
      const { raw, file: mapFile, inlineMap } = loaded;
      if (Number(raw.version) !== 3 || !raw.mappings || !Array.isArray(raw.sources)) {
        throw new Error(`Invalid or empty source map: ${mapFile}`);
      }
      if (!fs.statSync(script).size) throw new Error(`Empty generated script: ${script}`);
      if (raw.file && path.basename(raw.file) !== path.basename(script)) {
        warnings.push(
          `${input.id}: map.file=${raw.file} differs from ${path.basename(script)}; verify the build pair.`,
        );
      }
      const artifact: FrontendArtifact = {
        projectId: input.id,
        script,
        map: mapFile,
        ...(inlineMap ? { inlineMap } : {}),
        scriptSha256,
        ...scope,
        mapSha256: hashFile(mapFile),
        ...(entry.mapFromResVersion ? { mapFromResVersion: entry.mapFromResVersion } : {}),
        sources: Object.create(null),
      };
      artifact.intermediateMaps = prepareLayers(
        project,
        artifact,
        raw,
        fileInfo,
        project.lynx ? undefined : (npm ?? (project.npmReleases ? offlineNpm : undefined)),
        warnings,
        !npm,
      );
      artifacts.push(artifact);
      count++;
    }
    if (!count)
      throw new Error(`No nonempty JS + v3 sourcemap pairs found for ${input.id}. Build with sourcemaps first.`);
    for (const script of Object.keys(input.scriptAliases ?? {})) {
      if (!artifacts.some((artifact) => artifact.projectId === input.id && path.basename(artifact.script) === script)) {
        throw new Error(`Declared runtime script has no validated JS + sourcemap pair: ${input.id}/${script}`);
      }
    }
  }
  const manifest = { version: 1 as const, projects, artifacts, warnings };
  return { ...manifest, digest: manifestDigest(manifest) };
}

export function readLynxSources(file: string): PreparedFrontend {
  const manifest = readFrontend(file);
  if (!manifest.artifacts.length || manifest.projects.some((project) => !project.lynx || project.abandoned)) {
    throw new Error('A Lynx manifest must contain only built Lynx projects with source provenance.');
  }
  return manifest;
}

/** Keep frontend and runtime preparation records independent while resolving sources together. */
export function combineSources(frontend?: PreparedFrontend, lynx?: PreparedFrontend): PreparedFrontend | undefined {
  if (!frontend || !lynx) return frontend ?? lynx;
  const projects = [...frontend.projects, ...lynx.projects];
  if (new Set(projects.map((project) => project.id)).size !== projects.length) {
    throw new Error('Frontend and Lynx project IDs must be distinct.');
  }
  const combined = {
    version: 1 as const,
    projects,
    artifacts: [...frontend.artifacts, ...lynx.artifacts],
    warnings: [...frontend.warnings, ...lynx.warnings],
  };
  return { ...combined, digest: manifestDigest(combined) };
}

export function readFrontend(file: string): PreparedFrontend {
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as PreparedFrontend;
  if (manifest.version !== 1 || manifest.digest !== manifestDigest(manifest)) {
    throw new Error('Frontend manifest was changed. Run frontend-prepare again.');
  }
  const current = prepareFrontend({ version: 1, projects: manifest.projects }, path.dirname(file));
  if (current.digest !== manifest.digest) {
    throw new Error('Frontend artifacts or sources changed. Run frontend-prepare again before analysis.');
  }
  return manifest;
}

export function confirmFrontend(file: string, digest: string, statement: string): PreparedFrontend {
  const manifest = readFrontend(file);
  if (digest !== manifest.digest || !statement.trim())
    throw new Error('Exact artifact digest and user confirmation are required.');
  manifest.confirmation = { digest, statement, at: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  return manifest;
}

/** PrimJS offsets count UTF-8 bytes; sourcemap columns count UTF-16 code units. */
export function generatedPosition(script: Buffer, offset: number): { line: number; column: number } {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > script.length) throw new Error('Invalid source_offset.');
  if (offset < script.length && (script[offset]! & 0xc0) === 0x80)
    throw new Error('source_offset splits a UTF-8 character.');
  const prefix = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(script.subarray(0, offset));
  const lines = prefix.split(/\r\n|\r|\n|\u2028|\u2029/);
  return { line: lines.length, column: lines[lines.length - 1]!.length };
}

/** Bounded context around a validated UTF-8 byte boundary, without splitting code points. */
function generatedSnippet(script: Buffer, offset: number): NonNullable<NodeSourceLocation['generatedSnippet']> {
  const beforeLimit = 80;
  const afterLimit = 160;
  let start = Math.max(0, offset - beforeLimit * 4);
  let end = Math.min(script.length, offset + afterLimit * 4);
  while (start < offset && (script[start]! & 0xc0) === 0x80) start++;
  while (end < script.length && (script[end]! & 0xc0) === 0x80) end--;
  const before = Array.from(script.subarray(start, offset).toString('utf8')).slice(-beforeLimit).join('');
  const after = Array.from(script.subarray(offset, end).toString('utf8')).slice(0, afterLimit).join('');
  return {
    before,
    after,
    truncatedBefore: Buffer.byteLength(before) < offset,
    truncatedAfter: offset + Buffer.byteLength(after) < script.length,
  };
}

function sourceUrl(
  project: PreparedFrontend['projects'][number],
  file: SourceFile,
  line: number,
  column: number | undefined,
): string | undefined {
  if (file.displayPath) {
    if (file.permalink && file.tracked) return `${file.permalink}#L${line}`;
    return `${pathToFileURL(file.file).href}#L${line}${column === undefined ? '' : `:${column}`}`;
  }
  if (project.origin?.kind !== 'git')
    return `${pathToFileURL(file.file).href}#L${line}${column === undefined ? '' : `:${column}`}`;
  if (!project.commit || !file.tracked) return undefined;
  const relative = path.relative(project.root, file.file).split(path.sep).map(encodeURIComponent).join('/');
  const repo = canonicalRepositoryUrl(project.origin.url!);
  if (project.origin.linkTemplate) {
    if (column === undefined && project.origin.linkTemplate.includes('{column}')) return undefined;
    const values: Record<string, string> = {
      repo,
      commit: project.commit,
      ref: encodeURIComponent(project.origin.ref!),
      path: relative,
      line: String(line),
      column: String(column),
    };
    const url = project.origin.linkTemplate.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');
    return /^https?:\/\//.test(url) ? url : undefined;
  }
  if (/^https:\/\/github\.com\//.test(repo)) return `${repo}/blob/${project.commit}/${relative}#L${line}`;
  if (/^https:\/\/[^/]*gitlab[^/]*\//.test(repo)) return `${repo}/-/blob/${project.commit}/${relative}#L${line}`;
  return undefined;
}

/** The map line is one-based, the UTF-16 column is zero-based. Bound minified neighbors as well as the hit. */
export function intermediateExcerpt(lines: readonly string[], line: number, column: number) {
  const excerptStartLine = Math.max(1, line - 2);
  const excerpt = lines
    .slice(excerptStartLine - 1, line + 2)
    .map((text, i) => {
      if (text.length <= 240) return text;
      let start = i + excerptStartLine === line ? Math.max(0, column - 80) : 0;
      let end = Math.min(text.length, start + 240);
      if (start > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
      if (end < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(end))) end++;
      return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
    })
    .join('\n');
  return { excerptStartLine, excerpt };
}

export class FrontendSourceResolver {
  private readonly cache: Record<string, NodeSourceLocation & { chain?: SourceHop[] }>;
  private readonly consumers = new Map<string, OriginalPositions>();
  private readonly originalLines = new Map<string, string[]>();
  private readonly scripts = new Map<string, Buffer>();
  private readonly functionOffsets = new Map<string, Set<number>>();
  hits = 0;
  misses = 0;

  constructor(
    private readonly manifest: PreparedFrontend,
    private readonly cachePath: string,
  ) {
    let cache;
    try {
      cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    } catch {
      /* First render. */
    }
    this.cache = cache?.version === SOURCE_CACHE_VERSION && cache.digest === manifest.digest ? cache.entries : {};
  }

  private candidates(
    filename: string,
    scriptId: number,
    instanceId?: number,
    sha256?: string,
    traceSha256?: string,
  ): FrontendArtifact[] {
    const name = filename.replace(/[?#].*$/, '');
    return this.manifest.artifacts.filter((artifact) => {
      if (
        artifact.snapshotBindings &&
        !artifact.snapshotBindings.some(
          (b) =>
            b.instanceId === instanceId &&
            b.sha256 === sha256 &&
            b.scriptId === scriptId &&
            b.filename === filename &&
            (!b.crossSnapshot || b.crossSnapshot.traceSha256 === traceSha256),
        )
      )
        return false;
      const project = this.manifest.projects.find((item) => item.id === artifact.projectId)!;
      if (project.scriptPrefixes?.length && !project.scriptPrefixes.some((prefix) => name.startsWith(prefix)))
        return false;
      const names = project.scriptAliases?.[path.basename(artifact.script)] ?? [path.basename(artifact.script)];
      return names.some((alias) => name === alias || name.endsWith(`/${alias}`));
    });
  }

  private script(artifact: FrontendArtifact): Buffer {
    if (!this.scripts.has(artifact.script)) this.scripts.set(artifact.script, fs.readFileSync(artifact.script));
    return this.scripts.get(artifact.script)!;
  }

  private offsets(artifact: FrontendArtifact): Set<number> {
    if (!this.functionOffsets.has(artifact.script)) {
      const text = this.script(artifact).toString('utf8');
      const ast = parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
      const starts = new Set<number>();
      const visit = (node: any) => {
        if (!node || typeof node !== 'object') return;
        // PrimJS points class constructors at the `class` token, including synthesized constructors.
        if (
          [
            'FunctionDeclaration',
            'FunctionExpression',
            'ArrowFunctionExpression',
            'ClassDeclaration',
            'ClassExpression',
          ].includes(node.type)
        ) {
          starts.add(node.start);
        }
        if ((node.type === 'Property' && node.method) || node.type === 'MethodDefinition') {
          starts.add(node.start);
          starts.add(node.key.start); // Static method locations omit the `static` keyword.
        }
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) value.forEach(visit);
          else if (value && typeof value === 'object') visit(value);
        }
      };
      visit(ast);
      const bytes = new Set<number>();
      let previous = 0;
      let offset = 0;
      for (const start of [...starts].sort((a, b) => a - b)) {
        offset += Buffer.byteLength(text.slice(previous, start));
        bytes.add(offset);
        previous = start;
      }
      this.functionOffsets.set(artifact.script, bytes);
    }
    return this.functionOffsets.get(artifact.script)!;
  }

  private resolve(
    location: NodeSourceLocation,
    candidates: FrontendArtifact[],
    runtime?: NonNullable<SnapshotSourceLocations['runtimeMatches']>[string],
    failure?: string,
  ): NodeSourceLocation & { chain?: SourceHop[] } {
    // Runtime decisions are snapshot-scoped, including failure/ambiguity. Never reuse a decision
    // from another snapshot solely because script IDs and one offset happen to coincide.
    const key = hash(
      JSON.stringify([
        location,
        candidates.map((a) => [a.projectId, a.script]),
        runtime?.selected ?? runtime?.error,
        failure,
      ]),
    );
    const cached = this.cache[key];
    if (cached) {
      this.hits++;
      return cached;
    }
    this.misses++;
    const result: NodeSourceLocation & { chain?: SourceHop[] } = { ...location };
    try {
      if (runtime?.error) throw new Error(runtime.error);
      if (!candidates.length && failure) throw new Error(failure);
      if (runtime) candidates = candidates.filter((artifact) => artifact.script === runtime.selected);
      if (candidates.length !== 1)
        throw new Error(
          candidates.length
            ? 'Ambiguous script: multiple frontend projects match. Set scriptPrefixes.'
            : 'No matching frontend artifact.',
        );
      const artifact = candidates[0]!;
      const project = this.manifest.projects.find((item) => item.id === artifact.projectId)!;
      result.projectId = project.id;
      const script = this.script(artifact);
      const generated =
        location.offset === undefined
          ? { line: location.generatedLine!, column: location.generatedColumn! }
          : generatedPosition(script, location.offset);
      if (location.offset === undefined) {
        const line = script.toString('utf8').split(/\r\n|\r|\n|\u2028|\u2029/)[generated.line - 1];
        if (
          !Number.isSafeInteger(generated.line) ||
          !Number.isSafeInteger(generated.column) ||
          generated.column < 0 ||
          line === undefined ||
          generated.column > line.length
        ) {
          throw new Error('Invalid generated source position.');
        }
      }
      result.generatedLine = generated.line;
      result.generatedColumn = generated.column;
      result.generatedUrl = `${pathToFileURL(artifact.script).href}#L${generated.line}:${generated.column + 1}`;
      // Keep both source layers; invalid offsets never produce a generated excerpt.
      if (location.offset !== undefined) {
        result.generatedSnippet = generatedSnippet(script, location.offset);
      }
      if (!artifact.map) throw new Error('No sourcemap supplied; generated JavaScript location only.');
      const seen = new Set<string>();
      let layer: MapLayer = artifact;
      let position = generated;
      let lines: string[] = [];
      while (layer.map && layer.mapSha256) {
        const mapKey = JSON.stringify([layer.map, layer.inlineMap, layer.mapSha256]);
        if (seen.has(mapKey)) {
          result.error = 'Source map cycle; stopped at the last verified position.';
          break;
        }
        seen.add(mapKey);
        if (!this.consumers.has(mapKey)) {
          this.consumers.set(
            mapKey,
            new OriginalPositions(
              new SourceMapConsumer(loadSourceMap(layer.script, layer.inlineMap ? undefined : layer.map)!.raw),
            ),
          );
        }
        try {
          const consumer = this.consumers.get(mapKey)!;
          const original = consumer.lookup(position);
          const file = Object.prototype.hasOwnProperty.call(layer.sources, original.source)
            ? layer.sources[original.source]
            : undefined;
          const stop =
            layer.stops && Object.prototype.hasOwnProperty.call(layer.stops, original.source)
              ? layer.stops[original.source]
              : undefined;
          if (stop && !file && !/\.(?:[cm]?js|jsx)$/.test(original.source)) throw new Error(stop);
          const sourceKey = JSON.stringify([file?.file, mapKey, original.source, project.root]);
          let sourceLines = this.originalLines.get(sourceKey);
          if (!sourceLines) {
            const text =
              file && !file.inputMatch
                ? fs.readFileSync(file.file, 'utf8')
                : consumer.consumer.sourceContentFor(original.source, true);
            if (text == null) throw new Error(`Original source is absent: ${original.source}`);
            sourceLines = text.split(/\r\n|[\r\n\u2028\u2029]/);
            this.originalLines.set(sourceKey, sourceLines);
          }
          if (
            original.line < 1 ||
            original.line > sourceLines.length ||
            (original.column !== null && original.column > sourceLines[original.line - 1]!.length)
          ) {
            throw new Error('Mapped source position is outside the original file.');
          }
          result.file = !file
            ? original.source
            : (file.displayPath ??
              (project.origin?.kind === 'git' ? path.relative(project.root, file.file) : file.file));
          result.line = original.line;
          if (original.column === null) delete result.column;
          else result.column = original.column + 1;
          const url = file && sourceUrl(project, file, result.line, result.column);
          if (url) result.url = url;
          else delete result.url;
          if (!file) result.embeddedSource = true;
          else delete result.embeddedSource;
          // Only a successful next hop makes the previous location an intermediate layer.
          const previous = result.chain?.[result.chain.length - 1];
          if (previous) Object.assign(previous, intermediateExcerpt(lines, previous.line, previous.column! - 1));
          lines = sourceLines;
          const hop: SourceHop = {
            map: path.basename(layer.map),
            mapSha256: layer.mapSha256,
            inline: layer.inlineMap,
            file: result.file,
            line: result.line,
            column: result.column,
            exact: original.segment === position.column,
            origin: !file ? 'sourcesContent' : file.tracked ? 'repository' : 'local',
            inputMatch: file?.inputMatch,
            url:
              result.url ??
              (file
                ? `${pathToFileURL(file.file).href}#L${result.line}${result.column ? `:${result.column}` : ''}`
                : undefined),
          };
          (result.chain ??= []).push(hop);
          const next = file && artifact.intermediateMaps?.[file.file];
          if (stop || !next || original.column === null) {
            if (stop || original.column === null) result.error = stop ?? 'Overlapping segments identify the line only.';
            break;
          }
          layer = next;
          position = { line: original.line, column: original.column };
        } catch (e) {
          result.error = e instanceof Error ? e.message : String(e);
          break;
        }
      }
      if (!result.line) throw new Error(result.error ?? 'No source mapping for this position.');
      // Keep the final source/excerpt in the legacy fields, including after a failed deeper lookup.
      const original = { line: result.line, column: result.column === undefined ? null : result.column - 1 };
      result.snippetStartLine = Math.max(1, result.line - 2);
      // A TS component's mapped function can start at `}> = (` several lines after its name.
      // Include the declaration in the offline excerpt. Name verification still uses the exact
      // mapped column; other locations keep the normal two lines of context.
      if (
        original.column !== null &&
        original.column <= 2000 &&
        /^\s*[}>)\]\s]*>\s*=\s*(?:async\s*)?$/.test(lines[original.line - 1]!.slice(0, original.column))
      ) {
        let budget = 2048;
        for (let n = original.line - 1; n >= Math.max(1, original.line - 32); n--) {
          const previous = lines[n - 1]!;
          budget -= previous.length + 1;
          if (budget < 0) break;
          if (/^\s*(?:export\s+)?(?:const|let|var)\b/u.test(previous)) {
            if (/^\s*(?:export\s+)?(?:const|let|var)\s+[$_\p{ID_Start}][$_\p{ID_Continue}]*\s*:/u.test(previous)) {
              result.snippetStartLine = Math.min(result.snippetStartLine, n);
            }
            break;
          }
        }
      }
      const excerpt = lines.slice(result.snippetStartLine - 1, original.line + 2);
      // sourcesContent can itself be a minified bundle. Do not copy entire bundles per heap node.
      result.snippet = excerpt.map((line) => (line.length > 2000 ? line.slice(0, 2000) + '…' : line)).join('\n');
      if (!result.error && !result.embeddedSource && !result.url && project.origin?.kind === 'git')
        result.error =
          'Source located; a remote link requires matching committed file bytes and a supported repository link format.';
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }
    this.cache[key] = result;
    return result;
  }

  snapshot(
    content: string,
    instanceId?: number,
    traceSha256?: string,
    failures: UnboundScript[] = [],
  ): SnapshotSourceLocations {
    const data = JSON.parse(content);
    const meta = data.snapshot?.meta;
    const fields: string[] = meta?.location_fields ?? [];
    const nodeFields: string[] = meta?.node_fields ?? [];
    const width = nodeFields.length;
    const objectField = fields.indexOf('object_index');
    const scriptField = fields.indexOf('script_id');
    const offsetField = fields.indexOf('source_offset');
    const lineField = fields.indexOf('line');
    const columnField = fields.indexOf('column');
    const nodes: SnapshotSourceLocations['nodes'] = {};
    const chains: SourceHop[][] = [];
    const byPosition = new Map<SourceHop[], NodeSourceLocation>();
    const locations =
      width && objectField >= 0 && scriptField >= 0 && Array.isArray(data.locations) ? data.locations : [];
    const scripts = new Map<number, string>();
    const sourceTable = data.primjs_sources;
    if (sourceTable?.version === 1 && Array.isArray(sourceTable.fields) && Array.isArray(sourceTable.scripts)) {
      const idField = sourceTable.fields.indexOf('script_id');
      const nameField = sourceTable.fields.indexOf('name');
      if (idField >= 0 && nameField >= 0) {
        for (let i = 0; i + sourceTable.fields.length <= sourceTable.scripts.length; i += sourceTable.fields.length) {
          const id = sourceTable.scripts[i + idField];
          const name = data.strings?.[sourceTable.scripts[i + nameField]];
          if (Number.isSafeInteger(id) && id >= 0 && typeof name === 'string') scripts.set(id, name);
        }
      }
    }
    const runtimeMatches: NonNullable<SnapshotSourceLocations['runtimeMatches']> = {};
    const sha256 =
      instanceId !== undefined && (failures.length || this.manifest.artifacts.some((a) => a.snapshotBindings?.length))
        ? hash(content)
        : undefined;
    const byScript = new Map<number, FrontendArtifact[]>();
    const failureById = new Map<number, string>();
    for (const [id, name] of scripts) {
      const candidates = this.candidates(name, id, instanceId, sha256, traceSha256);
      if (!candidates.length) {
        const reasons = failures.filter(
          (r) => r.instanceId === instanceId && r.snapshotSha256 === sha256 && r.scriptId === id && r.filename === name,
        );
        if (reasons.length)
          failureById.set(
            id,
            reasons
              .map(
                (r) =>
                  `${r.projectId}: ${r.failure} (${r.matched} matched, ${r.mismatched} conflicting definitions). ${r.reason}`,
              )
              .join(' '),
          );
      }
      byScript.set(id, candidates);
      if (
        !candidates.some(
          (artifact) => this.manifest.projects.find((project) => project.id === artifact.projectId)?.lynx,
        )
      )
        continue;
      const offsets = new Set<number>();
      let records = 0;
      for (let i = 0; i < locations.length && i + fields.length <= locations.length; i += fields.length) {
        if (locations[i + scriptField] === id) {
          records++;
          if (offsetField >= 0) offsets.add(locations[i + offsetField]);
        }
      }
      if (!records) continue; // An unused script-table entry has no locations to resolve.
      const evidence = candidates.map((artifact) => {
        let matched = 0;
        try {
          matched = [...offsets].filter((offset) => this.offsets(artifact).has(offset)).length;
        } catch {
          /* Unsupported JS cannot prove a match. */
        }
        return {
          script: artifact.script,
          sha256: artifact.scriptSha256,
          bytes: this.script(artifact).length,
          matched,
          total: offsets.size,
        };
      });
      const valid = evidence.filter((candidate) => candidate.total >= 3 && candidate.matched === candidate.total);
      const rebuildCore =
        !valid.length &&
        /(?:^|\/)lynx_core(?:_dev)?\.js(?:[?#].*)?$/.test(name) &&
        evidence.some((candidate) => candidate.matched >= 3 && candidate.matched < candidate.total);
      runtimeMatches[id] = {
        candidates: evidence,
        ...(rebuildCore ? { nextAction: 'rebuild-core-from-revision' as const } : {}),
        ...(valid.length === 1
          ? { selected: valid[0]!.script }
          : {
              error:
                valid.length > 1
                  ? 'Ambiguous Lynx runtime variant: multiple builds match snapshot function offsets.'
                  : rebuildCore
                    ? 'Partial core match. Check capture evidence and the SDK platform actually built first, then regenerate inputs if needed and recheck the same revision.'
                    : 'Lynx runtime candidate does not match all snapshot function offsets (at least three required).',
            }),
      };
    }
    const locatedScripts = new Set<number>();
    for (let i = 0; i < locations.length && i + fields.length <= locations.length; i += fields.length) {
      const index = locations[i + objectField] / width;
      if (!Number.isSafeInteger(index) || index < 0 || index >= data.snapshot.node_count) continue;
      // Location metadata applies to code/bytecode nodes too. Shared positions
      // reuse the same cache entry regardless of the heap object's type.
      const scriptId = locations[i + scriptField];
      const script = scripts.get(scriptId) ?? `script_id:${scriptId}`;
      if (!Number.isSafeInteger(scriptId) || scriptId < 0) continue;
      scripts.set(scriptId, script);
      const location: NodeSourceLocation = { script, scriptId };
      if (offsetField >= 0) location.offset = locations[i + offsetField];
      else if (lineField >= 0 && columnField >= 0) {
        location.generatedLine = locations[i + lineField] + 1;
        location.generatedColumn = locations[i + columnField];
      } else continue;
      const resolved = this.resolve(
        location,
        byScript.get(scriptId) ?? [],
        runtimeMatches[scriptId],
        failureById.get(scriptId),
      );
      if (resolved.chain) {
        let compact = byPosition.get(resolved.chain);
        if (!compact) {
          const { chain, ...rest } = resolved;
          compact = { ...rest, chainId: chains.length };
          chains.push(chain);
          byPosition.set(chain, compact);
        }
        nodes[index] = compact;
      } else nodes[index] = resolved;
      locatedScripts.add(scriptId);
    }
    const bindings: NonNullable<SnapshotSourceLocations['bindings']> = {};
    for (const [id, script] of scripts) {
      const candidates = (byScript.get(id) ?? []).map(({ projectId, script }) => ({
        projectId,
        script,
      }));
      const runtime = runtimeMatches[id];
      const eligible = candidates.filter((candidate) => !runtime || candidate.script === runtime.selected);
      bindings[id] = {
        script,
        candidates,
        ...(locatedScripts.has(id) && eligible.length === 1 ? { selected: eligible[0] } : {}),
      };
    }
    return {
      nodes,
      ...(chains.length ? { chains } : {}),
      ...(Object.keys(bindings).length ? { bindings } : {}),
      ...(Object.keys(runtimeMatches).length ? { runtimeMatches } : {}),
    };
  }

  save(): void {
    const temporary = `${this.cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(
      temporary,
      JSON.stringify({ version: SOURCE_CACHE_VERSION, digest: this.manifest.digest, entries: this.cache }),
    );
    fs.renameSync(temporary, this.cachePath);
  }
}
