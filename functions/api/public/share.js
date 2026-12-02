import { sharePayload } from './player-state.mjs';

const MAX_BYTES = 512 * 1024;
const MAX_CODE = Math.ceil(MAX_BYTES * 4 / 3);

function base64Url(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function transform(bytes, stream) {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BYTES) {
      await reader.cancel();
      throw new Error('小队分享码过大');
    }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

export async function encodeShare(members) {
  const bytes = new TextEncoder().encode(JSON.stringify(sharePayload({ version: 1, members })));
  if (bytes.length > MAX_BYTES) throw new Error('小队分享码过大');
  try {
    const packed = await transform(bytes, new CompressionStream('deflate-raw'));
    return `d.${base64Url(packed)}`;
  } catch {
    return `u.${base64Url(bytes)}`;
  }
}

export async function decodeShare(code) {
  if (code.length > MAX_CODE + 2 || !/^[du]\.[a-zA-Z\d_-]+$/.test(code)) throw new Error('小队分享码无效');
  let input;
  try {
    const bytes = Uint8Array.from(atob(code.slice(2).replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
    const plain = code.startsWith('d.') ? await transform(bytes, new DecompressionStream('deflate-raw')) : bytes;
    if (plain.length > MAX_BYTES) throw new Error();
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new Error('无法读取小队分享码，请核对链接或使用最新版浏览器');
  }
  return sharePayload(input);
}
