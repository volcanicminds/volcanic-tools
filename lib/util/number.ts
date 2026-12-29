/** `value`, refused unless it is a whole number from `min` to `max`. */
export function wholeNumber(
  name: string,
  value: number,
  unit: 'bytes' | 'milliseconds' | 'seconds' | 'dimensions' | 'rows' | 'calls',
  min = 0,
  max = Number.MAX_SAFE_INTEGER
): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `${min} or more` : `from ${min} to ${max}`
    throw new Error(`${name} must be a whole number of ${unit}, ${range}`)
  }
  return value
}
