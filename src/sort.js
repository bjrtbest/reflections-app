import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

// The cheap model reads each spill. Insights later use a stronger one.
export const SORT_MODEL = 'claude-haiku-5-5';

export const KINDS = ['plan', 'done', 'feeling', 'context'];
export const PARTS = ['morning', 'afternoon', 'evening', 'unknown'];

const SortResult = z.object({
  items: z.array(
    z.object({
      kind: z.enum(KINDS),
      text: z.string(),
      time: z.string().nullable(),
      part: z.enum(PARTS),
      themes: z.array(z.string()),
    })
  ),
});

const SYSTEM = `You sort a person's spoken diary notes into short items for a personal diary app.

The person talks freely: what they did, what they plan to do, how they feel, and what is going on around them. Split what they said into separate items and give each one a kind:
- "done": something they did or that happened to them.
- "plan": something they are going to do, or need to do.
- "feeling": a thought, feeling, mood, worry or hope.
- "context": background on what is going on (people, places, work, circumstances) that is not itself something they did.

Rules:
- Write each item as a short phrase in their own voice and words, like "Fed the cats" or "Felt brilliant after the run". No full stops at the end. Keep names they mention.
- Do not add anything they did not say. Do not give advice or comment.
- One idea per item. A sentence with two ideas becomes two items.
- time: "HH:MM" (24 hour) only if they said a clock time or it is certain. Otherwise null.
- part: "morning", "afternoon" or "evening" if they said or clearly implied it (for example "this morning", "after work" is evening, "lunch" is afternoon). Otherwise "unknown".
- themes: one to three short lowercase themes that would help find patterns over months, like "exercise", "the cats", "work", "money", "family", "health", "mood". Reuse common, general themes rather than inventing narrow ones.
- Keep items in the order they happened where you can tell, otherwise the order they were said.`;

// Sorts one spill. Returns an array of items, or throws.
export async function sortSpill(env, text, saidAtLocal) {
  if (env.FAKE_AI === '1') return fakeSort(text);
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const response = await client.messages.parse({
    model: SORT_MODEL,
    max_tokens: 4000,
    output_config: { effort: 'low', format: zodOutputFormat(SortResult) },
    system: SYSTEM,
    messages: [
      {
        role: 'user',
        content: `They said this at ${saidAtLocal}:\n\n<spoken>\n${text}\n</spoken>`,
      },
    ],
  });
  if (response.stop_reason === 'refusal') throw new Error('The AI declined to sort this.');
  if (!response.parsed_output) throw new Error('The AI reply could not be read.');
  return cleanItems(response.parsed_output.items);
}

export function cleanItems(items) {
  return (items || [])
    .filter((it) => it && KINDS.includes(it.kind) && typeof it.text === 'string' && it.text.trim())
    .map((it) => ({
      kind: it.kind,
      text: it.text.trim().replace(/[.]+$/, '').slice(0, 300),
      time: typeof it.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(it.time) ? it.time : null,
      part: PARTS.includes(it.part) ? it.part : 'unknown',
      themes: (Array.isArray(it.themes) ? it.themes : [])
        .filter((t) => typeof t === 'string' && t.trim())
        .map((t) => t.trim().toLowerCase().slice(0, 40))
        .slice(0, 3),
    }));
}

// Used only in local testing, so no AI calls are made.
function fakeSort(text) {
  return cleanItems(
    text
      .split(/[.,]\s*/)
      .filter((s) => s.trim())
      .map((s, i) => {
        const lower = s.toLowerCase();
        const kind = /need to|going to|will |tomorrow/.test(lower) ? 'plan'
          : /felt|feel|worried|happy|tired/.test(lower) ? 'feeling'
          : /work was|sarah|off sick/.test(lower) ? 'context' : 'done';
        const part = /morning/.test(lower) ? 'morning' : /after|evening|tonight/.test(lower) ? 'evening' : 'unknown';
        return { kind, text: s.trim().replace(/^\w/, (c) => c.toUpperCase()), time: null, part, themes: i % 2 ? ['mood'] : ['daily life'] };
      })
  );
}
