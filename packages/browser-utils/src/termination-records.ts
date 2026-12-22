import type { ReportMarker, ReportMarkerStore } from '@bugsee/core';

// A page session's abnormal-termination record (#600) is an ordinary pending-report marker, told from an incident's by one attribute.
// The page tier writes and judges them (`@bugsee/browser`); a tier that cannot judge them (a worker) must recognise them to leave them
// alone. The ONE definition of "is a termination record" lives here, below both.

/** The marker attribute that tells a page session's termination record from an incident's marker; it is also sent with the report. */
export const TERMINATION_PROBABLE = 'exit_probable';

/** Whether a marker is a page session's termination record rather than an incident's. Marker JSON is untrusted: never throws. */
export function isTerminationMarker(marker: ReportMarker): boolean {
  try {
    return (
      (marker.request.report as { attributes?: Record<string, unknown> }).attributes?.[
        TERMINATION_PROBABLE
      ] === true
    );
  } catch {
    return false;
  }
}

/**
 * The ids of a dead sibling's termination records. A tier that cannot judge them (a worker: no `document`, no `localStorage` journal)
 * passes these to `recoverReports` as `skipReportIds`, which leaves them for a page to report; it also leaves them out of its own
 * "the previous run did not end cleanly" evidence.
 */
export function terminationRecordIds(markers: Pick<ReportMarkerStore, 'list'>): Set<string> {
  const ids = new Set<string>();
  for (const marker of markers.list()) {
    if (isTerminationMarker(marker)) ids.add(marker.request.id);
  }
  return ids;
}
