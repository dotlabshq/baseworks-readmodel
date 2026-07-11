import { describe, it, expect, beforeEach } from 'vitest'
import { createClient } from '@libsql/client'
import { Registry } from '../registry.js'
import { applyEvent } from '../projector.js'
import { execQuery } from '../query.js'
import {
  QueryValidationError,
  ReadModelForbiddenError,
  ReadModelNotFoundError,
  type AuthCtx,
  type EventLike,
  type SqlClient,
} from '../types.js'

let db: SqlClient
let registry: Registry

const U1: AuthCtx = { tenant: 't1', uid: 'u1', role: 'member' }
const U2: AuthCtx = { tenant: 't1', uid: 'u2', role: 'member' }

function ev(type: string, streamId: string, payload: Record<string, unknown>, tenant = 't1'): EventLike {
  return { type, streamId, tenant, payload }
}

beforeEach(async () => {
  db = createClient({ url: ':memory:' }) as unknown as SqlClient
  registry = new Registry(db)
  await registry.init()
  await registry.saveProjection({
    name: 'notes',
    columns: { owner: 'text', text: 'text', created_at: 'integer' },
    on: {
      NoteAdded:   { op: 'upsert', set: { owner: '$.owner', text: '$.text', created_at: '$.createdAt' } },
      NoteDeleted: { op: 'delete' },
    },
  })
  // "everyone sees their own rows" — the canonical policy
  await registry.savePolicy({ name: 'notes', role: '*', using: 'owner = :auth_uid' })

  await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u1', text: 'alpha demo', createdAt: 100 }))
  await applyEvent(db, registry, ev('NoteAdded', 'n2', { owner: 'u1', text: 'beta', createdAt: 200 }))
  await applyEvent(db, registry, ev('NoteAdded', 'n3', { owner: 'u2', text: 'gamma demo', createdAt: 300 }))
  await applyEvent(db, registry, ev('NoteAdded', 'n4', { owner: 'u1', text: 'delta', createdAt: 400 }, 't2'))
})

describe('policy enforcement', () => {
  it('AND-s the using expression: each user sees only their rows', async () => {
    const mine = await execQuery(db, registry, 'notes', {}, U1)
    expect(mine.rows.map((r) => r['id'])).toEqual(['n1', 'n2'])
    const theirs = await execQuery(db, registry, 'notes', {}, U2)
    expect(theirs.rows.map((r) => r['id'])).toEqual(['n3'])
  })

  it('client where cannot widen past the policy', async () => {
    const r = await execQuery(db, registry, 'notes', { where: { owner: { eq: 'u2' } } }, U1)
    expect(r.rows).toHaveLength(0)   // policy (owner = u1) AND client (owner = u2)
  })

  it('tenant isolation is structural, not policy-dependent', async () => {
    const other = await execQuery(db, registry, 'notes', {}, { ...U1, tenant: 't2' })
    expect(other.rows.map((r) => r['id'])).toEqual(['n4'])
  })

  it('denies when no policy exists for the projection (deny-by-default)', async () => {
    await registry.saveProjection({ name: 'secrets', columns: { value: 'text' }, on: {} })
    await expect(execQuery(db, registry, 'secrets', {}, U1)).rejects.toBeInstanceOf(ReadModelForbiddenError)
  })

  it('denies when the policy needs an auth value the caller lacks', async () => {
    await expect(execQuery(db, registry, 'notes', {}, { tenant: 't1', role: 'member' })).rejects.toBeInstanceOf(
      ReadModelForbiddenError,
    )
  })

  it('an exact-role policy beats the * fallback', async () => {
    await registry.savePolicy({ name: 'notes', role: 'admin' })   // no using → all tenant rows
    const admin = await execQuery(db, registry, 'notes', {}, { ...U1, role: 'admin' })
    expect(admin.rows).toHaveLength(3)
  })

  it('deny columns disappear from select * and are rejected explicitly', async () => {
    await registry.savePolicy({ name: 'notes', role: 'limited', using: 'owner = :auth_uid', deny: ['owner'] })
    const ctx = { ...U1, role: 'limited' }
    const r = await execQuery(db, registry, 'notes', {}, ctx)
    expect(Object.keys(r.rows[0]!)).not.toContain('owner')
    await expect(execQuery(db, registry, 'notes', { select: ['owner'] }, ctx)).rejects.toBeInstanceOf(
      QueryValidationError,
    )
    await expect(execQuery(db, registry, 'notes', { where: { owner: { eq: 'u2' } } }, ctx)).rejects.toBeInstanceOf(
      QueryValidationError,
    )
  })
})

describe('query surface', () => {
  it('filters with eq/gt/like/in and nested or', async () => {
    const gt = await execQuery(db, registry, 'notes', { where: { created_at: { gt: 150 } } }, U1)
    expect(gt.rows.map((r) => r['id'])).toEqual(['n2'])

    const like = await execQuery(db, registry, 'notes', { where: { text: { like: '%demo%' } } }, U1)
    expect(like.rows.map((r) => r['id'])).toEqual(['n1'])

    const inq = await execQuery(db, registry, 'notes', { where: { id: { in: ['n1', 'n3'] } } }, U1)
    expect(inq.rows.map((r) => r['id'])).toEqual(['n1'])   // n3 belongs to u2

    const or = await execQuery(
      db, registry, 'notes',
      { where: { or: [{ text: { like: 'alpha%' } }, { created_at: { gte: 200 } }] } },
      U1,
    )
    expect(or.rows.map((r) => r['id'])).toEqual(['n1', 'n2'])
  })

  it('selects a column subset and sorts descending', async () => {
    const r = await execQuery(db, registry, 'notes', { select: ['id', 'text'], sort: ['-created_at'] }, U1)
    expect(r.rows.map((x) => x['id'])).toEqual(['n2', 'n1'])
    expect(Object.keys(r.rows[0]!)).toEqual(['id', 'text'])
  })

  it('clamps limit and applies offset', async () => {
    const r = await execQuery(db, registry, 'notes', { limit: 5000, offset: 1, sort: ['created_at'] }, U1)
    expect(r.limit).toBe(1000)
    expect(r.rows.map((x) => x['id'])).toEqual(['n2'])
  })

  it('404s unknown projections — underscore tables are unreachable', async () => {
    await expect(execQuery(db, registry, 'nope', {}, U1)).rejects.toBeInstanceOf(ReadModelNotFoundError)
    await expect(execQuery(db, registry, '_policies', {}, U1)).rejects.toBeInstanceOf(ReadModelNotFoundError)
    await expect(execQuery(db, registry, '_projections', {}, U1)).rejects.toBeInstanceOf(ReadModelNotFoundError)
  })
})

describe('injection resistance', () => {
  it('rejects hostile select identifiers', async () => {
    await expect(
      execQuery(db, registry, 'notes', { select: ['id; DROP TABLE read_notes'] }, U1),
    ).rejects.toBeInstanceOf(QueryValidationError)
  })

  it('rejects hostile where columns and unknown operators', async () => {
    await expect(
      execQuery(db, registry, 'notes', { where: { 'id) OR 1=1 --': { eq: 'x' } } }, U1),
    ).rejects.toBeInstanceOf(QueryValidationError)
    await expect(
      execQuery(db, registry, 'notes', { where: { id: { regexp: '.*' } } }, U1),
    ).rejects.toBeInstanceOf(QueryValidationError)
  })

  it('rejects hostile sort entries', async () => {
    await expect(
      execQuery(db, registry, 'notes', { sort: ['id; DROP TABLE read_notes'] }, U1),
    ).rejects.toBeInstanceOf(QueryValidationError)
  })

  it('treats where values as data, never as SQL', async () => {
    const r = await execQuery(db, registry, 'notes', { where: { text: { eq: "x' OR '1'='1" } } }, U1)
    expect(r.rows).toHaveLength(0)
    // table still intact
    const all = await execQuery(db, registry, 'notes', {}, U1)
    expect(all.rows).toHaveLength(2)
  })
})
