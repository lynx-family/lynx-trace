'use strict';

// Only the local renderer produces relative targets. SourceMap names (including
// file: URLs from a build machine) are labels, never navigation targets.
function safeSourceUrl(url) {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    try {
      const target = new URL(url);
      if (target.username || target.password) return false;
    } catch { return false; }
  }
  return (
    typeof url === 'string' &&
    !/[\s\\\x00-\x1f]/.test(url) &&
    (/^https?:\/\/[^/]/i.test(url) ||
      /^file:\/\/\/[^/]/i.test(url) ||
      /^report-sources\/[a-f0-9]{64}\.html(?:#L[1-9]\d*)?$/.test(url))
  );
}
function sourceAnchor(url, body, arrow = false) {
  if (!safeSourceUrl(url)) return arrow ? '' : body;
  const href = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<a data-report-source href="${href}" target="_blank" rel="noopener noreferrer"${
    arrow ? ' class="source-jump" aria-label="打开源码 / Open source" title="打开源码 / Open source"' : ''
  }>${body}</a>`;
}
function sourceAt(target, line, column) {
  if (!target || !Number.isSafeInteger(line) || line < 1 || (target.includes('{column}') && column == null))
    return undefined;
  return target.replace(/\{line\}/g, String(line)).replace(/\{column\}/g, String(column));
}
function sourceSummary(url, caption) {
  const jump = sourceAnchor(
    url,
    '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 12.5h2A6.5 6.5 0 0 0 11 6V2.5m-3.5 3.5L11 2.5l3.5 3.5"/></svg>',
    true,
  );
  return `<summary${jump ? ' class="source-summary"' : ''}>${caption}${jump}</summary>`;
}
// Reserve the hit area when wrapping the caption; the inline link uses it on the last line.
const sourceLinkStyles = `summary.source-summary{--jump-width:1.75rem;padding-inline-end:var(--jump-width);min-height:1.5rem;overflow-wrap:anywhere;cursor:pointer}
summary.source-summary>.source-jump{display:inline-grid;place-items:center;vertical-align:middle;width:var(--jump-width);height:1.5rem;margin-inline-end:calc(0px - var(--jump-width))}
.source-jump:focus-visible{outline:2px solid currentColor;outline-offset:1px}`;
module.exports = { safeSourceUrl, sourceAt, sourceAnchor, sourceSummary, sourceLinkStyles };
