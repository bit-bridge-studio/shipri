export const ROOM_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_ID_LENGTH = 5;
export const ROOM_ID_PATTERN = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/;
export const PATH_ROOM_PATTERN = /^\/room\/([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5})\/?$/i;

/**
 * Checks whether a value matches the canonical 5-character unambiguous uppercase room ID format.
 * @param {unknown} value
 */
export function isValidRoomId(value) {
  return typeof value === 'string' && ROOM_ID_PATTERN.test(value);
}

/**
 * Normalizes a plain room code entry string by trimming whitespace and uppercasing.
 * @param {unknown} value
 */
export function normalizeRoomIdInput(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}
