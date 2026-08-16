export interface SessionState {
  messages: Array<{ role: string; content: string; model?: string }>;
  strategy: string;
  pinned?: string;
  orchestrate: boolean;
  project?: string;
}