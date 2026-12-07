'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { safeSourceUrl } = require('./source_navigation');

const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const canonical = (url) => {
  const value = url
    .replace(/^git@([^/:]+):/, 'https://$1/')
    .replace(/^ssh:\/\/git@([^/:]+)(?::22)?\//, 'https://$1/')
    .replace(/(?:\.git)?\/?$/, '');
  if (!/^https?:\/\//i.test(value)) return value;
  const repo = new URL(value);
  repo.username = repo.password = repo.search = repo.hash = '';
  return repo.href.replace(/\/$/, '');
};
const pageHead =
  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:14px/1.5 ui-monospace,monospace;margin:1rem}h1{font:600 1rem system-ui;overflow-wrap:anywhere}.line{white-space:pre-wrap;overflow-wrap:anywhere;scroll-margin-top:20vh}.line:before{content:attr(data-line);display:inline-block;min-width:4em;color:#64748b}.line:target{background:#fff1b8;font-weight:600}</style>';

// Render escaped, inert text. Browser file:// viewers do not implement #L42 for raw JS.
function writeSourcePage(dir, name, bytes, sha) {
  const rel = `report-sources/${sha}.html`;
  fs.mkdirSync(path.join(dir, 'report-sources'), { recursive: true });
  const rows = bytes.toString('utf8').split(/\r\n|[\n\r\u2028\u2029]/u);
  fs.writeFileSync(
    path.join(dir, rel),
    pageHead +
      `<title>${escape(name)}</title><h1>${escape(name)}</h1>` +
      rows.map((s, i) => `<div class="line" id="L${i + 1}" data-line="${i + 1}">${escape(s)}</div>`).join('\n'),
  );
  return rel;
}

// A child may be supplied as arbitrary HTML. Copy only its explicitly linked,
// inert source pages; never trust an arbitrary HTML sibling as a popup target.
function copyReportSourcePages(links, from, to, optional = false) {
  if (path.resolve(from) === path.resolve(to)) return;
  const seen = new Set();
  for (const link of links) {
    const rel = /^report-sources\/[a-f0-9]{64}\.html(?=#|$)/.exec(link)?.[0];
    if (!rel) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    const input = path.join(from, rel);
    if (optional && !fs.existsSync(input)) continue;
    const page = fs.readFileSync(input, 'utf8');
    if (
      !page.startsWith(pageHead) ||
      /<(?!\/?(?:title|h1)>|div class="line" id="L[1-9]\d*" data-line="[1-9]\d*">|\/div>)/.test(
        page.slice(pageHead.length),
      )
    )
      throw new Error(`Invalid report source page: ${rel}`);
    fs.mkdirSync(path.join(to, 'report-sources'), { recursive: true });
    fs.writeFileSync(path.join(to, rel), page);
  }
}

/** One resolver per report. A Git URL requires the committed blob to match the evidence bytes. */
function reportSourceFiles(outputDir = '', projects = [], saved = {}) {
  const files = new Map(),
    repos = new Map(),
    pages = new Map();
  function repository(file, bytes) {
    const dir = path.dirname(file);
    try {
      if (!repos.has(dir)) {
        let repo;
        try {
          const root = git(dir, 'rev-parse', '--show-toplevel');
          const project = projects.find((p) => p.root === root && p.origin?.kind === 'git');
          const url = canonical(git(root, 'remote', 'get-url', 'origin'));
          if (project && canonical(project.origin.url) !== url) return;
          const commit = project?.commit || git(root, 'rev-parse', 'HEAD');
          const template =
            project?.origin.linkTemplate ??
            (/^https:\/\/(?:github\.com|code\.byted\.org)\//.test(url)
              ? '{repo}/blob/{commit}/{path}#L{line}'
              : /^https:\/\/[^/]*gitlab[^/]*\//.test(url)
                ? '{repo}/-/blob/{commit}/{path}#L{line}'
                : null);
          if (template && /^[a-f0-9]{40,64}$/.test(commit))
            repo = { root, url, commit, template, ref: project?.origin.ref };
        } catch {
          /* extracted or untracked source */
        }
        repos.set(dir, repo);
      }
      const r = repos.get(dir);
      if (!r) return;
      const relative = path.relative(r.root, file).split(path.sep).join('/');
      const blob = git(r.root, 'rev-parse', '--verify', `${r.commit}:${relative}`);
      const actual = crypto
        .createHash(blob.length === 64 ? 'sha256' : 'sha1')
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest('hex');
      if (actual !== blob) return;
      const link = r.template.replace(
        /\{(repo|commit|ref|path)\}/g,
        (_, key) =>
          ({
            repo: r.url,
            commit: r.commit,
            ref: encodeURIComponent(r.ref || r.commit),
            path: relative.split('/').map(encodeURIComponent).join('/'),
          })[key],
      );
      return safeSourceUrl(link) ? link : undefined;
    } catch {
      return undefined;
    }
  }
  function localPage(name, bytes, hash) {
    if (!outputDir) return undefined;
    if (!pages.has(hash)) pages.set(hash, writeSourcePage(outputDir, name, bytes, hash));
    return pages.get(hash) + '#L{line}';
  }
  function target(file, sha = '', name = '', permalink = '') {
    if (!file || !path.isAbsolute(file)) return undefined;
    if (permalink && !safeSourceUrl(permalink)) permalink = '';
    const key = JSON.stringify([file, sha, permalink]);
    if (Object.hasOwn(saved, key)) {
      const url = saved[key];
      if (safeSourceUrl(url.replace('{line}', '1').replace('{column}', '1')) &&
          (!url.startsWith('report-sources/') || fs.existsSync(path.join(outputDir, url.split('#')[0])))) return url;
      delete saved[key];
    }
    if (!files.has(key)) {
      let url;
      try {
        const bytes = fs.readFileSync(file);
        const hash = digest(bytes);
        if (!sha || sha === hash)
          url =
            (/^https?:\/\//.test(permalink) ? permalink + '#L{line}' : repository(file, bytes)) ||
            localPage(name || path.basename(file), bytes, hash) ||
            pathToFileURL(file).href + '#L{line}';
      } catch (e) {
        if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(e.code)) throw e;
      }
      files.set(key, url);
      if (url) saved[key] = url;
    }
    return files.get(key);
  }
  return { target, localPage };
}
module.exports = { reportSourceFiles, digest, copyReportSourcePages, canonical };
