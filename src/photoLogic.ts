// How a chosen picture becomes a photo: the middle of it, square.

/** The largest square in the middle of a `width` by `height` picture. */
export function centredSquare(width: number, height: number): { x: number; y: number; side: number } {
  const side = Math.min(width, height);
  return { x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), side };
}
