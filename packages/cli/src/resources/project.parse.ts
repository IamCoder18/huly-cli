import { CliError, ExitCode } from '../output/errors.js'

// Server-stamped audit fields (@ReadOnly() since s0.7.445) — mirror of
// AUDIT_KEYS in _helpers.ts (kept local to avoid a heavy import cycle here).
const AUDIT_KEYS = new Set(['_id', '_class', 'space', 'createdOn', 'createdBy', 'modifiedOn', 'modifiedBy'])

export function parseSet(items: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const item of items) {
    const eq = item.indexOf('=')
    if (eq < 0) {
      throw new CliError(ExitCode.Validation, `invalid --set entry (expected key=value): ${item}`)
    }
    const k = item.slice(0, eq).trim()
    if (AUDIT_KEYS.has(k)) {
      throw new CliError(
        ExitCode.Validation,
        `field "${k}" is a read-only audit field`,
        'audit fields are stamped by the server and cannot be set',
      )
    }
    let v: unknown = item.slice(eq + 1).trim()
    // CLI-10: explicit null coercion BEFORE boolean/number coercion so
    // `--set description=null` clears the field instead of storing "null".
    if (v === 'null') v = null
    else if (v === 'true') v = true
    else if (v === 'false') v = false
    else if (/^-?\d+(\.\d+)?$/.test(String(v))) v = Number(v)
    out[k] = v
  }
  return out
}
