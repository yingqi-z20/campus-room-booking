import { defineMessages } from '../../i18n/define.ts';

export const checkin = defineMessages(
  {
    title: '扫码签到',
    checking: '正在签到…',
    done: '签到成功',
    at: '签到时间 {time}',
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
    failed: 'Could not check in',
    retry: 'Try again',
    mine: 'My bookings',
    badLink: 'This check-in link is incomplete. Scan the QR code at the booking location again.',
  },
);
