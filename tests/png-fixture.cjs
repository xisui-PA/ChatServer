const { crc32, deflateSync } = require('node:zlib');

function pngChunk(type, payload = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length, 0);
  chunk.write(type, 4, 'ascii');
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

/** A complete 1-bit grayscale PNG with an optional ancillary chunk for byte-limit tests. */
function pngFixture(width = 1, height = 1, padding = 0) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  const rows = Buffer.alloc((1 + Math.ceil(width / 8)) * height);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    ...(padding ? [pngChunk('paDd', Buffer.alloc(padding - 12))] : []),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND')
  ]);
}

module.exports = { pngChunk, pngFixture };
