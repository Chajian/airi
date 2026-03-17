import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type { DiscoveryPosition, ResourceDomain, SearchMemoryEntry } from './types'

function distance(left: DiscoveryPosition, right: DiscoveryPosition): number {
  return Math.hypot(left.x - right.x, left.y - right.y, left.z - right.z)
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

interface SearchMemoryState {
  entries: SearchMemoryEntry[]
}

export class SearchMemoryStore {
  private readonly stateFilePath: string
  private state: SearchMemoryState

  constructor(stateFilePath: string = 'logs/autonomy/search-memory.json') {
    this.stateFilePath = stateFilePath
    this.state = this.load()
    this.prune()
  }

  public getNearby(domain: ResourceDomain | 'shared', pos: DiscoveryPosition, radius: number): SearchMemoryEntry[] {
    this.prune()
    return this.state.entries
      .filter(entry => entry.domain === 'shared' || entry.domain === domain)
      .filter(entry => distance(entry.pos, pos) <= Math.max(radius, entry.radius))
      .map(entry => clone(entry))
  }

  public record(entry: Omit<SearchMemoryEntry, 'id' | 'createdAt'>): SearchMemoryEntry {
    const createdAt = Date.now()
    const stored: SearchMemoryEntry = {
      ...entry,
      id: `${entry.type}:${entry.domain}:${createdAt}:${Math.random().toString(36).slice(2, 8)}`,
      createdAt,
    }
    this.state.entries.push(stored)
    this.persist()
    return clone(stored)
  }

  public prune(now: number = Date.now()): void {
    const before = this.state.entries.length
    this.state.entries = this.state.entries.filter(entry => entry.expiresAt > now)
    if (this.state.entries.length !== before)
      this.persist()
  }

  private load(): SearchMemoryState {
    if (!existsSync(this.stateFilePath))
      return { entries: [] }

    try {
      const parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as Partial<SearchMemoryState>
      return {
        entries: Array.isArray(parsed.entries) ? parsed.entries as SearchMemoryEntry[] : [],
      }
    }
    catch {
      return { entries: [] }
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.stateFilePath), { recursive: true })
    writeFileSync(this.stateFilePath, JSON.stringify(this.state, null, 2))
  }
}
