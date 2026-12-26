import { describe, expect, it, test } from 'vitest'
import { applyLimit } from '../src/billing'

describe('limits', () => {
  it('caps', () => {
    expect(
      applyLimit(5, 3),
    ).toBe(3)
    expect(1).toBe(
      1,
    )
  })

  test('passes', () => {
    expect(applyLimit(2, 3)).toBe(2)
  })
})
