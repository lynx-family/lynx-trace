// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const protobuf = require('protobufjs');
const { TraceQuery } = require('../dist/utils/trace_query');
const { queryMemoryAnalysis } = require('../dist/queries/query_memory_analysis');
const { generateMemoryAnalysisReport } = require('../dist/reports/memory_analysis_report');

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sole-page-teardown-'));
  const packets = [
    { timestamp: 0, trustedPacketSequenceId: 1, trackDescriptor: { uuid: 1, thread: { pid: 1, tid: 1 } } },
  ];
  const event = (ts, name, args, dur) => {
    packets.push({
      timestamp: ts * 1000,
      trustedPacketSequenceId: 1,
      trackEvent: {
        trackUuid: 1,
        type: dur === undefined ? 3 : 1,
        name,
        debugAnnotations: Object.entries(args).map(([name, v]) =>
          typeof v === 'string' ? { name, stringValue: v } : { name, intValue: v },
        ),
      },
    });
    if (dur !== undefined)
      packets.push({ timestamp: (ts + dur) * 1000, trustedPacketSequenceId: 1, trackEvent: { trackUuid: 1, type: 2 } });
  };
  event(1, 'TRACE_BEGIN', { enable_memory_trace: 1 });
  function use(ts, instance_id, group_id, ptr) {
    event(ts, 'LynxShell::Create', { instance_id }, 1);
    event(ts + 2, 'page_uses_bts_vm', { instance_id, group_id, ptr, slot: 3, desc: 'quickjs(gc)' });
  }
  function exit(ts, instance_id, ptr, delay = 4) {
    event(ts, 'LynxShell::~LynxShell', { instance_id }, 1);
    event(ts + 2, 'BTSRuntime::Destroy', { instance_id }, 10);
    if (ptr) event(ts + delay, 'destroy_vm_instance', { instance_id, ptr });
  }
  use(10, 0, 'shared-group', 'p1');
  exit(20, 0, 'p1');
  use(40, 1, 'shared-group', 'p1'); // Same group and pointer, new generation remains alive.
  use(50, 2, 'multiple', 'p2');
  use(60, 4, 'multiple', 'p2');
  exit(70, 2, 'p2');
  event(90, 'LynxShell::Create', { instance_id: 3 }, 1);
  event(93, 'LynxShell::~LynxShell', { instance_id: 3 }, 1);
  use(100, 5, '-1', 'p3');
  exit(110, 5, 'p3', 20); // Later death, outside this teardown.
  use(140, 6, '-1', 'p4');
  exit(150, 6, 'p4');
  const trace = path.join(directory, 'fixture.pftrace');
  const schema = protobuf
    .loadSync(path.resolve(__dirname, '../../../../protos/perfetto/trace/perfetto_trace.proto'))
    .lookupType('perfetto.protos.Trace');
  fs.writeFileSync(trace, schema.encode({ packet: packets.sort((a, b) => a.timestamp - b.timestamp) }).finish());
  const tq = new TraceQuery();
  try {
    await tq.initProcessor(trace);
    const data = await queryMemoryAnalysis(tq);
    assert.equal(data.valid, true, data.error);
    const vm = (id) => data.vms.find((v) => v.id === data.pages.find((p) => p.instanceId === id).btsVmId);
    assert.equal(vm(0).shared, true);
    assert.ok(vm(0).solePageTeardown);
    assert.ok(vm(6).solePageTeardown);
    for (const id of [1, 2, 4, 5]) assert.equal(vm(id).solePageTeardown, undefined);
    assert(data.pages.some((p) => p.instanceId === 3 && p.destroyed && p.btsVmId === undefined));
    assert(!data.residualAnalyses.some((r) => r.instanceId === 3));
    const html = () => fs.readFileSync(generateMemoryAnalysisReport(data, path.join(directory, 'report.html')), 'utf8');
    const read = html();
    assert.match(read, /id="page-instance-3"/);
    assert.doesNotMatch(read, /id="residual-instance-3"/);
    if (process.argv.includes('--browser')) {
      const { createRequire } = require('node:module');
      const ui = createRequire(path.resolve(__dirname, '../../../../ui/package.json'));
      const browser = await ui('playwright').chromium.launch({ channel: 'chrome', headless: true });
      try {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await page.goto(require('node:url').pathToFileURL(path.join(directory, 'report.html')).href);
        const scriptless = page.locator('#page-instance-3'),
          link = page.locator('[data-report-target="page-instance-3"]');
        const standalone = page.locator('#residual-instance-6');
        const group = page.locator('.bts-filter-checkbox[value="shared-group"]');
        await page.locator('#page-instance-6 > summary').click();
        assert((await scriptless.isVisible()) && (await link.isVisible()) && (await standalone.isVisible()));
        await group.uncheck();
        assert(!(await scriptless.isVisible()) && !(await link.isVisible()) && !(await standalone.isVisible()));
        await group.check();
        assert((await scriptless.isVisible()) && (await link.isVisible()) && (await standalone.isVisible()));
      } finally {
        await browser.close();
      }
    }
    const card = (s, id) =>
      s
        .slice(s.indexOf(`id="${id}"`))
        .split('<details id="page-instance-')[0]
        .split('</section>')[0];
    for (const id of [0, 6]) {
      const page = card(read, `page-instance-${id}`);
      assert.equal((page.match(/class="vm-teardown-note"/g) ?? []).length, 1, 'Show teardown once inside its page');
      assert.ok(page.indexOf(`id="residual-instance-${id}"`) >= 0);
      assert.match(card(page, `residual-instance-${id}`), /class="vm-teardown-note"/);
    }
    for (const id of [1, 2, 4, 5]) assert.doesNotMatch(card(read, `page-instance-${id}`), /class="vm-teardown-note"/);
    const residual = data.residualAnalyses.find((r) => r.instanceId === 0);
    // Even an incomplete or metadata-only capture is not "no capture".
    data.snapshots.push({
      snapshotId: 's',
      sliceId: 999,
      vmId: residual.vmId,
      integrity: 'metadata-only',
      captureTsMs: 1,
      kind: 'bts_residual',
      index: 0,
      instanceId: 0,
      chunkCount: 0,
      memory: {},
    });
    residual.snapshotIds.push('s');
    const captured = html();
    assert.doesNotMatch(card(captured, 'page-instance-0'), /class="vm-teardown-note"/);
    assert.doesNotMatch(card(captured, 'residual-instance-0'), /class="vm-teardown-note"/);
    console.log(
      'Verified sole-owner teardown, generation reuse, shared owners, late death, scriptless pages and existing captures.',
    );
  } finally {
    await tq.destroyProcessor();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
