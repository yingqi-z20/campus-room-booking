import type { Attendance, BookingStatus } from '@rooms/shared/contracts';
import type { ReactNode } from 'react';
import { useI18n } from '../i18n/index.ts';
import { cn } from './button.tsx';

export type Tone = 'neutral' | 'brand' | 'warm' | 'danger' | 'info' | 'muted';

const TONES: Record<Tone, string> = {
  neutral: 'bg-paper text-ink ring-line-strong',
  brand: 'bg-pale text-brand ring-brand/30',
  warm: 'bg-warm-soft text-warm-ink ring-warm/40',
  danger: 'bg-danger-soft text-danger ring-danger/30',
  info: 'bg-info-soft text-info ring-info/30',
  muted: 'bg-paper text-muted ring-line',
};

export function Badge({
  tone = 'neutral',
  children,
  className,
  title,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex max-w-full items-center gap-1 truncate rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset',
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export const STATUS_TONE: Record<BookingStatus, Tone> = {
  pending: 'warm',
  approved: 'brand',
  rejected: 'danger',
  cancelled: 'muted',
  revoked: 'danger',
  expired: 'muted',
};

export function StatusBadge({ status }: { status: BookingStatus }) {
  const { tr } = useI18n();
  return <Badge tone={STATUS_TONE[status]}>{tr(`statuses.${status}`)}</Badge>;
}

const ATTENDANCE_TONE: Record<Attendance, Tone> = {
  expected: 'info',
  checked_in: 'brand',
  no_show: 'danger',
  excused: 'muted',
};

export function AttendanceBadge({ attendance }: { attendance: Attendance }) {
  const { tr } = useI18n();
  return <Badge tone={ATTENDANCE_TONE[attendance]}>{tr(`attendance.${attendance}`)}</Badge>;
}
