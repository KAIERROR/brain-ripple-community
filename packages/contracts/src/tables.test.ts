import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tableCells, tableMaxColumns, tableRowsCreate, tableRowUpdate, tableUpdate } from './tables.ts';

const cells = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => ['dc_c' + String(i), i]));

describe('table cells', () => {
  it('a row has at most one cell per column: 30 pass, 31 are refused', () => {
    expect(tableMaxColumns).toBe(30);
    expect(tableCells.safeParse(cells(30)).success).toBe(true);
    expect(tableCells.safeParse(cells(31)).success).toBe(false);
    expect(tableRowsCreate.safeParse({ rows: [cells(31)] }).success).toBe(false);
    expect(tableRowUpdate.safeParse({ cells: cells(31), version: 1 }).success).toBe(false);
  });

  it('a table can be archived but not brought back', () => {
    expect(tableUpdate.safeParse({ archived: true }).success).toBe(true);
    expect(tableUpdate.safeParse({ archived: false }).success).toBe(false);
  });

  it('a table update can carry the level the client last saw, one of the levels only', () => {
    expect(tableUpdate.safeParse({ data_level: 'internal', expected_data_level: 'confidential' }).success).toBe(true);
    expect(tableUpdate.safeParse({ name: 'x', expected_data_level: 'public' }).success).toBe(true);
    expect(tableUpdate.safeParse({ name: 'x' }).success).toBe(true);
    expect(tableUpdate.safeParse({ expected_data_level: 'top-secret' }).success).toBe(false);
    expect(tableUpdate.safeParse({ expected_data_level: null }).success).toBe(false);
  });

  it('a table update with a level needs the level the client last saw; any other update does not', () => {
    const refused = tableUpdate.safeParse({ name: 'x', data_level: 'internal' });
    expect(refused.error?.issues.map((issue) => issue.path)).toEqual([['expected_data_level']]);
    expect(tableUpdate.safeParse({ data_level: 'internal', expected_data_level: 'internal' }).success).toBe(true);
    for (const update of [{ name: 'x' }, { description: 'x' }, { archived: true }, {}]) {
      expect(tableUpdate.safeParse(update).success, JSON.stringify(update)).toBe(true);
    }
    // The OpenAPI is made from this schema.
    expect(z.toJSONSchema(tableUpdate, { io: 'input' })).toMatchObject({ dependentRequired: { data_level: ['expected_data_level'] } });
  });

  it('the body of a row write cannot say an agent made it', () => {
    expect(tableRowUpdate.safeParse({ cells: {}, version: 1, by_agent: true }).success).toBe(false);
    expect(tableRowUpdate.safeParse({ cells: {}, version: 1, updated_by_agent: 'agt_x' }).success).toBe(false);
    expect(tableRowsCreate.safeParse({ rows: [{}], by_agent: true }).success).toBe(false);
  });

  it('says its key limit to the input-limits guard', () => {
    expect(tableCells.meta()).toEqual({ maxProperties: tableMaxColumns });
  });
});
