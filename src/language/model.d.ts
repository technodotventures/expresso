export interface Location {
  line: number
  column: number
  offset: number
}

export interface Token {
  type: "identifier" | "string" | "number" | "operator" | "punctuation" | "eof"
  value: string
  location: Location
}

interface Located { location?: Location }
export interface Schema extends Located {
  type: "Schema"
  fields: Record<string, Located & { type: string }>
}
export interface RecordExpression extends Located {
  type: "RecordExpression"
  fields: Record<string, Expression>
}
export type Expression = Located & (
  | { type: "Literal", value: string | number | boolean }
  | { type: "Reference", path: [string, ...string[]] }
  | RecordExpression
  | { type: "BinaryExpression", operator: string, left: Expression, right: Expression }
)

interface Operation extends Located { label: string, operation: string }
export interface Observe extends Operation {
  type: "Observe"
  binding: string
  input: RecordExpression
}
export interface Validate extends Located {
  type: "Validate"
  binding: string
  source: string
  requirements: Expression[]
  value: Expression
}
export interface Action extends Operation {
  type: "Action"
  identity: Expression | null
  recovery: string | null
  input: RecordExpression | null
}
export type Statement = Observe | Validate | Action
export interface Workflow extends Located {
  type: "Workflow"
  name: string
  input: Schema
  grants: string[]
  statements: Statement[]
}
