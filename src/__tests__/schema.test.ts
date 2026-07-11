import { describe, it, expect, beforeEach } from 'vitest'
import { z } from 'zod'
import { createClient } from '@libsql/client'
import { Registry } from '../registry.js'
import { defineProjection, jsonCol } from '../schema.js'
import { upsertRow } from '../write.js'
import { execQuery } from '../query.js'
import type { AuthCtx, SqlClient } from '../types.js'

const SignalSchema = z.object({ id: z.string(), severity: z.string() })

const AssetRow = z.object({
  kind: z.string().nullable(),
  status: z.string(),
  unclaimed: z.boolean(),
  score: z.number(),
  registered_at: z.number().int().nullable(),
  signals: jsonCol(z.array(SignalSchema)),
  tags: jsonCol(z.array(z.string())),
})

const assets = defineProjection('assets', AssetRow, { on: {} })

describe('defineProjection — Zod → columns', () => {
  it('derives SQLite column types from the schema', () => {
    expect(assets.def.columns).toEqual({
      kind: 'text',
      status: 'text',
      unclaimed: 'integer',   // boolean → integer
      score: 'real',          // plain number → real
      registered_at: 'integer', // .int() → integer
      signals: 'text',        // jsonCol → text
      tags: 'text',
    })
    expect(assets.def.name).toBe('assets')
  })

  it('maps enums to text and honors .int()', () => {
    const spec = defineProjection('x', z.object({
      kind: z.enum(['a', 'b']),
      count: z.number().int(),
      ratio: z.number(),
    }))
    expect(spec.def.columns).toEqual({ kind: 'text', count: 'integer', ratio: 'real' })
  })

  it('rejects a bare structured column (must use jsonCol)', () => {
    expect(() => defineProjection('bad', z.object({ nested: z.array(z.string()) }))).toThrowError(/jsonCol/)
  })
})

describe('toColumns / fromRow — round trip', () => {
  it('serializes jsonCol to strings and booleans to 0/1', () => {
    const cols = assets.toColumns({
      kind: 'vm', status: 'active', unclaimed: true, score: 1.5, registered_at: 100,
      signals: [{ id: 's1', severity: 'high' }], tags: ['a', 'b'],
    })
    expect(cols).toMatchObject({ kind: 'vm', unclaimed: 1, score: 1.5, registered_at: 100 })
    expect(cols['signals']).toBe('[{"id":"s1","severity":"high"}]')
    expect(cols['tags']).toBe('["a","b"]')
  })

  it('parses a stored row back to rich types', () => {
    const rich = assets.fromRow({
      id: 'a1', updated_at: 999,
      kind: 'vm', status: 'active', unclaimed: 1, score: 1.5, registered_at: 100,
      signals: '[{"id":"s1","severity":"high"}]', tags: '["a","b"]',
    })
    expect(rich).toEqual({
      id: 'a1', updated_at: 999,
      kind: 'vm', status: 'active', unclaimed: true, score: 1.5, registered_at: 100,
      signals: [{ id: 's1', severity: 'high' }], tags: ['a', 'b'],
    })
  })

  it('toColumns skips undefined (partial upsert), keeps null', () => {
    const cols = assets.toColumns({ status: 'active', kind: null })
    expect(cols).toEqual({ status: 'active', kind: null })
  })
})

describe('end to end through the engine', () => {
  let db: SqlClient
  let registry: Registry
  const U1: AuthCtx = { tenant: 't1', uid: 'u1', role: 'member' }

  beforeEach(async () => {
    db = createClient({ url: ':memory:' }) as unknown as SqlClient
    registry = new Registry(db)
    await registry.init()
    await registry.saveProjection(assets.def)
    await registry.savePolicy({ name: 'assets', role: '*' })
  })

  it('write via toColumns, read via execQuery + fromRow yields rich typed rows', async () => {
    await upsertRow(db, registry, 'assets', 't1', 'a1', assets.toColumns({
      kind: 'vm', status: 'active', unclaimed: false, score: 2, registered_at: 100,
      signals: [{ id: 's1', severity: 'low' }], tags: ['x'],
    }))
    const { rows } = await execQuery(db, registry, 'assets', {}, U1)
    const rich = rows.map((r) => assets.fromRow(r))
    expect(rich).toHaveLength(1)
    expect(rich[0]).toMatchObject({
      id: 'a1', kind: 'vm', status: 'active', unclaimed: false, score: 2,
      signals: [{ id: 's1', severity: 'low' }], tags: ['x'],
    })
  })
})
