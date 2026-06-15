export function sum(values: number[]): number {
  return values.reduce((acc, value) => acc + value, 0);
}

export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
