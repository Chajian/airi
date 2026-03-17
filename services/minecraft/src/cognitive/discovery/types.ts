export type ResourceDomain = 'food' | 'logs' | 'raw_iron'

export type SearchMode =
  | 'visible_local_scan'
  | 'ring_expansion'
  | 'anchor_reset'
  | 'poi_search'
  | 'fallback_recovery'

export type CandidateKind =
  | 'animal_cluster'
  | 'mature_crop_patch'
  | 'village_farmland'
  | 'tree_cluster'
  | 'visible_log_block'
  | 'cave_entrance'
  | 'exposed_ore'

export interface DiscoveryPosition {
  x: number
  y: number
  z: number
}

export interface DiscoveryCandidate {
  id: string
  domain: ResourceDomain
  kind: CandidateKind
  pos: DiscoveryPosition
  distance: number
  verticalDelta: number
  estimatedYield: number
  riskScore: number
  reachabilityScore: number
  memoryScore: number
  totalScore: number
  evidence: string[]
}

export interface DiscoveryDecision {
  domain: ResourceDomain
  mode: SearchMode
  selectedCandidate: DiscoveryCandidate | null
  candidates: DiscoveryCandidate[]
  navigationTarget: DiscoveryPosition | null
  reason: string
  fallback: {
    onNoCandidate: SearchMode | null
    onInterrupted: SearchMode | null
    onNoPath: SearchMode | null
  }
}

export interface DiscoveryOutcome {
  candidateId: string | null
  ok: boolean
  failureType: null | 'no_candidate' | 'interrupted' | 'no_path' | 'timeout' | 'low_yield'
  yieldScore: number
  durationMs: number
}

export interface SearchMemoryEntry {
  id: string
  domain: ResourceDomain | 'shared'
  type: 'hotspot' | 'coldspot' | 'hazard' | 'failed_route'
  pos: DiscoveryPosition
  radius: number
  score: number
  reason: string
  createdAt: number
  expiresAt: number
}

export interface DiscoveryContext {
  now: number
  domain: ResourceDomain
  botPos: DiscoveryPosition
  anchorPos: DiscoveryPosition | null
  health: number
  food: number
  nearbyHostiles: number
  lastFailureReason: string | null
  strategy: {
    localScanRadius: number
    searchBudget: number
    lowHealthThreshold: number
  }
}
