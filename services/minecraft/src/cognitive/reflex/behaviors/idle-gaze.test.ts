import { describe, expect, it } from 'vitest'
import { Vec3 } from 'vec3'

import { idleGazeBehavior } from './idle-gaze'

function createBot() {
  const selfEntity = {
    position: new Vec3(0, 64, 0),
    yaw: 0,
    pitch: 0,
  }

  const targetEntity = {
    id: 7,
    position: new Vec3(4, 64, 0),
    velocity: new Vec3(0.25, 0, 0),
    height: 1.8,
  }

  return {
    bot: {
      bot: {
        username: 'AIRI',
        entity: selfEntity,
        players: {
          AIRI: { entity: selfEntity },
          BlackSnick: { entity: targetEntity },
        },
        entities: {
          7: targetEntity,
        },
      },
    },
  } as any
}

function createContext(now: number, lastTaskActivityAt: number | null) {
  return {
    now,
    self: {
      location: new Vec3(0, 64, 0),
      holding: null,
      health: 20,
      food: 20,
    },
    environment: {
      time: '12:00 PM',
      weather: 'clear' as const,
      nearbyPlayers: [],
      nearbyEntities: [],
      lightLevel: 15,
    },
    social: {
      lastSpeaker: null,
      lastMessage: null,
      lastMessageAt: null,
      lastGesture: null,
      lastGestureAt: null,
    },
    threat: {
      threatScore: 0,
      lastThreatAt: null,
      lastThreatSource: null,
    },
    attention: {
      lastSignalType: null,
      lastSignalSourceId: null,
      lastSignalAt: null,
    },
    autonomy: {
      followPlayer: null,
      followDistance: 2,
      followActive: false,
      followLastError: null,
      lastTaskActivityAt,
    },
  }
}

describe('idleGazeBehavior', () => {
  it('selects a nearby moving player when no recent task activity exists', () => {
    const now = 2_000_000
    const bot = createBot()
    const context = createContext(now, null)

    expect(idleGazeBehavior.when(context as any, bot)).toBe(true)
    expect(idleGazeBehavior.score(context as any, bot)).toBeGreaterThan(0)
  })

  it('suppresses ambient gaze right after work activity', () => {
    const now = 2_000_000
    const bot = createBot()
    const context = createContext(now, now - 5_000)

    expect(idleGazeBehavior.when(context as any, bot)).toBe(false)
    expect(idleGazeBehavior.score(context as any, bot)).toBe(0)
  })
})
