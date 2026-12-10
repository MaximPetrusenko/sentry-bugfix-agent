import { randomUUID } from 'crypto';
import OpenAI from 'openai';
import type { IssueContext, AgentResult } from '../types.js';
import type { AuditLog } from '../guardrails/audit-log.js';
import type { AgentDispatcher } from './dispatcher.js';
import { LAST_TURN_NOTICE, MAX_AGENT_TURNS, type AgentTools } from './tools.js';
import { SYSTEM_PROMPT } from './prompts/system.js';
import { buildFixRequestPrompt, type PromptLimits } from './prompts/fix-request.js';

export interface OpenAIAgentConfig {
  model: string;
  maxTokensPerTurn: number;
  limits: PromptLimits;
}

export function createOpenAIAgent(
  client: OpenAI,
  config: OpenAIAgentConfig,
  auditLog: AuditLog,
): AgentDispatcher {
  return {
    async dispatch(context: IssueContext, tools?: AgentTools): Promise<AgentResult> {
      const auditId = randomUUID();
      const issueId = context.triageResult.issueId;
      const userPrompt = buildFixRequestPrompt(context, config.limits);

      await auditLog.append({
        issueId,
        phase: 'agent',
        action: 'agent_started',
        detail: {
          auditId,
          model: config.model,
          provider: 'openai',
          promptLength: userPrompt.length,
        },
      });

      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ];

      const toolDefinitions: OpenAI.Chat.ChatCompletionTool[] | undefined = tools?.definitions.map(
        (tool) => ({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          },
        }),
      );

      let fullResponse = '';
      let turnCount = 0;
      const maxTurns = MAX_AGENT_TURNS;

      try {
        while (turnCount < maxTurns) {
          turnCount++;

          const response = await client.chat.completions.create({
            model: config.model,
            max_tokens: config.maxTokensPerTurn,
            messages,
            ...(toolDefinitions && { tools: toolDefinitions }),
          });

          const choice = response.choices[0];
          const text = choice?.message.content ?? '';
          fullResponse += text;

          await auditLog.append({
            issueId,
            phase: 'agent',
            action: 'agent_turn',
            detail: {
              auditId,
              turn: turnCount,
              stopReason: choice?.finish_reason ?? null,
              inputTokens: response.usage?.prompt_tokens ?? 0,
              outputTokens: response.usage?.completion_tokens ?? 0,
            },
          });

          if (choice?.finish_reason === 'stop') break;

          const toolCalls = choice?.message.tool_calls ?? [];
          if (choice && toolCalls.length > 0 && tools) {
            // The assistant message goes back as it came, then one result per call.
            messages.push(choice.message);
            for (const call of toolCalls) {
              const result =
                call.type === 'function'
                  ? await tools.call(call.function.name, parseArguments(call.function.arguments))
                  : { text: 'Error: unsupported tool call type' };
              messages.push({ role: 'tool', tool_call_id: call.id, content: result.text });
            }
            if (turnCount === maxTurns - 1) {
              messages.push({ role: 'user', content: LAST_TURN_NOTICE });
            }
            continue;
          }

          messages.push({ role: 'assistant', content: text });
          messages.push({
            role: 'user',
            content: 'Continue with your fix. If you are done, say so explicitly.',
          });
        }

        // Reuse the same response parser as the Anthropic agent
        const { parseAgentResponse } = await import('./anthropic-agent.js');
        const parsed = parseAgentResponse(fullResponse);

        await auditLog.append({
          issueId,
          phase: 'agent',
          action: 'agent_completed',
          detail: {
            auditId,
            success: parsed.success,
            diffLength: parsed.diff.length,
            testAdded: parsed.testAdded,
          },
        });

        return { ...parsed, auditLogId: auditId };
      } catch (err) {
        await auditLog.append({
          issueId,
          phase: 'agent',
          action: 'agent_failed',
          detail: { auditId, error: String(err) },
        });

        return {
          success: false,
          diff: '',
          explanation: '',
          testAdded: false,
          auditLogId: auditId,
          error: String(err),
          // Same rule as the Anthropic agent: only network trouble, 429 and 5xx.
          retryable:
            err instanceof OpenAI.APIConnectionError ||
            err instanceof OpenAI.RateLimitError ||
            err instanceof OpenAI.InternalServerError,
        };
      }
    },
  };
}

/** Tool arguments arrive as a JSON string the model wrote. A broken one is left for the tool's schema to refuse. */
function parseArguments(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return {};
  }
}
