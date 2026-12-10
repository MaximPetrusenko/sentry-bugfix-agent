import type { IssueContext, AgentResult } from '../types.js';
import type { AgentTools } from './tools.js';

/**
 * AgentDispatcher is the interface all agent backends must implement.
 * This allows swapping between a direct Anthropic API loop, a Claude Code
 * subprocess, or any future agent backend without touching the pipeline.
 */
export interface AgentDispatcher {
  /** `tools`, when given, are offered to the model and answered during the run. */
  dispatch(context: IssueContext, tools?: AgentTools): Promise<AgentResult>;
}
