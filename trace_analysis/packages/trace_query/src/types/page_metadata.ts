// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.

export const PAGE_METADATA_FIELDS = ['page_id', 'gecko_channel', 'gecko_bundle', 'res_version'] as const;

/** Absent fields were not observed; null means multiple distinct values were observed. */
export type PageMetadata = Partial<Record<(typeof PAGE_METADATA_FIELDS)[number], string | null>>;

export interface GeckoTuple {
  gecko_channel: string;
  gecko_bundle: string;
  res_version: string;
}

export function geckoTupleKey({ gecko_channel, gecko_bundle, res_version }: GeckoTuple): string {
  return JSON.stringify([gecko_channel, gecko_bundle, res_version]);
}
