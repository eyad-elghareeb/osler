//! MathIO 2D template rendering for the LCD.
//!
//! The editor stores one flat expression string (`1/2+√(3)+2^10`); this
//! module is render-only. It parses that string with the same precedence
//! the evaluator uses (implicit multiplication tighter than `/`, power
//! right-associative over a unary exponent), lays the result out as
//! nested boxes — fraction numerator over a bar over denominator, root
//! sign with a vinculum over the radicand, superscript exponent — and
//! paints the boxes into the 96x31 VRAM the host already displays.
//! Empty template slots (`√(`, `2^`, `1/`) show a hollow placeholder
//! box, and the insertion cursor is an inverted cell.
//!
//! Anything that does not parse, or whose stacked height cannot fit the
//! LCD beside the result, returns `false` so the caller falls back to
//! the flat LineIO text rendering. LineIO mode never calls this module.
//! `÷` stays an inline operator; only the fraction key's `/` stacks.

use crate::font::{glyph6, glyph9};

/// A `)` key pressed inside a radical box. On the device the
/// radical is a template box, not a parenthesis group, so the key
/// inserts a literal `)` glyph the vinculum grows to cover, and
/// `=` then reports Syntax ERROR. The editor stores this marker
/// instead of `)` so it stays distinct from the closing paren the
/// ▶ exit appends (which draws nothing); display text maps it
/// back to `)`.
pub const LITERAL_CLOSE: char = '\u{E001}';

/// Structural grouping the editor materialises to scope a template
/// box in the flat expression string: a sum typed in a denominator
/// (`1/2+1/3` is 1/(2+1/3), arith/021), a digit typed after exiting
/// a fraction (`(1/2)3`), a fraction opened in an empty exponent.
/// The device draws no glyph for it — the box itself is the
/// grouping — so it must stay distinct from a typed parenthesis,
/// which does draw (`1/(2+3)` typed with the `(` key shows the
/// brackets in the denominator, recorded). One byte each, like the
/// parentheses they replace, so cursor arithmetic is unchanged;
/// display text maps them back to `(`/`)` and the evaluator
/// tokenises them as parentheses.
pub const GROUP_OPEN: char = '\u{1}';
pub const GROUP_CLOSE: char = '\u{2}';

/// ALPHA+fraction key. On the device this is not the fraction
/// template: it opens a division-sign template with two small
/// stacked boxes (recorded shift/029 frame) and anything typed
/// after it appends linearly, evaluating to Syntax ERROR. The
/// editor stores this marker so it stays distinct from the plain
/// fraction key's `/`, whose empty template is a stacked pair of
/// placeholder boxes. Display text maps it back to `/`.
pub const ALPHA_FRAC: char = '\u{E040}';

/// The EXP key's × (private-use): `1 EXP 2 + 4` exits the
/// exponent slot (154) while typed `1×10^2+4` captures into it
/// (1.5×10^6 class, black-box), so the token origin must survive
/// in the entry text. Renders and evaluates as ×.
pub const SCI_MARK: char = '\u{E051}';

pub const LCD_W: i32 = 96;
pub const LCD_H: i32 = 31;

/* ── AST ─────────────────────────────────────────────────────────────── */

type Span = (usize, usize); // byte range in the source string

#[derive(Debug)]
enum Ast {
    Text(String, Span),
    Row(Vec<Ast>),
    /// `ops` are the byte positions of the `/` (and `⌊`) that formed it,
    /// so a cursor sitting on the operator still lands somewhere sane.
    Frac {
        num: Box<Ast>,
        den: Box<Ast>,
        ops: Vec<usize>,
    },
    /// Mixed fraction `whole⌊num/den`; the whole part draws in the
    /// small face, aligned on the fraction axis.
    Mixed {
        whole: Box<Ast>,
        num: Box<Ast>,
        den: Box<Ast>,
        ops: Vec<usize>,
    },
    Root {
        index: Option<Box<Ast>>,
        body: Box<Ast>,
        op: usize,
        /// Byte position of the closing `)` when one was typed.
        close: Option<usize>,
    },
    Sup {
        base: Box<Ast>,
        exp: Box<Ast>,
        op: Option<usize>,
    },
    Sub {
        base: Box<Ast>,
        sub: Box<Ast>,
        /// Byte position of the closing `]` of a `log_[base]` slot.
        close: Option<usize>,
    },
    Paren {
        body: Box<Ast>,
        open: usize,
        close: Option<usize>,
        /// A template bracket the device always draws, typed
        /// close or not (the `log_[base](arg)` argument box);
        /// a plain function argument draws no `)` until typed.
        template: bool,
    },
    Overline(Box<Ast>, bool),
    /// `mantissa×10^exp` scientific notation: the ×10 mark is small,
    /// the exponent digits are full size (recorded CONST frames).
    Sci {
        mantissa: Box<Ast>,
        exp: Box<Ast>,
        op: usize,
    },
    /// Constant symbol with subscript (`m_p`, `N_A`).
    Subscript {
        base: String,
        sub: String,
        span: Span,
    },
    Placeholder(usize),
    /// Inverse-trig name `sin⁻¹`: base on the entry line, small
    /// superscript -1 raised above it (recorded SHIFT sin frame).
    InvName { base: String, span: Span },
    /// `Abs(` template: vertical bars around the argument box.
    Abs { body: Box<Ast>, open: usize, close: Option<usize> },
    /// Recurring-decimal mark alone: overlined placeholder box.
    Recur { span: Span },
    /// `nPr`/`nCr`; `between` when a left operand precedes it
    /// (small raised letter), else the empty left slot form.
    PermComb { letter: char, span: Span, between: bool },
    /// Tall Σ / log-base template with limit and argument boxes.
    SigmaBox { log: bool, span: Span },
    /// Calculus templates, stored flat as `∫(f,lower,upper)`,
    /// `Σ(f,lower,upper)` and `d/dx(f,point)`: the commas are the
    /// slot separators the editor navigates, never drawn.
    Integral {
        integrand: Box<Ast>,
        lower: Box<Ast>,
        upper: Box<Ast>,
        span: Span,
    },
    Sigma {
        arg: Box<Ast>,
        lower: Box<Ast>,
        upper: Box<Ast>,
        span: Span,
        product: bool,
    },
    Deriv {
        func: Box<Ast>,
        point: Box<Ast>,
        span: Span,
    },
    /// ALPHA+fraction template (see `ALPHA_FRAC`).
    AlphaFrac { span: Span },
}

fn row(mut items: Vec<Ast>) -> Ast {
    if items.len() == 1 {
        items.pop().unwrap()
    } else {
        Ast::Row(items)
    }
}

/* ── Parser (display precedence mirrors eval.rs) ─────────────────────── */

struct Parser {
    chars: Vec<(usize, char)>,
    pos: usize,
    end: usize,
    flat_slash: bool,
    depth: usize,
    /// MATRIX/VECTOR entry: `Abs(` is flat text, not bars.
    flat_abs: bool,
    /// Inside a calculus template slot a comma separates slots
    /// instead of acting as the term operator it is elsewhere
    /// (`Pol(1,2)`); nested parentheses reset it.
    stop_comma: bool,
    /// Slot separators the enclosing calculus template still
    /// needs, so a comma inside an unclosed nested paren in a
    /// slot (`d/dx(√(X,4)`) is read as the slot separator, while
    /// a real nested argument comma (`∫(Pol(1,2),0,1)`) is not.
    slot_separators: usize,
    /// Next unary minus draws narrow: it follows a binary +/-
    /// or a leading sign (`5+-3`, `--5`, black-box). A lone
    /// leading minus and one after × are full cells.
    narrow_sign: bool,
}

const FUNCTIONS: &[&str] = &[
    "sin", "cos", "tan", "sinh", "cosh", "tanh", "sinh⁻¹", "cosh⁻¹", "tanh⁻¹", "asinh", "acosh", "atanh", "log", "ln", "Abs",
    "GCD", "LCM", "Pol", "Rec", "RanInt#", "Intg", "Int", "Rnd", "arg", "Conjg", "det", "Trn", "Ref", "Rref", "Neg", "Not",
    "Angle",
];
/// Longest-first names the editor can insert; anything else alphabetic is
/// a single-letter variable, so `XY` stays two variables.
/// Conversion-command tokens, drawn as one entry-line unit
/// (`1in►cm`, `1gal(US)►ℓ`, `1°F►°C`).
const CONV_TOKENS: &[&str] = &[
    "lbf/in²►kPa", "kPa►lbf/in²", "kgf/cm²►Pa", "Pa►kgf/cm²",
    "gal(US)►ℓ", "ℓ►gal(US)", "gal(UK)►ℓ", "ℓ►gal(UK)",
    "km/h►m/s", "m/s►km/h", "kgf·m►J", "J►kgf·m", "m►n mile",
    "n mile►m", "acre►m²", "m²►acre", "mile►km", "km►mile",
    "mmHg►Pa", "Pa►mmHg", "atm►Pa", "Pa►atm", "in►cm", "cm►in",
    "ft►m", "m►ft", "yd►m", "m►yd", "pc►km", "km►pc", "oz►g",
    "g►oz", "lb►kg", "kg►lb", "hp►kW", "kW►hp", "°F►°C", "°C►°F",
    "J►cal", "cal►J",
];
const NAMES: &[&str] = &[
    // STAT value tokens and BASE-N Neg/Not: one entry unit each
    // (Σx² is not a power template, x̄ is one cell, minX's i and
    // med keep the plain text face), as recorded. Longest first
    // so Σx² wins over Σx.
    "Σx²y", "Σx³", "Σx⁴", "Σx²", "Σy²", "Σxy", "minX", "maxX", "minY", "maxY", "RegA", "RegB", "RegC",
    "Σx", "Σy", "σx", "σy", "x\u{304}", "y\u{304}", "x\u{302}1", "x\u{302}2",
    "x\u{302}", "ŷ", "sx", "sy", "med", "Q1", "Q3", "Neg", "Not",
    "PreAns", "MatAns", "VctAns", "RanInt#", "sin⁻¹", "cos⁻¹", "tan⁻¹", "asinh", "acosh",
    "atanh", "sinh⁻¹", "cosh⁻¹", "tanh⁻¹", "sinh", "cosh", "tanh", "Conjg", "Angle", "Intg", "MatA", "MatB", "MatC", "VctA",
    "VctB", "VctC", "sin", "cos", "tan", "log", "Abs", "GCD", "LCM", "Pol", "Rec", "Ran#", "det",
    "Trn", "Rref", "Ref", "Int", "Rnd", "Ans", "nCr", "nPr", "arg", "ln",
    // Scientific-constant symbols (base_subscript; trailing _ = none).
    "λ_cp", "λ_cn", "atm_", "m_p", "m_n", "m_e", "m_µ", "a_0", "µ_N", "µ_B", "r_e",
    "λ_c", "γ_p", "R_∞", "µ_p", "µ_e", "µ_n", "µ_µ", "N_A", "V_m", "c_0", "c_1",
    "c_2", "ε_0", "µ_0", "Φ_0", "G_0", "Z_0", "h_", "ħ_", "α_", "u_", "F_", "e_",
    "k_", "R_", "σ_", "g_", "t_", "G_",
];

impl Parser {
    fn new(s: &str) -> Self {
        Self {
            chars: s.char_indices().collect(),
            pos: 0,
            end: s.len(),
            flat_slash: false,
            depth: 0,
            flat_abs: false,
            stop_comma: false,
            slot_separators: 0,
            narrow_sign: false,
        }
    }
    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).map(|&(_, c)| c)
    }
    fn byte_pos(&self) -> usize {
        self.chars.get(self.pos).map_or(self.end, |&(b, _)| b)
    }
    fn bump(&mut self) -> Option<(usize, char)> {
        let cur = self.chars.get(self.pos).copied();
        if cur.is_some() {
            self.pos += 1;
        }
        cur
    }
    fn eat(&mut self, c: char) -> Option<usize> {
        if self.peek() == Some(c) {
            let (b, _) = self.bump().unwrap();
            Some(b)
        } else {
            None
        }
    }
    fn skip_spaces(&mut self) {
        while self.peek() == Some(' ') {
            self.pos += 1;
        }
    }
    fn rest_starts(&self, text: &str) -> bool {
        let mut it = self.chars[self.pos..].iter().map(|&(_, c)| c);
        text.chars().all(|c| it.next() == Some(c))
    }
    fn at_name(&self, name: &str) -> bool {
        // `nCr`/`nPr` must not match the head of a longer name.
        self.rest_starts(name)
    }
    fn placeholder(&self) -> Ast {
        Ast::Placeholder(self.byte_pos())
    }

    fn parse_top(&mut self) -> Option<Ast> {
        self.skip_spaces();
        if self.peek().is_none() {
            return Some(self.placeholder());
        }
        let ast = self.parse_equation();
        self.skip_spaces();
        if self.pos != self.chars.len() {
            return None; // leftover junk: caller renders flat
        }
        Some(ast)
    }

    fn parse_equation(&mut self) -> Ast {
        let mut items = vec![self.parse_sum()];
        // CMPLX conversion command at the end of a calculation.
        for suffix in ["▶r∠θ", "▶a+bi"] {
            if self.rest_starts(suffix) {
                let start = self.byte_pos();
                for _ in suffix.chars() { self.bump(); }
                items.push(Ast::Text(suffix.into(), (start, start + suffix.len())));
                break;
            }
        }
        loop {
            self.skip_spaces();
            match self.peek() {
                Some(c @ ('=' | '<' | '>' | '≠' | '≥' | '≤')) => {
                    let (b, _) = self.bump().unwrap();
                    items.push(Ast::Text(c.to_string(), (b, b + c.len_utf8())));
                    items.push(self.parse_sum());
                }
                _ => break,
            }
        }
        row(items)
    }

    fn parse_sum(&mut self) -> Ast {
        let mut items = Vec::new();
        self.skip_spaces();
        if let Some(c @ ('+' | '-' | '−')) = self.peek() {
            let (b, _) = self.bump().unwrap();
            items.push(Ast::Text(c.to_string(), (b, b + c.len_utf8())));
            self.narrow_sign = true;
        }
        items.push(self.parse_term());
        self.narrow_sign = false;
        loop {
            self.skip_spaces();
            match self.peek() {
                Some(c @ ('+' | '-' | '−')) => {
                    let (b, _) = self.bump().unwrap();
                    // Binary minus draws wider than the unary sign.
                    let c = if c == '-' { '−' } else { c };
                    items.push(Ast::Text(c.to_string(), (b, b + 1)));
                    self.narrow_sign = true;
                    items.push(self.parse_term());
                    self.narrow_sign = false;
                }
                _ => break,
            }
        }
        row(items)
    }

    fn parse_term(&mut self) -> Ast {
        self.skip_spaces();
        // Mixed fraction with no whole part typed yet: `⌊1/2`.
        let mut left = if let Some(op) = self.eat('⌊') {
            self.mixed(Ast::Placeholder(op), op)
        } else {
            self.parse_implicit()
        };
        loop {
            self.skip_spaces();
            // A conversion command is a postfix on the whole term
            // (`1/2in►cm` converts the fraction, recorded), not an
            // implicit factor inside the denominator.
            if let Some(token) = CONV_TOKENS.iter().find(|t| self.rest_starts(t)) {
                let start = self.byte_pos();
                for _ in token.chars() {
                    self.bump();
                }
                left = row(vec![
                    left,
                    Ast::Text(token.to_string(), (start, self.byte_pos())),
                ]);
                continue;
            }
            match self.peek() {
                Some('×' | '\u{E051}') if self.rest_starts("×10^") || self.rest_starts("\u{E051}10^") => {
                    let (b, _) = self.bump().unwrap();
                    for _ in 0..3 { self.bump(); } // 1, 0, ^
                    let exp = self.parse_exponent();
                    left = Ast::Sci {
                        mantissa: Box::new(left),
                        exp: Box::new(exp),
                        op: b,
                    };
                    // A following factor binds to the whole
                    // scientific term, result or typed entry
                    // (`4.0×10^0i`, `2×10^3X`, `2×10^3(4)`,
                    // black-box): the ×10^ exponent is an
                    // integer slot a factor leaves, unlike a
                    // plain power exponent.
                    if self.starts_atom() {
                        let right = self.parse_implicit();
                        left = row(vec![left, right]);
                    }
                }
                Some(',') if self.stop_comma => break,
                Some(c @ ('×' | '÷' | '*' | '∠' | ':' | ',' | ';' | '·' | '→')) => {
                    let (b, _) = self.bump().unwrap();
                    // A sign right after the operator is unary
                    // and draws narrow (`2∠-30`, measured).
                    let right = if matches!(self.peek(), Some('-' | '+')) {
                        let (sb, sc) = self.bump().unwrap();
                        row(vec![
                            Ast::Text(sc.to_string(), (sb, sb + 1)),
                            self.parse_implicit(),
                        ])
                    } else {
                        self.parse_implicit()
                    };
                    left = row(vec![
                        left,
                        Ast::Text(c.to_string(), (b, b + c.len_utf8())),
                        right,
                    ]);
                }
                Some('/') if self.flat_slash => {
                    let (b, _) = self.bump().unwrap();
                    let right = self.parse_implicit();
                    left = row(vec![
                        left,
                        Ast::Text("/".into(), (b, b + 1)),
                        right,
                    ]);
                }
                Some('/') => {
                    let (b, _) = self.bump().unwrap();
                    let den = self.parse_implicit_boxed(true);
                    // Fraction key first: the empty numerator is a
                    // placeholder box, like the denominator.
                    let num = match left {
                        Ast::Text(t, span) if t.is_empty() => Ast::Placeholder(span.0),
                        other => other,
                    };
                    left = Ast::Frac {
                        num: Box::new(num),
                        den: Box::new(den),
                        ops: vec![b],
                    };
                }
                Some('⌊') => {
                    let (b, _) = self.bump().unwrap();
                    left = self.mixed(left, b);
                }
                _ if self.at_name("nCr") || self.at_name("nPr") => {
                    let start = self.byte_pos();
                    for _ in 0..3 {
                        self.bump();
                    }
                    let letter = if self.chars[self.pos - 2].1 == 'C' { 'C' } else { 'P' };
                    let right = self.parse_implicit();
                    left = row(vec![
                        left,
                        Ast::PermComb { letter, span: (start, start + 3), between: true },
                        right,
                    ]);
                }
                _ => break,
            }
        }
        left
    }

    /// `whole⌊num/den` — the mixed-fraction template.
    fn mixed(&mut self, whole: Ast, op: usize) -> Ast {
        let num = self.parse_implicit_boxed(true);
        let mut ops = vec![op];
        let den = if let Some(b) = self.eat('/') {
            ops.push(b);
            self.parse_implicit_boxed(true)
        } else {
            self.placeholder()
        };
        Ast::Mixed {
            whole: Box::new(whole),
            num: Box::new(num),
            den: Box::new(den),
            ops,
        }
    }

    fn starts_atom(&self) -> bool {
        match self.peek() {
            Some(c) => {
                c.is_ascii_digit()
                    || c == '.'
                    || c == LITERAL_CLOSE
                    || matches!(c, '(' | GROUP_OPEN | '√' | '∛' | '∫' | 'Σ' | '∏' | '²' | '³' | '‾' | '▶' | '^' | ALPHA_FRAC | '!')
                    // A lone `)` with nothing to close is a
                    // full-size glyph on the entry line, not a
                    // flat-fallback face (black-box `)`, `1)`,
                    // `)5`); inside a paren it still closes it.
                    || (c == ')' && self.depth == 0)
                    || ('\u{E030}'..='\u{E038}').contains(&c)
                    || c.is_alphabetic()
                    || matches!(c, 'π' | 'θ' | 'Δ' | 'µ' | 'α' | 'λ' | 'γ' | 'ε' | 'Φ' | 'ħ' | 'σ' | '°' | 'ℓ')
            }
            None => false,
        }
    }

    fn parse_implicit(&mut self) -> Ast {
        self.parse_implicit_boxed(false)
    }
    /// An empty operand shows only the cursor, except in a fraction
    /// slot where the device draws the hollow box.
    fn parse_implicit_boxed(&mut self, boxed: bool) -> Ast {
        self.skip_spaces();
        if self.peek() == Some(',') && self.stop_comma {
            // The comma separates calculus slots; an empty box
            // before it is a placeholder, not comma text.
            return if boxed {
                self.placeholder()
            } else {
                let pos = self.byte_pos();
                Ast::Text(String::new(), (pos, pos))
            };
        }
        if matches!(self.peek(), Some('%' | ',' | ':' | '=')) {
            // A leading operator glyph (typed alone) is just text.
            let (b, c) = self.bump().unwrap();
            return Ast::Text(c.to_string(), (b, b + c.len_utf8()));
        }
        if self.at_name("nCr") || self.at_name("nPr") {
            let start = self.byte_pos();
            let letter = if self.at_name("nCr") { 'C' } else { 'P' };
            for _ in 0..3 {
                self.bump();
            }
            return Ast::PermComb { letter, span: (start, start + 3), between: false };
        }
        if !self.starts_atom()
            && !((boxed || self.narrow_sign)
                && matches!(self.peek(), Some('-' | '−' | '+')))
        {
            if boxed {
                return self.placeholder();
            }
            let pos = self.byte_pos();
            return Ast::Text(String::new(), (pos, pos));
        }
        let mut items = vec![self.parse_unary()];
        loop {
            self.skip_spaces();
            if !self.starts_atom() || self.at_name("nCr") || self.at_name("nPr")
                || CONV_TOKENS.iter().any(|t| self.rest_starts(t))
            {
                break;
            }
            items.push(self.parse_unary());
        }
        row(items)
    }

    fn parse_unary(&mut self) -> Ast {
        self.skip_spaces();
        // The narrow-sign flag applies only to an immediately
        // following sign; any other factor consumes it (a
        // negative sci result's exponent minus stays wide).
        let narrow = std::mem::take(&mut self.narrow_sign);
        if let Some(c @ ('-' | '−' | '+')) = self.peek() {
            let (b, _) = self.bump().unwrap();
            let inner = self.parse_unary();
            let c = if c == '-' && narrow { '\u{E050}' } else { c };
            return row(vec![Ast::Text(c.to_string(), (b, b + 1)), inner]);
        }
        self.parse_power()
    }

    fn parse_power(&mut self) -> Ast {
        // `^` typed before existing content (before a whole
        // fraction, or at a fraction slot's start) opens an
        // empty base box whose exponent is what follows
        // (`□^(1/2)`, `□^1/2`); the editor keeps the cursor
        // before the `^` so a digit fills the base.
        if self.peek() == Some('^') {
            let (op, _) = self.bump().unwrap();
            let exp = self.parse_exponent();
            return Ast::Sup {
                base: Box::new(Ast::Placeholder(op)),
                exp: Box::new(exp),
                op: Some(op),
            };
        }
        let base = self.parse_postfix();
        self.skip_spaces();
        // Index-first root template: `2√[8]` / `2√[8` — the typed
        // index precedes the root sign, the radicand follows `[`.
        if self.peek() == Some('√')
            && self.chars.get(self.pos + 1).map(|&(_, c)| c) == Some('[')
        {
            let (op, _) = self.bump().unwrap();
            self.bump(); // '['
            self.skip_spaces();
            let body = if matches!(self.peek(), None | Some(']')) {
                self.placeholder()
            } else {
                self.parse_equation()
            };
            self.skip_spaces();
            let close = self.eat(']');
            return Ast::Root {
                index: Some(Box::new(base)),
                body: Box::new(body),
                op,
                close,
            };
        }
        if let Some(op) = self.eat('^') {
            let exp = self.parse_exponent();
            return Ast::Sup {
                base: Box::new(base),
                exp: Box::new(exp),
                op: Some(op),
            };
        }
        base
    }

    fn parse_exponent(&mut self) -> Ast {
        self.skip_spaces();
        if self.peek() == Some(GROUP_OPEN) {
            // `2^<1/3>`: the exponent box holds the fraction, no
            // parens. A typed `(` in the exponent does draw its
            // brackets (recorded), so only the structural group
            // unwraps here.
            self.bump();
            let inner = self.parse_args();
            self.eat(GROUP_CLOSE);
            return inner;
        }
        if self.peek().is_none()
            || matches!(self.peek(), Some(')' | ',' | ']' | '+' | '×' | '÷' | '/'))
        {
            // `2^` with nothing typed, or `2^+…` — empty exponent slot.
            // A leading `-` is part of the exponent (`^-1`), handled by
            // parse_unary below.
            return self.placeholder();
        }
        self.parse_unary()
    }

    fn parse_postfix(&mut self) -> Ast {
        let mut v = self.parse_atom();
        loop {
            match self.peek() {
                Some(c @ ('!' | '%' | '\'' | '"' | '′' | '″')) => {
                    let (b, _) = self.bump().unwrap();
                    v = row(vec![v, Ast::Text(c.to_string(), (b, b + c.len_utf8()))]);
                }
                Some('°') if !self.rest_starts("°F►") && !self.rest_starts("°C►") => {
                    let c = '°';
                    let (b, _) = self.bump().unwrap();
                    v = row(vec![v, Ast::Text(c.to_string(), (b, b + c.len_utf8()))]);
                }
                Some(c @ ('²' | '³')) => {
                    let (b, _) = self.bump().unwrap();
                    let digit = if c == '²' { "2" } else { "3" };
                    v = Ast::Sup {
                        base: Box::new(v),
                        exp: Box::new(Ast::Text(digit.into(), (b, b + c.len_utf8()))),
                        op: None,
                    };
                }
                _ => break,
            }
        }
        v
    }

    /// Comma-separated arguments inside `( … )`; the caller owns the
    /// closing paren so an unclosed template still renders.
    fn parse_args(&mut self) -> Ast { self.parse_args_boxed(true) }
    /// The comma at the cursor, inside a nested paren in a
    /// calculus slot: it belongs to the nested paren only when
    /// enough slot separators remain after that paren closes.
    fn comma_is_nested(&self) -> bool {
        let mut depth = 0i32;
        let mut i = self.pos + 1;
        let close = loop {
            match self.chars.get(i).map(|(_, c)| *c) {
                None => return false,
                Some('(') => depth += 1,
                Some(')') => {
                    if depth == 0 {
                        break i;
                    }
                    depth -= 1;
                }
                _ => {}
            }
            i += 1;
        };
        let mut separators = 0usize;
        depth = 0;
        for (_, c) in &self.chars[close + 1..] {
            match c {
                '(' => depth += 1,
                ')' => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                }
                ',' if depth == 0 => separators += 1,
                _ => {}
            }
        }
        separators >= self.slot_separators
    }

    fn parse_args_boxed(&mut self, boxed: bool) -> Ast {
        self.skip_spaces();
        if matches!(self.peek(), None | Some(')')) {
            if boxed {
                return self.placeholder();
            }
            // An empty parenthesis argument shows no placeholder box
            // on the device, only the cursor after the `(` (recorded
            // Int(/Rec(/sin^-1( frames). Template slots (fraction,
            // root, exponent, log base) do show the hollow box.
            let pos = self.byte_pos();
            return Ast::Text(String::new(), (pos, pos));
        }
        let mut items = vec![self.parse_equation()];
        loop {
            self.skip_spaces();
            if self.peek() == Some(',') && self.stop_comma && !self.comma_is_nested() {
                break;
            }
            if let Some(b) = self.eat(',') {
                items.push(Ast::Text(",".into(), (b, b + 1)));
                items.push(self.parse_equation());
            } else {
                break;
            }
        }
        row(items)
    }

    fn parse_paren(&mut self) -> Ast { self.parse_paren_boxed(false) }
    fn parse_paren_boxed(&mut self, boxed: bool) -> Ast {
        let (open, _) = self.bump().unwrap(); // '('
        self.depth += 1;
        let body = self.parse_args_boxed(boxed);
        self.depth -= 1;
        self.skip_spaces();
        let close = self.eat(')');
        Ast::Paren {
            body: Box::new(body),
            open,
            close,
            template: false,
        }
    }

    /// Slot arguments of a calculus template: the caller has
    /// consumed the opening `(`. Empty slots are placeholders at
    /// the comma/paren that ends them; a missing closing paren is
    /// tolerated like every other template. Returns the slots and
    /// the comma byte positions between them.
    fn parse_template_args(&mut self, slots: usize) -> (Vec<Ast>, Vec<usize>) {
        self.depth += 1;
        let outer_stop_comma = std::mem::replace(&mut self.stop_comma, true);
        let outer_separators = self.slot_separators;
        let mut args = Vec::new();
        let mut commas = Vec::new();
        loop {
            self.skip_spaces();
            self.slot_separators = (slots - 1).saturating_sub(commas.len());
            if matches!(self.peek(), None | Some(',') | Some(')')) {
                args.push(self.placeholder());
            } else {
                args.push(self.parse_equation());
            }
            self.skip_spaces();
            match self.eat(',') {
                Some(b) => commas.push(b),
                None => break,
            }
        }
        self.skip_spaces();
        self.eat(')');
        self.depth -= 1;
        self.stop_comma = outer_stop_comma;
        self.slot_separators = outer_separators;
        (args, commas)
    }

    /// Build a calculus template node from its slots, padding
    /// missing slots with placeholders (`∫(` alone is the empty
    /// template). Too many slots — a comma typed inside a slot —
    /// falls back to the linear row so the extra text stays
    /// visible; evaluation reports Syntax ERROR for it.
    fn calculus_template(
        &mut self,
        kind: char,
        start: usize,
        prefix: &str,
        slots: usize,
    ) -> Ast {
        let (mut args, commas) = self.parse_template_args(slots);
        let span = (start, self.byte_pos());
        if args.len() > slots {
            let mut items = vec![Ast::Text(
                prefix.to_string(),
                (start, start + prefix.len()),
            )];
            for (i, arg) in args.into_iter().enumerate() {
                if i > 0 {
                    let b = commas[i - 1];
                    items.push(Ast::Text(",".into(), (b, b + 1)));
                }
                items.push(arg);
            }
            return row(items);
        }
        while args.len() < slots {
            args.push(Ast::Placeholder(span.1));
        }
        let mut args = args.into_iter();
        let first = Box::new(args.next().unwrap());
        let second = Box::new(args.next().unwrap());
        match kind {
            '∫' => Ast::Integral {
                integrand: first,
                lower: second,
                upper: Box::new(args.next().unwrap()),
                span,
            },
            'Σ' | '∏' => Ast::Sigma {
                arg: first,
                lower: second,
                upper: Box::new(args.next().unwrap()),
                span,
                product: kind == '∏',
            },
            _ => Ast::Deriv {
                func: first,
                point: second,
                span,
            },
        }
    }

    fn parse_atom(&mut self) -> Ast {
        self.skip_spaces();
        let Some((b, c)) = self.chars.get(self.pos).copied() else {
            let pos = self.byte_pos();
            return Ast::Text(String::new(), (pos, pos));
        };
        // STAT Distr normalized-variate postfix `▶t`: one unit.
        if self.rest_starts("▶t") {
            self.bump(); self.bump();
            return Ast::Text("▶t".into(), (b, self.byte_pos()));
        }
        // Conversion command: one text unit, so the `/` in km/h►m/s
        // and the ² in acre►m² do not become templates.
        if let Some(token) = CONV_TOKENS.iter().find(|t| self.rest_starts(t)) {
            for _ in token.chars() {
                self.bump();
            }
            return Ast::Text(token.to_string(), (b, self.byte_pos()));
        }
        // Calculus derivative template: keep `d/dx` together instead of
        // reading it as the fraction d/(dx(…)).
        if self.rest_starts("d/dx(") {
            for _ in 0..5 {
                self.bump();
            }
            return self.calculus_template('d', b, "d/dx(", 2);
        }
        if c == ALPHA_FRAC {
            self.bump();
            return Ast::AlphaFrac { span: (b, self.byte_pos()) };
        }
        // BASE-N variable tokens (distinct from hex literals):
        // one entry unit each, drawn with the variable glyphs.
        if ('\u{E030}'..='\u{E038}').contains(&c) {
            self.bump();
            return Ast::Text(c.to_string(), (b, self.byte_pos()));
        }
        match c {
            '‾' => {
                self.bump();
                // `0.‾3`: the mark takes no cell; the overline
                // covers the period digits that follow. Alone at
                // the end it is the entry template placeholder.
                if self.peek().is_some_and(|d| d.is_ascii_digit()) {
                    Ast::Overline(Box::new(self.parse_atom()), false)
                } else {
                    Ast::Recur { span: (b, b + c.len_utf8()) }
                }
            }
            '²' | '³' => {
                self.bump();
                Ast::Sup {
                    base: Box::new(Ast::Placeholder(b)),
                    exp: Box::new(Ast::Text(
                        if c == '²' { "2".into() } else { "3".into() },
                        (b, b + c.len_utf8()),
                    )),
                    op: None,
                }
            }
            c if c.is_ascii_digit() || c == '.' || c == '\u{E020}' => {
                let start = b;
                let mut text = String::new();
                let mut end = b;
                while let Some((bb, d)) = self.chars.get(self.pos).copied() {
                    if d.is_ascii_digit() || d == '.' || d == '\u{E020}' {
                        text.push(d);
                        end = bb + 1;
                        self.pos += 1;
                    } else {
                        break;
                    }
                }
                Ast::Text(text, (start, end))
            }
            '‾' => {
                self.bump();
                Ast::Overline(Box::new(self.parse_atom()), false)
            }
            LITERAL_CLOSE => {
                self.bump();
                Ast::Text(")".into(), (b, b + c.len_utf8()))
            }
            '(' => self.parse_paren(),
            GROUP_OPEN => {
                // Structural grouping: the body alone, no glyphs —
                // except a grouped ×10^, whose brackets the device
                // draws (`(1×10^3)+1` after ▶ exit, parity
                // framework round 1).
                let (open, _) = self.bump().unwrap();
                let body = self.parse_args();
                self.skip_spaces();
                let close = self.peek().filter(|c| *c == GROUP_CLOSE).map(|_| {
                    let (cb, _) = self.bump().unwrap();
                    cb
                });
                if matches!(body, Ast::Sci { .. }) {
                    Ast::Paren { body: Box::new(body), open, close, template: false }
                } else {
                    body
                }
            }
            '√' | '∛' => {
                self.bump();
                if c == '√' && self.peek() == Some('[') {
                    // `√[` nth-root template with no index typed
                    // yet: index box + body box.
                    self.bump();
                    self.skip_spaces();
                    let body = if matches!(self.peek(), None | Some(']')) {
                        self.placeholder()
                    } else {
                        self.parse_equation()
                    };
                    self.skip_spaces();
                    let close = self.eat(']');
                    return Ast::Root {
                        index: Some(Box::new(self.placeholder())),
                        body: Box::new(body),
                        op: b,
                        close,
                    };
                }
                let index =
                    (c == '∛').then(|| Box::new(Ast::Text("3".into(), (b, b + c.len_utf8()))));
                self.skip_spaces();
                let mut close = None;
                let body = if self.peek() == Some('(') {
                    self.bump();
                    self.depth += 1;
                    let inner = self.parse_args();
                    self.depth -= 1;
                    self.skip_spaces();
                    close = self.eat(')');
                    // A literal `)` typed in the radicand (the
                    // template has no paren to close, arith/067).
                    if self.depth == 0 && self.peek() == Some(')') {
                        let (pb, _) = self.bump().unwrap();
                        row(vec![inner, Ast::Text(")".into(), (pb, pb + 1))])
                    } else {
                        inner
                    }
                } else if self.starts_atom() {
                    // Exact-result form `√3` with no parentheses.
                    self.parse_atom()
                } else {
                    self.placeholder()
                };
                Ast::Root {
                    index,
                    body: Box::new(body),
                    op: b,
                    close,
                }
            }
            '∫' | 'Σ' | '∏' => {
                // A STAT Σ token (Σx, Σx², Σxy, …) is one unit,
                // not the Σ( template or a power (recorded
                // stat-18/19 entry faces).
                if c == 'Σ' {
                    if let Some(token) = NAMES.iter().find(|n| {
                        n.starts_with('Σ') && self.rest_starts(n)
                    }) {
                        for _ in token.chars() {
                            self.bump();
                        }
                        return Ast::Text(token.to_string(), (b, self.byte_pos()));
                    }
                }
                self.bump();
                // STAT Sum tokens (Σx, Σxy, Σx²y, Σx³, Σx⁴, ...)
                // are flat entry units, not the Σ( template.
                if c == 'Σ' {
                    if let Some(suffix) = ["x²y", "x³", "x⁴", "x²", "y²", "xy", "x", "y"]
                        .iter().find(|t| self.rest_starts(t))
                    {
                        for _ in suffix.chars() { self.bump(); }
                        return Ast::Text(
                            format!("Σ{suffix}"), (b, self.byte_pos()));
                    }
                }
                let sym = Ast::Text(c.to_string(), (b, b + c.len_utf8()));
                self.skip_spaces();
                if self.peek() == Some('(') {
                    self.bump();
                    let prefix = match c {
                        '∫' => "∫(",
                        '∏' => "∏(",
                        _ => "Σ(",
                    };
                    self.calculus_template(c, b, prefix, 3)
                } else {
                    sym
                }
            }
            c if c.is_alphabetic() || matches!(c, 'π' | 'θ' | 'Δ' | 'µ' | 'α' | 'λ' | 'γ' | 'ε' | 'Φ' | 'ħ' | 'σ' | '°' | 'ℓ') => self.parse_ident(),
            _ => {
                self.bump();
                Ast::Text(c.to_string(), (b, b + c.len_utf8()))
            }
        }
    }

    fn parse_ident(&mut self) -> Ast {
        let start = self.byte_pos();
        let name = NAMES
            .iter()
            .find(|n| self.rest_starts(n))
            .map(|n| n.to_string())
            .unwrap_or_else(|| self.peek().unwrap().to_string());
        for _ in name.chars() {
            self.bump();
        }
        let end = self.byte_pos();
        // Constant symbol `m_p` / `N_A` / `h_`: base with subscript.
        if let Some((base, sub)) = name.split_once('_') {
            if sub.is_empty() {
                return Ast::Text(base.into(), (start, end));
            }
            return Ast::Subscript {
                base: base.into(),
                sub: sub.into(),
                span: (start, end),
            };
        }
        // `sin⁻¹(` renders as sin with a superscript -1.
        let base_ast = if let Some(base) = name.strip_suffix("⁻¹") {
            Ast::InvName { base: base.into(), span: (start, end) }
        } else {
            Ast::Text(name.clone(), (start, end))
        };
        // `Abs(` is a bar template in COMP, literal text in
        // MATRIX/VECTOR entry (recorded vector/017).
        if name == "Abs" && !self.flat_abs && self.peek() == Some('(') {
            let (open, _) = self.bump().unwrap();
            self.depth += 1;
            let body = self.parse_args_boxed(true);
            self.depth -= 1;
            self.skip_spaces();
            let close = self.eat(')');
            return Ast::Abs { body: Box::new(body), open, close };
        }
        // `log_[base](x)`: subscript base template.
        if name == "log" && self.peek() == Some('_') {
            self.bump();
            self.eat('[');
            let base = self.parse_args();
            self.skip_spaces();
            let close = self.eat(']');
            let with_sub = Ast::Sub {
                base: Box::new(base_ast),
                sub: Box::new(base),
                close,
            };
            self.skip_spaces();
            if self.peek() == Some('(') {
                // The log argument is a template slot: an empty
                // argument draws the hollow box (parity framework
                // round 1), unlike a plain function argument.
                let mut paren = self.parse_paren_boxed(true);
                if let Ast::Paren { template, .. } = &mut paren {
                    *template = true;
                }
                // A literal `)` typed in the log argument box
                // (Syntax ERROR on `=`), as in a radical.
                if self.peek() == Some(')') {
                    let (pb, _) = self.bump().unwrap();
                    return row(vec![with_sub, paren, Ast::Text(")".into(), (pb, pb + 1))]);
                }
                return row(vec![with_sub, paren]);
            }
            {
                // Log-base template before its argument is
                // entered: log with a subscript box and an
                // argument placeholder box, whether the base
                // is empty or filled (black-box: `log_[2`
                // still shows the argument box).
                return row(vec![
                    with_sub,
                    Ast::Paren {
                        // MAX marks the synthetic argument box:
                        // drawn, but not an editable slot.
                        body: Box::new(Ast::Placeholder(usize::MAX)),
                        open: usize::MAX,
                        close: Some(usize::MAX),
                        template: true,
                    },
                ]);
            }
            return with_sub;
        }
        if FUNCTIONS.contains(&name.as_str()) {
            self.skip_spaces();
            if self.peek() == Some('(') {
                return row(vec![base_ast, self.parse_paren()]);
            }
        }
        base_ast
    }
}

/// Parse a typed expression; `None` means "render flat instead".
fn parse_expr(s: &str) -> Option<Ast> {
    Parser::new(s).parse_top()
}

/// Parse a typed entry expression (×10^ draws as the entry template).
fn parse_expr_entry(s: &str) -> Option<Ast> {
    parse_expr_entry_flat_abs(s, false)
}

fn parse_expr_entry_flat_abs(s: &str, flat_abs: bool) -> Option<Ast> {
    let mut parser = Parser::new(s);
    parser.flat_abs = flat_abs;
    parser.parse_top()
}

/// CALC/SOLVE prompt input: MathIO templates, except the
/// fraction key stays a flat slash (recorded prompt faces).
fn parse_expr_prompt(s: &str) -> Option<Ast> {
    let mut parser = Parser::new(s);
    parser.flat_slash = true;
    parser.parse_top()
}

/// Parse an exact result string from `Exact::display`. Those are not
/// typed expressions: `1+√5/2` means (1+√5)/2 and `1 1/2` is a mixed
/// number, so split at the last top-level `/` (and the mixed space)
/// before handing the pieces to the expression parser.
fn parse_exact(s: &str) -> Option<Ast> {
    parse_exact_recurring(s, false)
}

fn parse_exact_recurring(s: &str, recurring_truncated: bool) -> Option<Ast> {
    // Recurring result `0.‾3937…`: the overline runs over the
    // whole repeating part (recorded 50/127 S⇔D face).
    if let Some((prefix, period)) = s.split_once('‾') {
        let mut items = Vec::new();
        if !prefix.is_empty() {
            items.push(Ast::Text(prefix.into(), (0, prefix.len())));
        }
        items.push(Ast::Overline(
            Box::new(Ast::Text(period.into(), (prefix.len(), s.len()))),
            recurring_truncated,
        ));
        return Some(row(items));
    }
    // Polar exact result `√2/2∠45`: each side is its own exact
    // form, not a fraction with the angle in the denominator.
    if let Some((r, theta)) = s.split_once('∠') {
        return Some(row(vec![
            parse_exact(r)?,
            Ast::Text("∠".into(), (r.len(), r.len() + '∠'.len_utf8())),
            parse_exact(theta)?,
        ]));
    }
    // Complex exact result `1/2+1/3i` / `-1/2i` / `√3/2+1/2i`:
    // split the components at the sign before the imaginary
    // part, so each fraction stacks on its own (the flat parse
    // would put `3i` in a denominator).
    if let Some(body) = s.strip_suffix('i') {
        let mut depth = 0i32;
        let mut split = None;
        for (i, c) in body.char_indices() {
            match c {
                '(' => depth += 1,
                ')' => depth -= 1,
                '+' | '-' if depth == 0 && i > 0 => split = Some(i),
                _ => {}
            }
        }
        let i_text = Ast::Text("i".into(), (body.len(), s.len()));
        return Some(match split {
            Some(i) => {
                let (re, rest) = body.split_at(i);
                let (sign, coeff) = rest.split_at(1);
                let mut items = vec![
                    parse_exact(re)?,
                    // The component sign draws at binary width.
                    Ast::Text(
                        if sign == "-" { "\u{2212}".into() } else { sign.into() },
                        (i, i + 1),
                    ),
                ];
                if !coeff.is_empty() {
                    items.push(parse_exact(coeff)?);
                }
                items.push(i_text);
                row(items)
            }
            None if body.is_empty() || body == "-" => {
                let mut items = Vec::new();
                if body == "-" {
                    items.push(Ast::Text("-".into(), (0, 1)));
                }
                items.push(i_text);
                row(items)
            }
            None => row(vec![parse_exact(body)?, i_text]),
        });
    }
    // A negative fraction/mixed result draws its minus outside
    // the bar, at bar height (recorded -155/9 face), not in the
    // numerator.
    if let Some(rest) = s.strip_prefix('-') {
        if rest.contains('/') {
            return Some(row(vec![
                Ast::Text("-".into(), (0, 1)),
                parse_exact(rest)?,
            ]));
        }
    }
    if let Some((whole, rest)) = s.split_once(' ') {
        let whole = parse_expr(whole)?;
        return match parse_exact(rest)? {
            Ast::Frac { num, den, ops } => Some(Ast::Mixed {
                whole: Box::new(whole),
                num,
                den,
                ops,
            }),
            frac => Some(row(vec![whole, frac])),
        };
    }
    let mut depth = 0i32;
    let mut split = None;
    for (i, c) in s.char_indices() {
        match c {
            '(' => depth += 1,
            ')' => depth -= 1,
            '/' if depth == 0 => split = Some(i),
            _ => {}
        }
    }
    match split {
        Some(i) => {
            // Numerator/denominator byte spans only matter for a cursor,
            // and results never carry one.
            // A multi-term numerator's parentheses are text-only:
            // (-√2+√6)/4 draws as a plain stacked fraction.
            let num_text = s[..i].strip_prefix('(')
                .and_then(|t| t.strip_suffix(')'))
                .unwrap_or(&s[..i]);
            // A pi coefficient result draws as the coefficient
            // fraction followed by a full-size pi (`1/2` + pi,
            // black-box asin(1) in Rad), not pi in the numerator.
            if let Some(coeff) = num_text.strip_suffix('\u{3c0}') {
                if coeff.chars().all(|c| c.is_ascii_digit())
                    && s[i + 1..].chars().all(|c| c.is_ascii_digit())
                    && !s[i + 1..].is_empty()
                {
                    let coeff = if coeff.is_empty() { "1" } else { coeff };
                    return Some(row(vec![
                        Ast::Frac {
                            num: Box::new(parse_expr(coeff)?),
                            den: Box::new(parse_expr(&s[i + 1..])?),
                            ops: vec![i],
                        },
                        Ast::Text("\u{3c0}".into(), (i, s.len())),
                    ]));
                }
            }
            let num = parse_expr(num_text)?;
            let den = parse_expr(&s[i + 1..])?;
            Some(Ast::Frac {
                num: Box::new(num),
                den: Box::new(den),
                ops: vec![i],
            })
        }
        None => parse_expr(s),
    }
}

/* ── Template slots (editor navigation) ──────────────────────────────── */

/// One editable box of a MathIO template, as byte ranges in the flat
/// expression string. `start..end` is the box contents (empty for a
/// placeholder box); `outer_start..outer_end` is the whole template
/// (`1/2`, `2^3`, `√(9`, `log_[2]`, `(1+2)`), which is what an
/// exit-then-type grouping wrap has to parenthesise. `op` is the byte
/// position of the `/` or `^` that formed the template, when there is
/// one; `close` is the typed closing delimiter (`)` / `]`), if any.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotKind {
    FracNum,
    FracDen,
    MixedWhole,
    Exponent,
    LogBase,
    RootBody,
    Arg,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Slot {
    pub kind: SlotKind,
    pub start: usize,
    pub end: usize,
    pub outer_start: usize,
    pub outer_end: usize,
    pub op: Option<usize>,
    pub close: Option<usize>,
}

fn ast_span(ast: &Ast) -> Span {
    match ast {
        Ast::Text(_, span) => *span,
        Ast::Row(items) => match (items.first(), items.last()) {
            (Some(first), Some(last)) => (ast_span(first).0, ast_span(last).1),
            _ => (0, 0),
        },
        Ast::Frac { num, den, .. } => (ast_span(num).0, ast_span(den).1),
        Ast::Mixed { whole, den, .. } => (ast_span(whole).0, ast_span(den).1),
        Ast::Root { body, op, close, .. } => {
            (*op, close.map_or(ast_span(body).1, |c| c + 1))
        }
        Ast::Sup { base, exp, .. } => (ast_span(base).0, ast_span(exp).1),
        Ast::Sub { base, sub, close } => {
            (ast_span(base).0, close.map_or(ast_span(sub).1, |c| c + 1))
        }
        Ast::Paren { body, open, close, .. } => {
            // MAX marks the synthetic log-base argument box:
            // its span is the body's, not a byte position.
            let body_span = ast_span(body);
            (
                if *open == usize::MAX { body_span.0 } else { *open },
                close.and_then(|c| c.checked_add(1)).unwrap_or(body_span.1),
            )
        }
        Ast::Overline(inner, _) => ast_span(inner),
        Ast::Sci { mantissa, exp, .. } => (ast_span(mantissa).0, ast_span(exp).1),
        Ast::Subscript { span, .. } => *span,
        Ast::Placeholder(pos) => (*pos, *pos),
        Ast::InvName { span, .. } => *span,
        Ast::Abs { body, open, close } => {
            (*open, close.map_or(ast_span(body).1, |c| c + 1))
        }
        Ast::Recur { span } | Ast::PermComb { span, .. } | Ast::SigmaBox { span, .. }
        | Ast::Integral { span, .. } | Ast::Sigma { span, .. }
        | Ast::Deriv { span, .. } | Ast::AlphaFrac { span } => *span,
    }
}

fn collect_slots(ast: &Ast, out: &mut Vec<Slot>) {
    match ast {
        Ast::Row(items) => items.iter().for_each(|item| collect_slots(item, out)),
        Ast::Frac { num, den, ops } => {
            let (outer_start, outer_end) = ast_span(ast);
            let op = ops.last().copied();
            let (start, end) = ast_span(num);
            out.push(Slot { kind: SlotKind::FracNum, start, end, outer_start, outer_end, op, close: None });
            let (start, end) = ast_span(den);
            out.push(Slot { kind: SlotKind::FracDen, start, end, outer_start, outer_end, op, close: None });
            collect_slots(num, out);
            collect_slots(den, out);
        }
        Ast::Mixed { whole, num, den, ops } => {
            let (outer_start, outer_end) = ast_span(ast);
            let op = ops.first().copied();
            let (start, end) = ast_span(whole);
            out.push(Slot { kind: SlotKind::MixedWhole, start, end, outer_start, outer_end, op, close: None });
            let (start, end) = ast_span(num);
            out.push(Slot { kind: SlotKind::FracNum, start, end, outer_start, outer_end, op: ops.last().copied(), close: None });
            let (start, end) = ast_span(den);
            out.push(Slot { kind: SlotKind::FracDen, start, end, outer_start, outer_end, op: ops.last().copied(), close: None });
            collect_slots(whole, out);
            collect_slots(num, out);
            collect_slots(den, out);
        }
        Ast::Sup { base, exp, op } => {
            // Only a typed `^` is an editable exponent box; `²`/`³`
            // and the `-1` of `sin⁻¹` are fixed postfixes.
            if op.is_some() {
                let (outer_start, outer_end) = ast_span(ast);
                let (start, end) = ast_span(exp);
                out.push(Slot { kind: SlotKind::Exponent, start, end, outer_start, outer_end, op: *op, close: None });
            }
            collect_slots(base, out);
            collect_slots(exp, out);
        }
        Ast::Sub { sub, close, .. } => {
            let (outer_start, outer_end) = ast_span(ast);
            let (start, end) = ast_span(sub);
            out.push(Slot { kind: SlotKind::LogBase, start, end, outer_start, outer_end, op: None, close: *close });
            collect_slots(sub, out);
        }
        Ast::Root { body, op, close, .. } => {
            let (outer_start, outer_end) = ast_span(ast);
            let (start, end) = ast_span(body);
            out.push(Slot { kind: SlotKind::RootBody, start, end, outer_start, outer_end, op: Some(*op), close: *close });
            collect_slots(body, out);
        }
        Ast::Paren { body, open, close, .. } => {
            if *open != usize::MAX {
                let (outer_start, outer_end) = ast_span(ast);
                let (start, end) = ast_span(body);
                out.push(Slot { kind: SlotKind::Arg, start, end, outer_start, outer_end, op: Some(*open), close: *close });
                collect_slots(body, out);
            }
        }
        Ast::Overline(inner, _) => collect_slots(inner, out),
        Ast::Sci { mantissa, exp, op } => {
            let (outer_start, outer_end) = ast_span(ast);
            let (start, end) = ast_span(exp);
            out.push(Slot { kind: SlotKind::Exponent, start, end, outer_start, outer_end, op: Some(*op), close: None });
            collect_slots(mantissa, out);
            collect_slots(exp, out);
        }
        Ast::Subscript { .. } | Ast::InvName { .. } | Ast::Recur { .. } | Ast::PermComb { .. } => {}
        Ast::SigmaBox { log, span } => {
            out.push(Slot {
                kind: if *log { SlotKind::LogBase } else { SlotKind::Arg },
                start: span.1,
                end: span.1,
                outer_start: span.0,
                outer_end: span.1,
                op: None,
                close: None,
            });
        }
        Ast::Integral { integrand, lower, upper, span } => {
            for arg in [integrand, lower, upper] {
                let (start, end) = ast_span(arg);
                out.push(Slot {
                    kind: SlotKind::Arg,
                    start,
                    end,
                    outer_start: span.0,
                    outer_end: span.1,
                    op: None,
                    close: None,
                });
                collect_slots(arg, out);
            }
        }
        Ast::Sigma { arg, lower, upper, span, .. } => {
            for arg in [arg, lower, upper] {
                let (start, end) = ast_span(arg);
                out.push(Slot {
                    kind: SlotKind::Arg,
                    start,
                    end,
                    outer_start: span.0,
                    outer_end: span.1,
                    op: None,
                    close: None,
                });
                collect_slots(arg, out);
            }
        }
        Ast::Deriv { func, point, span } => {
            for arg in [func, point] {
                let (start, end) = ast_span(arg);
                out.push(Slot {
                    kind: SlotKind::Arg,
                    start,
                    end,
                    outer_start: span.0,
                    outer_end: span.1,
                    op: None,
                    close: None,
                });
                collect_slots(arg, out);
            }
        }
        Ast::AlphaFrac { .. } => {}
        Ast::Abs { body, open, close } => {
            let (outer_start, outer_end) = ast_span(ast);
            let (start, end) = ast_span(body);
            out.push(Slot { kind: SlotKind::Arg, start, end, outer_start, outer_end, op: Some(*open), close: *close });
            collect_slots(body, out);
        }
        Ast::Text(..) | Ast::Placeholder(_) => {}
    }
}

/// Every template box in a typed expression, outermost first. An
/// expression that does not parse as templates has no boxes; the
/// editor then falls back to plain character movement.
pub fn template_slots(expr: &str) -> Vec<Slot> {
    let mut out = Vec::new();
    if let Some(ast) = parse_expr_entry(expr) {
        collect_slots(&ast, &mut out);
    }
    out
}

/* ── Layout ──────────────────────────────────────────────────────────── */

#[derive(Clone, Copy, PartialEq, Debug)]
enum Size {
    Full,
    Small,
}
impl Size {
    fn adv(self) -> i32 {
        6
    }
    fn glyph_w(self) -> i32 {
        5
    }
    fn h(self) -> i32 {
        match self {
            Size::Full => 9,
            Size::Small => 6,
        }
    }
    fn axis(self) -> i32 {
        match self {
            Size::Full => 4,
            Size::Small => 3,
        }
    }
}

struct Layout {
    w: i32,
    h: i32,
    /// Row of the math axis (fraction bar / operator centre) from the top.
    axis: i32,
    node: LNode,
}

enum LNode {
    Text(String, Size, Span),
    /// Children with the gap to leave before each.
    Row(Vec<(Layout, i32)>),
    Frac {
        num: Box<Layout>,
        den: Box<Layout>,
        ops: Vec<usize>,
        /// Byte span of the whole fraction, for an exited cursor.
        span: Span,
    },
    Mixed {
        whole: Box<Layout>,
        frac: Box<Layout>,
        span: Span,
    },
    Root {
        index: Option<Box<Layout>>,
        body: Box<Layout>,
        sign_w: i32,
        op: usize,
    },
    Sup {
        base: Box<Layout>,
        exp: Box<Layout>,
        shift: i32,
        op: Option<usize>,
        /// Byte span of the whole power, for an exited cursor.
        span: Span,
    },
    Sub {
        base: Box<Layout>,
        sub: Box<Layout>,
        sub_dy: i32,
    },
    Paren {
        body: Box<Layout>,
        closed: bool,
        open: usize,
        close: Option<usize>,
        pad: i32,
    },
    Placeholder(Size, usize),
    Overline(Box<Layout>),
    Subscript {
        base: String,
        sub: String,
        span: Span,
        size: Size,
    },
    InvName { base: String, span: Span },
    Abs { body: Box<Layout>, open: usize, close: Option<usize> },
    Recur { span: Span },
    PermComb { letter: char, span: Span, between: bool },
    PowBox { base: String, exp: Box<Layout>, small: bool, base_top: i32 },
    RootBox { index_text: Option<String> },
    SigmaBox { log: bool },
    Integral {
        integrand: Box<Layout>,
        lower: Box<Layout>,
        upper: Box<Layout>,
        span: Span,
        limit_w: i32,
        dx_gap: i32,
        small: bool,
    },
    Sigma {
        arg: Box<Layout>,
        lower: Box<Layout>,
        upper: Box<Layout>,
        span: Span,
        left_w: i32,
        sigma_x: i32,
        upper_x: i32,
        product: bool,
    },
    Deriv {
        func: Box<Layout>,
        point: Box<Layout>,
        span: Span,
    },
    FracBox { span: Span, small: bool },
    Sci {
        mantissa: Box<Layout>,
        exp: Box<Layout>,
        /// Result-line form: ×10 sits at the bottom and a negative
        /// exponent is a bar above the ×10, taking no width.
        result: bool,
        neg: bool,
        op: usize,
    },
}

fn layout(ast: &Ast, size: Size, sci_result: bool) -> Layout {
    match ast {
        Ast::Text(text, span) => {
            // x̄/ȳ/x̂/ŷ are one cell (letter + combining mark);
            // x̂1/x̂2 add a subscript-digit cell.
            let n = if matches!(text.as_str(),
                "x\u{304}" | "y\u{304}" | "x\u{302}" | "ŷ" | "RegA" | "RegB" | "RegC")
            {
                1
            } else if matches!(text.as_str(), "x\u{302}1" | "x\u{302}2") {
                2
            } else {
                text.chars().count() as i32
            };
            Layout {
                // A narrow unary minus is a 3-dot glyph in a
                // full 5-dot cell (same 6-dot advance as the
                // binary minus, blank to its right): `5+-3`,
                // `--5` entry faces, black-box.
                w: if text == "\u{E050}" { 5 } else if n == 0 { 0 } else { n * size.adv() - 1 },
                h: size.h(),
                axis: size.axis(),
                node: LNode::Text(text.clone(), size, *span),
            }
        }
        Ast::Row(items) => {
            let mut children: Vec<(Layout, i32)> = Vec::new();
            let mut w = 0;
            let mut axis = 0;
            let mut below = 0;
            for (i, item) in items.iter().enumerate() {
                let mut child = layout(item, size, sci_result);
                // A function argument in a small slot draws no
                // closing bracket and takes no width for it
                // (`sin(1)/2`, `1/sin(1)`, black-box); a plain
                // small paren keeps both brackets (`(1)/2`).
                if size == Size::Small && i > 0 {
                    let prev_fn = matches!(&items[i - 1],
                        Ast::Text(t, _) if FUNCTIONS.contains(&t.as_str())
                            || matches!(&items[i - 1], Ast::InvName { .. }));
                    if prev_fn {
                        if let LNode::Paren { closed, .. } = &mut child.node {
                            if *closed {
                                *closed = false;
                                child.w -= 6;
                            }
                        }
                    }
                }
                // Function name hugs its parenthesis: `sin(`, not `sin (`.
                // A following token sits one dot further right
                // after a 10^/e^ box (black-box 10^3 4 face); the
                // Abs template's own trailing dots already carry
                // the recorded Abs(-3)3 spacing.
                let gap = if i == 0 {
                    0
                } else if matches!(children.last().map(|(c, _)| &c.node), Some(LNode::PowBox { .. })) {
                    2
                } else {
                    1
                };
                w += gap + child.w;
                axis = axis.max(child.axis);
                below = below.max(child.h - child.axis - 1);
                children.push((child, gap));
            }
            Layout {
                w,
                h: axis + 1 + below,
                axis,
                node: LNode::Row(children),
            }
        }
        Ast::Frac { num, den, ops } => {
            let span = (ast_span(num).0, ast_span(den).1);
            let num = layout(num, Size::Small, sci_result);
            let den = layout(den, Size::Small, sci_result);
            let w = num.w.max(den.w) + 2;
            // Blank row between each slot and the bar.
            let axis = num.h + 1;
            let h = num.h + 3 + den.h;
            Layout {
                w,
                h,
                axis,
                node: LNode::Frac {
                    num: Box::new(num),
                    den: Box::new(den),
                    ops: ops.clone(),
                    span,
                },
            }
        }
        Ast::Mixed { whole, num, den, ops } => {
            let span = (ast_span(whole).0, ast_span(den).1);
            let whole = match whole.as_ref() {
                Ast::Paren { body, .. } => layout(body, Size::Small, sci_result),
                _ => layout(whole, Size::Small, sci_result),
            };
            let fspan = (ast_span(num).0, ast_span(den).1);
            let fnum = layout(num, Size::Small, sci_result);
            let fden = layout(den, Size::Small, sci_result);
            let frac = Layout {
                w: fnum.w.max(fden.w) + 2,
                h: fnum.h + 3 + fden.h,
                axis: fnum.h + 1,
                node: LNode::Frac {
                    num: Box::new(fnum),
                    den: Box::new(fden),
                    ops: ops.clone(),
                    span: fspan,
                },
            };
            Layout {
                w: whole.w + 2 + frac.w,
                h: frac.h,
                axis: frac.axis,
                node: LNode::Mixed {
                    whole: Box::new(whole),
                    frac: Box::new(frac),
                    span,
                },
            }
        }
        Ast::Root { index, body, op, .. } => {
            // Empty indexed-root template (∛( / √[): measured
            // index box, sign and body box (recorded frames).
            if index.is_some() && matches!(&**body, Ast::Placeholder(_)) {
                let index_text = match index.as_deref() {
                    Some(Ast::Text(t, _)) => Some(t.clone()),
                    _ => None,
                };
                return Layout {
                    w: 16,
                    h: 13,
                    axis: 7,
                    node: LNode::RootBox { index_text },
                };
            }
            let body = layout(body, size, sci_result);
            let index = index.as_ref().map(|i| Box::new(layout(i, Size::Small, sci_result)));
            if index.is_some() {
                // Filled indexed root: index top-left, vinculum
                // two rows down, radicand four rows down.
                return Layout {
                    w: 11 + body.w,
                    h: body.h + 4,
                    axis: body.axis + 4,
                    node: LNode::Root {
                        index,
                        body: Box::new(body),
                        sign_w: 10,
                        op: *op,
                    },
                };
            }
            let sign_w = 6;
            Layout {
                w: sign_w + body.w + 1,
                h: body.h + 2,
                axis: body.axis + 2,
                node: LNode::Root {
                    index,
                    body: Box::new(body),
                    sign_w,
                    op: *op,
                },
            }
        }
        Ast::Sup { base, exp, op } => {
            // `10^□` / `e^□` templates: narrow base low, exponent
            // box high (recorded SHIFT log/ln frames). The 10 base
            // stays narrow once the exponent is filled (`10^2`,
            // `10^12` measured); a filled e^ exponent takes the
            // ordinary power layout.
            if let Ast::Text(t, _) = &**base {
                if t == "10" || (t == "e" && matches!(&**exp, Ast::Placeholder(_))) {
                    let exp_lay = layout(exp, Size::Small, sci_result);
                    // The narrow base's bottom sits five rows
                    // below the exponent's bottom, however tall
                    // the exponent template is (black-box
                    // `10^2`, `10^√2`, `10^(1/2)`); in a small
                    // slot (fraction numerator) the base is the
                    // 5-row face and the whole box is 9 tall for
                    // a plain exponent (`(10^2)/3`).
                    let small = size == Size::Small;
                    // A plain exponent keeps the recorded
                    // 11-tall box; taller exponent templates
                    // push the base down with them.
                    let (h, axis, base_top) = if small {
                        (exp_lay.h + 2, exp_lay.h - 2, exp_lay.h - 3)
                    } else if exp_lay.h <= 6 {
                        (11, 6, 4)
                    } else {
                        (exp_lay.h + 6, exp_lay.h, exp_lay.h - 1)
                    };
                    return Layout {
                        w: 6 + exp_lay.w,
                        h,
                        axis,
                        node: LNode::PowBox {
                            base: t.clone(),
                            exp: Box::new(exp_lay),
                            small,
                            base_top,
                        },
                    };
                }
            }
            let span = (ast_span(base).0, ast_span(exp).1);
            let base = layout(base, size, sci_result);
            let exp = layout(exp, Size::Small, sci_result);
            // The exponent's bottom sits four rows above the
            // base's top: a plain exponent (h=6) drops the base
            // two rows, a fraction exponent (h=15) eleven, a
            // nested power (h=8) four. Measured black-box
            // (8^(2/3), 2^2^2^2).
            let shift = (exp.h - 4).max(2);
            // The superscript after an Abs base sits in the
            // template's reserved trailing dots.
            let exp_gap = 2;
            Layout {
                w: base.w + exp_gap + exp.w,
                h: (shift + base.h).max(exp.h),
                axis: shift + base.axis,
                node: LNode::Sup {
                    base: Box::new(base),
                    exp: Box::new(exp),
                    shift,
                    op: *op,
                    span,
                },
            }
        }
        Ast::Sub { base, sub, .. } => {
            let base = layout(base, size, sci_result);
            let sub = layout(sub, Size::Small, sci_result);
            // Subscript drop: full base drops it below the axis
            // (`log_2(3)`), a small-slot base keeps it two rows
            // higher (`(log_2(3))/4` numerator, black-box).
            let sub_dy = if size == Size::Small {
                (base.axis - 1).max(0)
            } else {
                base.axis + 1
            };
            Layout {
                w: base.w + 1 + sub.w,
                h: base.h.max(sub_dy + sub.h),
                axis: base.axis,
                node: LNode::Sub {
                    base: Box::new(base),
                    sub: Box::new(sub),
                    sub_dy,
                },
            }
        }
        Ast::Paren { body, open, close, template } => {
            // An empty argument shows no closing bracket, only
            // the cursor in the box (`sin(□)1/2` at a numerator
            // start draws `sin(` then the following numerator);
            // the bracket appears once the box is filled.
            let empty = matches!(&**body, Ast::Text(t, _) if t.is_empty())
                && !*template;
            let body = layout(body, size, sci_result);
            // A tall bracket is a 3-dot curve; the body sits
            // 6 dots in and the closing curve follows one dot
            // after the body ((1/2) and 8^(2/3) measured).
            // A small-slot paren is three full cells
            // (`(1)/2` numerator, black-box); a tall body
            // takes the 3-dot curve with a 4-dot close pad.
            let (pad, close_pad) = if body.h == 9 || body.h == 6 { (6, 6) } else { (6, 4) };
            Layout {
                w: body.w + pad
                    + if (close.is_some() || *template) && !empty { close_pad } else { 0 },
                h: body.h,
                axis: body.axis,
                node: LNode::Paren {
                    body: Box::new(body),
                    closed: (close.is_some() || *template) && !empty,
                    open: *open,
                    close: *close,
                    pad,
                },
            }
        }
        Ast::Overline(inner, truncated) => {
            let inner = layout(inner, size, sci_result);
            Layout {
                // A cut period's overline runs four dots past the
                // last shown digit to the LCD edge (recorded
                // 50/127 face); the wider layout then anchors the
                // whole result at x=1 under normal right alignment.
                w: inner.w + if *truncated { 6 } else { 2 },
                h: inner.h + 2,
                axis: inner.axis + 2,
                node: LNode::Overline(Box::new(inner)),
            }
        }
        Ast::Subscript { base, sub, span } => {
            let bw = base.chars().count() as i32 * size.adv() - 1;
            let sw = sub.chars().count() as i32 * size.adv() - 1;
            Layout {
                w: bw + 1 + sw,
                h: size.h(),
                axis: size.axis(),
                node: LNode::Subscript {
                    base: base.clone(),
                    sub: sub.clone(),
                    span: *span,
                    size,
                },
            }
        }
        Ast::Sci { mantissa, exp, op } => {
            let mantissa = layout(mantissa, size, sci_result);
            // A negative result exponent drops its sign from the
            // digit row (drawn as a bar over the ×10 instead).
            let (exp_ast, neg) = if sci_result {
                match &**exp {
                    Ast::Row(items) if items.len() == 2 => match &items[0] {
                        Ast::Text(t, _) if t == "-" || t == "−" => (&items[1], true),
                        _ => (&**exp, false),
                    },
                    _ => (&**exp, false),
                }
            } else {
                (&**exp, false)
            };
            // Result exponent digits are the 6-row face, top-aligned;
            // entry exponent digits are full size.
            let exp = layout(exp_ast, if sci_result { Size::Small } else { size }, sci_result);
            Layout {
                // An empty mantissa (`×10^3` after DEL at the
                // start) takes no leading gap (black-box).
                w: mantissa.w + if mantissa.w == 0 { 12 } else { 13 } + exp.w,
                h: mantissa.h.max(exp.h),
                axis: mantissa.axis,
                node: LNode::Sci {
                    mantissa: Box::new(mantissa),
                    exp: Box::new(exp),
                    result: sci_result,
                    neg,
                    op: *op,
                },
            }
        }
        Ast::InvName { base, span } => Layout {
            w: base.chars().count() as i32 * size.adv() + 5,
            h: 9,
            axis: 4,
            node: LNode::InvName { base: base.clone(), span: *span },
        },
        Ast::Abs { body, open, close } => {
            // Bars at both ends, body six dots in from the left
            // edge of the template (recorded Abs(□) / Abs(2 faces).
            // The template reserves two trailing dots after the
            // closing bar (black-box: the Σ/∏ closing bracket and
            // the derivative evaluation bar sit two dots further
            // right per Abs, nested Abs included, while a following
            // row token keeps its recorded position).
            let body = layout(body, size, sci_result);
            Layout {
                w: body.w + 12,
                // Bars span the body plus one row: a plain body
                // is the recorded 10-row bar (h 11, axis 5), a
                // fraction body a 16-row bar (h 17, axis 8), so
                // the fraction bar sits on the template axis
                // (black-box Abs(1/2) standalone and as an
                // integrand / derivative function).
                h: body.h + 2,
                axis: body.axis + 1,
                node: LNode::Abs { body: Box::new(body), open: *open, close: *close },
            }
        }
        Ast::Recur { span } => Layout {
            w: 7,
            h: 11,
            axis: 6,
            node: LNode::Recur { span: *span },
        },
        Ast::PermComb { letter, span, between } => Layout {
            w: if *between { 5 } else if *letter == 'P' { 5 } else { 7 },
            h: 9,
            axis: 4,
            node: LNode::PermComb { letter: *letter, span: *span, between: *between },
        },
        Ast::SigmaBox { log, .. } => Layout {
            w: 33,
            h: 23,
            axis: 11,
            node: LNode::SigmaBox { log: *log },
        },
        Ast::Integral { integrand, lower, upper, span } => {
            // The trailing dx sits three dots after an integrand
            // ending in a tall closing bracket/bar (`∫((1/2))dx`,
            // `∫(log_[2](1/2))dx`), one dot after anything else
            // (a plain fraction/power/root integrand included).
            fn ends_tall_bracket(ast: &Ast, size: Size, sci: bool) -> bool {
                match ast {
                    Ast::Row(items) => items.last()
                        .map_or(false, |last| ends_tall_bracket(last, size, sci)),
                    Ast::Paren { close, template, .. } => {
                        (close.is_some() || *template)
                            && layout(ast, size, sci).h > 9
                    }
                    Ast::Abs { .. } => layout(ast, size, sci).h > 9,
                    _ => false,
                }
            }
            // An Abs integrand already reserves its trailing
            // dots in its width, so dx keeps the plain gap.
            let dx_gap = if matches!(&**integrand, Ast::Abs { .. }) {
                1
            } else if ends_tall_bracket(integrand, size, sci_result) {
                3
            } else {
                1
            };
            let integrand = layout(integrand, size, sci_result);
            let lower = layout(lower, Size::Small, sci_result);
            let upper = layout(upper, Size::Small, sci_result);
            let limit_w = upper.w.max(lower.w).max(5);
            // The integral axis is the integrand's own axis once
            // that passes the plain-template row: a fraction
            // integrand (axis 7) and a root/Abs fraction
            // (axis 9/8) all sit on axis 10, a power-of-fraction
            // integrand (axis 15) carries the whole template
            // down with it (black-box).
            let axis = 10.max(integrand.axis);
            let integrand_x = 6 + limit_w + 2;
            let dx_x = integrand_x + integrand.w + dx_gap;
            Layout {
                w: dx_x + 11,
                h: (axis + 9).max(axis + integrand.h - integrand.axis),
                axis,
                node: LNode::Integral {
                    integrand: Box::new(integrand),
                    lower: Box::new(lower),
                    upper: Box::new(upper),
                    span: *span,
                    limit_w,
                    dx_gap,
                    small: size == Size::Small,
                },
            }
        }
        Ast::Sigma { arg, lower, upper, span, product } => {
            let arg = layout(arg, Size::Full, sci_result);
            let lower = layout(lower, Size::Small, sci_result);
            let upper = layout(upper, Size::Small, sci_result);
            let left_w = 17.max(12 + lower.w);
            let sigma_x = 4 + (left_w - 17) / 2;
            let upper_x = sigma_x + 2 - (upper.w - 5) / 2;
            let arg_x = left_w + 6;
            let axis = 11.max(arg.axis);
            Layout {
                w: arg_x + arg.w + 5,
                h: (axis + 12).max(axis + arg.h - arg.axis),
                axis,
                node: LNode::Sigma {
                    arg: Box::new(arg),
                    lower: Box::new(lower),
                    upper: Box::new(upper),
                    span: *span,
                    left_w,
                    sigma_x,
                    upper_x,
                    product: *product,
                },
            }
        }
        Ast::Deriv { func, point, span } => {
            let func = layout(func, size, sci_result);
            let point = layout(point, Size::Small, sci_result);
            let bar_x = 20 + func.w + 6;
            let point_x = bar_x + 16;
            // Like the integral, the derivative axis follows a
            // tall function (Abs of a fraction, axis 8) instead
            // of clipping it against the plain axis-7 row.
            let axis = 7.max(func.axis);
            Layout {
                w: point_x + point.w.max(5) + 1,
                h: 15.max(axis + 8).max(axis + func.h - func.axis),
                axis,
                node: LNode::Deriv {
                    func: Box::new(func),
                    point: Box::new(point),
                    span: *span,
                },
            }
        }
        Ast::AlphaFrac { span } => Layout {
            // Advance is 11, not 13: a following digit/fraction
            // starts two dots earlier than the old width put it
            // (black-box alpha-digit / alpha-before-fraction).
            // In a small slot (fraction numerator) the template
            // compresses to 6 rows on axis 3.
            w: 11,
            h: if size == Size::Small { 6 } else { 9 },
            axis: if size == Size::Small { 3 } else { 4 },
            node: LNode::FracBox { span: *span, small: size == Size::Small },
        },
        Ast::Placeholder(pos) => Layout {
            w: size.glyph_w(),
            h: size.h(),
            axis: size.axis(),
            node: LNode::Placeholder(size, *pos),
        },
    }
}

/* ── Painting ────────────────────────────────────────────────────────── */

fn plot(screen: &mut [u8; 512], x: i32, y: i32, xor: bool) {
    if !(0..LCD_W).contains(&x) || !(0..LCD_H).contains(&y) {
        return;
    }
    // VRAM layout the host paints: row (y+1), 16 bytes/row, MSB first.
    let idx = (y as usize + 1) * 16 + x as usize / 8;
    let bit = 0x80u8 >> (x % 8);
    if xor {
        screen[idx] ^= bit;
    } else {
        screen[idx] |= bit;
    }
}

fn line(screen: &mut [u8; 512], mut x0: i32, mut y0: i32, x1: i32, y1: i32) {
    let dx = (x1 - x0).abs();
    let sx = if x0 < x1 { 1 } else { -1 };
    let dy = -(y1 - y0).abs();
    let sy = if y0 < y1 { 1 } else { -1 };
    let mut err = dx + dy;
    loop {
        plot(screen, x0, y0, false);
        if x0 == x1 && y0 == y1 {
            break;
        }
        let e2 = 2 * err;
        if e2 >= dy {
            err += dy;
            x0 += sx;
        }
        if e2 <= dx {
            err += dx;
            y0 += sy;
        }
    }
}

type Rect = (i32, i32, i32, i32, bool); // x, y, w, h, solid (not inverted)

fn claim_cursor(slot: &mut Option<Rect>, rect: (i32, i32, i32, i32)) {
    if slot.is_none() {
        *slot = Some((rect.0, rect.1, rect.2, rect.3, false));
    }
}

fn draw(
    lay: &Layout,
    screen: &mut [u8; 512],
    x: i32,
    y: i32,
    cursor: Option<usize>,
    // Outer spans of templates the cursor has exited with ▶/▼ while
    // staying at the same byte position. The outermost exited
    // template claims the cursor at its baseline, after the box,
    // instead of the innermost slot claiming it inside the box.
    cursor_exited: &[(usize, usize)],
    // A cursor before a whole fraction template: (numerator
    // index, cursor height, drawn on the denominator row). It
    // claims at the template's left edge, centred on its axis,
    // instead of inside the numerator.
    cursor_before: Option<(usize, i32, bool)>,
    cursor_rect: &mut Option<Rect>,
    blink_inverted: bool,
    // Entry line (vs result line): DMS marks draw as one
    // 4x4 ring there; the result line distinguishes them.
    entry: bool,
) {
    match &lay.node {
        LNode::Text(text, size, span) => {
            // STAT mean/hat tokens are one cell: the small-face
            // letter low in the entry band with its macron /
            // circumflex above it (recorded stat-14/27/31).
            // Σx²/Σy² keep the base on the entry line and raise
            // only the small 2 (recorded stat-18).
            let mean = match text.as_str() {
                "x\u{304}" => Some(('x', true)),
                "y\u{304}" => Some(('y', true)),
                "x\u{302}" | "x\u{302}1" | "x\u{302}2" => Some(('x', false)),
                "ŷ" => Some(('y', false)),
                _ => None,
            };
            if let Some((letter, macron)) = mean {
                let cell: [u8; 6] = match (letter, macron) {
                    ('x', true) => [31, 0, 25, 6, 12, 19],
                    ('y', true) => [31, 0, 17, 9, 4, 24],
                    ('x', false) => [4, 10, 25, 6, 12, 19],
                    _ => [4, 10, 17, 9, 4, 24],
                };
                match size {
                    Size::Full => {
                        // Macron sits one row into the band, the
                        // letter's small face three rows in; a
                        // circumflex takes the top two rows.
                        let (mark, mark_y): (&[u8], i32) = if macron {
                            (&[31], y + 1)
                        } else {
                            (&[4, 10, 17], y)
                        };
                        for (r, bits) in mark.iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(screen, x + col, mark_y + r as i32, false);
                                }
                            }
                        }
                        for (r, bits) in glyph6(letter).iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(screen, x + col, y + 3 + r as i32, false);
                                }
                            }
                        }
                        if let Some(digit) = text.chars().last().filter(|c| c.is_ascii_digit()) {
                            for (r, bits) in glyph6(digit).iter().enumerate() {
                                for col in 0..5 {
                                    if bits & (1 << (4 - col)) != 0 {
                                        plot(screen, x + 6 + col, y + 3 + r as i32, false);
                                    }
                                }
                            }
                        }
                    }
                    Size::Small => {
                        for (r, bits) in cell.iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(screen, x + col, y + r as i32, false);
                                }
                            }
                        }
                        if let Some(digit) = text.chars().last().filter(|c| c.is_ascii_digit()) {
                            for (r, bits) in glyph6(digit).iter().enumerate() {
                                for col in 0..5 {
                                    if bits & (1 << (4 - col)) != 0 {
                                        plot(screen, x + 6 + col, y + r as i32, false);
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(cur) = cursor {
                    if cur >= span.0 && cur <= span.1 {
                        let cx = if cur == span.0 { x - 1 } else { x + lay.w };
                        claim_cursor(cursor_rect, (cx, y, 2, size.h()));
                    }
                }
                return;
            }
            if matches!(text.as_str(), "Σx²" | "Σy²") {
                let letter = text.chars().nth(1).unwrap();
                match size {
                    Size::Full => {
                        for (i, c) in ['Σ', letter].iter().enumerate() {
                            for (r, bits) in glyph9(*c).iter().enumerate() {
                                for col in 0..5 {
                                    if bits & (1 << (4 - col)) != 0 {
                                        plot(screen, x + i as i32 * 6 + col, y + r as i32, false);
                                    }
                                }
                            }
                        }
                        for (r, bits) in glyph6('2').iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(screen, x + 12 + col, y + r as i32, false);
                                }
                            }
                        }
                    }
                    Size::Small => {
                        for (i, c) in ['Σ', letter, '²'].iter().enumerate() {
                            for (r, bits) in glyph6(*c).iter().enumerate() {
                                for col in 0..5 {
                                    if bits & (1 << (4 - col)) != 0 {
                                        plot(screen, x + i as i32 * 6 + col, y + r as i32, false);
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(cur) = cursor {
                    if cur >= span.0 && cur <= span.1 {
                        let idx = text
                            .char_indices()
                            .take_while(|(i, _)| span.0 + i < cur)
                            .count() as i32;
                        claim_cursor(cursor_rect, (x + idx * size.adv() - 1, y, 2, size.h()));
                    }
                }
                return;
            }
            // Reg A/B/C display as the single rounded letter low
            // in the band (probed Reg entry faces), and the Distr
            // normalized-variate token displays as ▶t.
            if matches!(text.as_str(), "RegA" | "RegB" | "RegC") {
                let cells: &[char] = match text.as_str() {
                    "RegA" => &['\u{E003}'],
                    "RegB" => &['\u{E004}'],
                    _ => &['\u{E005}'],
                };
                for (i, c) in cells.iter().enumerate() {
                    match size {
                        Size::Full if cells.len() == 1 => {
                            // Entry face: rounded letter with a
                            // doubled stem row (probed Reg A/B).
                            let entry: [u8; 6] = match c {
                                '\u{E003}' => [14, 17, 17, 31, 17, 17],
                                '\u{E004}' => [30, 17, 30, 17, 17, 30],
                                _ => [14, 17, 16, 16, 17, 14],
                            };
                            for (r, bits) in entry.iter().enumerate() {
                                for col in 0..5 {
                                    if bits & (1 << (4 - col)) != 0 {
                                        plot(screen, x + col, y + 3 + r as i32, false);
                                    }
                                }
                            }
                        }
                        Size::Full => {
                            for (r, bits) in glyph9(*c).iter().enumerate() {
                                for col in 0..5 {
                                    if bits & (1 << (4 - col)) != 0 {
                                        plot(screen, x + i as i32 * 6 + col, y + r as i32, false);
                                    }
                                }
                            }
                        }
                        Size::Small => {
                            for (r, bits) in glyph6(*c).iter().enumerate() {
                                for col in 0..5 {
                                    if bits & (1 << (4 - col)) != 0 {
                                        plot(screen, x + i as i32 * 6 + col, y + r as i32, false);
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(cur) = cursor {
                    if cur >= span.0 && cur <= span.1 {
                        let cx = if cur == span.0 { x - 1 } else { x + lay.w };
                        claim_cursor(cursor_rect, (cx, y, 2, size.h()));
                    }
                }
                return;
            }
            for (i, c) in text.chars().enumerate() {
                let cx = x + i as i32 * size.adv();
                match size {
                    Size::Full => {
                        // Function-name i is plain; the imaginary
                        // unit is the italic shape in glyph9.
                        let bits9 = if entry && matches!(c, '\u{b0}' | '\u{2032}' | '\u{2033}')
                            && text.chars().count() == 1
                        {
                            // Entry DMS marks all draw as the
                            // same 4x4 ring (black-box); the
                            // result line distinguishes ° ′ ″.
                            [30, 18, 18, 30, 0, 0, 0, 0, 0]
                        } else if c == 'e' && text == "e" && span.1 - span.0 == 1 {
                            // The constant e is italic; letter e is plain.
                            [0, 0, 6, 9, 26, 28, 24, 25, 14]
                        } else if c == 'i'
                            && (matches!(text.as_str(), "sin" | "sinh" | "asin" | "asinh"
                                | "sin⁻¹" | "Int" | "Intg" | "RanInt#" | "minX" | "minY")
                                || text.contains('►'))
                        {
                            [4, 0, 12, 4, 4, 4, 4, 4, 14]
                        } else {
                            glyph9(c)
                        };
                        for (r, bits) in bits9.iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(screen, cx + col, y + r as i32, false);
                                }
                            }
                        }
                    }
                    Size::Small => {
                        for (r, bits) in glyph6(c).iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(screen, cx + col, y + r as i32, false);
                                }
                            }
                        }
                    }
                }
            }
            if let Some(cur) = cursor {
                if cur >= span.0 && cur <= span.1 {
                    let idx = text
                        .char_indices()
                        .take_while(|(i, _)| span.0 + i < cur)
                        .count() as i32;
                    claim_cursor(
                        cursor_rect,
                        (x + idx * size.adv() - 1, y, 2, size.h()),
                    );
                }
            }
        }
        LNode::Row(children) => {
            let mut cx = x;
            for (child, gap) in children {
                cx += gap;
                draw(
                    child,
                    screen,
                    cx,
                    y + lay.axis - child.axis,
                    cursor,
                    cursor_exited,
                    cursor_before,
                    cursor_rect, blink_inverted, entry
                );
                cx += child.w;
            }
        }
        LNode::Frac { num, den, ops, span } => {
            if let Some((before, height, den_row)) = cursor_before {
                if before == span.0 {
                    let cy = if den_row {
                        y + lay.axis + 1
                    } else {
                        y + lay.axis - height / 2
                    };
                    claim_cursor(cursor_rect, (x - 1, cy, 2, height));
                }
            }
            if cursor == Some(span.1) && cursor_exited.contains(span) {
                claim_cursor(cursor_rect, (x + lay.w, y + lay.axis - 4, 2, 9));
            }
            let bar_y = y + lay.axis;
            for bx in x..x + lay.w {
                plot(screen, bx, bar_y, false);
            }
            draw(num, screen, x + (lay.w - num.w) / 2, y, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            draw(
                den,
                screen,
                x + (lay.w - den.w) / 2,
                bar_y + 2,
                cursor,
                cursor_exited,
                cursor_before,
                cursor_rect, blink_inverted, entry
            );
            if let Some(cur) = cursor {
                if ops.contains(&cur) {
                    claim_cursor(cursor_rect, (x + lay.w / 2 - 1, bar_y, 3, 1));
                }
            }
        }
        LNode::Mixed { whole, frac, span } => {
            if cursor == Some(span.1) && cursor_exited.contains(span) {
                claim_cursor(cursor_rect, (x + lay.w, y + lay.axis - 4, 2, 9));
            }
            draw(
                whole,
                screen,
                x + 1,
                y + lay.axis - whole.axis,
                cursor,
                cursor_exited,
                cursor_before,
                cursor_rect, blink_inverted, entry
            );
            draw(
                frac,
                screen,
                x + whole.w + 2,
                y,
                cursor,
                cursor_exited,
                cursor_before,
                cursor_rect, blink_inverted, entry
            );
        }
        LNode::Root {
            index,
            body,
            sign_w,
            op,
        } => {
            if index.is_some() {
                for bx in x + 7..x + lay.w {
                    plot(screen, bx, y + 2, false);
                }
                for dy in 2..=6 {
                    plot(screen, x + 7, y + dy, false);
                }
                for dy in 7..=12 {
                    plot(screen, x + 6, y + dy, false);
                }
                plot(screen, x + 4, y + 10, false);
                plot(screen, x + 5, y + 11, false);
                if let Some(index) = index {
                    draw(index, screen, x + 1, y, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
                }
                draw(body, screen, x + 9, y + 4, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
                if let Some(cur) = cursor {
                    if cur == *op {
                        claim_cursor(cursor_rect, (x, y, *sign_w, lay.h));
                    }
                }
            } else {
            let bottom = y + lay.h - 1;
            let vertex_x = x + 2;
            let junction_x = x + sign_w - 3;
            // Vinculum over the radicand, a short vertical drop, a
            // diagonal to the vertex column, and the left tick.
            for bx in junction_x..x + lay.w {
                plot(screen, bx, y, false);
            }
            // The junction drop scales with the box: five rows on
            // the full-height entry/result face, four in a fraction
            // slot, where the vertex column then runs to the bottom.
            let drop = (lay.h / 2 - 1).max(1);
            line(screen, junction_x, y, junction_x, y + drop);
            line(screen, junction_x, y + drop, vertex_x, y + drop + 2);
            line(screen, vertex_x, y + drop + 1, vertex_x, bottom);
            line(screen, x, bottom - 2, vertex_x, bottom);
            if let Some(index) = index {
                draw(index, screen, x, y, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            }
            draw(body, screen, x + sign_w - 1, y + 2, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            if let Some(cur) = cursor {
                if cur == *op {
                    claim_cursor(cursor_rect, (x, y, *sign_w, lay.h));
                }
            }
            }
        }
        LNode::Sup {
            base,
            exp,
            shift,
            op,
            span,
        } => {
            if cursor == Some(span.1) && cursor_exited.contains(span) {
                claim_cursor(cursor_rect, (x + lay.w, y + shift, 2, 9));
            }
            // A postfix ²/³ is complete once typed: the cursor
            // sits on the baseline after it, not in the exponent
            // slot (recorded TABLE function-typed frame). With no
            // base typed (`³` alone) the cursor stays in the base
            // placeholder box instead (recorded shift/040 frame).
            let base_placeholder = match &base.node {
                LNode::Placeholder(_, pos) => Some(*pos),
                _ => None,
            };
            if cursor == Some(span.1) && op.is_none() && base_placeholder.is_none() {
                claim_cursor(cursor_rect, (x + lay.w, y + shift, 2, 9));
            }
            let base_cursor = if cursor == Some(span.1) {
                base_placeholder.or(cursor)
            } else {
                cursor
            };
            draw(base, screen, x, y + shift, base_cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            let exp_x = x + base.w + 1;
            let exp_y = y;
            draw(exp, screen, exp_x, exp_y, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            if let (Some(cur), Some(op)) = (cursor, op) {
                if cur == *op {
                    claim_cursor(cursor_rect, (exp_x, exp_y, exp.w.max(3), exp.h));
                }
            }
        }
        LNode::Sub { base, sub, sub_dy } => {
            draw(base, screen, x, y, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            draw(
                sub,
                screen,
                x + base.w + 1,
                y + sub_dy,
                cursor,
                cursor_exited,
                cursor_before,
                cursor_rect, blink_inverted, entry
            );
        }
        LNode::Paren {
            body,
            closed,
            open,
            close,
            pad,
        } => {
            let pad = *pad;
            if lay.h == 6 {
                for (r, bits) in glyph6('(').iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, x + col, y + r as i32, false);
                        }
                    }
                }
            } else if lay.h == 9 {
                for (r, bits) in glyph9('(').iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, x + col, y + r as i32, false);
                        }
                    }
                }
            } else {
                draw_bracket(screen, x + 1, y, lay.h, true);
            }
            draw(body, screen, x + pad, y, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            if *closed {
                if lay.h == 6 {
                    for (r, bits) in glyph6(')').iter().enumerate() {
                        for col in 0..5 {
                            if bits & (1 << (4 - col)) != 0 {
                                plot(screen, x + pad + body.w + 1 + col, y + r as i32, false);
                            }
                        }
                    }
                } else if lay.h == 9 {
                    for (r, bits) in glyph9(')').iter().enumerate() {
                        for col in 0..5 {
                            if bits & (1 << (4 - col)) != 0 {
                                plot(screen, x + 7 + body.w + col, y + r as i32, false);
                            }
                        }
                    }
                } else {
                    draw_bracket(screen, x + pad + body.w + 1, y, lay.h, false);
                }
            }
            if let Some(cur) = cursor {
                if cur == *open {
                    claim_cursor(cursor_rect, (x - 1, y, 2, lay.h));
                } else if *close == Some(cur) {
                    claim_cursor(cursor_rect, (x + 6 + body.w, y, 2, lay.h));
                } else if cur > 0 && *close == Some(cur - 1) {
                    // Cursor just past the `)`: at its right edge
                    // (recorded `(1+i)` frame).
                    claim_cursor(cursor_rect, (x + 12 + body.w, y, 2, lay.h));
                }
            }
        }
        LNode::Subscript { base, sub, span, size } => {
            // Base on the entry line, subscript in the 6-row face
            // dropped three rows (recorded m_p / N_A / µ0 frames).
            for (i, c) in base.chars().enumerate() {
                let cx = x + i as i32 * size.adv();
                match size {
                    Size::Full => {
                        for (r, bits) in glyph9(c).iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(screen, cx + col, y + r as i32, false);
                                }
                            }
                        }
                    }
                    Size::Small => {
                        for (r, bits) in glyph6(c).iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(screen, cx + col, y + r as i32, false);
                                }
                            }
                        }
                    }
                }
            }
            let sub_x = x + base.chars().count() as i32 * size.adv();
            let sub_y = y + if *size == Size::Full { 3 } else { 1 };
            for (i, c) in sub.chars().enumerate() {
                let cx = sub_x + i as i32 * size.adv();
                // The device's constant symbols mix faces (recorded
                // CONST entry faces): e/c/m subscripts and any
                // second subscript letter (λcp, λcn) are full-size,
                // while p/n/µ/digits/capitals/∞ use the small face
                // dropped three rows.
                if *size == Size::Full && (i > 0 || matches!(c, 'e' | 'c' | 'm')) {
                    for (r, bits) in glyph9(c).iter().enumerate() {
                        for col in 0..5 {
                            if bits & (1 << (4 - col)) != 0 {
                                plot(screen, cx + col, y + r as i32, false);
                            }
                        }
                    }
                    continue;
                }
                let face = match c {
                    'A' => [14, 17, 17, 31, 17, 17],
                    'p' => [30, 17, 17, 30, 16, 16],
                    'n' => [22, 25, 17, 17, 17, 17],
                    'µ' => [0, 10, 10, 10, 21, 16],
                    '∞' => [10, 21, 21, 10, 0, 0],
                    _ => glyph6(c),
                };
                for (r, bits) in face.iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, cx + col, sub_y + r as i32, false);
                        }
                    }
                }
            }
            if let Some(cur) = cursor {
                if cur >= span.0 && cur <= span.1 {
                    let idx = if cur == span.0 { 0 } else { lay.w + 1 };
                    claim_cursor(cursor_rect, (x + idx - 1, y, 2, size.h()));
                }
            }
        }
        LNode::Sci { mantissa, exp, result, neg, op } => {
            draw(mantissa, screen, x, y + lay.axis - mantissa.axis, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            let mark_x = x + mantissa.w + if mantissa.w == 0 { 0 } else { 1 };
            let exp_x = mark_x + 12;
            draw(exp, screen, exp_x, if *result { y } else { y + lay.axis - exp.axis }, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            // The small ×10 mark: × is 5x5, the 1 is one column, the
            // 0 is three columns. On the entry line it sits higher
            // (10 is 7 tall); on the result line it is 5 tall at the
            // bottom. Measured on the recorded CONST frames.
            let (mark_y, ten_h) = if *result {
                // With a negative exponent the 10 drops a row (4 tall).
                (y + lay.h - 5, if *neg { 4 } else { 5 })
            } else {
                (y + lay.h - 6, 7)
            };
            for (dx, dy) in [(0,0),(4,0),(1,1),(3,1),(2,2),(1,3),(3,3),(0,4),(4,4)] {
                plot(screen, mark_x + dx, mark_y + dy, false);
            }
            let ten_y = y + lay.h - ten_h;
            for dy in 0..ten_h {
                plot(screen, mark_x + 6, ten_y + dy, false);
                plot(screen, mark_x + 8, ten_y + dy, false);
                plot(screen, mark_x + 10, ten_y + dy, false);
            }
            for dx in 8..=10 {
                plot(screen, mark_x + dx, ten_y, false);
                plot(screen, mark_x + dx, ten_y + ten_h - 1, false);
            }
            if *neg {
                for dx in 7..=10 {
                    plot(screen, mark_x + dx, y + 2, false);
                }
            }
            if cursor == Some(*op) {
                claim_cursor(cursor_rect, (exp_x - 1, y, 2, lay.h));
            }
        }
        LNode::InvName { base, span } => {
            for (i, c) in base.chars().enumerate() {
                let cx = x + i as i32 * 6;
                let bits9 = if c == 'i' {
                    [4, 0, 12, 4, 4, 4, 4, 4, 14]
                } else {
                    glyph9(c)
                };
                for (r, bits) in bits9.iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, cx + col, y + r as i32, false);
                        }
                    }
                }
            }
            let sup_x = x + base.chars().count() as i32 * 6;
            for dx in 0..3 {
                plot(screen, sup_x + dx, y + 2, false);
            }
            for (r, bits) in [6, 2, 2, 2, 2, 2].iter().enumerate() {
                for col in 0..3 {
                    if bits & (1 << (2 - col)) != 0 {
                        plot(screen, sup_x + 3 + col, y + r as i32, false);
                    }
                }
            }
            if let Some(cur) = cursor {
                if cur >= span.0 && cur <= span.1 {
                    claim_cursor(cursor_rect, (x + lay.w, y, 2, 9));
                }
            }
        }
        LNode::Abs { body, open, close } => {
            for by in y..y + lay.h - 1 {
                plot(screen, x + 2, by, false);
                // Closing bar before the two reserved trailing dots.
                plot(screen, x + lay.w - 3, by, false);
            }
            draw(body, screen, x + 6, y + 1, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            if let Some(cur) = cursor {
                if cur == *open {
                    claim_cursor(cursor_rect, (x + 1, y, 2, lay.h - 1));
                } else if cur > 0 && *close == Some(cur - 1) {
                    claim_cursor(cursor_rect, (x + lay.w, y, 2, lay.h - 1));
                }
            }
        }
        LNode::Recur { span } => {
            for dx in 0..7 {
                plot(screen, x + dx, y, false);
            }
            for dx in 0..6 {
                plot(screen, x + dx, y + 2, false);
                plot(screen, x + dx, y + 10, false);
            }
            for dy in 2..=10 {
                plot(screen, x, y + dy, false);
                plot(screen, x + 5, y + dy, false);
            }
            if let Some(cur) = cursor {
                if cur >= span.0 && cur <= span.1 {
                    for dy in 2..=10 {
                        plot(screen, x, y + dy, false);
                        plot(screen, x + 1, y + dy, false);
                    }
                    claim_cursor(cursor_rect, (x, y, 0, 0));
                }
            }
        }
        LNode::PermComb { letter, span, between } => {
            if *between {
                // Small raised C/P between operands (5C2 / 5P2).
                let face: [u8; 9] = if *letter == 'P' {
                    [30, 25, 25, 25, 30, 24, 24, 24, 24]
                } else {
                    [14, 25, 24, 24, 24, 24, 24, 25, 14]
                };
                for (r, bits) in face.iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, x + col, y + r as i32, false);
                        }
                    }
                }
                if let Some(cur) = cursor {
                    if cur >= span.0 && cur <= span.1 {
                        claim_cursor(cursor_rect, (x + 5, y, 2, 9));
                    }
                }
            } else
            if *letter == 'P' {
                // Cursor in the left slot, small raised P.
                for (r, bits) in [6, 1, 1, 1, 6].iter().enumerate() {
                    for col in 0..3 {
                        if bits & (1 << (2 - col)) != 0 {
                            plot(screen, x + 2 + col, y + r as i32, false);
                        }
                    }
                }
                if cursor.is_some() {
                    for dy in 0..9 {
                        plot(screen, x, y + dy, false);
                        plot(screen, x + 1, y + dy, false);
                    }
                    claim_cursor(cursor_rect, (x, y, 0, 0));
                }
            } else {
                for (r, bits) in [14, 25, 24, 24, 24, 24, 24, 25, 14].iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, x + col, y + r as i32, false);
                        }
                    }
                }
                if let Some(cur) = cursor {
                    if cur >= span.0 && cur <= span.1 {
                        claim_cursor(cursor_rect, (x + 5, y, 2, 9));
                    }
                }
            }
        }
        LNode::PowBox { base, exp, small, base_top } => {
            let base_top = *base_top;
            let base_h = if *small { 5 } else { 7 };
            if base == "10" {
                for dy in base_top..base_top + base_h {
                    plot(screen, x, y + dy, false);
                    plot(screen, x + 2, y + dy, false);
                    plot(screen, x + 4, y + dy, false);
                }
                for dx in 2..=4 {
                    plot(screen, x + dx, y + base_top, false);
                    plot(screen, x + dx, y + base_top + base_h - 1, false);
                }
            } else {
                let rows: [&[i32]; 7] = [
                    &[2, 3], &[1, 4], &[0, 1, 3], &[0, 1, 2], &[0, 1], &[0, 1, 4], &[1, 2, 3],
                ];
                for (r, cols) in rows.iter().enumerate() {
                    for col in *cols {
                        plot(screen, x + col, y + base_top + r as i32, false);
                    }
                }
            }
            draw(exp, screen, x + 6, y, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
        }
        LNode::RootBox { index_text } => {
            // Index: small 3, or the hollow index box.
            if let Some(t) = index_text {
                for (i, c) in t.chars().enumerate() {
                    for (r, bits) in glyph6(c).iter().enumerate() {
                        for col in 0..5 {
                            if bits & (1 << (4 - col)) != 0 {
                                plot(screen, x + 1 + i as i32 * 6 + col, y + r as i32, false);
                            }
                        }
                    }
                }
            } else {
                for dx in 1..=5 {
                    plot(screen, x + dx, y, false);
                    plot(screen, x + dx, y + 5, false);
                }
                for dy in 0..=5 {
                    plot(screen, x + 1, y + dy, false);
                    plot(screen, x + 5, y + dy, false);
                }
            }
            // Vinculum, junction drop, diagonal, vertex, tick.
            for dx in 7..=15 {
                plot(screen, x + dx, y + 2, false);
            }
            for dy in 2..=6 {
                plot(screen, x + 7, y + dy, false);
            }
            for dy in 7..=12 {
                plot(screen, x + 6, y + dy, false);
            }
            plot(screen, x + 4, y + 10, false);
            plot(screen, x + 5, y + 11, false);
            // Body box; the ∛ cursor sits solid in it.
            let body_x = if index_text.is_some() { x + 8 } else { x + 9 };
            for dx in body_x..=x + 13 {
                plot(screen, dx, y + 4, false);
                plot(screen, dx, y + 12, false);
            }
            for dy in 4..=12 {
                plot(screen, body_x, y + dy, false);
                plot(screen, x + 13, y + dy, false);
            }
            if index_text.is_some() && cursor.is_some() {
                for dy in 4..=12 {
                    plot(screen, body_x, y + dy, false);
                    plot(screen, body_x + 1, y + dy, false);
                }
                claim_cursor(cursor_rect, (body_x, y + 4, 0, 0));
            }
        }
        LNode::SigmaBox { log } => {
            let box_at = |screen: &mut [u8; 512], bx: i32, by: i32, bw: i32, bh: i32| {
                for dx in bx..bx + bw {
                    plot(screen, dx, by, false);
                    plot(screen, dx, by + bh - 1, false);
                }
                for dy in by..by + bh {
                    plot(screen, bx, dy, false);
                    plot(screen, bx + bw - 1, dy, false);
                }
            };
            box_at(screen, x + 6, y, 5, 6);
            if *log {
                box_at(screen, x + 6, y + 7, 5, 9);
                // Bottom edge has a centre gap in the recorded frame.
                screen[((y + 16) as usize) * 16 + (x + 8) as usize / 8] &= !(0x80 >> ((x + 8) % 8));
                for dx in [x + 5, x + 11] {
                    plot(screen, dx, y + 7, false);
                    plot(screen, dx, y + 15, false);
                }
            } else {
                for dx in x + 4..=x + 11 {
                    plot(screen, dx, y + 7, false);
                    plot(screen, dx, y + 15, false);
                }
                for (dx, dy) in [(5, 8), (11, 8), (6, 9), (7, 10), (8, 11), (7, 12), (6, 13), (5, 14), (11, 14)] {
                    plot(screen, x + dx, y + dy, false);
                }
            }
            // Argument (□)
            for (dx, dy) in [(20, 7), (19, 8), (18, 9), (18, 10), (18, 11), (18, 12), (18, 13), (19, 14), (20, 15),
                             (30, 7), (31, 8), (32, 9), (32, 10), (32, 11), (32, 12), (32, 13), (31, 14), (30, 15)] {
                plot(screen, x + dx, y + dy, false);
            }
            box_at(screen, x + 23, y + 7, 5, 9);
            // Bottom x=□
            for (dx, dy) in [(0, 18), (1, 18), (4, 18), (2, 19), (3, 19), (2, 20), (1, 21), (2, 21), (0, 22), (3, 22), (4, 22)] {
                plot(screen, x + dx, y + dy, false);
            }
            for dx in x + 6..=x + 10 {
                plot(screen, dx, y + 19, false);
                plot(screen, dx, y + 21, false);
            }
            box_at(screen, x + 12, y + 17, 5, 6);
        }
        LNode::Integral { integrand, lower, upper, span, limit_w, dx_gap, small } => {
            let axis = lay.axis;
            if cursor == Some(span.0) {
                claim_cursor(cursor_rect, (x - 1, y + axis - 4, 2, 9));
            }
            if cursor == Some(span.1) {
                claim_cursor(cursor_rect, (x + lay.w, y + axis - 4, 2, 9));
            }
            // Integral sign: hooks top and bottom, straight stem.
            plot(screen, x + 3, y + axis - 10, false);
            plot(screen, x + 2, y + axis - 9, false);
            plot(screen, x + 4, y + axis - 9, false);
            for dy in axis - 8..=axis + 7 {
                plot(screen, x + 2, y + dy, false);
            }
            plot(screen, x, y + axis + 7, false);
            plot(screen, x + 1, y + axis + 8, false);
            draw(upper, screen, x + 6, y + axis - 9, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            draw(lower, screen, x + 6, y + axis + 3, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            let integrand_x = 6 + limit_w + 2;
            draw(
                integrand,
                screen,
                x + integrand_x,
                y + axis - integrand.axis,
                cursor,
                cursor_exited,
                cursor_before,
                cursor_rect, blink_inverted, entry
            );
            // A cursor at the integrand's end is a solid bar over
            // the dx, not an inversion of it (recorded frame).
            if let Some(rect) = cursor_rect.as_mut() {
                if rect.0 == x + integrand_x + integrand.w && rect.3 >= 9 {
                    rect.4 = true;
                }
            }
            // Trailing dx at the baseline: full-height d, small
            // x. Inside a small slot both shrink to the 6-row
            // face (black-box integral in a fraction numerator).
            let dx_x = x + integrand_x + integrand.w + dx_gap;
            if *small {
                for (r, bits) in glyph6('d').iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, dx_x + col, y + axis - 3 + r as i32, false);
                        }
                    }
                }
                for (r, bits) in glyph6('x').iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, dx_x + 6 + col, y + axis - 3 + r as i32, false);
                        }
                    }
                }
            } else {
                for (r, bits) in [1, 1, 13, 19, 17, 17, 17, 19, 13].iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, dx_x + col, y + axis - 4 + r as i32, false);
                        }
                    }
                }
                for (r, bits) in [17, 17, 10, 4, 10, 17, 17].iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, dx_x + 6 + col, y + axis - 2 + r as i32, false);
                        }
                    }
                }
            }
        }
        LNode::Sigma { arg, lower, upper, span, left_w, sigma_x, upper_x, product } => {
            let axis = lay.axis;
            if cursor == Some(span.0) {
                claim_cursor(cursor_rect, (x - 1, y + axis - 4, 2, 9));
            }
            if cursor == Some(span.1) {
                claim_cursor(cursor_rect, (x + lay.w, y + axis - 4, 2, 9));
            }
            draw(upper, screen, x + upper_x, y + axis - 11, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            if *product {
                // ∏: top bar, two legs, split bottom bar
                // (ALPHA log-base template, measured).
                for dx in x + sigma_x + 1..=x + sigma_x + 7 {
                    plot(screen, dx, y + axis - 4, false);
                }
                for dy in -3..=3 {
                    plot(screen, x + sigma_x + 2, y + axis + dy, false);
                    plot(screen, x + sigma_x + 6, y + axis + dy, false);
                }
                for dx in [1, 2, 3, 5, 6, 7] {
                    plot(screen, x + sigma_x + dx, y + axis + 4, false);
                }
            } else {
                for dx in x + sigma_x..=x + sigma_x + 7 {
                    plot(screen, dx, y + axis - 4, false);
                    plot(screen, dx, y + axis + 4, false);
                }
                for (dx, dy) in [(1, -3), (7, -3), (2, -2), (3, -1), (4, 0), (3, 1), (2, 2), (1, 3), (7, 3)] {
                    plot(screen, x + sigma_x + dx, y + axis + dy, false);
                }
            }
            // Bottom x=lower, fixed at the left.
            for (dx, dy) in [(0, 7), (1, 7), (4, 7), (2, 8), (3, 8), (2, 9), (1, 10), (2, 10), (0, 11), (3, 11), (4, 11)] {
                plot(screen, x + dx, y + axis + dy, false);
            }
            for dx in x + 6..=x + 10 {
                plot(screen, dx, y + axis + 8, false);
                plot(screen, dx, y + axis + 10, false);
            }
            draw(lower, screen, x + 12, y + axis + 6, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
            // (argument): a tall argument (a fraction, a power)
            // gets tall brackets spanning it, the closing one
            // a dot closer than the one-line face.
            let paren_y = y + axis - 4;
            let tall = arg.h > 9;
            if tall {
                draw_bracket(screen, x + left_w + 1, y + axis - arg.axis, arg.h, true);
            } else {
                for (dx, dy) in [(2, 0), (1, 1), (0, 2), (0, 3), (0, 4), (0, 5), (0, 6), (1, 7), (2, 8)] {
                    plot(screen, x + left_w + 1 + dx, paren_y + dy, false);
                }
            }
            let arg_x = left_w + 6;
            if let LNode::Placeholder(_, pos) = arg.node {
                // Empty argument: box only, no solid cursor bar
                // (recorded empty Σ frame).
                for dx in x + arg_x..x + arg_x + 5 {
                    plot(screen, dx, paren_y, false);
                    plot(screen, dx, paren_y + 8, false);
                }
                for dy in paren_y..=paren_y + 8 {
                    plot(screen, x + arg_x, dy, false);
                    plot(screen, x + arg_x + 4, dy, false);
                }
                if cursor == Some(pos) {
                    claim_cursor(cursor_rect, (x + arg_x, paren_y, 0, 0));
                }
            } else {
                draw(arg, screen, x + arg_x, y + axis - arg.axis, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
                if let Some(rect) = cursor_rect.as_mut() {
                    if rect.0 == x + arg_x + arg.w && rect.3 >= 9 {
                        rect.4 = true;
                    }
                }
            }
            if tall {
                draw_bracket(screen, x + arg_x + arg.w + 1, y + axis - arg.axis, arg.h, false);
            } else {
                let close_x = arg_x + arg.w + 2;
                for (dx, dy) in [(0, 0), (1, 1), (2, 2), (2, 3), (2, 4), (2, 5), (2, 6), (1, 7), (0, 8)] {
                    plot(screen, x + close_x + dx, paren_y + dy, false);
                }
            }
        }
        LNode::Deriv { func, point, span } => {
            // Every row below is measured from the plain
            // axis-7 face; a tall function shifts the whole
            // template by the axis excess.
            let dy0 = lay.axis - 7;
            if cursor == Some(span.0) {
                claim_cursor(cursor_rect, (x - 1, y + 3 + dy0, 2, 9));
            }
            if cursor == Some(span.1) {
                claim_cursor(cursor_rect, (x + lay.w, y + 3 + dy0, 2, 9));
            }
            // d over dx, fraction bar between (measured faces).
            for (r, bits) in [1, 13, 19, 17, 17, 15].iter().enumerate() {
                for col in 0..5 {
                    if bits & (1 << (4 - col)) != 0 {
                        plot(screen, x + 4 + col, y + dy0 + r as i32, false);
                    }
                }
            }
            for dx in x..=x + 12 {
                plot(screen, dx, y + 7 + dy0, false);
            }
            plot(screen, x + 5, y + 9 + dy0, false);
            for (i, face) in [[13, 19, 17, 17, 15], [25, 6, 4, 12, 19]].iter().enumerate() {
                for (r, bits) in face.iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            plot(screen, x + 1 + i as i32 * 6 + col, y + 10 + dy0 + r as i32, false);
                        }
                    }
                }
            }
            let paren_top = lay.axis - func.axis;
            for dy in 0..func.h {
                let inset = if dy == 0 || dy == func.h - 1 {
                    2
                } else if dy == 1 || dy == func.h - 2 {
                    1
                } else {
                    0
                };
                plot(screen, x + 15 + inset, y + paren_top + dy, false);
            }
            // An Abs-ending function reserves trailing dots in
            // its width; the closing paren sits one dot into
            // them (black-box d/dx(Abs(2 / Abs(1/2) faces),
            // while the evaluation bar keeps the full width.
            let ends_abs = match &func.node {
                LNode::Abs { .. } => true,
                LNode::Row(children) => matches!(
                    children.last().map(|(c, _)| &c.node),
                    Some(LNode::Abs { .. })
                ),
                _ => false,
            };
            let effective_w = match func.node {
                LNode::Sup { .. } | LNode::Frac { .. } | LNode::Root { .. } => func.w + 1,
                _ if ends_abs => func.w + 1,
                _ => func.w + 2,
            };
            if let LNode::Placeholder(_, pos) = func.node {
                // Empty func box follows the slot size: full
                // 6x9 at top level, 5x6 inside a fraction
                // numerator (black-box deriv-in-numerator).
                let (bx, by, bw, bh) = if func.h <= 6 {
                    (x + 20, y + 4 + dy0, 5, 6)
                } else {
                    (x + 19, y + 3 + dy0, 6, 9)
                };
                for dx in bx..bx + bw {
                    plot(screen, dx, by, false);
                    plot(screen, dx, by + bh - 1, false);
                }
                for dy in by..by + bh {
                    plot(screen, bx, dy, false);
                    plot(screen, bx + bw - 1, dy, false);
                }
                if cursor == Some(pos) {
                    if func.h > 6 {
                        for dy in by..by + bh {
                            plot(screen, bx, dy, false);
                            plot(screen, bx + 1, dy, false);
                        }
                    }
                    claim_cursor(cursor_rect, (bx, by, 0, 0));
                }
            } else {
                draw(func, screen, x + 20, y + lay.axis - func.axis, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
                // Solid bar over the closing paren, as recorded.
                if let Some(rect) = cursor_rect.as_mut() {
                    if rect.0 == x + 20 + func.w && rect.3 >= 9 {
                        rect.4 = true;
                    }
                }
            }
            let close_x = 20 + effective_w;
            for dy in 0..func.h {
                let inset = if dy == 0 || dy == func.h - 1 {
                    0
                } else if dy == 1 || dy == func.h - 2 {
                    1
                } else {
                    2
                };
                plot(screen, x + close_x + inset, y + paren_top + dy, false);
            }
            let bar_x = 20 + func.w + 6;
            for dy in y + 3 + dy0..=y + 14 + dy0 {
                plot(screen, x + bar_x, dy, false);
            }
            for (r, bits) in [25, 6, 4, 12, 19].iter().enumerate() {
                for col in 0..5 {
                    if bits & (1 << (4 - col)) != 0 {
                        plot(screen, x + bar_x + 4 + col, y + 10 + dy0 + r as i32, false);
                    }
                }
            }
            for dx in x + bar_x + 10..=x + bar_x + 14 {
                plot(screen, dx, y + 11 + dy0, false);
                plot(screen, dx, y + 13 + dy0, false);
            }
            draw(point, screen, x + bar_x + 16, y + 9 + dy0, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
        }
        LNode::FracBox { span, small } => {
            // ALPHA+fraction template (recorded shift/029 frame):
            // division sign, stacked boxes, cursor after. In a
            // small slot it compresses to 6 rows (black-box
            // alpha-fraction in a fraction numerator): bar on
            // the axis row, dots two rows either side, box
            // edges at the top and axis rows.
            let (bar, dot, diag) = if *small { (3, 2, 1) } else { (4, 2, 1) };
            for dx in x..=x + 4 {
                plot(screen, dx, y + bar, false);
            }
            plot(screen, x + 2, y + bar - dot, false);
            plot(screen, x + 2, y + bar + dot, false);
            // The numerator box's top/bottom edges stop one dot
            // short of its right side: the corners are never lit
            // in any blink phase (recorded shift/029 frame).
            for dx in x + 6..=x + 9 {
                plot(screen, dx, y, false);
                plot(screen, dx, y + bar, false);
            }
            for dy in y..y + lay.h {
                plot(screen, x + 6, dy, false);
            }
            if *small {
                for dy in y + 1..y + lay.h {
                    plot(screen, x + 10, dy, false);
                }
                plot(screen, x + 8, y + bar + diag, false);
                plot(screen, x + 9, y + bar + diag + 1, false);
            } else {
                for dy in [y + 1, y + 2, y + 3, y + 8] {
                    plot(screen, x + 10, dy, false);
                }
                plot(screen, x + 8, y + 5, false);
                plot(screen, x + 9, y + 6, false);
                plot(screen, x + 9, y + 7, false);
            }
            if cursor == Some(span.0) {
                claim_cursor(cursor_rect, (x - 1, y, 2, lay.h));
            }
            if cursor == Some(span.1) {
                claim_cursor(cursor_rect, (x + 11, y, 2, lay.h));
            }
        }
        LNode::Overline(inner) => {
            // Overline spans the period digits plus two dots to
            // its left (the recurring mark's cell, measured on
            // the 0.3 recurring result).
            for bx in x..x + lay.w {
                plot(screen, bx, y, false);
            }
            draw(inner, screen, x + 1, y + 2, cursor, cursor_exited, cursor_before, cursor_rect, blink_inverted, entry);
        }
        LNode::Placeholder(size, pos) => {
            for bx in x..x + lay.w {
                plot(screen, bx, y, false);
                plot(screen, bx, y + lay.h - 1, false);
            }
            for by in y..y + lay.h {
                plot(screen, x, by, false);
                plot(screen, x + lay.w - 1, by, false);
            }
            if cursor == Some(*pos) {
                if *size == Size::Small {
                    // Canonical recorded phase: a cursor in a
                    // small 6-row slot is caught in its off blink
                    // phase, so only the placeholder box shows
                    // (recorded 10^□ / e^□ / engine-gaps/002). In
                    // the inverted phase the text cursor shows as
                    // the 2-wide bar over the box's left edge,
                    // exactly as the ROM toggles it.
                    if blink_inverted {
                        *cursor_rect = Some((x - 1, y, 2, lay.h, false));
                        return;
                    }
                } else if !blink_inverted {
                    // Full-height placeholder (Abs argument, `³`
                    // base, radicand): solid bar straddling the
                    // box's left edge, as recorded.
                    for by in y..y + lay.h {
                        plot(screen, x - 1, by, false);
                        plot(screen, x, by, false);
                    }
                }
                // The placeholder owns the cursor even when a
                // preceding operator cell claimed it first
                // (`+□/{1/2}`: no full-height cursor after `+`).
                *cursor_rect = Some((x, y, 0, 0, false));
            }
        }
    }
}

/// Curved bracket `h` tall in a 3px column; `left` bulges left.
fn draw_bracket(screen: &mut [u8; 512], x: i32, y: i32, h: i32, left: bool) {
    for row in 0..h {
        // Straight middle, curving in only at the last two
        // rows of each end (measured tall brackets).
        let inset = if row == 0 || row == h - 1 {
            2
        } else if row == 1 || row == h - 2 {
            1
        } else {
            0
        };
        let bx = if left { x + inset } else { x + 2 - inset };
        plot(screen, bx, y + row, false);
    }
}

/* ── Entry point ─────────────────────────────────────────────────────── */

/// Draw one decimal result line right-aligned with its top at
/// LCD row `y_top` (13 for the middle line of a two-line complex
/// result), with the result-line scientific form (`3.0×10^0`
/// compresses the ×10 mark and raises the exponent, black-box
/// S⇔D Sci face). Returns false when the text does not parse as
/// a one-line result or is wider than the LCD.
pub fn draw_result_line(screen: &mut [u8; 512], text: &str, y_top: i32) -> bool {
    let Some(ast) = parse_expr(text) else { return false };
    let lay = layout(&ast, Size::Full, true);
    if lay.h > 9 || lay.w > LCD_W - 1 {
        return false;
    }
    let mut none = None;
    draw(&lay, screen, LCD_W - lay.w, y_top - 1, None, &[], None,
        &mut none, false, false);
    true
}

/// Paint the expression (and result, when present) as MathIO templates.
/// Returns `false` without touching `screen` when the caller should use
/// the flat rendering instead: unparseable input, or a stacked height
/// that cannot fit the LCD.
pub fn try_render(
    screen: &mut [u8; 512],
    expr: &str,
    cursor: Option<usize>,
    cursor_exited: &[(usize, usize)],
    result: Option<(&str, bool)>,
) -> bool {
    try_render_recurring(screen, expr, cursor, cursor_exited, None, result, false, false, false)
}

/// TABLE f(X)=/g(X)= prompt face: Abs( is flat text there
/// (black-box), not the COMP bar template.
pub fn try_render_flat_abs(
    screen: &mut [u8; 512],
    expr: &str,
    cursor: Option<usize>,
) -> bool {
    try_render_recurring(screen, expr, cursor, &[], None, None, false, true, false)
}

/// CALC/SOLVE prompt input face: templates, flat slash.
pub fn try_render_prompt(
    screen: &mut [u8; 512],
    expr: &str,
    cursor: Option<usize>,
    cursor_exited: &[(usize, usize)],
    result: Option<(&str, bool)>,
) -> bool {
    try_render_inner(screen, expr, cursor, cursor_exited, None, result, false, true, false, false)
}

pub fn try_render_recurring(
    screen: &mut [u8; 512],
    expr: &str,
    cursor: Option<usize>,
    // Outer spans of templates exited at the cursor (see `draw`).
    cursor_exited: &[(usize, usize)],
    cursor_before: Option<(usize, i32, bool)>,
    result: Option<(&str, bool)>, // (text, is_exact)
    recurring_truncated: bool,
    flat_abs: bool,
    // Blink phase inverted from the recorded canonical phase:
    // the full-height cursor is in its off phase and a small
    // (6-row) slot cursor — fraction numerator/denominator,
    // exponent — is in its on phase and shows.
    blink_inverted: bool,
) -> bool {
    try_render_inner(
        screen, expr, cursor, cursor_exited, cursor_before, result,
        recurring_truncated, false, flat_abs, blink_inverted,
    )
}

fn try_render_inner(
    screen: &mut [u8; 512],
    expr: &str,
    cursor: Option<usize>,
    cursor_exited: &[(usize, usize)],
    cursor_before: Option<(usize, i32, bool)>,
    result: Option<(&str, bool)>,
    recurring_truncated: bool,
    prompt: bool,
    flat_abs: bool,
    blink_inverted: bool,
) -> bool {
    let parsed = if prompt {
        parse_expr_prompt(expr)
    } else {
        parse_expr_entry_flat_abs(expr, flat_abs)
    };
    let Some(expr_ast) = parsed else {
        return false;
    };
    let expr_lay = layout(&expr_ast, Size::Full, false);
    let result_lay = match result {
        Some((text, exact)) => {
            let ast = if exact {
                parse_exact_recurring(text, recurring_truncated)
            } else {
                parse_expr(text)
            };
            match ast {
                Some(ast) => Some(layout(&ast, Size::Full, true)),
                None => return false,
            }
        }
        None => None,
    };

    let (mut expr_y, result_y) = match &result_lay {
        Some(r) => {
            let result_y = LCD_H - r.h;
            // A tall entry may run beside the result when their
            // columns do not meet (nested fraction arith/021).
            let beside = 1 + expr_lay.w <= LCD_W - r.w;
            // A taller-than-LCD entry beside its result keeps
            // the bottom-aligned scroll window it had while
            // editing (black-box triple nesting + result).
            let expr_y = if beside && expr_lay.h > LCD_H {
                LCD_H - expr_lay.h
            } else if 1 + expr_lay.h < result_y || beside {
                // A tall entry over a tall result shifts up one
                // row, leaving a blank row between them, when
                // their columns meet (41/152+263/41i exact result
                // under the same tall entry, black-box); beside
                // results keep the usual top row.
                1
            } else {
                0
            };
            if expr_y + expr_lay.h > result_y && !beside {
                return false;
            }
            (expr_y, result_y)
        }
        // Taller than the LCD (triple nesting, h=33): the device
        // scrolls/clips vertically instead of falling back to
        // flat text (black-box). expr_y is clamped below once
        // the cursor row is known.
        None => (1, 0),
    };

    // First pass on a scratch frame to locate the cursor, so a wider
    // than-LCD expression scrolls to keep the cursor visible.
    let mut scratch = [0u8; 512];
    let mut cursor_rect = None;
    draw(&expr_lay, &mut scratch, 0, expr_y, cursor, cursor_exited, cursor_before, &mut cursor_rect, blink_inverted, true);
    if result_lay.is_none() && expr_lay.h > LCD_H {
        // Cursor in the lower half: bottom-aligned window
        // (black-box triple nesting while filling the lowest
        // slot); upper half keeps the top-aligned window.
        if let Some((_, cy, _, ch, _)) = cursor_rect {
            if cy + ch / 2 > LCD_H / 2 {
                expr_y = LCD_H - expr_lay.h;
            } else {
                let overflow = cy + ch - LCD_H;
                if overflow > 0 {
                    expr_y = (expr_y - overflow).max(LCD_H - expr_lay.h);
                }
            }
        }
    }
    let expr_x = if expr_lay.w == 91
        && cursor_rect.is_some_and(|(cx, _, cw, _, _)| cx + cw >= 92)
    {
        // 15 small digits: the device scrolls two dots left
        // with a scroll-left triangle (black-box).
        -1
    } else if let Some((cx, _, _, _, _)) = cursor_rect {
        // Wide entry (>15 digits and the like) scrolls
        // (black-box): the head window shows while the cursor
        // fits, then the window steps left.
        // The window steps in 8-dot columns (black-box wide
        // digit entry: offsets 1, -7, -15, -23, -23, -31 for
        // 15..20 digits typed): scroll just enough that the
        // cursor bar ends by x=91 at the entry end, or the
        // cursor cell ends by x=84 with content (and the
        // scroll-right triangle) after it.
        let limit = if cx >= expr_lay.w { 91 } else { 84 };
        if cx + 1 <= limit {
            1
        } else {
            1 - 8 * ((cx + 1 - limit + 7) / 8)
        }
    } else {
        1 // result/history: show the head of the entry (arith/019)
    };

    let mut cursor_rect = None;
    if expr.is_empty() {
        // Empty entry: just the insertion cursor, no placeholder box.
        if cursor.is_some() {
            cursor_rect = Some((0, expr_y, 2, 9, false));
        }
    } else {
        draw(&expr_lay, screen, expr_x, expr_y, cursor, cursor_exited, cursor_before, &mut cursor_rect, blink_inverted, true);
        if expr_x < 0 && cursor.is_some() {
            // Scrolled left: clear the first columns and draw
            // the scroll-left outline triangle on the axis row.
            let axis_y = expr_y + expr_lay.axis;
            for py in axis_y - 3..=axis_y + 3 {
                for px in 0..6 {
                    if (0..LCD_H).contains(&py) {
                        screen[(py as usize + 1) * 16 + px as usize / 8] &=
                            !(0x80u8 >> (px % 8));
                    }
                }
            }
            for (i, reach) in [0, 1, 2, 3, 2, 1, 0].iter().enumerate() {
                plot(screen, 4, axis_y - 3 + i as i32, false);
                plot(screen, 4 - reach, axis_y - 3 + i as i32, false);
            }
            // The bar resumes right of the triangle.
            for px in 6..LCD_W {
                if (0..LCD_H).contains(&axis_y)
                    && screen[(axis_y as usize + 1) * 16 + px as usize / 8]
                        & (0x80u8 >> (px % 8))
                        != 0
                {
                    break;
                }
                plot(screen, px, axis_y, false);
                if px > 12 {
                    break;
                }
            }
        }
        if (expr_lay.w > LCD_W - 1 && cursor.is_none() && result_lay.is_some())
            || (cursor.is_some() && expr_x + expr_lay.w > 96)
        {
            // A wide entry beside its result truncates before the
            // last cell column, with a scroll-right outline
            // triangle in its place (arith/019).
            for py in expr_y..expr_y + expr_lay.h {
                for px in 91..LCD_W {
                    if (0..LCD_H).contains(&py) {
                        screen[(py as usize + 1) * 16 + px as usize / 8] &=
                            !(0x80u8 >> (px % 8));
                    }
                }
            }
            for (i, reach) in [0, 1, 2, 3, 2, 1, 0].iter().enumerate() {
                if cursor.is_some() {
                    // Editing: a filled scroll-right triangle, and
                    // only once content runs past the last column
                    // (a partly visible final digit shows instead,
                    // black-box wide entry).
                    for px in 92..=92 + reach {
                        plot(screen, px, expr_y + 1 + i as i32, false);
                    }
                } else {
                    plot(screen, 92, expr_y + 1 + i as i32, false);
                    plot(screen, 92 + reach, expr_y + 1 + i as i32, false);
                }
            }
        }
    }
    if let Some(r) = &result_lay {
        let mut none = None;
        // Right alignment covers every recorded recurring face:
        // short and exact-fit periods end at the right edge, and a
        // truncated period's extended overline makes its layout
        // 95 dots wide, anchoring it at x=1 (50/127 face).
        // A result wider than the LCD shows its head with a
        // filled scroll-right triangle in the last cell
        // (11000000+2000000▶, r=5,θ=53.130102▶ measured), never
        // its clipped tail.
        let wide_result = r.w > LCD_W - 1 && !recurring_truncated;
        let result_x = if wide_result { 1 } else { LCD_W - r.w };
        draw(r, screen, result_x, result_y, None, &[], None, &mut none, blink_inverted, false);
        if wide_result {
            for py in result_y..result_y + r.h {
                for px in 90..LCD_W {
                    if (0..LCD_H).contains(&py) {
                        screen[(py as usize + 1) * 16 + px as usize / 8] &=
                            !(0x80u8 >> (px % 8));
                    }
                }
            }
            let tri_y = result_y + r.h - 8;
            for (i, reach) in [0, 1, 2, 3, 2, 1, 0].iter().enumerate() {
                for px in 92..=92 + reach {
                    plot(screen, px, tri_y + i as i32, false);
                }
            }
        }
        if recurring_truncated {
            // The cut period ends in a filled scroll-right
            // triangle, not a partial digit: columns 90..95 of
            // the digit rows clear (clipping the last shown
            // digit's right column), then the triangle draws at
            // x=92..95 (recorded 50/127, 1/17, 1/31 faces).
            for py in result_y + 2..=result_y + 9 {
                for px in 90..LCD_W {
                    screen[(py as usize + 1) * 16 + px as usize / 8] &=
                        !(0x80u8 >> (px % 8));
                }
            }
            for (i, reach) in [0, 1, 2, 3, 2, 1, 0].iter().enumerate() {
                for px in 92..=92 + reach {
                    plot(screen, px, result_y + 3 + i as i32, false);
                }
            }
        }
    }
    if let Some((cx, cy, cw, ch, solid)) = cursor_rect {
        // Blink phase of the recorded frames: a full-height
        // (9-row) cursor is drawn and a cursor in a small 6-row
        // slot (exponent, fraction numerator/denominator) is in
        // its off phase (recorded cmplx/016 `1+i^2` and 10^□ /
        // e^□ frames). Half a blink period later the phases swap:
        // the small text cursor shows inside the fraction and
        // the full-height cursor is off — the ROM toggles the
        // cursor every 20k instructions (black-box measured).
        if (ch >= 9) != blink_inverted {
            // Solid, not inverted: recorded CALC-prompt and
            // solve-result edit cursors overlap the next glyph
            // without clearing its dots.
            let _ = solid;
            for py in cy..cy + ch {
                for px in cx..cx + cw {
                    plot(screen, px, py, false);
                }
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lay(s: &str) -> Layout {
        layout(&parse_expr(s).unwrap(), Size::Full, false)
    }
    fn frame(expr: &str, cursor: Option<usize>, result: Option<(&str, bool)>) -> [u8; 512] {
        let mut screen = [0u8; 512];
        assert!(
            try_render(&mut screen, expr, cursor, &[], result),
            "render {expr}"
        );
        screen
    }
    fn px(screen: &[u8; 512], x: i32, y: i32) -> bool {
        screen[(y as usize + 1) * 16 + x as usize / 8] & (0x80 >> (x % 8)) != 0
    }
    fn dump(screen: &[u8; 512]) -> String {
        (0..LCD_H)
            .map(|y| {
                (0..LCD_W)
                    .map(|x| if px(screen, x, y) { '#' } else { '.' })
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn fraction_stacks_with_bar() {
        let l = lay("1/2");
        assert_eq!((l.h, l.axis), (15, 7));
        let s = frame("1/2+1/3", None, Some(("5/6", true)));
        // Fraction bars: contiguous horizontal runs on the axis rows.
        let bar = |y: i32| (0..LCD_W).filter(|&x| px(&s, x, y)).count();
        assert!(bar(8) >= 10, "expr bars at y=8:\n{}", dump(&s));
        assert!(bar(23) >= 4, "result bar at y=23:\n{}", dump(&s));
    }

    #[test]
    fn division_sign_stays_inline() {
        assert_eq!(lay("1÷2").h, 9);
        assert_eq!(lay("1/2").h, 15);
    }

    #[test]
    fn denominator_takes_implicit_factors() {
        // 6/2(1+2) evaluates as 6/(2(1+2)); the denominator must show it.
        let l = lay("6/2(1+2)");
        assert!(l.w > lay("6/2").w + 10, "w={}", l.w);
        // …but an explicit × stays outside: (1/2)×3.
        assert_eq!(lay("1/2×3").h, 15);
    }

    #[test]
    fn root_has_vinculum_over_radicand() {
        let l = lay("√(12)");
        assert_eq!(l.h, 11);
        let s = frame("√(12)", None, None);
        // Overline row y=1 (expr starts at y=1) spans the radicand.
        let run = (0..LCD_W).filter(|&x| px(&s, x, 1)).count();
        assert!(run >= 12, "vinculum:\n{}", dump(&s));
        // Cube root carries its index and is wider.
        assert!(lay("∛(8)").w > lay("√(8)").w);
        // Exact form without parentheses.
        assert_eq!(lay("2√3").h, 11);
    }

    #[test]
    fn power_raises_small_exponent() {
        let l = lay("2^10");
        assert_eq!(l.h, 11);
        let s = frame("2^10", None, None);
        // Exponent pixels sit above the base's top row.
        assert!(
            (0..LCD_W).any(|x| px(&s, x, 1)),
            "raised exponent:\n{}",
            dump(&s)
        );
        assert_eq!(lay("X²").h, 11);
        assert_eq!(lay("2^-1").h, 11);
        // Fraction inside the exponent box.
        assert!(lay("2^(1/3)").h > lay("2^3").h);
        // Scientific result form.
        assert_eq!(lay("1.5×10^-5").h, 9);
    }

    #[test]
    fn nesting_and_templates() {
        // Root of a fraction, fraction with a root numerator.
        assert_eq!(lay("√(1/2)").h, 17);
        assert_eq!(lay("√3/2").h, 17);
        // Tall parentheses around a fraction.
        assert_eq!(lay("(1/2)").h, 15);
        assert_eq!(lay("sin(1/2)").h, 15);
        // Mixed fraction template and log base subscript.
        assert_eq!(lay("1⌊1/2").h, 15);
        assert!(lay("log_[2](8)").h > 9);
        // Inverse trig superscript.
        assert_eq!(lay("sin⁻¹(1/2)").h, 15);
    }

    #[test]
    fn exact_result_splits_at_last_slash() {
        let ast = parse_exact("1+√5/2").unwrap();
        let l = layout(&ast, Size::Full, false);
        // Whole `1+√5` is the numerator: taller and wider than 1+(√5/2).
        assert_eq!(l.h, 17);
        let mixed = layout(&parse_exact("1 1/2").unwrap(), Size::Full, false);
        assert_eq!(mixed.h, 15);
        let pi = layout(&parse_exact("2π/3").unwrap(), Size::Full, false);
        assert_eq!(pi.h, 15);
    }

    #[test]
    fn empty_slots_show_placeholders() {
        for expr in ["√(", "2^", "1/", "(", "1+", ""] {
            let s = frame(expr, Some(expr.len()), None);
            assert!(s.iter().any(|b| *b != 0), "placeholder for {expr:?}");
        }
        // Hollow box: corners set, centre clear (no cursor claim here
        // because the cursor sits at the end of `√(`… inside the slot,
        // so check the no-cursor frame).
        let s = frame("√(", None, None);
        assert!(
            px(&s, 6, 3) && px(&s, 10, 3),
            "placeholder top:\n{}",
            dump(&s)
        );
        assert!(!px(&s, 8, 6), "placeholder centre hollow:\n{}", dump(&s));
    }

    #[test]
    fn structural_group_draws_no_brackets() {
        // arith/021: a sum captured by the denominator box is
        // structural grouping — no bracket glyphs, the nested
        // fraction alone. A typed parenthesis in the same slot
        // does draw, so it is wider.
        let grouped = format!("1/{GROUP_OPEN}2+1/3{GROUP_CLOSE}");
        assert_eq!(lay(&grouped).w, 21);
        assert!(lay("1/(2+1/3)").w >= lay(&grouped).w + 10);
        // Same in the exponent box: structural unwraps, typed draws.
        let exp = format!("2^{GROUP_OPEN}3+4{GROUP_CLOSE}");
        assert!(lay("2^(3+4)").w > lay(&exp).w);
    }

    #[test]
    fn slot_templates_shrink_and_alpha_advances_eleven() {
        // Black-box: ALPHA-fraction advance is 11 (a following
        // digit starts two dots earlier than the old 13 width),
        // and in a fraction numerator it compresses to 6 rows,
        // so the whole fraction is 6+3+6 tall, not 9+3+6.
        assert_eq!(lay(&format!("{ALPHA_FRAC}1")).w, 17);
        assert_eq!(lay(&format!("{ALPHA_FRAC}/")).h, 15);
        // Integral/derivative arguments follow the slot size:
        // a filled integrand in a numerator is the 6-row face.
        let num = lay("∫(1,,)/");
        assert_eq!(num.h, 28);
    }

    #[test]
    fn empty_small_slot_cursor_is_canonical_off_phase() {
        // engine-gaps/002 canonical phase: `1+2^` placeholder box
        // at x=19..23, y=1..6 (LCD); the small-slot cursor is in
        // its off blink phase, so no bar left of the box.
        let s = frame("1+2^", Some(4), None);
        for y in 1..=6 {
            assert!(!px(&s, 18, y), "no cursor bar y={y}:\n{}", dump(&s));
            assert!(px(&s, 19, y) && px(&s, 23, y), "box edge y={y}");
        }
        assert!(!px(&s, 20, 3), "box interior hollow:\n{}", dump(&s));
    }

    #[test]
    fn fraction_cursor_blinks_in_inverted_phase() {
        // Black-box ROM: after fraction key + 1, the numerator
        // text cursor is the 2x6 bar at x=7..8, y=1..6, toggling
        // every 20k instructions. Canonical phase: off. Inverted
        // phase: on. Denominator likewise at its slot.
        let mut on = [0u8; 512];
        assert!(try_render_recurring(
            &mut on, "1/", Some(1), &[], None, None, false, false, true
        ));
        for y in 1..=6 {
            assert!(px(&on, 7, y) && px(&on, 8, y), "num cursor y={y}:\n{}", dump(&on));
        }
        let off = frame("1/", Some(1), None);
        for y in 1..=6 {
            assert!(!px(&off, 7, y) && !px(&off, 8, y), "off phase y={y}");
        }
        // Full-height cursor swaps the other way.
        let mut full_off = [0u8; 512];
        assert!(try_render_recurring(
            &mut full_off, "12", Some(1), &[], None, None, false, false, true
        ));
        assert!(!px(&full_off, 6, 1) && !px(&full_off, 6, 9));
    }

    #[test]
    fn cursor_is_inverted_cell() {
        let with = frame("12", Some(1), None);
        let without = frame("12", None, None);
        assert_ne!(with, without);
        // Cursor before the `2` is the 2-wide bar at x=6..7.
        assert!(px(&with, 6, 1) && px(&with, 6, 9));
        assert!(!px(&without, 6, 1) && !px(&without, 6, 9));
    }

    #[test]
    fn overflow_falls_back() {
        // Fraction of a fraction of a fraction: taller than the
        // LCD, so it scrolls/clips vertically like the device
        // instead of falling back to flat text.
        let mut s = [0u8; 512];
        assert!(try_render(
            &mut s,
            "1/(2/(3/4))",
            Some(11),
            &[],
            None
        ));
        assert!(s.iter().any(|b| *b != 0));
        // A lone `)` is a full-size glyph, not leftover junk
        // (black-box round 8); a stray `]` still falls back.
        assert!(try_render(&mut s, "1+)", None, &[], None));
        assert!(!try_render(&mut s, "1+]", None, &[], None));
    }

    #[test]
    fn wide_expression_scrolls_to_cursor() {
        let expr = "12345678901234567890/2";
        let s = frame(expr, Some(expr.len()), None);
        // Denominator/cursor end is visible: pixels in the right half.
        assert!((48..LCD_W).any(|x| (0..LCD_H).any(|y| px(&s, x, y))));
    }

    /// Visual check: `MATHIO_DUMP=1 cargo test dump_samples -- --nocapture`
    #[test]
    fn dump_samples() {
        if std::env::var("MATHIO_DUMP").is_err() {
            return;
        }
        for (expr, result) in [
            ("1/2+1/3", Some(("5/6", true))),
            ("√(12)+2^10", Some(("3.464101615", false))),
            ("(1+√5)/2", Some(("1+√5/2", true))),
            ("sin(30)+∛(8)", None),
            ("2^(1/3)", None),
            ("1⌊1/2+log_[2](8)", None),
            ("√(", Some(("0", false))),
            ("6/2(1+2)", Some(("1", false))),
        ] {
            let s = frame(expr, Some(expr.len()), result);
            println!("== {expr} -> {result:?}\n{}", dump(&s));
        }
    }
    #[test]
    fn template_slots_report_boxes() {
        let slots = template_slots("1/2^3");
        let den = slots.iter().find(|s| s.kind == SlotKind::FracDen).unwrap();
        assert_eq!((den.start, den.end, den.outer_start, den.outer_end), (2, 5, 0, 5));
        let exp = slots.iter().find(|s| s.kind == SlotKind::Exponent).unwrap();
        assert_eq!((exp.start, exp.end, exp.outer_start, exp.outer_end, exp.op), (4, 5, 2, 5, Some(3)));
        // Empty boxes are slots too; fixed postfixes are not.
        let slots = template_slots("log_[");
        assert_eq!(slots.len(), 1);
        assert_eq!(slots[0].kind, SlotKind::LogBase);
        assert_eq!((slots[0].start, slots[0].end), (5, 5));
        assert!(template_slots("3²").is_empty());
        assert!(template_slots("1+)").is_empty());
    }

    #[test]
    fn exited_template_cursor_sits_at_baseline() {
        // Cursor inside the denominator inverts the denominator cell;
        // after exiting the fraction it inverts a baseline cell to
        // the right of the fraction instead.
        let inside = frame("1/2", Some(3), None);
        let mut screen = [0u8; 512];
        assert!(try_render(&mut screen, "1/2", Some(3), &[(0, 3)], None));
        assert_ne!(inside, screen);
        // Fraction bar spans x=1..7; the exited cursor bar sits
        // just right of it at baseline height.
        assert!(px(&screen, 8, 4), "baseline cursor:\n{}", dump(&screen));
    }
}
