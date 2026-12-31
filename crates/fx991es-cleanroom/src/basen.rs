//! BASE-N mode: DEC/HEX/BIN/OCT entry and logical operations on 32-bit
//! two's-complement values, from public manual concepts only.
//!
//! - DEC displays the signed value (-2147483648..=2147483647); HEX/BIN/OCT
//!   display the raw pattern (0..=FFFFFFFF / 32 ones / 0..=37777777777),
//!   so DEC -1 is HEX FFFFFFFF.
//! - A literal outside its base's range is an error, never a silent wrap.
//! - A `d`/`h`/`b`/`o` prefix forces a literal's base (hFF, b1010, o17).
//! - `and`/`or`/`xor`/`xnor` are infix, `Not(...)`/`Neg(...)` unary;
//!   xnor is Not(xor), Neg is two's-complement negation (Not + 1).
//! - Precedence: Not/Neg/parens, × ÷, + −, and, then or/xor/xnor
//!   left-to-right. Arithmetic is checked 32-bit: overflow and division
//!   by zero are Math ERROR, division truncates toward zero.

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Base { Dec, Hex, Bin, Oct }

impl Base {
    pub fn from_radix(radix: u32) -> Base {
        match radix { 16 => Base::Hex, 2 => Base::Bin, 8 => Base::Oct, _ => Base::Dec }
    }
    pub fn radix(self) -> u32 {
        match self { Base::Dec => 10, Base::Hex => 16, Base::Bin => 2, Base::Oct => 8 }
    }
    fn from_prefix(c: char) -> Option<Base> {
        match c.to_ascii_lowercase() {
            'd' => Some(Base::Dec), 'h' => Some(Base::Hex),
            'b' => Some(Base::Bin), 'o' => Some(Base::Oct), _ => None,
        }
    }
    /// Most digits a literal may carry (sign excluded).
    fn max_digits(self) -> usize {
        match self { Base::Dec => 10, Base::Hex => 8, Base::Bin => 32, Base::Oct => 11 }
    }
    /// Whether `c` may be typed as a digit in this base.
    pub fn accepts(self, c: char) -> bool { c.to_digit(self.radix()).is_some() }
}

/// Parse one literal in `base` to its 32-bit pattern. An optional
/// d/h/b/o prefix overrides `base`. A leading '-' is DEC-only; in
/// HEX/BIN/OCT the pattern itself is entered (FFFFFFFF, not -1).
pub fn parse_literal(text: &str, base: Base) -> Result<u32, String> {
    let text = text.trim();
    if text.is_empty() { return Err("Syntax ERROR".into()); }
    let (base, digits) = match text.chars().next().and_then(Base::from_prefix) {
        // A prefix counts only when digits follow; in HEX mode a leading
        // b/d that could be a hex digit is one ("dead", "babe"), so d/b
        // prefixes are recognised only outside HEX mode. On the keypad
        // the prefix is its own token, so this ambiguity is text-only.
        Some(prefixed) if text.len() > 1
            && !(base == Base::Hex
                && matches!(prefixed, Base::Dec | Base::Bin)
                && text[1..].chars().all(|c| c.is_ascii_hexdigit())) =>
        { (prefixed, &text[1..]) }
        _ => (base, text),
    };
    parse_digits(digits, base)
}

fn parse_digits(digits: &str, base: Base) -> Result<u32, String> {
    if digits.is_empty() { return Err("Syntax ERROR".into()); }
    if base == Base::Dec {
        let (sign, body) = match digits.strip_prefix('-') {
            Some(rest) => (-1i64, rest),
            None => (1i64, digits.strip_prefix('+').unwrap_or(digits)),
        };
        if body.is_empty() { return Err("Syntax ERROR".into()); }
        if body.len() > base.max_digits() { return Err("Math ERROR".into()); }
        let mut magnitude: i64 = 0;
        for c in body.chars() {
            let d = c.to_digit(10).ok_or("Syntax ERROR")? as i64;
            magnitude = magnitude * 10 + d;
        }
        let value = sign * magnitude;
        if !(i32::MIN as i64..=i32::MAX as i64).contains(&value) {
            return Err("Math ERROR".into());
        }
        return Ok(value as i32 as u32);
    }
    if digits.len() > base.max_digits() { return Err("Math ERROR".into()); }
    let mut value: u64 = 0;
    for c in digits.chars() {
        let d = c.to_digit(base.radix()).ok_or("Syntax ERROR")? as u64;
        value = value * base.radix() as u64 + d;
        if value > u32::MAX as u64 { return Err("Math ERROR".into()); }
    }
    Ok(value as u32)
}

/// Display a 32-bit pattern as the calculator shows it in `base`:
/// DEC signed, HEX uppercase, no leading zeros (zero is "0").
pub fn format_value(bits: u32, base: Base) -> String {
    match base {
        Base::Dec => format!("{}", bits as i32),
        Base::Hex => format!("{bits:X}"),
        Base::Bin => format!("{bits:b}"),
        Base::Oct => format!("{bits:o}"),
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum LogicalOp { And, Or, Xor, Xnor }
impl LogicalOp {
    pub fn apply(self, a: u32, b: u32) -> u32 {
        match self {
            LogicalOp::And => a & b,
            LogicalOp::Or => a | b,
            LogicalOp::Xor => a ^ b,
            LogicalOp::Xnor => !(a ^ b),
        }
    }
}

/// Bitwise complement over all 32 bits.
pub fn not(a: u32) -> u32 { !a }
/// Two's-complement negation; Neg(-2147483648) wraps to itself.
pub fn neg(a: u32) -> u32 { a.wrapping_neg() }

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    /// Value plus "DEC magnitude 2147483648" flag: only legal directly
    /// after a unary minus, where it forms -2147483648.
    Num(u32, bool),
    Op(LogicalOp),
    Not, Neg, Ans,
    LParen, RParen, Plus, Minus, Mul, Div,
}

fn tokenize(expr: &str, base: Base) -> Result<Vec<Tok>, String> {
    let chars: Vec<char> = expr.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() { i += 1; continue; }
        match c {
            '(' => { out.push(Tok::LParen); i += 1; }
            ')' => { out.push(Tok::RParen); i += 1; }
            '+' => { out.push(Tok::Plus); i += 1; }
            '-' | '−' => { out.push(Tok::Minus); i += 1; }
            '×' | '*' => { out.push(Tok::Mul); i += 1; }
            '÷' | '/' => { out.push(Tok::Div); i += 1; }
            _ if c.is_ascii_alphabetic() => {
                // Operator/function words win over hex digits, so "and"
                // is never a literal while "FF"/"dead" are.
                let start = i;
                while i < chars.len() && chars[i].is_ascii_alphabetic() { i += 1; }
                let word: String = chars[start..i].iter().collect();
                match word.to_ascii_lowercase().as_str() {
                    "and" => out.push(Tok::Op(LogicalOp::And)),
                    "or" => out.push(Tok::Op(LogicalOp::Or)),
                    "xor" => out.push(Tok::Op(LogicalOp::Xor)),
                    "xnor" => out.push(Tok::Op(LogicalOp::Xnor)),
                    "not" => out.push(Tok::Not),
                    "neg" => out.push(Tok::Neg),
                    "ans" => out.push(Tok::Ans),
                    _ => {
                        // Prefixed or plain hex literal: take the rest
                        // of the alphanumeric run (hFF, b1010, 1F is
                        // handled by the digit arm).
                        let mut literal = word;
                        while i < chars.len() && chars[i].is_ascii_alphanumeric() {
                            literal.push(chars[i]); i += 1;
                        }
                        out.push(num_token(&literal, base)?);
                    }
                }
            }
            _ if c.is_ascii_digit() => {
                let start = i;
                while i < chars.len() && chars[i].is_ascii_alphanumeric() { i += 1; }
                let literal: String = chars[start..i].iter().collect();
                out.push(num_token(&literal, base)?);
            }
            _ => return Err("Syntax ERROR".into()),
        }
    }
    Ok(out)
}

fn num_token(literal: &str, base: Base) -> Result<Tok, String> {
    match parse_literal(literal, base) {
        Ok(v) => Ok(Tok::Num(v, false)),
        Err(e) if base == Base::Dec && literal == "2147483648" => {
            let _ = e;
            Ok(Tok::Num(0x8000_0000, true))
        }
        Err(e) => Err(e),
    }
}

struct P { toks: Vec<Tok>, pos: usize, ans: u32 }
impl P {
    fn peek(&self) -> Option<&Tok> { self.toks.get(self.pos) }
    fn bump(&mut self) -> Option<Tok> {
        let t = self.toks.get(self.pos).cloned();
        if t.is_some() { self.pos += 1; }
        t
    }
    /// or/xor/xnor: one level, left associative.
    fn expr(&mut self) -> Result<u32, String> {
        let mut v = self.and()?;
        while let Some(Tok::Op(op @ (LogicalOp::Or | LogicalOp::Xor | LogicalOp::Xnor))) =
            self.peek().cloned()
        {
            self.bump();
            v = op.apply(v, self.and()?);
        }
        Ok(v)
    }
    fn and(&mut self) -> Result<u32, String> {
        let mut v = self.add()?;
        while matches!(self.peek(), Some(Tok::Op(LogicalOp::And))) {
            self.bump();
            v = LogicalOp::And.apply(v, self.add()?);
        }
        Ok(v)
    }
    fn add(&mut self) -> Result<u32, String> {
        let mut v = self.mul()?;
        loop {
            if matches!(self.peek(), Some(Tok::Plus)) {
                self.bump();
                v = checked(v, self.mul()?, i32::checked_add)?;
            } else if matches!(self.peek(), Some(Tok::Minus)) {
                self.bump();
                v = checked(v, self.mul()?, i32::checked_sub)?;
            } else { break; }
        }
        Ok(v)
    }
    fn mul(&mut self) -> Result<u32, String> {
        let mut v = self.unary()?;
        loop {
            if matches!(self.peek(), Some(Tok::Mul)) {
                self.bump();
                v = checked(v, self.unary()?, i32::checked_mul)?;
            } else if matches!(self.peek(), Some(Tok::Div)) {
                self.bump();
                let d = self.unary()? as i32;
                if d == 0 { return Err("Math ERROR".into()); }
                v = (v as i32).checked_div(d).ok_or("Math ERROR")? as u32;
            } else { break; }
        }
        Ok(v)
    }
    fn unary(&mut self) -> Result<u32, String> {
        match self.bump() {
            Some(Tok::Not) => Ok(not(self.call_operand()?)),
            Some(Tok::Neg) => Ok(neg(self.call_operand()?)),
            Some(Tok::Minus) => {
                // -2147483648: the flagged magnitude is legal only here.
                if let Some(Tok::Num(v, true)) = self.peek().cloned() {
                    self.bump();
                    return Ok(neg(v));
                }
                Ok(neg(self.unary()?))
            }
            Some(Tok::Plus) => self.unary(),
            Some(Tok::Num(_, true)) => Err("Math ERROR".into()),
            Some(Tok::Num(v, false)) => Ok(v),
            Some(Tok::Ans) => Ok(self.ans),
            Some(Tok::LParen) => {
                let v = self.expr()?;
                match self.bump() {
                    Some(Tok::RParen) => Ok(v),
                    _ => Err("Syntax ERROR".into()),
                }
            }
            _ => Err("Syntax ERROR".into()),
        }
    }
    /// Operand of Not(...)/Neg(...): parenthesised as the keypad
    /// inserts it, or a bare operand.
    fn call_operand(&mut self) -> Result<u32, String> {
        if matches!(self.peek(), Some(Tok::LParen)) {
            self.bump();
            let v = self.expr()?;
            match self.bump() {
                Some(Tok::RParen) => Ok(v),
                _ => Err("Syntax ERROR".into()),
            }
        } else {
            self.unary()
        }
    }
}

fn checked(a: u32, b: u32, op: fn(i32, i32) -> Option<i32>) -> Result<u32, String> {
    op(a as i32, b as i32).map(|v| v as u32).ok_or_else(|| "Math ERROR".into())
}

/// Evaluate a BASE-N expression in `base`; `ans` is the previous
/// result's bit pattern. Returns the result's bit pattern.
pub fn eval(expr: &str, base: Base, ans: u32) -> Result<u32, String> {
    let toks = tokenize(expr, base)?;
    if toks.is_empty() { return Err("Syntax ERROR".into()); }
    let mut p = P { toks, pos: 0, ans };
    let v = p.expr()?;
    if p.pos != p.toks.len() { return Err("Syntax ERROR".into()); }
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ev(s: &str, b: Base) -> Result<u32, String> { eval(s, b, 0) }

    #[test]
    fn hex_bin_oct_entry() {
        assert_eq!(parse_literal("FF", Base::Hex), Ok(0xFF));
        assert_eq!(parse_literal("ffffffff", Base::Hex), Ok(u32::MAX));
        assert_eq!(parse_literal("1FFFFFFFF", Base::Hex), Err("Math ERROR".into()));
        assert_eq!(parse_literal("FG", Base::Hex), Err("Syntax ERROR".into()));
        assert_eq!(parse_literal("1010", Base::Bin), Ok(10));
        assert_eq!(parse_literal(&"1".repeat(32), Base::Bin), Ok(u32::MAX));
        assert_eq!(parse_literal(&"1".repeat(33), Base::Bin), Err("Math ERROR".into()));
        assert_eq!(parse_literal("102", Base::Bin), Err("Syntax ERROR".into()));
        assert_eq!(parse_literal("37777777777", Base::Oct), Ok(u32::MAX));
        assert_eq!(parse_literal("40000000000", Base::Oct), Err("Math ERROR".into()));
        assert_eq!(parse_literal("18", Base::Oct), Err("Syntax ERROR".into()));
    }

    #[test]
    fn dec_entry_signed_and_display() {
        assert_eq!(parse_literal("2147483647", Base::Dec), Ok(0x7FFF_FFFF));
        assert_eq!(parse_literal("-2147483648", Base::Dec), Ok(0x8000_0000));
        assert_eq!(parse_literal("2147483648", Base::Dec), Err("Math ERROR".into()));
        assert_eq!(parse_literal("-1", Base::Hex), Err("Syntax ERROR".into()));
        assert_eq!(format_value(u32::MAX, Base::Dec), "-1");
        assert_eq!(format_value(u32::MAX, Base::Hex), "FFFFFFFF");
        assert_eq!(format_value(u32::MAX, Base::Bin), "1".repeat(32));
        assert_eq!(format_value(u32::MAX, Base::Oct), "37777777777");
        assert_eq!(format_value(0, Base::Hex), "0");
        assert_eq!(format_value(0xDEAD_BEEF, Base::Hex), "DEADBEEF");
    }

    #[test]
    fn prefixes_and_hex_words() {
        assert_eq!(parse_literal("hFF", Base::Dec), Ok(255));
        assert_eq!(parse_literal("b1010", Base::Dec), Ok(10));
        assert_eq!(parse_literal("o17", Base::Hex), Ok(15));
        assert_eq!(parse_literal("d255", Base::Bin), Ok(255));
        assert_eq!(parse_literal("dead", Base::Hex), Ok(0xDEAD));
        assert_eq!(parse_literal("babe", Base::Hex), Ok(0xBABE));
        assert_eq!(ev("hFF and b1010", Base::Dec), Ok(0b1010));
    }

    #[test]
    fn logical_ops() {
        assert_eq!(ev("FF and 0F", Base::Hex), Ok(0x0F));
        assert_eq!(ev("FF or 0F", Base::Hex), Ok(0xFF));
        assert_eq!(ev("FF xor 0F", Base::Hex), Ok(0xF0));
        assert_eq!(ev("FF xnor FF", Base::Hex), Ok(u32::MAX));
        assert_eq!(ev("1010 and 1100", Base::Bin), Ok(0b1000));
        assert_eq!(ev("17 or 20", Base::Oct), Ok(0o37));
        assert_eq!(ev("Not(0)", Base::Hex), Ok(u32::MAX));
        assert_eq!(ev("Not(FF) and FF", Base::Hex), Ok(0));
        assert_eq!(ev("Neg(1)", Base::Dec), Ok(u32::MAX));
        assert_eq!(ev("Neg(FFFFFFFF)", Base::Hex), Ok(1));
        assert_eq!(ev("Neg(Not(0))", Base::Dec), Ok(1));
        for x in [0, 1, 0x7FFF_FFFF, 0x8000_0000, u32::MAX, 0xDEAD_BEEF] {
            assert_eq!(neg(x), not(x).wrapping_add(1));
        }
    }

    #[test]
    fn precedence_arithmetic_ans() {
        assert_eq!(ev("1 or 2 and 0", Base::Dec), Ok(1)); // and tighter
        assert_eq!(ev("(1 or 2) and 0", Base::Dec), Ok(0));
        assert_eq!(ev("1 xor 1 or 1", Base::Dec), Ok(1)); // one level, L-to-R
        assert_eq!(ev("1+2×3", Base::Dec), Ok(7));
        assert_eq!(ev("FF+1", Base::Hex), Ok(0x100));
        assert_eq!(ev("7÷2", Base::Dec), Ok(3)); // truncates
        assert_eq!(ev("-2147483648", Base::Dec), Ok(0x8000_0000));
        assert_eq!(eval("Ans and FF", Base::Hex, 0x1FF), Ok(0xFF));
        assert_eq!(ev("2147483647+1", Base::Dec), Err("Math ERROR".into()));
        assert_eq!(ev("1÷0", Base::Dec), Err("Math ERROR".into()));
        assert_eq!(ev("2147483648", Base::Dec), Err("Math ERROR".into()));
    }

    #[test]
    fn malformed() {
        assert!(ev("", Base::Dec).is_err());
        assert!(ev("FF and", Base::Hex).is_err());
        assert!(ev("and FF", Base::Hex).is_err());
        assert!(ev("(FF", Base::Hex).is_err());
        assert!(ev("FF FF", Base::Hex).is_err());
        assert_eq!(ev("102", Base::Bin), Err("Syntax ERROR".into()));
    }
}
