/**
 * Node loader hooks: stub out the Hermes plugin SDK and React so plugin.js can
 * be imported by the test harness outside the desktop app. Nothing here runs
 * inside the desktop — it only exists under test/.
 *
 * plugin.js is exercised for its PURE logic (cockpit manifest, roster builder,
 * status computation, thread-opening). No component is ever rendered, and no
 * host.* call is ever made at import time.
 */

const STUBS = new Map([
  [
    '@hermes/plugin-sdk',
    `
export const atom = initial => {
  let value = initial
  const listeners = new Set()
  return {
    get: () => value,
    set: next => {
      value = next
      for (const fn of listeners) fn(next)
    },
    listen: fn => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
  }
}
export const cn = (...args) => args.filter(Boolean).join(' ')
export const profileColor = name =>
  '#' + String((name.length * 2654435761) % 0xffffff).padStart(6, '0')
export const relativeTime = ts => String(ts)
export const haptic = () => undefined
export const useQuery = () => ({ data: null, isLoading: false, error: null, refetch: async () => undefined })
export const useValue = a => (a?.get?.() ?? null)
export const host = {
  request: async () => {
    throw new Error('host.request called outside the Hermes desktop')
  },
  notify: () => undefined,
  notifyError: () => undefined,
  state: { profile: atom(null), gateway: atom('open') }
}
export const queryClient = { invalidateQueries: () => undefined }
export const COMPOSER_AREAS = { middleware: 'composer-middleware' }
export const PALETTE_AREA = 'palette'
export const Button = 'Button'
export const Checkbox = 'Checkbox'
export const Codicon = 'Codicon'
export const ContextMenu = 'ContextMenu'
export const ContextMenuContent = 'ContextMenuContent'
export const ContextMenuItem = 'ContextMenuItem'
export const ContextMenuSeparator = 'ContextMenuSeparator'
export const ContextMenuTrigger = 'ContextMenuTrigger'
export const Dialog = 'Dialog'
export const DialogContent = 'DialogContent'
export const DialogDescription = 'DialogDescription'
export const DialogFooter = 'DialogFooter'
export const DialogHeader = 'DialogHeader'
export const DialogTitle = 'DialogTitle'
export const EmptyState = 'EmptyState'
export const GlyphSpinner = 'GlyphSpinner'
export const Input = 'Input'
export const ScrollArea = 'ScrollArea'
export const Select = 'Select'
export const SelectContent = 'SelectContent'
export const SelectItem = 'SelectItem'
export const SelectTrigger = 'SelectTrigger'
export const SelectValue = 'SelectValue'
export const Switch = 'Switch'
export const Textarea = 'Textarea'
export const Tip = 'Tip'
`
  ],
  [
    'react',
    `export const useEffect = () => undefined
export const useState = initial => [initial, () => undefined]
`
  ],
  [
    'react/jsx-runtime',
    `export const jsx = (type, props, key) => (key === undefined ? { type, props } : { type, props, key })
export const jsxs = jsx
`
  ]
])

export function resolve(specifier, context, nextResolve) {
  if (STUBS.has(specifier)) {
    return { url: `hermes-test-stub:${specifier}`, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}

export function load(url, context, nextLoad) {
  if (url.startsWith('hermes-test-stub:')) {
    const specifier = url.slice('hermes-test-stub:'.length)
    return { format: 'module', source: STUBS.get(specifier), shortCircuit: true }
  }
  return nextLoad(url, context)
}
