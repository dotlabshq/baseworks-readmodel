import { describe, it, expect, beforeEach } from 'vitest'
import { createClient } from '@libsql/client'
import { Registry } from '../registry.js'
import { upsertRow, deleteRow } from '../write.js'
import { execQuery } from '../query.js'
import { QueryValidationError, ReadModelNotFoundError, type AuthCtx, type SqlClient } from '../types.js'

let db: SqlClient
let registry: Registry

const U1: AuthCtx = { tenant: 't1', uid: 'u1', role: 'member' }

// A mode-B projection: no declarative rules — the service computes the row.
const ASSETS = {
  name: 'assets',
  columns: { owner: 'text', name: 'text', status: 'text', unclaimed: 'integer' },
  on: {},
}

beforeEach(async () => {
  db = createClient({ url: ':memory:' }) as unknown as SqlClient
  registry = new Registry(db)
  await registry.init()
  await registry.saveProjection(ASSETS)
  await registry.savePolicy({ name: 'assets', role: '*', using: 'owner = :auth_uid' })
})

async function raw(where = '', args: unknown[] = []) {
  const r = await db.execute({ sql: `SELECT * FROM read_assets ${where} ORDER BY id`, args })
  return r.rows.map((x) => ({ ...x }))
}

describe('upsertRow — mode B write', () => {
  it('inserts a caller-computed row with the (tenant, id) + updated_at spine', async () => {
    await upsertRow(db, registry, 'assets', 't1', 'a1', { owner: 'u1', name: 'web-1', status: 'active', unclaimed: false })
    const [row] = await raw()
    expect(row).toMatchObject({ tenant: 't1', id: 'a1', owner: 'u1', name: 'web-1', status: 'active', unclaimed: 0 })
    expect(typeof row!['updated_at']).toBe('number')
  })

  it('upserts: a second call merges the provided columns', async () => {
    await upsertRow(db, registry, 'assets', 't1', 'a1', { owner: 'u1', name: 'web-1', status: 'active' })
    await upsertRow(db, registry, 'assets', 't1', 'a1', { status: 'decommissioned' })
    const [row] = await raw()
    expect(row!['status']).toBe('decommissioned')
    expect(row!['name']).toBe('web-1')          // untouched
    expect(row!['owner']).toBe('u1')
  })

  it('coerces booleans to 0/1', async () => {
    await upsertRow(db, registry, 'assets', 't1', 'a1', { owner: 'u1', unclaimed: true })
    expect((await raw())[0]!['unclaimed']).toBe(1)
  })

  it('rejects unknown columns', async () => {
    await expect(
      upsertRow(db, registry, 'assets', 't1', 'a1', { owner: 'u1', bogus: 'x' }),
    ).rejects.toBeInstanceOf(QueryValidationError)
  })

  it('cannot override the managed spine (tenant/id/updated_at are not declared columns)', async () => {
    await expect(
      upsertRow(db, registry, 'assets', 't1', 'a1', { tenant: 'evil' } as never),
    ).rejects.toBeInstanceOf(QueryValidationError)
  })

  it('404s an unregistered projection', async () => {
    await expect(upsertRow(db, registry, 'nope', 't1', 'a1', {})).rejects.toBeInstanceOf(ReadModelNotFoundError)
  })

  it('rows written by upsertRow are queryable through execQuery (policy + tenant scoped)', async () => {
    await upsertRow(db, registry, 'assets', 't1', 'a1', { owner: 'u1', name: 'mine' })
    await upsertRow(db, registry, 'assets', 't1', 'a2', { owner: 'u2', name: 'theirs' })
    const r = await execQuery(db, registry, 'assets', {}, U1)
    expect(r.rows.map((x) => x['id'])).toEqual(['a1'])   // policy owner = :auth_uid
  })

  it('isolates tenants', async () => {
    await upsertRow(db, registry, 'assets', 't1', 'a1', { owner: 'u1', name: 'a' })
    await upsertRow(db, registry, 'assets', 't2', 'a1', { owner: 'u1', name: 'b' })
    const t1 = await execQuery(db, registry, 'assets', {}, U1)
    expect(t1.rows).toHaveLength(1)
    expect(t1.rows[0]!['name']).toBe('a')
  })
})

describe('deleteRow — mode B delete', () => {
  it('removes a row by (tenant, id), scoped to the tenant', async () => {
    await upsertRow(db, registry, 'assets', 't1', 'a1', { owner: 'u1' })
    await upsertRow(db, registry, 'assets', 't2', 'a1', { owner: 'u1' })
    await deleteRow(db, registry, 'assets', 't1', 'a1')
    const remaining = await raw()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!['tenant']).toBe('t2')
  })

  it('404s an unregistered projection', async () => {
    await expect(deleteRow(db, registry, 'nope', 't1', 'a1')).rejects.toBeInstanceOf(ReadModelNotFoundError)
  })
})
