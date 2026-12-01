/** A reduced fraction with a positive denominator and safe integer components. */
export interface Rational {
  readonly numerator: number;
  readonly denominator: number;
}

function absolute(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function normalize(numerator: bigint, denominator: bigint): Rational {
  if (denominator === 0n) {
    throw new RangeError('A rational denominator must be nonzero');
  }
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }

  let divisor = denominator;
  let remainder = absolute(numerator) % divisor;
  while (remainder !== 0n) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }

  const reducedNumerator = Number(numerator / divisor);
  const reducedDenominator = Number(denominator / divisor);
  if (!Number.isSafeInteger(reducedNumerator) || !Number.isSafeInteger(reducedDenominator)) {
    throw new RangeError('Reduced rational components must be safe integers');
  }
  return { numerator: reducedNumerator, denominator: reducedDenominator };
}

export function createRational(numerator: number, denominator = 1): Rational {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) {
    throw new RangeError('Rational components must be safe integers');
  }
  return normalize(BigInt(numerator), BigInt(denominator));
}

export function addRational(a: Rational, b: Rational): Rational {
  return normalize(
    BigInt(a.numerator) * BigInt(b.denominator) + BigInt(b.numerator) * BigInt(a.denominator),
    BigInt(a.denominator) * BigInt(b.denominator),
  );
}

export function subRational(a: Rational, b: Rational): Rational {
  return addRational(a, { numerator: -b.numerator, denominator: b.denominator });
}

export function mulRational(a: Rational, b: Rational): Rational {
  return normalize(
    BigInt(a.numerator) * BigInt(b.numerator),
    BigInt(a.denominator) * BigInt(b.denominator),
  );
}

export function divRational(a: Rational, b: Rational): Rational {
  return normalize(
    BigInt(a.numerator) * BigInt(b.denominator),
    BigInt(a.denominator) * BigInt(b.numerator),
  );
}

export function compareRational(a: Rational, b: Rational): -1 | 0 | 1 {
  const left = BigInt(a.numerator) * BigInt(b.denominator);
  const right = BigInt(b.numerator) * BigInt(a.denominator);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function equalsRational(a: Rational, b: Rational): boolean {
  return compareRational(a, b) === 0;
}

export function rationalToNumber(value: Rational): number {
  return value.numerator / value.denominator;
}

export function approximateRational(value: number, maxDenom = 1_000_000): Rational {
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
    throw new RangeError('Rational approximation requires a finite value in the safe integer range');
  }
  if (!Number.isSafeInteger(maxDenom) || maxDenom < 1) {
    throw new RangeError('Maximum denominator must be a positive safe integer');
  }

  // Recover the exact binary fraction so rounding cannot affect the error comparison.
  let scaledValue = Math.abs(value);
  let sourceDenominator = 1n;
  while (!Number.isInteger(scaledValue)) {
    scaledValue *= 2;
    sourceDenominator *= 2n;
  }
  const sourceNumerator = BigInt(scaledValue);
  const sign = value < 0 ? -1n : 1n;
  const limit = BigInt(maxDenom);

  let dividend = sourceNumerator;
  let divisor = sourceDenominator;
  let previousNumerator = 0n;
  let previousDenominator = 1n;
  let numerator = 1n;
  let denominator = 0n;
  while (divisor !== 0n) {
    const quotient = dividend / divisor;
    const nextDenominator = previousDenominator + quotient * denominator;
    if (nextDenominator > limit) {
      // Compare the last convergent with the closest intermediate fraction within the bound.
      const factor = (limit - previousDenominator) / denominator;
      const candidateNumerator = previousNumerator + factor * numerator;
      const candidateDenominator = previousDenominator + factor * denominator;
      const candidateError = absolute(candidateNumerator * sourceDenominator - sourceNumerator * candidateDenominator);
      const error = absolute(numerator * sourceDenominator - sourceNumerator * denominator);
      if (candidateError * denominator < error * candidateDenominator) {
        return normalize(sign * candidateNumerator, candidateDenominator);
      }
      break;
    }

    [previousNumerator, numerator] = [numerator, previousNumerator + quotient * numerator];
    [previousDenominator, denominator] = [denominator, nextDenominator];
    [dividend, divisor] = [divisor, dividend % divisor];
  }

  return normalize(sign * numerator, denominator);
}

export type RationalFps = Rational;

export const FPS_30 = createRational(30, 1);
export const FPS_60 = createRational(60, 1);
export const FPS_59_94 = createRational(60000, 1001);
