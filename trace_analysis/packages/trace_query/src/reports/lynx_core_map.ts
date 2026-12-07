// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { SourceMapConsumer, SourceMapGenerator } from 'source-map-js';

import { contained, findSource, loadSourceMap } from './frontend_sources';

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function sourcePath(source: string, mapFile: string): string {
  if (source.startsWith('file:')) return fileURLToPath(source);
  return path.resolve(path.dirname(mapFile), decodeURIComponent(source));
}

/** Preserve the original source base when writing a map beside neither of its inputs. */
function rebaseSource(source: string, mapFile: string): string {
  if (/^[\w+.-]+:/.test(source)) return source;
  return path.resolve(path.dirname(mapFile), source);
}

function coreIntermediate(source: string, mapFile: string, dist: string): string | undefined {
  if (!source.endsWith('.js') || (/^[\w+.-]+:/.test(source) && !source.startsWith('file:'))) return;
  try {
    const resolved = sourcePath(source, mapFile);
    if (contained(dist, resolved)) return resolved;
    // The bundle may have been moved out of the build checkout (e.g. extracted from an APK).
    const suffix = /(?:^|\/)js_libraries\/lynx-core\/dist\/(.+\.js)$/.exec(resolved)?.[1];
    if (suffix) return path.join(dist, suffix);
  } catch {
    // A path that cannot be decoded is not a candidate for composition.
  }
  return undefined;
}

interface Intermediate {
  file: string;
  bundleSourceSha256?: string;
  emittedSourceSha256?: string;
  comparedSourceSha256?: string;
  map?: string;
  mapSha256?: string;
  reason?: string;
  originalMappings: number;
  composedMappings: number;
}

interface VerifiedIntermediate {
  evidence: Intermediate;
  consumer?: SourceMapConsumer;
  sources?: Map<string, { file: string; content: string }>;
}

function verifyIntermediate(file: string, core: string, expected: string | null): VerifiedIntermediate {
  const evidence: Intermediate = { file, originalMappings: 0, composedMappings: 0 };
  const fail = (reason: string) => ({ evidence: { ...evidence, reason } });
  if (expected === null) return fail('missing-bundle-sourcesContent');
  evidence.bundleSourceSha256 = sha256(expected);
  const dist = path.join(core, 'dist');
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return fail('missing-intermediate-js');
  if (!contained(dist, fs.realpathSync(file))) return fail('intermediate-js-outside-core-dist');
  const js = fs.readFileSync(file);
  const emitted = js.toString('utf8');
  // tsc adds only this final comment when emitting an external map. Preserve the preceding newline.
  const withoutMap = emitted.replace(/(?<=\n|\r)\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*(?:\r\n|\r|\n)?$/, '');
  const bundleSource = Buffer.from(expected);
  const compared = js.equals(bundleSource) || !js.equals(Buffer.from(emitted)) ? js : Buffer.from(withoutMap);
  evidence.emittedSourceSha256 = sha256(js);
  evidence.comparedSourceSha256 = sha256(compared);
  if (!compared.equals(bundleSource)) return fail('intermediate-js-byte-mismatch');
  const map = `${file}.map`;
  if (!fs.statSync(map, { throwIfNoEntry: false })?.isFile()) return fail('missing-intermediate-map');
  if (!contained(dist, fs.realpathSync(map))) return fail('intermediate-map-outside-core-dist');
  evidence.map = map;
  const mapBytes = fs.readFileSync(map);
  evidence.mapSha256 = sha256(mapBytes);
  try {
    const raw = JSON.parse(mapBytes.toString('utf8'));
    if (Number(raw.version) !== 3 || raw.file !== path.basename(file) || !raw.mappings) {
      return fail('invalid-intermediate-map');
    }
    const consumer = new SourceMapConsumer(raw);
    consumer.eachMapping(() => undefined);
    const sources = new Map<string, { file: string; content: string }>();
    for (const source of consumer.sources) {
      const content = consumer.sourceContentFor(source, true);
      if (content === null) continue;
      const ts = findSource(core, source, content, map);
      if (
        ts &&
        contained(path.join(core, 'src'), ts) &&
        /\.(?:ts|tsx|mts|cts)$/.test(ts) &&
        fs.readFileSync(ts).equals(Buffer.from(content))
      ) {
        sources.set(source, { file: ts, content });
      }
    }
    if (!sources.size) return fail('missing-or-mismatched-typescript-sources');
    return { evidence, consumer, sources };
  } catch {
    return fail('invalid-intermediate-map');
  }
}

/** Compose only byte-verified core dist → TypeScript hops. Leave all other positions intact. */
export function composeLynxCoreMap(script: string, coreDir: string, output: string, inputMap?: string) {
  const core = fs.realpathSync(coreDir);
  const scriptBytes = fs.readFileSync(script);
  const input = loadSourceMap(script, inputMap);
  if (!input || Number(input.raw.version) !== 3 || !input.raw.mappings) {
    throw new Error(`No usable source map for runtime script: ${script}`);
  }
  const original = new SourceMapConsumer(input.raw);
  const composed = new SourceMapGenerator({ file: path.basename(script) });
  const intermediates = new Map<string, VerifiedIntermediate>();
  const originalSources = new Map(
    original.sources.map((source) => {
      const content = original.sourceContentFor(source, true);
      const file = coreIntermediate(source, input.file, path.join(core, 'dist'));
      if (file) intermediates.set(source, verifyIntermediate(file, core, content));
      return [source, { file: rebaseSource(source, input.file), content }];
    }),
  );
  original.eachMapping(({ generatedLine, generatedColumn, originalLine, originalColumn, source, name }) => {
    const generated = { line: generatedLine, column: generatedColumn };
    if (source === null || originalLine === null || originalColumn === null) {
      composed.addMapping({ generated });
      return;
    }
    const position = { line: originalLine, column: originalColumn };
    const intermediate = intermediates.get(source);
    if (intermediate) {
      intermediate.evidence.originalMappings++;
      const next = intermediate.consumer?.originalPositionFor(position);
      const ts = next?.source && intermediate.sources?.get(next.source);
      if (ts && typeof next.line === 'number' && typeof next.column === 'number') {
        composed.addMapping({
          generated,
          original: { line: next.line, column: next.column },
          source: ts.file,
          name: next.name ?? name,
        });
        composed.setSourceContent(ts.file, ts.content);
        intermediate.evidence.composedMappings++;
        return;
      }
    }
    const first = originalSources.get(source);
    if (!first) throw new Error(`Source map references an unknown source: ${source}`);
    composed.addMapping({ generated, original: position, source: first.file, name });
    composed.setSourceContent(first.file, first.content);
  });
  const sources = [...intermediates].map(([source, { evidence }]) => ({
    source,
    ...evidence,
    ...(evidence.originalMappings > evidence.composedMappings
      ? { reason: evidence.reason ?? 'unmapped-or-unverified-typescript-position' }
      : {}),
  }));
  const map = composed.toString();
  const inputMapSha256 = sha256(input.inlineMap ? scriptBytes : fs.readFileSync(input.file));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, map, { flag: 'wx' });
  return {
    status: !sources.length
      ? 'no-core-dist-sources'
      : sources.some((s) => s.originalMappings > s.composedMappings)
        ? 'partial'
        : 'composed',
    script,
    scriptSha256: sha256(scriptBytes),
    inputMap: input.file,
    inputMapSha256,
    inlineInputMap: !!input.inlineMap,
    outputMap: output,
    outputMapSha256: sha256(map),
    sources,
  };
}
