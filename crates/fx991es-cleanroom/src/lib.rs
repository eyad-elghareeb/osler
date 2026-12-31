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
pub use stat::{regress, summarize, Regression, StatRow, StatType, Summary};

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
        assert_eq!(ev("Abs(VctA)"), "2.236067977");
        // 3-dimensional dot/cross.
        c.set_vector(0, vec![1.0, 2.0, 3.0]);
        c.set_vector(1, vec![4.0, 5.0, 6.0]);
        assert_eq!(c.eval_text("VctA·VctB").unwrap(), "32");
        assert_eq!(c.eval_text("VctA×VctB").unwrap(), "(-3, 6, -3)");
        assert_eq!(c.eval_text("VctA+VctC").unwrap(), "(3, 1, 5)");
        // Errors.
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
    // Key codes: SHIFT=7 MODE=71 AC=66 ==96 down=54, digits below.
    fn d(n: u32) -> u32 {
        match n { 0=>100, 1=>0, 2=>16, 3=>32, 4=>1, 5=>17, 6=>33, 7=>2, 8=>18, 9=>34, _=>panic!() }
    }
    fn press(c: &mut Calc, codes: &[u32]) {
        for &k in codes { c.press(k); }
    }
    /// AC, then SHIFT+1, then the given menu digits, then =.
    fn stat_token(c: &mut Calc, menu: &[u32]) -> String {
        press(c, &[66, 7, d(1)]);
        for &m in menu { c.press(d(m)); }
        c.press(96);
        c.result_text()
    }

    #[test]
    fn linear_with_frequency_and_estimates() {
        let mut c = Calc::new();
        // SHIFT MODE, down to SETUP page 2, 3:FreqOn
        press(&mut c, &[7, 71, 54, d(3)]);
        // MODE 3:STAT 2:A+BX; rows (x,y,f) = (1,3,2), (2,5,1); empty x ends
        press(&mut c, &[71, d(3), d(2)]);
        press(&mut c, &[d(1), 96, d(3), 96, d(2), 96]);
        press(&mut c, &[d(2), 96, d(5), 96, d(1), 96]);
        press(&mut c, &[96]);
        assert!(c.render().iter().any(|b| *b != 0));
        // Fit is y = 1 + 2x (frequency-weighted), r = 1.
        assert_eq!(stat_token(&mut c, &[5, 1]), "1"); // Reg A
        assert_eq!(stat_token(&mut c, &[5, 2]), "2"); // Reg B
        assert_eq!(stat_token(&mut c, &[5, 3]), "1"); // r
        // Sum / Var / MinMax tokens honour the frequency column.
        assert_eq!(stat_token(&mut c, &[3, 2]), "4"); // Σx = 1·2+2
        assert_eq!(stat_token(&mut c, &[3, 3]), "3"); // n = 2+1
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
        press(&mut c, &[71, d(3), d(1)]); // MODE STAT 1-VAR
        press(&mut c, &[d(1), d(0), 96, d(2), d(0), 96, 96]);
        assert_eq!(stat_token(&mut c, &[4, 2]), "15"); // x̄
        assert_eq!(stat_token(&mut c, &[4, 3]), "5"); // σx
        assert_eq!(stat_token(&mut c, &[4, 4]), "7.071067812"); // sx
        assert_eq!(stat_token(&mut c, &[5, 1]), "10"); // minX (5:MinMax in 1-VAR)
        assert_eq!(stat_token(&mut c, &[5, 2]), "20"); // maxX
    }

    #[test]
    fn one_var_frequency_column() {
        let mut c = Calc::new();
        press(&mut c, &[7, 71, 54, d(3)]); // FreqOn
        press(&mut c, &[71, d(3), d(1)]);
        // (x,f) = (10,3), (20,1)
        press(&mut c, &[d(1), d(0), 96, d(3), 96, d(2), d(0), 96, d(1), 96, 96]);
        assert_eq!(stat_token(&mut c, &[3, 3]), "4"); // n
        assert_eq!(stat_token(&mut c, &[4, 2]), "12.5"); // x̄
    }

    #[test]
    fn quadratic_coefficients_and_both_x_estimates() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(3)]); // MODE STAT _+CX2
        // y = 1 - 2x + 3x² through (0,1), (1,2), (2,9)
        press(&mut c, &[d(0), 96, d(1), 96, d(1), 96, d(2), 96, d(2), 96, d(9), 96, 96]);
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
        press(&mut c, &[d(1), 96, d(7), 96, d(2), 96, d(4), 96, d(3), 96, d(3), 96, 96]);
        press(&mut c, &[66, d(6), 7, d(1), d(5), d(5), 96]);
        assert_eq!(c.result_text(), "2"); // 6ŷ
    }

    #[test]
    fn invalid_stat_type_digit_stays_in_menu() {
        let mut c = Calc::new();
        // 9 is not a STAT type; the menu must still accept 1 afterwards.
        press(&mut c, &[71, d(3), d(9), d(1)]);
        press(&mut c, &[d(5), 96, 96]);
        assert_eq!(stat_token(&mut c, &[4, 2]), "5");
    }

    #[test]
    fn same_type_keeps_data_changing_type_clears_it() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(2)]); // STAT A+BX, y = 1 + 2x
        press(&mut c, &[d(1), 96, d(3), 96, d(2), 96, d(5), 96, 96]);
        // Leave to COMP and come back choosing A+BX again: data kept.
        press(&mut c, &[71, d(1), 71, d(3), d(2), 66]);
        assert_eq!(stat_token(&mut c, &[5, 1]), "1");
        // Changing to 1-VAR clears it: x̄ has no data to work on.
        press(&mut c, &[71, d(3), d(1), 96]);
        assert_eq!(stat_token(&mut c, &[4, 2]), "Math ERROR"); // no data: error screen, not the token
    }

    #[test]
    fn stat_tokens_without_data_are_math_errors() {
        let c = Calc::new();
        assert!(c.eval_text("Σx").is_err());
        assert!(c.eval_text("10ŷ").is_err());
        // ...while ordinary expressions containing n/r still work.
        assert_eq!(c.eval_text("sin(30)").unwrap(), "0.5");
    }
}
