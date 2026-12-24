import { RequestError } from '../request-error.js'
import { checkTerminalInput } from './limits.js'

type Args = Readonly<Record<string, unknown>>

export function dimensions(request: Args, defaults = false) {
  const columns = Number(request.columns || (defaults ? 128 : 0))
  const rows = Number(request.rows || (defaults ? 48 : 0))
  if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 2 || columns > 512 || rows < 2 || rows > 256) {
    throw new RequestError('Terminal size must be 2–512 columns and 2–256 rows.')
  }
  return { columns, rows }
}

const named = new Map(Object.entries({
  enter: '\r', tab: '\t', backspace: '\x7f', escape: '\x1b', esc: '\x1b', space: ' ',
  arrowup: 'A', arrowdown: 'B', arrowright: 'C', arrowleft: 'D', home: 'H', end: 'F',
  insert: '2~', delete: '3~', pageup: '5~', pagedown: '6~',
  f1: 'P', f2: 'Q', f3: 'R', f4: 'S', f5: '15~', f6: '17~', f7: '18~', f8: '19~',
  f9: '20~', f10: '21~', f11: '23~', f12: '24~'
}))

function parseKeySpec(name: string): { readonly flags: readonly string[]; readonly key: string } {
  if (name === '+') return { flags: [], key: '+' }
  if (name.endsWith('++') && name.length > 2) {
    const prefix = name.slice(0, -2)
    return { flags: prefix.split('+').map(v => v.toLowerCase()), key: '+' }
  }
  const parts = name.split('+')
  const key = parts.pop() ?? ''
  return { flags: parts.map(value => value.toLowerCase()), key }
}

function keySequence(name: string, application: boolean): string {
  const { flags, key } = parseKeySpec(name)
  if (flags.some(flag => !['ctrl', 'alt', 'shift'].includes(flag))) throw new RequestError('Unsupported key modifier.')
  const ctrl = flags.includes('ctrl'), alt = flags.includes('alt'), shift = flags.includes('shift')
  const code = named.get(key.toLowerCase())
  if (code && /^[A-Z0-9]/u.test(code)) {
    const tilde = code.endsWith('~')
    const modifier = 1 + Number(shift) + Number(alt) * 2 + Number(ctrl) * 4
    if (modifier > 1) return '\x1b[' + (tilde ? code.slice(0, -1) : '1') + ';' + String(modifier) + (tilde ? '~' : code)
    return (!tilde && (application || /^[PQRS]$/u.test(code)) ? '\x1bO' : '\x1b[') + code
  }
  if (shift && code === '\t') return '\x1b[Z'
  if (!code && !/^.$/u.test(key)) throw new RequestError('Unsupported terminal key.')
  let input = code ?? (shift ? key.toUpperCase() : key)
  if (ctrl) {
    if (input === ' ') input = '\0'
    else if (/^[@-_\x61-\x7a]$/u.test(input)) input = String.fromCharCode(input.charCodeAt(0) & 31)
    else throw new RequestError('Unsupported control key.')
  }
  return (alt ? '\x1b' : '') + input
}

export function terminalInput(request: Args, application: boolean, bracketed: boolean): string {
  if (request.action === 'keys') {
    if (!Array.isArray(request.keys) || !request.keys.length || request.keys.length > 1500 ||
      request.keys.some(key => typeof key !== 'string' || key.length > 64)) throw new RequestError('Invalid terminal keys.')
    const data = (request.keys as string[]).map(key => keySequence(key, application)).join('')
    checkTerminalInput(data)
    return data
  }
  if (typeof request.input !== 'string' || !request.input) throw new RequestError('Input is required.')
  checkTerminalInput(request.input)
  return request.action === 'paste' && bracketed ? '\x1b[200~' + request.input + '\x1b[201~' : request.input
}

export function terminalMouse(mouse: unknown, columns: number, rows: number, sgr: boolean): Buffer {
  if (!mouse || typeof mouse !== 'object') throw new RequestError('Mouse event is required.')
  const { action, column, row, button } = mouse as Args
  const x = Number(column), y = Number(row)
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 1 || y < 1 || x > columns || y > rows ||
    (!sgr && (x > 223 || y > 223))) throw new RequestError('Mouse position outside terminal or protocol bounds.')
  const code = ['left', 'middle', 'right'].indexOf(typeof button === 'string' && button ? button : 'left')
  if (code === -1) throw new RequestError('Unsupported mouse button.')
  function report(value: number, up = false) {
    return sgr ? '\x1b[<' + [value, x, y].join(';') + (up ? 'm' : 'M')
      : '\x1b[M' + String.fromCharCode(32 + (up ? 3 : value), 32 + x, 32 + y)
  }
  let data
  switch (action) {
    case 'down': data = report(code); break
    case 'up': data = report(code, true); break
    case 'click': data = report(code) + report(code, true); break
    case 'move': data = report(32 + (button ? code : 3)); break
    case 'scroll_up': data = report(64); break
    case 'scroll_down': data = report(65); break
    default: throw new RequestError('Unsupported mouse action.')
  }
  return Buffer.from(data, 'latin1')
}
