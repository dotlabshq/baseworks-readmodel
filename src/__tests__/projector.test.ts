import { describe, it, expect, beforeEach } from 'vitest'
import { createClient } from '@libsql/client'
import { Registry } from '../registry.js'
import { applyEvent, rebuildProjection } from '../projector.js'
import type { EventLike, SqlClient } from '../types.js'

let db: SqlClient
let registry: Registry

const NOTES_DEF = {
  name: 'notes',
  columns: { owner: 'text', text: 'text', status: 'text', views: 'integer', created_at: 'integer' },
  on: {
    NoteAdded:    { op: 'upsert', set: { owner: '$.owner', text: '$.text', created_at: '$.createdAt', status: 'active' } },
    NoteArchived: { op: 'upsert', set: { status: 'archived' } },
    NoteViewed:   { op: 'upsert', inc: { views: 1 } },
    NoteDeleted:  { op: 'delete' },
  },
}

function ev(type: string, streamId: string, payload: Record<string, unknown> = {}, tenant = 't1'): EventLike {
  return { type, streamId, tenant, payload }
}

async function rows(where = '', args: unknown[] = []) {
  const r = await db.execute({ sql: `SELECT * FROM read_notes ${where} ORDER BY id`, args })
  return r.rows.map((x) => ({ ...x }))
}

beforeEach(async () => {
  db = createClient({ url: ':memory:' }) as unknown as SqlClient
  registry = new Registry(db)
  await registry.init()
  await registry.saveProjection(NOTES_DEF)
})

describe('projector — declarative fold (mode A)', () => {
  it('upserts a row from payload paths and literals', async () => {
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u1', text: 'hello', createdAt: 111 }))
    const [row] = await rows()
    expect(row).toMatchObject({ tenant: 't1', id: 'n1', owner: 'u1', text: 'hello', created_at: 111, status: 'active' })
  })

  it('merges only the rule’s own columns on later events', async () => {
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u1', text: 'hello', createdAt: 111 }))
    await applyEvent(db, registry, ev('NoteArchived', 'n1'))
    const [row] = await rows()
    expect(row!['status']).toBe('archived')
    expect(row!['text']).toBe('hello')          // untouched by the archive rule
    expect(row!['owner']).toBe('u1')
  })

  it('increments counters, starting from the increment value', async () => {
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u1', text: 'x', createdAt: 1 }))
    await applyEvent(db, registry, ev('NoteViewed', 'n1'))
    await applyEvent(db, registry, ev('NoteViewed', 'n1'))
    await applyEvent(db, registry, ev('NoteViewed', 'n1'))
    const [row] = await rows()
    expect(row!['views']).toBe(3)
  })

  it('deletes the row on a delete rule', async () => {
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u1', text: 'x', createdAt: 1 }))
    await applyEvent(db, registry, ev('NoteDeleted', 'n1'))
    expect(await rows()).toHaveLength(0)
  })

  it('ignores event types with no rule', async () => {
    await applyEvent(db, registry, ev('SomethingElse', 'n1', { owner: 'u1' }))
    expect(await rows()).toHaveLength(0)
  })

  it('resolves nested payload paths and missing paths as null', async () => {
    await registry.saveProjection({
      name: 'cards',
      columns: { color: 'text', label: 'text' },
      on: { CardAdded: { op: 'upsert', set: { color: '$.meta.color', label: '$.missing.path' } } },
    })
    await applyEvent(db, registry, ev('CardAdded', 'c1', { meta: { color: 'red' } }))
    const r = await db.execute({ sql: 'SELECT * FROM read_cards', args: [] })
    expect(r.rows[0]!['color']).toBe('red')
    expect(r.rows[0]!['label']).toBeNull()
  })

  it('isolates tenants: same stream id, separate rows; deletes stay scoped', async () => {
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u1', text: 'a', createdAt: 1 }, 't1'))
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u9', text: 'b', createdAt: 2 }, 't2'))
    await applyEvent(db, registry, ev('NoteDeleted', 'n1', {}, 't1'))
    const remaining = await rows()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]).toMatchObject({ tenant: 't2', text: 'b' })
  })

  it('one event feeds every projection with a rule for its type', async () => {
    await registry.saveProjection({
      name: 'note_stats',
      columns: { added: 'integer' },
      on: { NoteAdded: { op: 'upsert', inc: { added: 1 } } },
    })
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u1', text: 'x', createdAt: 1 }))
    expect(await rows()).toHaveLength(1)
    const stats = await db.execute({ sql: 'SELECT * FROM read_note_stats', args: [] })
    expect(stats.rows[0]!['added']).toBe(1)
  })
})

describe('rebuild — read models are disposable', () => {
  it('replays the log into a clean table, restoring corrupted state', async () => {
    const log: EventLike[] = [
      ev('NoteAdded', 'n1', { owner: 'u1', text: 'first', createdAt: 1 }),
      ev('NoteAdded', 'n2', { owner: 'u1', text: 'second', createdAt: 2 }),
      ev('NoteViewed', 'n1'),
      ev('NoteViewed', 'n1'),
      ev('NoteDeleted', 'n2'),
    ]
    for (const e of log) await applyEvent(db, registry, e)

    // corrupt the read model
    await db.execute({ sql: `UPDATE read_notes SET text = 'corrupted', views = 999`, args: [] })

    await rebuildProjection(db, registry, 'notes', 't1', log)
    const after = await rows()
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ id: 'n1', text: 'first', views: 2 })
  })

  it('schema evolution: re-registering with a new column ALTERs it in', async () => {
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u1', text: 'a', createdAt: 1 }))
    await registry.saveProjection({
      ...NOTES_DEF,
      columns: { ...NOTES_DEF.columns, color: 'text' },
      on: { ...NOTES_DEF.on, NoteColored: { op: 'upsert', set: { color: '$.color' } } },
    })
    await applyEvent(db, registry, ev('NoteColored', 'n1', { color: 'red' }))
    const [row] = await rows()
    expect(row!['color']).toBe('red')
    expect(row!['text']).toBe('a')            // existing data survives the ALTER
  })

  it('rebuild wipes only the requested tenant', async () => {
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u1', text: 'a', createdAt: 1 }, 't1'))
    await applyEvent(db, registry, ev('NoteAdded', 'n1', { owner: 'u9', text: 'b', createdAt: 2 }, 't2'))
    await rebuildProjection(db, registry, 'notes', 't1', [])
    const remaining = await rows()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!['tenant']).toBe('t2')
  })
})
