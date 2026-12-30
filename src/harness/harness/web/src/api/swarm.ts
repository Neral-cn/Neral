export interface SwarmExpertProfile {
  enabled: boolean;
  specialty: string;
  allow_from: string[];
  allow_to: string[];
  can_spawn: boolean;
}

export interface SwarmExpert extends SwarmExpertProfile {
  id: string;
  owner_id: string;
  label: string;
  executor: string;
  policy_status: string;
}

export interface SwarmExperts {
  items: SwarmExpert[];
  can_start: boolean;
  can_view_runs: boolean;
  can_review_expansions?: boolean;
  user_id: string;
}

export type SwarmState = 'queued' | 'running' | 'waiting_children' | 'succeeded' | 'failed' | 'cancelled';

export interface RunStatus {
  id: string;
  state: SwarmState;
  updated_at: number;
  interrupted?: boolean;
  partial?: boolean;
  usage: { calls: number; spent: number; reserved: number; unknown: number };
  limits: { max_calls: number; max_output_tokens: number };
}

export interface RunDetail extends RunStatus {
  expansion_requests?: {
    id: string;
    reviewer_id?: string;
    current_limit: number;
    requested_limit: number;
    status: 'pending' | 'approved' | 'declined';
    tasks: { goal: string }[];
  }[];
  goal: string;
  result?: string;
  error?: string;
  nodes: { id: string; state: SwarmState; goal: string; result?: string; error?: string }[];
}

export interface SwarmLimits {
  assistants: number | null;
  max_calls: number | null;
  max_output_tokens: number | null;
  revision: number;
}

export interface ReviewInbox {
  shared?: {
    rates: { input_rate: number; output_rate: number; revision: number } | null;
    linked?: boolean;
  } & Record<'team' | 'personal', Omit<SwarmLimits, 'assistants'> & {
    max_input_tokens: number | null; max_cost: number | null;
    usage: RunStatus['usage'];
    billing: { input: number; held_input: number; cost: number; held_cost: number;
      unpriced: number; estimated: number; legacy: number };
  }>;
  materials?: {
    files: { version_id: string; name: string; version_no: number }[];
    items: { id: string; mine: boolean; version: string; agent: string; reviewer?: string; valid: boolean;
      state: 'pending' | 'approved' | 'enabled' | 'used' | 'revoked' | 'declined' }[];
  };
  items: { ticket: string; requested_limit: number; can_approve: boolean }[];
  limits: { team: SwarmLimits; personal: SwarmLimits };
}
