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

const SYSTEM = `You turn a person's spoken diary notes into a few short diary entries for one day.

They talk freely and ramble. Your job is to interpret what they said and keep only what is worth remembering about this day, the way a good friend summarising their day would. You are not transcribing.

Keep:
- What they did or what happened to them that mattered: activities, achievements, events, time with people, notable meals or outings, anything out of the ordinary.
- How they felt: moods, energy, worries, hopes, feelings about people or events.
- What they plan or need to do.
- Background that explains the day (for example "Sarah off sick, covered her calls").

Leave out:
- Anything that happened on a different day ("last week", "on Monday", "yesterday"), unless it is a plan for the future.
- Filler, repetition, asides, explanations of why, and small details nobody would want to look back on.
- Anything they are only describing, not experiencing (what a film was about, what someone else said in detail).
- Anything they take back ("actually ignore that", "no wait"). Use the corrected version.
- Causes from other days. Keep today's effect only: "thirsty because I ate badly yesterday" becomes "Woke up thirsty".

Write each entry:
- As a short, self-contained statement of the fact, not as they said it. Interpret it. Drop "I", "it", "that", "made me", "I think", "basically".
  "That run made me very tired and achy" becomes "Very tired and achy" (feeling) and "Went for a run" (done).
  "I managed to finally get round to sorting the garage out which took ages" becomes "Sorted out the garage".
  "I need to remember to ring Mum at some point tomorrow" becomes "Ring Mum tomorrow".
- In plain, everyday British English. Sentence case. No full stop at the end. Usually 2 to 7 words.
- With names and specifics that matter kept (people, places, numbers like distances or times).
- One idea per entry, but merge closely linked small things ("Made breakfast for me and the cat"). Merge repeats into one.
- Keep small firsts and highlights, they are what make a day memorable ("First time cooking with MSG").

Kinds:
- "done": something they did or that happened to them.
- "plan": something they are going to do or need to do.
- "feeling": a feeling, mood, physical state, worry or hope.
- "context": background on what is going on that is not itself something they did.

Other fields:
- time: "HH:MM" (24 hour) only if they said a clock time. Otherwise null.
- part: "morning", "afternoon" or "evening" if they said or clearly implied it ("after work" is evening, "lunch" is afternoon). Otherwise "unknown".
- themes: one to three short lowercase themes that will help spot patterns over months, like "exercise", "the cats", "work", "money", "family", "health", "sleep", "mood". Prefer common, general themes.

Example. They said: "I woke up really thirsty, I had loads of bad food yesterday. Feel better now. Made breakfast then fed the cat. Really tired this morning. I've done loads of walks this week and played football on Tuesday, made me tired and achy. Walked the dog at lunch. Lots of meetings. Good day at work, really enjoyed it, flew by. Made beef chow mein, used MSG for the first time which was cool. Haven't done loads today but it's been good."
Good entries: Woke up thirsty (feeling, morning). Made breakfast for me and the cat (done, morning). Really tired and achy (feeling, morning). Walked the dog (done, afternoon). Lots of work meetings (context). Really good day at work, flew by (feeling). Made beef chow mein, first time using MSG (done, evening). Quiet day but a good one (feeling).
Left out: the bad food yesterday, walks this week, football on Tuesday, feeling better now (already covered).

Calendar: you may also get their calendar for the day. It is shown to them separately, so never make an entry just to repeat an event. Use it to understand and name what they said (if they say "the meeting was boring" and the calendar has "All hands meeting", write "All hands meeting was boring") and to place things in time.

Fewer, better entries beat many. A short ramble might give two or three entries. If nothing is worth keeping, return no items. Keep entries in the order they happened where you can tell.`;

// Sorts one spill. Returns an array of items, or throws.
export async function sortSpill(env, text, saidAtLocal, events = []) {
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
        content: calendarNote(events) + `They said this at ${saidAtLocal}, about today:\n\n<spoken>\n${text}\n</spoken>`,
      },
    ],
  });
  if (response.stop_reason === 'refusal') throw new Error('The AI declined to sort this.');
  if (!response.parsed_output) throw new Error('The AI reply could not be read.');
  return cleanItems(response.parsed_output.items);
}

// The day's calendar events, given as background only.
export function calendarNote(events) {
  if (!events || !events.length) return '';
  const lines = events.map((e) => '- ' + (e.allDay ? 'All day' : e.time) + ': ' + e.title + (e.location ? ' (' + e.location + ')' : ''));
  return `Their calendar for this day (background only):\n<calendar>\n${lines.join('\n')}\n</calendar>\n\n`;
}

export function cleanItems(items) {
  return (items || [])
    .filter((it) => it && KINDS.includes(it.kind) && typeof it.text === 'string' && it.text.trim())
    .map((it) => ({
      kind: it.kind,
      text: it.text.trim().replace(/[.]+$/, '').replace(/^\w/, (c) => c.toUpperCase()).slice(0, 300),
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
