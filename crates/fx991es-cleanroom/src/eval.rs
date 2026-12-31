use std::cell::Cell;
use std::collections::BTreeMap;

use crate::decimal::Decimal15;

/// A scalar value. `re`/`im` remain the working representation for
/// transcendental functions, while `dec`/`dec_im` carry the exact
/// 15-digit decimal pair (real and imaginary components) of a
/// scalar — literals, Ans and variables, and every + − × ÷ result,
/// real or complex — so chained calculations (Ans above all) keep
/// all 15 internal digits per component instead of the binary
/// float's approximation of them. The pair is None only for a
/// component outside the ±99 exponent range; a value that arrived
/// through a transcendental function carries the 15-digit decimal
/// nearest its float components, exactly as a real result does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cx {
    pub re: f64,
    pub im: f64,
    pub dec: Option<Decimal15>,
    pub dec_im: Option<Decimal15>,
}
impl Cx {
    pub fn r(re: f64) -> Self {
        let dec = Decimal15::from_f64(re).ok();
        Self { re, im: 0.0, dec, dec_im: dec.map(|_| Decimal15::zero()) }
    }
    /// A value from float components (transcendentals, EQN roots):
    /// each component is rounded to its nearest 15-digit decimal,
    /// and a component that is only float dust relative to the
    /// other (sin(180°) ≈ 1.2×10^-16 next to −1) snaps to zero, as
    /// the device's decimal trig returns exact zeros there. Values
    /// typed or computed in decimal never pass through here, so a
    /// genuine 1+10^-16i keeps its imaginary part.
    pub fn new(re: f64, im: f64) -> Self {
        let mag = re.abs().max(im.abs());
        let snap = |x: f64| if mag > 0.0 && x.abs() <= mag * 1e-15 { 0.0 } else { x };
        let (re, im) = (snap(re), snap(im));
        match (Decimal15::from_f64(re), Decimal15::from_f64(im)) {
            (Ok(d), Ok(di)) => Self::from_decimals(d, di),
            _ => Self { re, im, dec: None, dec_im: None },
        }
    }
    pub fn from_decimal(dec: Decimal15) -> Self {
        Self::from_decimals(dec, Decimal15::zero())
    }
    pub fn from_decimals(re: Decimal15, im: Decimal15) -> Self {
        Self { re: re.to_f64(), im: im.to_f64(), dec: Some(re), dec_im: Some(im) }
    }
    /// The 15-digit decimal value of a real scalar, if it has one.
    pub fn decimal(self) -> Option<Decimal15> {
        if self.im != 0.0 { return None; }
        self.dec.or_else(|| Decimal15::from_f64(self.re).ok())
    }
    /// The 15-digit decimal pair, if both components have one.
    pub fn decimals(self) -> Option<(Decimal15, Decimal15)> {
        match (self.dec, self.dec_im) {
            (Some(re), Some(im)) => Some((re, im)),
            _ => match (Decimal15::from_f64(self.re), Decimal15::from_f64(self.im)) {
                (Ok(re), Ok(im)) => Some((re, im)),
                _ => None,
            },
        }
    }
    pub fn is_complex(self) -> bool {
        self.im != 0.0 || self.dec_im.map_or(false, |d| !d.is_zero())
    }
    fn add(self, o: Self) -> Self { Self::new(self.re + o.re, self.im + o.im) }
    fn sub(self, o: Self) -> Self { Self::new(self.re - o.re, self.im - o.im) }
    fn mul(self, o: Self) -> Self { Self::new(self.re*o.re - self.im*o.im, self.re*o.im + self.im*o.re) }
    fn div(self, o: Self) -> Self { let d = o.re*o.re + o.im*o.im; Self::new((self.re*o.re + self.im*o.im)/d, (self.im*o.re - self.re*o.im)/d) }
    /// Decimal-pair + − × ÷: each component operation rounds to
    /// 15 digits in turn, as the device's BCD arithmetic does, so
    /// (1+2i)(3+4i) is exactly −5+10i and a chained Ans keeps the
    /// stored digits. Division scales both operands by a power of
    /// ten first, so c²+d² cannot overflow (or underflow) when the
    /// quotient itself is in range; an intermediate product past
    /// the ±99 range is a Math ERROR, as on the device.
    fn add_dec(self, o: Self) -> Result<Self, String> {
        let (a, b) = self.decimals().ok_or("Math ERROR")?;
        let (c, d) = o.decimals().ok_or("Math ERROR")?;
        Ok(Self::from_decimals(a.add(c)?, b.add(d)?))
    }
    fn sub_dec(self, o: Self) -> Result<Self, String> {
        let (a, b) = self.decimals().ok_or("Math ERROR")?;
        let (c, d) = o.decimals().ok_or("Math ERROR")?;
        Ok(Self::from_decimals(a.sub(c)?, b.sub(d)?))
    }
    fn mul_dec(self, o: Self) -> Result<Self, String> {
        let (a, b) = self.decimals().ok_or("Math ERROR")?;
        let (c, d) = o.decimals().ok_or("Math ERROR")?;
        Ok(Self::from_decimals(
            a.mul(c)?.sub(b.mul(d)?)?,
            a.mul(d)?.add(b.mul(c)?)?,
        ))
    }
    fn div_dec(self, o: Self) -> Result<Self, String> {
        let (a, b) = self.decimals().ok_or("Math ERROR")?;
        let (c, d) = o.decimals().ok_or("Math ERROR")?;
        if c.is_zero() && d.is_zero() {
            return Err("Math ERROR".into());
        }
        // Scale so the larger denominator component lies in [1, 10):
        // c²+d² then lies in [1, 200) and never over/underflows.
        let k = [c, d].iter().filter(|x| !x.is_zero())
            .map(|x| x.exponent()).max().unwrap_or(0);
        let (a, b) = (a.scaled_pow10(-k)?, b.scaled_pow10(-k)?);
        let (c, d) = (c.scaled_pow10(-k)?, d.scaled_pow10(-k)?);
        let denom = c.mul(c)?.add(d.mul(d)?)?;
        Ok(Self::from_decimals(
            a.mul(c)?.add(b.mul(d)?)?.div(denom)?,
            b.mul(c)?.sub(a.mul(d)?)?.div(denom)?,
        ))
    }
    /// Integer power by squaring in decimal pairs. A negative
    /// exponent whose positive power overflows means the result
    /// underflows to zero (as Decimal15::pow_int), not an error.
    fn pow_int_dec(self, n: i64) -> Result<Self, String> {
        if n == 0 {
            if self.re == 0.0 && self.im == 0.0 {
                return Err("Math ERROR".into());
            }
            return Ok(Self::r(1.0));
        }
        if self.re == 0.0 && self.im == 0.0 {
            return if n < 0 { Err("Math ERROR".into()) } else { Ok(Self::r(0.0)) };
        }
        let mut result = Self::r(1.0);
        let mut base = self;
        let mut e = n.unsigned_abs();
        while e > 0 {
            if e & 1 == 1 {
                match result.mul_dec(base) {
                    Ok(v) => result = v,
                    Err(_) if n < 0 => return Ok(Self::r(0.0)),
                    Err(e) => return Err(e),
                }
            }
            e >>= 1;
            if e > 0 {
                match base.mul_dec(base) {
                    Ok(v) => base = v,
                    Err(_) if n < 0 => return Ok(Self::r(0.0)),
                    Err(e) => return Err(e),
                }
            }
        }
        if n < 0 {
            Self::r(1.0).div_dec(result)
        } else {
            Ok(result)
        }
    }
    /// |z| in decimal: √(a²+b²) with the components scaled into
    /// [0, 10) first, so the squares cannot overflow when |z|
    /// itself is in range. The square root is Decimal15's exact
    /// integer root, so Abs(3+4i) is exactly 5 at 15 digits.
    pub fn abs_decimal(self) -> Result<Decimal15, String> {
        let (a, b) = self.decimals().ok_or("Math ERROR")?;
        if a.is_zero() && b.is_zero() {
            return Ok(Decimal15::zero());
        }
        let k = [a, b].iter().filter(|x| !x.is_zero())
            .map(|x| x.exponent()).max().unwrap_or(0);
        let (a, b) = (a.scaled_pow10(-k)?, b.scaled_pow10(-k)?);
        a.mul(a)?.add(b.mul(b)?)?.sqrt()?.scaled_pow10(k)
    }
    /// Principal square root in decimal pairs:
    /// √z = √((|z|+a)/2) + sign(b)·√((|z|−a)/2)i, with |z| and
    /// both roots Decimal15 square roots, so √(3+4i) is exactly
    /// 2+i and √(−4) is exactly 2i at 15 digits.
    fn sqrt_dec(self) -> Result<Self, String> {
        let (a, b) = self.decimals().ok_or("Math ERROR")?;
        if b.is_zero() {
            if !a.is_negative() {
                return Ok(Self::from_decimal(a.sqrt()?));
            }
            return Ok(Self::from_decimals(
                Decimal15::zero(), a.neg().sqrt()?));
        }
        let r = self.abs_decimal()?;
        let two = Decimal15::from_i128(2)?;
        let u = r.add(a)?.div(two)?.sqrt()?;
        let v = r.sub(a)?.div(two)?.sqrt()?;
        Ok(Self::from_decimals(u, if b.is_negative() { v.neg() } else { v }))
    }
    pub fn conj(self) -> Self {
        match self.decimals() {
            Some((re, im)) => Self::from_decimals(re, im.neg()),
            None => Self { re: self.re, im: -self.im, dec: None, dec_im: None },
        }
    }
    fn neg(self) -> Self {
        Self { re: -self.re, im: if self.im == 0.0 { 0.0 } else { -self.im },
               dec: self.dec.map(|d| d.neg()),
               dec_im: self.dec_im.map(|d| d.neg()) }
    }
    pub fn abs(self) -> f64 { self.re.hypot(self.im) }
    fn arg(self) -> f64 { if self.im == 0.0 && self.re < 0.0 { std::f64::consts::PI } else { self.im.atan2(self.re) } }
    fn pow(self, o: Self) -> Self {
        if o.im == 0.0 && o.re == o.re.trunc() && o.re.abs() <= 1000.0 {
            let n = o.re as i32;
            if n >= 0 { let mut a = Cx::r(1.0); for _ in 0..n { a = a.mul(self); } return a; }
            let mut a = Cx::r(1.0); for _ in 0..-n { a = a.mul(self); } return Cx::r(1.0).div(a);
        }
        if self.im == 0.0 && o.im == 0.0 && self.re >= 0.0 { return Cx::r(self.re.powf(o.re)); }
        let r = self.abs(); let t = self.arg();
        let lr = Cx::new(r.ln(), t).mul(o);
        let m = lr.re.exp(); Cx::new(m * lr.im.cos(), m * lr.im.sin())
    }
    fn sqrt(self) -> Self { self.pow(Cx::r(0.5)) }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Angle { Deg, Rad, Gra }
impl Angle {
    pub fn to_rad(self, x: f64) -> f64 { match self { Angle::Deg => x * std::f64::consts::PI / 180.0, Angle::Rad => x, Angle::Gra => x * std::f64::consts::PI / 200.0 } }
    pub fn from_rad(self, x: f64) -> f64 { match self { Angle::Deg => x * 180.0 / std::f64::consts::PI, Angle::Rad => x, Angle::Gra => x * 200.0 / std::f64::consts::PI } }
}

/// A value an expression can produce. Matrices/vectors hold real
/// elements only, as on the device (up to 3×3 / 3-dimensional).
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Scalar(Cx),
    Matrix(Vec<Vec<f64>>),
    Vector(Vec<f64>),
}
impl Value {
    pub fn scalar(&self) -> Result<Cx, String> {
        match self { Value::Scalar(v) => Ok(*v), _ => Err("Math ERROR".into()) }
    }
    fn real_scalar(&self) -> Result<f64, String> {
        let v = self.scalar()?;
        if v.is_complex() { return Err("Math ERROR".into()); }
        Ok(v.re)
    }
    fn neg(self) -> Self {
        match self {
            Value::Scalar(v) => Value::Scalar(v.neg()),
            Value::Matrix(m) => Value::Matrix(m.iter().map(|r| r.iter().map(|x| -x).collect()).collect()),
            Value::Vector(v) => Value::Vector(v.iter().map(|x| -x).collect()),
        }
    }
    fn add(self, o: Self) -> Result<Self, String> { self.add_sub(o, 1.0) }
    fn sub(self, o: Self) -> Result<Self, String> { self.add_sub(o, -1.0) }
    fn add_sub(self, o: Self, sign: f64) -> Result<Self, String> {
        match (self, o) {
            (Value::Scalar(a), Value::Scalar(b)) => {
                // Decimal-pair arithmetic, real and complex alike.
                if a.decimals().is_some() && b.decimals().is_some() {
                    let v = if sign > 0.0 { a.add_dec(b)? } else { a.sub_dec(b)? };
                    return Ok(Value::Scalar(v));
                }
                Value::Scalar(if sign > 0.0 { a.add(b) } else { a.sub(b) }).check_range()
            }
            (Value::Matrix(a), Value::Matrix(b)) => {
                if a.len() != b.len() || a.iter().zip(&b).any(|(x, y)| x.len() != y.len()) {
                    return Err("Dimension ERROR".into());
                }
                Ok(Value::Matrix(a.iter().zip(&b)
                    .map(|(x, y)| x.iter().zip(y).map(|(p, q)| p + sign * q).collect()).collect()))
            }
            (Value::Vector(a), Value::Vector(b)) => {
                if a.len() != b.len() { return Err("Dimension ERROR".into()); }
                Ok(Value::Vector(a.iter().zip(&b).map(|(p, q)| p + sign * q).collect()))
            }
            _ => Err("Math ERROR".into()),
        }
    }
    /// Scale matrix/vector elements, in decimal when the factor
    /// has a 15-digit value so elements round like scalar results.
    fn scale(self, k: f64, dec: Option<Decimal15>) -> Result<Self, String> {
        let mul = |x: f64| -> Result<f64, String> {
            match (dec, Decimal15::from_f64(x)) {
                (Some(k), Ok(x)) => Ok(k.mul(x)?.to_f64()),
                _ => Ok(x * k),
            }
        };
        match self {
            Value::Matrix(m) => Ok(Value::Matrix(m.iter()
                .map(|r| r.iter().map(|x| mul(*x)).collect::<Result<Vec<_>, _>>())
                .collect::<Result<Vec<_>, _>>()?)),
            Value::Vector(v) => Ok(Value::Vector(
                v.iter().map(|x| mul(*x)).collect::<Result<Vec<_>, _>>()?)),
            s => Ok(s),
        }
    }
    fn mul(self, o: Self) -> Result<Self, String> {
        match (&self, &o) {
            (Value::Scalar(a), Value::Scalar(b)) => {
                if a.decimals().is_some() && b.decimals().is_some() {
                    return Ok(Value::Scalar(a.mul_dec(*b)?));
                }
                return Value::Scalar(a.mul(*b)).check_range();
            }
            (Value::Scalar(_), Value::Matrix(_)) | (Value::Scalar(_), Value::Vector(_)) => {
                let k = self.real_scalar()?;
                let dec = self.scalar()?.decimal();
                return o.scale(k, dec);
            }
            (Value::Matrix(_), Value::Scalar(_)) | (Value::Vector(_), Value::Scalar(_)) => {
                let k = o.real_scalar()?;
                let dec = o.scalar()?.decimal();
                return self.scale(k, dec);
            }
            (Value::Matrix(a), Value::Matrix(b)) => {
                let (rows, inner, cols) = (a.len(), b.len(), b.first().map_or(0, |r| r.len()));
                if a.first().map_or(0, |r| r.len()) != inner { return Err("Dimension ERROR".into()); }
                let mut out = vec![vec![0.0; cols]; rows];
                for i in 0..rows { for k in 0..inner { for j in 0..cols {
                    out[i][j] = dec_add_mul(out[i][j], a[i][k], b[k][j])?;
                } } }
                return Ok(Value::Matrix(out));
            }
            (Value::Vector(a), Value::Vector(b)) => {
                // × between vectors is the cross product.
                if a.len() != b.len() { return Err("Dimension ERROR".into()); }
                return Ok(Value::Vector(match a.len() {
                    // 2-D vectors cross as if embedded in the xy-plane.
                    2 => vec![0.0, 0.0, dec_mul_sub(a[0], b[1], a[1], b[0])?],
                    3 => vec![
                        dec_mul_sub(a[1], b[2], a[2], b[1])?,
                        dec_mul_sub(a[2], b[0], a[0], b[2])?,
                        dec_mul_sub(a[0], b[1], a[1], b[0])?,
                    ],
                    _ => return Err("Dimension ERROR".into()),
                }));
            }
            _ => {}
        }
        Err("Math ERROR".into())
    }
    fn div(self, o: Self) -> Result<Self, String> {
        match (&self, &o) {
            (Value::Scalar(a), Value::Scalar(b)) => {
                if b.abs() == 0.0 { return Err("Math ERROR".into()); }
                if a.decimals().is_some() && b.decimals().is_some() {
                    return Ok(Value::Scalar(a.div_dec(*b)?));
                }
                Value::Scalar(a.div(*b)).check_range()
            }
            (Value::Matrix(_), Value::Scalar(_)) | (Value::Vector(_), Value::Scalar(_)) => {
                let k = o.real_scalar()?;
                if k == 0.0 { return Err("Math ERROR".into()); }
                let dec = o.scalar()?.decimal()
                    .and_then(|d| Decimal15::one().div(d).ok());
                self.scale(1.0 / k, dec)
            }
            _ => Err("Math ERROR".into()),
        }
    }
    fn dot(self, o: Self) -> Result<Self, String> {
        match (self, o) {
            (Value::Vector(a), Value::Vector(b)) => {
                if a.len() != b.len() { return Err("Dimension ERROR".into()); }
                let mut total = Decimal15::zero();
                for (x, y) in a.iter().zip(&b) {
                    match (Decimal15::from_f64(*x), Decimal15::from_f64(*y)) {
                        (Ok(x), Ok(y)) => total = total.add(x.mul(y)?)?,
                        _ => return Ok(Value::Scalar(Cx::r(
                            a.iter().zip(&b).map(|(x, y)| x * y).sum()))),
                    }
                }
                Ok(Value::Scalar(Cx::from_decimal(total)))
            }
            _ => Err("Math ERROR".into()),
        }
    }
    fn pow(self, o: Self) -> Result<Self, String> {
        match self {
            Value::Scalar(a) => {
                let e = o.scalar()?;
                // CMPLX restrictions (manual): the CMPLX section
                // documents arithmetic, x²/x⁻¹-style integer powers,
                // Conjg, Abs and arg; the function input ranges for
                // x^y, 10^x and e^x are real. A complex exponent
                // (e^i, 2^i, i^i) is therefore a Math ERROR, and a
                // complex or negative base takes only an integer
                // exponent — plus ±1/2, the √ key's own operation
                // (√(-4) = 2i, √(3+4i) = 2+i in CMPLX).
                if e.is_complex() {
                    return Err("Math ERROR".into());
                }
                let exp = e.decimal().ok_or("Math ERROR")?;
                if exp.is_integer() && exp.to_f64().abs() <= 1e10 {
                    // Integer powers are decimal-pair, so 10^100
                    // overflows and 2^-1000 underflows to zero
                    // exactly as the exponent range dictates, and
                    // (1+i)^10 is exact at 15 digits per component.
                    return Ok(Value::Scalar(a.pow_int_dec(exp.to_f64() as i64)?));
                }
                if a.is_complex() || a.re < 0.0 {
                    let half = Decimal15::parse("0.5").unwrap();
                    if exp == half {
                        return Ok(Value::Scalar(a.sqrt_dec()?));
                    }
                    if exp == half.neg() {
                        return Ok(Value::Scalar(
                            Cx::r(1.0).div_dec(a.sqrt_dec()?)?));
                    }
                    return Err("Math ERROR".into());
                }
                if a.re == 0.0 && exp.is_negative() {
                    return Err("Math ERROR".into());
                }
                Value::Scalar(a.pow(e)).check_range()
            }
            Value::Matrix(m) => {
                let e = o.real_scalar()?;
                if e != e.trunc() || e.abs() > 10.0 { return Err("Math ERROR".into()); }
                let n = e as i32;
                if m.len() != m.first().map_or(0, |r| r.len()) { return Err("Dimension ERROR".into()); }
                let base = if n < 0 { matrix_inverse(&m)? } else { m.clone() };
                let mut acc: Vec<Vec<f64>> = (0..m.len())
                    .map(|i| (0..m.len()).map(|j| if i == j { 1.0 } else { 0.0 }).collect()).collect();
                for _ in 0..n.abs() {
                    acc = match Value::Matrix(acc).mul(Value::Matrix(base.clone()))? {
                        Value::Matrix(p) => p, _ => unreachable!(),
                    };
                }
                Ok(Value::Matrix(acc))
            }
            Value::Vector(_) => Err("Math ERROR".into()),
        }
    }
    /// Device calculation range: a scalar result of magnitude
    /// >= 1e100 is a Math ERROR (manual calculation range).
    fn check_range(self) -> Result<Self, String> {
        if let Value::Scalar(v) = &self {
            if v.re.abs() >= 1e100 || v.im.abs() >= 1e100 {
                return Err("Math ERROR".into());
            }
        }
        Ok(self)
    }
    fn is_finite(&self) -> bool {
        match self {
            Value::Scalar(v) => v.re.is_finite() && v.im.is_finite(),
            Value::Matrix(m) => m.iter().flatten().all(|x| x.is_finite()),
            Value::Vector(v) => v.iter().all(|x| x.is_finite()),
        }
    }
}

/// The real value of a scalar, rejecting a genuinely complex one:
/// real-only functions must not silently drop an imaginary part.
fn real_scalar(v: &Value) -> Result<f64, String> { v.real_scalar() }

/// Polar input `r∠θ` (and Rec) in decimal pairs: the components
/// are r·cosθ and r·sinθ with cos/sin rounded to 15-digit decimal
/// first (the transcendental step), then multiplied in decimal,
/// so 2∠30 stores exactly 1.73205080756888+i and Ans chaining
/// keeps those digits. Quadrant angles in Deg/Gra give exact
/// 0/±1 trig values, so 2∠90 is exactly 2i and 2∠180 exactly −2.
fn polar_dec(r: Cx, theta: Cx, angle: Angle) -> Result<Cx, String> {
    let m = r.decimal().ok_or("Math ERROR")?;
    let t = theta.decimal().ok_or("Math ERROR")?;
    let quadrant = match angle {
        Angle::Deg if t.is_integer() && (t.to_f64() / 90.0).fract() == 0.0 =>
            Some(((t.to_f64() / 90.0) as i64).rem_euclid(4)),
        Angle::Gra if t.is_integer() && (t.to_f64() / 100.0).fract() == 0.0 =>
            Some(((t.to_f64() / 100.0) as i64).rem_euclid(4)),
        _ => None,
    };
    let (cos, sin) = match quadrant {
        Some(0) => (Decimal15::one(), Decimal15::zero()),
        Some(1) => (Decimal15::zero(), Decimal15::one()),
        Some(2) => (Decimal15::one().neg(), Decimal15::zero()),
        Some(_) => (Decimal15::zero(), Decimal15::one().neg()),
        None => {
            let a = angle.to_rad(t.to_f64());
            (Decimal15::from_f64(a.cos())?, Decimal15::from_f64(a.sin())?)
        }
    };
    Ok(Cx::from_decimals(m.mul(cos)?, m.mul(sin)?))
}

/// `acc + x*y` in 15-digit decimal (matrix products), falling
/// back to float only for elements outside the decimal range.
fn dec_add_mul(acc: f64, x: f64, y: f64) -> Result<f64, String> {
    match (Decimal15::from_f64(acc), Decimal15::from_f64(x), Decimal15::from_f64(y)) {
        (Ok(a), Ok(x), Ok(y)) => Ok(a.add(x.mul(y)?)?.to_f64()),
        _ => Ok(acc + x * y),
    }
}

/// `a*b - c*d` in 15-digit decimal (cross products).
fn dec_mul_sub(a: f64, b: f64, c: f64, d: f64) -> Result<f64, String> {
    let vals = [a, b, c, d].map(Decimal15::from_f64);
    match vals {
        [Ok(a), Ok(b), Ok(c), Ok(d)] => Ok(a.mul(b)?.sub(c.mul(d)?)?.to_f64()),
        _ => Ok(a * b - c * d),
    }
}

/// Determinant by Gaussian elimination with partial pivoting.
pub fn matrix_det(m: &[Vec<f64>]) -> Result<f64, String> {
    let n = m.len();
    if n == 0 || m.iter().any(|r| r.len() != n) { return Err("Dimension ERROR".into()); }
    let scale = m.iter().flatten().fold(0.0f64, |a, x| a.max(x.abs()));
    let mut a = m.to_vec();
    let mut det = 1.0;
    for col in 0..n {
        let piv = (col..n).max_by(|&x, &y| a[x][col].abs().partial_cmp(&a[y][col].abs()).unwrap()).unwrap();
        if a[piv][col] == 0.0 { return Ok(0.0); }
        if piv != col { a.swap(col, piv); det = -det; }
        det *= a[col][col];
        for row in col + 1..n {
            let f = a[row][col] / a[col][col];
            for k in col..n { a[row][k] -= f * a[col][k]; }
        }
    }
    // Snap rounding dust on a singular matrix to exactly zero.
    if det.abs() <= 1e-12 * scale.powi(n as i32) { return Ok(0.0); }
    Ok(det)
}

/// Inverse by Gauss–Jordan with partial pivoting.
pub fn matrix_inverse(m: &[Vec<f64>]) -> Result<Vec<Vec<f64>>, String> {
    let n = m.len();
    if n == 0 || m.iter().any(|r| r.len() != n) { return Err("Dimension ERROR".into()); }
    let scale = m.iter().flatten().fold(0.0f64, |a, x| a.max(x.abs()));
    let mut a: Vec<Vec<f64>> = m.iter().enumerate().map(|(i, r)| {
        let mut row = r.clone();
        row.extend((0..n).map(|j| if i == j { 1.0 } else { 0.0 }));
        row
    }).collect();
    for col in 0..n {
        let piv = (col..n).max_by(|&x, &y| a[x][col].abs().partial_cmp(&a[y][col].abs()).unwrap()).unwrap();
        if a[piv][col].abs() <= 1e-12 * scale { return Err("Math ERROR".into()); }
        a.swap(col, piv);
        let d = a[col][col];
        for k in 0..2 * n { a[col][k] /= d; }
        for row in 0..n {
            if row != col && a[row][col] != 0.0 {
                let f = a[row][col];
                for k in 0..2 * n { a[row][k] -= f * a[col][k]; }
            }
        }
    }
    Ok(a.iter().map(|r| r[n..].to_vec()).collect())
}

pub struct Ctx<'a> {
    pub angle: Angle,
    pub vars: &'a dyn Fn(&str) -> Cx,
    pub complex: bool,
    pub fix: Option<i32>,
    /// MatA, MatB, MatC, MatAns; an empty matrix is undefined.
    pub matrices: &'a [Vec<Vec<f64>>; 4],
    /// VctA, VctB, VctC, VctAns; an empty vector is undefined.
    pub vectors: &'a [Vec<f64>; 4],
    /// Ran#/RanInt# generator state, owned by the calculator so a
    /// fresh/reset calculator restarts the sequence while AC, mode
    /// changes and ordinary evaluations advance it. See
    /// [`next_random`].
    pub rng: &'a Cell<u64>,
}

#[derive(Clone, Debug, PartialEq)]
enum Tok { Num(f64, Option<Rat>, Decimal15), Ident(String), Sym(char) }

/// Marker inserted by ALPHA+√ before the period (repetend) of a
/// recurring decimal, e.g. `0.‾90` is 0.909090… and `1.2‾3` is 1.2333….
pub const RECURRING_MARK: char = '‾';

fn tokenize(s: &str) -> Result<Vec<Tok>, String> {
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0; let mut out = Vec::new();
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() { i += 1; continue; }
        if c.is_ascii_digit()
            || (c == '.' && chars.get(i + 1).map_or(false, |d| d.is_ascii_digit() || *d == RECURRING_MARK))
        {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() { i += 1; }
            let int_part: String = chars[start..i].iter().collect();
            let mut frac_part = String::new();
            let mut period: Option<String> = None;
            if i < chars.len() && chars[i] == '.' {
                i += 1;
                let fstart = i;
                while i < chars.len() && chars[i].is_ascii_digit() { i += 1; }
                frac_part = chars[fstart..i].iter().collect();
                if i < chars.len() && chars[i] == RECURRING_MARK {
                    i += 1;
                    let pstart = i;
                    while i < chars.len() && chars[i].is_ascii_digit() { i += 1; }
                    if pstart == i { return Err("Syntax ERROR".into()); }
                    period = Some(chars[pstart..i].iter().collect());
                }
            }
            // exponent marker ×10^ is generated as E (not after a period)
            let mut exp: i32 = 0;
            if period.is_none() && i < chars.len() && chars[i] == 'E' {
                i += 1;
                let mut sign = 1i32;
                if i < chars.len() && (chars[i] == '-' || chars[i] == '+') {
                    if chars[i] == '-' { sign = -1; }
                    i += 1;
                }
                let estart = i;
                while i < chars.len() && chars[i].is_ascii_digit() { i += 1; }
                if estart == i { return Err("Syntax ERROR".into()); }
                let mag: i32 = chars[estart..i].iter().collect::<String>()
                    .parse().map_err(|_| "Syntax ERROR".to_string())?;
                exp = sign * mag;
            }
            if i < chars.len() && chars[i] == '.' { return Err("Syntax ERROR".into()); }
            let exact = decimal_rat(&int_part, &frac_part, period.as_deref(), exp);
            let value = match (&period, exact) {
                // A period of up to 14 digits is recurring; a longer one
                // is treated as a terminating decimal (manual rule), so
                // fall through to the plain decimal value below.
                (Some(p), Some(r)) if p.len() <= 14 => r.n as f64 / r.d as f64,
                _ => {
                    let mut text = if int_part.is_empty() { "0".to_string() } else { int_part.clone() };
                    text.push('.');
                    text.push_str(&frac_part);
                    if let Some(p) = &period { text.push_str(p); }
                    if exp != 0 { text.push_str(&format!("E{}", exp)); }
                    text.parse().map_err(|_| "Syntax ERROR".to_string())?
                }
            };
            // The 15-digit decimal value of the literal itself:
            // a recurring literal rounds its exact rational, any
            // other literal rounds the digits as typed (overflow
            // is a Math ERROR, underflow flushes to zero).
            let dec = match (&period, exact) {
                (Some(p), Some(r)) if p.len() <= 14 => Decimal15::from_rat(r.n, r.d)?,
                _ => {
                    let mut text = if int_part.is_empty() { "0".to_string() } else { int_part.clone() };
                    text.push('.');
                    text.push_str(&frac_part);
                    if let Some(p) = &period { text.push_str(p); }
                    if exp != 0 { text.push_str(&format!("E{}", exp)); }
                    Decimal15::parse(&text)?
                }
            };
            out.push(Tok::Num(value, exact, dec));
            continue;
        }
        if c == 'ʳ' || c == 'ᵍ' {
            out.push(Tok::Sym(c)); i += 1; continue;
        }
        if c.is_alphabetic() || c == 'π' || c == 'θ' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphabetic() || chars[i] == '#') { i += 1; }
            // Inverse trig names carry a superscript suffix: sin⁻¹(
            if chars[start..i].iter().collect::<String>().ends_with("sin")
                || chars[start..i].iter().collect::<String>().ends_with("cos")
                || chars[start..i].iter().collect::<String>().ends_with("tan")
            {
                if chars.get(i) == Some(&'⁻') && chars.get(i + 1) == Some(&'¹') { i += 2; }
            }
            if start == i { i += 1; }
            out.push(Tok::Ident(chars[start..i].iter().collect()));
            continue;
        }
        out.push(Tok::Sym(c)); i += 1;
    }
    Ok(out)
}

struct P<'a> { toks: Vec<Tok>, pos: usize, ctx: &'a Ctx<'a> }
impl<'a> P<'a> {
    fn peek(&self) -> Option<&Tok> { self.toks.get(self.pos) }
    fn next(&mut self) -> Option<Tok> { let t = self.toks.get(self.pos).cloned(); if t.is_some() { self.pos += 1; } t }
    fn eat_sym(&mut self, c: char) -> bool { if self.peek() == Some(&Tok::Sym(c)) { self.pos += 1; true } else { false } }
    fn expect_sym(&mut self, c: char) -> Result<(), String> { if self.eat_sym(c) { Ok(()) } else { Err("Syntax ERROR".into()) } }

    fn expr(&mut self) -> Result<Value, String> { self.add() }
    fn add(&mut self) -> Result<Value, String> {
        let first = self.mul()?;
        let mut v = self.angle_suffix(first)?;
        loop {
            if self.eat_sym('+') { let t = self.mul()?; let t = self.angle_suffix(t)?; v = v.add(t)?; }
            else if self.eat_sym('-') || self.eat_sym('−') { let t = self.mul()?; let t = self.angle_suffix(t)?; v = v.sub(t)?; }
            else { break; }
        }
        Ok(v)
    }
    /// Angle suffixes bind to the whole preceding term, so π/2ʳ and
    /// 2×30° convert the full value: ° is sexagesimal input
    /// (2°30°15° = 2 + 30/60 + 15/3600 degrees), ʳ/ᵍ are the DRG
    /// conversion suffixes. All convert into the current angle unit,
    /// so sin(30°) is 0.5 in Deg, Rad and Gra alike.
    fn angle_suffix(&mut self, v: Value) -> Result<Value, String> {
        if self.eat_sym('°') {
            let mut total = real_scalar(&v)?;
            let mut divisor = 60.0;
            loop {
                let is_dms_part = matches!(self.peek(), Some(Tok::Num(..)))
                    && self.toks.get(self.pos + 1) == Some(&Tok::Sym('°'));
                if !is_dms_part { break; }
                if let Some(Tok::Num(n, _, _)) = self.next() {
                    total += if total < 0.0 { -n / divisor } else { n / divisor };
                }
                self.eat_sym('°');
                divisor *= 60.0;
            }
            let converted = match self.ctx.angle {
                Angle::Deg => total,
                Angle::Rad => total * std::f64::consts::PI / 180.0,
                Angle::Gra => total * 200.0 / 180.0,
            };
            return Ok(Value::Scalar(Cx::r(converted)));
        }
        if self.eat_sym('ʳ') || self.eat_sym('ᵍ') {
            let sym = match self.toks.get(self.pos - 1) {
                Some(Tok::Sym(c)) => *c, _ => 'ʳ',
            };
            let x = real_scalar(&v)?;
            let rad = if sym == 'ʳ' { x } else { x * std::f64::consts::PI / 200.0 };
            return Ok(Value::Scalar(Cx::r(self.ctx.angle.from_rad(rad))));
        }
        Ok(v)
    }
    fn starts_atom(t: Option<&Tok>) -> bool {
        matches!(t, Some(Tok::Num(..)) | Some(Tok::Ident(_)) | Some(Tok::Sym('(')) | Some(Tok::Sym('√')) | Some(Tok::Sym('∛')) | Some(Tok::Sym('∫')) | Some(Tok::Sym('Σ')) | Some(Tok::Sym('∏')))
    }
    fn mul(&mut self) -> Result<Value, String> {
        let mut v = self.polar()?;
        loop {
            if self.eat_sym('×') || self.eat_sym('*') { v = v.mul(self.polar()?)?; }
            else if self.eat_sym('÷') || self.eat_sym('/') { v = v.div(self.polar()?)?; }
            else { break; }
        }
        Ok(v)
    }
    /// Priority 8 on the device: nPr, nCr and the polar symbol ∠ bind
    /// tighter than ×/÷ but looser than omitted multiplication, so
    /// `2∠30×2∠30` is (2∠30)×(2∠30) and `1÷2∠30` is 1÷(2∠30).
    fn polar(&mut self) -> Result<Value, String> {
        let mut v = self.implicit()?;
        loop {
            if self.peek() == Some(&Tok::Ident("nCr".into())) {
                self.pos += 1;
                let (n, r) = (real_scalar(&v)?, real_scalar(&self.implicit()?)?);
                v = Value::Scalar(ncr(n, r)?);
            }
            else if self.peek() == Some(&Tok::Ident("nPr".into())) {
                self.pos += 1;
                let (n, r) = (real_scalar(&v)?, real_scalar(&self.implicit()?)?);
                v = Value::Scalar(npr(n, r)?);
            }
            else if self.eat_sym('∠') {
                let m = v.scalar()?;
                real_scalar(&v)?;
                let theta = self.implicit()?;
                real_scalar(&theta)?;
                v = Value::Scalar(polar_dec(m, theta.scalar()?, self.ctx.angle)?);
            }
            else { break; }
        }
        Ok(v)
    }
    fn implicit(&mut self) -> Result<Value, String> {
        let mut v = self.unary()?;
        loop {
            // Dot binds tighter than ×/÷, so a·b×c reads as (a·b)×c.
            if self.eat_sym('·') || self.eat_sym('•')
                || self.peek() == Some(&Tok::Ident("Dot".into())) {
                if self.peek() == Some(&Tok::Ident("Dot".into())) { self.pos += 1; }
                v = v.dot(self.unary()?)?;
            } else if Self::starts_atom(self.peek())
                && self.peek() != Some(&Tok::Ident("nCr".into()))
                && self.peek() != Some(&Tok::Ident("nPr".into())) {
                // implicit multiplication binds tighter than ÷ (Casio priority);
                // it also covers 2MatA, MatAMatB and 2VctA.
                v = v.mul(self.unary()?)?;
            } else { break; }
        }
        Ok(v)
    }
    fn unary(&mut self) -> Result<Value, String> {
        if self.eat_sym('-') || self.eat_sym('−') { return Ok(self.unary()?.neg()); }
        if self.eat_sym('+') { return self.unary(); }
        self.power()
    }
    fn power(&mut self) -> Result<Value, String> {
        let mut v = self.postfix()?;
        // Index-first root template: 3√[27] is the cube root of 27.
        if self.peek() == Some(&Tok::Sym('√'))
            && self.toks.get(self.pos + 1) == Some(&Tok::Sym('['))
        {
            self.pos += 2;
            let radicand = self.expr()?;
            self.eat_sym(']');
            let index = real_scalar(&v)?;
            if index == 0.0 { return Err("Math ERROR".into()); }
            let base = radicand.scalar()?;
            if base.is_complex() || base.re < 0.0 {
                // Only the square root crosses into complex values
                // (√z in CMPLX); other roots of a complex or
                // negative radicand are a Math ERROR, except odd
                // integer roots of a negative real, which are real
                // (3√[-8] = -2) in either mode.
                if index == 2.0 && self.ctx.complex {
                    return Ok(Value::Scalar(base.sqrt_dec()?));
                }
                if !base.is_complex() && index == index.trunc()
                    && (index as i64) % 2 != 0
                {
                    return Ok(Value::Scalar(Cx::r(-(-base.re).powf(1.0 / index))));
                }
                return Err("Math ERROR".into());
            }
            if index == 2.0 {
                return Ok(Value::Scalar(base.sqrt_dec()?));
            }
            return Ok(Value::Scalar(base.pow(Cx::r(1.0 / index))));
        }
        if self.eat_sym('^') {
            let e = self.unary()?;
            if let (Value::Scalar(b), Value::Scalar(x)) = (&v, &e) {
                if b.re == 0.0 && b.im == 0.0 && x.re == 0.0 && x.im == 0.0 {
                    return Err("Math ERROR".into()); // 0^0
                }
                if !self.ctx.complex && (b.is_complex() || b.re < 0.0)
                    && x.im == 0.0 && x.re != x.re.trunc()
                {
                    return Err("Math ERROR".into());
                }
            }
            v = v.pow(e)?;
        }
        Ok(v)
    }
    fn postfix(&mut self) -> Result<Value, String> {
        let mut v = self.atom()?;
        loop {
            if self.eat_sym('!') { v = Value::Scalar(factorial_dec(real_scalar(&v)?)?); }
            else if self.eat_sym('%') {
                let c = v.scalar()?;
                v = Value::Scalar(match c.decimals() {
                    Some((re, im)) => Cx::from_decimals(
                        re.div(Decimal15::from_i128(100)?)?,
                        im.div(Decimal15::from_i128(100)?)?),
                    None => Cx::new(c.re / 100.0, c.im / 100.0),
                });
            }
            else if self.eat_sym('²') { v = v.clone().mul(v)?; }
            else if self.eat_sym('³') { v = v.clone().mul(v.clone())?.mul(v)?; }
            else if self.eat_sym('⌊') {
                // Mixed fraction: 1⌊1/2 is 1 + 1/2 (sign on the whole).
                let whole = real_scalar(&v)?;
                let num = real_scalar(&self.unary()?)?;
                let den = if self.eat_sym('/') { real_scalar(&self.unary()?)? } else { 1.0 };
                if den == 0.0 { return Err("Math ERROR".into()); }
                let frac = num / den;
                v = Value::Scalar(Cx::r(if whole < 0.0 { whole - frac } else { whole + frac }));
                // Decimal form of the same mixed fraction, so a
                // chained Ans keeps 15 digits.
                if let (Ok(w), Ok(n), Ok(d)) = (
                    Decimal15::from_f64(whole),
                    Decimal15::from_f64(num),
                    Decimal15::from_f64(den),
                ) {
                    if let Ok(f) = n.div(d) {
                        let total = if whole < 0.0 { w.sub(f) } else { w.add(f) };
                        if let Ok(total) = total {
                            v = Value::Scalar(Cx::from_decimal(total));
                        }
                    }
                }
            }
            else { break; }
        }
        Ok(v)
    }
    fn args(&mut self) -> Result<Vec<Value>, String> {
        self.expect_sym('(')?;
        let mut out = Vec::new();
        if self.eat_sym(')') { return Ok(out); }
        loop {
            out.push(self.expr()?);
            if self.eat_sym(',') { continue; }
            self.eat_sym(')');
            break;
        }
        Ok(out)
    }
    fn atom(&mut self) -> Result<Value, String> {
        match self.next() {
            Some(Tok::Num(_, _, dec)) => Ok(Value::Scalar(Cx::from_decimal(dec))),
            Some(Tok::Sym('(')) => { let v = self.expr()?; self.eat_sym(')'); Ok(v) }
            Some(Tok::Sym('√')) => {
                let a = self.args()?;
                let v = a[0].scalar()?;
                if !self.ctx.complex && (v.is_complex() || v.re < 0.0) {
                    Err("Math ERROR".into())
                } else if v.decimals().is_some() {
                    // Decimal-pair principal root: exact integer
                    // root for reals, √(3+4i) = 2+i in CMPLX.
                    Ok(Value::Scalar(v.sqrt_dec()?))
                } else { Ok(Value::Scalar(v.sqrt())) }
            }
            Some(Tok::Sym('∛')) => {
                let a = self.args()?;
                // ∛ is real-only (manual input range is real);
                // a complex argument is a Math ERROR, not its
                // real part's cube root.
                Ok(Value::Scalar(Cx::r(real_scalar(&a[0])?.cbrt())))
            }
            Some(Tok::Ident(name)) => self.ident(&name),
            _ => Err("Syntax ERROR".into()),
        }
    }
    fn ident(&mut self, name: &str) -> Result<Value, String> {
        let ang = self.ctx.angle;
        match name {
            // Constants carry their 15-digit decimal values, as
            // stored on the device, alongside the float value.
            "π" => return Ok(Value::Scalar(Cx::from_decimal(
                Decimal15::parse("3.14159265358980").unwrap()))),
            "e" => return Ok(Value::Scalar(Cx::from_decimal(
                Decimal15::parse("2.71828182845904").unwrap()))),
            "i" => return Ok(Value::Scalar(Cx::new(0.0, 1.0))),
            "Ans" | "PreAns" | "A" | "B" | "C" | "D" | "E" | "F" | "M" | "X" | "Y" => {
                return Ok(Value::Scalar((self.ctx.vars)(name)));
            }
            "MatA" | "MatB" | "MatC" | "MatAns" => {
                let idx = match name { "MatA" => 0, "MatB" => 1, "MatC" => 2, _ => 3 };
                let m = &self.ctx.matrices[idx];
                if m.is_empty() { return Err("Dimension ERROR".into()); }
                return Ok(Value::Matrix(m.clone()));
            }
            "VctA" | "VctB" | "VctC" | "VctAns" => {
                let idx = match name { "VctA" => 0, "VctB" => 1, "VctC" => 2, _ => 3 };
                let v = &self.ctx.vectors[idx];
                if v.is_empty() { return Err("Dimension ERROR".into()); }
                return Ok(Value::Vector(v.clone()));
            }
            _ => {}
        }
        // log with explicit base: log_[base](x) generated by editor
        if name == "log" && self.peek() == Some(&Tok::Sym('_')) {
            self.pos += 1;
            self.expect_sym('[')?;
            let base = self.expr()?;
            self.expect_sym(']')?;
            let a = self.args()?;
            let (base, x) = (real_scalar(&base)?, real_scalar(&a[0])?);
            if base <= 0.0 || base == 1.0 || x <= 0.0 { return Err("Math ERROR".into()); }
            return Ok(Value::Scalar(Cx::r(x.ln() / base.ln())));
        }
        if name == "Ran#" || name == "Ran" {
            return Ok(Value::Scalar(Cx::r(next_random(self.ctx.rng))));
        }
        let a = self.args()?;
        // Matrix/vector functions take a non-scalar argument.
        match name {
            "det" | "Trn" | "Abs" if a.len() != 1 => {
                return Err("Syntax ERROR".into());
            }
            "det" => return match a.into_iter().next() {
                Some(Value::Matrix(m)) => Ok(Value::Scalar(Cx::r(matrix_det(&m)?))),
                _ => Err("Math ERROR".into()),
            },
            "Trn" => return match a.into_iter().next() {
                Some(Value::Matrix(m)) => Ok(Value::Matrix(
                    (0..m.first().map_or(0, |r| r.len()))
                        .map(|j| m.iter().map(|r| r[j]).collect()).collect())),
                _ => Err("Math ERROR".into()),
            },
            "Abs" => return match a.into_iter().next() {
                // Abs is complex-aware (manual CMPLX example):
                // |a+bi| in decimal, Abs(3+4i) exactly 5.
                Some(Value::Scalar(x)) => Ok(Value::Scalar(
                    Cx::from_decimal(x.abs_decimal()?))),
                // Abs(vector) is its magnitude; Abs(matrix) is elementwise.
                Some(Value::Vector(v)) =>
                    Ok(Value::Scalar(Cx::r(v.iter().map(|x| x * x).sum::<f64>().sqrt()))),
                Some(Value::Matrix(m)) => Ok(Value::Matrix(
                    m.iter().map(|r| r.iter().map(|x| x.abs()).collect()).collect())),
                None => Err("Syntax ERROR".into()),
            },
            // Angle(VctA,VctB): the angle between two vectors, in
            // the current angle unit — the manual's
            // cos^-1((a·b)/(Abs(a)Abs(b))) as one function.
            // Mismatched dimensions are a Dimension ERROR; a zero
            // vector (or a non-vector argument) is a Math ERROR.
            "Angle" => {
                if a.len() != 2 { return Err("Syntax ERROR".into()); }
                let mut it = a.into_iter();
                return match (it.next(), it.next()) {
                    (Some(Value::Vector(u)), Some(Value::Vector(v))) => {
                        if u.len() != v.len() {
                            return Err("Dimension ERROR".into());
                        }
                        let dot: f64 = u.iter().zip(&v).map(|(x, y)| x * y).sum();
                        let norms = u.iter().map(|x| x * x).sum::<f64>().sqrt()
                            * v.iter().map(|x| x * x).sum::<f64>().sqrt();
                        if norms == 0.0 { return Err("Math ERROR".into()); }
                        // Snap parallel/antiparallel dust so
                        // Angle(a,a) is exactly 0.
                        let mut cos = (dot / norms).clamp(-1.0, 1.0);
                        if (1.0 - cos).abs() < 1e-12 { cos = 1.0; }
                        if (1.0 + cos).abs() < 1e-12 { cos = -1.0; }
                        Ok(Value::Scalar(Cx::r(ang.from_rad(cos.acos()))))
                    }
                    _ => Err("Math ERROR".into()),
                };
            }
            _ => {}
        }
        let scalar_arg = |i: usize| -> Result<Cx, String> {
            a.get(i).map(|v| v.scalar()).transpose().map(|v| v.unwrap_or(Cx::r(0.0)))
        };
        // CMPLX function audit (manual): arg, Conjg and Abs are
        // the complex-aware functions, with polar/rectangular
        // conversion commands; the CMPLX section documents no
        // other function of a complex argument, and every other
        // function's manual input range is real (sin/cos/tan and
        // inverses, sinh/cosh/tanh and inverses, log/ln, 10^x/e^x
        // via ^, ∛, factorial, nPr/nCr, GCD/LCM, Int/Intg/Rnd,
        // Pol/Rec arguments). Those reject a genuinely complex
        // argument with Math ERROR rather than silently using its
        // real part: sin(i), cos(1+i), log(i), ln(-1) in CMPLX
        // are errors, while sin(30) inside a CMPLX expression is
        // an ordinary real function of a real argument. √ is the
        // one root that crosses over (√(-4) = 2i in CMPLX).
        match name {
            "arg" | "Conjg" => {
                if a.len() != 1 { return Err("Syntax ERROR".into()); }
                let x = scalar_arg(0)?;
                if name == "Conjg" {
                    return Ok(Value::Scalar(x.conj()));
                }
                if x.abs() == 0.0 { return Err("Math ERROR".into()); }
                return Ok(Value::Scalar(Cx::r(ang.from_rad(x.arg()))));
            }
            "GCD" | "LCM" | "Pol" | "Rec" | "RanInt" | "RanInt#" => {
                if a.len() != 2 { return Err("Syntax ERROR".into()); }
                for arg in &a { real_scalar(arg)?; }
            }
            _ => { if !a.is_empty() { real_scalar(&a[0])?; } }
        }
        let x = scalar_arg(0)?;
        let r = x.re;
        let v = match name {
            "sin" => (ang.to_rad(r)).sin(),
            "cos" => (ang.to_rad(r)).cos(),
            "tan" => { let t = (ang.to_rad(r)).tan(); if t.abs() > 1e15 { return Err("Math ERROR".into()); } t }
            "asin" | "sin⁻¹" => ang.from_rad(r.asin()),
            "acos" | "cos⁻¹" => ang.from_rad(r.acos()),
            "atan" | "tan⁻¹" => ang.from_rad(r.atan()),
            "sinh" => r.sinh(), "cosh" => r.cosh(), "tanh" => r.tanh(),
            "asinh" => r.asinh(), "acosh" => r.acosh(), "atanh" => r.atanh(),
            "log" => { if r <= 0.0 { return Err("Math ERROR".into()); } r.log10() }
            "ln" => { if r <= 0.0 { return Err("Math ERROR".into()); } r.ln() }
            // Int/Intg/Rnd act on the 15-digit decimal value, so
            // Rnd ties round half-up like the display does.
            "Int" | "Intg" | "Rnd" => {
                let d = x.decimal().ok_or("Math ERROR")?;
                let v = match name {
                    "Int" => d.trunc_int(),
                    "Intg" => d.floor_int()?,
                    _ => d.round_to_places(self.ctx.fix.unwrap_or(10)),
                };
                return Ok(Value::Scalar(Cx::from_decimal(v)));
            }
            "GCD" | "LCM" => {
                let (p, q) = (scalar_arg(0)?.re, scalar_arg(1)?.re);
                if p != p.trunc() || q != q.trunc() || p.abs() >= 1e10 || q.abs() >= 1e10
                    || (name == "LCM" && (p < 0.0 || q < 0.0)) {
                    return Err("Math ERROR".into());
                }
                let (p, q) = (p as i64, q as i64);
                if name == "GCD" { gcd(p, q) as f64 }
                else if p == 0 || q == 0 { 0.0 }
                else { (p / gcd(p, q) * q).abs() as f64 }
            }
            // Pol/Rec keep the (r, θ) / (x, y) pair in the scalar's
            // two components (displayed a+bi-style; a known
            // simplification). r and the Rec components are
            // decimal; θ is atan2, a transcendental, rounded to
            // 15-digit decimal like any function result.
            "Pol" => {
                let z = Cx::from_decimals(
                    scalar_arg(0)?.decimal().ok_or("Math ERROR")?,
                    scalar_arg(1)?.decimal().ok_or("Math ERROR")?);
                let theta = Decimal15::from_f64(
                    ang.from_rad(z.im.atan2(z.re)))?;
                return Ok(Value::Scalar(Cx::from_decimals(
                    z.abs_decimal()?, theta)));
            }
            "Rec" => {
                return Ok(Value::Scalar(polar_dec(
                    scalar_arg(0)?, scalar_arg(1)?, ang)?));
            }
            "Ran" | "Ran#" => next_random(self.ctx.rng),
            "RanInt" | "RanInt#" => random_int(self.ctx.rng, scalar_arg(0)?.re, scalar_arg(1)?.re)?,
            _ => return Err("Syntax ERROR".into()),
        };
        if !v.is_finite() || v.abs() >= 1e100 { return Err("Math ERROR".into()); }
        Ok(Value::Scalar(Cx::r(v)))
    }
}

/// Seed a fresh/reset calculator starts its Ran#/RanInt# sequence
/// from. The value is ours, not the device's: the manual documents
/// only the observable contract below, and the ROM seed/algorithm
/// cannot be recovered clean-room without black-box sequence data
/// from a real unit (a long recorded sequence after a known reset,
/// from which a generator could be fitted and verified). Until such
/// data exists the *sequence* will differ from hardware even though
/// the format, range and state semantics match.
///
/// Manual contract implemented here:
/// - Ran# is a 3-digit pseudo-random number, 0.000 to 0.999 in
///   steps of 0.001 (shown as a fraction in Natural Display; the
///   state layer handles that display). 1000xRan# is therefore an
///   integer 0..=999, and pressing = again draws the next value.
/// - RanInt#(a, b) is a random integer in a..=b. Non-integer
///   arguments are an Argument ERROR; a > b, |a| or |b| over 1e10,
///   or b - a over 1e10 is a Math ERROR (the manual's input range
///   is a <= b, |a|, |b| <= 1e10, b - a <= 1e10).
/// - Both draw from the one per-calculator sequence: AC and mode
///   changes do not reseed, a full reset (CLR All / new calculator)
///   does. The result lands in Ans like any other, so it can be
///   stored with STO or continued from with an operator key.
pub const RNG_SEED: u64 = 0x9E37_79B9_7F4A_7C15;

fn next_u64(state: &Cell<u64>) -> u64 {
    // xorshift64* — a small, well-distributed generator chosen for
    // this clean-room implementation; not a claim about the ROM.
    let mut x = state.get();
    if x == 0 { x = RNG_SEED; }
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    state.set(x);
    x.wrapping_mul(0x2545_F491_4F6C_DD1D)
}

/// Next Ran# value: an exact multiple of 0.001 in 0.000..=0.999.
pub fn next_random(state: &Cell<u64>) -> f64 {
    // Multiply-shift keeps the 1000 outcomes near-uniform.
    let thousandths = ((next_u64(state) as u128 * 1000) >> 64) as u64;
    thousandths as f64 / 1000.0
}

/// RanInt#(a, b) with the manual's argument/range errors.
pub fn random_int(state: &Cell<u64>, a: f64, b: f64) -> Result<f64, String> {
    if a != a.trunc() || b != b.trunc() || !a.is_finite() || !b.is_finite() {
        return Err("Argument ERROR".into());
    }
    if a > b || a.abs() > 1e10 || b.abs() > 1e10 || b - a > 1e10 {
        return Err("Math ERROR".into());
    }
    let (lo, hi) = (a as i64, b as i64);
    let span = (hi - lo + 1) as u128;
    let draw = ((next_u64(state) as u128 * span) >> 64) as i64;
    Ok((lo + draw) as f64)
}
pub fn factorial(n: f64) -> Result<f64, String> {
    if n < 0.0 || n != n.trunc() || n > 69.0 { return Err("Math ERROR".into()); }
    Ok((1..=n as u64).fold(1.0, |a, i| a * i as f64))
}
/// Factorial in 15-digit decimal: 69! is the largest that fits
/// the exponent range, and its stored digits are the rounded
/// decimal product, not the float approximation.
fn factorial_dec(n: f64) -> Result<Cx, String> {
    if n < 0.0 || n != n.trunc() || n > 69.0 { return Err("Math ERROR".into()); }
    let mut acc = Decimal15::one();
    for i in 2..=n as u64 {
        acc = acc.mul(Decimal15::from_i128(i as i128)?)?;
    }
    Ok(Cx::from_decimal(acc))
}
fn ncr(n: f64, r: f64) -> Result<Cx, String> {
    if r < 0.0 || r > n { return Err("Math ERROR".into()); }
    let v = factorial_dec(n)?.decimal().unwrap()
        .div(factorial_dec(r)?.decimal().unwrap()
            .mul(factorial_dec(n - r)?.decimal().unwrap())?)?;
    Ok(Cx::from_decimal(v))
}
fn npr(n: f64, r: f64) -> Result<Cx, String> {
    if r < 0.0 || r > n { return Err("Math ERROR".into()); }
    let v = factorial_dec(n)?.decimal().unwrap()
        .div(factorial_dec(n - r)?.decimal().unwrap())?;
    Ok(Cx::from_decimal(v))
}
pub fn gcd(mut a: i64, mut b: i64) -> i64 { a = a.abs(); b = b.abs(); while b != 0 { let t = b; b = a % b; a = t; } a }

/// The CMPLX conversion commands ▶r∠θ / ▶a+bi may end a calculation;
/// they choose the result display form and do not change its value.
/// Returns the expression without the command and the form it asks
/// for (`Some(true)` polar, `Some(false)` rectangular).
pub fn split_conversion(text: &str) -> (&str, Option<bool>) {
    if let Some(body) = text.strip_suffix("▶r∠θ") { return (body, Some(true)); }
    if let Some(body) = text.strip_suffix("▶a+bi") { return (body, Some(false)); }
    (text, None)
}

pub fn evaluate_value(text: &str, ctx: &Ctx) -> Result<Value, String> {
    // Calculus templates are expanded by the state layer into numeric
    // calls before reaching here; plain expressions parse directly.
    let (text, _) = split_conversion(text);
    let toks = tokenize(text)?;
    if toks.is_empty() { return Err("Syntax ERROR".into()); }
    let mut p = P { toks, pos: 0, ctx };
    let mut v = p.expr()?;
    if p.pos != p.toks.len() { return Err("Syntax ERROR".into()); }
    if !v.is_finite() { return Err("Math ERROR".into()); }
    // Exponent range for values that arrived via float functions:
    // a component beyond ±9.999…×10^99 is a Math ERROR, and a
    // real magnitude below 1×10^-99 underflows to zero.
    if let Value::Scalar(c) = &mut v {
        for part in [&mut c.re, &mut c.im] {
            if part.abs() >= 1e100 { return Err("Math ERROR".into()); }
        }
        if c.im == 0.0 && c.re != 0.0 && c.re.abs() < 1e-99 {
            *c = Cx::r(0.0);
        }
    }
    // Snap floating-point dust in matrix/vector elements (e.g. the
    // off-diagonal of MatA^-1×MatA) to exactly zero for display.
    let clean = |x: &mut f64| if x.abs() < 1e-12 { *x = 0.0; };
    match &mut v {
        Value::Matrix(m) => m.iter_mut().flatten().for_each(clean),
        Value::Vector(v) => v.iter_mut().for_each(clean),
        Value::Scalar(_) => {}
    }
    Ok(v)
}

/// Scalar-only evaluation for contexts that need a number (prompts,
/// calculus templates, SOLVE/CALC): a matrix/vector result is an error.
pub fn evaluate(text: &str, ctx: &Ctx) -> Result<Cx, String> {
    evaluate_value(text, ctx)?.scalar()
}

/* ── Exact rational / surd / pi forms ─────────────────────────────── */
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rat { pub n: i128, pub d: i128 }
impl Rat {
    pub fn new(n: i128, d: i128) -> Option<Self> {
        if d == 0 { return None; }
        let g = gcd128(n, d);
        let (mut n, mut d) = (n / g, d / g);
        if d < 0 { n = -n; d = -d; }
        Some(Self { n, d })
    }
    fn add(self, o: Self) -> Option<Self> { Self::new(self.n.checked_mul(o.d)?.checked_add(o.n.checked_mul(self.d)?)?, self.d.checked_mul(o.d)?) }
    fn mul(self, o: Self) -> Option<Self> { Self::new(self.n.checked_mul(o.n)?, self.d.checked_mul(o.d)?) }
    fn neg(self) -> Self { Self { n: -self.n, d: self.d } }
    fn is_zero(self) -> bool { self.n == 0 }
}
pub fn gcd128(mut a: i128, mut b: i128) -> i128 { a = a.abs(); b = b.abs(); while b != 0 { let t = b; b = a % b; a = t; } if a == 0 { 1 } else { a } }

fn pow10(n: usize) -> Option<i128> { 10i128.checked_pow(n as u32) }

/// Exact rational for a decimal literal. `period` is the repetend after
/// the recurring marker; more than 14 period digits means the value is
/// terminating, exactly as typed.
fn decimal_rat(int_part: &str, frac_part: &str, period: Option<&str>, exp: i32) -> Option<Rat> {
    let int_val: i128 = if int_part.is_empty() { 0 } else { int_part.parse().ok()? };
    let frac_rat = match period {
        Some(p) if p.len() <= 14 => {
            let pre: i128 = if frac_part.is_empty() { 0 } else { frac_part.parse().ok()? };
            let rep: i128 = p.parse().ok()?;
            let cycle = pow10(p.len())? - 1;
            Rat::new(
                pre.checked_mul(cycle)?.checked_add(rep)?,
                pow10(frac_part.len())?.checked_mul(cycle)?,
            )?
        }
        Some(p) => {
            let digits = format!("{}{}", frac_part, p);
            Rat::new(digits.parse().ok()?, pow10(digits.len())?)?
        }
        None => {
            if frac_part.is_empty() {
                Rat { n: 0, d: 1 }
            } else {
                Rat::new(frac_part.parse().ok()?, pow10(frac_part.len())?)?
            }
        }
    };
    let mut value = Rat { n: int_val, d: 1 }.add(frac_rat)?;
    if exp > 0 {
        value = value.mul(Rat { n: pow10(exp as usize)?, d: 1 })?;
    } else if exp < 0 {
        value = value.mul(Rat::new(1, pow10((-exp) as usize)?)?)?;
    }
    Some(value)
}

/// Recurring-decimal form of a rational, e.g. 5/6 -> `0.8‾3`, or None
/// when the decimal terminates (or would be unreasonably long).
pub fn recurring_format(r: Rat) -> Option<String> {
    if r.d == 1 || r.d > i128::MAX / 10 { return None; }
    let mut rest = r.d;
    while rest % 2 == 0 { rest /= 2; }
    while rest % 5 == 0 { rest /= 5; }
    if rest == 1 { return None; }
    let sign = if r.n < 0 { "-" } else { "" };
    let n = r.n.abs();
    let int_part = n / r.d;
    let mut rem = n % r.d;
    let mut digits: Vec<u8> = Vec::new();
    let mut seen: BTreeMap<i128, usize> = BTreeMap::new();
    let period_start = loop {
        if rem == 0 { return None; }
        if let Some(&pos) = seen.get(&rem) { break pos; }
        if digits.len() > 90 { return None; }
        seen.insert(rem, digits.len());
        rem *= 10;
        digits.push((rem / r.d) as u8);
        rem %= r.d;
    };
    let to_text = |ds: &[u8]| ds.iter().map(|d| (b'0' + d) as char).collect::<String>();
    Some(format!(
        "{}{}.{}{}{}",
        sign,
        int_part,
        to_text(&digits[..period_start]),
        RECURRING_MARK,
        to_text(&digits[period_start..])
    ))
}

/// Prime factorisation as displayed by FACT: prime factors up to three
/// digits, exponents as superscripts, and any unfactored remainder
/// (a prime factor over three digits) enclosed in parentheses, e.g.
/// 4104676 -> `2²×(1026169)`.
pub fn prime_factorisation(mut n: u64) -> String {
    if n <= 1 { return n.to_string(); }
    let mut factors: Vec<(u64, u32)> = Vec::new();
    let mut p: u64 = 2;
    while p <= 997 && p * p <= n {
        if n % p == 0 {
            let mut count = 0;
            while n % p == 0 { n /= p; count += 1; }
            factors.push((p, count));
        }
        p += if p == 2 { 1 } else { 2 };
    }
    let mut parts: Vec<String> = factors
        .iter()
        .map(|(prime, count)| {
            if *count == 1 {
                prime.to_string()
            } else {
                format!("{}{}", prime, superscript(*count))
            }
        })
        .collect();
    if n > 1 {
        if n <= 997 {
            parts.push(n.to_string());
        } else {
            parts.push(format!("({})", n));
        }
    }
    parts.join("×")
}

fn superscript(mut n: u32) -> String {
    const DIGITS: [char; 10] = ['⁰', '¹', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹'];
    let mut out = String::new();
    let mut buf = Vec::new();
    while n > 0 { buf.push(DIGITS[(n % 10) as usize]); n /= 10; }
    for c in buf.iter().rev() { out.push(*c); }
    out
}

#[derive(Clone, Debug, PartialEq)]
pub struct Exact {
    /// squarefree radicand -> coefficient; radicand 1 is the rational part
    pub terms: BTreeMap<i128, Rat>,
    pub pi: Option<Rat>,
}
impl Exact {
    pub fn rat(r: Rat) -> Self { let mut t = BTreeMap::new(); if !r.is_zero() { t.insert(1, r); } Self { terms: t, pi: None } }
    /// The plain rational value, when this exact form is one.
    pub fn as_rat(&self) -> Option<Rat> {
        if self.pi.is_some() { return None; }
        match self.terms.len() {
            0 => Some(Rat { n: 0, d: 1 }),
            1 => self.terms.get(&1).copied(),
            _ => None,
        }
    }
    fn add(self, o: Self) -> Option<Self> {
        if self.pi.is_some() || o.pi.is_some() {
            if self.terms.is_empty() && o.terms.is_empty() {
                let a = self.pi.unwrap_or(Rat { n: 0, d: 1 });
                let b = o.pi.unwrap_or(Rat { n: 0, d: 1 });
                return Some(Self { terms: BTreeMap::new(), pi: Some(a.add(b)?) });
            }
            return None;
        }
        let mut t = self.terms;
        for (k, v) in o.terms {
            let cur = t.get(&k).copied().unwrap_or(Rat { n: 0, d: 1 });
            let s = cur.add(v)?;
            if s.is_zero() { t.remove(&k); } else { t.insert(k, s); }
        }
        Some(Self { terms: t, pi: None })
    }
    fn neg(self) -> Self {
        Self { terms: self.terms.into_iter().map(|(k, v)| (k, v.neg())).collect(), pi: self.pi.map(|p| p.neg()) }
    }
    fn sub(self, o: Self) -> Option<Self> { self.add(o.neg()) }
    pub fn is_zero(&self) -> bool {
        self.terms.is_empty() && self.pi.map_or(true, |p| p.is_zero())
    }
    fn is_one(&self) -> bool { self.as_rat() == Some(Rat { n: 1, d: 1 }) }
    /// Floating-point value, for sign tests on exact forms.
    fn approx(&self) -> f64 {
        let terms: f64 = self.terms.iter()
            .map(|(rad, c)| (c.n as f64 / c.d as f64) * (*rad as f64).sqrt()).sum();
        terms + self.pi.map_or(0.0, |p| p.n as f64 / p.d as f64 * std::f64::consts::PI)
    }
    fn mul(self, o: Self) -> Option<Self> {
        if let (Some(a), true) = (self.pi, o.terms.len() <= 1 && o.pi.is_none()) {
            let coeff = o.terms.get(&1).copied().unwrap_or(Rat { n: 0, d: 1 });
            return Some(Self { terms: BTreeMap::new(), pi: Some(a.mul(coeff)?) });
        }
        if let (Some(b), true) = (o.pi, self.terms.len() <= 1 && self.pi.is_none()) {
            let coeff = self.terms.get(&1).copied().unwrap_or(Rat { n: 0, d: 1 });
            return Some(Self { terms: BTreeMap::new(), pi: Some(b.mul(coeff)?) });
        }
        if self.pi.is_some() || o.pi.is_some() { return None; }
        let mut acc = Exact::rat(Rat { n: 0, d: 1 });
        for (ka, va) in &self.terms {
            for (kb, vb) in &o.terms {
                let (sq, rad) = squarefree_part(ka.checked_mul(*kb)?);
                let coeff = va.mul(*vb)?.mul(Rat { n: sq, d: 1 })?;
                let mut t = BTreeMap::new(); t.insert(rad, coeff);
                acc = acc.add(Self { terms: t, pi: None })?;
            }
        }
        Some(acc)
    }
    fn div(self, o: Self) -> Option<Self> {
        if let (Some(a), Some(b)) = (self.pi, o.pi) {
            return Some(Exact::rat(Rat::new(a.n.checked_mul(b.d)?, a.d.checked_mul(b.n)?)?));
        }
        if o.pi.is_some() { return None; }
        if o.terms.len() == 1 {
            let (k, v) = o.terms.iter().next().unwrap();
            // 1/(v√k) = √k/(v·k)
            let inv_coeff = Rat::new(v.d, v.n.checked_mul(*k)?)?;
            let mut t = BTreeMap::new(); t.insert(*k, inv_coeff);
            return self.mul(Self { terms: t, pi: None });
        }
        if o.terms.len() == 2 {
            // conjugate rationalisation
            let conj = {
                let mut items: Vec<(i128, Rat)> = o.terms.iter().map(|(k, v)| (*k, *v)).collect();
                items[1].1 = items[1].1.neg();
                Self { terms: items.into_iter().collect(), pi: None }
            };
            let denom = o.clone().mul(conj.clone())?;
            if denom.terms.len() == 1 {
                let numer = self.mul(conj)?;
                return numer.div(denom);
            }
        }
        None
    }
    pub fn display(&self, mixed: bool) -> Option<String> {
        if let Some(p) = self.pi {
            if p.n == 0 { return Some("0".into()); }
            if p.d == 1 {
                return Some(if p.n == 1 { "π".into() } else if p.n == -1 { "-π".into() } else { format!("{}π", p.n) });
            }
            return Some(if p.n == 1 { format!("π/{}", p.d) } else if p.n == -1 { format!("-π/{}", p.d) } else { format!("{}π/{}", p.n, p.d) });
        }
        if self.terms.is_empty() { return Some("0".into()); }
        if self.terms.len() > 2 { return None; }
        // common denominator
        let mut den: i128 = 1;
        for v in self.terms.values() { den = den / gcd128(den, v.d) * v.d; if den.abs() >= 100 { return None; } }
        let mut parts: Vec<String> = Vec::new();
        for (rad, coeff) in &self.terms {
            let num = coeff.n * (den / coeff.d);
            if num.abs() >= 10000 { return None; }
            let term = if *rad == 1 {
                format!("{}", num.abs())
            } else if num.abs() == 1 {
                format!("√{}", rad)
            } else {
                format!("{}√{}", num.abs(), rad)
            };
            if parts.is_empty() {
                parts.push(if num < 0 { format!("-{}", term) } else { term });
            } else {
                parts.push(format!("{}{}", if num < 0 { "-" } else { "+" }, term));
            }
        }
        let numer = parts.concat();
        if den == 1 { return Some(numer); }
        if mixed && self.terms.len() == 1 && self.terms.contains_key(&1) {
            let r = self.terms[&1];
            let whole = r.n / r.d; let rem = (r.n % r.d).abs();
            if whole != 0 && rem != 0 {
                return Some(format!("{} {}/{}", whole, rem, r.d));
            }
        }
        if self.terms.len() > 1 { Some(format!("({})/{}", numer, den)) } else { Some(format!("{}/{}", numer, den)) }
    }
}
/// An exact complex value: rectangular components, each an [`Exact`].
/// This is what lets CMPLX results display as `5√3+5i` or `2∠45`
/// instead of decimals when the components are rational/surd/pi forms.
#[derive(Clone, Debug, PartialEq)]
pub struct ExactCx { pub re: Exact, pub im: Exact }
impl ExactCx {
    fn real(re: Exact) -> Self { Self { re, im: Exact::rat(Rat { n: 0, d: 1 }) } }
    fn is_zero(&self) -> bool { self.re.is_zero() && self.im.is_zero() }
    fn add(self, o: Self) -> Option<Self> {
        Some(Self { re: self.re.add(o.re)?, im: self.im.add(o.im)? })
    }
    fn neg(self) -> Self { Self { re: self.re.neg(), im: self.im.neg() } }
    fn sub(self, o: Self) -> Option<Self> { self.add(o.neg()) }
    fn mul(self, o: Self) -> Option<Self> {
        Some(Self {
            re: self.re.clone().mul(o.re.clone())?.sub(self.im.clone().mul(o.im.clone())?)?,
            im: self.re.mul(o.im)?.add(self.im.mul(o.re)?)?,
        })
    }
    fn conj(self) -> Self { Self { re: self.re, im: self.im.neg() } }
    fn div(self, o: Self) -> Option<Self> {
        if o.is_zero() { return None; }
        let denom = o.re.clone().mul(o.re.clone())?.add(o.im.clone().mul(o.im.clone())?)?;
        let numer = self.mul(o.conj())?;
        Some(Self { re: numer.re.div(denom.clone())?, im: numer.im.div(denom)? })
    }
    /// |z| as an exact form, when |z|² is rational (so |z| is a surd).
    fn abs_exact(&self) -> Option<Exact> {
        let sq = self.re.clone().mul(self.re.clone())?
            .add(self.im.clone().mul(self.im.clone())?)?;
        sqrt_rat(sq.as_rat()?)
    }
    /// Principal argument in degrees when it is a multiple of 15°,
    /// recognised by testing each candidate direction exactly:
    /// cross(z, direction) = 0 and dot(z, direction) > 0.
    fn arg_degrees(&self) -> Option<i64> {
        if self.is_zero() { return None; }
        for k in -11..=12i64 {
            let (sin, cos) = (sin_exact_deg(k)?, sin_exact_deg(k + 6)?);
            let cross = self.im.clone().mul(cos.clone())?
                .sub(self.re.clone().mul(sin.clone())?);
            let dot = self.re.clone().mul(cos)?.add(self.im.clone().mul(sin)?);
            if let (Some(cross), Some(dot)) = (cross, dot) {
                if cross.is_zero() && dot.approx() > 0.0 { return Some(k * 15); }
            }
        }
        None
    }
    /// Exact square root when the components come out as surds:
    /// √z = √((|z|+re)/2) + sign(im)·√((|z|−re)/2)·i.
    fn sqrt_exact(&self) -> Option<Self> {
        if self.im.is_zero() {
            if let Some(q) = self.re.as_rat() {
                if q.n >= 0 { return Some(Self::real(sqrt_rat(q)?)); }
                let im = sqrt_rat(Rat::new(-q.n, q.d)?)?;
                return Some(Self { re: Exact::rat(Rat { n: 0, d: 1 }), im });
            }
            return None;
        }
        let r = self.abs_exact()?;
        let half = Exact::rat(Rat::new(1, 2)?);
        let u = sqrt_rat(r.clone().add(self.re.clone())?.mul(half.clone())?.as_rat()?)?;
        let v = sqrt_rat(r.sub(self.re.clone())?.mul(half)?.as_rat()?)?;
        let v = if self.im.approx() < 0.0 { v.neg() } else { v };
        Some(Self { re: u, im: v })
    }
    /// Rectangular exact display, e.g. `5√3+5i`, `√2+√2i`, `2-i`,
    /// `(1/2)+(1/3)i` (a component with a fraction bar is bracketed
    /// so the text stays unambiguous).
    pub fn display_rect(&self, mixed: bool) -> Option<String> {
        let bracket = |text: String| {
            if text.contains('/') || text.contains(' ') { format!("({})", text) } else { text }
        };
        if self.im.is_zero() { return self.re.display(mixed); }
        let im_abs = if self.im.approx() < 0.0 { self.im.clone().neg() } else { self.im.clone() };
        let coeff = if im_abs.is_one() {
            String::new()
        } else {
            bracket(im_abs.display(mixed)?)
        };
        if self.re.is_zero() {
            let sign = if self.im.approx() < 0.0 { "-" } else { "" };
            return Some(format!("{}{}i", sign, coeff));
        }
        let sign = if self.im.approx() < 0.0 { "-" } else { "+" };
        Some(format!("{}{}{}i", bracket(self.re.display(mixed)?), sign, coeff))
    }
    /// Polar exact display `r∠θ` in the current angle unit, e.g.
    /// `2∠45` (Deg), `2∠(π/4)` (Rad), `2∠50` (Gra). Only when both
    /// the modulus is a surd form and θ is a multiple of 15°.
    pub fn display_polar(&self, angle: Angle, mixed: bool) -> Option<String> {
        let bracket = |text: String| {
            if text.contains('/') || text.contains(' ') { format!("({})", text) } else { text }
        };
        if self.is_zero() { return Some("0∠0".into()); }
        let r = bracket(self.abs_exact()?.display(mixed)?);
        let deg = self.arg_degrees()?;
        let theta = match angle {
            Angle::Deg => deg.to_string(),
            Angle::Rad => Exact { terms: BTreeMap::new(), pi: Some(Rat::new(deg as i128, 180)?) }
                .display(mixed)?,
            Angle::Gra => Exact::rat(Rat::new(deg as i128 * 10, 9)?).display(mixed)?,
        };
        Some(format!("{}∠{}", r, bracket(theta)))
    }
}

fn squarefree_part(mut n: i128) -> (i128, i128) {
    let mut sq: i128 = 1; let mut rad: i128 = 1; let mut p: i128 = 2;
    // Trial division is capped: a huge radicand (e.g. squaring
    // √(999999937)) keeps any large square factor inside `rad`,
    // which is still the correct value, just unsimplified, rather
    // than looping up to √n.
    while p <= 1_000_000 && p * p <= n {
        let mut count = 0;
        while n % p == 0 { n /= p; count += 1; }
        for _ in 0..count / 2 { sq *= p; }
        if count % 2 == 1 { rad *= p; }
        p += if p == 2 { 1 } else { 2 };
    }
    if n > 1 { rad *= n; }
    (sq, rad)
}

/// Try an exact evaluation of a plain expression (rational/surd/pi subset).
pub fn evaluate_exact(text: &str, angle: Angle) -> Option<Exact> {
    let v = evaluate_exact_complex(text, angle)?;
    if v.im.is_zero() { Some(v.re) } else { None }
}

/// Exact evaluation allowing complex values: `i`, polar input `r∠θ`,
/// `arg(`, `Conjg(`, `Abs(` and the ▶r∠θ / ▶a+bi commands (which do
/// not change the value). Anything outside the exact subset — a
/// variable, a transcendental of a non-special angle, a nested root —
/// returns None and the caller falls back to the decimal result.
pub fn evaluate_exact_complex(text: &str, angle: Angle) -> Option<ExactCx> {
    let (text, _) = split_conversion(text);
    let toks = tokenize(text).ok()?;
    let mut p = EP { toks, pos: 0, angle };
    let v = p.expr()?;
    if p.pos != p.toks.len() { return None; }
    Some(v)
}
struct EP { toks: Vec<Tok>, pos: usize, angle: Angle }
impl EP {
    fn peek(&self) -> Option<&Tok> { self.toks.get(self.pos) }
    fn eat(&mut self, c: char) -> bool { if self.peek() == Some(&Tok::Sym(c)) { self.pos += 1; true } else { false } }
    fn expr(&mut self) -> Option<ExactCx> {
        let first = self.mul()?;
        let mut v = self.angle_suffix(first)?;
        loop {
            if self.eat('+') { let t = self.mul()?; let t = self.angle_suffix(t)?; v = v.add(t)?; }
            else if self.eat('-') || self.eat('−') { let t = self.mul()?; let t = self.angle_suffix(t)?; v = v.sub(t)?; }
            else { break; }
        }
        Some(v)
    }
    /// DMS suffix on an exact term (`2°30°` = 5/2), degrees only;
    /// other angle units fall back to the decimal result.
    fn angle_suffix(&mut self, v: ExactCx) -> Option<ExactCx> {
        if !self.eat('°') { return Some(v); }
        if self.angle != Angle::Deg { return None; }
        let mut total = real_exact_part(v)?;
        let mut divisor: i128 = 60;
        loop {
            let is_part = matches!(self.peek(), Some(Tok::Num(..)))
                && self.toks.get(self.pos + 1) == Some(&Tok::Sym('°'));
            if !is_part { break; }
            let part = real_exact_part(self.atom()?)?;
            self.eat('°');
            let sign = if total.terms.get(&1).map_or(false, |r| r.n < 0) { -1 } else { 1 };
            total = total.add(part.mul(Exact::rat(Rat::new(sign, divisor)?))?)?;
            divisor *= 60;
        }
        Some(ExactCx::real(total))
    }
    fn mul(&mut self) -> Option<ExactCx> {
        let mut v = self.polar()?;
        loop {
            if self.eat('×') || self.eat('*') { v = v.mul(self.polar()?)?; }
            else if self.eat('÷') || self.eat('/') { v = v.div(self.polar()?)?; }
            else { break; }
        }
        Some(v)
    }
    /// ∠ at the device's priority 8, mirroring the numeric parser.
    fn polar(&mut self) -> Option<ExactCx> {
        let mut v = self.implicit()?;
        while self.eat('∠') {
            let magnitude = real_exact_part(v)?;
            let theta = real_exact_part(self.implicit()?)?;
            v = polar_exact(magnitude, theta, self.angle)?;
        }
        Some(v)
    }
    fn implicit(&mut self) -> Option<ExactCx> {
        let mut v = self.unary()?;
        while matches!(self.peek(), Some(Tok::Num(..)) | Some(Tok::Ident(_)) | Some(Tok::Sym('(')) | Some(Tok::Sym('√'))) {
            v = v.mul(self.unary()?)?;
        }
        Some(v)
    }
    fn unary(&mut self) -> Option<ExactCx> {
        if self.eat('-') || self.eat('−') { return Some(self.unary()?.neg()); }
        if self.eat('+') { return self.unary(); }
        self.power()
    }
    fn power(&mut self) -> Option<ExactCx> {
        let mut v = self.postfix()?;
        if self.eat('^') {
            let e = self.unary()?;
            let e = real_exact_part(e)?;
            if e.pi.is_some() || e.terms.len() > 1 { return None; }
            let r = e.as_rat()?;
            if r.d == 1 && r.n.abs() <= 12 {
                let mut acc = ExactCx::real(Exact::rat(Rat { n: 1, d: 1 }));
                for _ in 0..r.n.abs() { acc = acc.mul(v.clone())?; }
                v = if r.n < 0 {
                    ExactCx::real(Exact::rat(Rat { n: 1, d: 1 })).div(acc)?
                } else { acc };
            } else if r.n == 1 && r.d == 2 {
                v = v.sqrt_exact()?;
            } else if r.n == -1 && r.d == 2 {
                v = ExactCx::real(Exact::rat(Rat { n: 1, d: 1 })).div(v.sqrt_exact()?)?;
            } else { return None; }
        }
        Some(v)
    }
    fn postfix(&mut self) -> Option<ExactCx> {
        let mut v = self.atom()?;
        loop {
            if self.eat('²') { v = v.clone().mul(v)?; }
            else if self.eat('³') { v = v.clone().mul(v.clone())?.mul(v)?; }
            else if self.eat('!') {
                let r = real_exact_part(v)?.as_rat()?;
                if r.d != 1 { return None; }
                v = ExactCx::real(Exact::rat(Rat { n: factorial(r.n as f64).ok()? as i128, d: 1 }));
            } else if self.eat('%') {
                v = v.div(ExactCx::real(Exact::rat(Rat { n: 100, d: 1 })))?;
            } else if self.eat('⌊') {
                // Mixed fraction: 1⌊1/2 is 1 + 1/2 (sign on the whole).
                let num = real_exact_part(self.unary()?)?;
                let den = if self.eat('/') { real_exact_part(self.unary()?)? } else { Exact::rat(Rat { n: 1, d: 1 }) };
                let frac = num.div(den)?;
                let neg = v.re.terms.get(&1).map_or(false, |r| r.n < 0);
                v = if neg { v.sub(ExactCx::real(frac))? } else { v.add(ExactCx::real(frac))? };
            } else { break; }
        }
        Some(v)
    }
    fn arg_expr(&mut self) -> Option<ExactCx> {
        if !self.eat('(') { return None; }
        let v = self.expr()?;
        self.eat(')');
        Some(v)
    }
    fn atom(&mut self) -> Option<ExactCx> {
        match self.toks.get(self.pos).cloned()? {
            Tok::Num(_, exact, _) => {
                self.pos += 1;
                // decimal / recurring-decimal literal as exact rational
                Some(ExactCx::real(Exact::rat(exact?)))
            }
            Tok::Sym('(') => { self.pos += 1; let v = self.expr()?; self.eat(')'); Some(v) }
            Tok::Sym('√') => {
                self.pos += 1;
                self.arg_expr()?.sqrt_exact()
            }
            Tok::Ident(name) => {
                self.pos += 1;
                match name.as_str() {
                    "π" => Some(ExactCx::real(Exact { terms: BTreeMap::new(), pi: Some(Rat { n: 1, d: 1 }) })),
                    "i" => Some(ExactCx {
                        re: Exact::rat(Rat { n: 0, d: 1 }),
                        im: Exact::rat(Rat { n: 1, d: 1 }),
                    }),
                    "sin" | "cos" | "tan" => {
                        let arg = real_exact_part(self.arg_expr()?)?;
                        Some(ExactCx::real(exact_trig(&name, arg, self.angle)?))
                    }
                    "sin⁻¹" | "cos⁻¹" | "tan⁻¹" => {
                        let arg = real_exact_part(self.arg_expr()?)?;
                        Some(ExactCx::real(exact_inverse_trig(&name, arg, self.angle)?))
                    }
                    "Conjg" => Some(self.arg_expr()?.conj()),
                    "Abs" => Some(ExactCx::real(self.arg_expr()?.abs_exact()?)),
                    "arg" => {
                        let deg = self.arg_expr()?.arg_degrees()?;
                        let value = match self.angle {
                            Angle::Deg => Exact::rat(Rat { n: deg as i128, d: 1 }),
                            Angle::Rad => Exact {
                                terms: BTreeMap::new(),
                                pi: Some(Rat::new(deg as i128, 180)?),
                            },
                            Angle::Gra => Exact::rat(Rat::new(deg as i128 * 10, 9)?),
                        };
                        Some(ExactCx::real(value))
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }
}
/// The real exact part of a value that must not be complex.
fn real_exact_part(v: ExactCx) -> Option<Exact> {
    if v.im.is_zero() { Some(v.re) } else { None }
}
/// `r∠θ` exactly, when θ is a multiple of 15° in the current unit.
fn polar_exact(magnitude: Exact, theta: Exact, angle: Angle) -> Option<ExactCx> {
    // θ as a rational number of degrees.
    let deg = match (angle, theta.pi, theta.as_rat()) {
        (Angle::Deg, None, Some(r)) => r,
        (Angle::Rad, Some(p), _) if theta.terms.is_empty() => p.mul(Rat { n: 180, d: 1 })?,
        (Angle::Gra, None, Some(r)) => r.mul(Rat::new(9, 10)?)?,
        _ => return None,
    };
    // deg / 15 must be an integer.
    let k = Rat::new(deg.n, deg.d.checked_mul(15)?)?;
    if k.d != 1 { return None; }
    let k = (k.n as i64).rem_euclid(24);
    Some(ExactCx {
        re: magnitude.clone().mul(sin_exact_deg(k + 6)?)?,
        im: magnitude.mul(sin_exact_deg(k)?)?,
    })
}
fn sqrt_rat(q: Rat) -> Option<Exact> {
    if q.n < 0 { return None; }
    // sqrt(n/d) = sqrt(n*d)/d
    let (sq, rad) = squarefree_part(q.n.checked_mul(q.d)?);
    let coeff = Rat::new(sq, q.d)?;
    let mut t = BTreeMap::new(); t.insert(rad, coeff);
    Some(Exact { terms: t, pi: None })
}
fn exact_trig(name: &str, arg: Exact, angle: Angle) -> Option<Exact> {
    // multiples of 15 degrees (pi/12, or 50/3 grads)
    let deg: Rat = match (angle, &arg.pi, arg.as_rat()) {
        (Angle::Deg, None, Some(r)) => r,
        (Angle::Gra, None, Some(r)) => r.mul(Rat::new(9, 10)?)?,
        (Angle::Rad, Some(p), _) if arg.terms.is_empty() => p.mul(Rat { n: 180, d: 1 })?,
        _ => return None,
    };
    let k = Rat::new(deg.n, deg.d.checked_mul(15)?)?;
    if k.d != 1 { return None; }
    let k = (k.n as i64).rem_euclid(24);
    match name {
        "sin" => sin_exact_deg(k),
        "cos" => sin_exact_deg(k + 6),
        "tan" => sin_exact_deg(k)?.div(sin_exact_deg(k + 6)?),
        _ => None,
    }
}
/// Inverse trig of a special value, in the current angle unit:
/// asin(1/2) is 30 / pi/6 / 100/3, atan(√3) is 60 / pi/3 / 200/3.
/// Recognised by testing each multiple of 15° exactly.
fn exact_inverse_trig(name: &str, arg: Exact, angle: Angle) -> Option<Exact> {
    let (lo, hi) = match name {
        "sin⁻¹" | "tan⁻¹" => (-6i64, 6i64),
        _ => (0i64, 12i64), // cos⁻¹: 0..180
    };
    for k in lo..=hi {
        let value = match name {
            "sin⁻¹" => sin_exact_deg(k)?,
            "cos⁻¹" => sin_exact_deg(k + 6)?,
            _ => {
                if k == 6 || k == -6 { continue; }
                sin_exact_deg(k)?.div(sin_exact_deg(k + 6)?)?
            }
        };
        if value == arg {
            let deg = Rat { n: k as i128 * 15, d: 1 };
            return Some(match angle {
                Angle::Deg => Exact::rat(deg),
                Angle::Gra => Exact::rat(deg.mul(Rat::new(10, 9)?)?),
                Angle::Rad => Exact {
                    terms: BTreeMap::new(),
                    pi: Some(Rat::new(deg.n, 180)?),
                },
            });
        }
    }
    None
}
/// sin(k·15°) as a surd sum, for any integer k.
fn sin_exact_deg(k: i64) -> Option<Exact> {
    let s = |terms: &[(i128, i128, i128)]| -> Exact {
        let mut t = BTreeMap::new();
        for (rad, n, d) in terms { t.insert(*rad, Rat::new(*n, *d).unwrap()); }
        Exact { terms: t, pi: None }
    };
    Some(match k.rem_euclid(24) {
        0 | 12 => s(&[]),
        1 | 11 => s(&[(6, 1, 4), (2, -1, 4)]),
        2 | 10 => s(&[(1, 1, 2)]),
        3 | 9 => s(&[(2, 1, 2)]),
        4 | 8 => s(&[(3, 1, 2)]),
        5 | 7 => s(&[(6, 1, 4), (2, 1, 4)]),
        6 => s(&[(1, 1, 1)]),
        13 | 23 => s(&[(6, -1, 4), (2, 1, 4)]),
        14 | 22 => s(&[(1, -1, 2)]),
        15 | 21 => s(&[(2, -1, 2)]),
        16 | 20 => s(&[(3, -1, 2)]),
        17 | 19 => s(&[(6, -1, 4), (2, -1, 4)]),
        18 => s(&[(1, -1, 1)]),
        _ => return None,
    })
}

/// Format like the calculator: 10 significant digits, Norm1/Norm2/Fix/Sci.
/// Formatting rounds the 15-digit decimal value half-up; the float
/// path below remains only for values outside the decimal range
/// (which evaluation normally rejects before display).
pub fn format_value(v: f64, fix: Option<i32>, sci: Option<i32>, norm2: bool, eng: i32) -> String {
    match Decimal15::from_f64(v) {
        Ok(d) => d.format_display(fix, sci, norm2, eng),
        Err(_) => format_value_f64(v, fix, sci, norm2, eng),
    }
}
fn format_value_f64(v: f64, fix: Option<i32>, sci: Option<i32>, norm2: bool, eng: i32) -> String {
    if v == 0.0 { return match fix { Some(f) => format!("{:.*}", f as usize, 0.0), None => "0".into() }; }
    if let Some(f) = fix {
        if v.abs() >= 1e10 { return sci_format(v, 9); }
        return format!("{:.*}", f as usize, v);
    }
    if let Some(s) = sci {
        return sci_format(v, s as usize);
    }
    if eng != 0 {
        // First ENG press shows the engineering form (12.345×10^3);
        // each further press drops the exponent by 3, SHIFT+ENG
        // raises it by 3 from that form.
        let q = (v.abs().log10().floor() as i32).div_euclid(3);
        let steps = if eng > 0 { eng - 1 } else { eng };
        let exp = (q - steps) * 3;
        let mant = v / 10f64.powi(exp);
        return format!("{}×10^{}", trim_num(mant, 9), exp);
    }
    let a = v.abs();
    let use_sci = if norm2 { a >= 1e10 || a < 1e-9 } else { a >= 1e10 || a < 0.01 };
    if use_sci { return sci_format(v, 9); }
    trim_num(v, 10)
}
fn sci_format(v: f64, digits: usize) -> String {
    let exp = v.abs().log10().floor() as i32;
    let mant = v / 10f64.powi(exp);
    format!("{}×10^{}", trim_num(mant, digits + 1), exp)
}
pub fn trim_num(v: f64, sig: usize) -> String {
    if v == 0.0 { return "0".into(); }
    let decimals = {
        let int_digits = if v.abs() >= 1.0 { v.abs().log10().floor() as i32 + 1 } else { 0 };
        (sig as i32 - int_digits).max(0) as usize
    };
    let mut s = format!("{:.*}", decimals, v);
    if s.contains('.') {
        while s.ends_with('0') { s.pop(); }
        if s.ends_with('.') { s.pop(); }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recurring_literal_values() {
        let ctx_vars = |_: &str| Cx::r(0.0);
        let mats: [Vec<Vec<f64>>; 4] = Default::default();
        let vecs: [Vec<f64>; 4] = Default::default();
        let rng = Cell::new(RNG_SEED);
        let ctx = Ctx { angle: Angle::Deg, vars: &ctx_vars, complex: false, fix: None, matrices: &mats, vectors: &vecs, rng: &rng };
        assert!((evaluate("0.‾90", &ctx).unwrap().re - 10.0 / 11.0).abs() < 1e-15);
        assert!((evaluate("12.‾312", &ctx).unwrap().re - (12.0 + 312.0 / 999.0)).abs() < 1e-12);
        // period over 14 digits is terminating, exactly as typed
        let v = evaluate("0.‾123456789012345", &ctx).unwrap().re;
        assert!((v - 0.123456789012345).abs() < 1e-15);
        assert!(evaluate("0.‾", &ctx).is_err());
        assert!(evaluate("1.2.3", &ctx).is_err());
        // exact form of a recurring literal
        let exact = evaluate_exact("1.‾021+2.‾312", Angle::Deg).unwrap();
        assert_eq!(exact.as_rat(), Rat::new(1020, 999).unwrap().add(Rat::new(2310, 999).unwrap()));
    }

    #[test]
    fn recurring_format_cases() {
        assert_eq!(recurring_format(Rat::new(1, 7).unwrap()).unwrap(), "0.‾142857");
        assert_eq!(recurring_format(Rat::new(5, 6).unwrap()).unwrap(), "0.8‾3");
        assert_eq!(recurring_format(Rat::new(22, 7).unwrap()).unwrap(), "3.‾142857");
        assert_eq!(recurring_format(Rat::new(-1, 3).unwrap()).unwrap(), "-0.‾3");
        assert_eq!(recurring_format(Rat::new(10, 11).unwrap()).unwrap(), "0.‾90");
        assert_eq!(recurring_format(Rat::new(1, 2).unwrap()), None);
        assert_eq!(recurring_format(Rat::new(3, 1).unwrap()), None);
    }

    fn eval_cx(text: &str) -> Result<Cx, String> {
        let ctx_vars = |_: &str| Cx::r(0.0);
        let mats: [Vec<Vec<f64>>; 4] = Default::default();
        let vecs: [Vec<f64>; 4] = Default::default();
        let rng = Cell::new(RNG_SEED);
        let ctx = Ctx { angle: Angle::Deg, vars: &ctx_vars, complex: true, fix: None, matrices: &mats, vectors: &vecs, rng: &rng };
        evaluate(text, &ctx)
    }
    fn exact_rect(text: &str) -> Option<String> {
        evaluate_exact_complex(text, Angle::Deg).and_then(|v| v.display_rect(false))
    }
    fn exact_polar(text: &str, angle: Angle) -> Option<String> {
        evaluate_exact_complex(text, angle).and_then(|v| v.display_polar(angle, false))
    }

    #[test]
    fn ran_is_three_digit_thousandths() {
        let state = Cell::new(RNG_SEED);
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..2000 {
            let v = next_random(&state);
            assert!((0.0..=0.999).contains(&v), "{v}");
            assert_eq!(v, (v * 1000.0).round() / 1000.0, "not a thousandth: {v}");
            seen.insert((v * 1000.0).round() as i64);
        }
        // Near-uniform over the 1000 outcomes, not a short cycle.
        assert!(seen.len() > 800, "only {} distinct", seen.len());
        // A fresh state repeats the sequence exactly (reset semantics).
        let a = Cell::new(RNG_SEED);
        let b = Cell::new(RNG_SEED);
        for _ in 0..50 { assert_eq!(next_random(&a), next_random(&b)); }
    }

    #[test]
    fn ranint_range_and_errors() {
        let state = Cell::new(RNG_SEED);
        for _ in 0..500 {
            let v = random_int(&state, 1.0, 6.0).unwrap();
            assert!((1.0..=6.0).contains(&v) && v == v.trunc(), "{v}");
            let w = random_int(&state, -3.0, -1.0).unwrap();
            assert!((-3.0..=-1.0).contains(&w), "{w}");
        }
        assert_eq!(random_int(&state, 5.0, 5.0), Ok(5.0));
        assert_eq!(random_int(&state, 1.5, 6.0), Err("Argument ERROR".into()));
        assert_eq!(random_int(&state, 1.0, 6.5), Err("Argument ERROR".into()));
        assert_eq!(random_int(&state, 6.0, 1.0), Err("Math ERROR".into()));
        assert_eq!(random_int(&state, 0.0, 1e10 + 1.0), Err("Math ERROR".into()));
        assert_eq!(random_int(&state, -1e10, 1.0), Err("Math ERROR".into())); // span
        assert!(random_int(&state, -1e10, 0.0).is_ok());
        assert!(random_int(&state, 0.0, 1e10).is_ok());
    }

    #[test]
    fn cmplx_exact_rect_forms() {
        assert_eq!(exact_rect("2∠45").unwrap(), "√2+√2i");
        assert_eq!(exact_rect("10∠30").unwrap(), "5√3+5i");
        assert_eq!(exact_rect("(2+6i)÷(2i)").unwrap(), "3-i");
        assert_eq!(exact_rect("(1-i)^-1").unwrap(), "(1/2)+(1/2)i");
        assert_eq!(exact_rect("√(-4)").unwrap(), "2i");
        assert_eq!(exact_rect("√(3+4i)").unwrap(), "2+i");
        assert_eq!(exact_rect("√(2i)").unwrap(), "1+i");
        assert_eq!(exact_rect("(1+i)²").unwrap(), "2i");
        assert_eq!(exact_rect("Conjg(2+3i)").unwrap(), "2-3i");
        assert_eq!(exact_rect("Abs(3+4i)").unwrap(), "5");
        assert_eq!(exact_rect("Abs(1+i)").unwrap(), "√2");
        // No exact form: decimal fallback, not a wrong exact claim.
        assert_eq!(exact_rect("arg(2+3i)"), None);
        assert_eq!(exact_rect("2∠40"), None);
    }

    #[test]
    fn cmplx_exact_polar_and_arg_forms() {
        assert_eq!(exact_polar("√(2)+√(2)i", Angle::Deg).unwrap(), "2∠45");
        assert_eq!(exact_polar("1+√(3)i", Angle::Deg).unwrap(), "2∠60");
        assert_eq!(exact_polar("-1-i", Angle::Deg).unwrap(), "√2∠-135");
        assert_eq!(exact_polar("3+4i", Angle::Deg), None); // θ not special
        assert_eq!(exact_polar("1+i", Angle::Rad).unwrap(), "√2∠(π/4)");
        assert_eq!(exact_polar("1+i", Angle::Gra).unwrap(), "√2∠50");
        assert_eq!(exact_rect("arg(1+i)").unwrap(), "45");
        assert_eq!(exact_rect("arg(-1-i)").unwrap(), "-135");
        assert_eq!(exact_rect("arg(√(3)+i)").unwrap(), "30");
        assert_eq!(
            evaluate_exact_complex("arg(1+i)", Angle::Rad)
                .and_then(|v| v.display_rect(false)).unwrap(),
            "π/4"
        );
        assert_eq!(exact_polar("Conjg(√(2)+√(2)i)", Angle::Deg).unwrap(), "2∠-45");
        assert_eq!(exact_rect("arg(Conjg(1+i))").unwrap(), "-45");
        assert_eq!(exact_rect("Abs(2∠60)").unwrap(), "2");
        assert_eq!(exact_polar("(2∠30)²", Angle::Deg).unwrap(), "4∠60");
        // Polar input in grads / radians.
        assert_eq!(
            evaluate_exact_complex("2∠50", Angle::Gra)
                .and_then(|v| v.display_rect(false)).unwrap(),
            "√2+√2i"
        );
        assert_eq!(
            evaluate_exact_complex("2∠(π/4)", Angle::Rad)
                .and_then(|v| v.display_rect(false)).unwrap(),
            "√2+√2i"
        );
    }

    #[test]
    fn cmplx_numeric_precedence_and_guards() {
        // ∠ binds tighter than ×/÷: (2∠30)×(2∠30) = 4∠60.
        let v = eval_cx("2∠30×2∠30").unwrap();
        assert!((v.re - 2.0).abs() < 1e-12 && (v.im - 3.4641016151377544).abs() < 1e-12);
        let v = eval_cx("1÷2∠30").unwrap();
        assert!((v.re - 0.4330127018922193).abs() < 1e-12 && (v.im + 0.25).abs() < 1e-12);
        // Conversion commands do not change the value, only the form.
        assert_eq!(eval_cx("3+4i▶r∠θ").unwrap(), Cx::new(3.0, 4.0));
        assert!(eval_cx("(3+4i)▶r∠θ+1").is_err());
        // arg(0) is undefined; real-only functions reject complex input
        // instead of silently dropping the imaginary part.
        assert!(eval_cx("arg(0)").is_err());
        assert!(eval_cx("sin(i)").is_err());
        assert!(eval_cx("log(1+i)").is_err());
        assert!(eval_cx("(1+i)!").is_err());
        assert!(eval_cx("Conjg(1,2)").is_err());
        assert_eq!(eval_cx("Conjg(2-3i)").unwrap(), Cx::new(2.0, 3.0));
        assert!((eval_cx("arg(-i)").unwrap().re + 90.0).abs() < 1e-12);
    }

    fn dec_pair(text: &str) -> (String, String) {
        let (re, im) = eval_cx(text).unwrap().decimals().unwrap();
        (re.to_plain_string(), im.to_plain_string())
    }

    #[test]
    fn cmplx_decimal_pair_arithmetic() {
        // Exact decimal components, not float approximations:
        // (1+2i)(3+4i) = -5+10i, division and conjugate alike.
        assert_eq!(dec_pair("(1+2i)×(3+4i)"), ("-5".into(), "10".into()));
        assert_eq!(dec_pair("(1+2i)÷(3+4i)"), ("0.44".into(), "0.08".into()));
        assert_eq!(dec_pair("(2+6i)÷(2i)"), ("3".into(), "-1".into()));
        assert_eq!(dec_pair("1÷(3+4i)"), ("0.12".into(), "-0.16".into()));
        assert_eq!(dec_pair("Conjg(0.1+0.2i)"), ("0.1".into(), "-0.2".into()));
        assert_eq!(dec_pair("(0.1+0.2i)+(0.2+0.1i)"), ("0.3".into(), "0.3".into()));
        assert_eq!(dec_pair("(0.3+0.3i)-(0.1+0.2i)"), ("0.2".into(), "0.1".into()));
        // 15 digits per component through a division.
        assert_eq!(dec_pair("(1+i)÷3"),
            ("0.333333333333333".into(), "0.333333333333333".into()));
        // Scaled division: c²+d² would overflow unscaled, the
        // quotient is in range and exact.
        assert_eq!(dec_pair("(3E60+4E60i)÷(1E60)"), ("3".into(), "4".into()));
        assert_eq!(dec_pair("1÷(3E-60+4E-60i)").0, format!("12{}", "0".repeat(58)));
        assert!(eval_cx("1÷(0i)").is_err());
        assert!(eval_cx("(1E99+1E99i)×10").is_err());
        // A tiny component is kept, not thresholded away.
        assert_eq!(dec_pair("1+1E-13i"), ("1".into(), "0.0000000000001".into()));
    }

    #[test]
    fn cmplx_decimal_abs_arg_polar() {
        // Abs is decimal-exact where the components allow it,
        // including magnitudes whose squares would overflow.
        let abs = |t: &str| eval_cx(t).unwrap().abs_decimal().unwrap().to_plain_string();
        assert_eq!(abs("3+4i"), "5");
        assert_eq!(abs("1+i"), "1.4142135623731");
        assert_eq!(abs("3E60+4E60i"), format!("5{}", "0".repeat(60)));
        assert_eq!(eval_cx("Abs(3+4i)").unwrap().decimal().unwrap().to_plain_string(), "5");
        // arg is atan2 (transcendental), rounded to 15 digits.
        assert_eq!(eval_cx("arg(3+4i)").unwrap().decimal().unwrap().to_plain_string(),
            "53.130102354156");
        assert_eq!(eval_cx("arg(-1)").unwrap().decimal().unwrap().to_plain_string(), "180");
        // Polar input stores decimal components; quadrant angles
        // are exact, and r∠θ round-trips back to a+bi.
        assert_eq!(dec_pair("2∠90"), ("0".into(), "2".into()));
        assert_eq!(dec_pair("2∠180"), ("-2".into(), "0".into()));
        assert_eq!(dec_pair("2∠30"), ("1.73205080756888".into(), "1".into()));
        assert_eq!(dec_pair("5∠53.130102354156"), ("3".into(), "4".into()));
        assert_eq!(dec_pair("Rec(2,30)"), ("1.73205080756888".into(), "1".into()));
        let pol = eval_cx("Pol(3,4)").unwrap().decimals().unwrap();
        assert_eq!(pol.0.to_plain_string(), "5");
        assert_eq!(pol.1.to_plain_string(), "53.130102354156");
    }

    #[test]
    fn cmplx_integer_powers_and_sqrt_decimal() {
        assert_eq!(dec_pair("(1+i)^10"), ("0".into(), "32".into()));
        assert_eq!(dec_pair("(1+i)^-2"), ("0".into(), "-0.5".into()));
        assert_eq!(dec_pair("(1-i)^-1"), ("0.5".into(), "0.5".into()));
        assert_eq!(dec_pair("i^10000000000"), ("1".into(), "0".into()));
        assert_eq!(dec_pair("(3+4i)^(1÷2)"), ("2".into(), "1".into()));
        assert_eq!(dec_pair("√(3+4i)"), ("2".into(), "1".into()));
        assert_eq!(dec_pair("√(-4)"), ("0".into(), "2".into()));
        assert_eq!(dec_pair("√(2i)"), ("1".into(), "1".into()));
        assert_eq!(dec_pair("2√[3+4i]"), ("2".into(), "1".into()));
        assert!(eval_cx("0^-1").is_err());
        assert!(eval_cx("(1E60+1E60i)^2").is_err());
        // Negative exponent overflow of the positive power
        // underflows to zero instead of erroring.
        assert_eq!(dec_pair("(1E60+1E60i)^-2"), ("0".into(), "0".into()));
    }

    #[test]
    fn cmplx_transcendental_restrictions() {
        // Manual audit: no transcendental of a complex argument.
        for text in [
            "sin(i)", "cos(1+i)", "tan(i)", "sin⁻¹(i)", "sinh(i)",
            "log(i)", "ln(1+i)", "ln(-1)", "log_[2](i)", "e^i",
            "10^i", "2^i", "i^i", "(1+i)^(1÷3)", "(1+i)^0.3",
            "∛(1+i)", "3√[1+i]", "Int(1+i)", "Rnd(1+i)",
            "GCD(1+i,2)", "Pol(1+i,2)", "Rec(2,i)", "(1+i)!",
            "2∠i", "(1+i)°",
        ] {
            assert!(eval_cx(text).is_err(), "{text} must be Math ERROR");
        }
        // Real functions of real arguments still work inside
        // CMPLX expressions, and Abs/arg/Conjg/√ accept complex.
        assert_eq!(dec_pair("sin(30)+cos(60)i"), ("0.5".into(), "0.5".into()));
        assert_eq!(dec_pair("log(100)+i"), ("2".into(), "1".into()));
    }

    #[test]
    fn cmplx_ans_chaining_precision() {
        // Ans carries the stored 15-digit pair: ((1+i)/3)*3 is
        // 0.999999999999999 per component, not the displayed 1,
        // and subtracting 1+i exposes the stored digits exactly.
        let ans = eval_cx("(1+i)÷3").unwrap();
        let ctx_vars = |name: &str| if name == "Ans" { ans } else { Cx::r(0.0) };
        let mats: [Vec<Vec<f64>>; 4] = Default::default();
        let vecs: [Vec<f64>; 4] = Default::default();
        let rng = Cell::new(RNG_SEED);
        let ctx = Ctx { angle: Angle::Deg, vars: &ctx_vars, complex: true, fix: None, matrices: &mats, vectors: &vecs, rng: &rng };
        let (re, im) = evaluate("Ans×3-(1+i)", &ctx).unwrap().decimals().unwrap();
        assert_eq!(re.to_plain_string(), "-0.000000000000001");
        assert_eq!(im.to_plain_string(), "-0.000000000000001");
        // Conjugate chaining: z + Conjg(z) is exactly 2·Re(z).
        let (re, im) = evaluate("Ans+Conjg(Ans)", &ctx).unwrap().decimals().unwrap();
        assert_eq!(re.to_plain_string(), "0.666666666666666");
        assert_eq!(im.to_plain_string(), "0");
    }

    #[test]
    fn decimal15_precision_integration() {
        // Display is 10 digits; the stored Ans value is 15.
        let dec = |s: &str| eval_cx(s).unwrap().decimal().unwrap().to_plain_string();
        assert_eq!(dec("0.1+0.2"), "0.3");
        assert_eq!(dec("0.1+0.2-0.3"), "0");
        assert_eq!(dec("1÷3"), "0.333333333333333");
        assert_eq!(dec("2÷3"), "0.666666666666667");
        assert_eq!(dec("123456789012345+1"), "123456789012346");
        assert_eq!(dec("999999999999999+1"), "1000000000000000");
        assert_eq!(dec("999999999999999×9"), "8999999999999990");
        assert_eq!(dec("1E99×9"), "9" .to_string() + &"0".repeat(99));
        assert_eq!(dec("1E-99÷10"), "0");
        assert_eq!(dec("√(2)"), "1.4142135623731");
        assert_eq!(dec("20!"), "2432902008176640000");
        assert!(eval_cx("1E99×10").is_err());
        assert!(eval_cx("1E100").is_err());
        assert!(eval_cx("10^100").is_err());
        assert_eq!(dec("2^-1000"), "0");
        // Formatting rounds half-up from the 15-digit value.
        assert_eq!(format_value(2.675, Some(2), None, false, 0), "2.68");
        assert_eq!(format_value(0.666666666666667, None, None, false, 0), "0.6666666667");
    }

    #[test]
    fn prime_factorisation_cases() {
        assert_eq!(prime_factorisation(1014), "2×3×13²");
        assert_eq!(prime_factorisation(4104676), "2²×(1026169)");
        assert_eq!(prime_factorisation(360), "2³×3²×5");
        assert_eq!(prime_factorisation(2u64.pow(33)), "2³³");
        assert_eq!(prime_factorisation(997), "997");
        assert_eq!(prime_factorisation(991 * 991), "991²");
        assert_eq!(prime_factorisation(1013), "(1013)");
        assert_eq!(prime_factorisation(1), "1");
    }
}
