import { afterEach, describe, expect, it } from 'vitest'

import { createAgentContainer } from './container'

describe('createAgentContainer', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
  })

  it('loads yaml perception rules for the rule engine', () => {
    const container = createAgentContainer()
    const ruleEngine = container.resolve('ruleEngine')
    cleanups.push(() => ruleEngine.destroy())

    expect(ruleEngine.getRules().length).toBeGreaterThan(0)
    expect(ruleEngine.getRules().map(rule => rule.name)).toContain('damage-taken')
  })
})
