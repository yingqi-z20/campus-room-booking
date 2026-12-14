import { defineMessages } from '../../i18n/define.ts';

export const checkin = defineMessages(
  {
    title: '扫码签到',
    checking: '正在签到…',
    done: '签到成功',
    at: '签到时间 {time}',
    verify: '请核对日期和时段。每次扫码只处理一场，再次扫码可能会为下一场签到。',
    failed: '未能签到',
    retry: '重试',
    mine: '查看我的预约',
    badLink: '签到链接不完整，请重新扫描使用地点的二维码。',
  },
  {
    title: 'Check in',
    checking: 'Checking in…',
    done: 'You are checked in',
    at: 'Checked in at {time}',
    verify:
      'Check the date and time. Each scan covers one session. Scanning again may check you in for the next one.',
    failed: 'Could not check in',
    retry: 'Try again',
    mine: 'My bookings',
    badLink: 'This check-in link is incomplete. Scan the QR code at the booking location again.',
  },
);
