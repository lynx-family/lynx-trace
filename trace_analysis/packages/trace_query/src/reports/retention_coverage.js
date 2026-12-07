// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
'use strict';

// Also shipped by the independently installed js-memory-analyzer. All identities come
// from measured nodes, never from a display label. end is an exclusive edge index.
function checkRetentionCoverage(findingId, sections, anchors, queries, conclusions, enforceCoverage) {
  const fail = (message) => {
    throw new Error(`Invalid retention path for finding ${findingId}: ${message}`);
  };
  const positions = new Map(),
    names = new Set();
  const hash = sections[0].hash;
  const plainName = (name) => name?.replace(/ \[(?:holder )?(?:slot=\d+|untracked)\]$/, '');
  const same = (a, b) => a.id === b.id && a.ord === b.ord;
  for (const [i, { path, start, end, hash: currentHash }] of sections.entries()) {
    const first = path[start].from;
    if (i) {
      const fork = positions.get(first.id);
      if (
        currentHash !== hash ||
        !fork ||
        fork.ord !== first.ord ||
        start !== fork.at ||
        !path.slice(0, start).every((e, j) => {
          const other = fork.path[j];
          return (
            e.edge.index === other.edge.index &&
            e.edge.name === other.edge.name &&
            e.edge.type === other.edge.type &&
            same(e.from, other.from) &&
            same(e.to, other.to)
          );
        })
      )
        fail(`branch ${i} must start at a displayed fork on the same snapshot and measured root path`);
    } else {
      positions.set(first.id, { ord: first.ord, path, at: start });
      names.add(plainName(first.name));
    }
    for (let j = start; j < end; j++) {
      const n = path[j].to;
      if (positions.has(n.id)) fail(`repeated @${n.id}; show the shared prefix once and start the branch at its fork`);
      positions.set(n.id, { ord: n.ord, path, at: j + 1 });
      names.add(plainName(n.name));
    }
  }
  if (!enforceCoverage) return;
  const missing = (label) => fail(`${label} is not on the displayed main path or a downstream branch`);
  for (const a of anchors) {
    if (a.hash !== hash || positions.get(a.id)?.ord !== a.ord) missing(`${a.label} (@${a.id})`);
  }
  for (const conclusion of conclusions) {
    for (const m of conclusion.matchAll(/@(\d+)(?!\d|\.\d)/g)) {
      if (!positions.has(Number(m[1]))) missing(m[0]);
    }
    // Catch a queried class named only in prose (no @id or anchor). This is a
    // coverage diagnostic, not a way to select an instance by class name.
    const words = new Set(conclusion.match(/[A-Za-z_$][\w$]*/g) || []);
    for (const q of queries)
      for (const s of q.samples || []) {
        const name = plainName(s.node?.name);
        if (s.snapshot_sha256 === hash && s.node?.type === 'object' && words.has(name) && !names.has(name))
          missing(`${name} (queried @${s.node.id}; bind the intended instance explicitly)`);
      }
  }
}

// A displayed route witnesses reachability only. Test the proposed main start against
// each claimed node, each section endpoint and the actual target-slot crossings.
function retentionEntryScope(sections, anchors, conclusions, slot) {
  const main = sections[0],
    entry = main.path[main.start].from;
  const named = new Set(anchors.map((a) => a.id)),
    targets = new Map();
  for (const text of conclusions) for (const m of text.matchAll(/@(\d+)(?!\d|\.\d)/g)) named.add(Number(m[1]));
  const owned = (n) => Number.isSafeInteger(slot) && n.name?.endsWith(` [slot=${slot}]`);
  for (const { path, start, end } of sections) {
    for (let i = start; i < end; i++) {
      const { from, to } = path[i];
      if (i === end - 1 || named.has(to.id) || (!owned(from) && owned(to))) targets.set(to.id, to);
    }
  }
  return { entry, targets: [...targets.values()], owned, main };
}

// Pick a reviewable alternative on the measured path. Prefer the nearest object
// with an observable property leading to the escape, then the escape itself.
// Only suggest it if it covers every target; a suggestion is not a source/write proof.
function suggestRetentionEntry({ main, targets, owned }, dominates) {
  const edges = main.path.slice(main.start, main.end);
  const crossing = edges.findIndex((e) => !owned(e.from) && owned(e.to));
  const prefix = crossing < 0 ? edges : edges.slice(0, crossing + 1);
  const candidates = [...prefix]
    .reverse()
    .filter((e) => e.from.type === 'object' && e.edge.type === 'property')
    .map((e) => e.from);
  if (crossing >= 0) candidates.push(edges[crossing].to);
  candidates.push(...prefix.map((e) => e.from).reverse());
  return candidates.find(
    (n) =>
      n.ord !== 0 &&
      n.type !== 'synthetic' &&
      edges.some((e) => e.from.id === n.id) &&
      targets.every((t) => t.id === n.id || dominates(n, t)),
  );
}

// Derived by the analyzer from the complete strong graph, including roots absent
// from the bounded exported paths. Never derive a dominator from a displayed edge.
function checkRetentionEntry(findingId, sections, anchors, queries, conclusions, slot) {
  const scope = retentionEntryScope(sections, anchors, conclusions, slot);
  const { entry, targets } = scope,
    hash = sections[0].hash,
    parents = new Map();
  const fail = (msg) => {
    throw new Error(`Invalid retention path for finding ${findingId}: ${msg}`);
  };
  const root = scope.main.path[0].from;
  if (root.ord !== 0 || !Number.isSafeInteger(root.id)) fail('expected a measured path from the snapshot root');
  if (entry.ord === 0 || entry.type === 'synthetic') fail('a synthetic root cannot explain retention');
  function record(id, parent) {
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(parent)) return;
    if (parents.has(id) && parents.get(id) !== parent) fail(`conflicting full-graph dominator for @${id}`);
    parents.set(id, parent);
  }
  for (const q of queries)
    for (const s of q.samples || []) {
      if (s.snapshot_sha256 !== hash) continue;
      for (const f of s.node_facts || []) record(f.node_id, f.dominator_id);
      let child = s.node?.id;
      for (const d of s.dominator_chain || []) {
        record(child, d.id);
        child = d.id;
      }
    }
  const ancestors = new Map();
  for (const t of targets) {
    const ids = new Set();
    let id = t.id;
    while (id !== root.id) {
      if (ids.has(id) || !parents.has(id))
        fail(
          `incomplete full-graph dominator chain for target @${t.id} at @${id}; query the target in snapshot ${hash}`,
        );
      ids.add(id);
      id = parents.get(id);
    }
    ancestors.set(t.id, ids);
  }
  const dominates = (n, t) => ancestors.get(t.id).has(n.id);
  const bypassed = targets.filter((t) => !dominates(entry, t));
  if (bypassed.length) {
    const next = suggestRetentionEntry(scope, dominates);
    fail(
      `@${entry.id} is bypassed by a GC-root path to ${bypassed.map((t) => `@${t.id}`).join(', ')}; ` +
        (next
          ? `review @${next.id} as from_id and trim the measured prefix`
          : 'no common explanatory entry established; separate independently supported claims or record the gap'),
    );
  }
}
// The root witness explains the lifetime of the holder. It is independently
// measured and may use another root, so it never participates in causal dominance.
function checkRootContext(id, main, upstream) {
  const fail = (msg) => {
    throw new Error(`Invalid retention path for finding ${id}: ${msg}`);
  };
  if (!upstream) fail('supply root_context with measured steps from the snapshot root to from_id');
  const { path, start, end, hash, endpoints } = upstream,
    entry = main.path[main.start].from;
  const last = path[end - 1];
  if (
    hash !== main.hash ||
    start !== 0 ||
    path[0].from.ord !== 0 ||
    last.to.id !== entry.id ||
    last.to.ord !== entry.ord
  )
    fail('root_context must start at the root and end at the exact causal entry in the same snapshot');
  if (end > 1 && last.from.type === 'object' && last.edge.type === 'property' && !endpoints.includes(last.from.id))
    fail(`root_context: expose @${last.from.id} as a step endpoint and explain its ${last.edge.name} property`);
}

// Recognize forwarding by adjacent measured edges, not by a class name such as
// "Function": a callback or an embedder object may itself be the relevant holder.
function forwardingHop(incoming, outgoing) {
  const a = incoming.edge,
    b = outgoing.edge,
    n = incoming.to;
  if (n.type === 'native' || n.type === 'hidden' || n.type === 'array') {
    if (a.type === 'internal' && a.name === 'elements' && b.type === 'element') return true;
    if (a.type === 'context' && b.type === 'internal' && b.name === 'referenced_value') return true;
  }
  return (
    ['object', 'closure'].includes(n.type) &&
    (a.type === 'context' || (a.type === 'internal' && a.name === 'referenced_value')) &&
    b.type === 'internal' &&
    ['this_val', 'bound_this'].includes(b.name)
  );
}

// Complete portable context without the work directory. Older citations with
// a complete window need no migration; at EOF only the source length can
// distinguish the real boundary from a truncated quote.
function checkSourceContext(s) {
  const first = Math.max(1, s.line - 3),
    count = s.source_line_count;
  const last = count === undefined ? s.line + 3 : Math.min(count, s.line + 3);
  if (
    (count !== undefined && (!Number.isSafeInteger(count) || count < s.line)) ||
    !Array.isArray(s.excerpt) ||
    s.excerpt.length !== last - first + 1 ||
    !s.excerpt.every((r, i) => r?.line === first + i && typeof r.text === 'string')
  )
    throw new Error(
      `Incomplete retention source context at ${s.display_file || s.file}:${s.line}; finalize from the full source file to include the three available lines on each side`,
    );
}

function namedPrototypeCapture(row, next, prototype = row?.from?.is_prototype) {
  return !!(
    prototype &&
    row.edge.type === 'property' &&
    (row.to.type === 'closure' || row.to.is_function) &&
    next?.from.id === row.to.id &&
    next.from.ord === row.to.ord &&
    next.edge.type === 'context' &&
    next.edge.name !== 'this' &&
    /^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(next.edge.name)
  );
}

// Portable check: bind the result of the raw AST audit to BOTH measured edges
// and to the specific role's selected source coordinates in this step.
function methodCitationMatches(s, check, role, mapHash) {
  const m = s?.release_method,
    p = check[role];
  if (
    !p ||
    m?.role !== role ||
    !Array.isArray(m.mapping) ||
    m.source_sha256 !== s.source_sha256 ||
    !['release_correlated', 'snapshot_exact'].includes(s.provenance)
  )
    return false;
  const leaf = m.mapping.at(-1);
  if (leaf && (!mapHash || m.mapping[0].map_sha256 !== mapHash || leaf.source_sha256 !== s.source_sha256)) return false;
  if (!leaf && s.source_sha256 !== check.generated_sha256) return false;
  const point = leaf ?? p;
  return (
    point.line === s.line &&
    Number.isSafeInteger(point.column) &&
    typeof s.quote === 'string' &&
    s.column <= point.column &&
    point.column < s.column + s.quote.length
  );
}

function checkRetentionPresentation(
  id,
  spec,
  sections,
  anchors,
  conclusions,
  slot,
  upstream,
  sources = [],
  materials = [],
  sourceScripts = [],
  queries = [],
  releaseBindings = [],
  methodAudits = [],
) {
  const fail = (msg) => {
    throw new Error(`Invalid retention path for finding ${id}: ${msg}`);
  };
  const visible = new Set([spec.from_id, ...sections.flatMap((s) => s.endpoints)]);
  for (const w of sections.slice(1)) {
    const end = w.path[w.end - 1].to;
    if (!end.type) fail(`downstream endpoint @${end.id} is missing its measured node type`);
    if (['string', 'concatenated string', 'sliced string'].includes(end.type))
      fail(
        `string @${end.id} is allocation evidence, not a downstream branch endpoint; stop at its semantic holder and keep the string in the allocation breakdown`,
      );
  }
  const required = retentionEntryScope(sections, anchors, conclusions, slot).targets.map((t) => t.id);
  required.push(...sections.slice(1).map((s) => s.path[s.start].from.id));
  const hidden = [...new Set(required.filter((n) => !visible.has(n)))];
  if (hidden.length)
    fail(
      `split steps at ${hidden.map((n) => '@' + n).join(', ')}; a key object inside collapsed heap edges is not a visible step endpoint`,
    );
  checkRootContext(id, sections[0], upstream);
  const bound = materials.filter(
    (m) =>
      m.kind === 'generated-js' &&
      m.producer === 'symbolize-snapshot' &&
      m.status === 'resolved' &&
      m.snapshot_sha256 === upstream.hash &&
      m.preflight?.status === 'matched' &&
      m.preflight.confidence === 'high',
  );
  const boundHashes = [...new Set(bound.map((m) => m.sha256))];
  const parseGaps = new Set();
  for (const section of [spec, ...(spec.branches || []), spec.root_context])
    for (const step of section.steps)
      for (const s of step.property_searches || [])
        if (s?.failure_kind === 'parse-error' && s.candidate_count === null && s.snapshot_sha256 === upstream.hash &&
            s.blocked_reason?.startsWith('Acorn: ') && s.blocked_reason.includes(s.generated_sha256) &&
            step.text.includes(s.blocked_reason) && bound.some(m => m.sha256 === s.generated_sha256 && m.script_id === s.script_id))
          parseGaps.add(`${s.edge_index}:${s.script_id}:${s.generated_sha256}`);
  const parseGap = (edge, id, hash) => parseGaps.has(`${edge}:${id}:${hash}`);
  const auditsByPair = new Map(
    methodAudits.map((a) => [`${a.check.property_edge_index}:${a.check.capture_edge_index}`, a]),
  );
  if (auditsByPair.size !== methodAudits.length) fail('duplicate prototype method audit for edge pair');
  const locations = new Map(),
    captures = new Map(),
    constructors = new Map();
  for (const q of queries)
    for (const sample of q.samples || []) {
      if (sample.snapshot_sha256 !== upstream.hash) continue;
      for (const fact of sample.node_facts || []) {
        const sym = fact.source_symbol;
        if (fact.location) locations.set(fact.node_id, fact);
        if (fact.constructor_location?.basis === 'current-prototype-constructor' && fact.constructor_symbol?.generated)
          constructors.set(fact.node_id, fact);
        if (
          sym?.generated &&
          bound.some((m) => m.sha256 === sym.binding?.generated_sha256 && m.script_id === sym.binding.script_id) &&
          [sym.original?.excerpt?.text, sym.generated.excerpt?.text].some(
            (text) => typeof text === 'string' && /\bthis\b/.test(text),
          )
        )
          captures.set(fact.node_id, fact);
      }
    }
  const requiredIds = new Set(required);
  // Only a receiver expression starting at this closure's recorded position is
  // positive portable evidence. A nearby `this` in a long minified line is not.
  const directGetter = (sym) => {
    const g = sym?.generated,
      ex = g?.excerpt,
      b = sym?.binding;
    if (
      !ex ||
      !Number.isSafeInteger(ex.column_start) ||
      !bound.some(
        (m) =>
          m.sha256 === b?.generated_sha256 &&
          m.script_id === b.script_id &&
          ['release_correlated', 'snapshot_exact'].includes(m.alignment),
      )
    )
      return false;
    const col = g.column - ex.column_start;
    return col >= 0 && /^\(\s*\)\s*=>\s*(?:\{\s*return\s+)?this\b/.test(ex.text.slice(col));
  };
  const measuredWrites = new Map();
  for (const [i, s] of sources.entries()) {
    if (
      s.snapshot_sha256 !== sections[0].hash ||
      !Number.isSafeInteger(s.holding_edge_index) ||
      !['snapshot_exact', 'release_correlated'].includes(s.provenance)
    )
      continue;
    const entries = measuredWrites.get(s.holding_edge_index) ?? [];
    entries.push(i);
    measuredWrites.set(s.holding_edge_index, entries);
  }
  for (const [index, w] of [...sections, upstream].entries()) {
    const authored = index === sections.length ? spec.root_context : index === 0 ? spec : spec.branches[index - 1];
    const endpoints = new Set(w.endpoints),
      unnecessary = [];
    let stepIndex = 0;
    for (let j = w.start; j < w.end; j++) {
      const row = w.path[j],
        next = w.path[j + 1],
        step = authored.steps[stepIndex];
      const aligned = measuredWrites.get(row.edge.index);
      const prev = w.path[j - 1];
      const pair = namedPrototypeCapture(row, next)
        ? [row, next, 'definition']
        : namedPrototypeCapture(prev, row)
          ? [prev, row, 'reference']
          : null;
      if (pair) {
        const [prop, ctx, role] = pair,
          fact = locations.get(prop.to.id),
          loc = fact?.location;
        const js = bound.find(
          (m) =>
            m.script_id === loc?.script_id &&
            (['release_correlated', 'snapshot_exact'].includes(m.alignment) ||
              releaseBindings.some(
                (b) => b.release_project && b.script_id === m.script_id && b.generated_sha256 === m.sha256,
              )),
        );
        const audit = auditsByPair.get(`${prop.edge.index}:${ctx.edge.index}`);
        if (audit || (js && !parseGap(prop.edge.index, js.script_id, js.sha256))) {
          if (!js || !audit)
            fail(
              `prototype method ${prop.edge.name}: missing closure binding or raw finalization audit for context:${ctx.edge.name}; rerun --finalize`,
            );
          const positive = (aligned || []).filter((i) => step.source_indices?.includes(i)).map((i) => sources[i]);
          const mapHash = materials.find(
            (m) =>
              m.snapshot_sha256 === w.hash &&
              m.script_id === js.script_id &&
              m.kind === 'sourcemap' &&
              m.status === 'resolved' &&
              m.producer === 'symbolize-snapshot',
          )?.sha256;
          const valid = (c) => {
            const g = fact.source_symbol?.generated;
            const coord = (p) =>
              p && Number.isSafeInteger(p.line) && p.line > 0 && Number.isSafeInteger(p.column) && p.column > 0;
            return (
              c &&
              [
                'closure_id',
                'property_edge_index',
                'capture_edge_index',
                'script_id',
                'generated_sha256',
                'closure_offset',
                'variable',
                'property',
                'reason',
              ].every((k) => c[k] === audit.check[k]) &&
              ['closure', 'definition', 'reference'].every(
                (k) =>
                  c[k] === audit.check[k] ||
                  (c[k] &&
                    audit.check[k] &&
                    c[k].line === audit.check[k].line &&
                    c[k].column === audit.check[k].column),
              ) &&
              c.closure_id === prop.to.id &&
              c.property_edge_index === prop.edge.index &&
              c.capture_edge_index === ctx.edge.index &&
              c.variable === ctx.edge.name &&
              c.property === prop.edge.name &&
              c.script_id === loc.script_id &&
              c.generated_sha256 === js.sha256 &&
              c.closure_offset === loc.source_offset &&
              coord(c.closure) &&
              (!g || (c.closure.line === g.line + 1 && c.closure.column === g.column + 1)) &&
              (g ||
                loc.source_offset !== undefined ||
                (c.closure.line === loc.line + 1 && c.closure.column === loc.column + 1)) &&
              (c.definition === null || coord(c.definition)) &&
              (c.reference === null || (c.definition && coord(c.reference)))
            );
          };
          const site = audit.sites?.[role];
          const hit = positive.some((s) => {
            if (
              !site ||
              s.target_id !== row.from.id ||
              !valid(s.release_method?.check) ||
              !methodCitationMatches(s, s.release_method.check, role, mapHash)
            )
              return false;
            const point = s.release_method.mapping.at(-1) ?? audit.check[role];
            return site.source_sha256 === s.source_sha256 && site.line === point.line && site.column === point.column;
          });
          if (
            !hit &&
            !step.method_searches?.some(
              (c) =>
                valid(c) &&
                c[role] === null &&
                typeof c.reason === 'string' &&
                c.reason.trim() &&
                (step.text.includes(c.reason) ||
                  (typeof step.method_gap === 'string' &&
                    step.method_gap.trim() &&
                    step.text.includes(step.method_gap))),
            )
          )
            fail(
              `prototype method ${prop.edge.name}, context:${ctx.edge.name} (edge ${row.edge.index}): cite the ${role} from --holding-sources or record its replayed negative method_searches check`,
            );
        }
      }
      const capture =
        row.edge.type === 'context' && row.edge.name === 'this' && captures.get(row.from.id)?.source_symbol;
      const cited = (aligned || []).filter((i) => step.source_indices?.includes(i)).map((i) => sources[i]);
      if (capture && directGetter(capture)) {
        const b = capture.binding,
          g = capture.generated,
          o = capture.original;
        if (
          !cited.some((s) => {
            const pos =
              s.source_sha256 === b.generated_sha256 ? g : o && s.source_sha256 === o.source_sha256 ? o : undefined;
            return (
              s.target_id === row.from.id &&
              pos &&
              s.line === pos.line + 1 &&
              /\bthis\b/.test(s.quote) &&
              (pos.column == null || (s.column <= pos.column + 1 && pos.column < s.column - 1 + s.quote.length))
            );
          })
        )
          fail(
            `cite the located release getter for @${row.from.id} at ${g.line + 1}:${g.column + 1} on capture edge ${row.edge.index}; capture_searches cannot replace available receiver code`,
          );
      }
      if (row.edge.type === 'property' && j + 1 < w.end && next.edge.type === 'context' && next.edge.name === 'this') {
        const stored = captures.get(row.to.id),
          getter = stored?.source_symbol,
          owner = constructors.get(row.from.id);
        const b = getter?.binding,
          ctor = owner?.constructor_location,
          os = owner?.constructor_symbol?.binding;
        if (
          directGetter(getter) &&
          ctor &&
          ctor.script_id === b.script_id &&
          os?.generated_sha256 === b.generated_sha256
        ) {
          const checked = (c) =>
            c &&
            c.capture_edge_index === next.edge.index &&
            c.constructor_offset === ctor.source_offset &&
            Number.isSafeInteger(c.closure_offset) &&
            c.closure_offset === stored.location?.source_offset;
          const writer = cited.some((s) => {
            const r = s.release_write,
              c = r?.receiver_check;
            return (
              s.target_id === row.from.id &&
              r?.script_id === b.script_id &&
              r.generated_sha256 === b.generated_sha256 &&
              r.source_sha256 === s.source_sha256 &&
              checked(c) &&
              Number.isSafeInteger(c.match?.parameter_index) &&
              c.match.parameter_index >= 0 &&
              c.match.position === `${r.line}:${r.column}`
            );
          });
          const ruledOut =
            Array.isArray(step.property_searches) &&
            step.property_searches.some(
              (s) =>
                s?.edge_index === row.edge.index &&
                s.snapshot_sha256 === w.hash &&
                s.script_id === b.script_id &&
                s.generated_sha256 === b.generated_sha256 &&
                checked(s.receiver_check) &&
                s.receiver_check.match === null,
            );
          if (!writer && !ruledOut && !parseGap(row.edge.index, b.script_id, b.generated_sha256))
            fail(
              `check the measured constructor of @${row.from.id} and getter @${row.to.id} for property ${row.edge.name} (edge ${row.edge.index}); cite the matching parameter write or supply its replayed negative receiver_check`,
            );
        }
      }
      if (
        capture &&
        !aligned?.some((i) => step.source_indices?.includes(i)) &&
        !step.capture_searches?.some(
          (s) =>
            s.edge_index === row.edge.index &&
            s.snapshot_sha256 === w.hash &&
            s.script_id === capture.binding.script_id &&
            s.generated_sha256 === capture.binding.generated_sha256 &&
            s.line === capture.generated.line + 1 &&
            s.column === capture.generated.column + 1 &&
            typeof s.reason === 'string' &&
            s.reason.trim() &&
            step.text.includes(s.reason),
        )
      )
        fail(
          `captured receiver of @${row.from.id}: cite the located closure on context:this edge ${row.edge.index} as well as the property that stores the getter, or document the specific conflicting evidence at its measured definition`,
        );
      if (
        row.edge.type === 'property' &&
        ['object', 'closure', 'array'].includes(row.from.type) &&
        !aligned?.some((i) => step.source_indices?.includes(i))
      ) {
        const label = `${w === upstream ? 'root_context' : index === 0 ? 'main' : `branch ${index}`} property ${row.edge.name} (edge ${row.edge.index})`;
        const searches = (Array.isArray(step.property_searches) ? step.property_searches : []).filter(
          (s) => s?.edge_index === row.edge.index && s.snapshot_sha256 === w.hash,
        );
        const blocked = (s) =>
          s.candidate_count === null &&
          typeof s.blocked_reason === 'string' &&
          s.blocked_reason.trim() &&
          step.text?.includes(s.blocked_reason) &&
          materials.some(
            (m) =>
              m.locator === s.material_locator &&
              m.status !== 'resolved' &&
              m.reason === s.blocked_reason &&
              (!m.snapshot_sha256 || m.snapshot_sha256 === w.hash) &&
              (!s.generated_sha256 || (m.sha256 === s.generated_sha256 && m.script_id === s.script_id)),
          );
        if (!boundHashes.length && sourceScripts.length && !searches.some(blocked))
          fail(
            `${label}: no bound source inventory; symbolize the prepared inputs or cite an actual unavailable material and its reason in property_searches`,
          );
        for (const hash of boundHashes) {
          const s = searches.find(
            (s) => s.generated_sha256 === hash && bound.some((m) => m.sha256 === hash && m.script_id === s.script_id),
          );
          const release =
            releaseBindings.some((b) => b.release_project && b.generated_sha256 === hash) ||
            bound.some((m) => m.sha256 === hash && ['release_correlated', 'snapshot_exact'].includes(m.alignment));
          if (
            s?.candidate_count > 0 &&
            release &&
            (s.review_mode !== 'release' ||
              !Array.isArray(s.initializer_positions) ||
              !s.initializer_positions.every((p) => s.write_positions?.includes(p)) ||
              new Set(s.initializer_positions).size !== s.initializer_positions.length)
          )
            fail(
              `${label}: review the initializer against both measured endpoints with the prepared release; an offset-only search or a prose rejection cannot replace that review`,
            );
          if (s?.candidate_count > 0 && release && s.initializer_positions?.length === 1)
            fail(
              `${label}: cite the corroborated field initialization at ${s.initializer_positions[0]}; registration or later mutation is a separate edge`,
            );
          if (
            !s ||
            (!blocked(s) && !parseGap(row.edge.index, s.script_id, hash) &&
              (!Number.isSafeInteger(s.candidate_count) ||
                s.candidate_count < 0 ||
                !Array.isArray(s.write_positions) ||
                s.write_positions.length !== s.candidate_count ||
                s.write_positions.some((p) => typeof p !== 'string' || !/^[1-9]\d*:[1-9]\d*$/.test(p)) ||
                (s.candidate_count &&
                  !s.write_positions.every(
                    (p) =>
                      Array.isArray(s.rejected) &&
                      s.rejected.some(
                        (r) =>
                          r?.position === p &&
                          typeof r.reason === 'string' &&
                          r.reason.trim() &&
                          step.text.includes(r.reason),
                      ),
                  ))))
          )
            fail(
              `${label}: cite the reviewed holding source, or run find-retention-writes.js on bound JS ${hash} and record property_searches with specific reasons for rejected writes`,
            );
        }
      }
      if (aligned && !aligned.some((i) => step.source_indices?.includes(i)))
        fail(
          `cite the reviewed holding source for edge ${row.edge.index} in this step (@${row.from.id} → @${row.to.id}); available source_indices: ${aligned.join(', ')}`,
        );
      if (!endpoints.has(row.to.id)) continue;
      if (j + 1 < w.end && !requiredIds.has(row.to.id) && forwardingHop(row, next)) unnecessary.push(`@${row.to.id}`);
      stepIndex++;
    }
    if (unnecessary.length)
      fail(
        `merge forwarding endpoints ${unnecessary.join(', ')} into the next semantic step; keep the raw edges, source citations and annotations on the combined segment`,
      );
  }
  const roles = new Set(spec.steps.flatMap((s) => (s.origin_annotations || []).map((a) => a.role)));
  const gaps = spec.origin_gaps ?? {};
  if (
    !gaps ||
    typeof gaps !== 'object' ||
    Array.isArray(gaps) ||
    Object.keys(gaps).some((k) => !['site', 'trigger'].includes(k))
  )
    fail('invalid origin_gaps');
  for (const role of ['site', 'trigger']) {
    const gap = gaps[role];
    if (roles.has(role) ? gap !== undefined : typeof gap !== 'string' || !gap.trim() || gap.length > 2000)
      fail(
        `supply a measured main-path ${role} annotation or origin_gaps.${role} explaining what was checked and why it is unresolved (not both)`,
      );
  }
}

function objectIdLabel(label, id) {
  return `${String(label).replace(/@\d+$/, '')}@${id}`;
}
function sourceTarget(queries, source) {
  if (source.target_ref === undefined) {
    if (source.holding_edge_index !== undefined) return;
    for (const q of queries)
      for (const s of q.samples) {
        if (s.snapshot_sha256 === source.snapshot_sha256 && s.node?.id === source.target_id)
          return { node: s.node, label: s.target };
      }
    return;
  }
  const m = /^\/queries\/(\d+)\/samples\/(\d+)\/(?:path|paths\/(\d+))\/(\d+)\/(from|to)$/.exec(source.target_ref);
  if (!m) return;
  const s = queries[+m[1]]?.samples?.[+m[2]];
  if (!s || s.snapshot_sha256 !== source.snapshot_sha256) return;
  const row = (m[3] === undefined ? s.path : s.paths?.[+m[3]])?.[+m[4]],
    n = row?.[m[5]];
  if (
    !row?.edge ||
    row.edge.type === 'weak' ||
    row.bookkeeping ||
    n?.id !== source.target_id ||
    !Number.isSafeInteger(n.ord) ||
    n.ord < 0 ||
    (source.holding_edge_index !== undefined &&
      (!Number.isSafeInteger(source.holding_edge_index) || source.holding_edge_index !== row.edge.index))
  )
    return;
  return { node: n };
}
// Prefer the explicit object identity. Never link a bare alias to a mention of
// the same class with a different numeric ID, or append an ID twice.
function objectMention(text, label, id) {
  const full = objectIdLabel(label, id);
  const name = full.slice(0, full.lastIndexOf('@'));
  if (!name) return;
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + name.length)) {
    const suffix = /^@(\d+)/.exec(text.slice(i + name.length));
    if (suffix ? suffix[1] === String(id) : label === name)
      return { index: i, length: name.length + (suffix?.[0].length ?? 0) };
  }
}
module.exports = {
  namedPrototypeCapture,
  methodCitationMatches,
  checkSourceContext,
  checkRetentionCoverage,
  retentionEntryScope,
  suggestRetentionEntry,
  checkRetentionEntry,
  checkRetentionPresentation,
  checkRootContext,
  objectIdLabel,
  sourceTarget,
  objectMention,
};
