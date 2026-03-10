import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { StrategyExperimentCandidate } from './experiment-generator'
import type { StrategyEvaluation } from './policy-evaluator'
import type { StrategyProfile } from './strategy-profile'

import { cloneStrategyProfile, createBaselineStrategyProfile } from './strategy-profile'

export interface StrategyCandidateState {
  id: string
  label: string
  basedOn: string
  focusArea: string
  rationale: string
  diff: string[]
  score: number
  scoreDelta: number
  accepted: boolean
}

export interface StrategyPromotionRecord {
  promotedAt: number
  fromProfileId: string
  toProfileId: string
  candidateId: string
  scoreDelta: number
  basedOn: string
}

export interface StrategyState {
  baseline: StrategyProfile
  active: StrategyProfile
  candidates: StrategyCandidateState[]
  selectedExperiment: StrategyCandidateState | null
  lastPromotion: StrategyPromotionRecord | null
  updatedAt: number
}

function cloneCandidate(candidate: StrategyCandidateState): StrategyCandidateState {
  return {
    ...candidate,
    diff: [...candidate.diff],
  }
}

function getDefaultStateFilePath(): string {
  return join(process.cwd(), 'logs', 'autonomy', 'strategy-state.json')
}

function isStrategyProfile(value: unknown): value is StrategyProfile {
  if (!value || typeof value !== 'object')
    return false
  const candidate = value as StrategyProfile
  return typeof candidate.id === 'string'
    && typeof candidate.version === 'number'
    && typeof candidate.label === 'string'
    && candidate.survival !== undefined
    && candidate.mission !== undefined
    && candidate.navigation !== undefined
}

function isCandidateState(value: unknown): value is StrategyCandidateState {
  if (!value || typeof value !== 'object')
    return false
  const candidate = value as StrategyCandidateState
  return typeof candidate.id === 'string'
    && typeof candidate.label === 'string'
    && Array.isArray(candidate.diff)
}

interface PersistedStrategyState {
  baseline: StrategyProfile
  active: StrategyProfile
  candidates: StrategyCandidateState[]
  selectedExperiment: StrategyCandidateState | null
  lastPromotion: StrategyPromotionRecord | null
  updatedAt: number
}

export class StrategyRegistry {
  private readonly baseline: StrategyProfile
  private active: StrategyProfile
  private candidates: StrategyCandidateState[] = []
  private selectedExperiment: StrategyCandidateState | null = null
  private lastPromotion: StrategyPromotionRecord | null = null
  private updatedAt: number
  private readonly stateFilePath: string
  private lastPersistedState = ''

  constructor(now: number = Date.now(), stateFilePath: string = getDefaultStateFilePath()) {
    this.stateFilePath = stateFilePath
    this.baseline = createBaselineStrategyProfile(now)
    this.active = cloneStrategyProfile(this.baseline)
    this.updatedAt = now
    this.loadPersistedState()
  }

  public getActiveProfile(): StrategyProfile {
    return cloneStrategyProfile(this.active)
  }

  public sync(
    candidates: StrategyExperimentCandidate[],
    evaluations: StrategyEvaluation[],
    now: number = Date.now(),
  ): StrategyState {
    const evaluationById = new Map(evaluations.map(item => [item.candidateId, item]))
    this.candidates = candidates.map((candidate) => {
      const evaluation = evaluationById.get(candidate.id)
      return {
        id: candidate.id,
        label: candidate.label,
        basedOn: candidate.basedOn,
        focusArea: candidate.focusArea,
        rationale: candidate.rationale,
        diff: [...candidate.diff],
        score: evaluation?.score ?? Number.NEGATIVE_INFINITY,
        scoreDelta: evaluation?.scoreDelta ?? Number.NEGATIVE_INFINITY,
        accepted: evaluation?.accepted ?? false,
      }
    })

    const selectedExperiment = this.candidates
      .slice()
      .sort((left, right) => {
        if (Number.isFinite(right.scoreDelta) && Number.isFinite(left.scoreDelta) && right.scoreDelta !== left.scoreDelta)
          return right.scoreDelta - left.scoreDelta
        return right.score - left.score
      })[0] ?? null
    this.selectedExperiment = selectedExperiment ? cloneCandidate(selectedExperiment) : null

    const promoted = selectedExperiment
      ? candidates.find(candidate => candidate.id === selectedExperiment.id)
      : null

    if (promoted && selectedExperiment?.accepted && promoted.profile.id !== this.active.id) {
      this.lastPromotion = {
        promotedAt: now,
        fromProfileId: this.active.id,
        toProfileId: promoted.profile.id,
        candidateId: promoted.id,
        scoreDelta: selectedExperiment.scoreDelta,
        basedOn: promoted.basedOn,
      }
      this.active = cloneStrategyProfile(promoted.profile)
    }

    this.updatedAt = now
    this.persistState()
    return this.getState()
  }

  public rollbackToBaseline(now: number = Date.now()): StrategyState {
    this.active = cloneStrategyProfile(this.baseline)
    this.candidates = []
    this.selectedExperiment = null
    this.updatedAt = now
    this.persistState()
    return this.getState()
  }

  public getState(): StrategyState {
    return {
      baseline: cloneStrategyProfile(this.baseline),
      active: cloneStrategyProfile(this.active),
      candidates: this.candidates.map(cloneCandidate),
      selectedExperiment: this.selectedExperiment ? cloneCandidate(this.selectedExperiment) : null,
      lastPromotion: this.lastPromotion ? { ...this.lastPromotion } : null,
      updatedAt: this.updatedAt,
    }
  }

  private loadPersistedState(): void {
    try {
      if (!existsSync(this.stateFilePath))
        return

      const raw = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as Partial<PersistedStrategyState>
      if (!isStrategyProfile(raw.active))
        return

      this.active = cloneStrategyProfile(raw.active)
      if (Array.isArray(raw.candidates))
        this.candidates = raw.candidates.filter(isCandidateState).map(cloneCandidate)
      if (raw.selectedExperiment && isCandidateState(raw.selectedExperiment))
        this.selectedExperiment = cloneCandidate(raw.selectedExperiment)
      if (raw.lastPromotion && typeof raw.lastPromotion === 'object')
        this.lastPromotion = { ...raw.lastPromotion } as StrategyPromotionRecord
      if (typeof raw.updatedAt === 'number')
        this.updatedAt = raw.updatedAt
      this.lastPersistedState = JSON.stringify(this.toPersistedState())
    }
    catch {
      // Ignore corrupted persisted state and fall back to baseline.
    }
  }

  private persistState(): void {
    try {
      const nextState = JSON.stringify(this.toPersistedState(), null, 2)
      if (nextState === this.lastPersistedState)
        return

      mkdirSync(dirname(this.stateFilePath), { recursive: true })
      writeFileSync(this.stateFilePath, nextState, 'utf8')
      this.lastPersistedState = nextState
    }
    catch {
      // Persistence is best-effort and should not break autonomy.
    }
  }

  private toPersistedState(): PersistedStrategyState {
    return {
      baseline: cloneStrategyProfile(this.baseline),
      active: cloneStrategyProfile(this.active),
      candidates: this.candidates.map(cloneCandidate),
      selectedExperiment: this.selectedExperiment ? cloneCandidate(this.selectedExperiment) : null,
      lastPromotion: this.lastPromotion ? { ...this.lastPromotion } : null,
      updatedAt: this.updatedAt,
    }
  }
}
