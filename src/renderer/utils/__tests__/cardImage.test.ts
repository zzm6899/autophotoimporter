import { expect, it } from 'vitest';
import { cardImageUrl } from '../cardImage';

const thumb = `keptra-preview://media/?path=${encodeURIComponent('/card/Zac & co 100%.jpg')}&variant=thumb&v=1-2-q70`;

it('asks for a larger card image only when the card outgrows the thumbnail', () => {
  expect(cardImageUrl(thumb, 380, 320)).toBeUndefined();
  const url = new URL(cardImageUrl(thumb, 358, 160)!);
  expect(url.searchParams.get('variant')).toBe('card');
  expect(url.searchParams.get('path')).toBe('/card/Zac & co 100%.jpg');
  expect(cardImageUrl('data:image/jpeg;base64,AAAA', 640, 160)).toBeUndefined();
});
