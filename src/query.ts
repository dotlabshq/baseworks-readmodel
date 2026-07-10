import {
  QueryRequestSchema,
  QueryValidationError,
  ReadModelForbiddenError,
  ReadModelNotFoundError,
  tableOf,
  type AuthCtx,
  type PolicyDef,
  type ProjectionDef,
  type SqlClient,
  type WhereNode,
} from './types.js'
import type { Registry } from './registry.js'

/**
 * The generic query engine behind `POST /v1/query/:name`.
 *
 * Security invariants (each has a test):
 *   1. Names resolve ONLY through the registry — `_` tables are unreachable.
 *   2. Deny-by-default — no policy for (name, role) means 403, not "all rows".
 *   3. `tenant = ?` is AND-ed structurally, never via policy text.
 *   4. The policy's `using` fragment is operator-authored config; its `:auth_*`
 *      placeholders bind from the verified AuthCtx. Client JSON never reaches
 *      SQL as text: column names are whitelisted, values are parameters.
 */

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

const OPS: Record<string, string> = {
  eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'LIKE',
}

function allowedColumns(def: ProjectionDef, policy: PolicyDef): string[] {
  let cols = ['id', ...Object.keys(def.columns), 'updated_at']
  if (policy.allow) cols = cols.filter((c) => policy.allow!.includes(c) || c === 'id')
  if (policy.deny) cols = cols.filter((c) => !policy.deny!.includes(c))
  return cols
}

/** Bind the operator-authored `using` fragment's :auth_* placeholders. */
function compileUsing(using: string, ctx: AuthCtx): { sql: string; args: unknown[] } {
  if (using.includes(';')) throw new QueryValidationError('policy using expression must be a single fragment')
  const args: unknown[] = []
  const sql = using.replace(/:auth_[a-z_]+/g, (name) => {
    const key = name.slice(':auth_'.length)
    let value: unknown
    if (key === 'uid') value = ctx.uid
    else if (key === 'role') value = ctx.role
    else if (key === 'email') value = ctx.email
    else if (key === 'tenant') value = ctx.tenant
    else if (key.startsWith('claim_')) value = ctx.claims?.[key.slice('claim_'.length)]
    if (value === undefined) {
      // A policy referencing an auth value the caller doesn't have can never
      // match — deny instead of silently widening.
      throw new ReadModelForbiddenError(`policy requires ${name} but it is not present in the auth context`)
    }
    args.push(value)
    return '?'
  })
  return { sql, args }
}

/** Compile the client's where tree into parameterized SQL over whitelisted columns. */
function compileWhere(node: WhereNode, cols: string[]): { sql: string; args: unknown[] } {
  if ('and' in node && Array.isArray((node as { and: WhereNode[] }).and)) {
    const parts = (node as { and: WhereNode[] }).and.map((n) => compileWhere(n, cols))
    if (parts.length === 0) return { sql: '1=1', args: [] }
    return { sql: `(${parts.map((p) => p.sql).join(' AND ')})`, args: parts.flatMap((p) => p.args) }
  }
  if ('or' in node && Array.isArray((node as { or: WhereNode[] }).or)) {
    const parts = (node as { or: WhereNode[] }).or.map((n) => compileWhere(n, cols))
    if (parts.length === 0) return { sql: '1=0', args: [] }
    return { sql: `(${parts.map((p) => p.sql).join(' OR ')})`, args: parts.flatMap((p) => p.args) }
  }

  const clauses: string[] = []
  const args: unknown[] = []
  for (const [col, ops] of Object.entries(node as Record<string, Record<string, unknown>>)) {
    if (!cols.includes(col)) throw new QueryValidationError(`unknown or forbidden column '${col}'`)
    for (const [op, value] of Object.entries(ops)) {
      if (value === undefined) continue
      if (op === 'in') {
        const list = value as unknown[]
        if (list.length === 0) { clauses.push('1=0'); continue }
        clauses.push(`${col} IN (${list.map(() => '?').join(', ')})`)
        args.push(...list)
      } else if (op === 'eq' && value === null) {
        clauses.push(`${col} IS NULL`)
      } else if (op === 'ne' && value === null) {
        clauses.push(`${col} IS NOT NULL`)
      } else {
        const sqlOp = OPS[op]
        if (!sqlOp) throw new QueryValidationError(`unknown operator '${op}'`)
        clauses.push(`${col} ${sqlOp} ?`)
        args.push(typeof value === 'boolean' ? (value ? 1 : 0) : value)
      }
    }
  }
  if (clauses.length === 0) return { sql: '1=1', args: [] }
  return { sql: `(${clauses.join(' AND ')})`, args }
}

export interface QueryResult {
  rows: Array<Record<string, unknown>>
  limit: number
  offset: number
}

/**
 * Execute a query request against a registered projection, enforcing the
 * caller's policy. Throws ReadModelNotFoundError (404), ReadModelForbiddenError
 * (403), or QueryValidationError (400) — the host maps them to HTTP.
 */
export async function execQuery(
  db: SqlClient,
  registry: Registry,
  name: string,
  request: unknown,
  ctx: AuthCtx,
): Promise<QueryResult> {
  const def = registry.getProjection(name)
  if (!def) throw new ReadModelNotFoundError(name)

  const policy = registry.getPolicy(name, ctx.role)
  if (!policy) throw new ReadModelForbiddenError(`no select policy for '${name}' and role '${ctx.role ?? '*'}'`)

  const parsed = QueryRequestSchema.safeParse(request ?? {})
  if (!parsed.success) throw new QueryValidationError(parsed.error.issues[0]?.message ?? 'invalid query')
  const q = parsed.data

  const cols = allowedColumns(def, policy)

  const select = q.select ?? cols
  for (const c of select) {
    if (!cols.includes(c)) throw new QueryValidationError(`unknown or forbidden column '${c}'`)
  }

  const where: string[] = ['tenant = ?']
  const args: unknown[] = [ctx.tenant]

  if (policy.using) {
    const compiled = compileUsing(policy.using, ctx)
    where.push(`(${compiled.sql})`)
    args.push(...compiled.args)
  }

  if (q.where) {
    const compiled = compileWhere(q.where, cols)
    where.push(compiled.sql)
    args.push(...compiled.args)
  }

  const order = (q.sort ?? []).map((entry) => {
    const desc = entry.startsWith('-')
    const col = desc ? entry.slice(1) : entry
    if (!cols.includes(col)) throw new QueryValidationError(`unknown or forbidden sort column '${col}'`)
    return `${col} ${desc ? 'DESC' : 'ASC'}`
  })

  const limit = Math.min(q.limit ?? DEFAULT_LIMIT, MAX_LIMIT)
  const offset = q.offset ?? 0

  const sql =
    `SELECT ${select.join(', ')} FROM ${tableOf(def)} WHERE ${where.join(' AND ')}` +
    (order.length ? ` ORDER BY ${order.join(', ')}` : '') +
    ` LIMIT ? OFFSET ?`

  const result = await db.execute({ sql, args: [...args, limit, offset] })
  return { rows: result.rows.map((r) => ({ ...r })), limit, offset }
}
