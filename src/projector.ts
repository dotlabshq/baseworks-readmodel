import { tableOf, type EventLike, type ProjectionDef, type SqlClient } from './types.js'
import type { Registry } from './registry.js'

/**
 * The declarative fold engine (mode A). No domain code runs here: an event is
 * applied to a read-model row purely by the rules in `_projections`. Anything
 * these primitives can't express belongs to mode B (the owning service folds
 * and pushes ready rows) — this engine must never learn domain logic.
 */

/** Resolve a "$.a.b" path against the event payload; missing → null. */
function payloadPath(payload: Record<string, unknown>, path: string): unknown {
  let cur: unknown = payload
  for (const key of path.slice(2).split('.')) {
    if (cur === null || typeof cur !== 'object') return null
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur ?? null
}

/** A `set` value is a payload path when it's a string starting with "$.". */
function resolveSet(payload: Record<string, unknown>, value: string | number | boolean | null): unknown {
  if (typeof value === 'string' && value.startsWith('$.')) return payloadPath(payload, value)
  if (typeof value === 'boolean') return value ? 1 : 0
  return value
}

/** Apply one event to one projection. */
async function applyTo(db: SqlClient, def: ProjectionDef, event: EventLike): Promise<void> {
  const rule = def.on[event.type]
  if (!rule) return
  const table = tableOf(def)

  if (rule.op === 'delete') {
    await db.execute({
      sql: `DELETE FROM ${table} WHERE tenant = ? AND id = ?`,
      args: [event.tenant, event.streamId],
    })
    return
  }

  // upsert — insert the row, or merge ONLY this rule's columns into it.
  const setCols = Object.keys(rule.set ?? {}).filter((c) => c in def.columns)
  const incCols = Object.keys(rule.inc ?? {}).filter((c) => c in def.columns)
  const setVals = setCols.map((c) => resolveSet(event.payload, rule.set![c]!))
  const incVals = incCols.map((c) => rule.inc![c]!)

  const insertCols = ['tenant', 'id', ...setCols, ...incCols, 'updated_at']
  const insertVals = [event.tenant, event.streamId, ...setVals, ...incVals, Date.now()]
  const updates = [
    ...setCols.map((c) => `${c} = excluded.${c}`),
    // bare column = the existing row inside DO UPDATE; start counters at 0
    ...incCols.map((c) => `${c} = COALESCE(${c}, 0) + ?`),
    'updated_at = excluded.updated_at',
  ]

  await db.execute({
    sql: `INSERT INTO ${table} (${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})
          ON CONFLICT(tenant, id) DO UPDATE SET ${updates.join(', ')}`,
    args: [...insertVals, ...incVals],
  })
}

/**
 * Apply one event to every projection that has a rule for its type. Call this
 * inline on append (read-your-writes) — it's a no-op for unmatched types.
 */
export async function applyEvent(db: SqlClient, registry: Registry, event: EventLike): Promise<void> {
  for (const def of registry.defsForEvent(event.type)) {
    await applyTo(db, def, event)
  }
}

/**
 * Rebuild one projection for one tenant from scratch: wipe its rows, then fold
 * the given events in order (feed them sorted by globalSeq). Read models are
 * disposable — the log is the source of truth, so this is always safe.
 */
export async function rebuildProjection(
  db: SqlClient,
  registry: Registry,
  name: string,
  tenant: string,
  events: Iterable<EventLike>,
): Promise<void> {
  const def = registry.getProjection(name)
  if (!def) return
  await db.execute({ sql: `DELETE FROM ${tableOf(def)} WHERE tenant = ?`, args: [tenant] })
  for (const event of events) {
    if (event.tenant !== tenant) continue
    await applyTo(db, def, event)
  }
}

/** Rebuild every registered projection for a tenant from the same event feed. */
export async function rebuildTenant(
  db: SqlClient,
  registry: Registry,
  tenant: string,
  events: EventLike[],
): Promise<void> {
  for (const def of registry.listProjections()) {
    await rebuildProjection(db, registry, def.name, tenant, events)
  }
}
