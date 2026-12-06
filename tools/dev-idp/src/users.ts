export interface IdpUser {
  username: string;
  name: string;
  email: string;
  /** Department code as the university directory would send it. */
  department: string | null;
}

export interface Preset {
  username: string;
  name: string;
  department: string | null;
  /** Shown on the login page to explain what the account is for. */
  note: { zh: string; en: string };
}

/**
 * The people of the demo data (`pnpm cli seed:demo`), with their names and department codes,
 * so that signing in as one of them keeps the demo profile. Any other account can be typed in.
 */
export const PRESETS: readonly Preset[] = [
  {
    username: 'demo.admin',
    name: '演示 · 校级管理员',
    department: null,
    note: { zh: '全校管理员', en: 'School administrator' },
  },
  {
    username: 'demo.cs',
    name: '演示 · 计算机学院管理员',
    department: 'cs',
    note: {
      zh: '院系管理员（计算机学院的资源）',
      en: 'Department administrator (Computing resources)',
    },
  },
  {
    username: 'demo.library',
    name: '演示 · 图书馆管理员',
    department: 'library',
    note: {
      zh: '资源管理员（图书馆研讨间与报告厅）',
      en: 'Resource manager (library seminar rooms and lecture hall)',
    },
  },
  {
    username: 'demo.teacher',
    name: '演示 · 李老师',
    department: 'phys',
    note: { zh: '物理学院教师，管理两间研讨室', en: 'Physics teacher who manages two rooms' },
  },
  {
    username: 'demo.student1',
    name: '演示 · 王同学',
    department: 'cs',
    note: { zh: '计算机学院学生', en: 'Computing student' },
  },
  {
    username: 'demo.student2',
    name: '演示 · 陈同学',
    department: 'phys',
    note: { zh: '物理学院学生', en: 'Physics student' },
  },
  {
    username: 'demo.student3',
    name: '演示 · 赵同学',
    department: 'arts',
    note: { zh: '艺术学院学生', en: 'Arts student' },
  },
  {
    username: 'demo.student4',
    name: '演示 · 刘同学',
    department: 'cs',
    note: {
      zh: '计算机学院学生，爽约多次，已被限制预约',
      en: 'Computing student, restricted after several no-shows',
    },
  },
];

export const USERNAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const DEPARTMENT = /^[a-z0-9_-]{1,32}$/;
export const EMAIL = /^[^\s@<>"',;]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
