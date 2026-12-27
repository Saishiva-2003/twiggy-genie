import OpenAI from 'openai';
import { config } from '../config.ts';
import type { Toolbox, Usage } from './toolbox.ts';
import { looksCutOff } from './understand.ts';

export type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;
const MAX_STEPS = 10;
const MAX_RESULT_CHARS = 14_000;

const client = () => new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseUrl, timeout: 30_000, maxRetries: 3 });

/** Some OpenAI-compatible APIs reject these JSON Schema keywords in tool parameters. */
function cleanSchema(s: any): any {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (!s || typeof s !== 'object') return s;
  return Object.fromEntries(Object.entries(s)
    .filter(([k]) => !['$schema', 'additionalProperties', 'exclusiveMinimum', 'exclusiveMaximum'].includes(k))
    .map(([k, v]) => [k, cleanSchema(v)]));
}

/** Streams the model, runs the tools it asks for, repeats until it answers. Returns the new messages. */
export async function runLlm(opts: {
  system: string; history: Message[]; box: Toolbox; allowTools: boolean; usage: Usage; onText: (t: string) => void;
  /** The last `text` was cut off. Remove it; another attempt follows. */
  onRetry: (text: string) => void;
}): Promise<Message[]> {
  const { box, usage } = opts;
  const added: Message[] = [];
  const tools = box.tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: cleanSchema(t.inputSchema) } }));

  let retried = false;

  for (let step = 0; step < MAX_STEPS; step++) {
    const stream = await client().chat.completions.create({
      model: config.llm.model,
      messages: [{ role: 'system', content: opts.system }, ...opts.history, ...added],
      ...(opts.allowTools && step < MAX_STEPS - 1 ? { tools, tool_choice: 'auto' as const } : {}),
      temperature: retried ? 0.6 : 0.2,
      stream: true,
      stream_options: { include_usage: true },
    });
    let text = '';
    const calls: any[] = [];
    let used: any = null;
    for await (const chunk of stream) {
      if (chunk.usage) used = chunk.usage;
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) { text += delta.content; opts.onText(delta.content); }
      for (const [n, tc] of (delta.tool_calls ?? []).entries()) {
        const i = tc.index ?? calls.length + n;
        const { function: fn, index: _index, ...rest } = tc as any;
        calls[i] ??= { type: 'function', function: { name: '', arguments: '' } };
        // "rest" keeps provider extras, e.g. Gemini's thought signature, which must be sent back.
        for (const [k, v] of Object.entries(rest)) if (v) calls[i][k] = v;
        calls[i].function.name += fn?.name ?? '';
        calls[i].function.arguments += fn?.arguments ?? '';
      }
    }
    usage.input += used?.prompt_tokens ?? 0;
    usage.output += used?.completion_tokens ?? 0;

    const toolCalls = calls.filter(Boolean);
    toolCalls.forEach((c, i) => { c.id ??= `call_${step}_${i}`; });
    if (!toolCalls.length) {
      if (looksCutOff(text) && !retried) {
        retried = true;
        opts.onRetry(text);
        continue;
      }
      added.push({ role: 'assistant', content: text });
      return added;
    }
    added.push({ role: 'assistant', content: text || null, tool_calls: toolCalls });
    // In order, not in parallel: the calls often change the same cart.
    for (const c of toolCalls) {
      let args: Record<string, unknown> | null = null;
      try { args = JSON.parse(c.function.arguments || '{}'); } catch { /* reported to the model below */ }
      const r = args && box.tools.some((t) => t.name === c.function.name)
        ? await box.call(c.function.name, args)
        : { ok: false as const, code: 'BAD_CALL', message: 'Unknown tool or invalid JSON arguments.', data: {} };
      const body = JSON.stringify(r.ok ? r.data : { error: { ...r.data, code: r.code, message: r.message } });
      added.push({ role: 'tool', tool_call_id: c.id, content: body.slice(0, MAX_RESULT_CHARS) });
    }
  }
  added.push({ role: 'assistant', content: '' });
  return added;
}
