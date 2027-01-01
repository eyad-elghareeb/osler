//! Dump the rendered frame for a comma-separated key-code list as ASCII.
use fx991es_cleanroom::Calc;
fn main() {
    let arg = std::env::args().nth(1).unwrap_or_default();
    let mut c = Calc::new();
    for code in arg.split(',').filter(|s| !s.is_empty()) {
        c.press(code.parse().unwrap());
    }
    let s = c.render();
    for row in 0..32 {
        let mut line = String::new();
        for x in 0..96 {
            line.push(if s[row * 16 + x / 8] & (0x80 >> (x % 8)) != 0 { '#' } else { '.' });
        }
        println!("{row:2} {line}");
    }
    println!("result_text={:?}", c.result_text());
}
