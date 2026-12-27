/**
 * Reader for `awslabs/aws-service-eol-data`'s `data/eol.json`, schema 2.x.
 *
 * Schema 1.x nested `services[].versions[]`; 2.x is a flat `entries[]` array
 * whose dates live in `lifecycleEvents`. This module maps an entry to the few
 * fields the diff needs, so an upstream schema change stays in one file.
 */
export type SupportStatus = 'STANDARD_SUPPORT' | 'EXTENDED_SUPPORT' | 'DEPRECATED' | 'END_OF_LIFE';

/** One dated lifecycle event of an entry, such as the end of standard support. */
export interface LifecycleEvent {
  /** An open string upstream: AWS may add values, and unknown ones are ignored here. */
  readonly lifecycleEventType: string;
  readonly date: string | null;
  readonly behavior?: { readonly sourceUrl?: string | null };
}

/** One service version in the dataset, with its lifecycle events. */
export interface EolEntry {
  readonly service: string;
  readonly serviceCode: string;
  readonly version: string;
  readonly title: string | null;
  readonly lifecycleEvents: LifecycleEvent[];
  readonly provenance?: { readonly sourceUrl?: string | null };
}

/** The whole `eol.json` document (schema 2.x). */
export interface EolDataset {
  readonly schemaVersion: string;
  readonly lastUpdated: string;
  readonly entries: EolEntry[];
}

/** One dataset entry, reduced to what the diff compares and reports. */
export interface VersionSupport {
  readonly serviceCode: string;
  readonly serviceName: string;
  readonly version: string;
  readonly status: SupportStatus;
  readonly standardSupportEnd: string | null;
  readonly sourceUrl?: string;
}

/** Fails with the cause and the fix when `DATASET_URL` serves an unsupported schema. */
export function assertSupportedDataset(data: unknown): asserts data is EolDataset {
  const candidate = data as Partial<EolDataset> | null;
  const schemaVersion = candidate?.schemaVersion;
  if (!schemaVersion?.startsWith('2.') || !Array.isArray(candidate?.entries)) {
    throw new Error(
      `Unsupported EOL dataset schema: ${schemaVersion ?? 'unknown'} (expected 2.x). ` +
        'Pin collector.datasetUrl to a 2.x release tag.',
    );
  }
}

/** Returns the first event of the given type that has a date. */
function findDatedEvent(events: LifecycleEvent[], type: string): LifecycleEvent | undefined {
  return events.find((event) => event.lifecycleEventType === type && event.date);
}

/** Services without extended support (Lambda, EMR, ...) publish `END_OF_SUPPORT` instead. */
function findSupportEndEvent(events: LifecycleEvent[]): LifecycleEvent | undefined {
  return findDatedEvent(events, 'STANDARD_SUPPORT_END') ?? findDatedEvent(events, 'END_OF_SUPPORT');
}

/**
 * Computes the status for `today` (YYYY-MM-DD) from the event dates, with the
 * same rules as the dataset README's `status_from_events` helper.
 *
 * The dataset's own `status` is a snapshot from its build date. Reading it from
 * a pinned release would never change, so `STATUS_CHANGED` could never fire.
 */
export function statusFromEvents(events: LifecycleEvent[], today: string): SupportStatus {
  const supportEnd = findSupportEndEvent(events)?.date;
  const extendedEnd = findDatedEvent(events, 'EXTENDED_SUPPORT_END')?.date;
  const endOfLife = findDatedEvent(events, 'END_OF_LIFE')?.date;

  if (endOfLife && today >= endOfLife) return 'END_OF_LIFE';
  if (extendedEnd) {
    if (today >= extendedEnd) return 'END_OF_LIFE';
    return supportEnd && today >= supportEnd ? 'EXTENDED_SUPPORT' : 'STANDARD_SUPPORT';
  }
  return supportEnd && today >= supportEnd ? 'DEPRECATED' : 'STANDARD_SUPPORT';
}

/** Maps a dataset entry to the fields the diff compares, with its status as of `today` (YYYY-MM-DD). */
export function toVersionSupport(entry: EolEntry, today: string): VersionSupport {
  const supportEnd = findSupportEndEvent(entry.lifecycleEvents);
  return {
    serviceCode: entry.serviceCode,
    serviceName: entry.title ?? entry.service,
    version: entry.version,
    status: statusFromEvents(entry.lifecycleEvents, today),
    standardSupportEnd: supportEnd?.date ?? null,
    // Entries with no announced support end may have no documentation link at all.
    sourceUrl: supportEnd?.behavior?.sourceUrl ?? entry.provenance?.sourceUrl ?? undefined,
  };
}
