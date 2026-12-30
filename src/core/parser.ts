import { DirectiveRegistry } from './directives'
import { ParseError } from './errors'

export interface DirectiveInfo {
  name: string
  args: any
}

export type SelectionMap = Record<
  string,
  | boolean
  | {
      selection?: SelectionMap
      directives?: DirectiveInfo[]
      alias?: string
    }
>

export class StrimeParser {
  private pos = 0
  private schema: string

  constructor(schema: string) {
    this.schema = schema.trim()
  }

  public parse(): SelectionMap {
    if (!this.schema.startsWith('{')) {
      this.schema = `{ ${this.schema} }`
    }
    const map = this.parseObject()
    this.skipWhitespace()
    if (this.pos !== this.schema.length)
      throw new ParseError('Unexpected trailing query text', this.pos)
    return map
  }

  private parseObject(): SelectionMap {
    const map: SelectionMap = Object.create(null)
    this.consume('{')
    if (this.peek() === '}') throw new ParseError('Expected field', this.pos)

    while (this.peek() !== '}' && this.pos < this.schema.length) {
      this.skipWhitespace()
      const identifier = this.readIdentifier()
      this.skipWhitespace()

      let targetKey = identifier
      let selection: any = true
      const directives: DirectiveInfo[] = []

      // Check for alias (alias: field)
      if (this.peek() === ':') {
        this.consume(':')
        const field = this.readIdentifier()
        const alias = identifier
        targetKey = field // the key we look for in JSON
        selection = { alias }
      }

      this.skipWhitespace()

      // Check for directives
      while (this.peek() === '@') {
        directives.push(this.parseDirective())
        this.skipWhitespace()
      }

      // Check for nested selection
      if (this.peek() === '{') {
        const nested = this.parseObject()
        if (typeof selection === 'boolean') {
          selection = { selection: nested }
        } else {
          selection.selection = nested
        }
      }

      if (directives.length > 0) {
        if (typeof selection === 'boolean') {
          selection = { directives }
        } else {
          selection.directives = directives
        }
      }

      map[targetKey] = selection

      this.skipWhitespace()
      if (this.peek() === ',') {
        this.consume(',')
        if (this.peek() === '}') throw new ParseError('Expected field', this.pos)
      } else if (this.peek() !== '}')
        throw new ParseError('Expected comma or closing brace', this.pos)
    }

    this.consume('}')
    return map
  }

  private parseDirective(): DirectiveInfo {
    this.consume('@')
    const start = this.pos
    const name = this.readIdentifier()
    if (!DirectiveRegistry.has(name)) throw new ParseError('Unknown directive @' + name, start)
    const args: Record<string, unknown> = Object.create(null)

    if (this.peek() === '(') {
      this.consume('(')
      if (this.peek() === ')') throw new ParseError('Expected argument', this.pos)
      while (this.peek() !== ')' && this.pos < this.schema.length) {
        const argName = this.readIdentifier()
        this.consume(':')
        args[argName] = this.readArgumentValue()
        this.skipWhitespace()
        if (this.peek() === ',') {
          this.consume(',')
          if (this.peek() === ')') throw new ParseError('Expected argument', this.pos)
        } else if (this.peek() !== ')')
          throw new ParseError('Expected comma or closing parenthesis', this.pos)
      }
      this.consume(')')
    }

    return { name, args }
  }

  private readArgumentValue(): any {
    this.skipWhitespace()
    const char = this.peek()
    if (char === '"') {
      return this.readString()
    }
    // Simple numeric/boolean argument parsing
    const start = this.pos
    while (this.pos < this.schema.length && /[a-zA-Z0-9._+-]/.test(this.schema[this.pos])) {
      this.pos++
    }
    const val = this.schema.substring(start, this.pos)
    if (val === 'true') return true
    if (val === 'false') return false
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(val)) return Number(val)
    throw new ParseError('Invalid argument value', start)
  }

  private readString(): string {
    const start = this.pos++
    while (this.pos < this.schema.length) {
      const char = this.schema[this.pos++]
      if (char === '\\') this.pos++
      else if (char === '"') {
        try {
          return JSON.parse(this.schema.slice(start, this.pos))
        } catch {
          throw new ParseError('Invalid string argument', start)
        }
      }
    }
    throw new ParseError('Unterminated string argument', start)
  }

  private readIdentifier(): string {
    this.skipWhitespace()
    const start = this.pos
    while (this.pos < this.schema.length && /[a-zA-Z0-9_]/.test(this.schema[this.pos])) {
      this.pos++
    }
    const id = this.schema.substring(start, this.pos)
    if (!id) throw new ParseError(`Expected identifier at ${this.pos}`, this.pos)
    return id
  }

  private peek(): string {
    this.skipWhitespace()
    return this.schema[this.pos]
  }

  private consume(char: string) {
    this.skipWhitespace()
    if (this.schema[this.pos] !== char) {
      throw new ParseError(
        `Expected '${char}' at ${this.pos}, got '${this.schema[this.pos]}'`,
        this.pos
      )
    }
    this.pos++
  }

  private skipWhitespace() {
    while (this.pos < this.schema.length && /\s/.test(this.schema[this.pos])) {
      this.pos++
    }
  }
}
