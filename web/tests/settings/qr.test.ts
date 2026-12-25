import { expect, it } from 'vitest';
import { qrMatrix, qrPath } from '../../src/pages/settings/qr';

const mark = (text: string) => { const bits = qrMatrix(text)!.flat(); return [Math.sqrt(bits.length), bits.reduce((n, bit) => n + bit, 0), bits.reduce((sum, bit) => (sum * 31 + bit) >>> 0, 7)]; };
// 这几个图形用真的扫码程序扫过，改了算法这里会变，要重新扫一遍。
it('二维码的图形没有变', () => {
  expect([mark('a'), mark('绑定手机'), mark('x'.repeat(200)), mark('x'.repeat(400)), mark('x'.repeat(666))]).toEqual([[21, 232, 2199372607], [21, 230, 3365225507], [57, 1650, 1975414711], [77, 2940, 1177055003], [97, 4644, 613024037]]);
});
it('装不下时返回 null，四周各留四格', () => {
  expect(qrMatrix('x'.repeat(667))).toBeNull();
  expect(qrPath(qrMatrix('a')!)).toMatchObject({ size: 29 });
});
