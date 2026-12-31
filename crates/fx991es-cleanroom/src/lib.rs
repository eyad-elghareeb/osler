//! Clean-room fx-991ES PLUS behaviour reimplementation.
//! Written from observable calculator behaviour and public manual
//! concepts only. No firmware is read, bundled, translated or required.

use std::sync::Mutex;

mod eval;
mod font;
mod state;

pub use state::Calc;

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
    #[test] fn exact_forms() {
        let mut c = Calc::new();
        for k in [0,5,16,48,0,5,32,96] { c.press(k); } // 1/2+1/3=
        assert_eq!(c.result_text(), "5/6");
    }
    #[test] fn mode_menu_opens() {
        let mut c = Calc::new();
        c.press(71);
        assert!(c.render().iter().any(|b| *b != 0));
    }
}
