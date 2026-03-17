import type { CandidateKind, ResourceDomain, SearchMode } from './types'

export interface ResourceProfile {
  domain: ResourceDomain
  candidateKinds: CandidateKind[]
  preferredModes: SearchMode[]
  maxLocalRadius: number
  maxSearchBudget: number
}

const FOOD_PROFILE: ResourceProfile = {
  domain: 'food',
  candidateKinds: ['mature_crop_patch', 'animal_cluster', 'village_farmland'],
  preferredModes: ['visible_local_scan', 'ring_expansion', 'anchor_reset', 'fallback_recovery'],
  maxLocalRadius: 32,
  maxSearchBudget: 8,
}

const LOGS_PROFILE: ResourceProfile = {
  domain: 'logs',
  candidateKinds: ['tree_cluster', 'visible_log_block'],
  preferredModes: ['visible_local_scan', 'ring_expansion', 'anchor_reset', 'fallback_recovery'],
  maxLocalRadius: 24,
  maxSearchBudget: 6,
}

const RAW_IRON_PROFILE: ResourceProfile = {
  domain: 'raw_iron',
  candidateKinds: ['exposed_ore', 'cave_entrance'],
  preferredModes: ['visible_local_scan', 'ring_expansion', 'anchor_reset', 'fallback_recovery'],
  maxLocalRadius: 32,
  maxSearchBudget: 8,
}

export function getResourceProfile(domain: ResourceDomain): ResourceProfile {
  switch (domain) {
    case 'food':
      return FOOD_PROFILE
    case 'logs':
      return LOGS_PROFILE
    case 'raw_iron':
      return RAW_IRON_PROFILE
    default:
      return FOOD_PROFILE
  }
}
