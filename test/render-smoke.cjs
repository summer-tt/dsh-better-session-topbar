// 渲染冒烟：用桩 React / primitives 执行工厂与组件渲染体。
// 目的不是验证外观，而是让「删了代码但还有悬空引用」在提交前就炸出来：
// 真实的 primitives / React 在宿主里才有，所以这里只做最小的执行环境。
// 用法：npm test（或 node test/render-smoke.cjs）
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const file = path.join(__dirname, '..', 'lib', 'client.js')
const src = fs.readFileSync(file, 'utf8')

// 捕获模块定义（每个场景重新调用一次 factory，拿到独立的一份闭包状态）
let definition = null
const win = { __ModuleLoader__: { load: (def) => { definition = def } } }
new Function('window', src)(win)
if (!definition || typeof definition.factory !== 'function') throw new Error('factory not captured')

const ReactStub = {
  createElement: (type, props, ...kids) => ({ type, props: props || {}, kids }),
  Fragment: Symbol('Fragment'),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useRef: (init) => ({ current: init }),
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useEffect: () => {},
  useLayoutEffect: () => {},
  useSyncExternalStore: (sub, get) => get(),
  useReducer: (reducer, init) => [init, () => {}],
}

function boot({ withMenus, withData, language = 'zh', narrowMode = 'crumb' }) {
  const primitives = new Proxy({}, { get: () => (props) => ({ type: 'stub', props }) })
  const modules = {
    react: ReactStub,
    'react-dom': { createPortal: (el) => el },
    // 两种 specifier 都备着：0.2.3 起官方口径是 `/client`（包根让给 Host 半），
    // 老内核只有包根 —— stub 跟着认两遍，插件写哪一种都能在这里跑起来。
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
    '@deepseek-ai/dsh-client-ui-primitives/client': primitives,
  }
  const exportsObj = definition.factory((name) => {
    if (name in modules) return modules[name]
    throw new Error('unexpected require: ' + name)
  })

  const menuCalls = { open: [], close: 0 }
  const contextMenus = {
    active: { getSnapshot: () => null },
    open: (target, point) => { menuCalls.open.push({ target, point }) },
    close: () => { menuCalls.close += 1 },
  }
  const byId = withData
    ? { s1: { id: 's1', displayTitle: 'Session One', origin: 'user', updatedAt: Date.UTC(2026, 10, 5) } }
    : {}
  const list = {
    items: withData
      ? [{ workspaceId: 'w1', title: 'Workspace One', path: 'E:/tmp/w1', sessionIds: ['s1'], createdAt: new Date().toISOString() }]
      : [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    byId,
  }
  const registered = []
  const slots = {
    register: (options, Comp) => { registered.push({ options, Comp }); return () => {} },
    inject: (key, cb) => { cb(); return () => {} },
    entries: () => [],
    subscribe: () => () => {},
  }
  const dictionaries = new Map()
  const locale = {
    register: (name, texts) => { dictionaries.set(name, texts[language]) },
    subscribe: () => () => {},
    bind: (name) => (key, params) => (dictionaries.get(name)?.[key] ?? key)
      .replace(/\{(\w+)\}/g, (token, field) => params?.[field] ?? token),
  }
  const opened = []
  const shortcuts = { invoke: () => {}, catalog: { subscribe: () => () => {}, getSnapshot: () => [] } }
  const configForms = {
    get: () => ({
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', writable: true, value: { narrowMode, probeLog: false } }),
      set: async () => true,
    }),
  }
  const services = {
    slots,
    workspaces: {},
    uiWorkspace: {
      pickDirectory: async () => null,
      openWorkspace: async (id) => { opened.push(['workspace', id]) },
      openSession: (id) => { opened.push(['session', id]) },
    },
    locale,
    shortcuts,
    configForms,
    contextMenus: withMenus ? contextMenus : undefined,
  }
  // 官方客户端插件直接读 ctx.<service>（硬依赖由 cordis inject 保证），
  // 这里把服务摊到 ctx 上，和真实运行期一致。
  const ctx = {
    ...services,
    effect: (fn) => { const c = fn(); return typeof c === 'function' ? c : () => {} },
    inject: (names, cb) => { cb(ctx); return () => {} },
  }
  exportsObj.apply(ctx)
  return { registered, list, menuCalls, opened }
}

// 找到返回树里所有「列表」元素（props.items 是数组的 BstList）
function collectLists(node, out = []) {
  if (node === null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const kid of node) collectLists(kid, out)
    return out
  }
  if (node.props && Array.isArray(node.props.items)) out.push(node)
  if (Array.isArray(node.kids)) {
    for (const kid of node.kids) collectLists(kid, out)
  }
  return out
}

function renderCrumb(registered, list, extraProps) {
  const crumb = registered.find((r) => r.options && r.options.name === 'conversation.session.header.actions')
  if (!crumb) throw new Error('breadcrumb slot not registered')
  const props = {
    sessionId: 's1',
    useWorkspaces: (sel) => sel(list),
    useSessions: (sel) => sel({ byId: list.byId, projectionsBySession: {} }),
    ...(extraProps || {}),
  }
  const tree = crumb.Comp(props)
  if (!tree || typeof tree !== 'object') throw new Error('breadcrumb returned nothing')
  return tree
}

// 0.2.2-rc.3 的根 prop：useContextMenu() → { getTriggerProps(target, handlers) }。
// 这里按官方实现返回一组可识别的 props，用来断言插件确实走了原生绑定。
function nativeTriggers() {
  const calls = []
  return {
    calls,
    useContextMenu: () => ({
      getTriggerProps: (target, handlers = {}) => {
        calls.push({ target, handlers })
        return {
          ...handlers,
          'data-native-trigger': target && target.kind ? target.kind : 'unknown',
          tabIndex: handlers.tabIndex === undefined ? 0 : handlers.tabIndex,
          onContextMenu: () => {},
          onKeyDown: () => {},
        }
      },
    }),
  }
}

function itemsOf(lists, firstId) {
  const found = lists.find((l) => l.props.items.some((it) => it && it.id === firstId))
  if (!found) throw new Error('dropdown not found: ' + firstId)
  return found
}

// The menu follows the current Session Host even without a registered workspace.
{
  const { registered, list } = boot({ withData: true })
  list.items.push(
    { workspaceId: 'zr~abcdef01~#2~w1', title: 'Dev · Team · Project（离线）', originalTitle: 'Team · Project', path: '/dev/project', sessionIds: [] },
    { workspaceId: 'zr~abcdef01~w2', title: 'Dev · Other', originalTitle: 'Other', path: '/dev/other', sessionIds: [] },
    { workspaceId: 'zr~abcdef02~w1', title: 'Dev · Team · Project', originalTitle: 'Team · Project', path: '/other/project', sessionIds: [] },
  )
  const menu = (sessionId) => itemsOf(collectLists(renderCrumb(registered, list, { sessionId })), 'add').props.items
    .filter((row) => row.id && row.id !== 'add')
  assert.deepEqual(menu('s1').map((row) => row.label), ['Workspace One'])
  assert.deepEqual(menu('zr~abcdef01~session-remote').map((row) => [row.id, row.label]), [
    ['zr~abcdef01~#2~w1', 'Team · Project'], ['zr~abcdef01~w2', 'Other'],
  ])
  assert.deepEqual(menu('zr~abcdef03~session-remote').map((row) => row.id), ['none'])

  const iconSlot = 'better-session-topbar.workspace.icon'
  const breadcrumb = registered.find((r) => r.options.id === 'bst-breadcrumb')
  assert.equal(breadcrumb.options.children[iconSlot].kind, 'single')
  const renderSlot = (key, { sessionId, fallback }) => {
    assert.equal(key, iconSlot)
    return sessionId.startsWith('zr~') ? { type: 'host-icon', kids: [] } : fallback
  }
  const workspaceButton = (sessionId, slot) => collectType(renderCrumb(registered, list, { sessionId, renderSlot: slot }), 'button')
    .find((button) => button.props['data-bst-crumb'] === 'ws')
  const remoteSessionId = 'zr~abcdef01~session-remote'
  list.items.find((row) => row.workspaceId === 'zr~abcdef01~#2~w1').sessionIds.push(remoteSessionId)
  const remoteButton = workspaceButton(remoteSessionId)
  assert.equal(remoteButton.props.title, 'Team · Project')
  assert.equal(remoteButton.props['aria-label'], 'Team · Project')
  assert.deepEqual(collectText(remoteButton), ['Team · Project'])
  assert.equal(workspaceButton('s1').props.title, 'Workspace One')
  assert.equal(collectType(workspaceButton(remoteSessionId, renderSlot), 'host-icon').length, 1)
  assert.equal(collectType(workspaceButton('s1', renderSlot), 'host-icon').length, 0)
}

function workspaceView({ registered, list }, sessionId, props) {
  const tree = renderCrumb(registered, list, { sessionId, ...props })
  const buttons = collectType(tree, 'button')
  const lists = collectLists(tree)
  return {
    button: buttons.find((button) => button.props['data-bst-crumb'] === 'ws'),
    buttons,
    ws: itemsOf(lists, 'add').props,
    ss: itemsOf(lists, 'new').props,
    siblings: lists[2].props,
  }
}

// Check the injected breadcrumb styles separately from menu and native panel styles.
{
  const originalDocument = globalThis.document
  const styles = []
  try {
    globalThis.document = {
      createElement: () => ({ dataset: {} }),
      head: { append: tag => styles.push(tag.textContent) },
    }
    boot({ withData: true })
  } finally {
    globalThis.document = originalDocument
  }
  const css = styles.find(style => style.includes('.bst-crumbs{'))
  const declarations = selector => css.split(selector + '{')[1].split('}')[0]
  const button = declarations('.bst-crumb-btn')
  for (const value of ['font-size:12px', 'font-weight:400', 'line-height:18px', 'min-height:28px', 'var(--dsw-alias-label-tertiary)']) {
    assert.ok(button.includes(value), value)
  }
  assert.ok(declarations('.bst-crumb-current').includes('var(--dsw-alias-label-secondary)'))
  assert.ok(declarations('.bst-sep').includes('var(--dsw-alias-label-caption)'))
  assert.ok(declarations('.bst-crumb-text').includes('text-overflow:ellipsis'))
  const menu = styles.find(style => style.includes('.bst-list{'))
  const select = menu.split('.bst-item-select{')[1].split('}')[0]
  for (const value of ['min-height:30px', 'font-size:12px', 'line-height:18px', 'font-weight:400']) {
    assert.ok(select.includes(value), value)
  }
  assert.match(menu, /\.bst-item-meta\{[^}]*font-size:11px/)
  assert.match(menu, /\[aria-current="true"\] \.bst-item-icon::before\{[^}]*width:6px;height:6px/)
  assert.match(menu, /\.bst-item-title\{[^}]*text-overflow:ellipsis/)
}

// Keep empty workspaces selectable. Count exactly the sessions in the visible list.
{
  const { registered, list } = boot({ withData: true, withMenus: true })
  list.byId.s1.updatedAt = Date.now() - 7200000
  list.byId.s1.displayTitle = '很长的会话名称'.repeat(20)
  list.byId.archived = { id: 'archived' }
  list.byId.empty = { id: 'empty', blank: true }
  list.byId.child = { id: 'child', origin: 'subagent', parentId: 's1', displayTitle: 'Child' }
  list.archivedSessionIds.push('archived')
  list.items.push({ workspaceId: 'w2', title: 'Only hidden sessions', sessionIds: ['archived', 'empty', 'missing'] })
  list.items[0].sessionIds.push('child')
  const lists = collectLists(renderCrumb(registered, list))
  const ws = itemsOf(lists, 'add')
  const ss = itemsOf(lists, 'new')
  const sub = collectLists(renderCrumb(registered, list, { sessionId: 'child' }))[2]
  assert.deepEqual(ws.props.items.filter(it => it.more).map(it => [it.id, it.meta]), [['w1', '1'], ['w2', '']])
  assert.equal(ss.props.items.find(it => it.id === 's1').meta, '2小时')
  const originalDocument = globalThis.document
  try {
    globalThis.document = { body: {} }
    for (const [component, kind, title] of [[ws, 'workspace', 'Workspace One'], [ss, 'session', list.byId.s1.displayTitle], [sub, 'subagent', 'Child']]) {
      const menu = component.type({ ...component.props, open: true })
      assert.equal(menu.props['data-bst-menu'], kind)
      const buttons = collectType(menu, 'button')
      const selected = buttons.filter(b => b.props['aria-current'])
      assert.equal(selected.length, 1)
      const spans = collectType(selected[0], 'span')
      assert.ok(spans.some(el => el.props.className === 'bst-item-icon' && el.props['aria-hidden']))
      assert.ok(spans.some(el => el.props.className === 'bst-item-title' && el.props.title === title))
      const more = buttons.filter(b => b.props.className === 'bst-item-more')
      assert.equal(more.length, component.props.items.filter(it => it.more).length)
    }
  } finally {
    globalThis.document = originalDocument
  }
}

// Keep a long, open menu below its anchor as the viewport and split pane change.
{
  const { registered, list } = boot({ withData: true })
  const ss = itemsOf(collectLists(renderCrumb(registered, list)), 'new')
  const { useLayoutEffect, useState } = ReactStub
  const { document, ResizeObserver, setTimeout, clearTimeout } = globalThis
  const effects = []
  let pos = null, resize, observe, delayedClose, closeCount = 0
  const box = { left: 380, top: 10, bottom: 38, width: 90, height: 28 }
  const anchorEl = { isConnected: true, getBoundingClientRect: () => box, closest: () => null }
  const el = { offsetWidth: 264, scrollHeight: 1100, scrollTop: 80, clientHeight: 876,
    contains: () => true, getBoundingClientRect: () => ({ top: 42 }) }
  try {
    globalThis.document = { body: {} }
    globalThis.setTimeout = fn => { delayedClose = fn; return 1 }
    globalThis.clearTimeout = () => { delayedClose = null }
    globalThis.ResizeObserver = class {
      constructor(fn) { observe = fn }
      observe() {}
      disconnect() { observe = null }
    }
    Object.assign(win, { innerWidth: 1540, innerHeight: 930,
      addEventListener(key, fn) { if (key === 'resize') resize = fn },
      removeEventListener(key, fn) { if (key === 'resize' && resize === fn) resize = null } })
    ReactStub.useState = () => [pos, next => { pos = typeof next === 'function' ? next(pos) : next }]
    ReactStub.useLayoutEffect = fn => effects.push(fn)
    const menu = ss.type({ ...ss.props, open: true, anchorEl, onClose: () => closeCount++ })
    assert.equal(menu.props.style.visibility, 'hidden')
    menu.props.ref.current = el
    const cleanup = effects[0]()
    assert.deepEqual(pos, { left: 380, top: 42, maxHeight: 876 })
    Object.assign(win, { innerWidth: 390, innerHeight: 620 })
    resize()
    assert.deepEqual(pos, { left: 114, top: 42, maxHeight: 566 })
    box.left = 50
    observe()
    assert.equal(pos.left, 50)
    assert.equal(el.scrollTop, 80)
    globalThis.document.activeElement = { matches: () => true, getBoundingClientRect: () => ({ bottom: 642 }) }
    el.clientHeight = 566
    observe()
    assert.equal(el.scrollTop, 114, 'only scroll by the 34px needed for the focused item')
    el.clientHeight = 380
    observe()
    assert.equal(el.scrollTop, 114, 'leave an already offscreen item alone')
    globalThis.document.activeElement = { matches: () => false, getBoundingClientRect: () => ({ bottom: 400 }) }
    el.clientHeight = 280
    observe()
    assert.equal(el.scrollTop, 114, 'do not follow pointer focus')
    box.width = 0
    observe()
    assert.equal(closeCount, 0)
    box.width = 28
    observe()
    assert.equal(delayedClose, null, 'keep the menu open when the folded button reappears')
    box.width = 0
    observe()
    delayedClose()
    assert.equal(closeCount, 1)
    cleanup()
    assert.equal(resize, null)
    assert.equal(observe, null)
  } finally {
    Object.assign(globalThis, { document, ResizeObserver, setTimeout, clearTimeout })
    Object.assign(ReactStub, { useLayoutEffect, useState })
    for (const key of ['innerWidth', 'innerHeight', 'addEventListener', 'removeEventListener']) delete win[key]
  }
}

// Keep both menus reachable, including when the session title is too long to fit.
{
  const app = boot({ withData: true })
  const title = '侧边对话重启后是否保留'.repeat(10)
  app.list.byId.s1.displayTitle = title
  const { useState } = ReactStub
  const states = []
  let index
  const render = () => {
    index = 0
    return workspaceView(app, 's1', { renderSlot: () => ({ type: 'host-icon' }) })
  }
  try {
    ReactStub.useState = (initial) => {
      const i = index++
      if (!(i in states)) states[i] = useState(initial)[0]
      return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
    }
    const { buttons } = render()
    assert.equal(collectType(buttons[0], 'host-icon').length, 1)
    assert.equal(buttons[1].props.title, title)
    assert.equal(buttons[1].props['aria-label'], title)
    assert.deepEqual(collectType(buttons[1], 'span').map(el => el.props.className), ['bst-crumb-text'])
    for (const button of buttons) {
      assert.equal(button.props['aria-haspopup'], 'menu')
      assert.equal(button.kids.find(el => el?.props.className === 'bst-chev').props.size, 12)
    }
    buttons[0].props.onClick()
    assert.equal(render().ws.open, true)
    buttons[1].props.onClick()
    assert.equal(render().ws.open, false)
    assert.equal(render().ss.open, true)
    buttons[1].props.onClick()
    assert.equal(render().ss.open, false)
  } finally {
    ReactStub.useState = useState
  }
}

// A reload may initially publish only the local workspace, then unrelated rows, then the owner.
{
  const app = boot({ withMenus: true, withData: true })
  const { list, opened } = app
  const root = 'zr~abcdef01~s1'
  const other = 'zr~abcdef01~s2'
  const foreign = 'zr~abcdef02~s1'
  list.items[0].title = 'general'
  list.byId[root] = { id: root, displayTitle: 'Mac Session', origin: 'user', updatedAt: 1 }
  list.byId[other] = { id: other, displayTitle: 'Other Session', origin: 'user', updatedAt: 2 }
  list.byId[foreign] = { id: foreign, displayTitle: 'Foreign Session', origin: 'user', updatedAt: 3 }
  const view = () => workspaceView(app, root, {
    renderSlot: (key, props) => ({ type: 'host-icon', props }),
  })
  const message = '工作区信息暂不可用'
  const missing = view()
  assert.equal(missing.button.props.title, message)
  assert.equal(missing.button.props['aria-label'], message)
  assert.deepEqual(collectText(missing.button), [message])
  assert.equal(collectType(missing.button, 'host-icon')[0].props.sessionId, root)
  assert.equal(missing.ws.items.find((row) => row.id === 'none').label, message)
  assert.equal(missing.ss.label, message)
  assert.deepEqual(missing.ss.items.filter((row) => !row.separator).map((row) => [row.label, row.disabled]),
    [['新会话', true], [message, true]])
  assert.equal(missing.ss.onMore, undefined)
  missing.ss.onSelect('new')
  missing.ss.onSelect('s1')
  missing.ws.onSelect('w1')
  assert.deepEqual(opened, [])

  // Even an exact session ID in a different Host's stale membership must not win.
  const alternative = 'zr~abcdef01~other'
  const owner = 'zr~abcdef01~#2~w1'
  list.items[0].sessionIds.push(root)
  list.items.push(
    { workspaceId: 'zr~abcdef02~w1', title: 'Mac', sessionIds: [root, foreign] },
    { workspaceId: alternative, title: 'Other', sessionIds: ['s1', other] },
  )
  const partial = view()
  assert.equal(partial.button.props.title, message)
  assert.equal(partial.ws.items.some((row) => row.selected), false)
  assert.equal(partial.ws.items.find((row) => row.id === alternative).meta, '1')
  partial.ws.onSelect('zr~abcdef02~w1')
  partial.ss.onSelect(other)
  partial.ss.onSelect('new')
  assert.deepEqual(opened, [])
  partial.ws.onSelect(alternative)
  assert.deepEqual(opened, [['session', other]])

  list.items.push({ workspaceId: owner, title: 'Mac · Project', originalTitle: 'Project', sessionIds: [root, 's1', foreign] })
  const ready = view()
  assert.equal(ready.button.props.title, 'Project')
  assert.deepEqual(ready.ws.items.filter((row) => row.selected).map((row) => row.id), [owner])
  assert.deepEqual(ready.ss.items.filter((row) => row.more).map((row) => row.id), [root])
  assert.equal(ready.ss.items.find((row) => row.id === 'new').disabled, false)
  ready.ss.onSelect('s1')
  ready.ss.onSelect(foreign)
  ready.ss.onSelect(root)
  ready.ss.onSelect('new')
  assert.deepEqual(opened, [['session', other], ['session', root], ['workspace', owner]])
  list.items.find((w) => w.workspaceId === alternative).sessionIds.push(root)
  const ambiguous = view()
  assert.equal(ambiguous.button.props.title, message, 'ambiguous membership must not select the first match')
  ambiguous.ss.onSelect('new')
  list.items = []
  view().ss.onSelect('new')
  assert.equal(opened.length, 3)
  list.items = [{ workspaceId: alternative, title: 'Empty', sessionIds: [] }]
  view().ws.onSelect(alternative)
  assert.deepEqual(opened.at(-1), ['workspace', alternative])
}

// The session menu, counts and workspace switch must agree, even for a pinned or renamed side chat.
for (const prefix of ['', 'zr~abcdef01~']) {
  const app = boot({ withData: false })
  const { list, opened } = app
  const main = prefix + 'main', side = prefix + 'side', child = prefix + 'child'
  const loneSide = prefix + 'lone-side'
  const mixed = prefix + 'mixed', onlySide = prefix + 'only-side'
  list.byId[main] = { id: main, origin: 'user', displayTitle: 'Side conversation', updatedAt: 1 }
  list.byId[child] = { id: child, origin: 'subagent', parentId: main, updatedAt: 2 }
  list.byId[side] = { id: side, origin: 'side', parentId: main, displayTitle: 'Renamed', updatedAt: 3 }
  list.byId[loneSide] = { id: loneSide, origin: 'side', parentId: prefix + 'missing', updatedAt: 4 }
  list.pinnedSessionIds.push(side)
  list.items.push(
    { workspaceId: mixed, title: 'Mixed', sessionIds: [side, child, main] },
    { workspaceId: onlySide, title: 'Side only', sessionIds: [loneSide] },
  )
  const { ws, ss } = workspaceView(app, main)
  assert.deepEqual(ss.items.filter(row => row.more).map(row => row.id), [main])
  assert.equal(ws.items.find(row => row.id === mixed).meta, '1')
  assert.equal(ws.items.find(row => row.id === onlySide).meta, '')
  ss.onSelect(side)
  ws.onSelect(onlySide)
  assert.deepEqual(opened, [['workspace', onlySide]])

  const empty = workspaceView(app, loneSide)
  assert.deepEqual(empty.ss.items.filter(row => !row.separator).map(row => [row.id, row.disabled]),
    [['new', false], ['none', true]])
  empty.ws.onSelect(mixed)
  assert.deepEqual(opened.at(-1), ['session', main])
}

// When every entry is disabled, focus the menu so its label is announced and Tab closes it.
{
  const app = boot({ withData: true })
  const lists = collectLists(renderCrumb(app.registered, app.list, { sessionId: 'zr~abcdef01~lost' }))
  const ss = itemsOf(lists, 'new')
  const { useState, useLayoutEffect } = ReactStub
  const originalDocument = globalThis.document
  const effects = []
  let closed = false
  let focused = false
  try {
    globalThis.document = { body: { nodeType: 1 }, activeElement: null }
    ReactStub.useState = () => [{ left: 0, top: 0 }, () => {}]
    ReactStub.useLayoutEffect = (fn) => effects.push(fn)
    const menu = ss.type({ ...ss.props, open: true, onEscape: () => { closed = true } })
    assert.equal(menu.props.tabIndex, -1)
    assert.equal(menu.props['aria-label'], '工作区信息暂不可用')
    assert.ok(collectType(menu, 'button').every((b) => b.props.disabled))
    menu.props.ref.current = { querySelector: () => null, focus: () => { focused = true } }
    for (const effect of effects) effect()
    assert.ok(focused)
    menu.props.onKeyDown({ key: 'Tab', preventDefault() {} })
    assert.ok(closed)
  } finally {
    Object.assign(ReactStub, { useState, useLayoutEffect })
    globalThis.document = originalDocument
  }
}

// A subagent follows its root, even if an unrelated workspace lists the child itself.
{
  const app = boot({ withData: true })
  const { list, opened } = app
  const root = 'zr~abcd1234~root'
  const child = 'zr~abcd1234~child'
  const sibling = 'zr~abcd1234~sibling'
  list.byId[root] = { id: root, origin: 'user', displayTitle: 'Root' }
  list.byId[child] = { id: child, origin: 'subagent', parentId: root, displayTitle: 'Child' }
  list.byId[sibling] = { id: sibling, origin: 'subagent', parentId: root, displayTitle: 'Sibling' }
  list.items.push(
    { workspaceId: 'zr~abcd1234~wrong', title: 'Other', sessionIds: [child] },
    { workspaceId: 'zr~abcd1234~right', title: 'Root workspace', sessionIds: [root] },
  )
  const childTree = renderCrumb(app.registered, list, { sessionId: child })
  const separators = collectType(childTree, 'span').filter(el => el.props.className === 'bst-sep')
  assert.equal(separators.length, 2)
  assert.ok(separators.every(el => el.props['aria-hidden'] && !el.kids.length))
  assert.deepEqual(separators.map(el => el.props['data-bst-sep-first']), ['', undefined])
  const childButton = collectType(childTree, 'button').find(el => el.props['data-bst-crumb'] === child)
  assert.ok(collectType(childButton, 'span').some(el => el.props.className === 'bst-crumb-icon'))
  assert.equal(workspaceView(app, child).button.props.title, 'Root workspace')
  list.items.pop()
  const detached = workspaceView(app, child)
  assert.equal(detached.button.props.title, '工作区信息暂不可用')
  detached.buttons.find((b) => b.props['data-bst-crumb'] === root).props.onClick()
  assert.ok(detached.siblings.items.some((row) => row.id === sibling))
  detached.siblings.onSelect(sibling)
  assert.deepEqual(opened, [['session', root], ['session', sibling]])
  delete list.byId[root]
  assert.equal(workspaceView(app, child).button.props.title, '工作区信息暂不可用')
  list.byId[child].parentId = 's1'
  assert.equal(workspaceView(app, child).button.props.title, '工作区信息暂不可用')
}

// An unselected local session can use the most recent local workspace, never a remote one.
{
  const app = boot({ withData: true, language: 'en' })
  const { list, opened } = app
  list.items.unshift({ workspaceId: 'zr~12345678~w1', title: 'Remote', sessionIds: ['s1'], createdAt: '2099-01-01' })
  list.items.push({ workspaceId: 'w2', title: 'Recent Local', sessionIds: [], createdAt: '2030-01-01' })
  const local = workspaceView(app, 's1')
  assert.equal(local.button.props.title, 'Workspace One')
  local.ss.onSelect('new')
  const blank = workspaceView(app, undefined)
  assert.equal(blank.button.props.title, 'Recent Local')
  blank.ss.onSelect('new')
  assert.deepEqual(opened, [['workspace', 'w1'], ['workspace', 'w2']])
  for (const id of ['missing', 'zr~12345678~missing']) {
    const lost = workspaceView(app, id)
    assert.equal(lost.button.props.title, 'Workspace information temporarily unavailable')
    lost.ss.onSelect('new')
  }
  assert.equal(opened.length, 2)
  list.items = []
  assert.equal(workspaceView(app, undefined).button.props.title, 'No workspace')
}

// 找返回树里指定 type 的元素（用于设置页的求星提示行）
function collectType(node, type, out = []) {
  if (node === null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const kid of node) collectType(kid, type, out)
    return out
  }
  if (node.type === type) out.push(node)
  if (Array.isArray(node.kids)) {
    for (const kid of node.kids) collectType(kid, type, out)
  }
  return out
}

// 收集返回树里的文本节点（断言求星提示确实带文案）
function collectText(node, out = []) {
  if (typeof node === 'string') {
    if (node.trim() !== '') out.push(node)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const kid of node) collectText(kid, out)
    return out
  }
  if (Array.isArray(node.kids)) {
    for (const kid of node.kids) collectText(kid, out)
  }
  return out
}

// ---- 语言字典一致性（工程门：键集、值非空、页面覆盖、meta 文件） ----------------
function dictEntries(source, name) {
  const start = source.indexOf('const ' + name + ' = {')
  if (start < 0) throw new Error('dictionary not found: ' + name)
  const end = source.indexOf('\n    }', start)
  if (end < 0) throw new Error('dictionary not terminated: ' + name)
  const block = source.slice(start, end)
  return [...block.matchAll(/'([\w.]+)':\s*(?:'([^']*)'|"([^"]*)")/g)]
    .map((m) => ({ key: m[1], value: m[2] !== undefined ? m[2] : m[3] }))
}
function dictKeys(source, name) {
  return new Set(dictEntries(source, name).map((entry) => entry.key))
}

const sameKeys = (a, b) => a.size === b.size && [...a].every((key) => b.has(key))
{
  const languages = ['BST_ZH', 'BST_EN', 'BST_JA', 'BST_DE', 'BST_ES', 'BST_FR', 'BST_PT', 'BST_RU']
  const zh = dictKeys(src, 'BST_ZH')
  const en = dictKeys(src, 'BST_EN')
  if (!sameKeys(zh, en)) throw new Error('BST_ZH / BST_EN key sets diverge')
  // 设置页引用的每一个 settings.* 键都必须在 zh/en 里存在
  const pageKeys = new Set([...src.matchAll(/'(settings\.[A-Za-z]+)'/g)].map((m) => m[1]))
  for (const key of pageKeys) {
    if (!zh.has(key)) throw new Error('settings page key missing from BST_ZH: ' + key)
  }
  // 8 本字典键集完全一致（官方包的约定：每种语言同一套键）
  for (const name of languages.slice(2)) {
    if (!sameKeys(dictKeys(src, name), zh)) {
      throw new Error(name + ' must carry the same key set as BST_ZH')
    }
  }
  // 任何一本字典都不允许空值；en 字典不得含 CJK（官方约定）
  for (const name of languages) {
    for (const entry of dictEntries(src, name)) {
      if (entry.value.trim() === '') throw new Error(name + ' has an empty value: ' + entry.key)
    }
  }
  const enText = dictEntries(src, 'BST_EN').map((entry) => entry.value).join('\n')
  if (/[\u3400-\u9fff]/.test(enText)) throw new Error('BST_EN must not contain CJK')
  // 每种语言的包 meta（插件列表/详情页标题与描述）都要存在且非空
  const locales = ['zh', 'en', 'ja', 'de', 'es', 'fr', 'pt', 'ru']
  let enMeta = null
  for (const lang of locales) {
    const file = path.join(__dirname, '..', 'locale', lang + '.json')
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!meta.meta || typeof meta.meta.title !== 'string' || meta.meta.title.trim() === '') {
      throw new Error('locale meta title missing: ' + lang)
    }
    if (typeof meta.meta.description !== 'string' || meta.meta.description.trim() === '') {
      throw new Error('locale meta description missing: ' + lang)
    }
    if (lang === 'en') enMeta = meta
  }
  if (/[\u3400-\u9fff]/.test(enMeta.meta.title + enMeta.meta.description)) {
    throw new Error('en locale meta must not contain CJK')
  }
}

// ---- 场景一：宿主有 contextMenus → 行尾「⋯」挂上原生菜单目标 --------------
{
  const { registered, list } = boot({ withMenus: true, withData: true })
  const settings = registered.find((r) => r.options && r.options.name === 'plugins.row.config')
  if (!settings) throw new Error('settings slot not registered')
  const page = settings.Comp({ view: 'page' })
  const summary = settings.Comp({ view: 'summary' })
  if (!page || !summary) throw new Error('settings page returned nothing')
  // 求星行不在配置页里：它挂在官方 plugins.detail.section（见下）
  if (collectType(page, 'p').some((node) => node.props.className === 'bst-star-line')) {
    throw new Error('star line must not live inside the config page')
  }
  const detail = registered.find((r) => r.options && r.options.name === 'plugins.detail.section')
  if (!detail) throw new Error('detail section not registered')
  if (detail.options.id !== 'bst-star') throw new Error('star section id changed')
  if (!(typeof detail.options.order === 'number' && detail.options.order < 90)) {
    throw new Error('star section must sort before the market source row (order 90)')
  }
  const detailOurs = detail.Comp({ subject: { kind: 'row', pkg: { name: 'dsh-better-session-topbar' }, row: { rowId: 'x' } } })
  const starLine = detailOurs && collectType(detailOurs, 'p').find((node) => node.props.className === 'bst-star-line')
  if (!starLine) throw new Error('star section lost the star line')
  if (collectText(starLine).join(' ').trim() === '') throw new Error('star line has no text')
  if (starLine.props['data-bst-star'] !== 'detail') throw new Error('star line lost its detail marker')
  for (const subject of [{ kind: 'bundle', pkg: { name: 'other-plugin' } }, { kind: 'item', id: 'x' }, undefined]) {
    if (detail.Comp({ subject }) !== null) throw new Error('star section must filter by subject.pkg.name')
  }
  const lists = collectLists(renderCrumb(registered, list))
  const ws = itemsOf(lists, 'add')
  const ss = itemsOf(lists, 'new')
  if (typeof ws.props.onMore !== 'function' || typeof ss.props.onMore !== 'function') {
    throw new Error('onMore not wired while contextMenus is available')
  }
  const wsRow = ws.props.items.find((it) => it && it.id === 'w1')
  const ssRow = ss.props.items.find((it) => it && it.id === 's1')
  if (!wsRow || !wsRow.more || wsRow.more.kind !== 'workspace' || wsRow.more.value.workspaceId !== 'w1') {
    throw new Error('workspace row lost its native menu target')
  }
  if (!ssRow || !ssRow.more || ssRow.more.kind !== 'session' || ssRow.more.value.sessionId !== 's1') {
    throw new Error('session row lost its native menu target')
  }
  for (const it of [...ws.props.items, ...ss.props.items]) {
    if (it && it.actions !== undefined) throw new Error('self-built menu actions still present')
  }
}

// ---- 场景三：rc.3 的根 prop useContextMenu → 「⋯」与行都挂原生触发绑定 --------
{
  const { registered, list } = boot({ withMenus: true, withData: true })
  const native = nativeTriggers()
  const tree = renderCrumb(registered, list, { useContextMenu: native.useContextMenu })
  const lists = collectLists(tree)
  const ws = itemsOf(lists, 'add')
  const ss = itemsOf(lists, 'new')
  // ① 接线：组件把根 prop 的 getTriggerProps 传给了两个下拉
  if (typeof ws.props.triggerProps !== 'function' || typeof ss.props.triggerProps !== 'function') {
    throw new Error('native getTriggerProps not forwarded to the dropdowns')
  }
  // ② 行为：真的渲染一次列表，断言「⋯」与行都用了原生绑定。
  //    BstList 用 useState 存定位结果，桩里把 null 换成坐标让它进入渲染分支。
  const originalUseState = ReactStub.useState
  ReactStub.useState = (init) => [init === null ? { left: 0, top: 0 } : init, () => {}]
  let listNode = null
  const originalDocument = globalThis.document
  globalThis.document = { body: { nodeType: 1 } }
  try {
    listNode = ws.type({ ...ws.props, open: true })
  } finally {
    ReactStub.useState = originalUseState
    globalThis.document = originalDocument
  }
  if (!listNode) throw new Error('dropdown did not render for the native-trigger check')
  if (native.calls.length === 0) throw new Error('native getTriggerProps never used')
  const targets = native.calls.map((call) => call.target && call.target.kind)
  if (!targets.includes('workspace')) throw new Error('native trigger not bound to the workspace target')
  const rowCall = native.calls.find((call) => call.handlers && call.handlers.tabIndex === -1)
  if (!rowCall) throw new Error('row lost its tabIndex -1 on the native trigger')
  const buttons = collectType(listNode, 'button').filter((node) => node.props.className === 'bst-item-more')
  if (buttons.length === 0) throw new Error('more button missing under the native path')
  for (const button of buttons) {
    if (button.props['data-native-trigger'] === undefined) {
      throw new Error('more button did not take the native trigger props')
    }
    if (typeof button.props.onClick !== 'function') throw new Error('native trigger dropped our onClick')
    if (typeof button.props.onKeyDown !== 'function') throw new Error('native trigger lost onKeyDown (Shift+F10)')
    if (button.props['aria-haspopup'] !== 'menu') throw new Error('more button lost aria-haspopup')
  }
}

// ---- 场景二：老内核没有 contextMenus → 不渲染「更多」（不留死按钮） --------
{
  const { registered, list } = boot({ withMenus: false, withData: true })
  const lists = collectLists(renderCrumb(registered, list))
  const ws = itemsOf(lists, 'add')
  const ss = itemsOf(lists, 'new')
  if (ws.props.onMore !== undefined || ss.props.onMore !== undefined) {
    throw new Error('onMore should be undefined without contextMenus')
  }
}

assert.ok(!src.includes('\r\n'), 'lib/client.js must use LF line endings (see docs/experience/08)')

// Check both legacy header controls and the RC2 Session panel layout.
for (const [modern, narrowMode] of [[false, 'crumb'], [true, 'crumb'], [true, 'title']]) {
  const { registered, list } = boot({ withMenus: true, withData: true, narrowMode })
  let insertions = 0
  let headerScans = 0
  let documentScans = 0
  let measurements = 0
  const node = (width, textContent = '') => ({
    nodeType: 1,
    clientWidth: width,
    scrollWidth: width,
    getBoundingClientRect: () => ({ left: 0, right: width, width, top: 0, bottom: 28, height: 28 }),
    dataset: {},
    textContent,
    childElementCount: 0,
    hasAttribute(name) { return name === 'data-bst-chip-count' && this.dataset.bstChipCount !== undefined },
  })
  const button = (label) => {
    const icon = node(14)
    const text = node(80, label)
    text.firstChild = { nodeType: 3, nodeValue: label }
    const children = [icon, text]
    const trackSibling = (child) => Object.defineProperty(child, 'nextSibling', {
      get: () => children[children.indexOf(child) + 1] ?? null,
    })
    children.forEach(trackSibling)
    return {
      ...node(120),
      children,
      get firstChild() { return children[0] },
      isConnected: true,
      matches: (selector) => selector === 'button',
      classList: { contains: () => false },
      getAttribute: (name) => name === 'aria-label' ? label : null,
      querySelector: (selector) => children.find((child) => child.hasAttribute(selector.slice(1, -1))) ?? null,
      insertBefore(child, anchor) {
        insertions += 1
        if (child === anchor) return child
        const from = children.indexOf(child)
        if (from === -1) trackSibling(child)
        else children.splice(from, 1)
        children.splice(anchor === null ? children.length : children.indexOf(anchor), 0, child)
        return child
      },
    }
  }
  const sub = button('3 subagents')
  const team = button('Agent team')
  const jobs = button('2 background jobs')
  const buttons = [sub, team]
  let dialogs = []
  const header = Object.assign(node(900), {
    style: {},
    querySelectorAll(selector) {
      headerScans += 1
      // In rc.1 only the team trigger is a dialog button. The subagent trigger is a tree.
      if (selector === 'button[aria-haspopup="dialog"]') return [team, ...dialogs]
      if (selector === 'button[aria-haspopup="dialog"]:not([data-team-action] button)') return dialogs
      if (selector === '[data-team-action] button') return [team]
      if (selector === 'button[aria-label]') return buttons
      return []
    },
  })
  const style = new Map()
  const crumb = Object.assign(node(500), {
    parentElement: header,
    nextElementSibling: sub,
    closest: (selector) => selector === 'header' ? header : null,
    querySelectorAll: () => { measurements += 1; return [] },
    style: { getPropertyValue: (key) => style.get(key) ?? '', setProperty: (key, value) => style.set(key, value) },
  })
  sub.nextElementSibling = null
  header.children = [crumb, sub]

  if (modern) {
    const item = { ...node(0), display: 'contents', children: [crumb], parentElement: header }
    const other = { ...node(0), display: 'contents', children: [sub, team, { ...jobs, display: 'none' }] }
    item.nextElementSibling = other
    other.nextElementSibling = null
    crumb.closest = selector => selector === 'header' ? header : selector === '[data-slot-item]' ? item : null
    crumb.parentElement = item
    crumb.nextElementSibling = null
    header.children = [item, other]
    dialogs.push(sub)
  }

  const effects = []
  const frames = new Map()
  const timers = new Map()
  let nextFrame = 0
  let resize, mutate
  const flushFrame = () => {
    for (const [id, callback] of [...frames]) {
      frames.delete(id)
      callback()
    }
  }
  const browser = {
    document: {
      createElement: () => node(0),
      querySelectorAll: (selector) => {
        if (selector === 'button[aria-label]') documentScans += 1
        return []
      },
      addEventListener() {},
      removeEventListener() {},
    },
    getComputedStyle: (element) => ({ display: element.display ?? 'flex', columnGap: '8px' }),
    requestAnimationFrame: (callback) => { frames.set(++nextFrame, callback); return nextFrame },
    cancelAnimationFrame: (id) => frames.delete(id),
    ResizeObserver: class {
      constructor(callback) { resize = callback }
      observe() {}
      disconnect() {}
    },
    MutationObserver: class {
      constructor(callback) { mutate = callback }
      observe(target) { assert.equal(target, header) }
      disconnect() {}
    },
    setInterval: (callback, ms) => { timers.set(callback, ms); return callback },
    clearInterval: (callback) => timers.delete(callback),
  }
  const originalGlobals = Object.fromEntries(Object.keys(browser).map((key) => [key, globalThis[key]]))
  const originalUseLayoutEffect = ReactStub.useLayoutEffect
  const originalUseState = ReactStub.useState
  let iconic = ''
  const cleanups = []
  try {
    ReactStub.useLayoutEffect = (effect) => effects.push(effect)
    if (modern) ReactStub.useState = init => init === ''
      ? [iconic, update => { iconic = update(iconic) }]
      : originalUseState(init)
    const members = [{ id: 's1' }, { id: 'worker', phase: 'active' }]
    const projectionsBySession = { s1: { values: { agentTeam: { members } } } }
    const tree = renderCrumb(registered, list, { useSessions: select => select({ ...list, projectionsBySession }) })
    const root = collectType(tree, 'div').find((element) => element.props.className === 'bst-crumbs')
    const setLevels = (element) => {
      if (element.props['data-bst-pair'] === undefined) delete crumb.dataset.bstPair
      else crumb.dataset.bstPair = element.props['data-bst-pair']
      const levels = collectType(element, 'button').map(({ props }) => ({
        dataset: { bstCrumb: props['data-bst-crumb'] },
        classList: { contains: name => props.className.split(' ').includes(name) },
      }))
      crumb.querySelectorAll = selector => selector === '.bst-crumb-btn' ? levels : []
    }
    if (modern) setLevels(root)
    root.props.ref.current = crumb
    Object.assign(globalThis, browser)
    win.addEventListener = () => {}
    win.removeEventListener = () => {}
    for (const effect of effects) {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }

    flushFrame()
    if (modern) {
      assert.equal(headerScans, 0, 'a dialog in a modern header is not a subagent control')
      assert.equal(insertions, 0)
      assert.equal(style.get('--bst-crumb-max'), '316px', 'two visible items consume two flex gaps')
      const resizeWithSpace = space => {
        const width = space + 2 * (120 + 8) // two adjacent controls and their gaps
        header.clientWidth = header.scrollWidth = width
        header.getBoundingClientRect = () => ({ left: 0, width, right: width })
        resize()
        flushFrame()
      }
      const checkPair = (space, collapsed) => {
        resizeWithSpace(space)
        assert.equal(crumb.dataset.bstNarrow, collapsed && narrowMode === 'title' ? 'title' : undefined)
        assert.equal(iconic, collapsed && narrowMode === 'crumb' ? 'ws s1' : '', `${narrowMode} at ${space}px`)
        if (!collapsed) {
          const workspaceMax = parseFloat(style.get('--bst-crumb-max'))
          // The workspace does not shrink. Even a very long name must leave 48px of title
          // after the dot and gaps (8.4), button padding (14), and chevron with gap (15).
          assert.ok(workspaceMax >= 74 && space - workspaceMax - 8.4 - 14 - 15 >= 48)
        }
      }
      for (const space of [300, 240, 230, 220, 175, 168, 160]) checkPair(space, false)
      checkPair(159, true)
      if (narrowMode === 'crumb') {
        const folded = collectType(renderCrumb(registered, list), 'button')
        assert.ok(folded.every(b => b.props.className.includes('bst-crumb-iconic')
          && collectType(b, 'span').some(el => el.props.className === 'bst-crumb-icon')))
      }
      // The right panel can leave the folded pair less than its natural 98.4px.
      const tightCases = [
        [100, undefined], [98, 'arrows'], [80.42, 'arrows'], [64.5, 'arrows'],
        [64, 'icons'], [50.42, 'icons'], [48, 'icons'],
        [47, 'session'], [35.42, 'session'], [20.42, 'session'],
      ]
      for (const [space, layout] of [...tightCases, ...tightCases.slice().reverse()]) {
        checkPair(space, true)
        assert.equal(crumb.dataset.bstTight, narrowMode === 'crumb' ? layout : undefined, `${space}px`)
      }
      checkPair(167, true)
      for (const space of [168, 175, 220, 230, 240, 300]) checkPair(space, false)
      checkPair(35, true)
      crumb.clientWidth = 98 // the folded element stays small while its parent grows
      checkPair(230, false)
      assert.equal(crumb.dataset.bstTight, undefined)
      for (let pass = 0; pass < 3; pass += 1) checkPair(230, false)
      assert.equal(style.get('--bst-crumb-max'), '109px')
      // A sibling disappears while the header width stays fixed.
      checkPair(150, true)
      team.display = 'none'
      mutate([{ type: 'childList', addedNodes: [], removedNodes: [team] }])
      flushFrame()
      assert.equal(iconic, '')
      assert.equal(crumb.dataset.bstNarrow, undefined)
      team.display = 'flex'
      if (narrowMode === 'title') continue

      list.byId.child = { id: 'child', origin: 'subagent', parentId: 's1', displayTitle: 'Child' }
      const childTree = renderCrumb(registered, list, { sessionId: 'child' })
      setLevels(collectType(childTree, 'div').find(el => el.props.className === 'bst-crumbs'))
      resizeWithSpace(371)
      assert.equal(iconic, '')
      resizeWithSpace(370)
      assert.equal(iconic, 'ws s1 child')
      resizeWithSpace(50)
      assert.equal(crumb.dataset.bstTight, undefined, 'two-level rules must not hide the parent control')
      resizeWithSpace(379)
      assert.equal(iconic, '')
      assert.equal(headerScans, 0)
      continue
    }
    assert.equal(team.children[2]?.textContent, '(2)', 'committed team size appears by the next frame without polling')
    assert.equal(team.dataset.bstChip, 'team', 'the legacy dialog trigger stays assigned to team')
    assert.equal(sub.dataset.bstChip, 'sub', 'the legacy tree trigger is discovered by its label')
    const count = sub.children[2]
    assert.equal(count.textContent, '(3)', 'initial measurement places the count after the label')
    const initialInsertions = insertions
    const initialScans = headerScans
    for (let pass = 0; pass < 2; pass += 1) {
      const previousMeasurements = measurements
      resize()
      flushFrame()
      assert.ok(measurements > previousMeasurements, 'resize runs another layout measurement')
      assert.equal(insertions, initialInsertions, 'a correctly placed count needs no further insertBefore')
    }
    assert.equal(headerScans, initialScans, 'ordinary measurements reuse missing chip results')
    assert.equal(documentScans, 0, 'chip lookup stays inside the header')

    assert.equal(timers.size, 0, 'team status does not poll')
    const previousMeasurements = measurements
    flushFrame()
    flushFrame()
    assert.equal(measurements, previousMeasurements, 'unchanged team status schedules no measurement')
    assert.equal(headerScans, initialScans, 'idle frames do not rescan for missing chips')

    buttons.push(jobs)
    header.children.push(jobs)
    sub.nextElementSibling = jobs
    jobs.nextElementSibling = null
    mutate([{ type: 'childList', target: header, addedNodes: [jobs], removedNodes: [] }])
    flushFrame()
    assert.equal(jobs.dataset.bstChip, 'jobs', 'a header mutation discovers the added chip')
    assert.equal(jobs.children[2].textContent, '(2)')

    // Replace the header controls and let the real observer invalidate cached hits.
    const checkSub = (labels, fallbackLabel, expected) => {
      dialogs = labels.map(button)
      const fallback = button(fallbackLabel)
      const removedNodes = buttons.splice(0, buttons.length, team, fallback, ...dialogs)
      header.children = [crumb, ...buttons]
      header.children.forEach((element, i) => { element.nextElementSibling = header.children[i + 1] ?? null })
      mutate([{ type: 'childList', target: header, addedNodes: buttons, removedNodes }])
      flushFrame()
      assert.equal(team.dataset.bstChip, 'team')
      const selected = buttons.filter((btn) => btn.dataset.bstChip === 'sub')
      assert.equal(selected.length, expected === null ? 0 : 1)
      if (expected !== null) assert.equal(selected[0], expected === 'fallback' ? fallback : dialogs[expected])
    }
    checkSub(['Unknown translation'], '3 subagents', 0)
    checkSub(['Context', '4 subagents'], '3 subagents', 1)
    checkSub(['Context', 'Settings'], '3 subagents', 'fallback')
    checkSub(['Context', 'Settings'], 'Other', null)
    checkSub([], '3 subagents', 'fallback')
  } finally {
    try {
      for (const cleanup of cleanups.reverse()) cleanup()
    } finally {
      ReactStub.useLayoutEffect = originalUseLayoutEffect
      ReactStub.useState = originalUseState
      Object.assign(globalThis, originalGlobals)
      delete win.addEventListener
      delete win.removeEventListener
    }
  }
}

console.log('smoke OK: header breadcrumb + settings rendered; native menu targets wired; chip layout checked')
