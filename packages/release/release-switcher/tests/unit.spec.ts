import { describe, expect, it } from 'vitest'
import { assertPinned, readPin, rewriteUnit } from '../src/unit.ts'

/** A unit shaped like the one work actually runs, including its comments. */
const UNIT = `[Unit]
Description=DeepSeek Harness Web UI
After=network-online.target
ConditionPathExists=/home/zzl/.local/share/dsh/0.2.18-28c0ecb3/dsh-launch

[Service]
Type=simple
WorkingDirectory=%h/projects
Environment=DSH_BIN=/home/zzl/.local/share/dsh/0.2.18-28c0ecb3/dsh-launch
Environment=DSH_CLIENT_DEFERRED=-dsh-plantuml
ExecStart=%h/.dsh/bin/dsh-web --host 127.0.0.1 --port 3080

[Install]
WantedBy=default.target
`

describe('readPin', () => {
  it('reads the launcher the unit pins and the path it requires', () => {
    expect(readPin(UNIT)).toEqual({
      binPath: '/home/zzl/.local/share/dsh/0.2.18-28c0ecb3/dsh-launch',
      conditionPath: '/home/zzl/.local/share/dsh/0.2.18-28c0ecb3/dsh-launch',
    })
  })

  it('reads a quoted assignment, which systemd accepts and a hand edit easily introduces', () => {
    const quoted = '[Unit]\nConditionPathExists=/old/dsh-launch\n[Service]\nEnvironment="DSH_BIN=/old/dsh-launch"\n'
    expect(readPin(quoted)).toEqual({ binPath: '/old/dsh-launch', conditionPath: '/old/dsh-launch' })
  })

  it('rewrites a quoted assignment without leaving the quotes unbalanced', () => {
    const quoted = '[Unit]\nConditionPathExists=/old/dsh-launch\n[Service]\nEnvironment="DSH_BIN=/old/dsh-launch"\n'
    expect(rewriteUnit(quoted, { binPath: '/new/dsh-launch', conditionPath: '/new/dsh-launch' }))
      .toContain('Environment="DSH_BIN=/new/dsh-launch"')
  })

  it('refuses a unit that pins no launcher', () => {
    expect(() => readPin('[Service]\nExecStart=/bin/true\n')).toThrow(/no DSH_BIN/)
  })

  it('refuses a unit whose start condition would outlive the switch', () => {
    expect(() => readPin('[Service]\nEnvironment=DSH_BIN=/x/dsh-launch\n')).toThrow(/no ConditionPathExists/)
  })
})

describe('rewriteUnit', () => {
  it('repoints both directives at the new set and leaves everything else alone', () => {
    const next = rewriteUnit(UNIT, {
      binPath: '/home/zzl/.local/share/dsh/release-sets/s2/dsh-launch',
      conditionPath: '/home/zzl/.local/share/dsh/release-sets/s2/dsh-launch',
    })
    expect(next).toContain('ConditionPathExists=/home/zzl/.local/share/dsh/release-sets/s2/dsh-launch')
    expect(next).toContain('Environment=DSH_BIN=/home/zzl/.local/share/dsh/release-sets/s2/dsh-launch')
    expect(next).toContain('Environment=DSH_CLIENT_DEFERRED=-dsh-plantuml')
    expect(next).toContain('ExecStart=%h/.dsh/bin/dsh-web --host 127.0.0.1 --port 3080')
    expect(next).toContain('Description=DeepSeek Harness Web UI')
    expect(next).not.toContain('0.2.18-28c0ecb3')
  })

  it('preserves the trailing newline, so the file stays describable by diff', () => {
    const next = rewriteUnit(UNIT, { binPath: '/a/dsh-launch', conditionPath: '/a/dsh-launch' })
    expect(next.endsWith('\n')).toBe(true)
    expect(next.split('\n')).toHaveLength(UNIT.split('\n').length)
  })

  it('does not add a trailing newline the original did not have', () => {
    const trimmed = UNIT.trimEnd()
    expect(rewriteUnit(trimmed, { binPath: '/a/x', conditionPath: '/a/x' }).endsWith('\n')).toBe(false)
  })

  it('rewrites only the DSH_BIN token on a shared Environment line', () => {
    const shared = '[Unit]\nConditionPathExists=/old/dsh-launch\n[Service]\nEnvironment=DSH_BIN=/old/dsh-launch KEEP=1\n'
    const next = rewriteUnit(shared, { binPath: '/new/dsh-launch', conditionPath: '/new/dsh-launch' })
    expect(next).toContain('Environment=DSH_BIN=/new/dsh-launch KEEP=1')
  })

  it('produces a unit that reads back as the requested pin', () => {
    const pin = { binPath: '/s3/dsh-launch', conditionPath: '/s3' }
    expect(() => { assertPinned(rewriteUnit(UNIT, pin), pin) }).not.toThrow()
  })
})

describe('assertPinned', () => {
  it('names the directive that disagrees after a write', () => {
    expect(() => { assertPinned(UNIT, { binPath: '/other/dsh-launch', conditionPath: '/other/dsh-launch' }) })
      .toThrow(/unit starts .*0\.2\.18-28c0ecb3\/dsh-launch, expected \/other\/dsh-launch/)
  })
})
