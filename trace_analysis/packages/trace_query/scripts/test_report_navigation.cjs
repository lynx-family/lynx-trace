// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
// End-to-end navigation checks against a generated report with pages and residuals.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
const uiRequire = createRequire(path.resolve(__dirname, '../../../../ui/package.json'));
const { chromium } = uiRequire('playwright');

async function main() {
  const directory = path.resolve(process.argv[2]);
  const data = JSON.parse(fs.readFileSync(path.join(directory, 'analysis.json'), 'utf8'));
  const pages = [...data.pages].sort((a, b) => a.realCreateTsMs - b.realCreateTsMs);
  const pageIds = pages.map((item) => `page-instance-${item.instanceId}`);
  const residualIds = data.residualAnalyses.map((item) => item.reportAnchor);
  const confirmed = data.residualAnalyses.filter((item) => item.status === 'confirmed');
  const snapshotSubsections = ['page-resource-metadata', 'source-origins', 'snapshot-inventory'];
  const sectionIds = [
    'analysis-notes',
    'page-analysis',
    'mts-pool',
    'shared-bts',
    ...(data.kryptonAnalyses?.some((group) =>
      [
        ...group.memoryChart.series,
        ...group.countChart.series,
        ...(group.memoryChart.graphics?.comparisons ?? []),
      ].some((s) => s.name.startsWith('Krypton') && s.trackId !== undefined),
    )
      ? ['krypton']
      : []),
    'snapshots',
    'conclusion',
    'step-timings',
  ];
  assert.ok(pageIds.length && residualIds.length, 'Use a report containing pages and residual analyses');
  const url = pathToFileURL(path.join(directory, 'report.html')).href;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(90000); // Real reports can embed hundreds of MB of snapshots.
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.context().setOffline(true);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const toc = page.locator('.report-toc');
    const nav = toc.locator('nav');
    const link = (id) => nav.locator(`[data-report-target="${id}"]`);
    const arrived = async (id, ownerId = id) => {
      await page
        .waitForFunction(
          ([targetId, owner]) => {
            const target = document.getElementById(targetId);
            const active = document.querySelector('.report-toc [aria-current="location"]');
            const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
            const aligned =
              Math.abs(target.getBoundingClientRect().top - parseFloat(getComputedStyle(target).scrollMarginTop)) < 3;
            return active?.dataset.reportTarget === owner && (aligned || atBottom);
          },
          [id, ownerId],
        )
        .catch(async (error) => {
          console.error(
            await page.evaluate(
              (targetId) => ({
                target: targetId,
                top: document.getElementById(targetId).getBoundingClientRect().top,
                active: document.querySelector('.report-toc [aria-current="location"]')?.dataset.reportTarget,
                scrollY: window.scrollY,
                height: window.innerHeight,
                scrollHeight: document.documentElement.scrollHeight,
                hash: location.hash,
              }),
              id,
            ),
          );
          throw error;
        });
    };
    const jump = async (id) => {
      await link(id).click();
      await arrived(id);
    };
    const topIds = () =>
      nav.locator(':scope > ul > li > a').evaluateAll((links) => links.map((item) => item.dataset.reportTarget));
    assert.deepEqual(await topIds(), sectionIds);
    assert.deepEqual(
      await nav.locator('ul ul a').evaluateAll((links) => links.map((item) => item.dataset.reportTarget)),
      [...pageIds, ...snapshotSubsections],
    );
    assert.deepEqual(
      await nav.locator('a:has(.toc-confirmed)').evaluateAll((links) => links.map((item) => item.dataset.reportTarget)),
      confirmed.length
        ? [
            'page-analysis',
            ...pages
              .filter((p) => confirmed.some((a) => a.instanceId === p.instanceId))
              .map((p) => `page-instance-${p.instanceId}`),
          ]
        : [],
    );
    assert.equal(await page.locator('#bts-residual, .page-card .residual-link').count(), 0);
    for (const analysis of data.residualAnalyses) {
      const detail = page.locator(`#page-instance-${analysis.instanceId} #${analysis.reportAnchor}`);
      assert.equal(await detail.locator('.residual-table-wrap tbody tr').count(), analysis.snapshotIds.length);
      assert.equal(await detail.locator(':scope > article').count(), analysis.findings.length);
      if (analysis.reportPath) assert.equal(await detail.locator('iframe').getAttribute('src'), analysis.reportPath);
    }
    assert.equal(await page.locator('.page-card .residual-card').count(), residualIds.length);
    for (const id of sectionIds) assert.equal(await page.locator(id === 'step-timings' ? '#step-timings > summary > h2' : `#${id} > h2`).count(), 1);
    const timings = page.locator('#step-timings');
    assert.ok(!(await timings.evaluate(el => el.open)), 'Timing log starts collapsed');
    for (const id of snapshotSubsections) assert.equal(await page.locator(`#snapshots > h3#${id}`).count(), 1);
    assert.deepEqual(
      await link('snapshots')
        .locator('..')
        .locator('ul a')
        .evaluateAll((links) => links.map((item) => item.dataset.reportTarget)),
      snapshotSubsections,
    );
    assert.equal(await page.getByRole('heading', { name: '进一步分析', exact: true }).count(), 0);
    const geometry = await page.evaluate(() => ({
      sidebar: document.querySelector('.report-sidebar').getBoundingClientRect().toJSON(),
      main: document.querySelector('main').getBoundingClientRect().toJSON(),
    }));
    assert.ok(geometry.sidebar.right < geometry.main.left, 'Desktop contents stay left of the report');

    // Exercise actual smooth scrolling and expansion of a collapsed page.
    const firstId = await nav
      .locator('[data-report-target^="page-instance-"]:visible')
      .first()
      .getAttribute('data-report-target');
    assert.equal(await page.locator('.page-card[open]').count(), 0, 'Instances start collapsed');
    await jump(firstId);
    assert.deepEqual(await page.locator('.page-card[open]').evaluateAll((cards) => cards.map((c) => c.id)), [firstId]);
    const chart = page.locator(`#${firstId} .chart:visible`).first();
    if (await chart.count()) {
      const canvas = chart.locator(':scope > canvas[role="img"]');
      assert.ok(
        await canvas.evaluate(
          (c) =>
            Math.abs(c.getBoundingClientRect().width - Math.max(640, c.parentElement.getBoundingClientRect().width)) <
            1,
        ),
        'Expanded charts use the visible instance width',
      );
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    // Follow the conclusion or a saved residual hash while its owning page is closed.
    const analysis = confirmed[0] ?? data.residualAnalyses[0];
    const ownerId = `page-instance-${analysis.instanceId}`;
    const owner = page.locator(`#${ownerId}`);
    const residualId = analysis.reportAnchor;
    if (await owner.evaluate((element) => element.open)) await owner.locator(':scope > summary').click();
    const conclusionLink = page.locator(`#conclusion .residual-link[href="#${residualId}"]`);
    if (await conclusionLink.count()) await conclusionLink.click();
    else await page.goto(`${url}#${residualId}`);
    await arrived(residualId, ownerId);
    assert.ok(await owner.evaluate((element) => element.open));
    assert.equal(await owner.locator('.residual-child[open]').count(), 0);
    if (process.argv.includes('--screenshots'))
      await page.screenshot({ path: path.join(os.tmpdir(), 'memory-report-navigation-desktop.png'), timeout: 60000 });
    await page.goBack();
    await arrived(firstId);
    await page.goForward();
    await arrived(residualId, ownerId);

    // The snapshot section entry must not trigger the snapshot viewer.
    await jump('snapshots');
    for (const id of snapshotSubsections) await jump(id);
    assert.equal(await page.locator('.pf-memory-report-frame').count(), 0);
    await jump('conclusion');
    await jump('step-timings');
    assert.ok(await timings.evaluate(el => el.open), 'Jumping to the timing log expands it');
    await timings.locator('summary').click();
    assert.ok(!(await timings.evaluate(el => el.open)));
    await jump('analysis-notes');
    // Ordinary scrolling also updates the current location.
    const last = page.locator(`#${pageIds.at(-1)}`);
    if (!(await last.evaluate((element) => element.open))) await last.locator(':scope > summary').click();
    await last.locator(':scope > summary').scrollIntoViewIfNeeded();
    await page.mouse.move(geometry.main.left + 80, 500);
    await page.mouse.wheel(0, 550);
    await page.waitForFunction(
      (id) => document.querySelector('.report-toc [aria-current="location"]')?.dataset.reportTarget === id,
      pageIds.at(-1),
    );

    await page.locator('[data-language="en"]').click();
    assert.equal(await link('page-analysis').locator('span.i18n').textContent(), 'Page instance analysis');
    assert.equal(await link('page-resource-metadata').textContent(), 'Page resource metadata');
    assert.equal(await link('source-origins').textContent(), 'JS source origins and binding status');
    assert.equal(await link('snapshot-inventory').textContent(), 'Snapshot inventory');
    assert.equal(await timings.locator('h2').textContent(), 'Step timings');
    assert.deepEqual(
      await nav
        .locator('a[data-report-target^="page-instance-"]')
        .evaluateAll((links) => links.map((a) => a.firstChild.textContent)),
      pages.map((p) => `instance ${p.instanceId}`),
    );
    if (confirmed.length) {
      assert.equal(await link(ownerId).getByRole('img', { name: 'Confirmed leak' }).count(), 1);
      assert.equal(await link('page-analysis').getByRole('img', { name: 'Confirmed leak' }).count(), 1);
    }
    assert.equal(await page.getByRole('heading', { name: 'Further analysis', exact: true }).count(), 0);
    const filters = page.locator('.bts-filter-checkbox');
    if (await filters.count()) {
      for (const filter of await filters.all()) await filter.uncheck();
      await page.waitForFunction(
        (ids) =>
          ids.every((id) => document.querySelector(`.report-toc [data-report-target="${id}"]`).closest('li').hidden),
        pageIds,
      );
      assert.equal(await page.locator('[data-residual-count="confirmed"]').textContent(), '0');
      assert.equal(await link('page-analysis').locator('.toc-confirmed:visible').count(), 0);
      assert.deepEqual(await topIds(), sectionIds);
      await page.locator('[data-language="zh"]').click();
      assert.deepEqual(
        await nav.locator('ul ul a:visible').evaluateAll((links) => links.map((item) => item.dataset.reportTarget)),
        snapshotSubsections,
        'Snapshot subsections stay visible when page filters are empty',
      );
      await jump('page-analysis');
      assert.ok(await page.locator('[data-filter-empty="pages"]').isVisible());
      for (const filter of await filters.all()) await filter.check();
      await link(firstId).waitFor();
      if (confirmed.length) {
        assert.ok(await link('page-analysis').getByRole('img', { name: '已确认泄漏' }).isVisible());
        assert.equal(await page.locator('[data-residual-count="confirmed"]').textContent(), String(confirmed.length));
      }
    }

    // A short viewport needs its own contents scrollbar, without moving the report.
    await page.setViewportSize({ width: 1500, height: 420 });
    await jump('analysis-notes');
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await nav.hover();
    await page.mouse.wheel(0, 300);
    await page.waitForFunction(() => document.querySelector('.report-toc nav').scrollTop > 0);
    assert.equal(await page.evaluate(() => window.scrollY), scrollBefore);
    await jump('conclusion');

    await page.setViewportSize({ width: 720, height: 960 });
    await page.waitForFunction(() => !document.querySelector('.report-toc').open);
    await toc.locator(':scope > summary').click();
    await jump(ownerId);
    assert.ok(!(await toc.evaluate((element) => element.open)));
    const mobile = await page.evaluate(
      (id) => ({
        menuBottom: document.querySelector('.report-sidebar').getBoundingClientRect().bottom,
        targetTop: document.getElementById(id).getBoundingClientRect().top,
        width: document.documentElement.clientWidth,
        contentWidth: document.documentElement.scrollWidth,
      }),
      ownerId,
    );
    assert.ok(mobile.targetTop >= mobile.menuBottom, 'The collapsed menu does not cover the destination');
    assert.ok(mobile.contentWidth <= mobile.width, 'Navigation layout does not overflow the viewport');
    for (const id of snapshotSubsections) {
      await toc.locator(':scope > summary').click();
      await jump(id);
      assert.ok(!(await toc.evaluate((element) => element.open)));
      const geometry = await page.evaluate(
        (target) => ({
          menuBottom: document.querySelector('.report-sidebar').getBoundingClientRect().bottom,
          targetTop: document.getElementById(target).getBoundingClientRect().top,
        }),
        id,
      );
      assert.ok(geometry.targetTop >= geometry.menuBottom, 'Snapshot subheading is not covered by the menu');
    }
    if (process.argv.includes('--screenshots'))
      await page.screenshot({ path: path.join(os.tmpdir(), 'memory-report-navigation-mobile.png'), timeout: 60000 });
    await page.setViewportSize({ width: 1500, height: 1000 });
    await page.waitForFunction(() => document.querySelector('.report-toc').open);
    await page.goto(`${url}#${ownerId}`);
    await arrived(ownerId);
    assert.ok(await owner.evaluate((element) => element.open));
    await owner.locator(':scope > summary').click();
    await page.goto(`${url}#${residualId}`);
    await arrived(residualId, ownerId);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await arrived(residualId, ownerId);
    assert.deepEqual(await page.locator('.page-card[open]').evaluateAll((cards) => cards.map((c) => c.id)), [ownerId]);
    assert.deepEqual(errors, []);
    console.log(
      `Report navigation passed: ${sectionIds.length} sections, ${pageIds.length} pages, ${residualIds.length} residual entries.`,
    );
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
