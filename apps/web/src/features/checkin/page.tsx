import { clock, zonedClock } from '@rooms/shared';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { useFormat } from '../../i18n/format.ts';
import { useI18n } from '../../i18n/index.ts';
import { isApiError } from '../../lib/api.ts';
import { errorMessage } from '../../lib/errors.ts';
import { useTitle } from '../../lib/hooks.ts';
import { isId } from '../../lib/ids.ts';
import { Button, LinkButton } from '../../ui/button.tsx';
import { Card, Loading } from '../../ui/layout.tsx';
import { useRoomCheckin } from '../mine/api.ts';

/** Opened from the QR code printed in a room: checks in at once. */
export function CheckinPage() {
  const { t } = useI18n();
  useTitle(t('checkin.title'));
  const { roomId = '' } = useParams();
  const [params] = useSearchParams();
  const token = params.get('t') ?? '';
  return (
    <div className="mx-auto w-full max-w-md py-6">
      {isId(roomId) && token ? (
        <CheckinRun key={`${roomId}|${token}`} roomId={roomId} token={token} />
      ) : (
        <Outcome ok={false} title={t('checkin.failed')} body={t('checkin.badLink')} />
      )}
    </div>
  );
}

function CheckinRun({ roomId, token }: { roomId: string; token: string }) {
  const { t } = useI18n();
  const format = useFormat();
  const run = useRoomCheckin();
  const started = useRef(false);
  const { mutate } = run;

  useEffect(() => {
    // Once per scan, also under React's development double effects.
    if (started.current) return;
    started.current = true;
    mutate({ roomId, token });
  }, [mutate, roomId, token]);

  if (run.isSuccess) {
    const b = run.data;
    const at = b.checkin.checkedInAt;
    return (
      <Outcome
        ok
        title={t('checkin.done')}
        body={
          <>
            <span className="block text-ink">
              <span className="mr-1.5 font-mono text-xs text-muted">{b.room.code}</span>
              {format.name(b.room)}
            </span>
            <span className="block">
              {format.shortDay(b.day)} {format.span(b)}
            </span>
            {at ? (
              <span className="block">
                {t('checkin.at', { time: clock(zonedClock(Date.parse(at), format.tz).minute) })}
              </span>
            ) : null}
            <span className="mt-2 block">{t('checkin.verify')}</span>
          </>
        }
      />
    );
  }
  if (run.isError) {
    return (
      <Outcome
        ok={false}
        title={t('checkin.failed')}
        body={errorMessage(run.error, format)}
        retry={
          // A wrong code or a room without check-in will not change by trying again.
          isApiError(run.error, 'CHECKIN_TOKEN_INVALID') ||
          isApiError(run.error, 'CHECKIN_NOT_REQUIRED')
            ? undefined
            : () => mutate({ roomId, token })
        }
      />
    );
  }
  return (
    <Card>
      <Loading label={t('checkin.checking')} />
    </Card>
  );
}

function Outcome({
  ok,
  title,
  body,
  retry,
}: {
  ok: boolean;
  title: string;
  body: ReactNode;
  retry?: () => void;
}) {
  const { t } = useI18n();
  return (
    <Card>
      <div
        className="flex flex-col items-center gap-3 py-4 text-center"
        role={ok ? 'status' : 'alert'}
      >
        {ok ? (
          <CircleCheck className="size-12 text-brand" aria-hidden />
        ) : (
          <CircleAlert className="size-12 text-warm" aria-hidden />
        )}
        <h1 className="text-lg font-semibold text-ink">{title}</h1>
        <p className="text-sm leading-relaxed text-muted">{body}</p>
        <div className="mt-2 flex flex-wrap justify-center gap-2">
          {retry ? (
            <Button variant="primary" onClick={retry}>
              {t('checkin.retry')}
            </Button>
          ) : null}
          <LinkButton to="/me/bookings" variant={retry ? 'secondary' : 'primary'}>
            {t('checkin.mine')}
          </LinkButton>
        </div>
      </div>
    </Card>
  );
}
