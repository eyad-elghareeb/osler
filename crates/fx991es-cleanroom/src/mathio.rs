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

use crate::font::{glyph, glyph_small};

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
    },
    Placeholder(usize),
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
}

const FUNCTIONS: &[&str] = &[
    "sin", "cos", "tan", "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "log", "ln", "Abs",
    "GCD", "LCM", "Pol", "Rec", "RanInt#", "Intg", "Int", "Rnd", "arg", "Conjg",
];
/// Longest-first names the editor can insert; anything else alphabetic is
/// a single-letter variable, so `XY` stays two variables.
const NAMES: &[&str] = &[
    "PreAns", "RanInt#", "sin⁻¹", "cos⁻¹", "tan⁻¹", "asinh", "acosh", "atanh", "sinh", "cosh",
    "tanh", "Conjg", "Intg", "sin", "cos", "tan", "log", "Abs", "GCD", "LCM", "Pol", "Rec", "Ran#",
    "Int", "Rnd", "Ans", "nCr", "nPr", "hyp", "arg", "ln",
];

impl Parser {
    fn new(s: &str) -> Self {
        Self {
            chars: s.char_indices().collect(),
            pos: 0,
            end: s.len(),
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
                Some(c @ ('=' | '<' | '>')) => {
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
        }
        items.push(self.parse_term());
        loop {
            self.skip_spaces();
            match self.peek() {
                Some(c @ ('+' | '-' | '−')) => {
                    let (b, _) = self.bump().unwrap();
                    items.push(Ast::Text(c.to_string(), (b, b + c.len_utf8())));
                    items.push(self.parse_term());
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
            match self.peek() {
                Some(c @ ('×' | '÷' | '*' | '∠' | ':')) => {
                    let (b, _) = self.bump().unwrap();
                    let right = self.parse_implicit();
                    left = row(vec![
                        left,
                        Ast::Text(c.to_string(), (b, b + c.len_utf8())),
                        right,
                    ]);
                }
                Some('/') => {
                    let (b, _) = self.bump().unwrap();
                    let den = self.parse_implicit();
                    left = Ast::Frac {
                        num: Box::new(left),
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
                    let name = if self.chars[self.pos - 2].1 == 'C' {
                        "nCr"
                    } else {
                        "nPr"
                    };
                    let right = self.parse_implicit();
                    left = row(vec![
                        left,
                        Ast::Text(name.into(), (start, start + 3)),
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
        let num = self.parse_implicit();
        let mut ops = vec![op];
        let den = if let Some(b) = self.eat('/') {
            ops.push(b);
            self.parse_implicit()
        } else {
            self.placeholder()
        };
        row(vec![
            whole,
            Ast::Frac {
                num: Box::new(num),
                den: Box::new(den),
                ops,
            },
        ])
    }

    fn starts_atom(&self) -> bool {
        match self.peek() {
            Some(c) => {
                c.is_ascii_digit()
                    || c == '.'
                    || matches!(c, '(' | '√' | '∛' | '∫' | 'Σ' | '∏')
                    || c.is_alphabetic()
                    || matches!(c, 'π' | 'θ' | 'Δ' | 'µ')
            }
            None => false,
        }
    }

    fn parse_implicit(&mut self) -> Ast {
        self.skip_spaces();
        if !self.starts_atom() || self.at_name("nCr") || self.at_name("nPr") {
            return self.placeholder();
        }
        let mut items = vec![self.parse_unary()];
        loop {
            self.skip_spaces();
            if !self.starts_atom() || self.at_name("nCr") || self.at_name("nPr") {
                break;
            }
            items.push(self.parse_unary());
        }
        row(items)
    }

    fn parse_unary(&mut self) -> Ast {
        self.skip_spaces();
        if let Some(c @ ('-' | '−' | '+')) = self.peek() {
            let (b, _) = self.bump().unwrap();
            let inner = self.parse_unary();
            return row(vec![Ast::Text(c.to_string(), (b, b + c.len_utf8())), inner]);
        }
        self.parse_power()
    }

    fn parse_power(&mut self) -> Ast {
        let base = self.parse_postfix();
        self.skip_spaces();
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
        if self.peek() == Some('(') {
            // `2^(1/3)`: the exponent box holds the fraction, no parens.
            self.bump();
            let inner = self.parse_args();
            self.eat(')');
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
                Some(c @ ('!' | '%' | '°' | '\'' | '"')) => {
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
    fn parse_args(&mut self) -> Ast {
        self.skip_spaces();
        if matches!(self.peek(), None | Some(')')) {
            return self.placeholder();
        }
        let mut items = vec![self.parse_equation()];
        loop {
            self.skip_spaces();
            if let Some(b) = self.eat(',') {
                items.push(Ast::Text(",".into(), (b, b + 1)));
                items.push(self.parse_equation());
            } else {
                break;
            }
        }
        row(items)
    }

    fn parse_paren(&mut self) -> Ast {
        let (open, _) = self.bump().unwrap(); // '('
        let body = self.parse_args();
        self.skip_spaces();
        let close = self.eat(')');
        Ast::Paren {
            body: Box::new(body),
            open,
            close,
        }
    }

    fn parse_atom(&mut self) -> Ast {
        self.skip_spaces();
        let Some((b, c)) = self.chars.get(self.pos).copied() else {
            return self.placeholder();
        };
        // Calculus derivative template: keep `d/dx` together instead of
        // reading it as the fraction d/(dx(…)).
        if self.rest_starts("d/dx(") {
            for _ in 0..4 {
                self.bump();
            }
            let paren = self.parse_paren();
            return row(vec![Ast::Text("d/dx".into(), (b, b + 4)), paren]);
        }
        match c {
            c if c.is_ascii_digit() || c == '.' => {
                let start = b;
                let mut text = String::new();
                let mut end = b;
                while let Some((bb, d)) = self.chars.get(self.pos).copied() {
                    if d.is_ascii_digit() || d == '.' {
                        text.push(d);
                        end = bb + 1;
                        self.pos += 1;
                    } else {
                        break;
                    }
                }
                Ast::Text(text, (start, end))
            }
            '(' => self.parse_paren(),
            '√' | '∛' => {
                self.bump();
                let index =
                    (c == '∛').then(|| Box::new(Ast::Text("3".into(), (b, b + c.len_utf8()))));
                self.skip_spaces();
                let mut close = None;
                let body = if self.peek() == Some('(') {
                    self.bump();
                    let inner = self.parse_args();
                    self.skip_spaces();
                    close = self.eat(')');
                    inner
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
                self.bump();
                let sym = Ast::Text(c.to_string(), (b, b + c.len_utf8()));
                self.skip_spaces();
                if self.peek() == Some('(') {
                    row(vec![sym, self.parse_paren()])
                } else {
                    sym
                }
            }
            c if c.is_alphabetic() || matches!(c, 'π' | 'θ' | 'Δ' | 'µ') => self.parse_ident(),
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
        // `sin⁻¹(` renders as sin with a superscript -1.
        let base_ast = if let Some(base) = name.strip_suffix("⁻¹") {
            let split = start + base.len();
            Ast::Sup {
                base: Box::new(Ast::Text(base.into(), (start, split))),
                exp: Box::new(Ast::Text("-1".into(), (split, end))),
                op: None,
            }
        } else {
            Ast::Text(name.clone(), (start, end))
        };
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
                return row(vec![with_sub, self.parse_paren()]);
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

/// Parse an exact result string from `Exact::display`. Those are not
/// typed expressions: `1+√5/2` means (1+√5)/2 and `1 1/2` is a mixed
/// number, so split at the last top-level `/` (and the mixed space)
/// before handing the pieces to the expression parser.
fn parse_exact(s: &str) -> Option<Ast> {
    if let Some((whole, rest)) = s.split_once(' ') {
        let whole = parse_expr(whole)?;
        let frac = parse_exact(rest)?;
        return Some(row(vec![whole, frac]));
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
            let num = parse_expr(&s[..i])?;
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
        Ast::Root { body, op, close, .. } => {
            (*op, close.map_or(ast_span(body).1, |c| c + 1))
        }
        Ast::Sup { base, exp, .. } => (ast_span(base).0, ast_span(exp).1),
        Ast::Sub { base, sub, close } => {
            (ast_span(base).0, close.map_or(ast_span(sub).1, |c| c + 1))
        }
        Ast::Paren { body, open, close } => {
            (*open, close.map_or(ast_span(body).1, |c| c + 1))
        }
        Ast::Placeholder(pos) => (*pos, *pos),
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
        Ast::Paren { body, open, close } => {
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
    if let Some(ast) = parse_expr(expr) {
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
        match self {
            Size::Full => 6,
            Size::Small => 4,
        }
    }
    fn glyph_w(self) -> i32 {
        match self {
            Size::Full => 5,
            Size::Small => 3,
        }
    }
    fn h(self) -> i32 {
        match self {
            Size::Full => 7,
            Size::Small => 5,
        }
    }
    fn axis(self) -> i32 {
        match self {
            Size::Full => 3,
            Size::Small => 2,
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
    },
    Paren {
        body: Box<Layout>,
        closed: bool,
        open: usize,
        close: Option<usize>,
    },
    Placeholder(Size, usize),
}

fn layout(ast: &Ast, size: Size) -> Layout {
    match ast {
        Ast::Text(text, span) => {
            let n = text.chars().count() as i32;
            Layout {
                w: if n == 0 { 0 } else { n * size.adv() - 1 },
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
                let child = layout(item, size);
                // Function name hugs its parenthesis: `sin(`, not `sin (`.
                let gap = if i == 0 {
                    0
                } else if matches!(item, Ast::Paren { .. })
                    && matches!(&items[i - 1], Ast::Text(t, _) if t.chars().last().is_some_and(|c| c.is_alphabetic()))
                {
                    0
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
            let num = layout(num, Size::Small);
            let den = layout(den, Size::Small);
            let w = num.w.max(den.w) + 2;
            let axis = num.h;
            let h = num.h + 1 + den.h;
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
        Ast::Root { index, body, op, .. } => {
            let body = layout(body, size);
            let index = index.as_ref().map(|i| Box::new(layout(i, Size::Small)));
            let sign_w = if index.is_some() { 8 } else { 6 };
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
            let span = (ast_span(base).0, ast_span(exp).1);
            let base = layout(base, size);
            let exp = layout(exp, Size::Small);
            // Exponent bottom sits on the base axis; the base shifts down
            // just enough that the exponent clears the top.
            let shift = (exp.h - 1 - base.axis).max(0);
            Layout {
                w: base.w + 1 + exp.w,
                h: shift + base.h,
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
            let base = layout(base, size);
            let sub = layout(sub, Size::Small);
            Layout {
                w: base.w + 1 + sub.w,
                h: base.h.max(base.axis + 1 + sub.h),
                axis: base.axis,
                node: LNode::Sub {
                    base: Box::new(base),
                    sub: Box::new(sub),
                },
            }
        }
        Ast::Paren { body, open, close } => {
            let body = layout(body, size);
            Layout {
                w: body.w + 3 + if close.is_some() { 3 } else { 0 },
                h: body.h,
                axis: body.axis,
                node: LNode::Paren {
                    body: Box::new(body),
                    closed: close.is_some(),
                    open: *open,
                    close: *close,
                },
            }
        }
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

type Rect = (i32, i32, i32, i32); // x, y, w, h

fn claim_cursor(slot: &mut Option<Rect>, rect: Rect) {
    if slot.is_none() {
        *slot = Some(rect);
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
    cursor_rect: &mut Option<Rect>,
) {
    match &lay.node {
        LNode::Text(text, size, span) => {
            for (i, c) in text.chars().enumerate() {
                let cx = x + i as i32 * size.adv();
                match size {
                    Size::Full => {
                        for (r, bits) in glyph(c).iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(screen, cx + col, y + r as i32, false);
                                }
                            }
                        }
                    }
                    Size::Small => {
                        for (r, bits) in glyph_small(c).iter().enumerate() {
                            for col in 0..3 {
                                if bits & (1 << (2 - col)) != 0 {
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
                        (x + idx * size.adv(), y, size.glyph_w(), size.h()),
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
                    cursor_rect,
                );
                cx += child.w;
            }
        }
        LNode::Frac { num, den, ops, span } => {
            if cursor == Some(span.1) && cursor_exited.contains(span) {
                claim_cursor(cursor_rect, (x + lay.w + 1, y + lay.axis - 3, 5, 7));
            }
            let bar_y = y + lay.axis;
            for bx in x..x + lay.w {
                plot(screen, bx, bar_y, false);
            }
            draw(num, screen, x + (lay.w - num.w) / 2, y, cursor, cursor_exited, cursor_rect);
            draw(
                den,
                screen,
                x + (lay.w - den.w) / 2,
                bar_y + 1,
                cursor,
                cursor_exited,
                cursor_rect,
            );
            if let Some(cur) = cursor {
                if ops.contains(&cur) {
                    claim_cursor(cursor_rect, (x + lay.w / 2 - 1, bar_y, 3, 1));
                }
            }
        }
        LNode::Root {
            index,
            body,
            sign_w,
            op,
        } => {
            let bottom = y + lay.h - 1;
            let vertex_x = x + if index.is_some() { 3 } else { 2 };
            let junction_x = x + sign_w - 1;
            // Left tick down to the vertex, then the long diagonal up to
            // the vinculum, which runs over the radicand with a hook.
            line(screen, x, bottom - 3, vertex_x, bottom);
            line(screen, vertex_x, bottom, junction_x, y);
            for bx in junction_x..x + lay.w {
                plot(screen, bx, y, false);
            }
            plot(screen, x + lay.w - 1, y + 1, false);
            if let Some(index) = index {
                draw(index, screen, x, y, cursor, cursor_exited, cursor_rect);
            }
            draw(body, screen, x + sign_w, y + 2, cursor, cursor_exited, cursor_rect);
            if let Some(cur) = cursor {
                if cur == *op {
                    claim_cursor(cursor_rect, (x, y, *sign_w, lay.h));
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
                claim_cursor(cursor_rect, (x + lay.w + 1, y + shift, 5, 7));
            }
            draw(base, screen, x, y + shift, cursor, cursor_exited, cursor_rect);
            let exp_x = x + base.w + 1;
            let exp_y = y + shift + base.axis - exp.h + 1;
            draw(exp, screen, exp_x, exp_y, cursor, cursor_exited, cursor_rect);
            if let (Some(cur), Some(op)) = (cursor, op) {
                if cur == *op {
                    claim_cursor(cursor_rect, (exp_x, exp_y, exp.w.max(3), exp.h));
                }
            }
        }
        LNode::Sub { base, sub } => {
            draw(base, screen, x, y, cursor, cursor_exited, cursor_rect);
            draw(
                sub,
                screen,
                x + base.w + 1,
                y + base.axis + 1,
                cursor,
                cursor_exited,
                cursor_rect,
            );
        }
        LNode::Paren {
            body,
            closed,
            open,
            close,
        } => {
            draw_bracket(screen, x, y, lay.h, true);
            draw(body, screen, x + 3, y, cursor, cursor_exited, cursor_rect);
            if *closed {
                draw_bracket(screen, x + 3 + body.w, y, lay.h, false);
            }
            if let Some(cur) = cursor {
                if cur == *open {
                    claim_cursor(cursor_rect, (x, y, 3, lay.h));
                } else if *close == Some(cur) {
                    claim_cursor(cursor_rect, (x + 3 + body.w, y, 3, lay.h));
                }
            }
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
                claim_cursor(cursor_rect, (x, y, size.glyph_w(), size.h()));
            }
        }
    }
}

/// Curved bracket `h` tall in a 3px column; `left` bulges left.
fn draw_bracket(screen: &mut [u8; 512], x: i32, y: i32, h: i32, left: bool) {
    for row in 0..h {
        // 0 at the middle, 2 at the ends.
        let t = if h <= 1 {
            0.0
        } else {
            (2 * row - (h - 1)) as f32 / (h - 1) as f32
        };
        let inset = (2.0 * t * t).round() as i32;
        let bx = if left { x + inset } else { x + 2 - inset };
        plot(screen, bx, y + row, false);
    }
}

/* ── Entry point ─────────────────────────────────────────────────────── */

/// Clear a rectangle, then paint a ◀/▶ scroll marker glyph in it.
/// The marker sits in its own gutter cell at the edge of the LCD so
/// it never overwrites expression pixels or the cursor cell.
fn draw_marker(screen: &mut [u8; 512], x: i32, y: i32, marker: char) {
    let y = y.clamp(0, LCD_H - 7);
    for py in y..y + 7 {
        for px in x..x + 6 {
            if (0..LCD_W).contains(&px) {
                let idx = (py as usize + 1) * 16 + px as usize / 8;
                screen[idx] &= !(0x80u8 >> (px % 8));
            }
        }
    }
    for (r, bits) in glyph(marker).iter().enumerate() {
        for col in 0..5 {
            if bits & (1 << (4 - col)) != 0 {
                plot(screen, x + col, y + r as i32, false);
            }
        }
    }
}

/// Paint the expression (and result, when present) as MathIO templates.
/// Returns `false` without touching `screen` when the caller should use
/// the flat rendering instead: unparseable input, or a stacked height
/// that cannot fit the LCD.
///
/// An expression wider than the LCD scrolls horizontally to keep the
/// cursor visible (the tail, when there is no cursor), with a ◀
/// marker in the left gutter while earlier input is hidden and a ▶
/// marker in the right gutter while later input is hidden. A result
/// wider than the LCD shows its tail with a ◀ marker. The cursor
/// cell is inverted only in the visible blink phase.
pub fn try_render(
    screen: &mut [u8; 512],
    expr: &str,
    cursor: Option<usize>,
    // Outer spans of templates exited at the cursor (see `draw`).
    cursor_exited: &[(usize, usize)],
    result: Option<(&str, bool)>, // (text, is_exact)
    cursor_visible: bool,
) -> bool {
    let Some(expr_ast) = parse_expr(expr) else {
        return false;
    };
    let expr_lay = layout(&expr_ast, Size::Full);
    let result_lay = match result {
        Some((text, exact)) => {
            let ast = if exact {
                parse_exact(text)
            } else {
                parse_expr(text)
            };
            match ast {
                Some(ast) => Some(layout(&ast, Size::Full)),
                None => return false,
            }
        }
        None => None,
    };

    let (expr_y, result_y) = match &result_lay {
        Some(r) => {
            let result_y = LCD_H - r.h;
            let expr_y = if 1 + expr_lay.h + 1 <= result_y { 1 } else { 0 };
            if expr_y + expr_lay.h + 1 > result_y {
                return false;
            }
            (expr_y, result_y)
        }
        None => {
            if expr_lay.h > LCD_H {
                return false;
            }
            (if expr_lay.h <= LCD_H - 2 { 1 } else { 0 }, 0)
        }
    };

    // First pass on a scratch frame to locate the cursor, so a wider
    // than-LCD expression scrolls to keep the cursor visible.
    let mut scratch = [0u8; 512];
    let mut cursor_rect = None;
    draw(&expr_lay, &mut scratch, 0, expr_y, cursor, cursor_exited, &mut cursor_rect);
    // Overflow reserves a 6px gutter at each edge for the scroll
    // markers; the expression window between them follows the cursor.
    let (expr_x, expr_left, expr_right) = if expr_lay.w <= LCD_W {
        (0, false, false)
    } else {
        let view_w = LCD_W - 12;
        // The cursor cell can sit just past the last glyph (end of
        // input); count it so scrolling can bring it into the window.
        let eff_w = cursor_rect.map_or(expr_lay.w, |(cx, _, cw, _)| {
            expr_lay.w.max(cx + cw)
        });
        let scroll = if let Some((cx, _, cw, _)) = cursor_rect {
            // Keep the cursor cell in the window, preferring to show
            // what precedes it; never scroll past either end.
            (cx + cw - view_w).clamp(0, eff_w - view_w)
        } else {
            expr_lay.w - view_w // result/history: show the tail
        };
        (6 - scroll, scroll > 0, scroll + view_w < expr_lay.w)
    };

    let mut cursor_rect = None;
    draw(&expr_lay, screen, expr_x, expr_y, cursor, cursor_exited, &mut cursor_rect);
    if expr_left {
        draw_marker(screen, 0, expr_y + expr_lay.axis - 3, '◀');
    }
    if expr_right {
        draw_marker(screen, LCD_W - 6, expr_y + expr_lay.axis - 3, '▶');
    }
    if let Some(r) = &result_lay {
        let mut none = None;
        if r.w <= LCD_W {
            draw(r, screen, LCD_W - r.w, result_y, None, &[], &mut none);
        } else {
            // Result overflow: tail in the window right of a ◀ gutter.
            let view_w = LCD_W - 6;
            draw(r, screen, 6 - (r.w - view_w), result_y, None, &[], &mut none);
            draw_marker(screen, 0, result_y + r.axis - 3, '◀');
        }
    }
    if cursor_visible {
        if let Some((cx, cy, cw, ch)) = cursor_rect {
            for py in cy..cy + ch {
                for px in cx..cx + cw {
                    plot(screen, px, py, true);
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
        layout(&parse_expr(s).unwrap(), Size::Full)
    }
    fn frame(expr: &str, cursor: Option<usize>, result: Option<(&str, bool)>) -> [u8; 512] {
        let mut screen = [0u8; 512];
        assert!(
            try_render(&mut screen, expr, cursor, &[], result, true),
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
        assert_eq!((l.h, l.axis), (11, 5));
        let s = frame("1/2+1/3", None, Some(("5/6", true)));
        // Fraction bars: contiguous horizontal runs on the axis rows.
        let bar = |y: i32| (0..LCD_W).filter(|&x| px(&s, x, y)).count();
        assert!(bar(6) >= 10, "expr bars at y=6:\n{}", dump(&s));
        assert!(bar(25) >= 4, "result bar at y=25:\n{}", dump(&s));
    }

    #[test]
    fn division_sign_stays_inline() {
        assert_eq!(lay("1÷2").h, 7);
        assert_eq!(lay("1/2").h, 11);
    }

    #[test]
    fn denominator_takes_implicit_factors() {
        // 6/2(1+2) evaluates as 6/(2(1+2)); the denominator must show it.
        let l = lay("6/2(1+2)");
        assert!(l.w > lay("6/2").w + 10, "w={}", l.w);
        // …but an explicit × stays outside: (1/2)×3.
        assert_eq!(lay("1/2×3").h, 11);
    }

    #[test]
    fn root_has_vinculum_over_radicand() {
        let l = lay("√(12)");
        assert_eq!(l.h, 9);
        let s = frame("√(12)", None, None);
        // Overline row y=1 (expr starts at y=1) spans the radicand.
        let run = (0..LCD_W).filter(|&x| px(&s, x, 1)).count();
        assert!(run >= 12, "vinculum:\n{}", dump(&s));
        // Cube root carries its index and is wider.
        assert!(lay("∛(8)").w > lay("√(8)").w);
        // Exact form without parentheses.
        assert_eq!(lay("2√3").h, 9);
    }

    #[test]
    fn power_raises_small_exponent() {
        let l = lay("2^10");
        assert_eq!(l.h, 8);
        let s = frame("2^10", None, None);
        // Exponent pixels sit above the base's top row (base y=2..8).
        assert!(
            (0..LCD_W).any(|x| px(&s, x, 1)),
            "raised exponent:\n{}",
            dump(&s)
        );
        assert_eq!(lay("X²").h, 8);
        assert_eq!(lay("2^-1").h, 8);
        // Fraction inside the exponent box, parens dropped.
        assert!(lay("2^(1/3)").h > lay("2^3").h);
        // Scientific result form.
        assert_eq!(lay("1.5×10^-5").h, 8);
    }

    #[test]
    fn nesting_and_templates() {
        // Root of a fraction, fraction with a root numerator.
        assert_eq!(lay("√(1/2)").h, 13);
        assert_eq!(lay("√3/2").h, 13);
        // Tall parentheses around a fraction.
        assert_eq!(lay("(1/2)").h, 11);
        assert_eq!(lay("sin(1/2)").h, 11);
        // Mixed fraction template and log base subscript.
        assert_eq!(lay("1⌊1/2").h, 11);
        assert!(lay("log_[2](8)").h > 7);
        // Inverse trig superscript.
        assert_eq!(lay("sin⁻¹(1/2)").h, 11);
    }

    #[test]
    fn exact_result_splits_at_last_slash() {
        let ast = parse_exact("1+√5/2").unwrap();
        let l = layout(&ast, Size::Full);
        // Whole `1+√5` is the numerator: taller and wider than 1+(√5/2).
        assert_eq!(l.h, 13);
        let mixed = layout(&parse_exact("1 1/2").unwrap(), Size::Full);
        assert_eq!(mixed.h, 11);
        let pi = layout(&parse_exact("2π/3").unwrap(), Size::Full);
        assert_eq!(pi.h, 11);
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
    fn cursor_is_inverted_cell() {
        let with = frame("12", Some(1), None);
        let without = frame("12", None, None);
        assert_ne!(with, without);
        // Cursor over the `2` (x=6..10) inverts its cell: empty corners
        // fill in, glyph pixels clear.
        assert!(px(&with, 6, 1) && !px(&with, 10, 7));
        assert!(!px(&without, 6, 1) && px(&without, 10, 7));
    }

    #[test]
    fn overflow_falls_back() {
        // Fraction of a fraction of a fraction beside a result: too tall.
        let mut s = [0u8; 512];
        assert!(!try_render(
            &mut s,
            "1/(2/(3/4))",
            None,
            &[],
            Some(("1/2", true)),
            true
        ));
        assert!(
            s.iter().all(|b| *b == 0),
            "fallback leaves screen untouched"
        );
        // Unparseable leftover.
        assert!(!try_render(&mut s, "1+)", None, &[], None, true));
    }

    #[test]
    fn wide_expression_scrolls_to_cursor() {
        let expr = "12345678901234567890/2";
        let s = frame(expr, Some(expr.len()), None);
        // Denominator/cursor end is visible: pixels in the right half.
        assert!((48..LCD_W).any(|x| (0..LCD_H).any(|y| px(&s, x, y))));
    }

    #[test]
    fn scroll_markers_follow_hidden_sides() {
        // 24 digits: wider than the LCD. Flat row: expr_y=1, axis=3,
        // so markers occupy y=1..7 in the edge gutters.
        let expr = "123456789012345678901234";
        // Cursor at the end: head hidden (◀), nothing hidden right.
        let s = frame(expr, Some(expr.len()), None);
        assert!(px(&s, 4, 1) && px(&s, 1, 4) && px(&s, 4, 4), "◀ marker:\n{}", dump(&s));
        assert!(!px(&s, 90, 1), "no ▶ marker:\n{}", dump(&s));
        // Cursor at the start: tail hidden (▶), nothing hidden left.
        let s = frame(expr, Some(0), None);
        assert!(px(&s, 90, 1) && px(&s, 90, 4) && px(&s, 92, 4), "▶ marker:\n{}", dump(&s));
        assert!(!px(&s, 4, 1), "no ◀ marker:\n{}", dump(&s));
        // Cursor in the middle of a longer expression: both hidden.
        let expr = "1234567890123456789012345678901234567890";
        let s = frame(expr, Some(20), None);
        assert!(px(&s, 4, 1) && px(&s, 90, 1), "both markers:\n{}", dump(&s));
        // An expression that fits shows neither marker.
        let s = frame("123+456", Some(7), None);
        assert!(!px(&s, 4, 1) && !px(&s, 90, 1), "no markers:\n{}", dump(&s));
    }

    #[test]
    fn wide_result_shows_tail_with_left_marker() {
        // Result row at the bottom: result_y=24, axis=3, marker y=24.
        let s = frame("1", None, Some(("12345678901234567890", false)));
        assert!(px(&s, 4, 24) && px(&s, 1, 27), "result ◀ marker:\n{}", dump(&s));
        // Tail digit still reaches the right edge.
        assert!((84..LCD_W).any(|x| (24..LCD_H).any(|y| px(&s, x, y))));
        // A fitting result has no marker.
        let s = frame("1", None, Some(("42", false)));
        assert!(!px(&s, 4, 24), "no result marker:\n{}", dump(&s));
    }

    #[test]
    fn cursor_blink_off_phase_draws_no_cursor() {
        let mut off = [0u8; 512];
        assert!(try_render(&mut off, "12", Some(1), &[], None, false));
        assert_eq!(off, frame("12", None, None), "blink-off = no cursor cell");
        assert_ne!(off, frame("12", Some(1), None), "blink-on inverts the cell");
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
        assert!(try_render(&mut screen, "1/2", Some(3), &[(0, 3)], None, true));
        assert_ne!(inside, screen);
        // Fraction is 5px wide at x=0 (bar row y=6 in the frame);
        // the exited cursor cell starts just right of it.
        assert!(px(&screen, 6, 3), "baseline cursor:\n{}", dump(&screen));
    }
}
