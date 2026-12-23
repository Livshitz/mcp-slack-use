/**
 * What a finished agent turn looks like in Slack: the short answer always visible at the bottom, the long
 * details in a closed "Full analysis" box, the working notes and tools used in a closed "How I checked" box.
 *
 * The agent marks the two parts itself, each mark alone on its line (they read as plain headings while the
 * reply streams, and anywhere the boxes are not drawn):
 *
 *   **Full analysis**
 *   …details…
 *   **Short answer**
 *   …answer and next step…
 *
 * No marks → the whole answer stays visible and only the notes are boxed.
 */
import { slackApi } from './slack-api.ts';

export const DETAILS_TITLE = 'Full analysis';
export const ANSWER_TITLE = 'Short answer';
export const NOTES_TITLE = 'How I checked';

/** Slack's limits: 3000 characters per section text, 10 blocks per container. */
const SECTION_MAX = 2900;
const CONTAINER_MAX = 10;
/** chat.update refuses a longer `text` (msg_too_long), even next to blocks. */
const TEXT_MAX = 3900;

/**
 * An unmarked piece this long is an answer that a tool call happened to follow, so it stays visible.
 * Measured on 1,501 agent turns in Slack (2026-12-23): every piece up to 287 characters was a working note,
 * every one from 323 up was a real answer. It only ever keeps MORE visible, never boxes an answer.
 */
const ANSWER_MIN_CHARS = 300;

export interface AgentTurn {
  /** The agent's text, split at each tool call; the last entry is what came after the last tool ('' if nothing). */
  pieces: string[];
  /** Tool names in call order. Names only: arguments and output never reach Slack. */
  tools: string[];
  /** Host lines that are not the agent's words (step limit, error): always visible. */
  notices?: string;
}

export interface ReplyParts { answer: string; details: string; notes: string[] }

export interface SlackReply {
  /** The full content, answer first, boxes included: for notifications, search, and when blocks are refused. */
  text: string;
  blocks?: unknown[];
}

const mark = (title: string) => new RegExp(`^[ \\t]*(?:#+[ \\t]*)?[*_]*${title}:?[*_]*:?[ \\t]*$`, 'im');
const DETAILS_MARK = mark(DETAILS_TITLE);
const ANSWER_MARK = mark(ANSWER_TITLE);

export function splitTurn(pieces: string[]): ReplyParts {
  const said = pieces.map((p) => p.trim());
  const last = said.length - 1;
  // The marked reply: from the last "Short answer" back to its "Full analysis" (a tool call may sit between).
  const end = said.findLastIndex((p) => ANSWER_MARK.test(p));
  const from = said.findLastIndex((p, i) => i <= end && DETAILS_MARK.test(p));
  const start = from >= 0 ? from : end;

  const visible = said.map((p, i) => !!p && (i === last || (end >= 0 && i >= start && i <= end) || p.length >= ANSWER_MIN_CHARS || p.includes('⚠️')));
  // Never an empty reply: with nothing else to show, the last note is the answer.
  if (!visible.includes(true)) { const i = said.findLastIndex(Boolean); if (i >= 0) visible[i] = true; }

  let answer = said.filter((_, i) => visible[i]).join('\n\n');
  let details = '';
  const d = DETAILS_MARK.exec(answer);
  const rest = d && answer.slice(d.index + d[0].length);
  const a = rest && ANSWER_MARK.exec(rest);
  if (d && rest && a) {
    const short = rest.slice(a.index + a[0].length).trim();
    if (short) {
      details = rest.slice(0, a.index).trim();
      answer = [answer.slice(0, d.index).trim(), short].filter(Boolean).join('\n\n');
    }
  }
  return { answer, details, notes: said.filter((p, i) => p && !visible[i]) };
}

const TOOL_LABELS: Record<string, string> = {
  Bash: 'Commands', BashOutput: '', KillShell: '', Read: 'Files', Grep: 'Files', Glob: 'Files', Write: 'Files', Edit: 'Files',
  WebSearch: 'Web', WebFetch: 'Web', Task: 'Helper agents', Agent: 'Helper agents', Skill: 'Skills', ToolSearch: '', TodoWrite: '',
};

/** "Mixpanel x6, Stripe x1", in order of first use. Internal bookkeeping tools are left out. */
export function toolSummary(tools: string[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const server = /^mcp__(.+?)__/.exec(tool)?.[1].replace(/^mcp-/, '').replace(/-use$/, '').replace(/[-_]+/g, ' ');
    const label = server ? server.charAt(0).toUpperCase() + server.slice(1) : TOOL_LABELS[tool] ?? tool;
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, n]) => `${label} x${n}`).join(', ');
}

/** Cut Slack text to section size at line ends, closing and reopening a code block that spans a cut. */
export function sectionChunks(text: string, max = SECTION_MAX): string[] {
  const chunks: string[] = [];
  let cur = '';
  let fenced = false;
  const flush = () => { if (cur.trim()) chunks.push(fenced ? `${cur.trimEnd()}\n\`\`\`` : cur.trim()); cur = fenced ? '```\n' : ''; };
  for (const full of text.split('\n')) {
    for (let line = full; ;) {
      const part = line.slice(0, max - 10);
      if (cur.length + part.length + 5 > max) flush();
      cur += part + '\n';
      if ((part.match(/```/g)?.length ?? 0) % 2) fenced = !fenced;
      line = line.slice(part.length);
      if (!line) break;
    }
  }
  fenced = false;
  flush();
  return chunks;
}

const section = (text: string, expand = false) => ({ type: 'section', text: { type: 'mrkdwn', text }, ...(expand ? { expand } : {}) });

function closedBoxes(title: string, text: string): unknown[] {
  const chunks = sectionChunks(text);
  const boxes: unknown[] = [];
  for (let i = 0; i < chunks.length; i += CONTAINER_MAX)
    boxes.push({
      type: 'container', title: { type: 'plain_text', text: i ? `${title} (continued)` : title },
      is_collapsible: true, default_collapsed: true, child_blocks: chunks.slice(i, i + CONTAINER_MAX).map((c) => section(c)),
    });
  return boxes;
}

/** Everything the turn said, unboxed, in order: the reply for hosts that don't use boxes. */
export const plainReply = (turn: AgentTurn): string => turn.pieces.filter(Boolean).join('\n') + (turn.notices ?? '');

/** `render` = agent markdown → Slack text (mentions, bold…), applied to each part. */
export async function boxedReply(turn: AgentTurn, render: (md: string) => Promise<string>): Promise<SlackReply> {
  const { answer, details, notes } = splitTurn(turn.pieces);
  const shown = (await render(answer + (turn.notices ?? ''))).trim();
  const tools = toolSummary(turn.tools);
  const checked = [...notes.map((n) => `• ${n}`), ...(tools ? [`_Tools: ${tools}_`] : [])].join('\n');
  if (!shown || (!details && !checked)) return { text: shown };

  const detailsText = details && await render(details);
  const checkedText = checked && await render(checked);
  return {
    text: [shown, detailsText && `*${DETAILS_TITLE}*\n${detailsText}`, checkedText && `*${NOTES_TITLE}*\n${checkedText}`].filter(Boolean).join('\n\n'),
    blocks: [
      ...(detailsText ? closedBoxes(DETAILS_TITLE, detailsText) : []),
      ...(checkedText ? closedBoxes(NOTES_TITLE, checkedText) : []),
      ...sectionChunks(shown).map((c) => section(c, true)),
    ],
  };
}

const clip = (text: string) => text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text;

/** Post (or, with `ts`, replace) a message. If Slack refuses the blocks, sends the full text alone. Null = failed. */
export async function sendReply(token: string, target: { channel: string; threadTs?: string; ts?: string }, reply: SlackReply): Promise<string | null> {
  const method = target.ts ? 'chat.update' : 'chat.postMessage';
  const base = { channel: target.channel, ...(target.ts ? { ts: target.ts } : { thread_ts: target.threadTs }), text: reply.text };
  let res: any = await slackApi(token, method, reply.blocks ? { ...base, text: clip(reply.text), blocks: reply.blocks } : base);
  if (!res.ok && reply.blocks) {
    console.error(`[slack-reply] ${method} refused the blocks (${res.error}); sending plain text`);
    res = await slackApi(token, method, base);
  }
  if (!res.ok) { console.error(`[slack-reply] ${method} failed:`, res.error); return null; }
  return res.ts ?? target.ts ?? null;
}
