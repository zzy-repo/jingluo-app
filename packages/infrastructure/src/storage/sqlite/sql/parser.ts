/**
 * 内存 SQL 替身的语法分析：把 token 序列解析成 `ast.ts` 的语句/约束描述。
 *
 * 只覆盖 08 §5.1 的 DDL 与仓储真正用到的 DML。**不支持即报错**（`sql-unsupported`）：
 * 替身的价值在于「用真实约束跑合同用例」，一旦允许「看不懂就跳过」，用例就只是在测一个假的绿。
 */
import { SqliteError, type SqlValue } from '../driver.js'
import type {
  CheckConstraint,
  ColumnDef,
  ColumnType,
  CompareOp,
  Expr,
  ForeignKeyDef,
  IndexDef,
  OnDeleteAction,
  OrderTerm,
  Statement,
  TableDef,
} from './ast.js'
import { tokenize, type Token } from './lexer.js'

const COLUMN_TYPES: readonly ColumnType[] = ['TEXT', 'INTEGER', 'REAL', 'BLOB', 'ANY']

const COMPARE_OPS: readonly CompareOp[] = ['=', '!=', '<', '<=', '>', '>=']

/** 允许出现在 CHECK / WHERE 里的函数。故意只放这几个：每个都要真的算得出值。 */
const SUPPORTED_FUNCTIONS = ['length', 'typeof', 'coalesce', 'ifnull', 'abs', 'lower', 'upper'] as const

const parseColumnType = (name: string): ColumnType => {
  const upper = name.toUpperCase()
  if ((COLUMN_TYPES as readonly string[]).includes(upper)) {
    return upper as ColumnType
  }
  // SQLite 的类型名很宽松（INT / VARCHAR(20) / …）。替身不猜亲和性：认不出来就报错，
  // 免得「声明了 INTEGER 却不检查」这种半吊子约束给上游一个假的安全感。
  throw new SqliteError('sql-unsupported', `不支持的类型名 ${name}（只支持 ${COLUMN_TYPES.join(' / ')}）`)
}

class Parser {
  private readonly source: string
  private readonly tokens: readonly Token[]
  private index = 0
  /** `?` 的位置序号：解析期就编号，执行期只按序号取值，避免「绑定顺序靠调用方记」的错位。 */
  private paramCount = 0

  constructor(source: string) {
    this.source = source
    this.tokens = tokenize(source)
  }

  parseAll(): readonly Statement[] {
    const statements: Statement[] = []
    while (this.peek().type !== 'eof') {
      if (this.checkPunct(';')) {
        this.index += 1
        continue
      }
      statements.push(this.parseStatement())
    }
    if (statements.length === 0) {
      throw new SqliteError('sql-unsupported', '空语句')
    }
    return statements
  }

  // ───────────────────────── token 游标 ─────────────────────────

  private peek(): Token {
    const token: Token | undefined = this.tokens[this.index]
    if (token === undefined) {
      throw new SqliteError('sql-unsupported', '意外的语句结尾')
    }
    return token
  }

  private peekAt(offset: number): Token | undefined {
    return this.tokens[this.index + offset]
  }

  private advance(): Token {
    const token = this.peek()
    this.index += 1
    return token
  }

  private checkPunct(text: string): boolean {
    const token = this.peek()
    return token.type === 'punct' && token.text === text
  }

  private expectPunct(text: string): void {
    if (!this.checkPunct(text)) {
      this.fail(`期望 "${text}"`)
    }
    this.index += 1
  }

  private checkKeyword(word: string): boolean {
    const token = this.peek()
    return token.type === 'ident' && token.text.toUpperCase() === word
  }

  private matchKeyword(word: string): boolean {
    if (!this.checkKeyword(word)) {
      return false
    }
    this.index += 1
    return true
  }

  private expectKeyword(word: string): void {
    if (!this.matchKeyword(word)) {
      this.fail(`期望关键字 ${word}`)
    }
  }

  private expectIdent(): string {
    const token = this.peek()
    if (token.type !== 'ident') {
      this.fail('期望标识符')
    }
    this.index += 1
    return token.text
  }

  private matchOptionalTerminator(): void {
    if (this.checkPunct(';')) {
      this.index += 1
    }
  }

  private fail(detail: string): never {
    const token = this.peek()
    const from = Math.max(0, token.offset - 24)
    const excerpt = this.source.slice(from, token.offset + 24).replace(/\s+/g, ' ')
    throw new SqliteError('sql-unsupported', `${detail}（位置 ${token.offset}：…${excerpt}…）`)
  }

  // ───────────────────────── 语句 ─────────────────────────

  private parseStatement(): Statement {
    if (this.checkKeyword('CREATE')) {
      return this.parseCreate()
    }
    if (this.checkKeyword('INSERT')) {
      return this.parseInsert()
    }
    if (this.checkKeyword('UPDATE')) {
      return this.parseUpdate()
    }
    if (this.checkKeyword('DELETE')) {
      return this.parseDelete()
    }
    if (this.checkKeyword('SELECT')) {
      return this.parseSelect()
    }
    if (this.checkKeyword('PRAGMA')) {
      return this.parsePragma()
    }
    if (this.checkKeyword('BEGIN')) {
      this.advance()
      this.matchKeyword('IMMEDIATE')
      this.matchKeyword('EXCLUSIVE')
      this.matchKeyword('DEFERRED')
      this.matchKeyword('TRANSACTION')
      this.matchOptionalTerminator()
      return { kind: 'begin' }
    }
    if (this.checkKeyword('COMMIT')) {
      this.advance()
      this.matchKeyword('TRANSACTION')
      this.matchOptionalTerminator()
      return { kind: 'commit' }
    }
    if (this.checkKeyword('ROLLBACK')) {
      this.advance()
      this.matchKeyword('TRANSACTION')
      this.matchOptionalTerminator()
      return { kind: 'rollback' }
    }
    return this.fail('不支持的语句')
  }

  private parseCreate(): Statement {
    this.expectKeyword('CREATE')
    const unique = this.matchKeyword('UNIQUE')
    if (this.checkKeyword('INDEX')) {
      return this.parseCreateIndex(unique)
    }
    if (unique) {
      this.fail('UNIQUE 只能用于 CREATE UNIQUE INDEX')
    }
    this.expectKeyword('TABLE')
    const ifNotExists = this.parseIfNotExists()
    const name = this.expectIdent()
    this.expectPunct('(')

    const columns: ColumnDef[] = []
    const primaryKeyColumns: string[] = []
    const uniques: string[][] = []
    const checks: CheckConstraint[] = []
    const foreignKeys: ForeignKeyDef[] = []

    for (;;) {
      if (this.checkKeyword('PRIMARY') || this.checkKeyword('UNIQUE') || this.checkKeyword('CHECK') || this.checkKeyword('FOREIGN')) {
        this.parseTableConstraint({ primaryKeyColumns, uniques, checks, foreignKeys })
      } else {
        this.parseColumnDefinition({ columns, primaryKeyColumns, uniques, checks, foreignKeys })
      }
      if (!this.checkPunct(',')) {
        break
      }
      this.index += 1
    }
    this.expectPunct(')')
    this.matchOptionalTerminator()

    if (columns.length === 0) {
      throw new SqliteError('sql-unsupported', `CREATE TABLE ${name}: 没有任何列`)
    }
    // 列级 PRIMARY KEY 与表级 PRIMARY KEY 都收进同一份 primaryKey：执行期只有一条主键判定路径。
    const primaryKey = primaryKeyColumns
    if (primaryKey.length === 0) {
      throw new SqliteError('sql-unsupported', `CREATE TABLE ${name}: 没有主键（替身要求每张表都有主键，否则无法判重）`)
    }
    const def: TableDef = { name, columns, primaryKey, uniques, checks, foreignKeys }
    return { kind: 'create-table', ifNotExists, def }
  }

  private parseCreateIndex(unique: boolean): Statement {
    this.expectKeyword('INDEX')
    const ifNotExists = this.parseIfNotExists()
    const name = this.expectIdent()
    this.expectKeyword('ON')
    const table = this.expectIdent()
    this.expectPunct('(')
    const columns: string[] = []
    for (;;) {
      columns.push(this.expectIdent())
      // 索引列上的 ASC/DESC 只影响真机 b-tree 的顺序，替身维护索引时用不到，照收不误。
      if (!this.matchKeyword('ASC')) {
        this.matchKeyword('DESC')
      }
      if (!this.checkPunct(',')) {
        break
      }
      this.index += 1
    }
    this.expectPunct(')')
    this.matchOptionalTerminator()
    const def: IndexDef = { name, table, columns, unique }
    return { kind: 'create-index', ifNotExists, def }
  }

  private parseIfNotExists(): boolean {
    if (!this.checkKeyword('IF')) {
      return false
    }
    this.advance()
    this.expectKeyword('NOT')
    this.expectKeyword('EXISTS')
    return true
  }

  private parseColumnDefinition(target: {
    readonly columns: ColumnDef[]
    readonly primaryKeyColumns: string[]
    readonly uniques: string[][]
    readonly checks: CheckConstraint[]
    readonly foreignKeys: ForeignKeyDef[]
  }): void {
    const name = this.expectIdent()
    const typeToken = this.peek()
    if (typeToken.type !== 'ident') {
      this.fail(`列 ${name} 缺少类型`)
    }
    this.index += 1
    const type = parseColumnType(typeToken.text)

    let notNull = false
    let unique = false
    let primaryKey = false
    let defaultExpr: Expr | null = null
    const checks: CheckConstraint[] = []
    let references: ForeignKeyDef | null = null

    for (;;) {
      if (this.matchKeyword('PRIMARY')) {
        this.expectKeyword('KEY')
        primaryKey = true
        continue
      }
      if (this.matchKeyword('NOT')) {
        this.expectKeyword('NULL')
        notNull = true
        continue
      }
      if (this.matchKeyword('NULL')) {
        // 显式 `NULL`（真 SQLite 的写法，等价于默认的可空）：收下，不改变可空性。
        continue
      }
      if (this.matchKeyword('UNIQUE')) {
        unique = true
        continue
      }
      if (this.matchKeyword('DEFAULT')) {
        defaultExpr = this.parseOperand()
        continue
      }
      if (this.matchKeyword('CHECK')) {
        checks.push(this.parseCheckConstraint())
        continue
      }
      if (this.matchKeyword('REFERENCES')) {
        references = this.parseReferences([name])
        continue
      }
      if (this.matchKeyword('COLLATE')) {
        this.expectIdent()
        continue
      }
      if (this.matchKeyword('CONSTRAINT')) {
        this.expectIdent()
        continue
      }
      break
    }

    if (primaryKey) {
      target.primaryKeyColumns.push(name)
    }
    if (unique) {
      target.uniques.push([name])
    }
    target.checks.push(...checks)
    if (references !== null) {
      target.foreignKeys.push(references)
    }
    target.columns.push({
      name,
      type,
      // 主键列在 SQLite 里隐含 NOT NULL（非 rowid 表），这里显式化，免得必须靠主键判重才发现空值。
      notNull: notNull || primaryKey,
      defaultExpr,
      checks,
      unique: false,
    })
  }

  private parseTableConstraint(target: {
    readonly primaryKeyColumns: string[]
    readonly uniques: string[][]
    readonly checks: CheckConstraint[]
    readonly foreignKeys: ForeignKeyDef[]
  }): void {
    if (this.matchKeyword('PRIMARY')) {
      this.expectKeyword('KEY')
      this.expectPunct('(')
      target.primaryKeyColumns.push(...this.parseIdentList())
      this.expectPunct(')')
      return
    }
    if (this.matchKeyword('UNIQUE')) {
      this.expectPunct('(')
      target.uniques.push([...this.parseIdentList()])
      this.expectPunct(')')
      return
    }
    if (this.matchKeyword('CHECK')) {
      target.checks.push(this.parseCheckConstraint())
      return
    }
    this.expectKeyword('FOREIGN')
    this.expectKeyword('KEY')
    this.expectPunct('(')
    const columns = this.parseIdentList()
    this.expectPunct(')')
    this.expectKeyword('REFERENCES')
    target.foreignKeys.push(this.parseReferences(columns))
  }

  private parseCheckConstraint(): CheckConstraint {
    this.expectPunct('(')
    const start = this.peek().offset
    const expr = this.parseExpr()
    this.expectPunct(')')
    const endToken = this.tokens[this.index - 1]
    const end = endToken === undefined ? this.source.length : endToken.offset
    return { expr, source: this.source.slice(start, end).trim() }
  }

  private parseReferences(columns: readonly string[]): ForeignKeyDef {
    const parentTable = this.expectIdent()
    let parentColumns = columns
    if (this.checkPunct('(')) {
      this.expectPunct('(')
      parentColumns = this.parseIdentList()
      this.expectPunct(')')
    }
    let onDelete: OnDeleteAction = 'restrict'
    if (this.matchKeyword('ON')) {
      const event = this.expectIdent().toUpperCase()
      if (event !== 'DELETE') {
        this.fail('只支持 ON DELETE（ON UPDATE 不在支持面内）')
      }
      const action = this.expectIdent().toUpperCase()
      if (action === 'CASCADE') {
        onDelete = 'cascade'
      } else if (action === 'RESTRICT') {
        onDelete = 'restrict'
      } else if (action === 'NO') {
        this.expectKeyword('ACTION')
        // NO ACTION 在立即检查下与 RESTRICT 等价，不单独建模。
        onDelete = 'restrict'
      } else if (action === 'SET') {
        const second = this.expectIdent().toUpperCase()
        if (second !== 'NULL') {
          this.fail('只支持 ON DELETE SET NULL')
        }
        onDelete = 'set-null'
      } else {
        this.fail(`不支持的 ON DELETE 动作 ${action}`)
      }
    }
    // DEFERRABLE [INITIALLY DEFERRED]：只有 INITIALLY DEFERRED 才真的延后到提交校验。
    let deferred = false
    if (this.matchKeyword('DEFERRABLE')) {
      if (this.matchKeyword('INITIALLY')) {
        if (this.matchKeyword('DEFERRED')) {
          deferred = true
        } else {
          this.expectKeyword('IMMEDIATE')
        }
      }
    } else if (this.matchKeyword('NOT')) {
      this.expectKeyword('DEFERRABLE')
    }
    return { columns, parentTable, parentColumns, onDelete, deferred }
  }

  private parseIdentList(): string[] {
    const names: string[] = []
    for (;;) {
      names.push(this.expectIdent())
      if (!this.checkPunct(',')) {
        break
      }
      this.index += 1
    }
    return names
  }

  private parseInsert(): Statement {
    this.expectKeyword('INSERT')
    let or: 'abort' | 'replace' | 'ignore' = 'abort'
    if (this.matchKeyword('OR')) {
      const word = this.expectIdent().toUpperCase()
      if (word === 'REPLACE') {
        or = 'replace'
      } else if (word === 'IGNORE') {
        or = 'ignore'
      } else if (word === 'ABORT') {
        or = 'abort'
      } else {
        this.fail(`不支持的 INSERT OR ${word}`)
      }
    }
    this.expectKeyword('INTO')
    const table = this.expectIdent()
    let columns: readonly string[] | null = null
    if (this.checkPunct('(')) {
      this.expectPunct('(')
      columns = this.parseIdentList()
      this.expectPunct(')')
    }
    this.expectKeyword('VALUES')
    this.expectPunct('(')
    const values: Expr[] = []
    for (;;) {
      values.push(this.parseExpr())
      if (!this.checkPunct(',')) {
        break
      }
      this.index += 1
    }
    this.expectPunct(')')
    this.matchOptionalTerminator()
    return { kind: 'insert', or, table, columns, values }
  }

  private parseUpdate(): Statement {
    this.expectKeyword('UPDATE')
    const table = this.expectIdent()
    this.expectKeyword('SET')
    const assignments: { column: string; value: Expr }[] = []
    for (;;) {
      const column = this.expectIdent()
      this.expectPunct('=')
      assignments.push({ column, value: this.parseExpr() })
      if (!this.checkPunct(',')) {
        break
      }
      this.index += 1
    }
    let where: Expr | null = null
    if (this.matchKeyword('WHERE')) {
      where = this.parseExpr()
    }
    this.matchOptionalTerminator()
    return { kind: 'update', table, assignments, where }
  }

  private parseDelete(): Statement {
    this.expectKeyword('DELETE')
    this.expectKeyword('FROM')
    const table = this.expectIdent()
    let where: Expr | null = null
    if (this.matchKeyword('WHERE')) {
      where = this.parseExpr()
    }
    this.matchOptionalTerminator()
    return { kind: 'delete', table, where }
  }

  private parseSelect(): Statement {
    this.expectKeyword('SELECT')
    let columns: '*' | readonly string[]
    if (this.checkPunct('*')) {
      this.index += 1
      columns = '*'
    } else {
      columns = this.parseIdentList()
    }
    this.expectKeyword('FROM')
    const table = this.expectIdent()
    let where: Expr | null = null
    if (this.matchKeyword('WHERE')) {
      where = this.parseExpr()
    }
    const orderBy: OrderTerm[] = []
    if (this.matchKeyword('ORDER')) {
      this.expectKeyword('BY')
      for (;;) {
        const column = this.expectIdent()
        let descending = false
        if (this.matchKeyword('DESC')) {
          descending = true
        } else {
          this.matchKeyword('ASC')
        }
        orderBy.push({ column, descending })
        if (!this.checkPunct(',')) {
          break
        }
        this.index += 1
      }
    }
    let limit: number | null = null
    if (this.matchKeyword('LIMIT')) {
      const token = this.advance()
      if (token.type !== 'number' || !Number.isInteger(token.value) || token.value < 0) {
        this.fail('LIMIT 只接受非负整数字面量')
      }
      limit = token.value
    }
    this.matchOptionalTerminator()
    return { kind: 'select', table, columns, where, orderBy, limit }
  }

  private parsePragma(): Statement {
    this.expectKeyword('PRAGMA')
    const name = this.expectIdent()
    if (!this.checkPunct('=') && !this.checkPunct('(')) {
      this.matchOptionalTerminator()
      // `PRAGMA foreign_keys;` 只是读当前值，不改状态。
      return { kind: 'pragma', name: name.toLowerCase(), flag: null }
    }
    if (this.checkPunct('(')) {
      this.expectPunct('(')
      const inner = this.parsePragmaSwitch()
      this.expectPunct(')')
      this.matchOptionalTerminator()
      return { kind: 'pragma', name: name.toLowerCase(), flag: inner }
    }
    this.expectPunct('=')
    const flag = this.parsePragmaSwitch()
    this.matchOptionalTerminator()
    return { kind: 'pragma', name: name.toLowerCase(), flag }
  }

  /** PRAGMA 开关：数字（0/1）与 `ON` / `OFF` / `TRUE` / `FALSE` 都是 SQLite 接受的写法。 */
  private parsePragmaSwitch(): boolean {
    const token = this.advance()
    if (token.type === 'number') {
      return token.value !== 0
    }
    if (token.type === 'ident') {
      const upper = token.text.toUpperCase()
      if (upper === 'ON' || upper === 'TRUE') {
        return true
      }
      if (upper === 'OFF' || upper === 'FALSE') {
        return false
      }
    }
    return this.fail('PRAGMA 开关只接受 0/1 或 ON/OFF/TRUE/FALSE')
  }

  // ───────────────────────── 表达式 ─────────────────────────

  private parseExpr(): Expr {
    return this.parseOr()
  }

  private parseOr(): Expr {
    const operands: Expr[] = [this.parseAnd()]
    while (this.matchKeyword('OR')) {
      operands.push(this.parseAnd())
    }
    return operands.length === 1 ? operands[0] : { kind: 'or', operands }
  }

  private parseAnd(): Expr {
    const operands: Expr[] = [this.parseNot()]
    while (this.matchKeyword('AND')) {
      operands.push(this.parseNot())
    }
    return operands.length === 1 ? operands[0] : { kind: 'and', operands }
  }

  private parseNot(): Expr {
    if (this.matchKeyword('NOT')) {
      return { kind: 'not', operand: this.parseNot() }
    }
    return this.parseComparison()
  }

  private parseComparison(): Expr {
    const left = this.parseOperand()
    if (this.checkKeyword('IS')) {
      this.index += 1
      const negated = this.matchKeyword('NOT')
      return { kind: 'is', operand: left, negated, value: this.parseIsTarget() }
    }
    let negated = false
    if (this.checkKeyword('NOT')) {
      const next = this.peekAt(1)
      if (next !== undefined && next.type === 'ident' && next.text.toUpperCase() === 'IN') {
        negated = true
        this.index += 2
        return this.parseInList(left, negated)
      }
      // `NOT` 只用于 NOT IN / IS NOT；其他位置（例如 `a NOT LIKE b`）不在支持面内。
      return this.fail('不支持表达式中的 NOT 用法（只支持 NOT IN / IS NOT）')
    }
    if (this.checkKeyword('IN')) {
      this.index += 1
      return this.parseInList(left, negated)
    }
    const token = this.peek()
    if (token.type === 'punct') {
      // `<>` 与 `!=` 在 SQLite 里是同一个运算符，AST 里统一成 `!=`（少一条永远走不到的分支）。
      const op = COMPARE_OPS.find((candidate) => candidate === (token.text === '<>' ? '!=' : token.text))
      if (op !== undefined) {
        this.index += 1
        return { kind: 'compare', op, left, right: this.parseOperand() }
      }
    }
    return left
  }

  private parseInList(operand: Expr, negated: boolean): Expr {
    this.expectPunct('(')
    const list: Expr[] = []
    for (;;) {
      list.push(this.parseExpr())
      if (!this.checkPunct(',')) {
        break
      }
      this.index += 1
    }
    this.expectPunct(')')
    return { kind: 'in', operand, list, negated }
  }

  /** `IS NULL` / `IS NOT NULL` / `IS 0` / `IS 'x'`：IS 的目标必须是字面量（`IS` 不做三值逻辑）。 */
  private parseIsTarget(): SqlValue {
    const token = this.peek()
    if (token.type === 'ident' && token.text.toUpperCase() === 'NULL') {
      this.index += 1
      return null
    }
    const operand = this.parseOperand()
    if (operand.kind !== 'literal') {
      return this.fail('IS 右侧必须是字面量（NULL / 数字 / 字符串）')
    }
    return operand.value
  }

  private parseOperand(): Expr {
    const token = this.peek()
    if (token.type === 'number') {
      this.index += 1
      return { kind: 'literal', value: token.value }
    }
    if (token.type === 'string') {
      this.index += 1
      return { kind: 'literal', value: token.value }
    }
    if (token.type === 'param') {
      this.index += 1
      const index = token.index === null ? this.paramCount++ : token.index - 1
      return { kind: 'param', index }
    }
    if (token.type === 'punct' && token.text === '(') {
      this.index += 1
      const expr = this.parseExpr()
      this.expectPunct(')')
      return expr
    }
    if (token.type === 'punct' && token.text === '-') {
      this.index += 1
      const inner = this.parseOperand()
      if (inner.kind !== 'literal' || typeof inner.value !== 'number') {
        return this.fail('一元负号只支持数字字面量')
      }
      return { kind: 'literal', value: -inner.value }
    }
    if (token.type === 'ident') {
      const upper = token.text.toUpperCase()
      if (upper === 'NULL') {
        this.index += 1
        return { kind: 'literal', value: null }
      }
      if (upper === 'TRUE') {
        this.index += 1
        return { kind: 'literal', value: 1 }
      }
      if (upper === 'FALSE') {
        this.index += 1
        return { kind: 'literal', value: 0 }
      }
      if (upper === 'CURRENT_TIMESTAMP' || upper === 'CURRENT_DATE' || upper === 'CURRENT_TIME') {
        // 时间必须由调用方绑定：替身里读时钟会让同一条 SQL 不可重放（也是纯文件禁用 Date 的同一条理由）。
        return this.fail('不支持 CURRENT_*：时间/随机值必须由调用方绑定为参数')
      }
      this.index += 1
      if (this.checkPunct('(')) {
        this.index += 1
        const args: Expr[] = []
        if (!this.checkPunct(')')) {
          for (;;) {
            args.push(this.parseExpr())
            if (!this.checkPunct(',')) {
              break
            }
            this.index += 1
          }
        }
        this.expectPunct(')')
        const name = token.text.toLowerCase()
        if (!(SUPPORTED_FUNCTIONS as readonly string[]).includes(name)) {
          return this.fail(`不支持的函数 ${name}（支持 ${SUPPORTED_FUNCTIONS.join(' / ')}）`)
        }
        return { kind: 'call', name, args }
      }
      let name = token.text
      if (this.checkPunct('.')) {
        // `t.col`：替身没有 JOIN，表前缀只做写法兼容，取值按列名。
        this.index += 1
        name = this.expectIdent()
      }
      return { kind: 'column', name }
    }
    return this.fail('期望表达式')
  }
}

/** 解析一段 SQL（可能含多条语句，用 `;` 分隔）。 */
export const parseSql = (source: string): readonly Statement[] => new Parser(source).parseAll()

/** 解析并断言只有一条语句（`prepare()` 的语义：一条语句一个句柄）。 */
export const parseSingleStatement = (source: string): Statement => {
  const statements = parseSql(source)
  if (statements.length !== 1) {
    throw new SqliteError('sql-unsupported', `prepare() 只接受单条语句，实际 ${statements.length} 条`)
  }
  return statements[0]
}
