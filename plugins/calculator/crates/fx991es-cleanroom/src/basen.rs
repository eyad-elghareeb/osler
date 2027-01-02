//! BASE-N mode: DEC/HEX/BIN/OCT entry and logical operations, from
//! public manual concepts only.
//!
//! - Input/output ranges (manual): binary is 16-bit
//!   (0000000000000000..0111111111111111 positive,
//!   1000000000000000..1111111111111111 negative), the other bases
//!   are 32-bit (DEC -2147483648..2147483647, HEX 00000000..FFFFFFFF,
//!   OCT 00000000000..37777777777). A binary pattern is therefore
//!   sign-extended from bit 15: BIN 1111111111111111 is DEC -1 and
//!   HEX FFFFFFFF, and a value outside the 16-bit range cannot be
//!   shown in BIN (Math ERROR, as the manual warns conversion may
//!   not be possible).
//! - Results display zero-padded to the base's width, as in the
//!   manual examples: HEX 0000022B, BIN 0000001000101011,
//!   OCT 00000001053. DEC is plain signed decimal.
//! - A literal outside its base's range is an error, never a silent
//!   wrap. Fractional input is not supported; a fractional result
//!   is cut off (integer division truncates toward zero).
//! - A `d`/`h`/`b`/`o` prefix forces a literal's base (hFF, b1010,
//!   o17), whatever the current number mode.
//! - `and`/`or`/`xor`/`xnor` are infix, `Not(...)`/`Neg(...)`
//!   unary; xnor is Not(xor), Neg is two's-complement negation
//!   (Not + 1). In BIN mode these operate on 16 bits (manual:
//!   Not(1010) = 1111111111110101, Neg(101101) = 1111111111010011);
//!   in the other modes on 32 bits.
//! - Precedence: Not/Neg/parens, × ÷, + −, and, then or/xor/xnor
//!   left-to-right. Arithmetic is checked: overflow of the current
//!   mode's range (16-bit in BIN, 32-bit otherwise) and division by
//!   zero are Math ERROR.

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
        match self { Base::Dec => 10, Base::Hex => 8, Base::Bin => 16, Base::Oct => 11 }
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
        // A lowercase prefix is the BASE-menu token and always
        // counts, even in HEX mode (d99 is decimal 99, b101 is
        // binary 5, black-box lane B); uppercase D/B are hex
        // digits there.
        Some(prefixed) if text.len() > 1
            && (text.chars().next().is_some_and(|c| c.is_ascii_lowercase())
                    && text[1..].chars().all(|c| c.is_ascii_digit())
                || !(base == Base::Hex
                    && matches!(prefixed, Base::Dec | Base::Bin)
                    && text[1..].chars().all(|c| c.is_ascii_hexdigit()))) =>
        { (prefixed, &text[1..]) }
        _ => (base, text),
    };
    parse_digits(digits, base)
}

fn parse_digits(digits: &str, base: Base) -> Result<u32, String> {
    if digits.is_empty() { return Err("Syntax ERROR".into()); }
    // A digit the base cannot read is a Syntax ERROR even when
    // the literal is also too long (A2147483648 in DEC, measured).
    {
        let body = digits.strip_prefix(['-', '+']).unwrap_or(digits);
        if body.chars().any(|c| c.to_digit(base.radix()).is_none()) {
            return Err("Syntax ERROR".into());
        }
    }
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
    // Binary patterns are 16-bit two's complement, sign-extended.
    if base == Base::Bin && value >= 0x8000 {
        return Ok((value as u32) | 0xFFFF_0000);
    }
    Ok(value as u32)
}

/// Whether `bits` can be shown in `base` at all: BIN holds only
/// the 16-bit signed range, the other bases the full 32 bits.
pub fn fits(bits: u32, base: Base) -> bool {
    base != Base::Bin || (-32768..=32767).contains(&(bits as i32))
}

/// Display a value's pattern as the calculator shows it in `base`:
/// DEC signed, HEX/BIN/OCT zero-padded to 8/16/11 digits (BIN
/// shows the low 16 bits; callers check [`fits`] first).
pub fn format_value(bits: u32, base: Base) -> String {
    match base {
        Base::Dec => format!("{}", bits as i32),
        Base::Hex => format!("{bits:08X}"),
        Base::Bin => format!("{:016b}", bits & 0xFFFF),
        Base::Oct => format!("{bits:011o}"),
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum LogicalOp { And, Or, Xor, Xnor }
impl LogicalOp {
    /// xnor complements only the current mode's width (16 bits in
    /// BIN, 32 otherwise).
    pub fn apply_in(self, a: u32, b: u32, base: Base) -> u32 {
        match self {
            LogicalOp::And => a & b,
            LogicalOp::Or => a | b,
            LogicalOp::Xor => a ^ b,
            LogicalOp::Xnor => not_in(a ^ b, base),
        }
    }
}

/// Sign-extend a 16-bit pattern to 32 bits.
fn sign_extend16(v: u32) -> u32 {
    if v & 0x8000 != 0 { (v & 0xFFFF) | 0xFFFF_0000 } else { v & 0xFFFF }
}

/// Complement over the current mode's width.
pub fn not_in(a: u32, base: Base) -> u32 {
    if base == Base::Bin { sign_extend16(!a) } else { !a }
}
/// Two's-complement negation; Neg(-2147483648) wraps to itself.
pub fn neg(a: u32) -> u32 { a.wrapping_neg() }
/// Negation over the current mode's width; in BIN, Neg of the
/// 16-bit minimum wraps to itself, as Neg(-2147483648) does in DEC.
pub fn neg_in(a: u32, base: Base) -> u32 {
    if base == Base::Bin { sign_extend16(a.wrapping_neg()) } else { a.wrapping_neg() }
}

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    /// Value plus "DEC magnitude 2147483648" flag: only legal directly
    /// after a unary minus, where it forms -2147483648.
    Num(u32, bool),
    Op(LogicalOp),
    Not, Neg, Ans, Var(usize),
    LParen, RParen, Plus, Minus, Mul, Div,
}

/// A word operator starting at `i` (and/or/xor/xnor/not/neg, as
/// inserted from the BASE menu with no surrounding spaces, so
/// `F0and0F` is F0 and 0F, not one hex literal).
fn operator_len(chars: &[char], i: usize) -> Option<usize> {
    ["xnor", "and", "xor", "not", "neg", "or"].iter()
        .find(|w| {
            chars.len() - i >= w.len()
                && chars[i..i + w.len()].iter().collect::<String>()
                    .eq_ignore_ascii_case(w)
        })
        .map(|w| w.len())
}

fn operator_at(chars: &[char], i: usize) -> bool {
    operator_len(chars, i).is_some()
}

fn tokenize(expr: &str, base: Base) -> Result<Vec<Tok>, String> {
    let chars: Vec<char> = expr.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() { i += 1; continue; }
        match c {
            '\u{E030}'..='\u{E038}' => { out.push(Tok::Var(c as usize - 0xE030)); i += 1; }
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
                if let Some(len) = operator_len(&chars, i) {
                    i += len;
                } else {
                    while i < chars.len() && chars[i].is_ascii_alphabetic()
                        && !(i > start && operator_at(&chars, i))
                    { i += 1; }
                }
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
                        while i < chars.len() && chars[i].is_ascii_alphanumeric()
                            && !operator_at(&chars, i)
                        {
                            literal.push(chars[i]); i += 1;
                        }
                        out.push(num_token(&literal, base)?);
                    }
                }
            }
            _ if c.is_ascii_digit() => {
                let start = i;
                while i < chars.len() && chars[i].is_ascii_alphanumeric()
                    && !(i > start && operator_at(&chars, i))
                { i += 1; }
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

struct P { toks: Vec<Tok>, pos: usize, ans: u32, base: Base, vars: [u32; 9] }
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
            v = op.apply_in(v, self.and()?, self.base);
        }
        Ok(v)
    }
    fn and(&mut self) -> Result<u32, String> {
        let mut v = self.add()?;
        while matches!(self.peek(), Some(Tok::Op(LogicalOp::And))) {
            self.bump();
                v = LogicalOp::And.apply_in(v, self.add()?, self.base);
        }
        Ok(v)
    }
    fn add(&mut self) -> Result<u32, String> {
        let mut v = self.mul()?;
        loop {
            if matches!(self.peek(), Some(Tok::Plus)) {
                self.bump();
                let r = self.mul()?; v = checked(v, r, i32::checked_add, self.base)?;
            } else if matches!(self.peek(), Some(Tok::Minus)) {
                self.bump();
                let r = self.mul()?; v = checked(v, r, i32::checked_sub, self.base)?;
            } else { break; }
        }
        Ok(v)
    }
    fn mul(&mut self) -> Result<u32, String> {
        let mut v = self.unary()?;
        loop {
            if matches!(self.peek(), Some(Tok::Mul)) {
                self.bump();
                let r = self.unary()?; v = checked(v, r, i32::checked_mul, self.base)?;
            } else if matches!(self.peek(), Some(Tok::Div)) {
                self.bump();
                let d = self.unary()? as i32;
                if d == 0 { return Err("Math ERROR".into()); }
                let q = (v as i32).checked_div(d).ok_or("Math ERROR")? as u32;
                if !fits(q, self.base) { return Err("Math ERROR".into()); }
                v = q;
            } else { break; }
        }
        Ok(v)
    }
    fn unary(&mut self) -> Result<u32, String> {
        match self.bump() {
            Some(Tok::Not) => Ok(not_in(self.call_operand()?, self.base)),
            Some(Tok::Neg) => Ok(neg_in(self.call_operand()?, self.base)),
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
            Some(Tok::Var(idx)) => Ok(self.vars[idx]),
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

/// Checked arithmetic in the current mode's range: a BIN result
/// outside -32768..=32767 is a Math ERROR, not a silent wrap.
fn checked(a: u32, b: u32, op: fn(i32, i32) -> Option<i32>, base: Base)
    -> Result<u32, String>
{
    let v = op(a as i32, b as i32).ok_or("Math ERROR")? as u32;
    if fits(v, base) { Ok(v) } else { Err("Math ERROR".into()) }
}

/// Evaluate a BASE-N expression in `base`; `ans` is the previous
/// result's bit pattern. Returns the result's bit pattern.
pub fn eval(expr: &str, base: Base, ans: u32) -> Result<u32, String> {
    eval_vars(expr, base, ans, &[0; 9])
}

/// As `eval`, with variable values A B C D E F M X Y (private-use
/// tokens U+E030..U+E038 in the expression, distinct from hex
/// literal letters).
pub fn eval_vars(expr: &str, base: Base, ans: u32, vars: &[u32; 9]) -> Result<u32, String> {
    let toks = tokenize(expr, base)?;
    if toks.is_empty() { return Err("Syntax ERROR".into()); }
    let mut p = P { toks, pos: 0, ans, base, vars: *vars };
    let v = p.expr()?;
    if p.pos != p.toks.len() { return Err("Syntax ERROR".into()); }
    // A lone prefixed literal (hFFFFFFFF in BIN mode) or Ans can
    // still land outside the current mode's display range.
    if !fits(v, base) { return Err("Math ERROR".into()); }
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
        // Binary is 16-bit: all-ones is -1, sign-extended.
        assert_eq!(parse_literal(&"1".repeat(16), Base::Bin), Ok(u32::MAX));
        assert_eq!(parse_literal("1000000000000000", Base::Bin), Ok(0xFFFF_8000));
        assert_eq!(parse_literal(&"1".repeat(17), Base::Bin), Err("Math ERROR".into()));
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
        assert_eq!(format_value(u32::MAX, Base::Bin), "1".repeat(16));
        assert_eq!(format_value(u32::MAX, Base::Oct), "37777777777");
        // Manual examples: zero-padded to the base's width.
        assert_eq!(format_value(555, Base::Hex), "0000022B");
        assert_eq!(format_value(555, Base::Bin), "0000001000101011");
        assert_eq!(format_value(555, Base::Oct), "00000001053");
        assert_eq!(format_value(0, Base::Hex), "00000000");
        assert_eq!(format_value(0xDEAD_BEEF, Base::Hex), "DEADBEEF");
        assert!(fits(32767, Base::Bin) && fits(0xFFFF_8000, Base::Bin));
        assert!(!fits(32768, Base::Bin) && !fits(0xFFFF_7FFF, Base::Bin));
        assert!(fits(u32::MAX, Base::Hex));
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
        // Manual BIN examples: 16-bit complement/negation/xnor.
        assert_eq!(ev("1010 and 1100", Base::Bin), Ok(0b1000));
        assert_eq!(ev("1011 or 11010", Base::Bin), Ok(0b11011));
        assert_eq!(ev("1010 xor 1100", Base::Bin), Ok(0b110));
        assert_eq!(format_value(ev("1111 xnor 101", Base::Bin).unwrap(), Base::Bin),
                   "1111111111110101");
        assert_eq!(format_value(ev("Not(1010)", Base::Bin).unwrap(), Base::Bin),
                   "1111111111110101");
        assert_eq!(format_value(ev("Neg(101101)", Base::Bin).unwrap(), Base::Bin),
                   "1111111111010011");
        // ...and those are the negative values they look like.
        assert_eq!(ev("Not(1010)", Base::Bin), Ok((-11i32) as u32));
        assert_eq!(ev("Neg(101101)", Base::Bin), Ok((-45i32) as u32));
        // BIN arithmetic overflow and unconvertible results error.
        assert_eq!(ev("111111111111111+1", Base::Bin), Err("Math ERROR".into()));
        assert_eq!(ev("hFFFFFFFF", Base::Bin), Ok(u32::MAX)); // -1 fits
        assert_eq!(ev("h00010000", Base::Bin), Err("Math ERROR".into()));
        assert_eq!(ev("11+1", Base::Bin), Ok(0b100));
        assert_eq!(ev("17 or 20", Base::Oct), Ok(0o37));
        assert_eq!(ev("Not(0)", Base::Hex), Ok(u32::MAX));
        assert_eq!(ev("Not(FF) and FF", Base::Hex), Ok(0));
        assert_eq!(ev("Neg(1)", Base::Dec), Ok(u32::MAX));
        assert_eq!(ev("Neg(FFFFFFFF)", Base::Hex), Ok(1));
        assert_eq!(ev("Neg(Not(0))", Base::Dec), Ok(1));
        for x in [0, 1, 0x7FFF_FFFF, 0x8000_0000, u32::MAX, 0xDEAD_BEEF] {
            assert_eq!(neg(x), not_in(x, Base::Dec).wrapping_add(1));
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
