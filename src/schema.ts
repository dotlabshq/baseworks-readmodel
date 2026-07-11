import { z } from 'zod'
import { ProjectionDefSchema, type OpRule, type ProjectionDef } from './types.js'

/**
 * Zod-native projection authoring. Instead of hand-writing a `columns` map,
 * declare a projection with a Zod object schema — the single source of truth
 * for the read model's row shape. `defineProjection` derives the SQLite columns,
 * and hands back typed serialize/parse helpers so the same schema types and
 * validates the read model everywhere (service, SDK, clients).
 *
 *   const AssetRow = z.object({
 *     kind: z.string().nullable(),
 *     unclaimed: z.boolean(),
 *     signals: jsonCol(z.array(SignalSchema)),   // stored as TEXT (JSON)
 *   })
 *   export const assets = defineProjection('assets', AssetRow, { on: {} })
 *   registry.saveProjection(assets.def)                       // plain columns
 *   upsertRow(db, reg, 'assets', t, id, assets.toColumns(r))  // rich → columns
 *   assets.fromRow(queryRow)                                  // columns → rich
 */

type ColType = 'text' | 'integer' | 'real'
type RowValue = string | number | boolean | null

const JSON_COL = Symbol('readmodel.jsonCol')

/**
 * Declare a column that stores a structured value as JSON text. `z.infer` yields
 * the rich type; the value is `JSON.stringify`'d on write and `JSON.parse`'d on
 * read (a raw string from the query engine is parsed transparently).
 */
export function jsonCol<T>(inner: z.ZodType<T>): z.ZodType<T> {
  const schema = z.preprocess(
    (v) => (typeof v === 'string' ? JSON.parse(v) : v),
    inner as z.ZodTypeAny,
  ) as z.ZodType<T>
  Object.defineProperty(schema, JSON_COL, { value: true, enumerable: false })
  return schema
}

function isJsonCol(s: unknown): boolean {
  return Boolean((s as Record<symbol, unknown>)?.[JSON_COL])
}

// Detect Zod types by `_def.typeName` (a stable string) rather than
// `instanceof` — a consumer's zod may be a different module instance than ours
// (two copies in node_modules), which would make `instanceof z.ZodString` fail.
function typeName(s: z.ZodTypeAny): string {
  return (s._def as { typeName?: string }).typeName ?? ''
}

/** Peel nullable / optional / default wrappers to the base schema. */
function unwrap(s: z.ZodTypeAny): z.ZodTypeAny {
  const t = typeName(s)
  if (t === 'ZodOptional' || t === 'ZodNullable' || t === 'ZodDefault') {
    return unwrap((s._def as { innerType: z.ZodTypeAny }).innerType)
  }
  return s
}

function isBoolean(field: z.ZodTypeAny): boolean {
  return !isJsonCol(field) && typeName(unwrap(field)) === 'ZodBoolean'
}

function sqliteType(field: z.ZodTypeAny): ColType {
  if (isJsonCol(field)) return 'text'
  const base = unwrap(field)
  switch (typeName(base)) {
    case 'ZodString':
    case 'ZodEnum':
    case 'ZodNativeEnum':
      return 'text'
    case 'ZodBoolean':
      return 'integer'
    case 'ZodNumber': {
      const checks = ((base._def as { checks?: Array<{ kind: string }> }).checks ?? [])
      return checks.some((c) => c.kind === 'int') ? 'integer' : 'real'
    }
    default:
      throw new Error(
        `readmodel: column type ${typeName(base) || 'unknown'} is not a scalar — wrap structured values in jsonCol()`,
      )
  }
}

export interface ProjectionSpec<T extends Record<string, unknown>> {
  /** Plain-columns definition for `registry.saveProjection` (the persisted form). */
  def: ProjectionDef
  /** The declared-columns schema (no spine). */
  columns: z.ZodType<T>
  /** id + declared columns + updated_at — the shape a query row parses to. */
  row: z.ZodType<T & { id: string; updated_at: number }>
  /** Rich row → storage columns (jsonCol → JSON string, boolean → 0/1). */
  toColumns(row: Partial<T>): Record<string, RowValue>
  /** Storage row (JSON strings, 0/1 booleans) → rich typed row. */
  fromRow(raw: Record<string, unknown>): T & { id: string; updated_at: number }
}

/**
 * Build a typed projection from a Zod object schema. Additive over the plain
 * `ProjectionDef` API — `spec.def` is exactly what the engine persists and
 * queries; the schema layer only adds typing + (de)serialization.
 */
export function defineProjection<S extends z.ZodObject<z.ZodRawShape>>(
  name: string,
  columns: S,
  opts: { table?: string; on?: Record<string, OpRule> } = {},
): ProjectionSpec<z.infer<S>> {
  const shape = columns.shape as Record<string, z.ZodTypeAny>
  const cols: Record<string, ColType> = {}
  const jsonFields = new Set<string>()
  const boolFields = new Set<string>()

  for (const [key, field] of Object.entries(shape)) {
    cols[key] = sqliteType(field)
    if (isJsonCol(field)) jsonFields.add(key)
    else if (isBoolean(field)) boolFields.add(key)
  }

  const def = ProjectionDefSchema.parse({
    name,
    ...(opts.table ? { table: opts.table } : {}),
    columns: cols,
    on: opts.on ?? {},
  })

  const row = columns.extend({ id: z.string(), updated_at: z.number() }) as unknown as z.ZodType<
    z.infer<S> & { id: string; updated_at: number }
  >

  return {
    def,
    columns: columns as unknown as z.ZodType<z.infer<S>>,
    row,
    toColumns(r) {
      const out: Record<string, RowValue> = {}
      for (const key of Object.keys(shape)) {
        const v = (r as Record<string, unknown>)[key]
        if (v === undefined) continue
        if (jsonFields.has(key)) out[key] = v === null ? null : JSON.stringify(v)
        else if (typeof v === 'boolean') out[key] = v ? 1 : 0
        else out[key] = v as RowValue
      }
      return out
    },
    fromRow(raw) {
      // Coerce stored booleans (0/1) back before Zod validates; jsonCol's own
      // preprocess turns stored JSON strings back into structured values.
      const pre: Record<string, unknown> = { ...raw }
      for (const key of boolFields) {
        if (key in pre && pre[key] !== null && pre[key] !== undefined) pre[key] = Boolean(pre[key])
      }
      return (row as z.ZodTypeAny).parse(pre) as z.infer<S> & { id: string; updated_at: number }
    },
  }
}
