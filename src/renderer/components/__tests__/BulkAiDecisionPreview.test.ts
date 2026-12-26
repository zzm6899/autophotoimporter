import { describe, expect, it } from 'vitest';
import { fitStoredAxes } from '../BulkAiDecisionPreview';

describe('fitStoredAxes', () => {
  const stage = { width: 1200, height: 600 };

  it('fits a landscape photo inside the stage', () => {
    expect(fitStoredAxes({ width: 3000, height: 2000 }, 1, stage)).toEqual({ width: 900, height: 600 });
  });

  it('fits a rotated portrait by the size it is shown at, keeping stored axes for the boxes', () => {
    // Stored 3000x2000, shown 2000x3000: the 3000 side must fit the 600px height.
    expect(fitStoredAxes({ width: 3000, height: 2000 }, 6, stage)).toEqual({ width: 600, height: 400 });
  });
});
