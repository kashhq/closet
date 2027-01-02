import { dayUrl } from '../calendar/urls';
import { t } from '../i18n';
import { WornControl } from '../wears/worn-control';
import type { Yesterday } from './today';
import { TODAY_PATH, todayAfterWear } from './urls';

/**
 * The entry a tap on the line just marked worn (WORE_FLAG), so the page can
 * say so and keep its Undo; none for a stale or edited flag.
 */
export function woreYesterday(
  yesterday: Yesterday | undefined,
  wore: number | undefined,
) {
  return yesterday?.worn.find((entry) => entry.id === wore);
}

/**
 * Today's line for yesterday's planned outfit never marked worn: its name
 * and "Worn?", or with more than one a link to the day. Right after the tap
 * it stays, worn, with its Undo. One control high; a long name is cut, never
 * the control, and the cut is on a span (see PackLink).
 */
export function YesterdayLine(props: {
  yesterday: Yesterday | undefined;
  wore: number | undefined;
}) {
  if (!props.yesterday) return null;
  const { day, unmarked } = props.yesterday;
  const marked = woreYesterday(props.yesterday, props.wore);
  if (!marked && unmarked.length > 1) {
    return (
      <a
        href={dayUrl(day)}
        class="link link-hover flex min-h-11 max-w-full items-center self-start text-sm"
        data-yesterday=""
      >
        {t('today.yesterday.SEVERAL', { count: unmarked.length })}
      </a>
    );
  }
  const entry = marked ?? unmarked[0];
  if (!entry) return null;
  const name = entry.outfitName || t('UNTITLED_OUTFIT');
  return (
    <div class="flex min-h-11 items-center gap-2 text-sm" data-yesterday="">
      <span class="min-w-0 truncate" title={name}>
        {t('today.yesterday.LINE', { name })}
      </span>
      <WornControl
        entryId={entry.id}
        outfitId={entry.outfitId}
        worn={entry.worn}
        label={name}
        size="pill"
        past
        // Marking lands here with the flag; Undo on the plain page, which
        // asks again.
        returnTo={entry.worn ? TODAY_PATH : todayAfterWear(entry.id)}
        autofocus={marked !== undefined}
      />
    </div>
  );
}
