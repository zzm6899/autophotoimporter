import { describe, expect, it } from 'vitest';
import { psQuote } from '../powershell-quote';

describe('psQuote', () => {
  it('doubles every character PowerShell accepts as a single quote', () => {
    expect(psQuote("E:\\Zac's")).toBe("'E:\\Zac''s'");
    expect(psQuote('Zac\u2019s; calc \u2018x\u201A\u201B')).toBe("'Zac\u2019\u2019s; calc \u2018\u2018x\u201A\u201A\u201B\u201B'");
  });
});
