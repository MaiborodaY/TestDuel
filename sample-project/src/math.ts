/**
 * Сумма всех чисел массива; для пустого массива возвращает 0.
 * @param values конечные числа
 */
export function sum(values: number[]): number {
  return values.reduce((acc, value) => acc + value, 0);
}

/**
 * Ограничивает число диапазоном [min, max] (границы включительно).
 *
 * КОНТРАКТ:
 *  - Предусловие: вызывающий ОБЯЗАН передавать `min <= max`.
 *    Поведение при `min > max` не специфицировано (вне контракта).
 *  - `NaN` не обрабатывается специально: `NaN` value возвращается как есть (passthrough).
 *
 * @param value число для ограничения
 * @param min нижняя граница (включительно), `min <= max`
 * @param max верхняя граница (включительно), `max >= min`
 * @returns value, ограниченное диапазоном [min, max]
 */
export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
