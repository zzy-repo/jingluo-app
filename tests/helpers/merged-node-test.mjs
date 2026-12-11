// `node:test` 的记账壳：把 `test()` 包一层，好让合并入口知道「这个文件的用例跑完了没有」。
//
// 只做三件事，**不改任何用例语义**：
//   1. 记账的 promise 是**判定后**的（`context.passed === false` 就抛）：`test()` 自己的 promise
//      在用例失败时照样兑现，拿它当「通过」会把断言失败吞成 `ok`（门禁级缺陷，见下面 wrapTest 的注释）；
//      返回给用例文件的仍是 node:test 自己的 promise；
//   2. 用例内 `t.skip()` 与 `{ skip: … }` 都按跳过上报（跳过必须指名道姓，见 run-layer 的 NODE-SKIP）；
//   3. 用例体包一层只为拿到 `TestContext` 引用（记录跳过 + 读 `passed`/`error`），不改参数、不改返回值。
// 其余导出原样透传（`export * from 'node:test'`），所以 `import { test } from 'node:test'`
// 换成这个壳之后行为一致 —— 换壳只发生在合并批次内部（merged-entry 的 resolve hook）。
import * as realTest from 'node:test'
import { track } from './merged-tracker.mjs'

export * from 'node:test'

/** 把用例上下文包一层，只为捕获 `t.skip()` / `t.todo()`；其余属性原样透传 */
const watchSkips = (context, onSkip, onTodo) => {
  if (!context || typeof context !== 'object') return context
  return new Proxy(context, {
    get(target, property) {
      if (property === 'skip') {
        return (...args) => {
          onSkip()
          return typeof target.skip === 'function' ? target.skip(...args) : undefined
        }
      }
      if (property === 'todo') {
        return (...args) => {
          onTodo?.()
          return typeof target.todo === 'function' ? target.todo(...args) : undefined
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const wrapTest = (original) => (name, options, fn) => {
  let opts = options
  let body = fn
  if (typeof opts === 'function') { body = opts; opts = undefined }
  let skippedInside = false
  let todoInside = false
  /** 用例跑完后的 `TestContext`（node:test 的 Test 实例本身）：唯一的**真实**判定来源 */
  let context = null
  if (typeof body === 'function') {
    const originalBody = body
    body = (rawContext, ...rest) => {
      context = rawContext
      return originalBody(watchSkips(rawContext, () => { skippedInside = true }, () => { todoInside = true }), ...rest)
    }
  }
  const promise = original(name, opts, body)
  const declared = opts && typeof opts === 'object' ? opts.skip : undefined
  const declaredTodo = opts && typeof opts === 'object' ? opts.todo : undefined
  const skipOf = () => {
    if (declared !== undefined && declared !== false) return typeof declared === 'string' ? declared : ''
    return skippedInside ? '' : undefined
  }
  /**
   * 判定用 promise —— **不能拿 `test()` 自己那个 promise 兑现当通过**（门禁级缺陷的真因）：
   * Node 22 的 `test()` 返回的 promise **无论用例通过还是失败都兑现**（兑现值 undefined），
   * 断言失败只体现在 `TestContext.passed === false` / `.error` 与进程退出码上。旧写法
   * `track(promise)` 于是把每条用例都报成 pass（`ok N`），批次 PASS、单跑 not ok。
   * 这里改成：等用例落定后读 `context.passed`，失败就抛出来让 tracker 记一条 fail。
   * `passed` 覆盖面 = 用例体抛错 / 异步拒绝 / `t.plan()` 数量不符 / 子用例失败（`1 subtest failed`）。
   * **钩子（before|after|beforeEach|afterEach）不在此列**：钩子抛错记在 node:test 的**文件级根节点**上，
   * 用例自己的 `passed` 仍是 `undefined`（实测 Node 22.23：`test.before(() => { throw … })` 的用例体照样
   * `ok`），靠 `passed` 判定会把整文件报成 PASS —— #67 的残余漏报。钩子由下面的 guardHook 单独接住。
   * todo（预期失败）不算红：node:test 自己也不把它算失败。
   */
  const verdict = Promise.resolve(promise).then(() => {
    if (declaredTodo || todoInside) return
    if (context && context.todo === true) return
    if (context && context.passed === false) throw context.error ?? new Error(`用例失败：${name}`)
  })
  track(verdict, { name: String(name), skipOf })
  // 返回给用例文件的仍是 node:test 自己的 promise（不改语义，调用方 `await test(...)` 照旧）
  return promise
}

const wrapped = wrapTest(realTest.test)
// `test.after(...)` / `test.before(...)` / `test.skip(...)` 这类「挂在 test 函数上的工具」要原样带过来，
// 否则用例报 `test.after is not a function`（实测 api-request-timeout）。
for (const key of Object.keys(realTest.test)) {
  if (key in wrapped) continue
  const value = realTest.test[key]
  wrapped[key] = typeof value === 'function' ? value.bind(realTest.test) : value
}

/**
 * 钩子失败也是**用例级失败**，但它的归属是 node:test 的文件级根节点，不是某条用例的 TestContext：
 * 实测（Node 22.23）`test.before(() => { throw new Error('x') })` 之后，用例体照样 `ok`、
 * `context.passed === undefined`，合并批次于是把整个文件报成 PASS（#67 的残余漏报）。
 * 更坏的是级联：根节点红了之后，同批**后续文件**的 `t.plan()` 不符也会被吞成 PASS
 * （实测「e 的 before 抛错 → f 的 plan 不符」f 报 `ok`/PASS）。
 *
 * 所以这里把错误**接住并记一条 fail**，不再抛回 node:test：
 *   · 文件结局由本文件自己的 fail 计数给出（不依赖根节点）；
 *   · 根节点保持干净，不会把同批后续文件的判定带偏；
 *   · 钩子的入参/返回值/异步语义不变（node:test 本来就会 await 钩子，只是多了一层 try）。
 * 不用 `test.before` 走原函数的另一种选择是「保留抛错、另读退出码」——但退出码在本独立运行模式下
 * 是根节点收尾时才落的，文件边界上读不到（实测 `process.exitCode === undefined`）。
 */
const guardHook = (original, hookName) => (fn) => {
  if (typeof fn !== 'function') return original(fn)
  return original(async (...args) => {
    try {
      return await fn(...args)
    } catch (error) {
      track(Promise.reject(error), { name: `${hookName} 钩子：${error?.message ?? error}` })
    }
  })
}
for (const hookName of ['before', 'after', 'beforeEach', 'afterEach']) {
  if (typeof realTest.test[hookName] !== 'function') continue
  wrapped[hookName] = guardHook(realTest.test[hookName].bind(realTest.test), hookName)
}

export const test = wrapped
export const it = wrapped
export default wrapped
