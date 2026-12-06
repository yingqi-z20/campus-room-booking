import { defineMessages } from '../../../i18n/define.ts';

/** University-wide settings: the no-show policy and the rules new rooms start with. */
export const systemSettings = defineMessages(
  {
    title: '系统设置',
    description: '全校通用的爽约规则，以及新建资源时采用的预约规则。',
    readOnly: '只有校级管理员可以修改系统设置。',
    lastChange: '最近修改：{name}，{time}',
    lastChangeSystem: '最近修改：{time}',
    neverChanged: '尚未修改，使用系统默认值',
    save: '保存',
    saved: '已保存',
    discard: '放弃修改',
    useDefaults: '填入系统默认值',
    unchanged: '没有需要保存的修改',
    noShow: {
      title: '爽约规则',
      description: '签到窗口结束时仍未签到的预约记为爽约。短时间内爽约过多的用户会被暂时限制预约。',
      summary: '用户在 {window}内爽约 {strikes}，将被限制预约 {restrict}。',
      strikes_one: '{count} 次',
      strikes_other: '{count} 次',
      windowDays: '统计时长',
      windowDaysHint: '按最近多少天内的爽约计数。',
      threshold: '爽约次数',
      thresholdHint: '达到这个次数即限制预约，计入限制的爽约不再重复计数。',
      restrictDays: '限制时长',
      restrictDaysHint: '限制期间不能提交新的预约，已有预约不受影响。',
      times: '次',
      days: '天',
      invalid: '请填写 {min} 到 {max} 之间的整数',
      effect: '修改只影响之后的判定，已经生效的限制不变。',
    },
    defaults: {
      title: '新资源的默认规则',
      description:
        '新建或批量导入资源时采用这些规则，之后可以在每项资源单独修改。修改这里不会影响已有的资源。',
      approvalHint: '自动批准时，不冲突的申请提交后立即生效。',
      checkinHint: '签到窗口内没有签到的预约会记为爽约。',
      window: '开始前 {before}至开始后 {after}',
    },
  },
  {
    title: 'Settings',
    description:
      'The no-show policy of the whole university, and the booking rules that new resources start with.',
    readOnly: 'Only university administrators can change the settings.',
    lastChange: 'Last changed by {name}, {time}',
    lastChangeSystem: 'Last changed {time}',
    neverChanged: 'Never changed; the built-in defaults apply',
    save: 'Save',
    saved: 'Saved',
    discard: 'Discard changes',
    useDefaults: 'Fill in the built-in defaults',
    unchanged: 'There are no changes to save',
    noShow: {
      title: 'No-show policy',
      description:
        'A booking not checked in by the end of its check-in window is a no-show. People with too many no-shows in a short time cannot book for a while.',
      summary: 'People with {strikes} within {window} cannot book for {restrict}.',
      strikes_one: '{count} no-show',
      strikes_other: '{count} no-shows',
      windowDays: 'Counting period',
      windowDaysHint: 'No-shows of this many recent days count.',
      threshold: 'No-shows',
      thresholdHint:
        'Reaching this number restricts booking; no-shows that led to a restriction do not count again.',
      restrictDays: 'Restriction',
      restrictDaysHint: 'During a restriction no new bookings can be made; existing bookings stay.',
      times: 'no-shows',
      days: 'days',
      invalid: 'Enter a whole number from {min} to {max}',
      effect: 'Changes apply to later no-shows; restrictions already in force stay as they are.',
    },
    defaults: {
      title: 'Rules for new resources',
      description:
        'New and imported resources start with these rules; each resource can change them later. Changing them here does not affect existing resources.',
      approvalHint: 'With automatic approval, requests that do not conflict take effect at once.',
      checkinHint: 'Bookings not checked in within the window count as no-shows.',
      window: '{before} before to {after} after the start',
    },
  },
);
