import { describe, expect, test } from 'bun:test'
import {
  deterministicDebugId,
  readDebugIdComment,
  registrationSnippet,
} from '../src/sourcemap/debug-id.ts'
import { injectDebugId, insertEmptyLine } from '../src/sourcemap/inject.ts'

const MAP = '{"version":3,"sources":["a.ts"],"names":[],"mappings":"AAAA;AACA"}'
const ID = '85314830-023f-4cf1-a267-535f4e37bb17'

function injected(code: string, map = MAP) {
  const result = injectDebugId(code, map)
  if (result.status !== 'injected') throw new Error(`expected injected, got ${result.status}`)
  return { ...result, parsedMap: JSON.parse(result.map) as Record<string, unknown> }
}

describe('injectDebugId', () => {
  test('snippet on a new line 1, comment at the end, both fields in the map', () => {
    const result = injected('var a=1;\n//# sourceMappingURL=a.js.map\n')
    const lines = result.code.split('\n')
    expect(lines[0]).toBe(registrationSnippet(result.debugId))
    expect(lines.slice(1)).toEqual([
      'var a=1;',
      '//# sourceMappingURL=a.js.map',
      '',
      `//# debugId=${result.debugId}`,
      '',
    ])
    expect(result.parsedMap).toEqual({
      version: 3,
      sources: ['a.ts'],
      names: [],
      mappings: ';AAAA;AACA',
      debug_id: result.debugId,
      debugId: result.debugId,
    })
  })

  test('a file without a final newline gets the comment on the next line', () => {
    const result = injected('var a=1;')
    expect(result.code.split('\n').slice(1)).toEqual([
      'var a=1;',
      `//# debugId=${result.debugId}`,
      '',
    ])
  })

  test('keeps a shebang on line 1 and shifts the mappings of line 2', () => {
    const result = injected('#!/usr/bin/env node\nconsole.log(1)\n')
    const lines = result.code.split('\n')
    expect(lines[0]).toBe('#!/usr/bin/env node')
    expect(lines[1]).toBe(registrationSnippet(result.debugId))
    expect(lines[2]).toBe('console.log(1)')
    expect(result.parsedMap.mappings).toBe('AAAA;;AACA')
  })

  test('a file that mixes line endings gets the snippet after the shebang, nowhere else', () => {
    const code = '#!/usr/bin/env node\nvar a=1;\nvar b=`x\r\ny`;\n'
    const result = injected(code)
    const snippet = registrationSnippet(result.debugId)
    expect(result.code).toStartWith(`#!/usr/bin/env node\n${snippet}\r\nvar a=1;\nvar b=`)
    expect(injected('#!/usr/bin/env node').code).toStartWith('#!/usr/bin/env node\n;(function')
  })

  test('keeps strict mode: the directives of line 1 open the snippet line too', () => {
    const result = injected('"use strict";var a=1;')
    const lines = result.code.split('\n')
    expect(lines[0]).toBe(`"use strict";${registrationSnippet(result.debugId)}`)
    expect(lines[1]).toBe('"use strict";var a=1;')
  })

  test('keeps CRLF line endings', () => {
    const result = injected('var a=1;\r\nvar b=2;\r\n')
    expect(result.code).toBe(
      `${registrationSnippet(result.debugId)}\r\nvar a=1;\r\nvar b=2;\r\n\r\n//# debugId=${result.debugId}\r\n`,
    )
  })

  test('the debug ID is deterministic and depends on the file and its map', () => {
    const first = injected('var a=1;')
    expect(injected('var a=1;').debugId).toBe(first.debugId)
    expect(injected('var a=2;').debugId).not.toBe(first.debugId)
    expect(injected('var a=1;', MAP.replace('a.ts', 'b.ts')).debugId).not.toBe(first.debugId)
    expect(first.debugId).toBe(deterministicDebugId('var a=1;', MAP))
    expect(first.debugId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
  })

  test('a file already injected is not modified a second time', () => {
    const first = injected('var a=1;\n')
    expect(injectDebugId(first.code, first.map)).toEqual({
      status: 'unchanged',
      debugId: first.debugId,
    })
  })

  test('keeps the debug ID of a bundler that wrote it without the snippet', () => {
    const result = injected(`var a=1;\n//# debugId=${ID.toUpperCase()}\n`)
    expect(result.debugId).toBe(ID)
    expect(result.code.split('\n')[0]).toBe(registrationSnippet(ID))
    expect(result.code.match(/debugId=/g)).toHaveLength(1)
    expect(result.parsedMap.debugId).toBe(ID)
  })

  test('keeps the debug ID of the source map', () => {
    const map = JSON.stringify({ ...JSON.parse(MAP), debugId: ID })
    const result = injected('var a=1;', map)
    expect(result.debugId).toBe(ID)
    expect(result.parsedMap.debug_id).toBe(ID)
    expect(readDebugIdComment(result.code)).toBe(ID)
  })

  test('a bundle that contains the SDK (which reads the global) still gets the snippet', () => {
    const result = injected('var ids=globalThis._sentryDebugIds;')
    expect(result.code.split('\n')[0]).toBe(registrationSnippet(result.debugId))
  })

  test('only adds the missing map field when the file is already registered', () => {
    const first = injected('var a=1;')
    const map = JSON.parse(first.map) as Record<string, unknown>
    delete map.debug_id
    const result = injected(first.code, JSON.stringify(map))
    expect(result.code).toBe(first.code)
    expect(result.parsedMap.debug_id).toBe(first.debugId)
  })

  test.each([
    ['not json', 'source map is not valid JSON'],
    ['[]', 'source map is not a JSON object'],
    ['{"version":3,"sections":[]}', 'indexed source maps are not supported'],
    ['{"version":3}', 'source map has no mappings'],
  ])('skips the map %p', (map, reason) => {
    expect(injectDebugId('var a=1;', map)).toEqual({ status: 'skipped', reason })
  })

  test('keeps a final newline of the map', () => {
    expect(injected('var a=1;', `${MAP}\n`).map.endsWith('}\n')).toBe(true)
  })
})

describe('insertEmptyLine', () => {
  test.each([
    ['AAAA;AACA', 0, ';AAAA;AACA'],
    ['AAAA;AACA', 1, 'AAAA;;AACA'],
    ['', 1, ';'],
    ['AAAA', 3, 'AAAA;;;'],
  ])('%p at line %p', (mappings, line, expected) => {
    expect(insertEmptyLine(mappings, line)).toBe(expected)
  })
})
