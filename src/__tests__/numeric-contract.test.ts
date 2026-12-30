import { describe, expect, it } from 'vitest'
import { Engine, query, StrimeParser } from '../index'

const encode = (s: string) => new TextEncoder().encode(s)
const record = '{"id":9007199254740993,"amount":1.2300,"extra":1e+03}'
const selection = '{ id, amount }'

describe('JSON numeric projection', () => {
  it('matches JavaScript rounding and signed zero at every split', () => {
    const values = [
      '999999999999999',
      '1000000000000000',
      '9007199254740991',
      '9007199254740992',
      '9007199254740993',
      '-9223372036854775808',
      '9223372036854775807',
      '18446744073709551615',
      '0.10000000000000001',
      '1.2300e+02',
      '-0',
      '-1e-400',
      '5e-324',
      '1e309',
    ]
    const json = '{"values":[' + values.join(',') + ']}'
    const input = encode(json)
    const expected = JSON.parse(json)
    const engine = new Engine(new StrimeParser('{ values }').parse())
    for (let i = 1; i < input.length; i++) {
      engine.reset()
      engine.processChunk(input.subarray(0, i))
      engine.processChunk(input.subarray(i))
      expect(engine.getResult()).toStrictEqual(expected)
    }
  })

  it('applies string coercion after rounding and dropping decimal scale', async () => {
    const schema = '{ id @coerce(type: "string"), amount @coerce(type: "string") }'
    expect(await query(record, schema)).toEqual({ id: '9007199254740992', amount: '1.23' })
    expect(await query('{"id":"9007199254740993","amount":"1.2300"}', selection)).toEqual({
      id: '9007199254740993',
      amount: '1.2300',
    })
  })

  it('preserves numeric spelling only in the full raw record, even with complete metadata', async () => {
    const raw: string[] = []
    const result = await query('[' + record + ']', selection, {
      metadata: true,
      emitMode: 'raw',
      sink: {
        onRawMatch(bytes) {
          raw.push(new TextDecoder().decode(bytes))
        },
      },
    })
    expect(result.metadata.records[0].status).toBe('complete')
    expect(result.data).toEqual([{ id: 9007199254740992, amount: 1.23 }])
    expect(raw).toEqual([record])
  })
})
