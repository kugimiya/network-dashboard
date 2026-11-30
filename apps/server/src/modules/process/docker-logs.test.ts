import { describe, expect, it } from 'vitest';
import { lineTimestamp, newerThanCursor, stripAnsi } from './docker-logs.js';

describe('docker logs helpers', () => {
  const first = 'web  | 2026-11-29T18:00:01.000000000Z first line';
  const second = 'web  | 2026-11-29T18:00:02.500000000Z second line';

  it('extracts the docker timestamp from compose log lines', () => {
    expect(lineTimestamp(first)).toBe('2026-11-29T18:00:01.000000000Z');
    expect(lineTimestamp('not a docker line')).toBeNull();
  });

  it('drops the inclusive cursor line and keeps newer entries', () => {
    expect(newerThanCursor([first, second], '2026-11-29T18:00:01.000000000Z')).toEqual([second]);
    expect(newerThanCursor([first, second], '2026-11-29T18:00:02.500000000Z')).toEqual([]);
    expect(newerThanCursor([first, second], null)).toEqual([first, second]);
  });

  it('strips ANSI color codes', () => {
    expect(stripAnsi('\u001b[33mwarning\u001b[0m')).toBe('warning');
  });
});
