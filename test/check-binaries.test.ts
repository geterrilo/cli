import { describe, expect, test } from 'bun:test'
import { findEmbedded } from '../scripts/check-binaries.ts'

const needles = [{ label: 'the canary', value: 'sntrys_canary_value_0123' }]

describe('findEmbedded', () => {
  test('finds a value embedded in UTF-8 or in UTF-16LE', () => {
    const utf8 = Buffer.concat([
      Buffer.from([0, 1, 2]),
      Buffer.from('xx sntrys_canary_value_0123 xx'),
    ])
    expect(findEmbedded(utf8, needles)).toEqual(['the canary (utf8)'])
    const utf16 = Buffer.concat([
      Buffer.from([9, 9]),
      Buffer.from('sntrys_canary_value_0123', 'utf16le'),
    ])
    expect(findEmbedded(utf16, needles)).toEqual(['the canary (utf16le)'])
  })

  test('finds nothing in a binary without the value', () => {
    expect(findEmbedded(Buffer.from('errilo-cli sntrys_canary_value_012 almost'), needles)).toEqual(
      [],
    )
  })
})
