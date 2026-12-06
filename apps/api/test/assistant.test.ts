import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AssistantReply } from '@rooms/shared/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { spans } from '../src/modules/assistant/service.ts';
import { API, createTestApp, errorCode, lockWaiters, signIn, type TestApp } from './support/app.ts';
import { book, createBookingApp, createWorld, decide, type World } from './support/world.ts';

/** A stand-in for an OpenAI-compatible provider: answers with the queued replies. */
interface Fake {
  url: string;
  requests: { auth: string | undefined; body: Record<string, unknown> }[];
  replies: (Record<string, unknown> | number)[];
  server: Server;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function startFake(): Promise<Fake> {
  const fake: Fake = { url: '', requests: [], replies: [], server: createServer() };
  fake.server.on('request', (req, res) => {
    void readBody(req).then((text) => {
      fake.requests.push({
        auth: req.headers.authorization,
        body: JSON.parse(text) as Record<string, unknown>,
      });
      const reply = fake.replies.shift() ?? 500;
      if (typeof reply === 'number') {
        res.writeHead(reply).end('provider failure');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
  const { port } = fake.server.address() as AddressInfo;
  fake.url = `http://127.0.0.1:${port}/v1`;
  return fake;
}

const toolCall = (
  args: Record<string, unknown>,
  name = 'find_rooms',
  content: string | null = null,
) => ({
  choices: [
    {
      message: {
        role: 'assistant',
        content,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
    },
  ],
});
const pickCall = (args: Record<string, unknown>) => toolCall(args, 'show_options');
const textReply = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] });

let fake: Fake;
let t: TestApp;
let w: World;

beforeAll(async () => {
  fake = await startFake();
  t = await createBookingApp({
    LLM_BASE_URL: fake.url,
    LLM_API_KEY: 'test-key-not-secret',
    LLM_MODEL: 'test-model',
  });
  w = await createWorld(t);
});
beforeEach(async () => {
  fake.requests.length = 0;
  fake.replies.length = 0;
  await t.ctx.db.query(sql`delete from rate_limits where key like 'assistant:%'`);
});
afterAll(async () => {
  await t.close();
  await new Promise((resolve) => fake.server.close(resolve));
});

describe('spans', () => {
  const slots = [
    { start: 480, end: 570 },
    { start: 570, end: 660 },
    { start: 840, end: 930 },
  ];
  it('chains back-to-back periods to cover the duration', () => {
    expect(spans(slots, 0, 1440, null)).toEqual([
      { start: 480, end: 570 },
      { start: 570, end: 660 },
      { start: 840, end: 930 },
    ]);
    expect(spans(slots, 0, 1440, 120)).toEqual([{ start: 480, end: 660 }]);
    expect(spans(slots, 500, 1440, 60)).toEqual([
      { start: 570, end: 660 },
      { start: 840, end: 930 },
    ]);
    expect(spans(slots, 0, 900, 60)).toEqual([
      { start: 480, end: 570 },
      { start: 570, end: 660 },
    ]);
  });
});

describe('booking assistant', () => {
  it('searches with the conditions the model read, using the booking rules', async () => {
    const tag = await w.school.client.post(`${API}/admin/catalog/tags`, {
      code: 'projector',
      name: '投影仪',
      nameEn: 'Projector',
    });
    const tagId = tag.json<{ id: string }>().id;
    const small = await w.room({ capacity: 8, tagIds: [tagId], name: '小研讨室' });
    const large = await w.room({ capacity: 40, tagIds: [tagId], name: '大教室' });
    await w.room({ capacity: 60, name: '无投影' });
    const restricted = await w.room({ capacity: 20, tagIds: [tagId], name: '限本院' });
    const rules = await w.school.client.post(`${API}/admin/rooms/rules`, {
      roomIds: [restricted],
      rules: { departmentOnly: true },
    });
    expect(rules.statusCode, rules.body).toBe(200);
    // The small room's afternoon is taken.
    const other = await signIn(t);
    const taken = await book(other.client, [
      { roomId: small, day: '2026-12-08', start: 840, end: 930 },
    ]);
    await decide(w.school.client, 'approve', taken.bookingIds);

    const user = await signIn(t);
    fake.replies.push(
      toolCall({
        day: '2026-12-08',
        attendees: 6,
        earliest: '13:00',
        latest: '18:00',
        duration: 90,
        tags: ['projector'],
      }),
    );
    const res = await user.client.post(`${API}/assistant`, {
      message: '明天下午找个有投影的地方，6 个人，一个半小时',
      history: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好，需要预约什么样的房间？' },
        { role: 'user', content: '后天上午，6 个人，要投影' },
        {
          role: 'search',
          query: {
            day: '2026-12-09',
            attendees: 6,
            earliest: 480,
            latest: 720,
            duration: null,
            tags: ['projector'],
            campus: null,
          },
          shown: [{ room: 'R-1', start: 480, end: 580 }],
        },
        { role: 'user', content: '东校区呢' },
        {
          role: 'search',
          query: {
            day: '2026-12-09',
            attendees: 6,
            earliest: 480,
            latest: 720,
            duration: 90,
            tags: [],
            campus: 'east',
          },
          shown: [],
        },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    const reply = res.json<AssistantReply>();
    expect(reply.kind).toBe('results');
    if (reply.kind !== 'results') return;
    expect(reply.query).toMatchObject({
      day: '2026-12-08',
      attendees: 6,
      earliest: 780,
      latest: 1080,
      duration: 90,
      tags: [{ id: tagId, code: 'projector', name: '投影仪' }],
      campus: null,
      keywords: [],
    });
    // The model did not answer the second round: the server's own choice is shown.
    expect(reply.message).toBeNull();
    expect(fake.requests).toHaveLength(2);
    // Smallest fitting room first; no projector-less or department-only rooms.
    expect(reply.options.map((o) => [o.room.id, o.start, o.end, o.class])).toEqual([
      [large, 840, 930, 'pending'],
      [small, 930, 1020, 'pending'],
      [large, 930, 1020, 'pending'],
    ]);

    const sent = fake.requests[0];
    expect(sent?.auth).toBe('Bearer test-key-not-secret');
    expect(sent?.body).toMatchObject({ model: 'test-model', tool_choice: 'auto', stream: false });
    const messages = sent?.body.messages as { role: string; content: string }[];
    expect(messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    // Earlier searches go back as calls of the tool with what was shown, never as prose the
    // model could imitate.
    const search = (id: string, args: Record<string, unknown>) => ({
      role: 'assistant',
      content: '',
      tool_calls: [
        { id, type: 'function', function: { name: 'find_rooms', arguments: JSON.stringify(args) } },
      ],
    });
    expect(messages.slice(4, 9)).toEqual([
      search('call_4', {
        day: '2026-12-09',
        attendees: 6,
        earliest: '08:00',
        latest: '12:00',
        tags: ['projector'],
      }),
      {
        role: 'tool',
        tool_call_id: 'call_4',
        content: 'Options shown to the person: R-1 08:00-09:40.',
      },
      { role: 'user', content: '东校区呢' },
      search('call_6', {
        day: '2026-12-09',
        attendees: 6,
        earliest: '08:00',
        latest: '12:00',
        duration: 90,
        campus: 'east',
      }),
      {
        role: 'tool',
        tool_call_id: 'call_6',
        content: 'No options were shown for that search.',
      },
    ]);
    expect(messages[0]?.content).toContain('Today is 2026-12-07 (Monday)');
    expect(messages[0]?.content).toContain('projector = 投影仪 / Projector');
    // Nothing about the person goes to the provider.
    expect(JSON.stringify(sent?.body)).not.toContain(user.username);
  });

  it('passes the model’s questions back and rejects conditions it made up', async () => {
    const user = await signIn(t);
    fake.replies.push(textReply('请问是哪一天？'));
    const ask = await user.client.post(`${API}/assistant`, { message: '我想借个教室' });
    expect(ask.json<AssistantReply>()).toEqual({ kind: 'clarify', message: '请问是哪一天？' });

    for (const args of [
      { day: '2026-02-30' },
      { day: '2026-12-08', tags: ['laser'] },
      { day: '2026-12-08', resource: '教\n室' },
      { day: '2026-12-08', resource: '字'.repeat(121) },
      { day: '2026-12-08', earliest: '18:00', latest: '13:00' },
      { day: 'tomorrow' },
    ]) {
      fake.replies.push(toolCall(args));
      const res = await user.client.post(`${API}/assistant`, { message: '明天' });
      expect(res.json<AssistantReply>(), JSON.stringify(args)).toEqual({
        kind: 'clarify',
        message: null,
      });
    }

    fake.replies.push(toolCall({ day: '2026-12-05' }));
    const past = await user.client.post(`${API}/assistant`, { message: '上周六' });
    const noSlots = past.json<AssistantReply>();
    expect(noSlots).toMatchObject({ kind: 'results', options: [] });
    expect(noSlots).not.toHaveProperty('unconfirmed');
  });

  it('reports provider failures and limits use per person', async () => {
    const user = await signIn(t);
    fake.replies.push(500);
    expect(errorCode(await user.client.post(`${API}/assistant`, { message: '明天' }))).toBe(
      'UPSTREAM_FAILED',
    );
    fake.replies.push({ unexpected: true });
    expect(
      (await user.client.post(`${API}/assistant`, { message: '明天' })).json<AssistantReply>(),
    ).toEqual({ kind: 'clarify', message: null });
    expect(errorCode(await user.client.post(`${API}/assistant`, { message: '' }))).toBe(
      'VALIDATION_FAILED',
    );

    await t.ctx.db.query(sql`
      insert into rate_limits (key, window_start, count)
      values (${`assistant:user:${user.userId}`}, app_now(), 20)
      on conflict (key) do update set count = 20, window_start = app_now()`);
    const before = fake.requests.length;
    const siteUse = async () =>
      (
        await t.ctx.db.one<{ count: number }>(
          sql`select count from rate_limits where key = 'assistant:site'`,
        )
      )?.count ?? 0;
    const siteBefore = await siteUse();
    expect(errorCode(await user.client.post(`${API}/assistant`, { message: '明天' }))).toBe(
      'RATE_LIMITED',
    );
    expect(fake.requests.length).toBe(before);
    // Requests refused for the person's own limit leave the site's allowance alone.
    expect(await siteUse()).toBe(siteBefore);
  });

  it('refuses everyone once the site allowance is used, without charging them for it', async () => {
    const user = await signIn(t);
    await t.ctx.db.query(sql`
      insert into rate_limits (key, window_start, count) values ('assistant:site', app_now(), 300)
      on conflict (key) do update set count = 300, window_start = app_now()`);
    const holder = await t.ctx.db.pool.connect();
    try {
      await holder.query('begin');
      await holder.query(`select count from rate_limits where key = 'assistant:site' for update`);
      const before = fake.requests.length;
      expect(errorCode(await user.client.post(`${API}/assistant`, { message: '明天' }))).toBe(
        'RATE_LIMITED',
      );
      expect(fake.requests.length).toBe(before);
      const mine = await t.ctx.db.one<{ count: number }>(sql`
        select count from rate_limits where key = ${`assistant:user:${user.userId}`}`);
      expect(mine).toBeUndefined();
    } finally {
      await holder.query('rollback');
      holder.release();
      await t.ctx.db.query(sql`delete from rate_limits where key = 'assistant:site'`);
    }
  });

  it('charges only the person who gets the last request of the hour', async () => {
    const [first, second] = [await signIn(t), await signIn(t)];
    await t.ctx.db.query(sql`
      insert into rate_limits (key, window_start, count) values ('assistant:site', app_now(), 299)
      on conflict (key) do update set count = 299, window_start = app_now()`);
    const holder = await t.ctx.db.pool.connect();
    try {
      // Both requests reach the site's counter while it is held, then race for the last one.
      await holder.query('begin');
      await holder.query(`select count from rate_limits where key = 'assistant:site' for update`);
      fake.replies.push(textReply('请问是哪一天？'));
      const before = fake.requests.length;
      const asked = Promise.all(
        [first, second].map((who) => who.client.post(`${API}/assistant`, { message: '明天' })),
      );
      await lockWaiters(t, 2);
      await holder.query('commit');
      const answers = await asked;
      expect(answers.map((res) => res.statusCode).sort()).toEqual([200, 429]);
      expect(fake.requests.length).toBe(before + 1);

      const counts = await t.ctx.db.query<{ key: string; count: number }>(sql`
        select key, count from rate_limits
        where key = any(${sql.param([
          'assistant:site',
          `assistant:user:${first.userId}`,
          `assistant:user:${second.userId}`,
        ])}::text[])`);
      const winner = answers[0]?.statusCode === 200 ? first : second;
      expect(Object.fromEntries(counts.map((c) => [c.key, c.count]))).toEqual({
        'assistant:site': 300,
        [`assistant:user:${winner.userId}`]: 1,
      });
    } finally {
      await holder.query('rollback');
      holder.release();
      await t.ctx.db.query(sql`delete from rate_limits where key = 'assistant:site'`);
    }
  });

  it('is off unless configured', async () => {
    const off = await createTestApp();
    try {
      const user = await signIn(off);
      expect(errorCode(await user.client.post(`${API}/assistant`, { message: '明天' }))).toBe(
        'FEATURE_DISABLED',
      );
      const session = await user.client.get(`${API}/auth/session`);
      expect(session.json<{ site: { assistant: boolean } }>().site.assistant).toBe(false);
    } finally {
      await off.close();
    }
  });
});

describe('picking by the room descriptions', () => {
  interface Sent {
    role: string;
    content: string;
    tool_call_id?: string;
    tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  }
  const messagesOf = (i: number) => fake.requests[i]?.body.messages as Sent[];
  const codeOf = async (id: string) =>
    (await t.ctx.db.one<{ code: string }>(sql`select code from rooms where id = ${id}`))?.code ??
    '';

  let quiet: string;
  let road: string;
  let hall: string;
  const search = {
    day: '2026-12-08',
    attendees: 4,
    earliest: '08:00',
    latest: '11:00',
    tags: ['piano'],
    resource: '琴房',
    keywords: ['安静', ' 安静 ', '钢琴'],
  };
  beforeAll(async () => {
    const tag = await w.school.client.post(`${API}/admin/catalog/tags`, {
      code: 'piano',
      name: '钢琴',
      nameEn: 'Piano',
    });
    expect(tag.statusCode, tag.body).toBe(200);
    const tagIds = [tag.json<{ id: string }>().id];
    quiet = await w.room({
      code: 'ÄA',
      name: '琴房甲',
      capacity: 10,
      tagIds,
      description: '安静的琴房，有一台立式钢琴。',
      descriptionEn: 'A quiet practice room with an upright piano.',
    });
    road = await w.room({
      code: 'Road-B',
      name: '琴房乙',
      capacity: 6,
      tagIds,
      description: '靠近马路，白天较吵。',
    });
    hall = await w.room({
      code: 'road-b',
      name: '排练厅',
      capacity: 40,
      tagIds,
      description: '适合合唱排练。' + '宽敞明亮。'.repeat(100),
    });
    // A manager's phone and e-mail are shown on the room page, never to the model.
    const manager = await signIn(t, { grants: [quiet] });
    const phone = await manager.client.patch(`${API}/me`, { phone: '010-5555 0199' });
    expect(phone.statusCode, phone.body).toBe(200);
  });

  it('sends the free rooms with their descriptions and shows what the model picked', async () => {
    const user = await signIn(t);
    fake.replies.push(
      toolCall(search),
      pickCall({ options: [4, 1, 99, 4], message: '琴房甲的简介写着安静，还有钢琴。' }),
    );
    const res = await user.client.post(`${API}/assistant`, {
      message: '明天上午找个安静的琴房，4 个人',
    });
    expect(res.statusCode, res.body).toBe(200);
    const reply = res.json<AssistantReply>();
    if (reply.kind !== 'results') throw new Error(res.body);
    expect(reply.query.resource).toBe('琴房');
    expect(reply.query.keywords).toEqual(['安静', '钢琴']);
    // The model's order, without numbers it was not given or gave twice.
    expect(reply.options.map((o) => [o.room.id, o.start])).toEqual([
      [quiet, 570],
      [quiet, 480],
    ]);
    expect(reply.message).toBe('琴房甲的简介写着安静，还有钢琴。');

    expect(fake.requests).toHaveLength(2);
    const first = fake.requests[0]?.body.tools as { function: { name: string } }[];
    expect(first.map((x) => x.function.name)).toEqual(['find_rooms']);
    const second = fake.requests[1]?.body.tools as { function: { name: string } }[];
    expect(second.map((x) => x.function.name)).toEqual(['find_rooms', 'show_options']);
    const messages = messagesOf(1);
    const [call, result] = messages.slice(-2);
    expect(call).toMatchObject({ role: 'assistant' });
    expect(call?.tool_calls?.[0]?.function).toEqual({
      name: 'find_rooms',
      arguments: JSON.stringify(search),
    });
    expect(result).toMatchObject({ role: 'tool', tool_call_id: call?.tool_calls?.[0]?.id });
    const sent = JSON.parse(result?.content ?? '') as {
      options: {
        n: number;
        resource: string;
        time: string;
        description?: string;
        descriptionEn?: string;
      }[];
    };
    // Rooms that mention the keywords first, then the smaller ones; listed by time.
    const [q, r, h] = await Promise.all([codeOf(quiet), codeOf(road), codeOf(hall)]);
    expect(sent.options.map((o) => [o.n, o.resource, o.time])).toEqual([
      [1, q, '08:00-09:30'],
      [2, r, '08:00-09:30'],
      [3, h, '08:00-09:30'],
      [4, q, '09:30-11:00'],
      [5, r, '09:30-11:00'],
      [6, h, '09:30-11:00'],
    ]);
    expect(sent.options[0]).toMatchObject({
      name: '琴房甲',
      capacity: 10,
      amenities: ['钢琴 / Piano'],
      description: '安静的琴房，有一台立式钢琴。',
      descriptionEn: 'A quiet practice room with an upright piano.',
    });
    expect(sent.options[1]).not.toHaveProperty('descriptionEn');
    // Long descriptions are cut.
    expect(sent.options[2]?.description).toHaveLength(280);
    expect(sent.options[2]?.description?.endsWith('…')).toBe(true);

    const all = JSON.stringify(fake.requests.map((x) => x.body));
    expect(all).not.toContain('5555');
    expect(all).not.toContain(user.username);
  });

  it('shows the server’s own choice when the model’s pick cannot be used', async () => {
    const user = await signIn(t);
    const ask = async (...second: (Record<string, unknown> | number)[]) => {
      fake.replies.length = 0;
      fake.replies.push(toolCall({ ...search, resource: null }), ...second);
      const res = await user.client.post(`${API}/assistant`, {
        message: '明天上午想找个有钢琴的地方，最好安静',
      });
      expect(res.statusCode, res.body).toBe(200);
      const reply = res.json<AssistantReply>();
      if (reply.kind !== 'results') throw new Error(res.body);
      expect(reply.unconfirmed).toBeUndefined();
      return { options: reply.options.map((o) => [o.room.id, o.start]), message: reply.message };
    };
    const fallback = [
      [quiet, 480],
      [road, 480],
      [hall, 480],
      [quiet, 570],
      [road, 570],
      [hall, 570],
    ];
    expect(await ask(pickCall({ options: [99, 0] }))).toEqual({ options: fallback, message: null });
    expect(await ask(pickCall({ options: 'all' }))).toEqual({ options: fallback, message: null });
    expect(await ask(toolCall(search))).toEqual({ options: fallback, message: null });
    expect(await ask(500)).toEqual({ options: fallback, message: null });
    // Text alone comments on the server's choice.
    expect(await ask(textReply('这些都可以。'))).toEqual({
      options: fallback,
      message: '这些都可以。',
    });
    // An empty pick is an answer: none of them fits.
    expect(await ask(pickCall({ options: [], message: '简介里没有提到无障碍通道。' }))).toEqual({
      options: [],
      message: '简介里没有提到无障碍通道。',
    });
  });

  it('treats a blank model resource as an open-ended search', async () => {
    const user = await signIn(t);
    for (const resource of ['', '  \n\t ']) {
      fake.replies.push(toolCall({ ...search, resource }), 503);
      const res = await user.client.post(`${API}/assistant`, { message: '明天上午找个安静的地方' });
      expect(res.statusCode, res.body).toBe(200);
      const reply = res.json<AssistantReply>();
      if (reply.kind !== 'results') throw new Error(res.body);
      expect(reply.query.resource).toBeNull();
      expect(reply.options.length).toBeGreaterThan(0);
      expect(reply.unconfirmed).toBeUndefined();
    }
  });

  it('only offers a verified resource when the model cannot pick', async () => {
    const user = await signIn(t);
    const when = { day: '2026-12-08', earliest: '13:00', latest: '18:00', duration: 120 };
    await w.room({ name: '显微镜实验室', description: '配备显微镜的教室。' });
    const ask = async (
      args: Record<string, unknown>,
      second: Record<string, unknown> | number = 503,
    ) => {
      fake.replies.push(toolCall({ ...when, ...args }), second);
      const res = await user.client.post(`${API}/assistant`, { message: '明天下午用两小时显微镜' });
      expect(res.statusCode, res.body).toBe(200);
      const reply = res.json<AssistantReply>();
      if (reply.kind !== 'results') throw new Error(res.body);
      return {
        rooms: reply.options.map((o) => o.room.id),
        message: reply.message,
        unconfirmed: reply.unconfirmed,
      };
    };
    const unconfirmed = { rooms: [], message: null, unconfirmed: true };
    expect(await ask({ keywords: ['显微镜'] })).toEqual(unconfirmed);
    expect(await ask({ keywords: ['安静', '钢琴'] })).toEqual(unconfirmed);
    expect(await ask({ resource: '显微镜' })).toEqual(unconfirmed);
    expect(await ask({ resource: '显微镜' }, textReply('推荐显微镜实验室。'))).toEqual(unconfirmed);
    expect(await ask({ resource: '显微镜' }, pickCall({ options: [] }))).toEqual({
      rooms: [],
      message: null,
    });
    const scope = await w.room({
      code: 'OPT-01',
      name: '显微镜',
      nameEn: 'Microscope',
      capacity: 1,
    });
    for (const args of [
      { resource: '显微镜' },
      { resource: 'MICROSCOPE' },
      { resource: 'opt-01' },
      { keywords: ['显微镜'] },
    ]) {
      expect(await ask(args)).toEqual({ rooms: [scope], message: null });
    }
    await w.room({ code: 'opt-01', name: '离心机', capacity: 1 });
    expect(await ask({ resource: 'OPT-01' })).toEqual({ rooms: [scope], message: null });
    expect(await ask({ resource: 'Opt-01' })).toEqual(unconfirmed);
  });

  it('reminds the model of the rooms it showed and what it said about them', async () => {
    const user = await signIn(t);
    const q = await codeOf(quiet);
    fake.replies.push(textReply('琴房甲有立式钢琴。'));
    const res = await user.client.post(`${API}/assistant`, {
      message: '第一间有钢琴吗？',
      history: [
        { role: 'user', content: '明天上午找个安静的琴房' },
        {
          role: 'search',
          query: {
            day: '2026-12-08',
            attendees: 4,
            earliest: 480,
            latest: 660,
            duration: null,
            tags: ['piano'],
            campus: null,
            resource: '琴房',
            keywords: ['安静'],
          },
          shown: [
            { room: q.toLowerCase(), start: 480, end: 570 },
            { room: q, start: 570, end: 660 },
            { room: 'GONE-1', start: 480, end: 570 },
            { room: 'Road-B', start: 480, end: 570 },
            { room: 'ROAD-B', start: 570, end: 660 },
          ],
          note: '琴房甲的简介写着安静。',
        },
      ],
    });
    expect(res.json<AssistantReply>()).toEqual({ kind: 'clarify', message: '琴房甲有立式钢琴。' });
    const messages = messagesOf(0);
    expect(messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
    expect(JSON.parse(messages[2]?.tool_calls?.[0]?.function.arguments ?? '')).toMatchObject({
      resource: '琴房',
      keywords: ['安静'],
    });
    expect(messages[3]?.content).toBe(
      `Options shown to the person: ${q.toLowerCase()} 08:00-09:30 (琴房甲, capacity 10: 安静的琴房，有一台立式钢琴。); ` +
        `${q} 09:30-11:00; GONE-1 08:00-09:30; ` +
        'Road-B 08:00-09:30 (琴房乙, capacity 6: 靠近马路，白天较吵。); ROAD-B 09:30-11:00.',
    );
    expect(messages[4]).toEqual({ role: 'assistant', content: '琴房甲的简介写着安静。' });
  });

  it('keeps all times of a requested device ahead of less relevant laboratories', async () => {
    const day = '2026-12-08';
    const device = await w.room({
      code: 'OPT-FLUOR-07',
      name: '双通道荧光显微镜',
      nameEn: 'Dual-channel fluorescence microscope',
    });
    const user = await signIn(t);
    const firstSlot = await book(w.school.client, [{ roomId: device, day, start: 840, end: 930 }]);
    await decide(w.school.client, 'approve', firstSlot.bookingIds);

    // The device competes with 300 smaller labs at both candidate cutoffs. The labs
    // match the preferences and could each displace a later device slot with an 08:00 slot.
    await t.ctx.db.query(sql`
      with labs as (
        insert into rooms (id, code, name, campus_id, building_id, department_id,
                           capacity, description, qr_token)
        select gen_random_uuid(), 'RANK-LAB-' || n, '实验室 ' || n, ${w.catalog.campusId},
               ${w.catalog.buildingId}, ${w.catalog.departmentId}, 1,
               '配备荧光显微镜 (fluorescence microscope, FLUOR-07)，安静、明亮。', 'rank-lab-' || n
        from generate_series(1, 300) n returning id
      )
      insert into room_template_assignments (room_id, effective_from, template_id)
      select id, ${day}, ${w.templateId} from labs`);

    for (const resource of ['OPT-FLUOR-07', '荧光显微镜', 'fluorescence microscope', 'fluor-07']) {
      fake.replies.push(
        toolCall({ day, resource, keywords: ['安静', '明亮'] }),
        pickCall({ options: [1, 11, 12] }),
      );
      const res = await user.client.post(`${API}/assistant`, {
        message: `明天预约${resource}有哪些时段？最好安静、明亮。`,
      });
      expect(res.statusCode, res.body).toBe(200);
      const reply = res.json<AssistantReply>();
      if (reply.kind !== 'results') throw new Error(res.body);
      // In time order: the device and nine labs at 08:00, then the device's later times.
      expect(reply.options.map((o) => [o.room.id, o.start])).toEqual([
        [device, 480],
        [device, 570],
        [device, 930],
      ]);
    }
  });
});
