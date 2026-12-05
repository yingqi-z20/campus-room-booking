import { defineMessages } from '../../i18n/define.ts';

/** The booking assistant: a request in plain words, answered with times that can be requested. */
export const assistant = defineMessages(
  {
    title: '预约助手',
    description:
      '用一句话说明日期、时间、人数和设备，助手会按真实的开放时间、已有预约和预约规则，找出你可以申请的时段。',
    newChat: '新对话',
    intro: {
      title: '想找什么样的房间？',
      body: '说明日期和大致的时间，再加上人数、需要的设备或其他要求（如钢琴、安静、无障碍）。助手会参考房间简介挑选，是否预约由你自己确认。',
      examples: '可以这样问',
      example1: '明天下午找一间能坐 30 人的教室',
      example2: '下周一上午 9 点到 11 点，需要投影仪',
      example3: '周五晚上，8 个人讨论 2 小时',
      privacy: '你输入的文字会交给语言模型服务处理，请不要填写个人信息。',
    },
    conversation: '对话',
    youSaid: '你说：',
    botSaid: '助手：',
    thinking: '正在查找…',
    input: '描述你的需求',
    placeholder: '例如：明天下午 2 点到 4 点，30 人，需要投影仪',
    send: '发送',
    sendHint: 'Enter 发送，Shift + Enter 换行',
    failed: '没有得到回复：{message}',
    clarifyFallback: '没能理解这个需求。请说明日期，以及大致的时间和人数。',
    query: {
      label: '查找条件',
      allDay: '全天',
      people_one: '{count} 人',
      people_other: '{count} 人',
      hours_one: '连续 {count} 小时',
      hours_other: '连续 {count} 小时',
      minutes_one: '连续 {count} 分钟',
      minutes_other: '连续 {count} 分钟',
      keyword: '“{word}”',
    },
    results_one: '找到 {count} 个可以申请的时段',
    results_other: '找到 {count} 个可以申请的时段',
    resultsNote:
      '助手参考房间简介挑出最合适的，最多 6 个时段。是否空闲以系统为准，提交预约前还会再检查一次。',
    noResults: '没有找到可以申请的时段',
    noResultsHint: '可以换一天、放宽时间段或减少设备要求再问一次，也可以在空间目录中自己查找。',
    browse: '去空间目录',
    option: {
      pick: '{day} · 点选时段加入预约清单',
      label: '加入预约清单：{room}，{time}',
    },
  },
  {
    title: 'Booking assistant',
    description:
      'Describe the date, time, number of people and equipment in your own words. The assistant finds times you can request, using the real opening hours, bookings and booking rules.',
    newChat: 'New conversation',
    intro: {
      title: 'What kind of room do you need?',
      body: 'Say the date and roughly the time, plus the number of people, equipment or other needs (a piano, quiet, step-free access). The assistant reads the room descriptions to pick; you decide what to book.',
      examples: 'Try asking',
      example1: 'A room for 30 people tomorrow afternoon',
      example2: 'Next Monday from 9 to 11 am, with a projector',
      example3: 'Friday evening, 8 people, for 2 hours',
      privacy:
        'What you type is processed by a language model service. Do not include personal information.',
    },
    conversation: 'Conversation',
    youSaid: 'You said: ',
    botSaid: 'Assistant: ',
    thinking: 'Searching…',
    input: 'Describe what you need',
    placeholder: 'For example: tomorrow 2 to 4 pm, 30 people, with a projector',
    send: 'Send',
    sendHint: 'Enter to send, Shift + Enter for a new line',
    failed: 'No answer: {message}',
    clarifyFallback:
      'I could not work that out. Please give the date, and roughly the time and the number of people.',
    query: {
      label: 'Searched for',
      allDay: 'All day',
      people_one: '{count} person',
      people_other: '{count} people',
      hours_one: '{count} hour in one go',
      hours_other: '{count} hours in one go',
      minutes_one: '{count} minute in one go',
      minutes_other: '{count} minutes in one go',
      keyword: '“{word}”',
    },
    results_one: 'Found {count} time you can request',
    results_other: 'Found {count} times you can request',
    resultsNote:
      'Picked with the help of the room descriptions, at most 6 times. Whether a room is free comes from the system, and everything is checked again before you submit.',
    noResults: 'No times you can request',
    noResultsHint:
      'Ask again with another day, a wider time range or less equipment, or search the directory yourself.',
    browse: 'Open the directory',
    option: {
      pick: '{day} · pick a time to add it to your booking list',
      label: 'Add to booking list: {room}, {time}',
    },
  },
);
