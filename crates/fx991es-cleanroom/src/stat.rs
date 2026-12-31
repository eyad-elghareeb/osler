//! Clean-room STAT calculations: 1-variable statistics, frequency
//! weighting, the seven paired-variable regression types of the
//! fx-991ES PLUS STAT mode, and x-hat / y-hat estimation.
//!
//! Written from the publicly documented calculator behaviour (menu
//! names, regression formulae) and standard weighted least squares.
//! No firmware was read or used.
//!
//! Menu order (MODE -> STAT), matching the calculator:
//!   1:1-VAR  2:A+BX  3:_+CX2  4:lnX  5:e^X  6:A·B^X  7:A·X^B  8:1/X
//!
//! Regression models:
//!   A+BX    y = A + B·x
//!   _+CX2   y = A + B·x + C·x²          (no correlation coefficient)
//!   lnX     y = A + B·ln x              (x > 0)
//!   e^X     y = A·e^(B·x)               (y > 0)
//!   A·B^X   y = A·B^x                   (y > 0)
//!   A·X^B   y = A·x^B                   (x > 0, y > 0)
//!   1/X     y = A + B/x                 (x != 0)
//!
//! Every row carries a frequency (1 when the FREQ column is off).
//! Frequencies weight all sums, means, deviations and the regression
//! fit, exactly as if the row had been entered that many times.
//!
//! Accumulation is decimal: entered values are taken at 15
//! significant digits and every sum, mean, centred second moment,
//! regression normal equation and square root is carried in
//! `Decimal15`, rounding to 15 digits at each operation the way the
//! device's BCD arithmetic does. Only the transcendental
//! linearisations (ln / exp for the lnX, e^X, A·B^X and A·X^B fits)
//! and the standard-normal probabilities seed from f64, because
//! those functions have no exact decimal form; their inputs and
//! the accumulation around them are still decimal.
//!
//! SHIFT+1 sub-menus (calculation screen; the editor menu inserts
//! 3:Edit and shifts the rest up by one):
//!   3:Sum    1:Σx² 2:Σx [paired: 3:Σy² 4:Σy 5:Σxy 6:Σx³ 7:Σx²y 8:Σx⁴]
//!   4:Var    1:n 2:x̄ 3:σx 4:sx [paired: 5:ȳ 6:σy 7:sy]
//!   5:Reg    paired only: A, B, r (or C), x̂, ŷ
//!   5:Distr  1-VAR only: 1:P( 2:Q( 3:R( 4:▶t
//!   6:MinMax 1:minX 2:maxX, then paired 3:minY 4:maxY or
//!            1-VAR 3:Q1 4:med 5:Q3

use crate::decimal::Decimal15;
use crate::ineq_dist::normal_cdf_z;

type Dec = Decimal15;

fn dec(v: f64) -> Result<Dec, String> {
    Decimal15::from_f64(v)
}

/// Decimal accumulation that saturates to `None` on range overflow
/// instead of failing the whole summary: a Σx⁴ outside the
/// calculation range must not hide a perfectly good mean. The
/// saturated sum surfaces as ±∞ and recalling it is a Math ERROR.
#[derive(Clone, Copy)]
struct Acc(Option<Dec>);

impl Acc {
    fn new() -> Self { Acc(Some(Dec::zero())) }
    fn add_term(&mut self, term: Result<Dec, String>) {
        self.0 = match (self.0, term) {
            (Some(total), Ok(t)) => total.add(t).ok(),
            _ => None,
        };
    }
    fn value(self, sign_hint: f64) -> f64 {
        match self.0 {
            Some(d) => d.to_f64(),
            None => if sign_hint < 0.0 { f64::NEG_INFINITY } else { f64::INFINITY },
        }
    }
}

/// The eight STAT calculation types, in calculator menu order.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum StatType {
    OneVar,
    Linear,    // A+BX
    Quadratic, // _+CX2
    Ln,        // lnX
    ExpE,      // e^X:   y = A·e^(B·x)
    ExpAB,     // A·B^X: y = A·B^x
    Power,     // A·X^B: y = A·x^B
    Inverse,   // 1/X:   y = A + B/x
}

impl StatType {
    pub fn from_digit(digit: i32) -> Option<Self> {
        Some(match digit {
            1 => StatType::OneVar,
            2 => StatType::Linear,
            3 => StatType::Quadratic,
            4 => StatType::Ln,
            5 => StatType::ExpE,
            6 => StatType::ExpAB,
            7 => StatType::Power,
            8 => StatType::Inverse,
            _ => return None,
        })
    }

    /// Menu label as shown on the calculator's STAT type screen.
    pub fn menu_label(self) -> &'static str {
        match self {
            StatType::OneVar => "1-VAR",
            StatType::Linear => "A+BX",
            StatType::Quadratic => "_+CX2",
            StatType::Ln => "lnX",
            StatType::ExpE => "e^X",
            StatType::ExpAB => "A·B^X",
            StatType::Power => "A·X^B",
            StatType::Inverse => "1/X",
        }
    }

    pub fn is_paired(self) -> bool {
        self != StatType::OneVar
    }
}

/// One entered data row. `y` is unused (0.0) for 1-VAR; `freq` is 1.0
/// when the frequency column is switched off.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StatRow {
    pub x: f64,
    pub y: f64,
    pub freq: f64,
}

impl StatRow {
    pub fn new(x: f64, y: f64, freq: f64) -> Self {
        Self { x, y, freq }
    }
}

/// Weighted summary statistics. `s_*` is the sample standard deviation
/// (denominator n-1); it is `None` when n <= 1, where the calculator
/// reports Math ERROR. `sigma_*` is the population deviation (÷ n).
#[derive(Clone, Copy, Debug)]
pub struct Summary {
    pub n: f64,
    pub sum_x: f64,
    pub sum_x2: f64,
    /// Σx³ / Σx⁴: paired Sum-menu items (6 and 8). Computed for
    /// 1-VAR too, but not recallable there (the manual marks only
    /// Σx² and Σx as single-variable Sum items).
    pub sum_x3: f64,
    pub sum_x4: f64,
    pub mean_x: f64,
    pub sigma_x: f64,
    pub s_x: Option<f64>,
    pub min_x: f64,
    pub max_x: f64,
    /// First quartile / median / third quartile (1-VAR MinMax
    /// items 3-5); `None` for paired types. Quartiles are the
    /// medians of the lower/upper halves of the sorted data, the
    /// median itself excluded from both halves when n is odd
    /// (and Q1 = med = Q3 for a single value).
    pub q1: Option<f64>,
    pub med: Option<f64>,
    pub q3: Option<f64>,
    // Paired-variable figures; all zero for 1-VAR.
    pub sum_y: f64,
    pub sum_y2: f64,
    pub sum_xy: f64,
    pub sum_x2y: f64,
    pub mean_y: f64,
    pub sigma_y: f64,
    pub s_y: Option<f64>,
    pub min_y: f64,
    pub max_y: f64,
}

fn check_rows(rows: &[StatRow]) -> Result<(), String> {
    if rows.is_empty() {
        return Err("Math ERROR".into());
    }
    for r in rows {
        if !r.x.is_finite() || !r.y.is_finite() || !r.freq.is_finite() || r.freq <= 0.0 {
            return Err("Math ERROR".into());
        }
    }
    Ok(())
}

/// Sorted (value, frequency) pairs plus the value at a 0-based
/// position in the frequency-expanded data, without expanding:
/// frequencies can be large even though the editor has few lines.
fn sorted_x(rows: &[StatRow]) -> Vec<(f64, f64)> {
    let mut v: Vec<(f64, f64)> = rows.iter().map(|r| (r.x, r.freq)).collect();
    v.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap());
    v
}

fn kth(sorted: &[(f64, f64)], mut k: f64) -> f64 {
    for &(value, freq) in sorted {
        if k < freq {
            return value;
        }
        k -= freq;
    }
    sorted.last().map(|&(v, _)| v).unwrap_or(0.0)
}

/// Median of the expanded positions `start .. start + count`
/// (count >= 1), averaged in decimal when the count is even.
fn median_of(sorted: &[(f64, f64)], start: f64, count: f64) -> Result<f64, String> {
    if count % 2.0 == 1.0 {
        Ok(kth(sorted, start + (count - 1.0) / 2.0))
    } else {
        let a = dec(kth(sorted, start + count / 2.0 - 1.0))?;
        let b = dec(kth(sorted, start + count / 2.0))?;
        Ok(a.add(b)?.div(dec(2.0)?)?.to_f64())
    }
}

/// Q1 / med / Q3 for 1-VAR data. With an integer total frequency
/// the data is treated as expanded and the quartiles are the
/// medians of the two halves (median excluded when n is odd).
/// A fractional frequency cannot be expanded, so the cumulative-
/// frequency-ratio rule is used instead: the first value whose
/// cumulative ratio passes the quartile point, averaged with the
/// next value when the ratio lands exactly on it.
fn quartiles(rows: &[StatRow]) -> Result<(f64, f64, f64), String> {
    let sorted = sorted_x(rows);
    let n: f64 = sorted.iter().map(|&(_, f)| f).sum();
    if n.fract() == 0.0 && sorted.iter().all(|&(_, f)| f.fract() == 0.0) {
        if n <= 1.0 {
            let v = sorted[0].0;
            return Ok((v, v, v));
        }
        let half = (n / 2.0).floor();
        let med = median_of(&sorted, 0.0, n)?;
        let q1 = median_of(&sorted, 0.0, half)?;
        let q3 = median_of(&sorted, n - half, half)?;
        return Ok((q1, med, q3));
    }
    let at_ratio = |ratio: f64| -> Result<f64, String> {
        let mut cumulative = 0.0;
        for (i, &(value, freq)) in sorted.iter().enumerate() {
            cumulative += freq;
            let r = cumulative / n;
            if r > ratio {
                return Ok(value);
            }
            if r == ratio {
                return match sorted.get(i + 1) {
                    Some(&(next, _)) => {
                        Ok(dec(value)?.add(dec(next)?)?.div(dec(2.0)?)?.to_f64())
                    }
                    None => Ok(value),
                };
            }
        }
        Ok(sorted.last().unwrap().0)
    };
    Ok((at_ratio(0.25)?, at_ratio(0.5)?, at_ratio(0.75)?))
}

pub fn summarize(kind: StatType, rows: &[StatRow]) -> Result<Summary, String> {
    check_rows(rows)?;
    let paired = kind.is_paired();
    // Decimal triples: every entered value at 15 significant digits.
    let mut data: Vec<(Dec, Dec, Dec)> = Vec::with_capacity(rows.len());
    for r in rows {
        data.push((dec(r.x)?, dec(r.y)?, dec(r.freq)?));
    }
    let mut n = Dec::zero();
    let (mut sum_x, mut sum_x2) = (Dec::zero(), Dec::zero());
    let (mut sum_x3, mut sum_x4) = (Acc::new(), Acc::new());
    let (mut sum_y, mut sum_y2, mut sum_xy) = (Dec::zero(), Dec::zero(), Dec::zero());
    let mut sum_x2y = Acc::new();
    for &(x, y, f) in &data {
        n = n.add(f)?;
        sum_x = sum_x.add(f.mul(x)?)?;
        let x2 = x.mul(x)?;
        sum_x2 = sum_x2.add(f.mul(x2)?)?;
        sum_x3.add_term(x2.mul(x).and_then(|x3| f.mul(x3)));
        sum_x4.add_term(x2.mul(x2).and_then(|x4| f.mul(x4)));
        if paired {
            sum_y = sum_y.add(f.mul(y)?)?;
            sum_y2 = sum_y2.add(f.mul(y.mul(y)?)?)?;
            sum_xy = sum_xy.add(f.mul(x.mul(y)?)?)?;
            sum_x2y.add_term(x2.mul(y).and_then(|t| f.mul(t)));
        }
    }
    let mean_x = sum_x.div(n)?;
    let mean_y = if paired { sum_y.div(n)? } else { Dec::zero() };
    // Two-pass centred sums in decimal: Σx²-n·x̄² cancels badly
    // for large x, and the centred form is what the device's
    // 15-digit arithmetic can carry without losing the deviation.
    let (mut ss_x, mut ss_y) = (Dec::zero(), Dec::zero());
    for &(x, y, f) in &data {
        let dx = x.sub(mean_x)?;
        ss_x = ss_x.add(f.mul(dx.mul(dx)?)?)?;
        if paired {
            let dy = y.sub(mean_y)?;
            ss_y = ss_y.add(f.mul(dy.mul(dy)?)?)?;
        }
    }
    let sigma = |ss: Dec| -> Result<f64, String> { Ok(ss.div(n)?.sqrt()?.to_f64()) };
    let sample = |ss: Dec| -> Result<Option<f64>, String> {
        if n.to_f64() > 1.0 {
            Ok(Some(ss.div(n.sub(Dec::one())?)?.sqrt()?.to_f64()))
        } else {
            Ok(None)
        }
    };
    let (q1, med, q3) = if paired {
        (None, None, None)
    } else {
        let (a, b, c) = quartiles(rows)?;
        (Some(a), Some(b), Some(c))
    };
    // Sign hints only matter if a higher sum saturated to ±∞.
    let x3_hint: f64 = rows.iter().map(|r| r.freq * r.x.powi(3)).sum();
    let x2y_hint: f64 = rows.iter().map(|r| r.freq * r.x * r.x * r.y).sum();
    Ok(Summary {
        n: n.to_f64(),
        sum_x: sum_x.to_f64(),
        sum_x2: sum_x2.to_f64(),
        sum_x3: sum_x3.value(x3_hint),
        sum_x4: sum_x4.value(1.0),
        mean_x: mean_x.to_f64(),
        sigma_x: sigma(ss_x)?,
        s_x: sample(ss_x)?,
        min_x: rows.iter().map(|r| r.x).fold(f64::INFINITY, f64::min),
        max_x: rows.iter().map(|r| r.x).fold(f64::NEG_INFINITY, f64::max),
        q1,
        med,
        q3,
        sum_y: sum_y.to_f64(),
        sum_y2: sum_y2.to_f64(),
        sum_xy: sum_xy.to_f64(),
        sum_x2y: sum_x2y.value(x2y_hint),
        mean_y: mean_y.to_f64(),
        sigma_y: if paired { sigma(ss_y)? } else { 0.0 },
        s_y: if paired { sample(ss_y)? } else { None },
        min_y: if paired {
            rows.iter().map(|r| r.y).fold(f64::INFINITY, f64::min)
        } else {
            0.0
        },
        max_y: if paired {
            rows.iter().map(|r| r.y).fold(f64::NEG_INFINITY, f64::max)
        } else {
            0.0
        },
    })
}

/// Standard-normal probabilities of the 1-VAR Distr sub-menu.
/// P(t) is the left tail, Q(t) the signed area from the mean to
/// t, and R(t) the right tail, so P(t) = 1/2 + Q(t) and
/// R(t) = 1/2 − Q(t) for every t, negative included.
pub fn normal_p(t: f64) -> f64 {
    normal_cdf_z(t)
}
pub fn normal_q(t: f64) -> f64 {
    normal_cdf_z(t) - 0.5
}
pub fn normal_r(t: f64) -> f64 {
    normal_cdf_z(-t)
}

/// ▶t: the normalised variate (x − x̄) / σx of the 1-VAR data,
/// with the population deviation σx. A constant data set has
/// σx = 0 and is a Math ERROR, as is any paired type (the Distr
/// sub-menu exists only while 1-VAR is selected).
pub fn normalized_variate(kind: StatType, rows: &[StatRow], x: f64) -> Result<f64, String> {
    if kind.is_paired() || !x.is_finite() {
        return Err("Math ERROR".into());
    }
    let summary = summarize(kind, rows)?;
    if summary.sigma_x == 0.0 {
        return Err("Math ERROR".into());
    }
    // Decimal quotient of the decimal mean/deviation.
    let t = dec(x)?
        .sub(dec(summary.mean_x)?)?
        .div(dec(summary.sigma_x)?)?
        .to_f64();
    if t.is_finite() {
        Ok(t)
    } else {
        Err("Math ERROR".into())
    }
}

/// A fitted regression. `c` is only set for quadratic; `r` (correlation
/// coefficient of the linearised fit) is unset for quadratic, matching
/// the calculator, whose Reg menu then offers C / x̂1 / x̂2 instead.
#[derive(Clone, Copy, Debug)]
pub struct Regression {
    pub kind: StatType,
    pub a: f64,
    pub b: f64,
    pub c: Option<f64>,
    pub r: Option<f64>,
}

/// Weighted straight-line fit of v on u in decimal; returns
/// (intercept, slope, r). The points arrive already linearised:
/// for lnX / e^X / A·B^X / A·X^B the ln/exp transform itself is
/// f64-seeded, but every accumulation below is Decimal15.
fn fit_line(points: &[(Dec, Dec, Dec)]) -> Result<(Dec, Dec, Dec), String> {
    let mut n = Dec::zero();
    let (mut sum_u, mut sum_v) = (Dec::zero(), Dec::zero());
    for &(u, v, w) in points {
        n = n.add(w)?;
        sum_u = sum_u.add(w.mul(u)?)?;
        sum_v = sum_v.add(w.mul(v)?)?;
    }
    let mean_u = sum_u.div(n)?;
    let mean_v = sum_v.div(n)?;
    let (mut s_uu, mut s_uv, mut s_vv) = (Dec::zero(), Dec::zero(), Dec::zero());
    for &(u, v, w) in points {
        let du = u.sub(mean_u)?;
        let dv = v.sub(mean_v)?;
        s_uu = s_uu.add(w.mul(du.mul(du)?)?)?;
        s_uv = s_uv.add(w.mul(du.mul(dv)?)?)?;
        s_vv = s_vv.add(w.mul(dv.mul(dv)?)?)?;
    }
    if s_uu.is_zero() {
        // All (transformed) x identical: slope undefined.
        return Err("Math ERROR".into());
    }
    let slope = s_uv.div(s_uu)?;
    let intercept = mean_v.sub(slope.mul(mean_u)?)?;
    let r = if s_vv.is_zero() {
        // Constant y: a perfect horizontal fit; the fit itself is
        // exact. Report r = 1 (s_vv = 0 forces s_uv = 0).
        Dec::one()
    } else {
        let denom = s_uu.sqrt()?.mul(s_vv.sqrt()?)?;
        let r = s_uv.div(denom)?.to_f64().clamp(-1.0, 1.0);
        dec(r)?
    };
    Ok((intercept, slope, r))
}

/// Weighted quadratic fit y = A + B·x + C·x², normal equations
/// accumulated and solved in decimal. Solved in the shifted
/// variable u = x − x̄ for conditioning, then converted back.
fn fit_quadratic(rows: &[StatRow]) -> Result<(Dec, Dec, Dec), String> {
    // Fewer than three distinct x values cannot determine a
    // quadratic; checked exactly, because decimal elimination
    // leaves a rounding-residue pivot instead of an exact zero.
    let mut xs: Vec<f64> = rows.iter().map(|r| r.x).collect();
    xs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    xs.dedup();
    if xs.len() < 3 {
        return Err("Math ERROR".into());
    }
    let mut data: Vec<(Dec, Dec, Dec)> = Vec::with_capacity(rows.len());
    for r in rows {
        data.push((dec(r.x)?, dec(r.y)?, dec(r.freq)?));
    }
    let mut n = Dec::zero();
    let mut sum_x = Dec::zero();
    for &(x, _, f) in &data {
        n = n.add(f)?;
        sum_x = sum_x.add(f.mul(x)?)?;
    }
    let mean_x = sum_x.div(n)?;
    // Normal equations for y = α + β·u + γ·u².
    let mut m = [[Dec::zero(); 4]; 3];
    for &(x, y, f) in &data {
        let u = x.sub(mean_x)?;
        let powers = [Dec::one(), u, u.mul(u)?];
        for i in 0..3 {
            for j in 0..3 {
                m[i][j] = m[i][j].add(f.mul(powers[i].mul(powers[j])?)?)?;
            }
            m[i][3] = m[i][3].add(f.mul(powers[i].mul(y)?)?)?;
        }
    }
    // Gaussian elimination with partial pivoting (pivot choice by
    // magnitude; the arithmetic itself stays decimal).
    for col in 0..3 {
        let piv = (col..3)
            .max_by(|&a, &b| {
                m[a][col].to_f64().abs().partial_cmp(&m[b][col].to_f64().abs()).unwrap()
            })
            .unwrap();
        if m[piv][col].is_zero() {
            // Fewer than three distinct x values.
            return Err("Math ERROR".into());
        }
        m.swap(col, piv);
        for row in 0..3 {
            if row != col {
                let f = m[row][col].div(m[col][col])?;
                for k in col..4 {
                    m[row][k] = m[row][k].sub(f.mul(m[col][k])?)?;
                }
            }
        }
    }
    let alpha = m[0][3].div(m[0][0])?;
    let beta = m[1][3].div(m[1][1])?;
    let gamma = m[2][3].div(m[2][2])?;
    let two = dec(2.0)?;
    let c = gamma;
    let b = beta.sub(two.mul(gamma)?.mul(mean_x)?)?;
    let a = alpha
        .sub(beta.mul(mean_x)?)?
        .add(gamma.mul(mean_x)?.mul(mean_x)?)?;
    Ok((a, b, c))
}

pub fn regress(kind: StatType, rows: &[StatRow]) -> Result<Regression, String> {
    check_rows(rows)?;
    if !kind.is_paired() {
        return Err("Math ERROR".into());
    }
    if kind == StatType::Quadratic {
        let (a, b, c) = fit_quadratic(rows)?;
        return Ok(Regression {
            kind,
            a: a.to_f64(),
            b: b.to_f64(),
            c: Some(c.to_f64()),
            r: None,
        });
    }
    // Linearise: fit v = p + q·u, then map (p, q) back to (A, B).
    // Linear and Inverse points are exact decimal transforms;
    // the ln transforms seed from f64 (see module docs).
    let mut points: Vec<(Dec, Dec, Dec)> = Vec::with_capacity(rows.len());
    for r in rows {
        let (u, v) = match kind {
            StatType::Linear => (dec(r.x)?, dec(r.y)?),
            StatType::Ln => {
                if r.x <= 0.0 {
                    return Err("Math ERROR".into());
                }
                (dec(r.x.ln())?, dec(r.y)?)
            }
            StatType::ExpE | StatType::ExpAB => {
                if r.y <= 0.0 {
                    return Err("Math ERROR".into());
                }
                (dec(r.x)?, dec(r.y.ln())?)
            }
            StatType::Power => {
                if r.x <= 0.0 || r.y <= 0.0 {
                    return Err("Math ERROR".into());
                }
                (dec(r.x.ln())?, dec(r.y.ln())?)
            }
            StatType::Inverse => {
                if r.x == 0.0 {
                    return Err("Math ERROR".into());
                }
                (Dec::one().div(dec(r.x)?)?, dec(r.y)?)
            }
            StatType::OneVar | StatType::Quadratic => unreachable!(),
        };
        points.push((u, v, dec(r.freq)?));
    }
    let (p, q, r) = fit_line(&points)?;
    let (a, b) = match kind {
        StatType::Linear | StatType::Ln | StatType::Inverse => (p.to_f64(), q.to_f64()),
        StatType::ExpE | StatType::Power => (p.to_f64().exp(), q.to_f64()),
        StatType::ExpAB => (p.to_f64().exp(), q.to_f64().exp()),
        StatType::OneVar | StatType::Quadratic => unreachable!(),
    };
    let r = r.to_f64();
    if !a.is_finite() || !b.is_finite() {
        return Err("Math ERROR".into());
    }
    Ok(Regression {
        kind,
        a,
        b,
        c: None,
        r: Some(r),
    })
}

impl Regression {
    /// ŷ: estimated y for a given x.
    pub fn estimate_y(&self, x: f64) -> Result<f64, String> {
        let y = match self.kind {
            StatType::Linear => self.a + self.b * x,
            StatType::Quadratic => self.a + self.b * x + self.c.unwrap_or(0.0) * x * x,
            StatType::Ln => {
                if x <= 0.0 {
                    return Err("Math ERROR".into());
                }
                self.a + self.b * x.ln()
            }
            StatType::ExpE => self.a * (self.b * x).exp(),
            StatType::ExpAB => {
                if self.b < 0.0 {
                    return Err("Math ERROR".into());
                }
                self.a * self.b.powf(x)
            }
            StatType::Power => {
                if x < 0.0 || (x == 0.0 && self.b <= 0.0) {
                    return Err("Math ERROR".into());
                }
                self.a * x.powf(self.b)
            }
            StatType::Inverse => {
                if x == 0.0 {
                    return Err("Math ERROR".into());
                }
                self.a + self.b / x
            }
            StatType::OneVar => return Err("Math ERROR".into()),
        };
        if y.is_finite() {
            Ok(y)
        } else {
            Err("Math ERROR".into())
        }
    }

    /// x̂: estimated x for a given y. Quadratic yields both roots
    /// (x̂1, x̂2); every other type yields a single value, returned
    /// twice so callers can index uniformly. x̂1 uses the +√ branch.
    pub fn estimate_x(&self, y: f64) -> Result<(f64, f64), String> {
        let single = |v: f64| {
            if v.is_finite() {
                Ok((v, v))
            } else {
                Err("Math ERROR".to_string())
            }
        };
        match self.kind {
            StatType::Linear => {
                if self.b == 0.0 {
                    return Err("Math ERROR".into());
                }
                single((y - self.a) / self.b)
            }
            StatType::Quadratic => {
                let c = self.c.unwrap_or(0.0);
                if c == 0.0 {
                    if self.b == 0.0 {
                        return Err("Math ERROR".into());
                    }
                    return single((y - self.a) / self.b);
                }
                let disc = self.b * self.b - 4.0 * c * (self.a - y);
                if disc < 0.0 {
                    return Err("Math ERROR".into());
                }
                let sq = disc.sqrt();
                let x1 = (-self.b + sq) / (2.0 * c);
                let x2 = (-self.b - sq) / (2.0 * c);
                if x1.is_finite() && x2.is_finite() {
                    Ok((x1, x2))
                } else {
                    Err("Math ERROR".into())
                }
            }
            StatType::Ln => {
                if self.b == 0.0 {
                    return Err("Math ERROR".into());
                }
                single(((y - self.a) / self.b).exp())
            }
            StatType::ExpE => {
                if self.b == 0.0 || self.a == 0.0 || y / self.a <= 0.0 {
                    return Err("Math ERROR".into());
                }
                single((y / self.a).ln() / self.b)
            }
            StatType::ExpAB => {
                if self.a == 0.0 || y / self.a <= 0.0 || self.b <= 0.0 || self.b == 1.0 {
                    return Err("Math ERROR".into());
                }
                single((y / self.a).ln() / self.b.ln())
            }
            StatType::Power => {
                if self.b == 0.0 || self.a == 0.0 || y / self.a <= 0.0 {
                    return Err("Math ERROR".into());
                }
                single((y / self.a).powf(1.0 / self.b))
            }
            StatType::Inverse => {
                if y == self.a {
                    return Err("Math ERROR".into());
                }
                single(self.b / (y - self.a))
            }
            StatType::OneVar => Err("Math ERROR".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(pairs: &[(f64, f64)]) -> Vec<StatRow> {
        pairs
            .iter()
            .map(|&(x, y)| StatRow::new(x, y, 1.0))
            .collect()
    }
    fn close(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1e-9 * (1.0 + expected.abs()),
            "expected {expected}, got {actual}"
        );
    }

    #[test]
    fn menu_digits_map_to_types() {
        assert_eq!(StatType::from_digit(1), Some(StatType::OneVar));
        assert_eq!(StatType::from_digit(3), Some(StatType::Quadratic));
        assert_eq!(StatType::from_digit(8), Some(StatType::Inverse));
        assert_eq!(StatType::from_digit(9), None);
        assert!(!StatType::OneVar.is_paired());
        assert!(StatType::Inverse.is_paired());
    }

    #[test]
    fn one_var_summary() {
        // Classic textbook set: mean 5, sigma 2, s = sqrt(32/7).
        let data: Vec<StatRow> = [2.0, 4.0, 4.0, 4.0, 5.0, 5.0, 7.0, 9.0]
            .iter()
            .map(|&x| StatRow::new(x, 0.0, 1.0))
            .collect();
        let s = summarize(StatType::OneVar, &data).unwrap();
        close(s.n, 8.0);
        close(s.sum_x, 40.0);
        close(s.sum_x2, 232.0);
        close(s.mean_x, 5.0);
        close(s.sigma_x, 2.0);
        close(s.s_x.unwrap(), (32.0f64 / 7.0).sqrt());
        close(s.min_x, 2.0);
        close(s.max_x, 9.0);
    }

    #[test]
    fn frequency_weights_everything() {
        // x=10 three times, x=20 once: same as entering 10,10,10,20.
        let weighted = vec![StatRow::new(10.0, 0.0, 3.0), StatRow::new(20.0, 0.0, 1.0)];
        let expanded: Vec<StatRow> = [10.0, 10.0, 10.0, 20.0]
            .iter()
            .map(|&x| StatRow::new(x, 0.0, 1.0))
            .collect();
        let a = summarize(StatType::OneVar, &weighted).unwrap();
        let b = summarize(StatType::OneVar, &expanded).unwrap();
        close(a.n, 4.0);
        close(a.mean_x, b.mean_x);
        close(a.sigma_x, b.sigma_x);
        close(a.s_x.unwrap(), b.s_x.unwrap());
        close(a.sum_x2, b.sum_x2);
    }

    #[test]
    fn sample_deviation_undefined_for_single_value() {
        let s = summarize(StatType::OneVar, &[StatRow::new(7.0, 0.0, 1.0)]).unwrap();
        close(s.sigma_x, 0.0);
        assert_eq!(s.s_x, None);
        // ...but a frequency of 2 makes n=2, so s is defined (and 0).
        let s = summarize(StatType::OneVar, &[StatRow::new(7.0, 0.0, 2.0)]).unwrap();
        close(s.s_x.unwrap(), 0.0);
    }

    #[test]
    fn invalid_rows_are_math_errors() {
        assert!(summarize(StatType::OneVar, &[]).is_err());
        assert!(summarize(StatType::OneVar, &[StatRow::new(1.0, 0.0, 0.0)]).is_err());
        assert!(summarize(StatType::OneVar, &[StatRow::new(1.0, 0.0, -2.0)]).is_err());
        assert!(regress(StatType::OneVar, &rows(&[(1.0, 2.0), (2.0, 3.0)])).is_err());
    }

    #[test]
    fn linear_regression_and_estimates() {
        // y = 1 + 2x exactly.
        let reg = regress(
            StatType::Linear,
            &rows(&[(1.0, 3.0), (2.0, 5.0), (3.0, 7.0), (4.0, 9.0)]),
        )
        .unwrap();
        close(reg.a, 1.0);
        close(reg.b, 2.0);
        close(reg.r.unwrap(), 1.0);
        assert_eq!(reg.c, None);
        close(reg.estimate_y(10.0).unwrap(), 21.0);
        close(reg.estimate_x(21.0).unwrap().0, 10.0);
    }

    #[test]
    fn linear_regression_known_values() {
        // Hand-computed: x=1..5, y=2,4,5,4,5 -> B=0.6, A=2.2, r=0.6/sqrt(0.6*... )
        let reg = regress(
            StatType::Linear,
            &rows(&[(1.0, 2.0), (2.0, 4.0), (3.0, 5.0), (4.0, 4.0), (5.0, 5.0)]),
        )
        .unwrap();
        close(reg.b, 0.6);
        close(reg.a, 2.2);
        // Sxy=6, Sxx=10, Syy=6 -> r = 6/sqrt(60)
        close(reg.r.unwrap(), 6.0 / 60.0f64.sqrt());
        close(reg.estimate_y(0.0).unwrap(), 2.2);
    }

    #[test]
    fn weighted_regression_matches_expanded() {
        let weighted = vec![
            StatRow::new(1.0, 2.0, 2.0),
            StatRow::new(2.0, 3.0, 1.0),
            StatRow::new(3.0, 5.0, 3.0),
        ];
        let expanded = rows(&[
            (1.0, 2.0),
            (1.0, 2.0),
            (2.0, 3.0),
            (3.0, 5.0),
            (3.0, 5.0),
            (3.0, 5.0),
        ]);
        let a = regress(StatType::Linear, &weighted).unwrap();
        let b = regress(StatType::Linear, &expanded).unwrap();
        close(a.a, b.a);
        close(a.b, b.b);
        close(a.r.unwrap(), b.r.unwrap());
    }

    #[test]
    fn quadratic_regression_and_two_x_estimates() {
        // y = 1 - 2x + 3x²
        let data: Vec<StatRow> = (0..5)
            .map(|i| {
                let x = i as f64;
                StatRow::new(x, 1.0 - 2.0 * x + 3.0 * x * x, 1.0)
            })
            .collect();
        let reg = regress(StatType::Quadratic, &data).unwrap();
        close(reg.a, 1.0);
        close(reg.b, -2.0);
        close(reg.c.unwrap(), 3.0);
        assert_eq!(reg.r, None);
        close(reg.estimate_y(2.0).unwrap(), 9.0);
        // 3x²-2x+1 = 9 -> x = 2 or x = -4/3; x̂1 is the +√ root.
        let (x1, x2) = reg.estimate_x(9.0).unwrap();
        close(x1, 2.0);
        close(x2, -4.0 / 3.0);
        // Below the vertex value (2/3) there is no real estimate.
        assert!(reg.estimate_x(0.0).is_err());
    }

    #[test]
    fn ln_regression() {
        // y = 2 + 3 ln x
        let data: Vec<StatRow> = [1.0, std::f64::consts::E, std::f64::consts::E.powi(2)]
            .iter()
            .map(|&x| StatRow::new(x, 2.0 + 3.0 * x.ln(), 1.0))
            .collect();
        let reg = regress(StatType::Ln, &data).unwrap();
        close(reg.a, 2.0);
        close(reg.b, 3.0);
        close(reg.r.unwrap(), 1.0);
        close(reg.estimate_y(std::f64::consts::E.powi(3)).unwrap(), 11.0);
        close(reg.estimate_x(11.0).unwrap().0, std::f64::consts::E.powi(3));
        assert!(reg.estimate_y(0.0).is_err());
        assert!(regress(StatType::Ln, &rows(&[(-1.0, 1.0), (1.0, 2.0)])).is_err());
    }

    #[test]
    fn exp_e_regression() {
        // y = 3·e^(0.5x)
        let data: Vec<StatRow> = (0..4)
            .map(|i| {
                let x = i as f64;
                StatRow::new(x, 3.0 * (0.5 * x).exp(), 1.0)
            })
            .collect();
        let reg = regress(StatType::ExpE, &data).unwrap();
        close(reg.a, 3.0);
        close(reg.b, 0.5);
        close(reg.estimate_y(4.0).unwrap(), 3.0 * 2.0f64.exp());
        close(reg.estimate_x(3.0 * 2.0f64.exp()).unwrap().0, 4.0);
        assert!(reg.estimate_x(-1.0).is_err());
        assert!(regress(StatType::ExpE, &rows(&[(0.0, -1.0), (1.0, 2.0)])).is_err());
    }

    #[test]
    fn exp_ab_regression() {
        // y = 2·3^x
        let reg = regress(
            StatType::ExpAB,
            &rows(&[(0.0, 2.0), (1.0, 6.0), (2.0, 18.0), (3.0, 54.0)]),
        )
        .unwrap();
        close(reg.a, 2.0);
        close(reg.b, 3.0);
        close(reg.estimate_y(4.0).unwrap(), 162.0);
        close(reg.estimate_x(162.0).unwrap().0, 4.0);
    }

    #[test]
    fn power_regression() {
        // y = 4·x^0.5
        let reg = regress(
            StatType::Power,
            &rows(&[(1.0, 4.0), (4.0, 8.0), (9.0, 12.0), (16.0, 16.0)]),
        )
        .unwrap();
        close(reg.a, 4.0);
        close(reg.b, 0.5);
        close(reg.estimate_y(25.0).unwrap(), 20.0);
        close(reg.estimate_x(20.0).unwrap().0, 25.0);
        assert!(reg.estimate_y(-4.0).is_err());
        assert!(regress(StatType::Power, &rows(&[(0.0, 1.0), (1.0, 2.0)])).is_err());
    }

    #[test]
    fn inverse_regression() {
        // y = 1 + 6/x
        let reg = regress(
            StatType::Inverse,
            &rows(&[(1.0, 7.0), (2.0, 4.0), (3.0, 3.0), (6.0, 2.0)]),
        )
        .unwrap();
        close(reg.a, 1.0);
        close(reg.b, 6.0);
        close(reg.estimate_y(12.0).unwrap(), 1.5);
        close(reg.estimate_x(1.5).unwrap().0, 12.0);
        assert!(reg.estimate_y(0.0).is_err());
        assert!(reg.estimate_x(reg.a).is_err()); // y == A: no finite x
        assert!(regress(StatType::Inverse, &rows(&[(0.0, 1.0), (1.0, 2.0)])).is_err());
    }

    #[test]
    fn degenerate_regressions_are_math_errors() {
        // Constant x: slope undefined for every paired type.
        assert!(regress(StatType::Linear, &rows(&[(2.0, 1.0), (2.0, 3.0)])).is_err());
        // Quadratic needs three distinct x values.
        assert!(regress(
            StatType::Quadratic,
            &rows(&[(1.0, 1.0), (2.0, 4.0), (2.0, 4.0)])
        )
        .is_err());
        // Constant y fits exactly with B=0, but x̂ is then undefined.
        let reg = regress(
            StatType::Linear,
            &rows(&[(1.0, 5.0), (2.0, 5.0), (3.0, 5.0)]),
        )
        .unwrap();
        close(reg.a, 5.0);
        close(reg.b, 0.0);
        close(reg.estimate_y(99.0).unwrap(), 5.0);
        assert!(reg.estimate_x(5.0).is_err());
    }

    #[test]
    fn paired_summary_figures() {
        let s = summarize(
            StatType::Linear,
            &rows(&[(1.0, 3.0), (2.0, 5.0), (3.0, 7.0)]),
        )
        .unwrap();
        close(s.n, 3.0);
        close(s.sum_y, 15.0);
        close(s.sum_y2, 83.0);
        close(s.sum_xy, 34.0);
        close(s.mean_y, 5.0);
        close(s.min_y, 3.0);
        close(s.max_y, 7.0);
        close(s.sigma_y, (8.0f64 / 3.0).sqrt());
        close(s.s_y.unwrap(), 2.0);
    }

    #[test]
    fn higher_sums_for_paired_sum_menu() {
        // (1,3),(2,5),(3,7): Σx³=1+8+27, Σx⁴=1+16+81,
        // Σx²y=3+20+63.
        let s = summarize(
            StatType::Linear,
            &rows(&[(1.0, 3.0), (2.0, 5.0), (3.0, 7.0)]),
        )
        .unwrap();
        close(s.sum_x3, 36.0);
        close(s.sum_x4, 98.0);
        close(s.sum_x2y, 86.0);
        // Frequency-weighted: (2,3) twice counts twice.
        let s = summarize(StatType::Linear, &[StatRow::new(2.0, 3.0, 2.0)]).unwrap();
        close(s.sum_x3, 16.0);
        close(s.sum_x4, 32.0);
        close(s.sum_x2y, 24.0);
    }

    #[test]
    fn quartiles_median_of_halves() {
        let one = |xs: &[f64]| {
            let data: Vec<StatRow> =
                xs.iter().map(|&x| StatRow::new(x, 0.0, 1.0)).collect();
            summarize(StatType::OneVar, &data).unwrap()
        };
        // Odd n: median excluded from both halves.
        let s = one(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0]);
        close(s.q1.unwrap(), 2.0);
        close(s.med.unwrap(), 4.0);
        close(s.q3.unwrap(), 6.0);
        // Even n: halves are the bottom/top n/2, medians averaged.
        let s = one(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]);
        close(s.q1.unwrap(), 2.5);
        close(s.med.unwrap(), 4.5);
        close(s.q3.unwrap(), 6.5);
        // Unsorted input and the single-value case.
        let s = one(&[9.0, 1.0, 5.0]);
        close(s.q1.unwrap(), 1.0);
        close(s.med.unwrap(), 5.0);
        close(s.q3.unwrap(), 9.0);
        let s = one(&[7.0]);
        close(s.q1.unwrap(), 7.0);
        close(s.med.unwrap(), 7.0);
        close(s.q3.unwrap(), 7.0);
        // Frequencies expand: {1;1, 2;2, 3;3, 4;2, 5;1} is
        // 1,2,2,3,3,3,4,4,5 (the manual's FREQ example).
        let data = vec![
            StatRow::new(1.0, 0.0, 1.0),
            StatRow::new(2.0, 0.0, 2.0),
            StatRow::new(3.0, 0.0, 3.0),
            StatRow::new(4.0, 0.0, 2.0),
            StatRow::new(5.0, 0.0, 1.0),
        ];
        let s = summarize(StatType::OneVar, &data).unwrap();
        close(s.q1.unwrap(), 2.0);
        close(s.med.unwrap(), 3.0);
        close(s.q3.unwrap(), 4.0);
        // Paired types have no quartiles.
        let s = summarize(StatType::Linear, &rows(&[(1.0, 2.0), (3.0, 4.0)])).unwrap();
        assert_eq!(s.q1, None);
        assert_eq!(s.med, None);
        assert_eq!(s.q3, None);
    }

    #[test]
    fn normal_distr_functions() {
        // Known standard-normal values at t = 1 and t = 0.
        close(normal_p(1.0), 0.8413447460685429);
        close(normal_q(1.0), 0.3413447460685429);
        close(normal_r(1.0), 0.15865525393145707);
        close(normal_p(0.0), 0.5);
        close(normal_q(0.0), 0.0);
        close(normal_r(0.0), 0.5);
        // Signed Q and the P = 1/2+Q, R = 1/2-Q identities hold
        // for negative t too.
        close(normal_q(-1.0), -0.3413447460685429);
        close(normal_p(-1.0), 0.15865525393145707);
        close(normal_r(-1.0), 0.8413447460685429);
        for t in [-3.0, -0.762, 0.5, 2.5] {
            close(normal_p(t) + normal_r(t), 1.0);
            close(normal_p(t) - normal_q(t), 0.5);
        }
    }

    #[test]
    fn normalized_variate_manual_example() {
        // Manual example (Fix 3): {x;freq} = {0;1, 1;2, 2;1, 3;2,
        // 4;2, 5;2, 6;3, 7;4, 9;2, 10;1}; at x = 3 the normalised
        // variate is -0.762 and P(t) there is 0.223.
        let data: Vec<StatRow> = [
            (0.0, 1.0), (1.0, 2.0), (2.0, 1.0), (3.0, 2.0), (4.0, 2.0),
            (5.0, 2.0), (6.0, 3.0), (7.0, 4.0), (9.0, 2.0), (10.0, 1.0),
        ]
        .iter()
        .map(|&(x, f)| StatRow::new(x, 0.0, f))
        .collect();
        let t = normalized_variate(StatType::OneVar, &data, 3.0).unwrap();
        assert!((t - -0.762).abs() < 5e-4, "t = {t}");
        assert!((normal_p(t) - 0.223).abs() < 5e-4);
        // Constant data (σx = 0) and paired types are Math ERROR.
        let flat = vec![StatRow::new(5.0, 0.0, 3.0)];
        assert!(normalized_variate(StatType::OneVar, &flat, 5.0).is_err());
        assert!(normalized_variate(StatType::Linear, &data, 3.0).is_err());
    }

    #[test]
    fn decimal_accumulation_is_exact_where_f64_is_not() {
        // 0.1 + 0.2 in binary floating point is 0.30000000000000004;
        // decimal accumulation of the entered values is exactly 0.3.
        let data = vec![StatRow::new(0.1, 0.0, 1.0), StatRow::new(0.2, 0.0, 1.0)];
        let s = summarize(StatType::OneVar, &data).unwrap();
        assert_eq!(s.sum_x, 0.3);
        assert_eq!(s.mean_x, 0.15);
        // Ten 0.1 rows: Σx = 1 exactly, σx = 0 exactly.
        let data: Vec<StatRow> = (0..10).map(|_| StatRow::new(0.1, 0.0, 1.0)).collect();
        let s = summarize(StatType::OneVar, &data).unwrap();
        assert_eq!(s.sum_x, 1.0);
        assert_eq!(s.sigma_x, 0.0);
        // Large-offset data: the centred decimal second moment
        // keeps σx = 1 for 10^12+1, 10^12+2, 10^12+3.
        let base = 1e12;
        let data: Vec<StatRow> = [1.0, 2.0, 3.0]
            .iter()
            .map(|&d| StatRow::new(base + d, 0.0, 1.0))
            .collect();
        let s = summarize(StatType::OneVar, &data).unwrap();
        close(s.sigma_x, (2.0f64 / 3.0).sqrt());
        assert_eq!(s.sum_x, 3.0 * base + 6.0);
    }
}
