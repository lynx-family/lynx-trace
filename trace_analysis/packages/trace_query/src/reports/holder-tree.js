'use strict';

// Edges are emitted parent first. One pass proves that every indexed node has
// a unique, acyclic path to this owner. Expand only the displayed samples.
function holderTree(owner, nodeCount) {
  const parents = new Map([[owner.node.ord, null]]);
  if (!Array.isArray(owner.edges)) throw new Error('Invalid holder tree');
  for (const e of owner.edges) {
    if (!e || !parents.has(e.from_ord) || parents.has(e.to_ord) ||
        !Number.isSafeInteger(e.to_ord) || e.to_ord < 0 || e.to_ord >= nodeCount ||
        !Number.isSafeInteger(e.index) || e.index < 0 || typeof e.name !== 'string' ||
        typeof e.type !== 'string' || e.type === 'weak') throw new Error('Invalid holder tree edge');
    parents.set(e.to_ord, e);
  }
  return parents;
}
function holderPath(parents, ord) {
  const path = [];
  for (let edge = parents.get(ord); edge; edge = parents.get(edge.from_ord)) path.push(edge);
  return path.reverse();
}
module.exports = { holderTree, holderPath };
