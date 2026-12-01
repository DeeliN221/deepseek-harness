import { writeFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import { ScriptedAdapter } from './scripted-adapter.ts'

const [root, marker, mode = 'wake'] = process.argv.slice(2)
if (root === undefined || marker === undefined) throw new Error('expected private root and marker')
const ctx = new Context()
await ctx.plugin(LlmRuntime)
await ctx.plugin(SessionStore)
await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
await ctx.plugin(SessionProjectionRegistry)
await ctx.plugin(SystemPrompt)
await ctx.plugin(ToolRuntime)
await ctx.plugin(NativeToolExecutor)
await ctx.plugin(AgentRegistry)
await ctx.plugin(AgentLoop, { agents: [] })
await ctx.plugin(LocalJobRegistry)
await ctx.plugin(ToolJobs, mode === 'removed' ? { completionDelivery: 'quiet' } : {})
ctx.llm.registerAdapter(['mock'], new ScriptedAdapter([]))
const id = brandString<SessionId>('callback-hard-kill')
const { agent } = await ctx.agents.create({ sessionId: id, agentOptions: { provider: 'mock', model: 'mock' } })
let release!: (value: { status: 'completed'; result: string }) => void
const jobId = ctx.jobs.start({
  kind: 'bash', label: 'hard kill fixture', owner: id,
  run: () => ({ cancel() {}, done: new Promise((resolve) => { release = resolve }) }),
})
if (mode === 'wake') {
  // wakeOwner calls this only after the receipt and wake reservation flush.
  Object.defineProperty(agent, 'resumePending', { value: () => {
    writeFileSync(marker, JSON.stringify({ phase: 'wake-flushed', jobId }))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  } })
}
release({ status: 'completed', result: 'durable hard-kill result' })
if (mode === 'removed') {
  while (!agent.session.snapshotEvents().some(event => event.type === 'job/callback-delivered')) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await ctx.jobs.removeDurably(jobId, id)
  writeFileSync(marker, JSON.stringify({ phase: 'removal-flushed', jobId }))
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
}
