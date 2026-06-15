export function writeInitialTest() {
  return {
    files: [
      {
        path: "src/math.test.ts",
        operation: "upsert",
        content: `import { describe, it, expect } from 'vitest';
import { sum, clamp } from './math';

describe('sum', () => {
  it('returns 0 for an empty array', () => {
    expect(sum([])).toBe(0);
  });

  it('returns the total for positive numbers', () => {
    expect(sum([1, 2, 3])).toBe(6);
  });

  it('returns the total for negative numbers', () => {
    expect(sum([-1, -2])).toBe(-3);
  });
});

describe('clamp', () => {
  it('returns min when value is below min', () => {
    expect(clamp(1, 5, 10)).toBe(5);
  });

  it('returns max when value is above max', () => {
    expect(clamp(20, 5, 10)).toBe(10);
  });

  it('returns value when value is inside range', () => {
    expect(clamp(7, 5, 10)).toBe(7);
  });
});
`
      }
    ]
  };
}
