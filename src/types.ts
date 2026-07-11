import { z } from 'zod'

/**
 * The minimal SQL surface the engine needs — a subset of @libsql/client's
 * `Client`, so a libsql client (or anything shaped like it) plugs in directly.
 * The engine only ever executes parameterized statements.
 */
export interface SqlClient {
  execute(stmt: { sql: string; args: unknown[] }): Promise<{ rows: Array<Record<string, unknown>> }>
}

/**
 * The minimal event surface the projector needs — structurally compatible with
 * @baseworks/eventstore's `StoredEvent` (and any event carrying these fields).
 * `streamId` becomes the read-model row's `id`; ordering is the caller's job
 * (feed events in globalSeq order for deterministic rebuilds).
 */
export interface EventLike {
  type: string
  streamId: string
  tenant: string
  payload: Record<string, unknown>
  globalSeq?: number
}

/**
 * Who is asking. Bound into policy `using` expressions as `:auth_uid`,
 * `:auth_role`, `:auth_email`, `:auth_tenant`, `:auth_claim_<key>`. `tenant` is
 * NOT optional and is always structurally AND-ed into every query — tenant
 * isolation never depends on a policy being written correctly.
 */
export interface AuthCtx {
  tenant: string
  uid?: string
  role?: string
  email?: string
  claims?: Record<string, string | number>
}

const identifier = z.string().regex(/^[a-z][a-z0-9_]*$/, 'lowercase identifier (a-z, 0-9, _)')

/**
 * One event-type rule inside a projection definition.
 *
 *   upsert — merge columns into the row keyed by (tenant, streamId).
 *            `set` values starting with "$." are payload paths ($.a.b);
 *            anything else is a literal. `inc` increments numeric columns.
 *   delete — remove the row.
 */
export const OpRuleSchema = z.object({
  op:  z.enum(['upsert', 'delete']),
  set: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  inc: z.record(z.number()).optional(),
})
export type OpRule = z.infer<typeof OpRuleSchema>

/**
 * A projection definition — a row in `_projections`, rules as data (mode A).
 * Declaring one both creates the pipeline (events fold into `table`) and
 * whitelists `name` on the query surface: registry membership IS the allowlist.
 */
export const ProjectionDefSchema = z.object({
  /** API name (`POST /v1/query/<name>`) and registry key. Never starts with _. */
  name: identifier,
  /** Physical table. Defaults to `read_<name>`. */
  table: identifier.optional(),
  /** Declared columns (besides the implicit tenant, id, updated_at). */
  columns: z.record(identifier, z.enum(['text', 'integer', 'real'])),
  /** Event type → rule. Types not listed are ignored by this projection. */
  on: z.record(OpRuleSchema),
})
export type ProjectionDef = z.infer<typeof ProjectionDefSchema>

/** Physical table for a definition. */
export function tableOf(def: ProjectionDef): string {
  return def.table ?? `read_${def.name}`
}

/**
 * A select policy — a row in `_policies`. Deny-by-default: a projection with no
 * policy for the caller's role (nor a `*` fallback) is not queryable at all.
 * `using` is an OPERATOR-authored SQL fragment (trusted config, like a
 * migration) with `:auth_*` placeholders — client input never reaches it.
 */
export const PolicyDefSchema = z.object({
  /** Projection name this policy applies to. */
  name: identifier,
  /** Caller role this policy applies to; '*' matches any role. */
  role: z.string().min(1),
  action: z.literal('select').default('select'),
  /** Row filter AND-ed into every query, e.g. "owner = :auth_uid". */
  using: z.string().optional(),
  /** If set, only these columns are selectable/filterable/sortable. */
  allow: z.array(identifier).optional(),
  /** These columns are never selectable/filterable/sortable. */
  deny: z.array(identifier).optional(),
})
export type PolicyDef = z.infer<typeof PolicyDefSchema>

const WhereOpSchema = z
  .object({
    eq:   z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    ne:   z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    gt:   z.union([z.string(), z.number()]).optional(),
    gte:  z.union([z.string(), z.number()]).optional(),
    lt:   z.union([z.string(), z.number()]).optional(),
    lte:  z.union([z.string(), z.number()]).optional(),
    like: z.string().optional(),
    in:   z.array(z.union([z.string(), z.number()])).optional(),
  })
  .strict()

export type WhereNode =
  | { and: WhereNode[] }
  | { or: WhereNode[] }
  | Record<string, z.infer<typeof WhereOpSchema>>

const WhereNodeSchema: z.ZodType<WhereNode> = z.lazy(() =>
  z.union([
    z.object({ and: z.array(WhereNodeSchema) }).strict(),
    z.object({ or: z.array(WhereNodeSchema) }).strict(),
    z.record(WhereOpSchema),
  ]),
)

/**
 * The JSON body of `POST /v1/query/:name`. PostgREST semantics, JSON transport
 * — reads are POSTs by design (rich nested filters, no URL limits, easy to
 * extend). Sort entries are "col" (asc) or "-col" (desc).
 */
export const QueryRequestSchema = z.object({
  select: z.array(identifier).optional(),
  where:  WhereNodeSchema.optional(),
  sort:   z.array(z.string().regex(/^-?[a-z][a-z0-9_]*$/)).optional(),
  limit:  z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
})
export type QueryRequest = z.infer<typeof QueryRequestSchema>

/** Unknown / undeclared projection → host maps to 404. */
export class ReadModelNotFoundError extends Error {
  constructor(name: string) {
    super(`no projection named '${name}'`)
    this.name = 'ReadModelNotFoundError'
  }
}

/** No policy for the caller (deny-by-default) or unsatisfiable policy → 403. */
export class ReadModelForbiddenError extends Error {
  constructor(msg: string) {
    super(msg)
    this.name = 'ReadModelForbiddenError'
  }
}

/** Malformed query / unknown column / bad operator → 400. */
export class QueryValidationError extends Error {
  constructor(msg: string) {
    super(msg)
    this.name = 'QueryValidationError'
  }
}
