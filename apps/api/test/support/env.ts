export const TEST_CAMPUS_TZ = 'Asia/Shanghai';

/** Connection to a database where the test user may CREATE DATABASE. */
export function maintenanceUrl(): string {
  return process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/postgres';
}

export function databaseUrl(name: string): string {
  const url = new URL(maintenanceUrl());
  url.pathname = `/${name}`;
  return url.toString();
}
