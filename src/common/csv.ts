import type { Response } from 'express';

/**
 * A CSV cell. Every cell is quoted (RFC 4180), and one a spreadsheet would read as a formula gets
 * a leading apostrophe, headings included.
 */
export const csvCell = (value: string) => {
  // A spreadsheet runs a cell that starts with these, even after leading spaces.
  const safe = /^[\t\r]|^\s*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
};
export const csvLine = (cells: string[]) => `${cells.map(csvCell).join(',')}\r\n`;
/** The byte-order mark tells spreadsheet programs the file is UTF-8. */
export const csvStart = '\uFEFF';

export const csvHeaders = (response: Response, fileName: string) => {
  response.status(200);
  response.setHeader('Content-Type', 'text/csv; charset=utf-8');
  response.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  response.setHeader('X-Content-Type-Options', 'nosniff');
};

/** Why a file can't be read as CSV. */
export class CsvRefused extends Error {
  constructor(readonly reason: 'encoding' | 'quotes' | 'rows' | 'columns' | 'cell' | 'empty') {
    super(reason);
  }
}

/** The separator the headings use: some countries' spreadsheets write semicolons, or tabs. */
const separatorOf = (text: string) => {
  const counts = new Map([',', ';', '\t'].map((separator) => [separator, 0]));
  let quoted = false;
  for (const character of text) {
    if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && (character === '\n' || character === '\r')) {
      break;
    } else if (!quoted && counts.has(character)) {
      counts.set(character, (counts.get(character) ?? 0) + 1);
    }
  }
  return [...counts].reduce((best, next) => (next[1] > best[1] ? next : best))[0];
};

/**
 * Reads a CSV file (RFC 4180: quoted cells may hold separators, quotes and line breaks) within
 * limits, stopping as soon as one is passed. Empty lines are left out. Each row carries the line
 * it starts on, so a person can find it in their file.
 */
export const readCsv = (
  bytes: Uint8Array,
  limits: { rows: number; columns: number; cell: number },
) => {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new CsvRefused('encoding');
  }
  if (text.includes('\u0000')) {
    throw new CsvRefused('encoding');
  }
  const separator = separatorOf(text);
  const rows: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  /** A quoted cell just ended: only a separator or a line break may follow. */
  let closed = false;
  let line = 1;
  let start = 1;
  const endCell = () => {
    cells.push(cell);
    cell = '';
    closed = false;
    if (cells.length > limits.columns) {
      throw new CsvRefused('columns');
    }
  };
  const endRow = () => {
    endCell();
    if (cells.some((value) => value.trim() !== '')) {
      // The headings are a row too.
      if (rows.length > limits.rows) {
        throw new CsvRefused('rows');
      }
      rows.push({ line: start, cells });
    }
    cells = [];
  };
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (character === '\n') {
      line += 1;
    }
    if (quoted) {
      if (character !== '"') {
        cell += character;
      } else if (text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (character === separator) {
      endCell();
    } else if (character === '\n' || character === '\r') {
      if (character === '\r' && text[index + 1] === '\n') {
        index += 1;
        line += 1;
      }
      endRow();
      start = line;
    } else if (character === '"' && cell.trim() === '' && !closed) {
      cell = '';
      quoted = true;
    } else if (closed) {
      if (character.trim() !== '') {
        throw new CsvRefused('quotes');
      }
    } else {
      cell += character;
    }
    if (cell.length > limits.cell) {
      throw new CsvRefused('cell');
    }
  }
  if (quoted) {
    throw new CsvRefused('quotes');
  }
  if (cell !== '' || cells.length > 0 || closed) {
    endRow();
  }
  const [headings, ...body] = rows;
  if (!headings || body.length === 0) {
    throw new CsvRefused('empty');
  }
  return { headings: headings.cells, rows: body };
};
