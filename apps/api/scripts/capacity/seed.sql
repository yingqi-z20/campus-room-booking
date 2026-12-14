-- Synthetic data for the capacity spot check (docs/capacity.md): a large university's rooms,
-- people and half a year of bookings. The runner loads it only into a freshly migrated,
-- empty database named rooms_test_*; never run it against real data.
--
-- Sizes come from settings the runner sets first: cap.rooms, cap.users, cap.bookings,
-- cap.today (campus date), cap.past_days and cap.future_days. Booking popularity is skewed
-- (a few rooms are in high demand, most are booked now and then), statuses depend on
-- whether the session lies in the past, and every approved session fits the room's
-- opening hours without overlapping another one.

select setseed(0.2026);

create temporary table cap_param as
select current_setting('cap.rooms')::int as rooms,
       current_setting('cap.users')::int as users,
       current_setting('cap.bookings')::int as bookings,
       current_setting('cap.today')::date as today,
       current_setting('cap.past_days')::int as past_days,
       current_setting('cap.future_days')::int as future_days,
       (select campus_tz from instance) as tz;

-- Catalog --------------------------------------------------------------------------------

insert into campuses (id, code, name, name_en, sort)
select uuidv7(), 'c' || g, (array['主校区', '东校区', '南校区', '西校区'])[g],
       (array['Main', 'East', 'South', 'West'])[g] || ' Campus', g
from generate_series(1, 4) g;

insert into buildings (id, campus_id, code, name, name_en, sort)
select uuidv7(), c.id, c.code || '-b' || lpad(g::text, 2, '0'),
       c.name || '第' || g || (array['教学楼', '科技楼', '图书馆', '实验楼', '综合楼'])[1 + g % 5],
       (array['Teaching', 'Science', 'Library', 'Laboratory', 'Main'])[1 + g % 5] || ' Building '
         || g || ', ' || c.name_en,
       c.sort * 100 + g
from campuses c, generate_series(1, 20) g;

insert into departments (id, code, name, name_en, sort)
select uuidv7(), 'd' || lpad(n::text, 2, '0'), name, 'School ' || n, n
from unnest(array[
  '计算机学院', '物理学院', '化学学院', '数学学院', '生命科学学院', '经济学院', '管理学院', '法学院',
  '外国语学院', '新闻学院', '艺术学院', '建筑学院', '机械学院', '电子学院', '材料学院', '环境学院',
  '医学院', '药学院', '历史学院', '哲学院', '土木学院', '航天学院', '能源学院', '软件学院',
  '教育学院', '心理学院', '体育学院', '音乐学院', '美术学院', '社会学院', '政治学院', '统计学院',
  '地理学院', '海洋学院', '农学院', '公共卫生学院', '护理学院', '口腔医学院', '金融学院',
  '信息管理学院']) with ordinality as d(name, n);

insert into tags (id, code, name, name_en, sort)
select uuidv7(), code, name, name_en, n
from unnest(
  array['projector', 'whiteboard', 'ac', 'computer', 'mic', 'video', 'piano', 'recording',
        'round_table', 'movable', 'stage', 'mirror', 'speaker', 'camera', 'touch_panel', 'power',
        'wheelchair', 'quiet', 'printer', 'sink', 'lab_bench', 'bookshelf', 'window', 'blackout'],
  array['投影仪', '白板', '空调', '电脑', '话筒', '视频会议', '钢琴', '录播', '圆桌', '可移动桌椅',
        '舞台', '镜墙', '音响', '摄像头', '触控屏', '插座', '无障碍', '安静', '打印机', '水池',
        '实验台', '书架', '采光', '遮光'],
  array['Projector', 'Whiteboard', 'Air conditioning', 'Computers', 'Microphone',
        'Video conferencing', 'Piano', 'Lecture capture', 'Round tables', 'Movable furniture',
        'Stage', 'Mirror wall', 'Speakers', 'Camera', 'Touch panel', 'Power outlets',
        'Step-free access', 'Quiet', 'Printer', 'Sink', 'Lab benches', 'Bookshelves', 'Daylight',
        'Blackout']) with ordinality as t(code, name, name_en, n);

insert into terms (id, name, name_en, first_day, last_day)
select uuidv7(), name, name_en, first_day, first_day + 18 * 7 - 1
from cap_param p,
     lateral (values
       ('本学期', 'This term', p.today - extract(isodow from p.today)::int + 1 - 63),
       ('上学期', 'Last term', p.today - extract(isodow from p.today)::int + 1 - 63 - 22 * 7))
       as t(name, name_en, first_day);

-- People ---------------------------------------------------------------------------------

-- lpad truncates values wider than its second argument. Match JS padStart at every scale.
create function pg_temp.cap_number(n integer, min_digits integer) returns text
  language sql immutable as $$
    select lpad(n::text, greatest(min_digits, length(n::text)), '0')
  $$;

create temporary table cap_user as
select g as ord, uuidv7() as id from cap_param p, generate_series(1, p.users) g;
create index on cap_user (ord);

insert into users (id, username, name, email, department_id, source)
select u.id, 'u' || pg_temp.cap_number(u.ord, 6),
       (array['王', '李', '张', '刘', '陈', '杨', '黄', '赵', '吴', '周', '徐', '孙', '马', '朱', '胡',
              '郭', '何', '林', '罗', '高'])[1 + u.ord % 20]
         || (array['子涵', '浩然', '欣怡', '宇轩', '雨桐', '梓萱', '俊杰', '思远', '一诺', '嘉怡', '晨曦',
                   '博文', '佳琪', '天佑', '诗涵'])[1 + (u.ord / 20) % 15],
       'u' || pg_temp.cap_number(u.ord, 6) || '@example.edu',
       d.ids[1 + u.ord % array_length(d.ids, 1)], 'sso'
from cap_user u, (select array_agg(id order by sort) as ids from departments) d;

insert into users (id, username, name, source) values (uuidv7(), 'cap.admin', '校级管理员', 'admin');
insert into users (id, username, name, department_id, source)
select uuidv7(), 'cap.' || code, name || '管理员', id, 'admin' from departments;
insert into admin_roles (id, user_id, department_id)
select uuidv7(), id, department_id from users where username like 'cap.%';

-- Rooms ----------------------------------------------------------------------------------

-- Templates: class periods (and a second version that adds Saturday morning), open hourly
-- for study spaces, evenings and weekends for rehearsal rooms.
create temporary table cap_template (key text primary key, id uuid, family uuid, version int,
                                     name text, weekly jsonb);
with periods as (
  select '[{"start":480,"end":580,"label":"第1-2节"},{"start":580,"end":680,"label":"第3-4节"},
           {"start":810,"end":910,"label":"第5-6节"},{"start":910,"end":1010,"label":"第7-8节"},
           {"start":1110,"end":1210,"label":"第9-10节"}]'::jsonb as p,
         '[{"start":480,"end":580,"label":"第1-2节"},{"start":580,"end":680,"label":"第3-4节"}]'::jsonb
           as morning
), hourly as (
  select (select jsonb_agg(jsonb_build_object('start', h * 60, 'end', h * 60 + 60, 'label', h || ':00')
                           order by h) from generate_series(8, 21) h) as weekday,
         (select jsonb_agg(jsonb_build_object('start', h * 60, 'end', h * 60 + 60, 'label', h || ':00')
                           order by h) from generate_series(9, 17) h) as weekend,
         (select jsonb_agg(jsonb_build_object('start', h * 60, 'end', h * 60 + 60, 'label', h || ':00')
                           order by h) from generate_series(17, 21) h) as evening,
         (select jsonb_agg(jsonb_build_object('start', h * 60, 'end', h * 60 + 60, 'label', h || ':00')
                           order by h) from generate_series(9, 20) h) as rehearsal
), families as (select uuidv7() as class_family)
insert into cap_template
select 'class', uuidv7(), f.class_family, 1, '标准课时',
       jsonb_build_array(p.p, p.p, p.p, p.p, p.p, '[]'::jsonb, '[]'::jsonb)
from periods p, families f
union all
select 'class2', uuidv7(), f.class_family, 2, '标准课时',
       jsonb_build_array(p.p, p.p, p.p, p.p, p.p, p.morning, '[]'::jsonb)
from periods p, families f
union all
select 'open', uuidv7(), uuidv7(), 1, '全天开放',
       jsonb_build_array(h.weekday, h.weekday, h.weekday, h.weekday, h.weekday, h.weekend, h.weekend)
from hourly h
union all
select 'evening', uuidv7(), uuidv7(), 1, '晚间与周末',
       jsonb_build_array(h.evening, h.evening, h.evening, h.evening, h.evening, h.rehearsal,
                         h.rehearsal)
from hourly h;

insert into time_templates (id, family_id, version, name, name_en, weekly, created_by)
select t.id, t.family, t.version, t.name, null, t.weekly,
       (select id from users where username = 'cap.admin')
from cap_template t;

-- Kinds of room, with their share, size, opening hours and usual rules.
create temporary table cap_kind (k int primary key, name text, name_en text, share float8,
                                 seats_min int, seats_max int, template text, auto float8,
                                 checkin text);
insert into cap_kind values
  (1, '研讨室', 'Seminar room', 0.20, 6, 16, 'open', 0.7, 'app'),
  (2, '教室', 'Classroom', 0.25, 30, 80, 'class', 0.2, 'none'),
  (3, '多媒体教室', 'Media classroom', 0.15, 60, 150, 'class', 0.2, 'none'),
  (4, '实验室', 'Laboratory', 0.12, 20, 50, 'class', 0.1, 'app'),
  (5, '自习室', 'Study room', 0.10, 20, 100, 'open', 0.9, 'qr'),
  (6, '会议室', 'Meeting room', 0.10, 10, 40, 'open', 0.3, 'app'),
  (7, '琴房', 'Practice room', 0.04, 1, 4, 'evening', 0.6, 'qr'),
  (8, '报告厅', 'Lecture hall', 0.04, 150, 500, 'class', 0.0, 'qr');

-- Popularity follows `ord`: rooms are shuffled first, so demand is spread over campuses.
create temporary table cap_room as
with r as (
  select g - 1 as ord, random() as pick, random() as x, random() as y, random() as z,
         random() as w
  from cap_param p, generate_series(1, p.rooms) g
)
select r.ord, uuidv7() as id,
       coalesce((select k.k from cap_kind k
                  where (select sum(share) from cap_kind j where j.k <= k.k) >= r.pick
                  order by k.k limit 1), 2) as kind,
       r.x, r.y, r.z, r.w
from r;
create index on cap_room (ord);

insert into rooms (id, code, name, name_en, campus_id, building_id, department_id, floor, capacity,
                   description, qr_token, approval_mode, max_advance_days, max_duration_minutes,
                   department_only, checkin_mode)
select r.id,
       upper(b.code) || '-' || lpad(r.ord::text, 5, '0'),
       b.name || ' ' || k.name || ' ' || (fl.floor * 100 + r.ord % 40 + 1),
       k.name_en || ' ' || (fl.floor * 100 + r.ord % 40 + 1) || ', ' || b.name_en,
       b.campus_id, b.id, d.ids[1 + floor(r.w * array_length(d.ids, 1))::int], fl.floor::text,
       seats.n,
       '可容纳 ' || seats.n || ' 人的' || k.name || '。', replace(gen_random_uuid()::text, '-', ''),
       case when r.z < k.auto then 'auto' else 'manual' end,
       case k.template when 'open' then 14 else 60 + 120 * (r.ord % 2) end,
       case k.template when 'open' then 240 end,
       k.k = 4 and r.x < 0.5,
       case when k.checkin = 'none' then case when r.z < 0.3 then 'app' else 'none' end
            else k.checkin end
from cap_room r
join cap_kind k on k.k = r.kind
cross join lateral (select 1 + floor(r.x * 8)::int as floor) fl
cross join lateral (select k.seats_min + floor(r.y * (k.seats_max - k.seats_min + 1))::int as n) seats
cross join lateral (select b.* from buildings b order by b.sort offset (r.ord * 7919) % 80 limit 1) b
cross join (select array_agg(id order by sort) as ids from departments) d;

insert into room_tags (room_id, tag_id)
select r.id, t.id
from cap_room r join tags t on case t.code
  when 'projector' then r.kind in (2, 3, 6, 8) or (r.kind = 1 and r.x > 0.5)
  when 'whiteboard' then r.kind in (1, 2, 4, 6) and r.y > 0.2
  when 'ac' then r.z > 0.15
  when 'computer' then r.kind in (3, 4)
  when 'mic' then r.kind in (3, 8)
  when 'video' then r.kind = 6 and r.x > 0.4
  when 'piano' then r.kind = 7
  when 'recording' then r.kind in (3, 8) and r.y > 0.6
  when 'round_table' then r.kind = 1 and r.z > 0.5
  when 'movable' then r.kind in (1, 2) and r.x < 0.3
  when 'stage' then r.kind = 8
  when 'quiet' then r.kind = 5
  when 'power' then r.kind in (1, 5) and r.y > 0.3
  when 'wheelchair' then r.x * r.y < 0.3
  when 'lab_bench' then r.kind = 4
  else false end;

-- Each room got its template before the data starts; every fifth classroom switched to the
-- second version some weeks ago. The whole university closed for two days.
insert into room_template_assignments (room_id, effective_from, template_id, created_by)
select r.id, p.today - p.past_days - 30, t.id, (select id from users where username = 'cap.admin')
from cap_room r join cap_kind k on k.k = r.kind join cap_template t on t.key = k.template,
     cap_param p;
insert into room_template_assignments (room_id, effective_from, template_id, created_by)
select r.id, p.today - 40, (select id from cap_template where key = 'class2'),
       (select id from users where username = 'cap.admin')
from cap_room r join cap_kind k on k.k = r.kind, cap_param p
where k.template = 'class' and r.ord % 5 = 0;

insert into room_day_exceptions (room_id, day, slots, note, created_by)
select r.id, p.today - 61 + i, '[]'::jsonb, '校庆放假', (select id from users where username = 'cap.admin')
from cap_room r, cap_param p, generate_series(0, 1) i;
insert into room_day_exceptions (room_id, day, slots, note, created_by)
select distinct on (r.id, day) r.id, day, '[]'::jsonb, '设备检修',
       (select id from users where username = 'cap.admin')
from cap_param p
cross join lateral (select floor(p.rooms * random())::int as ord,
                           p.today - p.past_days
                             + floor(random() * (p.past_days + p.future_days))::int as day
                    from generate_series(1, p.rooms / 2)) x
join cap_room r on r.ord = x.ord
where day not in (p.today - 61, p.today - 60);

-- Room managers: each looks after five rooms.
create temporary table cap_manager as
select g as m, uuidv7() as id from cap_param p, generate_series(1, (p.rooms + 4) / 5) g;
insert into users (id, username, name, email, source)
select id, 'cap.mgr' || pg_temp.cap_number(m, 4), '资源管理员 ' || m,
       'mgr' || m || '@example.edu', 'admin'
from cap_manager;
insert into room_grants (room_id, user_id, created_by)
select r.id, m.id, (select id from users where username = 'cap.admin')
from cap_room r join cap_manager m on m.m = r.ord / 5 + 1;

-- Bookings -------------------------------------------------------------------------------

-- Random (room, day, period) draws, kept where the room is open, one per period.
create temporary table cap_draw as
with d as (
  select floor(p.rooms * power(random(), 1.6))::int as ord,
         p.today - p.past_days + floor(random() * (p.past_days + p.future_days + 1))::int as day,
         random() as s, random() as k, random() as u, random() as a, random() as c
  from cap_param p, generate_series(1, (p.bookings * 1.7)::int)
)
select r.id as room_id, r.ord as room_ord, d.day,
       (w.arr -> floor(d.s * jsonb_array_length(w.arr))::int ->> 'start')::int as start_min,
       (w.arr -> floor(d.s * jsonb_array_length(w.arr))::int ->> 'end')::int as end_min,
       d.k, d.u, d.a, d.c
from d
join cap_room r on r.ord = d.ord
cross join lateral (
  select t.weekly -> (extract(isodow from d.day)::int - 1) as arr
  from room_template_assignments ta join time_templates t on t.id = ta.template_id
  where ta.room_id = r.id and ta.effective_from <= d.day
  order by ta.effective_from desc limit 1) w
where jsonb_array_length(w.arr) > 0
  and not exists (select 1 from room_day_exceptions e where e.room_id = r.id and e.day = d.day);

create temporary table cap_pick as
select * from (
  select distinct on (room_id, day, start_min) * from cap_draw order by room_id, day, start_min, k
) x
order by k * 7.31 - floor(k * 7.31)
limit (select bookings from cap_param);

create temporary table cap_b as
with p as (select * from cap_param),
base as (
  select k.*, r.approval_mode, r.checkin_mode, r.checkin_open_before, r.checkin_close_after,
         r.capacity, r.department_id, r.code, r.name, r.name_en,
         ((k.day + make_interval(mins => k.start_min)) at time zone p.tz) as starts_at,
         ((k.day + make_interval(mins => k.end_min)) at time zone p.tz) as ends_at,
         u.id as user_id, m.id as manager_id
  from p
  cross join cap_pick k
  join rooms r on r.id = k.room_id
  join cap_user u on u.ord = least(p.users, 1 + floor(p.users * power(k.u, 1.4))::int)
  join cap_manager m on m.m = k.room_ord / 5 + 1
),
statused as (
  select b.*,
         case
           when b.starts_at > clock_timestamp() then
             case when b.k < 0.68 then 'approved' when b.k < 0.90 then 'pending'
                  when b.k < 0.97 then 'cancelled' else 'rejected' end
           else
             case when b.k < 0.76 then 'approved' when b.k < 0.86 then 'cancelled'
                  when b.k < 0.93 then 'rejected' when b.k < 0.98 then 'expired'
                  else 'revoked' end
         end as drawn,
         least(clock_timestamp() - make_interval(mins => 5 + floor(b.c * 600)::int),
               b.starts_at - make_interval(hours => 2 + floor(b.c * 24 * 20)::int)) as created_at
  from base b
),
s as (
  select x.*,
         case when x.approval_mode = 'auto' and x.drawn in ('pending', 'rejected', 'expired')
              then 'approved' else x.drawn end as status
  from statused x
)
select s.*,
       uuidv7(s.created_at - clock_timestamp()) as id,
       uuidv7(s.created_at - clock_timestamp()) as batch_id,
       greatest(1, least(s.capacity, round(s.capacity * (0.2 + 0.6 * s.c))))::int as attendees,
       (array['课程讨论', '课题组周会', '社团活动', '考研复习', '读书会', '学术报告', '排练',
              '项目答辩', '小组作业', '面试辅导'])[1 + floor(s.c * 10)::int % 10] as purpose,
       case
         when s.status = 'pending' then null
         when s.status = 'approved' and s.approval_mode = 'auto' then s.created_at
         when s.status in ('approved', 'rejected') then
           least(s.created_at + interval '5 hours', s.starts_at - interval '1 minute',
                 clock_timestamp())
         when s.status = 'cancelled' then
           least(s.created_at + interval '1 day', s.starts_at - interval '1 minute',
                 clock_timestamp())
         when s.status = 'expired' then s.starts_at
         else least(greatest(s.created_at + interval '1 hour', s.starts_at - interval '1 day'),
                    clock_timestamp())
       end as decided_at,
       case
         when s.status = 'cancelled' then s.user_id
         when s.status in ('rejected', 'revoked') then s.manager_id
         when s.status = 'approved' and s.approval_mode = 'manual' then s.manager_id
       end as decided_by,
       case s.status when 'cancelled' then 'user' when 'rejected' then 'manual'
                     when 'revoked' then 'manual' when 'expired' then 'expired' end
         as outcome_reason,
       case s.status when 'rejected' then '该时段已安排其他活动'
                     when 'revoked' then '院系活动调整，请改约其他时间' end as outcome_note,
       case when s.status = 'approved' then s.checkin_mode else 'none' end as booking_checkin
from s;

alter table cap_b add column opens_at timestamptz, add column closes_at timestamptz,
  add column attendance text, add column checked_in_at timestamptz;
update cap_b set
  opens_at = starts_at - make_interval(mins => checkin_open_before),
  closes_at = starts_at + make_interval(mins => checkin_close_after),
  attendance = case
    when starts_at + make_interval(mins => checkin_close_after) > clock_timestamp() then 'expected'
    when a < 0.86 then 'checked_in' when a < 0.95 then 'no_show' else 'excused' end
where booking_checkin <> 'none';
update cap_b set checked_in_at = starts_at - interval '3 minutes' where attendance = 'checked_in';

-- Leave recent historical sessions outstanding to simulate a stopped worker. Adjust the
-- seed before writing the related audit, review, attendance and notification records.
do $$
declare
  backlog integer := coalesce(current_setting('cap.worker_backlog', true), '0')::int;
begin
  if backlog > 0 then
    with due as (
      select id from cap_b where status = 'expired'
      order by starts_at desc, room_ord limit backlog
    )
    update cap_b b set status = 'pending', decided_at = null, decided_by = null,
      outcome_reason = null, outcome_note = null
    from due where b.id = due.id;

    with missed as (
      select id from cap_b where attendance = 'checked_in'
      order by closes_at desc, room_ord, start_min limit backlog
    )
    update cap_b b set attendance = 'expected', checked_in_at = null
    from missed where b.id = missed.id;
  end if;
end $$;

insert into booking_batches (id, user_id, idempotency_key, request_hash, purpose, attendees, result,
                             created_at)
select batch_id, user_id, 'cap-' || id, md5(id::text), purpose, attendees,
       jsonb_build_object('batchId', batch_id, 'bookingIds', jsonb_build_array(id),
                          'approved', (approval_mode = 'auto')::int,
                          'pending', (approval_mode = 'manual')::int),
       created_at
from cap_b;

insert into bookings (id, batch_id, user_id, room_id, day, start_min, end_min, status, attendees,
                      decided_at, decided_by, outcome_reason, outcome_note, checkin_mode,
                      checkin_opens_at, checkin_closes_at, attendance, checked_in_at, created_at)
select id, batch_id, user_id, room_id, day, start_min, end_min, status, attendees, decided_at,
       decided_by, outcome_reason, outcome_note, booking_checkin, opens_at, closes_at, attendance,
       checked_in_at, created_at
from cap_b;

-- What the bookings left behind -----------------------------------------------------------

insert into attendance_events (id, booking_id, kind, actor_id, note, created_at)
select uuidv7(), id, attendance,
       case attendance when 'checked_in' then user_id when 'excused' then manager_id end,
       case when attendance = 'excused' then '已提前说明情况' end,
       coalesce(checked_in_at, closes_at)
from cap_b where attendance in ('checked_in', 'no_show', 'excused');

insert into no_show_strikes (id, user_id, booking_id, occurred_at, voided)
select uuidv7(), user_id, id, closes_at, attendance = 'excused'
from cap_b where attendance in ('no_show', 'excused');

insert into reviews (booking_id, user_id, room_id, score, body, hidden, created_at)
select id, user_id, room_id, (array[5, 5, 5, 5, 4, 4, 4, 3, 2, 1])[1 + floor(random() * 10)::int],
       (array['设备好用，环境安静。', '空调有点冷，其他都好。', '投影偏暗，建议检修。',
              '位置好找，下次还来。', '桌椅不够，人多时略挤。'])[1 + floor(random() * 5)::int],
       random() < 0.01, ends_at + interval '2 hours'
from cap_b
where status = 'approved' and ends_at < clock_timestamp()
  and coalesce(attendance, 'checked_in') = 'checked_in' and random() < 0.35;

insert into notifications (id, user_id, type, op_id, payload, read_at, created_at)
select uuidv7(n.at - clock_timestamp()), n.user_id, n.type, uuidv7(),
       jsonb_build_object(
         'count', 1,
         'items', jsonb_build_array(jsonb_build_object(
           'bookingId', n.id, 'roomId', n.room_id, 'roomCode', n.code, 'roomName', n.name,
           'roomNameEn', n.name_en, 'day', n.day, 'start', n.start_min, 'end', n.end_min)),
         'reason', n.reason, 'note', n.note, 'until', null),
       case when n.at < clock_timestamp() - interval '3 days' then n.at + interval '1 day' end,
       n.at
from (
  select id, room_id, code, name, name_en, day, start_min, end_min, user_id, decided_at as at,
         'booking_' || case status when 'approved' then 'approved' when 'rejected' then 'rejected'
                                   when 'revoked' then 'revoked' else 'expired' end as type,
         case when status = 'approved' then null else outcome_reason end as reason,
         outcome_note as note
  from cap_b
  where (status in ('approved', 'rejected', 'revoked') and approval_mode = 'manual')
     or status = 'expired'
  union all
  select id, room_id, code, name, name_en, day, start_min, end_min, manager_id, created_at,
         'approval_requested', null, null
  from cap_b where approval_mode = 'manual'
) n;

insert into audit_log (id, actor_id, ip, action, target_type, target_id, room_id, department_id, data,
                       created_at)
select uuidv7(e.at - clock_timestamp()), e.actor, '10.0.0.1'::inet, e.action, 'booking', e.id::text,
       e.room_id, e.department_id,
       jsonb_build_object('day', e.day, 'start', e.start_min, 'end', e.end_min), e.at
from (
  select id, room_id, department_id, day, start_min, end_min, user_id as actor,
         'booking.submit' as action, created_at as at
  from cap_b
  union all
  select id, room_id, department_id, day, start_min, end_min, decided_by,
         'booking.' || case status when 'approved' then 'approve' when 'rejected' then 'reject'
                                   when 'cancelled' then 'cancel' else 'revoke' end,
         decided_at
  from cap_b where decided_by is not null
) e;
