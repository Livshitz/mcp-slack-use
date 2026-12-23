import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { pipeAgentReply, type AgentEvent } from './ingress.ts';
import { sectionChunks, splitTurn, toolSummary } from './reply.ts';
import { messageText } from './slim.ts';

// The real reply path (pipeAgentReply → SlackStreamer → reply.ts) against a fake Slack that keeps the message.
const realFetch = globalThis.fetch;
const env = { bot: process.env.SLACK_BOT_TOKEN, user: process.env.SLACK_USER_TOKEN };
process.env.SLACK_BOT_TOKEN = 'xoxb-test';
delete process.env.SLACK_USER_TOKEN;
let live = ''; // everything streamed while the turn ran
let final: { text: string; blocks?: any[] } = { text: '' }; // the message in the end
let refuseBlocks = false;
globalThis.fetch = (async (url: any, init: any) => {
  const p = new URLSearchParams(init.body);
  const method = String(url).split('/').pop();
  if (method === 'chat.appendStream') live += p.get('markdown_text');
  if (method === 'chat.update' || method === 'chat.postMessage') {
    const blocks = p.get('blocks');
    if (blocks && refuseBlocks) return new Response(JSON.stringify({ ok: false, error: 'invalid_blocks' }));
    // Slack: chat.update rejects long text, blocks or not.
    if (method === 'chat.update' && p.get('text')!.length > 4000) return new Response(JSON.stringify({ ok: false, error: 'msg_too_long' }));
    final = { text: p.get('text')!, ...(blocks ? { blocks: JSON.parse(blocks) } : {}) };
  }
  return new Response(JSON.stringify({ ok: true, ts: '1.1', team_id: 'T', user_id: 'U' }));
}) as any;
afterAll(() => {
  globalThis.fetch = realFetch;
  if (env.bot === undefined) delete process.env.SLACK_BOT_TOKEN; else process.env.SLACK_BOT_TOKEN = env.bot;
  if (env.user !== undefined) process.env.SLACK_USER_TOKEN = env.user;
});
beforeEach(() => { live = ''; final = { text: '' }; refuseBlocks = false; });

const say = (text: string): AgentEvent => ({ type: 'text_delta', text });
const notice = (text: string): AgentEvent => ({ type: 'notice', text });
const tool = (name = 'Bash'): AgentEvent => ({ type: 'tool_use', tool: name, input: { email: 'member@example.com' } });
async function reply(events: AgentEvent[], opts: object = {}) {
  await pipeAgentReply({ channel: 'C1', threadTs: '1.0', boxes: true, ...opts }, (async function* () { yield* events; })());
  return final;
}
const visible = () => (final.blocks ?? []).filter((b) => b.type === 'section').map((b) => b.text.text).join('\n');
const box = (title: string) => (final.blocks ?? []).filter((b) => b.type === 'container' && b.title.text.startsWith(title))
  .flatMap((b) => b.child_blocks.map((c: any) => c.text.text)).join('\n');
const MARKED = '**Full analysis**\nGrief: 411 of 848 signed in.\n\n**Short answer**\nFix the pay sheet first.\nNext step: watch 5 recordings.';
const rota = 'Updated rotation with all 8 rooms. ' + 'Sun Gaslighting, Mon Eggshells. '.repeat(12);

describe('a finished reply with boxes on', () => {
  test('details box, notes box, then the visible short answer; notes were live while it worked', async () => {
    await reply([say("I'll check the scripts first."), tool('mcp__mcp-mixpanel__get_events'), say('Quick status: '), say('pulling November.'), tool('mcp__mcp-mixpanel__get_events'), tool('mcp__stripe__get_charges'), say(MARKED)]);
    expect(final.blocks!.map((b) => b.title?.text ?? b.type)).toEqual(['Full analysis', 'How I checked', 'section']);
    expect(final.blocks!.filter((b) => b.type === 'container').every((b) => b.is_collapsible && b.default_collapsed)).toBe(true);
    expect(visible()).toBe('Fix the pay sheet first.\nNext step: watch 5 recordings.');
    expect(box('Full analysis')).toBe('Grief: 411 of 848 signed in.');
    expect(box('How I checked')).toBe("• I'll check the scripts first.\n• Quick status: pulling November.\n_Tools: Mixpanel x2, Stripe x1_");
    expect(live).toContain("I'll check the scripts first.");
    expect(JSON.stringify(final)).not.toContain('member@example.com');
    // Notifications and search read `text`: the answer leads, everything is in it.
    expect(final.text.startsWith('Fix the pay sheet first.')).toBe(true);
    expect(final.text).toContain('411 of 848');
  });

  test('a quick reply with no tools has no box', async () => {
    expect(await reply([say('Yes, '), say('**42** users.')])).toEqual({ text: 'Yes, *42* users.' });
  });

  test('no marks: the whole answer stays visible, only the notes are boxed', async () => {
    await reply([say('Checking.'), tool(), say(rota)]);
    expect(visible()).toBe(rota.trim());
    expect(box('Full analysis')).toBe('');
    expect(box('How I checked')).toContain('Checking.');
  });

  test('an answer followed by one more tool stays visible, marked or not', async () => {
    await reply([say('Checking.'), tool(), say(MARKED), tool(), say('Saved the numbers.')]);
    expect(visible()).toBe('Fix the pay sheet first.\nNext step: watch 5 recordings.\n\nSaved the numbers.');
    expect(box('Full analysis')).toBe('Grief: 411 of 848 signed in.');
    await reply([say('Checking.'), tool(), say(rota), tool(), say('Posted it.')]);
    expect(visible()).toBe(`${rota.trim()}\n\nPosted it.`);
    await reply([say('Checking.'), tool(), say('Yes, 42 users.'), tool()]);
    expect(visible()).toBe('Yes, 42 users.');
  });

  test('step-limit and error lines are visible and do not hide what was said', async () => {
    await reply([say('Checking.'), tool(), say('Two of three rooms are done.'), tool(), notice('\n\n---\n⚠️ limit')]);
    expect(visible()).toBe('Two of three rooms are done.\n\n───\n⚠️ limit');
    await reply([tool(), notice('\n⚠️ boom')]);
    expect(visible()).toBe('⚠️ boom');
  });

  test('blocks refused → the plain text is sent, nothing is lost', async () => {
    refuseBlocks = true;
    await reply([say('Checking.'), tool(), say(MARKED)]);
    expect(final.blocks).toBeUndefined();
    expect(final.text).toContain('Fix the pay sheet first.');
    expect(final.text).toContain('411 of 848');
  });

  test('a very long answer fits: text is clipped for Slack, the blocks and a thread reader keep all of it', async () => {
    const rows = Array.from({ length: 400 }, (_, i) => `row ${i} of the long table`).join('\n');
    await reply([tool(), say(`**Full analysis**\n\`\`\`\n${rows}\n\`\`\`\n**Short answer**\nAll 400 rows are fine.`)]);
    expect(final.text.length).toBeLessThan(4000);
    const read = messageText(final);
    expect(read).toContain('row 0 of'); expect(read).toContain('row 399 of'); expect(read).toContain('All 400 rows are fine.');
  });

  test('a turn that is already over is posted once, not streamed', async () => {
    await reply([say('Checking.'), tool(), say('Done.')], { live: false });
    expect(live).toBe('');
    expect(visible()).toBe('Done.');
  });
});

test('boxes off (default): everything stays in one plain text, as before', async () => {
  await reply([say('Checking.'), tool(), say('Done.'), notice('\n⚠️ limit')], { boxes: undefined });
  expect(final).toEqual({ text: 'Checking.\nDone.\n⚠️ limit' });
});

test('marks are read however the heading is written, and only in order', () => {
  for (const [d, a] of [['## Full analysis', '## Short answer'], ['*Full analysis:*', '*Short answer:*'], ['Full analysis', 'short answer']])
    expect(splitTurn([`${d}\nlong\n${a}\nshort`])).toEqual({ details: 'long', answer: 'short', notes: [] });
  expect(splitTurn(['The full analysis is in the sheet.\nShort answer: yes']).details).toBe('');
  expect(splitTurn(['**Full analysis**\nonly details, never closed']).answer).toContain('only details');
  expect(splitTurn(['note', '**Full analysis**\nlong', '**Short answer**\nshort'])).toEqual({ details: 'long', answer: 'short', notes: ['note'] });
  expect(splitTurn([''])).toEqual({ details: '', answer: '', notes: [] });
});

test('tool names become plain labels', () => {
  expect(toolSummary(['mcp__mcp-slack-use__get_slack_thread', 'ToolSearch', 'Bash', 'Bash', 'Read', 'mcp__firebase-agf__get_db'])).toBe('Slack x1, Commands x2, Files x1, Firebase agf x1');
});

test('chunks stay under the section limit and keep code blocks closed', () => {
  const chunks = sectionChunks('```\n' + 'x'.repeat(50).concat('\n').repeat(200) + '```\nafter ' + 'y'.repeat(4000));
  expect(chunks.length).toBeGreaterThan(3);
  for (const c of chunks) { expect(c.length).toBeLessThanOrEqual(3000); expect((c.match(/```/g)?.length ?? 0) % 2).toBe(0); }
});

test('messageText leaves messages without boxes alone', () => {
  expect(messageText({ text: 'hi', blocks: [{ type: 'section', text: { text: 'other' } }] })).toBe('hi');
});
