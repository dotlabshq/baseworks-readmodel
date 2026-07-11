export {
  OpRuleSchema,
  PolicyDefSchema,
  ProjectionDefSchema,
  QueryRequestSchema,
  QueryValidationError,
  ReadModelForbiddenError,
  ReadModelNotFoundError,
  tableOf,
} from './types.js'
export type {
  AuthCtx,
  EventLike,
  OpRule,
  PolicyDef,
  ProjectionDef,
  QueryRequest,
  SqlClient,
  WhereNode,
} from './types.js'
export { Registry } from './registry.js'
export { applyEvent, rebuildProjection, rebuildTenant } from './projector.js'
export { upsertRow, deleteRow } from './write.js'
export { execQuery, type QueryResult } from './query.js'
export { defineProjection, jsonCol, type ProjectionSpec } from './schema.js'
