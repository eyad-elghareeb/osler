use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cx { pub re: f64, pub im: f64 }
impl Cx {
    pub fn r(re: f64) -> Self { Self { re, im: 0.0 } }
    fn add(self, o: Self) -> Self { Self { re: self.re + o.re, im: self.im + o.im } }
    fn sub(self, o: Self) -> Self { Self { re: self.re - o.re, im: self.im - o.im } }
    fn mul(self, o: Self) -> Self { Self { re: self.re*o.re - self.im*o.im, im: self.re*o.im + self.im*o.re } }
    fn div(self, o: Self) -> Self { let d = o.re*o.re + o.im*o.im; Self { re: (self.re*o.re + self.im*o.im)/d, im: (self.im*o.re - self.re*o.im)/d } }
    fn neg(self) -> Self { Self { re: -self.re, im: -self.im } }
    pub fn abs(self) -> f64 { self.re.hypot(self.im) }
    fn arg(self) -> f64 { self.im.atan2(self.re) }
    fn pow(self, o: Self) -> Self {
        if o.im == 0.0 && o.re == o.re.trunc() && o.re.abs() <= 1000.0 {
            let n = o.re as i32;
            if n >= 0 { let mut a = Cx::r(1.0); for _ in 0..n { a = a.mul(self); } return a; }
            let mut a = Cx::r(1.0); for _ in 0..-n { a = a.mul(self); } return Cx::r(1.0).div(a);
        }
        if self.im == 0.0 && o.im == 0.0 && self.re >= 0.0 { return Cx::r(self.re.powf(o.re)); }
        let r = self.abs(); let t = self.arg();
        let lr = Cx { re: r.ln(), im: t }.mul(o);
        let m = lr.re.exp(); Cx { re: m * lr.im.cos(), im: m * lr.im.sin() }
    }
    fn sqrt(self) -> Self { self.pow(Cx::r(0.5)) }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Angle { Deg, Rad, Gra }
impl Angle {
    pub fn to_rad(self, x: f64) -> f64 { match self { Angle::Deg => x * std::f64::consts::PI / 180.0, Angle::Rad => x, Angle::Gra => x * std::f64::consts::PI / 200.0 } }
    pub fn from_rad(self, x: f64) -> f64 { match self { Angle::Deg => x * 180.0 / std::f64::consts::PI, Angle::Rad => x, Angle::Gra => x * 200.0 / std::f64::consts::PI } }
}

pub struct Ctx<'a> {
    pub angle: Angle,
    pub vars: &'a dyn Fn(char) -> Cx,
    pub complex: bool,
    pub fix: Option<i32>,
}

#[derive(Clone, Debug, PartialEq)]
enum Tok { Num(f64), Ident(String), Sym(char) }

fn tokenize(s: &str) -> Result<Vec<Tok>, String> {
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0; let mut out = Vec::new();
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() { i += 1; continue; }
        if c.is_ascii_digit() || (c == '.' && chars.get(i+1).map_or(false, |d| d.is_ascii_digit())) {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') { i += 1; }
            // exponent marker ×10^ is generated as E
            if i < chars.len() && chars[i] == 'E' {
                i += 1;
                if i < chars.len() && (chars[i] == '-' || chars[i] == '+') { i += 1; }
                while i < chars.len() && chars[i].is_ascii_digit() { i += 1; }
            }
            let text: String = chars[start..i].iter().collect();
            out.push(Tok::Num(text.parse().map_err(|_| "Syntax ERROR".to_string())?));
            continue;
        }
        if c.is_alphabetic() || c == 'π' || c == 'θ' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphabetic() || chars[i] == '#') { i += 1; }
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

    fn expr(&mut self) -> Result<Cx, String> { self.add() }
    fn add(&mut self) -> Result<Cx, String> {
        let mut v = self.mul()?;
        loop {
            if self.eat_sym('+') { v = v.add(self.mul()?); }
            else if self.eat_sym('-') || self.eat_sym('−') { v = v.sub(self.mul()?); }
            else { break; }
        }
        Ok(v)
    }
    fn starts_atom(t: Option<&Tok>) -> bool {
        matches!(t, Some(Tok::Num(_)) | Some(Tok::Ident(_)) | Some(Tok::Sym('(')) | Some(Tok::Sym('√')) | Some(Tok::Sym('∛')) | Some(Tok::Sym('∫')) | Some(Tok::Sym('Σ')) | Some(Tok::Sym('∏')))
    }
    fn mul(&mut self) -> Result<Cx, String> {
        let mut v = self.implicit()?;
        loop {
            if self.eat_sym('×') || self.eat_sym('*') { v = v.mul(self.implicit()?); }
            else if self.eat_sym('÷') || self.eat_sym('/') { let d = self.implicit()?; if d.abs() == 0.0 { return Err("Math ERROR".into()); } v = v.div(d); }
            else if self.peek() == Some(&Tok::Ident("nCr".into())) { self.pos += 1; v = Cx::r(ncr(v.re, self.implicit()?.re)?); }
            else if self.peek() == Some(&Tok::Ident("nPr".into())) { self.pos += 1; v = Cx::r(npr(v.re, self.implicit()?.re)?); }
            else if self.eat_sym('∠') { let a = self.ctx.angle.to_rad(self.implicit()?.re); v = Cx { re: v.re * a.cos(), im: v.re * a.sin() }; }
            else { break; }
        }
        Ok(v)
    }
    fn implicit(&mut self) -> Result<Cx, String> {
        let mut v = self.unary()?;
        while Self::starts_atom(self.peek()) && self.peek() != Some(&Tok::Ident("nCr".into())) && self.peek() != Some(&Tok::Ident("nPr".into())) {
            // implicit multiplication binds tighter than ÷ (Casio priority)
            v = v.mul(self.unary()?);
        }
        Ok(v)
    }
    fn unary(&mut self) -> Result<Cx, String> {
        if self.eat_sym('-') || self.eat_sym('−') { return Ok(self.unary()?.neg()); }
        if self.eat_sym('+') { return self.unary(); }
        self.power()
    }
    fn power(&mut self) -> Result<Cx, String> {
        let mut v = self.postfix()?;
        if self.eat_sym('^') {
            let e = self.unary()?;
            v = v.pow(e);
        }
        Ok(v)
    }
    fn postfix(&mut self) -> Result<Cx, String> {
        let mut v = self.atom()?;
        loop {
            if self.eat_sym('!') { v = Cx::r(factorial(v.re)?); }
            else if self.eat_sym('%') { v = Cx::r(v.re / 100.0); }
            else if self.eat_sym('²') { v = v.mul(v); }
            else if self.eat_sym('³') { v = v.mul(v).mul(v); }
            else if self.eat_sym('°') {
                // degrees, or DMS handled at entry level as a+b/60+c/3600
                v = Cx::r(self.ctx.angle.from_rad(self.ctx.angle.to_rad(v.re)) );
                // value stays in current angle unit; conversion is identity here
            }
            else { break; }
        }
        Ok(v)
    }
    fn args(&mut self) -> Result<Vec<Cx>, String> {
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
    fn atom(&mut self) -> Result<Cx, String> {
        match self.next() {
            Some(Tok::Num(n)) => Ok(Cx::r(n)),
            Some(Tok::Sym('(')) => { let v = self.expr()?; self.eat_sym(')'); Ok(v) }
            Some(Tok::Sym('√')) => { let a = self.args()?; let v = a[0]; if !self.ctx.complex && v.im == 0.0 && v.re < 0.0 { Err("Math ERROR".into()) } else { Ok(v.sqrt()) } }
            Some(Tok::Sym('∛')) => { let a = self.args()?; Ok(Cx::r(a[0].re.cbrt())) }
            Some(Tok::Ident(name)) => self.ident(&name),
            _ => Err("Syntax ERROR".into()),
        }
    }
    fn ident(&mut self, name: &str) -> Result<Cx, String> {
        let ang = self.ctx.angle;
        match name {
            "π" => return Ok(Cx::r(std::f64::consts::PI)),
            "e" => return Ok(Cx::r(std::f64::consts::E)),
            "i" => return Ok(Cx { re: 0.0, im: 1.0 }),
            "Ans" | "PreAns" | "A" | "B" | "C" | "D" | "E" | "F" | "M" | "X" | "Y" => {
                return Ok((self.ctx.vars)(name.chars().next().unwrap()));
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
            return Ok(Cx::r(a[0].re.ln() / base.re.ln()));
        }
        let a = self.args()?;
        let x = a.get(0).copied().unwrap_or(Cx::r(0.0));
        let r = x.re;
        let v = match name {
            "sin" => (ang.to_rad(r)).sin(),
            "cos" => (ang.to_rad(r)).cos(),
            "tan" => (ang.to_rad(r)).tan(),
            "asin" | "sin⁻¹" => ang.from_rad(r.asin()),
            "acos" | "cos⁻¹" => ang.from_rad(r.acos()),
            "atan" | "tan⁻¹" => ang.from_rad(r.atan()),
            "sinh" => r.sinh(), "cosh" => r.cosh(), "tanh" => r.tanh(),
            "asinh" => r.asinh(), "acosh" => r.acosh(), "atanh" => r.atanh(),
            "log" => { if r <= 0.0 { return Err("Math ERROR".into()); } r.log10() }
            "ln" => { if r <= 0.0 { return Err("Math ERROR".into()); } r.ln() }
            "Abs" => x.abs(),
            "arg" => ang.from_rad(x.arg()),
            "Conjg" => return Ok(Cx { re: x.re, im: -x.im }),
            "Int" => r.trunc(),
            "Intg" => r.floor(),
            "Rnd" => match self.ctx.fix { Some(f) => { let m = 10f64.powi(f); (r * m).round() / m } None => (r * 1e10).round() / 1e10 },
            "GCD" => gcd(a[0].re as i64, a[1].re as i64) as f64,
            "LCM" => { let (p, q) = (a[0].re as i64, a[1].re as i64); (p / gcd(p, q) * q).abs() as f64 }
            "Pol" => { let (p, q) = (a[0].re, a[1].re); return Ok(Cx { re: p.hypot(q), im: ang.from_rad(q.atan2(p)) }); }
            "Rec" => { let t = ang.to_rad(a[1].re); return Ok(Cx { re: a[0].re * t.cos(), im: a[0].re * t.sin() }); }
            "Ran" => pseudo_random(),
            "RanInt" => { let (lo, hi) = (a[0].re as i64, a[1].re as i64); (lo + (pseudo_random() * ((hi - lo + 1) as f64)) as i64) as f64 }
            _ => return Err("Syntax ERROR".into()),
        };
        if !v.is_finite() { return Err("Math ERROR".into()); }
        Ok(Cx::r(v))
    }
}

fn pseudo_random() -> f64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEED: AtomicU64 = AtomicU64::new(0x9E3779B97F4A7C15);
    let mut x = SEED.load(Ordering::Relaxed);
    x ^= x << 13; x ^= x >> 7; x ^= x << 17;
    SEED.store(x, Ordering::Relaxed);
    ((x >> 11) as f64) / ((1u64 << 53) as f64)
}
pub fn factorial(n: f64) -> Result<f64, String> {
    if n < 0.0 || n != n.trunc() || n > 69.0 { return Err("Math ERROR".into()); }
    Ok((1..=n as u64).fold(1.0, |a, i| a * i as f64))
}
fn ncr(n: f64, r: f64) -> Result<f64, String> {
    if r < 0.0 || r > n { return Err("Math ERROR".into()); }
    Ok(factorial(n)? / (factorial(r)? * factorial(n - r)?))
}
fn npr(n: f64, r: f64) -> Result<f64, String> {
    if r < 0.0 || r > n { return Err("Math ERROR".into()); }
    Ok(factorial(n)? / factorial(n - r)?)
}
pub fn gcd(mut a: i64, mut b: i64) -> i64 { a = a.abs(); b = b.abs(); while b != 0 { let t = b; b = a % b; a = t; } a }

pub fn evaluate(text: &str, ctx: &Ctx) -> Result<Cx, String> {
    // Calculus templates are expanded by the state layer into numeric
    // calls before reaching here; plain expressions parse directly.
    let toks = tokenize(text)?;
    if toks.is_empty() { return Err("Syntax ERROR".into()); }
    let mut p = P { toks, pos: 0, ctx };
    let v = p.expr()?;
    if p.pos != p.toks.len() { return Err("Syntax ERROR".into()); }
    if !v.re.is_finite() || !v.im.is_finite() { return Err("Math ERROR".into()); }
    if v.re.abs() >= 1e100 || (v.re != 0.0 && v.re.abs() < 1e-99) { /* underflow to 0 handled by display */ }
    Ok(v)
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
fn gcd128(mut a: i128, mut b: i128) -> i128 { a = a.abs(); b = b.abs(); while b != 0 { let t = b; b = a % b; a = t; } if a == 0 { 1 } else { a } }

#[derive(Clone, Debug, PartialEq)]
pub struct Exact {
    /// squarefree radicand -> coefficient; radicand 1 is the rational part
    pub terms: BTreeMap<i128, Rat>,
    pub pi: Option<Rat>,
}
impl Exact {
    pub fn rat(r: Rat) -> Self { let mut t = BTreeMap::new(); if !r.is_zero() { t.insert(1, r); } Self { terms: t, pi: None } }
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
        Some(format!("{}/{}", numer, den))
    }
}
fn squarefree_part(mut n: i128) -> (i128, i128) {
    let mut sq: i128 = 1; let mut rad: i128 = 1; let mut p: i128 = 2;
    while p * p <= n {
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
    fn expr(&mut self) -> Option<Exact> {
        let mut v = self.mul()?;
        loop {
            if self.eat('+') { v = v.add(self.mul()?)?; }
            else if self.eat('-') || self.eat('−') { v = v.add(self.mul()?.neg())?; }
            else { break; }
        }
        Some(v)
    }
    fn mul(&mut self) -> Option<Exact> {
        let mut v = self.implicit()?;
        loop {
            if self.eat('×') || self.eat('*') { v = v.mul(self.implicit()?)?; }
            else if self.eat('÷') || self.eat('/') { v = v.div(self.implicit()?)?; }
            else { break; }
        }
        Some(v)
    }
    fn implicit(&mut self) -> Option<Exact> {
        let mut v = self.unary()?;
        while matches!(self.peek(), Some(Tok::Num(_)) | Some(Tok::Ident(_)) | Some(Tok::Sym('(')) | Some(Tok::Sym('√'))) {
            v = v.mul(self.unary()?)?;
        }
        Some(v)
    }
    fn unary(&mut self) -> Option<Exact> {
        if self.eat('-') || self.eat('−') { return Some(self.unary()?.neg()); }
        self.power()
    }
    fn power(&mut self) -> Option<Exact> {
        let mut v = self.postfix()?;
        if self.eat('^') {
            let e = self.unary()?;
            if e.pi.is_some() || e.terms.len() != 1 { return None; }
            let r = e.terms.get(&1)?;
            if r.d == 1 && r.n.abs() <= 12 {
                let mut acc = Exact::rat(Rat { n: 1, d: 1 });
                for _ in 0..r.n.abs() { acc = acc.mul(v.clone())?; }
                v = if r.n < 0 { Exact::rat(Rat { n: 1, d: 1 }).div(acc)? } else { acc };
            } else if r.n == 1 && r.d == 2 {
                // sqrt of rational
                if v.pi.is_some() || v.terms.len() != 1 { return None; }
                let q = v.terms.get(&1)?;
                v = sqrt_rat(*q)?;
            } else { return None; }
        }
        Some(v)
    }
    fn postfix(&mut self) -> Option<Exact> {
        let mut v = self.atom()?;
        loop {
            if self.eat('²') { v = v.clone().mul(v)?; }
            else if self.eat('³') { v = v.clone().mul(v.clone())?.mul(v)?; }
            else if self.eat('!') {
                let r = v.terms.get(&1)?; if v.terms.len() != 1 || r.d != 1 { return None; }
                v = Exact::rat(Rat { n: factorial(r.n as f64).ok()? as i128, d: 1 });
            } else if self.eat('%') {
                v = v.div(Exact::rat(Rat { n: 100, d: 1 }))?;
            } else { break; }
        }
        Some(v)
    }
    fn atom(&mut self) -> Option<Exact> {
        match self.toks.get(self.pos).cloned()? {
            Tok::Num(n) => {
                self.pos += 1;
                // decimal literal as exact rational
                let s = format!("{}", n);
                if let Some((a, b)) = s.split_once('.') {
                    let den = 10i128.pow(b.len() as u32);
                    let num: i128 = format!("{}{}", a, b).parse().ok()?;
                    Some(Exact::rat(Rat::new(num, den)?))
                } else {
                    Some(Exact::rat(Rat { n: n as i128, d: 1 }))
                }
            }
            Tok::Sym('(') => { self.pos += 1; let v = self.expr()?; self.eat(')'); Some(v) }
            Tok::Sym('√') => {
                self.pos += 1;
                if !self.eat('(') { return None; }
                let v = self.expr()?; self.eat(')');
                if v.pi.is_some() || v.terms.len() != 1 { return None; }
                sqrt_rat(*v.terms.get(&1)?)
            }
            Tok::Ident(name) => {
                self.pos += 1;
                match name.as_str() {
                    "π" => Some(Exact { terms: BTreeMap::new(), pi: Some(Rat { n: 1, d: 1 }) }),
                    "sin" | "cos" | "tan" => {
                        if !self.eat('(') { return None; }
                        let arg = self.expr()?; self.eat(')');
                        exact_trig(&name, arg, self.angle)
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }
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
    // multiples of 15 degrees (or pi/12)
    let deg: f64 = match (angle, &arg.pi, arg.terms.get(&1)) {
        (Angle::Deg, None, Some(r)) if arg.terms.len() == 1 && r.d == 1 => r.n as f64,
        (Angle::Rad, Some(p), _) => (p.n as f64 / p.d as f64) * 180.0,
        _ => return None,
    };
    if deg % 15.0 != 0.0 { return None; }
    let k = ((deg / 15.0) as i64).rem_euclid(24);
    // sin values for k*15deg as surd sums
    let s = |terms: &[(i128, i128, i128)]| -> Exact {
        let mut t = BTreeMap::new();
        for (rad, n, d) in terms { t.insert(*rad, Rat::new(*n, *d).unwrap()); }
        Exact { terms: t, pi: None }
    };
    let sin = |k: i64| -> Option<Exact> {
        Some(match k {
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
    };
    match name {
        "sin" => sin(k),
        "cos" => sin((k + 6).rem_euclid(24)),
        "tan" => {
            let a = sin(k)?; let b = sin((k + 6).rem_euclid(24))?;
            a.div(b)
        }
        _ => None,
    }
}

/// Format like the calculator: 10 significant digits, Norm1/Norm2/Fix/Sci.
pub fn format_value(v: f64, fix: Option<i32>, sci: Option<i32>, norm2: bool, eng: i32) -> String {
    if v == 0.0 { return match fix { Some(f) => format!("{:.*}", f as usize, 0.0), None => "0".into() }; }
    if let Some(f) = fix {
        if v.abs() >= 1e10 { return sci_format(v, 9); }
        return format!("{:.*}", f as usize, v);
    }
    if let Some(s) = sci {
        return sci_format(v, s as usize);
    }
    if eng != 0 {
        let exp = (v.abs().log10().floor() as i32 / 3 + eng) * 3;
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
