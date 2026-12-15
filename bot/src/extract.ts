/**
 * Raw, uninterpreted view of one polttoaine.net price table.
 *
 * Extraction is kept deliberately dumb: it only copies text and a few attributes
 * out of the DOM. All interpretation happens in parse.ts, in Node, where it can be
 * unit-tested against saved HTML.
 */
export interface RawRow {
  cellCount: number;
  firstColSpan: number;
  firstClass: string;
  /** Text of the <b> in the first cell (region pages use this for city headers). */
  boldText: string;
  /** polttoaine.net station id from the "show on map" link, if present. */
  mapId: string;
  /** City name from a city link inside the station cell (used on the top-20 pages). */
  cityLink: string;
  /** First cell text with every link removed. */
  stationText: string;
  /** Text of the remaining cells: date, 95, 98, diesel. */
  values: string[];
}

export interface RawTable {
  headers: string[];
  rows: RawRow[];
}

/**
 * Reads the price table out of a polttoaine.net page.
 *
 * This function is serialised and run inside the browser by Puppeteer's
 * page.evaluate, so it must be self-contained: no imports, no references to
 * anything outside its own body.
 */
export function extractPriceTable(doc: Document): RawTable {
  const clean = (s: string | null | undefined): string =>
    (s ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

  const table = doc.querySelector('#Hinnat table');
  if (!table) return { headers: [], rows: [] };

  const headerRow = table.querySelector('thead tr');
  const headers = headerRow
    ? Array.from(headerRow.querySelectorAll('td, th')).map((c) => clean(c.textContent))
    : [];

  const rows: RawRow[] = [];
  table.querySelectorAll('tr').forEach((tr) => {
    if (tr.parentElement?.tagName === 'THEAD') return;
    const cells = Array.from(tr.querySelectorAll('td'));
    if (cells.length === 0) return;
    const first = cells[0];

    let mapId = '';
    let cityLink = '';
    first.querySelectorAll('a').forEach((a) => {
      const href = a.getAttribute('href') ?? '';
      const idMatch = /cmd=map&(?:amp;)?id=(\d+)/.exec(href);
      if (idMatch) {
        mapId = idMatch[1];
      } else if (a.querySelector('b')) {
        cityLink = clean(a.textContent);
      }
    });

    const stripped = first.cloneNode(true) as HTMLElement;
    stripped.querySelectorAll('a').forEach((a) => a.remove());

    rows.push({
      cellCount: cells.length,
      firstColSpan: first.colSpan,
      firstClass: first.className,
      boldText: clean(first.querySelector('b')?.textContent),
      mapId,
      cityLink,
      stationText: clean(stripped.textContent),
      values: cells.slice(1).map((c) => clean(c.textContent)),
    });
  });

  return { headers, rows };
}
