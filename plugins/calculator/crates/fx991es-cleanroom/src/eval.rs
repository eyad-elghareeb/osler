use std::cell::Cell;
use std::collections::BTreeMap;

use crate::decimal::Decimal15;
use crate::mathio::{GROUP_CLOSE, GROUP_OPEN};

/// A scalar value. `re`/`im` remain the working representation for
/// transcendental functions, while `dec`/`dec_im` carry the exact
/// 15-digit decimal components (literals, Ans and variables, and
/// every + - \u{d7} \u{f7} result, real or complex), so chained
/// calculations keep all 15 internal digits instead of the binary
/// float's approximation of them. A component is None only outside
/// the \u{b1}99 exponent range. Before this, a genuinely complex
/// value dropped to f64 entirely: (0.1+0.2i)+(0.2-0.1i) stored
/// 0.30000000000000004+0.1i and Ans chaining amplified the dust.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cx { pub re: f64, pub im: f64, pub dec: Option<Decimal15>, pub dec_im: Option<Decimal15> }
impl Cx {
    pub fn r(re: f64) -> Self {
        let dec = Decimal15::from_f64(re).ok();
        Self { re, im: 0.0, dec, dec_im: dec.map(|_| Decimal15::zero()) }
    }
    pub fn new(re: f64, im: f64) -> Self {
        Self { re, im,
               dec: Decimal15::from_f64(re).ok(),
               dec_im: Decimal15::from_f64(im).ok() }
    }
    pub fn from_decimal(dec: Decimal15) -> Self {
        Self { re: dec.to_f64(), im: 0.0, dec: Some(dec), dec_im: Some(Decimal15::zero()) }
    }
    pub fn from_decimals(re: Decimal15, im: Decimal15) -> Self {
        Self { re: re.to_f64(), im: im.to_f64(), dec: Some(re), dec_im: Some(im) }
    }
    /// The 15-digit decimal value of a real scalar, if it has one.
    pub fn decimal(self) -> Option<Decimal15> {
        if self.im != 0.0 { return None; }
        self.dec.or_else(|| Decimal15::from_f64(self.re).ok())
    }
    /// Both 15-digit decimal components, if the value has them.
    pub fn decimals(self) -> Option<(Decimal15, Decimal15)> {
        match (self.dec, self.dec_im) {
            (Some(re), Some(im)) => Some((re, im)),
            _ => match (Decimal15::from_f64(self.re), Decimal15::from_f64(self.im)) {
                (Ok(re), Ok(im)) => Some((re, im)),
                _ => None,
            },
        }
    }
    fn add(self, o: Self) -> Self { Self::new(self.re + o.re, self.im + o.im) }
    fn sub(self, o: Self) -> Self { Self::new(self.re - o.re, self.im - o.im) }
    fn mul(self, o: Self) -> Self { Self::new(self.re*o.re - self.im*o.im, self.re*o.im + self.im*o.re) }
    fn div(self, o: Self) -> Self { let d = o.re*o.re + o.im*o.im; Self::new((self.re*o.re + self.im*o.im)/d, (self.im*o.re - self.re*o.im)/d) }
    /// Decimal complex arithmetic: each component rounds once to
    /// 15 digits per operation, as the BCD device does. Overflow
    /// of either component is a Math ERROR, not a float infinity.
    fn try_add(self, o: Self) -> Result<Self, String> {
        match (self.decimals(), o.decimals()) {
            (Some((a, b)), Some((c, d))) =>
                Ok(Self::from_decimals(a.add(c)?, b.add(d)?)),
            _ => Ok(self.add(o)),
        }
    }
    fn try_sub(self, o: Self) -> Result<Self, String> {
        match (self.decimals(), o.decimals()) {
            (Some((a, b)), Some((c, d))) =>
                Ok(Self::from_decimals(a.sub(c)?, b.sub(d)?)),
            _ => Ok(self.sub(o)),
        }
    }
    fn try_mul(self, o: Self) -> Result<Self, String> {
        match (self.decimals(), o.decimals()) {
            (Some((a, b)), Some((c, d))) => Ok(Self::from_decimals(
                a.mul(c)?.sub(b.mul(d)?)?,
                a.mul(d)?.add(b.mul(c)?)?,
            )),
            _ => Ok(self.mul(o)),
        }
    }
    fn try_div(self, o: Self) -> Result<Self, String> {
        match (self.decimals(), o.decimals()) {
            (Some((a, b)), Some((c, d))) => {
                let denom = c.mul(c)?.add(d.mul(d)?)?;
                if denom.is_zero() { return Err("Math ERROR".into()); }
                Ok(Self::from_decimals(
                    a.mul(c)?.add(b.mul(d)?)?.div(denom)?,
                    b.mul(c)?.sub(a.mul(d)?)?.div(denom)?,
                ))
            }
            _ => Ok(self.div(o)),
        }
    }
    /// |z| in decimal: sqrt(re\u{b2}+im\u{b2}) with the exact integer
    /// square root, so Abs(3+4i) is stored as exactly 5 and
    /// Abs(1+i) as 1.4142135623731 (15 digits), not a float.
    pub fn abs_decimal(self) -> Option<Decimal15> {
        let (re, im) = self.decimals()?;
        re.mul(re).ok()?.add(im.mul(im).ok()?).ok()?.sqrt().ok()
    }
    /// Principal square root in decimal components:
    /// u=sqrt((|z|+re)/2), v=sign(im)\u{b7}sqrt((|z|-re)/2).
    fn sqrt_decimal(self) -> Option<Self> {
        let (re, im) = self.decimals()?;
        if im.is_zero() {
            return if re.is_negative() {
                Some(Self::from_decimals(Decimal15::zero(), re.neg().sqrt().ok()?))
            } else {
                Some(Self::from_decimal(re.sqrt().ok()?))
            };
        }
        let r = self.abs_decimal()?;
        let two = Decimal15::from_i128(2).ok()?;
        let u = r.add(re).ok()?.div(two).ok()?.sqrt().ok()?;
        let v = r.sub(re).ok()?.div(two).ok()?.sqrt().ok()?;
        let v = if im.is_negative() { v.neg() } else { v };
        Some(Self::from_decimals(u, v))
    }
    pub(crate) fn neg(self) -> Self {
        Self { re: -self.re, im: if self.im == 0.0 { 0.0 } else { -self.im },
               dec: self.dec.map(|d| d.neg()),
               dec_im: self.dec_im.map(|d| d.neg()) }
    }
    pub fn conj(self) -> Self {
        Self { re: self.re, im: if self.im == 0.0 { 0.0 } else { -self.im },
               dec: self.dec, dec_im: self.dec_im.map(|d| d.neg()) }
    }
    pub fn abs(self) -> f64 { self.re.hypot(self.im) }
    fn arg(self) -> f64 { if self.im == 0.0 && self.re < 0.0 { std::f64::consts::PI } else { self.im.atan2(self.re) } }
    fn pow(self, o: Self) -> Self {
        if o.im == 0.0 && o.re == o.re.trunc() && o.re.abs() <= 1000.0 {
            let n = o.re as i32;
            if n >= 0 { let mut a = Cx::r(1.0); for _ in 0..n { a = a.mul(self); } return a; }
            let mut a = Cx::r(1.0); for _ in 0..-n { a = a.mul(self); } return Cx::r(1.0).div(a);
        }
        if self.im == 0.0 && o.im == 0.0 && self.re >= 0.0 {
            // A base near 1 raised to a huge power goes
            // through the exact decimal offset:
            // (1+10^-12)^(10^12) is e on the device, not
            // 2.718523496 (the f64 base's error amplified).
            if let Some(ln) = ln_near_one(self) {
                if o.re.abs() > 1.0 { return Cx::r((o.re * ln).exp()); }
            }
            return Cx::r(self.re.powf(o.re));
        }
        let r = self.abs(); let t = self.arg();
        let lr = Cx::new(r.ln(), t).mul(o);
        let m = lr.re.exp(); Cx::new(m * lr.im.cos(), m * lr.im.sin())
    }
    fn sqrt(self) -> Self { self.sqrt_decimal().unwrap_or_else(|| self.pow(Cx::r(0.5))) }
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
        if v.im.abs() > 1e-12 { return Err("Math ERROR".into()); }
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
                Value::Scalar(if sign > 0.0 { a.try_add(b)? } else { a.try_sub(b)? })
                    .check_range()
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
                return Value::Scalar(a.try_mul(*b)?).check_range();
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
                Value::Scalar(a.try_div(*b)?).check_range()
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
                // Integer powers of a real base are decimal, so
                // 10^100 overflows and 2^-1000 underflows to zero
                // exactly as the exponent range dictates.
                if let (Some(base), Some(exp)) = (a.decimal(), e.decimal()) {
                    let n = exp.to_f64();
                    if n == n.trunc() && n.abs() <= 1000.0 {
                        return Ok(Value::Scalar(Cx::from_decimal(base.pow_int(n as i32)?)));
                    }
                }
                // Integer powers of a complex base by squaring in
                // decimal components, so (1+i)^10 is exactly 32i
                // stored, not 32.00000000000001i dust.
                if e.im == 0.0 && e.re == e.re.trunc() && e.re.abs() <= 1000.0
                    && a.decimals().is_some() {
                    let n = e.re as i32;
                    if n == 0 {
                        if a.abs() == 0.0 { return Err("Math ERROR".into()); }
                        return Ok(Value::Scalar(Cx::r(1.0)));
                    }
                    let mut result = Cx::r(1.0);
                    let mut base = a;
                    let mut k = n.unsigned_abs();
                    while k > 0 {
                        if k & 1 == 1 { result = result.try_mul(base)?; }
                        k >>= 1;
                        if k > 0 { base = base.try_mul(base)?; }
                    }
                    if n < 0 { result = Cx::r(1.0).try_div(result)?; }
                    return Ok(Value::Scalar(result)).and_then(|v| v.check_range());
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

/// Elements as 15-digit decimals, when every element is in range.
/// Matrix/vector storage is still f64 (see the audit note in the
/// lane report), but from_f64 recovers the 15 significant digits
/// the element was entered/stored with, so operations below round
/// like the BCD device instead of accumulating binary dust.
fn dec_matrix(m: &[Vec<f64>]) -> Option<Vec<Vec<Decimal15>>> {
    m.iter().map(|r| r.iter().map(|x| Decimal15::from_f64(*x).ok()).collect()).collect()
}

/// Determinant of a decimal matrix up to 3x3 by cofactor expansion
/// (the device's matrix size). Exact for integer elements within
/// 15 digits: det of a singular matrix is exactly zero with no
/// epsilon snap, and a legitimate tiny determinant such as
/// diag(1,1,1e-13) = 1e-13 survives instead of being snapped to
/// zero by the old 1e-12 relative threshold.
fn dec_det(a: &[Vec<Decimal15>]) -> Result<Decimal15, String> {
    let z = Decimal15::zero();
    match a.len() {
        1 => Ok(a[0][0]),
        2 => a[0][0].mul(a[1][1])?.sub(a[0][1].mul(a[1][0])?),
        3 => {
            let minor = |r: usize, c: usize| -> Result<Decimal15, String> {
                let rows: Vec<usize> = (0..3).filter(|&i| i != r).collect();
                let cols: Vec<usize> = (0..3).filter(|&j| j != c).collect();
                a[rows[0]][cols[0]].mul(a[rows[1]][cols[1]])?
                    .sub(a[rows[0]][cols[1]].mul(a[rows[1]][cols[0]])?)
            };
            let mut total = z;
            for c in 0..3 {
                let term = a[0][c].mul(minor(0, c)?)?;
                total = if c % 2 == 0 { total.add(term)? } else { total.sub(term)? };
            }
            Ok(total)
        }
        _ => Err("Dimension ERROR".into()),
    }
}

/// Row-echelon (Ref) / reduced row-echelon (Rref) form by
/// Gauss-Jordan elimination; entries
/// within 1e-12 of zero snap to 0.
pub fn matrix_ref(m: &[Vec<f64>], reduced: bool) -> Vec<Vec<f64>> {
    let rows = m.len();
    let cols = m.first().map_or(0, |r| r.len());
    let mut a = m.to_vec();
    let mut pivot_row = 0;
    for col in 0..cols {
        if pivot_row >= rows { break; }
        // First nonzero pivot (no magnitude swap): Ref of
        // [[1,2],[3,4]] keeps its first row, [1 2; 0 1].
        let mut best = pivot_row;
        while best < rows && a[best][col].abs() < 1e-12 { best += 1; }
        if best >= rows { continue; }
        a.swap(pivot_row, best);
        let piv = a[pivot_row][col];
        for v in &mut a[pivot_row] { *v /= piv; }
        let pivot = a[pivot_row].clone();
        for r in 0..rows {
            if r == pivot_row || (!reduced && r < pivot_row) { continue; }
            let factor = a[r][col];
            if factor != 0.0 {
                for c in 0..cols { a[r][c] -= factor * pivot[c]; }
            }
        }
        pivot_row += 1;
    }
    for row in &mut a {
        for v in row.iter_mut() {
            if v.abs() < 1e-12 { *v = 0.0; }
        }
    }
    a
}
pub fn matrix_det(m: &[Vec<f64>]) -> Result<f64, String> {
    let n = m.len();
    if n == 0 || m.iter().any(|r| r.len() != n) { return Err("Dimension ERROR".into()); }
    if n <= 3 {
        if let Some(a) = dec_matrix(m) {
            return Ok(dec_det(&a)?.to_f64());
        }
    }
    // Larger than the device ever builds: float elimination.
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
    Ok(det)
}

/// Inverse up to 3x3 as adjugate/determinant in decimal, so
/// MatA^-1 elements are the correctly rounded 15-digit values
/// and singularity is exact (det == 0), not an epsilon judgement
/// that also rejected legitimately small pivots.
pub fn matrix_inverse(m: &[Vec<f64>]) -> Result<Vec<Vec<f64>>, String> {
    let n = m.len();
    if n == 0 || m.iter().any(|r| r.len() != n) { return Err("Dimension ERROR".into()); }
    if n <= 3 {
        if let Some(a) = dec_matrix(m) {
            let det = dec_det(&a)?;
            if det.is_zero() { return Err("Math ERROR".into()); }
            let mut out = vec![vec![0.0; n]; n];
            for i in 0..n {
                for j in 0..n {
                    // Cofactor of (j, i): the adjugate is transposed.
                    let rows: Vec<usize> = (0..n).filter(|&r| r != j).collect();
                    let cols: Vec<usize> = (0..n).filter(|&c| c != i).collect();
                    let minor = match rows.len() {
                        0 => Decimal15::one(),
                        1 => a[rows[0]][cols[0]],
                        _ => a[rows[0]][cols[0]].mul(a[rows[1]][cols[1]])?
                            .sub(a[rows[0]][cols[1]].mul(a[rows[1]][cols[0]])?)?,
                    };
                    let cofactor = if (i + j) % 2 == 0 { minor } else { minor.neg() };
                    out[i][j] = cofactor.div(det)?.to_f64();
                }
            }
            return Ok(out);
        }
    }
    // Larger than the device ever builds: float Gauss-Jordan.
    let mut a: Vec<Vec<f64>> = m.iter().enumerate().map(|(i, r)| {
        let mut row = r.clone();
        row.extend((0..n).map(|j| if i == j { 1.0 } else { 0.0 }));
        row
    }).collect();
    for col in 0..n {
        let piv = (col..n).max_by(|&x, &y| a[x][col].abs().partial_cmp(&a[y][col].abs()).unwrap()).unwrap();
        if a[piv][col] == 0.0 { return Err("Math ERROR".into()); }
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
    // A literal `)` immediately followed by a digit is a Syntax
    // ERROR on the device (`sin(30)2`, `(1+2)3`, and a template
    // opened at a fraction slot's start leaving `sin(30)1/2`);
    // implicit multiplication needs a factor, not a digit, after
    // a closed template. Structural grouping (GROUP_CLOSE) is
    // not a literal `)`, so `(1/2)3` from an exited fraction
    // stays valid. Black-box verified.
    {
        let chars: Vec<char> = s.chars().collect();
        if chars.windows(2).any(|w| w[0] == ')' && w[1].is_ascii_digit()) {
            return Err("Syntax ERROR".into());
        }
    }
    // Structural template grouping (mathio::GROUP_OPEN/CLOSE) is a
    // parenthesis for evaluation; only the renderer treats it
    // differently from a typed bracket.
    let chars: Vec<char> = s.chars().map(|c| match c {
        GROUP_OPEN => '(',
        GROUP_CLOSE => ')',
        // DMS minute/second marks are sexagesimal separators
        // like the degree mark.
        '′' | '″' => '°',
        c => c,
    }).collect();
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
            // `9E2` is scientific notation, but `9E+2` / `9E-2`
            // are 9\u{d7}E\u{b1}2 with E the variable (black-box);
            // a signed exponent only follows a decimal point,
            // as in the generated `1.000\u{2026}E-99` form.
            if period.is_none() && i < chars.len() && chars[i] == 'E'
                && (chars.get(i + 1).map_or(false, |c| c.is_ascii_digit())
                    || (!frac_part.is_empty()
                        && chars.get(i + 1) == Some(&'-')
                        && chars.get(i + 2).map_or(false, |c| c.is_ascii_digit())))
            {
                i += 1;
                let mut sign = 1i32;
                if i < chars.len() && chars[i] == '-' {
                    sign = -1;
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
            if ["sin", "cos", "tan", "sinh", "cosh", "tanh"]
                .iter()
                .any(|n| chars[start..i].iter().collect::<String>().ends_with(n))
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
            let mut total = v.scalar()?.re;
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
            let x = v.scalar()?.re;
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
            if self.eat_sym('×') || self.eat_sym('\u{E051}') || self.eat_sym('*') { v = v.mul(self.polar()?)?; }
            else if self.eat_sym('÷') || self.eat_sym('/') { v = v.div(self.polar()?)?; }
            else if self.eat_sym('\u{E040}') {
                // \u{f7}R remainder division: quotient in an
                // expression, Q=/R= standalone (state layer);
                // a negative operand is ordinary division
                // (-5\u{f7}R2 is -5/2, black-box).
                let b = self.polar()?;
                let (a, b) = (v.scalar()?, b.scalar()?);
                if a.im != 0.0 || b.im != 0.0 || b.re == 0.0 {
                    return Err("Math ERROR".into());
                }
                v = if a.re < 0.0 || b.re < 0.0 {
                    Value::Scalar(a.try_div(b)?)
                } else {
                    let q = match (a.decimal(), b.decimal()) {
                        (Some(x), Some(y)) => x.div(y).map(|d| d.trunc_int().to_f64())
                            .unwrap_or_else(|_| (a.re / b.re).trunc()),
                        _ => (a.re / b.re).trunc(),
                    };
                    Value::Scalar(Cx::r(q))
                };
            }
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
                let m = real_scalar(&v)?;
                let a = self.ctx.angle.to_rad(real_scalar(&self.implicit()?)?);
                v = Value::Scalar(snap_polar(m * a.cos(), m * a.sin(), m));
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
                // `2i30` is a Syntax ERROR: the imaginary unit
                // cannot take a following number as a factor.
                if self.pos > 0
                    && self.toks.get(self.pos - 1) == Some(&Tok::Ident("i".into()))
                    && matches!(self.peek(), Some(Tok::Num(..)))
                {
                    return Err("Syntax ERROR".into());
                }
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
        let (mut v, power_postfix) = self.postfix()?;
        // Index-first root template: 3√[27] is the cube root of 27.
        if self.peek() == Some(&Tok::Sym('√'))
            && self.toks.get(self.pos + 1) == Some(&Tok::Sym('['))
        {
            self.pos += 2;
            let radicand = self.expr()?;
            self.eat_sym(']');
            let index_c = v.scalar()?;
            let index = index_c.re;
            if index == 0.0 { return Err("Math ERROR".into()); }
            let base = radicand.scalar()?;
            if index_c.im != 0.0 || base.im != 0.0 {
                // A complex index/radicand is a Math ERROR (3√(8i)).
                return Err("Math ERROR".into());
            }
            if base.re < 0.0 {
                if !self.ctx.complex {
                    // COMP: an odd-denominator root of a
                    // negative radicand is real and signed
                    // (3√[-8] = -2, measured black-box); an
                    // even-denominator index is a Math ERROR.
                    return match odd_denominator_root(-base.re, 1.0 / index) {
                        Some(v) => Ok(Value::Scalar(Cx::r(v))),
                        None => Err("Math ERROR".into()),
                    };
                }
                // CMPLX: odd integer roots of negatives are real
                // (3√-27 = -3); an even or fractional index is a
                // Math ERROR. Both measured black-box.
                if index == index.trunc() && (index as i64) % 2 != 0 {
                    return Ok(Value::Scalar(Cx::r(-(-base.re).powf(1.0 / index))));
                }
                return Err("Math ERROR".into());
            }
            return Ok(Value::Scalar(base.pow(Cx::r(1.0 / index))));
        }
        if self.peek() == Some(&Tok::Sym('^')) && power_postfix {
            // `2²^3` is a Syntax ERROR on the device: a power
            // postfix cannot take a ^ template on top.
            return Err("Syntax ERROR".into());
        }
        if self.eat_sym('^') {
            let e = self.unary()?;
            if let (Value::Scalar(b), Value::Scalar(x)) = (&v, &e) {
                if b.re == 0.0 && b.im == 0.0 && x.re == 0.0 && x.im == 0.0 {
                    return Err("Math ERROR".into()); // 0^0
                }
                if b.im == 0.0 && b.re < 0.0
                    && x.im == 0.0 && x.re != x.re.trunc()
                {
                    // (-8)^(1/3) = -2 and (-8)^(2/3) = 4 on
                    // the device: a fractional power of a
                    // negative base is signed by the
                    // numerator's parity when the exponent's
                    // denominator is odd, else Math ERROR
                    // ((-2)^(1/2)). Measured black-box.
                    return match odd_denominator_root(-b.re, x.re) {
                        Some(v) => Ok(Value::Scalar(Cx::r(v))).and_then(|v| v.check_range()),
                        None => Err("Math ERROR".into()),
                    };
                }
                if self.ctx.complex
                    && (b.im != 0.0 || x.im != 0.0)
                    && !(b.im != 0.0 && x.im == 0.0
                        && matches!(x.re, 2.0 | 3.0 | -1.0))
                {
                    // CMPLX ^ answers only the x²/x³/x⁻¹ exponents
                    // on a complex base; every other complex power
                    // ((1+i)^4, (1+i)^0, 2^i, e^(1+i)) is a
                    // Math ERROR, black-box measured.
                    return Err("Math ERROR".into());
                }
            }
            v = v.pow(e)?;
        }
        Ok(v)
    }
    /// Returns the value and whether a power postfix (²/³/^-1)
    /// was consumed, which forbids a following ^ template.
    fn postfix(&mut self) -> Result<(Value, bool), String> {
        let mut v = self.atom()?;
        let mut power_postfix = false;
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
            else if self.eat_sym('²') { power_postfix = true; v = v.clone().mul(v)?; }
            else if self.eat_sym('³') { power_postfix = true; v = v.clone().mul(v.clone())?.mul(v)?; }
            else if self.peek() == Some(&Tok::Sym('°')) {
                // Sexagesimal input binds to the atom, so DMS
                // values take part in arithmetic (2°30°×2 = 5°,
                // 10°÷3 = 3°20° on the device).
                self.pos += 1;
                let mut total = v.scalar()?.re;
                let mut divisor = 60.0;
                loop {
                    let is_part = matches!(self.peek(), Some(Tok::Num(..)))
                        && self.toks.get(self.pos + 1) == Some(&Tok::Sym('°'));
                    if !is_part { break; }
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
                v = Value::Scalar(Cx::r(converted));
            }
            else if self.eat_sym('⌊') {
                // Mixed fraction: 1⌊1/2 is 1 + 1/2 (sign on the whole).
                let whole = v.scalar()?.re;
                let num = self.unary()?.scalar()?.re;
                let den = if self.eat_sym('/') { self.unary()?.scalar()?.re } else { 1.0 };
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
        Ok((v, power_postfix))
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
                let v = a.first().ok_or("Syntax ERROR")?.scalar()?;
                if v.im != 0.0 {
                    // √ of a genuinely complex value is a Math ERROR
                    // on the device (√(2i), √(3+4i)); only a negative
                    // real radicand answers imaginary in CMPLX.
                    Err("Math ERROR".into())
                } else if !self.ctx.complex && v.re < 0.0 {
                    Err("Math ERROR".into())
                } else if v.re >= 0.0 && v.decimal().is_some() {
                    let d = v.decimal().unwrap();
                    // Exact integer-root decimal sqrt for reals.
                    Ok(Value::Scalar(Cx::from_decimal(d.sqrt()?)))
                } else { Ok(Value::Scalar(v.sqrt())) }
            }
            Some(Tok::Sym('∛')) => { let a = self.args()?; Ok(Value::Scalar(Cx::r(a.first().ok_or("Syntax ERROR")?.scalar()?.re.cbrt()))) }
            Some(Tok::Ident(name)) => self.ident(&name),
            _ => Err("Syntax ERROR".into()),
        }
    }
    fn ident(&mut self, name: &str) -> Result<Value, String> {
        let ang = self.ctx.angle;
        match name {
            // Constants carry their 15-digit decimal values, as
            // stored on the device, alongside the float value.
            "π" => return Ok(Value::Scalar(Cx {
                re: std::f64::consts::PI, im: 0.0,
                dec: Decimal15::parse("3.14159265358980").ok(), dec_im: Some(Decimal15::zero()),
            })),
            "e" => return Ok(Value::Scalar(Cx {
                re: std::f64::consts::E, im: 0.0,
                dec: Decimal15::parse("2.71828182845904").ok(), dec_im: Some(Decimal15::zero()),
            })),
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
            if a.len() != 1 { return Err("Syntax ERROR".into()); }
            let (base_c, x_c) = (base.scalar()?, a[0].scalar()?);
            let (base, x) = (real_scalar(&base)?, real_scalar(&a[0])?);
            if base <= 0.0 || base == 1.0 || x <= 0.0 { return Err("Math ERROR".into()); }
            let ln = |c: Cx, v: f64| ln_near_one(c).unwrap_or_else(|| v.ln());
            return Ok(Value::Scalar(Cx::r(ln(x_c, x) / ln(base_c, base))));
        }
        if name == "Ran#" || name == "Ran" {
            return Ok(Value::Scalar(Cx::from_decimal(next_random_decimal(self.ctx.rng))));
        }
        let a = self.args()?;
        // Matrix/vector functions take a non-scalar argument.
        match name {
            "det" | "Trn" | "Abs" | "Ref" | "Rref" if a.len() != 1 => {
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
            // Ref/Rref: the MATRIX menu's below-the-fold items
            // (black-box round 8 lane C). The oracle interrupts
            // their evaluation with AC Break, so the result is
            // the textbook row-echelon / reduced form.
            "Ref" | "Rref" => return match a.into_iter().next() {
                Some(Value::Matrix(m)) => Ok(Value::Matrix(matrix_ref(&m, name == "Rref"))),
                _ => Err("Math ERROR".into()),
            },
            "Abs" => return match a.into_iter().next() {
                // Abs of a scalar is CMPLX-only on the device:
                // Abs is valid in COMP too (Abs(-3 = 3 measured);
                // a typed ) inside the bars is literal, which is
                // what makes Abs(-3) a Syntax ERROR.
                Some(Value::Scalar(x)) => Ok(Value::Scalar(match x.abs_decimal() {
                    Some(d) => Cx::from_decimal(d),
                    None => Cx::r(x.abs()),
                })),
                // Abs(vector) is its magnitude; Abs(matrix) is elementwise.
                Some(Value::Vector(v)) => Ok(Value::Scalar(
                    match vector_abs_decimal(&v) {
                        Some(d) => Cx::from_decimal(d),
                        None => Cx::r(v.iter().map(|x| x * x).sum::<f64>().sqrt()),
                    })),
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
        // arg/Conjg are the complex-aware functions; everything else in
        // this table is real-only and rejects a complex argument rather
        // than silently using its real part.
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
                if self.ctx.complex && matches!(name, "Pol" | "Rec") {
                    // Pol/Rec cannot be used in CMPLX (Syntax ERROR).
                    return Err("Syntax ERROR".into());
                }
                if a.len() != 2 { return Err("Syntax ERROR".into()); }
                for arg in &a { real_scalar(arg)?; }
            }
            _ => {
                // Every remaining function takes exactly one
                // argument; `sin()` / `sinh()` is a Syntax ERROR,
                // not sin(0).
                if a.len() != 1 { return Err("Syntax ERROR".into()); }
                real_scalar(&a[0])?;
            }
        }
        let x = scalar_arg(0)?;
        let r = x.re;
        let v = match name {
            "sin" | "cos" | "tan" => {
                // Deg/Gra arguments reduce modulo the period in
                // exact decimal first: sin(123456789°) is
                // -sin(9°), and tan(89.999999°) is cot(0.000001°).
                // Converting the unreduced argument to radians in
                // f64 loses those last display digits (measured
                // black-box against the device).
                let t = trig_reduced(name, x, ang)
                    .unwrap_or_else(|| match name {
                        "sin" => ang.to_rad(r).sin(),
                        "cos" => ang.to_rad(r).cos(),
                        _ => ang.to_rad(r).tan(),
                    });
                if name == "tan" && t.abs() > 1e15 { return Err("Math ERROR".into()); }
                t
            }
            "asin" | "sin⁻¹" => ang.from_rad(r.asin()),
            "acos" | "cos⁻¹" => ang.from_rad(r.acos()),
            "atan" | "tan⁻¹" => ang.from_rad(r.atan()),
            "sinh" => r.sinh(), "cosh" => r.cosh(), "tanh" => r.tanh(),
            "asinh" | "sinh⁻¹" => r.asinh(),
            // acosh(1+t) = 2*asinh(sqrt(t/2)) and
            // atanh(x) = ln((2-d)/d)/2 with d = 1-x taken from
            // the decimal argument: the direct f64 forms lose
            // the result near 1 (acosh(1+10^-12), atanh(1-10^-10)
            // measured black-box).
            "acosh" | "cosh⁻¹" => {
                if r < 1.0 { return Err("Math ERROR".into()); }
                match x.decimal().and_then(|d| d.sub(Decimal15::one()).ok()) {
                    Some(t) if t.to_f64() < 0.5 => 2.0 * (t.to_f64() / 2.0).sqrt().asinh(),
                    _ => r.acosh(),
                }
            }
            "atanh" | "tanh⁻¹" => {
                if r.abs() >= 1.0 { return Err("Math ERROR".into()); }
                match x.decimal().and_then(|d| Decimal15::one().sub(d).ok()) {
                    Some(d) if r > 0.5 && d.to_f64() > 0.0 =>
                        0.5 * ((2.0 - d.to_f64()) / d.to_f64()).ln(),
                    _ => match x.decimal().and_then(|d| Decimal15::one().add(d).ok()) {
                        Some(d) if r < -0.5 && d.to_f64() > 0.0 =>
                            -0.5 * ((2.0 - d.to_f64()) / d.to_f64()).ln(),
                        _ => r.atanh(),
                    },
                }
            }
            // ln/log of an argument near 1 go through log1p on
            // the exact decimal offset: ln(1+10^-12) is 10^-12
            // on the device, not 1.000088901x10^-12 (the f64
            // argument has already lost the offset's digits).
            "log" => { if r <= 0.0 { return Err("Math ERROR".into()); }
                ln_near_one(x).map(|v| v / std::f64::consts::LN_10).unwrap_or_else(|| r.log10()) }
            "ln" => { if r <= 0.0 { return Err("Math ERROR".into()); }
                ln_near_one(x).unwrap_or_else(|| r.ln()) }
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
            "Pol" => {
                let (p, q) = (scalar_arg(0)?, scalar_arg(1)?);
                // r is the decimal hypotenuse; \u{3b8} is transcendental.
                let r = Cx::from_decimals(
                    p.decimal().unwrap_or_else(|| Decimal15::from_f64(p.re).unwrap_or(Decimal15::zero())),
                    q.decimal().unwrap_or_else(|| Decimal15::from_f64(q.re).unwrap_or(Decimal15::zero())),
                ).abs_decimal().map(|d| d.to_f64()).unwrap_or_else(|| p.re.hypot(q.re));
                let theta = if p.re == 0.0 && q.re == 0.0 { 0.0 } else { ang.from_rad(q.re.atan2(p.re)) };
                let _ = theta;
                // In an expression Pol answers r alone (1+Pol(3,4)
                // is 6); the standalone r=/θ= display and the X/Y
                // assignment live in the state layer.
                return Ok(Value::Scalar(Cx::r(r)));
            }
            "Rec" => { let t = ang.to_rad(scalar_arg(1)?.re); let m = scalar_arg(0)?.re;
                // Rec answers x alone in an expression, like Pol.
                return Ok(Value::Scalar(Cx::r(snap_polar(m * t.cos(), m * t.sin(), m).re))); }
            "Ran" | "Ran#" => return Ok(Value::Scalar(
                Cx::from_decimal(next_random_decimal(self.ctx.rng)))),
            "RanInt" | "RanInt#" => {
                let v = random_int(self.ctx.rng, scalar_arg(0)?.re, scalar_arg(1)?.re)?;
                return Ok(Value::Scalar(Cx::from_decimal(
                    Decimal15::from_i128(v as i128)?)));
            }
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

/// Next Ran# draw as thousandths, 0..=999. This integer is the
/// whole observable value; everything else is formatting.
pub fn next_random_thousandths(state: &Cell<u64>) -> u64 {
    // Multiply-shift keeps the 1000 outcomes near-uniform.
    ((next_u64(state) as u128 * 1000) >> 64) as u64
}

/// Next Ran# value: an exact multiple of 0.001 in 0.000..=0.999.
#[allow(dead_code)] // f64 form kept for tests/hosts; the engine stores the decimal
pub fn next_random(state: &Cell<u64>) -> f64 {
    next_random_thousandths(state) as f64 / 1000.0
}

/// Next Ran# value as the exact 15-digit decimal stored in Ans,
/// so 1000\u{d7}Ran# is an exact integer and Ran#+0.1 chains in
/// decimal, never through the binary approximation of n/1000.
pub fn next_random_decimal(state: &Cell<u64>) -> Decimal15 {
    let t = next_random_thousandths(state) as i128;
    Decimal15::from_i128(t).expect("thousandths in range")
        .div(Decimal15::from_i128(1000).expect("in range"))
        .expect("thousandths in range")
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
/// `base^exp` for a positive base where the device only accepts
/// the power when `exp`, in lowest terms, has an odd denominator
/// (the negative-base fractional-power rule). The exponent is
/// recognised as a rational with denominator up to 999 within
/// 15-digit tolerance; anything else is refused.
/// ln(x) for x near 1, from the exact decimal offset x-1.
fn ln_near_one(x: Cx) -> Option<f64> {
    let d = x.decimal()?.sub(Decimal15::one()).ok()?;
    let t = d.to_f64();
    if t.abs() < 0.5 { Some(t.ln_1p()) } else { None }
}

/// sin/cos/tan of a Deg/Gra argument after exact decimal
/// reduction modulo the period, using the complement angle past
/// the half-quadrant so near-singularity values keep their
/// digits. None for Rad or a value with no decimal form.
fn trig_reduced(name: &str, x: Cx, ang: Angle) -> Option<f64> {
    let (period, quarter) = match ang {
        Angle::Deg => (360i64, 90.0f64),
        Angle::Gra => (400i64, 100.0f64),
        Angle::Rad => return None,
    };
    let dec = x.decimal()?;
    // Magnitude remainder modulo the period, from the BCD digits.
    let digits = dec.digits();
    let exp = dec.exponent();
    let int_digits = (exp + 1).max(0) as usize;
    let mut rem: i64 = 0;
    for &d in digits.iter().take(int_digits.min(15)) {
        rem = (rem * 10 + d as i64) % period;
    }
    if int_digits > 15 {
        for _ in 0..(int_digits - 15) { rem = (rem * 10) % period; }
    }
    let frac = if int_digits >= 15 {
        0.0
    } else if exp < 0 {
        dec.abs().to_f64()
    } else {
        let mut f = 0.0f64;
        for &d in digits[int_digits..].iter().rev() { f = (f + d as f64) / 10.0; }
        f
    };
    let mut a = rem as f64 + frac;
    if dec.is_negative() && a != 0.0 { a = period as f64 - a; }
    let quadrant = (a / quarter).floor() as i32;
    // Reference/complement angles in exact decimal: the f64
    // subtraction 90 - 89.999999 loses the complement's digits.
    let rem_dec = crate::decimal::Decimal15::parse(&format!("{rem}.{frac_digits}",
        frac_digits = if int_digits >= 15 || exp < 0 {
            String::new()
        } else {
            digits[int_digits..].iter().map(|d| (b'0' + d) as char).collect::<String>()
        })).ok()?;
    let period_dec = crate::decimal::Decimal15::from_i128(period as i128).ok()?;
    let a_dec = if exp < 0 {
        if dec.is_negative() && !dec.is_zero() {
            period_dec.sub(dec.abs()).ok()?
        } else {
            dec.abs()
        }
    } else if dec.is_negative() && !rem_dec.is_zero() {
        period_dec.sub(rem_dec).ok()?
    } else {
        rem_dec
    };
    let quarter_dec = crate::decimal::Decimal15::from_i128(quarter as i128).ok()?;
    let ref_dec = a_dec.sub(
        quarter_dec.mul(crate::decimal::Decimal15::from_i128(quadrant as i128).ok()?).ok()?,
    ).ok()?;
    let ref_angle = ref_dec.to_f64();
    let complement = quarter_dec.sub(ref_dec).ok()?.to_f64();
    let to_rad = |v: f64| ang.to_rad(v);
    let (sin_ref, cos_ref) = if ref_angle <= quarter / 2.0 {
        (to_rad(ref_angle).sin(), to_rad(ref_angle).cos())
    } else {
        (to_rad(complement).cos(), to_rad(complement).sin())
    };
    // ref_angle is measured from the quadrant's start axis, so
    // odd quadrants swap sin/cos: sin(90+ref) is cos(ref) and
    // cos(90+ref) is -sin(ref). tan is the ratio, which also
    // gives the singularity at exactly 90/270 (cos = 0).
    let (sin_a, cos_a) = match quadrant {
        0 => (sin_ref, cos_ref),
        1 => (cos_ref, -sin_ref),
        2 => (-sin_ref, -cos_ref),
        _ => (-cos_ref, sin_ref),
    };
    let value = match name {
        "sin" => sin_a,
        "cos" => cos_a,
        "tan" => sin_a / cos_a,
        _ => return None,
    };
    Some(value)
}

fn odd_denominator_root(base: f64, exp: f64) -> Option<f64> {
    let mut best: Option<(i64, i64, f64)> = None;
    for q in 1..=999i64 {
        let p = (exp * q as f64).round();
        if p.abs() > 1e7 { continue; }
        let err = (p / q as f64 - exp).abs();
        if err <= 1e-12 * (1.0 + exp.abs()) {
            let g = gcd(p as i64, q);
            let (p, q) = (p as i64 / g, q / g);
            if best.map_or(true, |(_, bq, be)| q < bq || (q == bq && err < be)) {
                best = Some((p, q, err));
            }
            break;
        }
    }
    let (p, q, _) = best?;
    if q % 2 == 0 { return None; }
    // (-8)^(1/3) is -2 and (-8)^(2/3) is 4 on the device: the
    // sign follows the numerator's parity (measured black-box).
    let magnitude = base.powf(exp);
    Some(if p % 2 != 0 { -magnitude } else { magnitude })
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
/// Exact integer combinatorics, rounded once to 15 digits at
/// the end. Interleaved decimal multiply/divide rounds at
/// every step and lands one last-digit off (100C50), which a
/// cancellation identity exposes: 100C50 - 100C49*51/50 is 0
/// on the device, not -3x10^15 (measured black-box).
fn big_int_to_decimal(mut limbs: Vec<u64>) -> Result<Cx, String> {
    // limbs are base 1e9, little-endian.
    while limbs.len() > 1 && *limbs.last().unwrap() == 0 { limbs.pop(); }
    let mut text = limbs.last().unwrap().to_string();
    for limb in limbs.iter().rev().skip(1) {
        text.push_str(&format!("{limb:09}"));
    }
    let exp = text.len() as i32 - 1;
    if exp > 99 { return Err("Math ERROR".into()); }
    let mut digits: Vec<u8> = text.bytes().take(16).map(|b| b - b'0').collect();
    if digits.len() == 16 {
        let round_up = digits[15] >= 5;
        digits.truncate(15);
        if round_up {
            let mut i = 15;
            loop {
                if i == 0 { digits.insert(0, 1); digits.truncate(15); break; }
                i -= 1;
                if digits[i] == 9 { digits[i] = 0; } else { digits[i] += 1; break; }
            }
        }
    }
    let mantissa: String = digits.iter().map(|d| (b'0' + d) as char).collect();
    let dec = Decimal15::parse(&format!("{}.{}E{exp}", &mantissa[..1], &mantissa[1..]))?;
    Ok(Cx::from_decimal(dec))
}
fn big_mul_small(limbs: &mut Vec<u64>, m: u64) {
    let mut carry: u128 = 0;
    for limb in limbs.iter_mut() {
        let v = *limb as u128 * m as u128 + carry;
        *limb = (v % 1_000_000_000) as u64;
        carry = v / 1_000_000_000;
    }
    while carry > 0 {
        limbs.push((carry % 1_000_000_000) as u64);
        carry /= 1_000_000_000;
    }
}
fn big_div_small(limbs: &mut Vec<u64>, d: u64) {
    let mut rem: u128 = 0;
    for limb in limbs.iter_mut().rev() {
        let v = rem * 1_000_000_000 + *limb as u128;
        *limb = (v / d as u128) as u64;
        rem = v % d as u128;
    }
    while limbs.len() > 1 && *limbs.last().unwrap() == 0 { limbs.pop(); }
}
fn ncr(n: f64, r: f64) -> Result<Cx, String> {
    if r < 0.0 || r > n || n != n.trunc() || r != r.trunc() {
        return Err("Math ERROR".into());
    }
    let (n, r) = (n as i64, r as i64);
    let k = r.min(n - r);
    // A huge k means a huge result: estimate before looping.
    if k > 100_000 {
        return Err("Math ERROR".into());
    }
    let mut acc = vec![1u64];
    for i in 1..=k {
        big_mul_small(&mut acc, (n - k + i) as u64);
        big_div_small(&mut acc, i as u64);
    }
    big_int_to_decimal(acc)
}
fn npr(n: f64, r: f64) -> Result<Cx, String> {
    if r < 0.0 || r > n || n != n.trunc() || r != r.trunc() {
        return Err("Math ERROR".into());
    }
    let (n, r) = (n as i64, r as i64);
    if r > 100_000 {
        return Err("Math ERROR".into());
    }
    let mut acc = vec![1u64];
    for i in (n - r + 1)..=n {
        big_mul_small(&mut acc, i as u64);
        if acc.len() > 12 { return Err("Math ERROR".into()); }
    }
    big_int_to_decimal(acc)
}
pub fn gcd(mut a: i64, mut b: i64) -> i64 { a = a.abs(); b = b.abs(); while b != 0 { let t = b; b = a % b; a = t; } a }

/// Polar/Rec components: trig dust relative to the modulus
/// (2\u{2220}90 giving re=1.2e-16) snaps to exact zero, so the
/// stored Ans is 2i and (2\u{2220}90)-2i is exactly 0. A genuine
/// component below 1e-12 of the modulus is indistinguishable
/// from that dust at 15 digits anyway.
fn snap_polar(re: f64, im: f64, modulus: f64) -> Cx {
    let tol = modulus.abs() * 1e-12;
    let clean = |x: f64| if x.abs() <= tol { 0.0 } else { x };
    Cx::new(clean(re), clean(im))
}

/// Vector magnitude in decimal: sqrt of the decimal sum of squares.
fn vector_abs_decimal(v: &[f64]) -> Option<Decimal15> {
    let mut total = Decimal15::zero();
    for x in v {
        let d = Decimal15::from_f64(*x).ok()?;
        total = total.add(d.mul(d).ok()?).ok()?;
    }
    total.sqrt().ok()
}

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
    pub(crate) fn mul(self, o: Self) -> Option<Self> { Self::new(self.n.checked_mul(o.n)?, self.d.checked_mul(o.d)?) }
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
fn recurring_format_full(r: Rat) -> Option<String> {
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
    let text = format!(
        "{}{}.{}{}{}",
        sign,
        int_part,
        to_text(&digits[..period_start]),
        RECURRING_MARK,
        to_text(&digits[period_start..])
    );
    Some(text)
}

/// Display form of `recurring_format_full`: fifteen cells plus the
/// zero-width recurring mark, so sixteen characters in total. A
/// longer period is cut there and its overline runs to the LCD edge
/// (recorded 50/127, 1/17 and 1/31 S⇔D faces); an exact-fit
/// sixteen-character period (1/53) right-aligns instead.
pub fn recurring_format(r: Rat) -> Option<String> {
    recurring_format_full(r).map(|text| text.chars().take(16).collect())
}

/// Whether the recurring display above had to cut the period.
pub fn recurring_truncated(r: Rat) -> bool {
    recurring_format_full(r).is_some_and(|text| text.chars().count() > 16)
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
    pub(crate) fn add(self, o: Self) -> Option<Self> {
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
    pub(crate) fn neg(self) -> Self {
        Self { terms: self.terms.into_iter().map(|(k, v)| (k, v.neg())).collect(), pi: self.pi.map(|p| p.neg()) }
    }
    pub(crate) fn sub(self, o: Self) -> Option<Self> { self.add(o.neg()) }
    pub fn is_zero(&self) -> bool {
        self.terms.is_empty() && self.pi.map_or(true, |p| p.is_zero())
    }
    fn is_one(&self) -> bool { self.as_rat() == Some(Rat { n: 1, d: 1 }) }
    /// Floating-point value, for sign tests on exact forms.
    pub(crate) fn approx(&self) -> f64 {
        let terms: f64 = self.terms.iter()
            .map(|(rad, c)| (c.n as f64 / c.d as f64) * (*rad as f64).sqrt()).sum();
        terms + self.pi.map_or(0.0, |p| p.n as f64 / p.d as f64 * std::f64::consts::PI)
    }
    pub(crate) fn mul(self, o: Self) -> Option<Self> {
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
    pub(crate) fn div(self, o: Self) -> Option<Self> {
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
        self.display_inner(mixed, false)
    }
    fn display_inner(&self, mixed: bool, component: bool) -> Option<String> {
        if let Some(p) = self.pi {
            if p.n == 0 { return Some("0".into()); }
            if p.d == 1 {
                return Some(if p.n == 1 { "π".into() } else if p.n == -1 { "-π".into() } else { format!("{}π", p.n) });
            }
            return Some(if p.n == 1 { format!("π/{}", p.d) } else if p.n == -1 { format!("-π/{}", p.d) } else { format!("{}π/{}", p.n, p.d) });
        }
        if self.terms.is_empty() { return Some("0".into()); }
        if self.terms.len() > 2 { return None; }
        // A plain rational displays as a fraction when its mixed
        // form fits the measured digit budget (whole + remainder +
        // denominator: eight digits, or nine for a proper fraction
        // counting numerator + denominator), measured on recorded
        // faces: 127/50, 50/127, 125/505857, 5463/20 and
        // 999999/999998 are fractions, while 10000/7457
        // (1kW►hp), 25146/15625 (1.609344), 505857/125
        // (4046.856) and 1/123456789 stay decimal. CMPLX
        // components keep the narrower surd limit below.
        if !component && self.terms.len() == 1 {
            if let Some(r) = self.terms.get(&1) {
                // An 11-digit exact integer displays in
                // scientific form (1.5×10^10×2 = 3×10^10).
                if r.d == 1 && r.n.abs() >= 10_000_000_000 { return None; }
                if r.d > 1 {
                    let digits = |mut v: i128| {
                        let mut n = 1;
                        v = v.abs();
                        while v >= 10 { v /= 10; n += 1; }
                        n
                    };
                    let whole = r.n / r.d;
                    let rem = (r.n % r.d).abs();
                    let total = if whole == 0 {
                        digits(r.n) + digits(r.d)
                    } else {
                        digits(whole) + digits(rem) + digits(r.d)
                    };
                    if total > if whole == 0 { 9 } else { 8 } { return None; }
                    if mixed && whole != 0 && rem != 0 {
                        return Some(format!("{} {}/{}", whole, rem, r.d));
                    }
                    return Some(format!("{}/{}", r.n, r.d));
                }
            }
        }
        // common denominator
        let mut den: i128 = 1;
        for v in self.terms.values() { den = den / gcd128(den, v.d) * v.d; if den.abs() >= 100 { return None; } }
        // Measured display limits: each surd coefficient is
        // below 100 (99√2 shows, 100√2 does not) and each
        // radicand below 1000 (√997 shows, √1001 does not).
        let mut parts: Vec<String> = Vec::new();
        for (rad, coeff) in &self.terms {
            if *rad >= 1000 { return None; }
            let num = coeff.n * (den / coeff.d);
            if *rad > 1 && num.abs() >= 100 { return None; }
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
    /// Component display for CMPLX: the surd/fraction form above,
    /// plus a plain-rational fallback at the measured ten-digit
    /// fraction limit for denominators the surd form rejects
    /// (den >= 100), so (1/123)+(2/123)i is a fraction form, not
    /// a decimal. Terminating denominators (only 2/5 factors) are
    /// excluded: a component entered as a decimal (0.001i) stays
    /// decimal, matching the manual corpus; the exact evaluator
    /// cannot tell 1/125 entered as a fraction from 0.008, so
    /// that case remains decimal (named gap).
    pub fn display_component(&self, mixed: bool) -> Option<String> {
        if let Some(text) = self.display_inner(mixed, true) { return Some(text); }
        let r = self.as_rat()?;
        if r.d <= 1 || r.n.abs() >= 10_000_000_000 || r.d >= 10_000_000_000 {
            return None;
        }
        // Same digit budget as a plain rational result: a
        // component like 41152/263 (whole+remainder+denominator
        // nine digits) displays decimal, not as a fraction.
        {
            let digits = |mut v: i128| {
                let mut n = 1;
                v = v.abs();
                while v >= 10 { v /= 10; n += 1; }
                n
            };
            let whole = r.n / r.d;
            let rem = (r.n % r.d).abs();
            let total = if whole == 0 {
                digits(r.n) + digits(r.d)
            } else {
                digits(whole) + digits(rem) + digits(r.d)
            };
            if total > if whole == 0 { 9 } else { 8 } { return None; }
        }
        let mut rest = r.d;
        while rest % 2 == 0 { rest /= 2; }
        while rest % 5 == 0 { rest /= 5; }
        if rest == 1 { return None; }
        if mixed && r.n.abs() > r.d {
            let whole = r.n / r.d;
            let rem = (r.n % r.d).abs();
            if whole != 0 && rem != 0 {
                return Some(format!("{} {}/{}", whole, rem, r.d));
            }
        }
        Some(format!("{}/{}", r.n, r.d))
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
    /// `1/2+1/3i` (fraction components carry no brackets on the
    /// device, black-box measured).
    pub fn display_rect(&self, mixed: bool) -> Option<String> {
        let bracket = |text: String| text;
        if self.im.is_zero() { return self.re.display(mixed); }
        let im_abs = if self.im.approx() < 0.0 { self.im.clone().neg() } else { self.im.clone() };
        let coeff = if im_abs.is_one() {
            String::new()
        } else {
            bracket(im_abs.display_component(mixed)?)
        };
        if self.re.is_zero() {
            let sign = if self.im.approx() < 0.0 { "-" } else { "" };
            return Some(format!("{}{}i", sign, coeff));
        }
        let sign = if self.im.approx() < 0.0 { "-" } else { "+" };
        Some(format!("{}{}{}i", bracket(self.re.display_component(mixed)?), sign, coeff))
    }
    /// Polar exact display `r∠θ` in the current angle unit, e.g.
    /// `2∠45` (Deg), `2∠(π/4)` (Rad), `2∠50` (Gra). Only when both
    /// the modulus is a surd form and θ is a multiple of 15°.
    pub fn display_polar(&self, angle: Angle, mixed: bool) -> Option<String> {
        // A fractional modulus displays bare (`√2/2∠45`, measured);
        // a fractional theta keeps its brackets.
        let bracket = |text: String| text;
        let bracket_theta = |text: String| {
            if text.contains('/') || text.contains(' ') { format!("({})", text) } else { text }
        };
        if self.is_zero() { return Some("0".into()); } // bare modulus at θ=0 (black-box)
        let r = bracket(self.abs_exact()?.display_component(mixed)?);
        let deg = self.arg_degrees()?;
        let theta = match angle {
            Angle::Deg => deg.to_string(),
            Angle::Rad => Exact { terms: BTreeMap::new(), pi: Some(Rat::new(deg as i128, 180)?) }
                .display(mixed)?,
            Angle::Gra => Exact::rat(Rat::new(deg as i128 * 10, 9)?).display(mixed)?,
        };
        if deg == 0 {
            return Some(r); // bare modulus at θ=0 (black-box)
        }
        Some(format!("{}∠{}", r, bracket_theta(theta)))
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
            if self.eat('×') || self.eat('\u{E051}') || self.eat('*') { v = v.mul(self.polar()?)?; }
            else if self.eat('÷') || self.eat('/') { v = v.div(self.polar()?)?; }
            else if self.eat('\u{E040}') {
                let b = self.polar()?;
                let (a, b) = (real_exact_part(v)?, real_exact_part(b)?);
                v = ExactCx::real(match (a.as_rat(), b.as_rat()) {
                    (Some(x), Some(y)) if x.n >= 0 && y.n > 0 => {
                        // floor(x/y) for positive rationals
                        let num = x.n.checked_mul(y.d).ok_or(()) .unwrap_or(0);
                        let den = x.d.checked_mul(y.n).ok_or(()).unwrap_or(1);
                        if den == 0 { return None; }
                        Exact::rat(Rat { n: num / den, d: 1 })
                    }
                    _ => a.div(b)?,
                });
            }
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
            } else if r.d > 1 && r.d <= 12 && r.n.abs() <= 12 {
                // A perfect-power rational base keeps exact form
                // even for a negative exponent: 8^(-2/3) is 1/4,
                // 27^(-2/3) is 1/9, (1/8)^(1/3) is 1/2 on the
                // device (measured black-box). An imperfect base
                // stays decimal: 2^(1/2) is 1.414213562.
                let base = real_exact_part(v.clone())?.as_rat()?;
                // A fractional base stays decimal even when it
                // is a perfect power: (8/27)^(1/3) is
                // 0.6666666667 on the device, not 2/3
                // (measured black-box).
                if base.d != 1 { return None; }
                let root = |value: i128| -> Option<i128> {
                    let target = value.checked_abs()?;
                    let mut lo: i128 = 0;
                    let mut hi: i128 = target.max(1);
                    while lo < hi {
                        let mid = (lo + hi + 1) / 2;
                        match mid.checked_pow(r.d as u32) {
                            Some(p) if p <= target => lo = mid,
                            _ => hi = mid - 1,
                        }
                    }
                    if lo.checked_pow(r.d as u32)? == target { Some(lo) } else { None }
                };
                if base.n < 0 && r.d % 2 == 0 { return None; }
                let num_root = root(base.n)?;
                let den_root = root(base.d)?;
                let p = r.n.unsigned_abs() as u32;
                let mut num = num_root.checked_pow(p)?;
                let mut den = den_root.checked_pow(p)?;
                if base.n < 0 && r.n % 2 != 0 { num = -num; }
                if r.n < 0 { std::mem::swap(&mut num, &mut den); }
                v = ExactCx::real(Exact::rat(Rat::new(num, den)?));
            } else {
                return None;
            }
        }
        Some(v)
    }
    fn postfix(&mut self) -> Option<ExactCx> {
        let mut v = self.atom()?;
        loop {
            if self.eat('²') { v = v.clone().mul(v)?; }
            else if self.eat('³') { v = v.clone().mul(v.clone())?.mul(v)?; }
            else if self.peek() == Some(&Tok::Sym('°')) {
                // DMS atom, mirroring the numeric parser; degrees
                // only, other units fall back to decimal.
                if self.angle != Angle::Deg { return None; }
                self.pos += 1;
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
                v = ExactCx::real(total);
            }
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
            Tok::Sym('∛') => {
                self.pos += 1;
                // \u{221b}(8/27) is exactly 2/3 (black-box lane C).
                let arg = real_exact_part(self.arg_expr()?)?.as_rat()?;
                let cube_root = |n: i128| {
                    let r = (n.unsigned_abs() as f64).cbrt().round() as i128;
                    [r - 1, r, r + 1].into_iter()
                        .find(|c| c.checked_pow(3) == Some(n.unsigned_abs() as i128))
                        .map(|c| if n < 0 { -c } else { c })
                };
                Some(ExactCx::real(Exact::rat(Rat::new(
                    cube_root(arg.n)?, cube_root(arg.d)?)?)))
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
                    "log" => {
                        // log(x) and log_[base](x): exact when the
                        // result is rational (log(√10) = 1/2,
                        // log_[4](8) = 3/2 on the device).
                        let base = if self.eat('_') {
                            if !self.eat('[') { return None; }
                            let b = real_exact_part(self.expr()?)?;
                            self.eat(']');
                            b.as_rat()?
                        } else {
                            Rat { n: 10, d: 1 }
                        };
                        let arg = real_exact_part(self.arg_expr()?)?;
                        Some(ExactCx::real(Exact::rat(exact_log(base, &arg)?)))
                    }
                    "Int" | "Intg" => {
                        // Int/Intg of an exact rational stay exact:
                        // Intg(1.5)+0.5 is 3/2 on the device.
                        let arg = real_exact_part(self.arg_expr()?)?.as_rat()?;
                        let value = if name == "Int" || arg.n >= 0 {
                            arg.n / arg.d
                        } else if arg.n % arg.d == 0 {
                            arg.n / arg.d
                        } else {
                            arg.n / arg.d - 1
                        };
                        Some(ExactCx::real(Exact::rat(Rat { n: value, d: 1 })))
                    }
                    "Rnd" => {
                        // Rnd rounds to the display places (10 by
                        // default): Rnd(1.234) is exactly 617/500
                        // and shows as a fraction, Rnd(1/3) is
                        // 3333333333/10^10 and stays decimal.
                        let arg = real_exact_part(self.arg_expr()?)?;
                        let approx = arg.approx();
                        if !approx.is_finite() || approx.abs() >= 1e10 { return None; }
                        let text = format!("{approx:.10}");
                        let (neg, text) = match text.strip_prefix('-') {
                            Some(t) => (true, t.to_string()),
                            None => (false, text),
                        };
                        let (int, frac) = text.split_once('.')?;
                        let digits = format!("{int}{frac}");
                        let n: i128 = digits.parse().ok()?;
                        let n = if neg { -n } else { n };
                        Some(ExactCx::real(Exact::rat(Rat::new(n, 10_000_000_000)?)))
                    }
                    "Rec" | "Pol" => {
                        // Rec(r,\u{3b8}) answers x = r\u{b7}cos\u{3b8}
                        // exactly for special angles; Pol(x,y)
                        // answers r = \u{221a}(x\u{b2}+y\u{b2}).
                        if !self.eat('(') { return None; }
                        let a = real_exact_part(self.expr()?)?;
                        if !self.eat(',') { return None; }
                        let b = real_exact_part(self.expr()?)?;
                        self.eat(')');
                        if name == "Rec" {
                            Some(ExactCx::real(polar_exact(a, b, self.angle)?.re))
                        } else {
                            Some(ExactCx::real(ExactCx { re: a, im: b }.abs_exact()?))
                        }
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
/// Prime-exponent vector of a positive rational, by trial
/// division; a large remainder counts as one prime.
fn prime_exponents(r: Rat) -> Option<BTreeMap<i128, i64>> {
    if r.n <= 0 { return None; }
    let mut out: BTreeMap<i128, i64> = BTreeMap::new();
    for (mut v, sign) in [(r.n, 1i64), (r.d, -1i64)] {
        let mut p: i128 = 2;
        while p <= 1_000_000 && p * p <= v {
            while v % p == 0 {
                *out.entry(p).or_insert(0) += sign;
                v /= p;
            }
            p += if p == 2 { 1 } else { 2 };
        }
        if v > 1 { *out.entry(v).or_insert(0) += sign; }
    }
    out.retain(|_, e| *e != 0);
    Some(out)
}

/// log_base(arg) as an exact rational, when it is one. The
/// argument may be a single surd term (its square is rational,
/// halving the result).
fn exact_log(base: Rat, arg: &Exact) -> Option<Rat> {
    if base.n <= 0 || base == (Rat { n: 1, d: 1 }) || arg.pi.is_some() {
        return None;
    }
    let (arg_rat, halved) = if let Some(r) = arg.as_rat() {
        (r, false)
    } else if arg.terms.len() == 1 {
        let (rad, coeff) = arg.terms.iter().next().unwrap();
        if coeff.n <= 0 { return None; }
        (coeff.mul(*coeff)?.mul(Rat { n: *rad, d: 1 })?, true)
    } else {
        return None;
    };
    if arg_rat.n <= 0 { return None; }
    if arg_rat == (Rat { n: 1, d: 1 }) { return Some(Rat { n: 0, d: 1 }); }
    let be = prime_exponents(base)?;
    let ae = prime_exponents(arg_rat)?;
    // ae must be a rational multiple of be.
    let mut ratio: Option<Rat> = None;
    for (p, e) in &ae {
        let b = be.get(p).copied().unwrap_or(0);
        if b == 0 { return None; }
        let r = Rat::new(*e as i128, b as i128)?;
        match ratio {
            None => ratio = Some(r),
            Some(prev) if prev != r => return None,
            _ => {}
        }
    }
    for p in be.keys() {
        if !ae.contains_key(p) { return None; }
    }
    let ratio = ratio?;
    if halved { ratio.mul(Rat::new(1, 2)?) } else { Some(ratio) }
}

fn sqrt_rat(q: Rat) -> Option<Exact> {
    if q.n < 0 { return None; }
    if q.n == 0 {
        return Some(Exact { terms: BTreeMap::new(), pi: None });
    }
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
pub fn format_value(v: f64, fix: Option<i32>, sci: Option<i32>, norm2: bool, eng: Option<i32>) -> String {
    match Decimal15::from_f64(v) {
        Ok(d) => d.format_display(fix, sci, norm2, eng),
        Err(_) => format_value_f64(v, fix, sci, norm2, eng),
    }
}
fn format_value_f64(v: f64, fix: Option<i32>, sci: Option<i32>, norm2: bool, eng: Option<i32>) -> String {
    if v == 0.0 { if let Some(exp) = eng { return format!("0×10^{exp}"); } return match fix { Some(0) => "0.".into(), Some(f) => format!("{:.*}", f as usize, 0.0), None => "0".into() }; }
    // ENG form wins over Fix/Sci (black-box, see decimal.rs).
    if let Some(exp) = eng {
        let mant = v / 10f64.powi(exp);
        return format!("{}×10^{}", trim_num(mant, 9), exp);
    }
    if let Some(f) = fix {
        if v.abs() >= 1e10 { return sci_format(v, 9); }
        // Fix0 keeps the decimal point (`3.`, black-box).
        if f == 0 { return format!("{:.0}.", v); }
        return format!("{:.*}", f as usize, v);
    }
    if let Some(s) = sci {
        return sci_format(v, s as usize);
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
        assert_eq!(recurring_format(Rat::new(50, 127).unwrap()).unwrap(), "0.‾3937007874015");
        assert!(recurring_truncated(Rat::new(50, 127).unwrap()));
        assert_eq!(recurring_format(Rat::new(1, 53).unwrap()).unwrap(), "0.‾0188679245283");
        assert!(!recurring_truncated(Rat::new(1, 53).unwrap()));
        assert_eq!(recurring_format(Rat::new(-1, 17).unwrap()).unwrap(), "-0.‾058823529411");
        assert!(recurring_truncated(Rat::new(-1, 17).unwrap()));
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
        assert_eq!(exact_rect("(1-i)^-1").unwrap(), "1/2+1/2i");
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
        assert_eq!(dec("1.0E-99÷10"), "0");
        assert_eq!(dec("√(2)"), "1.4142135623731");
        assert_eq!(dec("20!"), "2432902008176640000");
        assert!(eval_cx("1E99×10").is_err());
        assert!(eval_cx("1E100").is_err());
        assert!(eval_cx("10^100").is_err());
        assert_eq!(dec("2^-1000"), "0");
        // Formatting rounds half-up from the 15-digit value.
        assert_eq!(format_value(2.675, Some(2), None, false, None), "2.68");
        assert_eq!(format_value(0.666666666666667, None, None, false, None), "0.6666666667");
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
    #[test]
    fn complex_arithmetic_is_decimal15() {
        // Stored components are 15-digit decimals, not f64 dust:
        // each of these cancelled to a non-zero float residue
        // before complex values carried decimal components.
        let parts = |t: &str| {
            let (re, im) = eval_cx(t).unwrap().decimals().unwrap();
            (re.to_plain_string(), im.to_plain_string())
        };
        assert_eq!(parts("(0.1+0.2i)+(0.2-0.1i)"), ("0.3".into(), "0.1".into()));
        assert_eq!(parts("(0.1+0.2i)+(0.2-0.1i)-0.3-0.1i"), ("0".into(), "0".into()));
        assert_eq!(parts("(1+i)^3"), ("-2".into(), "2".into()));
        assert_eq!(parts("(1+i)^-1"), ("0.5".into(), "-0.5".into()));
        assert_eq!(parts("1÷(3i)"), ("0".into(), "-0.333333333333333".into()));
        assert_eq!(parts("(2+3i)%"), ("0.02".into(), "0.03".into()));
        assert_eq!(parts("Conjg(0.1+0.2i)"), ("0.1".into(), "-0.2".into()));
        assert_eq!(parts("√(-2)"), ("0".into(), "1.4142135623731".into()));
        // √(complex) and Pol/Rec in CMPLX are device errors.
        assert!(eval_cx("√(3+4i)").is_err());
        assert!(eval_cx("Rec(2,90)").is_err());
        // Polar dust snaps: stored Ans is exactly 2i.
        assert_eq!(parts("2∠90"), ("0".into(), "2".into()));
        assert_eq!(parts("2∠90-2i"), ("0".into(), "0".into()));
        // Abs/Pol radius is the decimal hypotenuse.
        assert_eq!(eval_cx("Abs(3+4i)").unwrap().decimal().unwrap().to_plain_string(), "5");
        assert_eq!(eval_cx("Abs(1+i)").unwrap().decimal().unwrap().to_plain_string(),
                   "1.4142135623731");
        // Component overflow is a Math ERROR, not infinity.
        assert!(eval_cx("1E99i×10").is_err());
        assert!(eval_cx("(1E99+1E99i)×(10+10i)").is_err());
    }

    #[test]
    fn cmplx_fraction_component_beyond_surd_limit() {
        assert_eq!(exact_rect("(1÷123)+(2÷123)i").unwrap(), "1/123+2/123i");
        assert_eq!(exact_rect("(1÷2)+(1÷3)i").unwrap(), "1/2+1/3i");
        // Decimal-entered terminating components stay decimal.
        assert_eq!(exact_rect("0.001+0.001i"), None);
    }

    #[test]
    fn matrix_det_inverse_decimal() {
        // Singular is exactly zero; a legitimate tiny determinant
        // is not epsilon-snapped away.
        assert_eq!(matrix_det(&vec![vec![1.0, 2.0], vec![2.0, 4.0]]).unwrap(), 0.0);
        let tiny = vec![vec![1.0,0.0,0.0], vec![0.0,1.0,0.0], vec![0.0,0.0,1e-13]];
        assert_eq!(matrix_det(&tiny).unwrap(), 1e-13);
        assert!(matrix_inverse(&tiny).is_ok());
        assert!(matrix_inverse(&vec![vec![1.0,2.0],vec![2.0,4.0]]).is_err());
        // Decimal elements: 0.1*0.3-0.2*0.1 = 0.01 exactly stored.
        let m = vec![vec![0.1, 0.2], vec![0.1, 0.3]];
        assert_eq!(Decimal15::from_f64(matrix_det(&m).unwrap()).unwrap().to_plain_string(), "0.01");
        let inv = matrix_inverse(&vec![vec![2.0,0.0],vec![0.0,4.0]]).unwrap();
        assert_eq!(inv, vec![vec![0.5,0.0],vec![0.0,0.25]]);
        let inv3 = matrix_inverse(&vec![
            vec![1.0,2.0,3.0], vec![0.0,1.0,4.0], vec![5.0,6.0,0.0]]).unwrap();
        assert_eq!(Decimal15::from_f64(inv3[0][0]).unwrap().to_plain_string(), "-24");
        assert_eq!(Decimal15::from_f64(inv3[2][2]).unwrap().to_plain_string(), "1");
    }

    #[test]
    fn ran_sequence_is_pinned_and_decimal() {
        // Our seed/algorithm (not a claim about the ROM): pinning
        // the sequence makes any accidental change a test failure,
        // which is the determinism a reset/fresh calculator owes.
        let state = Cell::new(RNG_SEED);
        let draws: Vec<u64> = (0..10).map(|_| next_random_thousandths(&state)).collect();
        assert_eq!(draws, vec![52, 331, 657, 489, 565, 616, 833, 403, 530, 824]);
        // The stored value is the exact decimal thousandth.
        let state = Cell::new(RNG_SEED);
        assert_eq!(next_random_decimal(&state).to_plain_string(), "0.052");
        assert_eq!(next_random_decimal(&state).to_plain_string(), "0.331");
        // RanInt draws from the same sequence (one draw each).
        let a = Cell::new(RNG_SEED);
        let _ = next_random_thousandths(&a);
        let b = Cell::new(RNG_SEED);
        let _ = random_int(&b, 0.0, 999.0).unwrap();
        assert_eq!(a.get(), b.get());
    }
}
