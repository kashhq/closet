import { occasionLabel } from '../date-labels';
import { t } from '../i18n';
import { SavedToast, StripFlags } from '../layout/parts';
import type { Occasion } from '../../wardrobe/occasions';
import { ALREADY_PLANNED_FLAG } from './urls';

/**
 * Said on the week, or the outfit's page, after a plan of an outfit already
 * on that day for another occasion, which it keeps. Nothing without one; the flag is stripped from
 * the address either way, so a reload does not replay it.
 */
export function AlreadyPlannedToast({
  occasion,
}: {
  occasion: Occasion | undefined;
}) {
  return (
    <>
      {occasion && (
        <SavedToast
          id="already-planned-toast"
          text={t('CALENDAR_ALREADY_PLANNED', {
            occasion: occasionLabel(occasion),
          })}
        />
      )}
      <StripFlags names={[ALREADY_PLANNED_FLAG]} />
    </>
  );
}
