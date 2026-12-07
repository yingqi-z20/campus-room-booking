import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { addDays, weekday } from '@rooms/shared';
import type {
  AssistantReply,
  AssistantRequest,
  AssistantTurn,
  RoomDetail,
  RoomPage,
} from '@rooms/shared/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { infoTools } from '../src/modules/assistant/info.ts';
import { chatWithTools, type ToolSpec } from '../src/modules/assistant/llm.ts';
import { spans } from '../src/modules/assistant/service.ts';
import {
  API,
  createTestApp,
  errorCode,
  lockWaiters,
  signIn,
  type Client,
  type TestApp,
} from './support/app.ts';
import { seedCatalog } from './support/fixtures.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  NOW,
  SLOTS,
  type World,
} from './support/world.ts';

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
      const body = JSON.parse(text) as {
        messages: { tool_calls?: { function: { name: string } }[] }[];
        tools?: { function: { name: string } }[];
      };
      fake.requests.push({ auth: req.headers.authorization, body });
      const reply = fake.replies.shift() ?? 500;
      // Strict gateways validate declarations for tool calls in the replayed messages too.
      const declared = new Set(body.tools?.map((t) => t.function.name));
      if (body.messages.some((m) => m.tool_calls?.some((c) => !declared.has(c.function.name)))) {
        res.writeHead(400).end('Tool call without declaration');
        return;
      }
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
  it('accepts omitted arguments only for a parameterless tool', async () => {
    for (const [name, given, expected] of [
      ['get_my_attendance', undefined, {}],
      ['get_my_attendance', null, {}],
      ['get_my_attendance', '', {}],
      ['get_my_attendance', ' \t ', {}],
      ['get_my_attendance', '{', null],
      ['get_my_bookings', undefined, undefined],
      ['get_my_bookings', null, null],
      ['get_my_bookings', ' ', null],
    ] as const) {
      const request = { type: 'function', function: { name, arguments: given } };
      fake.replies.push({ choices: [{ message: { tool_calls: [request] } }] });
      const { call } = await chatWithTools(t.ctx.config.assistant!, t.ctx.log, [], infoTools);
      expect(call?.name).toBe(name);
      expect(call?.args).toEqual(expected);
      if (expected) expect(call?.raw).toBe('{}');
    }
  });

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
    const tools = sent?.body.tools as { function: ToolSpec }[];
    for (const { function: tool } of tools) {
      if (tool.name === 'get_my_attendance') {
        expect(tool).not.toHaveProperty('parameters');
      } else {
        expect(tool.parameters?.type).toBe('object');
        expect(tool.parameters?.properties).toBeTypeOf('object');
        expect(tool.parameters).not.toHaveProperty('$schema');
      }
    }
    expect(
      tools.find((tool) => tool.function.name === 'get_room_info')?.function.parameters,
    ).toHaveProperty('properties.days.maximum', 7);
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
      { day: '2026-12-08', attendees: true },
      { day: '2026-12-08', duration: [30] },
      { day: '2026-12-08', minRating: ' ' },
      { day: '2026-12-08', minRating: '0x4' },
      { day: '2026-12-08', highestRated: 'sometimes' },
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

  it('asks for the booking date range when the model reverses the dates', async () => {
    const user = await signIn(t);
    const dates = { from: '2026-12-14', to: '2026-12-07' };
    fake.replies.push(toolCall(dates, 'get_my_bookings', '这段时间没有预约。'));
    const reply = await user.client.post(`${API}/assistant`, { message: '查看这段时间的预约' });
    expect(reply.json<AssistantReply>()).toEqual({
      kind: 'clarify',
      message: null,
      detail: { reason: 'reversedBookingDates', ...dates },
    });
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
      history: [{ role: 'info', query: { topic: 'rooms', resources: ['琴房'] }, shown: [] }],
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
    expect(first.map((x) => x.function.name)).toEqual([
      'find_rooms',
      'get_room_info',
      'get_my_bookings',
      'get_my_attendance',
      'get_my_notifications',
    ]);
    const second = fake.requests[1]?.body.tools as { function: { name: string } }[];
    expect(second.map((x) => x.function.name)).toEqual([
      'find_rooms',
      'show_options',
      'get_room_info',
    ]);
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
    const inserted = await t.ctx.db.query<{ id: string }>(sql`
      with labs as (
        insert into rooms (id, code, name, campus_id, building_id, department_id,
                           capacity, description, qr_token)
        select gen_random_uuid(), 'RANK-LAB-' || n, '实验室 ' || n, ${w.catalog.campusId},
               ${w.catalog.buildingId}, ${w.catalog.departmentId}, 1,
               '配备荧光显微镜 (fluorescence microscope, FLUOR-07)，安静、明亮。', 'rank-lab-' || n
        from generate_series(1, 300) n returning id
      )
      insert into room_template_assignments (room_id, effective_from, template_id)
      select id, ${day}, ${w.templateId} from labs returning room_id as id`);
    try {
      for (const resource of [
        'OPT-FLUOR-07',
        '荧光显微镜',
        'fluorescence microscope',
        'fluor-07',
      ]) {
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
    } finally {
      const ids = inserted.map((room) => room.id);
      await t.ctx.db.query(sql`delete from rooms where id = any(${sql.param(ids)}::uuid[])`);
    }
  });
});

describe('looking up resource information and personal records', () => {
  async function info(
    client: Client,
    tool: string,
    args: Record<string, unknown>,
    history: AssistantTurn[] = [],
    earlierLists?: AssistantRequest['earlierLists'],
  ) {
    fake.replies.push(toolCall(args, tool), 503);
    const res = await client.post(`${API}/assistant`, { message: '请查看', history, earlierLists });
    expect(res.statusCode, res.body).toBe(200);
    const reply = res.json<AssistantReply>();
    if (reply.kind !== 'info') throw new Error(res.body);
    expect(reply.message).toBeNull();
    return reply;
  }

  function lastExplanationFacts(): unknown {
    const messages = fake.requests.at(-1)!.body.messages as { content: string }[];
    const explanation = JSON.parse(messages.at(-1)!.content) as { facts: unknown };
    return explanation.facts;
  }

  it('explains an old room choice using the original question and plain lookup facts', async () => {
    const user = await signIn(t);
    await w.room({ code: 'ANSWER-A' });
    const query = { topic: 'rooms', resources: ['ANSWER-A'], sections: ['rules'] } as const;
    const question = 'Does the first room require approval?';
    fake.replies.push(textReply('Approval is required.'));
    const res = await user.client.post(`${API}/assistant`, {
      message: 'I mean ANSWER-A',
      roomInfo: query,
      history: [
        { role: 'user', content: question },
        { role: 'info', query, shown: [] },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ kind: 'info', message: 'Approval is required.' });
    expect(fake.requests).toHaveLength(1);
    const body = fake.requests[0]!.body;
    expect(body).not.toHaveProperty('tools');
    const messages = body.messages as { role: string; content: string }[];
    expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(JSON.parse(messages[1]!.content)).toMatchObject({
      earlierQuestions: [question],
      question: 'I mean ANSWER-A',
      query,
      facts: { items: [{ code: 'ANSWER-A', rules: { approvalMode: 'manual' } }] },
    });
  });

  it('resolves required tag codes exactly or by a unique case fold across the full catalog', async () => {
    const user = await signIn(t);
    const lookup = async (tool: 'find_rooms' | 'get_room_info', tags: string[]) => {
      const args =
        tool === 'find_rooms'
          ? { tags, day: '2026-12-08', earliest: '08:00', latest: '09:30' }
          : { tags };
      fake.replies.push(toolCall(args, tool));
      const res = await user.client.post(`${API}/assistant`, { message: '查看配套设施' });
      expect(res.statusCode, res.body).toBe(200);
      return res.json<AssistantReply>();
    };
    const shownCode = 'fixture-tag-Maße';
    const hiddenCode = 'fixture-tag-MASSE';
    const variant = 'fixture-tag-masse';
    const tagIds: string[] = [];
    const roomIds: string[] = [];
    try {
      const createRoomWithTag = async (code: string, sort: number) => {
        const row = await t.ctx.db.one<{ id: string }>(sql`
          insert into tags (id, code, name, sort) values (uuidv7(), ${code}, ${code}, ${sort})
          returning id`);
        const id = row!.id;
        tagIds.push(id);
        const room = await w.room({ tagIds: [id] });
        roomIds.push(room);
        return { id, room };
      };
      const shown = await createRoomWithTag(shownCode, -1000);
      expect(await lookup('find_rooms', [variant, shownCode])).toMatchObject({
        kind: 'results',
        query: { tags: [{ id: shown.id }] },
        options: [{ room: { id: shown.room } }],
      });
      expect(await lookup('get_room_info', [variant, shownCode])).toMatchObject({
        kind: 'info',
        facts: { items: [{ id: shown.room }] },
      });

      const filler = await t.ctx.db.query<{ id: string }>(sql`
        insert into tags (id, code, name)
        select uuidv7(), 'fixture-tag-padding-' || n, 'padding' from generate_series(1, 200) n
        returning id`);
      tagIds.push(...filler.map((row) => row.id));
      const hidden = await createRoomWithTag(hiddenCode, 1000);
      for (const tool of ['find_rooms', 'get_room_info'] as const) {
        expect(await lookup(tool, [variant])).toMatchObject({ kind: 'clarify' });
        expect(await lookup(tool, [shownCode, 'fixture-tag-unknown'])).toMatchObject({
          kind: 'clarify',
        });
      }
      expect(await lookup('find_rooms', [shownCode])).toMatchObject({
        kind: 'results',
        query: { tags: [{ id: shown.id }] },
        options: [{ room: { id: shown.room } }],
      });
      // find_rooms offers the first 200 tags. An exact off-list spelling cannot select its twin.
      expect(await lookup('find_rooms', [hiddenCode])).toMatchObject({ kind: 'clarify' });
      expect(await lookup('get_room_info', [hiddenCode])).toMatchObject({
        kind: 'info',
        facts: { items: [{ id: hidden.room }] },
      });
    } finally {
      await t.ctx.db.query(sql`delete from rooms where id = any(${sql.param(roomIds)}::uuid[])`);
      await t.ctx.db.query(sql`delete from tags where id = any(${sql.param(tagIds)}::uuid[])`);
    }
  });

  it('keeps named unrated resources in comparisons and only ranks public scores for a broad term', async () => {
    const user = await signIn(t);
    const name = '北辰比较实验区';
    const empty = await w.room({ code: 'A-COMPARE-NEW', name, nameEn: 'Northern Studio' });
    const firstCampus = await seedCatalog(t.ctx.db);
    await t.ctx.db.query(sql`update campuses set sort = -1 where id = ${firstCampus.campusId}`);
    const rated: string[] = [];
    for (let i = 1; i <= 7; i++) {
      rated.push(
        await w.room({
          code: `COMPARE-${i}`,
          name,
          rules: { approvalMode: 'auto' },
          ...(i === 7 ? firstCampus : {}),
        }),
      );
    }
    const day = '2026-12-08';
    const { bookingIds } = await book(
      user.client,
      rated.map((roomId) => ({ roomId, day, start: 480, end: 570 })),
    );
    await t.tdb.setClock('2026-12-08T12:00:00Z');
    try {
      for (const id of bookingIds) {
        const res = await user.client.put(`${API}/bookings/${id}/review`, { score: 4 });
        expect(res.statusCode, res.body).toBe(200);
      }
    } finally {
      await t.tdb.setClock(NOW);
    }
    const lookup = async (resources: string[], minRating?: number) => {
      const { facts } = await info(user.client, 'get_room_info', {
        resources,
        sections: ['rating'],
        highestRated: true,
        minRating,
      });
      if (facts.topic !== 'rooms') throw new Error('expected room facts');
      return facts;
    };
    const pair = await lookup(['a-compare-new', 'COMPARE-1']);
    expect(pair.items.map((r) => [r.id, r.rating])).toEqual([
      [rated[0], { average: 4, count: 1 }],
      [empty, { average: null, count: 0 }],
    ]);
    expect(pair.choices).toEqual([]);
    expect(lastExplanationFacts()).toMatchObject({
      items: [
        { code: 'COMPARE-1' },
        { code: 'A-COMPARE-NEW', rating: { average: null, count: 0 } },
      ],
    });
    const ranking = await lookup([name], 4);
    const expected = [rated[6]!, ...rated.slice(0, 6)];
    expect(ranking.items.map((r) => r.id)).toEqual(expected.slice(0, 6));
    expect(ranking).toMatchObject({
      hasMore: true,
      directoryFilters: { terms: [name], minRating: 4 },
    });
    expect(lastExplanationFacts()).toMatchObject({ hasMore: true });
    const directory = await user.client.get(
      `${API}/rooms?ids=${rated.join(',')}&sort=ratingDesc&pageSize=6`,
    );
    expect(directory.json<RoomPage>().items.map((r) => r.id)).toEqual(expected.slice(0, 6));
    const separateTerms = await lookup(['COMPARE-3', 'COMPARE-2', 'COMPARE-7']);
    expect(separateTerms.items.map((r) => r.id)).toEqual([rated[6], rated[1], rated[2]]);
    expect((await lookup([name, 'COMPARE-'])).directoryFilters).toMatchObject({
      terms: [name, 'COMPARE-'],
      minRating: 1,
    });
    // A separate exact name still gets a comparison card.
    expect((await lookup([name, 'NORTHERN STUDIO'])).items.map((r) => r.id)).toEqual([
      ...expected.slice(0, 5),
      empty,
    ]);
    expect((await lookup(['Northern Stu'])).items).toEqual([]);
    expect((await lookup(['Northern Studio', 'COMPARE-1'], 4)).items.map((r) => r.id)).toEqual([
      rated[0],
    ]);
  });

  it('resolves the requested room before applying its capacity requirement', async () => {
    const user = await signIn(t);
    const exact = await w.room({ code: 'REF-1', capacity: 10 });
    const larger = await w.room({ code: 'REF-10', capacity: 50 });
    const lookup = (resource: string, attendees: number) =>
      info(user.client, 'get_room_info', { resources: [resource], attendees });
    expect((await lookup('ref-1', 10)).facts).toMatchObject({ items: [{ id: exact }] });
    expect((await lookup('ref-1', 20)).facts).toMatchObject({
      items: [],
      choices: [{ term: 'ref-1', matches: [] }],
    });
    expect((await lookup('ref-', 20)).facts).toMatchObject({ items: [{ id: larger }] });
  });

  it('prefers exact location codes and resolves shared building names within a campus', async () => {
    const user = await signIn(t);
    const createEntry = async (
      kind: 'campuses' | 'buildings' | 'departments',
      code: string,
      name: string,
      details: { campusId?: string; nameEn?: string } = {},
    ) => {
      const res = await w.school.client.post(`${API}/admin/catalog/${kind}`, {
        code,
        name,
        ...details,
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json<{ id: string }>().id;
    };
    const campus = await createEntry('campuses', 'Lookup-North', '北部园区', {
      nameEn: 'West Park',
    });
    const otherCampus = await createEntry('campuses', 'LOOKUP-NORTH', 'West Park');
    const building = await createEntry('buildings', 'Lookup-Hall', '同名教学楼', {
      campusId: campus,
    });
    const otherBuilding = await createEntry('buildings', 'LOOKUP-HALL', '同名教学楼', {
      campusId: otherCampus,
    });
    const shortened = await createEntry('buildings', 'YF-BLDG', '逸夫教学楼', { campusId: campus });
    const department = await createEntry('departments', 'Lookup-Dept', '材料院');
    const otherDepartment = await createEntry('departments', 'DEPT-OTHER', 'Lookup-Dept');
    const room = await w.room({ campusId: campus, buildingId: building, departmentId: department });
    await w.room({
      campusId: otherCampus,
      buildingId: otherBuilding,
      departmentId: otherDepartment,
    });

    const lookup = async (roomInfo: NonNullable<AssistantRequest['roomInfo']>) => {
      const res = await user.client.post(`${API}/assistant`, { message: '查看地点', roomInfo });
      expect(res.statusCode, res.body).toBe(200);
      const reply = res.json<AssistantReply>();
      if (reply.kind !== 'info' || reply.facts.topic !== 'rooms') throw new Error(res.body);
      return reply.facts;
    };
    for (const roomInfo of [
      { campus: 'Lookup-North' },
      { building: 'Lookup-Hall' },
      { department: 'lookup-dept' },
      { department: '材料' },
      { campus: '北部园区', building: '同名教学楼' },
    ]) {
      expect(await lookup(roomInfo)).toMatchObject({ items: [{ id: room }] });
    }
    const campuses = (await lookup({ campus: 'lookup-north' })).location;
    expect(campuses?.field).toBe('campus');
    expect(campuses?.matches.map((m) => m.id).sort()).toEqual([campus, otherCampus].sort());
    const bilingual = await lookup({ campus: 'West Park' });
    expect(bilingual.items).toEqual([]);
    expect(bilingual.location?.matches.map((m) => m.id).sort()).toEqual(
      [campus, otherCampus].sort(),
    );
    const buildings = (await lookup({ building: '同名教学楼' })).location;
    expect(buildings?.field).toBe('building');
    expect(new Map(buildings?.matches.map((m) => [m.id, m.campus?.id]))).toEqual(
      new Map([
        [building, campus],
        [otherBuilding, otherCampus],
      ]),
    );
    expect(await lookup({ building: '逸夫楼' })).toMatchObject({
      location: {
        term: '逸夫楼',
        matches: [{ id: shortened, code: 'YF-BLDG', name: '逸夫教学楼' }],
      },
    });
    expect(lastExplanationFacts()).toMatchObject({
      location: { matches: [{ code: 'YF-BLDG', campus: { code: 'Lookup-North' } }] },
    });
    expect(JSON.stringify(lastExplanationFacts())).not.toContain(shortened);
    const annex = await createEntry('buildings', 'YF-ANNEX', '新逸夫楼', { campusId: otherCampus });
    const possible = (await lookup({ building: '逸夫楼' })).location;
    expect(possible?.matches.map((m) => m.id).sort()).toEqual([shortened, annex].sort());
    expect(await lookup({ building: 'YF-BLDG' })).toMatchObject({
      choices: [{ matches: [] }],
      items: [],
    });
    expect(await lookup({ campus: '未建校区' })).toMatchObject({
      items: [],
      choices: [],
      location: { field: 'campus', term: '未建校区', matches: [] },
    });
  });

  it('accepts quoted scalars and optional placeholders only at the model tool boundary', async () => {
    const user = await signIn(t);
    fake.replies.push(
      toolCall({
        day: '2026-12-05',
        resource: null,
        attendees: ' 12 ',
        duration: '90',
        minRating: '4.5',
        highestRated: 'true',
        tags: null,
      }),
    );
    const search = await user.client.post(`${API}/assistant`, { message: '查询可约时段' });
    expect(search.json()).toMatchObject({
      kind: 'results',
      query: { resource: null, attendees: 12, duration: 90, minRating: 4.5, highestRated: true },
    });

    const roomArgs = {
      resources: null,
      sections: null,
      minRating: '4.5',
      attendees: '12',
      days: '2',
      highestRated: 'false',
      from: '',
      campus: '  ',
    };
    const rooms = await info(user.client, 'get_room_info', roomArgs);
    expect(rooms.query).toEqual({
      topic: 'rooms',
      resources: [],
      sections: ['details'],
      minRating: 4.5,
      attendees: 12,
      days: 2,
      highestRated: false,
    });
    const bookings = await info(user.client, 'get_my_bookings', { page: '2', item: null });
    expect(bookings.query).toEqual({ topic: 'bookings', page: 2 });
    const notifications = await info(
      user.client,
      'get_my_notifications',
      { item: '1', unread: null },
      [{ role: 'info', query: { topic: 'notifications' }, shown: [{ id: crypto.randomUUID() }] }],
    );
    expect(notifications.query).toEqual({ topic: 'notifications', item: 1 });
    expect(
      (await info(user.client, 'get_my_notifications', { unread: 'true', older: 'false' })).query,
    ).toEqual({ topic: 'notifications', unread: true, older: false });
    for (const invalid of [
      toolCall({ minRating: '5.1' }, 'get_room_info'),
      toolCall({ page: '1.5' }, 'get_my_bookings'),
      toolCall({ page: true }, 'get_my_bookings'),
      toolCall({ unread: 'no' }, 'get_my_notifications'),
      toolCall({ day: '', highestRated: 'true' }),
    ]) {
      fake.replies.push(invalid);
      const reply = await user.client.post(`${API}/assistant`, { message: '请查看' });
      expect(reply.json()).toEqual({ kind: 'clarify', message: null });
    }

    const direct = await user.client.post(`${API}/assistant`, {
      message: '查询评分',
      roomInfo: { highestRated: 'true' },
    });
    expect(direct.statusCode).toBe(400);
  });

  it('accepts a single text list item from the model and still validates each item', async () => {
    const user = await signIn(t);
    const tag = await w.school.client.post(`${API}/admin/catalog/tags`, {
      code: 'single-tag',
      name: '单个配套',
    });
    const room = await w.room({ code: 'SINGLE-A', tagIds: [tag.json<{ id: string }>().id] });
    const lookup = await info(user.client, 'get_room_info', {
      resources: ' SINGLE-A ',
      sections: 'details',
      tags: 'single-tag',
    });
    expect(lookup).toMatchObject({
      query: { resources: ['SINGLE-A'], sections: ['details'], tags: ['single-tag'] },
      facts: { items: [{ id: room }] },
    });
    const bookings = await info(user.client, 'get_my_bookings', { status: 'approved' });
    expect(bookings.query).toEqual({ topic: 'bookings', status: ['approved'] });
    fake.replies.push(
      toolCall({
        day: '2026-12-05',
        resource: null,
        tags: 'single-tag',
        keywords: 'quiet, bright',
      }),
    );
    const search = await user.client.post(`${API}/assistant`, { message: '查询可约时段' });
    expect(search.json()).toMatchObject({
      kind: 'results',
      query: { tags: [{ code: 'single-tag' }], keywords: ['quiet, bright'] },
    });
    for (const invalid of [
      toolCall({ resources: 'SINGLE-A', sections: 'unknown' }, 'get_room_info'),
      toolCall({ status: 'pending,approved' }, 'get_my_bookings'),
    ]) {
      fake.replies.push(invalid);
      const reply = await user.client.post(`${API}/assistant`, { message: '请查看' });
      expect(reply.json()).toEqual({ kind: 'clarify', message: null });
    }
    const direct = await user.client.post(`${API}/assistant`, {
      message: '查看资源',
      roomInfo: { resources: 'SINGLE-A' },
    });
    expect(direct.statusCode).toBe(400);
  });

  it('reports more matches for ambiguous names and filter-only lookups', async () => {
    const user = await signIn(t);
    const term = '同名研修室';
    const tag = await w.school.client.post(`${API}/admin/catalog/tags`, {
      code: 'seminar-lookup',
      name: '研修配套',
    });
    expect(tag.statusCode, tag.body).toBe(200);
    const tagIds = [tag.json<{ id: string }>().id];
    const codes = Array.from({ length: 6 }, (_, index) => `NAMES-${index + 1}`);
    for (const code of codes) await w.room({ code, name: term, tagIds });
    for (const hasMore of [false, true]) {
      if (hasMore) await w.room({ code: 'NAMES-7', name: term, tagIds });
      const { facts } = await info(user.client, 'get_room_info', { resources: [term] });
      const expected = { choices: [{ term, hasMore, matches: codes.map((code) => ({ code })) }] };
      expect(facts).toMatchObject({ ...expected, items: [] });
      expect(lastExplanationFacts()).toMatchObject(expected);
      const filtered = await info(user.client, 'get_room_info', {
        attendees: 12,
        tags: ['seminar-lookup'],
      });
      expect(filtered.facts).toMatchObject({
        items: codes.map((code) => ({ code })),
        choices: [],
        hasMore,
        ...(hasMore && { directoryFilters: { tagIds, minCapacity: 12 } }),
      });
      expect(lastExplanationFacts()).toMatchObject({ hasMore });
      expect(lastExplanationFacts()).not.toHaveProperty('directoryFilters');
    }
  });

  it('replays separate room candidate groups and accepts earlier flat histories', async () => {
    const user = await signIn(t);
    const roomChoices = [
      { term: '报告厅', codes: ['B-2', 'A-1'] },
      { term: '排练室', codes: ['A-1', 'C-3'] },
    ];
    const id = crypto.randomUUID();
    const query = { topic: 'rooms' as const, resources: roomChoices.map(({ term }) => term) };
    fake.replies.push(textReply('A-1'));
    const response = await user.client.post(`${API}/assistant`, {
      message: '排练室的第一个是哪个编号？',
      history: [
        { role: 'info', query, shown: [{ id, room: 'B-2' }] },
        { role: 'info', query, shown: [{ id, room: 'D-4' }], roomChoices },
      ],
    });
    expect(response.statusCode, response.body).toBe(200);
    const messages = fake.requests[0]!.body.messages as { role: string; content: string }[];
    expect(
      messages.filter((m) => m.role === 'tool').map((m): unknown => JSON.parse(m.content)),
    ).toEqual([
      { shown: [{ n: 1, resource: 'B-2' }] },
      { shown: [{ n: 1, resource: 'D-4' }], roomChoices },
    ]);
  });

  it('keeps the original campus day when a calendar choice is made the following day', async () => {
    const user = await signIn(t);
    const name = '跨日查询实验室';
    await w.room({ code: 'DAY-A', name });
    await w.room({ code: 'DAY-B', name });
    const { query } = await info(user.client, 'get_room_info', {
      resources: [name],
      sections: ['calendar'],
    });
    expect(query).toMatchObject({ from: '2026-12-07' });
    await t.tdb.setClock('2026-12-07T16:00:00Z');
    try {
      fake.replies.push(503);
      const response = await user.client.post(`${API}/assistant`, {
        message: '我指的是 DAY-B',
        roomInfo: { ...query, resources: ['DAY-B'] },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        kind: 'info',
        facts: { items: [{ code: 'DAY-B', calendar: [{ day: '2026-12-07' }] }] },
      });
    } finally {
      await t.tdb.setClock(NOW);
    }
  });

  it('filters personal bookings by the exact room even when only a prefix match has a booking', async () => {
    const user = await signIn(t);
    const exact = await w.room({ code: 'HIST-1' });
    const similar = await w.room({ code: 'HIST-10' });
    const span = { day: '2026-12-08', start: 480, end: 570 };
    await book(user.client, [{ roomId: similar, ...span }]);
    const lookup = (resource: string) => info(user.client, 'get_my_bookings', { resource });
    expect((await lookup('HIST-1')).facts).toMatchObject({ total: 0, items: [] });
    await book(user.client, [{ roomId: exact, ...span, day: '2026-12-09' }]);
    await t.ctx.db.query(sql`update rooms set enabled = false where id = ${exact}`);
    expect((await lookup('hist-1')).facts).toMatchObject({
      total: 1,
      items: [{ room: { id: exact } }],
    });
    expect((await lookup('hist-')).facts).toMatchObject({ total: 2 });
  });

  it('offers a name-contains search only for matching personal bookings and keeps the original filters', async () => {
    const user = await signIn(t);
    const other = await signIn(t);
    await w.room({ code: 'HIST-AUD', name: '报告厅' });
    const annex = await w.room({
      code: 'HIST-AUD-2',
      name: '第二报告厅',
      nameEn: 'HIST-AUD Annex',
    });
    const day = '2026-12-08';
    const { bookingIds } = await book(user.client, [
      { roomId: annex, day, start: 480, end: 570 },
      { roomId: annex, day: '2026-12-09', start: 480, end: 570 },
    ]);
    await book(other.client, [{ roomId: annex, day, start: 840, end: 930 }]);
    const conditions = { from: day, to: day, status: ['pending'] };
    const exact = await info(user.client, 'get_my_bookings', { ...conditions, resource: '报告厅' });
    expect(exact.facts).toMatchObject({ items: [], total: 0, broaderName: '报告厅' });
    expect(lastExplanationFacts()).toMatchObject({ broaderName: '报告厅' });
    const broader = await user.client.post(`${API}/assistant`, {
      message: '查看资源名称含报告厅的预约',
      bookingInfo: { ...conditions, resourceNameContains: '报告厅' },
    });
    expect(broader.json()).toMatchObject({
      kind: 'info',
      facts: { total: 1, items: [{ id: bookingIds[0] }] },
    });
    for (const filter of [{ resource: 'HIST-AUD' }, { resource: '报告厅', status: ['approved'] }]) {
      expect((await info(user.client, 'get_my_bookings', filter)).facts).not.toHaveProperty(
        'broaderName',
      );
    }
  });

  it('keeps booking filters when a later page restates the effective time range', async () => {
    const user = await signIn(t);
    const code = 'IMPLICIT-WHEN';
    const roomId = await w.room({ code, rules: { approvalMode: 'auto' } });
    const other = await w.room({ rules: { approvalMode: 'auto' } });
    const slot = { start: 480, end: 570 };
    const days = ['08', '09', '10', '11', '14', '15', '16'];
    await book(
      user.client,
      days.map((day) => ({ roomId, day: `2026-12-${day}`, ...slot })),
    );
    await book(user.client, [{ roomId: other, day: '2026-12-17', ...slot }]);

    for (const [conditions, when] of [
      [{ resource: code }, 'upcoming'],
      [{ resource: code, status: ['approved'] }, 'all'],
      [{ resource: code, from: '2026-12-08', to: '2026-12-16' }, 'all'],
    ] as const) {
      const first = await info(user.client, 'get_my_bookings', conditions);
      const next = await info(user.client, 'get_my_bookings', { page: 2, when }, [
        personalTurn(first),
      ]);
      expect(next.facts).toMatchObject({ page: 2, total: 7, items: [{ room: { id: roomId } }] });
      expect(next.query).toMatchObject(conditions);
    }
  });

  it('keeps the last bookings list available for ordinal follow-ups after its final page', async () => {
    const user = await signIn(t);
    const roomId = await w.room({ rules: { approvalMode: 'auto' } });
    const days = ['08', '09', '10', '11', '14', '15'];
    await book(
      user.client,
      days.map((day) => ({ roomId, day: `2026-12-${day}`, start: 480, end: 570 })),
    );
    const first = await info(user.client, 'get_my_bookings', {});
    if (first.facts.topic !== 'bookings') throw new Error('expected bookings');
    expect(first.facts.items).toHaveLength(6);
    const history = [personalTurn(first)];
    fake.replies.push(toolCall({ page: 2 }, 'get_my_bookings'));
    const beyond = await user.client.post(`${API}/assistant`, { message: '下一页', history });
    expect(beyond.json()).toEqual({
      kind: 'clarify',
      message: null,
      detail: { reason: 'endOfBookings', lastPage: 1 },
    });
    history.push({ role: 'assistant', content: '符合条件的预约只到第 1 页。' });
    const detail = await info(user.client, 'get_my_bookings', { item: 1 }, history);
    expect(detail.facts).toMatchObject({ items: [{ id: first.facts.items[0]!.id }] });
  });

  it('keeps the previous booking references when approval empties a pending list', async () => {
    const user = await signIn(t);
    const roomId = await w.room();
    const { bookingIds } = await book(user.client, [
      { roomId, day: '2026-12-08', start: 480, end: 570 },
    ]);
    const first = await info(user.client, 'get_my_bookings', { status: ['pending'] });
    expect(first.facts).toMatchObject({ items: [{ id: bookingIds[0], status: 'pending' }] });
    const history = [personalTurn(first)];
    await decide(w.school.client, 'approve', bookingIds);

    fake.replies.push(toolCall({ page: 2 }, 'get_my_bookings'));
    const beyond = await user.client.post(`${API}/assistant`, { message: '下一页', history });
    expect(beyond.json()).toEqual({
      kind: 'clarify',
      message: null,
      detail: { reason: 'noMatchingBookings' },
    });
    history.push({ role: 'assistant', content: '目前没有符合条件的预约。' });
    const detail = await info(user.client, 'get_my_bookings', { item: 1 }, history);
    expect(detail.facts).toMatchObject({ items: [{ id: bookingIds[0], status: 'approved' }] });
  });

  it('explains exhausted notification pages and ordinals outside the most recent list', async () => {
    const user = await signIn(t);
    const shown = Array.from({ length: 4 }, () => ({ id: crypto.randomUUID() }));
    const ask = async (tool: string, args: Record<string, unknown>, history: AssistantTurn[]) => {
      fake.replies.push(toolCall(args, tool));
      const res = await user.client.post(`${API}/assistant`, { message: '继续', history });
      return res.json<AssistantReply>();
    };
    for (const topic of ['notifications', 'bookings'] as const) {
      const history: AssistantTurn[] = [{ role: 'info', query: { topic }, shown }];
      expect(await ask(`get_my_${topic}`, { item: 5 }, history)).toMatchObject({
        kind: 'clarify',
        detail: { reason: 'itemOutOfRange', count: 4 },
      });
      expect(await ask(`get_my_${topic}`, { item: 7 }, history)).toMatchObject({
        detail: { reason: 'itemOutOfRange', count: 4 },
      });
    }
    expect(
      await ask('get_my_notifications', { older: 'true' }, [
        { role: 'info', query: { topic: 'notifications' }, shown },
      ]),
    ).toMatchObject({
      kind: 'clarify',
      detail: { reason: 'endOfNotifications' },
    });
    expect(await ask('get_my_notifications', { older: true }, [])).toEqual({
      kind: 'clarify',
      message: null,
    });
  });

  function personalTurn({
    query,
    facts,
  }: Extract<AssistantReply, { kind: 'info' }>): AssistantTurn {
    if (facts.topic !== 'bookings' && facts.topic !== 'notifications')
      throw new Error('expected personal list or item');
    return {
      role: 'info',
      query,
      shown: facts.items.map(({ id }) => ({ id })),
      nextCursor: facts.topic === 'notifications' ? (facts.nextCursor ?? undefined) : undefined,
    };
  }

  it('keeps available unrated rooms for a rating preference and excludes them for a minimum', async () => {
    const user = await signIn(t);
    const tag = await w.school.client.post(`${API}/admin/catalog/tags`, {
      code: 'unrated-search',
      name: '录音棚',
    });
    expect(tag.statusCode, tag.body).toBe(200);
    const tagIds = [tag.json<{ id: string }>().id];
    const small = await w.room({ tagIds, capacity: 5 });
    const large = await w.room({ tagIds, capacity: 15 });
    const args = {
      day: '2026-12-08',
      earliest: '08:00',
      latest: '09:30',
      tags: ['unrated-search'],
      highestRated: true,
    };
    fake.replies.push(toolCall(args), 503);
    const preferred = await user.client.post(`${API}/assistant`, { message: '评分高的录音棚优先' });
    expect(preferred.json()).toMatchObject({
      kind: 'results',
      options: [small, large].map((id) => ({ room: { id, rating: { average: null, count: 0 } } })),
    });
    fake.replies.push(toolCall({ ...args, minRating: 4 }));
    const required = await user.client.post(`${API}/assistant`, { message: '只要四分及以上的' });
    expect(required.json()).toMatchObject({ kind: 'results', options: [] });
  });

  it('reads visible reviews without a date, compares resources, and ranks before the room and option limits', async () => {
    const user = await signIn(t);
    const top = await w.room({
      code: 'RATE-TOP',
      name: '星图教室甲',
      nameEn: 'Star atlas classroom A',
      descriptionEn: 'An alternative to the Sky classroom.',
      capacity: 800,
      rules: { approvalMode: 'auto' },
      checkin: { mode: 'app' },
    });
    const tie = await w.room({
      code: 'RATE-TIE',
      name: '星图教室乙',
      nameEn: 'Compact Sky classroom',
      capacity: 5,
      rules: { approvalMode: 'auto' },
    });
    const empty = await w.room({ code: 'RATE-NEW', name: '星图教室丙', nameEn: 'Sky classroom' });
    const day = '2026-12-08';
    const slots = [
      { start: 480, end: 570 },
      { start: 570, end: 660 },
      { start: 840, end: 930 },
      { start: 930, end: 1020 },
    ];
    const reviewedIds: string[] = [];
    for (const span of slots) {
      const batch = await book(user.client, [{ roomId: top, day, ...span }]);
      reviewedIds.push(...batch.bookingIds);
    }
    const other = await book(user.client, [{ roomId: tie, day, ...slots[0]! }]);
    await t.tdb.setClock('2026-12-08T12:00:00Z');
    try {
      for (const [i, id] of [...reviewedIds, ...other.bookingIds].entries()) {
        const hidden = i === 2;
        const missed = i === 3;
        const res = await user.client.put(`${API}/bookings/${id}/review`, {
          score: hidden || missed ? 1 : 5,
          body: hidden ? 'hidden-body' : missed ? 'no-show-body' : '安静且采光好',
        });
        expect(res.statusCode, res.body).toBe(200);
        if (hidden) {
          const hide = await w.school.client.post(`${API}/admin/reviews/${id}/moderate`, {
            hidden: true,
          });
          expect(hide.statusCode, hide.body).toBe(200);
        }
        if (missed)
          await t.ctx.db.query(sql`update bookings set attendance = 'no_show' where id = ${id}`);
      }
    } finally {
      await t.tdb.setClock(NOW);
    }
    const { facts } = await info(user.client, 'get_room_info', {
      resources: ['star atlas CLASSROOM A', 'RATE-NEW'],
      sections: ['reviews', 'rules'],
    });
    if (facts.topic !== 'rooms') throw new Error('expected resource facts');
    const detail = (await user.client.get(`${API}/rooms/${top}`)).json<RoomDetail>();
    expect(facts.items.map((r) => [r.id, r.rating])).toEqual([
      [top, detail.rating],
      [empty, { average: null, count: 0 }],
    ]);
    expect(facts.items[0]).toMatchObject({
      rating: { average: 5, count: 2 },
      reviews: { histogram: [0, 0, 0, 0, 2] },
      checkin: { mode: 'app' },
    });
    const sent = JSON.stringify(fake.requests);
    expect(sent).toContain('安静且采光好');
    for (const field of ['hidden-body', 'no-show-body', user.username])
      expect(sent).not.toContain(field);

    const ambiguous = await info(user.client, 'get_room_info', { resources: ['星图教室'] });
    if (ambiguous.facts.topic !== 'rooms') throw new Error('expected room choices');
    expect(ambiguous.facts.items).toEqual([]);
    expect(ambiguous.facts.choices[0]?.term).toBe('星图教室');
    expect(ambiguous.facts.choices[0]?.matches.map((r) => r.id)).toEqual([empty, tie, top]);
    const inserted = await t.ctx.db.query<{ id: string }>(sql`
      insert into rooms (id, code, name, campus_id, building_id, department_id, capacity, qr_token)
      select gen_random_uuid(), 'RATE-SMALL-' || n, '星图教室 ' || n, ${w.catalog.campusId},
        ${w.catalog.buildingId}, ${w.catalog.departmentId}, 1, 'rating-test-' || n from generate_series(1, 301) n
      returning id`);
    try {
      const ranking = await info(user.client, 'get_room_info', {
        resources: ['星图教室'],
        highestRated: true,
      });
      if (ranking.facts.topic !== 'rooms') throw new Error('expected ranked rooms');
      expect(ranking.facts.items.map((r) => r.id)).toEqual([top, tie]);
      const directory = await user.client.get(`${API}/rooms?ids=${tie},${top}&sort=ratingDesc`);
      expect(directory.json<RoomPage>().items.map((r) => r.id)).toEqual([top, tie]);
      const filtered = await info(user.client, 'get_room_info', {
        highestRated: true,
        attendees: 40,
        campus: detail.campus.code,
        building: detail.building.name,
      });
      expect(filtered.facts).toMatchObject({ items: [{ id: top }] });
      fake.replies.push(
        toolCall({
          day: '2026-12-10',
          earliest: '08:00',
          latest: '09:30',
          resource: '星图教室',
          highestRated: true,
        }),
        pickCall({ options: [2, 1], message: '第一项是星图教室乙。' }),
      );
      const preferred = await user.client.post(`${API}/assistant`, {
        message: '可约的星图教室评分优先',
      });
      expect(preferred.json()).toMatchObject({
        kind: 'results',
        options: [{ room: { id: top } }, { room: { id: tie } }],
        message: null,
      });
    } finally {
      const ids = inserted.map((room) => room.id);
      await t.ctx.db.query(sql`delete from rooms where id = any(${sql.param(ids)}::uuid[])`);
    }
    // The two rooms have the same average. The one with more reviews is first, except
    // for the first slot, where it already has an approved booking.
    const next = '2026-12-09';
    await book(user.client, [{ roomId: top, day: next, ...slots[0]! }]);
    fake.replies.push(
      toolCall({
        day: next,
        earliest: '08:00',
        latest: '11:00',
        resource: '星图教室',
        minRating: 4.5,
      }),
      pickCall({ options: [1, 2, 3], message: '第一项是星图教室甲。' }),
    );
    const result = (
      await user.client.post(`${API}/assistant`, { message: '评分 4.5 以上的星图教室' })
    ).json<AssistantReply>();
    if (result.kind !== 'results') throw new Error('expected times');
    expect(result.options).toHaveLength(3);
    expect(result.message).toBe('第一项是星图教室甲。');
    expect(result.options[0]).toMatchObject({
      room: { id: top, rating: detail.rating },
      start: 570,
    });
    expect(result.options.filter((o) => o.room.id === top)).toHaveLength(1);

    // The exact name is unrated. The partial name has fewer reviews than the description match.
    fake.replies.push(
      toolCall({
        day: '2026-12-10',
        earliest: '08:00',
        latest: '09:30',
        resource: 'Sky classroom',
        highestRated: true,
      }),
      pickCall({ options: [3, 2, 1] }),
    );
    const ranked = await user.client.post(`${API}/assistant`, {
      message: 'Sky classroom 优先，有备选时也参考评分',
    });
    const messages = fake.requests.at(-1)!.body.messages as { content: string }[];
    const candidates = JSON.parse(messages.at(-1)!.content) as { options: { resource: string }[] };
    expect(candidates.options.slice(0, 3).map((o) => o.resource)).toEqual([
      'RATE-NEW',
      'RATE-TIE',
      'RATE-TOP',
    ]);
    expect(ranked.json()).toMatchObject({
      kind: 'results',
      options: [empty, tie, top].map((id) => ({ room: { id } })),
    });
  });

  it('reports the check-in window to the model using the database clock', async () => {
    const room = await w.room({
      code: 'WINDOW',
      rules: { approvalMode: 'auto' },
      checkin: { mode: 'app', openBefore: 15, closeAfter: 15 },
    });
    const user = await signIn(t);
    const day = '2026-12-08';
    await book(user.client, [{ roomId: room, day, start: 480, end: 570 }]);
    try {
      for (const [at, campusTime, open] of [
        ['2026-12-07T23:44:59.999Z', '07:44', false],
        ['2026-12-07T23:45:00.000Z', '07:45', true],
        ['2026-12-08T00:14:59.999Z', '08:14', true],
        ['2026-12-08T00:15:00.000Z', '08:15', false],
      ] as const) {
        await t.tdb.setClock(at);
        await info(user.client, 'get_my_bookings', { from: day, to: day });
        expect(lastExplanationFacts()).toMatchObject({
          currentCampusTime: `${day} ${campusTime}`,
          items: [{ checkin: { mode: 'app', attendance: 'expected', windowOpenNow: open } }],
        });
      }
    } finally {
      await t.tdb.setClock(NOW);
    }
  });

  it('keeps contacts, calendar identities, booking purposes and decision notes on the site, including on follow-up', async () => {
    const room = await w.room({ code: 'INFO-A', checkin: { mode: 'qr' } });
    const manager = await signIn(t, { grants: [room], name: 'private-contact-name' });
    const user = await signIn(t);
    const phone = '010-8888 0219';
    expect((await manager.client.patch(`${API}/me`, { phone })).statusCode).toBe(200);
    const slot = { roomId: room, day: '2026-12-10', start: 480, end: 570 };
    const b = await book(user.client, [slot], { purpose: 'private-booking-purpose' });
    await decide(manager.client, 'approve', b.bookingIds);
    const calendar = await info(manager.client, 'get_room_info', {
      resources: ['info-a'],
      sections: ['calendar', 'contacts'],
      from: slot.day,
    });
    expect(calendar.facts).toMatchObject({
      items: [
        {
          contacts: [{ name: 'private-contact-name', phone }],
          calendar: [{ bookings: [{ start: 480, end: 570, status: 'approved' }] }],
        },
      ],
    });
    expect(JSON.stringify(calendar.facts)).not.toContain('private-booking-purpose');
    const mine = await info(user.client, 'get_my_bookings', {
      from: slot.day,
      to: slot.day,
      resource: 'INFO-A',
      status: ['approved'],
    });
    expect(mine.facts).toMatchObject({
      total: 1,
      items: [
        {
          id: b.bookingIds[0],
          purpose: 'private-booking-purpose',
          checkin: { mode: 'qr', opensAt: '2026-12-09T23:45:00.000Z' },
        },
      ],
    });
    const history: AssistantTurn[] = [
      { role: 'info', query: mine.query, shown: [{ id: b.bookingIds[0]!, room: 'INFO-A' }] },
    ];
    await decide(manager.client, 'revoke', b.bookingIds, 'private-decision-note');
    const fresh = await info(
      user.client,
      'get_my_bookings',
      { status: ['approved'], resource: 'INFO-A', item: 1 },
      history,
    );
    expect(fresh.query).toEqual({ topic: 'bookings', item: 1 });
    expect(fresh.facts).toMatchObject({
      items: [{ status: 'revoked', outcome: { note: 'private-decision-note' } }],
    });
    expect(lastExplanationFacts()).toMatchObject({
      items: [{ status: 'revoked', checkin: null }],
    });
    const managersOwn = await info(manager.client, 'get_my_bookings', { item: 1 }, history);
    expect(managersOwn.facts).toMatchObject({ total: 0, items: [] });

    const applicantNews = await info(user.client, 'get_my_notifications', { unread: true });
    if (applicantNews.facts.topic !== 'notifications') throw new Error('expected notifications');
    const revoked = applicantNews.facts.items.find((n) => n.type === 'booking_revoked')!;
    expect(revoked.payload.note).toBe('private-decision-note');
    const read = await user.client.post(`${API}/notifications/read`, { ids: [revoked.id] });
    expect(read.statusCode, read.body).toBe(200);
    const item = applicantNews.facts.items.indexOf(revoked) + 1;
    const readDetail = await info(user.client, 'get_my_notifications', { unread: true, item }, [
      personalTurn(applicantNews),
    ]);
    expect(readDetail.query).toEqual({ topic: 'notifications', item });
    expect(readDetail.facts).toMatchObject({
      items: [{ id: revoked.id, readAt: new Date(NOW).toISOString() }],
    });
    const managersNews = await info(manager.client, 'get_my_notifications', { item: 1 }, [
      { role: 'info', query: applicantNews.query, shown: [{ id: revoked.id }] },
    ]);
    expect(managersNews.facts).toMatchObject({ unread: 0, items: [] });
    const managerInbox = await info(manager.client, 'get_my_notifications', {});
    expect(managerInbox.facts).toMatchObject({ unread: 0, items: [] });

    const restrict = await w.school.client.post(`${API}/admin/restrictions`, {
      userId: user.userId,
      days: 3,
      note: 'private-restriction-note',
    });
    expect(restrict.statusCode, restrict.body).toBe(200);
    expect((await info(user.client, 'get_my_attendance', {})).facts).toMatchObject({
      restrictedUntil: '2026-12-10T01:00:00.000Z',
      restrictions: [{ active: true, note: 'private-restriction-note' }],
    });
    expect((await info(manager.client, 'get_my_attendance', {})).facts).toMatchObject({
      restrictedUntil: null,
      restrictions: [],
    });
    expect(lastExplanationFacts()).toMatchObject({
      allTime: { noShows: 0, voidedNoShows: 0, restrictions: 0 },
      moreRestrictions: false,
      moreStrikes: false,
    });
    const sent = JSON.stringify(fake.requests);
    for (const sensitive of [
      phone,
      'private-contact-name',
      'private-booking-purpose',
      'private-decision-note',
      'private-restriction-note',
      manager.username,
      user.userId,
      b.bookingIds[0]!,
      revoked.id,
    ]) {
      expect(sent).not.toContain(sensitive);
    }
  });

  it('counts all attendance history before truncating the site and model lists', async () => {
    const user = await signIn(t);
    const roomId = await w.room({ rules: { approvalMode: 'auto' }, checkin: { mode: 'app' } });
    const days = Array.from({ length: 17 }, (_, i) => addDays('2026-12-08', i)).filter(
      (day) => weekday(day) <= 5,
    );
    // Submit each period separately so adjacent periods remain distinct bookings.
    for (const { start, end } of SLOTS) {
      await book(
        user.client,
        days.map((day) => ({ roomId, day, start, end })),
      );
    }
    try {
      await t.tdb.setClock('2026-12-25T01:00:00Z');
      await t.ctx.db.query(sql`
        with marked as (
          update bookings set attendance = case when day = '2026-12-08' then 'excused' else 'no_show' end
          where user_id = ${user.userId} returning id, user_id, checkin_closes_at, attendance)
        insert into no_show_strikes (id, booking_id, user_id, occurred_at, voided)
        select gen_random_uuid(), id, user_id, checkin_closes_at, attendance = 'excused' from marked`);
      // The oldest restriction is the only one still active, beyond the site's recent 50.
      await t.ctx.db.query(sql`
        insert into booking_restrictions (id, user_id, source, starts_at, ends_at, created_at)
        select gen_random_uuid(), ${user.userId}, 'manual', app_now() - n * interval '1 day',
               case when n = 52 then app_now() + interval '1 day' else app_now() - interval '1 hour' end,
               app_now() - n * interval '1 day' from generate_series(1, 52) n`);
      const { facts } = await info(user.client, 'get_my_attendance', {});
      if (facts.topic !== 'attendance') throw new Error('expected attendance');
      expect(facts.restrictions).toHaveLength(50);
      expect(facts.strikes).toHaveLength(50);
      expect(lastExplanationFacts()).toMatchObject({
        allTime: { restrictions: 52, noShows: 48, voidedNoShows: 4 },
        cardCounts: { restrictions: 50, strikes: 50 },
        moreRestrictions: true,
        moreStrikes: true,
        restrictedUntil: '2026-12-26 09:00',
      });
      expect(lastExplanationFacts()).toHaveProperty('restrictions.length', 6);
      expect(lastExplanationFacts()).toHaveProperty('strikes.length', 6);
    } finally {
      await t.tdb.setClock(NOW);
    }
  });

  it('filters before paging bookings and continues the personal notification inbox without forwarding its cursor', async () => {
    const user = await signIn(t);
    const room = await w.room({ code: 'PAGE-A', rules: { approvalMode: 'auto' } });
    const days = ['08', '09', '10', '11', '14', '15', '16', '17'];
    await book(
      user.client,
      days.map((d) => ({ roomId: room, day: `2026-12-${d}`, start: 480, end: 570 })),
    );
    const args = {
      when: 'all' as const,
      resource: 'PAGE-A',
      status: ['approved' as const, 'pending' as const],
      from: '2026-12-08',
      to: '2026-12-17',
    };
    const recent = await info(user.client, 'get_my_bookings', args);
    if (recent.facts.topic !== 'bookings') throw new Error('expected bookings');
    expect(recent.facts.total).toBe(8);
    expect(recent.facts.items.map((b) => b.day)).not.toContain('2026-12-08');
    const bookingHistory = [personalTurn(recent)];
    const nextPage = await info(user.client, 'get_my_bookings', { page: 2 }, bookingHistory);
    expect(nextPage.query).toEqual({ topic: 'bookings', ...args, page: 2 });
    expect(nextPage.facts).toMatchObject({
      total: 8,
      page: 2,
      items: [{ day: '2026-12-09' }, { day: '2026-12-08' }],
    });
    const repeated = await info(
      user.client,
      'get_my_bookings',
      { page: 2, resource: 'PAGE-A', status: ['pending', 'approved', 'approved'] },
      bookingHistory,
    );
    expect(repeated.query).toEqual(nextPage.query);
    expect(repeated.facts).toEqual(nextPage.facts);
    const changed = await info(
      user.client,
      'get_my_bookings',
      { page: 2, status: ['approved'] },
      bookingHistory,
    );
    expect(changed.query).toEqual({ topic: 'bookings', page: 2, status: ['approved'] });
    const nextWeek = await info(user.client, 'get_my_bookings', {
      from: '2026-12-14',
      to: '2026-12-20',
      status: ['approved'],
    });
    const allDates = await info(
      user.client,
      'get_my_bookings',
      {
        page: 2,
        status: ['approved'],
        newList: true,
      },
      [personalTurn(nextWeek)],
    );
    expect(allDates.query).toEqual({ topic: 'bookings', page: 2, status: ['approved'] });
    expect(allDates.facts).toEqual(nextPage.facts);
    const firstDetail = await info(user.client, 'get_my_bookings', { item: 1 }, bookingHistory);
    expect(firstDetail.facts).toMatchObject({ items: [{ id: recent.facts.items[0]!.id }] });
    bookingHistory.push(personalTurn(firstDetail));
    const nextDetail = await info(user.client, 'get_my_bookings', { item: 2 }, bookingHistory);
    expect(nextDetail.facts).toMatchObject({ items: [{ id: recent.facts.items[1]!.id }] });
    const ids = recent.facts.items.map((b) => b.id);
    const details = ids.slice(0, 3).flatMap((id, i): AssistantTurn[] => [
      { role: 'user', content: `查看第 ${i + 1} 条预约` },
      { role: 'info', query: { topic: 'bookings', item: i + 1 }, shown: [{ id }] },
    ]);
    const earlierLists: AssistantRequest['earlierLists'] = [{ topic: 'bookings', ids }];
    const fourth = await info(user.client, 'get_my_bookings', { item: 4 }, details, earlierLists);
    expect(fourth.facts).toMatchObject({ items: [{ id: ids[3] }] });
    const resumedPage = await info(user.client, 'get_my_bookings', { page: 2 }, details, [
      { topic: 'bookings', ids, ...args },
    ]);
    expect(resumedPage.query).toEqual(nextPage.query);
    expect(resumedPage.facts).toEqual(nextPage.facts);
    const otherUser = await signIn(t);
    const foreign = await info(
      otherUser.client,
      'get_my_bookings',
      { item: 4 },
      details,
      earlierLists,
    );
    expect(foreign.facts).toMatchObject({ items: [] });
    for (const id of ids) expect(JSON.stringify(fake.requests)).not.toContain(id);
    expect(
      (
        await info(user.client, 'get_my_bookings', {
          ...args,
          from: '2026-12-08',
          to: '2026-12-08',
        })
      ).facts,
    ).toMatchObject({ total: 1, items: [{ day: '2026-12-08' }] });

    const inbox = await signIn(t, { grants: [room] });
    await t.ctx.db.query(sql`
      insert into notifications (id, op_id, user_id, type, payload, created_at)
      select gen_random_uuid(), gen_random_uuid(), ${inbox.userId},
        case when n > 7 then 'approval_requested' else 'booking_approved' end,
        '{"count":1,"items":[],"reason":null,"note":null,"until":null}'::jsonb,
        app_now() + make_interval(mins => n) from generate_series(1, 14) n`);
    const first = await info(inbox.client, 'get_my_notifications', { unread: true });
    if (first.facts.topic !== 'notifications' || !first.facts.nextCursor)
      throw new Error('expected more notifications');
    expect(first.facts.unread).toBe(7);
    expect(first.facts.items.map((n) => n.type)).toEqual(Array(6).fill('booking_approved'));
    const inboxHistory = [personalTurn(first)];
    const detail = await info(inbox.client, 'get_my_notifications', { item: 3 }, inboxHistory);
    expect(detail.facts).toMatchObject({ items: [{ id: first.facts.items[2]!.id }] });
    inboxHistory.push(personalTurn(detail));
    const second = await info(inbox.client, 'get_my_notifications', { older: true }, inboxHistory);
    expect(second.facts).toMatchObject({
      unread: 7,
      nextCursor: null,
      items: [{ type: 'booking_approved' }],
    });
    expect(second.query).toMatchObject({ older: true, unread: true });
    const messages = fake.requests.at(-2)!.body.messages as { role: string; content: string }[];
    expect(
      messages.filter((m) => m.role === 'tool').map((m): unknown => JSON.parse(m.content)),
    ).toEqual([
      { shown: first.facts.items.map((_, i) => ({ n: i + 1 })), more: true },
      { shown: [{ n: 3 }] },
    ]);
    expect(JSON.stringify(fake.requests)).not.toContain(first.facts.nextCursor);
    const continued = await info(
      inbox.client,
      'get_my_notifications',
      { older: true },
      [],
      [
        {
          topic: 'notifications',
          ids: first.facts.items.map((n) => n.id),
          nextCursor: first.facts.nextCursor,
          unread: true,
        },
      ],
    );
    expect(continued.facts).toEqual(second.facts);
    expect(continued.query).toMatchObject({ older: true, unread: true });
    for (const value of [first.facts.nextCursor, ...first.facts.items.map((n) => n.id)]) {
      expect(JSON.stringify(fake.requests)).not.toContain(value);
    }
  });
});
