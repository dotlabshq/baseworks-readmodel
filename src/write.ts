import {
  tableOf,
  QueryValidationError,
  ReadModelNotFoundError,
  type SqlClient,
} from './types.js'
import type { Registry } from './registry.js'

/**
 * Mode B writes — the owning service folds its own domain state (e.g. a state
 * machine) and pushes the resulting row here. This is the counterpart to the
 * declarative mode-A engine (`applyEvent`): same registry, same `read_<name>`
 * table, same query path (`execQuery`) — but the row is COMPUTED by the service
 * rather than derived by rules. Use this when a projection can't be expressed as
 * upsert/inc/delete rules (cross-aggregate walks, invariants, a state machine).
 *
 * The engine still owns the shape: columns are validated against the registered
 * projection definition (unknown columns are rejected) and the `(tenant, id)` +
 * `updated_at` spine is managed here. Column names come from the zod-validated
 * definition (safe identifiers); values are bound parameters.
 */

type RowValue = string | number | boolean | null

/** Coerce values the way the mode-A projector does (booleans → 0/1). */
function coerce(v: RowValue): unknown {
  return typeof v === 'boolean' ? (v ? 1 : 0) : v
}

/**
 * Upsert a caller-computed row into a projection's read model, keyed by
 * `(tenant, id)`. Only declared columns may be set — `tenant`, `id`, and
 * `updated_at` are managed by the engine and cannot be passed in `columns`.
 */
export async function upsertRow(
  db: SqlClient,
  registry: Registry,
  name: string,
  tenant: string,
  id: string,
  columns: Record<string, RowValue>,
): Promise<void> {
  const def = registry.getProjection(name)
  if (!def) throw new ReadModelNotFoundError(name)

  const cols = Object.keys(columns)
  for (const c of cols) {
    if (!(c in def.columns)) {
      throw new QueryValidationError(`unknown column '${c}' for projection '${name}'`)
    }
  }

  const insertCols = ['tenant', 'id', ...cols, 'updated_at']
  const insertVals = [tenant, id, ...cols.map((c) => coerce(columns[c]!)), Date.now()]
  const updates = [...cols.map((c) => `${c} = excluded.${c}`), 'updated_at = excluded.updated_at']

  await db.execute({
    sql: `INSERT INTO ${tableOf(def)} (${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})
          ON CONFLICT(tenant, id) DO UPDATE SET ${updates.join(', ')}`,
    args: insertVals,
  })
}

/** Delete a row by `(tenant, id)`. */
export async function deleteRow(
  db: SqlClient,
  registry: Registry,
  name: string,
  tenant: string,
  id: string,
): Promise<void> {
  const def = registry.getProjection(name)
  if (!def) throw new ReadModelNotFoundError(name)
  await db.execute({
    sql: `DELETE FROM ${tableOf(def)} WHERE tenant = ? AND id = ?`,
    args: [tenant, id],
  })
}
