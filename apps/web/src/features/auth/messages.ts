import { defineMessages } from '../../i18n/define.ts';

export const auth = defineMessages(
  {
    title: '登录',
    heading: '登录校园资源预约系统',
    intro: '按地点和开放时段，查找并预约教室、设备、运动场地和现场服务。',
    sso: '使用{label}登录',
    ssoHint: '使用学校统一身份认证账号登录，首次登录会自动创建账号。',
    local: '应急管理员登录',
    localHint: '仅供系统管理员在统一身份认证不可用时使用。',
    localOnly: '使用账号和密码登录。',
    username: '账号',
    password: '密码',
    showPassword: '显示密码',
    hidePassword: '隐藏密码',
    submit: '登录',
    noMethod: '当前没有可用的登录方式，请联系管理员。',
    expired: '登录已过期，请重新登录。',
  },
  {
    title: 'Sign in',
    heading: 'Sign in to Campus Resource Booking',
    intro:
      'Find and book classrooms, equipment, sports facilities and on-site services by location and available time.',
    sso: 'Sign in with {label}',
    ssoHint: 'Use your university account. An account is created the first time you sign in.',
    local: 'Emergency administrator sign-in',
    localHint: 'Only for system administrators when university sign-in is unavailable.',
    localOnly: 'Sign in with your username and password.',
    username: 'Username',
    password: 'Password',
    showPassword: 'Show password',
    hidePassword: 'Hide password',
    submit: 'Sign in',
    noMethod: 'No sign-in method is available. Please contact an administrator.',
    expired: 'Your session has ended. Please sign in again.',
  },
);
