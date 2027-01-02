//! 15-digit decimal (BCD-style) numeric core.
//!
//! Clean-room model of the observable fx-991ES PLUS numeric behaviour
//! described by the manual: 15 internal significant digits, a
//! calculation range of ±1×10^-99 to ±9.999999999×10^99, and results
//! rounded to 15 significant digits. Rounding is round-half-up on the
//! magnitude (a discarded part of exactly half an ulp rounds away
//! from zero), matching the decimal arithmetic a user can observe
//! with ties such as `1+5×10^-15`.
//!
//! A value is stored as a sign, fifteen BCD digits (most significant
//! first, the first non-zero unless the value is zero) and a decimal
//! exponent: `value = d.dddddddddddddd × 10^exp` with 14 digits after
//! the point. Overflow (exponent above 99 after rounding) is a
//! `Math ERROR`; underflow (a non-zero magnitude below 1×10^-99,
//! i.e. exponent below -99) flushes to zero, as on the device.
//!
//! No firmware is read, copied, translated or required; this is an
//! independent implementation from the documented behaviour above.

/// Significant decimal digits kept internally.
pub const DIGITS: usize = 15;
/// Largest scientific exponent in the calculation range.
pub const MAX_EXP: i32 = 99;
/// Smallest scientific exponent in the calculation range.
pub const MIN_EXP: i32 = -99;

const MATH_ERROR: &str = "Math ERROR";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Decimal15 {
    neg: bool,
    digits: [u8; DIGITS],
    exp: i32,
}

impl Decimal15 {
    pub fn zero() -> Self {
        Self { neg: false, digits: [0; DIGITS], exp: 0 }
    }

    pub fn one() -> Self {
        Self::from_coeff_exp10(false, 1, 0, false).expect("one is in range")
    }

    pub fn is_zero(&self) -> bool {
        self.digits.iter().all(|d| *d == 0)
    }

    pub fn is_negative(&self) -> bool {
        self.neg && !self.is_zero()
    }

    /// Scientific exponent: the value is `d.ddd… × 10^exponent`.
    pub fn exponent(&self) -> i32 {
        self.exp
    }

    /// The fifteen BCD digits, most significant first.
    pub fn digits(&self) -> [u8; DIGITS] {
        self.digits
    }

    fn coeff(&self) -> u128 {
        self.digits.iter().fold(0u128, |a, d| a * 10 + *d as u128)
    }

    /// Build from `coeff × 10^exp10`, rounding to 15 significant
    /// digits (half-up on the magnitude). `sticky` records that the
    /// true value is slightly larger in magnitude than `coeff`
    /// (a non-zero remainder was discarded before this call), which
    /// matters only for an exact-half discarded part.
    fn from_coeff_exp10(neg: bool, coeff: u128, exp10: i32, sticky: bool) -> Result<Self, String> {
        if coeff == 0 {
            return Ok(Self::zero());
        }
        let mut coeff = coeff;
        let mut exp10 = exp10;
        let ndigits = digits_u128(coeff);
        if ndigits > DIGITS {
            let drop = ndigits - DIGITS;
            let divisor = 10u128.pow(drop as u32);
            let kept = coeff / divisor;
            let dropped = coeff % divisor;
            // Half of the dropped unit; a tie (or anything above,
            // including a sticky remainder past an exact tie) rounds up.
            coeff = if dropped * 2 >= divisor || (sticky && dropped * 2 + 1 >= divisor) {
                kept + 1
            } else {
                kept
            };
            exp10 += drop as i32;
            if coeff >= 10u128.pow(DIGITS as u32) {
                // 9.999… rounded up to 10.000…: renormalise.
                coeff /= 10;
                exp10 += 1;
            }
        } else if ndigits < DIGITS {
            let pad = DIGITS - ndigits;
            coeff *= 10u128.pow(pad as u32);
            exp10 -= pad as i32;
        }
        // coeff now has exactly 15 digits: value = coeff × 10^exp10
        // lies in [1, 10) × 10^(exp10 + 14).
        let exp = exp10 + (DIGITS as i32 - 1);
        if exp > MAX_EXP {
            return Err(MATH_ERROR.into());
        }
        if exp < MIN_EXP {
            return Ok(Self::zero());
        }
        let mut digits = [0u8; DIGITS];
        let mut rest = coeff;
        for i in (0..DIGITS).rev() {
            digits[i] = (rest % 10) as u8;
            rest /= 10;
        }
        Ok(Self { neg, digits, exp })
    }

    /// Parse a decimal literal: optional sign, digits with an
    /// optional decimal point, and an optional `E` exponent.
    /// More than 15 significant digits round half-up; overflow is a
    /// Math ERROR and underflow flushes to zero.
    pub fn parse(text: &str) -> Result<Self, String> {
        let text = text.trim();
        let (neg, rest) = match text.strip_prefix('-') {
            Some(r) => (true, r),
            None => (false, text.strip_prefix('+').unwrap_or(text)),
        };
        let (mantissa, exp_part) = match rest.find(['E', 'e']) {
            Some(i) => {
                let exp: i32 = rest[i + 1..].parse().map_err(|_| "Syntax ERROR".to_string())?;
                (&rest[..i], exp)
            }
            None => (rest, 0),
        };
        let (int_part, frac_part) = match mantissa.find('.') {
            Some(i) => (&mantissa[..i], &mantissa[i + 1..]),
            None => (mantissa, ""),
        };
        if int_part.is_empty() && frac_part.is_empty()
            || !int_part.bytes().all(|b| b.is_ascii_digit())
            || !frac_part.bytes().all(|b| b.is_ascii_digit())
        {
            return Err("Syntax ERROR".into());
        }
        let all: Vec<u8> = int_part.bytes().chain(frac_part.bytes()).map(|b| b - b'0').collect();
        let first_sig = match all.iter().position(|d| *d != 0) {
            Some(p) => p,
            None => return Ok(Self::zero()),
        };
        let sig = &all[first_sig..];
        // value = sig-as-integer × 10^(exp_part - frac_len)
        let mut exp10 = exp_part - frac_part.len() as i32;
        // Keep 17 digits plus a sticky bit: enough to round to 15
        // correctly, including exact ties (…50 followed by zeros).
        const KEEP: usize = DIGITS + 2;
        let (kept, sticky) = if sig.len() > KEEP {
            exp10 += (sig.len() - KEEP) as i32;
            (&sig[..KEEP], sig[KEEP..].iter().any(|d| *d != 0))
        } else {
            (sig, false)
        };
        let coeff = kept.iter().fold(0u128, |a, d| a * 10 + *d as u128);
        Self::from_coeff_exp10(neg, coeff, exp10, sticky)
    }

    /// The 15-digit decimal nearest an `f64`, used where a value
    /// still comes from a binary-float function (trig, logs, …).
    /// The float is printed with 15 significant digits and re-parsed
    /// exactly, so `0.1f64` becomes the decimal 0.100000000000000.
    pub fn from_f64(v: f64) -> Result<Self, String> {
        if v == 0.0 {
            return Ok(Self::zero());
        }
        if !v.is_finite() {
            return Err(MATH_ERROR.into());
        }
        Self::parse(&format!("{:.14e}", v))
    }

    pub fn to_f64(&self) -> f64 {
        if self.is_zero() {
            return 0.0;
        }
        let text = format!("{}{}e{}", if self.neg { "-" } else { "" }, self.coeff(), self.exp - 14);
        text.parse().unwrap_or(0.0)
    }

    pub fn from_i128(v: i128) -> Result<Self, String> {
        Self::from_coeff_exp10(v < 0, v.unsigned_abs(), 0, false)
    }

    /// Exact-rational value rounded to 15 digits. Operands beyond
    /// 15 digits are rounded first, so this is used only for the
    /// small rationals behind recurring-decimal literals.
    pub fn from_rat(n: i128, d: i128) -> Result<Self, String> {
        if d == 0 {
            return Err(MATH_ERROR.into());
        }
        Self::from_i128(n)?.div(Self::from_i128(d)?)
    }

    pub fn neg(self) -> Self {
        if self.is_zero() {
            Self::zero()
        } else {
            Self { neg: !self.neg, ..self }
        }
    }

    pub fn abs(self) -> Self {
        Self { neg: false, ..self }
    }

    /// Magnitude comparison: -1, 0 or 1 as |self| is below, equal
    /// to or above |other|.
    fn cmp_mag(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        match (self.is_zero(), other.is_zero()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            (false, false) => self.exp.cmp(&other.exp).then_with(|| self.digits.cmp(&other.digits)),
        }
    }

    pub fn add(self, other: Self) -> Result<Self, String> {
        if self.is_zero() {
            return Ok(other);
        }
        if other.is_zero() {
            return Ok(self);
        }
        if self.neg != other.neg {
            // Opposite signs: subtract the smaller magnitude.
            return match self.cmp_mag(&other) {
                std::cmp::Ordering::Equal => Ok(Self::zero()),
                std::cmp::Ordering::Greater => self.sub_mag(other),
                std::cmp::Ordering::Less => other.sub_mag(self),
            };
        }
        // Align both coefficients to the smaller exponent. A gap
        // beyond 23 digits cannot reach the 15th significant digit
        // (it is below a hundredth of an ulp), so the larger
        // operand is already the correctly rounded sum.
        let (big, small) = if self.exp >= other.exp { (self, other) } else { (other, self) };
        let gap = big.exp - small.exp;
        if gap > 23 {
            return Ok(big);
        }
        let coeff = big.coeff() * 10u128.pow(gap as u32) + small.coeff();
        Self::from_coeff_exp10(self.neg, coeff, small.exp - 14, false)
    }

    /// |self| - |other| with the sign of self; requires |self| > |other|.
    fn sub_mag(self, other: Self) -> Result<Self, String> {
        let gap = self.exp - other.exp;
        if gap > 23 {
            return Ok(self);
        }
        let coeff = self.coeff() * 10u128.pow(gap as u32) - other.coeff();
        Self::from_coeff_exp10(self.neg, coeff, other.exp - 14, false)
    }

    pub fn sub(self, other: Self) -> Result<Self, String> {
        self.add(other.neg())
    }

    pub fn mul(self, other: Self) -> Result<Self, String> {
        if self.is_zero() || other.is_zero() {
            return Ok(Self::zero());
        }
        // 15-digit coefficients multiply to at most 30 digits,
        // exact in u128, then round once to 15.
        let coeff = self.coeff() * other.coeff();
        Self::from_coeff_exp10(self.neg != other.neg, coeff, self.exp + other.exp - 28, false)
    }

    pub fn div(self, other: Self) -> Result<Self, String> {
        if other.is_zero() {
            return Err(MATH_ERROR.into());
        }
        if self.is_zero() {
            return Ok(Self::zero());
        }
        // Scale the dividend so the quotient carries 17-18 digits
        // plus a remainder (sticky), then round once to 15.
        let scaled = self.coeff() * 10u128.pow(17);
        let quotient = scaled / other.coeff();
        let sticky = scaled % other.coeff() != 0;
        Self::from_coeff_exp10(
            self.neg != other.neg,
            quotient,
            self.exp - other.exp - 17,
            sticky,
        )
    }

    /// Integer power by squaring; each multiplication rounds to
    /// 15 digits, and range overflow/underflow follows mul/div.
    pub fn pow_int(self, n: i32) -> Result<Self, String> {
        if n == 0 {
            if self.is_zero() {
                return Err(MATH_ERROR.into());
            }
            return Ok(Self::one());
        }
        if self.is_zero() {
            return if n < 0 { Err(MATH_ERROR.into()) } else { Ok(Self::zero()) };
        }
        // For a negative exponent an overflowed positive power
        // means the reciprocal underflows to zero (2^-1000 is 0
        // in the device range, not a Math ERROR). Overflow cannot
        // occur for |self| < 1; there the positive power underflows
        // to zero and the final division errors, as it should.
        let mut result = Self::one();
        let mut base = self;
        let mut e = n.unsigned_abs();
        while e > 0 {
            if e & 1 == 1 {
                match result.mul(base) {
                    Ok(v) => result = v,
                    Err(_) if n < 0 => return Ok(Self::zero()),
                    Err(e) => return Err(e),
                }
            }
            e >>= 1;
            if e > 0 {
                match base.mul(base) {
                    Ok(v) => base = v,
                    Err(_) if n < 0 => return Ok(Self::zero()),
                    Err(e) => return Err(e),
                }
            }
        }
        if n < 0 {
            Self::one().div(result)
        } else {
            Ok(result)
        }
    }

    /// Square root to 15 digits by exact integer square root of
    /// the scaled coefficient (no float seed).
    pub fn sqrt(self) -> Result<Self, String> {
        if self.is_negative() {
            return Err(MATH_ERROR.into());
        }
        if self.is_zero() {
            return Ok(Self::zero());
        }
        // Result exponent is floor(exp/2). For even exp the result
        // coefficient is sqrt(coeff × 10^14); for odd exp it is
        // sqrt(coeff × 10^15) (see module docs for the algebra).
        let (scaled, exp) = if self.exp % 2 == 0 {
            (self.coeff() * 10u128.pow(14), self.exp / 2)
        } else {
            (self.coeff() * 10u128.pow(15), (self.exp - 1) / 2)
        };
        let root = isqrt(scaled);
        let remainder = scaled - root * root;
        // Round to nearest: up iff scaled >= (root + 1/2)^2,
        // i.e. remainder > root (remainder is an integer).
        let coeff = if remainder > root { root + 1 } else { root };
        Self::from_coeff_exp10(false, coeff, exp - 14, false)
    }

    /// Round to `sig` significant digits, half-up on magnitude.
    pub fn round_to_sig(self, sig: usize) -> Self {
        if self.is_zero() || sig >= DIGITS {
            return self;
        }
        let drop = DIGITS - sig;
        let divisor = 10u128.pow(drop as u32);
        let coeff = self.coeff();
        let kept = coeff / divisor;
        let dropped = coeff % divisor;
        let rounded = if dropped * 2 >= divisor { kept + 1 } else { kept };
        // Rounding can only shrink the exponent range here, except
        // 9.99…×10^99 at fewer digits stays in range, so no error.
        Self::from_coeff_exp10(self.neg, rounded, self.exp - 14 + drop as i32, false)
            .unwrap_or(self)
    }

    /// Round to a multiple of 10^-places, half-up on magnitude
    /// (the Rnd function and Fix display).
    pub fn round_to_places(self, places: i32) -> Self {
        if self.is_zero() {
            return self;
        }
        // Current ulp exponent is exp-14; dropping digits while it
        // is below -places.
        let drop = (-places) - (self.exp - 14);
        if drop <= 0 {
            return self;
        }
        if drop > DIGITS as i32 {
            // Magnitude is below half of 10^-places.
            return Self::zero();
        }
        let divisor = 10u128.pow(drop as u32);
        let coeff = self.coeff();
        let kept = coeff / divisor;
        let dropped = coeff % divisor;
        let rounded = if dropped * 2 >= divisor { kept + 1 } else { kept };
        if rounded == 0 {
            return Self::zero();
        }
        Self::from_coeff_exp10(self.neg, rounded, -places, false).unwrap_or(Self::zero())
    }

    /// Truncate toward zero to an integer (Int).
    pub fn trunc_int(self) -> Self {
        if self.is_zero() || self.exp < 0 {
            return Self::zero();
        }
        if self.exp >= 14 {
            return self;
        }
        let keep = (self.exp + 1) as usize;
        let drop = DIGITS - keep;
        let coeff = self.coeff() / 10u128.pow(drop as u32);
        Self::from_coeff_exp10(self.neg, coeff, 0, false).unwrap_or(Self::zero())
    }

    /// Round toward negative infinity to an integer (Intg).
    pub fn floor_int(self) -> Result<Self, String> {
        let truncated = self.trunc_int();
        if self.is_negative() && truncated != self {
            truncated.sub(Self::one())
        } else {
            Ok(truncated)
        }
    }

    /// Plain decimal text with trailing zeros trimmed, e.g.
    /// `0.333333333333333`, `123456789012346`, `-1.5`.
    pub fn to_plain_string(&self) -> String {
        if self.is_zero() {
            return "0".into();
        }
        let mut digits: Vec<u8> = self.digits.to_vec();
        while digits.len() > 1 && *digits.last().unwrap() == 0 {
            digits.pop();
        }
        let text: String = digits.iter().map(|d| (b'0' + d) as char).collect();
        let sign = if self.neg { "-" } else { "" };
        if self.exp >= 0 {
            let int_len = (self.exp + 1) as usize;
            if text.len() <= int_len {
                format!("{}{}{}", sign, text, "0".repeat(int_len - text.len()))
            } else {
                format!("{}{}.{}", sign, &text[..int_len], &text[int_len..])
            }
        } else {
            format!("{}0.{}{}", sign, "0".repeat((-self.exp - 1) as usize), text)
        }
    }

    /// Fixed-point text with exactly `places` digits after the
    /// point, after rounding half-up to that many places.
    fn to_fixed_string(&self, places: usize) -> String {
        let rounded = self.round_to_places(places as i32);
        if rounded.is_zero() {
            return if places == 0 {
                // Fix0 keeps the decimal point (`0.`, black-box).
                "0.".into()
            } else {
                format!("0.{}", "0".repeat(places))
            };
        }
        let plain = rounded.to_plain_string();
        if places == 0 {
            // Fix0 keeps the decimal point (`3.`, black-box).
            return if plain.contains('.') { plain } else { format!("{plain}.") };
        }
        match plain.find('.') {
            Some(i) => {
                let frac_len = plain.len() - i - 1;
                if frac_len >= places {
                    plain
                } else {
                    format!("{}{}", plain, "0".repeat(places - frac_len))
                }
            }
            None => format!("{}.{}", plain, "0".repeat(places)),
        }
    }

    fn sci_string(&self, sig: usize) -> String {
        self.sci_string_trailing(sig, false)
    }

    /// Sci display keeps exactly `sig - 1` mantissa decimals
    /// (Sci 2 of 9999 is 1.00×10^4, mantissa carry included);
    /// Norm/Fix-overflow scientific form trims trailing zeros.
    fn sci_string_trailing(&self, sig: usize, keep_trailing: bool) -> String {
        let rounded = self.round_to_sig(sig);
        if keep_trailing && sig > 1 {
            let sign = if rounded.neg { "-" } else { "" };
            let frac: String = rounded.digits[1..sig]
                .iter().map(|d| (b'0' + d) as char).collect();
            return format!("{sign}{}.{}×10^{}", rounded.digits[0], frac, rounded.exp);
        }
        // Mantissa is the rounded value with its exponent removed.
        let mantissa = Self { exp: 0, ..rounded };
        format!("{}×10^{}", mantissa.to_plain_string(), rounded.exp)
    }

    /// Display formatting like the calculator: 10 significant
    /// digits, Norm1/Norm2 thresholds, Fix and Sci modes, and the
    /// ENG exponent steps. Display rounding is half-up on the
    /// 15-digit internal value, so the 11th digit decides the 10th.
    pub fn format_display(&self, fix: Option<i32>, sci: Option<i32>, norm2: bool, eng: Option<i32>) -> String {
        self.format_display_sig(fix, sci, norm2, eng, 10)
    }

    /// As `format_display`, with a different significant-digit
    /// count: LineIO displays 12 significant digits where MathIO
    /// displays 10 (1/3 is 0.33333333333 in LineIO, measured).
    pub fn format_display_sig(&self, fix: Option<i32>, sci: Option<i32>, norm2: bool, eng: Option<i32>, sig: usize) -> String {
        if self.is_zero() {
            // ENG on zero still shows the engineering suffix
            // (`0×10^0`, then `0×10^-3`, black-box).
            if let Some(exp) = eng {
                return format!("0×10^{exp}");
            }
            return match fix {
                Some(f) => self.to_fixed_string(f.max(0) as usize),
                None => "0".into(),
            };
        }
        // ENG form wins over Fix/Sci (black-box: Fix2 12345 ENG
        // is 12.345×10^3, not 12345.00; Sci2 likewise).
        if let Some(exp) = eng {
            // `eng` is the explicit engineering exponent the ENG
            // key state tracks (see Calc::eng_step).
            let mantissa = Self { exp: self.exp - exp, ..*self };
            // Sci still bounds the ENG mantissa's figures
            // (Sci2 12345 ENG is 12.3×10^3, black-box).
            let sig = sci.map_or(10, |s| (s.max(0) + 1) as usize);
            return format!("{}×10^{}", mantissa.round_to_sig(sig).to_plain_string(), exp);
        }
        if let Some(f) = fix {
            if self.exp >= 10 {
                return self.sci_string(10);
            }
            return self.to_fixed_string(f.max(0) as usize);
        }
        if let Some(s) = sci {
            return self.sci_string_trailing((s.max(0) + 1) as usize, true);
        }
        let rounded = self.round_to_sig(sig);
        let use_sci = if norm2 {
            rounded.exp >= sig as i32 || rounded.exp <= -10
        } else {
            rounded.exp >= sig as i32 || rounded.exp <= -3
        };
        if use_sci {
            rounded.sci_string(sig)
        } else {
            rounded.to_plain_string()
        }
    }
}

impl std::fmt::Display for Decimal15 {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.to_plain_string())
    }
}

fn digits_u128(mut n: u128) -> usize {
    let mut count = 1;
    while n >= 10 {
        n /= 10;
        count += 1;
    }
    count
}

/// Floor of the square root of a u128 (Newton iteration).
fn isqrt(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    // Initial guess: 2^ceil(bits/2), an overestimate.
    let bits = 128 - n.leading_zeros();
    let mut x = 1u128 << ((bits + 1) / 2);
    loop {
        let y = (x + n / x) / 2;
        if y >= x {
            return x;
        }
        x = y;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> Decimal15 {
        Decimal15::parse(s).unwrap()
    }

    #[test]
    fn parse_and_plain_string() {
        assert_eq!(d("0.1").to_plain_string(), "0.1");
        assert_eq!(d("-2.500").to_plain_string(), "-2.5");
        assert_eq!(d("1.5E3").to_plain_string(), "1500");
        assert_eq!(d("123456789012345").to_plain_string(), "123456789012345");
        assert_eq!(d("0").to_plain_string(), "0");
        assert_eq!(d("-0").to_plain_string(), "0");
        assert_eq!(d(".5").to_plain_string(), "0.5");
        assert!(Decimal15::parse("1.2.3").is_err());
        assert!(Decimal15::parse("").is_err());
        assert!(Decimal15::parse(".").is_err());
    }

    #[test]
    fn parse_rounds_half_up_at_15_digits() {
        // 16th significant digit is the tie digit.
        assert_eq!(d("1.000000000000005").to_plain_string(), "1.00000000000001");
        assert_eq!(d("1.000000000000004").to_plain_string(), "1");
        assert_eq!(d("1.0000000000000051").to_plain_string(), "1.00000000000001");
        assert_eq!(d("-1.000000000000005").to_plain_string(), "-1.00000000000001");
        assert_eq!(d("9.999999999999995").to_plain_string(), "10");
        // Long literals keep a sticky bit past the kept digits.
        assert_eq!(d("0.123456789012345678901234567890").to_plain_string(), "0.123456789012346");
    }

    #[test]
    fn decimal_addition_is_exact() {
        assert_eq!(d("0.1").add(d("0.2")).unwrap().to_plain_string(), "0.3");
        assert_eq!(
            d("0.1").add(d("0.2")).unwrap().sub(d("0.3")).unwrap().to_plain_string(),
            "0"
        );
        assert_eq!(
            d("123456789012345").add(d("1")).unwrap().to_plain_string(),
            "123456789012346"
        );
        assert_eq!(
            d("999999999999999").add(d("1")).unwrap().to_plain_string(),
            "1000000000000000"
        );
        // Half-ulp tie at 1 (ulp is 1e-14) rounds up.
        assert_eq!(d("1").add(d("5E-15")).unwrap().to_plain_string(), "1.00000000000001");
        assert_eq!(d("1").add(d("4E-15")).unwrap().to_plain_string(), "1");
        // Cancellation exposes the 15th digit exactly.
        assert_eq!(
            d("1.00000000000001").sub(d("1")).unwrap().to_plain_string(),
            "0.00000000000001"
        );
        // A far smaller addend cannot reach the 15th digit.
        assert_eq!(d("1").add(d("1E-30")).unwrap().to_plain_string(), "1");
        assert_eq!(d("5").sub(d("5")).unwrap().to_plain_string(), "0");
        assert_eq!(d("-3").add(d("1")).unwrap().to_plain_string(), "-2");
        assert_eq!(d("3").sub(d("5")).unwrap().to_plain_string(), "-2");
    }

    #[test]
    fn division_rounding() {
        assert_eq!(d("1").div(d("3")).unwrap().to_plain_string(), "0.333333333333333");
        assert_eq!(d("2").div(d("3")).unwrap().to_plain_string(), "0.666666666666667");
        assert_eq!(d("1").div(d("7")).unwrap().to_plain_string(), "0.142857142857143");
        assert_eq!(d("22").div(d("7")).unwrap().to_plain_string(), "3.14285714285714");
        assert_eq!(d("1").div(d("8")).unwrap().to_plain_string(), "0.125");
        assert!(d("1").div(d("0")).is_err());
        assert_eq!(d("0").div(d("5")).unwrap().to_plain_string(), "0");
        // Ans-style chaining: the stored 15 digits, not the display.
        let third = d("1").div(d("3")).unwrap();
        assert_eq!(
            third.mul(d("3")).unwrap().sub(d("1")).unwrap().to_plain_string(),
            "-0.000000000000001"
        );
    }

    #[test]
    fn multiplication_rounding() {
        assert_eq!(d("0.1").mul(d("0.1")).unwrap().to_plain_string(), "0.01");
        assert_eq!(
            d("999999999999999").mul(d("9")).unwrap().to_plain_string(),
            "8999999999999990"
        );
        assert_eq!(
            d("1.23456789012345").mul(d("10")).unwrap().to_plain_string(),
            "12.3456789012345"
        );
        // Exact tie in the 16th digit rounds up.
        assert_eq!(
            d("2.5").mul(d("0.000000000000002")).unwrap().to_plain_string(),
            "0.000000000000005"
        );
        assert_eq!(d("-2").mul(d("3")).unwrap().to_plain_string(), "-6");
        assert_eq!(d("-2").mul(d("-3")).unwrap().to_plain_string(), "6");
    }

    #[test]
    fn overflow_and_underflow() {
        assert_eq!(d("9.99999999999999E99").exponent(), 99);
        assert!(Decimal15::parse("1E100").is_err());
        assert!(d("1E99").mul(d("10")).is_err());
        assert_eq!(d("1E99").mul(d("9")).unwrap().exponent(), 99);
        assert!(d("9E99").add(d("9E99")).is_err());
        assert!(d("10").pow_int(100).is_err());
        assert_eq!(d("10").pow_int(99).unwrap().exponent(), 99);
        // Below 1e-99 flushes to zero, it is not an error.
        assert_eq!(d("1E-99").div(d("10")).unwrap().to_plain_string(), "0");
        assert_eq!(d("1E-99").mul(d("0.1")).unwrap().to_plain_string(), "0");
        assert_eq!(Decimal15::parse("5E-100").unwrap().to_plain_string(), "0");
        assert_eq!(Decimal15::parse("9.9E-100").unwrap().to_plain_string(), "0");
        assert_eq!(d("1E-99").to_plain_string(), format!("0.{}1", "0".repeat(98)));
        assert_eq!(d("2").pow_int(-10).unwrap().to_plain_string(), "0.0009765625");
        assert_eq!(d("2").pow_int(-1000).unwrap().to_plain_string(), "0");
        assert!(d("0.5").pow_int(-1000).is_err());
    }

    #[test]
    fn integer_powers_and_sqrt() {
        assert_eq!(d("2").pow_int(10).unwrap().to_plain_string(), "1024");
        assert_eq!(d("2").pow_int(-2).unwrap().to_plain_string(), "0.25");
        assert_eq!(d("-2").pow_int(3).unwrap().to_plain_string(), "-8");
        assert!(d("0").pow_int(0).is_err());
        assert!(d("0").pow_int(-1).is_err());
        assert_eq!(d("2").sqrt().unwrap().to_plain_string(), "1.4142135623731");
        assert_eq!(d("12").sqrt().unwrap().to_plain_string(), "3.46410161513775");
        assert_eq!(d("0.25").sqrt().unwrap().to_plain_string(), "0.5");
        assert_eq!(d("1E99").sqrt().unwrap().exponent(), 49);
        assert!(d("-1").sqrt().is_err());
    }

    #[test]
    fn rounding_helpers() {
        assert_eq!(d("2.675").round_to_places(2).to_plain_string(), "2.68");
        assert_eq!(d("-2.675").round_to_places(2).to_plain_string(), "-2.68");
        assert_eq!(d("0.666666666666667").round_to_sig(10).to_plain_string(), "0.6666666667");
        assert_eq!(d("-1.7").trunc_int().to_plain_string(), "-1");
        assert_eq!(d("-1.7").floor_int().unwrap().to_plain_string(), "-2");
        assert_eq!(d("1.7").floor_int().unwrap().to_plain_string(), "1");
        assert_eq!(d("123456789012345").trunc_int().to_plain_string(), "123456789012345");
    }

    #[test]
    fn display_formatting() {
        let norm = |s: &str| d(s).format_display(None, None, false, None);
        assert_eq!(norm("0.333333333333333"), "0.3333333333");
        assert_eq!(norm("0.666666666666667"), "0.6666666667");
        assert_eq!(norm("123456789012346"), "1.23456789×10^14");
        assert_eq!(norm("999999999999999"), "1×10^15");
        assert_eq!(norm("0.009"), "9×10^-3");
        assert_eq!(norm("0.01"), "0.01");
        assert_eq!(d("0.000000001").format_display(None, None, true, None), "0.000000001");
        assert_eq!(d("0.0000000001").format_display(None, None, true, None), "1×10^-10");
        assert_eq!(d("2.675").format_display(Some(2), None, false, None), "2.68");
        assert_eq!(d("2.5").format_display(Some(2), None, false, None), "2.50");
        assert_eq!(d("12345").format_display(None, Some(2), false, None), "1.23×10^4");
        assert_eq!(d("9999").format_display(None, Some(2), false, None), "1.00×10^4");
        assert_eq!(d("10000").format_display(None, Some(2), false, None), "1.00×10^4");
        assert_eq!(d("12345").format_display(None, None, false, Some(3)), "12.345×10^3");
        assert_eq!(norm("-0.000000000000001"), "-1×10^-15");
        assert_eq!(norm("0"), "0");
    }

    #[test]
    fn from_f64_recovers_decimal_digits() {
        assert_eq!(Decimal15::from_f64(0.1).unwrap().to_plain_string(), "0.1");
        assert_eq!(
            Decimal15::from_f64(123456789012345.0).unwrap().to_plain_string(),
            "123456789012345"
        );
        assert!(Decimal15::from_f64(f64::INFINITY).is_err());
        assert_eq!(Decimal15::from_f64(1e-100).unwrap().to_plain_string(), "0");
        assert_eq!(d("0.333333333333333").to_f64(), 0.333333333333333);
    }
}
