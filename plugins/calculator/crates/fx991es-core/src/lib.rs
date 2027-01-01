//! fx-991ES PLUS C / 2nd edition emulator core (nX-U8/100), Rust + WASM.
//!
//! The CPU/machine core is adapted from devilAPI/casio-emu-rs (GPL-3.0-or-later),
//! itself ported from Fraserbc/u8_emu; see ../README.md and ../../../docs/NOTICE.md.  This crate adds the
//! fx-991ES PLUS C 2nd edition model (`CY-847A`, Ver.5.00.0022), raw VRAM/RAM
//! access, and a dependency-free C ABI so the same `.wasm` drops into a plain
//! web page today and an Osler first-party plugin surface later — no
//! wasm-bindgen glue, no imports, nothing to fetch.
//!
//! Firmware is never bundled.  The host writes a user-supplied 128 KiB ROM
//! image into `fx_rom_ptr()` and calls `fx_init()`.
//!
//! ABI (all `extern "C"`, exported from the wasm module):
//!   fx_rom_ptr() -> *mut u8        128 KiB staging buffer for the ROM
//!   fx_rom_len() -> usize          131072
//!   fx_init() -> i32               2 = 2nd edition CY-847A, 1 = Ver.4 LY727XA,
//!                                  0 = unknown signature (nothing started)
//!   fx_run(instructions: u32)      advance the machine
//!   fx_press_code(code: u32)       key matrix code: KO = code >> 4, KI = code & 0xF
//!                                  (0xFF = ON/reset), e.g. '1' = 0x00, '=' = 0x60
//!   fx_release()                   release a held key (mailbox keys are one-shot)
//!   fx_reset()                     ON button: reset CPU, RAM kept
//!   fx_screen_ptr() -> *const u8   raw VRAM, 32 rows x 16 bytes (row 0 = indicators)
//!   fx_screen_len() -> usize       512
//!   fx_ram_ptr() -> *mut u8        battery-backed RAM window (persist/restore)
//!   fx_ram_len() -> usize          0xE00 on ES PLUS
//!   fx_pc() -> u32, fx_cycles() -> u64 (as f64-friendly pair via fx_cycles_lo/hi)
//!   fx_model() -> i32              same codes as fx_init, 0 before init

pub mod bcd;
pub mod cpu;
pub mod keys;
pub mod machine;
pub mod model;
pub mod table;

use cpu::Cpu;
use machine::Machine;
use std::sync::Mutex;

pub const ROM_SIZE: usize = 0x20000;

struct State {
    machine: Machine,
    cpu: Cpu,
    model_code: i32,
}

static ROM: Mutex<[u8; ROM_SIZE]> = Mutex::new([0xFF; ROM_SIZE]);
static STATE: Mutex<Option<State>> = Mutex::new(None);
// Stable buffers the host reads after fx_run; refreshed on every call that
// can change them, so pointers never dangle across a state rebuild.
static SCREEN: Mutex<[u8; 512]> = Mutex::new([0; 512]);
static RAM: Mutex<[u8; 0xE00]> = Mutex::new([0; 0xE00]);

fn model_code(id: &str) -> i32 {
    match id {
        "fx991es-plus-c-2nd" => 2,
        "fx991es-plus-c" => 1,
        _ => 0,
    }
}

fn refresh_buffers(state: &State) {
    let vram = state.machine.vram_raw();
    let mut screen = SCREEN.lock().unwrap();
    screen[..vram.len().min(512)].copy_from_slice(&vram[..vram.len().min(512)]);
    drop(screen);
    let ram = state.machine.ram_bytes();
    let mut out = RAM.lock().unwrap();
    out[..ram.len().min(0xE00)].copy_from_slice(&ram[..ram.len().min(0xE00)]);
}

/// Native entry point (tests, future Osler host): start from ROM bytes.
/// Returns the model code, 0 for an unrecognised image.
pub fn init_from_rom(rom: &[u8]) -> i32 {
    let Some(mdl) = model::detect(rom) else {
        return 0;
    };
    let code = model_code(mdl.id);
    if code == 0 {
        return 0;
    }
    let mut machine = Machine::with_model(rom.to_vec(), mdl);
    let mut cpu = Cpu::new();
    cpu.reset(&mut machine);
    let state = State {
        machine,
        cpu,
        model_code: code,
    };
    refresh_buffers(&state);
    *STATE.lock().unwrap() = Some(state);
    code
}

pub fn run(instructions: u32) {
    let mut guard = STATE.lock().unwrap();
    if let Some(state) = guard.as_mut() {
        for _ in 0..instructions {
            state.machine.tick(&mut state.cpu);
        }
        refresh_buffers(state);
    }
}

/// Press by matrix code (`KO << 4 | KI`); 0xFF is ON/reset.
pub fn press_code(code: u32) {
    if code == 0xFF {
        reset();
        return;
    }
    let ki = 1u8 << (code & 0xF);
    let ko = 1u8 << ((code >> 4) & 0xF);
    let mut guard = STATE.lock().unwrap();
    if let Some(state) = guard.as_mut() {
        state.machine.press(ki, ko);
    }
}

pub fn release() {
    let mut guard = STATE.lock().unwrap();
    if let Some(state) = guard.as_mut() {
        state.machine.release();
    }
}

pub fn reset() {
    let mut guard = STATE.lock().unwrap();
    if let Some(state) = guard.as_mut() {
        state.cpu.reset(&mut state.machine);
        refresh_buffers(state);
    }
}

/// Restore a persisted RAM image (call after init, before running).
pub fn load_ram(data: &[u8]) {
    let mut guard = STATE.lock().unwrap();
    if let Some(state) = guard.as_mut() {
        state.machine.load_ram(data);
        refresh_buffers(state);
    }
}

pub fn screen() -> [u8; 512] {
    *SCREEN.lock().unwrap()
}

pub fn ram() -> [u8; 0xE00] {
    *RAM.lock().unwrap()
}

pub fn pc() -> u32 {
    STATE
        .lock()
        .unwrap()
        .as_ref()
        .map_or(0, |s| s.cpu.regs.pc as u32)
}

pub fn cycles() -> u64 {
    STATE
        .lock()
        .unwrap()
        .as_ref()
        .map_or(0, |s| s.cpu.cycles)
}

// ---------------------------------------------------------------------------
// C ABI / wasm exports.  Pointers point into the static buffers above; the
// host must re-read memory after any call (wasm memory can grow on init).
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn fx_rom_ptr() -> *mut u8 {
    ROM.lock().unwrap().as_mut_ptr()
}

#[no_mangle]
pub extern "C" fn fx_rom_len() -> usize {
    ROM_SIZE
}

#[no_mangle]
pub extern "C" fn fx_init() -> i32 {
    let rom = *ROM.lock().unwrap();
    init_from_rom(&rom)
}

#[no_mangle]
pub extern "C" fn fx_run(instructions: u32) {
    run(instructions)
}

#[no_mangle]
pub extern "C" fn fx_press_code(code: u32) {
    press_code(code)
}

#[no_mangle]
pub extern "C" fn fx_release() {
    release()
}

#[no_mangle]
pub extern "C" fn fx_reset() {
    reset()
}

#[no_mangle]
pub extern "C" fn fx_screen_ptr() -> *const u8 {
    SCREEN.lock().unwrap().as_ptr()
}

#[no_mangle]
pub extern "C" fn fx_screen_len() -> usize {
    512
}

#[no_mangle]
pub extern "C" fn fx_ram_ptr() -> *mut u8 {
    RAM.lock().unwrap().as_mut_ptr()
}

#[no_mangle]
pub extern "C" fn fx_ram_len() -> usize {
    0xE00
}

/// Push the host-edited RAM buffer back into the machine.
#[no_mangle]
pub extern "C" fn fx_ram_commit() {
    let data = *RAM.lock().unwrap();
    load_ram(&data);
}

#[no_mangle]
pub extern "C" fn fx_pc() -> u32 {
    pc()
}

#[no_mangle]
pub extern "C" fn fx_cycles_lo() -> u32 {
    cycles() as u32
}

#[no_mangle]
pub extern "C" fn fx_cycles_hi() -> u32 {
    (cycles() >> 32) as u32
}

#[no_mangle]
pub extern "C" fn fx_model() -> i32 {
    STATE
        .lock()
        .unwrap()
        .as_ref()
        .map_or(0, |s| s.model_code)
}
