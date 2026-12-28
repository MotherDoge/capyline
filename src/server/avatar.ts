// How an agent looks: an emoji on a colour, or a small picture. The picture is redrawn like any other.
import { AppError } from './types.ts';
import { square } from './images.ts';

export const AVATAR_COLORS = ['blue', 'red', 'green', 'gold', 'purple', 'teal', 'pink', 'slate'];
const ONE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2})(?:\p{Emoji_Modifier}|\uFE0F|\u200D(?:\p{Extended_Pictographic})\uFE0F?)*$/u;

export function avatarEmoji(raw: string) {
  const e = raw.trim();
  if (!e) return null;
  if (e.length > 16 || !ONE.test(e)) throw new AppError(400, 'bad_emoji', 'Pick one emoji, such as 🦫 or 🤖.');
  return e;
}
export const avatarPicture = (raw: Buffer) => square(raw, 256);
