export type { SafeTree, SafeTreeNode } from '../../contracts/types.js';

export interface SummaryV1 {
  schema_version: '1';
  task: 'summarize';
  summary: string;
  candidates: Array<{
    candidate_key: string;
    label: string;
    role: string;
    reason?: string;
    confidence?: number;
  }>;
  confidence: number;
  truncated: boolean;
  risk_notes: string[];
}
