import { defineMessages } from '../../i18n/define.ts';

/** The booking assistant: a request in plain words, answered with times that can be requested. */
export const assistant = defineMessages(
  {
    title: '预约助手',
    description:
      '告诉助手你想预约什么、哪天使用。它会按开放时间、已有预约和预约规则查找可申请的时段。',
    newChat: '新对话',
    intro: {
      title: '你想预约什么？',
      body: '说明日期、大致时段和使用人数。如果还需要配套设施，例如教室需要投影仪，也可以一起说明。',
      examples: '可以这样问',
      example1: '明天下午找一间能坐 30 人的教室',
      example2: '明天下午用两小时显微镜',
      example3: '周五晚上预约羽毛球场',
      privacy: '你输入的文字会交给语言模型服务处理，请不要填写个人信息。',
    },
    conversation: '对话',
    youSaid: '你说：',
    botSaid: '助手：',
    thinking: '正在查找…',
    input: '描述你的需求',
    placeholder: '例如：明天下午 2 点到 4 点想用显微镜',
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
      '助手参考资源简介挑出最合适的，最多 6 个时段。是否空闲以系统为准，提交预约前还会再检查一次。',
    noResults: '没有找到可以申请的时段',
    noResultsHint: '可以换一天、放宽时间段或调整筛选条件，也可以在资源目录中自己查找。',
    unconfirmed: '暂时无法确认哪些资源符合你的需求',
    unconfirmedHint: '有资源在这段时间可以申请。请提供具体的资源名称或编号，或到资源目录中查看。',
    browse: '去资源目录',
    option: {
      pick: '{day} · 点选时段加入预约清单',
      label: '加入预约清单：{room}，{time}',
    },
  },
  {
    title: 'Booking assistant',
    description:
      'Say what you want to book and on which day. The assistant checks opening hours, existing bookings and booking rules to find available times.',
    newChat: 'New conversation',
    intro: {
      title: 'What would you like to book?',
      body: 'Include the date, approximate time and group size. Mention any amenities you need, such as a projector for a classroom.',
      examples: 'Try asking',
      example1: 'A classroom for 30 people tomorrow afternoon',
      example2: 'Use a microscope for two hours tomorrow afternoon',
      example3: 'Book a badminton court on Friday evening',
      privacy:
        'What you type is processed by a language model service. Do not include personal information.',
    },
    conversation: 'Conversation',
    youSaid: 'You said: ',
    botSaid: 'Assistant: ',
    thinking: 'Searching…',
    input: 'Describe what you need',
    placeholder: 'For example, I need a microscope tomorrow from 2 to 4 pm',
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
      'Picked with the help of the resource descriptions, at most 6 times. Whether a resource is free comes from the system, and everything is checked again before you submit.',
    noResults: 'No times you can request',
    noResultsHint:
      'Try another day, a wider time range or different filters, or browse the resource directory.',
    unconfirmed: 'Could not confirm which resources fit your request',
    unconfirmedHint:
      'Some resources have available times. Try a specific resource name or code, or check the directory.',
    browse: 'Open the directory',
    option: {
      pick: '{day} · pick a time to add it to your booking list',
      label: 'Add to booking list: {room}, {time}',
    },
  },
);
