// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
'use strict';

// Use declared representatives only. Keep downstream terminals together as
// their own scenario when including the upstream entry would hide other routes.
function cutScenarios(ids, terminals) {
  if (!ids.length) return [];
  const sets = [[], ...ids.map((id) => [id])],
    downstream = ids.filter((id) => terminals.includes(id));
  if (downstream.length > 1 && downstream.length < ids.length) sets.push(downstream);
  if (ids.length > 1) sets.push(ids);
  return sets;
}

function checkRepresentativeCuts(data, snapshot, slot, ids, terminals) {
  const sets = cutScenarios(ids, terminals);
  const fail = () => {
    throw new Error(
      'Invalid representative_cuts: finalize using this snapshot, slot and the displayed representatives',
    );
  };
  if (!sets.length) {
    if (data !== undefined) fail();
    return;
  }
  const natural = (n) => Number.isSafeInteger(n) && n >= 0;
  if (
    !Array.isArray(snapshot?.residual?.unclassified) ||
    !natural(snapshot.residual.unclassified_bytes) ||
    data?.version !== 1 ||
    data.snapshot_sha256 !== snapshot.sha256 ||
    data.slot_id !== slot ||
    !Array.isArray(data.rows) ||
    sets.length !== data.rows.length
  )
    fail();
  for (const [i, set] of sets.entries()) {
    const row = data.rows[i];
    if (
      !row ||
      !Array.isArray(row.blocked_ids) ||
      row.blocked_ids.length !== set.length ||
      set.some((id, j) => id !== row.blocked_ids[j]) ||
      !natural(row.reachable_count) ||
      !natural(row.reachable_bytes) ||
      row.reachable_count > snapshot.residual.unclassified.length ||
      row.reachable_bytes > snapshot.residual.unclassified_bytes ||
      row.reachable_bytes < row.reachable_count ||
      (!row.reachable_count && row.reachable_bytes)
    )
      fail();
    for (let j = 0; j < i; j++) {
      const prior = data.rows[j];
      if (sets[j].every((id) => set.includes(id))) {
        const count = prior.reachable_count - row.reachable_count,
          bytes = prior.reachable_bytes - row.reachable_bytes;
        if (count < 0 || bytes < count || (!count && bytes)) fail();
      }
    }
  }
  return data;
}

// Compare measured single cuts only. Equal counts need not disconnect the
// same objects: connect winners only through a separately witnessed site.
function cutAdvice(rows, nodeLabel, t, sites) {
  const baseline = rows[0],
    single = rows.filter((r) => r.blocked_ids.length === 1);
  const num = (n) => n.toLocaleString('en-US');
  const names = (rs) => rs.map((r) => nodeLabel(r.blocked_ids[0])).join(' / ');
  if (!baseline.reachable_count)
    return [
      t(
        '基线中没有仍可达的非豁免分配，无需根据这张表选择修复对象。',
        'The baseline has no reachable non-exempt allocations to prioritize.',
      ),
    ];
  const min = Math.min(...single.map((r) => r.reachable_count));
  const winners = single.filter((r) => r.reachable_count === min),
    ids = new Set(winners.map((r) => r.blocked_ids[0]));
  const collective = rows.at(-1),
    lines = [];
  if (min === baseline.reachable_count) {
    lines.push(
      t(
        '单独屏蔽任何代表对象都没有减少可达分配，不能据此选定单一修复点。',
        'No single representative reduces the reachable population. These measurements do not identify a single fix.',
      ),
    );
  } else {
    const bestBytes = Math.min(...winners.map((r) => r.reachable_bytes)),
      byBytes = new Map();
    for (const r of winners) {
      if (!byBytes.has(r.reachable_bytes)) byBytes.set(r.reachable_bytes, []);
      byBytes.get(r.reachable_bytes).push(r);
    }
    const groups = [...byBytes.entries()].sort(([a], [b]) => a - b);
    for (const [bytes, group] of groups)
      lines.push(
        names(group) +
          '：' +
          t(
            `单独屏蔽${group.length > 1 ? '其中任一对象' : ''}后剩 ${num(min)} 个分配、${num(bytes)} B。按分配数计，收益在已测单对象中最大；比基线少 ${num(baseline.reachable_count - min)} 个、${num(baseline.reachable_bytes - bytes)} B。`,
            `Blocking ${group.length > 1 ? 'any one of these objects' : 'this object'} leaves ${num(min)} allocations (${num(bytes)} B), the lowest count among single cuts: ${num(baseline.reachable_count - min)} fewer allocations and ${num(baseline.reachable_bytes - bytes)} fewer bytes than baseline.`,
          ),
      );
    // A verified site is actionable only if it stores a winning target in this
    // semantic step. An upstream winner alone does not identify a removable edge.
    const relevant = sites.filter((s) => ids.has(s.to));
    if (relevant.length) {
      for (const s of relevant)
        lines.push(
          t('优先修复这条注册或写入链路：', 'Prioritize this registration or write: ') +
            (ids.has(s.from) ? nodeLabel(s.from) + ' → ' : '') +
            nodeLabel(s.to) +
            '。 ' +
            s.detail,
        );
      lines.push(
        t(
          '核对页面退出时是否解除本页建立的引用；若是回调注册，应注销同一个回调，保留其他页面仍在使用的条目。',
          'Check that teardown removes this page’s reference. For a callback registration, unregister that same callback and preserve entries used by other pages.',
        ),
      );
    } else
      lines.push(
        t(
          '优先核查上述对象的持有者在页面退出时如何释放引用；单凭屏蔽结果不能定位到具体的注册或写入语句。',
          'Check how the holders of these objects release their references at teardown. Node cuts alone do not identify a registration or write statement.',
        ),
      );
    const leastBytes = Math.min(...single.map((r) => r.reachable_bytes));
    if (leastBytes < bestBytes)
      lines.push(
        t(
          '若优先降低字节数，单独屏蔽以下对象的剩余字节最少：',
          'For byte savings, the lowest remaining size comes from: ',
        ) +
          names(single.filter((r) => r.reachable_bytes === leastBytes)) +
          ` (${num(leastBytes)} B)`,
      );
  }
  if (collective.blocked_ids.length > 1 && collective.reachable_count < min)
    lines.push(
      t(
        `联合屏蔽全部代表对象后还剩 ${num(collective.reachable_count)} 个分配、${num(collective.reachable_bytes)} B，比最佳单点再少 ${num(min - collective.reachable_count)} 个。请核查其余持有路径；各单点收益不可相加。`,
        `Blocking all representatives leaves ${num(collective.reachable_count)} allocations (${num(collective.reachable_bytes)} B), ${num(min - collective.reachable_count)} fewer than the best single cut. Investigate the remaining paths; individual savings are not additive.`,
      ),
    );
  else if (
    collective.blocked_ids.length > 1 &&
    winners.some(
      (w) => w.reachable_count === collective.reachable_count && w.reachable_bytes === collective.reachable_bytes,
    ) &&
    min < baseline.reachable_count
  )
    lines.push(
      t(
        '最佳单点已达到同时屏蔽全部代表对象的结果。',
        'The best single cut already matches the joint cut of all representatives.',
      ),
    );
  return lines;
}

function cutSection(
  data,
  location,
  nodeLabel,
  localize,
  {
    plain = false,
    sectionId = '',
    heading = (title) => `<h4>${title}</h4>`,
    sites = /** @type {{from:number,to:number,detail:string}[]} */ ([]),
  } = {},
) {
  if (!data) return '';
  const t = (zh, en) => localize({ zh, en });
  const title = t('屏蔽代表对象后仍可达的残留', 'Residual allocations still reachable after blocking representatives');
  const scope = t(
    `仅统计 slot ${data.slot_id} 中仍可从 GC 根经强引用到达的分配。已排除已知非泄漏规则覆盖的节点，每个分配按自身字节数计一次。`,
    `Counts only slot ${data.slot_id} allocations still reachable from GC roots through strong references. Known non-leak rule matches are excluded; each allocation contributes its shallow size once.`,
  );
  const guide = t(
    '屏蔽整个对象模拟的是根可达性变化，不能保证删除一条引用就能回收同样的字节；剩余分配也不一定是泄漏。修复后请在相同场景重新录制 Trace 验证。',
    'Blocking a whole object simulates reachability. Removing one reference may not reclaim the same bytes, and remaining allocations are not necessarily leaks. Record a new trace in the same scenario to verify the fix.',
  );
  const headers = [
    t('屏蔽对象', 'Blocked objects'),
    t('仍可达分配数', 'Reachable allocations'),
    t('仍可达字节数（B）', 'Reachable bytes (B)'),
  ];
  const rows = data.rows.map((r, i) => {
    const labels = r.blocked_ids.map(nodeLabel).join(' + ');
    const scenario = !i
      ? t('未屏蔽（基线）', 'None (baseline)')
      : r.blocked_ids.length === 1
        ? labels
        : (i === data.rows.length - 1
            ? t('同时屏蔽全部代表对象', 'All representatives together')
            : t('同时屏蔽下游代表对象', 'Downstream representatives together')) +
          (plain ? '：' : '<br>') +
          labels;
    return [scenario, r.reachable_count.toLocaleString('en-US'), r.reachable_bytes.toLocaleString('en-US')];
  });
  const adviceTitle = t('优化建议', 'Optimization advice'),
    advice = cutAdvice(data.rows, nodeLabel, t, sites);
  if (plain)
    return `\n${title} · ${location}\n${scope}\n${[headers, ...rows].map((row) => row.join(' | ')).join('\n')}\n${adviceTitle}\n${advice.join('\n')}\n${guide}\n`;
  const id = sectionId
    ? ` id="${sectionId.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"`
    : '';
  return `<details class="representative-cuts"${id} open><summary>${heading(title)}</summary><p>${location} · ${scope}</p><div class="report-table-wrap"><table><thead><tr>${headers.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${rows.map(([label, count, bytes]) => `<tr><th scope="row">${label}</th><td>${count}</td><td>${bytes}</td></tr>`).join('')}</tbody></table></div><div class="cut-advice"><b>${adviceTitle}</b>${advice.map((line) => `<p>${line}</p>`).join('')}</div><p>${guide}</p></details>`;
}
const cutStyles = `.representative-cuts{margin:16px 0;overflow-wrap:anywhere}.representative-cuts .report-table-wrap{overflow-x:auto}.representative-cuts table{width:100%;border-collapse:collapse}.representative-cuts tbody th{font-weight:normal;text-align:start}.representative-cuts tr>:not(:first-child){text-align:end;font-variant-numeric:tabular-nums}.representative-cuts td{white-space:nowrap}`;
module.exports = { cutScenarios, checkRepresentativeCuts, cutSection, cutStyles };
