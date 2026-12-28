import type {I18nContextValue, I18nFormatter, TextDirection} from './i18n/index.ts';

type TimingOptions = Pick<I18nContextValue, 'fmt' | 't'> & {dir?: TextDirection};

export function formatCompactDuration(ms: number, t: I18nContextValue['t'], fmt: I18nFormatter): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const total = Math.floor(ms / 60000);
  if (!total) return t('taskTime.lessThanMinute');
  const hours = Math.floor(total / 60), minutes = total % 60;
  if (!hours) return t('taskTime.minutesOnly', {minutes: fmt.number(minutes)});
  if (!minutes) return t('taskTime.hoursOnly', {hours: fmt.number(hours)});
  return t('taskTime.hoursMinutes', {hours: fmt.number(hours), minutes: fmt.number(minutes)});
}

function validTime(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime());
}

function stamp(ms: number, {fmt, dir = fmt.locale === 'ar' ? 'rtl' : 'ltr'}: TimingOptions, separator?: string) {
  const date = new Date(ms);
  const two = (n: number) => fmt.number(n).padStart(2, '0');
  const day = separator ? two(date.getDate()) + '/' + two(date.getMonth() + 1) + separator : '';
  const text = day + fmt.time(ms);
  return dir === 'rtl' ? `\u2066${text}\u2069` : text;
}

function timeRange(start: number, end: number, opts: TimingOptions, withDate: boolean) {
  if (end < start) return '';
  const sameDay = new Date(start).toDateString() === new Date(end).toDateString();
  const first = stamp(start, opts, withDate ? sameDay ? ', ' : ' ' : undefined);
  if (Math.floor(start / 60000) === Math.floor(end / 60000)) return first;
  const last = stamp(end, opts, withDate && !sameDay ? ' ' : undefined);
  const rtl = opts.dir ? opts.dir === 'rtl' : opts.fmt.locale === 'ar';
  const duration = formatCompactDuration(end - start, opts.t, opts.fmt);
  return `${first} ${rtl ? '←' : '→'} ${last} · ${duration}`;
}

export function formatTaskTimeWindow(
  startMs: number | undefined,
  endMs: number | undefined,
  opts: TimingOptions & {terminal?: boolean},
): string {
  if (!validTime(startMs)) return '';
  if (opts.terminal ?? endMs !== undefined) {
    return validTime(endMs) ? timeRange(startMs, endMs, opts, true) : '';
  }
  return opts.t('taskTime.startedAt', {time: stamp(startMs, opts, ', ')});
}

export function formatPlanStepTiming(
  {status, startedAt, completedAt}: {status?: string; startedAt?: number; completedAt?: number},
  opts: TimingOptions,
): string {
  if (validTime(completedAt)) {
    return validTime(startedAt) ? timeRange(startedAt, completedAt, opts, false) : stamp(completedAt, opts);
  }
  if (validTime(startedAt) && (status === 'in_progress' || status === 'running')) {
    return opts.t('taskTime.stepStarted', {time: stamp(startedAt, opts)});
  }
  return '';
}
