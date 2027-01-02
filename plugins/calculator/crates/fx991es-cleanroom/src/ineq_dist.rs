//! INEQ (quadratic/cubic inequality solver) and DIST (normal, binomial
//! and Poisson distribution) modes.
//!
//! Clean-room: written from the observable behaviour and public manual
//! concepts of this calculator class (mode names, prompt order, solution
//! wording) plus standard mathematics. No firmware was read or used.
//!
//! INEQ flow: degree (2 or 3) -> relation (`>0`, `<0`, `>=0`, `<=0`) ->
//! coefficients a, b, c (, d). The solution set is reported as interval
//! lines such as `x<1`, `1<=x<=2` (with the real >= / <= glyphs),
//! `All Real Numbers` or `No Solution`.
//!
//! DIST flow: one of Normal PD, Normal CD, Inverse Normal, Binomial PD,
//! Binomial CD, Poisson PD, Poisson CD, then its parameters in manual
//! order (x/sigma/mu, Lower/Upper/sigma/mu, Area/sigma/mu, x/N/p, x/mu).
//! Inverse Normal is the left-tail inverse: P(X <= x) = Area.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rel {
    Gt,
    Lt,
    Ge,
    Le,
}

impl Rel {
    pub fn from_digit(digit: i32) -> Option<Self> {
        match digit {
            1 => Some(Rel::Gt),
            2 => Some(Rel::Lt),
            3 => Some(Rel::Ge),
            4 => Some(Rel::Le),
            _ => None,
        }
    }
    fn strict(self) -> bool {
        matches!(self, Rel::Gt | Rel::Lt)
    }
    fn holds(self, value: f64) -> bool {
        match self {
            Rel::Gt => value > 0.0,
            Rel::Lt => value < 0.0,
            Rel::Ge => value >= 0.0,
            Rel::Le => value <= 0.0,
        }
    }
}

/* ── INEQ ──────────────────────────────────────────────────────────── */

/// Solve `coeffs[0] x^n + ... + coeffs[n]  rel  0` for n = 2 or 3
/// (leading zero coefficients degrade the degree, down to a constant).
/// Returns one display line per connected component of the solution set.
pub fn solve_inequality(coeffs: &[f64], rel: Rel, fmt: &dyn Fn(f64) -> String) -> Vec<String> {
    let mut c: Vec<f64> = coeffs.to_vec();
    while c.len() > 1 && c[0] == 0.0 {
        c.remove(0);
    }
    let roots = real_roots(&c);
    // Segments in order: open interval, root point, open interval, ...
    // Each segment is (lo, hi, included) where a bound is None for
    // infinity and Some((value, inclusive)) otherwise.
    type Bound = Option<(f64, bool)>;
    let mut segments: Vec<(Bound, Bound, bool)> = Vec::new();
    for i in 0..=roots.len() {
        let lo = if i == 0 { None } else { Some(roots[i - 1]) };
        let hi = roots.get(i).copied();
        let sample = match (lo, hi) {
            (None, None) => 0.0,
            (None, Some(r)) => r - 1.0,
            (Some(r), None) => r + 1.0,
            (Some(a), Some(b)) => (a + b) / 2.0,
        };
        segments.push((
            lo.map(|r| (r, false)),
            hi.map(|r| (r, false)),
            rel.holds(eval_poly(&c, sample)),
        ));
        if let Some(r) = hi {
            // f(r) = 0, so a root belongs exactly when the relation
            // is non-strict. This also yields isolated points such as
            // (x-2)^2 <= 0  ->  x=2.
            segments.push((Some((r, true)), Some((r, true)), !rel.strict()));
        }
    }
    // Merge contiguous included segments into components.
    let mut components: Vec<(Bound, Bound)> = Vec::new();
    let mut prev_included = false;
    for (lo, hi, included) in segments {
        if included {
            if prev_included {
                if let Some(last) = components.last_mut() {
                    last.1 = hi;
                }
            } else {
                components.push((lo, hi));
            }
        }
        prev_included = included;
    }
    if components.is_empty() {
        return vec!["No Solution".into()];
    }
    components
        .iter()
        .map(|(lo, hi)| format_component(*lo, *hi, fmt))
        .collect()
}

fn format_component(
    lo: Option<(f64, bool)>,
    hi: Option<(f64, bool)>,
    fmt: &dyn Fn(f64) -> String,
) -> String {
    match (lo, hi) {
        (None, None) => "All Real Numbers".into(),
        (None, Some((r, incl))) => format!("x{}{}", if incl { "≤" } else { "<" }, fmt(r)),
        (Some((r, incl)), None) => format!("x{}{}", if incl { "≥" } else { ">" }, fmt(r)),
        (Some((a, a_incl)), Some((b, b_incl))) => {
            if a == b {
                format!("x={}", fmt(a))
            } else {
                format!(
                    "{}{}x{}{}",
                    fmt(a),
                    if a_incl { "≤" } else { "<" },
                    if b_incl { "≤" } else { "<" },
                    fmt(b)
                )
            }
        }
    }
}

fn eval_poly(c: &[f64], x: f64) -> f64 {
    c.iter().fold(0.0, |acc, &coef| acc * x + coef)
}

/// Distinct real roots, sorted, of a degree <= 3 polynomial given by
/// coefficients highest-first with a non-zero leading coefficient
/// (a constant polynomial has none).
fn real_roots(c: &[f64]) -> Vec<f64> {
    let mut roots = match c.len() {
        0 | 1 => Vec::new(),
        2 => vec![-c[1] / c[0]],
        3 => quadratic_roots(c[0], c[1], c[2]),
        _ => cubic_roots(c[0], c[1], c[2], c[3]),
    };
    roots.retain(|r| r.is_finite());
    roots.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mut out: Vec<f64> = Vec::new();
    for r in roots {
        let r = if r.abs() < 1e-12 { 0.0 } else { r };
        match out.last() {
            Some(&last) if (r - last).abs() <= 1e-9 * (1.0 + r.abs()) => {}
            _ => out.push(r),
        }
    }
    out
}

fn quadratic_roots(a: f64, b: f64, c: f64) -> Vec<f64> {
    let disc = b * b - 4.0 * a * c;
    let scale = (b * b).max((4.0 * a * c).abs());
    if disc < -1e-12 * scale.max(1.0) {
        return Vec::new();
    }
    if disc <= 1e-12 * scale.max(1.0) {
        return vec![-b / (2.0 * a)];
    }
    // Numerically stable form.
    let q = -0.5 * (b + b.signum() * disc.sqrt());
    if q == 0.0 {
        return vec![0.0, -b / a];
    }
    vec![q / a, c / q]
}

fn cubic_roots(a: f64, b: f64, c: f64, d: f64) -> Vec<f64> {
    // Normalise to x^3 + B x^2 + C x + D, depress with x = t - B/3:
    // t^3 + p t + q = 0.
    let (b, c, d) = (b / a, c / a, d / a);
    let p = c - b * b / 3.0;
    let q = 2.0 * b * b * b / 27.0 - b * c / 3.0 + d;
    let shift = -b / 3.0;
    let disc = (q / 2.0).powi(2) + (p / 3.0).powi(3);
    let scale = ((q / 2.0).powi(2)).max(((p / 3.0).powi(3)).abs());
    let ts: Vec<f64> = if disc > 1e-12 * scale.max(1.0) {
        let s = disc.sqrt();
        vec![(-q / 2.0 + s).cbrt() + (-q / 2.0 - s).cbrt()]
    } else if disc < -1e-12 * scale.max(1.0) {
        // Three distinct real roots: trigonometric form.
        let m = 2.0 * (-p / 3.0).sqrt();
        let cos3 = ((3.0 * q) / (2.0 * p) * (-3.0 / p).sqrt()).clamp(-1.0, 1.0);
        let theta = cos3.acos() / 3.0;
        (0..3)
            .map(|k| m * (theta - 2.0 * std::f64::consts::PI * k as f64 / 3.0).cos())
            .collect()
    } else if p == 0.0 && q == 0.0 {
        vec![0.0] // triple root
    } else {
        // Multiple root: t = 2*cbrt(-q/2) once, t = -cbrt(-q/2) twice.
        let u = (-q / 2.0).cbrt();
        vec![2.0 * u, -u]
    };
    ts.iter()
        .map(|t| {
            let mut x = t + shift;
            // One Newton polish where the derivative is usable; skipped
            // at multiple roots, where the analytic value is already exact.
            let f = ((x + b) * x + c) * x + d;
            let df = (3.0 * x + 2.0 * b) * x + c;
            if df.abs() > 1e-12 {
                let step = f / df;
                if step.is_finite() && step.abs() < 1.0 + x.abs() {
                    x -= step;
                }
            }
            x
        })
        .collect()
}

/* ── DIST ──────────────────────────────────────────────────────────── */

/// DIST parameter validation is an Argument ERROR on the device
/// (black-box 2027-01-01: sigma<=0, Lower>Upper, Area outside
/// [0,1], p outside [0,1], N=0/non-integer/negative, non-integer
/// x, mu<=0 all settle on the Argument ERROR screen).
fn math_error<T>() -> Result<T, String> {
    Err("Argument ERROR".into())
}

fn check_sigma_mu(sigma: f64, mu: f64) -> Result<(), String> {
    if sigma > 0.0 && sigma.is_finite() && mu.is_finite() {
        Ok(())
    } else {
        math_error()
    }
}

fn check_count(v: f64, max: f64) -> Result<i64, String> {
    if v.is_finite() && v == v.trunc() && (0.0..=max).contains(&v) {
        Ok(v as i64)
    } else {
        math_error()
    }
}

const MAX_COUNT: f64 = 1_000_000.0;

fn normal_pdf_z(z: f64) -> f64 {
    (-0.5 * z * z).exp() / (2.0 * std::f64::consts::PI).sqrt()
}

/// Upper tail Q(z) = P(Z > z) for z > 3, via Laplace's continued
/// fraction for the Mills ratio: Q(z) = phi(z) / (z + 1/(z + 2/(...))).
fn normal_upper_tail(z: f64) -> f64 {
    let mut f = z;
    for k in (1..=500).rev() {
        f = z + k as f64 / f;
    }
    normal_pdf_z(z) / f
}

/// Standard normal CDF Phi(z), accurate to about 1e-15: Taylor series
/// around 0 for |z| <= 3, continued-fraction tail beyond that (so far
/// tails do not cancel against 1).
pub fn normal_cdf_z(z: f64) -> f64 {
    if z > 3.0 {
        return 1.0 - normal_upper_tail(z);
    }
    if z < -3.0 {
        return normal_upper_tail(-z);
    }
    // Phi(z) - 1/2 = phi(0) * sum_k (-1)^k z^(2k+1) / (2^k k! (2k+1))
    let mut term = z;
    let mut sum = term;
    for k in 1..200 {
        term *= -z * z * (2 * k - 1) as f64 / (2.0 * k as f64 * (2 * k + 1) as f64);
        sum += term;
        if term.abs() < 1e-18 {
            break;
        }
    }
    0.5 + sum / (2.0 * std::f64::consts::PI).sqrt()
}

pub fn normal_pd(x: f64, sigma: f64, mu: f64) -> Result<f64, String> {
    check_sigma_mu(sigma, mu)?;
    if !x.is_finite() {
        return math_error();
    }
    Ok(normal_pdf_z((x - mu) / sigma) / sigma)
}

pub fn normal_cd(lower: f64, upper: f64, sigma: f64, mu: f64) -> Result<f64, String> {
    check_sigma_mu(sigma, mu)?;
    if !lower.is_finite() || !upper.is_finite() || lower > upper {
        return math_error();
    }
    let zl = (lower - mu) / sigma;
    let zu = (upper - mu) / sigma;
    // Difference on whichever side avoids cancellation near 0 or 1.
    let p = if zl >= 0.0 {
        normal_cdf_z(-zl) - normal_cdf_z(-zu)
    } else if zu <= 0.0 {
        normal_cdf_z(zu) - normal_cdf_z(zl)
    } else {
        normal_cdf_z(zu) - normal_cdf_z(zl)
    };
    Ok(p.clamp(0.0, 1.0))
}

/// Left-tail inverse normal: the x with P(X <= x) = area.
/// Recorded device behaviour at the endpoints: Area 0 and 1 do not
/// error, they clamp to -/+9.99x10^99 regardless of sigma/mu.
pub fn inverse_normal(area: f64, sigma: f64, mu: f64) -> Result<f64, String> {
    check_sigma_mu(sigma, mu)?;
    if area == 0.0 {
        return Ok(-9.99e99);
    }
    if area == 1.0 {
        return Ok(9.99e99);
    }
    if area == 0.5 {
        // Exact median; bisection alone leaves a ~1e-16 residue
        // that displays as a spurious tiny scientific value.
        return Ok(mu);
    }
    if !(area > 0.0 && area < 1.0) {
        return math_error();
    }
    let (mut lo, mut hi) = (-12.0f64, 12.0f64);
    while normal_cdf_z(lo) > area && lo > -40.0 {
        lo *= 2.0;
    }
    while normal_cdf_z(hi) < area && hi < 40.0 {
        hi *= 2.0;
    }
    for _ in 0..200 {
        let mid = (lo + hi) / 2.0;
        if normal_cdf_z(mid) < area {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    Ok(mu + sigma * (lo + hi) / 2.0)
}

/// ln(n!) by direct summation with Kahan compensation; n is a count
/// already capped by check_count, so this is at most 1e6 terms.
fn ln_factorial(n: i64) -> f64 {
    let mut sum = 0.0;
    let mut comp = 0.0;
    for k in 2..=n {
        let y = (k as f64).ln() - comp;
        let t = sum + y;
        comp = (t - sum) - y;
        sum = t;
    }
    sum
}

fn binomial_log_pmf(x: i64, n: i64, p: f64) -> f64 {
    ln_factorial(n) - ln_factorial(x) - ln_factorial(n - x)
        + x as f64 * p.ln()
        + (n - x) as f64 * (1.0 - p).ln()
}

fn check_binomial(n: f64, p: f64) -> Result<i64, String> {
    if !(0.0..=1.0).contains(&p) {
        return math_error();
    }
    // Recorded: N=0 is an Argument ERROR, not a degenerate distribution.
    if n == 0.0 {
        return math_error();
    }
    check_count(n, MAX_COUNT)
}

pub fn binomial_pd(x: f64, n: f64, p: f64) -> Result<f64, String> {
    let n = check_binomial(n, p)?;
    // Recorded: a negative x is probability 0, not an error.
    if x.is_finite() && x == x.trunc() && x < 0.0 {
        return Ok(0.0);
    }
    let x = check_count(x, MAX_COUNT)?;
    if x > n {
        return Ok(0.0);
    }
    if p == 0.0 {
        return Ok(if x == 0 { 1.0 } else { 0.0 });
    }
    if p == 1.0 {
        return Ok(if x == n { 1.0 } else { 0.0 });
    }
    Ok(binomial_log_pmf(x, n, p).exp())
}

/// P(X <= x). Summed by recurrence outward from the mode, so large N
/// does not underflow the way starting from P(X=0) = (1-p)^N would.
pub fn binomial_cd(x: f64, n: f64, p: f64) -> Result<f64, String> {
    let n = check_binomial(n, p)?;
    if !x.is_finite() || x != x.trunc() {
        return math_error();
    }
    if x < 0.0 {
        return Ok(0.0);
    }
    if x >= n as f64 {
        return Ok(1.0);
    }
    let x = x as i64;
    if p == 0.0 {
        return Ok(1.0);
    }
    if p == 1.0 {
        return Ok(0.0);
    }
    let mode = (((n + 1) as f64 * p).floor() as i64).clamp(0, n);
    let pmf_mode = binomial_log_pmf(mode, n, p).exp();
    let mut sum = if mode <= x { pmf_mode } else { 0.0 };
    // Downward: P(k-1) = P(k) * k/(n-k+1) * (1-p)/p
    let mut pmf = pmf_mode;
    for k in (1..=mode).rev() {
        pmf *= k as f64 / (n - k + 1) as f64 * (1.0 - p) / p;
        if k - 1 <= x {
            sum += pmf;
        }
    }
    // Upward: P(k+1) = P(k) * (n-k)/(k+1) * p/(1-p)
    let mut pmf = pmf_mode;
    for k in mode..x.min(n - 1) {
        pmf *= (n - k) as f64 / (k + 1) as f64 * p / (1.0 - p);
        sum += pmf;
    }
    Ok(sum.clamp(0.0, 1.0))
}

fn check_poisson(mu: f64) -> Result<(), String> {
    // Recorded: mu=0 is an Argument ERROR, not a degenerate distribution.
    if mu.is_finite() && mu > 0.0 && mu <= MAX_COUNT {
        Ok(())
    } else {
        math_error()
    }
}

fn poisson_log_pmf(x: i64, mu: f64) -> f64 {
    -mu + x as f64 * mu.ln() - ln_factorial(x)
}

pub fn poisson_pd(x: f64, mu: f64) -> Result<f64, String> {
    check_poisson(mu)?;
    // Recorded: a negative x is probability 0, not an error.
    if x.is_finite() && x == x.trunc() && x < 0.0 {
        return Ok(0.0);
    }
    let x = check_count(x, MAX_COUNT)?;
    Ok(poisson_log_pmf(x, mu).exp())
}

/// P(X <= x), summed by recurrence outward from the mode (see
/// binomial_cd for why).
pub fn poisson_cd(x: f64, mu: f64) -> Result<f64, String> {
    check_poisson(mu)?;
    if !x.is_finite() || x != x.trunc() {
        return math_error();
    }
    if x < 0.0 {
        return Ok(0.0);
    }
    let x = x.min(2.0 * MAX_COUNT) as i64;
    let mode = (mu.floor() as i64).min(x.max(0));
    // Anchor at min(mode, x) when x is below the mode so the downward
    // recurrence covers every summed term; otherwise anchor at mode.
    let anchor = if x < mu.floor() as i64 { x } else { mode };
    let pmf_anchor = poisson_log_pmf(anchor, mu).exp();
    let mut sum = pmf_anchor;
    // Downward: P(k-1) = P(k) * k/mu
    let mut pmf = pmf_anchor;
    for k in (1..=anchor).rev() {
        pmf *= k as f64 / mu;
        sum += pmf;
        if pmf == 0.0 {
            break;
        }
    }
    // Upward: P(k+1) = P(k) * mu/(k+1)
    let mut pmf = pmf_anchor;
    let mut k = anchor;
    while k < x {
        pmf *= mu / (k + 1) as f64;
        sum += pmf;
        k += 1;
        if pmf < 1e-18 && (k as f64) > mu {
            break; // remaining tail is below display precision
        }
    }
    Ok(sum.clamp(0.0, 1.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::eval::format_value;

    fn solve(coeffs: &[f64], rel: Rel) -> Vec<String> {
        solve_inequality(coeffs, rel, &|v| format_value(v, None, None, false, None))
    }
    fn close(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1e-12,
            "expected {expected}, got {actual}"
        );
    }

    #[test]
    fn quadratic_inequalities() {
        // x^2 - 3x + 2 = (x-1)(x-2)
        assert_eq!(solve(&[1.0, -3.0, 2.0], Rel::Gt), ["x<1", "x>2"]);
        assert_eq!(solve(&[1.0, -3.0, 2.0], Rel::Le), ["1≤x≤2"]);
        assert_eq!(solve(&[1.0, -3.0, 2.0], Rel::Lt), ["1<x<2"]);
        assert_eq!(solve(&[1.0, -3.0, 2.0], Rel::Ge), ["x≤1", "x≥2"]);
        // Negative leading coefficient flips the sign chart.
        assert_eq!(solve(&[-1.0, 3.0, -2.0], Rel::Gt), ["1<x<2"]);
        // No real roots.
        assert_eq!(solve(&[1.0, 0.0, 1.0], Rel::Gt), ["All Real Numbers"]);
        assert_eq!(solve(&[1.0, 0.0, 1.0], Rel::Lt), ["No Solution"]);
        assert_eq!(solve(&[1.0, 0.0, 1.0], Rel::Ge), ["All Real Numbers"]);
        // Double root.
        assert_eq!(solve(&[1.0, -4.0, 4.0], Rel::Le), ["x=2"]);
        assert_eq!(solve(&[1.0, -4.0, 4.0], Rel::Gt), ["x<2", "x>2"]);
        assert_eq!(solve(&[1.0, -4.0, 4.0], Rel::Ge), ["All Real Numbers"]);
        assert_eq!(solve(&[1.0, -4.0, 4.0], Rel::Lt), ["No Solution"]);
        // Degenerate: a = 0 is linear, a = b = 0 is constant.
        assert_eq!(solve(&[0.0, 2.0, -4.0], Rel::Ge), ["x≥2"]);
        assert_eq!(solve(&[0.0, 0.0, -4.0], Rel::Gt), ["No Solution"]);
        assert_eq!(solve(&[0.0, 0.0, 0.0], Rel::Le), ["All Real Numbers"]);
        assert_eq!(solve(&[0.0, 0.0, 0.0], Rel::Gt), ["No Solution"]);
    }

    #[test]
    fn cubic_inequalities() {
        // x^3 - x = x(x-1)(x+1)
        assert_eq!(solve(&[1.0, 0.0, -1.0, 0.0], Rel::Gt), ["-1<x<0", "x>1"]);
        assert_eq!(solve(&[1.0, 0.0, -1.0, 0.0], Rel::Le), ["x≤-1", "0≤x≤1"]);
        // (x-1)(x-2)(x-3) = x^3 - 6x^2 + 11x - 6
        assert_eq!(solve(&[1.0, -6.0, 11.0, -6.0], Rel::Lt), ["x<1", "2<x<3"]);
        assert_eq!(solve(&[1.0, -6.0, 11.0, -6.0], Rel::Ge), ["1≤x≤2", "x≥3"]);
        // One real root: x^3 + x = x(x^2+1)
        assert_eq!(solve(&[1.0, 0.0, 1.0, 0.0], Rel::Gt), ["x>0"]);
        // Triple root: (x-1)^3
        assert_eq!(solve(&[1.0, -3.0, 3.0, -1.0], Rel::Ge), ["x≥1"]);
        assert_eq!(solve(&[1.0, -3.0, 3.0, -1.0], Rel::Lt), ["x<1"]);
        // Double + single root: (x-1)^2 (x+2) = x^3 - 3x + 2.
        // Sign does not change at x=1, so >0 excludes it as a hole,
        // while >=0 merges straight through it.
        assert_eq!(solve(&[1.0, 0.0, -3.0, 2.0], Rel::Gt), ["-2<x<1", "x>1"]);
        assert_eq!(solve(&[1.0, 0.0, -3.0, 2.0], Rel::Ge), ["x≥-2"]);
        assert_eq!(solve(&[1.0, 0.0, -3.0, 2.0], Rel::Le), ["x≤-2", "x=1"]);
        // Degenerate cubic falls back to the quadratic solver.
        assert_eq!(solve(&[0.0, 1.0, -3.0, 2.0], Rel::Gt), ["x<1", "x>2"]);
    }

    #[test]
    fn normal_distribution() {
        close(normal_pd(0.0, 1.0, 0.0).unwrap(), 0.3989422804014327);
        close(normal_pd(1.0, 1.0, 0.0).unwrap(), 0.24197072451914337);
        // Scaling: density at the mean halves when sigma doubles.
        close(normal_pd(10.0, 2.0, 10.0).unwrap(), 0.19947114020071635);
        close(normal_cdf_z(1.0), 0.8413447460685429);
        close(normal_cdf_z(-1.0), 0.15865525393145707);
        close(normal_cdf_z(3.0), 0.9986501019683699);
        close(normal_cdf_z(4.0), 0.9999683287581669);
        close(normal_cdf_z(-5.0), 2.866515718791939e-7);
        close(normal_cd(-1.96, 1.96, 1.0, 0.0).unwrap(), 0.950004209703559);
        close(normal_cd(0.0, 1.0, 1.0, 0.0).unwrap(), 0.3413447460685429);
        // Far-tail interval without cancellation.
        close(normal_cd(4.0, 5.0, 1.0, 0.0).unwrap(), 3.167124183311986e-5 - 2.866515718791939e-7);
        close(inverse_normal(0.975, 1.0, 0.0).unwrap(), 1.959963984540054);
        close(inverse_normal(0.5, 2.0, 10.0).unwrap(), 10.0);
        close(inverse_normal(0.025, 1.0, 0.0).unwrap(), -1.959963984540054);
        // Round trip through the CDF.
        let x = inverse_normal(0.9, 3.0, 7.0).unwrap();
        close(normal_cd(-100.0, x, 3.0, 7.0).unwrap(), 0.9);
        assert!(normal_pd(0.0, 0.0, 0.0).is_err());
        assert!(normal_pd(0.0, -1.0, 0.0).is_err());
        assert!(normal_cd(2.0, 1.0, 1.0, 0.0).is_err());
        // Recorded endpoint clamps, independent of sigma/mu.
        assert_eq!(inverse_normal(0.0, 1.0, 0.0).unwrap(), -9.99e99);
        assert_eq!(inverse_normal(1.0, 2.0, 10.0).unwrap(), 9.99e99);
        assert!(inverse_normal(1.5, 1.0, 0.0).is_err());
    }

    #[test]
    fn binomial_distribution() {
        close(binomial_pd(3.0, 10.0, 0.5).unwrap(), 0.1171875);
        close(binomial_cd(3.0, 10.0, 0.5).unwrap(), 0.171875);
        close(binomial_pd(2.0, 5.0, 0.3).unwrap(), 0.3087);
        close(binomial_cd(0.0, 5.0, 0.3).unwrap(), 0.16807);
        close(binomial_cd(10.0, 10.0, 0.5).unwrap(), 1.0);
        close(binomial_cd(-1.0, 10.0, 0.5).unwrap(), 0.0);
        close(binomial_pd(11.0, 10.0, 0.5).unwrap(), 0.0);
        close(binomial_pd(0.0, 10.0, 0.0).unwrap(), 1.0);
        close(binomial_pd(10.0, 10.0, 1.0).unwrap(), 1.0);
        close(binomial_cd(9.0, 10.0, 1.0).unwrap(), 0.0);
        // Large N: mode-anchored recurrence must not underflow.
        let median = binomial_cd(5000.0, 10000.0, 0.5).unwrap();
        assert!((0.5039..0.5041).contains(&median), "got {median}");
        let pmf = binomial_pd(5000.0, 10000.0, 0.5).unwrap();
        assert!((0.0079..0.0080).contains(&pmf), "got {pmf}");
        // Recorded: N=0 errors; negative x is probability 0.
        assert!(binomial_pd(0.0, 0.0, 0.0).is_err());
        assert!(binomial_cd(0.0, 0.0, 0.0).is_err());
        close(binomial_pd(-1.0, 2.0, 0.5).unwrap(), 0.0);
        assert!(binomial_pd(1.5, 10.0, 0.5).is_err());
        assert!(binomial_pd(1.0, 10.0, 1.5).is_err());
        assert!(binomial_pd(1.0, -10.0, 0.5).is_err());
        assert!(binomial_cd(1.0, 10.5, 0.5).is_err());
    }

    #[test]
    fn poisson_distribution() {
        close(poisson_pd(2.0, 3.0).unwrap(), 0.22404180765538775);
        close(poisson_cd(2.0, 3.0).unwrap(), 0.4231900811268435);
        close(poisson_pd(0.0, 3.0).unwrap(), 0.049787068367863944);
        close(poisson_cd(0.0, 3.0).unwrap(), 0.049787068367863944);
        // Recorded: mu=0 errors; negative x is probability 0.
        assert!(poisson_pd(0.0, 0.0).is_err());
        assert!(poisson_cd(0.0, 0.0).is_err());
        close(poisson_pd(-1.0, 1.0).unwrap(), 0.0);
        close(poisson_cd(-1.0, 3.0).unwrap(), 0.0);
        // Large mean: e^-mu underflows, mode anchor must carry it.
        let median = poisson_cd(1000.0, 1000.0).unwrap();
        assert!((0.50..0.52).contains(&median), "got {median}");
        assert!(poisson_pd(1.5, 3.0).is_err());
        assert!(poisson_pd(1.0, -3.0).is_err());
        assert!(poisson_cd(1.0, -3.0).is_err());
    }
}
