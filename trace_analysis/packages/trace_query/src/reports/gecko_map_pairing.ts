// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License, Version 2.0.
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { FrontendProject } from './frontend_sources';
import type { GeckoResourceDecision, SourcePreparation } from './source_preparation';

type Release = Extract<GeckoResourceDecision, { state: 'partial' | 'prepared' }>;
type File = Release['artifacts'][number];

/** Only share map bytes. Release outcomes, source projects and preflights stay independent. */
export function pairGeckoMaps(
  projects: FrontendProject[],
  base: string,
  gecko: SourcePreparation['gecko'],
): FrontendProject[] {
  if (!gecko || !['cn', 'row'].includes(gecko.region ?? '')) return projects;
  const releases = gecko.resources.filter((r): r is Release => r.state === 'partial' || r.state === 'prepared');
  const verified = new Map<string, string>();
  const available = (a: File): boolean => {
    if (
      !a.localFile ||
      !path.isAbsolute(a.localFile) ||
      fs.statSync(a.localFile, { throwIfNoEntry: false })?.size !== a.sizeBytes
    )
      return false;
    if (!verified.has(a.localFile))
      verified.set(a.localFile, createHash('sha256').update(fs.readFileSync(a.localFile)).digest('hex'));
    return verified.get(a.localFile) === a.sha256;
  };
  return projects.map((p) => {
    const owners = releases.filter((r) => r.projectId === p.id);
    if (p.lynx || !p.artifactFiles || owners.length !== 1) return p;
    const owner = owners[0]!;
    return {
      ...p,
      artifactFiles: p.artifactFiles.map((file) => {
        if (!Array.isArray(file.snapshotChecks) || file.map) return file;
        const scripts = owner.artifacts.filter(
          (a) => a.kind === 'javascript' && a.localFile === path.resolve(base, file.script),
        );
        const js = scripts[0];
        if (scripts.length !== 1 || !js || !available(js)) return file;
        const mapsFor = (r: Release) =>
          r.artifacts.filter((a) => a.kind === 'sourcemap' && (a.jsPath ?? a.path.replace(/\.map$/, '')) === js.path);
        const ownMaps = mapsFor(owner);
        if (ownMaps.length)
          return ownMaps.length === 1 && available(ownMaps[0]!) ? { ...file, map: ownMaps[0]!.localFile } : file;
        const template = owner.artifacts.find((a) => a.kind === 'template');
        if (!template || !available(template)) return file;
        const peers = releases.filter(
          (r) =>
            r.gecko_channel === owner.gecko_channel &&
            r.gecko_bundle === owner.gecko_bundle &&
            r.res_version !== owner.res_version &&
            r.artifacts.some((a) => a.kind === 'template' && a.sha256 === template.sha256 && available(a)) &&
            r.artifacts.some(
              (a) => a.kind === 'javascript' && a.path === js.path && a.sha256 === js.sha256 && available(a),
            ),
        );
        const candidates = peers.flatMap((r) => mapsFor(r).map((m) => ({ r, m })));
        if (new Set(candidates.map((c) => c.m.sha256)).size !== 1) return file;
        const donor = candidates.find((c) => available(c.m));
        return donor ? { ...file, map: donor.m.localFile, mapFromResVersion: donor.r.res_version } : file;
      }),
    };
  });
}
