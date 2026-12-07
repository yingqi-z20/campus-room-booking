import type { Logger } from 'pino';
import type { AppConfig } from '../../config.ts';
import { AppError } from '../../lib/errors.ts';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolSpec {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export interface ChatResult {
  text: string | null;
  /** The first call of an offered tool, with the argument string for replaying it. */
  call: { id: string; name: string; args: unknown; raw: string } | null;
}

type AssistantConfig = NonNullable<AppConfig['assistant']>;

export const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

const numericArgs = new Set(['attendees', 'duration', 'minRating', 'days', 'item', 'page']);
const booleanArgs = new Set(['highestRated', 'unread', 'older', 'newList']);
const textListArgs: Record<string, readonly string[]> = {
  find_rooms: ['tags', 'keywords'],
  get_room_info: ['resources', 'sections', 'tags'],
  get_my_bookings: ['status'],
};
const optionalTextArgs = new Set([
  'campus',
  'building',
  'department',
  'from',
  'to',
  'when',
  'earliest',
  'latest',
  'resource',
  'resourceNameContains',
]);
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function modelNumber(value: unknown): unknown {
  if (typeof value !== 'string' || !decimal.test(value.trim())) return value;
  return Number(value);
}

/** Tolerate quoted scalars, singleton text lists and placeholders at the provider boundary. */
function normalizeToolArgs(name: string, args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const fields = { ...(args as Record<string, unknown>) };
  for (const [key, value] of Object.entries(fields)) {
    const trimmed = typeof value === 'string' ? value.trim() : undefined;
    if (value === null || (trimmed === '' && optionalTextArgs.has(key))) {
      if (name === 'find_rooms' && key === 'resource') fields[key] = null;
      else delete fields[key];
    } else if (booleanArgs.has(key) && (trimmed === 'true' || trimmed === 'false'))
      fields[key] = trimmed === 'true';
    else if (numericArgs.has(key)) fields[key] = modelNumber(value);
    else if (trimmed && textListArgs[name]?.includes(key)) fields[key] = [trimmed];
    else if (name === 'show_options' && key === 'options' && Array.isArray(value)) {
      fields[key] = value.map(modelNumber);
    }
  }
  return fields;
}

/**
 * One round with an OpenAI-compatible chat completions endpoint, offering some tools.
 * The caller supplies the projection appropriate to the current question.
 */
export async function chatWithTools(
  cfg: AssistantConfig,
  log: Logger,
  messages: readonly ChatMessage[],
  tools: readonly ToolSpec[],
  timeoutMs = TIMEOUT_MS,
): Promise<ChatResult> {
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let body: unknown;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        ...(tools.length
          ? {
              tools: tools.map((tool) => ({ type: 'function', function: tool })),
              tool_choice: 'auto',
            }
          : {}),
        temperature: 0,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    const text = await res.text();
    if (!res.ok) {
      log.warn({ status: res.status }, 'assistant provider error');
      throw new AppError('UPSTREAM_FAILED');
    }
    if (text.length > MAX_RESPONSE_BYTES) throw new AppError('UPSTREAM_FAILED');
    body = JSON.parse(text);
  } catch (err) {
    if (err instanceof AppError) throw err;
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'assistant request failed');
    throw new AppError('UPSTREAM_FAILED');
  }
  const message = (body as { choices?: { message?: Record<string, unknown> }[] }).choices?.[0]
    ?.message;
  const content = typeof message?.content === 'string' ? message.content.trim() : '';
  const calls = Array.isArray(message?.tool_calls) ? (message.tool_calls as unknown[]) : [];
  for (const [i, c] of calls.entries()) {
    const call = c as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const tool = tools.find((t) => t.name === call.function?.name);
    if (!tool) continue;
    let given = call.function?.arguments;
    if (
      tool.parameters === undefined &&
      (given == null || (typeof given === 'string' && !given.trim()))
    ) {
      given = {};
    }
    const raw = typeof given === 'string' ? given : JSON.stringify(given ?? {});
    let args: unknown = given;
    if (typeof given === 'string') {
      try {
        args = JSON.parse(given);
      } catch {
        args = null;
      }
    }
    const id = typeof call.id === 'string' && call.id ? call.id.slice(0, 100) : `call_${i + 1}`;
    return {
      text: content || null,
      call: { id, name: tool.name, args: normalizeToolArgs(tool.name, args), raw },
    };
  }
  return { text: content || null, call: null };
}
