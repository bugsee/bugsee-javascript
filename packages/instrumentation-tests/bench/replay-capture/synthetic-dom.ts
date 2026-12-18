// Deterministic synthetic DOM for the replay-capture benchmark (#472): the 500-row issue table described in #467.
//
// Pure string generation (no DOM access) so the same code feeds the page script and the node unit test.
// Every value derives from the row index, so two calls with the same arguments return identical markup: runs
// stay comparable before/after an engine change. Text is user-data-like and carries a per-row secret marker
// (`BENCH_SECRET_ROW<i>`): the harness asserts none of it reaches the emitted events (masking stayed on).

/** The shape knobs. Defaults reproduce the table of #467 (~100 elements per row, 500 rows, ~50k nodes). */
export interface SyntheticRowShape {
  /** One `<rect class="bar">` per day bucket in the row's chart. */
  bars: number;
  /** `a.bs-menu-item` entries in the integrations menu. */
  integrationItems: number;
  /** `div.bs-menu-item` entries in the row menu. */
  menuItems: number;
  /** `span.label` entries in the labels row. */
  labels: number;
}

export const DEFAULT_ROW_SHAPE: SyntheticRowShape = {
  bars: 7,
  integrationItems: 2,
  menuItems: 4,
  labels: 3,
};

/** Substring present in every piece of per-row user text; must never appear in an emitted event. */
export const SECRET_MARKER = 'BENCH_SECRET_ROW';

const repeat = (count: number, make: (index: number) => string): string => {
  let out = '';
  for (let i = 0; i < count; i++) out += make(i);
  return out;
};

/** One `tr.bs-table-data-row` (markup only). */
export function buildRow(index: number, shape: SyntheticRowShape = DEFAULT_ROW_SHAPE): string {
  const title = `${SECRET_MARKER}${index} NullPointerException in checkout flow`;
  const bar = (i: number) =>
    `<rect class="bar" x="${i * 14}%" y="${100 - ((index + i * 7) % 90)}%" width="10%" height="${(index + i * 7) % 90}%" shape-rendering="optimizeSpeed"/>`;
  const label = (i: number) => `<span class="label">${SECRET_MARKER}${index}-label${i}</span>`;
  const integration = (i: number) =>
    `<a class="bs-menu-item" href="/integrations/${index}/${i}"><span class="bs-icon"><img src="/img/i${i}.png" alt=""></span><span>${SECRET_MARKER}${index} integration ${i}</span><i class="fa fa-check"></i></a>`;
  const menuItem = (i: number) =>
    `<div class="bs-menu-item"><span class="bs-icon"><i class="fa fa-cog"></i></span><span>${SECRET_MARKER}${index} action ${i}</span></div>`;
  return (
    `<tr class="bs-table-data-row" data-id="${index}">` +
    `<td class="issue-severity icon-col"><i class="fa fa-bug"></i></td>` +
    `<td class="full-width title-col"><table class="fixed-table"><tbody><tr><td>` +
    `<div class="issue-row-line"><a class="issue-title" href="/issues/${index}" title="${SECRET_MARKER}${index}"><bs-middle-collapse>` +
    `<div class="source">${title}</div>` +
    `<div class="collapsed"><span>${title}</span><span>...</span><span>${title}</span></div>` +
    `</bs-middle-collapse></a></div>` +
    `<div class="issue-row-line sub-line"><div class="subtext"><span>${SECRET_MARKER}${index} subtext</span></div></div>` +
    `<div class="issue-labels-row"><bs-labels>${repeat(shape.labels, label)}</bs-labels></div>` +
    `</td></tr></tbody></table></td>` +
    `<td class="graph-col"><div class="graph-container"><bs-bar-chart><div class="wrapper">` +
    `<div class="axis-labels"><div>0</div><div>10</div></div>` +
    `<div class="container"><div class="chart"><svg width="100%" height="100%">` +
    `<line x1="0" y1="0" x2="100%" y2="0"/><line x1="0" y1="50%" x2="100%" y2="50%"/><line x1="0" y1="100%" x2="100%" y2="100%"/>` +
    `${repeat(shape.bars, bar)}</svg></div>` +
    `<div class="bs-chart-tip"></div><div class="axis-labels"><div>Mon</div><div>Sun</div></div></div>` +
    `</div></bs-bar-chart></div></td>` +
    `<td class="nowrap details-col"><div class="issue-row-line issue-version"><span class="version-label">Version</span><span>v1.${index % 10}.${index % 7}</span></div>` +
    `<div class="issue-stats"><div class="metric"><div class="metric-value">${index * 3}</div><div class="metric-label">Events</div></div>` +
    `<div class="metric"><div class="metric-value">${index}</div><div class="metric-label">Users</div></div></div></td>` +
    `<td class="date-col"><div class="issue-time"><span>${SECRET_MARKER}${index} 2 days ago</span><div class="issue-time subtext"><span>first seen</span></div></div></td>` +
    `<td class="avatar-col"><div class="avatar-block"><bs-avatar-stack><div class="avatar">A</div><div class="avatar">B</div></bs-avatar-stack><bs-tooltip></bs-tooltip>` +
    `<bs-menu class="integrations-menu"><a class="integrations-trigger"><i class="fa fa-plug"></i><span class="badge">${shape.integrationItems}</span></a>` +
    `<div class="bs-menu-content">${repeat(shape.integrationItems, integration)}</div></bs-menu></div></td>` +
    `<td class="bs-table-col-menu"><bs-menu><a class="bs-table-menu-button"><i class="fa fa-ellipsis-v"></i></a>` +
    `<div class="bs-menu-content">${repeat(shape.menuItems, menuItem)}<div class="bs-menu-divider"></div></div></bs-menu></td>` +
    `</tr>`
  );
}

/** `count` consecutive rows starting at `start`. */
export function buildRows(
  count: number,
  start = 0,
  shape: SyntheticRowShape = DEFAULT_ROW_SHAPE,
): string {
  return repeat(count, (i) => buildRow(start + i, shape));
}

/** A static page body: one control paragraph (`.bugsee-unmask`, must be recorded in the clear) and the table. */
export function buildPage(rowCount: number, shape: SyntheticRowShape = DEFAULT_ROW_SHAPE): string {
  return (
    `<!doctype html><html><head><title>replay bench</title></head><body>` +
    `<p class="bugsee-unmask" id="control">${CONTROL_TEXT}</p>` +
    `<table class="bs-table"><tbody id="rows">${buildRows(rowCount, 0, shape)}</tbody></table>` +
    `</body></html>`
  );
}

/** Text of the unmasked control paragraph: a run that cannot see it recorded saw nothing. */
export const CONTROL_TEXT = 'BENCH_CONTROL_UNMASKED';
