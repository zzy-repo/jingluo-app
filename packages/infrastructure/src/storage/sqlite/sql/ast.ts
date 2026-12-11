/**
 * 内存 SQL 替身用到的语句 / 约束 AST。
 *
 * 为什么需要 AST 而不是「按字符串前缀分支」：内存替身必须**真的**执行约束（PK / UNIQUE / NOT NULL /
 * CHECK / 外键 / 事务回滚），否则合同套件跑绿也证明不了 SQLite 版本的行为。要真校验就得先把 DDL 与
 * DML 解析成结构化描述 —— 前缀匹配只能判断「大概是 INSERT」，判不出 CHECK 表达式、也判不出外键方向。
 *
 * 支持面刻意很小（08 §5.1 的 DDL + 仓储真正用到的 DML），遇到不支持的一律抛 `sql-unsupported`：
 * 静默忽略一条看不懂的约束，比直接报错危险得多。
 */
import type { SqlValue } from '../driver.js'

export type CompareOp = '=' | '!=' | '<' | '<=' | '>' | '>='

export type Expr =
  | { readonly kind: 'literal'; readonly value: SqlValue }
  | { readonly kind: 'column'; readonly name: string }
  | { readonly kind: 'param'; readonly index: number }
  | { readonly kind: 'and'; readonly operands: readonly Expr[] }
  | { readonly kind: 'or'; readonly operands: readonly Expr[] }
  | { readonly kind: 'not'; readonly operand: Expr }
  | { readonly kind: 'compare'; readonly op: CompareOp; readonly left: Expr; readonly right: Expr }
  | { readonly kind: 'is'; readonly operand: Expr; readonly negated: boolean; readonly value: SqlValue }
  | { readonly kind: 'in'; readonly operand: Expr; readonly list: readonly Expr[]; readonly negated: boolean }
  | { readonly kind: 'call'; readonly name: string; readonly args: readonly Expr[] }

/** 列类型（SQLite 的 affinity 只保留替身真正会检查的那几种）。 */
export type ColumnType = 'TEXT' | 'INTEGER' | 'REAL' | 'BLOB' | 'ANY'

/** CHECK 带上原文：报错要能指到「是哪一条 CHECK」，否则只报「第 0 条」没人查得动。 */
export type CheckConstraint = { readonly expr: Expr; readonly source: string }

export type ColumnDef = {
  readonly name: string
  readonly type: ColumnType
  readonly notNull: boolean
  readonly defaultExpr: Expr | null
  readonly checks: readonly CheckConstraint[]
  readonly unique: boolean
}

/**
 * 父行被删时子行的动作。没有 'no-action' 这一档：SQL 里 NO ACTION 在「立即检查」下与 RESTRICT
 * 等价，多一个枚举值只会让实现里多一条永远走不到的分支。
 */
export type OnDeleteAction = 'cascade' | 'set-null' | 'restrict'

export type ForeignKeyDef = {
  readonly columns: readonly string[]
  readonly parentTable: string
  readonly parentColumns: readonly string[]
  readonly onDelete: OnDeleteAction
  /**
   * DEFERRABLE INITIALLY DEFERRED：插入顺序无关，**提交时**才校验。
   * 这不是「跳过校验」—— 会话消息树本来就是先写子节点再写父节点也可能成立的形状
   * （编辑分支时同父多分支的顺序没有保证），立即校验会把合法数据拒掉；
   * 而延迟到提交校验仍然是失败关闭：提交前任何一条悬空引用都会让整个事务回滚。
   */
  readonly deferred: boolean
}

export type TableDef = {
  readonly name: string
  readonly columns: readonly ColumnDef[]
  readonly primaryKey: readonly string[]
  readonly uniques: readonly (readonly string[])[]
  readonly checks: readonly CheckConstraint[]
  readonly foreignKeys: readonly ForeignKeyDef[]
}

export type IndexDef = {
  readonly name: string
  readonly table: string
  readonly columns: readonly string[]
  readonly unique: boolean
}

export type OrderTerm = { readonly column: string; readonly descending: boolean }

export type InsertStatement = {
  readonly kind: 'insert'
  readonly or: 'abort' | 'replace' | 'ignore'
  readonly table: string
  readonly columns: readonly string[] | null
  readonly values: readonly Expr[]
}

export type Statement =
  | { readonly kind: 'create-table'; readonly ifNotExists: boolean; readonly def: TableDef }
  | { readonly kind: 'create-index'; readonly ifNotExists: boolean; readonly def: IndexDef }
  | InsertStatement
  | {
      readonly kind: 'update'
      readonly table: string
      readonly assignments: readonly { readonly column: string; readonly value: Expr }[]
      readonly where: Expr | null
    }
  | { readonly kind: 'delete'; readonly table: string; readonly where: Expr | null }
  | {
      readonly kind: 'select'
      readonly table: string
      readonly columns: '*' | readonly string[]
      readonly where: Expr | null
      readonly orderBy: readonly OrderTerm[]
      readonly limit: number | null
    }
  | { readonly kind: 'pragma'; readonly name: string; readonly flag: boolean | null }
  | { readonly kind: 'begin' }
  | { readonly kind: 'commit' }
  | { readonly kind: 'rollback' }
