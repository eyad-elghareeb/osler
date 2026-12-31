use crate::eval::*;
use crate::ineq_dist::{binomial_cd, binomial_pd, inverse_normal, normal_cd, normal_pd,
    poisson_cd, poisson_pd, solve_inequality, Rel};
use crate::font::glyph;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode { Comp, Cmplx, Stat, BaseN, Eqn, Matrix, Table, Vector, Verify, Ineq, Dist }
impl Mode {
    fn name(self) -> &'static str {
        match self { Mode::Comp=>"COMP", Mode::Cmplx=>"CMPLX", Mode::Stat=>"STAT", Mode::BaseN=>"BASE-N", Mode::Eqn=>"EQN", Mode::Matrix=>"MATRIX", Mode::Table=>"TABLE", Mode::Vector=>"VECTOR", Mode::Verify=>"VERIFY", Mode::Ineq=>"INEQ", Mode::Dist=>"DIST" }
    }
}

#[derive(Clone, Debug)]
enum Screen {
    Expr,
    Menu { title: String, items: Vec<String>, kind: MenuKind },
    Prompt { label: String, input: String, kind: PromptKind },
    List { title: String, lines: Vec<String>, scroll: usize },
    Error(String),
}
#[derive(Clone, Debug, PartialEq)]
enum MenuKind { Mode, Mode2, Setup, SetupFix, SetupSci, SetupNorm, Clr, Const, Conv, StatType, EqnType, MatrixWhich, MatrixOp, VectorWhich, VectorOp, BaseWhich, Drg, IneqDegree, IneqRel, DistType }
#[derive(Clone, Debug)]
enum PromptKind {
    StatData, EqnCoeff, MatrixEntry, VectorEntry,
    TableFunc, TableStart, TableEnd, TableStep,
    SolveGuess, CalcVar(char), IneqCoeff, DistParam,
}

pub struct Calc {
    mode: Mode,
    expr: String,
    cursor: usize, // byte index in expr
    result: Option<Cx>,
    result_exact: Option<String>,
    show_exact: bool,
    last_expr: String,
    shift: bool,
    alpha: bool,
    sto: bool,
    rcl: bool,
    angle: Angle,
    fix: Option<i32>,
    sci: Option<i32>,
    norm2: bool,
    mixed: bool,
    math_io: bool,
    eng: i32,
    ans: Cx,
    pre_ans: Cx,
    vars: [Cx; 9], // A B C D E F M X Y
    history: Vec<(String, Cx)>,
    hist_pos: Option<usize>,
    screen: Screen,
    // mode data
    stat_data: Vec<f64>,
    stat_freq: bool,
    eqn_kind: usize,
    eqn_coeffs: Vec<f64>,
    matrices: [Vec<Vec<f64>>; 3],
    mat_which: usize,
    mat_dims: (usize, usize),
    mat_pos: usize,
    vectors: [Vec<f64>; 3],
    vec_which: usize,
    vec_pos: usize,
    table_func: String,
    table_vals: Vec<f64>,
    base: u32,
    ineq_degree: usize,
    ineq_rel: Rel,
    ineq_coeffs: Vec<f64>,
    dist_kind: usize,
    dist_vals: Vec<f64>,
    pending_solve: Option<String>,
    pending_calc: Option<String>,
    verify: bool,
}

impl Default for Calc { fn default() -> Self { Self::new() } }

impl Calc {
    pub fn new() -> Self {
        Self {
            mode: Mode::Comp, expr: String::new(), cursor: 0,
            result: None, result_exact: None, show_exact: true, last_expr: String::new(),
            shift: false, alpha: false, sto: false, rcl: false,
            angle: Angle::Deg, fix: None, sci: None, norm2: false, mixed: false, math_io: true,
            eng: 0, ans: Cx::r(0.0), pre_ans: Cx::r(0.0), vars: [Cx::r(0.0); 9],
            history: Vec::new(), hist_pos: None, screen: Screen::Expr,
            stat_data: Vec::new(), stat_freq: false,
            eqn_kind: 0, eqn_coeffs: Vec::new(),
            matrices: [vec![vec![0.0]], vec![vec![0.0]], vec![vec![0.0]]],
            mat_which: 0, mat_dims: (2, 2), mat_pos: 0,
            vectors: [vec![0.0; 3], vec![0.0; 3], vec![0.0; 3]],
            vec_which: 0, vec_pos: 0,
            table_func: String::new(), table_vals: Vec::new(),
            ineq_degree: 2, ineq_rel: Rel::Gt, ineq_coeffs: Vec::new(),
            dist_kind: 1, dist_vals: Vec::new(),
            base: 10, pending_solve: None, pending_calc: None, verify: false,
        }
    }
    pub fn reset(&mut self) { *self = Self::new(); }

    pub fn result_text(&self) -> String {
        if let Some(r) = self.result {
            if self.show_exact {
                if let Some(e) = &self.result_exact { return e.clone(); }
            }
            return self.format_cx(r);
        }
        self.expr.clone()
    }
    pub fn eval_text(&self, text: &str) -> Result<String, String> {
        let v = self.evaluate(text)?;
        Ok(self.format_cx(v))
    }
    fn format_cx(&self, v: Cx) -> String {
        if v.im.abs() < 1e-12 {
            return format_value(v.re, self.fix, self.sci, self.norm2, self.eng);
        }
        let re = format_value(v.re, self.fix, self.sci, self.norm2, 0);
        let im = format_value(v.im.abs(), self.fix, self.sci, self.norm2, 0);
        if v.re.abs() < 1e-12 {
            return if v.im < 0.0 { format!("-{}i", im) } else { format!("{}i", im) };
        }
        format!("{}{}{}i", re, if v.im < 0.0 { "-" } else { "+" }, im)
    }
    fn var(&self, c: char) -> Cx {
        match c {
            'A' => self.vars[0], 'B' => self.vars[1], 'C' => self.vars[2],
            'D' => self.vars[3], 'E' => self.vars[4], 'F' => self.vars[5],
            'M' => self.vars[6], 'X' => self.vars[7], 'Y' => self.vars[8],
            _ => self.ans,
        }
    }
    fn evaluate(&self, text: &str) -> Result<Cx, String> {
        let expanded = self.expand_calculus(text)?;
        let vars = |c: char| self.var(c);
        let ctx = Ctx { angle: self.angle, vars: &vars, complex: self.mode == Mode::Cmplx, fix: self.fix };
        evaluate(&expanded, &ctx)
    }
    /// Expand ∫(f,a,b) / d/dx(f,x) / Σ(f,a,b) / ∏ templates numerically.
    fn expand_calculus(&self, text: &str) -> Result<String, String> {
        let mut s = text.to_string();
        for marker in ["∫(", "Σ(", "∏(", "d/dx("] {
            while let Some(start) = s.find(marker) {
                let open = start + marker.len() - 1;
                let close = matching_paren(&s, open).ok_or("Syntax ERROR")?;
                let inner = &s[open + 1..close];
                let parts = split_top(inner);
                if parts.len() < 2 { return Err("Syntax ERROR".into()); }
                let f = parts[0].clone();
                let val = match marker {
                    "d/dx(" => {
                        let x0 = self.evaluate(&parts[1])?.re;
                        let h = 1e-4;
                        let fp = self.eval_with_x(&f, x0 + h)?;
                        let fm = self.eval_with_x(&f, x0 - h)?;
                        (fp - fm) / (2.0 * h)
                    }
                    "∫(" => {
                        if parts.len() < 3 { return Err("Syntax ERROR".into()); }
                        let a = self.evaluate(&parts[1])?.re;
                        let b = self.evaluate(&parts[2])?.re;
                        // Simpson with 2000 panels
                        let n = 2000usize;
                        let h = (b - a) / n as f64;
                        let mut sum = self.eval_with_x(&f, a)? + self.eval_with_x(&f, b)?;
                        for i in 1..n {
                            let coef = if i % 2 == 1 { 4.0 } else { 2.0 };
                            sum += coef * self.eval_with_x(&f, a + h * i as f64)?;
                        }
                        sum * h / 3.0
                    }
                    _ => {
                        if parts.len() < 3 { return Err("Syntax ERROR".into()); }
                        let a = self.evaluate(&parts[1])?.re as i64;
                        let b = self.evaluate(&parts[2])?.re as i64;
                        if (b - a).abs() > 100000 { return Err("Math ERROR".into()); }
                        let mut acc = if marker == "Σ(" { 0.0 } else { 1.0 };
                        let mut x = a;
                        while x <= b {
                            let v = self.eval_with_x(&f, x as f64)?;
                            if marker == "Σ(" { acc += v; } else { acc *= v; }
                            x += 1;
                        }
                        acc
                    }
                };
                s = format!("{}({}){}", &s[..start], val, &s[close + 1..]);
            }
        }
        Ok(s)
    }
    fn eval_with_x(&self, f: &str, x: f64) -> Result<f64, String> {
        let vars = |c: char| if c == 'X' { Cx::r(x) } else { self.var(c) };
        let ctx = Ctx { angle: self.angle, vars: &vars, complex: false, fix: self.fix };
        Ok(evaluate(&self.expand_calculus(f)?, &ctx)?.re)
    }

    fn insert(&mut self, text: &str) {
        if self.result.is_some() {
            // typing after a result: operator continues from Ans, else fresh
            let op_start = text.chars().next().map_or(false, |c| "+-×÷^!%²³".contains(c));
            self.expr = if op_start { "Ans".to_string() } else { String::new() };
            self.cursor = self.expr.len();
            self.result = None; self.result_exact = None;
        }
        self.expr.insert_str(self.cursor, text);
        self.cursor += text.len();
        self.hist_pos = None;
    }
    fn backspace(&mut self) {
        if self.cursor == 0 { return; }
        let prev = self.expr[..self.cursor].chars().last().unwrap();
        let start = self.cursor - prev.len_utf8();
        // delete whole function name if it ends here
        let mut s = start;
        for name in ["sin⁻¹(", "cos⁻¹(", "tan⁻¹(", "sinh(", "cosh(", "tanh(", "sin(", "cos(", "tan(", "log(", "ln(", "Abs(", "Ans", "PreAns", "√(", "∛(", "∫(", "Σ(", "∏(", "d/dx(", "GCD(", "LCM(", "Pol(", "Rec(", "RanInt#(", "Ran#", "Intg(", "Int(", "Rnd("] {
            if self.expr[..self.cursor].ends_with(name) { s = self.cursor - name.len(); break; }
        }
        self.expr.replace_range(s..self.cursor, "");
        self.cursor = s;
        self.result = None;
    }
    fn move_cursor(&mut self, dir: i32) {
        if dir < 0 && self.cursor > 0 {
            self.cursor -= self.expr[..self.cursor].chars().last().unwrap().len_utf8();
        } else if dir > 0 && self.cursor < self.expr.len() {
            self.cursor += self.expr[self.cursor..].chars().next().unwrap().len_utf8();
        }
    }

    fn equals(&mut self, approx: bool) {
        if self.expr.is_empty() {
            if let Some(r) = self.result { self.ans = r; }
            return;
        }
        let text = self.expr.clone();
        // VERIFY / equation with =
        if let Some((lhs, rhs)) = text.split_once('=') {
            match (self.evaluate(lhs), self.evaluate(rhs)) {
                (Ok(a), Ok(b)) => {
                    let ok = (a.re - b.re).abs() < 1e-9 && (a.im - b.im).abs() < 1e-9;
                    self.screen = Screen::List { title: text.clone(), lines: vec![if ok { "True".into() } else { "False".into() }], scroll: 0 };
                    self.last_expr = text;
                }
                _ => self.screen = Screen::Error("Syntax ERROR".into()),
            }
            return;
        }
        match self.evaluate(&text) {
            Ok(v) => {
                self.pre_ans = self.ans;
                self.ans = v;
                self.result = Some(v);
                self.last_expr = text.clone();
                self.history.push((text.clone(), v));
                if self.history.len() > 100 { self.history.remove(0); }
                self.hist_pos = None;
                self.result_exact = if approx || v.im.abs() > 1e-12 {
                    None
                } else {
                    evaluate_exact(&text, self.angle).and_then(|e| e.display(self.mixed))
                };
                self.show_exact = self.result_exact.is_some() && self.math_io;
                self.expr = text;
                self.cursor = self.expr.len();
            }
            Err(e) => { self.screen = Screen::Error(e); }
        }
    }

    pub fn press(&mut self, code: u32) {
        // ON / AC from anywhere
        if code == 255 { self.screen = Screen::Expr; self.expr.clear(); self.cursor = 0; self.result = None; return; }
        match self.screen.clone() {
            Screen::Error(_) => {
                if code == 66 || code == 38 || code == 55 {
                    self.screen = Screen::Expr;
                    if code == 66 { self.expr.clear(); self.cursor = 0; }
                }
                return;
            }
            Screen::Menu { kind, items, .. } => { self.menu_press(kind, items.len(), code); return; }
            Screen::Prompt { label, input, kind } => { self.prompt_press(label, input, kind, code); return; }
            Screen::List { title, lines, scroll } => {
                match code {
                    66 => { self.screen = Screen::Expr; }
                    71 => { self.open_mode_menu(); }
                    39 => { let s = scroll.saturating_sub(1); self.screen = Screen::List { title, lines, scroll: s }; }
                    54 => { let s = (scroll + 1).min(lines.len().saturating_sub(1)); self.screen = Screen::List { title, lines, scroll: s }; }
                    _ => {}
                }
                return;
            }
            Screen::Expr => {}
        }
        let shift = self.shift;
        let alpha = self.alpha;
        // modifier keys themselves
        match code {
            7 => { self.shift = !self.shift; self.alpha = false; return; }
            23 => { self.alpha = !self.alpha; self.shift = false; return; }
            _ => {}
        }
        self.shift = false; self.alpha = false;

        if shift && code == 71 { self.open_setup(); return; }
        if code == 71 { self.open_mode_menu(); return; }
        if shift && code == 34 { // CLR
            self.screen = Screen::Menu { title: "Clear?".into(), items: vec!["1:Setup".into(), "2:Memory".into(), "3:All".into()], kind: MenuKind::Clr };
            return;
        }
        if self.sto || self.rcl {
            if let Some(idx) = var_index(code) {
                if self.sto { self.vars[idx] = self.result.unwrap_or(self.ans); }
                else { let names = ["A","B","C","D","E","F","M","X","Y"]; self.insert(names[idx]); }
                self.sto = false; self.rcl = false;
                return;
            }
            self.sto = false; self.rcl = false;
        }
        if shift && code == 3 { self.sto = true; return; }
        if code == 3 { self.rcl = true; return; }

        // digits
        let digit = match code { 100=>Some('0'),0=>Some('1'),16=>Some('2'),32=>Some('3'),1=>Some('4'),17=>Some('5'),33=>Some('6'),2=>Some('7'),18=>Some('8'),34=>Some('9'), _=>None };
        if let Some(d) = digit {
            if shift {
                match d {
                    '7' => { self.screen = Screen::Menu { title: "CONST".into(), items: CONSTANTS.iter().enumerate().map(|(i,(n,_))| format!("{:02}:{}", i+1, n)).collect(), kind: MenuKind::Const }; return; }
                    '8' => { self.screen = Screen::Menu { title: "CONV".into(), items: CONVERSIONS.iter().enumerate().map(|(i,(n,_))| format!("{:02}:{}", i+1, n)).collect(), kind: MenuKind::Conv }; return; }
                    '4' => { self.screen = Screen::Menu { title: "MATRIX".into(), items: vec!["1:MatA".into(),"2:MatB".into(),"3:MatC".into(),"4:MatAns".into()], kind: MenuKind::MatrixWhich }; return; }
                    '5' => { self.screen = Screen::Menu { title: "VECTOR".into(), items: vec!["1:VctA".into(),"2:VctB".into(),"3:VctC".into(),"4:VctAns".into()], kind: MenuKind::VectorWhich }; return; }
                    '1' => { self.stat_results(); return; }
                    '0' => { self.insert("Rnd("); return; }
                    _ => {}
                }
            }
            self.insert(&d.to_string());
            return;
        }

        match code {
            66 => { // AC
                if shift { self.expr.clear(); self.cursor = 0; self.result = None; }
                else { self.expr.clear(); self.cursor = 0; self.result = None; self.result_exact = None; }
            }
            50 => { if shift { /* INS toggle: overwrite not modelled separately */ } else { self.backspace(); } }
            38 => self.move_cursor(-1),
            55 => self.move_cursor(1),
            39 | 54 => {
                if self.history.is_empty() { return; }
                let pos = match self.hist_pos {
                    None => if code == 39 { self.history.len() - 1 } else { return; },
                    Some(p) => if code == 39 { p.saturating_sub(1) } else { (p + 1).min(self.history.len() - 1) },
                };
                self.hist_pos = Some(pos);
                self.expr = self.history[pos].0.clone();
                self.cursor = self.expr.len();
                self.result = Some(self.history[pos].1);
                self.result_exact = None;
            }
            96 => self.equals(shift), // = / SHIFT+= approx
            48 => if shift { self.insert("Pol("); } else { self.insert("+"); },
            64 => if shift { self.insert("Rec("); } else { self.insert("-"); },
            49 => if shift { self.insert("nPr"); } else { self.insert("×"); },
            65 => if shift { self.insert("nCr"); } else { self.insert("÷"); },
            99 => if shift { self.insert("Ran#"); } else { self.insert("."); },
            98 => if shift { self.insert("π"); } else if alpha { self.insert("e"); } else { self.insert("×10^"); },
            97 => if shift { self.screen = Screen::Menu { title: "DRG".into(), items: vec!["1:Deg".into(),"2:Rad".into(),"3:Gra".into()], kind: MenuKind::Drg }; }
                  else if alpha { self.insert("PreAns"); } else { self.insert("Ans"); },
            35 => if shift { self.insert("%"); } else if alpha { self.insert("X"); } else { self.insert("("); },
            51 => if shift { self.insert(","); } else if alpha { self.insert("Y"); } else { self.insert(")"); },
            67 => { // S<=>D
                if shift { self.mixed = !self.mixed; if let Some(v) = self.result { self.result_exact = evaluate_exact(&self.last_expr, self.angle).and_then(|e| e.display(self.mixed)); } }
                else if self.result.is_some() {
                    if self.result_exact.is_none() {
                        self.result_exact = evaluate_exact(&self.last_expr, self.angle).and_then(|e| e.display(self.mixed));
                    }
                    self.show_exact = !self.show_exact && self.result_exact.is_some();
                }
            }
            83 => { // M+ / M-
                let v = self.result.unwrap_or(self.ans);
                if shift { self.vars[6] = Cx { re: self.vars[6].re - v.re, im: self.vars[6].im - v.im }; }
                else { self.vars[6] = Cx { re: self.vars[6].re + v.re, im: self.vars[6].im + v.im }; }
                self.result = Some(v);
            }
            19 => { // ENG
                self.eng = if shift { self.eng - 1 } else { self.eng + 1 };
                if self.eng.abs() > 4 { self.eng = 0; }
            }
            6 => { // CALC / SOLVE
                if shift {
                    self.pending_solve = Some(self.expr.clone());
                    self.screen = Screen::Prompt { label: "X=".into(), input: String::new(), kind: PromptKind::SolveGuess };
                } else if alpha {
                    self.insert("=");
                } else {
                    // CALC: prompt for X then evaluate
                    self.pending_calc = Some(self.expr.clone());
                    self.screen = Screen::Prompt { label: "X=".into(), input: String::new(), kind: PromptKind::CalcVar('X') };
                }
            }
            22 => if shift { self.insert("d/dx("); } else if alpha { self.insert(":"); } else { self.insert("∫("); },
            70 => if shift { self.insert("!"); } else { self.insert("^-1"); },
            86 => if shift { self.insert("Σ("); } else { self.insert("log_["); },
            5 => if shift { self.insert("⌊"); } else { self.insert("/"); },
            21 => if shift { self.insert("∛("); } else { self.insert("√("); },
            37 => if shift { self.insert("³"); } else { self.insert("²"); },
            53 => if shift { self.insert("^(1/"); } else { self.insert("^"); },
            69 => if shift { self.insert("10^"); } else { self.insert("log("); },
            85 => if shift { self.insert("e^"); } else { self.insert("ln("); },
            4 => if alpha { self.insert("A"); } else { self.insert("-"); },
            20 => if alpha { self.insert("B"); } else if shift { self.dms_convert(); } else { self.insert("°"); },
            36 => if alpha { self.insert("C"); } else { self.insert("hyp"); },
            52 => if alpha { self.insert("D"); } else if shift { self.insert("sin⁻¹("); } else { self.insert("sin("); },
            68 => if alpha { self.insert("E"); } else if shift { self.insert("cos⁻¹("); } else { self.insert("cos("); },
            84 => if alpha { self.insert("F"); } else if shift { self.insert("tan⁻¹("); } else { self.insert("tan("); },
            _ => {}
        }
        // hyp prefix rewrite: hyp sin( -> sinh(
        if self.expr.contains("hypsin(") { self.expr = self.expr.replace("hypsin(", "sinh("); self.cursor = self.expr.len(); }
        if self.expr.contains("hypcos(") { self.expr = self.expr.replace("hypcos(", "cosh("); self.cursor = self.expr.len(); }
        if self.expr.contains("hyptan(") { self.expr = self.expr.replace("hyptan(", "tanh("); self.cursor = self.expr.len(); }
        if self.expr.contains("hypsin⁻¹(") { self.expr = self.expr.replace("hypsin⁻¹(", "asinh("); self.cursor = self.expr.len(); }
        if self.expr.contains("hypcos⁻¹(") { self.expr = self.expr.replace("hypcos⁻¹(", "acosh("); self.cursor = self.expr.len(); }
        if self.expr.contains("hyptan⁻¹(") { self.expr = self.expr.replace("hyptan⁻¹(", "atanh("); self.cursor = self.expr.len(); }
    }
    fn dms_convert(&mut self) {
        if let Some(v) = self.result {
            let d = v.re.trunc();
            let m = ((v.re - d).abs() * 60.0).trunc();
            let s = ((v.re - d).abs() * 3600.0 - m * 60.0).round();
            self.screen = Screen::List { title: String::new(), lines: vec![format!("{}°{}'{}\"", d, m, s)], scroll: 0 };
        }
    }
    fn open_mode_menu(&mut self) {
        self.screen = Screen::Menu {
            title: "MODE ▼".into(),
            items: vec!["1:COMP".into(),"2:CMPLX".into(),"3:STAT".into(),"4:BASE-N".into(),"5:EQN".into(),"6:MATRIX".into(),"7:TABLE".into(),"8:VECTOR".into(),"9:VERIFY".into(),"▼:More".into()],
            kind: MenuKind::Mode,
        };
    }
    fn open_setup(&mut self) {
        self.screen = Screen::Menu {
            title: "SETUP".into(),
            items: vec!["1:MthIO".into(),"2:LineIO".into(),"3:Deg".into(),"4:Rad".into(),"5:Gra".into(),"6:Fix".into(),"7:Sci".into(),"8:Norm".into(),"9:ab/c".into()],
            kind: MenuKind::Setup,
        };
    }
    fn open_mode_menu2(&mut self) {
        self.screen = Screen::Menu {
            title: "MODE".into(),
            items: vec!["1:INEQ".into(), "2:DIST".into()],
            kind: MenuKind::Mode2,
        };
    }
    fn set_mode(&mut self, mode: Mode) {
        self.mode = mode;
        self.expr.clear(); self.cursor = 0; self.result = None; self.result_exact = None;
        self.screen = Screen::Expr;
        match mode {
            Mode::Stat => {
                self.screen = Screen::Menu { title: "STAT".into(), items: vec!["1:1-VAR".into(),"2:A+BX".into(),"3:_+CX2".into(),"4:lnX".into(),"5:e^X".into(),"6:A·B^X".into(),"7:A·X^B".into(),"8:1/X".into()], kind: MenuKind::StatType };
            }
            Mode::Eqn => {
                self.screen = Screen::Menu { title: "EQN".into(), items: vec!["1:anX+bnY=cn".into(),"2:anX+bnY+cnZ=dn".into(),"3:aX2+bX+c=0".into(),"4:aX3+bX2+cX+d=0".into()], kind: MenuKind::EqnType };
            }
            Mode::Matrix => {
                self.screen = Screen::Menu { title: "MATRIX".into(), items: vec!["1:MatA".into(),"2:MatB".into(),"3:MatC".into()], kind: MenuKind::MatrixWhich };
            }
            Mode::Vector => {
                self.screen = Screen::Menu { title: "VECTOR".into(), items: vec!["1:VctA".into(),"2:VctB".into(),"3:VctC".into()], kind: MenuKind::VectorWhich };
            }
            Mode::Table => {
                self.screen = Screen::Prompt { label: "f(X)=".into(), input: String::new(), kind: PromptKind::TableFunc };
            }
            Mode::BaseN => {
                self.screen = Screen::Menu { title: "BASE-N".into(), items: vec!["1:DEC".into(),"2:HEX".into(),"3:OCT".into(),"4:BIN".into()], kind: MenuKind::BaseWhich };
            }
            Mode::Ineq => {
                self.screen = Screen::Menu { title: "INEQ".into(), items: vec!["1:aX²+bX+c".into(), "2:aX³+bX²+cX+d".into()], kind: MenuKind::IneqDegree };
            }
            Mode::Dist => {
                self.screen = Screen::Menu { title: "DIST".into(), items: vec!["1:NrmPD".into(),"2:NrmCD".into(),"3:InvN".into(),"4:BinPD".into(),"5:BinCD".into(),"6:PoiPD".into(),"7:PoiCD".into()], kind: MenuKind::DistType };
            }
            _ => {}
        }
    }
    fn menu_press(&mut self, kind: MenuKind, _count: usize, code: u32) {
        if code == 66 { self.screen = Screen::Expr; return; }
        // MODE menu second page (INEQ/DIST) on the down/up keys, so the
        // original 1-9 mode numbers keep their meaning.
        if kind == MenuKind::Mode && code == 54 { self.open_mode_menu2(); return; }
        if kind == MenuKind::Mode2 && code == 39 { self.open_mode_menu(); return; }
        let digit = match code { 0=>1,16=>2,32=>3,1=>4,17=>5,33=>6,2=>7,18=>8,34=>9,100=>0, _=>return };
        self.screen = Screen::Expr;
        match kind {
            MenuKind::Mode => {
                let mode = match digit { 1=>Mode::Comp,2=>Mode::Cmplx,3=>Mode::Stat,4=>Mode::BaseN,5=>Mode::Eqn,6=>Mode::Matrix,7=>Mode::Table,8=>Mode::Vector,9=>Mode::Verify, _=>return };
                self.set_mode(mode);
            }
            MenuKind::Setup => match digit {
                1 => self.math_io = true,
                2 => self.math_io = false,
                3 => self.angle = Angle::Deg,
                4 => self.angle = Angle::Rad,
                5 => self.angle = Angle::Gra,
                6 => self.screen = Screen::Menu { title: "Fix 0-9".into(), items: (0..=9).map(|i| format!("{}", i)).collect(), kind: MenuKind::SetupFix },
                7 => self.screen = Screen::Menu { title: "Sci 0-9".into(), items: (0..=9).map(|i| format!("{}", i)).collect(), kind: MenuKind::SetupSci },
                8 => self.screen = Screen::Menu { title: "Norm".into(), items: vec!["1:Norm1".into(),"2:Norm2".into()], kind: MenuKind::SetupNorm },
                9 => self.mixed = !self.mixed,
                _ => {}
            },
            MenuKind::SetupFix => { self.fix = Some(digit); self.sci = None; }
            MenuKind::SetupSci => { self.sci = Some(digit); self.fix = None; }
            MenuKind::SetupNorm => { self.fix = None; self.sci = None; self.norm2 = digit == 2; }
            MenuKind::Drg => { self.angle = match digit { 1=>Angle::Deg, 2=>Angle::Rad, _=>Angle::Gra }; }
            MenuKind::Clr => match digit {
                1 => { self.angle = Angle::Deg; self.fix = None; self.sci = None; self.norm2 = false; self.math_io = true; self.mixed = false; }
                2 => { self.vars = [Cx::r(0.0); 9]; self.ans = Cx::r(0.0); }
                3 => { self.reset(); }
                _ => {}
            },
            MenuKind::Const => {
                // two-digit selection: first digit stored via expr trick is
                // complex; single digit picks first nine, others via list scroll
                if digit >= 1 && (digit as usize) <= CONSTANTS.len() {
                    self.insert(&format!("{}", CONSTANTS[digit as usize - 1].1));
                }
            }
            MenuKind::Conv => {
                if digit >= 1 && (digit as usize) <= CONVERSIONS.len() {
                    self.insert(&format!("×{}", CONVERSIONS[digit as usize - 1].1));
                }
            }
            MenuKind::StatType => {
                self.stat_data.clear();
                self.screen = Screen::Prompt { label: "x1=".into(), input: String::new(), kind: PromptKind::StatData };
            }
            MenuKind::EqnType => {
                self.eqn_kind = digit as usize;
                self.eqn_coeffs.clear();
                self.screen = Screen::Prompt { label: eqn_label(self.eqn_kind, 0), input: String::new(), kind: PromptKind::EqnCoeff };
            }
            MenuKind::MatrixWhich => {
                if digit >= 1 && digit <= 3 {
                    self.mat_which = digit as usize - 1;
                    self.mat_dims = (2, 2); self.mat_pos = 0;
                    self.matrices[self.mat_which] = vec![vec![0.0; 2]; 2];
                    self.screen = Screen::Prompt { label: "Mat[1,1]=".into(), input: String::new(), kind: PromptKind::MatrixEntry };
                }
            }
            MenuKind::MatrixOp => self.matrix_op(digit),
            MenuKind::VectorWhich => {
                if digit >= 1 && digit <= 3 {
                    self.vec_which = digit as usize - 1;
                    self.vec_pos = 0;
                    self.screen = Screen::Prompt { label: "Vct[1]=".into(), input: String::new(), kind: PromptKind::VectorEntry };
                }
            }
            MenuKind::VectorOp => self.vector_op(digit),
            MenuKind::BaseWhich => {
                self.base = match digit { 1=>10, 2=>16, 3=>8, _=>2 };
            }
            MenuKind::Mode2 => {
                let mode = match digit { 1=>Mode::Ineq, 2=>Mode::Dist, _=>return };
                self.set_mode(mode);
            }
            MenuKind::IneqDegree => {
                if digit != 1 && digit != 2 { return; }
                self.ineq_degree = digit as usize + 1;
                let title = if self.ineq_degree == 2 { "aX²+bX+c" } else { "aX³+bX²+cX+d" };
                self.screen = Screen::Menu { title: title.into(), items: vec!["1:>0".into(),"2:<0".into(),"3:≥0".into(),"4:≤0".into()], kind: MenuKind::IneqRel };
            }
            MenuKind::IneqRel => {
                match Rel::from_digit(digit) {
                    Some(rel) => {
                        self.ineq_rel = rel;
                        self.ineq_coeffs.clear();
                        self.screen = Screen::Prompt { label: "a=".into(), input: String::new(), kind: PromptKind::IneqCoeff };
                    }
                    None => return,
                }
            }
            MenuKind::DistType => {
                if !(1..=7).contains(&digit) { return; }
                self.dist_kind = digit as usize;
                self.dist_vals.clear();
                self.screen = Screen::Prompt { label: dist_labels(self.dist_kind)[0].into(), input: String::new(), kind: PromptKind::DistParam };
            }
        }
    }

    fn prompt_press(&mut self, label: String, mut input: String, kind: PromptKind, code: u32) {
        if code == 66 { self.screen = Screen::Expr; return; }
        if code == 50 { input.pop(); self.screen = Screen::Prompt { label, input, kind }; return; }
        if code != 96 {
            // reuse expr insertion vocabulary for prompts
            let ch = match code {
                100=>"0",0=>"1",16=>"2",32=>"3",1=>"4",17=>"5",33=>"6",2=>"7",18=>"8",34=>"9",
                99=>".",64=>"-",48=>"+",49=>"×",65=>"÷",35=>"(",51=>")",97=>"Ans",98=>"×10^",
                21=>"√(",69=>"log(",85=>"ln(",52=>"sin(",68=>"cos(",84=>"tan(",37=>"²",53=>"^",
                _=>"",
            };
            if code == 35 && self.alpha { input.push('X'); }
            else { input.push_str(ch); }
            if code == 23 { self.alpha = true; }
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        // equals: commit
        match kind {
            PromptKind::StatData => {
                if input.is_empty() { self.stat_results(); return; }
                match self.evaluate(&input) {
                    Ok(v) => {
                        self.stat_data.push(v.re);
                        let n = self.stat_data.len() + 1;
                        self.screen = Screen::Prompt { label: format!("x{}=", n), input: String::new(), kind: PromptKind::StatData };
                    }
                    Err(e) => self.screen = Screen::Error(e),
                }
            }
            PromptKind::EqnCoeff => {
                let v = if input.is_empty() { 0.0 } else { match self.evaluate(&input) { Ok(v) => v.re, Err(e) => { self.screen = Screen::Error(e); return; } } };
                self.eqn_coeffs.push(v);
                let need = eqn_count(self.eqn_kind);
                if self.eqn_coeffs.len() >= need {
                    self.solve_eqn();
                } else {
                    let label = eqn_label(self.eqn_kind, self.eqn_coeffs.len());
                    self.screen = Screen::Prompt { label, input: String::new(), kind: PromptKind::EqnCoeff };
                }
            }
            PromptKind::MatrixEntry => {
                let v = if input.is_empty() { 0.0 } else { match self.evaluate(&input) { Ok(v) => v.re, Err(e) => { self.screen = Screen::Error(e); return; } } };
                let (rows, cols) = self.mat_dims;
                let (r, c) = (self.mat_pos / cols, self.mat_pos % cols);
                self.matrices[self.mat_which][r][c] = v;
                self.mat_pos += 1;
                if self.mat_pos >= rows * cols {
                    self.screen = Screen::Menu { title: "MATRIX".into(), items: vec!["1:det".into(),"2:Trn".into(),"3:Inverse".into(),"4:Show".into()], kind: MenuKind::MatrixOp };
                } else {
                    let (r, c) = (self.mat_pos / cols, self.mat_pos % cols);
                    self.screen = Screen::Prompt { label: format!("Mat[{},{}]=", r + 1, c + 1), input: String::new(), kind: PromptKind::MatrixEntry };
                }
            }
            PromptKind::VectorEntry => {
                let v = if input.is_empty() { 0.0 } else { match self.evaluate(&input) { Ok(v) => v.re, Err(e) => { self.screen = Screen::Error(e); return; } } };
                self.vectors[self.vec_which][self.vec_pos] = v;
                self.vec_pos += 1;
                if self.vec_pos >= 3 {
                    self.screen = Screen::Menu { title: "VECTOR".into(), items: vec!["1:Abs".into(),"2:Dot A·B".into(),"3:Cross A×B".into(),"4:Show".into()], kind: MenuKind::VectorOp };
                } else {
                    self.screen = Screen::Prompt { label: format!("Vct[{}]=", self.vec_pos + 1), input: String::new(), kind: PromptKind::VectorEntry };
                }
            }
            PromptKind::TableFunc => {
                self.table_func = input;
                self.table_vals.clear();
                self.screen = Screen::Prompt { label: "Start?".into(), input: String::new(), kind: PromptKind::TableStart };
            }
            PromptKind::TableStart | PromptKind::TableEnd | PromptKind::TableStep => {
                let v = match self.evaluate(&input) { Ok(v) => v.re, Err(e) => { self.screen = Screen::Error(e); return; } };
                self.table_vals.push(v);
                match kind {
                    PromptKind::TableStart => self.screen = Screen::Prompt { label: "End?".into(), input: String::new(), kind: PromptKind::TableEnd },
                    PromptKind::TableEnd => self.screen = Screen::Prompt { label: "Step?".into(), input: String::new(), kind: PromptKind::TableStep },
                    _ => self.build_table(),
                }
            }
            PromptKind::SolveGuess => {
                let guess = if input.is_empty() { 0.0 } else { match self.evaluate(&input) { Ok(v) => v.re, Err(e) => { self.screen = Screen::Error(e); return; } } };
                let expr = self.pending_solve.take().unwrap_or_default();
                self.solve_numeric(&expr, guess);
            }
            PromptKind::IneqCoeff => {
                let v = if input.is_empty() { 0.0 } else { match self.evaluate(&input) { Ok(v) => v.re, Err(e) => { self.screen = Screen::Error(e); return; } } };
                self.ineq_coeffs.push(v);
                if self.ineq_coeffs.len() >= self.ineq_degree + 1 {
                    let fmt = |x: f64| format_value(x, self.fix, self.sci, self.norm2, 0);
                    let lines = solve_inequality(&self.ineq_coeffs, self.ineq_rel, &fmt);
                    self.screen = Screen::List { title: "INEQ".into(), lines, scroll: 0 };
                } else {
                    let label = ["a=", "b=", "c=", "d="][self.ineq_coeffs.len()];
                    self.screen = Screen::Prompt { label: label.into(), input: String::new(), kind: PromptKind::IneqCoeff };
                }
            }
            PromptKind::DistParam => {
                if input.is_empty() {
                    // A distribution parameter has no sensible default:
                    // stay on the prompt instead of inventing a value.
                    self.screen = Screen::Prompt { label, input, kind };
                    return;
                }
                let v = match self.evaluate(&input) { Ok(v) => v.re, Err(e) => { self.screen = Screen::Error(e); return; } };
                self.dist_vals.push(v);
                let labels = dist_labels(self.dist_kind);
                if self.dist_vals.len() >= labels.len() {
                    self.compute_dist();
                } else {
                    self.screen = Screen::Prompt { label: labels[self.dist_vals.len()].into(), input: String::new(), kind: PromptKind::DistParam };
                }
            }
            PromptKind::CalcVar(_) => {
                let v = match self.evaluate(&input) { Ok(v) => v, Err(e) => { self.screen = Screen::Error(e); return; } };
                self.vars[7] = v;
                let expr = self.pending_calc.take().unwrap_or_default();
                self.expr = expr;
                self.cursor = self.expr.len();
                self.screen = Screen::Expr;
                self.equals(false);
            }
        }
    }
    fn compute_dist(&mut self) {
        let v = &self.dist_vals;
        let result = match self.dist_kind {
            1 => normal_pd(v[0], v[1], v[2]),
            2 => normal_cd(v[0], v[1], v[2], v[3]),
            3 => inverse_normal(v[0], v[1], v[2]),
            4 => binomial_pd(v[0], v[1], v[2]),
            5 => binomial_cd(v[0], v[1], v[2]),
            6 => poisson_pd(v[0], v[1]),
            _ => poisson_cd(v[0], v[1]),
        };
        match result {
            Ok(value) => {
                self.pre_ans = self.ans;
                self.ans = Cx::r(value);
                self.result = Some(Cx::r(value));
                self.result_exact = None;
                self.show_exact = false;
                let line = format_value(value, self.fix, self.sci, self.norm2, 0);
                self.screen = Screen::List { title: dist_title(self.dist_kind).into(), lines: vec![line], scroll: 0 };
            }
            Err(e) => self.screen = Screen::Error(e),
        }
    }
    fn solve_numeric(&mut self, expr: &str, guess: f64) {
        let f = |x: f64| -> Option<f64> {
            let text = if let Some((l, r)) = expr.split_once('=') {
                format!("({})-({})", l, r)
            } else { expr.to_string() };
            self.eval_with_x(&text, x).ok()
        };
        let mut x = guess;
        for _ in 0..100 {
            let fx = match f(x) { Some(v) => v, None => break };
            if fx.abs() < 1e-12 { break; }
            let h = 1e-7 * (1.0 + x.abs());
            let d = match (f(x + h), f(x - h)) { (Some(a), Some(b)) => (a - b) / (2.0 * h), _ => break };
            if d == 0.0 { break; }
            let step = fx / d;
            x -= step;
            if step.abs() < 1e-12 { break; }
        }
        match f(x) {
            Some(res) if res.abs() < 1e-6 => {
                self.vars[7] = Cx::r(x);
                self.ans = Cx::r(x);
                self.result = Some(Cx::r(x));
                self.last_expr = expr.to_string();
                self.screen = Screen::List { title: "X=".into(), lines: vec![self.format_cx(Cx::r(x)), format!("L-R={}", format_value(res, None, None, false, 0))], scroll: 0 };
            }
            _ => self.screen = Screen::Error("Can't Solve".into()),
        }
    }
    fn stat_results(&mut self) {
        if self.stat_data.is_empty() {
            self.screen = Screen::List { title: "STAT".into(), lines: vec!["No data".into()], scroll: 0 };
            return;
        }
        let n = self.stat_data.len() as f64;
        let sum: f64 = self.stat_data.iter().sum();
        let mean = sum / n;
        let var_pop = self.stat_data.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / n;
        let var_samp = if n > 1.0 { self.stat_data.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1.0) } else { 0.0 };
        let min = self.stat_data.iter().cloned().fold(f64::INFINITY, f64::min);
        let max = self.stat_data.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        let fmt = |v: f64| format_value(v, self.fix, self.sci, self.norm2, 0);
        self.screen = Screen::List {
            title: "STAT".into(),
            lines: vec![
                format!("n={}", n), format!("x={}", fmt(mean)),
                format!("sx={}", fmt(var_pop.sqrt())), format!("sx-1={}", fmt(var_samp.sqrt())),
                format!("Σx={}", fmt(sum)), format!("minX={}", fmt(min)), format!("maxX={}", fmt(max)),
            ],
            scroll: 0,
        };
    }
    fn solve_eqn(&mut self) {
        let c = &self.eqn_coeffs;
        let fmt = |v: Cx| self.format_cx(v);
        let lines: Vec<String> = match self.eqn_kind {
            1 => { // a1x+b1y=c1, a2x+b2y=c2
                if c.len() < 6 { vec!["Math ERROR".into()] } else {
                    let det = c[0] * c[4] - c[3] * c[1];
                    if det == 0.0 { vec!["No Solution".into()] } else {
                        vec![format!("X={}", fmt(Cx::r((c[2] * c[4] - c[5] * c[1]) / det))),
                             format!("Y={}", fmt(Cx::r((c[0] * c[5] - c[3] * c[2]) / det)))]
                    }
                }
            }
            3 => { // quadratic
                let (a, b, cc) = (c[0], c[1], c[2]);
                if a == 0.0 { vec![format!("X={}", fmt(Cx::r(-cc / b)))] } else {
                    let disc = Cx::r(b * b - 4.0 * a * cc);
                    let sq = disc_pow_sqrt(disc);
                    let x1 = Cx { re: (-b + sq.re) / (2.0 * a), im: sq.im / (2.0 * a) };
                    let x2 = Cx { re: (-b - sq.re) / (2.0 * a), im: -sq.im / (2.0 * a) };
                    vec![format!("X1={}", fmt(x1)), format!("X2={}", fmt(x2))]
                }
            }
            4 => { // cubic numeric roots via Durand-Kerner
                let roots = cubic_roots(c[0], c[1], c[2], c[3]);
                roots.iter().enumerate().map(|(i, r)| format!("X{}={}", i + 1, fmt(*r))).collect()
            }
            _ => { // 3-var linear, Gaussian elimination
                if c.len() < 12 { vec!["Math ERROR".into()] } else {
                    let mut m = [[c[0], c[1], c[2], c[3]], [c[4], c[5], c[6], c[7]], [c[8], c[9], c[10], c[11]]];
                    let mut ok = true;
                    for col in 0..3 {
                        let piv = (col..3).max_by(|&a, &b| m[a][col].abs().partial_cmp(&m[b][col].abs()).unwrap()).unwrap();
                        if m[piv][col].abs() < 1e-12 { ok = false; break; }
                        m.swap(col, piv);
                        for row in 0..3 {
                            if row != col {
                                let f = m[row][col] / m[col][col];
                                for k in col..4 { m[row][k] -= f * m[col][k]; }
                            }
                        }
                    }
                    if ok {
                        vec![format!("X={}", fmt(Cx::r(m[0][3] / m[0][0]))),
                             format!("Y={}", fmt(Cx::r(m[1][3] / m[1][1]))),
                             format!("Z={}", fmt(Cx::r(m[2][3] / m[2][2])))]
                    } else { vec!["No Solution".into()] }
                }
            }
        };
        self.screen = Screen::List { title: "EQN".into(), lines, scroll: 0 };
    }
    fn matrix_op(&mut self, digit: i32) {
        let m = self.matrices[self.mat_which].clone();
        let fmt = |v: f64| format_value(v, self.fix, self.sci, self.norm2, 0);
        let lines = match digit {
            1 => vec![format!("det={}", fmt(m[0][0] * m[1][1] - m[0][1] * m[1][0]))],
            2 => vec![format!("[{} {}]", fmt(m[0][0]), fmt(m[1][0])), format!("[{} {}]", fmt(m[0][1]), fmt(m[1][1]))],
            3 => {
                let det = m[0][0] * m[1][1] - m[0][1] * m[1][0];
                if det == 0.0 { vec!["Math ERROR".into()] } else {
                    vec![format!("[{} {}]", fmt(m[1][1] / det), fmt(-m[0][1] / det)),
                         format!("[{} {}]", fmt(-m[1][0] / det), fmt(m[0][0] / det))]
                }
            }
            _ => vec![format!("[{} {}]", fmt(m[0][0]), fmt(m[0][1])), format!("[{} {}]", fmt(m[1][0]), fmt(m[1][1]))],
        };
        self.screen = Screen::List { title: "MATRIX".into(), lines, scroll: 0 };
    }
    fn vector_op(&mut self, digit: i32) {
        let a = self.vectors[0].clone();
        let b = self.vectors[1].clone();
        let v = self.vectors[self.vec_which].clone();
        let fmt = |x: f64| format_value(x, self.fix, self.sci, self.norm2, 0);
        let lines = match digit {
            1 => vec![format!("Abs={}", fmt(v.iter().map(|x| x * x).sum::<f64>().sqrt()))],
            2 => vec![format!("A·B={}", fmt(a.iter().zip(&b).map(|(x, y)| x * y).sum()))],
            3 => vec![format!("({},{},{})", fmt(a[1]*b[2]-a[2]*b[1]), fmt(a[2]*b[0]-a[0]*b[2]), fmt(a[0]*b[1]-a[1]*b[0]))],
            _ => vec![format!("({},{},{})", fmt(v[0]), fmt(v[1]), fmt(v[2]))],
        };
        self.screen = Screen::List { title: "VECTOR".into(), lines, scroll: 0 };
    }
    fn build_table(&mut self) {
        let (start, end, step) = (self.table_vals[0], self.table_vals[1], self.table_vals[2]);
        if step == 0.0 { self.screen = Screen::Error("Math ERROR".into()); return; }
        let mut lines = Vec::new();
        let mut x = start;
        let mut guard = 0;
        while (step > 0.0 && x <= end + 1e-12) || (step < 0.0 && x >= end - 1e-12) {
            match self.eval_with_x(&self.table_func, x) {
                Ok(y) => lines.push(format!("{}  {}", format_value(x, None, None, false, 0), format_value(y, self.fix, self.sci, self.norm2, 0))),
                Err(_) => lines.push(format!("{}  ERROR", format_value(x, None, None, false, 0))),
            }
            x += step; guard += 1;
            if guard > 200 { break; }
        }
        self.screen = Screen::List { title: "TABLE  X  f(X)".into(), lines, scroll: 0 };
    }

    pub fn render(&self) -> [u8; 512] {
        let mut screen = [0u8; 512];
        // status indicators (row 0 byte layout the host already paints)
        if self.shift { screen[0] |= 0x10; }
        if self.alpha { screen[0] |= 0x04; }
        if self.vars[6].re != 0.0 { screen[1] |= 0x10; }
        if self.sto { screen[1] |= 0x02; }
        if self.rcl { screen[2] |= 0x40; }
        match self.mode {
            Mode::Stat => screen[3] |= 0x40,
            Mode::Cmplx => screen[4] |= 0x80,
            Mode::Matrix => screen[5] |= 0x40,
            Mode::Vector => screen[5] |= 0x01,
            _ => {}
        }
        match self.angle { Angle::Deg => screen[7] |= 0x20, Angle::Rad => screen[7] |= 0x02, Angle::Gra => screen[8] |= 0x10 }
        if self.fix.is_some() { screen[8] |= 0x01; }
        if self.sci.is_some() { screen[9] |= 0x20; }
        if self.math_io { screen[10] |= 0x40; }

        // MathIO: stacked fraction/root/power templates on the Expr
        // screen. LineIO, menus, prompts and anything too tall for the
        // LCD keep the flat text rendering below.
        if self.math_io && matches!(self.screen, Screen::Expr) {
            let result = self.result.map(|_| {
                let exact = self.show_exact && self.result_exact.is_some();
                (self.result_display_text(), exact)
            });
            let cursor = if self.result.is_none() { Some(self.cursor) } else { None };
            if crate::mathio::try_render(
                &mut screen,
                &self.expr,
                cursor,
                result.as_ref().map(|(t, e)| (t.as_str(), *e)),
            ) {
                return screen;
            }
        }
        let lines = self.display_lines();
        for (row, line) in lines.iter().take(4).enumerate() {
            draw_text(&mut screen, 0, row * 8, line);
        }
        screen
    }
    /// Result line text: exact form when shown, base-N digits in
    /// BASE-N, otherwise the formatted value.
    fn result_display_text(&self) -> String {
        let r = self.result.unwrap_or(self.ans);
        if self.show_exact {
            return self.result_exact.clone().unwrap_or_else(|| self.format_cx(r));
        }
        if self.mode == Mode::BaseN {
            return format_base(r.re as i64, self.base);
        }
        self.format_cx(r)
    }
    fn display_lines(&self) -> Vec<String> {
        match &self.screen {
            Screen::Error(e) => vec![e.clone(), "[AC] :Cancel".into(), "[◀][▶]:Goto".into()],
            Screen::Menu { title, items, .. } => {
                let mut lines = vec![title.clone()];
                // two items per line where they fit
                let mut cur = String::new();
                for item in items {
                    if cur.len() + item.len() + 1 > 16 {
                        lines.push(cur.clone()); cur.clear();
                    }
                    if !cur.is_empty() { cur.push(' '); }
                    cur.push_str(item);
                }
                if !cur.is_empty() { lines.push(cur); }
                // Exactly one line over: drop the title so every item
                // fits (DIST/EQN menus). More than that keeps the title
                // and truncates as before (MODE page 1).
                if lines.len() == 5 { lines.remove(0); }
                lines
            }
            Screen::Prompt { label, input, .. } => vec![label.clone(), format!("{}■", input)],
            Screen::List { title, lines, scroll } => {
                let mut out = vec![title.clone()];
                out.extend(lines.iter().skip(*scroll).take(3).cloned());
                out
            }
            Screen::Expr => {
                let mut lines = Vec::new();
                let shown = if self.expr.is_empty() { "■".to_string() } else { self.expr.clone() };
                for chunk in wrap16(&shown) { lines.push(chunk); }
                if self.result.is_some() {
                    let text = self.result_display_text();
                    while lines.len() < 3 { lines.push(String::new()); }
                    lines.push(format!("{:>16}", truncate16(&text)));
                }
                lines
            }
        }
    }
}

fn disc_pow_sqrt(v: Cx) -> Cx {
    if v.re >= 0.0 { Cx::r(v.re.sqrt()) } else { Cx { re: 0.0, im: (-v.re).sqrt() } }
}
fn cubic_roots(a: f64, b: f64, c: f64, d: f64) -> Vec<Cx> {
    if a == 0.0 { return vec![Cx::r(0.0)]; }
    let (b, c, d) = (b / a, c / a, d / a);
    let mut roots = vec![Cx { re: 0.4, im: 0.9 }, Cx { re: -0.8, im: 0.3 }, Cx { re: 0.2, im: -1.1 }];
    for _ in 0..200 {
        for i in 0..3 {
            let x = roots[i];
            let fx = x.mul(x).mul(x).add(x.mul(x).mul(Cx::r(b))).add(x.mul(Cx::r(c))).add(Cx::r(d));
            let mut denom = Cx::r(1.0);
            for j in 0..3 { if j != i { denom = denom.mul(x.sub(roots[j])); } }
            if denom.abs() < 1e-14 { continue; }
            roots[i] = x.sub(fx.div(denom));
        }
    }
    roots
}
trait CxExt { fn add(self, o: Cx) -> Cx; fn sub(self, o: Cx) -> Cx; fn mul(self, o: Cx) -> Cx; fn div(self, o: Cx) -> Cx; }
impl CxExt for Cx {
    fn add(self, o: Cx) -> Cx { Cx { re: self.re + o.re, im: self.im + o.im } }
    fn sub(self, o: Cx) -> Cx { Cx { re: self.re - o.re, im: self.im - o.im } }
    fn mul(self, o: Cx) -> Cx { Cx { re: self.re*o.re - self.im*o.im, im: self.re*o.im + self.im*o.re } }
    fn div(self, o: Cx) -> Cx { let d = o.re*o.re + o.im*o.im; Cx { re: (self.re*o.re + self.im*o.im)/d, im: (self.im*o.re - self.re*o.im)/d } }
}
fn var_index(code: u32) -> Option<usize> {
    match code { 4=>Some(0), 20=>Some(1), 36=>Some(2), 52=>Some(3), 68=>Some(4), 84=>Some(5), 83=>Some(6), 35=>Some(7), 51=>Some(8), _=>None }
}
fn eqn_count(kind: usize) -> usize { match kind { 1=>6, 2=>12, 3=>3, _=>4 } }
fn eqn_label(kind: usize, i: usize) -> String {
    let labels: &[&str] = match kind {
        1 => &["a1=","b1=","c1=","a2=","b2=","c2="],
        2 => &["a1=","b1=","c1=","d1=","a2=","b2=","c2=","d2=","a3=","b3=","c3=","d3="],
        3 => &["a=","b=","c="],
        _ => &["a=","b=","c=","d="],
    };
    labels.get(i).unwrap_or(&"=").to_string()
}
fn dist_labels(kind: usize) -> &'static [&'static str] {
    match kind {
        1 => &["x=", "σ=", "μ="],
        2 => &["Lower=", "Upper=", "σ=", "μ="],
        3 => &["Area=", "σ=", "μ="],
        4 | 5 => &["x=", "N=", "p="],
        _ => &["x=", "μ="],
    }
}
fn dist_title(kind: usize) -> &'static str {
    match kind {
        1 => "Normal PD",
        2 => "Normal CD",
        3 => "Inverse Normal",
        4 => "Binomial PD",
        5 => "Binomial CD",
        6 => "Poisson PD",
        _ => "Poisson CD",
    }
}
fn matching_paren(s: &str, open: usize) -> Option<usize> {
    let mut depth = 0;
    for (i, c) in s.char_indices().skip_while(|(i, _)| *i < open) {
        match c { '(' => depth += 1, ')' => { depth -= 1; if depth == 0 { return Some(i); } } _ => {} }
    }
    None
}
fn split_top(s: &str) -> Vec<String> {
    let mut parts = Vec::new(); let mut depth = 0; let mut cur = String::new();
    for c in s.chars() {
        match c { '(' => depth += 1, ')' => depth -= 1, ',' if depth == 0 => { parts.push(cur.clone()); cur.clear(); continue; } _ => {} }
        cur.push(c);
    }
    parts.push(cur);
    parts
}
fn wrap16(s: &str) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    if chars.is_empty() { return vec![String::new()]; }
    chars.chunks(16).map(|c| c.iter().collect()).collect()
}
fn truncate16(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 16 { s.to_string() } else { chars[chars.len()-16..].iter().collect() }
}
fn format_base(v: i64, base: u32) -> String {
    if base == 10 { return v.to_string(); }
    let neg = v < 0;
    let mut n = v.unsigned_abs();
    let digits = "0123456789ABCDEF";
    let mut out = String::new();
    if n == 0 { out.push('0'); }
    while n > 0 { out.push(digits.chars().nth((n % base as u64) as usize).unwrap()); n /= base as u64; }
    let body: String = out.chars().rev().collect();
    let prefix = match base { 16=>"h", 8=>"o", _=>"b" };
    format!("{}{}{}", if neg { "-" } else { "" }, prefix, body)
}
fn draw_text(screen: &mut [u8; 512], x0: usize, y0: usize, text: &str) {
    for (ci, ch) in text.chars().take(16).enumerate() {
        let g = glyph(ch);
        for (row, bits) in g.iter().enumerate() {
            let y = y0 + row;
            if y >= 31 { break; }
            for col in 0..5 {
                if bits & (1 << (4 - col)) != 0 {
                    let x = x0 + ci * 6 + col;
                    if x >= 96 { break; }
                    // VRAM layout the host paints: row (y+1), 16 bytes/row,
                    // 12 used, MSB first
                    screen[(y + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                }
            }
        }
    }
}

pub const CONSTANTS: &[(&str, f64)] = &[
    ("mp", 1.67262192369e-27), ("mn", 1.67492749804e-27), ("me", 9.1093837015e-31),
    ("mµ", 1.883531627e-28), ("a0", 5.29177210903e-11), ("h", 6.62607015e-34),
    ("µN", 5.0507837461e-27), ("µB", 9.2740100783e-24), ("ħ", 1.054571817e-34),
    ("α", 7.2973525693e-3), ("re", 2.8179403262e-15), ("λc", 2.42631023867e-12),
    ("γp", 2.6752218744e8), ("λcp", 1.32140985539e-15), ("λcn", 1.31959090581e-15),
    ("R∞", 10973731.568160), ("u", 1.66053906660e-27), ("µp", 1.41060679736e-26),
    ("µe", -9.2847647043e-24), ("µn", -9.6623651e-27), ("µµ", -4.49044830e-26),
    ("F", 96485.33212), ("e", 1.602176634e-19), ("NA", 6.02214076e23),
    ("k", 1.380649e-23), ("Vm", 0.02241396954), ("R", 8.314462618),
    ("c0", 299792458.0), ("c1", 3.741771852e-16), ("c2", 0.01438776877),
    ("σ", 5.670374419e-8), ("ε0", 8.8541878128e-12), ("µ0", 1.25663706212e-6),
    ("Φ0", 2.067833848e-15), ("g", 9.80665), ("G0", 7.748091729e-5),
    ("Z0", 376.730313668), ("t", 273.15), ("G", 6.67430e-11), ("atm", 101325.0),
];
pub const CONVERSIONS: &[(&str, f64)] = &[
    ("in>cm", 2.54), ("cm>in", 0.3937007874), ("ft>m", 0.3048), ("m>ft", 3.280839895),
    ("yd>m", 0.9144), ("m>yd", 1.093613298), ("mile>km", 1.609344), ("km>mile", 0.6213711922),
    ("n mile>m", 1852.0), ("m>n mile", 0.0005399568035), ("acre>m2", 4046.856422),
    ("m2>acre", 0.0002471053815), ("gal(US)>L", 3.785411784), ("L>gal(US)", 0.2641720524),
    ("gal(UK)>L", 4.54609), ("L>gal(UK)", 0.2199692483), ("pc>km", 3.085677581e13),
    ("km>pc", 3.240779289e-14), ("m/s>km/h", 3.6), ("km/h>m/s", 0.2777777778),
    ("oz>g", 28.34952313), ("g>oz", 0.03527396195), ("lb>kg", 0.45359237),
    ("kg>lb", 2.204622622), ("atm>Pa", 101325.0), ("Pa>atm", 9.869232667e-6),
    ("mmHg>Pa", 133.3223874), ("Pa>mmHg", 0.007500616827), ("hp>kW", 0.745699872),
    ("kW>hp", 1.34102209), ("kgf/cm2>Pa", 98066.5), ("Pa>kgf/cm2", 1.019716213e-5),
    ("kgf·m>J", 9.80665), ("J>kgf·m", 0.1019716213), ("lbf/in2>kPa", 6.894757293),
    ("kPa>lbf/in2", 0.1450377377), ("°C>°F", 1.8), ("°F>°C", 0.5555555556),
    ("J>cal", 0.2389029576), ("cal>J", 4.1858),
];

#[cfg(test)]
mod ineq_dist_key_tests {
    use super::*;
    // Key codes: MODE=71, down=54, up=39, AC=66, = is 96, minus=64,
    // digits 1..9,0 = 0,16,32,1,17,33,2,18,34,100; '.' = 99.
    fn keys(codes: &[u32]) -> Calc {
        let mut c = Calc::new();
        for &k in codes { c.press(k); }
        c
    }
    fn lines(c: &Calc) -> Vec<String> { c.display_lines() }

    #[test]
    fn ineq_quadratic_via_keys() {
        // MODE, down, 1:INEQ, 1:degree2, 1:>0, a=1, b=-3, c=2
        let c = keys(&[71, 54, 0, 0, 0, 0, 96, 64, 32, 96, 16, 96]);
        assert_eq!(lines(&c), ["INEQ", "x<1", "x>2"]);
        // Same coefficients, <=0: 1<=x<=2
        let c = keys(&[71, 54, 0, 0, 1, 0, 96, 64, 32, 96, 16, 96]);
        assert_eq!(lines(&c), ["INEQ", "1≤x≤2"]);
    }

    #[test]
    fn ineq_cubic_via_keys() {
        // MODE, down, 1:INEQ, 2:degree3, 2:<0, a=1, b=-6, c=11, d=-6
        let c = keys(&[71, 54, 0, 16, 16, 0, 96, 64, 33, 96, 0, 0, 96, 64, 33, 96]);
        assert_eq!(lines(&c), ["INEQ", "x<1", "2<x<3"]);
    }

    #[test]
    fn dist_via_keys() {
        // Binomial PD: MODE, down, 2:DIST, 4:BinPD, x=3, N=10, p=0.5
        let c = keys(&[71, 54, 16, 1, 32, 96, 0, 100, 96, 100, 99, 17, 96]);
        assert_eq!(lines(&c), ["Binomial PD", "0.1171875"]);
        assert_eq!(c.result_text(), "0.1171875");
        // Normal CD: Lower=-1.96, Upper=1.96, sigma=1, mu=0
        let c = keys(&[71, 54, 16, 16, 64, 0, 99, 34, 33, 96, 0, 99, 34, 33, 96, 0, 96, 100, 96]);
        assert_eq!(lines(&c), ["Normal CD", "0.9500042097"]);
        // Inverse Normal: Area=0.975, sigma=1, mu=0
        let c = keys(&[71, 54, 16, 32, 100, 99, 34, 2, 17, 96, 0, 96, 100, 96]);
        assert_eq!(lines(&c), ["Inverse Normal", "1.959963985"]);
        // Poisson CD: x=2, mu=3
        let c = keys(&[71, 54, 16, 2, 16, 96, 32, 96]);
        assert_eq!(lines(&c), ["Poisson CD", "0.4231900811"]);
    }

    #[test]
    fn dist_invalid_sigma_is_math_error() {
        // Normal PD x=0, sigma=0, mu=0
        let c = keys(&[71, 54, 16, 0, 100, 96, 100, 96, 100, 96]);
        assert_eq!(lines(&c)[0], "Math ERROR");
    }

    #[test]
    #[test]
    fn dist_menu_shows_all_types_and_list_reopens_mode() {
        // MODE, down, 2:DIST -> all seven types on the 4-line screen.
        let c = keys(&[71, 54, 16]);
        assert_eq!(lines(&c), ["1:NrmPD 2:NrmCD", "3:InvN 4:BinPD", "5:BinCD 6:PoiPD", "7:PoiCD"]);
        // From an INEQ solution list, MODE reopens the mode menu.
        let mut c = keys(&[71, 54, 0, 0, 0, 0, 96, 64, 32, 96, 16, 96]);
        c.press(71);
        assert_eq!(lines(&c)[0], "MODE ▼");
    }

    #[test]
    fn mode_menu_page2_round_trip() {
        // MODE, down to page 2, up back to page 1, 1:COMP still works.
        let mut c = keys(&[71, 54, 39, 0]);
        c.press(0); c.press(48); c.press(16); c.press(96); // 1+2=
        assert_eq!(c.result_text(), "3");
    }
}
