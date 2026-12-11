const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function testRoomId(index) {
  let value = index;
  let suffix = '';
  for (let i = 0; i < 4; i += 1) {
    suffix = ALPHABET[value & 31] + suffix;
    value >>>= 5;
  }
  return `K${suffix}`;
}
