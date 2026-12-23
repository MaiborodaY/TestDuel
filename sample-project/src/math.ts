/**
 * Sum of all numbers in the array; returns 0 for an empty array.
 * @param values finite numbers
 */
export function sum(values: number[]): number {
  return values.reduce((acc, value) => acc + value, 0);
}

/**
 * Limits a number to the range [min, max] (bounds inclusive).
 *
 * CONTRACT:
 *  - Precondition: the caller MUST pass `min <= max`.
 *    Behavior when `min > max` is unspecified (outside the contract).
 *  - `NaN` is not handled specially: a `NaN` value is returned as is (passthrough).
 *
 * @param value number to limit
 * @param min lower bound (inclusive), `min <= max`
 * @param max upper bound (inclusive), `max >= min`
 * @returns value, limited to the range [min, max]
 */
export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
