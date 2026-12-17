// Pure ESM shared by the browser streaming client and tests.

/** Merge streamed tool-call fragments (by index) into a stable list. */
export function mergeToolCalls(acc, fragments = []) {
  for (const fragment of fragments) {
    if (!fragment || typeof fragment !== 'object') continue;
    const index = Number.isInteger(fragment.index) ? fragment.index : 0;
    let slot = acc.find((item) => item.index === index);
    if (!slot) {
      slot = { index, id: '', name: '', arguments: '' };
      acc.push(slot);
      acc.sort((a, b) => a.index - b.index);
    }
    if (fragment.id) slot.id = String(fragment.id);
    if (fragment.name) slot.name = String(fragment.name);
    if (fragment.arguments) slot.arguments += String(fragment.arguments);
  }
  return acc;
}

/**
 * Build a provider-shaped payload from accumulated stream pieces so the shared
 * `normalizeCalls` logic can consume it unchanged. An authoritative `completed`
 * payload (provider JSON fallback, or `response.completed`) wins.
 */
export function buildStreamData(api, { text = '', toolCalls = [], completed = null } = {}) {
  if (completed && typeof completed === 'object') return completed;
  if (api === 'completions') return { choices: [{ text }] };
  if (api === 'responses') {
    return {
      ...(text ? { output_text: text } : {}),
      output: [
        ...(text ? [{ type: 'message', content: [{ type: 'output_text', text }] }] : []),
        ...toolCalls.map((call, position) => ({
          type: 'function_call',
          call_id: call.id || `call-${position}`,
          name: call.name || 'unknown',
          arguments: call.arguments || '{}',
        })),
      ],
    };
  }
  return {
    choices: [{
      message: {
        content: text || '',
        ...(toolCalls.length
          ? {
            tool_calls: toolCalls.map((call, position) => ({
              id: call.id || `call-${position}`,
              type: 'function',
              function: { name: call.name || 'unknown', arguments: call.arguments || '{}' },
            })),
          }
          : {}),
      },
    }],
  };
}

/** Client-side accumulator for one streaming model call. */
export function createStreamAccumulator(api) {
  const state = { api, text: '', reasoning: '', toolCalls: [], completed: null };
  return {
    state,
    push(event = {}) {
      if (typeof event.delta === 'string' && event.delta) {
        state.text += event.delta;
        return { kind: 'text', value: event.delta };
      }
      if (typeof event.reasoning === 'string' && event.reasoning) {
        state.reasoning += event.reasoning;
        return { kind: 'reasoning', value: event.reasoning };
      }
      if (Array.isArray(event.tool_calls) && event.tool_calls.length) {
        mergeToolCalls(state.toolCalls, event.tool_calls);
        return { kind: 'tool_calls', value: event.tool_calls };
      }
      if (event.completed && typeof event.completed === 'object') {
        state.completed = event.completed;
        return { kind: 'completed', value: event.completed };
      }
      return null;
    },
    data() {
      return buildStreamData(state.api, state);
    },
  };
}
