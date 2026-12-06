/** Pinning a systemd user unit at one release set. @module @deepseek-ai/dsh-release-switcher/unit */

/** The two directives that decide which build the unit starts. */
export interface UnitPin {
  /** Absolute path of the launcher inside the set this unit should run. */
  readonly binPath: string
  /** Path the unit refuses to start without; kept equal to the launcher's set root. */
  readonly conditionPath: string
}

/** Matches `DSH_BIN=` inside an `Environment=` line, with or without quotes. */
const BIN_ASSIGNMENT = /DSH_BIN=(?:"([^"]*)"|([^\s"]*))/u

/** Matches a `ConditionPathExists=` directive line. */
const CONDITION_LINE = /^(\s*ConditionPathExists=)(.*)$/u

/** Matches an `Environment=` directive line. */
const ENVIRONMENT_LINE = /^\s*Environment=/u

/**
 * Read the pin a unit currently carries.
 * @param text - whole unit file.
 * @returns the launcher path and the start condition.
 * @throws Error when either directive is absent: a unit without both cannot be switched safely.
 */
export function readPin(text: string): UnitPin {
  let binPath: string | undefined
  let conditionPath: string | undefined
  for (const line of text.split('\n')) {
    const condition = CONDITION_LINE.exec(line)
    if (condition !== null) {
      conditionPath = (condition[2] as string).trim()
      continue
    }
    if (ENVIRONMENT_LINE.test(line)) {
      const assignment = BIN_ASSIGNMENT.exec(line)
      if (assignment !== null) {
        binPath = (assignment[1] ?? assignment[2] ?? '').trim()
      }
    }
  }
  if (binPath === undefined || binPath === '') throw new Error('unit sets no DSH_BIN; refusing to switch it')
  if (conditionPath === undefined || conditionPath === '') throw new Error('unit sets no ConditionPathExists; refusing to switch it')
  return { binPath, conditionPath }
}

/**
 * Rewrite a unit so it starts the given set, leaving every other directive alone.
 *
 * The unit is the only place that decides which build runs, so this replaces
 * exactly the two directives that pin it and refuses a unit missing either one:
 * a start condition left pointing at an old set is what makes a service fail to
 * start at all once that directory is removed.
 * @param text - whole unit file.
 * @param pin - launcher path and start condition the unit should carry.
 * @returns the rewritten unit, with the original line endings and trailing newline preserved.
 * @throws Error when the unit carries neither directive to rewrite.
 */
export function rewriteUnit(text: string, pin: UnitPin): string {
  readPin(text)
  const endsWithNewline = text.endsWith('\n')
  const lines = (endsWithNewline ? text.slice(0, -1) : text).split('\n')
  let sawCondition = false
  let sawBin = false
  const rewritten = lines.map((line) => {
    const condition = CONDITION_LINE.exec(line)
    if (condition !== null) {
      sawCondition = true
      return `${condition[1] as string}${pin.conditionPath}`
    }
    if (ENVIRONMENT_LINE.test(line) && BIN_ASSIGNMENT.test(line)) {
      sawBin = true
      return line.replace(BIN_ASSIGNMENT, `DSH_BIN=${pin.binPath}`)
    }
    return line
  })
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- control-flow analysis misses the flags set inside the map callback.
  if (!sawCondition || !sawBin) throw new Error('unit changed while being rewritten; refusing to write it')
  return `${rewritten.join('\n')}${endsWithNewline ? '\n' : ''}`
}

/**
 * Fail unless the unit already starts the given set.
 * @param text - whole unit file, read back after a write.
 * @param pin - the pin the unit must carry.
 * @throws Error naming the directive that does not match.
 */
export function assertPinned(text: string, pin: UnitPin): void {
  const actual = readPin(text)
  if (actual.binPath !== pin.binPath) throw new Error(`unit starts ${actual.binPath}, expected ${pin.binPath}`)
  if (actual.conditionPath !== pin.conditionPath) {
    throw new Error(`unit requires ${actual.conditionPath}, expected ${pin.conditionPath}`)
  }
}
