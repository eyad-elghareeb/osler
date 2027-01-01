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
    pub mean_x: f64,
    pub sigma_x: f64,
    pub s_x: Option<f64>,
    pub min_x: f64,
    pub max_x: f64,
    /// 1-VAR MinMax quartiles (Q1 / Med / Q3 of the x data).
    pub q1: f64,
    pub med: f64,
    pub q3: f64,
    // Paired-variable figures; all zero for 1-VAR.
    pub sum_y: f64,
    pub sum_y2: f64,
    pub sum_xy: f64,
    pub sum_x3: f64,
    pub sum_x2y: f64,
    pub sum_x4: f64,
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
        // A zero frequency is accepted on the device (black-box
        // 2027-01-01): the row weighs nothing in sums, means,
        // deviations and quartiles, but still counts for min/max
        // and for regression domain checks. Negative is Math ERROR.
        if !r.x.is_finite() || !r.y.is_finite() || !r.freq.is_finite() || r.freq < 0.0 {
            return Err("Math ERROR".into());
        }
    }
    Ok(())
}

/// Q1 / Med / Q3 of the x column, frequencies counting as repeats.
/// Med is the middle value (mean of the two middles for an even
/// count); Q1 and Q3 are the medians of the lower and upper halves
/// (Tukey hinges). The exact quartile convention of the device is
/// not pinned by a recorded frame yet; see PARITY.md.
fn quartiles(rows: &[StatRow]) -> (f64, f64, f64) {
    let mut sorted: Vec<&StatRow> = rows.iter().collect();
    sorted.sort_by(|a, b| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal));
    // Value at a 0-based position in the frequency-expanded list.
    let at = |pos: f64| -> f64 {
        let mut seen = 0.0;
        for r in &sorted {
            seen += r.freq;
            if pos < seen {
                return r.x;
            }
        }
        sorted.last().map_or(0.0, |r| r.x)
    };
    let n: f64 = rows.iter().map(|r| r.freq).sum();
    if n == 0.0 {
        // All frequencies zero: quartiles are a Math ERROR on the
        // device; NaN marks the figure undefined for the caller.
        return (f64::NAN, f64::NAN, f64::NAN);
    }
    if n <= 1.0 {
        // The (single) positively-weighted value, not a freq-0 row.
        let v = sorted
            .iter()
            .find(|r| r.freq > 0.0)
            .map_or(0.0, |r| r.x);
        return (v, v, v);
    }
    let median_of = |start: f64, count: f64| -> f64 {
        if count <= 1.0 {
            at(start)
        } else if (count as i64) % 2 == 1 {
            at(start + (count - 1.0) / 2.0)
        } else {
            (at(start + count / 2.0 - 1.0) + at(start + count / 2.0)) / 2.0
        }
    };
    let half = (n / 2.0).floor();
    (
        median_of(0.0, half),
        median_of(0.0, n),
        median_of(n - half, half),
    )
}

pub fn summarize(kind: StatType, rows: &[StatRow]) -> Result<Summary, String> {
    check_rows(rows)?;
    // Decimal path: sums/means/deviations in 15-digit decimal, so
    // \u{3a3}x of 0.1,0.2 is exactly 0.3 stored and large-offset data
    // (x around 1e12 differing in the last digits) keeps its
    // variance instead of cancelling in binary. Falls back to
    // float only for values outside the decimal exponent range.
    if let Some(summary) = summarize_decimal(kind, rows) {
        return Ok(summary);
    }
    summarize_f64(kind, rows)
}

fn summarize_decimal(kind: StatType, rows: &[StatRow]) -> Option<Summary> {
    use crate::decimal::Decimal15;
    let dec = |x: f64| Decimal15::from_f64(x).ok();
    let paired = kind.is_paired();
    let (mut n, mut sum_x, mut sum_x2) = (Decimal15::zero(), Decimal15::zero(), Decimal15::zero());
    let (mut sum_y, mut sum_y2, mut sum_xy) = (Decimal15::zero(), Decimal15::zero(), Decimal15::zero());
    let (mut sum_x3, mut sum_x2y, mut sum_x4) = (Decimal15::zero(), Decimal15::zero(), Decimal15::zero());
    for r in rows {
        let (x, y, f) = (dec(r.x)?, dec(r.y)?, dec(r.freq)?);
        n = n.add(f).ok()?;
        sum_x = sum_x.add(f.mul(x).ok()?).ok()?;
        sum_x2 = sum_x2.add(f.mul(x).ok()?.mul(x).ok()?).ok()?;
        if paired {
            sum_y = sum_y.add(f.mul(y).ok()?).ok()?;
            sum_y2 = sum_y2.add(f.mul(y).ok()?.mul(y).ok()?).ok()?;
            sum_xy = sum_xy.add(f.mul(x).ok()?.mul(y).ok()?).ok()?;
            sum_x3 = sum_x3.add(f.mul(x).ok()?.mul(x).ok()?.mul(x).ok()?).ok()?;
            sum_x2y = sum_x2y.add(f.mul(x).ok()?.mul(x).ok()?.mul(y).ok()?).ok()?;
            sum_x4 = sum_x4.add(f.mul(x).ok()?.mul(x).ok()?.mul(x).ok()?.mul(x).ok()?).ok()?;
        }
    }
    let mean_x = sum_x.div(n).ok()?;
    let mean_y = if paired { sum_y.div(n).ok()? } else { Decimal15::zero() };
    let (mut ss_x, mut ss_y) = (Decimal15::zero(), Decimal15::zero());
    for r in rows {
        let (x, y, f) = (dec(r.x)?, dec(r.y)?, dec(r.freq)?);
        let dx = x.sub(mean_x).ok()?;
        ss_x = ss_x.add(f.mul(dx).ok()?.mul(dx).ok()?).ok()?;
        if paired {
            let dy = y.sub(mean_y).ok()?;
            ss_y = ss_y.add(f.mul(dy).ok()?.mul(dy).ok()?).ok()?;
        }
    }
    let sigma = |ss: Decimal15| ss.div(n).ok()?.sqrt().ok().map(|d| d.to_f64());
    let sample = |ss: Decimal15| -> Option<Option<f64>> {
        // Device (black-box): sx/sy of constant data is 0 even at
        // n=1 (or a single row with freq<1); with spread data and
        // n<=1 it is Math ERROR (None here).
        if ss.is_zero() {
            Some(Some(0.0))
        } else if n.to_f64() > 1.0 {
            let denom = n.sub(Decimal15::one()).ok()?;
            Some(ss.div(denom).ok()?.sqrt().ok().map(|d| d.to_f64()))
        } else {
            Some(None)
        }
    };
    Some(Summary {
        n: n.to_f64(),
        sum_x: sum_x.to_f64(),
        sum_x2: sum_x2.to_f64(),
        mean_x: mean_x.to_f64(),
        sigma_x: sigma(ss_x)?,
        s_x: sample(ss_x)?,
        min_x: rows.iter().map(|r| r.x).fold(f64::INFINITY, f64::min),
        max_x: rows.iter().map(|r| r.x).fold(f64::NEG_INFINITY, f64::max),
        q1: quartiles(rows).0,
        med: quartiles(rows).1,
        q3: quartiles(rows).2,
        sum_y: sum_y.to_f64(),
        sum_y2: sum_y2.to_f64(),
        sum_xy: sum_xy.to_f64(),
        sum_x3: sum_x3.to_f64(),
        sum_x2y: sum_x2y.to_f64(),
        sum_x4: sum_x4.to_f64(),
        mean_y: mean_y.to_f64(),
        sigma_y: if paired { sigma(ss_y)? } else { 0.0 },
        s_y: if paired { sample(ss_y)? } else { None },
        min_y: if paired { rows.iter().map(|r| r.y).fold(f64::INFINITY, f64::min) } else { 0.0 },
        max_y: if paired { rows.iter().map(|r| r.y).fold(f64::NEG_INFINITY, f64::max) } else { 0.0 },
    })
}

fn summarize_f64(kind: StatType, rows: &[StatRow]) -> Result<Summary, String> {
    check_rows(rows)?;
    let paired = kind.is_paired();
    let n: f64 = rows.iter().map(|r| r.freq).sum();
    let sum_x: f64 = rows.iter().map(|r| r.freq * r.x).sum();
    let sum_x2: f64 = rows.iter().map(|r| r.freq * r.x * r.x).sum();
    let mean_x = sum_x / n;
    // Two-pass centred sums: Σx²-n·x̄² cancels badly for large x.
    let ss_x: f64 = rows.iter().map(|r| r.freq * (r.x - mean_x).powi(2)).sum();
    let sum_x3: f64 = rows.iter().map(|r| r.freq * r.x.powi(3)).sum();
    let sum_x2y: f64 = rows.iter().map(|r| r.freq * r.x * r.x * r.y).sum();
    let sum_x4: f64 = rows.iter().map(|r| r.freq * r.x.powi(4)).sum();
    let (sum_y, sum_y2, sum_xy, mean_y, ss_y) = if paired {
        let sum_y: f64 = rows.iter().map(|r| r.freq * r.y).sum();
        let sum_y2: f64 = rows.iter().map(|r| r.freq * r.y * r.y).sum();
        let sum_xy: f64 = rows.iter().map(|r| r.freq * r.x * r.y).sum();
        let mean_y = sum_y / n;
        let ss_y: f64 = rows.iter().map(|r| r.freq * (r.y - mean_y).powi(2)).sum();
        (sum_y, sum_y2, sum_xy, mean_y, ss_y)
    } else {
        (0.0, 0.0, 0.0, 0.0, 0.0)
    };
    let sample = |ss: f64| {
        if n > 0.0 && ss == 0.0 {
            Some(0.0)
        } else if n > 1.0 {
            Some((ss / (n - 1.0)).sqrt())
        } else {
            None
        }
    };
    Ok(Summary {
        n,
        sum_x,
        sum_x2,
        mean_x,
        sigma_x: (ss_x / n).sqrt(),
        s_x: sample(ss_x),
        min_x: rows.iter().map(|r| r.x).fold(f64::INFINITY, f64::min),
        max_x: rows.iter().map(|r| r.x).fold(f64::NEG_INFINITY, f64::max),
        q1: quartiles(rows).0,
        med: quartiles(rows).1,
        q3: quartiles(rows).2,
        sum_y,
        sum_y2,
        sum_xy,
        sum_x3,
        sum_x2y,
        sum_x4,
        mean_y,
        sigma_y: (ss_y / n).sqrt(),
        s_y: if paired { sample(ss_y) } else { None },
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

/// Weighted straight-line fit of v on u; returns (intercept, slope, r).
fn fit_line(points: &[(f64, f64, f64)]) -> Result<(f64, f64, f64), String> {
    let n: f64 = points.iter().map(|p| p.2).sum();
    let mean_u: f64 = points.iter().map(|p| p.2 * p.0).sum::<f64>() / n;
    let mean_v: f64 = points.iter().map(|p| p.2 * p.1).sum::<f64>() / n;
    let mut s_uu = 0.0;
    let mut s_uv = 0.0;
    let mut s_vv = 0.0;
    for &(u, v, w) in points {
        s_uu += w * (u - mean_u).powi(2);
        s_uv += w * (u - mean_u) * (v - mean_v);
        s_vv += w * (v - mean_v).powi(2);
    }
    if s_uu == 0.0 {
        // All (transformed) x identical: slope undefined.
        return Err("Math ERROR".into());
    }
    let slope = s_uv / s_uu;
    let intercept = mean_v - slope * mean_u;
    let r = if s_vv == 0.0 {
        // Constant y: a perfect horizontal fit; calculator shows r=1
        // is not meaningful, but the fit itself is exact. Report 1
        // only when the slope is also 0, else this cannot happen
        // (s_vv=0 forces s_uv=0).
        1.0
    } else {
        (s_uv / (s_uu.sqrt() * s_vv.sqrt())).clamp(-1.0, 1.0)
    };
    if !intercept.is_finite() || !slope.is_finite() {
        return Err("Math ERROR".into());
    }
    Ok((intercept, slope, r))
}

/// Quadratic fit in 15-digit decimal via Cramer's rule on the
/// normal equations, so an exact fit (y = 1 + x²) yields B = 0
/// exactly instead of a binary epsilon like -1.3×10^-15.
/// `None` means decimal overflow: the caller falls back to f64.
fn fit_quadratic_decimal(rows: &[StatRow]) -> Option<Result<(f64, f64, f64), String>> {
    use crate::decimal::Decimal15 as D;
    // Normal equations cancel badly for large-offset x; the
    // shifted f64 path keeps those, decimal handles the rest.
    if rows.iter().any(|r| r.x.abs() > 1e4 || r.y.abs() > 1e12) {
        return None;
    }
    let dec = |x: f64| D::from_f64(x).ok();
    // Sums S[k] = Σ f·x^k (k=0..4), T[k] = Σ f·x^k·y (k=0..2).
    let mut s = [D::zero(); 5];
    let mut t = [D::zero(); 3];
    for r in rows {
        let (x, y, f) = (dec(r.x)?, dec(r.y)?, dec(r.freq)?);
        let mut p = f;
        for k in 0..5 {
            s[k] = s[k].add(p).ok()?;
            if k < 3 {
                t[k] = t[k].add(p.mul(y).ok()?).ok()?;
            }
            p = p.mul(x).ok()?;
        }
    }
    let m = [[s[0], s[1], s[2]], [s[1], s[2], s[3]], [s[2], s[3], s[4]]];
    let det = |a: [[D; 3]; 3]| -> Option<D> {
        let term = |i: usize, j: usize, k: usize| a[0][i].mul(a[1][j]).ok()?.mul(a[2][k]).ok();
        term(0, 1, 2)?
            .add(term(1, 2, 0)?).ok()?
            .add(term(2, 0, 1)?).ok()?
            .sub(term(2, 1, 0)?).ok()?
            .sub(term(1, 0, 2)?).ok()?
            .sub(term(0, 2, 1)?).ok()
    };
    let d = det(m)?;
    if d.is_zero() {
        // Fewer than three distinct positively-weighted x values.
        return Some(Err("Math ERROR".into()));
    }
    let mut out = [0.0f64; 3];
    for col in 0..3 {
        let mut a = m;
        for row in 0..3 {
            a[row][col] = t[row];
        }
        out[col] = det(a)?.div(d).ok()?.to_f64();
    }
    if out.iter().all(|v| v.is_finite()) {
        Some(Ok((out[0], out[1], out[2])))
    } else {
        Some(Err("Math ERROR".into()))
    }
}

/// Weighted quadratic fit y = A + B·x + C·x². Decimal first (see
/// above); the f64 path solves in the shifted variable u = x - x̄
/// for conditioning, then converts back.
fn fit_quadratic(rows: &[StatRow]) -> Result<(f64, f64, f64), String> {
    if let Some(fit) = fit_quadratic_decimal(rows) {
        return fit;
    }
    let n: f64 = rows.iter().map(|r| r.freq).sum();
    if n == 0.0 {
        return Err("Math ERROR".into());
    }
    let mean_x: f64 = rows.iter().map(|r| r.freq * r.x).sum::<f64>() / n;
    // Normal equations for y = α + β·u + γ·u².
    let mut m = [[0.0f64; 4]; 3];
    for r in rows {
        let u = r.x - mean_x;
        let powers = [1.0, u, u * u];
        for i in 0..3 {
            for j in 0..3 {
                m[i][j] += r.freq * powers[i] * powers[j];
            }
            m[i][3] += r.freq * powers[i] * r.y;
        }
    }
    // Gaussian elimination with partial pivoting.
    for col in 0..3 {
        let piv = (col..3)
            .max_by(|&a, &b| m[a][col].abs().partial_cmp(&m[b][col].abs()).unwrap())
            .unwrap();
        if m[piv][col].abs() < 1e-12 {
            // Fewer than three distinct x values.
            return Err("Math ERROR".into());
        }
        m.swap(col, piv);
        for row in 0..3 {
            if row != col {
                let f = m[row][col] / m[col][col];
                for k in col..4 {
                    m[row][k] -= f * m[col][k];
                }
            }
        }
    }
    let alpha = m[0][3] / m[0][0];
    let beta = m[1][3] / m[1][1];
    let gamma = m[2][3] / m[2][2];
    let c = gamma;
    let b = beta - 2.0 * gamma * mean_x;
    let a = alpha - beta * mean_x + gamma * mean_x * mean_x;
    if !a.is_finite() || !b.is_finite() || !c.is_finite() {
        return Err("Math ERROR".into());
    }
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
            a,
            b,
            c: Some(c),
            r: None,
        });
    }
    // Linearise: fit v = p + q·u, then map (p, q) back to (A, B).
    let mut points: Vec<(f64, f64, f64)> = Vec::with_capacity(rows.len());
    for r in rows {
        let (u, v) = match kind {
            StatType::Linear => (r.x, r.y),
            StatType::Ln => {
                if r.x <= 0.0 {
                    return Err("Math ERROR".into());
                }
                (r.x.ln(), r.y)
            }
            StatType::ExpE | StatType::ExpAB => {
                if r.y <= 0.0 {
                    return Err("Math ERROR".into());
                }
                (r.x, r.y.ln())
            }
            StatType::Power => {
                if r.x <= 0.0 || r.y <= 0.0 {
                    return Err("Math ERROR".into());
                }
                (r.x.ln(), r.y.ln())
            }
            StatType::Inverse => {
                if r.x == 0.0 {
                    return Err("Math ERROR".into());
                }
                (1.0 / r.x, r.y)
            }
            StatType::OneVar | StatType::Quadratic => unreachable!(),
        };
        points.push((u, v, r.freq));
    }
    let (p, q, r) = fit_line(&points)?;
    let (a, b) = match kind {
        StatType::Linear | StatType::Ln | StatType::Inverse => (p, q),
        StatType::ExpE | StatType::Power => (p.exp(), q),
        StatType::ExpAB => (p.exp(), q.exp()),
        StatType::OneVar | StatType::Quadratic => unreachable!(),
    };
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
    fn summary_is_decimal15() {
        // Σx of 0.1 and 0.2 is the stored decimal 0.3, and data
        // with a large offset keeps its exact small variance.
        let data = vec![StatRow::new(0.1, 0.0, 1.0), StatRow::new(0.2, 0.0, 1.0)];
        let s = summarize(StatType::OneVar, &data).unwrap();
        assert_eq!(crate::decimal::Decimal15::from_f64(s.sum_x).unwrap().to_plain_string(), "0.3");
        assert_eq!(crate::decimal::Decimal15::from_f64(s.mean_x).unwrap().to_plain_string(), "0.15");
        let data: Vec<StatRow> = [1_000_000_000_001.0, 1_000_000_000_002.0, 1_000_000_000_003.0]
            .iter().map(|&x| StatRow::new(x, 0.0, 1.0)).collect();
        let s = summarize(StatType::OneVar, &data).unwrap();
        close(s.sigma_x, (2.0f64 / 3.0).sqrt());
        assert_eq!(s.mean_x, 1_000_000_000_002.0);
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
    fn sample_deviation_of_constant_data_is_zero() {
        // Black-box: sx of a single value is 0 on the device, not
        // a Math ERROR, and likewise for one row with freq<1.
        let s = summarize(StatType::OneVar, &[StatRow::new(7.0, 0.0, 1.0)]).unwrap();
        close(s.sigma_x, 0.0);
        close(s.s_x.unwrap(), 0.0);
        let s = summarize(StatType::OneVar, &[StatRow::new(7.0, 0.0, 0.5)]).unwrap();
        close(s.s_x.unwrap(), 0.0);
        // Spread data with total frequency <= 1 stays undefined.
        let s = summarize(
            StatType::OneVar,
            &[StatRow::new(10.0, 0.0, 0.5), StatRow::new(20.0, 0.0, 0.5)],
        )
        .unwrap();
        assert_eq!(s.s_x, None);
    }

    #[test]
    fn zero_frequency_rows_weigh_nothing_but_count_for_min_max() {
        // Black-box: x=1,2,3 with freq 0,1,1 -> mean 2.5, n 2,
        // minX 1 (the freq-0 row), med 2.5.
        let data = vec![
            StatRow::new(1.0, 0.0, 0.0),
            StatRow::new(2.0, 0.0, 1.0),
            StatRow::new(3.0, 0.0, 1.0),
        ];
        let s = summarize(StatType::OneVar, &data).unwrap();
        close(s.n, 2.0);
        close(s.mean_x, 2.5);
        close(s.sum_x, 5.0);
        close(s.min_x, 1.0);
        close(s.max_x, 3.0);
        close(s.med, 2.5);
        // All frequencies zero: n/sum/min defined, mean/quartiles NaN.
        let data = vec![StatRow::new(1.0, 0.0, 0.0), StatRow::new(2.0, 0.0, 0.0)];
        let s = summarize(StatType::OneVar, &data).unwrap();
        close(s.n, 0.0);
        close(s.sum_x, 0.0);
        close(s.min_x, 1.0);
        assert!(s.mean_x.is_nan() && s.sigma_x.is_nan() && s.med.is_nan());
        assert_eq!(s.s_x, None);
    }

    #[test]
    fn invalid_rows_are_math_errors() {
        assert!(summarize(StatType::OneVar, &[]).is_err());
        // A single freq-0 row summarises (n=0); negative freq errors.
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
}
