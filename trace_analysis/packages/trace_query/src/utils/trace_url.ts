// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.

const viewer = new URL('https://lynx.bytedance.net/trace/');

function downloadParameter(search: string): string | null {
  // Older share links append the download URL verbatim. If it carries its own
  // query, keep the entire trailing URL (including '&', '+' and percent escapes).
  const raw = /(?:^\?|&)url=(https?:\/\/[^&]*)/i.exec(search);
  if (raw) return raw[1]!.includes('?') ? search.slice(search.indexOf('=', raw.index) + 1) : raw[1]!;
  return new URLSearchParams(search).get('url');
}

/** A download URL is opaque: its own query (even a parameter called "url") belongs to the file server. */
export function traceDownloadUrl(input: string): string | undefined {
  if (!/^https?:\/\//i.test(input)) return undefined;
  const outer = new URL(input);
  const hashRoute = outer.hash.startsWith('#!/');
  const viewerPage =
    (outer.origin === viewer.origin && /^\/trace\/?$/.test(outer.pathname)) ||
    (outer.hostname === 'ui.perfetto.dev' && outer.pathname === '/');
  if (!hashRoute && !viewerPage) return outer.href;

  // The viewer router gives fragment arguments precedence over the ordinary query.
  // URLSearchParams decodes the outer parameter once; a second decode would change
  // escaped bytes in the download path or its signature.
  const nested =
    (hashRoute ? downloadParameter(new URL(outer.hash.slice(2), outer.origin).search) : null) ??
    downloadParameter(outer.search);
  if (!nested || !/^https?:\/\//i.test(nested))
    throw new Error('Expected an HTTP(S) Trace download URL in the viewer’s "url" parameter.');
  return new URL(nested).href;
}

export function traceViewerUrl(sourceUrl?: string): string | undefined {
  if (!sourceUrl || !/^https?:\/\//i.test(sourceUrl)) return undefined;
  return `${viewer}#!/?hide=true&from=upload&url=${encodeURIComponent(sourceUrl)}`;
}
