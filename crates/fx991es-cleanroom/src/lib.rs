//! Clean-room fx-991ES PLUS behaviour reimplementation.
//! Written from observable calculator behaviour and public manual
//! concepts only. No firmware is read, bundled, translated or required.

use std::sync::Mutex;

mod basen;
mod decimal;
mod eval;
mod ineq_dist;
mod font;
mod mathio;
mod state;
mod stat;

pub use decimal::Decimal15;
pub use state::Calc;
pub use stat::{
    normal_p, normal_q, normal_r, normalized_variate, regress, summarize, Regression,
    StatRow, StatType, Summary,
};

static CALC: Mutex<Option<Calc>> = Mutex::new(None);
static mut SCREEN: [u8; 512] = [0; 512];
static mut RESULT: [u8; 256] = [0; 256];
static mut RESULT_LEN: usize = 0;

fn with_calc<R>(f: impl FnOnce(&mut Calc) -> R) -> R {
    let mut guard = CALC.lock().unwrap();
    let calc = guard.get_or_insert_with(Calc::new);
    f(calc)
}

fn publish(calc: &Calc) {
    unsafe {
        SCREEN = calc.render();
        let text = calc.result_text();
        let bytes = text.as_bytes();
        let n = bytes.len().min(RESULT.len());
        RESULT[..n].copy_from_slice(&bytes[..n]);
        RESULT_LEN = n;
    }
}

/// Initialise the clean-room engine. Returns 3 (distinct from the old
/// firmware model codes) so the host can prove no ROM was involved.
#[no_mangle]
pub extern "C" fn fx_init() -> u32 {
    with_calc(|c| { *c = Calc::new(); publish(c); });
    3
}
#[no_mangle]
pub extern "C" fn fx_reset() { with_calc(|c| { c.reset(); publish(c); }); }
#[no_mangle]
pub extern "C" fn fx_press_code(code: u32) { with_calc(|c| { c.press(code); publish(c); }); }
#[no_mangle]
pub extern "C" fn fx_run(_instructions: u32) { with_calc(|c| publish(c)); }
#[no_mangle]
pub extern "C" fn fx_screen_ptr() -> *const u8 { unsafe { SCREEN.as_ptr() } }
#[no_mangle]
pub extern "C" fn fx_screen_len() -> usize { 512 }
#[no_mangle]
pub extern "C" fn fx_result_ptr() -> *const u8 { unsafe { RESULT.as_ptr() } }
#[no_mangle]
pub extern "C" fn fx_result_len() -> usize { unsafe { RESULT_LEN } }
/// Compatibility shims for the previous host ABI. There is no ROM buffer
/// and no calculator RAM to expose.
#[no_mangle]
pub extern "C" fn fx_rom_ptr() -> *mut u8 { std::ptr::null_mut() }
#[no_mangle]
pub extern "C" fn fx_ram_ptr() -> *const u8 { unsafe { RESULT.as_ptr() } }
#[no_mangle]
pub extern "C" fn fx_ram_len() -> usize { 0 }

#[cfg(test)]
mod tests {
    use super::*;
    fn keys(codes: &[u32]) -> Calc { let mut c = Calc::new(); for &k in codes { c.press(k); } c }
    #[test]
    fn arithmetic() {
        // 1 + 2 =
        let c = keys(&[0, 48, 16, 96]);
        assert_eq!(c.result_text(), "3");
    }
    #[test]
    fn implicit_multiplication_binds_tighter() {
        let c = keys(&[]);
        assert_eq!(c.eval_text("6/2(1+2)").unwrap(), "1");
    }
}
#[cfg(test)]
mod parity_tests {
    use super::*;
    fn eval(s: &str) -> String { Calc::new().eval_text(s).unwrap() }
    #[test] fn vectors() {
        assert_eq!(eval("1/2+1/3"), "0.8333333333");
        assert_eq!(eval("6/2(1+2)"), "1");
        assert_eq!(eval("2(3+4)"), "14");
        assert_eq!(eval("sin(30)"), "0.5");
        assert_eq!(eval("log(100)"), "2");
        assert_eq!(eval("√(12)"), "3.464101615");
        assert_eq!(eval("5!"), "120");
        assert_eq!(eval("10nCr3"), "120");
        assert_eq!(eval("10nPr3"), "720");
        assert_eq!(eval("∫(X²,0,1)"), "0.3333333333");
        assert_eq!(eval("Σ(X,1,100)"), "5050");
        assert_eq!(eval("d/dx(X²,3)"), "6");
    }
    #[test] fn ans_chaining_keeps_15_digits() {
        // 1÷3= then Ans×3-1= : the stored Ans is 0.333333333333333,
        // so the result is -1×10^-15, not the float residue.
        let mut c = Calc::new();
        for k in [0, 65, 32, 96] { c.press(k); } // 1÷3=
        for k in [97, 49, 32, 64, 0, 96] { c.press(k); } // Ans×3-1=
        assert_eq!(c.result_text(), "-1×10^-15");
        // 0.1+0.2-0.3 is exactly zero in decimal arithmetic.
        let c = Calc::new();
        assert_eq!(c.eval_text("0.1+0.2-0.3").unwrap(), "0");
        assert_eq!(c.eval_text("123456789012345+1").unwrap(), "1.23456789×10^14");
        assert_eq!(c.eval_text("999999999999999+1").unwrap(), "1×10^15");
        assert_eq!(c.eval_text("1E99×10").unwrap_err(), "Math ERROR");
        assert_eq!(c.eval_text("1E-99÷10").unwrap(), "0");
    }
    #[test] fn exact_forms() {
        let mut c = Calc::new();
        for k in [0,5,16,48,0,5,32,96] { c.press(k); } // 1/2+1/3=
        assert_eq!(c.result_text(), "5/6");
    }
    #[test] fn mathio_stacks_fraction_and_result() {
        // 1/2+1/3= renders numerator/bar/denominator, exact 5/6 stacked.
        let mut c = Calc::new();
        for k in [0,5,16,48,0,5,32,96] { c.press(k); }
        let screen = c.render();
        let row_px = |y: usize| (0..96).filter(|x| screen[(y+1)*16 + x/8] & (0x80 >> (x%8)) != 0).count();
        assert!(row_px(6) >= 10, "expression fraction bars");
        assert!(row_px(25) >= 4, "result fraction bar");
    }
    #[test] fn lineio_stays_flat() {
        // SHIFT+MODE, 2:LineIO, then 3/4 — no stacked bar row.
        let mut c = Calc::new();
        for k in [7,71,16,32,5,1] { c.press(k); }
        let flat = c.render();
        let mut m = Calc::new();
        for k in [32,5,1] { m.press(k); }
        assert_ne!(flat, m.render());
        let px = |s: &[u8;512], x: usize, y: usize| s[(y+1)*16 + x/8] & (0x80 >> (x%8)) != 0;
        // Fraction bar ends at (0,6)/(4,6); flat `3/4` bottom row is clear there.
        assert!(px(&m.render(), 0, 6) && px(&m.render(), 4, 6), "mathio bar");
        assert!(!px(&flat, 0, 6) && !px(&flat, 4, 6), "lineio has no bar");
    }
    #[test] fn mathio_root_and_power_keys() {
        // √(12) shows a vinculum; 2^10 a raised exponent.
        let mut c = Calc::new();
        for k in [21,0,16] { c.press(k); }
        let screen = c.render();
        let top = (0..96).filter(|x| screen[2*16 + x/8] & (0x80 >> (x%8)) != 0).count();
        assert!(top >= 12, "vinculum row");
        let mut p = Calc::new();
        for k in [16,53,0,100] { p.press(k); } // 2^10
        let screen = p.render();
        let raised = (0..96).any(|x| screen[2*16 + x/8] & (0x80 >> (x%8)) != 0);
        assert!(raised, "exponent above base");
    }
    #[test] fn basen_hex_logical_keys() {
        let keys = |codes: &[u32]| { let mut c = Calc::new(); for &k in codes { c.press(k); } c };
        // MODE 4:BASE-N, 2:HEX, F F, BASE-menu 1:and, 0 F, =
        let c = keys(&[71, 1, 16, 84, 84, 86, 0, 100, 84, 96]);
        assert_eq!(c.result_text(), "0000000F"); // HEX pads to 8
    }
    #[test] fn basen_dec_not_and_bin_digit_rejection() {
        let keys = |codes: &[u32]| { let mut c = Calc::new(); for &k in codes { c.press(k); } c };
        // MODE 4, 1:DEC, BASE-menu 5:Not(, 0, ), =
        let c = keys(&[71, 1, 0, 86, 17, 100, 51, 96]);
        assert_eq!(c.result_text(), "-1");
        // MODE 4, 4:BIN, 1, 2 (rejected in BIN), 1, =
        let c = keys(&[71, 1, 1, 0, 16, 0, 96]);
        assert_eq!(c.result_text(), "0000000000000011"); // BIN pads to 16
    }
    #[test] fn mode_menu_opens() {
        let mut c = Calc::new();
        c.press(71);
        assert!(c.render().iter().any(|b| *b != 0));
    }
    fn mat_calc() -> Calc {
        let mut c = Calc::new();
        c.set_matrix(0, vec![vec![2.0, 1.0], vec![1.0, 1.0]]); // MatA
        c.set_matrix(1, vec![vec![2.0, 1.0], vec![1.0, 2.0]]); // MatB
        c
    }
    #[test] fn matrix_expression_algebra() {
        let c = mat_calc();
        let ev = |s: &str| c.eval_text(s).unwrap();
        assert_eq!(ev("MatA+MatB"), "[4 2; 2 3]");
        assert_eq!(ev("MatA-MatB"), "[0 0; 0 -1]");
        assert_eq!(ev("MatA×MatB"), "[5 4; 3 3]");
        assert_eq!(ev("(MatA)(MatB)"), "[5 4; 3 3]");
        assert_eq!(ev("3×MatA"), "[6 3; 3 3]");
        assert_eq!(ev("MatA×3"), "[6 3; 3 3]");
        assert_eq!(ev("2MatA"), "[4 2; 2 2]");
        assert_eq!(ev("(1+2)×MatA"), "[6 3; 3 3]");
        assert_eq!(ev("MatA÷2"), "[1 0.5; 0.5 0.5]");
        assert_eq!(ev("-MatA"), "[-2 -1; -1 -1]");
        assert_eq!(ev("det(MatA)"), "1");
        assert_eq!(ev("det(MatA+MatB)"), "8");
        assert_eq!(ev("2×det(MatB)+1"), "7");
        assert_eq!(ev("MatA^-1"), "[1 -1; -1 2]");
        assert_eq!(ev("det(MatA^-1)"), "1");
        assert_eq!(ev("MatA^-1×MatB"), "[1 -1; 0 3]");
        assert_eq!(ev("(MatA+MatB)^-1"), "[0.375 -0.25; -0.25 0.5]");
        assert_eq!(ev("MatA²"), "[5 3; 3 2]");
        assert_eq!(ev("MatA³"), "[13 8; 8 5]");
        assert_eq!(ev("Trn(MatA)"), "[2 1; 1 1]");
        assert_eq!(ev("Abs(-3)"), "3");
    }
    #[test] fn matrix_larger_and_rectangular_dims() {
        let mut c = mat_calc();
        // 3×3 determinant and inverse round-trip.
        c.set_matrix(0, vec![vec![2.0, 1.0, 3.0], vec![1.0, 0.0, 2.0], vec![3.0, 2.0, 1.0]]);
        assert_eq!(c.eval_text("det(MatA)").unwrap(), "3");
        assert_eq!(c.eval_text("MatA^-1×MatA").unwrap(), "[1 0 0; 0 1 0; 0 0 1]");
        assert_eq!(c.eval_text("MatA+MatA").unwrap(), "[4 2 6; 2 0 4; 6 4 2]");
        // Rectangular: transpose, compatible product, elementwise Abs.
        c.set_matrix(0, vec![vec![2.0, 1.0], vec![1.0, 1.0]]);
        c.set_matrix(2, vec![vec![1.0, 2.0, 3.0], vec![4.0, 5.0, 6.0]]); // MatC 2×3
        assert_eq!(c.eval_text("Trn(MatC)").unwrap(), "[1 4; 2 5; 3 6]");
        assert_eq!(c.eval_text("MatA×MatC").unwrap(), "[6 9 12; 5 7 9]");
        assert_eq!(c.eval_text("MatC×Trn(MatC)").unwrap(), "[14 32; 32 77]");
        c.set_matrix(2, vec![vec![-1.0, 2.0], vec![-3.0, 4.0]]);
        assert_eq!(c.eval_text("Abs(MatC)").unwrap(), "[1 2; 3 4]");
        // Column vector as a 3×1 matrix: MatA^-1×MatB solves a system.
        c.set_matrix(1, vec![vec![3.0], vec![2.0]]);
        assert_eq!(c.eval_text("MatA^-1×MatB").unwrap(), "[1; 1]");
    }
    #[test] fn matrix_errors() {
        let mut c = mat_calc();
        assert_eq!(c.eval_text("MatC").unwrap_err(), "Dimension ERROR"); // undefined
        assert_eq!(c.eval_text("MatAns").unwrap_err(), "Dimension ERROR");
        c.set_matrix(2, vec![vec![1.0, 2.0, 3.0], vec![4.0, 5.0, 6.0]]);
        assert_eq!(c.eval_text("MatA+MatC").unwrap_err(), "Dimension ERROR");
        assert_eq!(c.eval_text("MatC×MatA").unwrap_err(), "Dimension ERROR");
        assert_eq!(c.eval_text("det(MatC)").unwrap_err(), "Dimension ERROR");
        assert_eq!(c.eval_text("MatC^-1").unwrap_err(), "Dimension ERROR");
        assert_eq!(c.eval_text("MatA+1").unwrap_err(), "Math ERROR");
        assert_eq!(c.eval_text("1÷MatA").unwrap_err(), "Math ERROR");
        c.set_matrix(2, vec![vec![1.0, 2.0], vec![2.0, 4.0]]); // singular
        assert_eq!(c.eval_text("det(MatC)").unwrap(), "0");
        assert_eq!(c.eval_text("MatC^-1").unwrap_err(), "Math ERROR");
    }
    #[test] fn vector_expression_algebra() {
        let mut c = Calc::new();
        c.set_vector(0, vec![1.0, 2.0]); // VctA
        c.set_vector(1, vec![3.0, 4.0]); // VctB
        c.set_vector(2, vec![2.0, -1.0, 2.0]); // VctC
        let ev = |s: &str| c.eval_text(s).unwrap();
        assert_eq!(ev("VctA+VctB"), "(4, 6)");
        assert_eq!(ev("3×VctA-VctB"), "(0, 2)");
        assert_eq!(ev("2VctA"), "(2, 4)");
        assert_eq!(ev("VctA÷2"), "(0.5, 1)");
        assert_eq!(ev("-VctA"), "(-1, -2)");
        assert_eq!(ev("VctA·VctB"), "11");
        assert_eq!(ev("VctA Dot VctB"), "11");
        assert_eq!(ev("(VctA·VctB)×2"), "22");
        assert_eq!(ev("VctA×VctB"), "(0, 0, -2)");
        assert_eq!(ev("Abs(VctC)"), "3");
        // Angle between vectors, in the current angle unit.
        assert_eq!(ev("Angle(VctA,VctB)"), "10.30484647");
        assert_eq!(ev("Angle(VctB,VctA)"), "10.30484647");
        assert_eq!(ev("Angle(VctA,VctA)"), "0");
        assert_eq!(ev("Abs(VctA)"), "2.236067977");
        // 3-dimensional dot/cross.
        c.set_vector(0, vec![1.0, 2.0, 3.0]);
        c.set_vector(1, vec![4.0, 5.0, 6.0]);
        assert_eq!(c.eval_text("VctA·VctB").unwrap(), "32");
        assert_eq!(c.eval_text("VctA×VctB").unwrap(), "(-3, 6, -3)");
        assert_eq!(c.eval_text("VctA+VctC").unwrap(), "(3, 1, 5)");
        // Errors.
        c.set_vector(1, vec![3.0, 4.0]);
        assert_eq!(c.eval_text("Angle(VctA,VctB)").unwrap_err(), "Dimension ERROR");
        c.set_vector(1, vec![0.0, 0.0, 0.0]);
        assert_eq!(c.eval_text("Angle(VctA,VctB)").unwrap_err(), "Math ERROR");
        assert_eq!(c.eval_text("Angle(VctA)").unwrap_err(), "Syntax ERROR");
        assert_eq!(c.eval_text("Angle(1,VctA)").unwrap_err(), "Math ERROR");
        c.set_vector(1, vec![3.0, 4.0]);
        assert_eq!(c.eval_text("VctA·VctB").unwrap_err(), "Dimension ERROR");
        assert_eq!(c.eval_text("VctA×VctB").unwrap_err(), "Dimension ERROR");
        assert_eq!(c.eval_text("VctA+1").unwrap_err(), "Math ERROR");
        assert_eq!(Calc::new().eval_text("VctA").unwrap_err(), "Dimension ERROR");
    }
    #[test] fn matrix_mode_key_flow() {
        // MODE 6 (MATRIX), MatA, 2×2, elements; SHIFT+4 Data MatB 2×2;
        // AC, MatA×MatB=, then +MatA continues from MatAns, det wraps it.
        let mut c = Calc::new();
        let press = |c: &mut Calc, codes: &[u32]| for &k in codes { c.press(k); };
        press(&mut c, &[71, 33, 0, 17]); // MODE MATRIX, MatA, 2×2
        press(&mut c, &[16, 96, 0, 96, 0, 96, 0, 96]); // 2=1=1=1=
        assert_eq!(c.result_text(), "[2 1; 1 1]");
        press(&mut c, &[7, 1, 16, 16, 17]); // SHIFT+4, Data, MatB, 2×2
        press(&mut c, &[16, 96, 0, 96, 0, 96, 16, 96]); // 2=1=1=2=
        press(&mut c, &[66]); // AC
        press(&mut c, &[7, 1, 32, 49, 7, 1, 1, 96]); // MatA × MatB =
        assert_eq!(c.result_text(), "[5 4; 3 3]");
        press(&mut c, &[48, 7, 1, 32, 96]); // + MatA = (MatAns continuation)
        assert_eq!(c.result_text(), "[7 5; 4 4]");
        press(&mut c, &[7, 1, 2, 51, 96]); // SHIFT+4 det, ) = -> det(MatAns)
        assert_eq!(c.result_text(), "8");
        press(&mut c, &[7, 1, 32, 70, 96]); // MatA x^-1 =
        assert_eq!(c.result_text(), "[1 -1; -1 2]");
    }
    #[test] fn vector_mode_key_flow() {
        // MODE 8 (VECTOR), VctA 2-dim (1,2); SHIFT+5 Data VctB (3,4);
        // AC, VctA+VctB=, Dot continuation VctAns·VctB=.
        let mut c = Calc::new();
        let press = |c: &mut Calc, codes: &[u32]| for &k in codes { c.press(k); };
        press(&mut c, &[71, 18, 0, 16]); // MODE VECTOR, VctA, dim 2
        press(&mut c, &[0, 96, 16, 96]); // 1=2=
        assert_eq!(c.result_text(), "(1, 2)");
        press(&mut c, &[7, 17, 16, 16, 16]); // SHIFT+5, Data, VctB, dim 2
        press(&mut c, &[32, 96, 1, 96]); // 3=4=
        press(&mut c, &[66]); // AC
        press(&mut c, &[7, 17, 32, 48, 7, 17, 1, 96]); // VctA + VctB =
        assert_eq!(c.result_text(), "(4, 6)");
        press(&mut c, &[7, 17, 2, 7, 17, 1, 96]); // Dot VctB = (VctAns·VctB)
        assert_eq!(c.result_text(), "36");
        press(&mut c, &[7, 17, 32, 49, 7, 17, 1, 96]); // VctA × VctB =
        assert_eq!(c.result_text(), "(0, 0, -2)");
    }
}
#[cfg(test)]
mod stat_key_tests {
    use super::*;
    // Key codes: SHIFT=7 MODE=71 AC=66 DEL=50 ==96, arrows
    // left=38 right=55 up=39 down=54, digits below.
    const LEFT: u32 = 38;
    const RIGHT: u32 = 55;
    const UP: u32 = 39;
    const DOWN: u32 = 54;
    fn d(n: u32) -> u32 {
        match n { 0=>100, 1=>0, 2=>16, 3=>32, 4=>1, 5=>17, 6=>33, 7=>2, 8=>18, 9=>34, _=>panic!() }
    }
    fn press(c: &mut Calc, codes: &[u32]) {
        for &k in codes { c.press(k); }
    }
    /// AC, then SHIFT+1, then the given menu digits, then =.
    /// (Calculation-screen numbering: 3:Sum 4:Var 5:Reg/Distr 6:MinMax.)
    fn stat_token(c: &mut Calc, menu: &[u32]) -> String {
        press(c, &[66, 7, d(1)]);
        for &m in menu { c.press(d(m)); }
        c.press(96);
        c.result_text()
    }
    /// Enter one editor column top-down: values with = after each,
    /// as the manual enters the x column, then y / FREQ.
    fn enter_column(c: &mut Calc, values: &[&[u32]]) {
        for v in values {
            press(c, v);
            c.press(96);
        }
    }
    /// Move to the top of the next column after entering `rows`
    /// values down the current one.
    fn next_column_top(c: &mut Calc, rows: usize) {
        c.press(RIGHT);
        for _ in 0..rows { c.press(UP); }
    }

    #[test]
    fn linear_with_frequency_and_estimates() {
        let mut c = Calc::new();
        // SHIFT MODE, down to SETUP page 2, 3:FreqOn
        press(&mut c, &[7, 71, DOWN, d(3)]);
        // MODE 3:STAT 2:A+BX editor, columns x / y / FREQ.
        // Rows (x,y,f) = (1,3,2), (2,5,1), entered column by column.
        press(&mut c, &[71, d(3), d(2)]);
        enter_column(&mut c, &[&[d(1)], &[d(2)]]);
        next_column_top(&mut c, 2);
        enter_column(&mut c, &[&[d(3)], &[d(5)]]);
        next_column_top(&mut c, 2);
        enter_column(&mut c, &[&[d(2)], &[d(1)]]);
        c.press(66); // AC to the calculation screen, data retained
        // Fit is y = 1 + 2x (frequency-weighted), r = 1.
        assert_eq!(stat_token(&mut c, &[5, 1]), "1"); // Reg A
        assert_eq!(stat_token(&mut c, &[5, 2]), "2"); // Reg B
        assert_eq!(stat_token(&mut c, &[5, 3]), "1"); // r
        // Sum / Var / MinMax tokens honour the frequency column.
        assert_eq!(stat_token(&mut c, &[3, 2]), "4"); // Σx = 1·2+2
        assert_eq!(stat_token(&mut c, &[4, 1]), "3"); // n = 2+1 (Var menu)
        assert_eq!(stat_token(&mut c, &[4, 2]), "1.333333333"); // x̄
        assert_eq!(stat_token(&mut c, &[6, 3]), "3"); // minY
        // Estimates: type the value, SHIFT+1 5:Reg, then ŷ / x̂.
        press(&mut c, &[66, d(1), d(0), 7, d(1), d(5), d(5), 96]);
        assert_eq!(c.result_text(), "21"); // 10ŷ
        press(&mut c, &[66, d(2), d(1), 7, d(1), d(5), d(4), 96]);
        assert_eq!(c.result_text(), "10"); // 21x̂
    }

    #[test]
    fn one_var_summary_tokens() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]); // MODE STAT 1-VAR editor
        enter_column(&mut c, &[&[d(1), d(0)], &[d(2), d(0)]]);
        c.press(66); // AC
        assert_eq!(stat_token(&mut c, &[4, 2]), "15"); // x̄
        assert_eq!(stat_token(&mut c, &[4, 3]), "5"); // σx
        assert_eq!(stat_token(&mut c, &[4, 4]), "7.071067812"); // sx
        assert_eq!(stat_token(&mut c, &[6, 1]), "10"); // minX (6:MinMax; 5 is Distr in 1-VAR)
        assert_eq!(stat_token(&mut c, &[6, 2]), "20"); // maxX
    }

    #[test]
    fn one_var_frequency_column() {
        let mut c = Calc::new();
        press(&mut c, &[7, 71, DOWN, d(3)]); // FreqOn
        press(&mut c, &[71, d(3), d(1)]); // 1-VAR, columns x / FREQ
        // (x,f) = (10,3), (20,1), entered column by column.
        enter_column(&mut c, &[&[d(1), d(0)], &[d(2), d(0)]]);
        next_column_top(&mut c, 2);
        enter_column(&mut c, &[&[d(3)], &[d(1)]]);
        c.press(66);
        assert_eq!(stat_token(&mut c, &[4, 1]), "4"); // n
        assert_eq!(stat_token(&mut c, &[4, 2]), "12.5"); // x̄
    }

    #[test]
    fn quadratic_coefficients_and_both_x_estimates() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(3)]); // MODE STAT _+CX2
        // y = 1 - 2x + 3x² through (0,1), (1,2), (2,9)
        enter_column(&mut c, &[&[d(0)], &[d(1)], &[d(2)]]);
        next_column_top(&mut c, 3);
        enter_column(&mut c, &[&[d(1)], &[d(2)], &[d(9)]]);
        c.press(66);
        assert_eq!(stat_token(&mut c, &[5, 3]), "3"); // C
        press(&mut c, &[66, d(9), 7, d(1), d(5), d(4), 96]);
        assert_eq!(c.result_text(), "2"); // 9x̂1
        press(&mut c, &[66, d(9), 7, d(1), d(5), d(5), 96]);
        assert_eq!(c.result_text(), "-1.333333333"); // 9x̂2
        press(&mut c, &[66, d(3), 7, d(1), d(5), d(6), 96]);
        assert_eq!(c.result_text(), "22"); // 3ŷ
    }

    #[test]
    fn inverse_type_via_keys() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(8)]); // MODE STAT 1/X, y = 1 + 6/x
        enter_column(&mut c, &[&[d(1)], &[d(2)], &[d(3)]]);
        next_column_top(&mut c, 3);
        enter_column(&mut c, &[&[d(7)], &[d(4)], &[d(3)]]);
        c.press(66);
        press(&mut c, &[66, d(6), 7, d(1), d(5), d(5), 96]);
        assert_eq!(c.result_text(), "2"); // 6ŷ
    }

    #[test]
    fn invalid_stat_type_digit_stays_in_menu() {
        let mut c = Calc::new();
        // 9 is not a STAT type; the menu must still accept 1 afterwards.
        press(&mut c, &[71, d(3), d(9), d(1)]);
        enter_column(&mut c, &[&[d(5)]]);
        c.press(66);
        assert_eq!(stat_token(&mut c, &[4, 2]), "5");
    }

    #[test]
    fn paired_type_switch_keeps_data_single_switch_and_exit_clear_it() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(2)]); // STAT A+BX, y = 1 + 2x
        enter_column(&mut c, &[&[d(1)], &[d(2)]]);
        next_column_top(&mut c, 2);
        enter_column(&mut c, &[&[d(3)], &[d(5)]]);
        c.press(66);
        // Switching to another paired type (lnX) keeps the data;
        // switching back, the fit is still there.
        press(&mut c, &[7, d(1), d(1), d(4), 66]); // SHIFT+1 Type lnX, AC
        press(&mut c, &[7, d(1), d(1), d(2), 66]); // SHIFT+1 Type A+BX, AC
        assert_eq!(stat_token(&mut c, &[5, 1]), "1");
        // Switching to single-variable deletes it.
        press(&mut c, &[66, 7, d(1), d(1), d(1), 66]); // Type 1-VAR, AC
        assert_eq!(stat_token(&mut c, &[4, 2]), "Math ERROR");
        // Leaving STAT mode deletes it too.
        press(&mut c, &[66, 7, d(1), d(2)]); // SHIFT+1 Data (editor)
        enter_column(&mut c, &[&[d(7)]]);
        press(&mut c, &[66, 71, d(1)]); // AC, MODE COMP
        press(&mut c, &[71, d(3), d(1), 66]); // MODE STAT 1-VAR, AC
        assert_eq!(stat_token(&mut c, &[4, 2]), "Math ERROR");
    }

    #[test]
    fn stat_tokens_without_data_are_math_errors() {
        let c = Calc::new();
        assert!(c.eval_text("Σx").is_err());
        assert!(c.eval_text("10ŷ").is_err());
        // ...while ordinary expressions containing n/r still work.
        assert_eq!(c.eval_text("sin(30)").unwrap(), "0.5");
    }

    #[test]
    fn editor_grid_display_and_cursor_navigation() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(2)]); // A+BX editor, x / y columns
        // Header plus three lines; cursor on the first x cell.
        assert_eq!(c.result_text(), "       x       y\n>\n\n");
        enter_column(&mut c, &[&[d(1), d(7), d(0)], &[d(1), d(7), d(3)]]);
        // Cursor moved down past the data; y cells default to 0.
        assert_eq!(
            c.result_text(),
            "       x       y\n     170       0\n     173       0\n>"
        );
        // Right into the y column, up to its top, fill it.
        next_column_top(&mut c, 2);
        assert_eq!(c.result_text().lines().nth(1), Some("     170>      0"));
        enter_column(&mut c, &[&[d(6), d(6)], &[d(6), d(8)]]);
        assert_eq!(
            c.result_text(),
            "       x       y\n     170      66\n     173      68\n        >"
        );
        // Left/up/down move between cells without changing data.
        press(&mut c, &[LEFT, UP, UP]);
        assert_eq!(c.result_text().lines().nth(1), Some(">    170      66"));
        press(&mut c, &[DOWN]);
        assert_eq!(c.result_text().lines().nth(2), Some(">    173      68"));
        // Typing replaces the cell; = commits and moves down.
        press(&mut c, &[d(9), d(9)]);
        assert_eq!(c.result_text().lines().nth(2), Some(">     99      68"));
        c.press(96);
        assert_eq!(c.result_text().lines().nth(2), Some("      99      68"));
        c.press(66);
        assert_eq!(stat_token(&mut c, &[3, 2]), "269"); // Σx = 170+99
    }

    #[test]
    fn editor_freq_column_display_and_defaults() {
        let mut c = Calc::new();
        press(&mut c, &[7, 71, DOWN, d(3)]); // FreqOn
        press(&mut c, &[71, d(3), d(1)]); // 1-VAR, x / FREQ
        assert_eq!(c.result_text().lines().next(), Some("       x    FREQ"));
        enter_column(&mut c, &[&[d(1)], &[d(2)]]);
        // FREQ defaults to 1 on entered lines.
        assert_eq!(
            c.result_text(),
            "       x    FREQ\n       1       1\n       2       1\n>"
        );
        // Paired with FREQ shows all three columns.
        press(&mut c, &[66, 7, d(1), d(1), d(2)]); // Type A+BX (clears: single->paired)
        assert_eq!(c.result_text().lines().next(), Some("     x    y FREQ"));
    }

    #[test]
    fn editor_delete_line_and_delete_all() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        enter_column(&mut c, &[&[d(1), d(0)], &[d(2), d(0)], &[d(3), d(0)]]);
        // DEL with uncommitted input deletes a character, not a line.
        press(&mut c, &[d(9), d(9), 50]);
        assert_eq!(c.result_text().lines().nth(3), Some(">              9"));
        press(&mut c, &[50]); // input now empty
        // DEL on a data line deletes the whole line, below shifts up.
        press(&mut c, &[UP, UP, 50]); // cursor to 20 line, delete it
        // The scroll window stays put: lines 2-4, 30 now on line 2.
        assert_eq!(
            c.result_text(),
            "               x\n>             30\n\n"
        );
        c.press(66);
        assert_eq!(stat_token(&mut c, &[4, 2]), "20"); // mean of 10, 30
        // SHIFT+1 2:Data re-enters with data; 3:Edit 2:Del-A clears all.
        press(&mut c, &[66, 7, d(1), d(2), UP]);
        assert!(c.result_text().contains("10"));
        press(&mut c, &[7, d(1), d(3), d(2)]);
        assert_eq!(c.result_text(), "               x\n>\n\n");
        c.press(66);
        assert_eq!(stat_token(&mut c, &[4, 2]), "Math ERROR");
    }

    #[test]
    fn editor_insert_line_via_edit_menu() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        enter_column(&mut c, &[&[d(1), d(0)], &[d(3), d(0)]]);
        press(&mut c, &[UP]); // cursor on the 30 line
        // SHIFT+1 (editor menu) 3:Edit 1:Ins inserts a line there.
        press(&mut c, &[7, d(1), d(3), d(1)]);
        assert_eq!(
            c.result_text(),
            "               x\n              10\n>              0\n              30"
        );
        // Fill the inserted line, then AC and check the mean.
        press(&mut c, &[d(2), d(0), 96, 66]);
        assert_eq!(stat_token(&mut c, &[4, 2]), "20");
        // The editor menu's value submenus are shifted by Edit:
        // SHIFT+1 5:Var 2:x̄ from inside the editor.
        press(&mut c, &[66, 7, d(1), d(2), 7, d(1), d(5), d(2), 96]);
        assert_eq!(c.result_text(), "20");
    }

    #[test]
    fn editor_scrolling_and_reentry_edit() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        for v in 1..=6u32 {
            press(&mut c, &[d(v), 96]);
        }
        // Six lines entered, cursor on the blank seventh: the grid
        // scrolled so lines 5-7 are visible under the header.
        assert_eq!(
            c.result_text(),
            "               x\n               5\n               6\n>"
        );
        // Up scrolls back; AC, then Data re-entry keeps the data
        // and an edited cell changes the statistics.
        press(&mut c, &[UP, UP, UP, UP, UP, UP]);
        assert_eq!(c.result_text().lines().nth(1), Some(">              1"));
        press(&mut c, &[66, 7, d(1), d(2)]); // AC, SHIFT+1 Data
        assert!(c.result_text().contains("1"));
        press(&mut c, &[d(7), 96, 66]); // replace first cell with 7
        assert_eq!(stat_token(&mut c, &[3, 2]), "27"); // 7+2+3+4+5+6
    }

    #[test]
    fn editor_row_limits() {
        // 1-VAR, FREQ off: 80 lines. The 81st value replaces the
        // last line instead of extending past the limit.
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        for _ in 0..80 {
            press(&mut c, &[d(1), 96]);
        }
        press(&mut c, &[d(9), 96]);
        c.press(66);
        assert_eq!(stat_token(&mut c, &[4, 1]), "80"); // n
        assert_eq!(stat_token(&mut c, &[3, 2]), "88"); // 79·1 + 9

        // Paired, FREQ off: 40 lines.
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(2)]);
        for _ in 0..40 {
            press(&mut c, &[d(1), 96]);
        }
        press(&mut c, &[d(9), 96, 66]);
        assert_eq!(stat_token(&mut c, &[4, 1]), "40");
        assert_eq!(stat_token(&mut c, &[3, 2]), "48"); // 39·1 + 9

        // Paired with FREQ: 26 lines; inserting at the limit is
        // refused with Insufficient MEM and returns to the editor.
        let mut c = Calc::new();
        press(&mut c, &[7, 71, DOWN, d(3)]); // FreqOn
        press(&mut c, &[71, d(3), d(2)]);
        for _ in 0..26 {
            press(&mut c, &[d(1), 96]);
        }
        press(&mut c, &[7, d(1), d(3), d(1)]); // Edit Ins at the limit
        assert_eq!(c.result_text(), "Insufficient MEM");
        c.press(66); // back to the editor, data intact
        assert!(c.result_text().contains("FREQ"));
        c.press(66); // AC to calculation screen
        assert_eq!(stat_token(&mut c, &[4, 1]), "26");
    }

    #[test]
    fn editor_cell_expressions_negatives_and_errors() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        // A cell takes an expression; (-5) and 1/2 commit as values.
        press(&mut c, &[4, d(5), 96]); // (-)5 =
        press(&mut c, &[d(1), 5, d(2), 96]); // 1/2 = (fraction key)
        c.press(66);
        assert_eq!(stat_token(&mut c, &[3, 2]), "-4.5"); // Σx
        // A cell that does not evaluate errors and returns to the
        // grid on AC with the entered data unchanged.
        press(&mut c, &[66, 7, d(1), d(2), DOWN, DOWN]);
        press(&mut c, &[d(1), 65, d(0), 96]); // 1÷0 =
        assert_eq!(c.result_text(), "Math ERROR");
        c.press(66);
        assert!(c.result_text().contains("-5"));
        c.press(66);
        assert_eq!(stat_token(&mut c, &[4, 1]), "2"); // n unchanged
        // Empty = moves down a column without creating a line, and
        // an arrow commits a typed value before moving.
        press(&mut c, &[66, 7, d(1), d(2), UP, UP, 96, 96]);
        assert!(c.result_text().lines().nth(3).unwrap().starts_with('>'));
        press(&mut c, &[d(9), UP]); // type 9, arrow commits it
        c.press(66);
        assert_eq!(stat_token(&mut c, &[4, 1]), "3");
        assert_eq!(stat_token(&mut c, &[3, 2]), "4.5");
    }

    #[test]
    fn editor_freq_format_change_clears_and_returns() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        enter_column(&mut c, &[&[d(1), d(0)]]);
        // SHIFT+MODE, down, 3:FreqOn from inside the editor: the
        // format change deletes the data and returns to the grid,
        // now with the FREQ column.
        press(&mut c, &[7, 71, DOWN, d(3)]);
        assert_eq!(c.result_text(), "       x    FREQ\n>\n\n");
        // The pixel rendering inverts the cursor cell: moving the
        // cursor right changes the frame.
        let before = c.render();
        c.press(RIGHT);
        assert_ne!(before, c.render());
        assert_eq!(c.result_text().lines().nth(1), Some("        >"));
    }

    #[test]
    fn editor_ac_retains_data_and_menu_cancel_returns() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        enter_column(&mut c, &[&[d(4)], &[d(8)]]);
        // SHIFT+1 in the editor, AC cancels back to the grid.
        press(&mut c, &[7, d(1), 66]);
        assert!(c.result_text().contains('x'));
        assert!(c.result_text().contains('4'));
        // MODE menu opened from the editor also cancels back.
        press(&mut c, &[71, 66]);
        assert!(c.result_text().contains('8'));
        // AC leaves for the calculation screen; SHIFT+1 works there.
        c.press(66);
        assert_eq!(stat_token(&mut c, &[4, 2]), "6");
    }

    #[test]
    fn distr_menu_and_higher_sums() {
        // 1-VAR data 10, 20: mean 15, sigma 5.
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        enter_column(&mut c, &[&[d(1), d(0)], &[d(2), d(0)]]);
        c.press(66);
        // 20▶t = (20-15)/5 = 1 (SHIFT+1 5:Distr 4).
        press(&mut c, &[66, d(2), d(0), 7, d(1), d(5), d(4), 96]);
        assert_eq!(c.result_text(), "1");
        // P(Ans) then chains off that result.
        press(&mut c, &[66, 7, d(1), d(5), d(1), 97, 51, 96]); // P(Ans)
        assert_eq!(c.result_text(), "0.8413447461");
        // Q(0) = 0, R(0) = 1/2.
        press(&mut c, &[66, 7, d(1), d(5), d(2), d(0), 51, 96]);
        assert_eq!(c.result_text(), "0");
        press(&mut c, &[66, 7, d(1), d(5), d(3), d(0), 51, 96]);
        assert_eq!(c.result_text(), "0.5");
        // Quartiles of {10, 20}: Q1 = 10, med = 15, Q3 = 20.
        assert_eq!(stat_token(&mut c, &[6, 3]), "10");
        assert_eq!(stat_token(&mut c, &[6, 4]), "15");
        assert_eq!(stat_token(&mut c, &[6, 5]), "20");
        // Sum in 1-VAR offers only Σx²/Σx: pressing 6 (Σx³, a
        // paired-only item) leaves the Sum menu open, then 2 works.
        press(&mut c, &[66, 7, d(1), d(3), d(6), d(2), 96]);
        assert_eq!(c.result_text(), "30");

        // Paired: Sum 6/7/8 are Σx³/Σx²y/Σx⁴, and 5 is Reg, so
        // there is no Distr menu to open.
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(2)]); // A+BX (1,3),(2,5)
        enter_column(&mut c, &[&[d(1)], &[d(2)]]);
        next_column_top(&mut c, 2);
        enter_column(&mut c, &[&[d(3)], &[d(5)]]);
        c.press(66);
        assert_eq!(stat_token(&mut c, &[3, 6]), "9"); // Σx³
        assert_eq!(stat_token(&mut c, &[3, 7]), "23"); // Σx²y
        assert_eq!(stat_token(&mut c, &[3, 8]), "17"); // Σx⁴
        assert_eq!(stat_token(&mut c, &[3, 3]), "34"); // Σy²
        assert_eq!(stat_token(&mut c, &[3, 4]), "8"); // Σy
        assert_eq!(stat_token(&mut c, &[3, 5]), "13"); // Σxy
        // MinMax paired has no quartile items: 5 leaves it open.
        press(&mut c, &[66, 7, d(1), d(6), d(5), d(4), 96]);
        assert_eq!(c.result_text(), "5"); // maxY
    }

    #[test]
    fn distr_from_editor_and_constant_data_error() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        enter_column(&mut c, &[&[d(5)], &[d(5)]]); // constant: sigma 0
        // Editor menu: SHIFT+1 7:Distr 1:P( leaves the editor for
        // the calculation screen with P( inserted.
        press(&mut c, &[7, d(1), d(7), d(1), d(0), 51, 96]);
        assert_eq!(c.result_text(), "0.5");
        // ▶t on constant data (sigma 0) is a Math ERROR.
        press(&mut c, &[66, d(5), 7, d(1), d(5), d(4), 96]);
        assert_eq!(c.result_text(), "Math ERROR");
    }

    #[test]
    fn stat_decimal_accumulation_display() {
        // 0.1 and 0.2: Σx displays 0.3, not the f64 sum's tail.
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        enter_column(&mut c, &[&[d(0), 99, d(1)], &[d(0), 99, d(2)]]);
        c.press(66);
        assert_eq!(stat_token(&mut c, &[3, 2]), "0.3");
        assert_eq!(stat_token(&mut c, &[4, 2]), "0.15");
    }
}
