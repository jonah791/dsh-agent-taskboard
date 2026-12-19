// 压缩后的上下文重注契约：成功压缩替换上下文 ⇒ 下一 pre-step 把当前看板行重注一次；
// 失败压缩未替换上下文则不重注。对应第四批「成功压缩后再注入」缺口（2026-12-18）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'tb-reinject-'))
  const boardFile = join(dir, 'tasks.json')
  const tools = new Map()
  const handlers = new Map()
  const visibleMessages = new Map()
  const ctx = {
    plugin: () => {},
    agents: { get: () => undefined, list: () => [] },
    effect: () => {},
    tools: { register: (tool) => { tools.set(tool.name, tool) } },
    on: (name, handler) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
      return () => {}
    },
  }
  apply(ctx, { boardFile, mainSessionId: 'S1', notifyOnPost: false, sweepSeconds: 60, remindWakeup: false, staleDays: 3 })
  const emit = async (name, ...args) => {
    for (const handler of handlers.get(name) ?? []) await handler(...args)
  }
  const preStep = handlers.get('agent/pre-step')[0]
  const signal = { throwIfAborted() {} }
  const next = async () => ({ kind: 'enter', messages: [] })
  const run = async (sessionId) => {
    const visible = visibleMessages.get(sessionId) ?? []
    const decision = await preStep({
      agent: { session: { id: sessionId, deriveMessages: () => visible } },
      step: 1,
      signal,
    }, next)
    if (decision.kind === 'enter') visibleMessages.set(sessionId, [...visible, ...decision.messages])
    return decision
  }
  const count = (decision) => decision.messages.filter((m) => m.source?.kind === 'dsh-agent-taskboard').length
  return {
    dir,
    tools,
    emit,
    run,
    count,
    dropVisible: (sessionId) => { visibleMessages.delete(sessionId) },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('任务板重注：成功压缩后下一 pre-step 恰好重注一次；失败压缩不清去重键', async () => {
  const b = boot()
  try {
    const posted = await b.tools.get('taskboard_post').execute({ title: '重注夹具', type: 'short', priority: 'normal' })
    assert.match(posted.id, /^t-[0-9a-f]{8}$/)
    assert.equal(b.count(await b.run('S1')), 1, '首步注入一次看板行')
    assert.equal(b.count(await b.run('S1')), 0, '内容未变且未压缩时保持去重')

    await b.emit('session/event', { id: 'S1' }, { type: 'compaction/end', data: { error: '压缩失败' } })
    assert.equal(b.count(await b.run('S1')), 0, '失败压缩没有替换上下文，不得重注')

    await b.emit('session/event', { id: 'S2' }, { type: 'compaction/summary', data: {} })
    assert.equal(b.count(await b.run('S1')), 0, '别的会话压缩不得清本会话的去重键')

    b.dropVisible('S1') // 模拟这次成功压缩真的把旧注入替换出可见表层
    await b.emit('session/event', { id: 'S1' }, { type: 'compaction/summary', data: {} })
    assert.equal(b.count(await b.run('S1')), 1, '成功压缩后下一 pre-step 重注一次')
    assert.equal(b.count(await b.run('S1')), 0, '重注后再次去重')
  } finally {
    b.cleanup()
  }
})

test('任务板重注：压力压缩保留尾部且旧注入仍可见时不得重复重注', async () => {
  const b = boot()
  try {
    const posted = await b.tools.get('taskboard_post').execute({ title: '保留尾部夹具', type: 'short', priority: 'normal' })
    assert.match(posted.id, /^t-[0-9a-f]{8}$/)
    assert.equal(b.count(await b.run('S1')), 1, '首步注入一次看板行')
    await b.emit('session/event', { id: 'S1' }, { type: 'compaction/summary', data: {} })
    assert.equal(b.count(await b.run('S1')), 0, '旧注入仍在可见尾部，重注会造成重复一条')

    b.dropVisible('S1')
    await b.emit('session/event', { id: 'S1' }, { type: 'compaction/summary', data: {} })
    assert.equal(b.count(await b.run('S1')), 1, '旧注入已被替换出表层后必须重注')
    assert.equal(b.count(await b.run('S1')), 0, '重注后恢复去重')
  } finally {
    b.cleanup()
  }
})
