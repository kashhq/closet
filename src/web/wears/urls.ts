import type { IsoDate } from '../../calendar-date';
import { garmentUrl } from '../wardrobe/urls';

/** A garment's Days worn page, its owner's alone, and the post to it. */
export function daysWornUrl(
  garmentId: number,
  params: { before?: IsoDate; done?: string } = {},
): string {
  return garmentUrl(garmentId, undefined, '/wears', params);
}
