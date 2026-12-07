// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0 that can be found in the
// LICENSE file in the root directory of this source tree.

import {SnapshotGraph, SnapshotSourceLocation} from './snapshot_graph';

const definition = {
  script: 'file://page/background.js',
  scriptId: 3,
  file: 'src/Card.tsx',
  line: 1,
  column: 24,
  snippetStartLine: 1,
  snippet: 'const Card: React.FC = () => null;',
};

type Edge = [kind: string, name: string, target: number];
const type: Edge = ['property', 'type', 2];
const props: Edge = ['property', 'props', 3];
const children: Edge = ['property', '__k', 4];

function graph(
  fields: Edge[],
  location?: SnapshotSourceLocation,
  instance: Edge[] = [],
  others: Array<{name: string; fields: Edge[]}> = [],
) {
  const kinds = ['synthetic', 'object', 'closure', 'array'];
  const edges = ['property', 'internal', 'weak'];
  const strings = [
    'root',
    'Object [slot=5]',
    'Function',
    'Object',
    'Array',
    'Wrapper [slot=5]',
    'Function',
    ...others.map((o) => o.name),
  ];
  const outgoing: Edge[][] = [
    [
      ['internal', 'root', 1],
      ['internal', 'wrapper', 5],
      ...others.map((_, i): Edge => ['internal', 'peer', 7 + i]),
    ],
    fields,
    [],
    [],
    [],
    instance,
    [],
    ...others.map((o) => o.fields),
  ];
  const nodes = outgoing.flatMap((refs, i) => [
    [0, 1, 2, 1, 3, 1, 2][i] ?? 1,
    i,
    100 + i,
    16,
    refs.length,
  ]);
  const refs = outgoing.flatMap((list) =>
    list.flatMap(([kind, name, to]) => {
      strings.push(name);
      return [edges.indexOf(kind), strings.length - 1, to * 5];
    }),
  );
  return new SnapshotGraph(
    JSON.stringify({
      snapshot: {
        node_count: outgoing.length,
        edge_count: refs.length / 3,
        meta: {
          node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
          node_types: [kinds],
          edge_fields: ['type', 'name_or_index', 'to_node'],
          edge_types: [edges],
          location_fields: ['object_index', 'script_id', 'source_offset'],
        },
      },
      nodes,
      edges: refs,
      strings,
      locations: [10, 3, 0, 30, 3, 0],
    }),
    location ? {'2': location, '6': location} : undefined,
  );
}

describe('snapshot component type', () => {
  it('links the collapsed class only when every member resolves to the same closure, including later pages', () => {
    const vnode = [type, props, children];
    const wrapper: Edge[] = [
      ['property', 'constructor', 2],
      ['property', '__v', 1],
    ];
    const name = 'Wrapper [slot=5]';
    const peers = [
      {
        name: 'Object [slot=5]',
        fields: [['property', 'type', 6] as Edge, props, children],
      },
      ...Array.from({length: 100}, () => ({name, fields: wrapper})),
    ];
    const group = (last: Edge[]) =>
      graph(vnode, definition, wrapper, [
        ...peers,
        {name, fields: last},
      ]).summary.classes.find((c) => c.name === name)!;
    expect(group(wrapper).componentType).toMatchObject({
      name: 'Card',
      functionId: 102,
      location: definition,
    });
    expect(group([]).componentType).toBeUndefined();
    // Closure 6 has the same source and name as 2, but is a different function.
    expect(
      group([
        ['property', 'constructor', 6],
        ['property', '__v', 7],
      ]).componentType,
    ).toBeUndefined();
  });
  it('annotates the Object row with the type function’s source, preserving the original group and ownership', () => {
    const heap = graph([type, props, children], definition);
    const key = JSON.stringify(['object', 'Object [slot=5]']);
    const row = heap.objects(key, 0).items[0];
    expect(row.componentType).toEqual({
      name: 'Card',
      functionId: 102,
      via: 'type',
      location: definition,
    });
    expect(row.sourceLocation).toBeUndefined();
    expect(heap.locateObject(row.index).group?.key).toBe(key);
    expect(
      graph([props, children], definition).object(row.index).componentType,
    ).toBeUndefined();
  });

  it('shows the backing instance’s own constructor only when its VNode independently identifies the same closure', () => {
    const ctor: Edge = ['property', 'constructor', 2];
    const vnode: Edge = ['property', '__v', 1];
    const fields = [type, props, children];
    const heap = graph(fields, definition, [ctor, vnode]);
    const key = JSON.stringify(['object', 'Wrapper [slot=5]']);
    const row = heap.objects(key, 0).items[0];
    expect(row.componentType).toEqual({
      name: 'Card',
      functionId: 102,
      via: 'constructor',
      location: definition,
    });
    expect(row.sourceLocation).toBeUndefined();
    expect(heap.locateObject(row.index).group?.key).toBe(key);

    const unsupported: Edge[][] = [
      [ctor],
      [vnode],
      [ctor, ctor, vnode],
      [ctor, vnode, vnode],
      [ctor, ['weak', '__v', 1]],
      [['internal', 'constructor', 2], vnode],
      [ctor, ['property', '__v', 5]],
      // A different closure may have exactly the same symbol and source location.
      [['property', 'constructor', 6], vnode],
    ];
    for (const instance of unsupported) {
      expect(
        graph(fields, definition, instance).object(5).componentType,
      ).toBeUndefined();
    }
    expect(
      graph([type], definition, [ctor, vnode]).object(5).componentType,
    ).toBeUndefined();
    expect(
      graph(fields, undefined, [ctor, vnode]).object(5).componentType,
    ).toBeUndefined();
  });

  it('requires unique own VNode properties and a mapped component definition', () => {
    const incomplete: Edge[][] = [
      [type],
      [type, props],
      [type, children],
      [type, type, props, children],
      [['weak', 'type', 2], props, children],
      [type, ['internal', 'props', 3], children],
      [type, props, ['property', '__k', 3]],
      [['property', 'type', 3], props, children],
    ];
    for (const fields of incomplete) {
      expect(graph(fields, definition).object(1).componentType).toBeUndefined();
    }
    for (const location of [
      undefined,
      {...definition, column: undefined},
      {...definition, snippet: 'useEffect(() => {});'},
    ]) {
      expect(
        graph([type, props, children], location).object(1).componentType,
      ).toBeUndefined();
    }
  });
});
