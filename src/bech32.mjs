// Minimal BIP-173 bech32 (no deps). Used for npub/nsec encoding.
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; // BIP-173
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) chk ^= (top >>> i) & 1 ? GEN[i] : 0;
  }
  return chk;
}

function hrpExpand(hrp) {
  const ret = [];
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) >> 5);
  ret.push(0);
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) & 31);
  return ret;
}

function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0;
  const ret = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) ret.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv)) {
    return null;
  }
  return ret;
}

export function bech32Encode(hrp, data8) {
  const data = convertBits(data8, 8, 5, true);
  const values = [...hrpExpand(hrp), ...data];
  const mod = polymod([...values, 0, 0, 0, 0, 0, 0]) ^ 1; // bech32 constant
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((mod >> (5 * (5 - i))) & 31);
  return hrp + '1' + [...data, ...checksum].map((d) => CHARSET[d]).join('');
}

export function bech32Decode(str) {
  const pos = str.lastIndexOf('1');
  if (pos < 0 || pos + 7 > str.length) return null;
  const hrp = str.slice(0, pos).toLowerCase();
  const data = [];
  for (let i = pos + 1; i < str.length; i++) {
    const d = CHARSET.indexOf(str[i]);
    if (d === -1) return null;
    data.push(d);
  }
  if (polymod([...hrpExpand(hrp), ...data]) !== 1) return null; // bech32: valid iff 1
  const conv = convertBits(data.slice(0, data.length - 6), 5, 8, false);
  if (!conv) return null;
  return { hrp, data: Buffer.from(conv) };
}

export const npubFromHex = (hex) => bech32Encode('npub', Buffer.from(hex, 'hex'));
export const nsecFromHex = (hex) => bech32Encode('nsec', Buffer.from(hex, 'hex'));
export const hexFromNpub = (npub) => {
  const d = bech32Decode(npub);
  return d && d.hrp === 'npub' ? d.data.toString('hex') : null;
};