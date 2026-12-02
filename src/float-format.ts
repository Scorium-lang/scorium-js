/**
 * Plain decimal spelling of a float: the shortest digits that round-trip
 * to the same `number`, never exponent notation (`1e21` prints as
 * `1000000000000000000000`, `1e-7` as `0.0000001`), `-0` keeps its sign,
 * and a whole number has no fractional part (`2`). Non-finite values are
 * `NaN`, `inf`, and `-inf`. This matches how scorium-rs displays an f64,
 * so interpolation and tooling output agree across implementations.
 */
export function formatFloatPlain(n: number): string {
  if (Number.isNaN(n)) return "NaN";
  if (n === Infinity) return "inf";
  if (n === -Infinity) return "-inf";
  const sign = n < 0 || Object.is(n, -0) ? "-" : "";
  return sign + expandExponent(Math.abs(n).toString());
}

/** Turns JavaScript's shortest round-trip spelling (`1.5e+21`, `1e-7`) into plain decimal digits. */
function expandExponent(text: string): string {
  const e = text.indexOf("e");
  if (e === -1) return text;
  const mantissa = text.slice(0, e);
  const exponent = Number(text.slice(e + 1));
  const dot = mantissa.indexOf(".");
  const digits = mantissa.replace(".", "");
  const intLen = (dot === -1 ? mantissa.length : dot) + exponent;
  if (intLen <= 0) return "0." + "0".repeat(-intLen) + digits;
  if (intLen >= digits.length) return digits + "0".repeat(intLen - digits.length);
  return digits.slice(0, intLen) + "." + digits.slice(intLen);
}

/** A Float literal spelling that re-lexes as a Float: plain digits, and a whole number keeps `.0` (scorium-spec §4). */
export function formatFloatLiteral(n: number): string {
  const plain = formatFloatPlain(n);
  if (!Number.isFinite(n) || plain.includes(".")) return plain;
  return plain + ".0";
}

/** The tagged-value/tooling spelling: plain digits, with the fixed `nan`/`inf`/`-inf` tokens for non-finite values. */
export function formatFloatTagged(n: number): string {
  if (Number.isNaN(n)) return "nan";
  return formatFloatPlain(n);
}
