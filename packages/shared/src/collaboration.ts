export interface StudioTool {
  id: string;
  name: string;
  version: string;
  description: string;
  kind: 'audio' | 'json' | 'html';
  html?: string;
  origin: 'builtin' | 'project' | 'temporary';
}
export interface MediaSource {
  sha256: string;
  mime: string;
  size: number;
  filename: string;
  path?: string;
}
export interface AssetValue {
  value: unknown;
  human: boolean;
  note?: string;
  session?: string;
}
export interface WorkItem {
  id: string;
  assetId: string;
  version: number;
  target: string;
  suggestion: unknown;
  confidence?: number;
  reason: string;
  required: boolean;
  decision: 'pending' | 'accepted' | 'adjusted' | 'return' | 'issue' | 'auto';
  value: unknown;
  note: string;
}
export interface StudioAsset {
  id: string;
  projectId: string;
  name: string;
  kind: string;
  version: number;
  source: MediaSource | null;
  createdAt: number;
}
export interface StudioSession {
  id: string;
  projectId: string;
  ticketId: string | null;
  jobId: string | null;
  title: string;
  tool: StudioTool;
  state: 'OPEN' | 'SEALED' | 'SUBMITTED' | 'CANCELLED';
  revision: number;
  updatedAt: number;
  createdAt: number;
  items: WorkItem[];
  versions: Record<string, number>;
  summary: string;
}
export type SessionCard = Omit<StudioSession, 'items' | 'tool'> & {
  tool: Omit<StudioTool, 'html'>;
  total: number;
  done: number;
  automatic: number;
};
export interface StudioIndex {
  assets: StudioAsset[];
  tools: StudioTool[];
  sessions: SessionCard[];
  links: { assetId: string; version: number; ticketId: string }[];
  warnings: string[];
}
