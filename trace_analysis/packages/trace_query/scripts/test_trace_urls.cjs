// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { traceDownloadUrl, traceViewerUrl } = require('../dist/utils/trace_url');

const prefix = 'https://lynx.bytedance.net/trace/#!/?hide=true&from=upload&url=';
const cli = process.env.TRACE_QUERY_CLI || path.join(__dirname, '../dist/cli/index.js');
const fixture = Buffer.from(
  JSON.stringify({ traceEvents: [{ pid: 1, tid: 1, ph: 'i', s: 't', ts: 1, name: 'sample' }] }),
);

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-url-')),
    requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.end(request.url === '/other' ? Buffer.from('different Trace') : fixture);
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const suffix = '/data/a%2Fb.pftrace?url=https%3A%2F%2Fexample.test%2Fx&sig=a+b%2Bc%252F';
    const direct = origin + suffix,
      encoded = traceViewerUrl(direct);
    for (const input of [
      direct,
      prefix + direct,
      encoded,
      'https://lynx.bytedance.net/trace/?url=' + encodeURIComponent(direct),
      'https://lynx.bytedance.net/trace/?url=https://wrong.test/#!/viewer?url=' +
        encodeURIComponent(direct) +
        '&hide=true',
    ])
      assert.equal(traceDownloadUrl(input), direct);
    assert.equal(traceDownloadUrl('/tmp/data.pftrace'), undefined);
    assert.throws(() => traceDownloadUrl(prefix + 'file:///tmp/data.pftrace'), /HTTP\(S\)/);
    assert.throws(() => traceDownloadUrl(prefix), /download URL/);

    const local = path.join(tmp, 'trace.pftrace'),
      ledger = path.join(tmp, 'sources.json');
    fs.writeFileSync(local, fixture);
    fs.writeFileSync(
      ledger,
      JSON.stringify({
        version: 1,
        frontend: { state: 'not-provided' },
        lynx: { state: 'opted-out', userStatement: 'Fixture without SDK source', reason: 'Packaging test' },
      }),
    );
    const run = (...args) =>
      promisify(execFile)(process.execPath, [cli, ...args], {
        env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
      });
    const verify = (dir, online) => {
      const input = JSON.parse(fs.readFileSync(path.join(dir, 'analysis.json'))).artifacts.trace;
      assert.equal(input.sourceUrl, online);
      assert.deepEqual(fs.readFileSync(path.join(dir, input.file)), fixture);
      const header = fs.readFileSync(path.join(dir, 'report.html'), 'utf8').split('<header>')[1].split('</header>')[0];
      const links = [...header.matchAll(/<a ([^>]+)><span class="i18n" data-zh="([^"]+)"/g)];
      assert.deepEqual(
        links.map((m) => m[2]),
        [...(online ? ['查看 Trace'] : []), '浏览 Trace 快照', '下载原始 Trace'],
      );
      assert.match(links.at(-2)[1], /data-snapshot-viewer/);
      assert(links.at(-1)[1].includes(`href="${input.file}" download`));
      if (online) {
        const attrs = links[0][1];
        assert.match(attrs, /target="_blank"/);
        assert.match(attrs, /rel="noopener noreferrer"/);
        const href = /href="([^"]+)"/.exec(attrs)[1].replace(/&amp;/g, '&');
        assert.equal(href, encoded);
        assert.equal(new URLSearchParams(new URL(href).hash.split('?')[1]).get('url'), direct);
      }
    };
    for (const [name, input] of [
      ['local', local],
      ['direct', direct],
      ['viewer', encoded],
    ]) {
      const dir = path.join(tmp, name);
      await run('--source-preparation', ledger, 'memory-analysis', '--path', input, '--output', dir);
      verify(dir, name === 'local' ? undefined : direct);
    }
    assert.deepEqual(requests, [suffix]); // The wrapper itself was never fetched; both inputs share the real bytes.
    const localData = path.join(tmp, 'local/analysis.json');
    await run('memory-report', '--data', localData, '--path', prefix + direct, '--output', path.join(tmp, 'upgraded'));
    verify(path.join(tmp, 'upgraded'), direct);
    await assert.rejects(
      run('memory-report', '--data', localData, '--path', origin + '/other', '--output', path.join(tmp, 'mismatch')),
      /SHA-256/,
    );
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(path.join(tmp, 'lynx-trace-files'), { recursive: true, force: true });
    await run('memory-report', '--data', path.join(tmp, 'viewer/analysis.json'), '--output', path.join(tmp, 'offline'));
    verify(path.join(tmp, 'offline'), direct);
    console.log(
      'Passed: local input, direct/viewer URLs, exact nested query, online provenance, link order, hash check and offline rerender.',
    );
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
