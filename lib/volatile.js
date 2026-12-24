// Reading live volatile config values.
//
// `dsh-settings` exposes only `.volatile()` fields to a settings form, and a
// volatile field resolves to a wrapper instead of the value: the host owns the
// value and rewrites it in place when the form is saved. The wrapper's getter
// always answers with the current value, so a plugin unwraps on read.
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

export function isVolatileValue(value) {
  return typeof value === 'object' && value !== null && typeof value[VOLATILE_WRITE] === 'function'
}

/** The live value of a volatile field, or the value itself when it is plain. */
export function unwrapVolatile(value) {
  return isVolatileValue(value) ? value.get() : value
}
