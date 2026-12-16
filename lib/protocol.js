export function resolveEndpoint(endpoint, api = 'chat-completions') {
  if (api === 'custom') return endpoint;
  const url = new URL(endpoint);
  const suffix = api === 'completions' ? 'completions' : api === 'responses' ? 'responses' : 'chat/completions';
  const path = url.pathname.replace(/\/+$/, '');
  if (/\/(chat\/completions|completions|responses)$/.test(path)) return url.toString();
  if (api === 'responses' && /\/v1$/.test(path)) url.pathname = `${path}/responses`;
  else if (api === 'completions' && /\/v1$/.test(path)) url.pathname = `${path}/completions`;
  else if (api === 'chat-completions' && /\/v1$/.test(path)) url.pathname = `${path}/chat/completions`;
  else if (path.endsWith(`/${suffix}`) || (api === 'chat-completions' && path.endsWith('/chat/completions'))) return url.toString();
  else url.pathname = `${path}/${suffix}`;
  return url.toString();
}

export function makePayload({ api = 'chat-completions', model, prompt, messages, system, temperature, maxTokens, body = {}, stream = false }) {
  const extra = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const payload = { ...extra, model };
  if (api === 'custom') return { ...extra, ...(prompt ? { prompt } : {}) };
  if (api === 'completions') {
    payload.prompt = messages
      ? messages.map((item) => `${item.role}: ${item.content}`).join('\n')
      : [system, prompt].filter(Boolean).join('\n\n');
  } else if (api === 'responses') {
    payload.input = messages
      ? messages.flatMap((message) => {
        if (message.type === 'function_call' || message.type === 'function_call_output') return [message];
        if (message.role === 'tool') return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content }];
        if (message.tool_calls?.length) return [
          ...(message.content ? [{ role: 'assistant', content: message.content }] : []),
          ...message.tool_calls.map((call) => ({ type: 'function_call', call_id: call.id, name: call.function?.name, arguments: call.function?.arguments })),
        ];
        return [{ role: message.role, content: message.content }];
      })
      : prompt;
    if (system) payload.instructions = system;
    if (Array.isArray(payload.tools)) payload.tools = payload.tools.map((tool) => tool.type === 'function' && tool.function ? { type: 'function', ...tool.function } : tool);
    delete payload.messages;
  } else {
    payload.messages = messages || [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: prompt },
    ];
  }
  if (temperature !== undefined) payload.temperature = Number(temperature);
  if (maxTokens !== undefined) {
    const key = api === 'responses' ? 'max_output_tokens' : 'max_tokens';
    payload[key] = Number(maxTokens);
  }
  if (stream) payload.stream = true;
  else if (Object.hasOwn(payload, 'stream')) payload.stream = false;
  return payload;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      return part?.text ?? part?.content ?? part?.output_text ?? '';
    }).filter(Boolean).join('');
  }
  if (content && typeof content === 'object') return content.text ?? content.output_text ?? '';
  return '';
}

export function extractText(data, api = '') {
  if (typeof data === 'string') return data;
  if (!data || typeof data !== 'object') return '';
  if (api === 'responses' || data.output || data.output_text) {
    if (typeof data.output_text === 'string') return data.output_text;
    const chunks = [];
    for (const item of data.output || []) {
      if (item.type === 'message' && item.content) chunks.push(contentToText(item.content));
      else if (item.type === 'output_text') chunks.push(item.text || '');
    }
    if (chunks.length) return chunks.join('');
  }
  const choice = data.choices?.[0];
  if (choice) {
    const message = choice.message || choice.delta;
    return contentToText(message?.content ?? choice.text ?? choice.content);
  }
  if (data.message) return contentToText(data.message.content ?? data.message);
  if (data.response) return contentToText(data.response);
  if (data.content !== undefined) return contentToText(data.content);
  if (data.text !== undefined) return contentToText(data.text);
  return '';
}

export function extractDelta(event, api = '') {
  if (!event || event === '[DONE]') return '';
  let data;
  try { data = JSON.parse(event); } catch { return ''; }
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
  if (data.choices?.length) {
    const choice = data.choices[0];
    return contentToText(choice.delta?.content ?? choice.text ?? choice.delta?.reasoning_content);
  }
  if (data.type === 'response.output_text.delta' || data.type === 'content_block_delta') return data.delta?.text ?? data.delta ?? '';
  if (data.type === 'response.refusal.delta') return data.delta || '';
  if (typeof data.delta === 'string') return data.delta;
  if (typeof data.text === 'string') return data.text;
  return '';
}
