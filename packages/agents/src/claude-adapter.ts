import { claudeContextUsageSchema, type ClaudeContextUsage } from '@ai-agent-manager/core';
import { createProviderTelemetryMapper } from './provider-telemetry.js';
import type { AgentOutputEvent } from './contract.js';
import type { CliDefinition } from './discovery.js';
import { createAdapter, type AdapterSpecification } from './invocation.js';
import { truncateText } from './line-splitter.js';
import {
  createJsonLineParser,
  identifierField,
  isRecord,
  outputTextLimits,
  shortText,
  stringField,
  type JsonRecord,
  type ParserState,
} from './output-parsing.js';
import { getRuntimeSecurityProfile } from './security-profiles.js';

const securityProfile = getRuntimeSecurityProfile('claude');

/**
 * `--print` needs `--verbose` for `stream-json` (the 2.1.317 binary refuses otherwise). Output
 * options do not change permissions; they are appended after the profile arguments.
 */
const outputArguments = ['--output-format', 'stream-json', '--verbose'] as const;

const definition: CliDefinition = {
  runtime: 'claude',
  displayName: 'Claude Code',
  executableName: 'claude',
  versionPattern: /^(\S+) \(Claude Code\)$/,
  minimumVersion: '2.1.317',
  helpArguments: ['--help'],
  requiredOptions: [
    ...securityProfile.launchArguments.filter((argument) => argument.startsWith('--')),
    '--output-format',
    '--verbose',
  ],
  // Conversation Mode (C2) options are recorded so `prepareConversationTurn` can require them.
  optionalOptions: [
    '--model',
    '--resume',
    '--session-id',
    '--tools',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--safe-mode',
    // C5.2e native sessions: stream-json input carries the `get_context_usage` control request.
    '--input-format',
  ],
  // Location of Claude Code's own configuration and login; never API keys.
  environmentNames: ['CLAUDE_CONFIG_DIR'],
};

/** Request ID of the single `get_context_usage` control request a native-session turn sends. */
export const claudeContextUsageRequestId = 'aam-context-usage';

const nonNegativeInteger = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * Keeps only the numbers of a `get_context_usage` response (C5.2e). Category names, colours,
 * memory files and grid rows are dropped. `null` when the totals are missing or malformed.
 */
export const projectClaudeContextUsage = (payload: unknown): ClaudeContextUsage | null => {
  if (!isRecord(payload)) return null;
  const categories = Array.isArray(payload.categories) ? payload.categories.filter(isRecord) : [];
  const buffer = categories.find((category) => stringField(category, 'kind') === 'buffer');
  const apiUsage = isRecord(payload.apiUsage) ? payload.apiUsage : null;
  const parts =
    apiUsage === null
      ? null
      : [
          nonNegativeInteger(apiUsage.input_tokens),
          nonNegativeInteger(apiUsage.cache_creation_input_tokens),
          nonNegativeInteger(apiUsage.cache_read_input_tokens),
        ];
  const parsed = claudeContextUsageSchema.safeParse({
    totalTokens: payload.totalTokens,
    maxTokens: payload.maxTokens,
    reservedTokens: buffer === undefined ? null : nonNegativeInteger(buffer.tokens),
    autoCompactThreshold: nonNegativeInteger(payload.autoCompactThreshold),
    autoCompactEnabled:
      typeof payload.isAutoCompactEnabled === 'boolean' ? payload.isAutoCompactEnabled : null,
    model: identifierField(payload, 'model') ?? null,
    lastRequestInputTokens:
      parts === null || parts.some((part) => part === null)
        ? null
        : parts.reduce<number>((total, part) => total + (part ?? 0), 0),
  });
  return parsed.success ? parsed.data : null;
};

/** Event types that are understood but produce no normalized output. */
const ignoredTypes = new Set(['stream_event', 'rate_limit_event', 'keep_alive']);

const maxTrackedTools = 1000;

const mapAssistant = (event: JsonRecord, toolNames: Map<string, string>): AgentOutputEvent[] => {
  const message = event.message;
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return [];
  }
  const events: AgentOutputEvent[] = [];
  for (const block of message.content) {
    if (!isRecord(block)) {
      continue;
    }
    const blockType = stringField(block, 'type');
    if (blockType === 'text') {
      const text = stringField(block, 'text') ?? '';
      if (text.trim() !== '') {
        events.push({ type: 'message', ...truncateText(text, outputTextLimits.message) });
      }
    } else if (blockType === 'tool_use') {
      const toolId = identifierField(block, 'id');
      const toolName = identifierField(block, 'name') ?? 'unknown';
      if (toolId !== undefined && toolNames.size < maxTrackedTools) {
        toolNames.set(toolId, toolName);
      }
      // Tool input may contain file contents or secrets; only the tool name is reported.
      events.push({
        type: 'tool_activity',
        phase: 'started',
        toolName,
        ...(toolId === undefined ? {} : { toolId }),
      });
    }
  }
  return events;
};

const createClaudeParser = (telemetry = false) => {
  // Tool names, per run, for matching tool results to their tool_use blocks.
  const toolNames = new Map<string, string>();
  return createJsonLineParser(
    (event, type, state: ParserState) => {
      switch (type) {
        case 'system': {
          if (stringField(event, 'subtype') !== 'init') {
            return [];
          }
          const sessionId = identifierField(event, 'session_id');
          const reportedModelId = identifierField(event, 'model');
          const availableToolCount = Array.isArray(event.tools) ? event.tools.length : undefined;
          if (
            sessionId === undefined &&
            reportedModelId === undefined &&
            availableToolCount === undefined
          ) {
            return [];
          }
          return [
            {
              type: 'metadata',
              ...(sessionId === undefined ? {} : { sessionId }),
              ...(reportedModelId === undefined ? {} : { reportedModelId }),
              ...(availableToolCount === undefined ? {} : { availableToolCount }),
            },
          ];
        }
        case 'assistant':
          return mapAssistant(event, toolNames);
        case 'user': {
          // Only tool results are reported; user text (the prompt) is never echoed into events.
          const message = event.message;
          if (!isRecord(message) || !Array.isArray(message.content)) {
            return [];
          }
          return message.content.flatMap((block): AgentOutputEvent[] => {
            if (!isRecord(block) || stringField(block, 'type') !== 'tool_result') {
              return [];
            }
            const toolId = identifierField(block, 'tool_use_id');
            return [
              {
                type: 'tool_activity',
                phase: block.is_error === true ? 'failed' : 'completed',
                toolName: (toolId === undefined ? undefined : toolNames.get(toolId)) ?? 'unknown',
                ...(toolId === undefined ? {} : { toolId }),
              },
            ];
          });
        }
        case 'result': {
          const subtype = stringField(event, 'subtype') ?? 'unknown';
          const result = stringField(event, 'result');
          if (subtype === 'success' && event.is_error !== true) {
            state.outcome = {
              status: 'succeeded',
              ...(result === undefined || result.trim() === ''
                ? {}
                : { summary: truncateText(result, outputTextLimits.summary).text }),
            };
          } else {
            const errors = Array.isArray(event.errors)
              ? event.errors.filter((entry): entry is string => typeof entry === 'string')
              : [];
            const detail = [result, ...errors].filter((part) => part !== undefined && part !== '');
            state.outcome = {
              status: 'failed',
              message: shortText(
                `Claude Code reported ${subtype}${detail.length > 0 ? `: ${detail.join(' ')}` : ''}`,
                outputTextLimits.notice,
              ),
            };
          }
          const sessionId = identifierField(event, 'session_id');
          return sessionId === undefined ? [] : [{ type: 'metadata', sessionId }];
        }
        case 'control_response': {
          // Only the response to AI Agent Manager's own context request is used (C5.2e).
          const response = event.response;
          if (
            !isRecord(response) ||
            stringField(response, 'request_id') !== claudeContextUsageRequestId
          ) {
            return [];
          }
          return [
            {
              type: 'context_usage',
              usage:
                stringField(response, 'subtype') === 'success'
                  ? projectClaudeContextUsage(response.response)
                  : null,
            },
          ];
        }
        default:
          return ignoredTypes.has(type) ? [] : null;
      }
    },
    telemetry ? createProviderTelemetryMapper('claude') : undefined,
  );
};

/**
 * Claude Code adapter. Non-interactive `--print` run with the `claude-print-restricted` profile,
 * `stream-json` events, the prompt on stdin, and an optional `--model`.
 */
export const claudeAdapterSpecification: AdapterSpecification = {
  definition,
  securityProfile,
  outputArguments,
  trailingArguments: [],
  forbiddenOptions: [
    '--fallback-model',
    '--resume',
    '-r',
    '--continue',
    '-c',
    '--fork-session',
    '--worktree',
    '-w',
    '--background',
    '--bg',
    '--cloud',
    '--remote-control',
    '--tools',
    '--allowedTools',
    '--allowed-tools',
    '--mcp-config',
    '--plugin-dir',
    '--plugin-url',
    '--agents',
    '--setting-sources',
  ],
  capabilities: (installation) => ({
    runtime: 'claude',
    executionMode: true,
    conversationMode: [
      '--tools',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--safe-mode',
    ].every((option) => installation.detectedOptions.includes(option)),
    structuredEvents: true,
    explicitModelSelection: installation.detectedOptions.includes('--model'),
    sessionIdReporting: true,
    reportedModelMetadata: true,
    toolActivityEvents: true,
    sessionResume: installation.detectedOptions.includes('--resume')
      ? {
          status: 'unverified',
          reason: 'The CLI lists --resume; resuming a stopped run has not been verified.',
        }
      : { status: 'unsupported', reason: 'The CLI does not list --resume.' },
  }),
  createOutputParser: (context) => createClaudeParser(context.telemetry),
};

export const claudeAdapter = createAdapter(claudeAdapterSpecification);
