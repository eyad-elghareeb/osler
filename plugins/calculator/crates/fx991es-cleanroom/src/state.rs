use std::cell::Cell;

use crate::basen::{self, Base};
use crate::eval::*;
use crate::ineq_dist::{binomial_cd, binomial_pd, inverse_normal, normal_cd, normal_cdf_z, normal_pd,
    poisson_cd, poisson_pd, solve_inequality, Rel};
use crate::font::{glyph, glyph6, glyph9, glyph_box_digit, glyph_cell, glyph_menu7, glyph_small};
use crate::mathio::{template_slots, Slot, SlotKind, ALPHA_FRAC, GROUP_CLOSE, GROUP_OPEN, LITERAL_CLOSE, SCI_MARK};
use crate::stat::{regress, summarize, StatRow, StatType};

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
    /// MATRIX / VECTOR grid editor: every element on screen at
    /// once, one cell highlighted as the cursor (see
    /// `editor_press`). The cell being typed into is held in
    /// `Calc::editor_input` until `=` (or an arrow) commits it.
    Editor(EditorKind),
    List { title: String, lines: Vec<String>, scroll: usize },
    /// SOLVE result, as recorded: the equation on the entry line,
    /// `X=` and the root on the middle line, `L-R=` and the
    /// residual on the bottom line (values right-aligned).
    Solve { expr: String, value: String, lr: String },
    /// The STAT data editor grid (x / y / FREQ columns). Cursor,
    /// scroll and the uncommitted cell input live on `Calc` so the
    /// editor can be re-entered with its data and place intact.
    StatEditor,
    /// EQN coefficient grid editor (a/b/c[/d] columns, one row per
    /// equation or a single polynomial row). Cursor, uncommitted
    /// input and the armed-solve flag live on `Calc`.
    EqnEditor,
    /// INEQ coefficient grid editor, the EQN grid with the chosen
    /// inequality formula under it. Cursor/input/armed on `Calc`.
    IneqEditor,
    /// DIST Binomial/Poisson List editor: x values in the first
    /// column, Ans and the Bpd/Bcd/Ppd/Pcd result columns beside
    /// them. Cursor/input/results live on `Calc`.
    DistListEditor,
    Error(String),
    /// CLR confirmation and done screens: Clear Setup? / Clear
    /// Memory? / Reset All? ask first ([=]:Yes [AC]:Cancel), then
    /// Complete! (Setup/Memory) or Reset All, Press [AC] Key.
    /// `action` is the CLR digit 1/2/3.
    Confirm { action: u8, done: bool },
    /// SETUP 8:CONT contrast screen: LIGHT / DARK with [◀]/[▶];
    /// the arrows change the level, AC leaves. The dot pattern
    /// itself does not change with the level.
    Contrast,
    /// MODE 0 authenticity screen (black-box): the calculator ID
    /// text on the left and a QR code on the right, no indicator
    /// lit. AC returns to the MODE menu page it came from
    /// (`page2` = entered from page 2); every other key except ON
    /// is ignored. The ID's per-device part is all zero here, as
    /// on the reference image the oracle runs: a clean-room engine
    /// has no device serial to show, and must not invent one that
    /// could pass as a real unit's.
    QrCheck { page2: bool },
}
#[derive(Clone, Copy, Debug, PartialEq)]
enum EditorKind { Matrix, Vector }
#[derive(Clone, Copy, Debug, PartialEq)]
enum MenuKind { Mode, Mode2, Setup, Setup2, SetupDisplay, SetupRdec, SetupTable, SetupFix, SetupSci, SetupNorm, SetupCmplx, SetupFreq, SetupDisp, Hyp, CmplxMenu, Clr, Const, Conv, StatType, StatMenu, StatMenuEditor, StatEdit, StatSum, StatVar, StatReg, StatMinMax, StatDistr, EqnType, MatrixMenu, MatrixMenu2, MatrixMenuEditor, VectorMenuEditor, MatrixDimWhich, MatrixDataWhich, MatrixDim, MatrixDim2, VectorMenu, VectorDimWhich, VectorDataWhich, VectorDim, BaseWhich, BaseOp, Drg, IneqDegree, IneqRel, DistType, DistType2, DistListVar, DistStatMenu, VerifyOp }
/// Which form of the current result is on display; S⇔D cycles through
/// the forms that exist for the value (exact, recurring, decimal).
#[derive(Clone, Copy, Debug, PartialEq)]
enum ResultForm { Exact, Recurring, Decimal, Dms }
#[derive(Clone, Debug)]
enum PromptKind {
    /// TABLE function entry: 'f' or 'g'.
    TableFunc(char), TableStart, TableEnd, TableStep,
    SolveGuess, CalcVar(char), SolveVar(char), DistParam,
}

pub struct Calc {
    mode: Mode,
    expr: String,
    cursor: usize, // byte index in expr
    /// SHIFT+DEL (INS) overwrite mode. LineIO only: MathIO input is
    /// always insert, so the toggle does nothing there.
    overwrite: bool,
    /// MathIO templates the cursor has exited with ▶/▼ while staying
    /// at the same byte position (innermost last), e.g. after `1/2`
    /// ▶ the cursor is still at the end of the string but outside
    /// the fraction, so a typed digit multiplies the fraction
    /// instead of extending the denominator. Any edit, or moving
    /// past the template, clears this; ◀/▲ pops one template back
    /// into its box. Only fraction-denominator and exponent boxes
    /// need it — root/function/log boxes have typed delimiters the
    /// cursor can simply move past.
    exited: Vec<Slot>,
    /// The cursor is before a whole fraction template (its
    /// numerator's byte index), a position distinct from the
    /// numerator's start: ▶ wrapping to an expression that begins
    /// with a fraction, or ▼ into a denominator that is itself a
    /// fraction. Typing there inserts outside the template — a
    /// digit is an implicit factor (`9` before `1/2` is `9×1/2`,
    /// black-box verified), an operator precedes it, and the
    /// fraction key captures it as the new denominator — unlike
    /// typing at the numerator's start, which edits the numerator.
    /// ▶ enters the numerator; ◀ wraps to the exited end.
    before_fraction: Option<usize>,
    /// ▲/▼ from before a leading fraction only moves the drawn
    /// cursor to the denominator row; insertion stays before the
    /// whole template (black-box verified).
    before_fraction_den: bool,
    result: Option<Value>,
    /// Variable an operator key continues from after a result:
    /// Ans, MatAns or VctAns (MatA/VctA right after data entry).
    result_prefix: String,
    result_exact: Option<String>,
    result_rat: Option<Rat>,
    /// Exact rational behind Ans / PreAns, when the result that set
    /// it had one: `1/3 = + 1 =` answers 4/3, not 1.333333333
    /// (parity framework round 3). Surd/pi Ans forms are not kept.
    ans_rat: Option<Rat>,
    pre_ans_rat: Option<Rat>,
    /// Exact value behind Ans / PreAns / each variable, when the
    /// result that set it had one: Rec(2,30)= then Ans+1 is
    /// 1+\u{221a}3, and a stored 3/4 recalled in an expression
    /// keeps its fraction form (black-box).
    ans_exact: Option<ExactCx>,
    pre_ans_exact: Option<ExactCx>,
    var_exact: [Option<ExactCx>; 9],
    /// Whether that exact value was shown in exact form when
    /// it was produced: a fraction-template result recalled
    /// through Ans/a variable in STAT shows exact again,
    /// a division result recalled shows decimal (black-box).
    ans_exact_shown: bool,
    pre_ans_exact_shown: bool,
    var_exact_shown: [bool; 9],
    /// Linear mixed-template origin: the exact form displays
    /// concatenated (1⌊1/2 is 11⌐2, S⇔D 5.5) rather than with
    /// the ab/c ⌐ separator, and the flag rides Ans/variables.
    result_mixed_concat: bool,
    ans_mixed_concat: bool,
    pre_ans_mixed_concat: bool,
    var_mixed_concat: [bool; 9],
    result_exact_value: Option<ExactCx>,
    /// Display form forced by a ▶r∠θ / ▶a+bi command on the current
    /// result (`Some(true)` polar); None follows the CMPLX setup.
    result_polar: Option<bool>,
    /// SETUP CMPLX format: false = a+bi, true = r∠θ.
    cmplx_polar: bool,
    /// SETUP Disp: false = Dot, true = Comma decimal point.
    disp_comma: bool,
    /// SETUP CONT contrast level (0..=10); dots do not show it.
    contrast: i32,
    /// Screen a hyp menu was opened from, to return to on
    /// selection/cancel (expression, prompt, or an editor grid).
    menu_return: Option<Box<Screen>>,
    /// TABLE generation in progress: the AC Break screen shows
    /// until enough fx_run ticks pass (or AC/◀/▶ cancels).
    table_break: u32,
    /// Cursor byte index into a TABLE f(X)=/g(X)= or CALC/SOLVE prompt input
    /// (usize::MAX = at the end, the usual typing position).
    /// Recorded: ◀ moves it left, ▶ at the end wraps to the
    /// start, AC-cancel/error returns land at the start, and
    /// ◀/▶ Goto from AC Break lands at the end.
    prompt_cursor: usize,
    form: ResultForm,
    rdec: bool,
    fact_text: Option<String>,
    /// Standalone Pol/Rec result display (`r=5,θ=53.13010235` /
    /// `X=1,Y=1.732050808`), measured; Ans itself holds r/x.
    pol_text: Option<String>,
    /// The current decimal complex result is in the S\u{21d4}D
    /// two-line form: real part (or modulus) on the middle line,
    /// signed imaginary part (or `∠θ`) on the result line. An
    /// initially-decimal result stays on one line and scrolls.
    /// Under Fix/Sci (or sci-notation magnitude) there is no
    /// exact form to cycle to, so S⇔D toggles this wrap instead:
    /// Fix2 `3+4i` is `3.00` / `+4.00i` (black-box; the `4`
    /// glyph's diagonal is not a `∠`).
    sd_wrap: bool,
    /// FACT on an empty expression: blank display, no cursor.
    fact_blank: bool,
    const_conv_first: Option<i32>,
    /// Suppress the exact/recurring forms for the current result.
    /// (CONST/CONV results are exact like typed decimals: t is
    /// 5463/20 and 1in►cm is 127/50 on the recorded faces.)
    decimal_only: bool,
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
    /// Result Format LineO (SETUP 1 then 2): MathIO entry with
    /// LineIO-style decimal results. Distinct from LineIO
    /// (SETUP 2), which also makes entry linear. Black-box:
    /// the submenu title is `Result Format?`, items
    /// `1:MathO` / `2:LineO`.
    line_output: bool,
    /// Cursor re-entered a trailing ²/³/^-1 superscript by DEL.
    superscript_entered: bool,
    /// Explicit engineering exponent while ENG form shows.
    eng: Option<i32>,
    /// LineIO result line shows Ans while typing over a result;
    /// AC, mode entry and selecting LineIO reset it to 0 even
    /// though Ans itself survives (black-box round 8 lane C).
    ans_bottom: bool,
    /// SOLVE result `=` re-prompt: no Disp indicator, unlike a
    /// first Solve-for-X prompt showing stored X (black-box).
    solve_reprompt: bool,
    ans: Cx,
    pre_ans: Cx,
    vars: [Cx; 9], // A B C D E F M X Y
    history: Vec<(String, Value)>,
    hist_pos: Option<usize>,
    screen: Screen,
    // mode data
    stat_kind: StatType,
    /// STAT editor grid, one `[x, y, freq]` triple per line. A cell
    /// is `None` until entered; a line counts as data once any of
    /// its cells is entered, with the manual's defaults for the
    /// rest (x/y 0, FREQ 1). Lines past the end of this vec are the
    /// editor's blank lines, up to the row limit.
    stat_cells: Vec<[Option<f64>; 3]>,
    /// Editor cursor: (line, column index into `stat_columns`).
    stat_cursor: (usize, usize),
    /// First visible editor line (the grid shows three).
    stat_scroll: usize,
    /// Expression typed into the cursor cell but not yet committed
    /// with `=`; typing replaces the cell, it does not append to it.
    stat_input: String,
    stat_input_cursor: usize,
    /// A menu / setup / error screen was opened from the editor, so
    /// cancelling it returns to the editor instead of the STAT
    /// calculation screen.
    stat_return_editor: bool,
    stat_freq: bool,
    /// Type menu opened by MODE entry: choosing a type starts
    /// fresh (no Stat ERROR for paired<->single).
    stat_fresh_type: bool,
    /// Type chosen across the single<->paired boundary, waiting
    /// on the Clear Memory? confirmation (black-box).
    pending_stat_type: Option<StatType>,
    /// Screen to return to when a MODE/SETUP menu opened from
    /// DIST list/result is cancelled (0 none,1 list,2 result list stored in menu_return).
    dist_return: u8,
    verify_placeholder: bool,
    eqn_kind: usize,
    /// Coefficient grid, always `eqn_count(kind)` long once a type
    /// is picked (zeros until entered), so cells can be revisited
    /// and edited in place, including after a solution is shown.
    eqn_coeffs: Vec<f64>,
    eqn_pos: usize,
    eqn_input: String,
    /// Text cursor in the typed coefficient (MAX = end).
    eqn_cursor: usize,
    /// The last cell has been committed with `=`; the next `=`
    /// runs the solve (measured grid behaviour: committing the
    /// final coefficient only arms it). Any other key disarms.
    eqn_armed: bool,
    /// A menu / setup / error screen was opened from the EQN
    /// editor, so cancelling it returns to the grid.
    eqn_return_editor: bool,
    matrices: [Vec<Vec<f64>>; 3],
    mat_ans: Vec<Vec<f64>>,
    mat_which: usize,
    mat_pos: usize,
    vectors: [Vec<f64>; 3],
    vec_ans: Vec<f64>,
    vec_which: usize,
    vec_pos: usize,
    /// Uncommitted expression typed into the editor cursor cell.
    editor_input: String,
    editor_cursor: usize,
    /// Exact element forms (fraction/surd/pi) as entered or
    /// computed, parallel to matrices/vectors: the grid cells
    /// stay decimal, the bottom entry line shows the selected
    /// element exact when its origin was exact (black-box:
    /// MatA of 1/2 cells shows 1/2, cross products decimal).
    mat_exact: [Vec<Vec<Option<Exact>>>; 3],
    vec_exact: [Vec<Option<Exact>>; 3],
    mat_ans_exact: Vec<Vec<Option<Exact>>>,
    vec_ans_exact: Vec<Option<Exact>>,
    result_grid_exact: Option<Vec<Vec<Option<Exact>>>>,
    /// Highlighted element of a MATRIX/VECTOR result grid; the
    /// entry line under the grid shows its full value and the
    /// arrows move the highlight, as on the device.
    result_pos: usize,
    /// Editor to return to from an error screen (a cell expression
    /// that failed) or from SETUP opened inside the editor.
    return_editor: Option<EditorKind>,
    table_func: String,
    table_func_g: String,
    /// SETUP TABLE setting: false = f(x) only (30 rows),
    /// true = f(x),g(x) (20 rows, g may be left empty). The
    /// recorded TABLE frames show g(X)= prompted by default,
    /// so true is the initial/reset value.
    table_two: bool,
    /// Last Start/End/Step, shown as the prompt defaults
    /// (initially 1 / 5 / 1, as on the calculator).
    table_range: [f64; 3],
    base: u32,
    /// A d/h/b/o prefix was just chosen from the BASE menu, so the
    /// following literal may use digits/letters outside the current base.
    base_prefix: bool,
    ineq_degree: usize,
    ineq_rel: Rel,
    /// Coefficient grid, `degree + 1` long once a relation is
    /// picked (zeros until entered), editable in place.
    ineq_coeffs: Vec<f64>,
    ineq_pos: usize,
    ineq_input: String,
    ineq_cursor: usize,
    ineq_armed: bool,
    ineq_return_editor: bool,
    dist_kind: usize,
    /// Parameter values for the current DIST type, shown as the
    /// prompt defaults and retained across a result restart
    /// (initially x/Lower/Upper/Area/N/p/μ 0, σ 1, as recorded).
    dist_vals: Vec<f64>,
    dist_pos: usize,
    /// DIST Binomial/Poisson input form: false = Var (single x
    /// prompt), true = List (x list editor, then N/p or mu prompts).
    dist_list_mode: bool,
    dist_list: Vec<Option<f64>>,
    dist_list_results: Vec<Option<f64>>,
    dist_list_pos: usize,
    dist_list_scroll: usize,
    dist_list_input: String,
    pending_solve: Option<String>,
    /// Other variables of a SOLVE equation still to prompt for
    /// (recorded: they are prompted, CALC-style, before the
    /// Solve-for-X initial-value prompt).
    solve_queue: Vec<char>,
    pending_calc: Option<String>,
    /// Expression whose CALC result is showing: `=` re-prompts
    /// for its variables instead of re-evaluating (black-box).
    calc_done: Option<String>,
    /// Blank display after `=` on the CLR Complete!/Reset face:
    /// only AC/ON wake it (black-box).
    off_blank: bool,
    /// Variables still to prompt for in a multi-variable CALC.
    calc_queue: Vec<char>,
    /// Remaining multi-statements (`1+1:2+2`) after the first `=`;
    /// each further `=` executes the next one.
    pending_stmts: Vec<String>,
    verify: bool,
    /// Ran#/RanInt# sequence state. AC and mode changes leave it
    /// alone; `reset` (CLR All, a fresh calculator) reseeds it.
    rng: Cell<u64>,
    /// Instructions since the last key press, for the text
    /// cursor blink: the ROM toggles the cursor every 20k
    /// instructions (black-box measured on the fraction
    /// numerator cursor). A press restarts the canonical phase
    /// the recorded frames were captured in.
    blink_ticks: u64,
}

impl Default for Calc { fn default() -> Self { Self::new() } }

impl Calc {
    pub fn new() -> Self {
        Self {
            mode: Mode::Comp, expr: String::new(), cursor: 0, overwrite: false, exited: Vec::new(), before_fraction: None, before_fraction_den: false,
            result: None, result_prefix: "Ans".into(), result_exact: None, result_rat: None, ans_rat: None, pre_ans_rat: None, ans_exact: None, pre_ans_exact: None, var_exact: [None, None, None, None, None, None, None, None, None], ans_exact_shown: false, pre_ans_exact_shown: false, var_exact_shown: [false; 9], result_mixed_concat: false, ans_mixed_concat: false, pre_ans_mixed_concat: false, var_mixed_concat: [false; 9], result_exact_value: None, result_polar: None, cmplx_polar: false, disp_comma: false, contrast: 5, menu_return: None, table_break: 0, prompt_cursor: usize::MAX, form: ResultForm::Decimal, rdec: true, fact_text: None, pol_text: None, sd_wrap: false, fact_blank: false, const_conv_first: None, decimal_only: false, last_expr: String::new(),
            shift: false, alpha: false, sto: false, rcl: false,
            angle: Angle::Deg, fix: None, sci: None, norm2: false, mixed: false, math_io: true, line_output: false, superscript_entered: false,
            eng: None, ans_bottom: false, solve_reprompt: false, ans: Cx::r(0.0), pre_ans: Cx::r(0.0), vars: [Cx::r(0.0); 9],
            history: Vec::new(), hist_pos: None, screen: Screen::Expr,
            stat_kind: StatType::OneVar, stat_cells: Vec::new(), stat_cursor: (0, 0),
            stat_scroll: 0, stat_input: String::new(), stat_input_cursor: usize::MAX, stat_return_editor: false, stat_freq: false, stat_fresh_type: false, pending_stat_type: None, dist_return: 0, verify_placeholder: true,
            eqn_kind: 0, eqn_coeffs: Vec::new(), eqn_pos: 0, eqn_input: String::new(), eqn_cursor: usize::MAX, eqn_armed: false, eqn_return_editor: false,
            matrices: [Vec::new(), Vec::new(), Vec::new()],
            mat_ans: Vec::new(),
            mat_which: 0, mat_pos: 0,
            vectors: [Vec::new(), Vec::new(), Vec::new()],
            vec_ans: Vec::new(),
            vec_which: 0, vec_pos: 0,
            editor_input: String::new(), editor_cursor: usize::MAX, mat_exact: [Vec::new(), Vec::new(), Vec::new()], vec_exact: [Vec::new(), Vec::new(), Vec::new()], mat_ans_exact: Vec::new(), vec_ans_exact: Vec::new(), result_grid_exact: None, result_pos: 0, return_editor: None,
            table_func: String::new(), table_func_g: String::new(), table_two: true, table_range: [1.0, 5.0, 1.0],
            ineq_degree: 2, ineq_rel: Rel::Gt, ineq_coeffs: Vec::new(),
            ineq_pos: 0, ineq_input: String::new(), ineq_cursor: usize::MAX, ineq_armed: false, ineq_return_editor: false,
            dist_kind: 1, dist_vals: dist_defaults(1), dist_pos: 0, dist_list_mode: false, dist_list: Vec::new(), dist_list_results: Vec::new(), dist_list_pos: 0, dist_list_scroll: 0, dist_list_input: String::new(),
            base: 10, base_prefix: false, pending_solve: None, solve_queue: Vec::new(), pending_calc: None, calc_done: None, off_blank: false, calc_queue: Vec::new(), pending_stmts: Vec::new(), verify: false, rng: Cell::new(RNG_SEED), blink_ticks: 0,
        }
    }
    pub fn reset(&mut self) { *self = Self::new(); }
    /// CLR 1:Setup: every SETUP choice back to its initial value.
    fn clear_setup(&mut self) {
        self.angle = Angle::Deg; self.fix = None; self.sci = None;
        self.norm2 = false; self.math_io = true; self.line_output = false; self.overwrite = false;
        self.exited.clear(); self.mixed = false; self.rdec = true;
        if self.stat_freq { self.stat_freq = false; self.stat_clear_data(); }
        self.cmplx_polar = false; self.disp_comma = false; self.contrast = 5;
        self.table_two = true; self.table_range = [1.0, 5.0, 1.0];
    }
    /// CLR 2:Memory: variables, Ans/PreAns and matrix/vector data.
    fn clear_memory(&mut self) {
        self.vars = [Cx::r(0.0); 9]; self.ans = Cx::r(0.0); self.pre_ans = Cx::r(0.0); self.ans_rat = None; self.pre_ans_rat = None; self.ans_exact = None; self.pre_ans_exact = None; self.var_exact = [None, None, None, None, None, None, None, None, None]; self.ans_exact_shown = false; self.pre_ans_exact_shown = false; self.var_exact_shown = [false; 9]; self.result_mixed_concat = false; self.ans_mixed_concat = false; self.pre_ans_mixed_concat = false; self.var_mixed_concat = [false; 9];
        self.matrices = [Vec::new(), Vec::new(), Vec::new()]; self.mat_ans = Vec::new();
        self.vectors = [Vec::new(), Vec::new(), Vec::new()]; self.vec_ans = Vec::new();
        self.mat_exact = [Vec::new(), Vec::new(), Vec::new()]; self.vec_exact = [Vec::new(), Vec::new(), Vec::new()];
        self.mat_ans_exact = Vec::new(); self.vec_ans_exact = Vec::new(); self.result_grid_exact = None;
    }
    /// Advance emulated time (the host's fx_run). TABLE generation
    /// shows AC Break until enough ticks pass, then the table.
    pub fn run_ticks(&mut self, instructions: u32) {
        self.blink_ticks = self.blink_ticks.wrapping_add(instructions as u64);
        if self.table_break > 0 {
            self.table_break = self.table_break.saturating_sub(instructions);
        }
    }
    /// Display text with the SETUP Disp decimal point applied.
    fn disp_text(&self, text: &str) -> String {
        if self.disp_comma { text.replace('.', "\u{E020}") } else { text.to_string() }
    }

    pub fn result_text(&self) -> String {
        // The displayed screen is the answer: an error reads as the
        // error, a result list (EQN/TABLE/INEQ/VERIFY/DMS/STAT) as
        // its lines, not as the typed expression or nothing.
        match &self.screen {
            Screen::Error(e) => return e.clone(),
            Screen::Confirm { .. } => {
                return self.display_lines().into_iter()
                    .find(|l| !l.trim().is_empty()).unwrap_or_default()
                    .trim().to_string();
            }
            // The editor grid is the display while it is open.
            Screen::StatEditor | Screen::EqnEditor | Screen::IneqEditor | Screen::DistListEditor => return self.display_lines().join("\n"),
            // In the grid editor the stored matrix/vector is the
            // answer text (an uncommitted cell edit is not in it).
            Screen::Editor(kind) => {
                let grid = match kind {
                    EditorKind::Matrix => self.mat_exact[self.mat_which].clone(),
                    EditorKind::Vector => vec![self.vec_exact[self.vec_which].clone()],
                };
                return self.format_value_exact(&self.editor_value(*kind), Some(&grid));
            }
            Screen::Solve { value, lr, .. } => {
                return format!("{value}\nL-R={lr}");
            }
            Screen::QrCheck { .. } => {
                return "847A-0000-0000-0000-0000-0000".into();
            }
            Screen::List { lines, .. } => {
                let joined = lines.join("\n");
                // DIST stores its single line as the scalar result
                // too; every other list is the display itself.
                if self.result_display().as_deref() != Some(joined.as_str()) {
                    return joined;
                }
            }
            _ => {}
        }
        if self.fact_blank || self.off_blank { return String::new(); }
        if let Some(text) = self.result_display() { return text; }
        display_expr(&self.expr)
    }
    /// Text of the displayed result in its current form, if any.
    fn result_display(&self) -> Option<String> {
        if let Some(pol) = &self.pol_text { return Some(pol.clone()); }
        if let Some(fact) = &self.fact_text { return Some(fact.clone()); }
        let r = self.result.as_ref()?;
        let c = match r {
            Value::Scalar(c) => *c,
            _ => return Some(self.format_value_exact(
                r, self.result_grid_exact.as_ref())),
        };
        if self.mode == Mode::BaseN {
            return Some(basen::format_value(c.re as i32 as u32, self.base_kind()));
        }
        Some(match self.form {
            ResultForm::Exact => self.result_exact.clone().unwrap_or_else(|| self.format_cx(c)),
            ResultForm::Recurring => self.recurring_text().unwrap_or_else(|| self.format_cx(c)),
            ResultForm::Decimal => {
                // Linear mixed exact form converts to decimal
                // by concatenating whole and numerator on the
                // device (1⌊1/2 S⇔D is 5.5, 12⌊3/4 is 30.75,
                // black-box); the stored value is unchanged.
                if self.result_mixed_concat {
                    // Decimal form of the concatenated exact
                    // register (11/2 -> 5.5), not of the true
                    // numeric value (black-box).
                    match self.result_rat {
                        Some(rat) if rat.d != 0 => self.format_cx(
                            Cx::new(rat.n as f64 / rat.d as f64, 0.0)),
                        _ => self.format_cx(c),
                    }
                } else {
                    self.format_cx(c)
                }
            }
            ResultForm::Dms => format_dms(c.re),
        })
    }
    fn recurring_text(&self) -> Option<String> {
        if !self.rdec { return None; }
        self.result_rat.and_then(recurring_format)
    }
    fn recurring_truncated(&self) -> bool {
        self.form == ResultForm::Recurring
            && self.result_rat.is_some_and(recurring_truncated)
    }
    /// Forms S⇔D can cycle through for the current result, in order.
    fn available_forms(&self) -> Vec<ResultForm> {
        let mut forms = Vec::new();
        if self.result_exact.is_some() { forms.push(ResultForm::Exact); }
        // CMPLX has no recurring form: 1/3 S⇔D is the full
        // decimal there (black-box), unlike COMP.
        // STAT/MATRIX/VECTOR cycle only exact <-> decimal:
        // 1┘3 there is 1⌐3, then the wide decimal, then 1⌐3
        // again, with no recurring form between (black-box).
        if !matches!(self.mode, Mode::Cmplx | Mode::Stat | Mode::Matrix | Mode::Vector)
            && self.recurring_text().is_some() {
            forms.push(ResultForm::Recurring);
        }
        forms.push(ResultForm::Decimal);
        forms
    }
    /// Choosing Fix/Sci/Norm in SETUP re-derives the displayed
    /// result's form from scratch (black-box): an exact form
    /// comes back even after S⇔D had switched to decimal
    /// (1/3 SD, Fix2 shows 1/3 again; SD then gives 0.33), a
    /// plain integer follows the new Fix/Sci (3 is 3.00 under
    /// Fix2, `3.` under Fix0), and ENG form is dropped
    /// (12345 ENG, Fix2 is 12345.00). A DMS result stays DMS.
    fn reset_result_form(&mut self) {
        if self.result.is_none() {
            return;
        }
        self.eng = None;
        if self.form == ResultForm::Dms {
            return;
        }
        let lineio_fraction = (!self.math_io || self.line_output
            || matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector))
            && self.last_expr.contains('/')
            && self.result_exact.as_deref()
                .map_or(false, |t| t.contains('/') && !t.contains('√') && !t.contains('π'));
        self.form = if self.result_exact.is_some()
            && ((self.math_io && !self.line_output
                && !matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector))
                || lineio_fraction)
            && !((self.fix.is_some() || self.sci.is_some())
                && self.result_exact.as_deref().map_or(false, |t| {
                    exact_is_integer(t)
                }))
        {
            ResultForm::Exact
        } else {
            ResultForm::Decimal
        };
        self.sd_wrap = false;
    }
    fn clear_result(&mut self) {
        self.result = None;
        self.result_exact = None;
        self.result_rat = None;
        self.result_polar = None;
        self.form = ResultForm::Decimal;
        self.fact_text = None;
        self.pol_text = None;
        self.sd_wrap = false;
        self.fact_blank = false;
        self.decimal_only = false;
        self.result_grid_exact = None;
    }
    pub fn eval_text(&self, text: &str) -> Result<String, String> {
        if self.mode == Mode::BaseN {
            let bits = basen::eval_vars(text, self.base_kind(), self.ans.re as i32 as u32, &self.vars.map(|v| v.re as i32 as u32))?;
            return Ok(basen::format_value(bits, self.base_kind()));
        }
        let v = self.evaluate_value(text)?;
        Ok(match v {
            Value::Scalar(c) => self.format_cx_form(c, self.polar_for_expr(text)),
            _ => self.format_value(&v),
        })
    }
    /// Assign MatA/MatB/MatC (idx 0..2) directly, as the Matrix Editor
    /// would. Dimensions are capped at the device's 3×3.
    pub fn set_matrix(&mut self, idx: usize, m: Vec<Vec<f64>>) {
        if idx < 3 && !m.is_empty() && m.len() <= 3
            && m.iter().all(|r| !r.is_empty() && r.len() <= 3 && r.len() == m[0].len()) {
            self.matrices[idx] = m;
            self.mat_exact[idx] = Vec::new();
        }
    }
    /// Assign VctA/VctB/VctC (idx 0..2) directly; 2- or 3-dimensional.
    pub fn set_vector(&mut self, idx: usize, v: Vec<f64>) {
        if idx < 3 && (v.len() == 2 || v.len() == 3) {
            self.vectors[idx] = v;
            self.vec_exact[idx] = Vec::new();
        }
    }
    fn format_value(&self, v: &Value) -> String {
        self.format_value_exact(v, None)
    }
    /// Matrix/vector text with exact elements where their origin
    /// was exact (add/sub/Trn/Abs of fraction cells, fraction
    /// dot products); cross-product elements stay decimal.
    fn format_value_exact(&self, v: &Value,
                          grid: Option<&Vec<Vec<Option<Exact>>>>) -> String {
        let fmt = |x: f64| format_value(x, self.fix, self.sci, self.norm2, None);
        let cell = |x: f64, r: usize, c: usize| -> String {
            let exact = grid.and_then(|g| g.get(r)).and_then(|row| row.get(c))
                .cloned().flatten();
            match exact.and_then(|e| if self.fix.is_none() && self.sci.is_none() {
                e.display(self.mixed)
            } else { None }) {
                Some(text) => text,
                None => fmt(x),
            }
        };
        match v {
            Value::Scalar(c) => self.format_cx(*c),
            Value::Matrix(m) => format!("[{}]", m.iter().enumerate()
                .map(|(r, row)| row.iter().enumerate()
                    .map(|(c, x)| cell(*x, r, c)).collect::<Vec<_>>().join(" "))
                .collect::<Vec<_>>().join("; ")),
            Value::Vector(v) => format!("({})",
                v.iter().enumerate().map(|(c, x)| cell(*x, 0, c))
                    .collect::<Vec<_>>().join(", ")),
        }
    }
    /// Exact grid behind a named matrix/vector (MatA..MatAns,
    /// VctA..VctAns as one row), if every element has one.
    fn named_exact_grid(&self, name: &str) -> Option<Vec<Vec<Option<Exact>>>> {
        let grid = match name {
            "MatA" => self.mat_exact[0].clone(),
            "MatB" => self.mat_exact[1].clone(),
            "MatC" => self.mat_exact[2].clone(),
            "MatAns" => self.mat_ans_exact.clone(),
            "VctA" => vec![self.vec_exact[0].clone()],
            "VctB" => vec![self.vec_exact[1].clone()],
            "VctC" => vec![self.vec_exact[2].clone()],
            "VctAns" => vec![self.vec_ans_exact.clone()],
            _ => return None,
        };
        if grid.is_empty() || grid.iter().any(|r| r.is_empty()) { return None; }
        Some(grid)
    }
    fn exact_grid_operand(&self, text: &str) -> Option<Vec<Vec<Option<Exact>>>> {
        let text = text.trim();
        if let Some(g) = self.named_exact_grid(text) { return Some(g); }
        for (func, transpose) in [("Trn(", true), ("Abs(", false)] {
            if let Some(inner) = text.strip_prefix(func)
                .and_then(|t| t.strip_suffix(')')) {
                let g = self.named_exact_grid(inner.trim())?;
                if transpose {
                    let cols = g[0].len();
                    return Some((0..cols).map(|c|
                        g.iter().map(|r| r[c].clone()).collect()).collect());
                }
                return Some(g.into_iter().map(|row| row.into_iter().map(|e|
                    e.map(|e| if e.approx() < 0.0 { e.neg() } else { e })).collect()).collect());
            }
        }
        if let Some(inner) = text.strip_prefix('-') {
            let g = self.exact_grid_operand(inner)?;
            return Some(g.into_iter().map(|row| row.into_iter()
                .map(|e| e.map(|e| e.neg())).collect()).collect());
        }
        None
    }
    /// Exact elements of a matrix/vector result expression:
    /// name, Trn/Abs/negation, add/sub, scalar multiply/divide,
    /// matrix multiply. Cross products are decimal-origin on
    /// the device, so they (and anything unrecognised) are None.
    fn exact_grid_for(&self, text: &str) -> Option<Vec<Vec<Option<Exact>>>> {
        let text = text.trim();
        if let Some(g) = self.exact_grid_operand(text) { return Some(g); }
        // Top-level binary operator (not inside parentheses).
        let mut depth = 0i32;
        let mut split = None;
        for (i, c) in text.char_indices() {
            match c {
                '(' => depth += 1,
                ')' => depth -= 1,
                '+' | '-' | '×' | '÷' | '/' if depth == 0 && i > 0 => {
                    split = Some((i, c));
                }
                _ => {}
            }
        }
        let (i, op) = split?;
        let (lhs, rhs) = (&text[..i], &text[i + op.len_utf8()..]);
        let combine = |a: Vec<Vec<Option<Exact>>>, b: Vec<Vec<Option<Exact>>>,
                       f: &dyn Fn(Exact, Exact) -> Option<Exact>|
            -> Option<Vec<Vec<Option<Exact>>>> {
            if a.len() != b.len() { return None; }
            let mut out = Vec::new();
            for (ra, rb) in a.into_iter().zip(b) {
                if ra.len() != rb.len() { return None; }
                let mut row = Vec::new();
                for (ea, eb) in ra.into_iter().zip(rb) {
                    row.push(match (ea, eb) {
                        (Some(x), Some(y)) => f(x, y),
                        _ => None,
                    });
                }
                out.push(row);
            }
            Some(out)
        };
        match op {
            '+' | '-' => {
                let a = self.exact_grid_operand(lhs)?;
                let b = self.exact_grid_operand(rhs)?;
                if op == '+' { combine(a, b, &|x, y| x.add(y)) }
                else { combine(a, b, &|x, y| x.sub(y)) }
            }
            '×' => {
                if let (Some(a), Some(b)) = (self.exact_grid_operand(lhs),
                                             self.exact_grid_operand(rhs)) {
                    // Matrix multiply; a vector cross product is
                    // decimal-origin, recognised by both operands
                    // being one-row vectors of the same length.
                    if a.len() == 1 && b.len() == 1 { return None; }
                    if a[0].len() != b.len() { return None; }
                    let mut out = Vec::new();
                    for ra in &a {
                        let mut row = Vec::new();
                        for c in 0..b[0].len() {
                            let mut acc: Option<Exact> = None;
                            let mut ok = true;
                            for (k, ea) in ra.iter().enumerate() {
                                match (ea.clone(), b[k][c].clone()) {
                                    (Some(x), Some(y)) => {
                                        let term = x.mul(y);
                                        acc = match (acc, term) {
                                            (None, t) => t,
                                            (Some(s), Some(t)) => s.add(t),
                                            _ => None,
                                        };
                                        if acc.is_none() { ok = false; }
                                    }
                                    _ => { ok = false; }
                                }
                            }
                            row.push(if ok { acc } else { None });
                        }
                        out.push(row);
                    }
                    return Some(out);
                }
                let (grid, scalar) = match (self.exact_grid_operand(lhs),
                                            self.exact_grid_operand(rhs)) {
                    (Some(g), None) => (g, rhs),
                    (None, Some(g)) => (g, lhs),
                    _ => return None,
                };
                let k = evaluate_exact_complex(scalar.trim(), self.angle)
                    .filter(|e| e.im.is_zero()).map(|e| e.re)?;
                Some(grid.into_iter().map(|row| row.into_iter()
                    .map(|e| e.and_then(|e| e.mul(k.clone()))).collect()).collect())
            }
            _ => { // ÷ or /
                let grid = self.exact_grid_operand(lhs)?;
                let k = evaluate_exact_complex(rhs.trim(), self.angle)
                    .filter(|e| e.im.is_zero()).map(|e| e.re)?;
                Some(grid.into_iter().map(|row| row.into_iter()
                    .map(|e| e.and_then(|e| e.div(k.clone()))).collect()).collect())
            }
        }
    }
    /// Exact scalar of a vector dot product `VctA·VctB`.
    fn exact_dot_for(&self, text: &str) -> Option<Exact> {
        let (lhs, rhs) = text.trim().split_once('·')?;
        let a = self.named_exact_grid(lhs.trim())?;
        let b = self.named_exact_grid(rhs.trim())?;
        if a.len() != 1 || b.len() != 1 || a[0].len() != b[0].len() { return None; }
        let mut acc: Option<Exact> = None;
        for (ea, eb) in a[0].iter().zip(&b[0]) {
            let term = ea.clone()?.mul(eb.clone()?)?;
            acc = Some(match acc { None => term, Some(s) => s.add(term)? });
        }
        acc
    }
    /// Whether a result of `text` displays in polar form: a trailing
    /// ▶r∠θ / ▶a+bi command wins, then arg/Abs/Pol/Rec stay plain
    /// real/rectangular, otherwise the CMPLX setup format applies in
    /// CMPLX and EQN modes.
    fn polar_for_expr(&self, text: &str) -> bool {
        let (body, command) = split_conversion(text);
        if let Some(polar) = command { return polar; }
        let body = body.trim_start_matches(['(', GROUP_OPEN, '-']);
        if ["arg(", "Abs(", "Pol(", "Rec("].iter().any(|f| body.starts_with(f)) {
            return false;
        }
        self.cmplx_polar && matches!(self.mode, Mode::Cmplx | Mode::Eqn)
    }
    fn format_cx(&self, v: Cx) -> String {
        let polar = self.result_polar
            .unwrap_or_else(|| self.cmplx_polar && matches!(self.mode, Mode::Cmplx | Mode::Eqn));
        self.format_cx_form(v, polar)
    }
    fn format_cx_form(&self, v: Cx, polar: bool) -> String {
        // Format from the stored 15-digit decimal components when
        // the value has them, so display rounding is half-up on
        // the BCD value (2.675i under Fix2 is 2.68i) and never on
        // the binary approximation of a component.
        let fmt = |x: f64, dec: Option<crate::decimal::Decimal15>| match dec {
            Some(d) => d.format_display(self.fix, self.sci, self.norm2, None),
            None => format_value(x, self.fix, self.sci, self.norm2, None),
        };
        if polar {
            // r is the decimal hypotenuse when available; \u{3b8} in
            // (-180, 180] degrees, converted to the angle unit.
            let r_text = match v.abs_decimal() {
                Some(d) => d.format_display(self.fix, self.sci, self.norm2, None),
                None => format_value(v.abs(), self.fix, self.sci, self.norm2, None),
            };
            let theta = if v.abs() == 0.0 { 0.0 } else { self.angle.from_rad(v.im.atan2(v.re)) };
            let theta = if theta == 0.0 { 0.0 } else { theta };
            // Fix0 polar components keep the decimal point
            // (`5.∠53.`, black-box), like rectangular Fix0.
            let dot = |t: String| {
                if self.fix == Some(0) && !t.contains('.') && !t.contains('\u{d7}') {
                    format!("{t}.")
                } else {
                    t
                }
            };
            // A zero angle displays as the bare modulus
            // (`4`, not `4∠0`, black-box).
            if theta == 0.0 {
                return dot(r_text);
            }
            return format!("{}\u{2220}{}", dot(r_text),
                dot(format_value(theta, self.fix, self.sci, self.norm2, None)));
        }
        // A component drops only when exactly zero: the device
        // shows `1+1×10^-13i` and `1×10^-20+2×10^-20i`
        // (black-box); dust is snapped in the evaluator.
        if v.im == 0.0 {
            return match v.decimal() {
                Some(d) if !self.math_io || self.line_output => {
                    d.format_display_sig(self.fix, self.sci, self.norm2, self.eng, 10)
                }
                Some(d) => d.format_display(self.fix, self.sci, self.norm2, self.eng),
                None => format_value(v.re, self.fix, self.sci, self.norm2, self.eng),
            };
        }
        // Fix0 complex components keep the decimal point
        // (2.+3.i, black-box lane B).
        let dot = |t: String| {
            if self.fix == Some(0) && !t.contains('.') && !t.contains('\u{d7}') {
                format!("{t}.")
            } else {
                t
            }
        };
        let re = dot(fmt(v.re, v.dec));
        // A unit imaginary coefficient is written as plain `i`
        // (2+i, -i), except under Fix/Sci where digits are explicit.
        let im = if (v.im.abs() - 1.0).abs() < 1e-12 && self.fix.is_none() && self.sci.is_none() {
            String::new()
        } else {
            dot(fmt(v.im.abs(), v.dec_im.map(|d| d.abs())))
        };
        if v.re == 0.0 {
            return if v.im < 0.0 { format!("-{}i", im) } else { format!("{}i", im) };
        }
        format!("{}{}{}i", re, if v.im < 0.0 { "-" } else { "+" }, im)
    }
    /// Pol/Rec side effects of a successful evaluation: X and Y
    /// take the pair (r/θ or x/y), and a standalone Pol(/Rec(
    /// displays the pair instead of the Ans value. Returns the
    /// standalone display text, if any.
    fn apply_pol_rec(&mut self, text: &str) -> Option<String> {
        let (start, is_pol) = [("Pol(", true), ("Rec(", false)]
            .iter()
            .filter_map(|(name, is_pol)| text.rfind(name).map(|i| (i, *is_pol)))
            .max_by_key(|(i, _)| *i)?;
        let open = start + 3;
        let mut depth = 0i32;
        let mut close = None;
        for (i, c) in text[open..].char_indices() {
            match c {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 { close = Some(open + i); break; }
                }
                _ => {}
            }
        }
        let close = close?;
        let inner = &text[open + 1..close];
        let mut depth = 0i32;
        let mut split = None;
        for (i, c) in inner.char_indices() {
            match c {
                '(' | '[' => depth += 1,
                ')' | ']' => depth -= 1,
                ',' if depth == 0 => { split = Some(i); break; }
                _ => {}
            }
        }
        let split = split?;
        let a = self.evaluate(&inner[..split]).ok()?.re;
        let b = self.evaluate(&inner[split + 1..]).ok()?.re;
        let (x, y) = if is_pol {
            let theta = if a == 0.0 && b == 0.0 {
                0.0
            } else {
                self.angle.from_rad(b.atan2(a))
            };
            (a.hypot(b), theta)
        } else {
            let t = self.angle.to_rad(b);
            (a * t.cos(), a * t.sin())
        };
        // Snap trig dust like the evaluator does (Rec(2,60) X=1).
        let snap = |v: f64| if v.abs() < 1e-12 { 0.0 } else { v };
        let (x, y) = (snap(x), snap(y));
        self.vars[7] = Cx::r(x);
        self.vars[8] = Cx::r(y);
        // X/Y keep exact forms too (Rec(2,30) then Y+X is exact).
        let (ia, ib) = (&inner[..split], &inner[split + 1..]);
        if is_pol {
            self.var_exact[7] = evaluate_exact_complex(
                &format!("Abs(({ia})+({ib})i)"), self.angle);
            self.var_exact[8] = None;
        } else {
            self.var_exact[7] = evaluate_exact_complex(
                &format!("Rec({ia},{ib})"), self.angle);
            self.var_exact[8] = evaluate_exact_complex(
                &format!("({ia})*sin({ib})"), self.angle);
        }
        let standalone = text[..start].trim().is_empty()
            && text[close + 1..].trim().is_empty();
        if !standalone { return None; }
        let fmt = |v: f64| format_value(v, self.fix, self.sci, self.norm2, None);
        Some(if is_pol {
            format!("r={},θ={}", fmt(x), fmt(y))
        } else {
            format!("X={},Y={}", fmt(x), fmt(y))
        })
    }
    /// Standalone \u{f7}R display: `2,R=1.5` for 5.5\u{f7}R2,
    /// Ans holding Q. Only when \u{f7}R is the last top-level
    /// multiplication-level operation and both operands are
    /// non-negative (a negative operand is ordinary division).
    fn divr_text(&self, text: &str) -> Option<String> {
        let mut depth = 0i32;
        let mut split = None;
        for (i, c) in text.char_indices() {
            match c {
                '(' | '[' | GROUP_OPEN => depth += 1,
                ')' | ']' | GROUP_CLOSE => depth -= 1,
                c if c == ALPHA_FRAC && depth == 0 => split = Some(i),
                _ => {}
            }
        }
        let split = split?;
        let (left, right) = (&text[..split], &text[split + ALPHA_FRAC.len_utf8()..]);
        // Left may be a product (2\u{d7}5\u{f7}R3) but not a sum;
        // right is one unary operand (12\u{f7}R+3 shows Q/R,
        // 5\u{f7}R2+1 is a plain quotient plus one).
        let top_op = |t: &str, ops: &[char]| {
            let mut depth = 0i32;
            t.char_indices().any(|(i, c)| {
                match c {
                    '(' | '[' | GROUP_OPEN => depth += 1,
                    ')' | ']' | GROUP_CLOSE => depth -= 1,
                    _ => {}
                }
                depth == 0 && i > 0 && ops.contains(&c)
            })
        };
        if top_op(left, &['+', '-', '\u{2212}'])
            || top_op(right.trim_start_matches(['+', '-']),
                &['+', '-', '\u{2212}', '\u{d7}', '\u{f7}', '/'])
            || right.contains(ALPHA_FRAC)
        {
            return None;
        }
        let a = self.evaluate(left).ok()?;
        let b = self.evaluate(right).ok()?;
        if a.im != 0.0 || b.im != 0.0 || a.re < 0.0 || b.re <= 0.0 {
            return None;
        }
        let q = (a.re / b.re).trunc();
        let r = a.re - q * b.re;
        let fmt = |v: f64| format_value(v, self.fix, self.sci, self.norm2, None);
        Some(format!("{},R={}", fmt(q), fmt(r)))
    }
    /// Recompute the exact/recurring forms of the current result from
    /// its expression, in the display form now in force. Used by =,
    /// S⇔D, the mixed-fraction toggle, history recall and a CMPLX
    /// format change.
    fn refresh_exact(&mut self) {
        self.result_exact = None;
        self.result_rat = None;
        self.result_exact_value = None;
        if self.decimal_only || !matches!(self.result, Some(Value::Scalar(_))) {
            return;
        }
        // Constant symbols and conversion tokens expand to their
        // exact values first, so t_ is 5463/20 and 1cm►in is 50/127.
        let mut expanded = expand_convs(&expand_consts(&self.last_expr));
        if self.linear_entry() && expanded.contains('⌊') {
            // The exact register concatenates a linear mixed
            // template: 1⌊1/2 exact is 11/2 (displayed 11⌐2,
            // S⇔D 5.5, Ans recall stacked 11/2) while the
            // numeric value stays 1.5 (black-box). Rewrite
            // whole⌊num as the joined numerator for exact
            // evaluation only.
            let mut out = String::new();
            let mut chars = expanded.chars().peekable();
            while let Some(c) = chars.next() {
                if c != '⌊' {
                    out.push(c);
                }
            }
            expanded = out;
        }
        // `Ans` in the expression is the previous answer (the
        // current one has already replaced it), e.g. a conversion
        // command attached to a result: 5= then in►cm is 127/10.
        if expanded.contains("Ans") {
            let exact_ans = self.pre_ans_exact.as_ref()
                .filter(|e| self.mode == Mode::Cmplx || e.im.is_zero())
                .map(|e| exact_cx_expr(e))
                .or_else(|| self.pre_ans_rat.map(|r| format!("({}/{})", r.n, r.d)));
            if let Some(value) = exact_ans.or_else(|| self.pre_ans.decimal().map(|dec| format!("({})", dec.to_plain_string()))) {
                expanded = expanded
                    .replace("PreAns", "\u{E010}")
                    .replace("MatAns", "\u{E011}")
                    .replace("VctAns", "\u{E012}")
                    .replace("Ans", &value)
                    .replace("\u{E010}", "PreAns")
                    .replace("\u{E011}", "MatAns")
                    .replace("\u{E012}", "VctAns");
            }
        }
        // Variables with a retained exact value substitute it, so
        // 2\u{d7}B with B=3/4 answers 3/2, not 1.5 (black-box).
        for (idx, name) in ["A", "B", "C", "D", "E", "F", "M", "X", "Y"].iter().enumerate() {
            if let Some(exact) = &self.var_exact[idx] {
                expanded = replace_standalone_var(&expanded, name, &exact_cx_expr(exact));
            }
        }
        if self.fix.is_some() && expanded.contains("Rnd(") {
            return;
        }
        let Some(exact) = evaluate_exact_complex(&expanded, self.angle) else {
            // Ran# has no exact expression form, but the manual
            // shows its 3-digit value as a fraction in Natural
            // Display (0.459 as 459/1000, reduced). The stored
            // result is that exact thousandth, so rebuild it.
            let recall = matches!(self.last_expr.trim(),
                "Ran#" | "Ans" | "PreAns" | "A" | "B" | "C" | "D" | "E" | "F" | "M" | "X" | "Y");
            if recall {
                if let Some(Value::Scalar(c)) = self.result {
                    let rat = if self.last_expr.trim() == "Ran#" {
                        let thousandths = (c.re * 1000.0).round() as i128;
                        if c.im == 0.0 && (0..=999).contains(&thousandths) {
                            Rat::new(thousandths, 1000)
                        } else { None }
                    } else if c.im == 0.0 {
                        rat_approx(c.re)
                    } else { None };
                    if let Some(rat) = rat {
                            self.result_exact = Some(if rat.d == 1 {
                                format!("{}", rat.n)
                            } else if self.mixed && rat.n > rat.d {
                                format!("{} {}/{}", rat.n / rat.d, rat.n % rat.d, rat.d)
                            } else {
                                format!("{}/{}", rat.n, rat.d)
                            });
                            self.result_rat = Some(rat);
                            self.result_exact_value = Some(ExactCx {
                                re: Exact::rat(rat),
                                im: Exact::rat(Rat { n: 0, d: 1 }),
                            });
                    }
                }
            }
            return;
        };
        self.result_exact_value = Some(exact.clone());
        let polar = self.result_polar.unwrap_or_else(|| self.polar_for_expr(&self.last_expr));
        // A linear mixed-fraction entry answers concatenated
        // (1⌊3/4 displays 13⌐4, black-box, via the rewrite
        // above); MathIO answers improper
        // (recorded frames arith/060-061).
        let mixed = self.mixed;
        self.result_exact = if polar {
            exact.display_polar(self.angle, mixed)
        } else {
            exact.display_rect(mixed)
        };
        if !polar && exact.im.is_zero() {
            self.result_rat = exact.re.as_rat();
        }
    }
    fn base_kind(&self) -> Base { Base::from_radix(self.base) }
    fn var_name(&self, name: &str) -> Cx {
        match name {
            "Ans" => return self.ans,
            "PreAns" => return self.pre_ans,
            _ => {}
        }
        match name.chars().next().unwrap_or(' ') {
            'A' => self.vars[0], 'B' => self.vars[1], 'C' => self.vars[2],
            'D' => self.vars[3], 'E' => self.vars[4], 'F' => self.vars[5],
            'M' => self.vars[6], 'X' => self.vars[7], 'Y' => self.vars[8],
            _ => self.ans,
        }
    }
    fn matrices4(&self) -> [Vec<Vec<f64>>; 4] {
        [self.matrices[0].clone(), self.matrices[1].clone(),
         self.matrices[2].clone(), self.mat_ans.clone()]
    }
    fn vectors4(&self) -> [Vec<f64>; 4] {
        [self.vectors[0].clone(), self.vectors[1].clone(),
         self.vectors[2].clone(), self.vec_ans.clone()]
    }
    fn evaluate(&self, text: &str) -> Result<Cx, String> {
        let (text, _) = split_conversion(text);
        let expanded = self.expand_calculus(text)?;
        let expanded = self.expand_stat(&expanded)?;
        let vars = |name: &str| self.var_name(name);
        let (mats, vecs) = (self.matrices4(), self.vectors4());
        let ctx = Ctx { angle: self.angle, vars: &vars, complex: self.mode == Mode::Cmplx, fix: self.fix, matrices: &mats, vectors: &vecs, rng: &self.rng };
        evaluate(&expanded, &ctx)
    }
    fn evaluate_value(&self, text: &str) -> Result<Value, String> {
        let (text, _) = split_conversion(text);
        let expanded = self.expand_stat(&self.expand_calculus(text)?)?;
        let vars = |name: &str| self.var_name(name);
        let (mats, vecs) = (self.matrices4(), self.vectors4());
        let ctx = Ctx { angle: self.angle, vars: &vars, complex: self.mode == Mode::Cmplx, fix: self.fix, matrices: &mats, vectors: &vecs, rng: &self.rng };
        evaluate_value(&expanded, &ctx)
    }
    /// Editor columns as `[x, y, freq]` cell indices, in display
    /// order: x alone, x+FREQ for 1-VAR with the frequency column
    /// on, x+y for paired types, x+y+FREQ for paired with FREQ on.
    fn stat_columns(&self) -> &'static [usize] {
        match (self.stat_kind.is_paired(), self.stat_freq) {
            (false, false) => &[0],
            (false, true) => &[0, 2],
            (true, false) => &[0, 1],
            (true, true) => &[0, 1, 2],
        }
    }
    /// Editor lines the manual provides: 80 for an x column only,
    /// 40 for x+FREQ or x+y, 26 for x+y+FREQ.
    fn stat_limit(&self) -> usize {
        match self.stat_columns().len() {
            1 => 80,
            2 => 40,
            _ => 26,
        }
    }
    /// The entered data as calculation rows. A line counts once any
    /// of its cells was entered (or it was inserted as a line);
    /// unentered cells take the defaults the editor shows for such
    /// a line: y 0 while its x column is being filled, FREQ 1.
    fn stat_data_rows(&self) -> Vec<StatRow> {
        let paired = self.stat_kind.is_paired();
        self.stat_cells.iter()
            .filter(|cells| cells.iter().any(Option::is_some))
            .map(|cells| StatRow::new(
                cells[0].unwrap_or(0.0),
                if paired { cells[1].unwrap_or(0.0) } else { 0.0 },
                // Negative frequency counts as its absolute value
                // (black-box: x=10 FREQ=-1 gives n=1, mean 10).
                if self.stat_freq { cells[2].unwrap_or(1.0).abs() } else { 1.0 },
            ))
            .collect()
    }
    fn stat_clear_data(&mut self) {
        self.stat_cells.clear();
        self.stat_cursor = (0, 0);
        self.stat_scroll = 0;
        { self.stat_input.clear(); self.stat_input_cursor = usize::MAX; }
    }
    /// Expand STAT tokens inserted from the SHIFT+1 menus into numbers.
    ///
    /// Sum/Var/MinMax/Reg tokens (Σx, x̄, σx, minX, RegA, r, n, ...)
    /// stand for the corresponding statistic of the entered data.
    /// RegA/RegB/RegC are spelled out internally so they cannot be
    /// confused with variables A/B/C, which the calculator also keeps
    /// distinct. ŷ and x̂ (x̂1/x̂2 for quadratic) are postfix estimates:
    /// `20ŷ` is the estimated y at x=20, `21x̂` the estimated x at y=21.
    fn expand_stat(&self, text: &str) -> Result<String, String> {
        const POSTFIX: [&str; 8] = ["x\u{302}1", "x\u{302}2", "xhat1", "xhat2", "x\u{302}", "xhat", "ŷ", "yhat"];
        const TOKENS: [&str; 23] = [
            "Σx²y", "Σx³", "Σx⁴", "Σx²", "Σy²", "Σxy", "Σx", "Σy", "minX", "maxX", "minY", "maxY",
            "RegA", "RegB", "RegC", "σx", "σy", "x\u{304}", "y\u{304}", "sx",
            "Q1", "med", "Q3",
        ];
        let has_postfix = POSTFIX.iter().any(|t| text.contains(t));
        let has_token = TOKENS.iter().any(|t| text.contains(t))
            || text.contains("sy")
            || standalone_token(text, "n")
            || standalone_token(text, "r");
        // Distr submenu functions, STAT mode only: P(t) is the
        // standard-normal probability below t, Q(t) between 0 and
        // t, R(t) above t; a trailing t is the normalized variate
        // (value - x̄) / σx of the entered x data.
        let has_distr = self.mode == Mode::Stat
            && (["P(", "Q(", "R("].iter().any(|m| text.contains(m))
                || find_t_postfix(text).is_some());
        if !has_postfix && !has_token && !has_distr {
            return Ok(text.to_string());
        }
        let rows = self.stat_data_rows();
        let mut s = text.to_string();
        if has_distr {
            for marker in ["P(", "Q(", "R("] {
                while let Some(start) = s.find(marker) {
                    let open = start + marker.len() - 1;
                    let close = matching_paren(&s, open).ok_or("Syntax ERROR")?;
                    // An empty argument is 0 on the device
                    // (P( = answers 0.5, black-box).
                    let arg_text = &s[open + 1..close];
                    let arg = if arg_text.trim().is_empty()
                        || arg_text.trim() == "Ans"
                    {
                        // Empty Distr argument is Ans
                        // (P( with Ans=1 answers P(1), black-box).
                        self.ans.re
                    } else {
                        self.evaluate(arg_text)?.re
                    };
                    let cdf = norm_cdf(arg);
                    let tail = norm_tail(arg.abs());
                    // Recorded device values carry five significant
                    // digits (P(1)=0.84134, Q(1)=0.34134,
                    // R(1)=0.15866, P(5)=1), and Q is the unsigned
                    // area between 0 and t (Q(-2)=0.47725). Black-box
                    // tail values (R(3.5)=2.3267e-4, R(4)=3.1686e-5,
                    // R(5)=2.8711e-7, 2027-01-01) match the classic
                    // Abramowitz-Stegun erf approximation in
                    // norm_cdf, not the true CDF; small-t Q still
                    // differs in the last digit (Q(0.1) device
                    // 0.039827 vs approx 0.039828).
                    let raw = match marker {
                        // P/R far tails are computed directly,
                        // not as 1-CDF: R(8)=6.2847x10^-16 and
                        // R(10)=7.7703x10^-24 on the device
                        // (the A&S tail itself, black-box),
                        // where 1-CDF cancels to noise/zero.
                        "P(" if arg < 0.0 => tail,
                        "P(" => cdf,
                        // Small-t Q follows the true CDF, not
                        // the A&S approximation (whose +5e-7
                        // error shows at Q(0.01)=3.9888e-3,
                        // Q(0.001)=3.9838e-4, black-box).
                        "Q(" if arg.abs() < 1.6 => {
                            let q = (normal_cdf_z(arg) - 0.5).abs();
                            // Below 0.01 the device sits a
                            // constant ~5.5e-7 under the true
                            // area (Q(0.01)=3.9888e-3,
                            // Q(0.001)=3.9838e-4, Q(0.025)=
                            // 9.9720e-3; gone by Q(0.028),
                            // black-box).
                            if q > 0.0 && q < 0.01 {
                                (q - 5.56e-7).max(0.0)
                            } else {
                                q
                            }
                        }
                        "Q(" => (cdf - 0.5).abs(),
                        _ if arg >= 0.0 => tail,
                        _ => 1.0 - tail,
                    };
                    let value = if raw == 0.0 {
                        0.0
                    } else {
                        let scale = 10f64.powf(4.0 - raw.abs().log10().floor());
                        // Q truncates toward zero to five significant
                        // digits (Q(0.2)=0.079259, Q(0.1)=0.039827,
                        // black-box 2027-01-01); P/R round. Small-t
                        // Q (|t|<0.05) still sits slightly below the
                        // truncated approximation on the device.
                        if marker == "Q(" && arg.abs() < 1.6 {
                            (raw * scale).trunc() / scale
                        } else {
                            (raw * scale).round() / scale
                        }
                    };
                    s.replace_range(start..=close, &format!("({:.15E})", value));
                }
            }
            while let Some(pos) = find_t_postfix(&s) {
                let start = postfix_operand_start(&s, pos).ok_or("Syntax ERROR")?;
                let operand = self.evaluate(&s[start..pos])?.re;
                let summary = summarize(self.stat_kind, &rows)?;
                if summary.sigma_x == 0.0 || !summary.sigma_x.is_finite() {
                    return Err("Math ERROR".into());
                }
                let value = (operand - summary.mean_x) / summary.sigma_x;
                let end = if s[pos..].starts_with("▶t") { pos + 4 } else { pos + 1 };
                s.replace_range(start..end, &format!("({:.15E})", value));
            }
        }
        // Postfix estimates first: their operand may itself be a token.
        loop {
            let found = POSTFIX.iter()
                .filter_map(|t| s.find(t).map(|i| (i, *t)))
                .min_by_key(|(i, t)| (*i, std::cmp::Reverse(t.len())));
            let Some((pos, token)) = found else { break };
            let start = postfix_operand_start(&s, pos).ok_or("Syntax ERROR")?;
            let operand = self.evaluate(&s[start..pos])?.re;
            let reg = regress(self.stat_kind, &rows)?;
            let value = if token.starts_with('ŷ') || token.starts_with("yhat") {
                reg.estimate_y(operand)?
            } else if token.ends_with('2') {
                reg.estimate_x(operand)?.1
            } else {
                reg.estimate_x(operand)?.0
            };
            s.replace_range(start..pos + token.len(), &format!("({:.15E})", value));
        }
        if !TOKENS.iter().any(|t| s.contains(t)) && !s.contains("sy")
            && !standalone_token(&s, "n") && !standalone_token(&s, "r") {
            return Ok(s);
        }
        let summary = summarize(self.stat_kind, &rows)?;
        let paired = self.stat_kind.is_paired();
        let reg = if paired { Some(regress(self.stat_kind, &rows)) } else { None };
        let reg_value = |pick: &dyn Fn(&crate::stat::Regression) -> Option<f64>| -> Result<f64, String> {
            match &reg {
                Some(Ok(r)) => pick(r).ok_or_else(|| "Math ERROR".to_string()),
                Some(Err(e)) => Err(e.clone()),
                None => Err("Math ERROR".into()),
            }
        };
        // Longest / most specific tokens first so Σx² wins over Σx and
        // sx wins over a bare s. `sy` is handled with the same table.
        let values: [(&str, Result<f64, String>); 24] = [
            ("Σx²y", if paired { Ok(summary.sum_x2y) } else { Err("Math ERROR".into()) }),
            ("Σx³", if paired { Ok(summary.sum_x3) } else { Err("Math ERROR".into()) }),
            ("Σx⁴", if paired { Ok(summary.sum_x4) } else { Err("Math ERROR".into()) }),
            ("Σx²", Ok(summary.sum_x2)),
            ("Σy²", if paired { Ok(summary.sum_y2) } else { Err("Math ERROR".into()) }),
            ("Σxy", if paired { Ok(summary.sum_xy) } else { Err("Math ERROR".into()) }),
            ("Σx", Ok(summary.sum_x)),
            ("Σy", if paired { Ok(summary.sum_y) } else { Err("Math ERROR".into()) }),
            ("minX", Ok(summary.min_x)),
            ("maxX", Ok(summary.max_x)),
            ("minY", if paired { Ok(summary.min_y) } else { Err("Math ERROR".into()) }),
            ("maxY", if paired { Ok(summary.max_y) } else { Err("Math ERROR".into()) }),
            ("RegA", reg_value(&|r| Some(r.a))),
            ("RegB", reg_value(&|r| Some(r.b))),
            ("RegC", reg_value(&|r| r.c)),
            ("σx", Ok(summary.sigma_x)),
            ("σy", if paired { Ok(summary.sigma_y) } else { Err("Math ERROR".into()) }),
            ("x\u{304}", Ok(summary.mean_x)),
            ("y\u{304}", if paired { Ok(summary.mean_y) } else { Err("Math ERROR".into()) }),
            ("sx", summary.s_x.ok_or_else(|| "Math ERROR".to_string())),
            ("sy", if paired { summary.s_y.ok_or_else(|| "Math ERROR".to_string()) } else { Err("Math ERROR".into()) }),
            ("Q1", if paired { Err("Math ERROR".into()) } else { Ok(summary.q1) }),
            ("med", if paired { Err("Math ERROR".into()) } else { Ok(summary.med) }),
            ("Q3", if paired { Err("Math ERROR".into()) } else { Ok(summary.q3) }),
        ];
        for (token, value) in values {
            if s.contains(token) {
                // Only demand the value if the token really occurs;
                // e.g. Σy in 1-VAR is a Math ERROR, an absent one is not.
                // Undefined figures (mean/σ/quartiles when every
                // frequency is zero) arrive as NaN and are Math ERROR,
                // while n/Σ/min/max stay defined there (black-box).
                let v = value?;
                if !v.is_finite() {
                    return Err("Math ERROR".into());
                }
                s = s.replace(token, &format!("({:.15E})", v));
            }
        }
        // n and r are single letters that also occur inside function
        // names (sin, PreAns), so they only count standing alone.
        if standalone_token(&s, "n") {
            s = replace_standalone(&s, "n", &format!("({:.15E})", summary.n));
        }
        if standalone_token(&s, "r") {
            let v = reg_value(&|r| r.r)?;
            s = replace_standalone(&s, "r", &format!("({:.15E})", v));
        }
        Ok(s)
    }
    /// Expand ∫(f,a,b) / d/dx(f,x) / Σ(f,a,b) / ∏ templates numerically.
    fn expand_calculus(&self, text: &str) -> Result<String, String> {
        // Scientific-constant symbols expand to their values for
        // evaluation; the entry line keeps the symbol (m_p, N_A).
        let mut s = expand_convs(&expand_consts(text));
        let mut s = std::mem::take(&mut s);
        for marker in ["∫(", "Σ(", "∏(", "d/dx("] {
            while let Some(start) = s.find(marker) {
                let open = start + marker.len() - 1;
                let close = matching_paren(&s, open).ok_or("Syntax ERROR")?;
                let inner = &s[open + 1..close];
                let parts = split_top(inner);
                let expected = if marker == "d/dx(" { 2 } else { 3 };
                if parts.len() != expected
                    || parts.iter().any(|part| part.trim().is_empty())
                {
                    return Err("Syntax ERROR".into());
                }
                let f = parts[0].clone();
                let val = match marker {
                    "d/dx(" => {
                        // Central difference with Richardson
                        // extrapolation, so d/dx(X³,2) displays 12,
                        // not 12.00000001.
                        let x0 = self.evaluate(&parts[1])?.re;
                        let deriv = |h: f64| -> Result<f64, String> {
                            Ok((self.eval_with_x(&f, x0 + h)?
                                - self.eval_with_x(&f, x0 - h)?) / (2.0 * h))
                        };
                        let coarse = deriv(1e-3)?;
                        let fine = deriv(5e-4)?;
                        fine + (fine - coarse) / 3.0
                    }
                    "∫(" => {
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
        let vars = |name: &str| if name == "X" { Cx::r(x) } else { self.var_name(name) };
        let (mats, vecs) = (self.matrices4(), self.vectors4());
        let ctx = Ctx { angle: self.angle, vars: &vars, complex: false, fix: self.fix, matrices: &mats, vectors: &vecs, rng: &self.rng };
        Ok(evaluate(&self.expand_stat(&self.expand_calculus(f)?)?, &ctx)?.re)
    }

    /// Multi-character keys the cursor jumps over as one cell and DEL
    /// removes as one cell: function names with their `(`, answer and
    /// matrix/vector names, STAT tokens, and the template keys whose
    /// box follows the token (`√(`, `log_[`, `×10^`, `^(1/`).
    /// Longest match wins, so `PreAns` and `sinh⁻¹(` are not clipped
    /// to `Ans` / `sinh(`.
    const MOVE_TOKENS: &[&str] = &[
        "sinh⁻¹(", "cosh⁻¹(", "tanh⁻¹(", "sin⁻¹(", "cos⁻¹(", "tan⁻¹(", "asinh(", "acosh(", "atanh(",
        "sinh(", "cosh(", "tanh(", "sin(", "cos(", "tan(", "log_[",
        "log(", "ln(", "Abs(", "det(", "Trn(", "Ref(", "Rref(", "Angle(", "GCD(", "LCM(", "Pol(",
        "Rec(", "RanInt#(", "Intg(", "Int(", "Rnd(", "Not(", "Neg(",
        "arg(", "Conjg(", "P(", "Q(", "R(", "▶r∠θ", "▶a+bi", "d/dx(", "√(", "∛(", "∫(", "Σ(", "∏(",
        "\u{E051}10^", "×10^", "^(1/", "√[", "10^", "e^", "MatAns", "VctAns", "MatA",
        "MatB", "MatC", "VctA", "VctB", "VctC", "PreAns", "Ans",
        "Ran#", "nPr", "nCr", "→", "M+", "M−", "and", "or", "xor", "xnor",
        "Σx²", "Σy²", "Σxy", "Σx", "Σy", "minX", "maxX", "minY",
        "maxY", "med", "Q1", "Q3", "▶t", "RegA", "RegB", "RegC", "σx", "σy", "x\u{304}",
        "λ_cp", "λ_cn", "atm_", "m_p", "m_n", "m_e", "m_µ", "a_0", "µ_N",
        "µ_B", "r_e", "λ_c", "γ_p", "R_∞", "µ_p", "µ_e", "µ_n", "µ_µ",
        "N_A", "V_m", "c_0", "c_1", "c_2", "ε_0", "µ_0", "Φ_0", "G_0",
        "Z_0", "h_", "ħ_", "α_", "u_", "F_", "e_", "k_", "R_", "σ_",
        "g_", "t_", "G_",
        // Conversion commands are single cells for cursor/DEL.
        "lbf/in²►kPa", "kPa►lbf/in²", "kgf/cm²►Pa", "Pa►kgf/cm²",
        "gal(US)►ℓ", "ℓ►gal(US)", "gal(UK)►ℓ", "ℓ►gal(UK)",
        "km/h►m/s", "m/s►km/h", "kgf·m►J", "J►kgf·m", "m►n mile",
        "n mile►m", "acre►m²", "m²►acre", "mile►km", "km►mile",
        "mmHg►Pa", "Pa►mmHg", "atm►Pa", "Pa►atm", "in►cm", "cm►in",
        "ft►m", "m►ft", "yd►m", "m►yd", "pc►km", "km►pc", "oz►g",
        "g►oz", "lb►kg", "kg►lb", "hp►kW", "kW►hp", "°F►°C", "°C►°F",
        "J►cal", "cal►J",
        "y\u{304}", "x\u{302}1", "x\u{302}2", "x\u{302}", "ŷ", "sx", "sy",
        "Q1", "med", "Q3", "▶t",
    ];
    /// DEL additionally removes a whole `^-1` (the x⁻¹ key) instead
    /// of leaving a dangling `^` behind.
    const DELETE_TOKENS: &[&str] = &["^-1"];

    fn token_before(&self, pos: usize) -> Option<usize> {
        Self::MOVE_TOKENS.iter().chain(Self::DELETE_TOKENS)
            .filter(|t| self.expr[..pos].ends_with(**t))
            .map(|t| t.len())
            .max()
    }
    fn token_at(&self, pos: usize) -> Option<usize> {
        Self::MOVE_TOKENS.iter()
            .filter(|t| self.expr[pos..].starts_with(**t))
            .map(|t| t.len())
            .max()
    }
    /// Template boxes containing the cursor, innermost first.
    /// LineIO keeps the same boxes semantically (a denominator or
    /// exponent captures what is typed: `1/2+3` is 1/5 and
    /// `2^(3+4` is 128, black-box); only the drawing is linear
    /// and the arrows move by character.
    fn slots_at_cursor(&self) -> Vec<Slot> {
        let mut slots: Vec<Slot> = template_slots(&self.expr)
            .into_iter()
            .filter(|s| s.start <= self.cursor && self.cursor <= s.end)
            .collect();
        slots.sort_by_key(|s| s.end - s.start);
        slots
    }
    /// Whether an exponent slot's contents are already scoped by
    /// brackets: a typed `2^(3+4)` or the structural group the
    /// editor materialises for `2^3+4`.
    fn exponent_scoped(&self, slot: &Slot) -> bool {
        let before = &self.expr[..slot.start];
        before.ends_with("^(") || before.ends_with("^\u{1}")
    }
    fn slot_pair(&self, slot: &Slot, kind: SlotKind) -> Option<Slot> {
        template_slots(&self.expr).into_iter().find(|s| {
            s.kind == kind
                && s.outer_start == slot.outer_start
                && s.outer_end == slot.outer_end
        })
    }
    /// The calculus template slot the cursor is in, when the
    /// innermost box is one: template kind (`∫`, `Σ` or `d` for
    /// the derivative), its slots in order, and the index of the
    /// current slot. A fraction or exponent inside a slot is the
    /// innermost box instead, so navigation stays with it.
    fn calculus_slot(&self) -> Option<(char, Vec<Slot>, usize)> {
        let slot = self.slots_at_cursor().into_iter().next()?;
        if slot.kind != SlotKind::Arg {
            return None;
        }
        let rest = &self.expr[slot.outer_start..];
        let kind = if rest.starts_with("∫(") {
            '∫'
        } else if rest.starts_with("Σ(") {
            'Σ'
        } else if rest.starts_with("d/dx(") {
            'd'
        } else {
            return None;
        };
        let mut slots: Vec<Slot> = template_slots(&self.expr)
            .into_iter()
            .filter(|s| {
                s.kind == SlotKind::Arg
                    && s.outer_start == slot.outer_start
                    && s.outer_end == slot.outer_end
            })
            .collect();
        slots.sort_by_key(|s| s.start);
        let index = slots.iter().position(|s| *s == slot)?;
        Some((kind, slots, index))
    }

    /// The calculus template containing the cursor, even when a
    /// fraction/exponent inside a slot is the innermost box:
    /// kind, its slots in order, and the index of the slot the
    /// cursor is in. ▼/▲/▶ out of a template filling the
    /// integrand still step between the calculus slots
    /// (black-box `∫(1/2` ▼/▶▶ fills the lower bound).
    fn calculus_context(&self) -> Option<(char, Vec<Slot>, usize)> {
        let all = template_slots(&self.expr);
        let mut best: Option<(char, Vec<Slot>, usize)> = None;
        for slot in all.iter().filter(|s| {
            s.kind == SlotKind::Arg && s.start <= self.cursor && self.cursor <= s.end
        }) {
            let rest = &self.expr[slot.outer_start..];
            let kind = if rest.starts_with("∫(") {
                '∫'
            } else if rest.starts_with("Σ(") {
                'Σ'
            } else if rest.starts_with("d/dx(") {
                'd'
            } else {
                continue;
            };
            let mut slots: Vec<Slot> = all.iter().copied().filter(|s| {
                s.kind == SlotKind::Arg
                    && s.outer_start == slot.outer_start
                    && s.outer_end == slot.outer_end
            }).collect();
            slots.sort_by_key(|s| s.start);
            if let Some(index) = slots.iter().position(|s| s == slot) {
                let span = slot.outer_end - slot.outer_start;
                if best.as_ref().map_or(true, |(_, b, _)| {
                    span <= b[0].outer_end - b[0].outer_start
                }) {
                    best = Some((kind, slots, index));
                }
            }
        }
        best
    }

    /// Group `start..end` in the expression, keeping the cursor on
    /// the same logical character. This is how a flat string
    /// records "this much is one template box" once typing would
    /// otherwise be captured by, or escape from, the box. The
    /// markers are structural (mathio::GROUP_OPEN/CLOSE): the
    /// device draws no brackets for box grouping, unlike a typed
    /// parenthesis.
    fn wrap_range(&mut self, start: usize, end: usize) {
        self.expr.insert(end, GROUP_CLOSE);
        self.expr.insert(start, GROUP_OPEN);
        if self.cursor >= start {
            self.cursor += 1;
        }
        if self.cursor > end + 1 {
            self.cursor += 1;
        }
    }

    /// Cursor sits where a postfix/power key would open an empty
    /// base box: at the start, or right after an operator/open.
    fn empty_base_at_cursor(&self) -> bool {
        if self.result.is_some() || !self.math_io { return false; }
        if self.before_fraction.is_some() { return true; }
        match self.expr[..self.cursor.min(self.expr.len())].chars().last() {
            None => true,
            Some(c) => matches!(c, '+' | '-' | '\u{d7}' | '\u{f7}' | '(' | ',' | '=' | ':' | '^' | '\u{230a}' | '/')
                || c == GROUP_OPEN,
        }
    }
    fn insert(&mut self, text: &str) {
        // Abs( after a result wraps Ans; the Ans key then is
        // eaten rather than doubling it (black-box lane C).
        if text == "Ans" && self.result.is_none() && self.expr == "Abs(Ans" {
            return;
        }
        self.verify_placeholder = false;
        self.calc_done = None;
        // Empty-base template exited with \u{25b6} (`\u{25a1}^3` \u{25b6}):
        // a digit fills the base box and an operator inserts
        // before the whole template, cursor back in the base
        // (`pow 3 \u{25b6} + 1 =` is `+1^3`, black-box). Same for
        // \u{25a1}\u{b2}/\u{25a1}\u{b3}/\u{25a1}^-1 moved past.
        if self.result.is_none() && self.math_io
            && self.cursor == self.expr.len() && !self.exited.is_empty()
            && (text.chars().next().is_some_and(|c| c.is_ascii_digit())
                || matches!(text, "+" | "-" | "\u{d7}" | "\u{f7}"))
        {
            let bytes = self.expr.as_bytes();
            let mut start = None;
            for (i, c) in self.expr.char_indices() {
                if matches!(c, '\u{b2}' | '\u{b3}')
                    && (i == 0 || matches!(self.expr[..i].chars().last(),
                        Some('+' | '-' | '\u{d7}' | '\u{f7}' | '(' | ',' | '=' | ':')))
                {
                    start = Some(i);
                    break;
                }
                let _ = bytes;
            }
            if let Some(i) = start {
                self.pending_stmts.clear();
                self.expr.insert_str(i, text);
                self.cursor = i + text.len();
                self.exited.clear();
                self.hist_pos = None;
                return;
            }
        }
        // Before a whole fraction template, typed text inserts
        // outside it. The fraction is grouped first so a factor
        // typed there binds to the whole template (`9{1/2}` is
        // implicit multiplication, drawn with no operator), and
        // the cursor stays before the template, so a following
        // fraction key still captures it as a denominator
        // (`+` then frac before `1/2` is `+□/{1/2}`).
        if let Some(outer_start) = self.before_fraction.take() {
            self.before_fraction_den = false;
            if self.result.is_none() && self.math_io {
                if let Some(slot) = template_slots(&self.expr).into_iter().find(|s| {
                    s.kind == SlotKind::FracNum && s.outer_start == outer_start
                }) {
                    self.pending_stmts.clear();
                    let mut outer_start = outer_start;
                    if outer_start == 0
                        || !self.expr[..outer_start].ends_with(GROUP_OPEN)
                    {
                        self.wrap_range(slot.outer_start, slot.outer_end);
                        outer_start += 1;
                    }
                    self.cursor = outer_start - 1; // before the group
                    // A root typed before the whole fraction is an
                    // empty template factor (`√□×1/2`, Syntax ERROR
                    // until filled), not a radicand capturing the
                    // fraction. A function/`(` does capture it as
                    // its argument. `^` opens an empty base box
                    // whose exponent is the fraction (`□^(1/2)`);
                    // the cursor stays in that base box, before
                    // the `^`, so a digit typed next fills it.
                    let root = matches!(text, "√(" | "∛(");
                    let inserted = if root {
                        format!("{text})")
                    } else {
                        text.to_string()
                    };
                    self.expr.insert_str(self.cursor, &inserted);
                    self.cursor += if root {
                        text.len()
                    } else if text == "^" {
                        0
                    } else {
                        inserted.len()
                    };
                    // A function/root/calculus template typed here
                    // takes the cursor into its own box; anything
                    // else leaves it before the fraction.
                    let first = text.chars().next().unwrap_or(' ');
                    if !(first.is_alphabetic()
                        || matches!(first, '√' | '∛' | '∫' | 'Σ' | '(' | '^')
                        || text == ALPHA_FRAC.to_string())
                    {
                        self.before_fraction = Some(outer_start + inserted.len());
                    }
                    self.exited.clear();
                    self.hist_pos = None;
                    return;
                }
            }
        }
        // `)` with the cursor immediately before the closing
        // paren of the box it is in exits that box instead of
        // inserting a second `)` — the closed empty template
        // opened at a fraction slot's start (`sin(□)1/2`, filled
        // then `)` lands after it, as on the device).
        if text == ")" && self.result.is_none() && self.math_io
            && self.expr[self.cursor..].starts_with(')')
            && self.slots_at_cursor().into_iter()
                .any(|s| s.kind == SlotKind::Arg && s.end == self.cursor)
        {
            self.cursor += 1;
            self.exited.clear();
            self.hist_pos = None;
            return;
        }
        // At the start of a fraction slot with content already
        // there, a root/function/`(` opens its own empty template
        // inside the slot (`√□1/2`, `sin(□)1/2`): it does not
        // capture the slot content the way the same key does
        // before the whole fraction (`sin(1/2`). `^` likewise
        // opens an empty base box in the slot (`□^1/2`), cursor
        // in the base so the next digit fills it. Black-box
        // verified against the ROM harness, both positions.
        if self.result.is_none() && self.math_io && self.exited.is_empty() {
            // A root/function/`(` anywhere inside a fraction
            // slot is its own closed template box: it must not
            // capture the rest of the slot or the denominator
            // (black-box `√2/√3`, `sin(30)/2` with `)` closing
            // the function in the numerator). At a slot start
            // with content, `^` keeps the empty-base behaviour.
            let in_frac_slot = self.slots_at_cursor().into_iter().next().is_some_and(|s| {
                matches!(s.kind, SlotKind::FracNum | SlotKind::FracDen)
            });
            let slot_start = self.slots_at_cursor().into_iter().next().is_some_and(|s| {
                matches!(s.kind, SlotKind::FracNum | SlotKind::FracDen)
                    && self.cursor == s.start
                    && s.start < s.end
            });
            let root = matches!(text, "√(" | "∛(");
            let function = text.ends_with('(')
                && text.chars().next().is_some_and(|c| c.is_alphabetic());
            if (in_frac_slot && (root || function || text == "(" || text == "log_["))
                || (slot_start && text == "^")
            {
                self.pending_stmts.clear();
                let inserted = if text == "log_[" {
                    // Log-base template in a fraction slot is
                    // closed up front (`log_[]()/`), or the
                    // outer slash is captured as a fraction in
                    // the base (black-box `(log_2(3))/4`).
                    format!("{text}]()")
                } else if root || function || text == "(" {
                    format!("{text})")
                } else {
                    text.to_string()
                };
                self.expr.insert_str(self.cursor, &inserted);
                self.cursor += if text == "^" { 0 } else { text.len() };
                self.exited.clear();
                self.hist_pos = None;
                return;
            }
        }
        // `)` after exiting a grouped template fraction inside
        // a group (`sin({30/2}` ▶ `)`) closes the enclosing
        // group, past the structural marker.
        if text == ")"
            && self.result.is_none()
            && self.math_io
            && !self.exited.is_empty()
            && self.expr[self.cursor..].starts_with(GROUP_CLOSE)
        {
            self.cursor += 1;
            if self.expr[self.cursor..].starts_with(')') {
                self.cursor += 1;
                self.exited.clear();
                self.hist_pos = None;
                return;
            }
            self.exited.clear();
        }
        // A sign typed in an empty fraction slot belongs to
        // that slot (`{-1}/2`, `1/{-2}` drawn with the sign in
        // the slot and a wider bar), unlike a sign before the
        // whole fraction (`-{1/2}` at the axis). Group-scope it
        // so the flat string keeps the distinction.
        if text == "-"
            && self.result.is_none()
            && self.math_io
            && self.exited.is_empty()
            && self.slots_at_cursor().into_iter().next().is_some_and(|s| {
                matches!(s.kind, SlotKind::FracNum | SlotKind::FracDen)
                    && s.start == s.end
                    && self.cursor == s.start
            })
        {
            self.pending_stmts.clear();
            self.expr.insert_str(
                self.cursor,
                &format!("{GROUP_OPEN}-{GROUP_CLOSE}"),
            );
            self.cursor += 2;
            self.exited.clear();
            self.hist_pos = None;
            return;
        }
        // A `)` typed inside a radical box or a fraction slot
        // is a literal glyph in the box (Syntax ERROR on `=`),
        // not the enclosing group's close (black-box `(1/2)`);
        // see `mathio::LITERAL_CLOSE`. Only the innermost box
        // counts: inside a parenthesised group in the radicand
        // or slot, `)` still closes that group.
        let literal_close;
        let text = if text == ")"
            && self.result.is_none()
            && self.math_io
            && self.exited.is_empty()
            && (self.slots_at_cursor().first().map_or(false, |s| s.kind == SlotKind::RootBody
                || (matches!(s.kind, SlotKind::FracNum | SlotKind::FracDen)
                    // Only a template fraction (group-scoped)
                    // traps `)`; a typed-numerator slash
                    // fraction (`sin(π/2)`, `(2/3)²`) lets it
                    // close the enclosing group (manual corpus).
                    && self.expr[..s.outer_start].ends_with(GROUP_OPEN)
                    // An unclosed `(` inside the slot itself
                    // (`sin(30` in a numerator) is what `)`
                    // closes; only a close with nothing to
                    // close in the slot is literal.
                    && self.expr[s.start..self.cursor].matches('(').count()
                        <= self.expr[s.start..self.cursor].matches(')').count()
                    // A parenthesised exponent (`2^(1/3)`) is
                    // the exception: `)` closes it.
                    && !self.slots_at_cursor().into_iter().any(|a| {
                        a.kind == SlotKind::Arg
                            && self.expr[..a.start].ends_with("^(")
                    }))
                || (s.kind == SlotKind::Arg && self.expr[..s.start].ends_with("]("))
                // Inside the Abs bars a typed `)` is literal too
                // (|3+4i)| is a Syntax ERROR; the bars close by
                // exiting the template). MATRIX/VECTOR Abs( is
                // flat text and keeps the ordinary close.
                || (s.kind == SlotKind::Arg
                    && self.expr[..s.start].ends_with("Abs(")
                    && !matches!(self.mode, Mode::Matrix | Mode::Vector)
                    && self.expr[s.start..self.cursor].matches('(').count()
                        <= self.expr[s.start..self.cursor].matches(')').count()))
                || self.calculus_slot().map_or(false, |(_, _, index)| index == 0))
        {
            literal_close = LITERAL_CLOSE.to_string();
            &literal_close
        } else {
            text
        };
        self.pending_stmts.clear();
        if self.result.is_some() {
            // Typing after a result: an operator (or det/Trn/Abs after a
            // matrix/vector result) continues from Ans/MatAns/VctAns,
            // anything else starts a fresh expression.
            let op_start = !(text == "\u{b7}" && self.expr.is_empty()
                    && matches!(self.result, Some(Value::Vector(_))))
                && text.chars().next().map_or(false, |c| "+-\u{d7}\u{f7}^!%\u{b2}\u{b3}\u{b7}\u{2220}".contains(c))
                || ["and", "or", "xor", "xnor"].iter().any(|op| text.starts_with(op))
                || text.starts_with('ŷ') || text.starts_with("x\u{302}")
                || text == "▶t";
            // A blank expression with Ans on the result line (AC
            // out of the MATRIX/VECTOR editor) is not a result to
            // wrap: Abs( there is a plain insert, as recorded for
            // det(MatA).
            let wraps = !self.expr.is_empty()
                && ((matches!(text, "det(" | "Trn(" | "Abs(")
                    && !matches!(self.result, Some(Value::Scalar(_))))
                || (text == "Angle("
                    && matches!(self.result, Some(Value::Vector(_))))
                // arg(/Conjg( after a result show the function
                // alone, no Ans wrap (black-box lane B); Abs(
                // and Rnd( wrap Ans.
                || (matches!(text, "Abs(" | "Rnd(")
                    && matches!(self.result, Some(Value::Scalar(_)))));
            self.expr = if op_start && !(self.mode == Mode::BaseN && self.expr.is_empty()) {
                self.result_prefix.clone()
            } else if wraps {
                format!("{}{}", text, self.result_prefix)
            } else { String::new() };
            self.cursor = self.expr.len();
            self.exited.clear();
            self.clear_result();
            self.ans_bottom = true;
            if wraps { return; } // prefix already includes the function
        } else if self.overwrite && !self.math_io {
            // INS overwrite (LineIO): the typed key replaces the
            // token/character under the cursor; at the end it appends.
            self.exited.clear();
            if self.cursor < self.expr.len() {
                let len = self.token_at(self.cursor).unwrap_or_else(|| {
                    self.expr[self.cursor..].chars().next().unwrap().len_utf8()
                });
                self.expr.replace_range(self.cursor..self.cursor + len, text);
            } else {
                self.expr.insert_str(self.cursor, text);
            }
            self.cursor += text.len();
            self.hist_pos = None;
            return;
        } else {
            // LineIO captures into template boxes too (see
            // slots_at_cursor).
            self.materialise_for_insert(text);
        }
        self.expr.insert_str(self.cursor, text);
        self.cursor += text.len();
        self.exited.clear();
        self.hist_pos = None;
    }

    /// Whether the cursor sits right after a power postfix or an
    /// exited ^ template, where the x²/x³/x⁻¹ keys are eaten
    /// instead of stacking (measured: (1+i)²², i⁻¹², 2³² all
    /// keep the single power; factorial still stacks).
    fn power_postfix_at_cursor(&self) -> bool {
        if self.result.is_some() { return false; }
        let before = &self.expr[..self.cursor];
        before.ends_with('²') || before.ends_with('³') || before.ends_with("^-1")
            || self.exited.iter().any(|s| {
                s.kind == SlotKind::Exponent && s.outer_end == self.cursor
                    // An exited ×10^ takes the postfix on the whole
                    // notation (`(1×10^3)²`), unlike a power box.
                    && !self.expr[..s.start].trim_end_matches(GROUP_OPEN).ends_with("\u{E051}10^")
            })
    }
    /// Entry is linear (LineIO-style flat text) in LineIO and on
    /// the STAT/MATRIX/VECTOR calculation screens even in MathIO
    /// (black-box round 8 lane C + lane C render faces: the
    /// fraction key there inserts the ┘ separator at the cursor,
    /// so fraction-first entry reads ┘1, not a numerator box).
    fn linear_entry(&self) -> bool {
        !self.math_io
            || matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector)
    }
    /// Fraction key. Pressed first (or after an operator) it opens
    /// an empty template with the cursor in the numerator, and
    /// ▶/▼ steps to the denominator. Inside a fraction slot it
    /// nests: in an empty numerator/denominator it opens a scoped
    /// inner template (`{□/□}/□`, `1/{□/□}`), and at the end of a
    /// typed numerator the numerator becomes the inner numerator
    /// with the cursor in the inner denominator (`{1/□}/□`,
    /// black-box). A mixed template's numerator nests the same way
    /// (parity framework round 1); only LineIO steps to the
    /// denominator.
    fn insert_fraction(&mut self) {
        if self.linear_entry() {
            // In a mixed/fraction numerator the fraction key
            // steps to the denominator (1⌊3 frac 4).
            if self.result.is_none() {
                if let Some(slot) = self.slots_at_cursor().into_iter().next() {
                    if slot.kind == SlotKind::FracNum && self.cursor == slot.end
                        && self.expr[self.cursor..].starts_with('/')
                    {
                        if let Some(den) = self.slot_pair(&slot, SlotKind::FracDen) {
                            self.cursor = den.start;
                            return;
                        }
                    }
                }
            }
            self.insert("/");
            return;
        }
        if self.result.is_none() {
            // The empty outer slot wins over an exited inner
            // template at the same cursor (`{1/2}/` ▼ then frac
            // nests in the outer denominator).
            let slot = self.slots_at_cursor().into_iter().find(|s| {
                matches!(s.kind, SlotKind::FracNum | SlotKind::FracDen)
                    && s.start == s.end
                    && self.cursor == s.start
            }).or_else(|| self.slots_at_cursor().into_iter().next());
            if let Some(slot) = slot {
                if slot.kind == SlotKind::FracNum
                    && self.cursor == slot.end
                    && self.expr[self.cursor..].starts_with('/')
                {
                    if slot.start < slot.end {
                        // Typed numerator becomes the inner
                        // numerator: group it with a fresh inner
                        // denominator slot, cursor inside it.
                        self.pending_stmts.clear();
                        self.expr.insert(slot.end, GROUP_CLOSE);
                        self.expr.insert(slot.end, '/');
                        self.expr.insert(slot.start, GROUP_OPEN);
                        self.cursor = slot.end + 2;
                        self.exited.clear();
                        self.hist_pos = None;
                        return;
                    }
                    // Empty numerator: scoped inner template.
                    self.pending_stmts.clear();
                    self.expr.insert_str(
                        self.cursor,
                        &format!("{GROUP_OPEN}/{GROUP_CLOSE}"),
                    );
                    self.cursor += 1;
                    self.exited.clear();
                    self.hist_pos = None;
                    return;
                }
                if slot.kind == SlotKind::FracDen
                    && slot.start == slot.end
                    && self.cursor == slot.start
                {
                    // Empty denominator: scoped inner template,
                    // cursor in its numerator.
                    self.pending_stmts.clear();
                    self.expr.insert_str(
                        self.cursor,
                        &format!("{GROUP_OPEN}/{GROUP_CLOSE}"),
                    );
                    self.cursor += 1;
                    self.exited.clear();
                    self.hist_pos = None;
                    return;
                }
            }
        }
        let prev = self.expr[..self.cursor].chars().last();
        // A fraction template also opens after the polar symbol,
        // nCr/nPr, a VERIFY relation, and the dot product: the
        // angle operand may itself be a fraction (`1/2∠1/3`,
        // black-box entry and value).
        let after_word_op = ["nCr", "nPr"].iter()
            .any(|op| self.expr[..self.cursor].ends_with(op));
        let template_first = self.result.is_some()
            || prev.is_none()
            || after_word_op
            || matches!(prev, Some('+' | '-' | '×' | '÷' | '(' | '[' | GROUP_OPEN | ',' | '=' | ':' | '^' | '⌊' | '/' | '∠' | '<' | '>' | '≤' | '≥' | '≠' | '·'));
        if template_first {
            // An empty exponent box, and a template after ×/÷,
            // need the fraction scoped by a structural group
            // (`2^</>`, `(1/2)÷</>` — unscoped, the flat string
            // would capture the left operand as numerator);
            // elsewhere the placeholder numerator parses as the
            // template. The same scoping keeps `2∠1/3` reading
            // as 2∠(1/3), not (2∠1)/3, and likewise after
            // nCr/nPr and a relation.
            let scoped = self.result.is_none()
                && (after_word_op
                    || matches!(prev, Some('×' | '÷' | '-' | '(' | '[' | '∠' | '<' | '>' | '≤' | '≥' | '≠' | '·'))
                    || self.slots_at_cursor().into_iter().next().is_some_and(|s| {
                        s.kind == SlotKind::Exponent
                            && !self.exponent_scoped(&s)
                    }));
            if scoped {
                self.insert(&format!("{GROUP_OPEN}/{GROUP_CLOSE}"));
                self.cursor -= 2;
            } else {
                // Before a fraction, this captures it as the new
                // denominator (`+□/{1/2}`); the cursor is then in
                // the new numerator, no longer before a template.
                self.insert("/");
                self.before_fraction = None;
                self.cursor -= 1;
            }
        } else {
            self.insert("/");
        }
    }

    /// Integral / derivative / sigma key: in MathIO a real
    /// template with comma-separated slots, cursor in the first
    /// slot; in LineIO the linear `∫(` form the device shows.
    fn insert_calculus(&mut self, template: &str, _linear: &str, cursor_back: usize) {
        // LineIO shows the same comma-separated template flat
        // (∫(X,0,1, black-box), so both use the template form.
        self.insert(template);
        self.cursor -= cursor_back;
    }

    /// ALPHA+fraction: the division-sign template, distinct from
    /// the fraction key (see mathio::ALPHA_FRAC). LineIO keeps the
    /// plain fraction behaviour.
    fn insert_alpha_fraction(&mut self) {
        if self.math_io && !self.linear_entry() {
            self.insert(&ALPHA_FRAC.to_string());
        } else {
            self.insert_fraction();
        }
    }

    /// SHIFT+fraction: the mixed-fraction template. With a whole
    /// part typed, the cursor lands in the numerator; pressed
    /// first, it lands in the whole-part box and ▶ steps through
    /// numerator then denominator (arith/060).
    fn insert_mixed(&mut self) {
        if self.linear_entry() {
            // LineIO mixed template is ⌊num/den drawn with no
            // separator; after a result it starts fresh.
            if self.result.is_some() {
                self.expr.clear(); self.cursor = 0; self.clear_result();
            }
            let whole_typed = self.expr[..self.cursor.min(self.expr.len())]
                .chars().last().map_or(false, |c| c.is_ascii_digit());
            let at = self.cursor;
            self.insert("⌊/");
            self.cursor = if whole_typed { at + "⌊".len() } else { at };
            return;
        }
        if self.result.is_some() {
            // After a result the device opens a mixed template
            // around the answer; a fresh template is the closest
            // settled behaviour (and must not panic).
            self.expr.clear(); self.cursor = 0; self.clear_result();
        }
        let prev = self.expr[..self.cursor].chars().last();
        let whole_typed = self.result.is_none()
            && !["nCr", "nPr"].iter()
                .any(|op| self.expr[..self.cursor].ends_with(op))
            && prev.is_some_and(|c| {
                c.is_ascii_digit()
                    || c.is_alphabetic()
                    || matches!(c, ')' | ']' | '%' | '!' | 'π' | '²' | '³' | '°' | '.')
            });
        let at = self.cursor;
        // After an operator the mixed template is scoped by a
        // structural group, like a fraction template: unscoped,
        // the flat string's whole part would capture the left
        // operand (`2∠1⌊1/3` drawing `2∠1` small as the whole).
        if !whole_typed && prev.is_some() {
            self.insert(&format!("{GROUP_OPEN}⌊/{GROUP_CLOSE}"));
        } else {
            self.insert("⌊/");
        }
        // The search window may start inside a multi-byte operator
        // before the cursor (`2∠` then SHIFT+fraction): back up to
        // a char boundary instead of panicking on the slice.
        let mut start = at.saturating_sub(2).min(self.expr.len());
        while start > 0 && !self.expr.is_char_boundary(start) {
            start -= 1;
        }
        if let Some(pos) = self.expr[start..].find("⌊/") {
            let pos = start + pos;
            self.cursor = if whole_typed { pos + "⌊".len() } else { pos };
        }
    }

    /// Keep typed text in the template box the cursor is in — or out
    /// of the box it has exited — by parenthesising where the flat
    /// string would otherwise capture or release it.
    ///
    /// A template box captures what is typed while the cursor is
    /// in it, including at its end: `1/2+1/3` typed without ▶ is
    /// 1/(2+1/3) and `2^3+4` is 2^(3+4) (recorded frames
    /// arith/021, arith/048). ▶/▼ exits the box; after exiting, a
    /// digit, postfix, `^`, or (for a fraction) a following factor
    /// binds to the whole template, so the template is
    /// parenthesised first. A digit at a denominator/exponent end
    /// extends that box's number, and an exponent factor typed at
    /// the exponent's end belongs to it (`2^(3X)`).
    fn materialise_for_insert(&mut self, text: &str) {
        let first = text.chars().next().unwrap_or(' ');
        let starts_factor = first.is_alphabetic()
            || matches!(first, '(' | GROUP_OPEN | '√' | '∛' | '∫' | 'Σ' | '∏' | 'π');
        if !self.exited.is_empty() {
            // A conversion command binds to the whole exited
            // template without parentheses (`1/2▶in►cm`, recorded).
            // An exited ×10^ is different: whatever follows binds
            // to the whole scientific notation and the device
            // draws visible parentheses (`(1×10^3)+1`,
            // `(1×10^3)3`, `(1×10^3)²`, parity framework round 1).
            let sci_exit = self.exited.iter().any(|s| {
                s.kind == SlotKind::Exponent
                    && self.expr[..s.start].trim_end_matches(GROUP_OPEN).ends_with("\u{E051}10^")
            });
            let captures = sci_exit || !text.contains('►')
                && (first.is_ascii_digit()
                || first == '.'
                || matches!(text, "^" | "^-1" | "!" | "%" | "²" | "³" | "°" | "⌊" | "nPr" | "nCr" | "ŷ")
                || text.starts_with("x\u{302}")
                || (starts_factor
                    && self.exited.iter().any(|s| s.kind == SlotKind::FracDen)));
            if captures {
                // Wrap the outermost exited template; if an outer
                // exponent box still contains the cursor, wrap that
                // too, or the typed text would land outside it
                // (`2^((3^2)4)`, not `(2^(3^2))4`).
                // An exited x10^ wraps only the scientific
                // notation itself, even inside Abs bars:
                // Abs((1x10^99)+1x10^99i), not a wrap of the
                // whole unclosed Abs( template (Syntax ERROR,
                // measured black-box in CMPLX).
                let outer = if sci_exit {
                    *self.exited.iter().find(|s| {
                        s.kind == SlotKind::Exponent
                            && self.expr[..s.start]
                                .trim_end_matches(GROUP_OPEN)
                                .ends_with("\u{E051}10^")
                    }).unwrap()
                } else {
                    *self.exited.iter()
                        .max_by_key(|s| s.outer_end - s.outer_start)
                        .unwrap()
                };
                let remaining_exp = self.slots_at_cursor().into_iter().find(|s| {
                    s.kind == SlotKind::Exponent && !self.exited.contains(s)
                });
                // Structural wrap either way (a literal `)` before
                // a digit is a Syntax ERROR on the device); the
                // renderer draws the brackets around a grouped
                // ×10^ only.
                self.wrap_range(outer.outer_start, outer.outer_end);
                self.cursor = outer.outer_end + 2; // just past `)`
                if let Some(exp) = remaining_exp {
                    // The inner wrap shifted the exponent box by the
                    // two parentheses now inside it.
                    self.wrap_range(exp.start, exp.end + 2);
                    // wrap_range leaves the cursor inside this wrap,
                    // just past the inner template's `)`.
                }
            }
            return;
        }
        let Some(slot) = self.slots_at_cursor().into_iter().next() else {
            return;
        };
        if slot.start == slot.end {
            return; // empty box: typed text simply fills it
        }
        // The ×10^ exponent is an integer slot: an operator,
        // postfix or factor typed after its digits leaves the
        // slot (2×10^3×4 = 8000; in CMPLX 1×10^2i is 100i and
        // 1×10^10+1×10^10i evaluates), unlike a plain power
        // exponent which captures (2^3+4 = 128; 10^(1+i) typed
        // with the 10^ key is a Math ERROR). Measured.
        if slot.kind == SlotKind::Exponent
            && !(first.is_ascii_digit() || first == '.')
        {
            let prefix = self.expr[..slot.start].trim_end_matches(GROUP_OPEN);
            // Only the ×10^ exponent is an integer slot; a plain
            // 10^ exponent captures like any power (10^(2+3) is
            // 100000, black-box MathIO and LineIO).
            let sci = prefix.ends_with("\u{E051}10^");
            if sci {
                if self.expr[self.cursor..].starts_with(GROUP_CLOSE) {
                    self.cursor += GROUP_CLOSE.len_utf8();
                } else {
                    self.wrap_range(slot.start, slot.end);
                    self.cursor = slot.end + 2; // past the group close
                }
                return;
            }
        }
        if slot.kind == SlotKind::Exponent && self.exponent_scoped(&slot) {
            return; // `2^(3+4`: the brackets already scope it
        }
        if self.linear_entry() && slot.kind == SlotKind::FracDen
            && matches!(first, '+' | '-' | '×' | '÷' | '/' | '⌊' | '·')
        {
            // Linear `/` is plain division: it does not capture a
            // following sum into the denominator (1/2+3 is 7/2,
            // 1/2+1/3 is 5/6, in LineIO and on the STAT/MATRIX
            // screens alike, black-box), unlike MathIO and
            // unlike the linear exponent/radicand boxes.
            self.wrap_range(slot.outer_start, slot.outer_end);
            self.cursor = slot.outer_end + 2;
            return;
        }
        let escapes = match slot.kind {
            // A sum typed inside a numerator/denominator belongs to
            // that box; at the numerator's end it would otherwise
            // be stranded before the `/`.
            SlotKind::FracNum | SlotKind::MixedWhole => {
                (matches!(first, '+' | '-' | '=' | ':') && self.cursor < slot.end)
                    || (matches!(first, '+' | '-') && self.cursor == slot.end)
            }
            SlotKind::FracDen => {
                matches!(first, '+' | '-' | '×' | '÷' | '/' | '⌊' | '·' | '=' | ':')
                    || matches!(text, "nPr" | "nCr")
                    // A conversion command typed inside the
                    // denominator converts the denominator
                    // (`1/(2in►cm)` = 25/127, recorded), so it
                    // is scoped into the box like an operator.
                    || text.contains('►')
            }
            // An exponent is a unary box: operators and following
            // factors typed inside it belong to it. A digit at its
            // end extends the exponent number instead.
            SlotKind::Exponent => {
                matches!(first, '+' | '-' | '×' | '÷' | '/' | '⌊' | '·')
                    || matches!(text, "nPr" | "nCr")
                    || starts_factor
                    || ((first.is_ascii_digit() || first == '.')
                        && !self.expr[..self.cursor]
                            .chars().last()
                            .map_or(false, |c| c.is_ascii_digit() || c == '.'))
            }
            // Delimiter boxes (argument, radicand, log base) already
            // scope typed text by their brackets.
            SlotKind::LogBase | SlotKind::RootBody | SlotKind::Arg => false,
        };
        if escapes {
            self.wrap_range(slot.start, slot.end);
            // Cursor was inside the box; it is now inside the wrap.
            if self.cursor > slot.end + 1 {
                self.cursor = slot.end + 1;
            }
        }
    }

    /// Append a ▶r∠θ / ▶a+bi command to the calculation in progress
    /// (replacing a command already there). Right after a result the
    /// command attaches to that calculation, so its exact form is
    /// kept; on an empty expression it applies to Ans.
    fn insert_conversion(&mut self, suffix: &str) {
        let (body, _) = split_conversion(&self.expr);
        let body = body.to_string();
        self.expr = if self.result.is_some() || body.is_empty() {
            format!("Ans{}", suffix)
        } else {
            format!("{}{}", body, suffix)
        };
        self.cursor = self.expr.len();
        self.exited.clear();
        self.clear_result();
        self.hist_pos = None;
    }

    fn backspace(&mut self) {
        // DEL on a displayed result is eaten; the entry/result
        // stay (black-box COMP/CMPLX/BASE-N/STAT, 2027-01-01).
        if self.result.is_some() { return; }
        // DEL at the start of a leading fraction — before the
        // whole template or at its numerator start, the two
        // positions ▶ wrap / ▶ enter land on — deletes the
        // template itself, joining numerator and denominator
        // (`1/2` DEL is `12`, black-box verified; an earlier
        // `1+2` reading was wrong).
        if self.cursor == 0 {
            self.before_fraction = None;
            self.before_fraction_den = false;
            if let Some(slot) = template_slots(&self.expr).into_iter().find(|s| {
                s.kind == SlotKind::FracNum && s.outer_start == 0
            }) {
                if let Some(op) = slot.op {
                    self.expr.remove(op);
                    self.exited.clear();
                    self.hist_pos = None;
                    return;
                }
            }
            // DEL at the very start deletes the first token
            // (black-box: `123` ▶ DEL is `23`, `sin(30` ▶ DEL
            // is `30`, `1×10^3` ▶ DEL is `×10^3`).
            if !self.expr.is_empty() {
                let len = self.token_at(0).unwrap_or_else(|| {
                    self.expr.chars().next().unwrap().len_utf8()
                });
                self.expr.replace_range(0..len, "");
                self.hist_pos = None;
            }
            self.exited.clear();
            return;
        }
        // DEL just outside an exited fraction/exponent template
        // only re-enters the box; a second DEL deletes inside it
        // (`1/2` ▶ DEL keeps `1/2`, ▶ DEL DEL is `1/`;
        // `2^3` ▶ DEL keeps `2^3`, black-box). The same holds
        // after ²/³/^-1, whose cursor sits outside the
        // superscript: first DEL re-enters, second deletes it
        // leaving the empty superscript box (`2²` DEL DEL is
        // Syntax ERROR on `=`).
        if self.math_io && self.exited.pop().is_some() {
            if self.expr[..self.cursor].ends_with("^-1") {
                self.superscript_entered = true;
            }
            return;
        }
        if self.math_io
            && self.cursor == self.expr.len()
            && (self.expr.ends_with('²') || self.expr.ends_with('³')
                || self.expr.ends_with("^-1"))
            && !self.superscript_entered
        {
            self.superscript_entered = true;
            return;
        }
        self.before_fraction = None;
        self.before_fraction_den = false;
        // DEL at the start of a non-empty denominator box moves
        // back into the numerator instead of deleting the `/`
        // (`1/2` at the 2, DEL, then 3 edits the numerator:
        // `13/2`). DEL at the start of a non-empty exponent box
        // instead deletes the `^`, merging base and exponent
        // (`2^3` ◀ DEL is `23`, then 4 is `243`, black-box).
        // An empty box (`1/`, `2^`) deletes its operator.
        if self.math_io && self.exited.is_empty() && self.result.is_none() {
            if let Some(slot) = self.slots_at_cursor().into_iter().next() {
                if self.cursor == slot.start
                    && (slot.start < slot.end
                        // Empty denominator of a nested fraction:
                        // DEL steps back to the numerator, the
                        // template stays (black-box); only a
                        // plain leading `1/` deletes its `/`.
                        || (slot.kind == SlotKind::FracDen && slot.outer_start > 0))
                {
                    match slot.kind {
                        SlotKind::FracDen => {
                            if let Some(num) = self.slot_pair(&slot, SlotKind::FracNum) {
                                self.cursor = num.end;
                                return;
                            }
                        }
                        SlotKind::FracNum => {
                            if let Some(whole) = self.slot_pair(&slot, SlotKind::MixedWhole) {
                                self.cursor = whole.end;
                                return;
                            }
                        }
                        SlotKind::Exponent => {
                            if let Some(op) = slot.op {
                                // `^-1` is not a typed exponent
                                // box: DEL inside it deletes the
                                // `1`, leaving `^-` (black-box).
                                if self.expr[op..].starts_with("\u{d7}10^") {
                                    // Sci slot op points at the
                                    // \u{d7}: DEL deletes the whole
                                    // \u{d7}10^ prefix.
                                    self.expr.replace_range(op..op + "\u{d7}10^".len(), "");
                                    self.cursor = op;
                                    self.exited.clear();
                                    self.hist_pos = None;
                                    return;
                                }
                                if !self.expr[op..].starts_with("^-1") {
                                    // DEL at the start of a
                                    // 10^/e^/\u{d7}10^ template
                                    // exponent deletes the whole
                                    // prefix, leaving the exponent
                                    // content (black-box:
                                    // SHIFT+log 3 \u{25c0} DEL 2 is
                                    // 23); a plain base (2^3) only
                                    // loses the ^.
                                    let before = &self.expr[..op];
                                    let boundary = |text: &str| {
                                        before[..before.len() - text.len()]
                                            .chars().last()
                                            .map_or(true, |c| {
                                                !c.is_alphanumeric()
                                                    && !matches!(c, '.' | ')' | ']' | GROUP_CLOSE)
                                            })
                                    };
                                    let prefix_len = if before.ends_with("\u{E051}10") {
                                        "\u{E051}10".len()
                                    } else if before.ends_with("10") && boundary("10") {
                                        2
                                    } else if before.ends_with('e') && boundary("e") {
                                        1
                                    } else {
                                        0
                                    };
                                    self.expr.replace_range(op - prefix_len..=op, "");
                                    self.cursor = op - prefix_len;
                                    self.exited.clear();
                                    self.hist_pos = None;
                                    return;
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        self.exited.clear();
        // Second DEL inside a re-entered ²/³ superscript deletes
        // the digit but leaves the empty superscript box, which
        // is a Syntax ERROR on `=` (`2^` internally).
        if self.superscript_entered
            && self.cursor == self.expr.len()
            && (self.expr.ends_with('²') || self.expr.ends_with('³'))
        {
            self.superscript_entered = false;
            self.expr.pop();
            self.expr.push('^');
            self.cursor = self.expr.len();
            self.clear_result();
            self.hist_pos = None;
            return;
        }
        // ◀ lands on the ²/³ cell; DEL deletes it, leaving the
        // empty superscript box (`2²` ◀ DEL, black-box).
        if self.math_io
            && self.cursor < self.expr.len()
            && self.expr[self.cursor..].starts_with(['²', '³'])
            && self.cursor + '²'.len_utf8() == self.expr.len()
        {
            self.expr.truncate(self.cursor);
            self.expr.push('^');
            self.cursor = self.expr.len();
            self.superscript_entered = false;
            self.clear_result();
            self.hist_pos = None;
            return;
        }
        // DEL inside a re-entered ^-1 deletes the `1`.
        if self.superscript_entered && self.expr[..self.cursor].ends_with("^-1") {
            self.superscript_entered = false;
            self.expr.pop();
            self.cursor = self.expr.len();
            self.clear_result();
            self.hist_pos = None;
            return;
        }
        self.superscript_entered = false;
        let len = self.token_before(self.cursor).unwrap_or_else(|| {
            self.expr[..self.cursor].chars().last().unwrap().len_utf8()
        });
        let start = self.cursor - len;
        let deleted = self.expr[start..self.cursor].to_string();
        self.expr.replace_range(start..self.cursor, "");
        self.cursor = start;
        // Deleting a root template also deletes its closing
        // paren when the radicand had been exited
        // (`√(9)` ◀◀ DEL is `9`, not `9)`, black-box).
        if deleted == "√(" || deleted == "∛(" {
            // Remove the template's matching close, wherever the
            // radicand ends (`√(9)+1` ◀◀◀ DEL is `9+1`).
            let mut depth = 0i32;
            let mut close = None;
            for (i, ch) in self.expr[self.cursor..].char_indices() {
                match ch {
                    '(' => depth += 1,
                    ')' if depth == 0 => { close = Some(self.cursor + i); break; }
                    ')' => depth -= 1,
                    _ => {}
                }
            }
            if let Some(close) = close {
                self.expr.remove(close);
            }
        }
        self.clear_result();
        self.hist_pos = None;
    }

    /// ◀: one token/character left, out of a box to its left
    /// neighbour (denominator start → numerator end, argument start
    /// → log base end), or back into a template just exited. After
    /// a result, ◀ enters editing of the displayed expression.
    fn move_left(&mut self) {
        // ◀ before a fraction wraps to the end, outside the last
        // template (a digit typed there multiplies it).
        if self.before_fraction.take().is_some() && self.result.is_none() {
            self.before_fraction_den = false;
            self.cursor = self.expr.len();
            self.exited = self.trailing_exited();
            return;
        }
        self.before_fraction_den = false;
        if self.result.is_some() {
            // ◀ after a result enters editing at the end; the
            // next ◀ is the first step left.
            self.clear_result();
            self.ans_bottom = true;
            self.hist_pos = None;
            self.exited.clear();
            self.cursor = self.expr.len();
            return;
        }
        if self.exited.pop().is_some() {
            // Re-entering a ^-1 superscript: DEL now deletes
            // inside it (`2x⁻¹` ◀ DEL is `2^-`, black-box).
            if self.expr[..self.cursor].ends_with("^-1") {
                self.superscript_entered = true;
            }
            return; // re-enter the box just exited
        }
        if self.math_io {
            if let Some(slot) = self.slots_at_cursor().into_iter().next() {
                if self.cursor == slot.start {
                    match slot.kind {
                        SlotKind::FracDen => {
                            if let Some(num) = self.slot_pair(&slot, SlotKind::FracNum) {
                                // Numerator is a grouped inner
                                // fraction: ◀ lands after it, at
                                // the outer numerator's end
                                // (black-box editing walk).
                                self.cursor = num.end
                                    + usize::from(
                                        self.expr[num.end..].starts_with(GROUP_CLOSE),
                                    );
                                return;
                            }
                        }
                        SlotKind::FracNum => {
                            if let Some(whole) = self.slot_pair(&slot, SlotKind::MixedWhole) {
                                self.cursor = whole.end;
                                return;
                            }
                        }
                        SlotKind::Arg if self.expr[..self.cursor].ends_with("](") => {
                            // Back into the log base box.
                            self.cursor -= 2;
                            return;
                        }
                        _ => {}
                    }
                }
            }
        }
        if self.cursor > 0 {
            let len = self.token_before(self.cursor).unwrap_or_else(|| {
                self.expr[..self.cursor].chars().last().unwrap().len_utf8()
            });
            self.cursor -= len;
        } else if self.math_io && !self.expr.is_empty() {
            // ◀ at the start wraps to the end, outside the last
            // template (MathIO; in LineIO the key is eaten at the
            // boundary, black-box).
            self.cursor = self.expr.len();
            self.exited = self.trailing_exited();
        }
    }

    /// The fraction-denominator/exponent box ending at the end of
    /// the expression, as an exited template: wrap landings at
    /// the end are outside it, like a ▶ exit.
    fn trailing_exited(&self) -> Vec<Slot> {
        if !self.math_io {
            return Vec::new();
        }
        template_slots(&self.expr)
            .into_iter()
            .filter(|s| {
                matches!(s.kind, SlotKind::FracDen | SlotKind::Exponent)
                    && s.end == self.expr.len()
            })
            .max_by_key(|s| s.outer_end - s.outer_start)
            .into_iter()
            .collect()
    }

    /// ▶: one token/character right, into the next box (numerator
    /// end → denominator, log base end → argument, materialising
    /// the `](` the template implies), or out of the current box
    /// (past its `)`, appending one if unclosed; for a fraction /
    /// exponent, recording the exit — see `exited`). After a
    /// result, ▶ enters editing from the start of the expression.
    fn move_right(&mut self) {
        // ▶ before a fraction enters its numerator at the start
        // (a digit typed then edits the numerator: `91/2`).
        if let Some(outer_start) = self.before_fraction.take() {
            self.before_fraction_den = false;
            if self.result.is_none() {
                self.cursor = outer_start;
                return;
            }
        }
        self.before_fraction_den = false;
        if self.result.is_some() {
            // ▶ after a result enters editing at the start; the
            // next ▶ is the first step right.
            self.clear_result();
            self.ans_bottom = true;
            self.hist_pos = None;
            self.exited.clear();
            self.cursor = 0;
            return;
        }
        if self.math_io && !self.linear_entry() {
            if !self.exited.is_empty() {
                // Exit the next outer box ending here, if any
                // (`sin(1/2` ▶ ▶ leaves the fraction, then the
                // argument, appending its `)`); otherwise move
                // past whatever follows.
                // Out of a box inside a calculus slot (a fraction
                // or exponent in the integrand), ▶ steps to the
                // next slot (or out of the template), never
                // inserting a `)` before the slot separator.
                let calculus_end = template_slots(&self.expr).into_iter().any(|s| {
                    s.kind == SlotKind::Arg
                        && s.end == self.cursor
                        && (self.expr[s.outer_start..].starts_with("∫(")
                            || self.expr[s.outer_start..].starts_with("Σ(")
                            || self.expr[s.outer_start..].starts_with("d/dx("))
                });
                if calculus_end {
                    // A log-base argument filling the slot is
                    // exited first, landing back in the slot;
                    // only the next ▶ steps to the next slot
                    // (∫(log_[2](8 ▶ ▶ 3 fills the lower
                    // bound, black-box). An Abs/root wrapper
                    // steps straight to the next slot instead
                    // (∫(Abs(1/2 ▶ ▶ 3 likewise fills the
                    // lower bound, black-box).
                    if let Some(wrapper) = self.slots_at_cursor().into_iter().find(|s| {
                        s.end == self.cursor
                            && s.kind == SlotKind::Arg
                            && s.op.is_some_and(|op| {
                                self.expr[..op].ends_with(']')
                            })
                    }) {
                        self.exited.clear();
                        self.exit_delimited_box(&wrapper);
                        return;
                    }
                    self.exited.clear();
                    // A grouped fraction filling the slot
                    // (`∫({1/2},,)`) sits before the separator:
                    // step over its group close too, landing in
                    // the next slot, not back in the denominator.
                    if self.expr[self.cursor..].starts_with(GROUP_CLOSE)
                        && (self.expr[self.cursor + 1..].starts_with(',')
                            || self.expr[self.cursor + 1..].starts_with(')'))
                    {
                        self.cursor += 2;
                    } else if self.expr[self.cursor..].starts_with(',')
                        || self.expr[self.cursor..].starts_with(')')
                    {
                        self.cursor += 1;
                    }
                    return;
                }
                // Exited a grouped inner fraction in a numerator:
                // ▶ steps straight to the outer denominator
                // (`{1/2}/` ▶ ▶ is in the outer denominator).
                if self.expr[self.cursor..].starts_with(GROUP_CLOSE)
                    && self.expr[self.cursor + 1..].starts_with('/')
                {
                    self.cursor += 2;
                    self.exited.clear();
                    return;
                }
                // Exited a grouped fraction that fills an
                // unclosed argument (`sin({1/2}`): ▶ wraps to
                // the start, like the plain argument end.
                if self.expr[self.cursor..].starts_with(GROUP_CLOSE)
                    && self.cursor + GROUP_CLOSE.len_utf8() == self.expr.len()
                    && !self.expr[..self.cursor].contains("](")
                    && template_slots(&self.expr).into_iter().any(|s| {
                        s.kind == SlotKind::LogBase && s.start <= self.cursor
                    })
                {
                    // Grouped fraction filling the log base
                    // (`log_[{1/2}`): ▶ enters the argument.
                    self.exited.clear();
                    self.cursor += GROUP_CLOSE.len_utf8();
                    self.enter_log_argument();
                    return;
                }
                if self.expr[self.cursor..].starts_with(GROUP_CLOSE)
                    && self.cursor + GROUP_CLOSE.len_utf8() == self.expr.len()
                {
                    self.exited.clear();
                    self.cursor = 0;
                    self.before_fraction = self.leading_fraction();
                    return;
                }
                if let Some(slot) = self.slots_at_cursor().into_iter().find(|s| {
                    s.end == self.cursor && !self.exited.contains(s)
                }) {
                    match slot.kind {
                        SlotKind::FracNum => {
                            if let Some(den) = self.slot_pair(&slot, SlotKind::FracDen) {
                                self.cursor = den.start;
                                self.exited.clear();
                                return;
                            }
                        }
                        SlotKind::FracDen => {
                            self.exited.push(slot);
                            return;
                        }
                        SlotKind::Exponent
                            if !(self.exponent_scoped(&slot)
                                && (self.expr[self.cursor..].starts_with(')')
                                    || self.expr[self.cursor..].starts_with(GROUP_CLOSE))) =>
                        {
                            self.exited.push(slot);
                            return;
                        }
                        SlotKind::Arg | SlotKind::RootBody => {
                            self.exited.clear();
                            if slot.kind == SlotKind::Arg
                                && slot.close.is_none()
                                && self.cursor == self.expr.len()
                                && !slot.op.is_some_and(|op| self.expr[..op].ends_with(']') || self.expr[..op].ends_with("Abs"))
                            {
                                // ▶ at the end of an unclosed
                                // argument wraps to the start
                                // (black-box `sin(30` ▶ `4` is
                                // `4sin(30`); no `)` is appended.
                                self.cursor = 0;
                                self.before_fraction = self.leading_fraction();
                            } else {
                                self.exit_delimited_box(&slot);
                            }
                            return;
                        }
                        SlotKind::LogBase => {
                            self.exited.clear();
                            self.enter_log_argument();
                            return;
                        }
                        _ => {}
                    }
                }
                if self.cursor >= self.expr.len() {
                    if template_close(&self.expr) == Some("]") {
                        self.exit_root_box();
                    } else if !self.expr.is_empty() {
                        // ▶ at the end wraps to the start.
                        self.exited.clear();
                        self.cursor = 0;
                        self.before_fraction = self.leading_fraction();
                    }
                    return;
                }
                self.exited.clear();
            } else if let Some((_, slots, index)) = self.calculus_slot() {
                if self.cursor == slots[index].end {
                    if self.expr[self.cursor..].starts_with(',')
                        || self.expr[self.cursor..].starts_with(')')
                    {
                        self.cursor += 1;
                    } else if self.cursor >= self.expr.len() {
                        self.expr.push(')');
                        self.cursor += 1;
                    }
                    return;
                }
            } else if let Some(slot) = self.slots_at_cursor().into_iter().next() {
                match slot.kind {
                    // A fraction nested in a denominator is one
                    // cell at that level: ▶ from its numerator
                    // start steps past the whole template, so a
                    // digit typed then is a denominator factor
                    // (black-box verified on `1/(3·1/2)`).
                    SlotKind::FracNum
                        if self.cursor == slot.start
                            && template_slots(&self.expr).into_iter().any(|s| {
                                s.kind == SlotKind::FracDen
                                    && s.start <= slot.outer_start
                                    && slot.outer_end <= s.end
                                    && s.outer_start != slot.outer_start
                            }) =>
                    {
                        self.cursor = slot.outer_end;
                        if self.expr[self.cursor..].starts_with(GROUP_CLOSE) {
                            self.cursor += 1;
                        }
                        if let Some(den) = self.slot_pair(&slot, SlotKind::FracDen) {
                            self.exited.push(den);
                        }
                        return;
                    }
                    // A function argument filling a fraction
                    // numerator: ▶ drops to the outer
                    // denominator (`sin(1)/` ▶, black-box),
                    // unlike a radicand, which ▶ leaves inside
                    // the numerator (`√(2)3/`).
                    SlotKind::Arg if self.cursor == slot.end
                        && template_slots(&self.expr).into_iter().any(|n| {
                            n.kind == SlotKind::FracNum
                                && n.start <= slot.outer_start
                                && slot.outer_end <= n.end
                        }) =>
                    {
                        if let Some(num) = template_slots(&self.expr).into_iter().find(|n| {
                            n.kind == SlotKind::FracNum
                                && n.start <= slot.outer_start
                                && slot.outer_end <= n.end
                        }) {
                            if let Some(den) = self.slot_pair(&num, SlotKind::FracDen) {
                                self.cursor = den.start;
                                return;
                            }
                        }
                    }
                    SlotKind::FracNum if self.cursor == slot.end => {
                        if let Some(den) = self.slot_pair(&slot, SlotKind::FracDen) {
                            self.cursor = den.start;
                            return;
                        }
                    }
                    SlotKind::MixedWhole if self.cursor == slot.end => {
                        if let Some(num) = self.slot_pair(&slot, SlotKind::FracNum) {
                            self.cursor = num.start;
                            return;
                        }
                    }
                    SlotKind::LogBase if self.cursor == slot.end => {
                        self.enter_log_argument();
                        return;
                    }
                    SlotKind::FracDen | SlotKind::Exponent
                        if self.cursor == slot.end =>
                    {
                        // A parenthesised exponent (`2^(3)`) is
                        // left by moving past its `)`, not by
                        // recording an exit inside it.
                        if slot.kind == SlotKind::Exponent
                            && self.exponent_scoped(&slot)
                            && (self.expr[self.cursor..].starts_with(')')
                                || self.expr[self.cursor..].starts_with(GROUP_CLOSE))
                        {
                            self.cursor += 1;
                        } else if slot.kind == SlotKind::Exponent
                            && self.cursor == self.expr.len()
                            && self.expr[..slot.start]
                                .trim_end_matches(GROUP_OPEN)
                                .ends_with("\u{E051}10^")
                            // Inside Abs bars / a function argument
                            // / an e^ box, ▶ only leaves the x10^
                            // exponent; the wrap-to-start is for a
                            // trailing top-level notation only
                            // (Abs(1x10^99+1x10^99i) and
                            // e^(1x10^-12)-1, black-box).
                            && !template_slots(&self.expr).into_iter().any(|s| {
                                s != slot
                                    && s.start <= slot.outer_start
                                    && slot.outer_end <= s.end
                            })
                        {
                            // ▶ out of a trailing ×10^ exponent
                            // wraps straight to the start of the
                            // expression (black-box: `1×10^3` ▶
                            // then `4` is `41×10^3`, ▶ DEL is
                            // `×10^3`); a plain power/fraction
                            // exit lands outside the template and
                            // needs a second ▶ to wrap.
                            self.exited.clear();
                            self.cursor = 0;
                            self.before_fraction = self.leading_fraction();
                        } else {
                            self.exited.push(slot);
                        }
                        return;
                    }
                    SlotKind::Arg | SlotKind::RootBody
                        if self.cursor == slot.end =>
                    {
                        // ▶ out of a function argument inside a
                        // fraction slot leaves the whole fraction
                        // (black-box `sin(30` ▶ ▼ `2` is Syntax
                        // ERROR); `)` is the key that closes the
                        // function inside the slot.
                        if slot.kind == SlotKind::Arg {
                            if let Some(frac) = self.slots_at_cursor().into_iter().find(|s| {
                                matches!(s.kind, SlotKind::FracNum | SlotKind::FracDen)
                            }) {
                                self.cursor = frac.outer_end;
                                if self.expr[self.cursor..].starts_with(GROUP_CLOSE) {
                                    self.cursor += 1;
                                }
                                if let Some(den) = self.slot_pair(&frac, SlotKind::FracDen) {
                                    self.exited.clear();
                                    self.exited.push(den);
                                }
                                return;
                            }
                        }
                        if slot.kind == SlotKind::Arg
                            && slot.close.is_none()
                            && !slot.op.is_some_and(|op| {
                                self.expr[..op].ends_with("Abs")
                                    || self.expr[..op].ends_with(']')
                            })
                            && self.expr[self.cursor..].starts_with(',')
                            && template_slots(&self.expr).into_iter().any(|s| {
                                s.kind == SlotKind::Arg
                                    && s.end == self.cursor
                                    && (self.expr[s.outer_start..].starts_with("∫(")
                                        || self.expr[s.outer_start..].starts_with("Σ(")
                                        || self.expr[s.outer_start..].starts_with("d/dx("))
                            })
                        {
                            self.cursor += 1;
                        } else if slot.kind == SlotKind::Arg
                            && slot.close.is_none()
                            && self.cursor == self.expr.len()
                            && !slot.op.is_some_and(|op| self.expr[..op].ends_with(']') || self.expr[..op].ends_with("Abs"))
                        {
                            // Unclosed argument at the end:
                            // ▶ wraps to the start, appending
                            // no `)` (black-box, see above).
                            self.exited.clear();
                            self.cursor = 0;
                            self.before_fraction = self.leading_fraction();
                        } else {
                            self.exit_delimited_box(&slot);
                        }
                        return;
                    }
                    _ => {}
                }
            }
        }
        if self.linear_entry() && self.result.is_none() {
            // LineIO ▶ steps between template slots (mixed
            // whole → numerator → denominator, fraction numerator
            // → denominator, log base → argument, calculus slot
            // → next slot); at a denominator/exponent end it is
            // eaten, keeping the capture (black-box).
            if let Some((_, slots, index)) = self.calculus_slot() {
                if self.cursor == slots[index].end && index + 1 < slots.len() {
                    self.cursor = slots[index + 1].start;
                    return;
                }
            }
            if let Some(slot) = self.slots_at_cursor().into_iter().next() {
                if self.cursor == slot.end {
                    match slot.kind {
                        SlotKind::MixedWhole => {
                            if let Some(num) = self.slot_pair(&slot, SlotKind::FracNum) {
                                self.cursor = num.start;
                                return;
                            }
                        }
                        SlotKind::FracNum => {
                            if let Some(den) = self.slot_pair(&slot, SlotKind::FracDen) {
                                self.cursor = den.start;
                                return;
                            }
                        }
                        SlotKind::LogBase => {
                            self.enter_log_argument();
                            return;
                        }
                        SlotKind::FracDen
                            if matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector) =>
                        {
                            // ▶ leaves a fraction on the
                            // STAT/MATRIX/VECTOR screens
                            // (1┘2 ▶ +1 is 1.5), unlike LineIO
                            // and unlike a power there
                            // (2^(3 ▶ +1 is 2^(3+1), black-box).
                            if !self.exited.contains(&slot) {
                                self.exited.push(slot);
                            }
                            return;
                        }
                        SlotKind::FracDen | SlotKind::Exponent => return,
                        _ => {}
                    }
                }
            }
        }
        if self.cursor < self.expr.len() {
            let len = self.token_at(self.cursor).unwrap_or_else(|| {
                self.expr[self.cursor..].chars().next().unwrap().len_utf8()
            });
            self.cursor += len;
        } else if self.math_io && !self.linear_entry() && template_close(&self.expr) == Some("]") {
            self.exit_root_box();
        } else if self.math_io && !self.linear_entry() && !self.expr.is_empty() {
            // ▶ at the end wraps to the start (MathIO only; in
            // LineIO the key is eaten at the boundary, black-box).
            self.exited.clear();
            self.cursor = 0;
            self.before_fraction = self.leading_fraction();
        }
    }

    /// The numerator index when the expression begins with a
    /// fraction template (the ▶ wrap landing is before it).
    fn leading_fraction(&self) -> Option<usize> {
        if !self.math_io {
            return None;
        }
        template_slots(&self.expr)
            .into_iter()
            .find(|s| s.kind == SlotKind::FracNum && s.outer_start == 0 && s.start == 0)
            .map(|s| s.outer_start)
    }

    /// ▶ at the end of an x-root radicand (`3√[27`) appends its `]`,
    /// so following input binds outside the root. Other open
    /// templates are editor slots and exit through move_right proper.
    fn exit_root_box(&mut self) {
        if self.cursor == self.expr.len() && template_close(&self.expr) == Some("]") {
            self.expr.push(']');
            self.cursor = self.expr.len();
            self.exited.clear();
        }
    }

    /// From a log base box into its argument box, typing the `](`
    /// the template implies when it is not there yet (`log_[2` ▶
    /// gives `log_[2](` with the cursor in the argument).
    fn enter_log_argument(&mut self) {
        let rest = &self.expr[self.cursor..];
        if rest.starts_with("](") {
            self.cursor += 2;
        } else if rest.starts_with(']') {
            self.expr.insert(self.cursor + 1, '(');
            self.cursor += 2;
        } else {
            self.expr.insert_str(self.cursor, "](");
            self.cursor += 2;
        }
    }

    /// Out of an argument/radicand box: past its `)`, appending the
    /// closing paren the template implies when unclosed (`sin(30`
    /// ▶ gives `sin(30)` with the cursor after it, so a following
    /// `+5` is outside the function).
    fn exit_delimited_box(&mut self, slot: &Slot) {
        if slot.close == Some(self.cursor) {
            self.cursor += 1;
        } else if self.expr[self.cursor..].starts_with(')')
            || self.expr[self.cursor..].starts_with(']')
        {
            self.cursor += 1;
        } else if slot.kind == SlotKind::RootBody
            && self.expr[..slot.start].ends_with("√[")
        {
            // x-root radicand exits with its `]`, not a paren.
            self.expr.insert(self.cursor, ']');
            self.cursor += 1;
        } else {
            self.expr.insert(self.cursor, ')');
            self.cursor += 1;
        }
    }

    /// ▲: denominator → numerator (same column), argument → log
    /// base, exponent → base end, radicand → before the root, or
    /// back into a template just exited. With a result showing, or
    /// no box above, ▲ recalls calculation history as before.
    fn move_up(&mut self) {
        if self.before_fraction.is_some() && self.result.is_none() && self.math_io {
            if self.cursor == 0 {
                // Before a leading fraction ▲/▼ only move the
                // drawn cursor to the denominator row.
                self.before_fraction_den = true;
                return;
            }
            // Before a fraction nested in a denominator, ▲ goes
            // to the outer numerator's end.
            self.before_fraction = None;
            self.before_fraction_den = false;
            if let Some(slot) = self.slots_at_cursor().into_iter()
                .find(|s| s.kind == SlotKind::FracDen)
            {
                if let Some(num) = self.slot_pair(&slot, SlotKind::FracNum) {
                    self.cursor = num.end;
                    return;
                }
            }
        }
        self.before_fraction = None;
        self.before_fraction_den = false;
        if self.result.is_none() {
            // ▲ out of an exited template inside the integrand
            // or lower bound goes to the upper bound, not back
            // into the template (black-box `∫(1/2` ▶ ▲).
            if self.math_io && !self.exited.is_empty() {
                if let Some((kind, slots, index)) = self.calculus_context() {
                    if kind != 'd' && index < 2 {
                        self.exited.clear();
                        self.cursor = slots[2].start;
                        return;
                    }
                }
            }
            // ▲ after ▶ exited a denominator/exponent stays
            // exited (1/2 ▶ ▲ 3 is (1/2)3, black-box); only
            // the integral/sigma upper-bound step above moves.
            if self.math_io && !self.exited.is_empty() {
                return;
            }
            if let Some((kind, slots, index)) = self.calculus_slot() {
                // ▲: integrand/argument or lower → upper (landing
                // at its start); in the upper slot, and anywhere
                // in the derivative template, ▲ stays put instead
                // of recalling history.
                if kind != 'd' && index < 2 {
                    self.cursor = slots[2].start;
                }
                return;
            }
            if let Some(slot) = self.slots_at_cursor().into_iter().next() {
                match slot.kind {
                    SlotKind::FracDen => {
                        if let Some(num) = self.slot_pair(&slot, SlotKind::FracNum) {
                            // ▲ lands at the numerator's end, the
                            // boundary before the denominator in
                            // reading order (black-box verified);
                            // linear entry lands at its start
                            // (1┘2 ▲ 3 is 31┘2, black-box).
                            self.cursor = if self.linear_entry() {
                                num.start
                            } else {
                                num.end
                            };
                            return;
                        }
                    }
                    SlotKind::FracNum => {
                        // Inner numerator inside an outer
                        // denominator: ▲ rises to the outer
                        // numerator's end.
                        if let Some(outer) = self.slots_at_cursor().into_iter().find(|s| {
                            s.kind == SlotKind::FracDen
                                && !(s.outer_start == slot.outer_start && s.outer_end == slot.outer_end)
                        }) {
                            if let Some(num) = self.slot_pair(&outer, SlotKind::FracNum) {
                                self.cursor = num.end;
                                self.exited.clear();
                                return;
                            }
                        }
                    }
                    SlotKind::Arg if self.expr[..slot.start].ends_with("](") => {
                        self.cursor = slot.start - 2;
                        return;
                    }
                    // ▲ in an exponent, radicand or function
                    // argument stays in it (2^3 ▲ 4 is 2^34,
                    // black-box), like ▼.
                    SlotKind::Exponent | SlotKind::RootBody | SlotKind::Arg => {
                        return;
                    }
                    _ => {}
                }
            }
        }
        self.history_move(-1);
    }

    /// ▼: numerator → denominator (same column), log base →
    /// argument, exponent/denominator → out of the template,
    /// argument/radicand → past its `)`. With a result showing, or
    /// no box below, ▼ recalls calculation history as before.
    fn move_down(&mut self) {
        if self.before_fraction.is_some() && self.result.is_none() && self.math_io {
            if self.cursor == 0 {
                self.before_fraction_den = true;
                return;
            }
            // Before a fraction nested in a denominator, ▼ exits
            // that denominator box.
            self.before_fraction = None;
            self.before_fraction_den = false;
            if let Some(slot) = self.slots_at_cursor().into_iter()
                .find(|s| s.kind == SlotKind::FracDen)
            {
                self.cursor = slot.end;
                if !self.exited.contains(&slot) {
                    self.exited.push(slot);
                }
                return;
            }
        }
        self.before_fraction = None;
        self.before_fraction_den = false;
        if self.result.is_none() {
            // ▼ from a denominator/exponent filling (part of)
            // the integrand drops to the lower bound, instead
            // of only exiting the template (black-box
            // `∫(1/2` ▼, and
            // `∫(X+1/2` ▼ likewise). A numerator ▼ still drops
            // to its own denominator first.
            if self.math_io {
                if let Some((kind, slots, index)) = self.calculus_context() {
                    let inner = self.slots_at_cursor().into_iter().next();
                    let at_box_end = !self.exited.is_empty()
                        || inner.map_or(false, |s| {
                            matches!(s.kind, SlotKind::FracDen | SlotKind::Exponent)
                                && self.cursor == s.end
                        });
                    // The derivative template takes the same
                    // step from an exponent at the function
                    // end (d/dx(X² ▼ 3 fills x=3), but a
                    // denominator ▼ stays in it there
                    // (d/dx(1/2 ▼ 3 is 1/23, black-box).
                    let deriv_exponent = kind == 'd' && index == 0
                        && (self.slots_at_cursor().into_iter().any(|s| {
                            s.kind == SlotKind::Exponent && self.cursor == s.end
                        }) || (self.cursor == slots[0].end
                            && self.expr[..self.cursor]
                                .ends_with(['²', '³'])));
                    if (kind != 'd' && index == 0 && at_box_end) || deriv_exponent {
                        self.exited.clear();
                        self.cursor = slots[1].end;
                        return;
                    }
                }
            }
            if let Some((kind, slots, index)) = self.calculus_slot() {
                // ▼: integrand/argument or upper → lower (landing
                // at its end); in the lower slot, and anywhere in
                // the derivative template, ▼ stays put.
                if kind != 'd' && index != 1 {
                    self.cursor = slots[1].end;
                }
                return;
            }
            // Exited an inner template inside a numerator
            // (inner fraction, exponent): ▼ drops to the outer
            // denominator, not out of the inner box again.
            if !self.exited.is_empty() {
                if let Some(slot) = self.slots_at_cursor().into_iter().find(|s| {
                    s.kind == SlotKind::FracNum
                        && !self.exited.iter().any(|e| {
                            e.outer_start == s.outer_start && e.outer_end == s.outer_end
                        })
                }) {
                    if let Some(den) = self.slot_pair(&slot, SlotKind::FracDen) {
                        self.cursor = den.start;
                        self.exited.clear();
                        return;
                    }
                }
            }
            if let Some(slot) = self.slots_at_cursor().into_iter().next() {
                match slot.kind {
                    SlotKind::FracNum => {
                        if let Some(den) = self.slot_pair(&slot, SlotKind::FracDen) {
                            // ▼ lands at the denominator's start
                            // (black-box verified: `1/23` ▼ then
                            // `9` is `1/923`), and before the
                            // whole template when the denominator
                            // is itself a fraction.
                            self.cursor = den.start;
                            if template_slots(&self.expr).into_iter().any(|s| {
                                s.kind == SlotKind::FracNum
                                    && s.outer_start == den.start
                                    && s.outer_start != slot.outer_start
                            }) {
                                self.before_fraction = Some(den.start);
                            }
                            return;
                        }
                    }
                    SlotKind::LogBase => {
                        // ▼ in a fresh log base stays in it
                        // (log_[2] ▼ 3 is log_[23], black-box);
                        // once the argument is materialised,
                        // ▼ from the base enters it at its
                        // start (log_[2](8 ▲ ▼ 3 is log_[2](38).
                        if self.expr[slot.end..].starts_with("](") {
                            self.cursor = slot.end;
                            self.enter_log_argument();
                        }
                        return;
                    }
                    SlotKind::FracDen => {
                        // Inner denominator inside an outer
                        // numerator: ▼ drops to the outer
                        // denominator (`{1/2}/` ▼).
                        if let Some(outer) = self.slots_at_cursor().into_iter().find(|s| {
                            s.kind == SlotKind::FracNum
                                && !(s.outer_start == slot.outer_start && s.outer_end == slot.outer_end)
                        }) {
                            if let Some(den) = self.slot_pair(&outer, SlotKind::FracDen) {
                                self.cursor = den.start;
                                self.exited.clear();
                                return;
                            }
                        }
                        // ▼ in a denominator stays in it, at
                        // its start, middle or end (1/2 ▼ 3 is
                        // 1/23, in COMP and inside d/dx alike;
                        // black-box). ▶ is the exit. The
                        // integral/sigma lower-bound step is
                        // handled by the calculus context above.
                        return;
                    }
                    SlotKind::Exponent => {
                        // An exponent filling a fraction
                        // numerator: ▼ drops to the outer
                        // denominator (`2^3/` ▼, black-box).
                        if let Some(num) = self.slots_at_cursor().into_iter().find(|n| {
                            n.kind == SlotKind::FracNum
                                && n.start <= slot.outer_start
                                && slot.outer_end <= n.end
                        }) {
                            if let Some(den) = self.slot_pair(&num, SlotKind::FracDen) {
                                self.cursor = den.start;
                                self.exited.clear();
                                return;
                            }
                        }
                        // ▼ in an exponent stays in it (2^3 ▼ 4
                        // is 2^34, black-box); ▶ is the exit.
                        return;
                    }
                    SlotKind::Arg | SlotKind::RootBody => {
                        // A function argument filling a fraction
                        // numerator: ▼ drops straight to the
                        // outer denominator (`sin(1)/` ▼, then a
                        // digit fills the denominator), it does
                        // not exit past the fraction.
                        if slot.kind == SlotKind::Arg {
                            if let Some(num) = self.slots_at_cursor().into_iter().find(|s| {
                                s.kind == SlotKind::FracNum
                                    && s.start <= slot.outer_start
                                    && slot.outer_end <= s.end
                            }) {
                                if let Some(den) = self.slot_pair(&num, SlotKind::FracDen) {
                                    self.cursor = den.start;
                                    self.exited.clear();
                                    return;
                                }
                            }
                        }
                        // ▼ in a function argument or radicand
                        // stays in it (sin(30 ▼ 4 is sin(304,
                        // black-box); ▶ is the exit.
                        return;
                    }
                    SlotKind::MixedWhole => return,
                }
            }
            // Cursor at a base end, just before `^`: ▼ drops into
            // the exponent box.
            if let Some(slot) = template_slots(&self.expr).into_iter().find(|s| {
                s.kind == SlotKind::Exponent && s.op == Some(self.cursor)
            }) {
                self.cursor = slot.start;
                return;
            }
        }
        self.history_move(1);
    }

    fn history_move(&mut self, dir: i32) {
        if self.history.is_empty() {
            return;
        }
        let pos = match self.hist_pos {
            None => {
                if dir >= 0 {
                    return;
                }
                if self.result.is_some() {
                    // ▲ on a result screen recalls the calculation
                    // before the one showing (black-box: 1+2= 3+4=
                    // ▲ shows 1+2/3; Ans+3= ▲ likewise). With a
                    // single history entry it stays on it.
                    self.history.len().saturating_sub(2)
                } else if self.expr.is_empty() {
                    self.history.len() - 1
                } else {
                    // ▲ while typing a fresh entry is eaten
                    // (black-box: 1+2= 9 ▲ keeps the 9).
                    return;
                }
            }
            Some(p) => {
                if dir < 0 {
                    p.saturating_sub(1)
                } else {
                    (p + 1).min(self.history.len() - 1)
                }
            }
        };
        self.hist_pos = Some(pos);
        self.expr = self.history[pos].0.clone();
        self.cursor = self.expr.len();
        self.exited.clear();
        self.clear_result();
        // Recalling a result also restores its answer memory,
        // so an operator key continues from the recalled value.
        self.result_prefix = match &self.history[pos].1 {
            Value::Scalar(_) => "Ans".into(),
            Value::Matrix(m) => {
                self.mat_ans = m.clone();
                "MatAns".into()
            }
            Value::Vector(v) => {
                self.vec_ans = v.clone();
                "VctAns".into()
            }
        };
        self.result = Some(self.history[pos].1.clone());
        self.last_expr = self.expr.clone();
        self.result_polar = Some(self.polar_for_expr(&self.expr.clone()));
        self.refresh_exact();
        // Recall restores the exact form the calculation showed
        // (1/3 ▲ is the small stacked fraction, sqrt(2) ▲ is
        // √2; S⇔D then cycles to recurring/decimal), black-box.
        if self.result_exact.is_some() && self.math_io {
            self.form = ResultForm::Exact;
        }
    }

    /// Value M+/STO act on: the displayed result, else the typed
    /// entry evaluated, else Ans.
    fn current_value(&self) -> Cx {
        match self.result {
            Some(Value::Scalar(c)) => c,
            _ if !self.expr.is_empty() => {
                self.evaluate(&auto_close(&self.expr)).unwrap_or(self.ans)
            }
            _ => self.ans,
        }
    }
    /// STO / M+ / M− / RCL display: entry line becomes
    /// `<entry-or-Ans>→A` / `<entry-or-Ans>M+` / `A`, the value
    /// shows as the result and becomes Ans, so an operator key
    /// continues from it and a digit starts fresh.
    fn show_stored(&mut self, entry: String, v: Cx) {
        self.pre_ans = self.ans;
        self.pre_ans_rat = self.ans_rat;
        self.pre_ans_exact = self.ans_exact.clone(); self.pre_ans_exact_shown = self.ans_exact_shown; self.pre_ans_mixed_concat = self.ans_mixed_concat;
        self.ans_rat = self.result_rat;
        self.ans_exact = self.result_exact_value.clone();
        self.ans = v;
        self.expr = entry;
        self.cursor = self.expr.len();
        self.exited.clear();
        self.result = Some(Value::Scalar(v));
        self.result_prefix = "Ans".into();
        self.result_exact = None;
        self.result_rat = None;
        self.result_polar = None;
        self.fact_text = None;
        self.fact_blank = false;
        self.form = ResultForm::Decimal;
        self.last_expr = self.expr.clone();
        self.hist_pos = None;
    }
    fn entry_or_ans(&self) -> String {
        if self.result.is_some() || self.expr.is_empty() {
            "Ans".into()
        } else {
            self.expr.clone()
        }
    }
    fn equals(&mut self, approx: bool) {
        self.exited.clear();
        if self.expr.is_empty() {
            if let Some(Value::Scalar(r)) = self.result { self.ans = r; }
            return;
        }
        // Multi-statement: `=` again executes the next statement,
        // with Ans carrying over between them.
        if !self.pending_stmts.is_empty() {
            let next = self.pending_stmts.remove(0);
            self.expr = next;
            self.cursor = self.expr.len();
            self.clear_result();
            self.equals_once(approx);
            return;
        }
        self.equals_once(approx);
    }

    fn equals_once(&mut self, approx: bool) {
        // A lone open function (or paren) on `=` applies to
        // Ans, and the entry line shows it (black-box:
        // `sin(` `=` is `sin(Ans)`, `(` `=` is `(Ans)`;
        // `1+sin(` and `GCD(` stay Syntax ERROR).
        if matches!(self.expr.as_str(),
            "(" | "sin(" | "cos(" | "tan(" | "sin\u{207b}\u{b9}("
            | "cos\u{207b}\u{b9}(" | "tan\u{207b}\u{b9}("
            | "sinh(" | "cosh(" | "tanh(" | "sinh\u{207b}\u{b9}("
            | "cosh\u{207b}\u{b9}(" | "tanh\u{207b}\u{b9}("
            | "log(" | "ln(")
        {
            self.expr.push_str("Ans");
            self.cursor = self.expr.len();
        }
        // Distr P(/Q(/R( with an empty argument evaluates
        // Ans, and the entry line shows P(Ans (black-box).
        if self.mode == Mode::Stat {
            for marker in ["P(", "Q(", "R("] {
                if self.expr == marker || self.expr == format!("{marker})") {
                    self.expr = format!("{marker}Ans");
                    self.cursor = self.expr.len();
                }
            }
        }
        let text = auto_close(&self.expr);
        let display = auto_close_display(&self.expr);
        if let Some((first, rest)) = split_statements(&text) {
            self.pending_stmts = rest;
            self.expr = first;
            self.cursor = self.expr.len();
            self.equals_once(approx);
            return;
        }
        if self.mode == Mode::BaseN {
            match basen::eval_vars(&text, self.base_kind(), self.ans.re as i32 as u32, &self.vars.map(|v| v.re as i32 as u32)) {
                Ok(bits) => {
                    self.pre_ans = self.ans; self.pre_ans_rat = self.ans_rat; self.ans_rat = None; self.pre_ans_exact = self.ans_exact.clone(); self.pre_ans_exact_shown = self.ans_exact_shown; self.pre_ans_mixed_concat = self.ans_mixed_concat; self.ans_exact = None;
                    self.ans = Cx::r(bits as i32 as f64);
                    self.result = Some(Value::Scalar(self.ans));
                    self.result_prefix = "Ans".into();
                    self.result_exact = None;
                    self.result_rat = None;
                    self.result_polar = None;
                    self.fact_text = None;
                    self.form = ResultForm::Decimal;
                    self.last_expr = text.clone();
                    self.history.push((text.clone(), Value::Scalar(self.ans)));
                    if self.history.len() > 100 { self.history.remove(0); }
                    self.hist_pos = None;
                    // Entry line stays as typed; auto-close is eval-only.
                    self.cursor = self.expr.len();
                }
                Err(e) => { self.screen = Screen::Error(e); }
            }
            return;
        }
        // VERIFY mode: an equality/inequality, possibly chained
        // (1<2<3, 5²=25=√625), displays TRUE/FALSE and assigns
        // 1/0 to Ans. Relational operators elsewhere are a
        // Syntax ERROR (in COMP, = belongs to a SOLVE equation,
        // which SHIFT+CALC starts, not the = key).
        if text.chars().any(|c| "=≠<>≤≥".contains(c)) {
            if !self.verify {
                self.screen = Screen::Error("Syntax ERROR".into());
                return;
            }
            match self.verify_expr(&text) {
                Ok(ok) => {
                    self.pre_ans = self.ans; self.pre_ans_rat = self.ans_rat; self.ans_rat = None; self.pre_ans_exact = self.ans_exact.clone(); self.pre_ans_exact_shown = self.ans_exact_shown; self.pre_ans_mixed_concat = self.ans_mixed_concat; self.ans_exact = None;
                    self.ans = Cx::r(if ok { 1.0 } else { 0.0 });
                    self.result = Some(Value::Scalar(self.ans));
                    self.result_prefix = "Ans".into();
                    self.screen = Screen::List {
                        title: text.clone(),
                        lines: vec![if ok { "TRUE".into() } else { "FALSE".into() }],
                        scroll: 0,
                    };
                    self.last_expr = text;
                }
                Err(e) => self.screen = Screen::Error(e),
            }
            return;
        }
        if self.verify {
            // Nothing to verify without a relational operator.
            self.screen = Screen::Error("Syntax ERROR".into());
            return;
        }
        match self.evaluate_value(&text) {
            Ok(v) => {
                // Each answer memory keeps its own kind: a matrix result
                // lands in MatAns and leaves scalar Ans untouched.
                self.result_prefix = match &v {
                    Value::Scalar(c) => { self.pre_ans = self.ans; self.pre_ans_rat = self.ans_rat; self.pre_ans_exact = self.ans_exact.clone(); self.pre_ans_exact_shown = self.ans_exact_shown; self.pre_ans_mixed_concat = self.ans_mixed_concat; self.ans = *c; "Ans".into() }
                    Value::Matrix(m) => { self.mat_ans = m.clone(); "MatAns".into() }
                    Value::Vector(v) => { self.vec_ans = v.clone(); "VctAns".into() }
                };
                self.result_polar = Some(self.polar_for_expr(&text));
                self.result_pos = 0;
                self.last_expr = text.clone();
                self.result = Some(v.clone());
                self.refresh_exact();
                // Exact element origin for matrix/vector results
                // and fraction dot products (bottom line + text).
                self.result_grid_exact = match &v {
                    Value::Matrix(_) | Value::Vector(_) => self.exact_grid_for(&text),
                    Value::Scalar(_) => None,
                };
                match &v {
                    Value::Matrix(_) => {
                        self.mat_ans_exact = self.result_grid_exact.clone()
                            .unwrap_or_default();
                    }
                    Value::Vector(_) => {
                        self.vec_ans_exact = self.result_grid_exact.clone()
                            .and_then(|g| g.into_iter().next())
                            .unwrap_or_default();
                    }
                    Value::Scalar(_) => {
                        if let Some(dot) = self.exact_dot_for(&text) {
                            if let Some(text) = dot.display(self.mixed) {
                                self.result_exact = Some(text);
                                self.result_rat = dot.as_rat();
                            }
                        }
                    }
                }
                if matches!(v, Value::Scalar(_)) { self.ans_rat = self.result_rat; self.ans_exact = self.result_exact_value.clone(); }
                self.fact_text = None;
                self.pol_text = self.apply_pol_rec(&text);
                if self.pol_text.is_none() {
                    self.pol_text = self.divr_text(&text);
                }
                self.sd_wrap = false;
                // SHIFT+= in CMPLX still answers the exact form
                // when both components are fractions (1/2+1/2i,
                // 3/5+4/5i measured); a surd or single-fraction
                // exact form goes decimal as usual.
                // SHIFT+= keeps a plain fraction exact when it
                // came from a fraction template (1/3 typed with
                // the fraction key, 1+1/2), while 1\u{f7}2 and
                // 0.5 go decimal (black-box).
                let approx_keeps_fraction = approx
                    && text.contains('/')
                    && self.result_rat.map_or(false, |r| r.d != 1)
                    && self.result_exact.as_deref().map_or(false, |t| {
                        t.contains('/') && !t.contains('\u{221a}') && !t.contains('\u{3c0}')
                    });
                let approx_keeps_exact = approx_keeps_fraction
                    || approx && self.mode == Mode::Cmplx
                    && self.result_exact.as_deref().is_some_and(|exact| {
                        let body = exact.strip_suffix('i').unwrap_or(exact);
                        let bytes = body.as_bytes();
                        (1..bytes.len()).any(|i| {
                            (bytes[i] == b'+' || bytes[i] == b'-')
                                && body[..i].contains('/')
                                && body[i..].contains('/')
                        })
                    });
                // Exact form shows under Fix/Sci too (Fix2 1/3 is
                // the fraction, SD then gives 0.33); in LineIO
                // only a ⌐-fraction result is exact (5⌐6), other
                // results are decimal. A top-level DMS expression
                // in Deg displays in DMS form. Measured.
                let lineio_fraction = (!self.math_io || self.line_output)
                    && (text.contains('/')
                        || (text.contains("Ans") && self.pre_ans_mixed_concat)
                        || ["A","B","C","D","E","F","M","X","Y"].iter().enumerate()
                            .any(|(i, name)| self.var_mixed_concat[i]
                                && text.contains(name)))
                    && self.result_exact.as_deref()
                        .map_or(false, |t| t.contains('/') && !t.contains('√'));
                self.form = if !approx && self.angle == Angle::Deg
                    && matches!(v, Value::Scalar(c) if c.im == 0.0)
                    && top_level_dms(&text)
                {
                    ResultForm::Dms
                } else if (!approx || approx_keeps_exact) && self.result_exact.is_some()
                    && ((self.math_io && !self.line_output) || lineio_fraction)
                    // STAT/MATRIX/VECTOR scalar results are
                    // decimal (√2, 1÷2, π there; black-box),
                    // except a fraction-template result, which
                    // shows its exact form inline (1┘2 is 1⌐2,
                    // S⇔D the wide decimal), and a matrix/vector
                    // dot or det exact fraction, which keeps its
                    // inline slash face.
                    && !(matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector)
                        && matches!(v, Value::Scalar(_))
                        && !text.contains('\u{b7}')
                        && !text.contains("det(")
                        && !((text.contains('/')
                                || (text.contains("Ans") && self.pre_ans_exact_shown)
                                || ["A","B","C","D","E","F","M","X","Y"].iter().enumerate()
                                    .any(|(i, name)| self.var_exact_shown[i]
                                        && text.contains(name)))
                            && self.result_exact.as_deref().map_or(false, |t| {
                                t.contains('/') && !t.contains('√') && !t.contains('π')
                            })))
                    // An exact integer still follows Fix/Sci
                    // (Sci3 1+2 is 3.00×10^0, Fix2 is 3.00);
                    // exact fractions show under Fix/Sci in
                    // CMPLX too (Fix2 5/2+7/2i, black-box).
                    && !((self.fix.is_some() || self.sci.is_some())
                        && self.result_exact.as_deref().map_or(false, |t| {
                            exact_is_integer(t)
                        }))
                {
                    ResultForm::Exact
                } else {
                    ResultForm::Decimal
                };
                if matches!(v, Value::Scalar(_)) {
                    // Exact-shown origin is the fraction
                    // template, not the displayed form: 1/2
                    // typed with the fraction key recalls exact
                    // in STAT, while 1÷2 and 0.5 recall decimal
                    // there (S⇔D then toggles), black-box. The
                    // flag rides Ans/variables through sums.
                    let var_shown = ["A","B","C","D","E","F","M","X","Y"].iter().enumerate()
                        .any(|(i, name)| self.var_exact_shown[i] && text.contains(name));
                    self.ans_exact_shown = self.form == ResultForm::Exact
                        && (text.contains('/')
                            || (text.contains("Ans") && self.pre_ans_exact_shown)
                            || var_shown);
                    let var_concat = ["A","B","C","D","E","F","M","X","Y"].iter().enumerate()
                        .any(|(i, name)| self.var_mixed_concat[i] && text.contains(name));
                    self.result_mixed_concat =
                        (self.linear_entry() && text.contains('⌊'))
                        || (text.contains("Ans") && self.pre_ans_mixed_concat)
                        || var_concat;
                    self.ans_mixed_concat = self.result_mixed_concat;
                }
                self.history.push((text.clone(), v));
                if self.history.len() > 100 { self.history.remove(0); }
                self.hist_pos = None;
                // Entry line stays as typed, except a log-base
                // argument gains its closing paren on `=`.
                self.expr = display;
                self.cursor = self.expr.len();
            }
            Err(e) => { self.screen = Screen::Error(e); }
        }
    }

    /// Evaluate a VERIFY expression. Manual precautions, all
    /// Syntax ERROR: an empty side, a relational operator inside
    /// parentheses/a function, consecutive operators, operators
    /// not oriented in the same direction (5≤6≥4), and ≠ combined
    /// with any other operator (4<6≠8). ÷R, Pol and Rec cannot be
    /// used. Variables stand for their stored values.
    fn verify_expr(&self, text: &str) -> Result<bool, String> {
        if text.contains("Pol(") || text.contains("Rec(") || text.contains(ALPHA_FRAC) {
            return Err("Syntax ERROR".into());
        }
        // Split at top-level relational operators only.
        let mut parts: Vec<String> = Vec::new();
        let mut ops: Vec<char> = Vec::new();
        let mut depth = 0i32;
        let mut cur = String::new();
        for c in text.chars() {
            match c {
                '(' | '[' | GROUP_OPEN => { depth += 1; cur.push(c); }
                ')' | ']' | GROUP_CLOSE => { depth -= 1; cur.push(c); }
                '=' | '≠' | '<' | '>' | '≤' | '≥' if depth == 0 => {
                    parts.push(std::mem::take(&mut cur));
                    ops.push(c);
                }
                '=' | '≠' | '<' | '>' | '≤' | '≥' => {
                    return Err("Syntax ERROR".into());
                }
                _ => cur.push(c),
            }
        }
        parts.push(cur);
        if ops.is_empty() || parts.iter().any(|p| p.trim().is_empty()) {
            return Err("Syntax ERROR".into());
        }
        let has_lt = ops.iter().any(|o| matches!(o, '<' | '≤'));
        let has_gt = ops.iter().any(|o| matches!(o, '>' | '≥'));
        if has_lt && has_gt { return Err("Syntax ERROR".into()); }
        if ops.contains(&'≠') && ops.len() > 1 {
            return Err("Syntax ERROR".into());
        }
        let mut values = Vec::new();
        for part in &parts {
            values.push(self.evaluate_value(part)?);
        }
        // Compare with a tolerance scaled to the magnitudes, so
        // 0.1+0.2=0.3 verifies TRUE (the device works to 15
        // digits) while 1000000000=1000000001 stays FALSE.
        let rel = |a: &Value, b: &Value, op: char| -> bool {
            match (a, b) {
                (Value::Scalar(x), Value::Scalar(y)) => {
                    if x.im.abs() > 1e-12 || y.im.abs() > 1e-12 {
                        return op == '≠' && !values_close(a, b);
                    }
                    let tol = 1e-12 * x.re.abs().max(y.re.abs()).max(1.0);
                    let d = x.re - y.re;
                    match op {
                        '=' => d.abs() <= tol,
                        '≠' => d.abs() > tol,
                        '<' => d < -tol,
                        '>' => d > tol,
                        '≤' => d <= tol,
                        _ => d >= -tol, // ≥
                    }
                }
                _ => match op {
                    '=' => values_close(a, b),
                    '≠' => !values_close(a, b),
                    _ => false,
                },
            }
        };
        Ok(ops.iter().enumerate().all(|(i, op)| rel(&values[i], &values[i + 1], *op)))
    }

    /// ENG / SHIFT+ENG exponent stepping, black-box measured:
    /// the first ENG press shows the engineering form (exponent
    /// rounded down to a multiple of 3), further ENG presses drop
    /// it by 3; the first SHIFT+ENG raises it by 3 from that form
    /// unless the mantissa would fall below 0.01 (1.23 and
    /// 0.00123 stay on the engineering form, 123 and 12345
    /// raise), and once in ENG form SHIFT+ENG always raises by
    /// 3. Stepping past ±12 leaves ENG form.
    fn eng_step(&mut self, shift: bool, value: f64) {
        let exp10 = if value == 0.0 { 0 } else { value.abs().log10().floor() as i32 };
        let next = match (self.eng, shift) {
            (None, false) => exp10.div_euclid(3) * 3,
            (None, true) => (exp10 + 2).div_euclid(3) * 3,
            (Some(e), false) => e - 3,
            (Some(e), true) => e + 3,
        };
        self.eng = if next.abs() > 12 { None } else { Some(next) };
    }

    pub fn press(&mut self, code: u32) {
        self.blink_ticks = 0;
        if code != 50 { self.superscript_entered = false; }
        // ON / AC from anywhere
        if code == 255 {
            // OFF/ON inside DIST returns to the same DIST screen
            // (list editor, parameter prompt, result); elsewhere
            // it lands on a blank expression (black-box).
            if self.mode == Mode::Dist && matches!(self.screen, Screen::List { .. }) {
                // OFF/ON on a DIST result wakes on the first
                // parameter prompt (black-box), values retained.
                self.shift = false; self.alpha = false;
                self.open_dist_prompt(0);
                return;
            }
            if matches!(self.screen,
                Screen::DistListEditor | Screen::Prompt { .. }
                | Screen::EqnEditor | Screen::IneqEditor) {
                // OFF/ON wakes back on the editor/prompt screen
                // with its data (black-box STAT/EQN/INEQ/MATRIX/
                // VECTOR/TABLE/DIST); a TABLE range prompt wakes
                // on f(X)= with the function retained.
                self.shift = false; self.alpha = false;
                if matches!(self.screen, Screen::Prompt {
                    kind: PromptKind::TableStart | PromptKind::TableEnd
                        | PromptKind::TableStep, .. }) {
                    self.open_table_func_at(true);
                }
                return;
            }
            self.screen = Screen::Expr; self.expr.clear(); self.cursor = 0; self.overwrite = false; self.exited.clear(); self.clear_result(); self.const_conv_first = None; self.editor_input.clear(); self.return_editor = None; self.eqn_input.clear(); self.eqn_armed = false; self.eqn_return_editor = false; self.menu_return = None; self.table_break = 0; self.shift = false; self.alpha = false; self.verify_placeholder = true; self.off_blank = false; self.calc_done = None;
            // Wake face per mode (black-box): STAT/MATRIX/VECTOR/
            // BASE-N show Ans (0 at first) on the result line,
            // COMP/CMPLX/VERIFY a blank entry.
            if matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector | Mode::BaseN) {
                self.result = Some(Value::Scalar(if self.mode == Mode::BaseN { Cx::r(0.0) } else { self.ans }));
                self.result_prefix = "Ans".into();
            }
            return; }
        // hyp opens its menu (1:sinh 2:cosh 3:tanh 4:sinh⁻¹
        // 5:cosh⁻¹ 6:tanh⁻¹) from the expression screen, prompts
        // and editor grids alike; selection/cancel returns there.
        // In BASE-N the key is the hex letter C instead.
        if code == 36 && !self.shift && !self.alpha && !self.sto && !self.rcl && self.mode != Mode::BaseN
            && matches!(self.screen, Screen::Expr | Screen::Prompt { .. }
                | Screen::Editor(_) | Screen::StatEditor | Screen::EqnEditor | Screen::IneqEditor)
        {
            self.menu_return = Some(Box::new(self.screen.clone()));
            self.screen = Screen::Menu {
                title: "hyp".into(),
                items: vec!["1:sinh".into(), "2:cosh".into(), "3:tanh".into(),
                            "4:sinh\u{E010}".into(), "5:cosh\u{E010}".into(),
                            "6:tanh\u{E010}".into()],
                kind: MenuKind::Hyp,
            };
            return;
        }
        // RCL+variable in an editor/prompt inserts the variable
        // name into the typed input (black-box ret-m faces).
        if matches!(self.screen, Screen::Editor(_) | Screen::StatEditor
            | Screen::EqnEditor | Screen::IneqEditor | Screen::DistListEditor
            | Screen::Prompt { .. })
        {
            if code == 3 && !self.shift {
                self.rcl = true;
                return;
            }
            if self.rcl {
                self.rcl = false;
                if let Some(idx) = var_index(code) {
                    let name = ["A", "B", "C", "D", "E", "F", "M", "X", "Y"][idx];
                    match self.screen.clone() {
                        Screen::Editor(_) => {
                            let mut input = std::mem::take(&mut self.editor_input);
                            let mut cursor = self.editor_cursor;
                            Self::input_insert(&mut input, &mut cursor, name);
                            self.editor_input = input;
                            self.editor_cursor = cursor;
                        }
                        Screen::StatEditor => self.stat_insert(name),
                        Screen::EqnEditor => {
                            let mut input = std::mem::take(&mut self.eqn_input);
                            let mut cursor = self.eqn_cursor;
                            Self::input_insert(&mut input, &mut cursor, name);
                            self.eqn_input = input;
                            self.eqn_cursor = cursor;
                            self.eqn_armed = false;
                        }
                        Screen::IneqEditor => {
                            let mut input = std::mem::take(&mut self.ineq_input);
                            let mut cursor = self.ineq_cursor;
                            Self::input_insert(&mut input, &mut cursor, name);
                            self.ineq_input = input;
                            self.ineq_cursor = cursor;
                            self.ineq_armed = false;
                        }
                        Screen::DistListEditor => {
                            let mut input = std::mem::take(&mut self.dist_list_input);
                            Self::append_input_text(&mut input, name);
                            self.dist_list_input = input;
                        }
                        Screen::Prompt { label, mut input, kind } => {
                            let cur = self.prompt_cursor.min(input.len());
                            input.insert_str(cur, name);
                            self.prompt_cursor = cur + name.len();
                            self.screen = Screen::Prompt { label, input, kind };
                        }
                        _ => {}
                    }
                    return;
                }
            }
        }
        match self.screen.clone() {
            Screen::Error(ref msg) => {
                let stat_error = msg == "Stat ERROR";
                if code == 66 || (!stat_error && (code == 38 || code == 55)) {
                    if self.eqn_return_editor && self.mode == Mode::Eqn {
                        // A coefficient expression that failed:
                        // [AC]:Cancel drops the typed input,
                        // [◀][▶]:Goto keeps it for fixing; either
                        // way the grid (and its cursor cell) returns.
                        self.eqn_return_editor = false;
                        if code == 66 { self.eqn_input.clear(); }
                        self.screen = Screen::EqnEditor;
                    } else if self.ineq_return_editor && self.mode == Mode::Ineq {
                        self.ineq_return_editor = false;
                        if code == 66 { self.ineq_input.clear(); }
                        self.screen = Screen::IneqEditor;
                    } else if self.stat_return_editor && self.mode == Mode::Stat {
                        // An editor error (a cell that does not
                        // evaluate, inserting past the line limit,
                        // Stat ERROR on a type switch) returns to
                        // the grid, data intact. AC drops the typed
                        // cell input; arrows (Goto) keep it.
                        self.stat_return_editor = false;
                        let input = if code == 66 { String::new() } else { self.stat_input.clone() };
                        self.open_stat_editor();
                        self.stat_input = input;
                    } else if let Some(kind) = self.return_editor.take() {
                        // The error was a cell expression in the grid
                        // editor: [AC]:Cancel drops the typed cell
                        // input, [◀][▶]:Goto keeps it for fixing;
                        // either way the editor (and its cursor
                        // cell) is where the user lands.
                        if code == 66 { self.editor_input.clear(); }
                        self.screen = Screen::Editor(kind);
                    } else if self.mode == Mode::Dist {
                        // Recorded: cancelling a DIST compute error
                        // returns to the first parameter prompt (Var)
                        // or the List editor.
                        if self.dist_list_mode {
                            self.screen = Screen::DistListEditor;
                        } else {
                            self.open_dist_prompt(0);
                        }
                    } else if self.mode == Mode::Table {
                        // TABLE Math ERROR / Insufficient MEM: AC and
                        // ◀/▶ alike return to f(X)= with the function
                        // retained and the cursor at its start
                        // (recorded).
                        self.open_table_func_at(true);
                    } else {
                        self.screen = Screen::Expr;
                        self.clear_result();
                        self.exited.clear();
                        self.hist_pos = None;
                        // [AC]:Cancel clears; [◀][▶]:Goto returns to the
                        // expression for editing, cursor at its end
                        // (recorded Can't Solve goto, both arrows).
                        if code == 66 { self.expr.clear(); self.cursor = 0; self.verify_placeholder = true; }
                        else { self.cursor = self.expr.len(); }
                    }
                }
                return;
            }
            Screen::Menu { kind, items, .. } => { self.menu_press(kind, items.len(), code); return; }
            Screen::Prompt { label, input, kind } => { self.prompt_press(label, input, kind, code); return; }
            Screen::StatEditor => { self.stat_editor_press(code); return; }
            Screen::EqnEditor => { self.eqn_editor_press(code); return; }
            Screen::IneqEditor => { self.ineq_editor_press(code); return; }
            Screen::DistListEditor => { self.dist_list_press(code); return; }
            Screen::Editor(kind) => { self.editor_press(kind, code); return; }
            Screen::Solve { expr, .. } => {
                match code {
                    // AC clears to a blank entry (recorded).
                    66 => {
                        self.expr.clear(); self.cursor = 0;
                        self.clear_result(); self.exited.clear();
                        self.screen = Screen::Expr;
                    }
                    // = re-prompts for a new initial value, the
                    // root now the stored X shown on the prompt
                    // (recorded continue-solving flow).
                    96 => {
                        self.solve_reprompt = true;
                        self.pending_solve = Some(expr);
                        self.prompt_cursor = 0;
                        self.screen = Screen::Prompt {
                            label: "X=".into(), input: String::new(),
                            kind: PromptKind::SolveGuess,
                        };
                    }
                    // Arrows edit the equation: ◀ from its end,
                    // ▶ from its start, as after a result.
                    38 | 55 => {
                        self.clear_result(); self.exited.clear();
                        self.hist_pos = None;
                        self.cursor = if code == 38 { self.expr.len() } else { 0 };
                        self.screen = Screen::Expr;
                    }
                    71 => { self.open_mode_menu(); }
                    _ => {}
                }
                return;
            }
            Screen::List { title, lines, scroll } => {
                // TABLE generation (AC Break): AC cancels to the
                // f(X)= prompt, ◀/▶ goto it for editing, every
                // other key is ignored until generation finishes
                // (fx_run ticks, see run_ticks).
                if self.table_break > 0 {
                    if matches!(code, 66 | 38 | 55) {
                        self.table_break = 0;
                        // AC cancels with the cursor at the start
                        // of the retained function; ◀/▶ Goto lands
                        // at its end (both recorded).
                        self.open_table_func_at(code == 66);
                    }
                    return;
                }
                // SHIFT/ALPHA on a result list (DIST ENG, SHIFT+1,
                // SETUP, OFF) arm/eat as on the expression screen.
                if code == 7 { self.shift = !self.shift; self.alpha = false; return; }
                if code == 23 { self.alpha = !self.alpha; self.shift = false; return; }
                let list_shift = self.shift;
                let list_alpha = self.alpha;
                self.shift = false; self.alpha = false;
                if self.mode == Mode::Dist && list_shift && code == 66 {
                    return; // OFF; ON returns to this result
                }
                if self.mode == Mode::Dist && code == 19 && !list_alpha {
                    let v = match self.result { Some(Value::Scalar(c)) => c.re, _ => 0.0 };
                    self.eng_step(list_shift, v);
                    if let Some(Value::Scalar(c)) = self.result {
                        let line = format_value(c.re, self.fix, self.sci, self.norm2, self.eng);
                        self.screen = Screen::List { title, lines: vec![line], scroll: 0 };
                    }
                    return;
                }
                if self.mode == Mode::Dist && list_shift && code == 0 {
                    self.dist_return = 2;
                    self.menu_return = Some(Box::new(Screen::List { title, lines, scroll }));
                    self.screen = Screen::Menu { title: "DIST".into(),
                        items: vec!["1:Type".into()],
                        kind: MenuKind::DistStatMenu };
                    return;
                }
                if code == 71 && list_shift {
                    if self.mode == Mode::Dist {
                        self.dist_return = 2;
                        self.menu_return = Some(Box::new(Screen::List { title, lines, scroll }));
                    }
                    self.open_setup();
                    return;
                }
                if list_shift || list_alpha { return; }
                match code {
                    // AC on the table screen returns to the f(X)=
                    // function input screen, not a blank expression.
                    66 if self.mode == Mode::Table => { self.open_table_func_at(true); }
                    // EQN solutions show one page at a time (the
                    // recorded frame is X= / 2 with scroll-down
                    // lit): = (or ▼) advances to the next solution
                    // and, after the last, returns to the
                    // Coefficient Editor with the coefficients kept
                    // editable in place, cursor on the first cell.
                    // AC returns at once; ▲ goes back a page. A
                    // No/Infinite message is a single page.
                    96 | 54 if self.mode == Mode::Eqn => {
                        let consumed = eqn_solution_page(&lines, scroll)
                            .map_or(1, |(_, _, c)| c);
                        if code == 96 && scroll + consumed >= lines.len() {
                            self.eqn_pos = 0;
                            self.eqn_input.clear();
                            self.eqn_armed = false;
                            self.screen = Screen::EqnEditor;
                        } else {
                            let next = (scroll + consumed).min(lines.len().saturating_sub(1));
                            self.screen = Screen::List { title, lines, scroll: next };
                        }
                    }
                    39 if self.mode == Mode::Eqn => {
                        // Previous page: walk pages from the top.
                        let mut prev = 0;
                        let mut at = 0;
                        while at < scroll {
                            prev = at;
                            at += eqn_solution_page(&lines, at).map_or(1, |(_, _, c)| c);
                        }
                        self.screen = Screen::List { title, lines, scroll: prev };
                    }
                    66 if self.mode == Mode::Eqn => {
                        self.eqn_pos = 0;
                        self.eqn_input.clear();
                        self.eqn_armed = false;
                        self.screen = Screen::EqnEditor;
                    }
                    // DIST result: = restarts the same type's
                    // parameter prompts with the values retained as
                    // defaults (recorded); AC restarts with the
                    // initial defaults. Other keys are eaten.
                    96 if self.mode == Mode::Dist => { self.open_dist_prompt(0); }
                    66 if self.mode == Mode::Dist => {
                        self.dist_vals = dist_defaults(self.dist_kind);
                        self.open_dist_prompt(0);
                    }
                    // INEQ solution: AC / = returns to the
                    // coefficient editor, coefficients kept.
                    66 | 96 if self.mode == Mode::Ineq => {
                        self.ineq_pos = 0;
                        self.ineq_input.clear();
                        self.ineq_armed = false;
                        self.screen = Screen::IneqEditor;
                    }
                    66 if self.mode == Mode::Verify => {
                        self.verify_placeholder = true;
                        self.expr.clear(); self.cursor = 0;
                        self.clear_result();
                        self.screen = Screen::Expr;
                    }
                    66 => { self.screen = Screen::Expr; }
                    71 => {
                        if self.mode == Mode::Dist {
                            self.dist_return = 2;
                            self.menu_return = Some(Box::new(Screen::List { title, lines, scroll }));
                        }
                        self.open_mode_menu();
                    }
                    // °′″ on the DMS display toggles back to decimal.
                    20 if title.is_empty() => { self.screen = Screen::Expr; }
                    38 | 55 | 39 | 54 if self.mode == Mode::Table => {
                        // TABLE grid cursor moves cell to cell
                        // (black-box settled grid).
                        let cols = if title.contains("g(X)") { 3 } else { 2 };
                        let rows = lines.len();
                        // Cursor rows include the blank row
                        // below the data and wrap (black-box
                        // 1-row table down/up).
                        let pos = self.result_pos.min((rows + 1) * cols - 1);
                        let (r, c) = (pos / cols, pos % cols);
                        let (r, c) = match code {
                            38 => (r, c.saturating_sub(1)),
                            55 => (r, (c + 1).min(cols - 1)),
                            39 => (if r == 0 { rows } else { r - 1 }, c),
                            _ => (if r >= rows { 0 } else { r + 1 }, c),
                        };
                        self.result_pos = r * cols + c;
                        let s = if r < scroll { r } else if r >= scroll + 3 { r - 2 } else { scroll };
                        self.screen = Screen::List { title, lines, scroll: s };
                    }
                    39 => { let s = scroll.saturating_sub(1); self.screen = Screen::List { title, lines, scroll: s }; }
                    54 => { let s = (scroll + 1).min(lines.len().saturating_sub(3)); self.screen = Screen::List { title, lines, scroll: s }; }
                    _ => {}
                }
                return;
            }
            Screen::Confirm { action, done } => {
                if done && code == 96 {
                    // `=` on Complete!/Reset All blanks the display;
                    // AC/ON wake to a blank entry (black-box).
                    self.expr.clear(); self.cursor = 0;
                    self.clear_result(); self.exited.clear();
                    self.menu_return = None;
                    self.off_blank = true;
                    self.screen = Screen::Expr;
                } else if !done && code == 96 {
                    if action == 4 {
                        // STAT single<->paired type switch: the
                        // data is deleted and the new type's
                        // editor opens (black-box).
                        if let Some(kind) = self.pending_stat_type.take() {
                            self.stat_kind = kind;
                        }
                        self.stat_clear_data();
                        self.open_stat_editor_top();
                    } else {
                        match action {
                            1 => self.clear_setup(),
                            2 => self.clear_memory(),
                            _ => self.reset(),
                        }
                        self.screen = Screen::Confirm { action, done: true };
                    }
                } else if code == 66 {
                    self.pending_stat_type = None;
                    // Cancelling (or leaving the Complete! face)
                    // returns to wherever CLR was pressed from:
                    // an editor grid, a DIST prompt/list, else
                    // the expression screen (black-box).
                    if action == 4 && self.stat_return_editor && self.mode == Mode::Stat {
                        self.open_stat_editor();
                    } else if let Some(back) = self.menu_return.take() {
                        self.screen = *back;
                    } else {
                        self.screen = Screen::Expr;
                    }
                }
                return;
            }
            Screen::Contrast => {
                match code {
                    38 => self.contrast = (self.contrast - 1).max(0),
                    55 => self.contrast = (self.contrast + 1).min(10),
                    66 => {
                        if self.eqn_return_editor && self.mode == Mode::Eqn {
                            self.eqn_return_editor = false;
                            self.screen = Screen::EqnEditor;
                        } else if self.stat_return_editor && self.mode == Mode::Stat {
                            self.open_stat_editor();
                        } else if let Some(editor) = self.return_editor.take() {
                            self.screen = Screen::Editor(editor);
                        } else if self.mode == Mode::Table {
                            self.open_table_func();
                        } else {
                            self.screen = Screen::Expr;
                        }
                    }
                    _ => {}
                }
                return;
            }
            Screen::QrCheck { page2 } => {
                // AC returns to the MODE menu page it came from;
                // ON is handled above; everything else is ignored
                // (black-box: MODE, digits, =, DEL, arrows, SHIFT,
                // ALPHA, SETUP and OFF all leave the frame alone).
                if code == 66 {
                    if page2 { self.open_mode_menu2(); } else { self.open_mode_menu(); }
                }
                return;
            }
            Screen::Expr => {}
        }
        // FACT on an empty expression: blank display; AC (or
        // FACT again) leaves it, other keys are ignored.
        if self.off_blank {
            if code == 66 { self.off_blank = false; }
            self.shift = false; self.alpha = false;
            return;
        }
        if self.fact_blank {
            // Blank FACT face: the next key exits it and acts
            // normally (a digit types, DEL/AC clear; black-box).
            self.fact_blank = false;
            if self.shift && code == 20 {
                self.shift = false; self.alpha = false;
                return;
            }
        }
        // FACT display: = (or any other key) exits it; SHIFT+°′″
        // toggles, and S⇔D / SHIFT+S⇔D are inert on it (black-box).
        if self.fact_text.is_some() && code == 67 && !self.alpha {
            self.shift = false; self.alpha = false;
            return;
        }
        if self.fact_text.is_some() && code != 7 && !(self.shift && code == 20) {
            self.fact_text = None;
            if code == 96 { self.shift = false; self.alpha = false; return; }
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
            // SHIFT+variable after STO/RCL is eaten and STO/RCL
            // stays armed (black-box lane C).
            if shift && var_index(code).is_some() {
                return;
            }
            if let Some(idx) = var_index(code) {
                let names = ["A","B","C","D","E","F","M","X","Y"];
                if self.sto {
                    let v = self.current_value();
                    self.vars[idx] = v;
                    self.var_exact[idx] = if self.result.is_some() {
                        self.result_exact_value.clone()
                    } else if self.expr.is_empty() {
                        self.ans_exact.clone()
                    } else {
                        evaluate_exact_complex(&auto_close(&self.expr), self.angle)
                    };
                    self.var_exact_shown[idx] = if self.result.is_some() {
                        self.ans_exact_shown
                    } else if self.expr.is_empty() {
                        self.ans_exact_shown
                    } else {
                        self.expr.contains('/')
                    };
                    self.var_mixed_concat[idx] = if self.result.is_some() {
                        self.result_mixed_concat
                    } else if self.expr.is_empty() {
                        self.ans_mixed_concat
                    } else {
                        self.linear_entry() && self.expr.contains('⌊')
                    };
                    let entry = format!("{}→{}", self.entry_or_ans(), names[idx]);
                    if alpha {
                        // ALPHA+variable stores but leaves the
                        // entry with no result line (black-box).
                        self.expr = entry;
                        self.cursor = self.expr.len();
                        self.exited.clear();
                        self.clear_result();
                    } else {
                        self.show_stored(entry, v);
                    }
                } else if self.mode == Mode::BaseN {
                    let v = char::from_u32(0xE030 + idx as u32).unwrap();
                    self.insert(&v.to_string());
                } else if (self.expr.is_empty() && self.result.is_none()) || self.result.is_some() {
                    // RCL with nothing typed recalls the value as
                    // a result: entry `A`, value bottom-right.
                    let v = self.vars[idx];
                    self.result_exact_value = self.var_exact[idx].clone();
                    self.show_stored(names[idx].into(), v);
                    if let Some(exact) = self.var_exact[idx].clone() {
                        self.result_exact = exact.display_rect(self.mixed);
                        self.result_rat = if exact.im.is_zero() { exact.re.as_rat() } else { None };
                        if self.result_exact.is_some() { self.form = ResultForm::Exact; }
                    }
                } else {
                    self.insert(names[idx]);
                }
                self.sto = false; self.rcl = false;
                return;
            }
            // A non-variable key after STO/RCL is eaten, not typed
            // (AC still clears).
            self.sto = false; self.rcl = false;
            if code != 66 { return; }
        }
        if shift && code == 3 { if self.mode != Mode::Verify { self.sto = true; } return; }
        if code == 3 { self.rcl = true; return; }

        // digits
        let digit = match code { 100=>Some('0'),0=>Some('1'),16=>Some('2'),32=>Some('3'),1=>Some('4'),17=>Some('5'),33=>Some('6'),2=>Some('7'),18=>Some('8'),34=>Some('9'), _=>None };
        if let Some(d) = digit {
            // Digit keys carry no ALPHA function: ALPHA+digit is eaten.
            if alpha { return; }
            // BASE-N editor accepts every digit key, even one
            // invalid in the current base (black-box: OCT 8 and
            // BIN 2 show in the entry); evaluation rejects it.
            if shift && self.mode == Mode::BaseN && d != '3' { return; }
            if shift {
                match d {
                    '7' => { // CONST: two-digit number 01-40 (not in BASE-N)
                        if self.mode != Mode::BaseN {
                            self.const_conv_first = None;
                            self.screen = Screen::Menu { title: "CONST".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Const };
                        }
                        return;
                    }
                    '8' => { // CONV: two-digit number 01-40 (not BASE-N/TABLE)
                        if self.mode != Mode::BaseN && self.mode != Mode::Table {
                            self.const_conv_first = None;
                            self.screen = Screen::Menu { title: "CONV".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Conv };
                        }
                        return;
                    }
                    // SHIFT+4/5 are the MATRIX/VECTOR menus in
                    // those modes only; elsewhere the key is eaten
                    // (recorded shift/006, arith/065).
                    '4' => { if self.mode == Mode::Matrix { self.open_matrix_menu(); } return; }
                    '5' => { if self.mode == Mode::Vector { self.open_vector_menu(); } return; }
                    '2' => {
                        // SHIFT+2 is the CMPLX menu, CMPLX mode only.
                        if self.mode == Mode::Cmplx {
                            self.screen = Screen::Menu {
                                title: "CMPLX".into(),
                                items: vec!["1:arg".into(), "2:Conjg".into(),
                                            "3:▶r∠θ".into(), "4:▶a+b\u{E011}".into()],
                                kind: MenuKind::CmplxMenu,
                            };
                        }
                        return;
                    }
                    '1' => {
                        // SHIFT+1 is the STAT menu in STAT mode;
                        // elsewhere it is eaten (recorded
                        // shift/007: cursor only), unless STAT data
                        // is somehow still held.
                        if self.mode == Mode::Stat { self.open_stat_menu(); }
                        else if !self.stat_data_rows().is_empty() { self.stat_results(); }
                        return;
                    }
                    '3' => {
                        // SHIFT+3 is the BASE menu in BASE-N mode
                        // only; in VERIFY it is eaten (recorded:
                        // the relation menu is SHIFT+6 alone).
                        if self.mode == Mode::BaseN {
                            self.screen = Screen::Menu { title: "BASE".into(), items: vec!["1:and".into(),"2:or".into(),"3:xor".into(),"4:xnor".into(),"5:Not".into(),"6:Neg".into()], kind: MenuKind::BaseWhich };
                        }
                        return;
                    }
                    '6' => {
                        // SHIFT+6 is the VERIFY relational-operator
                        // menu, VERIFY mode only.
                        if self.mode == Mode::Verify {
                            self.screen = Screen::Menu {
                                title: "VERIFY".into(),
                                items: vec!["1:=".into(), "2:≠".into(), "3:>".into(),
                                            "4:<".into(), "5:≥".into(), "6:≤".into()],
                                kind: MenuKind::VerifyOp,
                            };
                        }
                        return;
                    }
                    '0' => { self.insert("Rnd("); return; }
                    _ => {}
                }
            }
            if alpha {
                // No ALPHA layer on the digit keys: the key is eaten
                // (2 ALPHA+4 = is a Syntax ERROR on the recorded frame).
                return;
            }
            self.insert(&d.to_string());
            return;
        }

        if self.mode == Mode::BaseN {
            // A-F sit on the (-)/°/hyp/sin/cos/tan keys and type
            // the letter in every base (a letter the current base
            // cannot read is a Syntax ERROR at =, and (-) is the
            // letter A, never a sign, black-box measured). SHIFT/
            // ALPHA layers keep their ordinary functions.
            let hex_letter = match code { 4=>Some('A'), 20=>Some('B'), 36=>Some('C'), 52=>Some('D'), 68=>Some('E'), 84=>Some('F'), _=>None };
            if let Some(letter) = hex_letter {
                if !shift && !alpha {
                    self.insert(&letter.to_string());
                    return;
                }
            }
            if code == 86 {
                // The log_[ key does nothing in BASE-N (recorded):
                // the logical operators and d/h/b/o prefixes live
                // on the SHIFT+3 BASE menu pages.
                return;
            }
        }

        if matches!(code, 48 | 64 | 49 | 65 | 66 | 96) { self.base_prefix = false; }
        if self.mode == Mode::BaseN {
            // Keys with no BASE-N function are eaten, not inserted
            // (black-box): . EXP fraction sqrt, SHIFT x²/x^/log/ln
            // (³/√[/10^/e^), Pol/Rec/Int/Intg/nPr/nCr/GCD/LCM,
            // Ran#/RanInt#, π/e, comma, FACT, Abs, inverse trig,
            // calculus templates. ALPHA variables A-F/M/X/Y and
            // plain operators/parens/Ans remain.
            let eaten = match code {
                99 | 98 | 5 | 21 | 22 => true,
                37 | 53 | 69 | 85 => alpha,
                48 | 64 | 49 | 65 => shift || alpha,
                51 => shift,
                20 => shift,
                36 | 52 | 68 | 84 => shift,
                70 => shift,
                86 => true,
                67 => shift,
                19 => true,
                _ => false,
            };
            if eaten { return; }
            // Variable letters are distinct tokens from hex
            // literals (ALPHA+A in HEX is variable A, unshifted
            // (-) is hex A): store them as private-use chars,
            // rendered with the ordinary variable glyph.
            if alpha {
                let var = match code {
                    4 => Some('\u{E030}'), 20 => Some('\u{E031}'),
                    36 => Some('\u{E032}'), 52 => Some('\u{E033}'),
                    68 => Some('\u{E034}'), 84 => Some('\u{E035}'),
                    83 => Some('\u{E036}'), 51 => Some('\u{E037}'),
                    67 => Some('\u{E038}'),
                    _ => None,
                };
                if let Some(v) = var { self.insert(&v.to_string()); return; }
            }
        }
        // ALPHA has no function on x^-1/x²/x^/log/ln/ENG: the key
        // is inert, it does not fall through to the primary face
        // (black-box button sweep).
        if alpha && matches!(code, 70 | 37 | 53 | 69 | 85 | 19) { return; }
        match code {
            66 => { // AC: also returns INS overwrite to insert
                self.ans_bottom = false;
                self.verify_placeholder = true;
                self.expr.clear(); self.cursor = 0; self.overwrite = false;
                self.exited.clear(); self.hist_pos = None; self.clear_result();
                if matches!(self.mode, Mode::Matrix | Mode::Vector) {
                    // Blank entry with Ans on the result line, as
                    // after leaving the grid editor.
                    self.result = Some(Value::Scalar(self.ans));
                    self.result_prefix = "Ans".into();
                }
                if self.mode == Mode::BaseN {
                    self.result = Some(Value::Scalar(Cx::r(0.0)));
                    self.result_prefix = "Ans".into();
                }
            }
            50 => { // DEL / SHIFT+DEL (INS)
                if self.result_grid_dims().is_some() && !shift {
                    // DEL on a matrix/vector result grid is eaten
                    // (black-box); it does not edit the expression.
                } else if shift {
                    // MathIO input is always insert; overwrite is a
                    // LineIO mode, toggled by SHIFT+DEL there.
                    if !self.math_io { self.overwrite = !self.overwrite; }
                } else if self.result.is_none() {
                    self.backspace();
                }
                // DEL on a result screen is eaten (black-box:
                // 12345= DEL keeps entry and result; = re-evaluates).
            }
            38 | 55 | 39 | 54 if self.result_grid_dims().is_some() => {
                // On the Ans grid the arrows move the highlighted
                // element (the entry line shows its value), not
                // the expression cursor.
                let (rows, cols) = self.result_grid_dims().unwrap();
                self.result_pos = Self::grid_move(self.result_pos, rows, cols, code);
            }
            38 => self.move_left(),
            55 => self.move_right(),
            39 => self.move_up(),
            54 => self.move_down(),
            96 => {
                // `=` on a CALC result re-prompts for the variables
                // (stored values shown), like SOLVE continue.
                if !shift && self.result.is_some()
                    && self.calc_done.as_deref() == Some(self.expr.as_str())
                {
                    let expr = self.expr.clone();
                    let vars = calc_variables(&expr);
                    if !vars.is_empty() {
                        self.pending_calc = Some(expr);
                        self.prompt_cursor = 0;
                        self.calc_queue = vars[1..].to_vec();
                        self.screen = Screen::Prompt { label: format!("{}=", vars[0]), input: String::new(), kind: PromptKind::CalcVar(vars[0]) };
                        return;
                    }
                }
                self.equals(shift)
            } // = / SHIFT+= approx
            48 => if shift { self.insert("Pol("); } else if alpha { self.insert("Int("); } else { self.insert("+"); },
            64 => if shift { self.insert("Rec("); } else if alpha { self.insert("Intg("); } else { self.insert("-"); },
            49 => if shift { self.insert("nPr"); } else if alpha { self.insert("GCD("); } else { self.insert("×"); },
            65 => if shift { self.insert("nCr"); } else if alpha { self.insert("LCM("); } else { self.insert("÷"); },
            99 => if shift { self.insert("Ran#"); } else if alpha { self.insert("RanInt#("); } else { self.insert("."); },
            98 => if shift { self.insert("π"); } else if alpha { self.insert("e"); } else { self.insert("\u{E051}10^"); },
            97 => if shift { if self.mode != Mode::BaseN { self.screen = Screen::Menu { title: "DRG".into(), items: vec!["1:°".into(),"2:ʳ".into(),"3:ᵍ".into()], kind: MenuKind::Drg }; } }
                  else if alpha { if !matches!(self.mode, Mode::Cmplx | Mode::Verify | Mode::BaseN | Mode::Stat | Mode::Matrix | Mode::Vector) { self.insert("PreAns"); } } else { self.insert("Ans"); },
            35 => if shift {
                    // % is eaten in CMPLX and BASE-N (measured).
                    if !matches!(self.mode, Mode::Cmplx | Mode::BaseN) { self.insert("%"); }
                  } else if alpha { } else { self.insert("("); },
            51 => if shift { self.insert(","); } else if alpha { self.insert("X"); }
                  else if self.math_io && self.result.is_none()
                      && self.slots_at_cursor().into_iter().next()
                          .is_some_and(|s| s.kind == SlotKind::RootBody
                              || (s.kind == SlotKind::Arg
                                  && self.expr[..s.start].ends_with("](")))
                  {
                      // The radical template has no paren to close:
                      // `)` is a literal in the radicand and the
                      // calculation is a Syntax ERROR (arith/067).
                      // The flat string records it as the template's
                      // own closer plus the literal.
                      self.insert("))");
                  } else { self.insert(")"); },
            67 => { // S<=>D: cycle exact -> recurring (Rdec ON) -> decimal
                if alpha { self.insert("Y"); }
                else if !shift && self.eng.is_some() && self.result.is_some() {
                    // S⇔D is inert while the ENG form shows
                    // (black-box 12345 ENG S⇔D stays 12.345×10^3).
                }
                else if shift {
                    // SHIFT+S⇔D before any result is inert; it does
                    // not arm mixed form for the next result.
                    if matches!(self.result, Some(Value::Scalar(_))) {
                        self.mixed = !self.mixed;
                        self.refresh_exact();
                        if self.result_exact.is_some() { self.form = ResultForm::Exact; }
                    }
                } else if matches!(self.result, Some(Value::Scalar(_))) {
                    if self.result_exact.is_none() && self.result_rat.is_none() {
                        self.refresh_exact();
                    }
                    // An exact form the device does not show for
                    // this result cannot be cycled to either: a
                    // plain integer/decimal exact under Fix/Sci
                    // (Fix2 `3` stays `3.00`, Fix2 `3+4i` stays
                    // decimal), or a sci-notation magnitude
                    // (`1×10^20+1×10^20i`). S⇔D then toggles the
                    // two-line decimal wrap in CMPLX instead of
                    // converting to polar (black-box: Fix2 `3+4i`
                    // wraps `3.00` / `+4.00i`, a second press
                    // unwraps; likewise Sci and sci magnitude).
                    // A polar-format result with no exact polar
                    // form toggles the same wrap (`5` / `∠53.…`
                    // under the r∠θ setup); after a ▶r∠θ
                    // conversion S⇔D only wraps. A rectangular
                    // decimal with no exact form at all
                    // (log/trig components) is inert.
                    let exact_plain_suppressed =
                        self.result_exact.as_deref().is_some_and(|t| {
                            (self.fix.is_some() || self.sci.is_some())
                                && !t.contains('/') && !t.contains('√')
                                && !t.contains('π')
                        });
                    let sci_display = self.result_display()
                        .is_some_and(|d| d.contains("×10^"));
                    // On the linear screens (STAT/MATRIX/VECTOR
                    // and LineIO) only a plain rational exact
                    // form displays, inline as 1⌐2; a surd or
                    // pi exact form is not shown there and S⇔D
                    // is inert on it (√2, π in STAT; black-box).
                    let linear_exact = !matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector)
                        && self.math_io && !self.line_output
                        || self.result_exact.as_deref().map_or(false, |t| {
                            !t.contains('√') && !t.contains('π')
                        });
                    let exact_displayable = self.result_exact.is_some()
                        && linear_exact
                        && !exact_plain_suppressed
                        && !(self.mode == Mode::Cmplx && sci_display
                            && self.form == ResultForm::Decimal);
                    let polar = self.result_polar.is_some_and(|p| p)
                        || (self.result_polar.is_none() && self.cmplx_polar
                            && self.mode == Mode::Cmplx);
                    if exact_displayable
                        || (!matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector)
                            && self.recurring_text().is_some())
                    {
                        let forms = self.available_forms();
                        let pos = forms.iter().position(|f| *f == self.form)
                            .unwrap_or(forms.len() - 1);
                        self.form = forms[(pos + 1) % forms.len()];
                        self.sd_wrap = self.form == ResultForm::Decimal;
                    } else if self.mode == Mode::Cmplx
                        && self.form == ResultForm::Decimal
                        && (self.fix.is_some() || self.sci.is_some()
                            || sci_display || polar)
                    {
                        // A ▶r∠θ conversion command in the
                        // expression distinguishes it from the
                        // r∠θ setup format, which toggles.
                        let conversion = split_conversion(&self.last_expr).1
                            == Some(true);
                        if conversion {
                            self.sd_wrap = true;
                        } else {
                            self.sd_wrap = !self.sd_wrap;
                        }
                    }
                    // Otherwise S⇔D is inert: the decimal result
                    // stays on one line.
                }
            }
            83 if alpha => self.insert("M"),
            83 => { // M+ / M- (scalar results only)
                if self.mode == Mode::Verify {
                    // M+ eaten in VERIFY (black-box).
                } else if self.expr.is_empty() && self.result.is_none() {
                    // M+ with nothing entered does nothing visible.
                } else {
                let v = self.current_value();
                // M+/M- keep the 15-digit decimal value for reals.
                let mem = self.vars[6];
                self.vars[6] = match (mem.decimal(), v.decimal()) {
                    (Some(a), Some(b)) => {
                        let total = if shift { a.sub(b) } else { a.add(b) };
                        match total {
                            Ok(total) => Cx::from_decimal(total),
                            Err(_) => mem,
                        }
                    }
                    _ if shift => Cx::new(mem.re - v.re, mem.im - v.im),
                    _ => Cx::new(mem.re + v.re, mem.im + v.im),
                };
                let entry = format!("{}{}", self.entry_or_ans(), if shift { "M−" } else { "M+" });
                self.show_stored(entry, v);
                }
            }
            19 => { // ENG; in CMPLX this key is i, SHIFT+ENG is i too
                // (∠ lives on SHIFT+(-), black-box measured).
                if self.mode == Mode::Cmplx && !alpha {
                    self.insert("i");
                } else if self.result.is_none() {
                    // ENG with no result showing is inert; it does
                    // not arm an exponent step for the next result
                    // (black-box: ENG 12345= ENG is one step).
                } else {
                    // ENG and SHIFT+ENG step the exponent by 3
                    // in opposite directions, skipping the plain
                    // form: 12345 ENG S:ENG is 0.012345×10^6,
                    // not back to 12345 (measured).
                    let v = match self.result { Some(Value::Scalar(c)) => c.re, _ => 0.0 };
                    self.eng_step(shift, v);
                    // ENG displays the result in engineering form,
                    // leaving any exact fraction behind (recorded:
                    // 1/2 ENG is 500×10^-3).
                    if self.result.is_some() { self.form = ResultForm::Decimal; }
                }
            }
            6 => { // CALC / SOLVE
                self.solve_reprompt = false;
                if alpha && matches!(self.mode, Mode::Comp | Mode::Cmplx | Mode::Verify) {
                    // ALPHA+CALC is the = key in COMP/CMPLX/VERIFY;
                    // inert in STAT/MATRIX/VECTOR/BASE-N (black-box).
                    self.insert("=");
                } else if !matches!(self.mode, Mode::Comp | Mode::Cmplx) {
                    // CALC prompts only in COMP/CMPLX and SOLVE only
                    // in COMP: in STAT/MATRIX/VECTOR/BASE-N/VERIFY
                    // the key is inert and typing continues in the
                    // expression (black-box round 8 lane C; hex
                    // letters are not CALC variables either).
                } else if self.mode == Mode::Cmplx && shift {
                    // SOLVE is not available in CMPLX (black-box).
                } else if shift {
                    if self.expr.is_empty() && self.result.is_none() {
                        // SOLVE on a blank entry is inert (black-box).
                        return;
                    }
                    self.pending_solve = Some(self.expr.clone());
                    self.prompt_cursor = 0;
                    // Other variables are prompted first, CALC-style
                    // (recorded X+A=5: A=? then Solve for X); with
                    // no X in the equation the guess prompt still
                    // shows and Variable ERROR follows it.
                    let vars = calc_variables(&self.expr);
                    let others: Vec<char> = vars.iter()
                        .copied().filter(|v| *v != 'X').collect();
                    if vars.contains(&'X') && !others.is_empty() {
                        self.solve_queue = others[1..].to_vec();
                        self.screen = Screen::Prompt {
                            label: format!("{}=", others[0]),
                            input: String::new(),
                            kind: PromptKind::SolveVar(others[0]),
                        };
                    } else {
                        self.solve_queue.clear();
                        self.screen = Screen::Prompt { label: "X=".into(), input: String::new(), kind: PromptKind::SolveGuess };
                    }
                } else {
                    // CALC: prompt for each variable in the expression
                    // (in order of first appearance), then evaluate.
                    let vars: Vec<char> = calc_variables(&self.expr);
                    if vars.is_empty() {
                        self.equals(false);
                    } else {
                        self.pending_calc = Some(self.expr.clone());
                        self.prompt_cursor = 0;
                        self.calc_queue = vars[1..].to_vec();
                        self.screen = Screen::Prompt { label: format!("{}=", vars[0]), input: String::new(), kind: PromptKind::CalcVar(vars[0]) };
                    }
                }
            }
            22 => if matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector) { /* calculus keys are eaten on the linear screens (black-box) */ } else if shift { self.insert_calculus("d/dx(,)", "d/dx(", 2); } else if alpha { self.insert(":"); } else if self.mode == Mode::Cmplx || self.verify { /* \u{222b} key is eaten in CMPLX/VERIFY (black-box) */ } else { self.insert_calculus("\u{222b}(,,)", "\u{222b}(", 3); },
            70 => if shift { self.insert("!"); } else if !self.power_postfix_at_cursor() {
                let empty_base = self.empty_base_at_cursor();
                let at = self.cursor;
                self.insert("^-1");
                if empty_base && self.result.is_none() {
                    // \u{25a1}^-1 template: cursor in the base box, a
                    // digit fills it, an operator precedes it.
                    self.cursor = at;
                    self.exited.clear();
                    return;
                }
                // x⁻¹ is a fixed postfix, not an exponent box: the
                // cursor sits outside it, so a following operator
                // binds to the whole power (`2x⁻¹+1` is 1.5, and
                // `MatA⁻¹+MatA` adds the inverse), unlike `2^-1+1`
                // typed with the ^ key, where + stays in the box.
                if self.math_io {
                    self.exited = template_slots(&self.expr).into_iter()
                        .filter(|s| s.kind == SlotKind::Exponent && s.end == self.cursor)
                        .collect();
                }
            },
            86 => if (shift || alpha) && self.linear_entry() {
                // Σ/∏ are flat on the linear screens (Σ(X01,
                // ▶ inert), unlike ∫/d/dx which are eaten there.
                self.insert(if shift { "Σ(" } else { "∏(" });
            } else if shift { self.insert_calculus("Σ(,,)", "Σ(", 3); } else if alpha { self.insert_calculus("∏(,,)", "∏(", 3); } else if self.linear_entry() && self.mode != Mode::BaseN { self.insert("log("); } else { self.insert("log_["); },
            5 => if shift { self.insert_mixed(); } else if alpha { self.insert_alpha_fraction(); } else { self.insert_fraction(); },
            21 => if alpha { // recurring-decimal marker before the period
                      if self.math_io { self.insert(&RECURRING_MARK.to_string()); }
                  } else if shift { self.insert("∛("); } else { self.insert("√("); },
            // In BASE-N these keys are DEC/HEX/BIN/OCT themselves
            // (unshifted, per the recorded frames); their SHIFT
            // functions (x³, √[, 10^, e^) stay available.
            37 => if !alpha && self.mode == Mode::BaseN { self.switch_base(10); }
                  else if self.power_postfix_at_cursor() { /* eaten: ²/³/^-1 do not stack */ }
                  else {
                      let empty_base = self.empty_base_at_cursor();
                      let at = self.cursor;
                      self.insert(if shift { "³" } else { "²" });
                      if empty_base && self.result.is_none() {
                          self.cursor = at;
                          self.exited.clear();
                      }
                  },
            53 => if !alpha && self.mode == Mode::BaseN { self.switch_base(16); } else if shift { self.insert("√["); } else { self.insert("^"); },
            69 => if !alpha && self.mode == Mode::BaseN { self.switch_base(2); } else if shift { self.insert("10^"); } else { self.insert("log("); },
            85 => if !alpha && self.mode == Mode::BaseN { self.switch_base(8); } else if shift { self.insert("e^"); } else { self.insert("ln("); },
            4 => if alpha { self.insert("A"); }
                 else if shift { if self.mode == Mode::Cmplx { self.insert("∠"); } else { self.insert("-"); } }
                 else {
                     // (-) is a sign, not the − operator: after a
                     // result it starts a fresh negative expression
                     // (`5=` then `(-)3=` is -3, not Ans-3; likewise
                     // `(-)3×MatA` after AC out of the editor).
                     if self.result.is_some() {
                         self.expr.clear(); self.cursor = 0;
                         self.exited.clear(); self.clear_result();
                     }
                     self.insert("-");
                 },
            20 => if alpha { self.insert("B"); }
                  else if shift { self.prime_factorise(); } // FACT
                  else if self.result.is_some() { self.dms_convert(); }
                  else {
                      // °′″ key: first press degrees, second
                      // minutes, third seconds in one literal.
                      let before = &self.expr[..self.cursor.min(self.expr.len())];
                      let tail: String = before.chars().rev()
                          .take_while(|c| c.is_ascii_digit() || matches!(c, '.' | '°' | '′' | '″'))
                          .collect();
                      let mark = if tail.contains('′') { "″" }
                          else if tail.contains('°') { "′" } else { "°" };
                      self.insert(mark);
                  },
            36 => if alpha { self.insert("C"); } else if shift { self.insert("Abs("); } else { /* hyp menu opens in press() */ },
            52 => if alpha { self.insert("D"); } else if shift { self.insert("sin⁻¹("); } else { self.insert("sin("); },
            68 => if alpha { self.insert("E"); } else if shift { self.insert("cos⁻¹("); } else { self.insert("cos("); },
            84 => if alpha { self.insert("F"); } else if shift { self.insert("tan⁻¹("); } else { self.insert("tan("); },
            _ => {}
        }
    }
    /// SHIFT+°′″ (FACT): prime factorisation of the displayed result.
    /// COMP only, positive integer of at most 10 digits; a decimal,
    /// fraction or negative result is a Math ERROR. Pressing FACT (or
    /// =) again exits the factorisation display.
    fn prime_factorise(&mut self) {
        if self.mode != Mode::Comp { return; }
        if self.fact_text.is_some() { self.fact_text = None; return; }
        if self.result.is_none() {
            if self.expr.is_empty() {
                // FACT with nothing entered: blank display.
                self.fact_blank = true;
            }
            // A typed entry with no result is left untouched.
            return;
        }
        let v = match self.result { Some(Value::Scalar(v)) => v, _ => {
            self.screen = Screen::Error("Math ERROR".into());
            return;
        } };
        let n = v.re.round();
        if v.im.abs() > 1e-12 || (v.re - n).abs() > 1e-9 || n < 2.0 || n > 9_999_999_999.0 {
            self.screen = Screen::Error("Math ERROR".into());
            return;
        }
        self.fact_text = Some(prime_factorisation(n as u64));
    }
    fn dms_convert(&mut self) {
        // °′″ on a result toggles between DMS and the exact /
        // decimal form, on the result screen itself (measured).
        if matches!(self.result, Some(Value::Scalar(_))) {
            self.form = if self.form == ResultForm::Dms {
                // DMS toggles to the decimal form, not exact
                // (1°30′ = then °′″ is 1.5, measured).
                ResultForm::Decimal
            } else {
                ResultForm::Dms
            };
        }
    }
    /// Switch the BASE-N base (the DEC/HEX/BIN/OCT keys: x²/x^/
    /// log/ln unshifted in BASE-N, as the recorded frames show).
    /// A result on display converts with it (result_text formats
    /// in the current base); a typed entry is left exactly as
    /// typed and reinterpreted in the new base (255 then HEX
    /// answers 00000255, FF then DEC is a Syntax ERROR, measured).
    /// Converting a result that does not fit the new base (only
    /// BIN can refuse, at 16 bits) is a Math ERROR and keeps the
    /// old base.
    fn switch_base(&mut self, new_base: u32) {
        if let Some(Value::Scalar(c)) = self.result {
            if !basen::fits(c.re as i32 as u32, Base::from_radix(new_base)) {
                self.screen = Screen::Error("Math ERROR".into());
                return;
            }
        }
        self.base = new_base;
    }
    fn open_mode_menu(&mut self) {
        // Recorded: page 1 is 1-8 only (9 is eaten, the menu
        // stays); ▼ opens page 2.
        self.screen = Screen::Menu {
            title: "MODE ▼".into(),
            items: vec!["1:COMP".into(),"2:CMPLX".into(),"3:STAT".into(),"4:BASE-N".into(),"5:EQN".into(),"6:MATRIX".into(),"7:TABLE".into(),"8:VECTOR".into()],
            kind: MenuKind::Mode,
        };
    }
    fn open_setup(&mut self) {
        self.screen = Screen::Menu {
            title: "SETUP".into(),
            items: vec!["1:MthIO".into(),"2:LineIO".into(),"3:Deg".into(),"4:Rad".into(),"5:Gra".into(),"6:Fix".into(),"7:Sci".into(),"8:Norm".into()],
            kind: MenuKind::Setup,
        };
    }
    fn open_mode_menu2(&mut self) {
        // Recorded page 2: 1:INEQ 2:VERIF / 3:DIST, scroll-up
        // lit; the device truncates VERIFY to VERIF here.
        self.screen = Screen::Menu {
            title: "MODE".into(),
            items: vec!["1:INEQ".into(), "2:VERIF".into(), "3:DIST".into()],
            kind: MenuKind::Mode2,
        };
    }
    /// DIST type menu, recorded two pages of one column:
    /// page 1 Normal PD / Normal CD / Inverse Normal /
    /// Binomial PD, page 2 (▼) Binomial CD / Poisson PD /
    /// Poisson CD, renumbered 1-3. Digits past the page are eaten.
    fn open_dist_menu(&mut self, page2: bool) {
        let (items, kind) = if page2 {
            (vec!["1:Binomial CD".into(), "2:Poisson PD".into(), "3:Poisson CD".into()], MenuKind::DistType2)
        } else {
            (vec!["1:Normal PD".into(), "2:Normal CD".into(), "3:Inverse Normal".into(), "4:Binomial PD".into()], MenuKind::DistType)
        };
        self.screen = Screen::Menu { title: "DIST".into(), items, kind };
    }
    /// DIST parameter prompt for parameter `pos` of the current
    /// type: "<Type>:<Param>?" with the retained value as default.
    fn open_dist_prompt(&mut self, pos: usize) {
        self.dist_pos = pos;
        if self.dist_vals.len() != dist_labels(self.dist_kind).len() {
            self.dist_vals = dist_defaults(self.dist_kind);
        }
        let label = dist_labels(self.dist_kind)[pos].trim_end_matches('=').to_string();
        self.prompt_cursor = usize::MAX;
        self.screen = Screen::Prompt { label, input: String::new(), kind: PromptKind::DistParam };
    }
    /// Binomial/Poisson types first ask List or Var (recorded
    /// 1:List 2:Var row); AC there lands on the Var x prompt.
    fn open_dist_list_var(&mut self) {
        self.screen = Screen::Menu {
            title: String::new(),
            items: vec!["1:List".into(), "2:Var".into()],
            kind: MenuKind::DistListVar,
        };
    }
    fn open_dist_list_editor(&mut self) {
        self.dist_list_mode = true;
        self.dist_list_input.clear();
        self.screen = Screen::DistListEditor;
    }
    /// Second SETUP page (down arrow), as recorded: 1:ab/c 2:d/c
    /// 3:CMPLX 4:STAT 5:TABLE 6:Rdec 7:Disp 8:◀CONT▶. There is
    /// no third page; ▼ here does nothing, ▲ returns to page 1.
    fn open_setup2(&mut self) {
        self.screen = Screen::Menu {
            title: "SETUP".into(),
            items: vec!["1:ab/c".into(),"2:d/c".into(),"3:CMPLX".into(),"4:STAT".into(),
                        "5:TABLE".into(),"6:Rdec".into(),"7:Disp".into(),
                        "8:\u{25c0}CONT\u{25b6}".into()],
            kind: MenuKind::Setup2,
        };
    }
    /// TABLE f(X)= prompt, retaining the last function for editing.
    fn open_table_func(&mut self) {
        self.open_table_func_at(false);
    }
    /// The f(X)= prompt with the retained function; AC-cancel and
    /// error returns land with the cursor at the start of the
    /// function (recorded), Goto/mode entry at the end.
    fn open_table_func_at(&mut self, cursor_start: bool) {
        self.prompt_cursor = if cursor_start { 0 } else { usize::MAX };
        self.screen = Screen::Prompt {
            label: "f(X)=".into(),
            input: self.table_func.clone(),
            kind: PromptKind::TableFunc('f'),
        };
    }
    fn open_stat_type_menu(&mut self) {
        self.screen = Screen::Menu {
            title: "STAT".into(),
            items: vec!["1:1\u{E006}V\u{E001}R".into(),"2:\u{E003}+\u{E004}X".into(),"3:_+\u{E005}X²".into(),"4:ln X".into(),"5:\u{E002}^X".into(),"6:\u{E003}·\u{E004}^X".into(),"7:\u{E003}·X^\u{E004}".into(),"8:1/X".into()],
            kind: MenuKind::StatType,
        };
    }
    /// SHIFT+1 on the STAT calculation screen (after AC leaves the
    /// editor), as recorded: 1-VAR shows Type/Data/Sum/Var/Distr/
    /// MinMax; paired types show Reg instead of Distr (6:MinMax,
    /// 7 eaten), as probed on the paired calc menu.
    fn open_stat_menu(&mut self) {
        let items = if self.stat_kind.is_paired() {
            vec!["1:Type".into(),"2:Data".into(),"3:Sum".into(),"4:Var".into(),"5:Reg".into(),"6:MinMax".into()]
        } else {
            vec!["1:Type".into(),"2:Data".into(),"3:Sum".into(),"4:Var".into(),"5:Distr".into(),"6:MinMax".into()]
        };
        self.screen = Screen::Menu { title: "STAT".into(), items, kind: MenuKind::StatMenu };
    }
    /// SHIFT+1 inside the editor, as recorded: only Type/Data/Edit
    /// (Ins / Del-A). The value submenus live on the calculation
    /// screen menu, reached with AC first.
    fn open_stat_menu_editor(&mut self) {
        let items = vec!["1:Type".into(),"2:Data".into(),"3:Edit".into()];
        self.screen = Screen::Menu { title: "STAT".into(), items, kind: MenuKind::StatMenuEditor };
    }
    fn open_stat_submenu(&mut self, which: &str) {
        let paired = self.stat_kind.is_paired();
        let (title, items, kind) = match which {
            "Sum" => {
                let mut items = vec!["1:Σx²".into(), "2:Σx".into()];
                if paired { items.extend(["3:Σy²".into(), "4:Σy".into(), "5:Σxy".into(), "6:Σx³".into(), "7:Σx²y".into(), "8:Σx⁴".into()]); }
                ("Sum", items, MenuKind::StatSum)
            }
            "Var" => {
                let mut items = vec!["1:n".into(), "2:x\u{304}".into(), "3:σx".into(), "4:sx".into()];
                if paired { items.extend(["5:y\u{304}".into(), "6:σy".into(), "7:sy".into()]); }
                ("Var", items, MenuKind::StatVar)
            }
            "Reg" => {
                let items = if self.stat_kind == StatType::Quadratic {
                    vec!["1:\u{E003}".into(), "2:\u{E004}".into(), "3:\u{E005}".into(), "4:x\u{302}\u{E021}".into(), "5:x\u{302}\u{E022}".into(), "6:ŷ".into()]
                } else {
                    vec!["1:\u{E003}".into(), "2:\u{E004}".into(), "3:r".into(), "4:x\u{302}".into(), "5:ŷ".into()]
                };
                ("Reg", items, MenuKind::StatReg)
            }
            "Distr" => {
                let items = vec!["1:P(".into(), "2:Q(".into(), "3:R(".into(), "4:▶t".into()];
                ("Distr", items, MenuKind::StatDistr)
            }
            _ => {
                let mut items = vec!["1:minX".into(), "2:maxX".into()];
                if paired {
                    items.extend(["3:minY".into(), "4:maxY".into()]);
                } else {
                    // 1-VAR MinMax also carries the quartiles.
                    items.extend(["3:Q1".into(), "4:med".into(), "5:Q3".into()]);
                }
                ("MinMax", items, MenuKind::StatMinMax)
            }
        };
        self.screen = Screen::Menu { title: title.into(), items, kind };
    }
    /// Last line the cursor can reach: one blank line below the
    /// entered data, never past the manual's line limit.
    fn stat_max_row(&self) -> usize {
        self.stat_cells.len().min(self.stat_limit() - 1)
    }
    fn stat_clamp_cursor(&mut self) {
        let max_row = self.stat_max_row();
        let max_col = self.stat_columns().len() - 1;
        self.stat_cursor.0 = self.stat_cursor.0.min(max_row);
        self.stat_cursor.1 = self.stat_cursor.1.min(max_col);
        // Keep the cursor line inside the three visible lines.
        if self.stat_cursor.0 < self.stat_scroll {
            self.stat_scroll = self.stat_cursor.0;
        }
        if self.stat_cursor.0 > self.stat_scroll + 2 {
            self.stat_scroll = self.stat_cursor.0 - 2;
        }
        self.stat_scroll = self.stat_scroll.min(self.stat_limit().saturating_sub(3));
    }
    /// Display the editor with its data, cursor and scroll intact:
    /// choosing a type, SHIFT+1 2:Data re-entry, and cancelling a
    /// menu opened from the editor all land here.
    fn open_stat_editor(&mut self) {
        { self.stat_input.clear(); self.stat_input_cursor = usize::MAX; }
        self.stat_return_editor = false;
        self.stat_clamp_cursor();
        self.screen = Screen::StatEditor;
    }
    /// Data / Type re-entry lands on the first line (black-box),
    /// unlike menu-cancel/error returns which keep the cursor.
    fn open_stat_editor_top(&mut self) {
        self.stat_cursor = (0, self.stat_cursor.1.min(self.stat_columns().len() - 1));
        self.stat_scroll = 0;
        self.open_stat_editor();
        self.stat_cursor.0 = 0;
        self.stat_scroll = 0;
    }
    /// Commit the expression typed into the cursor cell. An empty
    /// input commits nothing (the cell keeps its value / blank), so
    /// `=` alone just moves down the column.
    fn stat_commit_input(&mut self) -> Result<(), String> {
        if self.stat_input.is_empty() {
            return Ok(());
        }
        let value = self.evaluate(&self.stat_input.clone())?.re;
        let (row, col) = self.stat_cursor;
        let cell = self.stat_columns()[col];
        while self.stat_cells.len() <= row {
            self.stat_cells.push([None, None, None]);
        }
        self.stat_cells[row][cell] = Some(value);
        { self.stat_input.clear(); self.stat_input_cursor = usize::MAX; }
        Ok(())
    }
    fn stat_commit_or_error(&mut self) -> bool {
        match self.stat_commit_input() {
            Ok(()) => true,
            Err(e) => {
                // Keep typed input: Goto returns to it for fixing,
                // AC drops it (error-screen handling).
                self.stat_return_editor = true;
                self.screen = Screen::Error(e);
                false
            }
        }
    }
    /// One key on the STAT editor grid.
    ///
    /// Arrows move between cells (committing a typed value first);
    /// typing replaces the cursor cell and `=` commits it and moves
    /// down the same column, which is how the manual enters a whole
    /// x column, then the y / FREQ column. DEL deletes a character
    /// of an uncommitted input, otherwise the whole line. AC leaves
    /// the editor for the STAT calculation screen with the data
    /// retained, ready for SHIFT+1; deleting everything is
    /// SHIFT+1 3:Edit 2:Del-A. M+, STO, Pol and Rec are not
    /// supported in the editor, per the manual.
    /// SHIFT+7/8/9 (CONST/CONV/CLR) from an editor grid or a
    /// DIST prompt: the menu opens over it and cancelling (or
    /// choosing a constant) returns there (black-box STAT editor,
    /// DIST list and DIST parameter prompt alike).
    fn open_const_conv_clr(&mut self, code: u32) {
        self.menu_return = Some(Box::new(self.screen.clone()));
        match code {
            2 => { self.const_conv_first = None;
                self.screen = Screen::Menu { title: "CONST".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Const }; }
            18 => { self.const_conv_first = None;
                self.screen = Screen::Menu { title: "CONV".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Conv }; }
            _ => { self.screen = Screen::Menu { title: "Clear?".into(), items: vec!["1:Setup".into(), "2:Memory".into(), "3:All".into()], kind: MenuKind::Clr }; }
        }
    }
    fn stat_insert(&mut self, text: &str) {
        let cur = self.stat_input_cursor.min(self.stat_input.len());
        self.stat_input.insert_str(cur, text);
        self.stat_input_cursor = cur + text.len();
        if self.stat_input_cursor >= self.stat_input.len() {
            self.stat_input_cursor = usize::MAX;
        }
    }
    fn stat_editor_press(&mut self, code: u32) {
        if code == 7 { self.shift = !self.shift; self.alpha = false; return; }
        if code == 23 { self.alpha = !self.alpha; self.shift = false; return; }
        let shift = self.shift;
        let alpha = self.alpha;
        self.shift = false;
        self.alpha = false;
        match code {
            66 => { // AC: to the calculation screen, data retained
                { self.stat_input.clear(); self.stat_input_cursor = usize::MAX; }
                self.stat_return_editor = false;
                self.expr.clear();
                self.cursor = 0;
                self.exited.clear();
                self.hist_pos = None;
                self.clear_result();
                self.screen = Screen::Expr;
            }
            71 => { // MODE / SHIFT+MODE (SETUP)
                { self.stat_input.clear(); self.stat_input_cursor = usize::MAX; }
                self.stat_return_editor = true;
                if shift { self.open_setup(); } else { self.open_mode_menu(); }
            }
            0 if shift => { // SHIFT+1: STAT menu, editor numbering
                { self.stat_input.clear(); self.stat_input_cursor = usize::MAX; }
                self.stat_return_editor = true;
                self.open_stat_menu_editor();
            }
            2 | 18 | 34 if shift => { // SHIFT+7/8/9: CONST/CONV/CLR
                self.stat_return_editor = true;
                self.open_const_conv_clr(code);
            }
            38 | 55 | 39 | 54 => { // ◀ ▶ ▲ ▼ between cells
                // While a cell value is being typed ▲ moves the
                // entry cursor to the start (12 ▲ 3 is 312) and
                // ▼/▶ return it to the end; ◀ is inert
                // (black-box).
                if !self.stat_input.is_empty() {
                    match code {
                        39 => self.stat_input_cursor = 0,
                        54 | 55 => self.stat_input_cursor = usize::MAX,
                        _ => {}
                    }
                    return;
                }
                if !self.stat_commit_or_error() { return; }
                let (row, col) = self.stat_cursor;
                let max_row = self.stat_max_row();
                self.stat_cursor = match code {
                    38 => (row, col.saturating_sub(1)),
                    55 => (row, (col + 1).min(self.stat_columns().len() - 1)),
                    // Up/down wrap between first line and the
                    // blank line below the data (black-box).
                    39 => (if row == 0 { max_row } else { row - 1 }, col),
                    _ => (if row >= max_row { 0 } else { row + 1 }, col),
                };
                self.stat_clamp_cursor();
            }
            96 => { // =: commit, then down the same column
                // = on an existing cell with nothing typed stays
                // on that row (black-box lane B).
                if self.stat_input.is_empty()
                    && self.stat_cursor.0 + 1 == self.stat_cells.len() {
                    return;
                }
                if !self.stat_commit_or_error() { return; }
                let (row, col) = self.stat_cursor;
                self.stat_cursor = ((row + 1).min(self.stat_max_row()), col);
                self.stat_clamp_cursor();
            }
            50 => { // DEL
                if shift {
                    // SHIFT+DEL (INS) has no editor meaning; line
                    // insertion is SHIFT+1 3:Edit 1:Ins.
                } else if !self.stat_input.is_empty() {
                    let cur = self.stat_input_cursor.min(self.stat_input.len());
                    if cur == self.stat_input.len() {
                        Self::delete_last_token(&mut self.stat_input);
                    } else if cur > 0 {
                        let mut head = self.stat_input[..cur].to_string();
                        Self::delete_last_token(&mut head);
                        self.stat_input_cursor = head.len();
                        self.stat_input = head + &self.stat_input[cur..];
                    }
                } else if self.stat_cursor.0 < self.stat_cells.len() {
                    // Delete the whole line; lines below shift up.
                    self.stat_cells.remove(self.stat_cursor.0);
                    self.stat_clamp_cursor();
                }
            }
            _ => {
                // Cell input uses the expression vocabulary, minus
                // Pol(/Rec( which the editor does not support.
                // SHIFT+digit is eaten in the editor (SHIFT+1 menu
                // above, SHIFT+0 Rnd( excepted), black-box.
                if shift && matches!(code, 48 | 64) { return; }
                if shift && matches!(code, 0|16|32|1|17|33|2|18|34) { return; }
                let text = self.prompt_key_text(code, shift, alpha);
                if !text.is_empty() {
                    self.stat_insert(text);
                }
            }
        }
    }
    fn set_mode(&mut self, mode: Mode) {
        // Mode selection resets the calculation state even when the
        // same mode is chosen again (black-box 2027-01-01): history
        // and PreAns do not survive, STAT editor data is deleted on
        // entry as well as on leaving, DIST parameters/list return
        // to defaults, and BASE-N re-enters blank in DEC. Ans and
        // variables survive, but a complex value taken out of CMPLX
        // keeps only its real part.
        self.history.clear();
        self.pre_ans = Cx::r(0.0); self.pre_ans_rat = None;
        if mode != Mode::Cmplx {
            let real = |v: Cx| Cx::r(v.re);
            self.ans = real(self.ans);
            for v in &mut self.vars { *v = real(*v); }
        }
        self.stat_clear_data();
        if mode == Mode::Dist {
            self.dist_vals = dist_defaults(self.dist_kind);
            self.dist_list.clear();
            self.dist_list_results.clear();
            self.dist_list_pos = 0;
            self.dist_list_scroll = 0;
            self.dist_list_input.clear();
            self.dist_list_mode = false;
        }
        self.base_prefix = false;
        self.return_editor = None;
        self.stat_return_editor = false;
        self.eqn_return_editor = false;
        self.eqn_armed = false;
        self.mode = mode;
        self.verify = mode == Mode::Verify;
        self.verify_placeholder = true;
        self.expr.clear(); self.cursor = 0; self.overwrite = false;
        self.exited.clear(); self.hist_pos = None; self.clear_result();
        self.ans_bottom = false;
        self.screen = Screen::Expr;
        match mode {
            Mode::Stat => { self.stat_fresh_type = true; self.open_stat_type_menu() }
            Mode::Eqn => {
                self.screen = Screen::Menu { title: "EQN".into(), items: vec!["1:a\u{E000}X+b\u{E000}Y=c\u{E000}".into(),"2:a\u{E000}X+b\u{E000}Y+c\u{E000}Z=d\u{E000}".into(),"3:aX²+bX+c=0".into(),"4:aX³+bX²+cX+d=0".into()], kind: MenuKind::EqnType };
            }
            Mode::Matrix => self.open_matrix_which(MenuKind::MatrixDimWhich),
            Mode::Vector => self.open_vector_which(MenuKind::VectorDimWhich),
            Mode::Table => {
                // Entering TABLE clears f/g (black-box); the
                // Start/End/Step defaults are retained.
                self.table_func.clear();
                self.table_func_g.clear();
                self.open_table_func();
            }
            Mode::BaseN => {
                // Straight to the calculation screen in DEC, cursor
                // on the entry line and 0 on the result line, as
                // the recorded basen-enter frame shows. There is
                // no DEC/HEX/OCT/BIN picker on entry.
                self.base = 10;
                self.result = Some(Value::Scalar(Cx::r(0.0)));
                self.result_prefix = "Ans".into();
            }
            Mode::Ineq => {
                self.screen = Screen::Menu { title: "INEQ".into(), items: vec!["1:aX²+bX+c".into(), "2:aX³+bX²+cX+d".into()], kind: MenuKind::IneqDegree };
            }
            Mode::Dist => self.open_dist_menu(false),
            _ => {}
        }
    }
    /// One digit of a CONST/CONV two-digit selection (01-40). The
    /// prompt text never changes; the first digit appears in the
    /// bottom slot (recorded menu faces). An out-of-range second
    /// digit is rejected and the first digit stays in its slot, so
    /// 4,1,0 still selects 40; DEL clears the first digit.
    fn const_conv_digit(&mut self, kind: MenuKind, digit: i32) {
        let first = match self.const_conv_first {
            None => {
                // Numbers run 01~40: a first digit above 4 is
                // eaten and the slots stay empty (parity
                // framework round 2).
                if digit > 4 { return; }
                self.const_conv_first = Some(digit);
                return;
            }
            Some(first) => first,
        };
        let number = first * 10 + digit;
        if !(1..=40).contains(&number) {
            return;
        }
        self.const_conv_first = None;
        let idx = (number - 1) as usize;
        // Opened from an editor grid: the token goes into the
        // typed cell input and the grid returns.
        match self.menu_return.take().map(|s| *s) {
            Some(Screen::Editor(editor)) => {
                let token = if kind == MenuKind::Const { CONSTANTS[idx].0 } else { CONVERSIONS[idx].0 };
                let mut input = std::mem::take(&mut self.editor_input);
                let mut cursor = self.editor_cursor;
                Self::input_insert(&mut input, &mut cursor, token);
                self.editor_input = input;
                self.editor_cursor = cursor;
                self.screen = Screen::Editor(editor);
                return;
            }
            Some(Screen::StatEditor) => {
                let token = if kind == MenuKind::Const { CONSTANTS[idx].0 } else { CONVERSIONS[idx].0 };
                self.stat_insert(token);
                self.screen = Screen::StatEditor;
                return;
            }
            Some(Screen::EqnEditor) => {
                let token = if kind == MenuKind::Const { CONSTANTS[idx].0 } else { CONVERSIONS[idx].0 };
                let mut input = std::mem::take(&mut self.eqn_input);
                let mut cursor = self.eqn_cursor;
                Self::input_insert(&mut input, &mut cursor, token);
                self.eqn_input = input;
                self.eqn_cursor = cursor;
                self.eqn_armed = false;
                self.screen = Screen::EqnEditor;
                return;
            }
            Some(Screen::IneqEditor) => {
                let token = if kind == MenuKind::Const { CONSTANTS[idx].0 } else { CONVERSIONS[idx].0 };
                let mut input = std::mem::take(&mut self.ineq_input);
                let mut cursor = self.ineq_cursor;
                Self::input_insert(&mut input, &mut cursor, token);
                self.ineq_input = input;
                self.ineq_cursor = cursor;
                self.ineq_armed = false;
                self.screen = Screen::IneqEditor;
                return;
            }
            Some(Screen::StatEditor) => {
                let token = if kind == MenuKind::Const { CONSTANTS[idx].0 } else { CONVERSIONS[idx].0 };
                self.stat_insert(token);
                self.screen = Screen::StatEditor;
                return;
            }
            Some(Screen::DistListEditor) => {
                let token = if kind == MenuKind::Const { CONSTANTS[idx].0 } else { CONVERSIONS[idx].0 };
                let mut input = std::mem::take(&mut self.dist_list_input);
                Self::append_input_text(&mut input, token);
                self.dist_list_input = input;
                self.screen = Screen::DistListEditor;
                return;
            }
            Some(Screen::Prompt { label, mut input, kind: prompt_kind }) => {
                let token = if kind == MenuKind::Const { CONSTANTS[idx].0 } else { CONVERSIONS[idx].0 };
                let cur = self.prompt_cursor.min(input.len());
                input.insert_str(cur, token);
                self.prompt_cursor = cur + token.len();
                self.screen = Screen::Prompt { label, input, kind: prompt_kind };
                return;
            }
            _ => {}
        }
        self.screen = Screen::Expr;
        if kind == MenuKind::Const {
            self.insert(CONSTANTS[idx].0);
        } else if self.result.is_some() {
            // Right after a result the command attaches to Ans
            // (`Ans in►cm` on the entry line, recorded).
            let token = CONVERSIONS[idx].0;
            self.expr = format!("Ans{}", token);
            self.cursor = self.expr.len();
            self.exited.clear();
            self.clear_result();
            self.hist_pos = None;
        } else {
            // The conversion command is a token appended to the
            // value already entered (`1in►cm`); on an empty entry
            // it stands alone and `=` is a Syntax ERROR (recorded).
            self.insert(CONVERSIONS[idx].0);
        }
    }
    fn menu_press(&mut self, kind: MenuKind, count: usize, mut code: u32) {
        // SHIFT/ALPHA inside a menu arm and eat the next key;
        // the menu stays (black-box MODE S:1, S:MODE S:1),
        // except pressing the menu's own SHIFT+digit again,
        // which cancels it like AC (black-box round 8 lane C:
        // SHIFT+4 in the MATRIX menu, SHIFT+1 in STAT, ...).
        if code == 7 { self.shift = !self.shift; self.alpha = false; return; }
        if code == 23 { self.alpha = !self.alpha; self.shift = false; return; }
        if self.shift || self.alpha {
            let opener = match kind {
                MenuKind::StatMenu | MenuKind::StatMenuEditor => Some(0),
                MenuKind::CmplxMenu => Some(16),
                MenuKind::BaseWhich | MenuKind::BaseOp => Some(32),
                MenuKind::MatrixMenu | MenuKind::MatrixMenu2
                | MenuKind::MatrixMenuEditor => Some(1),
                MenuKind::VectorMenu | MenuKind::VectorMenuEditor => Some(17),
                MenuKind::VerifyOp => Some(33),
                MenuKind::Const => Some(2),
                MenuKind::Conv => Some(18),
                MenuKind::Clr => Some(34),
                _ => None,
            };
            let cancel = self.shift && opener == Some(code);
            self.shift = false; self.alpha = false;
            if !cancel { return; }
            code = 66;
        }
        if code == 66 {
            self.const_conv_first = None;
            if kind == MenuKind::Hyp
                || (matches!(kind, MenuKind::Const | MenuKind::Conv | MenuKind::Clr)
                    && self.menu_return.is_some()) {
                // Cancel back to wherever the menu was pressed.
                self.screen = self.menu_return.take()
                    .map(|s| *s).unwrap_or(Screen::Expr);
                return;
            }
            if self.eqn_return_editor && self.mode == Mode::Eqn {
                self.eqn_return_editor = false;
                self.screen = Screen::EqnEditor;
            } else if self.ineq_return_editor && self.mode == Mode::Ineq {
                self.ineq_return_editor = false;
                self.screen = Screen::IneqEditor;
            } else if matches!(kind, MenuKind::IneqDegree | MenuKind::IneqRel) {
                // AC in the INEQ menus lands in the coefficient
                // editor (recorded), keeping degree/relation.
                if self.ineq_coeffs.len() != self.ineq_degree + 1 {
                    self.ineq_coeffs = vec![0.0; self.ineq_degree + 1];
                    self.ineq_pos = 0;
                    self.ineq_input.clear();
                    self.ineq_armed = false;
                }
                self.screen = Screen::IneqEditor;
            } else if kind == MenuKind::EqnType {
                // AC in the EQN type menu opens the two-unknowns
                // coefficient editor with cleared coefficients
                // (recorded), whatever type was used before.
                self.eqn_kind = 1;
                self.eqn_coeffs = vec![0.0; eqn_count(1)];
                self.eqn_pos = 0;
                self.eqn_input.clear();
                self.eqn_armed = false;
                self.eqn_return_editor = false;
                self.screen = Screen::EqnEditor;
            } else if kind == MenuKind::DistListVar {
                // AC in the List/Var menu opens the Var x prompt
                // (recorded).
                self.dist_list_mode = false;
                self.open_dist_prompt(0);
            } else if matches!(kind, MenuKind::DistType | MenuKind::DistType2) {
                // AC in the DIST menu opens the current type's
                // first parameter prompt (Normal PD at first).
                self.open_dist_prompt(0);
            } else if self.mode == Mode::Dist && self.dist_return != 0
                && matches!(kind, MenuKind::DistStatMenu | MenuKind::StatEdit) {
                if self.dist_return == 1 { self.screen = Screen::DistListEditor; }
                else { self.screen = self.menu_return.take().map(|s| *s).unwrap_or(Screen::Expr); }
                self.dist_return = 0;
            } else if matches!(kind, MenuKind::StatMenuEditor | MenuKind::StatEdit)
                || (self.stat_return_editor && self.mode == Mode::Stat)
            {
                // Cancelling a menu opened from the editor (STAT,
                // Edit, Type, MODE, SETUP) returns to the grid.
                self.open_stat_editor();
            } else if self.dist_return == 1 {
                self.dist_return = 0;
                self.screen = Screen::DistListEditor;
            } else if self.dist_return == 2 {
                self.dist_return = 0;
                self.screen = self.menu_return.take().map(|s| *s).unwrap_or(Screen::Expr);
            } else if let Some(editor) = self.return_editor.take() {
                self.screen = Screen::Editor(editor);
            } else if self.mode == Mode::Table { self.open_table_func(); } else { self.screen = Screen::Expr; }
            return;
        }
        // MODE in the MODE menu cancels it; in other menus it is
        // ignored, as are all non-digit keys.
        if code == 71 && matches!(kind, MenuKind::Mode | MenuKind::Mode2) {
            if self.dist_return == 1 { self.dist_return = 0; self.screen = Screen::DistListEditor; }
            else if self.dist_return == 2 { self.dist_return = 0; self.screen = self.menu_return.take().map(|s| *s).unwrap_or(Screen::Expr); }
            else if self.stat_return_editor && self.mode == Mode::Stat { self.open_stat_editor(); }
            else { self.screen = Screen::Expr; }
            return;
        }
                // MODE menu second page (INEQ/VERIFY/DIST) on down/up.
        if kind == MenuKind::Mode && code == 54 { self.open_mode_menu2(); return; }
        if kind == MenuKind::Mode2 && code == 39 { self.open_mode_menu(); return; }
        // DIST type menu second page on down/up.
        if kind == MenuKind::DistType && code == 54 { self.open_dist_menu(true); return; }
        if kind == MenuKind::DistType2 && code == 39 { self.open_dist_menu(false); return; }
        // BASE menu second page (d/h/b/o prefixes) on down/up.
        if kind == MenuKind::BaseWhich && code == 54 {
            self.screen = Screen::Menu { title: "BASE".into(), items: vec!["1:d".into(),"2:h".into(),"3:b".into(),"4:o".into()], kind: MenuKind::BaseOp };
            return;
        }
        if kind == MenuKind::BaseOp && code == 39 {
            self.screen = Screen::Menu { title: "BASE".into(), items: vec!["1:and".into(),"2:or".into(),"3:xor".into(),"4:xnor".into(),"5:Not".into(),"6:Neg".into()], kind: MenuKind::BaseWhich };
            return;
        }
        // MATRIX dimension menu scrolls down to the 1-row
        // dimensions (recorded matrix/074); ▲ returns. Digits
        // 7-9 on page 1 are eaten.
        // \u{25c0} backs out of the DIST List/Var menu and the
        // matrix/vector dimension menus to their parent menus
        // (black-box lane B).
        if code == 38 {
            match kind {
                MenuKind::DistListVar => { self.open_dist_menu(false); return; }
                MenuKind::MatrixDim | MenuKind::MatrixDim2 => {
                    self.open_matrix_which(MenuKind::MatrixDimWhich); return;
                }
                MenuKind::VectorDim => {
                    self.open_vector_which(MenuKind::VectorDimWhich); return;
                }
                _ => {}
            }
        }
        // MATRIX menu ▼ scrolls to the two items below the fold,
        // renumbered on a single line, 1:Ref 2:Rref, the rest of
        // the menu blank below it (black-box round 8 lane C:
        // ▼ again stays, ▲ returns to the full menu, 1/2 insert
        // Ref(/Rref(, other digits are eaten).
        if kind == MenuKind::MatrixMenu && code == 54 {
            self.screen = Screen::Menu { title: "MATRIX".into(),
                items: vec!["1:Ref".into(), "2:Rref".into()],
                kind: MenuKind::MatrixMenu2 };
            return;
        }
        if kind == MenuKind::MatrixMenu2 && code == 39 { self.open_matrix_menu(); return; }
        if kind == MenuKind::MatrixDim && code == 54 { self.open_matrix_dim2(); return; }
        if kind == MenuKind::MatrixDim2 && code == 39 { self.open_matrix_dim(); return; }
        // SETUP second screen (Rdec/Freq) via ▼, back via ▲
        if kind == MenuKind::Setup && code == 54 { self.open_setup2(); return; }
        if kind == MenuKind::Setup2 && code == 39 { self.open_setup(); return; }
        // CONST/CONV: DEL clears a typed first digit, AC (above) cancels
        if (kind == MenuKind::Const || kind == MenuKind::Conv) && code == 50 {
            self.const_conv_first = None;
            let title = if kind == MenuKind::Const { "CONST" } else { "CONV" };
            self.screen = Screen::Menu { title: title.into(), items: vec!["Number 01~40?".into()], kind };
            return;
        }
        let digit = match code { 0=>1,16=>2,32=>3,1=>4,17=>5,33=>6,2=>7,18=>8,34=>9,100=>0, _=>return };
        if kind == MenuKind::Const || kind == MenuKind::Conv {
            self.const_conv_digit(kind, digit);
            return;
        }
        // MODE 0 (either menu page) opens the authenticity QR/ID
        // screen, as on the device (black-box; this was the old
        // "MODE 0 garbled screen" residual, diff 1272).
        if digit == 0 && matches!(kind, MenuKind::Mode | MenuKind::Mode2) {
            self.screen = Screen::QrCheck { page2: kind == MenuKind::Mode2 };
            return;
        }
        // A digit with no item on this menu page is eaten and the
        // menu stays (recorded: MODE 9, DIST page-1 5-7, page-2 4+).
        let valid = match kind {
            MenuKind::Mode | MenuKind::Setup | MenuKind::Setup2 => (1..=8).contains(&digit),
            MenuKind::Mode2 | MenuKind::DistType2 => (1..=3).contains(&digit),
            MenuKind::DistType | MenuKind::IneqRel | MenuKind::EqnType => (1..=4).contains(&digit),
            MenuKind::MatrixMenu => (1..=8).contains(&digit),
            MenuKind::MatrixMenu2 | MenuKind::MatrixMenuEditor | MenuKind::VectorMenuEditor => (1..=2).contains(&digit),
            MenuKind::VectorMenu => (1..=7).contains(&digit),
            MenuKind::MatrixDimWhich | MenuKind::MatrixDataWhich
            | MenuKind::VectorDimWhich | MenuKind::VectorDataWhich => (1..=3).contains(&digit),
            MenuKind::VectorDim => (1..=2).contains(&digit),
            MenuKind::DistListVar => (1..=2).contains(&digit),
            MenuKind::IneqDegree | MenuKind::SetupDisplay | MenuKind::SetupNorm | MenuKind::SetupRdec
            | MenuKind::SetupTable | MenuKind::SetupCmplx | MenuKind::SetupFreq
            | MenuKind::SetupDisp => (1..=2).contains(&digit),
            MenuKind::VerifyOp | MenuKind::Hyp | MenuKind::BaseWhich => (1..=6).contains(&digit),
            MenuKind::BaseOp => (1..=4).contains(&digit),
            MenuKind::CmplxMenu => (1..=4).contains(&digit),
            MenuKind::MatrixDim => (1..=6).contains(&digit),
            MenuKind::MatrixDim2 => (1..=3).contains(&digit),
            MenuKind::Clr | MenuKind::Drg => (1..=3).contains(&digit),
            MenuKind::StatType => (1..=8).contains(&digit),
            MenuKind::StatMenu => (1..=6).contains(&digit),
            MenuKind::StatMenuEditor => (1..=3).contains(&digit),
            MenuKind::DistStatMenu => digit >= 1 && digit as usize <= count,
            MenuKind::StatEdit => (1..=2).contains(&digit),
            MenuKind::StatSum => digit <= if self.stat_kind.is_paired() { 8 } else { 2 },
            MenuKind::StatVar => digit <= if self.stat_kind.is_paired() { 7 } else { 4 },
            MenuKind::StatReg => digit <= if self.stat_kind == StatType::Quadratic { 6 } else { 5 },
            MenuKind::StatMinMax => digit <= if self.stat_kind.is_paired() { 4 } else { 5 },
            MenuKind::StatDistr => (1..=4).contains(&digit),
            _ => true,
        };
        if !valid { return; }
        if kind == MenuKind::Hyp {
            let token = ["sinh(", "cosh(", "tanh(", "sinh⁻¹(", "cosh⁻¹(", "tanh⁻¹("]
                [(digit - 1) as usize];
            match self.menu_return.take().map(|s| *s) {
                Some(Screen::Prompt { label, mut input, kind }) => {
                    input.push_str(token);
                    self.screen = Screen::Prompt { label, input, kind };
                }
                Some(Screen::Editor(editor)) => {
                    self.editor_input.push_str(token);
                    self.screen = Screen::Editor(editor);
                }
                Some(Screen::StatEditor) => {
                    self.stat_insert(token);
                    self.screen = Screen::StatEditor;
                }
                Some(Screen::EqnEditor) => {
                    self.eqn_input.push_str(token);
                    self.eqn_armed = false;
                    self.screen = Screen::EqnEditor;
                }
                Some(Screen::IneqEditor) => {
                    self.ineq_input.push_str(token);
                    self.ineq_armed = false;
                    self.screen = Screen::IneqEditor;
                }
                _ => {
                    self.screen = Screen::Expr;
                    self.insert(token);
                }
            }
            return;
        }
        self.screen = Screen::Expr;
        match kind {
            MenuKind::Mode => {
                let mode = match digit { 1=>Mode::Comp,2=>Mode::Cmplx,3=>Mode::Stat,4=>Mode::BaseN,5=>Mode::Eqn,6=>Mode::Matrix,7=>Mode::Table,8=>Mode::Vector, _=>return };
                self.set_mode(mode);
            }
            MenuKind::Setup => match digit {
                // Switching Natural/Linear display in TABLE mode
                // deletes the entered table function(s).
                // 1:MthIO opens the Result Format? submenu
                // (1:MathO 2:LineO) on the device; 2:LineIO
                // selects directly (black-box ROM sequences).
                // LineO keeps MathIO entry and the MathIO
                // indicator, with decimal results except
                // fraction-template results, which stay exact.
                1 => self.screen = Screen::Menu { title: "Result Format?".into(), items: vec!["1:MathO".into(), "2:LineO".into()], kind: MenuKind::SetupDisplay },
                2 => { if self.mode == Mode::Table && self.math_io { self.table_func.clear(); self.table_func_g.clear(); } self.math_io = false; self.line_output = true; self.exited.clear();
                    // Selecting LineIO clears the entry/result and
                    // the bottom line reads 0 (black-box), unlike
                    // switching back to MathIO, which keeps them.
                    if matches!(self.mode, Mode::Comp | Mode::Cmplx) {
                        self.expr.clear(); self.cursor = 0;
                        self.clear_result(); self.hist_pos = None;
                        self.ans_bottom = false;
                    } }
                3 => self.angle = Angle::Deg,
                4 => self.angle = Angle::Rad,
                5 => self.angle = Angle::Gra,
                6 => self.screen = Screen::Menu { title: "Fix 0~9?".into(), items: vec![], kind: MenuKind::SetupFix },
                7 => self.screen = Screen::Menu { title: "Sci 0~9?".into(), items: vec![], kind: MenuKind::SetupSci },
                8 => self.screen = Screen::Menu { title: "Norm 1~2?".into(), items: vec![], kind: MenuKind::SetupNorm },
                _ => {}
            },
            MenuKind::Setup2 => match digit {
                1 => self.mixed = true,
                2 => self.mixed = false,
                3 => self.screen = Screen::Menu { title: "Complex Result?".into(), items: vec!["1:a+b\u{E011}".into(), "2:r∠θ".into()], kind: MenuKind::SetupCmplx },
                4 => self.screen = Screen::Menu { title: "Frequency?".into(), items: vec!["1:ON".into(), "2:OFF".into()], kind: MenuKind::SetupFreq },
                5 => self.screen = Screen::Menu { title: "Select Type?".into(), items: vec!["1:f(x)".into(), "2:f(x),g(x)".into()], kind: MenuKind::SetupTable },
                6 => self.screen = Screen::Menu { title: "Recur Decimal?".into(), items: vec!["1:ON".into(), "2:OFF".into()], kind: MenuKind::SetupRdec },
                7 => self.screen = Screen::Menu { title: "Decimal Point?".into(), items: vec!["1:Dot".into(), "2:Comma".into()], kind: MenuKind::SetupDisp },
                8 => self.screen = Screen::Contrast,
                _ => {}
            },
            MenuKind::SetupDisplay => match digit {
                1 => { if self.mode == Mode::Table && !self.math_io { self.table_func.clear(); self.table_func_g.clear(); } self.math_io = true; self.line_output = false; self.overwrite = false; }
                2 => { self.math_io = true; self.line_output = true; self.overwrite = false; }
                _ => {}
            },
            MenuKind::SetupFreq => {
                // Changing the Stat Format (FREQ column on/off)
                // deletes the editor data, per the manual.
                let on = digit == 1;
                if on != self.stat_freq {
                    self.stat_freq = on;
                    self.stat_clear_data();
                }
            }
            MenuKind::SetupDisp => { self.disp_comma = digit == 2; }
            MenuKind::Hyp => unreachable!("handled above"),
            MenuKind::SetupTable => match digit {
                1 => self.table_two = false,
                2 => self.table_two = true,
                _ => {}
            },
            MenuKind::SetupFix => { self.fix = Some(digit); self.sci = None; self.reset_result_form(); }
            MenuKind::SetupSci => {
                // Sci digit counts significant figures (Sci3
                // 12345 is 1.23×10^4; Sci0 is 10 figures).
                self.sci = Some(if digit == 0 { 9 } else { digit - 1 });
                self.fix = None;
                self.reset_result_form();
            }
            MenuKind::SetupNorm => { self.fix = None; self.sci = None; self.norm2 = digit == 2; self.reset_result_form(); }
            MenuKind::Drg => {
                // SHIFT+Ans is a conversion suffix on the value just
                // entered, not a change of the angle unit setting.
                self.insert(match digit { 1 => "°", 2 => "ʳ", _ => "ᵍ" });
            }
            MenuKind::Clr => {
                // Every CLR choice asks first; = confirms (see
                // Screen::Confirm), AC cancels.
                self.screen = Screen::Confirm { action: digit as u8, done: false };
                return;
            }
            MenuKind::Const | MenuKind::Conv => unreachable!("handled above"),
            MenuKind::SetupCmplx => {
                match digit { 1 => self.cmplx_polar = false, 2 => self.cmplx_polar = true, _ => {} }
                // A result already on display follows the new format
                // unless a conversion command fixed its form.
                if self.result.is_some()
                    && split_conversion(&self.last_expr).1.is_none() {
                    self.result_polar = Some(self.polar_for_expr(&self.last_expr.clone()));
                    self.refresh_exact();
                    if self.result_exact.is_some() && self.math_io {
                        self.form = ResultForm::Exact;
                    }
                }
            }
            MenuKind::CmplxMenu => match digit {
                1 => self.insert("arg("),
                2 => self.insert("Conjg("),
                3 => self.insert_conversion("▶r∠θ"),
                4 => self.insert_conversion("▶a+bi"),
                _ => {}
            },
            MenuKind::SetupRdec => match digit {
                1 => self.rdec = true,
                2 => {
                    self.rdec = false;
                    if self.form == ResultForm::Recurring { self.form = ResultForm::Decimal; }
                }
                _ => {}
            },
            MenuKind::StatType => {
                match StatType::from_digit(digit) {
                    Some(kind) => {
                        if self.stat_fresh_type {
                            // MODE entry: data already deleted.
                            self.stat_fresh_type = false;
                            self.stat_kind = kind;
                            self.open_stat_editor_top();
                        } else if kind.is_paired() != self.stat_kind.is_paired() {
                            // Single<->paired via Type asks
                            // Clear Memory? first (black-box):
                            // [=] deletes the data and switches,
                            // [AC] keeps type, data and cursor.
                            self.pending_stat_type = Some(kind);
                            self.menu_return = None;
                            self.screen = Screen::Confirm { action: 4, done: false };
                        } else {
                            self.stat_kind = kind;
                            self.open_stat_editor_top();
                        }
                    }
                    None => self.open_stat_type_menu(),
                }
            }
            MenuKind::StatMenu => {
                // Calculation-screen numbering, as recorded:
                // 3:Sum 4:Var, then 5:Reg (paired only), Distr,
                // MinMax. 2:Data re-enters the editor intact.
                let paired = self.stat_kind.is_paired();
                match digit {
                    1 => self.open_stat_type_menu(),
                    2 => self.open_stat_editor_top(),
                    3 => self.open_stat_submenu("Sum"),
                    4 => self.open_stat_submenu("Var"),
                    5 if paired => self.open_stat_submenu("Reg"),
                    5 => self.open_stat_submenu("Distr"),
                    6 => self.open_stat_submenu("MinMax"),
                    _ => {}
                }
            }
            MenuKind::StatMenuEditor => {
                // Editor menu, as recorded: 1:Type 2:Data 3:Edit
                // only; anything else cancels back to the grid.
                match digit {
                    1 => self.open_stat_type_menu(),
                    2 => self.open_stat_editor_top(),
                    3 => {
                        self.screen = Screen::Menu {
                            title: "Edit".into(),
                            items: vec!["1:Ins".into(), "2:Del-A".into()],
                            kind: MenuKind::StatEdit,
                        };
                    }
                    _ => self.open_stat_editor(),
                }
            }
            MenuKind::StatEdit if self.mode == Mode::Dist => match digit {
                1 => {
                    let pos = self.dist_list_pos.min(self.dist_list.len());
                    self.dist_list.insert(pos, Some(0.0));
                    self.dist_return = 0;
                    self.screen = Screen::DistListEditor;
                }
                2 => {
                    self.dist_list.clear(); self.dist_list_results.clear();
                    self.dist_list_pos = 0; self.dist_list_scroll = 0;
                    self.dist_return = 0;
                    self.screen = Screen::DistListEditor;
                }
                _ => { self.screen = Screen::DistListEditor; }
            },
            MenuKind::StatEdit => match digit {
                1 => {
                    // Ins: a new line at the cursor, lines below
                    // shift down. At the line limit there is no
                    // line to insert into.
                    if self.stat_cells.len() >= self.stat_limit() {
                        self.stat_return_editor = true;
                        self.screen = Screen::Error("Insufficient MEM".into());
                    } else {
                        let row = self.stat_cursor.0.min(self.stat_cells.len());
                        let line = [
                            Some(0.0),
                            if self.stat_kind.is_paired() { Some(0.0) } else { None },
                            if self.stat_freq { Some(1.0) } else { None },
                        ];
                        self.stat_cells.insert(row, line);
                        self.open_stat_editor();
                    }
                }
                // Del-A: delete all editor contents.
                2 => { self.stat_clear_data(); self.open_stat_editor(); }
                _ => self.open_stat_editor(),
            },
            MenuKind::StatSum => {
                let token = match digit {
                    1 => "Σx²", 2 => "Σx",
                    3 => "Σy²", 4 => "Σy", 5 => "Σxy",
                    6 => "Σx³", 7 => "Σx²y", 8 => "Σx⁴",
                    _ => return,
                };
                self.insert(token);
            }
            MenuKind::StatDistr => {
                let token = match digit {
                    1 => "P(", 2 => "Q(", 3 => "R(", 4 => "▶t",
                    _ => return,
                };
                self.insert(token);
            }
            MenuKind::StatVar => {
                let token = match digit {
                    1 => "n", 2 => "x\u{304}", 3 => "σx", 4 => "sx",
                    5 => "y\u{304}", 6 => "σy", 7 => "sy",
                    _ => return,
                };
                self.insert(token);
            }
            MenuKind::StatReg => {
                // A/B/C insert as RegA/RegB/RegC so they stay distinct
                // from variables A/B/C; ŷ/x̂ are postfix estimates and
                // apply to the value already typed (or Ans).
                let token = if self.stat_kind == StatType::Quadratic {
                    match digit {
                        1 => "RegA", 2 => "RegB", 3 => "RegC",
                        4 => "x\u{302}1", 5 => "x\u{302}2", 6 => "ŷ",
                        _ => return,
                    }
                } else {
                    match digit {
                        1 => "RegA", 2 => "RegB", 3 => "r",
                        4 => "x\u{302}", 5 => "ŷ",
                        _ => return,
                    }
                };
                self.insert(token);
            }
            MenuKind::StatMinMax => {
                let token = if self.stat_kind.is_paired() {
                    match digit {
                        1 => "minX", 2 => "maxX", 3 => "minY", 4 => "maxY",
                        _ => return,
                    }
                } else {
                    match digit {
                        1 => "minX", 2 => "maxX", 3 => "Q1", 4 => "med", 5 => "Q3",
                        _ => return,
                    }
                };
                self.insert(token);
            }
            MenuKind::EqnType => {
                self.eqn_kind = digit as usize;
                self.eqn_coeffs = vec![0.0; eqn_count(self.eqn_kind)];
                self.eqn_pos = 0;
                self.eqn_input.clear();
                self.eqn_armed = false;
                self.eqn_return_editor = false;
                self.screen = Screen::EqnEditor;
            }
            // SHIFT+4 MATRIX menu. A digit the menu does not offer
            // leaves the menu open (as the STAT type menu does),
            // rather than dropping to a blank expression.
            MenuKind::MatrixMenu2 => match digit {
                1 => self.insert("Ref("),
                2 => self.insert("Rref("),
                _ => self.open_matrix_menu(),
            },
            MenuKind::MatrixMenu | MenuKind::MatrixMenuEditor => match digit {
                1 => self.open_matrix_which(MenuKind::MatrixDimWhich),
                2 => self.open_matrix_which(MenuKind::MatrixDataWhich),
                3 => self.insert("MatA"),
                4 => self.insert("MatB"),
                5 => self.insert("MatC"),
                6 => self.insert("MatAns"),
                7 => self.insert("det("),
                8 => self.insert("Trn("),
                _ => self.open_matrix_menu(),
            },
            MenuKind::MatrixDimWhich | MenuKind::MatrixDataWhich => {
                if (1..=3).contains(&digit) {
                    self.mat_which = digit as usize - 1;
                    if kind == MenuKind::MatrixDataWhich
                        && !self.matrices[self.mat_which].is_empty() {
                        self.open_editor(EditorKind::Matrix);
                    } else {
                        // Dim, or Data on a matrix with no dimension
                        // yet (Data falls through to Dim).
                        self.open_matrix_dim();
                    }
                } else {
                    self.open_matrix_which(kind);
                }
            }
            MenuKind::MatrixDim | MenuKind::MatrixDim2 => {
                // Page 1 offers 3- and 2-row dimensions; the
                // scrolled page renumbers the 1-row dimensions
                // 1:1×3, 2:1×2, 3:1×1 (recorded matrix/074).
                let dims: &[(usize, usize)] = if kind == MenuKind::MatrixDim2 {
                    &[(1,3),(1,2),(1,1)]
                } else {
                    &[(3,3),(3,2),(3,1),(2,3),(2,2),(2,1)]
                };
                if (1..=dims.len() as i32).contains(&digit) {
                    let (rows, cols) = dims[digit as usize - 1];
                    // Re-dimensioning keeps the overlapping elements.
                    let old = std::mem::take(&mut self.matrices[self.mat_which]);
                    self.matrices[self.mat_which] = (0..rows).map(|r|
                        (0..cols).map(|c| old.get(r).and_then(|row| row.get(c)).copied().unwrap_or(0.0)).collect()
                    ).collect();
                    let old_exact = std::mem::take(&mut self.mat_exact[self.mat_which]);
                    self.mat_exact[self.mat_which] = (0..rows).map(|r|
                        (0..cols).map(|c| old_exact.get(r).and_then(|row| row.get(c)).cloned().flatten()).collect()
                    ).collect();
                    self.open_editor(EditorKind::Matrix);
                } else {
                    self.open_matrix_dim();
                }
            }
            // SHIFT+5 VECTOR menu: Dim/Data/VctA/B/C/VctAns/Dot,
            // exactly as on the device. There is no Angle item:
            // the manual builds the angle between vectors from
            // cos^-1(dot/(Abs·Abs)). Angle( remains evaluable as
            // a documented extension (see PARITY.md).
            MenuKind::VectorMenu | MenuKind::VectorMenuEditor => match digit {
                1 => self.open_vector_which(MenuKind::VectorDimWhich),
                2 => self.open_vector_which(MenuKind::VectorDataWhich),
                3 => self.insert("VctA"),
                4 => self.insert("VctB"),
                5 => self.insert("VctC"),
                6 => self.insert("VctAns"),
                7 => self.insert("·"),
                _ => self.open_vector_menu(),
            },
            MenuKind::VectorDimWhich | MenuKind::VectorDataWhich => {
                if (1..=3).contains(&digit) {
                    self.vec_which = digit as usize - 1;
                    if kind == MenuKind::VectorDataWhich
                        && !self.vectors[self.vec_which].is_empty() {
                        self.open_editor(EditorKind::Vector);
                    } else {
                        self.open_vector_dim();
                    }
                } else {
                    self.open_vector_which(kind);
                }
            }
            MenuKind::VectorDim => {
                match digit {
                    1 | 2 => {
                        let dim = if digit == 1 { 3 } else { 2 };
                        // Re-dimensioning keeps the overlapping
                        // components (2 -> 3 pads with 0).
                        let old = std::mem::take(&mut self.vectors[self.vec_which]);
                        self.vectors[self.vec_which] = (0..dim)
                            .map(|i| old.get(i).copied().unwrap_or(0.0)).collect();
                        let old_exact = std::mem::take(&mut self.vec_exact[self.vec_which]);
                        self.vec_exact[self.vec_which] = (0..dim)
                            .map(|i| old_exact.get(i).cloned().flatten()).collect();
                        self.open_editor(EditorKind::Vector);
                    }
                    _ => self.open_vector_dim(),
                }
            }
            MenuKind::BaseWhich => {
                // SHIFT+3 BASE menu page 1 (recorded): the logical
                // operators. Base switching itself is the direct
                // x²/x^/log/ln keys, not this menu.
                let text = match digit {
                    1 => "and", 2 => "or", 3 => "xor",
                    4 => "xnor", 5 => "Not(", _ => "Neg(",
                };
                self.insert(text);
            }
            MenuKind::Mode2 => {
                let mode = match digit { 1=>Mode::Ineq, 2=>Mode::Verify, _=>Mode::Dist };
                self.set_mode(mode);
            }
            MenuKind::IneqDegree => {
                self.ineq_degree = digit as usize + 1;
                // Relation menu: the full formula per row, as
                // recorded (1:aX²+bX+c>0 ... 4:aX²+bX+c≤0).
                let base = ineq_formula(self.ineq_degree, None);
                let items = [">0", "<0", "≥0", "≤0"].iter().enumerate()
                    .map(|(i, rel)| format!("{}:{base}{rel}", i + 1)).collect();
                self.screen = Screen::Menu { title: base, items, kind: MenuKind::IneqRel };
            }
            MenuKind::IneqRel => {
                if let Some(rel) = Rel::from_digit(digit) {
                    self.ineq_rel = rel;
                    self.ineq_coeffs = vec![0.0; self.ineq_degree + 1];
                    self.ineq_pos = 0;
                    self.ineq_input.clear();
                    self.ineq_armed = false;
                    self.screen = Screen::IneqEditor;
                }
            }
            MenuKind::DistType | MenuKind::DistType2 => {
                // Page 2 renumbers: 1/2/3 are kinds 5/6/7.
                let kind = if kind == MenuKind::DistType2 { digit as usize + 4 } else { digit as usize };
                if kind != self.dist_kind {
                    self.dist_kind = kind;
                    self.dist_vals = dist_defaults(kind);
                    self.dist_list_results.clear();
                }
                if kind >= 4 {
                    // Binomial/Poisson ask List or Var first
                    // (recorded); Normal/Inverse go straight to
                    // their parameter prompts.
                    self.open_dist_list_var();
                } else {
                    self.dist_list_mode = false;
                    self.open_dist_prompt(0);
                }
            }
            MenuKind::DistListVar => {
                if digit == 1 {
                    self.open_dist_list_editor();
                } else {
                    self.dist_list_mode = false;
                    self.open_dist_prompt(0);
                }
            }
            MenuKind::DistStatMenu => {
                // SHIFT+1 in DIST: the list menu is 1:Type
                // 2:Edit, and Edit opens the Ins/Del-A submenu;
                // a parameter prompt or a result offers 1:Type
                // alone (black-box menu faces).
                match digit {
                    1 => { self.dist_return = 0; self.open_dist_menu(false); }
                    _ => {
                        self.screen = Screen::Menu { title: "Edit".into(),
                            items: vec!["1:Ins".into(), "2:Del-A".into()],
                            kind: MenuKind::StatEdit };
                    }
                }
            }
            MenuKind::VerifyOp => {
                let text = match digit {
                    1 => "=", 2 => "≠", 3 => ">", 4 => "<", 5 => "≥", 6 => "≤",
                    _ => return,
                };
                self.insert(text);
            }
            MenuKind::BaseOp => {
                // Second BASE page: d/h/b/o literal prefixes.
                let text = match digit { 1 => "d", 2 => "h", 3 => "b", _ => "o" };
                self.base_prefix = true;
                self.insert(text);
            }
        }
        // A SETUP choice made from TABLE mode (the manual's
        // MODE 7, SHIFT+MODE, TABLE, f(x),g(x) sequence) returns to
        // the f(X)= prompt instead of a blank expression.
        if self.mode == Mode::Table
            && matches!(kind, MenuKind::Setup | MenuKind::Setup2 | MenuKind::SetupTable
                | MenuKind::SetupRdec | MenuKind::SetupFix | MenuKind::SetupSci | MenuKind::SetupNorm
                | MenuKind::SetupCmplx | MenuKind::SetupFreq | MenuKind::SetupDisp | MenuKind::SetupDisplay)
            && matches!(self.screen, Screen::Expr)
        {
            self.open_table_func();
        }
        // A SETUP choice made from an editor (STAT grid or
        // MATRIX/VECTOR grid) returns to that editor once a choice
        // lands back on the expression screen.
        if matches!(kind, MenuKind::Setup | MenuKind::Setup2 | MenuKind::SetupTable
                | MenuKind::SetupRdec | MenuKind::SetupFix | MenuKind::SetupSci | MenuKind::SetupNorm
                | MenuKind::SetupCmplx | MenuKind::SetupFreq | MenuKind::SetupDisp | MenuKind::SetupDisplay)
            && matches!(self.screen, Screen::Expr)
        {
            if self.eqn_return_editor && self.mode == Mode::Eqn {
                self.eqn_return_editor = false;
                self.screen = Screen::EqnEditor;
            } else if self.stat_return_editor && self.mode == Mode::Stat {
                self.open_stat_editor();
            } else if self.dist_return == 1 {
                self.dist_return = 0;
                self.screen = Screen::DistListEditor;
            } else if self.dist_return == 2 {
                self.dist_return = 0;
                // Recompute DIST result line under new Fix/Sci.
                if matches!(self.menu_return.as_deref(), Some(Screen::List { .. }))
                    && matches!(self.result, Some(Value::Scalar(_))) {
                    let c = match self.result { Some(Value::Scalar(c)) => c, _ => unreachable!() };
                    let line = format_value(c.re, self.fix, self.sci, self.norm2, self.eng);
                    self.screen = Screen::List { title: dist_title(self.dist_kind).into(), lines: vec![line], scroll: 0 };
                    self.menu_return = None;
                } else {
                    self.screen = self.menu_return.take().map(|s| *s).unwrap_or(Screen::Expr);
                }
            } else if let Some(editor) = self.return_editor.take() {
                self.screen = Screen::Editor(editor);
            }
        }
    }

    /// DEL in a typed input (prompt or editor cell) removes a whole
    /// typed token (`sin(`, `Ans`, `×10^`), not just its last
    /// character.
    /// Byte length of the token ending at the end of `s` (0 if
    /// empty), for TABLE prompt cursor movement / DEL.
    fn token_len_before(s: &str) -> usize {
        Self::MOVE_TOKENS.iter().chain(Self::DELETE_TOKENS)
            .filter(|t| s.ends_with(**t))
            .map(|t| t.len())
            .max()
            .unwrap_or_else(|| s.chars().last().map_or(0, |c| c.len_utf8()))
    }
    fn token_len_after(s: &str) -> usize {
        Self::MOVE_TOKENS.iter()
            .filter(|t| s.starts_with(**t))
            .map(|t| t.len())
            .max()
            .unwrap_or_else(|| s.chars().next().map_or(0, |c| c.len_utf8()))
    }
    fn delete_last_token(input: &mut String) {
        let cut = Self::MOVE_TOKENS.iter().chain(Self::DELETE_TOKENS)
            .filter(|t| input.ends_with(**t))
            .map(|t| t.len())
            .max()
            .unwrap_or_else(|| input.chars().last().map_or(0, |c| c.len_utf8()));
        let keep = input.len().saturating_sub(cut);
        input.truncate(keep);
    }
    /// Append typed text to a prompt/editor input, applying the
    fn append_input_text(input: &mut String, text: &str) {
        input.push_str(text);
    }
    // ── MATRIX / VECTOR grid editor ────────────────────────────
    // Manual flow: MODE 6/8 (or SHIFT+4/5 Dim/Data) selects
    // MatA/B/C (up to 3×3) or VctA/B/C (2- or 3-dimensional),
    // then the editor shows the whole grid with one highlighted
    // cursor cell. Typing an expression and pressing = registers
    // it and moves to the next cell (staying on the last cell,
    // and in the editor, until AC); the arrow keys
    // move the cursor cell; AC exits to a blank calculation
    // screen (Ans on the result line), from where the stored
    // matrix/vector is recalled by name (MatA×..., det(MatA)).
    /// Typed-input text cursor (EQN/INEQ/MATRIX/VECTOR editors):
    /// while an expression is being typed the arrows edit it
    /// (◀/▶ token-wise, ▲ to the start, ▼ to the end) instead of
    /// committing and moving cells (black-box: `12 ◀ 9` inserts,
    /// `12 ▶` stays, `√(4 ▶ 9 =` is √(49)). MAX = end.
    fn input_cursor(input: &str, cursor: usize) -> usize {
        cursor.min(input.len())
    }
    fn input_insert(input: &mut String, cursor: &mut usize, text: &str) {
        let cur = Self::input_cursor(input, *cursor);
        input.insert_str(cur, text);
        *cursor = cur + text.len();
        if *cursor >= input.len() { *cursor = usize::MAX; }
    }
    fn input_delete_before(input: &mut String, cursor: &mut usize) {
        let cur = Self::input_cursor(input, *cursor);
        if cur == 0 { return; }
        let len = Self::token_len_before(&input[..cur]);
        input.drain(cur - len..cur);
        *cursor = cur - len;
    }
    fn input_move(input: &mut String, cursor: &mut usize, code: u32) {
        let cur = Self::input_cursor(input, *cursor);
        *cursor = match code {
            38 => cur.saturating_sub(Self::token_len_before(&input[..cur])),
            55 => (cur + Self::token_len_after(&input[cur..])).min(input.len()),
            39 => 0,
            _ => usize::MAX,
        };
        if *cursor >= input.len() && code == 55 { *cursor = usize::MAX; }
    }
    /// Grid cursor movement: ◀/▶ in reading order, ▲/▼ in the
    /// same column clamped at the first/last row (black-box: ▼
    /// in a one-row grid stays, it does not jump to the last
    /// cell).
    fn grid_move(pos: usize, rows: usize, cols: usize, code: u32) -> usize {
        if rows == 0 || cols == 0 { return 0; }
        let pos = pos.min(rows * cols - 1);
        let (row, col) = (pos / cols, pos % cols);
        match code {
            38 => pos.saturating_sub(1),
            55 => (pos + 1).min(rows * cols - 1),
            39 => row.saturating_sub(1) * cols + col,
            _ => (row + 1).min(rows - 1) * cols + col,
        }
    }
    /// Exact form of a typed cell expression, when its origin is
    /// exact (fraction/root/pi/trig/log/power): a plain decimal
    /// entry stays decimal on the bottom line.
    fn exact_of_input(&self, input: &str) -> Option<Exact> {
        if !input.contains(['/', '√', 'π', '^'])
            && !["sin(", "cos(", "tan(", "log(", "ln(", "Abs("]
                .iter().any(|t| input.contains(t)) {
            return None;
        }
        let exact = evaluate_exact_complex(input, self.angle)?;
        if exact.im.is_zero() { Some(exact.re) } else { None }
    }
    fn open_matrix_menu(&mut self) {
        self.screen = Screen::Menu { title: "MATRIX".into(), items: vec!["1:Dim".into(),"2:Data".into(),"3:MatA".into(),"4:MatB".into(),"5:MatC".into(),"6:MatAns".into(),"7:det".into(),"8:Trn".into()], kind: MenuKind::MatrixMenu };
    }
    fn open_vector_menu(&mut self) {
        self.screen = Screen::Menu { title: "VECTOR".into(), items: vec!["1:Dim".into(),"2:Data".into(),"3:VctA".into(),"4:VctB".into(),"5:VctC".into(),"6:VctAns".into(),"7:Dot".into()], kind: MenuKind::VectorMenu };
    }
    fn open_matrix_which(&mut self, kind: MenuKind) {
        self.screen = Screen::Menu { title: "Matrix?".into(), items: vec!["1:MatA".into(),"2:MatB".into(),"3:MatC".into()], kind };
    }
    fn open_vector_which(&mut self, kind: MenuKind) {
        self.screen = Screen::Menu { title: "Vector?".into(), items: vec!["1:VctA".into(),"2:VctB".into(),"3:VctC".into()], kind };
    }
    fn open_matrix_dim(&mut self) {
        self.screen = Screen::Menu {
            title: format!("Mat{}(m×n) m×n?", ['A', 'B', 'C'][self.mat_which]),
            items: vec!["1:3×3".into(),"2:3×2".into(),"3:3×1".into(),
                        "4:2×3".into(),"5:2×2".into(),"6:2×1".into()],
            kind: MenuKind::MatrixDim,
        };
    }
    /// Dimension menu scrolled down (▼): the 1-row dimensions,
    /// renumbered 1:1×3, 2:1×2, 3:1×1 (recorded matrix/074).
    fn open_matrix_dim2(&mut self) {
        self.screen = Screen::Menu {
            title: format!("Mat{}(m×n) m×n?", ['A', 'B', 'C'][self.mat_which]),
            items: vec!["1:1×3".into(),"2:1×2".into(),"3:1×1".into()],
            kind: MenuKind::MatrixDim2,
        };
    }
    fn open_vector_dim(&mut self) {
        self.screen = Screen::Menu { title: format!("Vct{}(n) n?", ['A', 'B', 'C'][self.vec_which]), items: vec!["1:3".into(),"2:2".into()], kind: MenuKind::VectorDim };
    }
    /// Enter the editor at the first cell (Dim/Data selection).
    fn open_editor(&mut self, kind: EditorKind) {
        match kind {
            EditorKind::Matrix => self.mat_pos = 0,
            EditorKind::Vector => self.vec_pos = 0,
        }
        self.editor_input.clear();
        self.return_editor = None;
        self.screen = Screen::Editor(kind);
    }
    fn editor_name(&self, kind: EditorKind) -> &'static str {
        match kind {
            EditorKind::Matrix => ["MatA", "MatB", "MatC"][self.mat_which],
            EditorKind::Vector => ["VctA", "VctB", "VctC"][self.vec_which],
        }
    }
    fn editor_value(&self, kind: EditorKind) -> Value {
        match kind {
            EditorKind::Matrix => Value::Matrix(self.matrices[self.mat_which].clone()),
            EditorKind::Vector => Value::Vector(self.vectors[self.vec_which].clone()),
        }
    }
    /// (rows, cols) of a MATRIX/VECTOR result grid, if one is
    /// on display; a vector result is one row.
    fn result_grid_dims(&self) -> Option<(usize, usize)> {
        match &self.result {
            Some(Value::Matrix(m)) if !m.is_empty() => {
                Some((m.len(), m[0].len()))
            }
            Some(Value::Vector(v)) if !v.is_empty() => Some((1, v.len())),
            _ => None,
        }
    }
    /// (rows, cols) of the grid; a vector is one column.
    fn editor_dims(&self, kind: EditorKind) -> (usize, usize) {
        match kind {
            EditorKind::Matrix => {
                let m = &self.matrices[self.mat_which];
                (m.len(), m.first().map_or(0, |r| r.len()))
            }
            EditorKind::Vector => (self.vectors[self.vec_which].len(), 1),
        }
    }
    fn editor_pos(&self, kind: EditorKind) -> usize {
        match kind {
            EditorKind::Matrix => self.mat_pos,
            EditorKind::Vector => self.vec_pos,
        }
    }
    fn set_editor_pos(&mut self, kind: EditorKind, pos: usize) {
        match kind {
            EditorKind::Matrix => self.mat_pos = pos,
            EditorKind::Vector => self.vec_pos = pos,
        }
    }
    fn editor_cell(&self, kind: EditorKind, pos: usize) -> f64 {
        let (_, cols) = self.editor_dims(kind);
        match kind {
            EditorKind::Matrix => self.matrices[self.mat_which][pos / cols.max(1)][pos % cols.max(1)],
            EditorKind::Vector => self.vectors[self.vec_which][pos],
        }
    }
    fn set_editor_cell(&mut self, kind: EditorKind, pos: usize, value: f64) {
        let (_, cols) = self.editor_dims(kind);
        match kind {
            EditorKind::Matrix => {
                self.matrices[self.mat_which][pos / cols.max(1)][pos % cols.max(1)] = value;
            }
            EditorKind::Vector => self.vectors[self.vec_which][pos] = value,
        }
    }
    fn editor_exact(&self, kind: EditorKind, pos: usize) -> Option<Exact> {
        match kind {
            EditorKind::Matrix => {
                let (_, cols) = self.editor_dims(kind);
                self.mat_exact[self.mat_which].get(pos / cols.max(1))
                    .and_then(|r| r.get(pos % cols.max(1))).cloned().flatten()
            }
            EditorKind::Vector => self.vec_exact[self.vec_which].get(pos).cloned().flatten(),
        }
    }
    fn set_editor_exact(&mut self, kind: EditorKind, pos: usize, value: Option<Exact>) {
        match kind {
            EditorKind::Matrix => {
                let (rows, cols) = self.editor_dims(kind);
                if self.mat_exact[self.mat_which].len() != rows
                    || self.mat_exact[self.mat_which].iter().any(|r| r.len() != cols) {
                    self.mat_exact[self.mat_which] =
                        vec![vec![None; cols]; rows];
                }
                if cols > 0 && pos < rows * cols {
                    self.mat_exact[self.mat_which][pos / cols][pos % cols] = value;
                }
            }
            EditorKind::Vector => {
                let len = self.vectors[self.vec_which].len();
                if self.vec_exact[self.vec_which].len() != len {
                    self.vec_exact[self.vec_which] = vec![None; len];
                }
                if pos < len { self.vec_exact[self.vec_which][pos] = value; }
            }
        }
    }
    /// Bottom-line text for a selected element: exact form when
    /// the element's origin was exact and no Fix/Sci is forcing
    /// a decimal face, else the full-precision decimal.
    fn element_text(&self, value: f64, exact: Option<&Exact>) -> String {
        if self.eng.is_some() {
            return format_value(value, self.fix, self.sci, self.norm2, self.eng);
        }
        if self.fix.is_none() && self.sci.is_none() {
            if let Some(text) = exact.and_then(|e| e.display(self.mixed)) {
                return text;
            }
        }
        format_value(value, self.fix, self.sci, self.norm2, None)
    }
    /// Register the typed cell expression. An empty input keeps
    /// the element already there. Elements are real only: a
    /// complex or non-finite result is a Math ERROR, shown on the
    /// error screen with a return path into this editor. Returns
    /// false when the error screen is up (input kept for Goto).
    fn commit_editor(&mut self, kind: EditorKind) -> bool {
        if self.editor_input.is_empty() { return true; }
        let input = self.editor_input.clone();
        match self.evaluate(&input) {
            Ok(v) if v.im.abs() <= 1e-12 && v.re.is_finite() => {
                let pos = self.editor_pos(kind);
                self.set_editor_cell(kind, pos, v.re);
                let exact = self.exact_of_input(&input);
                self.set_editor_exact(kind, pos, exact);
                self.editor_input.clear();
                self.editor_cursor = usize::MAX;
                true
            }
            Ok(_) => {
                self.return_editor = Some(kind);
                self.screen = Screen::Error("Math ERROR".into());
                false
            }
            Err(e) => {
                self.return_editor = Some(kind);
                self.screen = Screen::Error(e);
                false
            }
        }
    }
    /// AC in the editor: leave for the calculation screen. The
    /// recorded frame is a blank expression with the cursor and
    /// Ans (untouched by element entry, so 0 on a fresh
    /// calculator) on the result line; the stored matrix/vector
    /// is recalled by name (MatA=, det(MatA), ...), not
    /// continued implicitly. An uncommitted edit is discarded.
    fn exit_editor(&mut self, _kind: EditorKind) {
        self.editor_input.clear();
        self.return_editor = None;
        self.expr.clear();
        self.cursor = 0;
        self.exited.clear();
        self.result = Some(Value::Scalar(self.ans));
        self.result_prefix = "Ans".into();
        self.result_exact = None;
        self.result_rat = None;
        self.result_polar = None;
        self.fact_text = None;
        self.form = ResultForm::Decimal;
        self.last_expr.clear();
        self.screen = Screen::Expr;
    }
    fn editor_press(&mut self, kind: EditorKind, code: u32) {
        if code == 7 { self.shift = !self.shift; self.alpha = false; return; }
        if code == 23 { self.alpha = !self.alpha; self.shift = false; return; }
        let shift = self.shift;
        let alpha = self.alpha;
        self.shift = false; self.alpha = false;
        // SHIFT+7/8/9 open CONST/CONV/CLR from the editor too;
        // other SHIFT+digit keys are eaten (the matching
        // MATRIX/VECTOR menu below is Dim/Data only from here).
        if shift && matches!(code, 2 | 18 | 34) {
            self.return_editor = Some(kind);
            self.menu_return = Some(Box::new(self.screen.clone()));
            match code {
                2 => { self.const_conv_first = None;
                    self.screen = Screen::Menu { title: "CONST".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Const }; }
                18 => { self.const_conv_first = None;
                    self.screen = Screen::Menu { title: "CONV".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Conv }; }
                _ => { self.screen = Screen::Menu { title: "Clear?".into(), items: vec!["1:Setup".into(), "2:Memory".into(), "3:All".into()], kind: MenuKind::Clr }; }
            }
            return;
        }
        if shift && matches!(code, 0 | 16 | 32 | 33)
            || shift && code == 1 && kind != EditorKind::Matrix
            || shift && code == 17 && kind != EditorKind::Vector {
            return;
        }
        match code {
            66 => {
                // AC with an uncommitted cell edit clears the
                // edit and stays in the grid; AC on a clean grid
                // exits (black-box matrix/vector entry).
                if self.editor_input.is_empty() {
                    self.exit_editor(kind);
                } else {
                    self.editor_input.clear();
                    self.editor_cursor = usize::MAX;
                }
            }
            71 => {
                // MODE / SETUP from the editor: cancelling the
                // menu returns to the grid (black-box).
                self.return_editor = Some(kind);
                if shift { self.open_setup(); } else { self.open_mode_menu(); }
            }
            // SHIFT+4 / SHIFT+5 from the editor: Dim/Data only
            // (black-box menu face), AC cancels back to the grid.
            1 if shift => {
                self.return_editor = Some(kind);
                self.screen = Screen::Menu { title: "MATRIX".into(),
                    items: vec!["1:Dim".into(), "2:Data".into()],
                    kind: MenuKind::MatrixMenuEditor };
            }
            17 if shift => {
                self.return_editor = Some(kind);
                self.screen = Screen::Menu { title: "VECTOR".into(),
                    items: vec!["1:Dim".into(), "2:Data".into()],
                    kind: MenuKind::VectorMenuEditor };
            }
            50 => {
                if shift {
                    // SHIFT+DEL (INS) has no editor meaning.
                } else if !self.editor_input.is_empty() {
                    let mut input = std::mem::take(&mut self.editor_input);
                    let mut cursor = self.editor_cursor;
                    Self::input_delete_before(&mut input, &mut cursor);
                    self.editor_input = input;
                    self.editor_cursor = cursor;
                } else {
                    let pos = self.editor_pos(kind);
                    self.set_editor_cell(kind, pos, 0.0);
                    self.set_editor_exact(kind, pos, None);
                }
            }
            38 | 55 | 39 | 54 => {
                if !self.editor_input.is_empty() {
                    let mut input = self.editor_input.clone();
                    let mut cursor = self.editor_cursor;
                    Self::input_move(&mut input, &mut cursor, code);
                    self.editor_input = input;
                    self.editor_cursor = cursor;
                } else {
                    let (rows, cols) = match kind {
                        EditorKind::Matrix => self.editor_dims(kind),
                        EditorKind::Vector => (1, self.vectors[self.vec_which].len()),
                    };
                    let pos = self.editor_pos(kind);
                    self.set_editor_pos(kind, Self::grid_move(pos, rows, cols, code));
                }
            }
            96 => {
                // = registers the cell and moves to the next one;
                // on the last cell the selection stays there.
                // With nothing typed, = is eaten (recorded).
                if self.editor_input.is_empty() { return; }
                if !self.commit_editor(kind) { return; }
                let (rows, cols) = self.editor_dims(kind);
                let total = rows * cols;
                if total > 0 {
                    let pos = self.editor_pos(kind);
                    self.set_editor_pos(kind, (pos + 1).min(total - 1));
                }
            }
            _ => {
                let text = self.prompt_key_text(code, shift, alpha);
                if !text.is_empty() {
                    let mut input = std::mem::take(&mut self.editor_input);
                    let mut cursor = self.editor_cursor;
                    Self::input_insert(&mut input, &mut cursor, text);
                    self.editor_input = input;
                    self.editor_cursor = cursor;
                }
            }
        }
    }
    /// Editor display: name line, then one bracketed row per grid
    /// row, columns aligned to a shared cell width. Returns the
    /// lines plus the cursor cell's (row, start char, width) so
    /// `render` can highlight exactly that cell. Stored elements
    /// use the grid's six-glyph cell format (`cell_format6`);
    /// `result_text` keeps full precision. The cursor cell shows
    /// the uncommitted input (its tail, so typing stays visible)
    /// instead of the stored element. A vector is one horizontal
    /// row of cells on the device, however many components it has.
    fn editor_layout(&self, kind: EditorKind) -> (Vec<String>, usize, usize, usize) {
        let (rows, cols) = match kind {
            EditorKind::Matrix => self.editor_dims(kind),
            EditorKind::Vector => (1, self.vectors[self.vec_which].len()),
        };
        let pos = self.editor_pos(kind);
        let mut cells: Vec<String> = (0..rows * cols)
            .map(|i| if i == pos && !self.editor_input.is_empty() {
                self.editor_input.clone()
            } else {
                cell_format6(self.editor_cell(kind, i))
            })
            .collect();
        // Six glyph positions per cell; the scientific form's
        // text spelling (1.2×10^6) is longer than its six
        // positions, so the char budget leaves room for it.
        let budget = 9;
        // Each column is as wide as its widest cell (the device
        // right-aligns in fixed columns; a shared width would pad
        // every column to the widest element in the grid).
        let widths: Vec<usize> = (0..cols).map(|col| {
            (0..rows).map(|r| cells[r * cols + col].chars().count())
                .max().unwrap_or(1).min(budget).max(1)
        }).collect();
        for (i, cell) in cells.iter_mut().enumerate() {
            let w = widths[i % cols.max(1)];
            *cell = fit_editor_cell(cell, w, i == pos && !self.editor_input.is_empty());
        }
        let mut lines = vec![self.editor_name(kind).to_string()];
        for r in 0..rows {
            lines.push(format!("[{}]", cells[r * cols..(r + 1) * cols].join(" ")));
        }
        let cursor_row = 1 + if cols == 0 { 0 } else { pos / cols };
        let (cursor_col, width) = if cols == 0 { (1, 1) } else {
            let col = pos % cols;
            (1 + widths[..col].iter().map(|w| w + 1).sum::<usize>(), widths[col])
        };
        (lines, cursor_row, cursor_col, width)
    }

    /// Expression vocabulary for prompt and STAT-cell input: a TABLE
    /// function may need X, a fraction, x³, π, Abs(, ...
    /// Keys with no text here (arrows, AC, M+, ...) insert nothing.
    fn prompt_key_text(&self, code: u32, shift: bool, alpha: bool) -> &'static str {
        if alpha {
            match code {
                51 => "X", 67 => "Y", 4 => "A", 20 => "B", 36 => "C",
                52 => "D", 68 => "E", 84 => "F", 98 => "e", 83 => "M",
                49 => "GCD(", 65 => "LCM(", 48 => "Int(", 64 => "Intg(",
                99 => "RanInt#(",
                21 if self.math_io => "\u{203e}",
                _ => "",
            }
        } else if shift {
            match code {
                // SHIFT+0 is Rnd( in a prompt too (a TABLE function
                // may use it; black-box generation, not Syntax).
                100 => "Rnd(", 0 => "1", 16 => "2", 32 => "3", 1 => "4",
                17 => "5", 33 => "6", 2 => "7", 18 => "8", 34 => "9",
                99 => "Ran#", 98 => "\u{3c0}", 35 => "%", 51 => ",",
                37 => "\u{b3}", 53 => "^(1/", 69 => "10^", 85 => "e^",
                21 => "\u{221b}(", 36 => "Abs(", 52 => "sin\u{207b}\u{b9}(",
                68 => "cos\u{207b}\u{b9}(", 84 => "tan\u{207b}\u{b9}(",
                70 => "!", 86 => "\u{3a3}(",
                48 => "Pol(", 64 => "Rec(", 49 => "nPr", 65 => "nCr",
                20 => "\u{b0}",
                _ => "",
            }
        } else {
            match code {
                100 => "0", 0 => "1", 16 => "2", 32 => "3", 1 => "4",
                17 => "5", 33 => "6", 2 => "7", 18 => "8", 34 => "9",
                99 => ".", 64 | 4 => "-", 48 => "+", 49 => "\u{d7}",
                65 => "\u{f7}", 35 => "(", 51 => ")", 97 => "Ans",
                98 => "\u{d7}10^", 21 => "\u{221a}(", 69 => "log(",
                85 => "ln(", 52 => "sin(", 68 => "cos(", 84 => "tan(",
                37 => "\u{b2}", 53 => "^", 5 => "/", 70 => "^-1",
                86 => "log(",
                20 => "\u{b0}",
                _ => "",
            }
        }
    }

    /// TABLE f(X)=/g(X)= template editing (black-box round 8):
    /// the prompt is a template editor like COMP, not flat text.
    /// The fraction key opens a numerator box (`/` with the
    /// cursor before it), ▼/▶ drop to the denominator, ▲ rises
    /// back to the numerator end, ▶ leaves a log base for its
    /// argument and steps through calculus slots. The input
    /// string keeps the COMP spelling (`1/2`, `log_[2](X`,
    /// `∫(X,0,1`, `Abs(X`) so rendering and evaluation share
    /// the COMP paths.
    fn table_template_press(&mut self, label: String, mut input: String, kind: PromptKind, code: u32) -> bool {
        if !matches!(kind, PromptKind::TableFunc(_)) || self.shift || self.alpha {
            return false;
        }
        let cur = self.prompt_cursor.min(input.len());
        // Fraction key.
        if code == 5 {
            let prev = input[..cur].chars().last();
            if prev == Some('^') {
                // Exponent fraction is group-scoped, as in COMP
                // (`2^{1/2}`, `10^{1/2}`).
                input.insert_str(cur, &format!("{GROUP_OPEN}/{GROUP_CLOSE}"));
                self.prompt_cursor = cur + GROUP_OPEN.len_utf8();
            } else if prev.is_some_and(|c| c.is_alphanumeric() || matches!(c, ')' | '²' | '³' | '!' | 'π' | '°')) {
                input.insert(cur, '/');
                self.prompt_cursor = cur + 1;
            } else if input[..cur].matches('(').count() > input[..cur].matches(')').count()
            {
                // Fraction inside a template argument / radicand
                // / log base is group-scoped (`sin({X/2})`,
                // `√({1/2})`, `log_[{1/2}]`), so ▼ stays inside
                // the template instead of closing it.
                input.insert_str(cur, &format!("{GROUP_OPEN}/{GROUP_CLOSE}"));
                self.prompt_cursor = cur + GROUP_OPEN.len_utf8();
            } else {
                input.insert(cur, '/');
                self.prompt_cursor = cur;
            }
            self.screen = Screen::Prompt { label, input, kind };
            return true;
        }
        if code == 54 || code == 39 {
            // Log base: ▼ enters the argument, as in COMP.
            if code == 54 && Self::table_log_base_open(&input, cur) {
                input.insert_str(cur, "](");
                self.prompt_cursor = cur + 2;
                self.screen = Screen::Prompt { label, input, kind };
                return true;
            }
            if code == 54 {
                // Numerator -> denominator: the next slash with
                // no operator between cursor and it. Close any
                // unclosed template in the numerator first
                // (`sin(1/` ▼ is `sin(1)/` in the denominator).
                if let Some(slash) = input[cur..].find('/').map(|i| cur + i) {
                    let between = &input[cur..slash];
                    if !between.contains(['+', '-', '×', '÷', ',', '=']) {
                        let opens = input[..slash].matches('(').count();
                        let closes = input[..slash].matches(')').count();
                        // A group-scoped slash is inside its
                        // template: ▼ only moves to its
                        // denominator, closing nothing.
                        if input[..slash].contains(GROUP_OPEN)
                            && !input[..slash].contains(GROUP_CLOSE)
                        {
                            self.prompt_cursor = slash + 1;
                            self.screen = Screen::Prompt { label, input, kind };
                            return true;
                        }
                        let mut at = slash;
                        for _ in closes..opens {
                            // Only close templates opened in this
                            // numerator: a slash inside a radicand
                            // (`√(1/2`) is the inner fraction's.
                            if input[..slash].rfind('(').is_some_and(|o| {
                                input[o..slash].contains("√(") || input[o..slash].contains("∛(")
                            }) && opens - closes == 1 {
                                break;
                            }
                            input.insert(at, ')');
                            at += 1;
                        }
                        self.prompt_cursor = at + 1;
                        self.screen = Screen::Prompt { label, input, kind };
                        return true;
                    }
                }
                // ▼ in a denominator / elsewhere stays put.
                self.screen = Screen::Prompt { label, input, kind };
                return true;
            }
            // ▲: denominator -> numerator end.
            if let Some(slash) = input[..cur].rfind('/') {
                let between = &input[slash + 1..cur];
                if !between.contains(['+', '-', '×', '÷', ',', '=']) {
                    self.prompt_cursor = slash;
                    self.screen = Screen::Prompt { label, input, kind };
                    return true;
                }
            }
            self.screen = Screen::Prompt { label, input, kind };
            return true;
        }
        false
    }

    /// Cursor is in an unclosed log-base box (`log_[2`).
    fn table_log_base_open(input: &str, cur: usize) -> bool {
        match input[..cur].rfind("log_[") {
            Some(at) => !input[at..cur].contains("](") && !input[cur..].starts_with("]("),
            None => false,
        }
    }

    /// ▶ in the TABLE function prompt, template-aware: returns
    /// true when it handled the key (log base, calculus slot,
    /// fraction numerator, unclosed template at the end).
    fn table_right(&mut self, label: String, mut input: String, kind: PromptKind) -> bool {
        let cur = self.prompt_cursor.min(input.len());
        if Self::table_log_base_open(&input, cur) {
            input.insert_str(cur, "](");
            self.prompt_cursor = cur + 2;
            self.screen = Screen::Prompt { label, input, kind };
            return true;
        }
        // Calculus slots: ▶ at a slot end inserts the separator
        // (or the closing paren after the last slot).
        for (tok, slots) in [("∫(", 3usize), ("Σ(", 3), ("∏(", 3), ("d/dx(", 2)] {
            if let Some(at) = input[..cur].rfind(tok) {
                let rest = &input[at + tok.len()..cur];
                if !rest.contains(')') && cur >= input.len() {
                    let commas = rest.matches(',').count();
                    if commas + 1 < slots {
                        input.insert(cur, ',');
                    } else {
                        input.insert(cur, ')');
                    }
                    self.prompt_cursor = cur + 1;
                    self.screen = Screen::Prompt { label, input, kind };
                    return true;
                }
            }
        }
        // Fraction numerator end: ▶ drops to the denominator.
        if input[cur..].starts_with('/') {
            self.prompt_cursor = cur + 1;
            self.screen = Screen::Prompt { label, input, kind };
            return true;
        }
        // ▶ at the end of the function leaves the innermost
        // template, as in COMP (black-box): a plain function /
        // parenthesis argument wraps to the start (`log(X` ▶
        // then `5` is `5log(X`), a radicand / Abs / log-base
        // argument closes with `)` (`√(X` ▶ `5` is `√(X)5`),
        // and a fraction denominator / exponent is grouped so
        // following input binds outside it (`1/2` ▶ `5`,
        // `X^2` ▶ `5`). A second ▶ then wraps from the plain
        // end to the start.
        if cur >= input.len() && !input.is_empty() {
            let slot = template_slots(&input).into_iter()
                .filter(|s| s.end == cur)
                .min_by_key(|s| s.outer_end - s.outer_start);
            if let Some(slot) = slot {
                match slot.kind {
                    SlotKind::FracDen | SlotKind::Exponent => {
                        input.insert(slot.outer_end, GROUP_CLOSE);
                        input.insert(slot.outer_start, GROUP_OPEN);
                        self.prompt_cursor = slot.outer_end + 2;
                        self.screen = Screen::Prompt { label, input, kind };
                        return true;
                    }
                    SlotKind::Arg | SlotKind::RootBody => {
                        let delimited = slot.kind == SlotKind::RootBody
                            || slot.op.map_or(false, |op| {
                                input[..op].ends_with(']')
                                    || input[..op].ends_with("Abs")
                            });
                        if delimited {
                            input.insert(cur, ')');
                            self.prompt_cursor = cur + 1;
                        } else {
                            self.prompt_cursor = 0;
                        }
                        self.screen = Screen::Prompt { label, input, kind };
                        return true;
                    }
                    _ => {}
                }
            }
        }
        false
    }

    fn prompt_press(&mut self, label: String, mut input: String, kind: PromptKind, code: u32) {
        if code == 66 && self.shift && matches!(kind, PromptKind::DistParam) {
            self.shift = false; self.alpha = false;
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        if code == 66 {
            self.shift = false; self.alpha = false;
            if matches!(kind, PromptKind::DistParam) && self.dist_list_mode {
                self.open_dist_list_editor();
            } else if matches!(kind, PromptKind::DistParam) {
                // AC in a DIST prompt restarts at the first prompt
                // retaining entered values as defaults (black-box;
                // AC on the result resets to initial defaults).
                self.open_dist_prompt(0);
            } else if matches!(kind, PromptKind::TableFunc(_)) {
                // AC in the f(X)=/g(X)= prompt clears the typed
                // function and stays on the prompt (recorded).
                self.prompt_cursor = 0;
                self.screen = Screen::Prompt { label, input: String::new(), kind };
            } else if matches!(kind, PromptKind::TableStart | PromptKind::TableEnd | PromptKind::TableStep) {
                // AC in Start?/End?/Step? returns to f(X)= with
                // the function retained, cursor at its start
                // (recorded).
                self.open_table_func_at(true);
            } else if matches!(kind, PromptKind::CalcVar(_)
                | PromptKind::SolveVar(_) | PromptKind::SolveGuess) {
                // AC in a CALC/SOLVE prompt clears to a blank
                // entry (recorded), it does not return to the
                // expression.
                self.expr.clear(); self.cursor = 0;
                self.clear_result(); self.exited.clear();
                self.pending_calc = None; self.pending_solve = None;
                self.calc_queue.clear(); self.solve_queue.clear();
                self.screen = Screen::Expr;
            } else {
                self.screen = Screen::Expr;
            }
            return;
        }
        // TABLE template keys (fraction, ▲/▼ slot moves).
        if self.table_template_press(label.clone(), input.clone(), kind.clone(), code) {
            return;
        }
        // TABLE function prompt cursor: ◀ moves left a token, ▶
        // moves right and wraps from the end to the start
        // (recorded); typing inserts at the cursor.
        if matches!(kind, PromptKind::TableFunc(_)) && code == 55
            && self.table_right(label.clone(), input.clone(), kind.clone())
        {
            self.shift = false; self.alpha = false;
            return;
        }
        if matches!(kind, PromptKind::TableFunc(_)) && matches!(code, 38 | 55) {
            self.shift = false; self.alpha = false;
            let cur = self.prompt_cursor.min(input.len());
            self.prompt_cursor = if code == 38 {
                if cur == 0 {
                    input.len()
                } else {
                    cur.saturating_sub(Self::token_len_before(&input[..cur]))
                }
            } else if cur >= input.len() {
                0
            } else {
                cur + Self::token_len_after(&input[cur..])
            };
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        // CALC/SOLVE prompt input is edited in place: ◀/▶ move
        // the cursor over the typed value (recorded typed-35 ◀).
        if matches!(kind, PromptKind::CalcVar(_)
            | PromptKind::SolveVar(_) | PromptKind::SolveGuess
            | PromptKind::DistParam | PromptKind::TableStart
            | PromptKind::TableEnd | PromptKind::TableStep)
            && matches!(code, 38 | 55) {
            self.shift = false; self.alpha = false;
            let cur = self.prompt_cursor.min(input.len());
            self.prompt_cursor = if code == 38 {
                let before = &input[..cur];
                let tok = Self::MOVE_TOKENS.iter()
                    .filter(|t| before.ends_with(**t))
                    .map(|t| t.len()).max()
                    .unwrap_or_else(|| before.chars().last()
                        .map_or(0, |c| c.len_utf8()));
                cur - tok
            } else {
                let after = &input[cur..];
                let tok = Self::MOVE_TOKENS.iter()
                    .filter(|t| after.starts_with(**t))
                    .map(|t| t.len()).max()
                    .unwrap_or_else(|| after.chars().next()
                        .map_or(0, |c| c.len_utf8()));
                (cur + tok).min(input.len())
            };
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        // SHIFT / ALPHA arm the next key, as on the expression screen;
        // SHIFT+MODE opens SETUP from a prompt (needed for the TABLE
        // f(x),g(x) setting) and MODE opens the mode menu.
        if code == 7 {
            self.shift = !self.shift; self.alpha = false;
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        if code == 23 {
            self.alpha = !self.alpha; self.shift = false;
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        if code == 71 {
            let setup = self.shift;
            self.shift = false; self.alpha = false;
            if matches!(kind, PromptKind::DistParam) {
                self.dist_return = 2;
                self.menu_return = Some(Box::new(Screen::Prompt { label, input, kind }));
            }
            if setup { self.open_setup(); } else { self.open_mode_menu(); }
            return;
        }
        // DIST parameter prompt: SHIFT+1 offers 1:Type alone and
        // SHIFT+7/8/9 open CONST/CONV/CLR over the prompt, as in
        // the list editor (black-box).
        if matches!(kind, PromptKind::DistParam) && self.shift
            && matches!(code, 0 | 2 | 18 | 34) {
            self.shift = false; self.alpha = false;
            if code == 0 {
                self.dist_return = 2;
                self.menu_return = Some(Box::new(Screen::Prompt { label, input, kind }));
                self.screen = Screen::Menu { title: "DIST".into(),
                    items: vec!["1:Type".into()],
                    kind: MenuKind::DistStatMenu };
            } else {
                self.screen = Screen::Prompt { label, input, kind };
                self.open_const_conv_clr(code);
            }
            return;
        }
        // In CMPLX the ENG key is i, in a CALC prompt too
        // (black-box round 8 lane C).
        if code == 19 && !self.alpha && self.mode == Mode::Cmplx
            && matches!(kind, PromptKind::CalcVar(_)
                | PromptKind::SolveVar(_) | PromptKind::SolveGuess) {
            self.shift = false;
            let cur = self.prompt_cursor.min(input.len());
            input.insert(cur, 'i');
            self.prompt_cursor = cur + 1;
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        // ENG at a CALC/SOLVE prompt steps the stored value's
        // engineering form on the bottom line (black-box: X=0
        // prompt ENG shows `0×10^0`), but only before anything
        // is typed: with a typed value ENG/SHIFT+ENG are inert
        // and the stored value stays plain (round 8 lane C).
        if code == 19 && !self.alpha && input.is_empty() && matches!(kind,
            PromptKind::CalcVar(_) | PromptKind::SolveVar(_)
            | PromptKind::SolveGuess) {
            let var = match kind {
                PromptKind::CalcVar(v) | PromptKind::SolveVar(v) => v,
                _ => 'X',
            };
            let value = "ABCDEFMXY".find(var)
                .map_or(0.0, |i| self.vars[i].re);
            let shift = self.shift;
            self.shift = false; self.alpha = false;
            self.eng_step(shift, value);
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        if code == 50 {
            self.shift = false; self.alpha = false;
            if matches!(kind, PromptKind::TableFunc(_)) {
                // DEL deletes the token before the cursor, except
                // a trailing ²/³ at the end: the first DEL only
                // steps the cursor in front of it, and deleting
                // it then leaves the empty exponent box (X^),
                // as recorded for f(X)=X² DEL DEL.
                let cur = self.prompt_cursor.min(input.len());
                if cur > 0 {
                    let len = Self::token_len_before(&input[..cur]);
                    let token = &input[cur - len..cur];
                    if matches!(token, "\u{b2}" | "\u{b3}") && cur == input.len() {
                        self.prompt_cursor = cur - len;
                    } else if matches!(token, "\u{b2}" | "\u{b3}") {
                        input.replace_range(cur - len..cur, "^");
                        self.prompt_cursor = cur - len + 1;
                    } else {
                        input.drain(cur - len..cur);
                        self.prompt_cursor = cur - len;
                    }
                }
            } else if matches!(kind, PromptKind::CalcVar(_)
                | PromptKind::SolveVar(_) | PromptKind::SolveGuess
                | PromptKind::DistParam | PromptKind::TableStart
                | PromptKind::TableEnd | PromptKind::TableStep) {
                // DEL deletes the token before the cursor.
                let cur = self.prompt_cursor.min(input.len());
                let before = input[..cur].to_string();
                let tok = Self::MOVE_TOKENS.iter()
                    .filter(|t| before.ends_with(**t))
                    .map(|t| t.len()).max()
                    .unwrap_or_else(|| before.chars().last()
                        .map_or(0, |c| c.len_utf8()));
                input.replace_range(cur - tok..cur, "");
                self.prompt_cursor = cur - tok;
            } else {
                Self::delete_last_token(&mut input);
            }
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        if self.shift && matches!(code, 2 | 18 | 34)
            && matches!(kind, PromptKind::TableFunc(_)) {
            // SHIFT+7/8/9 at the f(X)= prompt open CONST/CONV/CLR
            // over the prompt (black-box lane B).
            self.shift = false; self.alpha = false;
            self.screen = Screen::Prompt { label, input, kind };
            self.open_const_conv_clr(code);
            return;
        }
        if code != 96 {
            // Prompt input uses the expression vocabulary: a TABLE
            // function may need X, a fraction, x\u{b3}, \u{3c0}, Abs(, ...
            let shift = self.shift;
            let alpha = self.alpha;
            self.shift = false; self.alpha = false;
            let text = self.prompt_key_text(code, shift, alpha);
            // ∫ / d/dx / Σ templates do not exist in the TABLE
            // function prompt: the keys are eaten (black-box
            // `f(X)=∫` stays `f(X)=`, `∫X` is just `X`).
            // Calculus templates exist only at the CALC/SOLVE
            // prompts; editors and TABLE eat the keys (black-box).
            let text = if matches!(kind, PromptKind::CalcVar(_)
                | PromptKind::SolveVar(_) | PromptKind::SolveGuess) {
                match (code, shift, alpha) {
                    (22, false, false) => "\u{222b}(",
                    (22, true, false) => "d/dx(",
                    (86, true, false) => "\u{3a3}(",
                    _ => text,
                }
            } else if matches!(kind, PromptKind::TableFunc(_))
                && (code == 22 || (shift && code == 86))
            { "" } else if matches!(kind, PromptKind::TableFunc(_))
                && code == 86 && !shift && !alpha
            { "log_[" } else { text };
            // SHIFT+digit eaten in DIST prompt (SHIFT+0 Rnd excepted)
            let text = if matches!(kind, PromptKind::DistParam) && shift
                && matches!(code, 0|16|32|1|17|33|2|18|34) { "" } else { text };
            if matches!(kind, PromptKind::TableFunc(_)
                | PromptKind::CalcVar(_)
                | PromptKind::SolveVar(_) | PromptKind::SolveGuess
                | PromptKind::DistParam | PromptKind::TableStart
                | PromptKind::TableEnd | PromptKind::TableStep) {
                let cur = self.prompt_cursor.min(input.len());
                input.insert_str(cur, text);
                self.prompt_cursor = cur + text.len();
            } else {
                Self::append_input_text(&mut input, text);
            }
            self.screen = Screen::Prompt { label, input, kind };
            return;
        }
        self.shift = false; self.alpha = false;
        // equals: commit
        match kind {
            PromptKind::TableFunc(which) => {
                // An empty f(X)= has nothing to tabulate: stay on the
                // prompt. An empty g(X)= means f(x) only.
                if which == 'f' && input.is_empty() {
                    self.screen = Screen::Prompt { label, input, kind };
                    return;
                }
                self.prompt_cursor = usize::MAX;
                if which == 'f' {
                    self.table_func = input;
                    if self.table_two {
                        self.screen = Screen::Prompt {
                            label: "g(X)=".into(),
                            input: self.table_func_g.clone(),
                            kind: PromptKind::TableFunc('g'),
                        };
                        return;
                    }
                } else {
                    self.table_func_g = input;
                }
                self.screen = Screen::Prompt { label: "Start?".into(), input: String::new(), kind: PromptKind::TableStart };
            }
            PromptKind::TableStart | PromptKind::TableEnd | PromptKind::TableStep => {
                // Empty accepts the displayed default (the last value
                // used, initially Start 1 / End 5 / Step 1); a value
                // or expression replaces it and becomes the default.
                let slot = match kind {
                    PromptKind::TableStart => 0,
                    PromptKind::TableEnd => 1,
                    _ => 2,
                };
                if !input.is_empty() {
                    match self.evaluate(&input) {
                        Ok(v) => self.table_range[slot] = v.re,
                        Err(e) => { self.screen = Screen::Error(e); return; }
                    }
                }
                match kind {
                    PromptKind::TableStart => self.screen = Screen::Prompt { label: "End?".into(), input: String::new(), kind: PromptKind::TableEnd },
                    PromptKind::TableEnd => self.screen = Screen::Prompt { label: "Step?".into(), input: String::new(), kind: PromptKind::TableStep },
                    _ => self.build_table(),
                }
            }
            PromptKind::SolveVar(var) => {
                // Prompt ENG form is display-only for the stored
                // value; it does not carry into the result or the
                // next prompt (black-box round 8 lane C).
                self.eng = None;
                // Empty = accepts the stored value shown on the
                // prompt; a typed value replaces it.
                if !input.is_empty() {
                    let v = match self.evaluate(&input) { Ok(v) => v, Err(e) => { self.screen = Screen::Error(e); return; } };
                    if let Some(idx) = "ABCDEFMXY".find(var) {
                        self.vars[idx] = v;
                        // The typed value keeps its exact form, so
                        // X=1┘2 in X+1 answers 3/2 (black-box).
                        self.var_exact[idx] =
                            evaluate_exact_complex(&input, self.angle);
                    }
                }
                self.prompt_cursor = 0;
                if !self.solve_queue.is_empty() {
                    let next = self.solve_queue.remove(0);
                    self.screen = Screen::Prompt { label: format!("{next}="), input: String::new(), kind: PromptKind::SolveVar(next) };
                } else {
                    self.screen = Screen::Prompt { label: "X=".into(), input: String::new(), kind: PromptKind::SolveGuess };
                }
            }
            PromptKind::SolveGuess => {
                self.eng = None;
                // Empty = the stored X shown on the prompt is the
                // initial value (recorded stored-X solve).
                let guess = if input.is_empty() { self.vars[7].re } else { match self.evaluate(&input) { Ok(v) => v.re, Err(e) => { self.screen = Screen::Error(e); return; } } };
                let expr = self.pending_solve.take().unwrap_or_default();
                if !calc_variables(&expr).contains(&'X') {
                    self.screen = Screen::Error("Variable ERROR".into());
                    return;
                }
                self.solve_numeric(&expr, guess);
            }
            PromptKind::DistParam => {
                // Empty = accepts the displayed default (the
                // retained value, initially 0 / σ 1, as recorded);
                // a typed value replaces it and is retained.
                if !input.is_empty() {
                    match self.evaluate(&input) {
                        Ok(v) => self.dist_vals[self.dist_pos] = v.re,
                        Err(e) => { self.screen = Screen::Error(e); return; }
                    }
                }
                if self.dist_pos + 1 >= dist_labels(self.dist_kind).len() {
                    if self.dist_list_mode {
                        self.compute_dist_list();
                    } else {
                        self.compute_dist();
                    }
                } else {
                    self.open_dist_prompt(self.dist_pos + 1);
                }
            }
            PromptKind::CalcVar(var) => {
                self.eng = None;
                // Empty = accepts the stored value shown on the prompt.
                if !input.is_empty() {
                    let v = match self.evaluate(&input) { Ok(v) => v, Err(e) => { self.screen = Screen::Error(e); return; } };
                    if let Some(idx) = "ABCDEFMXY".find(var) {
                        self.vars[idx] = v;
                        // The typed value keeps its exact form, so
                        // X=1┘2 in X+1 answers 3/2 (black-box).
                        self.var_exact[idx] =
                            evaluate_exact_complex(&input, self.angle);
                    }
                }
                self.prompt_cursor = 0;
                if !self.calc_queue.is_empty() {
                    let next = self.calc_queue.remove(0);
                    self.screen = Screen::Prompt { label: format!("{}=", next), input: String::new(), kind: PromptKind::CalcVar(next) };
                    return;
                }
                let expr = self.pending_calc.take().unwrap_or_default();
                self.calc_done = Some(expr.clone());
                self.expr = expr;
                self.cursor = self.expr.len();
                self.screen = Screen::Expr;
                self.equals(false);
                if matches!(self.screen, Screen::Error(_)) { self.calc_done = None; }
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
                self.pre_ans = self.ans; self.pre_ans_rat = self.ans_rat; self.ans_rat = None; self.pre_ans_exact = self.ans_exact.clone(); self.pre_ans_exact_shown = self.ans_exact_shown; self.pre_ans_mixed_concat = self.ans_mixed_concat; self.ans_exact = None;
                self.ans = Cx::r(value);
                self.result = Some(Value::Scalar(Cx::r(value)));
                self.result_prefix = "Ans".into();
                self.result_exact = None;
                self.result_rat = None;
                self.result_polar = None;
                self.fact_text = None;
                self.form = ResultForm::Decimal;
                let line = format_value(value, self.fix, self.sci, self.norm2, None);
                self.screen = Screen::List { title: dist_title(self.dist_kind).into(), lines: vec![line], scroll: 0 };
            }
            Err(e) => self.screen = Screen::Error(e),
        }
    }
    /// List compute: the same distribution for every entered x,
    /// results in the editor's Bpd/Bcd/Ppd/Pcd column. (The oracle
    /// interrupts this compute with its AC Break screen, so the
    /// result column layout is the editor layout with the values
    /// filled in, not a recorded frame.)
    fn compute_dist_list(&mut self) {
        let v = self.dist_vals.clone();
        let mut results = Vec::new();
        for cell in &self.dist_list {
            let Some(x) = cell else { results.push(None); continue };
            let result = match self.dist_kind {
                4 => binomial_pd(*x, v[1], v[2]),
                5 => binomial_cd(*x, v[1], v[2]),
                6 => poisson_pd(*x, v[1]),
                _ => poisson_cd(*x, v[1]),
            };
            match result {
                Ok(value) => results.push(Some(value)),
                Err(e) => { self.screen = Screen::Error(e); return; }
            }
        }
        if let Some(Some(last)) = results.iter().rev().find(|r| r.is_some()) {
            self.pre_ans = self.ans; self.pre_ans_rat = self.ans_rat; self.ans_rat = None; self.pre_ans_exact = self.ans_exact.clone(); self.pre_ans_exact_shown = self.ans_exact_shown; self.pre_ans_mixed_concat = self.ans_mixed_concat; self.ans_exact = None;
            self.ans = Cx::r(*last);
            self.result = Some(Value::Scalar(Cx::r(*last)));
            self.result_prefix = "Ans".into();
            self.result_exact = None;
            self.result_rat = None;
            self.result_polar = None;
            self.fact_text = None;
            self.form = ResultForm::Decimal;
        }
        self.dist_list_results = results;
        self.screen = Screen::DistListEditor;
    }
    /// DIST List editor keys, as recorded: typing shows on the
    /// bottom entry line, = commits the x value and moves down,
    /// = on the empty row after the values proceeds to the N/p
    /// (or mu) prompts, AC leaves the editor unchanged.
    fn dist_list_press(&mut self, code: u32) {
        if code == 7 { self.shift = !self.shift; self.alpha = false; return; }
        if code == 23 { self.alpha = !self.alpha; self.shift = false; return; }
        let shift = self.shift;
        let alpha = self.alpha;
        self.shift = false; self.alpha = false;
        match code {
            // AC returns cursor to first line, data retained.
            66 => { self.dist_list_pos = 0; self.dist_list_scroll = 0; self.dist_list_input.clear(); }
            71 => {
                self.dist_return = 1;
                if shift { self.open_setup(); } else { self.open_mode_menu(); }
            }
            0 if shift => {
                // SHIFT+1 menu in DIST list, as recorded: one
                // line, 1:Type 2:Edit (Edit opens Ins/Del-A).
                self.dist_return = 1;
                self.screen = Screen::Menu { title: "DIST".into(),
                    items: vec!["1:Type".into(), "2:Edit".into()],
                    kind: MenuKind::DistStatMenu };
            }
            2 | 18 | 34 if shift => { // SHIFT+7/8/9: CONST/CONV/CLR
                self.open_const_conv_clr(code);
            }
            50 => {
                if !shift {
                    if !self.dist_list_input.is_empty() {
                        let mut input = std::mem::take(&mut self.dist_list_input);
                        Self::delete_last_token(&mut input);
                        self.dist_list_input = input;
                    } else if self.dist_list_pos < self.dist_list.len() {
                        self.dist_list.remove(self.dist_list_pos);
                        if self.dist_list_pos < self.dist_list_results.len() {
                            self.dist_list_results.remove(self.dist_list_pos);
                        }
                        let max = self.dist_list.len();
                        if self.dist_list_pos > max { self.dist_list_pos = max; }
                        self.dist_list_scroll = self.dist_list_scroll.min(self.dist_list_pos);
                    }
                }
            }
            39 => {
                if self.dist_list_input.is_empty() {
                    let max = self.dist_list.iter().rposition(|c| c.is_some()).map_or(0, |i| i + 1);
                    self.dist_list_pos = if self.dist_list_pos == 0 { max } else { self.dist_list_pos - 1 };
                    if self.dist_list_pos < self.dist_list_scroll { self.dist_list_scroll = self.dist_list_pos; }
                    if self.dist_list_pos >= self.dist_list_scroll + 3 { self.dist_list_scroll = self.dist_list_pos - 2; }
                }
            }
            54 => {
                if self.dist_list_input.is_empty() {
                    let max = self.dist_list.iter().rposition(|c| c.is_some()).map_or(0, |i| i + 1);
                    self.dist_list_pos = if self.dist_list_pos >= max { 0 } else { self.dist_list_pos + 1 };
                    if self.dist_list_pos < self.dist_list_scroll { self.dist_list_scroll = self.dist_list_pos; }
                    if self.dist_list_pos >= self.dist_list_scroll + 3 {
                        self.dist_list_scroll = self.dist_list_pos - 2;
                    }
                }
            }
            38 | 55 => {}
            96 => {
                if !self.dist_list_input.is_empty() {
                    let input = std::mem::take(&mut self.dist_list_input);
                    match self.evaluate(&input) {
                        Ok(v) => {
                            if self.dist_list.len() <= self.dist_list_pos {
                                self.dist_list.resize(self.dist_list_pos + 1, None);
                            }
                            self.dist_list[self.dist_list_pos] = Some(v.re);
                            if self.dist_list_results.len() > self.dist_list_pos {
                                self.dist_list_results[self.dist_list_pos] = None;
                            }
                            self.dist_list_pos += 1;
                            if self.dist_list_pos >= self.dist_list_scroll + 3 {
                                self.dist_list_scroll = self.dist_list_pos - 2;
                            }
                        }
                        Err(e) => { self.dist_list_input = input; self.screen = Screen::Error(e); }
                    }
                } else if self.dist_list.get(self.dist_list_pos).copied().flatten().is_some() {
                    self.dist_list_pos += 1;
                    if self.dist_list_pos >= self.dist_list_scroll + 3 {
                        self.dist_list_scroll = self.dist_list_pos - 2;
                    }
                } else {
                    // Empty row: on to the remaining parameters.
                    self.open_dist_prompt(1);
                }
            }
            _ => {
                if shift && matches!(code, 16|32|1|17|33|2|18|34) { return; }
                let text = self.prompt_key_text(code, shift, alpha);
                if !text.is_empty() {
                    let mut input = std::mem::take(&mut self.dist_list_input);
                    Self::append_input_text(&mut input, text);
                    self.dist_list_input = input;
                }
            }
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
                self.result = Some(Value::Scalar(Cx::r(x)));
                self.result_prefix = "Ans".into();
                self.last_expr = expr.to_string();
                self.screen = Screen::Solve {
                    expr: expr.to_string(),
                    value: self.format_cx(Cx::r(x)),
                    lr: format_value(if res.abs() < 1e-12 { 0.0 } else { res }, None, None, false, None),
                };
            }
            _ => self.screen = Screen::Error("Can't Solve".into()),
        }
    }
    fn stat_results(&mut self) {
        let title = format!("STAT {}", self.stat_kind.menu_label());
        let rows = self.stat_data_rows();
        if rows.is_empty() {
            self.screen = Screen::List { title, lines: vec!["No data".into()], scroll: 0 };
            return;
        }
        let fmt = |v: f64| format_value(v, self.fix, self.sci, self.norm2, None);
        let summary = match summarize(self.stat_kind, &rows) {
            Ok(s) => s,
            Err(e) => {
                self.screen = Screen::Error(e);
                return;
            }
        };
        // Undefined figures (sample deviation at n=1, a regression the
        // data cannot support) read Math ERROR on their own line, the
        // way recalling them does on the calculator, instead of
        // hiding the figures that are defined.
        let opt = |v: Option<f64>| v.map(|v| fmt(v)).unwrap_or_else(|| "Math ERROR".into());
        let mut lines = vec![
            format!("n={}", fmt(summary.n)),
            format!("x\u{304}={}", fmt(summary.mean_x)),
        ];
        if self.stat_kind.is_paired() {
            lines.push(format!("y\u{304}={}", fmt(summary.mean_y)));
            match regress(self.stat_kind, &rows) {
                Ok(reg) => {
                    lines.push(format!("A={}", fmt(reg.a)));
                    lines.push(format!("B={}", fmt(reg.b)));
                    if let Some(c) = reg.c {
                        lines.push(format!("C={}", fmt(c)));
                    }
                    if let Some(r) = reg.r {
                        lines.push(format!("r={}", fmt(r)));
                    }
                }
                Err(_) => lines.push("Reg=Math ERROR".into()),
            }
        }
        lines.extend([
            format!("σx={}", fmt(summary.sigma_x)),
            format!("sx={}", opt(summary.s_x)),
        ]);
        if self.stat_kind.is_paired() {
            lines.extend([
                format!("σy={}", fmt(summary.sigma_y)),
                format!("sy={}", opt(summary.s_y)),
                format!("Σx={}", fmt(summary.sum_x)),
                format!("Σy={}", fmt(summary.sum_y)),
                format!("Σxy={}", fmt(summary.sum_xy)),
                format!("minX={}", fmt(summary.min_x)),
                format!("maxX={}", fmt(summary.max_x)),
                format!("minY={}", fmt(summary.min_y)),
                format!("maxY={}", fmt(summary.max_y)),
            ]);
        } else {
            lines.extend([
                format!("Σx={}", fmt(summary.sum_x)),
                format!("Σx²={}", fmt(summary.sum_x2)),
                format!("minX={}", fmt(summary.min_x)),
                format!("maxX={}", fmt(summary.max_x)),
            ]);
        }
        self.screen = Screen::List { title, lines, scroll: 0 };
    }

    // ── EQN coefficient grid editor ───────────────────────────
    // Grid behaviour (other-agent oracle measurements, behaviour
    // only): a/b/c[/d] column headers over one row per equation
    // (a single row for quadratic/cubic), every coefficient on
    // screen at 0 until entered, the active cell highlighted and
    // the value being typed also on the bottom entry line where
    // the grid leaves room for it. `=` commits the cell (an
    // expression is evaluated, not stored as text) and advances
    // in reading order; committing the last cell only arms the
    // solve, and the next `=` runs it. Arrows commit then move,
    // clamped at the edges. DEL edits the typed input, then
    // clears the cursor cell. AC clears every coefficient to
    // zero and stays in the editor (manual).
    fn eqn_dims(&self) -> (usize, usize) {
        match self.eqn_kind { 1 => (2, 3), 2 => (3, 4), 3 => (1, 3), _ => (1, 4) }
    }
    /// Commit the typed expression into the cursor cell. Empty
    /// input keeps the stored coefficient. False when an error
    /// screen is up (input kept for Goto).
    fn eqn_commit_input(&mut self) -> bool {
        if self.eqn_input.is_empty() { return true; }
        let input = self.eqn_input.clone();
        match self.evaluate(&input) {
            Ok(v) if v.im.abs() <= 1e-12 && v.re.is_finite() => {
                if self.eqn_coeffs.len() < eqn_count(self.eqn_kind) {
                    self.eqn_coeffs.resize(eqn_count(self.eqn_kind), 0.0);
                }
                self.eqn_coeffs[self.eqn_pos] = v.re;
                self.eqn_input.clear();
                true
            }
            Ok(_) => {
                self.eqn_return_editor = true;
                self.screen = Screen::Error("Math ERROR".into());
                false
            }
            Err(e) => {
                self.eqn_return_editor = true;
                self.screen = Screen::Error(e);
                false
            }
        }
    }
    fn eqn_editor_press(&mut self, code: u32) {
        if code == 7 { self.shift = !self.shift; self.alpha = false; return; }
        if code == 23 { self.alpha = !self.alpha; self.shift = false; return; }
        let shift = self.shift;
        let alpha = self.alpha;
        self.shift = false; self.alpha = false;
        // SHIFT+7/8/9 open CONST/CONV/CLR from the editor too
        // (black-box); SHIFT+1/2/3/4/5/6 are eaten here, they do
        // not type their digit.
        if shift && matches!(code, 2 | 18 | 34) {
            self.eqn_return_editor = true;
            self.menu_return = Some(Box::new(self.screen.clone()));
            match code {
                2 => { self.const_conv_first = None;
                    self.screen = Screen::Menu { title: "CONST".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Const }; }
                18 => { self.const_conv_first = None;
                    self.screen = Screen::Menu { title: "CONV".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Conv }; }
                _ => { self.screen = Screen::Menu { title: "Clear?".into(), items: vec!["1:Setup".into(), "2:Memory".into(), "3:All".into()], kind: MenuKind::Clr }; }
            }
            return;
        }
        if shift && matches!(code, 0 | 16 | 32 | 1 | 17 | 33) { return; }
        match code {
            66 => { // AC: clear all coefficients, stay in editor
                self.eqn_coeffs = vec![0.0; eqn_count(self.eqn_kind)];
                self.eqn_pos = 0;
                self.eqn_input.clear();
                self.eqn_cursor = usize::MAX;
                self.eqn_armed = false;
            }
            71 => { // MODE / SHIFT+MODE (SETUP): cancel returns here
                self.eqn_return_editor = true;
                if shift { self.open_setup(); } else { self.open_mode_menu(); }
            }
            50 => { // DEL: before the text cursor, else clear cell
                self.eqn_armed = false;
                if shift {
                } else if !self.eqn_input.is_empty() {
                    let mut input = std::mem::take(&mut self.eqn_input);
                    let mut cursor = self.eqn_cursor;
                    Self::input_delete_before(&mut input, &mut cursor);
                    self.eqn_input = input;
                    self.eqn_cursor = cursor;
                } else if self.eqn_pos < self.eqn_coeffs.len() {
                    self.eqn_coeffs[self.eqn_pos] = 0.0;
                }
            }
            38 | 55 | 39 | 54 => {
                self.eqn_armed = false;
                if !self.eqn_input.is_empty() {
                    // Typing: arrows edit the typed expression.
                    let mut input = self.eqn_input.clone();
                    let mut cursor = self.eqn_cursor;
                    Self::input_move(&mut input, &mut cursor, code);
                    self.eqn_input = input;
                    self.eqn_cursor = cursor;
                } else {
                    let (rows, cols) = self.eqn_dims();
                    self.eqn_pos = Self::grid_move(self.eqn_pos, rows, cols, code);
                }
            }
            96 => { // =: commit + advance; last cell arms, next = solves.
                    // An empty = is an Argument ERROR (black-box),
                    // Goto returns to this cell.
                if self.eqn_armed && self.eqn_input.is_empty() {
                    self.eqn_armed = false;
                    self.solve_eqn();
                    return;
                }
                if self.eqn_input.is_empty() {
                    self.eqn_return_editor = true;
                    self.screen = Screen::Error("Argument ERROR".into());
                    return;
                }
                if !self.eqn_commit_input() { return; }
                let (rows, cols) = self.eqn_dims();
                if self.eqn_pos + 1 < rows * cols {
                    self.eqn_pos += 1;
                    self.eqn_armed = false;
                } else {
                    self.eqn_armed = true;
                }
            }
            _ => {
                let text = self.prompt_key_text(code, shift, alpha);
                if !text.is_empty() {
                    self.eqn_armed = false;
                    let mut input = std::mem::take(&mut self.eqn_input);
                    let mut cursor = self.eqn_cursor;
                    Self::input_insert(&mut input, &mut cursor, text);
                    self.eqn_input = input;
                    self.eqn_cursor = cursor;
                }
            }
        }
    }
    /// Editor display: header line, one line per equation row
    /// (row-numbered except the single polynomial row), and the
    /// bottom entry line when the grid leaves a fourth line for
    /// it (the 3-unknown grid fills the LCD; typing still shows
    /// in the cursor cell there). Returns lines plus the cursor
    /// cell's (row, start char, width) for `render` to highlight.
    /// INEQ coefficient editor: the EQN grid behaviour on one row
    /// (type an expression, `=` commits and advances, committing
    /// the last cell arms the solve and the next `=` runs it,
    /// arrows commit then move clamped, DEL edits/clears, AC
    /// clears every coefficient and stays), as recorded.
    fn ineq_commit_input(&mut self) -> bool {
        if self.ineq_input.is_empty() { return true; }
        let input = self.ineq_input.clone();
        match self.evaluate(&input) {
            Ok(v) if v.im.abs() <= 1e-12 && v.re.is_finite() => {
                if self.ineq_coeffs.len() != self.ineq_degree + 1 {
                    self.ineq_coeffs = vec![0.0; self.ineq_degree + 1];
                }
                self.ineq_coeffs[self.ineq_pos] = v.re;
                self.ineq_input.clear();
                true
            }
            Ok(_) => {
                self.ineq_return_editor = true;
                self.screen = Screen::Error("Math ERROR".into());
                false
            }
            Err(e) => {
                self.ineq_return_editor = true;
                self.screen = Screen::Error(e);
                false
            }
        }
    }
    fn ineq_editor_press(&mut self, code: u32) {
        if code == 7 { self.shift = !self.shift; self.alpha = false; return; }
        if code == 23 { self.alpha = !self.alpha; self.shift = false; return; }
        let shift = self.shift;
        let alpha = self.alpha;
        self.shift = false; self.alpha = false;
        // SHIFT+7/8/9 open CONST/CONV/CLR from the editor too
        // (black-box); SHIFT+1/2/3/4/5/6 are eaten here, they do
        // not type their digit.
        if shift && matches!(code, 2 | 18 | 34) {
            self.ineq_return_editor = true;
            self.menu_return = Some(Box::new(self.screen.clone()));
            match code {
                2 => { self.const_conv_first = None;
                    self.screen = Screen::Menu { title: "CONST".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Const }; }
                18 => { self.const_conv_first = None;
                    self.screen = Screen::Menu { title: "CONV".into(), items: vec!["Number 01~40?".into()], kind: MenuKind::Conv }; }
                _ => { self.screen = Screen::Menu { title: "Clear?".into(), items: vec!["1:Setup".into(), "2:Memory".into(), "3:All".into()], kind: MenuKind::Clr }; }
            }
            return;
        }
        if shift && matches!(code, 0 | 16 | 32 | 1 | 17 | 33) { return; }
        match code {
            66 => {
                self.ineq_coeffs = vec![0.0; self.ineq_degree + 1];
                self.ineq_pos = 0;
                self.ineq_input.clear();
                self.ineq_cursor = usize::MAX;
                self.ineq_armed = false;
            }
            71 => {
                self.ineq_return_editor = true;
                if shift { self.open_setup(); } else { self.open_mode_menu(); }
            }
            50 => {
                self.ineq_armed = false;
                if !shift {
                    if !self.ineq_input.is_empty() {
                        let mut input = std::mem::take(&mut self.ineq_input);
                        let mut cursor = self.ineq_cursor;
                        Self::input_delete_before(&mut input, &mut cursor);
                        self.ineq_input = input;
                        self.ineq_cursor = cursor;
                    } else if self.ineq_pos < self.ineq_coeffs.len() {
                        self.ineq_coeffs[self.ineq_pos] = 0.0;
                    }
                }
            }
            38 | 55 | 39 | 54 => {
                self.ineq_armed = false;
                if !self.ineq_input.is_empty() {
                    let mut input = self.ineq_input.clone();
                    let mut cursor = self.ineq_cursor;
                    Self::input_move(&mut input, &mut cursor, code);
                    self.ineq_input = input;
                    self.ineq_cursor = cursor;
                } else {
                    self.ineq_pos = Self::grid_move(
                        self.ineq_pos, 1, self.ineq_degree + 1, code);
                }
            }
            96 => {
                if self.ineq_armed && self.ineq_input.is_empty() {
                    self.ineq_armed = false;
                    let fmt = |x: f64| format_value(x, self.fix, self.sci, self.norm2, None);
                    let lines = solve_inequality(&self.ineq_coeffs, self.ineq_rel, &fmt);
                    self.screen = Screen::List { title: "INEQ".into(), lines, scroll: 0 };
                    return;
                }
                if self.ineq_input.is_empty() {
                    self.ineq_return_editor = true;
                    self.screen = Screen::Error("Argument ERROR".into());
                    return;
                }
                if !self.ineq_commit_input() { return; }
                if self.ineq_pos + 1 < self.ineq_degree + 1 {
                    self.ineq_pos += 1;
                    self.ineq_armed = false;
                } else {
                    self.ineq_armed = true;
                }
            }
            _ => {
                let text = self.prompt_key_text(code, shift, alpha);
                if !text.is_empty() {
                    self.ineq_armed = false;
                    let mut input = std::mem::take(&mut self.ineq_input);
                    let mut cursor = self.ineq_cursor;
                    Self::input_insert(&mut input, &mut cursor, text);
                    self.ineq_input = input;
                    self.ineq_cursor = cursor;
                }
            }
        }
    }
    fn eqn_layout(&self) -> (Vec<String>, usize, usize, usize) {
        let (rows, cols) = self.eqn_dims();
        let labels = ["a", "b", "c", "d"];
        let numbered = rows > 1;
        let prefix = if numbered { 2 } else { 0 };
        let budget = (16 - prefix - (cols - 1)) / cols;
        let mut cells: Vec<String> = (0..rows * cols)
            .map(|i| if i == self.eqn_pos && !self.eqn_input.is_empty() {
                self.eqn_input.clone()
            } else {
                cell_format6(self.eqn_coeffs.get(i).copied().unwrap_or(0.0))
            })
            .collect();
        let widths: Vec<usize> = (0..cols).map(|col| {
            (0..rows).map(|r| cells[r * cols + col].chars().count())
                .max().unwrap_or(1).min(budget).max(1)
        }).collect();
        for (i, cell) in cells.iter_mut().enumerate() {
            *cell = fit_editor_cell(cell, widths[i % cols],
                i == self.eqn_pos && !self.eqn_input.is_empty());
        }
        let mut lines = vec![format!("{}{}", " ".repeat(prefix),
            labels[..cols].iter().zip(&widths)
                .map(|(l, w)| format!("{:>w$}", l)).collect::<Vec<_>>().join(" "))
            .trim_end().to_string()];
        for r in 0..rows {
            let row = cells[r * cols..(r + 1) * cols].join(" ");
            lines.push(if numbered { format!("{} {}", r + 1, row) } else { row });
        }
        if lines.len() < 4 {
            // Bottom entry line: the typed value, or the cursor
            // cell's stored value right-aligned when not typing.
            let entry = if !self.eqn_input.is_empty() {
                self.eqn_input.clone()
            } else {
                cell_format6(self.eqn_coeffs.get(self.eqn_pos).copied().unwrap_or(0.0))
            };
            lines.push(format!("{:>16}", truncate16(&entry)));
        }
        let cursor_row = 1 + self.eqn_pos / cols;
        let col = self.eqn_pos % cols;
        let cursor_col = prefix + widths[..col].iter().map(|w| w + 1).sum::<usize>();
        (lines, cursor_row, cursor_col, widths[col])
    }
    /// EQN solutions. Manual behaviour: simultaneous systems say
    /// "No Solution" or "Infinite Solutions" as appropriate;
    /// quadratic roots display in exact fraction/√ form in
    /// Natural Display (simultaneous solutions never use √),
    /// followed by the X/Y-Value Minimum (a > 0) or Maximum
    /// (a < 0) of y = aX²+bX+c; a double root shows one X=;
    /// complex roots follow the CMPLX a+bi / r∠θ setting.
    /// a = 0 in a quadratic/cubic is a Math ERROR.
    fn solve_eqn(&mut self) {
        let c = self.eqn_coeffs.clone();
        let lines: Vec<String> = match self.eqn_kind {
            1 | 2 => {
                let n = if self.eqn_kind == 1 { 2 } else { 3 };
                if c.len() < n * (n + 1) { vec!["Math ERROR".into()] } else {
                let rows: Vec<Vec<f64>> = (0..n)
                    .map(|r| c[r * (n + 1)..(r + 1) * (n + 1)].to_vec())
                    .collect();
                match solve_linear(&rows) {
                    Ok(xs) => ["X", "Y", "Z"][..n].iter().zip(&xs)
                        .map(|(name, x)| format!("{name}={}", self.fmt_eqn_real(*x)))
                        .collect(),
                    Err(msg) => vec![msg.into()],
                } }
            }
            3 => {
                let (a, b, cc) = (c[0], c[1], c[2]);
                if a == 0.0 {
                    vec!["Math ERROR".into()]
                } else {
                    let disc = b * b - 4.0 * a * cc;
                    let exact = self.eqn_exact_quadratic(a, b, cc);
                    let mut lines = Vec::new();
                    if disc == 0.0 {
                        let root = exact.as_ref().map(|e| e[0].clone())
                            .unwrap_or_else(|| self.fmt_eqn_real(-b / (2.0 * a)));
                        lines.push(format!("X={root}"));
                    } else {
                        for i in 0..2 {
                            let text = exact.as_ref().map(|e| e[i].clone())
                                .unwrap_or_else(|| {
                                    let sq = disc_pow_sqrt(Cx::r(disc));
                                    let sign = if i == 0 { 1.0 } else { -1.0 };
                                    self.format_cx(Cx::new(
                                        (-b + sign * sq.re) / (2.0 * a),
                                        sign * sq.im / (2.0 * a),
                                    ))
                                });
                            lines.push(format!("X{}={text}", i + 1));
                        }
                    }
                    let kind = if a > 0.0 { "Minimum" } else { "Maximum" };
                    lines.push(format!("X-Value {kind}="));
                    lines.push(self.fmt_eqn_real(-b / (2.0 * a)));
                    lines.push(format!("Y-Value {kind}="));
                    lines.push(self.fmt_eqn_real(cc - b * b / (4.0 * a)));
                    lines
                }
            }
            _ => {
                if c[0] == 0.0 {
                    vec!["Math ERROR".into()]
                } else {
                    let mut roots = cubic_roots(c[0], c[1], c[2], c[3]);
                    for r in &mut roots {
                        if r.im.abs() < 1e-9 { r.im = 0.0; }
                        if r.re.abs() < 1e-12 { r.re = 0.0; }
                    }
                    // Real roots first (ascending), then the complex
                    // pair with +im before -im: a stable order the
                    // iterative solver alone does not guarantee.
                    roots.sort_by(|x, y| {
                        let key = |r: &Cx| (r.im != 0.0, r.re, -r.im);
                        key(x).partial_cmp(&key(y)).unwrap()
                    });
                    roots.iter().enumerate().map(|(i, r)| {
                        let text = if r.im == 0.0 && !self.cmplx_polar {
                            self.fmt_eqn_real(r.re)
                        } else {
                            self.format_cx(*r)
                        };
                        format!("X{}={text}", i + 1)
                    }).collect()
                }
            }
        };
        self.screen = Screen::List { title: "EQN".into(), lines, scroll: 0 };
    }
    /// An EQN real value: exact fraction in Natural Display when
    /// the value is a simple rational, decimal otherwise (and
    /// always decimal in Linear Display / Fix / Sci).
    fn fmt_eqn_real(&self, x: f64) -> String {
        if self.math_io && self.fix.is_none() && self.sci.is_none() {
            if let Some(rat) = rat_approx(x) {
                if rat.d != 1 {
                    return format!("{}/{}", rat.n, rat.d);
                }
            }
        }
        format_value(x, self.fix, self.sci, self.norm2, None)
    }
    /// Exact quadratic roots for integer coefficients, in the
    /// device's Natural Display forms: (3+√57)/4, -3/2, 1+i.
    /// None for non-integer coefficients or polar display.
    fn eqn_exact_quadratic(&self, a: f64, b: f64, c: f64) -> Option<Vec<String>> {
        if !self.math_io || self.fix.is_some() || self.sci.is_some() || self.cmplx_polar {
            return None;
        }
        let int = |v: f64| -> Option<i128> {
            if v == v.trunc() && v.abs() <= 1e6 { Some(v as i128) } else { None }
        };
        let (a, b, c) = (int(a)?, int(b)?, int(c)?);
        let disc = b * b - 4 * a * c;
        if disc == 0 {
            let r = Rat::new(-b, 2 * a)?;
            return Some(vec![rat_text(r), rat_text(r)]);
        }
        if disc > 0 {
            let (k, m) = squarefree(disc);
            if m == 1 {
                return Some(vec![
                    rat_text(Rat::new(-b + k, 2 * a)?),
                    rat_text(Rat::new(-b - k, 2 * a)?),
                ]);
            }
            // (-b ± k√m) / 2a, reduced by the common factor.
            let g = gcd128(gcd128(b, k), 2 * a);
            let (nb, k, den) = (-b / g, k / g, 2 * a / g);
            let radical = if k == 1 { format!("√{m}") } else { format!("{k}√{m}") };
            let root = |sign: &str| -> String {
                let num = if nb == 0 {
                    if sign == "-" { format!("-{radical}") } else { radical.clone() }
                } else {
                    format!("{nb}{sign}{radical}")
                };
                if den == 1 { num }
                else if den == -1 { format!("-({num})") }
                else { format!("({num})/{den}") }
            };
            // Keep X1 the +√ branch even when a < 0 flips the sign.
            return Some(if a > 0 {
                vec![root("+"), root("-")]
            } else {
                vec![root("-"), root("+")]
            });
        }
        // Complex pair: re = -b/2a, im = k√m/|2a|.
        let (k, m) = squarefree(-disc);
        let re = Rat::new(-b, 2 * a)?;
        let im_text = if m == 1 {
            let im = Rat::new(k, (2 * a).abs())?;
            if im.n == 1 && im.d == 1 { String::new() }
            else if im.d == 1 { format!("{}", im.n) }
            else { format!("({})", rat_text(im)) }
        } else {
            let g = gcd128(k, 2 * a);
            let (k, den) = (k / g, (2 * a).abs() / g);
            let radical = if k == 1 { format!("√{m}") } else { format!("{k}√{m}") };
            if den == 1 { radical } else { format!("({radical}/{den})") }
        };
        let root = |sign: &str| -> String {
            if re.n == 0 {
                if im_text.is_empty() {
                    if sign == "-" { "-i".into() } else { "i".into() }
                } else {
                    format!("{}{im_text}i", if sign == "-" { "-" } else { "" })
                }
            } else if im_text.is_empty() {
                format!("{}{sign}i", rat_text(re))
            } else {
                format!("{}{sign}{im_text}i", rat_text(re))
            }
        };
        Some(vec![root("+"), root("-")])
    }
    /// Pol, Rec, Abs, \u{222b}, d/dx, \u{3a3} and \u{220f} cannot be used in a
    /// TABLE function (Abs black-box: Syntax ERROR at
    /// generation, while Rnd(/Int(/Intg(/GCD( generate). A
    /// syntax error is reported at generation; a math error at
    /// the probe point is not, since the function may still be
    /// defined over the table range (1/X).
    fn check_table_func(&self, f: &str) -> Result<(), String> {
        if ["Pol(", "Rec(", "Abs(", "\u{222b}(", "d/dx(", "\u{3a3}(", "\u{220f}("]
            .iter().any(|t| f.contains(t))
        {
            return Err("Syntax ERROR".into());
        }
        // Rnd( of a fraction template is an Argument ERROR at
        // generation (black-box: Rnd(1/3), Rnd(X/3)); Rnd(X)
        // and Rnd(1.5) generate.
        if let Some(rest) = f.split("Rnd(").nth(1) {
            if rest.contains('/') {
                return Err("Argument ERROR".into());
            }
        }
        match self.eval_with_x(f, 1.0) {
            Err(e) if e.contains("Syntax") => Err(e),
            _ => Ok(()),
        }
    }
    fn build_table(&mut self) {
        // Function syntax is only checked at generation
        // (black-box: f(X)=1+ advances to g(X)=, the Syntax
        // ERROR lands after Step?).
        if let Err(e) = self.check_table_func(&self.table_func.clone()) {
            self.screen = Screen::Error(e);
            return;
        }
        if self.table_two && !self.table_func_g.is_empty() {
            if let Err(e) = self.check_table_func(&self.table_func_g.clone()) {
                self.screen = Screen::Error(e);
                return;
            }
        }
        let (start, end, step) = (self.table_range[0], self.table_range[1], self.table_range[2]);
        if !start.is_finite() || !end.is_finite() || !step.is_finite()
            || step <= 0.0 || end < start
        {
            self.screen = Screen::Error("Math ERROR".into());
            return;
        }
        // Row limit depends on the SETUP TABLE setting: 30 rows for
        // f(x), 20 for f(x),g(x) (even if g was left empty). More
        // rows than that is an Insufficient MEM error, not a
        // silently truncated table. The epsilon keeps an exact
        // landing on End (0 to 0.3 in steps of 0.1) counted.
        let limit = if self.table_two { 20.0 } else { 30.0 };
        let rows = ((end - start) / step + 1e-9).floor() + 1.0;
        if rows > limit {
            self.screen = Screen::Error("Insufficient MEM".into());
            return;
        }
        let two = self.table_two && !self.table_func_g.is_empty();
        let fmt = |v: f64| format_value(v, self.fix, self.sci, self.norm2, None);
        let cell = |r: Result<f64, String>| match r {
            Ok(y) => fmt(y),
            Err(_) => "ERROR".into(),
        };
        let mut lines = Vec::new();
        for i in 0..rows as usize {
            let x = start + step * i as f64;
            // Generating the table changes variable X; it is left
            // holding the last row's value.
            self.vars[7] = Cx::r(x);
            let fx = cell(self.eval_with_x(&self.table_func, x));
            if two {
                let gx = cell(self.eval_with_x(&self.table_func_g, x));
                lines.push(format!("{}  {}  {}", format_value(x, None, None, false, None), fx, gx));
            } else {
                lines.push(format!("{}  {}", format_value(x, None, None, false, None), fx));
            }
        }
        self.result_pos = 0;
        let title = if two { "X  f(X)  g(X)" } else { "TABLE  X  f(X)" };
        self.screen = Screen::List { title: title.into(), lines, scroll: 0 };
        // Generation takes device time: AC Break shows until the
        // host's fx_run ticks accumulate (about two seconds at the
        // host's 1x instruction rate), or AC/◀/▶ cancels to f(X)=.
        // A single row settles at once on the device (black-box:
        // 1 row shows the table, 2 rows show AC Break).
        self.table_break = if rows <= 1.0 { 0 } else { 600_000 };
    }

    pub fn render(&self) -> [u8; 512] {
        let mut screen = [0u8; 512];
        if matches!(self.screen, Screen::QrCheck { .. }) {
            // No indicator lit on this face (row 0 all zero).
            draw_text(&mut screen, 1, 1, "ID");
            draw_text(&mut screen, 1, 9, "847A-0000-");
            draw_text(&mut screen, 1, 17, "0000-0000-");
            draw_text(&mut screen, 1, 25, "0000-0000");
            // QR code, 29x29 modules at x64..92, y2..30 (VRAM
            // rows): the standard QR encoding (version 3, EC
            // level Q, mask 4) of the fixed payload
            // https://edu.casio.com, as displayed by the device
            // (black-box LCD observation; the ID is not encoded).
            for (dy, row) in QR_CHECK_MATRIX.iter().enumerate() {
                for (dx, module) in row.bytes().enumerate() {
                    if module == b'1' {
                        set_dot(&mut screen, 64 + dx, 2 + dy);
                    }
                }
            }
            return screen;
        }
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
            Mode::Vector => screen[5] |= 0x02,
            _ => {}
        }
        // Recorded frames: BASE-N and the MODE/SETUP/CLR faces show
        // no angle indicator; STAT/MATRIX/VECTOR show no MathIO one.
        let bare_face = matches!(self.screen, Screen::Menu { .. } | Screen::Confirm { .. } | Screen::Contrast)
            || matches!(&self.screen, Screen::Error(e) if e == "Stat ERROR");
        if self.mode != Mode::BaseN && !bare_face {
            match self.angle { Angle::Deg => screen[7] |= 0x20, Angle::Rad => screen[7] |= 0x02, Angle::Gra => screen[8] |= 0x10 }
            if self.fix.is_some() { screen[8] |= 0x01; }
            if self.sci.is_some() { screen[9] |= 0x20; }
            if self.math_io
                && !matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector | Mode::Dist)
            {
                screen[10] |= 0x40;
            }
        }
        // A displayed COMP/CMPLX result lights the rightmost
        // indicator; the MODE/SETUP first pages light scroll-down.
        if self.result.is_some() && matches!(self.screen, Screen::Expr)
            && matches!(self.mode, Mode::Comp | Mode::Cmplx | Mode::BaseN)
            && !self.expr.is_empty()
        {
            // A recalled history entry that is not the latest
            // lights scroll-up instead of Disp (parity framework
            // round 2: 1+2= 3+4= ▲).
            if self.hist_pos.is_some_and(|p| p + 1 < self.history.len()) {
                screen[10] |= 0x08;
            } else {
                screen[11] |= 0x80;
            }
        }
        if !self.math_io && matches!(self.screen, Screen::Expr)
            && matches!(self.mode, Mode::Comp | Mode::Cmplx)
            && self.result.is_none()
            && (self.ans_bottom || self.expr.is_empty())
        {
            screen[11] |= 0x80;
        }
        // A CALC/SOLVE prompt showing a nonzero stored value
        // lights Disp (black-box round 8 lane C).
        if let Screen::Prompt { kind, .. } = &self.screen {
            let var = match kind {
                PromptKind::CalcVar(v) | PromptKind::SolveVar(v) => Some(*v),
                PromptKind::SolveGuess => Some('X'),
                _ => None,
            };
            if let Some(idx) = var.and_then(|v| "ABCDEFMXY".find(v)) {
                let stored = self.vars[idx];
                if (stored.re != 0.0 || stored.im != 0.0)
                    && !self.solve_reprompt
                {
                    screen[11] |= 0x80;
                }
            }
        }
        if matches!(self.screen, Screen::Menu {
            kind: MenuKind::Mode | MenuKind::Setup | MenuKind::MatrixDim
                | MenuKind::DistType | MenuKind::BaseWhich
                | MenuKind::MatrixMenu, .. })
        {
            screen[10] |= 0x08;
        }
        // Second menu pages light scroll-up instead (recorded
        // MODE/DIST page 2).
        if matches!(self.screen, Screen::Menu {
            kind: MenuKind::Mode2 | MenuKind::Setup2 | MenuKind::DistType2
                | MenuKind::BaseOp | MenuKind::MatrixDim2 | MenuKind::MatrixMenu2, .. })
        {
            screen[11] |= 0x80;
        }
        // A multi-statement with statements still pending lights
        // its own indicator (recorded arith/110).
        if !self.pending_stmts.is_empty() {
            screen[11] |= 0x10;
        }
        // Menu faces carry no mode/angle/MathIO indicators.
        if bare_face {
            screen[3] &= !0x40;
            screen[4] &= !0x80;
            screen[5] &= !0x42;
        }

        if self.fact_blank || self.off_blank {
            return screen;
        }
        // MATRIX/VECTOR grid screens: the editor (labelled with the
        // matrix/vector letter) and a matrix/vector result
        // (labelled Ans). One bracketed grid, the cursor/selected
        // element inverted, its full value (or the typed cell
        // input) on the entry line under the grid.
        if let Screen::Editor(kind) = self.screen {
            let (rows, cols) = match kind {
                EditorKind::Matrix => self.editor_dims(kind),
                EditorKind::Vector => (1, self.vectors[self.vec_which].len()),
            };
            let pos = self.editor_pos(kind);
            // The grid always shows the stored elements; typed
            // cell input appears only on the line under the grid,
            // left-aligned (recorded matrix/075, vector/020).
            let cells: Vec<Vec<String>> = (0..rows).map(|r| {
                (0..cols).map(|c| {
                    cell_format6(self.editor_cell(kind, r * cols + c))
                }).collect()
            }).collect();
            let label = &self.editor_name(kind)[3..];
            let bottom = if !self.editor_input.is_empty() {
                linear_input_text(&self.editor_input)
            } else if rows * cols == 0 {
                "0".into()
            } else {
                let pos = pos.min(rows * cols - 1);
                let exact = self.editor_exact(kind, pos);
                self.element_text(self.editor_cell(kind, pos), exact.as_ref())
            };
            draw_grid(&mut screen, label, &cells, pos, &bottom,
                      !self.editor_input.is_empty());
            return screen;
        }
        if matches!(self.screen, Screen::Expr) {
            let grid = match &self.result {
                Some(Value::Matrix(m)) => Some(m.clone()),
                Some(Value::Vector(v)) => Some(vec![v.clone()]),
                _ => None,
            };
            if let Some(m) = grid {
                let cols = m.first().map_or(0, |r| r.len());
                let pos = self.result_pos.min((m.len() * cols).saturating_sub(1));
                let cells: Vec<Vec<String>> = m.iter().map(|row| {
                    row.iter().map(|&x| cell_format6(x)).collect()
                }).collect();
                let bottom = if cols == 0 {
                    "0".into()
                } else {
                    let exact = self.result_grid_exact.as_ref()
                        .and_then(|g| g.get(pos / cols))
                        .and_then(|r| r.get(pos % cols)).cloned().flatten();
                    self.element_text(m[pos / cols][pos % cols], exact.as_ref())
                };
                draw_grid(&mut screen, "Ans", &cells, pos, &bottom, false);
                return screen;
            }
        }
        // STAT/EQN grid editors and the EQN solution page have
        // their own recorded layouts (see render_stat_editor /
        // render_eqn_editor / render_eqn_solution).
        if matches!(self.screen, Screen::StatEditor) {
            self.render_stat_editor(&mut screen);
            return screen;
        }
        if matches!(self.screen, Screen::EqnEditor) {
            self.render_eqn_editor(&mut screen);
            return screen;
        }
        if matches!(self.screen, Screen::IneqEditor) {
            self.render_ineq_editor(&mut screen);
            return screen;
        }
        if matches!(self.screen, Screen::DistListEditor) {
            self.render_dist_list_editor(&mut screen);
            return screen;
        }
        // DIST parameter prompt, as recorded: "<Type>:<Param>?"
        // in the 9-row face (Inverse Normal shortens to InvrNorm),
        // the retained default at the bottom right; typing replaces
        // the title line with the typed value, default stays.
        if let Screen::Prompt { label, input, kind: PromptKind::DistParam } = &self.screen {
            if input.is_empty() {
                let title = if self.dist_kind == 3 { "InvrNorm" } else { dist_title(self.dist_kind) };
                let heading = format!("{title}:{label}?").replace('i', "\u{E012}");
                draw_text9(&mut screen, 1, 2, &heading);
            } else {
                // Typed DIST value is linear like a CALC prompt
                // (┘1, log(2(8; black-box).
                draw_linear_entry(
                    &mut screen, input,
                    self.prompt_cursor.min(input.len()),
                    true, false,
                    (self.blink_ticks / 20_000) % 2 == 0,
                );
            }
            let default = format_value(
                self.dist_vals.get(self.dist_pos).copied().unwrap_or(0.0),
                self.fix, self.sci, self.norm2, None,
            );
            let x0 = 97usize.saturating_sub(6 * default.chars().count()).max(1);
            draw_text9(&mut screen, x0, 23, &default);
            return screen;
        }
        // DIST result, as recorded for Normal PD: "p=" at the top
        // left (Inverse Normal answers xInv=), value bottom right.
        if self.mode == Mode::Dist {
            if let Screen::List { lines, .. } = &self.screen {
                let label = if self.dist_kind == 3 { "xInv=" } else { "p=" };
                if let Some(value) = lines.first() {
                    // MathIO result layout, so a scientific value
                    // (the recorded Inverse Normal endpoint clamp
                    // -9.99x10^99) draws its x10^ block as one
                    // cell like an ordinary result.
                    let mut probe = screen;
                    if crate::mathio::try_render(
                        &mut probe, label, None, &[], Some((value, false)),
                    ) {
                        return probe;
                    }
                }
                draw_text9(&mut screen, 1, 2, label);
                if let Some(value) = lines.first() {
                    let x0 = 97usize.saturating_sub(6 * value.chars().count()).max(1);
                    draw_text9(&mut screen, x0, 23, value);
                }
                return screen;
            }
        }
        // VERIFY result: the relation on the entry line and
        // TRUE/FALSE at the bottom right, where the empty entry
        // screen shows the literal "TRUE/FALSE" (recorded). The
        // oracle interrupts the evaluation itself with its
        // AC Break screen, so the result layout is the entry
        // layout with the verdict in place of the placeholder.
        if self.mode == Mode::Verify {
            if let Screen::List { title, lines, .. } = &self.screen {
                let _ = crate::mathio::try_render(
                    &mut screen, title, None, &[], None,
                );
                if let Some(verdict) = lines.first() {
                    let x0 = 97usize.saturating_sub(6 * verdict.chars().count());
                    draw_text9(&mut screen, x0, 23, verdict);
                }
                return screen;
            }
            if matches!(self.screen, Screen::Expr) && self.expr.is_empty()
                && self.result.is_none() && self.verify_placeholder
            {
                if crate::mathio::try_render(&mut screen, "", Some(0), &[], None) {
                    draw_text9(&mut screen, 37, 23, "TRUE/FALSE");
                    return screen;
                }
            }
        }
        if self.mode == Mode::Eqn {
            if let Screen::List { lines, scroll, .. } = &self.screen {
                let (lines, scroll) = (lines.clone(), *scroll);
                if self.render_eqn_solution(&mut screen, &lines, scroll) {
                    return screen;
                }
            }
        }
        // STAT calculation screen with nothing typed shows Ans at
        // the bottom right, as recorded (cursor top-left, Ans 0
        // after entering the mode or AC from the editor).
        if self.mode == Mode::Stat
            && matches!(self.screen, Screen::Expr)
            && self.expr.is_empty()
            && self.result.is_none()
        {
            let ans = self.format_cx(self.ans);
            if crate::mathio::try_render(
                &mut screen, "", Some(0), &[], Some((&ans, false)),
            ) {
                return screen;
            }
        }

        // LineIO expression screen (black-box): flat 9-row entry
        // text with a 2-wide full-height cursor (INS overwrite
        // underlines the character instead), Ans on the result
        // line while typing, result right-aligned in the same
        // 9-row face, an exact fraction written 1⌐2. Templates
        // linearise: 2^(3, 1/2+3 capturing into the denominator,
        // log(2 for a log base, √( for a root, the ×10 mark
        // small with the exponent on the baseline, 10^( / e^(
        // with a small base, x⁻¹ / x² as a superscript cell, a
        // mixed fraction with no separator (13/4). Wide entry
        // scrolls in 8-dot columns like MathIO.
        // STAT/MATRIX/VECTOR calculation screens are linear
        // even in MathIO (black-box round 8 lane C: 1/2 and
        // X² draw flat there, Ans stays on the result line).
        if matches!(self.screen, Screen::Expr)
            && ((!self.math_io && matches!(self.mode, Mode::Comp | Mode::Cmplx))
                // STAT token faces keep the MathIO rendering
                // below; typed entry and scalar result faces
                // are linear (2^(3 = 8, √(2 = 1.414..., black-box).
                || (matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector)
                    && !self.expr.is_empty()
                    && (self.result.is_none()
                        || (matches!(self.result, Some(Value::Scalar(_)))
                            && !self.expr.contains('·')
                            && !self.expr.contains("det(")))
                    && !(self.expr.contains('Σ') && !self.expr.contains("Σ("))
                    && !["x\u{304}", "y\u{304}", "x\u{302}", "ŷ",
                         "minX", "maxX", "minY", "maxY", "med", "Q1", "Q3",
                         "σ", "sx", "sy", "Reg", "▶t"]
                        .iter().any(|t| self.expr.contains(t))))
        {
            draw_linear_entry(
                &mut screen,
                &self.expr.clone(),
                self.cursor,
                self.result.is_none(),
                self.overwrite,
                (self.blink_ticks / 20_000) % 2 == 0,
            );
            let result = match self.result_display() {
                Some(text) => text.replace('/', "⌐").replace(' ', "⌐"),
                None if self.ans_bottom
                    || matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector) =>
                    self.format_cx(self.ans),
                None => "0".into(),
            };
            let result = self.disp_text(&result);
            // LineIO complex result wraps: the real part on the
            // middle line, the signed imaginary part on the
            // result line, both right-aligned (black-box 3+4i).
            let wrap = match (self.mode, &self.result) {
                (Mode::Cmplx, Some(Value::Scalar(c)))
                    if c.re != 0.0 && c.im != 0.0
                        && self.result_polar != Some(true)
                        && !result.contains('∠') =>
                {
                    let bytes = result.as_bytes();
                    let mut split = None;
                    for i in 1..bytes.len() {
                        if (bytes[i] == b'+' || bytes[i] == b'-')
                            && bytes[i - 1] != b'^'
                        {
                            split = Some(i);
                        }
                    }
                    split.map(|i| (result[..i].to_string(), result[i..].to_string()))
                }
                _ => None,
            };
            if let Some((re, im)) = wrap {
                let n = re.chars().count() as i32;
                draw_text9(&mut screen, (97 - n * 6).max(1) as usize, 13, &re);
                let n = im.chars().count() as i32;
                draw_text9(&mut screen, (97 - n * 6).max(1) as usize, 23, &im);
            } else if result.contains("×10^") {
                // Scientific result keeps the small ×10 band
                // even on the linear screens (R(3) =
                // 1.35×10^-3, black-box).
                draw_result_value(&mut screen, &result, 23);
            } else {
                let n = result.chars().count() as i32;
                let rx = (97 - n * 6).max(1) as usize;
                draw_text9(&mut screen, rx, 23, &result);
            }
            return screen;
        }
        // MATRIX/VECTOR scalar exact fraction (dot product, det)
        // draws inline with a slash at the bottom right, not
        // stacked (black-box 23/120).
        if matches!(self.mode, Mode::Matrix | Mode::Vector)
            && matches!(self.screen, Screen::Expr)
            && matches!(self.form, ResultForm::Exact)
            && matches!(self.result, Some(Value::Scalar(_)))
        {
            if let Some(exact) = self.result_exact.clone() {
                if exact.contains('/')
                    && !exact.contains(['\u{221a}', '\u{3c0}', ' '])
                    && crate::mathio::try_render(
                        &mut screen, &self.expr, None, &[], None)
                {
                    let x0 = 97usize
                        .saturating_sub(6 * exact.chars().count()).max(1);
                    draw_text9(&mut screen, x0, 23, &exact);
                    return screen;
                }
            }
        }
        // MathIO: stacked fraction/root/power templates on the Expr
        // screen. LineIO, menus, prompts and anything too tall for the
        // LCD keep the flat text rendering below.
        if self.math_io && matches!(self.screen, Screen::Expr) {
            // STAT, BASE-N and MATRIX/VECTOR keep Ans on the
            // result line while typing (recorded Reg/Distr token
            // entry faces, BASE-N Not( entry still showing Dec 0,
            // and vector/023 Abs( entry still showing Ans 0).
            let stat_ans = if self.result.is_none()
                && matches!(self.mode, Mode::Stat | Mode::Matrix | Mode::Vector)
                && !self.expr.is_empty()
            {
                Some((self.format_cx(self.ans), false))
            } else {
                None
            };
            // S\u{21d4}D decimal form of a complex result wraps:
            // the real part on the middle line, the signed
            // imaginary part on the result line (0.5 / +0.5i
            // measured). An initially-decimal result stays on one
            // line and scrolls instead.
            let polar_display = self.result_polar.is_some_and(|p| p)
                || (self.result_polar.is_none() && self.cmplx_polar);
            let wrap_re = match (self.mode, self.form, &self.result) {
                // Polar result wraps only once S⇔D has put it
                // in the two-line form: r on the middle line,
                // ∠θ on the result line (black-box S⇔D polar,
                // conversion command and r∠θ setup alike).
                // A fresh ▶r∠θ conversion / polar-setup result
                // stays on one line (and scrolls if wide).
                (Mode::Cmplx, ResultForm::Decimal, Some(Value::Scalar(c)))
                    if polar_display
                        && self.sd_wrap
                        && c.im != 0.0
                        && self.pol_text.is_none() =>
                {
                    let text = self.format_cx(*c);
                    text.split_once('∠')
                        .map(|(r, th)| (r.to_string(), format!("∠{th}")))
                }
                (Mode::Cmplx, ResultForm::Decimal, Some(Value::Scalar(c)))
                    if c.re != 0.0 && c.im != 0.0
                        && self.sd_wrap
                        && !polar_display
                        && self.pol_text.is_none() =>
                {
                    let text = self.format_cx(*c);
                    // Split at the sign before the imaginary part:
                    // the last + or - that is not an exponent sign.
                    let bytes = text.as_bytes();
                    let mut split = None;
                    for i in 1..bytes.len() {
                        if (bytes[i] == b'+' || bytes[i] == b'-')
                            && bytes[i - 1] != b'^'
                        {
                            split = Some(i);
                        }
                    }
                    split.map(|i| {
                        // The sign between the components draws
                        // at binary width on the wrapped line.
                        let im = text[i..].replacen('-', "\u{2212}", 1);
                        (text[..i].to_string(), im)
                    })
                }
                _ => None,
            };
            let result = if self.mode == Mode::BaseN && self.result.is_none() {
                Some((basen::format_value(
                    self.ans.re as i32 as u32, self.base_kind()), false))
            } else {
                stat_ans.or_else(|| self.result.as_ref().map(|_| {
                    // MATRIX/VECTOR scalar results (dot product,
                    // det) show an exact fraction inline with a
                    // slash, not stacked (black-box 23/120).
                    let exact = matches!(self.form, ResultForm::Exact | ResultForm::Recurring)
                        && !matches!(self.mode, Mode::Matrix | Mode::Vector)
                        && matches!(self.result, Some(Value::Scalar(_)))
                        && self.result_exact.is_some() && self.fact_text.is_none()
                        && self.pol_text.is_none();
                    let text = match &wrap_re {
                        Some((_, im)) => im.clone(),
                        None => self.result_display().unwrap_or_default(),
                    };
                    (self.disp_text(&text), exact)
                }))
            };
            // BASE-N entry/AC and MATRIX/VECTOR AC out of the grid
            // editor show the cursor beside the Ans result on the
            // empty entry line (recorded matrix/008 frame).
            let cursor = if self.result.is_none()
                || (matches!(self.mode, Mode::BaseN | Mode::Matrix | Mode::Vector)
                    && self.expr.is_empty())
            { Some(self.cursor) } else { None };
            let exited: Vec<(usize, usize)> = self.exited.iter()
                .map(|s| (s.outer_start, s.outer_end))
                .collect();
            // Before a whole fraction: full-height cursor at the
            // top level, small (canonical off phase) when the
            // fraction is nested inside another template box.
            let cursor_before = self.before_fraction.map(|outer_start| {
                let nested = template_slots(&self.expr).into_iter().any(|s| {
                    s.outer_start != outer_start
                        && s.start <= outer_start
                        && outer_start < s.end
                });
                (outer_start, if nested || outer_start > 0 { 6 } else { 9 }, self.before_fraction_den)
            });
            if crate::mathio::try_render_recurring(
                &mut screen,
                &self.expr,
                cursor,
                &exited,
                cursor_before,
                result.as_ref().map(|(t, e)| (t.as_str(), *e)),
                self.recurring_truncated(),
                // MATRIX/VECTOR entry is flat text: Abs( is a
                // literal token there, not the COMP bar template
                // (recorded vector/017, vector/023).
                matches!(self.mode, Mode::Matrix | Mode::Vector),
                (self.blink_ticks / 20_000) % 2 == 1,
            ) {
                if let Some((re, _)) = &wrap_re {
                    // Middle line through the result-line layout
                    // so a Sci component compresses its ×10^
                    // (`3.0×10^0` / `+4.0×10^0i`, black-box).
                    let re = self.disp_text(re);
                    if !crate::mathio::draw_result_line(&mut screen, &re, 13) {
                        let x0 = 97usize
                            .saturating_sub(6 * re.chars().count()).max(1);
                        draw_text9(&mut screen, x0, 13, &re);
                    }
                }
                if self.mode == Mode::BaseN {
                    // Dec/Hex/Bin/Oct label above the result line.
                    let label = match self.base_kind() {
                        Base::Dec => "Dec", Base::Hex => "Hex",
                        Base::Bin => "Bin", Base::Oct => "Oct",
                    };
                    for (i, ch) in label.chars().enumerate() {
                        // Bin's i is the plain letter, not the
                        // imaginary unit's italic shape.
                        let g = if ch == 'i' {
                            [4,0,12,4,4,4,4,4,14]
                        } else {
                            glyph9(ch)
                        };
                        for (r, bits) in g.iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    let x = 79 + i * 6 + col;
                                    screen[(13 + r) * 16 + x / 8] |= 0x80 >> (x % 8);
                                }
                            }
                        }
                    }
                    // Hex A-F are not the variable shapes: redraw
                    // their entry and result cells with the measured
                    // double-stem glyphs. The entry is flat text on
                    // a 6-dot pitch from x=1 when it fits the LCD.
                    {
                        let chars: Vec<char> = self.expr.chars().collect();
                        // A scrolled entry still shows its head in
                        // the same cells (hFF+b1010+... measured),
                        // so redraw the visible head cells too.
                        if chars.iter().all(|c| c.is_ascii_alphanumeric() || ('\u{E030}'..='\u{E038}').contains(c)
                                || matches!(c, '+' | '-' | '×' | '÷' | '(' | ')' | ' '))
                        {
                            let mut cell = 0usize;
                            // Letters inside Ans/and/or/xor/xnor/
                            // Not/Neg keep ordinary glyphs; only
                            // hex literal A-F get double-stem.
                            let word_letter = |i: usize| -> bool {
                                let text: String = chars.iter().collect();
                                for w in ["Ans", "and", "or", "xor", "xnor", "Not", "Neg"] {
                                    let mut at = 0;
                                    while let Some(pos) = text[at..].find(w) {
                                        let start = text[..at + pos].chars().count();
                                        if i >= start && i < start + w.len() { return true; }
                                        at += pos + w.len();
                                    }
                                }
                                false
                            };
                            for (i, ch) in chars.iter().enumerate() {
                                // The space before and/or/xor/xnor
                                // takes no entry cell on the device.
                                if *ch == ' '
                                    && chars[..i].iter().rev()
                                        .find(|c| **c != ' ')
                                        .map_or(false, |c| c.is_ascii_alphanumeric())
                                    && chars[i + 1..].iter()
                                        .find(|c| **c != ' ')
                                        .map_or(false, |c| c.is_ascii_alphabetic())
                                {
                                    continue;
                                }
                                let this = cell;
                                cell += 1;
                                if this >= 15 || !matches!(ch, 'A'..='F') || word_letter(i) { continue; }
                                let g = hex_glyph9(*ch);
                                for r in 0..9 {
                                    for col in 0..5 {
                                        let x = 1 + this * 6 + col;
                                        if g[r] & (1 << (4 - col)) != 0 {
                                            screen[(2 + r) * 16 + x / 8] |= 0x80 >> (x % 8);
                                        } else {
                                            screen[(2 + r) * 16 + x / 8] &= !(0x80 >> (x % 8));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if let Some((text, _)) = &result {
                        let chars: Vec<char> = text.chars().collect();
                        for (i, ch) in chars.iter().enumerate() {
                            if !matches!(ch, 'A'..='F') { continue; }
                            let x0 = 96 - (chars.len() - i) * 6 + 1;
                            let g = hex_glyph9(*ch);
                            for r in 0..9 {
                                for col in 0..5 {
                                    let x = x0 + col;
                                    if g[r] & (1 << (4 - col)) != 0 {
                                        screen[(23 + r) * 16 + x / 8] |= 0x80 >> (x % 8);
                                    } else {
                                        screen[(23 + r) * 16 + x / 8] &= !(0x80 >> (x % 8));
                                    }
                                }
                            }
                        }
                    }
                }
                return screen;
            }
        }
        // SOLVE result, as recorded: equation on the entry line,
        // X= / root on the middle line, L-R= / residual on the
        // bottom line, values right-aligned in the result face
        // (scientific form included, via a scratch result band).
        if let Screen::Solve { expr, value, lr } = &self.screen {
            // A tall equation (superscript, radical, fraction)
            // sits one row higher than a plain entry, its base
            // rows 3..11, so the X= line keeps its band.
            let mut eq = [0u8; 512];
            if crate::mathio::try_render(&mut eq, expr, None, &[], None) {
                let shift = if eq[12 * 16..13 * 16].iter().any(|b| *b != 0) {
                    1
                } else {
                    0
                };
                for row in 1..13 {
                    let src = row * 16;
                    let dst = (row - shift) * 16;
                    for i in 0..16 {
                        screen[dst + i] |= eq[src + i];
                    }
                }
            }
            draw_text9(&mut screen, 1, 13, "X=");
            draw_result_value(&mut screen, value, 13);
            draw_text9(&mut screen, 1, 23, "L\u{2212}R=");
            draw_result_value(&mut screen, lr, 23);
            return screen;
        }
        // CALC/SOLVE prompts, as recorded: untyped, the label
        // (`X=?`, `A=?`, `Solve for X`) on the entry line and the
        // stored value bottom-right; typed, the input alone with
        // its cursor, stored value still bottom-right.
        if let Screen::Prompt { label, input, kind } = &self.screen {
            let stored = match kind {
                PromptKind::CalcVar(var) | PromptKind::SolveVar(var) => {
                    "ABCDEFMXY".find(*var)
                        .map(|i| self.format_cx(self.vars[i]))
                }
                PromptKind::SolveGuess => Some(self.format_cx(self.vars[7])),
                _ => None,
            };
            if let Some(stored) = stored {
                if input.is_empty() {
                    let heading = match kind {
                        PromptKind::SolveGuess => "Solve for X".to_string(),
                        _ => format!("{}?", &label[..label.len() - 1]),
                    };
                    draw_text9(&mut screen, 1, 2, &heading);
                    draw_result_value(&mut screen, &stored, 23);
                } else {
                    // Typed prompt input is linear on the device
                    // (┘1, √(2, 2^(3, log(2), not MathIO templates
                    // (black-box CALC-prompt fraction geometry).
                    draw_linear_entry(
                        &mut screen,
                        input,
                        self.prompt_cursor.min(input.len()),
                        true,
                        false,
                        (self.blink_ticks / 20_000) % 2 == 0,
                    );
                    draw_result_value(&mut screen, &stored, 23);
                }
                return screen;
            }
        }
        // TABLE prompts are entry-style, as the recorded frames
        // show: f(X)=/g(X)= label and typed function on the 9-row
        // entry line with a 2-wide cursor (no placeholder box);
        // Start?/End?/Step? label on the entry line and the
        // default value right-aligned on the result line, and
        // typing replaces the label with the typed value while
        // the default stays on the result line.
        if let Screen::Prompt { label, input, kind } = &self.screen {
            let rendered = match kind {
                PromptKind::TableFunc(_) if input.is_empty() => {
                    draw_text9(&mut screen, 1, 2, label);
                    let cx = label.chars().count() * 6;
                    for y in 2..11 {
                        for x in cx..cx + 2 {
                            screen[y * 16 + x / 8] |= 0x80 >> (x % 8);
                        }
                    }
                    true
                }
                PromptKind::TableFunc(_) => {
                    let text = format!("{label}{input}");
                    let cur = self.prompt_cursor.min(input.len());
                    let cursor = label.len() + cur;
                    // Abs( draws its bars in the TABLE prompt
                    // too (black-box `f(X)=|X|`), like COMP.
                    let ok = crate::mathio::try_render(
                        &mut screen, &text, Some(cursor), &[], None,
                    );
                    // Recorded cursor faces the generic inverted
                    // cell misses: at the start of the function
                    // the bar is solid over the label's `=`, and
                    // in front of a ²/³ it does not show at all
                    // (the small-slot blink-off phase). Simple
                    // one-line functions only; taller templates
                    // keep the generic cursor.
                    let simple = !input.contains(['/', '√', '^', '(', '∫', 'Σ']);
                    if ok && simple && cur == 0 {
                        let y0 = if input.contains(['\u{b2}', '\u{b3}']) { 4 } else { 2 };
                        for y in y0..y0 + 9 {
                            for x in 30..32 {
                                screen[y * 16 + x / 8] |= 0x80 >> (x % 8);
                            }
                        }
                    } else if ok && simple
                        && input[cur..].starts_with(['\u{b2}', '\u{b3}'])
                    {
                        let mut plain = [0u8; 512];
                        if crate::mathio::try_render(&mut plain, &text, None, &[], None) {
                            let x0 = 30 + input[..cur].chars().count() * 6;
                            for y in 4..13 {
                                for x in x0..x0 + 2 {
                                    let bit = 0x80u8 >> (x % 8);
                                    if plain[y * 16 + x / 8] & bit != 0 {
                                        screen[y * 16 + x / 8] |= bit;
                                    } else {
                                        screen[y * 16 + x / 8] &= !bit;
                                    }
                                }
                            }
                        }
                    }
                    ok
                }
                PromptKind::TableStart | PromptKind::TableEnd | PromptKind::TableStep => {
                    let v = match kind {
                        PromptKind::TableStart => self.table_range[0],
                        PromptKind::TableEnd => self.table_range[1],
                        _ => self.table_range[2],
                    };
                    let default = format_value(v, None, None, false, None);
                    if input.is_empty() {
                        draw_text9(&mut screen, 1, 2, label);
                        let x0 = 96 - default.chars().count() * 6 + 1;
                        draw_text9(&mut screen, x0, 23, &default);
                        true
                    } else {
                        // Typed Start/End/Step value is linear
                        // like a CALC prompt (black-box).
                        draw_linear_entry(
                            &mut screen, input,
                            self.prompt_cursor.min(input.len()),
                            true, false,
                            (self.blink_ticks / 20_000) % 2 == 0,
                        );
                        let x0 = 96 - default.chars().count() * 6 + 1;
                        draw_text9(&mut screen, x0, 23, &default);
                        true
                    }
                }
                _ => false,
            };
            if rendered {
                return screen;
            }
        }
        if self.mode == Mode::Table && self.table_break == 0 {
            if let Screen::List { title, lines, scroll } = &self.screen {
                // Settled TABLE is a grid like the STAT editor
                // (black-box 1-row generation): x | f(X) (| g(X))
                // columns, row numbers, inverted cursor cell,
                // its value bottom-right.
                let two = title.contains("g(X)");
                let cols = if two { 3 } else { 2 };
                for i in 0..=cols {
                    let x = 10 + 28 * i;
                    for y in 1..=24 { set_dot(&mut screen, x, y); }
                }
                draw_editor_label(&mut screen, 21, 2, "x");
                draw_editor_label(&mut screen, 45, 2, "f(X)");
                if two { draw_editor_label(&mut screen, 73, 2, "g(X)"); }
                let cells: Vec<Vec<String>> = lines.iter()
                    .map(|l| l.split("  ").map(|c| c.to_string()).collect())
                    .collect();
                let pos = self.result_pos
                    .min(((lines.len() + 1) * cols).saturating_sub(1));
                let (crow, ccol) = (pos / cols, pos % cols);
                let scroll = if crow < *scroll { crow } else if crow >= *scroll + 3 { crow - 2 } else { *scroll };
                for r in 0..3 {
                    let row = scroll + r;
                    if row >= lines.len() { continue; }
                    let y = 8 + 6 * r;
                    draw_editor_text(&mut screen, 8, y, &(row + 1).to_string(), false);
                    for c in 0..cols {
                        if let Some(text) = cells[row].get(c) {
                            let text = fit_editor_cell(text, 6, false);
                            let text = text.trim_start();
                            if !text.is_empty() {
                                draw_editor_text(&mut screen, 35 + 28 * c, y, text, false);
                            }
                        }
                    }
                }
                if crow >= scroll && crow < scroll + 3 {
                    let r = crow - scroll;
                    for y in 7 + 6 * r..=12 + 6 * r {
                        for x in 12 + 28 * ccol..=35 + 28 * ccol {
                            set_dot(&mut screen, x, y);
                        }
                    }
                    if let Some(text) = cells.get(crow).and_then(|r| r.get(ccol)) {
                        let text = fit_editor_cell(text, 6, false);
                        let text = text.trim_start();
                        if !text.is_empty() {
                            draw_editor_text(&mut screen, 35 + 28 * ccol, 8 + 6 * r, text, true);
                        }
                    }
                }
                if let Some(value) = cells.get(crow).and_then(|r| r.get(ccol)) {
                    let x0 = 97usize.saturating_sub(6 * value.chars().count()).max(1);
                    draw_text(&mut screen, x0, 25, value);
                }
                return screen;
            }
        }
        if self.table_break > 0 && matches!(self.screen, Screen::List { .. }) {
            for (row, line) in ["AC Break", "", "[AC]  :Cancel", "[◀][▶]:Goto"]
                .iter().enumerate()
            {
                draw_text(&mut screen, 1, row * 8 + 1, line);
            }
            return screen;
        }
        if let Screen::Confirm { action, done } = &self.screen {
            let lines: [&str; 4] = if *done {
                ["", if *action == 3 { "   Reset All" } else { "   Complete!" },
                 "", " Press [AC] Key"]
            } else {
                [match action {
                    1 => "Clear Setup?",
                    2 | 4 => "Clear Memory?",
                    _ => "Reset All?",
                }, "", "[=]   :Yes", "[AC]  :Cancel"]
            };
            for (row, line) in lines.iter().enumerate() {
                draw_text(&mut screen, 1, row * 8 + 1, line);
            }
            return screen;
        }
        if matches!(self.screen, Screen::Contrast) {
            draw_text(&mut screen, 1, 1, "CONTRAST");
            draw_text(&mut screen, 1, 17, "LIGHT");
            draw_text(&mut screen, 73, 17, "DARK");
            draw_text(&mut screen, 7, 25, "[◀]");
            draw_text(&mut screen, 73, 25, "[▶]");
            return screen;
        }
        if let Screen::Menu { title, items, kind } = &self.screen {
            if matches!(kind, MenuKind::Mode | MenuKind::Mode2) {
                // 7-row menu face, inverted number boxes, two
                // columns: box at the column edge, name starting
                // 9 dots in, as on the recorded mode-menu frame
                // (which shows 1-8; 9:VERIFY is below the fold).
                for (i, item) in items.iter().take(8).enumerate() {
                    let (x0, y0) = ((i % 2) * 48, (i / 2) * 8);
                    for y in y0..y0 + 7 {
                        for x in x0..x0 + 7 {
                            screen[(y + 1) * 16 + x / 8] ^= 0x80 >> (x % 8);
                        }
                    }
                    let mut chars = item.chars();
                    if let Some(d) = chars.next() {
                        // The digit is cut out of the box's five
                        // middle rows; top/bottom stay solid.
                        for (r, bits) in glyph_box_digit(d).iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    let x = x0 + 1 + col;
                                    screen[(y0 + r + 2) * 16 + x / 8] ^= 0x80 >> (x % 8);
                                }
                            }
                        }
                    }
                    let text: String = chars.skip_while(|c| *c == ':').collect();
                    for (ci, ch) in text.chars().take(if *kind == MenuKind::Mode2 && x0 > 0 { 5 } else { 6 }).enumerate() {
                        for (r, bits) in glyph_menu7(ch).iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    let x = x0 + 9 + ci * 6 + col;
                                    if x < 96 {
                                        screen[(y0 + r + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                                    }
                                }
                            }
                        }
                    }
                }
                return screen;
            }
            // EQN type menu: one item per row (the equations are
            // too wide for two columns), subscript n dropped a
            // row, as on the recorded eqn/001 frame.
            if *kind == MenuKind::EqnType {
                for (i, item) in items.iter().enumerate() {
                    let y0 = i * 8 + 1;
                    let mut prev = ' ';
                    for (ci, ch) in item.chars().enumerate() {
                        let dy = if ch == 'n' && matches!(prev, 'a' | 'b' | 'c' | 'd') {
                            1
                        } else {
                            0
                        };
                        for (r, bits) in glyph6(ch).iter().enumerate().take(6 - dy) {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    let x = 1 + ci * 6 + col;
                                    let y = y0 + dy + r + 1;
                                    if x < 96 && y < 32 {
                                        screen[y * 16 + x / 8] |= 0x80 >> (x % 8);
                                    }
                                }
                            }
                        }
                        prev = ch;
                    }
                }
                return screen;
            }
            // Other menus: 6-row face, two columns, no title except
            // the Matrix/Vector pickers and dimension prompts
            // ("Matrix?", "MatA(m×n) m×n?"). The dimension menu
            // shows items 1-6; the 1-row dimensions are on the
            // scrolled page, renumbered (recorded matrix/074).
            let title = match kind {
                MenuKind::MatrixDimWhich | MenuKind::MatrixDataWhich
                | MenuKind::VectorDimWhich | MenuKind::VectorDataWhich
                | MenuKind::MatrixDim | MenuKind::MatrixDim2 | MenuKind::VectorDim
                | MenuKind::SetupFix | MenuKind::SetupSci | MenuKind::SetupNorm
                | MenuKind::SetupCmplx | MenuKind::SetupFreq | MenuKind::SetupTable
                | MenuKind::SetupRdec | MenuKind::SetupDisp | MenuKind::SetupDisplay => Some(title.as_str()),
                MenuKind::Clr => Some("Clear?"),
                MenuKind::Const => Some("CONSTANT"),
                MenuKind::Conv => Some("CONVERSION"),
                _ => None,
            };
            let mut row = 0;
            if let Some(title) = title {
                draw_text(&mut screen, 1, 1, title);
                row = 1;
            }
            // Menus whose items are too wide for a half-LCD column
            // (the EQN/INEQ formula menus, as recorded for EQN)
            // stack in a single column, one item per 8-row band.
            let single_column = items.iter().any(|item| item.chars().count() > 8);
            for (i, item) in items.iter().enumerate() {
                let (x0, y0) = if single_column {
                    (1, (row + i) * 8 + 1)
                } else {
                    (1 + (i % 2) * 48, (row + i / 2) * 8 + 1)
                };
                if y0 > 25 { break; }
                draw_text(&mut screen, x0, y0, item);
            }
            if matches!(kind, MenuKind::Const | MenuKind::Conv) {
                // Two-digit entry slots, bottom right: brackets and
                // digit underlines (recorded CONST/CONV faces).
                let mut plot = |x: usize, y: usize| {
                    screen[(y + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                };
                for x in 74..=76 { plot(x, 21); plot(x, 29); }
                for x in 92..=94 { plot(x, 21); plot(x, 29); }
                for y in 22..=28 { plot(74, y); plot(94, y); }
                // A typed first digit sits in the left slot in the
                // full-size face and its underline goes away; the
                // right slot keeps its underline (recorded faces).
                match self.const_conv_first {
                    Some(d) => {
                        let ch = char::from_digit(d as u32, 10).unwrap();
                        for (r, bits) in crate::font::glyph9(ch).iter().enumerate() {
                            for col in 0..5 {
                                if bits & (1 << (4 - col)) != 0 {
                                    plot(79 + col, 21 + r);
                                }
                            }
                        }
                    }
                    None => {
                        for x in 79..=83 { plot(x, 29); }
                    }
                }
                for x in 85..=89 { plot(x, 29); }
            }
            return screen;
        }
        let lines = self.display_lines();
        for (row, line) in lines.iter().take(4).enumerate() {
            draw_text(&mut screen, 1, row * 8 + 1, line);
        }
        // Flat (LineIO / MathIO fallback) cursor: an inverted cell
        // in insert mode, an underline under the character that
        // typing would replace in INS overwrite mode. No cursor is
        // shown over a result.
        if matches!(self.screen, Screen::Expr)
            && self.result.is_none()
            && !self.expr.is_empty()
        {
            let idx = self.expr[..self.cursor.min(self.expr.len())].chars().count();
            let (row, col) = (idx / 16, idx % 16);
            if row < 4 {
                for dx in 0..5 {
                    let x = col * 6 + dx + 1;
                    if self.overwrite {
                        let y = row * 8 + 7;
                        screen[(y + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                    } else {
                        for y in row * 8 + 1..row * 8 + 7 {
                            screen[(y + 1) * 16 + x / 8] ^= 0x80 >> (x % 8);
                        }
                    }
                }
            }
        }
        screen
    }
    /// STAT data editor, dot-for-dot from the recorded frames:
    /// vertical column separators at x=10/38/66/94 running the
    /// full grid height (VRAM rows 1..=24), column headers in the
    /// 3x5 editor face at rows 2..=6, three data rows on a 6-row
    /// pitch from row 8, row numbers right-aligned ending at x=8,
    /// values right-aligned ending at x=35/63/91 (six editor
    /// glyphs on a 4-dot pitch), and the cursor cell a solid
    /// inverted rectangle (x=12..=35 per column, rows 7..=12 per
    /// data row) with its stored value knocked out. A typed,
    /// uncommitted value shows on the bottom entry line instead.
    fn render_stat_editor(&self, screen: &mut [u8; 512]) {
        let columns = self.stat_columns();
        let labels = ["x", "y", "FREQ"];
        for i in 0..=columns.len() {
            let x = 10 + 28 * i;
            for y in 1..=24 {
                set_dot(screen, x, y);
            }
        }
        for (col, &cell) in columns.iter().enumerate() {
            let label = labels[cell];
            let x0 = if label.chars().count() == 1 {
                21 + 28 * col
            } else {
                17 + 28 * col
            };
            draw_editor_label(screen, x0, 2, label);
        }
        let cell_text = |row: usize, col: usize| -> String {
            let cell = columns[col];
            let cells = self.stat_cells.get(row);
            let entered = cells.map_or(false, |c| c.iter().any(Option::is_some));
            match cells.and_then(|c| c[cell]) {
                Some(v) => fit_editor_cell(&cell_format6(v), 6, false)
                    .trim_start()
                    .to_string(),
                None if entered && cell == 2 => "1".into(),
                None if entered => "0".into(),
                None => String::new(),
            }
        };
        for r in 0..3 {
            let row = self.stat_scroll + r;
            if row >= self.stat_limit() {
                continue;
            }
            let y = 8 + 6 * r;
            draw_editor_text(screen, 8, y, &(row + 1).to_string(), false);
            for col in 0..columns.len() {
                let text = cell_text(row, col);
                if !text.is_empty() {
                    draw_editor_text(screen, 35 + 28 * col, y, &text, false);
                }
            }
        }
        // Cursor cell: solid rectangle, stored value knocked out.
        let (crow, ccol) = self.stat_cursor;
        if crow >= self.stat_scroll && crow < self.stat_scroll + 3 {
            let r = crow - self.stat_scroll;
            for y in 7 + 6 * r..=12 + 6 * r {
                for x in 12 + 28 * ccol..=35 + 28 * ccol {
                    set_dot(screen, x, y);
                }
            }
            let text = cell_text(crow, ccol);
            if !text.is_empty() {
                draw_editor_text(screen, 35 + 28 * ccol, 8 + 6 * r, &text, true);
            }
        }
        if !self.stat_input.is_empty() {
            draw_text(screen, 1, 25, &linear_input_text(&self.stat_input));
        } else {
            // Cursor cell value bottom-right (black-box), like
            // EQN/INEQ editors; blank line shows nothing.
            let text = cell_text(crow, ccol);
            if !text.is_empty() {
                let value = format_value(
                    text.parse::<f64>().unwrap_or(0.0),
                    self.fix, self.sci, self.norm2, None);
                let x0 = 97usize.saturating_sub(6 * value.chars().count()).max(1);
                draw_text(screen, x0, 25, &value);
            }
        }
    }
    /// EQN coefficient editor, dot-for-dot from the recorded
    /// frames: a/b/c(/d) headers in the 3x5 editor face, one row
    /// per equation on a 6-row pitch from VRAM row 8 (row numbers
    /// only for the simultaneous systems), values right-aligned
    /// ending at x=35/63/91, a frame of left/right verticals
    /// (x=10 and x=94) with inward corner ticks around the grid,
    /// the cursor cell a solid inverted rectangle with its stored
    /// coefficient knocked out, and the bottom entry line showing
    /// the typed value at the left or, when not typing, the cursor
    /// cell's value at the right. Four-column grids (3 unknowns /
    /// cubic) keep the same 28-dot pitch and scroll horizontally:
    /// a/b/c while the cursor is in a-c, b/c/d once it reaches d.
    fn render_eqn_editor(&self, screen: &mut [u8; 512]) {
        let (rows, cols) = self.eqn_dims();
        let labels = ["a", "b", "c", "d"];
        let (crow, ccol) = (self.eqn_pos / cols, self.eqn_pos % cols);
        let start = ccol.saturating_sub(2).min(cols.saturating_sub(3));
        let visible = (start..(start + 3).min(cols)).collect::<Vec<_>>();
        let rect_x = |vis: usize| 12 + 28 * vis;
        let value_end = |vis: usize| rect_x(vis) + 23;
        for (vis, &col) in visible.iter().enumerate() {
            draw_editor_label(screen, 21 + 28 * vis, 2, labels[col]);
        }
        let cell_text = |i: usize| -> String {
            fit_editor_cell(
                &cell_format6(self.eqn_coeffs.get(i).copied().unwrap_or(0.0)),
                6,
                false,
            )
            .trim_start()
            .to_string()
        };
        for r in 0..rows {
            let y = 8 + 6 * r;
            if rows > 1 {
                draw_editor_text(screen, 8, y, &(r + 1).to_string(), false);
            }
            for (vis, &col) in visible.iter().enumerate() {
                draw_editor_text(screen, value_end(vis), y, &cell_text(r * cols + col), false);
            }
        }
        // Grid frame: left vertical always; right vertical only
        // when the window reaches the last column. Corner ticks
        // mark the true grid edges, not a scrolled window edge.
        let (top, bottom) = (7, 6 + 6 * rows);
        let reaches_end = start + visible.len() >= cols;
        for y in top..=bottom {
            set_dot(screen, 10, y);
            if reaches_end {
                set_dot(screen, 94, y);
            }
        }
        for y in [top, bottom] {
            if start == 0 {
                set_dot(screen, 11, y);
            }
            if reaches_end {
                set_dot(screen, 93, y);
            }
        }
        // Cursor cell: solid rectangle, stored value knocked out.
        if crow < rows {
            let vis = ccol - start;
            for y in 7 + 6 * crow..=12 + 6 * crow {
                for x in rect_x(vis)..=value_end(vis) {
                    set_dot(screen, x, y);
                }
            }
            draw_editor_text(
                screen,
                value_end(vis),
                8 + 6 * crow,
                &cell_text(self.eqn_pos),
                true,
            );
        }
        // Bottom entry line.
        if !self.eqn_input.is_empty() {
            draw_text(screen, 1, 25, &linear_input_text(&self.eqn_input));
        } else {
            let value = format_value(
                self.eqn_coeffs.get(self.eqn_pos).copied().unwrap_or(0.0),
                self.fix,
                self.sci,
                self.norm2,
                None,
            );
            let len = value.chars().count();
            let x0 = 97usize.saturating_sub(6 * len).max(1);
            draw_text(screen, x0, 25, &value);
        }
    }
    /// INEQ coefficient editor, dot-for-dot from the recorded
    /// frames: the EQN one-row grid (a/b/c headers, cursor cell
    /// inverted, bottom entry line), the chosen formula
    /// right-aligned under the grid in the 6-row face, and for a
    /// cubic a three-column window that scrolls so the cursor
    /// column stays visible (d enters from the right).
    fn render_ineq_editor(&self, screen: &mut [u8; 512]) {
        let cols = self.ineq_degree + 1;
        let labels = ["a", "b", "c", "d"];
        let pos = self.ineq_pos.min(cols - 1);
        let first = if cols <= 3 { 0 } else { pos.saturating_sub(2).min(cols - 3) };
        let rect_x = |vis: usize| 12 + 28 * vis;
        let value_end = |vis: usize| rect_x(vis) + 23;
        let cell_text = |i: usize| -> String {
            fit_editor_cell(
                &cell_format6(self.ineq_coeffs.get(i).copied().unwrap_or(0.0)),
                6,
                false,
            )
            .trim_start()
            .to_string()
        };
        for vis in 0..3.min(cols) {
            let col = first + vis;
            draw_editor_label(screen, 21 + 28 * vis, 2, labels[col]);
            draw_editor_text(screen, value_end(vis), 8, &cell_text(col), false);
        }
        // Grid frame: verticals with corner ticks; a side with
        // more columns beyond it keeps only the corner ticks.
        for y in 7..=12 {
            set_dot(screen, 10, y);
            if first + 3 >= cols {
                set_dot(screen, 94, y);
            }
        }
        for y in [7, 12] {
            if first == 0 {
                set_dot(screen, 11, y);
            }
            if first + 3 >= cols {
                set_dot(screen, 93, y);
            }
        }
        // Cursor cell: solid rectangle, stored value knocked out.
        let vis = pos - first;
        for y in 7..=12 {
            for x in rect_x(vis)..=value_end(vis) {
                set_dot(screen, x, y);
            }
        }
        draw_editor_text(screen, value_end(vis), 8, &cell_text(pos), true);
        // Formula under the grid, right-aligned.
        let formula = ineq_formula(self.ineq_degree, Some(self.ineq_rel));
        let x0 = 97usize.saturating_sub(6 * formula.chars().count()).max(1);
        draw_text(screen, x0, 13, &formula);
        // Bottom entry line.
        if !self.ineq_input.is_empty() {
            let text = linear_input_text(&self.ineq_input);
            draw_text(screen, 1, 25, &text);
            let cx = text.chars().count() * 6;
            for y in 26..31 {
                for x in cx..cx + 2 {
                    set_dot(screen, x, y);
                }
            }
        } else {
            let value = format_value(
                self.ineq_coeffs.get(pos).copied().unwrap_or(0.0),
                self.fix,
                self.sci,
                self.norm2,
                None,
            );
            let x0 = 97usize.saturating_sub(6 * value.chars().count()).max(1);
            draw_text(screen, x0, 25, &value);
        }
    }
    /// DIST List editor, dot-for-dot from the recorded frames:
    /// vertical separators at x=10/38/66 (VRAM rows 1..=24), the
    /// x header in the 3x5 editor face, Ans in the same face at
    /// x=45, the Bpd/Bcd/Ppd/Pcd header in the 6-row menu face at
    /// x=71, three data rows on a 6-row pitch from row 8 with row
    /// numbers ending at x=8, values right-aligned ending at
    /// x=35/63/91, the cursor cell a solid rectangle (x=12..=35)
    /// with its stored x knocked out, and the typed value on the
    /// bottom entry line.
    fn render_dist_list_editor(&self, screen: &mut [u8; 512]) {
        for i in 0..3 {
            let x = 10 + 28 * i;
            for y in 1..=24 {
                set_dot(screen, x, y);
            }
        }
        draw_editor_label(screen, 21, 2, "x");
        draw_editor_label(screen, 45, 2, "Ans");
        draw_text(screen, 71, 1, dist_list_label(self.dist_kind));
        let cell_text = |v: Option<f64>| -> String {
            v.map_or(String::new(), |v| {
                fit_editor_cell(&cell_format6(v), 6, false).trim_start().to_string()
            })
        };
        for r in 0..3 {
            let row = self.dist_list_scroll + r;
            let y = 8 + 6 * r;
            draw_editor_text(screen, 8, y, &(row + 1).to_string(), false);
            let x_text = cell_text(self.dist_list.get(row).copied().flatten());
            if !x_text.is_empty() {
                draw_editor_text(screen, 35, y, &x_text, false);
            }
            let r_text = cell_text(self.dist_list_results.get(row).copied().flatten());
            if !r_text.is_empty() {
                draw_editor_text(screen, 91, y, &r_text, false);
            }
        }
        if self.dist_list_pos >= self.dist_list_scroll
            && self.dist_list_pos < self.dist_list_scroll + 3
        {
            let r = self.dist_list_pos - self.dist_list_scroll;
            for y in 7 + 6 * r..=12 + 6 * r {
                for x in 12..=35 {
                    set_dot(screen, x, y);
                }
            }
            let text = cell_text(self.dist_list.get(self.dist_list_pos).copied().flatten());
            if !text.is_empty() {
                draw_editor_text(screen, 35, 8 + 6 * r, &text, true);
            }
        }
        if !self.dist_list_input.is_empty() {
            let text = linear_input_text(&self.dist_list_input);
            draw_text(screen, 1, 25, &text);
            let cx = text.chars().count() * 6;
            for y in 26..31 {
                for x in cx..cx + 2 {
                    set_dot(screen, x, y);
                }
            }
        } else if let Some(v) = self.dist_list.get(self.dist_list_pos).copied().flatten() {
            let value = format_value(v, self.fix, self.sci, self.norm2, None);
            let x0 = 97usize.saturating_sub(6 * value.chars().count()).max(1);
            draw_text(screen, x0, 25, &value);
        }
    }
    /// One EQN solution page, as recorded: the label (`X=`) on the
    /// entry line and the value at the bottom right, with the
    /// scroll-down indicator lit while more solutions follow.
    /// `scroll` is the line index of the current page. Returns
    /// false for message screens (No/Infinite Solution), which
    /// keep the flat text rendering.
    fn render_eqn_solution(
        &self,
        screen: &mut [u8; 512],
        lines: &[String],
        scroll: usize,
    ) -> bool {
        let Some((label, value, consumed)) = eqn_solution_page(lines, scroll) else {
            return false;
        };
        if scroll + consumed < lines.len() {
            screen[10] |= 0x08;
        }
        // Label in the 9-row entry face at the top left; value in
        // the same face at the bottom right. A fraction/radical
        // value goes through the MathIO result layout instead
        // (its entry line is then cleared for the label).
        if value.contains('/') || value.contains('√') {
            if !crate::mathio::try_render(screen, "", None, &[], Some((&value, true))) {
                return false;
            }
            for y in 1..=12 {
                for x in 0..96 {
                    clear_dot(screen, x, y);
                }
            }
        } else {
            let chars: Vec<char> = value.chars().collect();
            for (i, ch) in chars.iter().enumerate() {
                let x0 = 91usize
                    .checked_sub(6 * (chars.len() - 1 - i))
                    .unwrap_or(1);
                for (dy, bits) in glyph9(*ch).iter().enumerate() {
                    for dx in 0..5 {
                        if bits & (1 << (4 - dx)) != 0 {
                            set_dot(screen, x0 + dx, 23 + dy);
                        }
                    }
                }
            }
        }
        for (i, ch) in label.chars().enumerate() {
            for (dy, bits) in glyph9(ch).iter().enumerate() {
                for dx in 0..5 {
                    if bits & (1 << (4 - dx)) != 0 {
                        set_dot(screen, 1 + 6 * i + dx, 2 + dy);
                    }
                }
            }
        }
        true
    }
    /// Character widths of the editor columns on the 16-char LCD.
    fn stat_column_widths(&self) -> &'static [usize] {
        // Two chars are the row-number margin, as on the device.
        match self.stat_columns().len() {
            1 => &[14],
            2 => &[7, 7],
            _ => &[5, 4, 5],
        }
    }
    /// The editor grid: a column-header line (x / y / FREQ) and
    /// three row-numbered data lines from the scroll position.
    /// Values are
    /// right-aligned in their column; the cursor cell is marked
    /// with `>` (and inverted in the pixel rendering) and shows
    /// the uncommitted input while typing. A line that has been
    /// entered shows the defaults for its unentered cells (y 0,
    /// FREQ 1); blank lines below the data show nothing.
    fn stat_display_lines(&self) -> Vec<String> {
        let columns = self.stat_columns();
        let widths = self.stat_column_widths();
        let labels = ["x", "y", "FREQ"];
        let mut lines = vec![format!("  {}", columns.iter().zip(widths)
            .map(|(&cell, &w)| format!("{:>w$}", labels[cell]))
            .collect::<String>()).trim_end().to_string()];
        for row in self.stat_scroll..self.stat_scroll + 3 {
            if row >= self.stat_limit() {
                lines.push(String::new());
                continue;
            }
            let cells = self.stat_cells.get(row);
            let entered = cells.map_or(false, |c| c.iter().any(Option::is_some));
            let mut line = format!("{:<2}", row + 1);
            for (col, (&cell, &w)) in columns.iter().zip(widths).enumerate() {
                let cursor = (row, col) == self.stat_cursor;
                let text = if cursor && !self.stat_input.is_empty() {
                    self.stat_input.clone()
                } else {
                    match cells.and_then(|c| c[cell]) {
                        Some(v) => format_value(v, None, None, false, None),
                        None if entered && cell == 2 => "1".into(),
                        None if entered => "0".into(),
                        None => String::new(),
                    }
                };
                // Keep the tail of an over-wide value/input visible.
                let room = if cursor { w - 1 } else { w };
                let text: String = {
                    let chars: Vec<char> = text.chars().collect();
                    if chars.len() > room {
                        chars[chars.len() - room..].iter().collect()
                    } else {
                        text
                    }
                };
                if cursor {
                    line.push_str(&format!(">{:>room$}", text));
                } else {
                    line.push_str(&format!("{:>w$}", text));
                }
            }
            lines.push(line.trim_end().to_string());
        }
        lines
    }
    fn display_lines(&self) -> Vec<String> {
        match &self.screen {
            Screen::StatEditor => self.stat_display_lines(),
            Screen::Error(e) => vec![e.clone(), String::new(), "[AC]  :Cancel".into(), "[◀][▶]:Goto".into()],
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
            Screen::Editor(kind) => self.editor_layout(*kind).0,
            Screen::EqnEditor => self.eqn_layout().0,
            Screen::IneqEditor => {
                let labels = ["a", "b", "c", "d"];
                let cols = self.ineq_degree + 1;
                let cells: Vec<String> = (0..cols).map(|i| {
                    if i == self.ineq_pos && !self.ineq_input.is_empty() {
                        self.ineq_input.clone()
                    } else {
                        cell_format6(self.ineq_coeffs.get(i).copied().unwrap_or(0.0))
                    }
                }).collect();
                vec![
                    labels[..cols].join(" "),
                    cells.join(" "),
                    ineq_formula(self.ineq_degree, Some(self.ineq_rel)),
                ]
            }
            Screen::DistListEditor => {
                let mut lines = vec![format!("x Ans {}", dist_list_label(self.dist_kind))];
                for (i, cell) in self.dist_list.iter().enumerate() {
                    let x = cell.map_or(String::new(), |v| cell_format6(v).trim().to_string());
                    let r = self.dist_list_results.get(i).copied().flatten()
                        .map_or(String::new(), |v| format_value(v, self.fix, self.sci, self.norm2, None));
                    lines.push(format!("{} {} {}", i + 1, x, r).trim_end().to_string());
                }
                if !self.dist_list_input.is_empty() {
                    lines.push(self.dist_list_input.clone());
                }
                lines
            }
            Screen::Solve { expr, value, lr } => vec![
                display_expr(expr),
                format!("X={value}"),
                format!("L-R={lr}"),
            ],
            Screen::Prompt { label, input, kind } => {
                // Start?/End?/Step? show their default value until
                // something is typed over it. CALC/SOLVE prompts
                // show the stored value on the bottom line.
                let stored = match kind {
                    PromptKind::CalcVar(var) | PromptKind::SolveVar(var) => {
                        "ABCDEFMXY".find(*var)
                            .map(|i| self.format_cx(self.vars[i]))
                    }
                    PromptKind::SolveGuess => Some(self.format_cx(self.vars[7])),
                    _ => None,
                };
                if let Some(stored) = stored {
                    let heading = match kind {
                        PromptKind::SolveGuess => "Solve for X".to_string(),
                        // Recorded CALC prompt face is `X?`, no `=`.
                        _ => format!("{}?", &label[..label.len() - 1]),
                    };
                    return if input.is_empty() {
                        vec![heading, stored]
                    } else {
                        vec![display_expr(input), stored]
                    };
                }
                let shown = if input.is_empty() {
                    match kind {
                        PromptKind::TableStart => format_value(self.table_range[0], None, None, false, None),
                        PromptKind::TableEnd => format_value(self.table_range[1], None, None, false, None),
                        PromptKind::TableStep => format_value(self.table_range[2], None, None, false, None),
                        _ => String::new(),
                    }
                } else {
                    input.clone()
                };
                vec![label.clone(), format!("{}■", shown)]
            }
            Screen::List { title, lines, scroll } => {
                if self.table_break > 0 {
                    return vec!["AC Break".into(), String::new(),
                                "[AC]  :Cancel".into(), "[◀][▶]:Goto".into()];
                }
                let mut out = vec![title.clone()];
                out.extend(lines.iter().skip(*scroll).take(3).cloned());
                out
            }
            Screen::Confirm { action, done } => {
                if *done {
                    vec![String::new(),
                         if *action == 3 { "   Reset All".into() } else { "   Complete!".into() },
                         String::new(), " Press [AC] Key".into()]
                } else {
                    vec![match action {
                            1 => "Clear Setup?".into(),
                            2 | 4 => "Clear Memory?".into(),
                            _ => "Reset All?".into(),
                         },
                         String::new(), "[=]   :Yes".into(), "[AC]  :Cancel".into()]
                }
            }
            Screen::Contrast => vec![
                "CONTRAST".into(), String::new(),
                "LIGHT          DARK".into(), " [◀]          [▶]".into(),
            ],
            Screen::QrCheck { .. } => vec![
                "ID".into(), "847A-0000-".into(),
                "0000-0000-".into(), "0000-0000".into(),
            ],
            Screen::Expr => {
                if self.fact_blank || self.off_blank { return vec![String::new()]; }
                let mut lines = Vec::new();
                let shown = if self.expr.is_empty() {
                    "■".to_string()
                } else {
                    display_expr(&self.expr)
                };
                for chunk in wrap16(&shown) { lines.push(chunk); }
                if let Some(r) = &self.result {
                    match r {
                        Value::Scalar(_) => {
                            let text = self.result_display().unwrap_or_default();
                            while lines.len() < 3 { lines.push(String::new()); }
                            lines.push(format!("{:>16}", truncate16(&text)));
                        }
                        // MatAns screen: expression, then one row per line.
                        Value::Matrix(m) => {
                            lines.truncate(1);
                            let fmt = |x: f64| format_value(x, self.fix, self.sci, self.norm2, None);
                            for row in m {
                                lines.push(truncate16(&format!("[{}]",
                                    row.iter().map(|x| fmt(*x)).collect::<Vec<_>>().join(" "))));
                            }
                        }
                        // VctAns screen: expression, then one component per line.
                        Value::Vector(v) => {
                            lines.truncate(1);
                            let fmt = |x: f64| format_value(x, self.fix, self.sci, self.norm2, None);
                            for x in v {
                                lines.push(format!("{:>16}", truncate16(&fmt(*x))));
                            }
                        }
                    }
                }
                lines
            }
        }
    }
}

/// Cursor position in box `to` at the same character column the
/// cursor occupies in box `from`, clamped to the box.
/// Sexagesimal display of a degree value: 12°34'56", with
/// fractional seconds trimmed to the display precision.
fn format_dms(v: f64) -> String {
    let sign = if v < 0.0 { "-" } else { "" };
    let a = v.abs();
    let mut d = a.trunc();
    let mut m = ((a - d) * 60.0).trunc();
    let mut s = (a - d) * 3600.0 - m * 60.0;
    // Round seconds to 8 decimal places so float dust from a
    // DMS literal (12°34'56" = 12.582222…) lands on 56.
    s = (s * 1e8).round() / 1e8;
    if s >= 60.0 { s -= 60.0; m += 1.0; }
    if m >= 60.0 { m -= 60.0; d += 1.0; }
    let s_text = if s == s.trunc() {
        format!("{}", s as i64)
    } else {
        let t = format!("{s:.8}");
        t.trim_end_matches('0').trim_end_matches('.').to_string()
    };
    format!("{sign}{}°{}′{s_text}″", d as i64, m as i64)
}

/// Whether the expression has a ° at bracket depth zero (a DMS
/// calculation, as opposed to sin(30°) whose result is plain).
fn top_level_dms(text: &str) -> bool {
    // A whole DMS literal displays in DMS form, as do DMS+DMS,
    // DMS\u{d7}scalar and DMS\u{f7}scalar (manual corpus); but
    // 1\u{b0}30\u{2032}+1 answers the exact 5/2 (black-box).
    let has_dms = |t: &str| t.contains('\u{b0}') || t.contains('\u{2032}');
    if !has_dms(text) || text.contains('\u{25ba}') {
        return false;
    }
    // Split top-level + / - (not leading, not in brackets).
    let mut terms: Vec<String> = vec![String::new()];
    let mut depth = 0i32;
    for (i, c) in text.char_indices() {
        match c {
            '(' | '[' | GROUP_OPEN => depth += 1,
            ')' | ']' | GROUP_CLOSE => depth -= 1,
            '+' | '-' if depth == 0 && i > 0 => terms.push(String::new()),
            _ => {}
        }
        if !(matches!(c, '+' | '-') && depth == 0 && i > 0) {
            terms.last_mut().unwrap().push(c);
        }
    }
    if terms.len() > 1 {
        return terms.iter().all(|t| has_dms(t));
    }
    // Single term: DMS literal, or DMS as first \u{d7}/\u{f7} factor.
    let term = &terms[0];
    let first_factor = term.split(['\u{d7}', '\u{f7}', '/']).next().unwrap_or(term);
    if !has_dms(first_factor) {
        return false;
    }
    let literal = first_factor.trim().trim_start_matches('-')
        .replace(['\u{2032}', '\u{2033}'], "\u{b0}");
    let mut parts = literal.split('\u{b0}');
    let Some(first) = parts.next() else { return false };
    let number = |t: &str| {
        !t.is_empty()
            && t.chars().all(|c| c.is_ascii_digit() || c == '.')
            && t.matches('.').count() <= 1
    };
    if !number(first) {
        return false;
    }
    let rest: Vec<&str> = parts.collect();
    !rest.is_empty() && rest.len() <= 3 && rest.iter().enumerate().all(|(i, part)| {
        number(part) || (part.is_empty() && i == rest.len() - 1)
    })
}

fn values_close(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Scalar(x), Value::Scalar(y)) =>
            (x.re - y.re).abs() < 1e-9 && (x.im - y.im).abs() < 1e-9,
        (Value::Matrix(x), Value::Matrix(y)) =>
            x.len() == y.len() && x.iter().zip(y).all(|(r, s)|
                r.len() == s.len() && r.iter().zip(s).all(|(p, q)| (p - q).abs() < 1e-9)),
        (Value::Vector(x), Value::Vector(y)) =>
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| (p - q).abs() < 1e-9),
        _ => false,
    }
}
fn disc_pow_sqrt(v: Cx) -> Cx {
    if v.re >= 0.0 { Cx::r(v.re.sqrt()) } else { Cx::new(0.0, (-v.re).sqrt()) }
}
/// Cubic roots by the depressed-cubic closed form (the same
/// discriminant split the INEQ solver uses for its real roots).
/// An iterative solver cannot represent multiple roots: it
/// returned a spurious complex pair around a double root and
/// three scattered values around a triple root, where the
/// device shows the repeated real root. Here a vanishing
/// discriminant yields the exact double/triple root, a positive
/// one the real root plus conjugate pair, and a negative one
/// three real roots by the trigonometric form.
fn cubic_roots(a: f64, b: f64, c: f64, d: f64) -> Vec<Cx> {
    if a == 0.0 { return vec![Cx::r(0.0)]; }
    let (b, c, d) = (b / a, c / a, d / a);
    let p = c - b * b / 3.0;
    let q = 2.0 * b * b * b / 27.0 - b * c / 3.0 + d;
    let shift = -b / 3.0;
    let disc = (q / 2.0).powi(2) + (p / 3.0).powi(3);
    let scale = ((q / 2.0).powi(2)).max(((p / 3.0).powi(3)).abs());
    if disc > 1e-12 * scale {
        let s = disc.sqrt();
        let u = (-q / 2.0 + s).cbrt();
        let v = (-q / 2.0 - s).cbrt();
        vec![
            Cx::r(u + v + shift),
            Cx::new(-(u + v) / 2.0 + shift, (3.0f64.sqrt() / 2.0) * (u - v)),
            Cx::new(-(u + v) / 2.0 + shift, -(3.0f64.sqrt() / 2.0) * (u - v)),
        ]
    } else if disc < -1e-12 * scale {
        let m = 2.0 * (-p / 3.0).sqrt();
        let cos3 = ((3.0 * q) / (2.0 * p) * (-3.0 / p).sqrt()).clamp(-1.0, 1.0);
        let theta = cos3.acos() / 3.0;
        (0..3)
            .map(|k| Cx::r(
                m * (theta - 2.0 * std::f64::consts::PI * k as f64 / 3.0).cos() + shift,
            ))
            .collect()
    } else {
        // Multiple root: t = 2*cbrt(-q/2) once, t = -cbrt(-q/2)
        // twice (all three equal when p = q = 0, the triple root).
        let u = (-q / 2.0).cbrt();
        vec![Cx::r(2.0 * u + shift), Cx::r(-u + shift), Cx::r(-u + shift)]
    }
}
/// The expression as text surfaces show it: structural grouping
/// markers read as the parentheses they scope, and a literal `)`
/// typed in a radical reads as itself. The MathIO renderer is the
/// only surface that distinguishes them.
fn display_expr(expr: &str) -> String {
    let expr: String = expr.chars().map(|c| match c {
        '\u{E030}' => 'A', '\u{E031}' => 'B', '\u{E032}' => 'C',
        '\u{E033}' => 'D', '\u{E034}' => 'E', '\u{E035}' => 'F',
        '\u{E036}' => 'M', '\u{E037}' => 'X', '\u{E038}' => 'Y',
        '\u{E051}' => '×',
        _ => c,
    }).collect();
    expr.replace(LITERAL_CLOSE, ")")
        .replace(ALPHA_FRAC, "\u{f7}R")
        .replace(GROUP_OPEN, "(")
        .replace(GROUP_CLOSE, ")")
}

/// Closers for templates left open at the end of `expr`, innermost
/// first. A log base box closes as `](` (the argument follows); a
/// root box as `]`; any other open paren as `)`.
fn open_template_closers(expr: &str) -> Vec<&'static str> {
    open_closers(expr).into_iter().map(|(close, _)| close).collect()
}

/// Open closers with whether `=` shows them on the entry line:
/// function/template parens are filled in (`sin(30` shows
/// `sin(30)`), a plain typed paren is not (`(1+2` stays, arith/039).
fn open_closers(expr: &str) -> Vec<(&'static str, bool)> {
    let mut stack: Vec<(&'static str, bool)> = Vec::new();
    let chars: Vec<char> = expr.chars().collect();
    for (i, c) in chars.iter().enumerate() {
        match c {
            '(' => {
                let prev = if i == 0 { None } else { Some(chars[i - 1]) };
                let shown = prev.is_some_and(|p| {
                    p == ']'
                });
                stack.push((")", shown));
            }
            '[' => {
                let is_log_base = i >= 4 && chars[i - 4..i] == ['l', 'o', 'g', '_'];
                stack.push((if is_log_base { "](" } else { "]" }, false));
            }
            // Structural grouping closes with its own marker and
            // never shows on the entry line.
            c if *c == GROUP_OPEN => { stack.push(("\u{2}", false)); }
            ')' | ']' => { stack.pop(); }
            c if *c == GROUP_CLOSE => { stack.pop(); }
            _ => {}
        }
    }
    stack
}
fn template_close(expr: &str) -> Option<&'static str> {
    open_template_closers(expr).last().copied()
}
/// `=` auto-closes open templates: sin(30, (1+2, log_[2](8 and
/// 3√[27 all evaluate without the closing key, as on the device.
/// An exact text that is a plain integer (`3`, `0/1`): under
/// Fix/Sci it follows the decimal face, unlike a true fraction.
fn exact_is_integer(t: &str) -> bool {
    if t.contains(['√', 'π']) { return false; }
    let one = |t: &str| {
        let t = t.trim().trim_start_matches('-');
        match t.split_once('/') {
            Some((n, d)) => !n.is_empty()
                && n.chars().all(|c| c.is_ascii_digit()) && d == "1",
            None => !t.is_empty() && t.chars().all(|c| c.is_ascii_digit()),
        }
    };
    // Integer complex components follow Fix/Sci too
    // (Fix2 chosen after 3+4i shows 3.00+4.00i, black-box).
    if let Some(im) = t.strip_suffix('i') {
        if let Some(at) = im.rfind(['+', '-']).filter(|&at| at > 0) {
            // An omitted coefficient is 1 (`1+i`, `3-i`).
            let coeff = &im[at + 1..];
            return one(&im[..at]) && (coeff.is_empty() || one(coeff));
        }
        return im.is_empty() || im == "-" || one(im);
    }
    one(t)
}
fn auto_close(expr: &str) -> String {
    let mut out = expr.to_string();
    for close in open_template_closers(expr).into_iter().rev() {
        out.push_str(close);
        if close == "](" { out.push(')'); }
    }
    out
}

/// The entry line as `=` leaves it: auto-closed for evaluation,
/// but a plain unclosed paren stays unclosed on screen.
fn auto_close_display(expr: &str) -> String {
    let mut out = expr.to_string();
    for (close, shown) in open_closers(expr).into_iter().rev() {
        if shown {
            out.push_str(close);
            if close == "](" { out.push(')'); }
        }
    }
    out
}
/// Split a multi-statement (`1+1:2+2`) at top-level colons. Returns
/// the first statement and the rest, or None for a single statement.
/// An exact value as a re-parseable expression, for substituting
/// Ans/variables into the exact evaluator.
fn exact_expr(e: &Exact) -> String {
    if let Some(p) = e.pi {
        return format!("(({}/{})\u{3c0})", p.n, p.d);
    }
    if e.terms.is_empty() {
        return "0".into();
    }
    let parts: Vec<String> = e.terms.iter().map(|(rad, coeff)| {
        if *rad == 1 {
            format!("({}/{})", coeff.n, coeff.d)
        } else {
            format!("(({}/{})\u{221a}({}))", coeff.n, coeff.d, rad)
        }
    }).collect();
    format!("({})", parts.join("+"))
}
fn exact_cx_expr(e: &ExactCx) -> String {
    if e.im.is_zero() {
        exact_expr(&e.re)
    } else {
        format!("({}+({})i)", exact_expr(&e.re), exact_expr(&e.im))
    }
}
/// Replace a standalone variable letter (not part of a name like
/// Ans/MatA/sin) with its exact expression.
fn replace_standalone_var(text: &str, name: &str, value: &str) -> String {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut out = String::new();
    let mut last = 0;
    for (k, (i, c)) in chars.iter().enumerate() {
        if c.to_string() != name {
            continue;
        }
        let prev_ok = k == 0 || !chars[k - 1].1.is_alphabetic();
        let next_ok = k + 1 >= chars.len() || !chars[k + 1].1.is_alphabetic();
        if prev_ok && next_ok {
            out.push_str(&text[last..*i]);
            out.push_str(value);
            last = i + c.len_utf8();
        }
    }
    out.push_str(&text[last..]);
    out
}
fn split_statements(text: &str) -> Option<(String, Vec<String>)> {
    let mut depth = 0i32;
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    for c in text.chars() {
        match c {
            '(' | '[' | GROUP_OPEN => { depth += 1; cur.push(c); }
            ')' | ']' | GROUP_CLOSE => { depth -= 1; cur.push(c); }
            ':' if depth == 0 => { parts.push(std::mem::take(&mut cur)); }
            _ => cur.push(c),
        }
    }
    if parts.is_empty() { return None; }
    parts.push(cur);
    let first = parts.remove(0);
    Some((first, parts))
}

/// Variables CALC prompts for: A-F, M, X, Y in order of first
/// appearance, skipping letters inside function/matrix names.
fn calc_variables(expr: &str) -> Vec<char> {
    let chars: Vec<char> = expr.chars().collect();
    let mut vars: Vec<char> = Vec::new();
    for (i, c) in chars.iter().enumerate() {
        if !"ABCDEFMXY".contains(*c) { continue; }
        let prev_alpha = i > 0 && chars[i - 1].is_alphabetic();
        let next_alpha = chars.get(i + 1).map_or(false, |n| n.is_alphabetic());
        if prev_alpha || next_alpha { continue; }
        if !vars.contains(c) { vars.push(*c); }
    }
    vars
}
fn var_index(code: u32) -> Option<usize> {
    match code { 4=>Some(0), 20=>Some(1), 36=>Some(2), 52=>Some(3), 68=>Some(4), 84=>Some(5), 83=>Some(6), 51=>Some(7), 67=>Some(8), _=>None }
}
/// Solve a small linear system (rows are coefficients + rhs).
/// Err distinguishes the manual's two messages: inconsistent
/// systems have "No Solution", dependent consistent ones have
/// "Infinite Solutions".
fn solve_linear(rows: &[Vec<f64>]) -> Result<Vec<f64>, &'static str> {
    let n = rows.len();
    let mut m: Vec<Vec<f64>> = rows.to_vec();
    let scale = m.iter().flatten().fold(0.0f64, |acc, v| acc.max(v.abs()));
    let tol = 1e-12 * scale.max(1.0);
    let mut rank = 0;
    let mut pivot_col = vec![usize::MAX; n];
    for col in 0..n {
        let piv = (rank..n).max_by(|&x, &y| {
            m[x][col].abs().partial_cmp(&m[y][col].abs()).unwrap()
        }).unwrap();
        if m[piv][col].abs() <= tol { continue; }
        m.swap(rank, piv);
        pivot_col[rank] = col;
        let d = m[rank][col];
        for k in col..=n { m[rank][k] /= d; }
        for row in 0..n {
            if row != rank && m[row][col] != 0.0 {
                let f = m[row][col];
                for k in col..=n { m[row][k] -= f * m[rank][k]; }
            }
        }
        rank += 1;
        if rank == n { break; }
    }
    for row in &m {
        if row[..n].iter().all(|v| v.abs() <= tol) && row[n].abs() > tol {
            return Err("No Solution");
        }
    }
    if rank < n { return Err("Infinite Solutions"); }
    let mut xs = vec![0.0; n];
    for (row, &col) in pivot_col.iter().enumerate() {
        xs[col] = m[row][n];
    }
    Ok(xs)
}
/// Simple rational for a value, if one matches to display
/// precision with a modest denominator.
fn rat_approx(x: f64) -> Option<Rat> {
    if !x.is_finite() { return None; }
    // Continued-fraction convergents.
    let (mut n0, mut n1) = (0i128, 1i128);
    let (mut d0, mut d1) = (1i128, 0i128);
    let mut v = x;
    for _ in 0..32 {
        let a = v.floor();
        if a.abs() > 1e12 { return None; }
        let a = a as i128;
        let (n, d) = (a.checked_mul(n1)?.checked_add(n0)?,
                      a.checked_mul(d1)?.checked_add(d0)?);
        // A modest denominator only: with a 100k cap and a
        // 1e-10 tolerance an irrational such as sqrt(2) matched
        // 114243/80782 and displayed as that fraction instead of
        // its decimal. True simple rationals match far tighter.
        if d > 10_000 { return None; }
        (n0, n1) = (n1, n);
        (d0, d1) = (d1, d);
        if (x - n as f64 / d as f64).abs() <= 5e-13 * x.abs().max(1.0) {
            return Rat::new(n, d);
        }
        let frac = v - v.floor();
        if frac.abs() < 1e-15 { break; }
        v = 1.0 / frac;
    }
    None
}
fn rat_text(r: Rat) -> String {
    if r.d == 1 { format!("{}", r.n) } else { format!("{}/{}", r.n, r.d) }
}
/// n = k²·m with m squarefree (n > 0).
fn squarefree(n: i128) -> (i128, i128) {
    let (mut k, mut m, mut f) = (1i128, n, 2i128);
    while f * f <= m {
        while m % (f * f) == 0 {
            m /= f * f;
            k *= f;
        }
        f += if f == 2 { 1 } else { 2 };
    }
    (k, m)
}
fn eqn_count(kind: usize) -> usize { match kind { 1=>6, 2=>12, 3=>3, _=>4 } }
fn dist_labels(kind: usize) -> &'static [&'static str] {
    match kind {
        1 => &["x=", "σ=", "μ="],
        2 => &["Lower=", "Upper=", "σ=", "μ="],
        3 => &["Area=", "σ=", "μ="],
        4 | 5 => &["x=", "N=", "p="],
        _ => &["x=", "μ="],
    }
}
/// Initial DIST parameter defaults, as recorded on the prompts:
/// σ starts at 1, everything else at 0.
fn dist_defaults(kind: usize) -> Vec<f64> {
    dist_labels(kind).iter()
        .map(|label| if *label == "σ=" { 1.0 } else { 0.0 })
        .collect()
}
/// INEQ formula text, with the relation when one is chosen:
/// `aX²+bX+c>0` / `aX³+bX²+cX+d≤0`.
fn ineq_formula(degree: usize, rel: Option<Rel>) -> String {
    let base = if degree == 2 { "aX²+bX+c" } else { "aX³+bX²+cX+d" };
    match rel {
        Some(Rel::Gt) => format!("{base}>0"),
        Some(Rel::Lt) => format!("{base}<0"),
        Some(Rel::Ge) => format!("{base}≥0"),
        Some(Rel::Le) => format!("{base}≤0"),
        None => base.into(),
    }
}
/// Result-column header of the DIST List editor, as recorded.
fn dist_list_label(kind: usize) -> &'static str {
    match kind {
        4 => "Bpd",
        5 => "Bcd",
        6 => "Ppd",
        _ => "Pcd",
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
/// Does `token` occur in `s` not flanked by letters (so the n in
/// sin( and the r in PreAns do not count as STAT tokens)?
fn standalone_token(s: &str, token: &str) -> bool {
    s.match_indices(token).any(|(i, _)| {
        let before_ok = s[..i].chars().last().map_or(true, |c| !c.is_alphabetic());
        let after_ok = s[i + token.len()..].chars().next().map_or(true, |c| !c.is_alphabetic());
        before_ok && after_ok
    })
}
fn replace_standalone(s: &str, token: &str, replacement: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find(token) {
        let before_ok = rest[..i].chars().last().map_or(true, |c| !c.is_alphabetic());
        let after_ok = rest[i + token.len()..].chars().next().map_or(true, |c| !c.is_alphabetic());
        out.push_str(&rest[..i]);
        out.push_str(if before_ok && after_ok { replacement } else { token });
        rest = &rest[i + token.len()..];
    }
    out.push_str(rest);
    out
}
/// Start of the operand a postfix estimate (ŷ/x̂) applies to: a
/// parenthesised group, a number, or a name such as Ans or Σx. A
/// leading unary minus is included (`-5ŷ` estimates at x=-5).
fn postfix_operand_start(s: &str, end: usize) -> Option<usize> {
    let before = &s[..end];
    let last = before.chars().last()?;
    let mut start = if last == ')' || last == GROUP_CLOSE {
        let mut depth = 0i32;
        let mut found = None;
        for (i, c) in before.char_indices().rev() {
            match c {
                ')' | GROUP_CLOSE => depth += 1,
                '(' | GROUP_OPEN => {
                    depth -= 1;
                    if depth == 0 { found = Some(i); break; }
                }
                _ => {}
            }
        }
        found?
    } else if last.is_ascii_digit() || last == '.' {
        let mut start = end;
        for (i, c) in before.char_indices().rev() {
            if c.is_ascii_digit() || c == '.' { start = i; } else { break; }
        }
        start
    } else if last.is_alphabetic() || last == '²' || last == '\u{304}' {
        // Names: Ans, X, Σx, Σx², x̄, RegA, ...
        let mut start = end;
        for (i, c) in before.char_indices().rev() {
            if c.is_alphanumeric() || c == 'Σ' || c == 'σ' || c == '²' || c == '\u{304}' {
                start = i;
            } else {
                break;
            }
        }
        start
    } else {
        return None;
    };
    if start > 0 && s[..start].ends_with('-') {
        let minus = start - 1;
        let unary = s[..minus].chars().last().map_or(true, |c| "+-×÷/(,".contains(c) || c == GROUP_OPEN);
        if unary { start = minus; }
    }
    Some(start)
}
/// Byte index of a Distr normalized-variate `t` postfix: a `t`
/// directly after a value (digit, `.`, `)`, `²`, `³`) and not
/// followed by a letter or `(` (so tan(, Int(, ... never match).
fn find_t_postfix(s: &str) -> Option<usize> {
    // The Distr menu inserts `▶t`; a bare typed `t` postfix is
    // still accepted for text entered through the host API.
    if let Some(i) = s.find("▶t") {
        let before_ok = s[..i].chars().last()
            .map_or(false, |p| p.is_ascii_digit() || matches!(p, '.' | ')' | GROUP_CLOSE | '²' | '³'));
        let after_ok = s[i + 4..].chars().next()
            .map_or(true, |n| !n.is_alphabetic() && n != '(' && n != GROUP_OPEN);
        if before_ok && after_ok { return Some(i); }
    }
    s.char_indices().find_map(|(i, c)| {
        if c != 't' {
            return None;
        }
        let before_ok = s[..i]
            .chars()
            .last()
            .map_or(false, |p| p.is_ascii_digit() || matches!(p, '.' | ')' | GROUP_CLOSE | '²' | '³'));
        let after_ok = s[i + 1..]
            .chars()
            .next()
            .map_or(true, |n| !n.is_alphabetic() && n != '(' && n != GROUP_OPEN);
        (before_ok && after_ok).then_some(i)
    })
}
/// Standard normal CDF Φ(x) for the STAT Distr P/Q/R functions,
/// via the Abramowitz-Stegun 7.1.26 erf approximation
/// (|ε| ≤ 1.5e-7). The device's own P/Q/R tail values match this
/// approximation at five significant digits where they differ
/// from the true CDF (see expand_stat), so it is used here only;
/// DIST Normal CD keeps the accurate CDF in ineq_dist.
fn norm_cdf(x: f64) -> f64 {
    if x < -8.0 {
        return 0.0;
    }
    if x > 8.0 {
        return 1.0;
    }
    let t = x / std::f64::consts::SQRT_2;
    let sign = if t < 0.0 { -1.0 } else { 1.0 };
    let a = t.abs();
    let u = 1.0 / (1.0 + 0.3275911 * a);
    let poly = (((1.061405429 * u - 1.453152027) * u + 1.421413741) * u
        - 0.284496736)
        * u
        + 0.254829592;
    let erf = sign * (1.0 - poly * u * (-a * a).exp());
    0.5 * (1.0 + erf)
}
/// Upper tail R(x) for x >= 0 from the same A&S approximation,
/// evaluated as the tail product itself so far tails keep
/// their digits instead of cancelling against 1.
fn norm_tail(x: f64) -> f64 {
    let a = x / std::f64::consts::SQRT_2;
    let u = 1.0 / (1.0 + 0.3275911 * a);
    let poly = (((1.061405429 * u - 1.453152027) * u + 1.421413741) * u
        - 0.284496736)
        * u
        + 0.254829592;
    0.5 * poly * u * (-a * a).exp()
}
fn matching_paren(s: &str, open: usize) -> Option<usize> {
    let mut depth = 0;
    for (i, c) in s.char_indices().skip_while(|(i, _)| *i < open) {
        match c { '(' | GROUP_OPEN => depth += 1, ')' | GROUP_CLOSE => { depth -= 1; if depth == 0 { return Some(i); } } _ => {} }
    }
    None
}
fn split_top(s: &str) -> Vec<String> {
    let mut parts = Vec::new(); let mut depth = 0; let mut cur = String::new();
    for c in s.chars() {
        match c { '(' | GROUP_OPEN => depth += 1, ')' | GROUP_CLOSE => depth -= 1, ',' if depth == 0 => { parts.push(cur.clone()); cur.clear(); continue; } _ => {} }
        cur.push(c);
    }
    parts.push(cur);
    parts
}
/// Shorten/pad one editor cell to the shared column width,
/// right-aligned. `tail` (the cell being typed into) keeps the
/// last characters so new keystrokes stay visible; a stored
/// value keeps its head, preserving a ×10^ exponent tail.
/// The grid cell number format (MATRIX/VECTOR/EQN editors),
/// measured behaviour: a six-position field. Plain decimal
/// truncated to six positions (never rounded; a trailing point
/// is dropped, so 12345.678 reads `12345` and 0.012345678 reads
/// `0.0123`) while |v| >= 0.01 and the integer part has at most
/// six digits; otherwise scientific `d.d×10^n` with the mantissa
/// truncated to the positions left after the ×10 block (two
/// positions), the exponent digits, and a leading minus. A
/// negative exponent's minus takes no position of its own.
fn cell_format6(v: f64) -> String {
    if v == 0.0 { return "0".into(); }
    if !v.is_finite() { return "ERROR".into(); }
    let neg = v < 0.0;
    let a = v.abs();
    let int_digits = if a < 1.0 { 0 } else { a.log10().floor() as i32 + 1 };
    if a >= 0.01 && int_digits <= 6 {
        // Enough decimals that truncation, not rounding, decides.
        let raw = format!("{:.10}", v);
        let raw = raw.trim_end_matches('0').trim_end_matches('.');
        let mut t: String = raw.chars().take(6).collect();
        if t.ends_with('.') { t.pop(); }
        if t == "-0" { return "0".into(); }
        return t;
    }
    let exp = a.log10().floor() as i32;
    // Significant digits from the mantissa, truncated.
    let mantissa = a / 10f64.powi(exp);
    let digits_raw = format!("{:.10}", mantissa).replace('.', "");
    let digits = digits_raw.trim_end_matches('0');
    let digits = if digits.is_empty() { "1" } else { digits };
    let room = 6 - 2 - exp.abs().to_string().len() as i32 - if neg { 1 } else { 0 };
    let mut mant = String::new();
    mant.push(digits.chars().next().unwrap());
    if room >= 3 && digits.len() > 1 {
        mant.push('.');
        mant.extend(digits.chars().skip(1).take((room - 2) as usize));
    }
    while mant.ends_with('.') || (mant.contains('.') && mant.ends_with('0')) {
        mant.pop();
    }
    format!("{}{}×10^{}", if neg { "-" } else { "" }, mant, exp)
}
fn fit_editor_cell(text: &str, width: usize, tail: bool) -> String {
    let chars: Vec<char> = text.chars().collect();
    // x10^ draws as two editor glyphs, not four characters.
    let glyphs = chars.len()
        - if text.contains("×10^-") { 3 } else if text.contains("×10^") { 2 } else { 0 };
    if chars.len() <= width {
        return format!("{:>width$}", text, width = width);
    }
    if glyphs <= width {
        return text.to_string();
    }
    if tail {
        return chars[chars.len() - width..].iter().collect();
    }
    if let Some((mantissa, exp)) = text.split_once("×10^") {
        let exp_part = format!("×10^{}", exp);
        let keep = width.saturating_sub(exp_part.chars().count());
        if keep >= 1 {
            let head: String = mantissa.chars().take(keep).collect();
            return format!("{}{}", head, exp_part);
        }
    }
    chars[..width].iter().collect()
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
/// Draw the MATRIX/VECTOR grid screen in VRAM coordinates
/// (row 0 is the indicator strip): the small label at the top
/// left, a bracketed grid whose cells are six 3x5 glyph
/// positions on a 28-dot column pitch and 6-dot row pitch,
/// right-aligned, the highlighted element inverted over its
/// 24x6 cell rectangle, and `bottom` right-aligned on the
/// entry line under the grid in the 5x6 face. A scientific
/// cell (`1.2×10^6`) spends two positions on the tiny raised
/// ×10 block, and a negative exponent's minus sits over that
/// block's second position, as recorded.
fn draw_grid(screen: &mut [u8; 512], label: &str, cells: &[Vec<String>],
             highlight: usize, bottom: &str, bottom_left: bool) {
    fn dot(screen: &mut [u8; 512], x: usize, y: usize) {
        if x < 96 && y < 32 {
            screen[y * 16 + x / 8] |= 0x80 >> (x % 8);
        }
    }
    fn glyph3(screen: &mut [u8; 512], x0: usize, y0: usize, rows: [u8; 5]) {
        for (dy, bits) in rows.iter().enumerate() {
            for dx in 0..3 {
                if bits & (1 << (2 - dx)) != 0 {
                    dot(screen, x0 + dx, y0 + dy);
                }
            }
        }
    }
    for (i, ch) in label.chars().enumerate() {
        glyph3(screen, 2 + i * 4, 2, glyph_cell(ch));
    }
    let rows = cells.len();
    let cols = cells.first().map_or(0, |r| r.len());
    if rows == 0 || cols == 0 {
        return;
    }
    let top = 7;
    let bottom_y = 12 + 6 * (rows - 1);
    let right = 10 + 28 * cols;
    for y in top..=bottom_y {
        dot(screen, 10, y);
        dot(screen, right, y);
    }
    for x in [11, right - 1] {
        dot(screen, x, top);
        dot(screen, x, bottom_y);
    }
    // One glyph position of a cell: a character, or half of the
    // tiny ×10 block (the second half carries a negative
    // exponent's minus on its top row).
    enum Pos { Ch(char), Times10A, Times10B(bool) }
    for (r, row) in cells.iter().enumerate() {
        for (c, text) in row.iter().enumerate() {
            let positions: Vec<Pos> = match text.split_once("×10^") {
                Some((mantissa, exp)) => {
                    let (neg, exp) = match exp.strip_prefix('-') {
                        Some(rest) => (true, rest),
                        None => (false, exp),
                    };
                    let mut v: Vec<Pos> = mantissa.chars().map(Pos::Ch).collect();
                    v.push(Pos::Times10A);
                    v.push(Pos::Times10B(neg));
                    v.extend(exp.chars().map(Pos::Ch));
                    v
                }
                None => text.chars().map(Pos::Ch).collect(),
            };
            let shown = &positions[positions.len().saturating_sub(6)..];
            let start = 6 - shown.len();
            for (k, pos) in shown.iter().enumerate() {
                let x0 = 13 + 28 * c + 4 * (start + k);
                let y0 = 8 + 6 * r;
                let rows5 = match pos {
                    Pos::Ch(ch) => glyph_cell(*ch),
                    Pos::Times10A => [0, 0, 5, 1, 1],
                    Pos::Times10B(neg) => [if *neg { 3 } else { 0 }, 0, 7, 5, 7],
                };
                glyph3(screen, x0, y0, rows5);
            }
        }
    }
    let (hr, hc) = (highlight / cols, highlight % cols);
    for y in 7 + 6 * hr..=12 + 6 * hr {
        for x in 12 + 28 * hc..=35 + 28 * hc {
            screen[y * 16 + x / 8] ^= 0x80 >> (x % 8);
        }
    }
    let tail: String = {
        let chars: Vec<char> = bottom.chars().collect();
        chars[chars.len().saturating_sub(16)..].iter().collect()
    };
    let n = tail.chars().count();
    if n > 0 {
        // Typed cell input sits at the left of the line under the
        // grid; the highlighted element's value at the right.
        let x = if bottom_left { 1 } else { 97 - 6 * n };
        draw_text(screen, x, 25, &tail);
    }
}
/// MODE 0 QR modules (see the QrCheck render arm): version 3,
/// EC level Q, mask 4, payload https://edu.casio.com.
const QR_CHECK_MATRIX: [&str; 29] = [
    "11111110011010011001101111111",
    "10000010001100010001001000001",
    "10111010110110010110001011101",
    "10111010001110100000101011101",
    "10111010100100001110001011101",
    "10000010110001101101101000001",
    "11111110101010101010101111111",
    "00000000010000011000100000000",
    "01001010101100111001110110100",
    "11000101111100111111000100011",
    "11011010111010111011010110101",
    "00111000101101000101110011011",
    "00011110101001111100100101001",
    "01000101110100110010001010101",
    "11001010101101011100111010011",
    "00110101100100010110101101000",
    "00110110001011010011000010011",
    "11100100111101001001110011101",
    "00101110010101001000100001101",
    "00001001011010100110000011001",
    "11010110000010010101111111010",
    "00000000111010111111100010101",
    "11111110010010010011101010001",
    "10000010010100001001100011001",
    "10111010100001101001111110001",
    "10111010011100100010000100010",
    "10111010000110110101110001111",
    "10000010101110011110000101011",
    "11111110001111101100001011010",
];
/// Set one LCD dot; `y` is the VRAM row (0 = indicator strip,
/// 1..=31 = LCD rows 0..=30), 16 bytes per row, MSB first.
fn set_dot(screen: &mut [u8; 512], x: usize, y: usize) {
    if x < 96 && y < 32 {
        screen[y * 16 + x / 8] |= 0x80 >> (x % 8);
    }
}
fn clear_dot(screen: &mut [u8; 512], x: usize, y: usize) {
    if x < 96 && y < 32 {
        screen[y * 16 + x / 8] &= !(0x80 >> (x % 8));
    }
}
/// 3x5 editor face (STAT/EQN grid headers, row numbers and cell
/// values), as measured on the recorded frames: seven-segment
/// style digits, a centred `1`, a 2x2 decimal point. Unmeasured
/// characters fall back to the compact MathIO face.
fn glyph_editor(c: char) -> [u8; 5] {
    match c {
        '0' => [7, 5, 5, 5, 7],
        '1' => [2, 2, 2, 2, 2],
        '2' => [7, 1, 7, 4, 7],
        '3' => [7, 1, 7, 1, 7],
        '4' => [5, 5, 5, 7, 1],
        '5' => [7, 4, 7, 1, 7],
        '6' => [7, 4, 7, 5, 7],
        '7' => [7, 5, 1, 1, 1],
        '8' => [7, 5, 7, 5, 7],
        '9' => [7, 5, 7, 1, 7],
        '-' | '−' => [0, 0, 7, 0, 0],
        '.' => [0, 0, 0, 6, 6],
        '+' => [0, 2, 7, 2, 0],
        'x' => [5, 5, 2, 5, 5],
        'y' => [5, 5, 2, 2, 2],
        'a' => [2, 1, 3, 5, 3],
        'b' => [4, 4, 7, 5, 6],
        'c' => [0, 3, 4, 4, 3],
        'd' => [1, 1, 7, 5, 3],
        // Ans header of the DIST List editor, as recorded.
        'A' => [2, 5, 7, 5, 5],
        // FREQ header F: full middle row (black-box).
        'F' => [7, 4, 7, 4, 4],
        // FREQ header Q: full top row (black-box).
        'Q' => [7, 5, 5, 6, 3],
        'E' => [7, 4, 7, 4, 7],
        // Scientific cell form: the x10^ of a six-glyph cell is
        // two glyphs, the second carrying the exponent sign in
        // its top row (black-box 1x10^6 / 1x10^-27 cells).
        '×' => [0, 0, 5, 1, 1],
        '\u{E050}' => [0, 0, 7, 5, 7],
        '\u{E051}' => [3, 0, 7, 5, 7],
        'n' => [0, 6, 5, 5, 5],
        's' => [3, 4, 2, 1, 6],
        // FREQ header letters, measured from the ROM editor.
        'F' => [7, 4, 7, 4, 4],
        'R' => [6, 5, 6, 5, 5],
        'E' => [7, 4, 7, 4, 7],
        'Q' => [7, 5, 5, 6, 3],
        // TABLE grid headers f(X) / g(X), measured.
        'f' => [7, 4, 7, 4, 4],
        'g' => [6, 4, 5, 5, 6],
        '(' => [1, 2, 2, 2, 1],
        ')' => [4, 2, 2, 2, 4],
        'X' => [5, 5, 2, 5, 5],
        _ => glyph_small(c),
    }
}
/// Editor-face text right-aligned so its last glyph ends at
/// `x_end`, top at VRAM row `y`; glyphs on a 4-dot pitch.
/// `knock_out` clears the glyph dots instead of setting them
/// (the value inside the inverted cursor rectangle).
fn draw_editor_text(screen: &mut [u8; 512], x_end: usize, y: usize, text: &str, knock_out: bool) {
    // A scientific cell's x10^ draws as two glyphs (see
    // glyph_editor), so it fits the six-glyph cell.
    let text = text.replace("×10^-", "×\u{E051}").replace("×10^", "×\u{E050}");
    let chars: Vec<char> = text.chars().collect();
    for (i, ch) in chars.iter().enumerate() {
        let back = 4 * (chars.len() - 1 - i) + 2;
        let Some(x0) = x_end.checked_sub(back) else {
            continue;
        };
        for (dy, bits) in glyph_editor(*ch).iter().enumerate() {
            for dx in 0..3 {
                if bits & (1 << (2 - dx)) != 0 {
                    if knock_out {
                        clear_dot(screen, x0 + dx, y + dy);
                    } else {
                        set_dot(screen, x0 + dx, y + dy);
                    }
                }
            }
        }
    }
}
/// 9-row entry/result face text at VRAM row `y0`, 6-dot advance.
/// BASE-N hex letters A-F, measured from recorded frames: a
/// double stem, unlike the variable-letter shapes in glyph9.
fn hex_glyph9(ch: char) -> [u8; 9] {
    match ch {
        'A' => [14, 25, 25, 25, 25, 31, 25, 25, 25],
        'B' => [30, 25, 25, 25, 30, 25, 25, 25, 30],
        'C' => [14, 25, 24, 24, 24, 24, 24, 25, 14],
        'D' => [28, 26, 25, 25, 25, 25, 25, 26, 28],
        'E' => [31, 24, 24, 24, 30, 24, 24, 24, 31],
        _ => [31, 24, 24, 24, 30, 24, 24, 24, 24],
    }
}
/// A result value right-aligned with its top at VRAM row `y0`,
/// in the result face (small ×10 block, raised exponent): render
/// it as a scratch result band and copy the band into place.
fn draw_result_value(screen: &mut [u8; 512], text: &str, y0: usize) {
    let mut scratch = [0u8; 512];
    if crate::mathio::try_render(
        &mut scratch, "", None, &[], Some((text, false)),
    ) {
        for row in 0..9 {
            let src = (23 + row) * 16;
            let dst = (y0 + row) * 16;
            for i in 0..16 {
                screen[dst + i] |= scratch[src + i];
            }
        }
    } else {
        let x0 = 97usize.saturating_sub(6 * text.chars().count()).max(1);
        draw_text9(screen, x0, y0, text);
    }
}
/// Linear (LineIO-style) entry face: flat 9-row cells for a
/// typed expression or prompt input, templates linearised
/// (2^(3, 1⌐2, log(2, √(2), with the 2-wide cursor and
/// cell scrolling. Shared by the LineIO/STAT/MATRIX/VECTOR
/// expression screen and the CALC/SOLVE prompt, whose input
/// the device also edits linearly (black-box).
fn draw_linear_entry(
    screen: &mut [u8; 512],
    src: &str,
    cursor: usize,
    show_cursor: bool,
    overwrite: bool,
    blink_on: bool,
) {
    #[derive(Clone, Copy, PartialEq)]
    enum LinearCell { Ch(char), SciMark, TenMark, Sup(char), SupInv }
    let mut cells: Vec<(LinearCell, usize)> = Vec::new(); // (cell, src end)
    // Closing parens of calculus/log templates are not
    // drawn in LineIO (∫(X,0,1, log(28).
    let mut template_close: Vec<usize> = Vec::new();
    {
        let mut stack: Vec<bool> = Vec::new();
        let mut j = 0usize;
        while j < src.len() {
            let rest = &src[j..];
            if rest.starts_with("∫(") || rest.starts_with("Σ(")
                || rest.starts_with("∏(") || rest.starts_with("d/dx(")
                || rest.starts_with("log_[")
            {
                stack.push(true);
                j += if rest.starts_with("log_[") { 5 } else { rest.find('(').unwrap() + 1 };
                continue;
            }
            let ch = rest.chars().next().unwrap();
            if ch == '(' { stack.push(false); }
            if ch == ')' && stack.pop() == Some(true) {
                template_close.push(j);
            }
            j += ch.len_utf8();
        }
    }
    let mut i = 0usize;
    while i < src.len() {
        let rest = &src[i..];
        let ch = rest.chars().next().unwrap();
        let adv = ch.len_utf8();
        if rest.starts_with("\u{E051}10^") {
            cells.push((LinearCell::SciMark, i + "\u{E051}10^".len()));
            i += "\u{E051}10^".len();
        } else if rest.starts_with("×10^") {
            cells.push((LinearCell::SciMark, i + "×10^".len()));
            i += "×10^".len();
        } else if rest.starts_with("10^")
            && !src[..i].chars().last().map_or(false, |c| c.is_ascii_digit() || c == '.')
        {
            cells.push((LinearCell::TenMark, i + 2));
            cells.push((LinearCell::Ch('^'), i + 3));
            cells.push((LinearCell::Ch('('), i + 3));
            i += 3;
        } else if rest.starts_with("e^")
            && !src[..i].chars().last().map_or(false, |c| c.is_alphabetic())
        {
            cells.push((LinearCell::Ch('e'), i + 1));
            cells.push((LinearCell::Ch('^'), i + 2));
            cells.push((LinearCell::Ch('('), i + 2));
            i += 2;
        } else if rest.starts_with("log_[") {
            for (k, c) in "log(".chars().enumerate() {
                cells.push((LinearCell::Ch(c), i + 4 + k.min(1)));
            }
            i += 5;
        } else if rest.starts_with("√[") {
            cells.push((LinearCell::Ch('√'), i + adv));
            cells.push((LinearCell::Ch('('), i + adv + 1));
            i += adv + 1;
        } else if rest.starts_with("^-1") {
            cells.push((LinearCell::SupInv, i + 3));
            i += 3;
        } else if ch == '^' {
            cells.push((LinearCell::Ch('^'), i + 1));
            cells.push((LinearCell::Ch('('), i + 1));
            i += 1;
            if src[i..].starts_with('(') { i += 1; }
        } else if ch == '²' || ch == '³' {
            cells.push((LinearCell::Sup(if ch == '²' { '2' } else { '3' }), i + adv));
            i += adv;
        } else if matches!(ch, GROUP_OPEN | GROUP_CLOSE | '⌊' | ']' | '_')
            || ch == RECURRING_MARK
            || template_close.contains(&i)
        {
            i += adv;
        } else if ch == LITERAL_CLOSE {
            cells.push((LinearCell::Ch(')'), i + adv));
            i += adv;
        } else if ch == '/' && src[..i].ends_with('\u{230a}') && i + 1 == src.len() {
                    // Mixed template, whole part only so far: no
                    // separator drawn yet (black-box `1` + cursor).
                    i += adv;
                } else if ch == ALPHA_FRAC || (ch == '/' && !src[..i].ends_with('d')) {
            cells.push((LinearCell::Ch('⌐'), i + adv));
            i += adv;
        } else {
            // The i of sin( is not the italic unit i, and ∏
            // is narrower on the linear face (black-box).
            let cell_ch = if ch == 'i'
                && src[..i].chars().last().is_some_and(|c| c.is_alphabetic())
            { '\u{E100}' } else if ch == '∏' { '\u{E101}' } else { ch };
            cells.push((LinearCell::Ch(cell_ch), i + adv));
            i += adv;
        }
    }
    // Display index of the cursor: cells fully before it.
    let cur = cursor.min(src.len());
    let idx = cells.iter().filter(|(_, end)| *end <= cur).count();
    let width = |c: LinearCell| if c == LinearCell::SciMark { 2 } else { 1 };
    let total: i32 = cells.iter().map(|(c, _)| width(*c)).sum();
    let before: i32 = cells[..idx].iter().map(|(c, _)| width(*c)).sum();
    let w = total * 6 - 1;
    // LineIO window is 13 cells (x=7..79) once the
    // cursor passes cell 14, stepping by whole cells
    // (black-box wide entry); the head window shows
    // 14 cells from x=1.
    let start = if before > 13 { before - 13 } else { 0 };
    let x0 = if start == 0 { 1 } else { 7 - start * 6 };
    let mut cell_x = x0;
    for (cell, _) in &cells {
        let cx = cell_x;
        cell_x += width(*cell) * 6;
        if cx + 11 < 0 || cx >= 96 { continue; }
        match *cell {
            LinearCell::Ch(ch) => {
                let glyph = match ch {
                    '\u{E100}' => [4, 0, 12, 4, 4, 4, 4, 4, 14],
                    '\u{E101}' => [31, 10, 10, 10, 10, 10, 10, 10, 10],
                    // Linear entry e is the small italic face
                    // (black-box STAT/LineIO e entry).
                    'e' => [0, 0, 12, 18, 26, 28, 24, 26, 28],
                    _ => glyph9(ch),
                };
                for (r, bits) in glyph.iter().enumerate() {
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            let x = cx + col;
                            if (0..96).contains(&x) {
                                screen[(2 + r) * 16 + x as usize / 8] |= 0x80 >> (x % 8);
                            }
                        }
                    }
                }
            }
            LinearCell::SciMark | LinearCell::TenMark => {
                // The small ×10 / 10 mark (see mathio Sci):
                // × is 5x5 at y=5, the 1 one column, the 0
                // three columns, 7 tall from y=4.
                let (mark_x, ten_x) = if *cell == LinearCell::SciMark {
                    for (dx, dy) in [(0,0),(4,0),(1,1),(3,1),(2,2),(1,3),(3,3),(0,4),(4,4)] {
                        let (x, y) = (cx + dx, 5 + dy);
                        if (0..96).contains(&x) {
                            screen[y as usize * 16 + x as usize / 8] |= 0x80 >> (x % 8);
                        }
                    }
                    (cx, cx + 6)
                } else {
                    (cx, cx)
                };
                let _ = mark_x;
                for dy in 0..7i32 {
                    for x in [ten_x, ten_x + 2, ten_x + 4] {
                        if (0..96).contains(&x) {
                            screen[(4 + dy) as usize * 16 + x as usize / 8] |= 0x80 >> (x % 8);
                        }
                    }
                }
                for dx in 2..=4 {
                    for y in [4i32, 10] {
                        let x = ten_x + dx;
                        if (0..96).contains(&x) {
                            screen[y as usize * 16 + x as usize / 8] |= 0x80 >> (x % 8);
                        }
                    }
                }
            }
            LinearCell::Sup(d) => {
                for (r, bits) in glyph9(d).iter().enumerate() {
                    if r > 5 { break; }
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            let x = cx + col;
                            if (0..96).contains(&x) {
                                screen[(2 + r) * 16 + x as usize / 8] |= 0x80 >> (x % 8);
                            }
                        }
                    }
                }
            }
            LinearCell::SupInv => {
                // Superscript -1 in one cell: bar over the 1.
                for x in cx + 1..cx + 5 {
                    if (0..96).contains(&x) {
                        screen[3 * 16 + x as usize / 8] |= 0x80 >> (x % 8);
                    }
                }
                for y in 4..=8usize {
                    for x in cx + 3..cx + 5 {
                        if (0..96).contains(&x) {
                            screen[y * 16 + x as usize / 8] |= 0x80 >> (x % 8);
                        }
                    }
                }
            }
        }
    }
    if start > 0 {
        for py in 2..=10usize {
            for px in 0..7usize {
                screen[py * 16 + px / 8] &= !(0x80u8 >> (px % 8));
            }
        }
        // Filled scroll-left triangle.
        for (i, reach) in [0, 1, 2, 3, 2, 1, 0].iter().enumerate() {
            for px in 4 - reach..=4 {
                set_dot(screen, px, 3 + i);
            }
        }
    }
    if x0 + w > 96 && show_cursor {
        for py in 2..=10usize {
            for px in 91..96usize {
                screen[py * 16 + px / 8] &= !(0x80u8 >> (px % 8));
            }
        }
        for (i, reach) in [0, 1, 2, 3, 2, 1, 0].iter().enumerate() {
            for px in 92..=92 + reach {
                set_dot(screen, px, 3 + i);
            }
        }
    }
    if show_cursor && blink_on {
        if overwrite && idx < cells.len() {
            let cx = x0 + before * 6;
            for px in cx..cx + 5 {
                if (0..96).contains(&px) {
                    screen[10 * 16 + px as usize / 8] |= 0x80 >> (px % 8);
                }
            }
        } else {
            let cx = if total == 0 { 0 } else { x0 + before * 6 - 1 };
            for py in 2..=10usize {
                for px in cx..cx + 2 {
                    if (0..96).contains(&px) {
                        screen[py * 16 + px as usize / 8] |= 0x80 >> (px % 8);
                    }
                }
            }
        }
    }
}

/// Editor bottom-line spelling of a typed linear input: the
/// fraction separator is ┘, a log base reads log(28 (the
/// argument paren is not drawn), a power 2^(3 (black-box).
fn linear_input_text(input: &str) -> String {
    let mut out = String::new();
    let mut rest = input;
    while !rest.is_empty() {
        if let Some(r) = rest.strip_prefix("](") {
            rest = r;
        } else if let Some(r) = rest.strip_prefix("log_[") {
            out.push_str("log(");
            rest = r;
        } else if let Some(r) = rest.strip_prefix("\u{221a}[") {
            out.push_str("\u{221a}(");
            rest = r;
        } else {
            let ch = rest.chars().next().unwrap();
            rest = &rest[ch.len_utf8()..];
            match ch {
                '/' if !out.ends_with('d') => out.push('\u{2310}'),
                '^' if !rest.starts_with("-1") => out.push_str("^("),
                '\u{230a}' | ']' | GROUP_OPEN | GROUP_CLOSE => {}
                ALPHA_FRAC => out.push('\u{2310}'),
                LITERAL_CLOSE => out.push(')'),
                SCI_MARK => out.push('\u{d7}'),
                _ => out.push(ch),
            }
        }
    }
    out
}

fn draw_text9(screen: &mut [u8; 512], x0: usize, y0: usize, text: &str) {
    for (ci, ch) in text.chars().enumerate() {
        for (r, bits) in glyph9(ch).iter().enumerate() {
            for col in 0..5 {
                if bits & (1 << (4 - col)) != 0 {
                    let x = x0 + ci * 6 + col;
                    if x < 96 && y0 + r < 32 {
                        screen[(y0 + r) * 16 + x / 8] |= 0x80 >> (x % 8);
                    }
                }
            }
        }
    }
}
/// Editor-face text left-aligned from `x0`, top at VRAM row `y`.
fn draw_editor_label(screen: &mut [u8; 512], x0: usize, y: usize, text: &str) {
    for (i, ch) in text.chars().enumerate() {
        for (dy, bits) in glyph_editor(ch).iter().enumerate() {
            for dx in 0..3 {
                if bits & (1 << (2 - dx)) != 0 {
                    set_dot(screen, x0 + 4 * i + dx, y + dy);
                }
            }
        }
    }
}
/// The EQN solution page starting at line `scroll`: label, value,
/// and how many solution lines it consumes. A line ending in `=`
/// (X/Y-Value Minimum/Maximum) takes the next line as its value;
/// other lines split at their first `=`. None for message lines
/// with no `=`.
fn eqn_solution_page(lines: &[String], scroll: usize) -> Option<(String, String, usize)> {
    let line = lines.get(scroll)?;
    if line.ends_with('=') {
        let value = lines.get(scroll + 1)?;
        Some((line.clone(), value.clone(), 2))
    } else {
        let (label, value) = line.split_once('=')?;
        Some((format!("{label}="), value.to_string(), 1))
    }
}
fn draw_text(screen: &mut [u8; 512], x0: usize, y0: usize, text: &str) {
    // Lines longer than the 16-char grid (the 17-char matrix
    // dimension rows) compress to a 5px advance so every
    // character still lands on the 96px LCD. Combining macron /
    // circumflex (x̄, ȳ, x̂ in the STAT menus) merge into the
    // previous cell, as recorded, instead of taking their own.
    let all: Vec<char> = text.chars().collect();
    let advance = if all.len() > 16 { 5 } else { 6 };
    let chars: Vec<char> = all.into_iter().take(19).collect();
    let mut cell = 0usize;
    let mut ci = 0usize;
    while ci < chars.len() {
        let ch = chars[ci];
        ci += 1;
        if ch == '\u{d7}' && chars[ci..].starts_with(&['1', '0', '^']) {
            // Editor/prompt \u{d7}10^ mark: \u{d7} full cell,
            // small 10 in the next cell, exponent after it
            // (black-box lane B EXP faces).
            ci += 3;
            let x0c = x0 + cell * advance;
            for (row, bits) in glyph6('\u{d7}').iter().enumerate() {
                let y = y0 + row;
                if y >= 31 { break; }
                for col in 0..5 {
                    if bits & (1 << (4 - col)) != 0 && x0c + col < 96 {
                        screen[(y + 1) * 16 + (x0c + col) / 8] |= 0x80 >> ((x0c + col) % 8);
                    }
                }
            }
            for row in 0..6 {
                let y = y0 + row;
                if y >= 31 { break; }
                for x in [x0c + 6, x0c + 8, x0c + 10] {
                    if x < 96 {
                        screen[(y + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                    }
                }
                if row == 0 || row == 5 {
                    for x in x0c + 8..=x0c + 10 {
                        if x < 96 {
                            screen[(y + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                        }
                    }
                }
            }
            cell += 2;
            continue;
        }
        if ch == '_' && ci >= 2 && chars[ci - 2].is_alphabetic() {
            // Constant-symbol subscript on an editor entry line
            // (m_p, N_A): the underscore takes no cell; the
            // subscript letter(s) draw small and lowered in the
            // next cell (black-box STAT editor). A trailing _
            // (h_, atm_) draws nothing.
            let mut sub = 0;
            while ci < chars.len() && sub < 2 {
                let c = chars[ci];
                if !(c.is_alphanumeric() || c == 'µ' || c == '∞') { break; }
                if sub == 1 && !(chars[ci - 1] == 'c' && matches!(c, 'p' | 'n')) {
                    break;
                }
                let face: [u8; 6] = match c {
                    'p' => [0, 28, 18, 28, 16, 16],
                    _ => {
                        let g = glyph6(c);
                        [0, g[0], g[1], g[2], g[3], g[4]]
                    }
                };
                for (row, bits) in face.iter().enumerate() {
                    let y = y0 + row;
                    if y >= 31 { break; }
                    for col in 0..5 {
                        if bits & (1 << (4 - col)) != 0 {
                            let x = x0 + cell * advance + col;
                            if x < 96 {
                                screen[(y + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                            }
                        }
                    }
                }
                cell += 1;
                ci += 1;
                sub += 1;
            }
            continue;
        }
        if ch == RECURRING_MARK {
            // bar over the period digits that follow, not its own cell
            for (offset, next) in chars[ci..].iter().enumerate() {
                if !next.is_ascii_digit() { break; }
                for col in 0..6 {
                    let x = x0 + (cell + 1 + offset) * 6 + col;
                    if x < 96 && y0 < 31 {
                        screen[(y0 + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                    }
                }
            }
            continue;
        }
        if matches!(ch, '\u{304}' | '\u{302}') && cell > 0 {
            // Redraw the previous cell as the combined glyph.
            let base = chars[ci - 2];
            let g: [u8; 6] = match (base, ch) {
                ('x', '\u{304}') => [31, 0, 25, 6, 12, 19],
                ('y', '\u{304}') => [31, 0, 17, 10, 4, 24],
                ('x', '\u{302}') => [4, 10, 25, 6, 12, 19],
                ('y', '\u{302}') => [4, 10, 17, 10, 4, 24],
                _ => glyph6(base),
            };
            for row in 0..6 {
                let y = y0 + row;
                if y >= 31 { break; }
                for col in 0..5 {
                    let x = x0 + (cell - 1) * advance + col;
                    if x >= 96 { break; }
                    if g[row] & (1 << (4 - col)) != 0 {
                        screen[(y + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                    } else {
                        screen[(y + 1) * 16 + x / 8] &= !(0x80 >> (x % 8));
                    }
                }
            }
            continue;
        }
        let g = match ch {
            // Lowered subscript digit of the Reg menu's x̂1/x̂2,
            // as probed on the quadratic Reg menu.
            '1' if ci >= 3 && chars[ci - 2] == '\u{302}' => [0, 4, 12, 4, 4, 14],
            '2' if ci >= 3 && chars[ci - 2] == '\u{302}' => [0, 12, 18, 4, 8, 30],
            'ŷ' => [4, 10, 17, 10, 4, 24],
            // Menu-only glyph variants, as recorded: the low
            // subscript n of anX, the pointed A of 1-VAR, and
            // the italic e of e^X.
            '\u{E000}' => [0, 0, 22, 25, 17, 17],
            '\u{E001}' => [4, 10, 17, 31, 17, 17],
            '\u{E002}' => [6, 9, 26, 28, 25, 14],
            // Rounded A/B/C and the full-width hyphen of the
            // STAT type menu (the flat face keeps pointed A,
            // full B/C and a short minus).
            '\u{E003}' => [0, 14, 17, 31, 17, 17],
            '\u{E004}' => [0, 30, 17, 30, 17, 30],
            '\u{E005}' => [0, 14, 16, 16, 17, 14],
            '\u{E006}' => [0, 0, 0, 31, 0, 0],
            // hyp menu superscript -1 and the italic imaginary
            // i of the CMPLX a+bi item.
            '\u{E010}' => [3, 1, 29, 1, 1, 0],
            '\u{E011}' => [12, 0, 28, 12, 12, 30],
            // Subscript 1/2 of the quadratic Reg menu's x̂1/x̂2,
            // and the m-shaped n of the Vct?(n) dimension title
            // (the Mat?(m×n) title keeps the plain n).
            '\u{E021}' => [0, 4, 12, 4, 4, 14],
            '\u{E022}' => [0, 12, 18, 4, 8, 30],
            'n' if text.starts_with("Vct") => [0, 26, 21, 21, 21, 21],
            'K' if text == "DARK" => [17, 18, 20, 28, 18, 17],
            _ => glyph6(ch),
        };
        for (row, bits) in g.iter().enumerate() {
            let y = y0 + row;
            if y >= 31 { break; }
            for col in 0..5 {
                if bits & (1 << (4 - col)) != 0 {
                    let x = x0 + cell * advance + col;
                    if x >= 96 { break; }
                    // VRAM layout the host paints: row (y+1), 16 bytes/row,
                    // 12 used, MSB first
                    screen[(y + 1) * 16 + x / 8] |= 0x80 >> (x % 8);
                }
            }
        }
        cell += 1;
    }
}

/// Replace constant symbols with parenthesised values for evaluation.
fn expand_consts(text: &str) -> String {
    if !text.contains('_') {
        return text.to_string();
    }
    let mut order: Vec<usize> = (0..CONSTANTS.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(CONSTANTS[i].0.len()));
    let mut s = text.to_string();
    for i in order {
        let (name, value) = CONSTANTS[i];
        // Boundary-aware: `g_` must not match inside `log_[`.
        let mut out = String::new();
        let mut rest = s.as_str();
        while let Some(pos) = rest.find(name) {
            let before_ok = rest[..pos].chars().last()
                .map_or(true, |c| !(c.is_alphabetic() || c == '_'));
            let after_ok = rest[pos + name.len()..].chars().next()
                .map_or(true, |c| !(c.is_alphanumeric() || c == '_'));
            out.push_str(&rest[..pos]);
            if before_ok && after_ok {
                out.push_str(&constant_text(value));
            } else {
                out.push_str(name);
            }
            rest = &rest[pos + name.len()..];
        }
        out.push_str(rest);
        s = out;
    }
    s
}

/// A scientific constant as an insertable, parenthesised value, in
/// ×10^ form when the magnitude needs it, so it multiplies cleanly
/// after a preceding value instead of merging digits with it.
fn constant_text(v: f64) -> String {
    if v != 0.0 && (v.abs() >= 1e10 || v.abs() < 0.01) {
        let sci = format!("{:e}", v);
        let (mantissa, exp) = sci.split_once('e').unwrap();
        format!("({}×10^{})", mantissa, exp)
    } else {
        format!("({})", v)
    }
}

/// Expand conversion-command tokens (`in►cm`) to the arithmetic
/// suffix they stand for. Each pair shares one short exact factor:
/// the forward command multiplies by it, the reverse divides by it
/// (so 1cm►in is exactly 50/127, recorded), and the temperature
/// pair carries its offset. Longest token first so `m►n mile` is
/// not clipped by a shorter name.
fn expand_convs(text: &str) -> String {
    if !text.contains('►') {
        return text.to_string();
    }
    let mut order: Vec<usize> = (0..CONVERSIONS.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(CONVERSIONS[i].0.len()));
    let mut s = text.to_string();
    for i in order {
        let (token, suffix) = CONVERSIONS[i];
        if s.contains(token) {
            s = s.replace(token, suffix);
        }
    }
    s
}

/// Scientific constants by their entry-line symbol (`base_subscript`,
/// trailing `_` for no subscript). Values are the device's own,
/// measured black-box: each displayed value, then a residual probe
/// (constant scaled minus the displayed mantissa) to recover any
/// digit past the 10-digit display — a₀, α, rₑ, λc, λcp, λcn, R∞,
/// µp, e, µ₀ and Z₀ carry one, the rest are exact as displayed.
pub const CONSTANTS: &[(&str, f64)] = &[
    ("m_p", 1.672621898e-27), ("m_n", 1.674927471e-27), ("m_e", 9.10938356e-31),
    ("m_µ", 1.883531594e-28), ("a_0", 5.2917721067e-11), ("h_", 6.62607004e-34),
    ("µ_N", 5.050783699e-27), ("µ_B", 9.274009994e-24), ("ħ_", 1.0545718e-34),
    ("α_", 7.2973525664e-3), ("r_e", 2.8179403227e-15), ("λ_c", 2.4263102367e-12),
    ("γ_p", 267522190.0), ("λ_cp", 1.32140985396e-15), ("λ_cn", 1.31959090481e-15),
    ("R_∞", 10973731.568508), ("u_", 1.66053904e-27), ("µ_p", 1.4106067873e-26),
    ("µ_e", -9.28476462e-24), ("µ_n", -9.662365e-27), ("µ_µ", -4.49044826e-26),
    ("F_", 96485.33289), ("e_", 1.6021766208e-19), ("N_A", 6.022140857e23),
    ("k_", 1.38064852e-23), ("V_m", 0.022710947), ("R_", 8.3144598),
    ("c_0", 299792458.0), ("c_1", 3.74177179e-16), ("c_2", 0.0143877736),
    ("σ_", 5.670367e-8), ("ε_0", 8.854187817e-12), ("µ_0", 1.2566370614e-6),
    ("Φ_0", 2.067833831e-15), ("g_", 9.80665), ("G_0", 7.748091731e-5),
    ("Z_0", 376.730313461), ("t_", 273.15), ("G_", 6.67408e-11), ("atm_", 101325.0),
];

/// Conversion commands by their entry-line token and the exact
/// arithmetic suffix each expands to (see `expand_convs`). The
/// litre unit draws as ℓ on the device. Factors are the device's:
/// 1acre►m² is 4046.856, 1gal(US)►ℓ is 3.785412, 1pc►km is
/// 3.085678×10^13, 1hp►kW is 0.7457, 1cal►J is 4.1858 (recorded
/// input-1 faces; reverse results are their exact reciprocals).
pub const CONVERSIONS: &[(&str, &str)] = &[
    ("in►cm", "×2.54"), ("cm►in", "÷2.54"),
    ("ft►m", "×0.3048"), ("m►ft", "÷0.3048"),
    ("yd►m", "×0.9144"), ("m►yd", "÷0.9144"),
    ("mile►km", "×1.609344"), ("km►mile", "÷1.609344"),
    ("n mile►m", "×1852"), ("m►n mile", "÷1852"),
    ("acre►m²", "×4046.856"), ("m²►acre", "÷4046.856"),
    ("gal(US)►ℓ", "×3.785412"), ("ℓ►gal(US)", "÷3.785412"),
    ("gal(UK)►ℓ", "×4.54609"), ("ℓ►gal(UK)", "÷4.54609"),
    ("pc►km", "×3.085678×10^13"), ("km►pc", "÷3.085678÷10^13"),
    ("km/h►m/s", "÷3.6"), ("m/s►km/h", "×3.6"),
    ("oz►g", "×28.34952"), ("g►oz", "÷28.34952"),
    ("lb►kg", "×0.4535924"), ("kg►lb", "÷0.4535924"),
    ("atm►Pa", "×101325"), ("Pa►atm", "÷101325"),
    ("mmHg►Pa", "×133.3224"), ("Pa►mmHg", "÷133.3224"),
    ("hp►kW", "×0.7457"), ("kW►hp", "÷0.7457"),
    ("kgf/cm²►Pa", "×98066.5"), ("Pa►kgf/cm²", "÷98066.5"),
    ("kgf·m►J", "×9.80665"), ("J►kgf·m", "÷9.80665"),
    ("lbf/in²►kPa", "×6.894757"), ("kPa►lbf/in²", "÷6.894757"),
    ("°F►°C", "×5÷9-160÷9"), ("°C►°F", "×9÷5+32"),
    ("J►cal", "÷4.1858"), ("cal►J", "×4.1858"),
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
        // MODE, down, 1:INEQ, 1:degree2, 1:>0, editor a=1, b=-3,
        // c=2; committing c only arms, the next = solves.
        let c = keys(&[71, 54, 0, 0, 0, 0, 96, 64, 32, 96, 16, 96, 96]);
        assert_eq!(lines(&c), ["INEQ", "x<1", "x>2"]);
        // Same coefficients, <=0: 1<=x<=2
        let c = keys(&[71, 54, 0, 0, 1, 0, 96, 64, 32, 96, 16, 96, 96]);
        assert_eq!(lines(&c), ["INEQ", "1≤x≤2"]);
    }

    #[test]
    fn ineq_cubic_via_keys() {
        // MODE, down, 1:INEQ, 2:degree3, 2:<0, a=1, b=-6, c=11, d=-6
        let c = keys(&[71, 54, 0, 16, 16, 0, 96, 64, 33, 96, 0, 0, 96, 64, 33, 96, 96]);
        assert_eq!(lines(&c), ["INEQ", "x<1", "2<x<3"]);
    }

    #[test]
    fn dist_via_keys() {
        // Binomial PD: MODE, down, 3:DIST, 4:Binomial PD, 2:Var,
        // x=3, N=10, p=0.5
        let c = keys(&[71, 54, 32, 1, 16, 32, 96, 0, 100, 96, 100, 99, 17, 96]);
        assert_eq!(lines(&c), ["Binomial PD", "0.1171875"]);
        assert_eq!(c.result_text(), "0.1171875");
        // Normal CD: Lower=-1.96, Upper=1.96, sigma=1, mu=0
        let c = keys(&[71, 54, 32, 16, 64, 0, 99, 34, 33, 96, 0, 99, 34, 33, 96, 0, 96, 100, 96]);
        assert_eq!(lines(&c), ["Normal CD", "0.9500042097"]);
        // Inverse Normal: Area=0.975, sigma=1, mu=0
        let c = keys(&[71, 54, 32, 32, 100, 99, 34, 2, 17, 96, 0, 96, 100, 96]);
        assert_eq!(lines(&c), ["Inverse Normal", "1.959963985"]);
        // Poisson CD: DIST menu page 2, 3:Poisson CD, 2:Var, x=2, mu=3
        let c = keys(&[71, 54, 32, 54, 32, 16, 16, 96, 32, 96]);
        assert_eq!(lines(&c), ["Poisson CD", "0.4231900811"]);
    }

    #[test]
    fn dist_binomial_list_and_var() {
        // Binomial PD asks List or Var first (recorded).
        let c = keys(&[71, 54, 32, 1]);
        assert_eq!(lines(&c), ["", "1:List 2:Var"]);
        // List: x=1, x=2, empty = proceeds to N=2, p=0.5.
        let c = keys(&[71, 54, 32, 1, 0, 0, 96, 16, 96, 96, 16, 96, 99, 17, 96]);
        assert_eq!(lines(&c)[0], "x Ans Bpd");
        assert_eq!(lines(&c)[1], "1 1 0.5");
        assert_eq!(lines(&c)[2], "2 2 0.25");
        // AC in the List/Var menu lands on the Var x prompt.
        let c = keys(&[71, 54, 32, 1, 66]);
        assert_eq!(lines(&c)[0], "x");
    }

    #[test]
    fn dist_invalid_sigma_is_argument_error() {
        // Normal PD x=0, sigma=0, mu=0 (black-box Argument ERROR)
        let c = keys(&[71, 54, 32, 0, 100, 96, 100, 96, 100, 96]);
        assert_eq!(lines(&c)[0], "Argument ERROR");
    }

    #[test]
    fn dist_menu_shows_all_types_and_list_reopens_mode() {
        // MODE, down, 3:DIST -> page 1 of the type menu; down
        // renumbers Binomial CD / Poisson PD / Poisson CD 1-3.
        let c = keys(&[71, 54, 32]);
        assert_eq!(lines(&c), ["1:Normal PD", "2:Normal CD", "3:Inverse Normal", "4:Binomial PD"]);
        let c = keys(&[71, 54, 32, 54]);
        assert_eq!(lines(&c), ["DIST", "1:Binomial CD", "2:Poisson PD", "3:Poisson CD"]);
        // From an INEQ solution list, MODE reopens the mode menu.
        let mut c = keys(&[71, 54, 0, 0, 0, 0, 96, 64, 32, 96, 16, 96, 96]);
        c.press(71);
        assert_eq!(lines(&c)[0], "1:COMP 2:CMPLX");
    }

    #[test]
    fn mode_menu_page2_round_trip() {
        // MODE, down to page 2, up back to page 1, 1:COMP still works.
        let mut c = keys(&[71, 54, 39, 0]);
        c.press(0); c.press(48); c.press(16); c.press(96); // 1+2=
        assert_eq!(c.result_text(), "3");
    }

    #[test]
    fn mode_zero_opens_qr_check_and_ac_returns_to_menu_page() {
        // MODE 0: authenticity ID + QR, no indicator lit, 794 dots
        // (black-box frame, dot-identical to the device).
        let c = keys(&[71, 100]);
        assert_eq!(lines(&c), ["ID", "847A-0000-", "0000-0000-", "0000-0000"]);
        let frame = c.render();
        assert!(frame[..16].iter().all(|b| *b == 0), "row 0 must be dark");
        assert_eq!(frame.iter().map(|b| b.count_ones()).sum::<u32>(), 794);
        // Every key but AC/ON is ignored on the face.
        let mut c = keys(&[71, 100]);
        for code in [71, 100, 0, 96, 50, 6, 7, 23, 39, 54, 38, 55] {
            c.press(code);
            assert_eq!(c.render(), frame, "key {code} must be ignored");
        }
        // AC returns to MODE page 1 (scroll-down lit), AC again to
        // the previous result with history intact.
        let mut c = keys(&[0, 48, 16, 96, 71, 100, 66]);
        assert_eq!(c.render()[10], 0x08);
        c.press(66);
        assert_eq!(c.result_text(), "3");
        // Entered from page 2, AC returns to page 2 (scroll-up).
        let c = keys(&[71, 54, 100, 66]);
        assert_eq!(c.render()[11], 0x80);
        // ON resets to a blank entry.
        let mut c = keys(&[71, 100, 255]);
        c.press(0); c.press(48); c.press(16); c.press(96);
        assert_eq!(c.result_text(), "3");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHIFT: u32 = 7;
    const ALPHA: u32 = 23;
    const MODE: u32 = 71;
    const AC: u32 = 66;
    const DEL: u32 = 50;
    const EQ: u32 = 96;
    const SD: u32 = 67;
    const SQRT: u32 = 21;
    const DEG: u32 = 20;
    const DOWN: u32 = 54;

    fn digit_code(d: char) -> u32 {
        match d {
            '0' => 100, '1' => 0, '2' => 16, '3' => 32, '4' => 1,
            '5' => 17, '6' => 33, '7' => 2, '8' => 18, '9' => 34,
            _ => panic!("not a digit"),
        }
    }
    fn press(c: &mut Calc, codes: &[u32]) {
        for &code in codes { c.press(code); }
    }
    fn type_text(c: &mut Calc, text: &str) {
        for ch in text.chars() {
            match ch {
                '0'..='9' => c.press(digit_code(ch)),
                '.' => c.press(99),
                '/' => c.press(5),
                '+' => c.press(48),
                '-' => c.press(4),
                _ => panic!("unsupported test key {}", ch),
            }
        }
    }
    /// SHIFT+7 (CONST) or SHIFT+8 (CONV), then the two-digit number.
    fn pick(c: &mut Calc, conv: bool, number: u32) {
        press(c, &[SHIFT, if conv { digit_code('8') } else { digit_code('7') }]);
        type_text(c, &format!("{:02}", number));
    }

    #[test]
    fn const_two_digit_selection() {
        let mut c = Calc::new();
        pick(&mut c, false, 28); // c0
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "299792458");

        let mut c = Calc::new();
        pick(&mut c, false, 1); // mp, needs the leading zero
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "1.672621898×10^-27");

        let mut c = Calc::new();
        pick(&mut c, false, 40); // atm
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "101325");

        // constant after a value multiplies instead of merging digits;
        // results are exact like typed decimals (38:t is 5463/20,
        // S⇔D gives the decimal, recorded)
        let mut c = Calc::new();
        type_text(&mut c, "2");
        pick(&mut c, false, 35); // g
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "19.6133");
        let mut c = Calc::new();
        pick(&mut c, false, 38);
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "5463/20");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "273.15");
    }

    #[test]
    fn const_first_digit_only_arms_prompt() {
        let mut c = Calc::new();
        press(&mut c, &[SHIFT, digit_code('7'), digit_code('2')]);
        // still waiting for the second digit; nothing inserted yet
        assert_eq!(c.display_lines()[0], "CONST");
        assert!(c.expr.is_empty());
        press(&mut c, &[digit_code('8'), EQ]);
        assert_eq!(c.result_text(), "299792458");
    }

    #[test]
    fn const_conv_invalid_pair_stays_in_prompt() {
        let mut c = Calc::new();
        // An out-of-range second digit is rejected and the first
        // digit stays in its slot (recorded): 4,1,0 selects 40.
        pick(&mut c, false, 41);
        assert_eq!(c.display_lines()[0], "CONST");
        assert!(c.expr.is_empty());
        type_text(&mut c, "0");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "101325");

        // 00 is invalid too; DEL clears a first digit, AC cancels
        let mut c = Calc::new();
        pick(&mut c, true, 0);
        assert_eq!(c.display_lines()[0], "CONV");
        press(&mut c, &[digit_code('0'), DEL, digit_code('0'), digit_code('2')]);
        // No value entered: the token stands alone (recorded) and
        // `=` is a Syntax ERROR.
        assert_eq!(c.expr, "cm►in");
        press(&mut c, &[EQ]);
        assert_eq!(c.display_lines()[0], "Syntax ERROR");
        let mut c = Calc::new();
        press(&mut c, &[SHIFT, digit_code('7'), digit_code('2'), AC]);
        type_text(&mut c, "3");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "3");
    }

    #[test]
    fn conv_two_digit_selection() {
        let mut c = Calc::new();
        type_text(&mut c, "5");
        pick(&mut c, true, 2); // cm -> in: exact 250/127 (recorded)
        assert_eq!(c.expr, "5cm►in");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "250/127");

        // 19 is km/h -> m/s, 20 is m/s -> km/h
        let mut c = Calc::new();
        type_text(&mut c, "36");
        pick(&mut c, true, 19);
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "10");
        let mut c = Calc::new();
        type_text(&mut c, "10");
        pick(&mut c, true, 20);
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "36");

        // 40 is cal -> J, 39 is J -> cal
        let mut c = Calc::new();
        type_text(&mut c, "1");
        pick(&mut c, true, 40);
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "20929/5000");
    }

    #[test]
    fn conv_temperature_carries_offset() {
        // 37 is °F -> °C, 38 is °C -> °F; results are exact
        let mut c = Calc::new();
        type_text(&mut c, "100");
        pick(&mut c, true, 37);
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "340/9");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "37.\u{203e}7");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "37.77777778");

        let mut c = Calc::new();
        type_text(&mut c, "-31");
        pick(&mut c, true, 38);
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "-119/5");
    }

    #[test]
    fn recurring_decimal_input() {
        // 0.‾3 = 1/3, exact first, then S⇔D cycles recurring/decimal
        let mut c = Calc::new();
        type_text(&mut c, "0.");
        press(&mut c, &[ALPHA, SQRT]);
        type_text(&mut c, "3");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "1/3");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "0.‾3");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "0.3333333333");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "1/3");

        // 0.‾90 = 10/11
        let mut c = Calc::new();
        type_text(&mut c, "0.");
        press(&mut c, &[ALPHA, SQRT]);
        type_text(&mut c, "90");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "10/11");

        // non-repeating digit before the period: 1.2‾3 = 37/30
        let mut c = Calc::new();
        type_text(&mut c, "1.2");
        press(&mut c, &[ALPHA, SQRT]);
        type_text(&mut c, "3");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "37/30");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "1.2‾3");

        // recurring values calculate exactly together
        let mut c = Calc::new();
        type_text(&mut c, "0.");
        press(&mut c, &[ALPHA, SQRT]);
        type_text(&mut c, "3+0.");
        press(&mut c, &[ALPHA, SQRT]);
        type_text(&mut c, "6");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "1");
    }

    #[test]
    fn recurring_decimal_result_display() {
        let mut c = Calc::new();
        type_text(&mut c, "1/7");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "1/7");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "0.‾142857");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "0.1428571429");

        // non-repeating prefix before the period
        let mut c = Calc::new();
        type_text(&mut c, "5/6");
        press(&mut c, &[EQ, SD]);
        assert_eq!(c.result_text(), "0.8‾3");

        // A long period is cut at fifteen display cells; an
        // exact-fit period keeps all thirteen digits (recorded
        // 50/127 and 1/53 S⇔D faces).
        let mut c = Calc::new();
        type_text(&mut c, "50/127");
        press(&mut c, &[EQ, SD]);
        assert_eq!(c.result_text(), "0.‾3937007874015");
        let mut c = Calc::new();
        type_text(&mut c, "1/53");
        press(&mut c, &[EQ, SD]);
        assert_eq!(c.result_text(), "0.‾0188679245283");

        // terminating decimals have no recurring form in the cycle
        let mut c = Calc::new();
        type_text(&mut c, "1/2");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "1/2");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "0.5");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "1/2");
    }

    #[test]
    fn rdec_setup_off_skips_recurring_form() {
        let mut c = Calc::new();
        // SHIFT MODE (SETUP) ▼ 6:Rdec 2:OFF
        press(&mut c, &[SHIFT, MODE, DOWN, digit_code('6'), digit_code('2')]);
        type_text(&mut c, "1/7");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "1/7");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "0.1428571429");
        press(&mut c, &[SD]);
        assert_eq!(c.result_text(), "1/7");
    }

    #[test]
    fn prime_factorisation_fact() {
        let mut c = Calc::new();
        type_text(&mut c, "1014");
        press(&mut c, &[EQ, SHIFT, DEG]);
        assert_eq!(c.result_text(), "2×3×13²");
        // FACT again exits back to the number
        press(&mut c, &[SHIFT, DEG]);
        assert_eq!(c.result_text(), "1014");
        // = also exits the factorisation display
        press(&mut c, &[SHIFT, DEG]);
        assert_eq!(c.result_text(), "2×3×13²");
        press(&mut c, &[EQ]);
        assert_eq!(c.result_text(), "1014");

        // unfactored remainder over three digits is parenthesised whole
        let mut c = Calc::new();
        type_text(&mut c, "4104676");
        press(&mut c, &[EQ, SHIFT, DEG]);
        assert_eq!(c.result_text(), "2²×(1026169)");

        // FACT straight after typing, without =, does nothing
        let mut c = Calc::new();
        type_text(&mut c, "360");
        press(&mut c, &[SHIFT, DEG]);
        assert_eq!(c.result_text(), "360");

        let mut c = Calc::new();
        type_text(&mut c, "13");
        press(&mut c, &[EQ, SHIFT, DEG]);
        assert_eq!(c.result_text(), "13");
        let mut c = Calc::new();
        type_text(&mut c, "1013");
        press(&mut c, &[EQ, SHIFT, DEG]);
        assert_eq!(c.result_text(), "(1013)");
        let mut c = Calc::new();
        type_text(&mut c, "1");
        press(&mut c, &[EQ, SHIFT, DEG]);
        assert_eq!(c.result_text(), "Math ERROR");
    }

    #[test]
    fn prime_factorisation_errors() {
        for expr in ["1/2", "-5", "10000000000", "0"] {
            let mut c = Calc::new();
            type_text(&mut c, expr);
            press(&mut c, &[EQ, SHIFT, DEG]);
            assert_eq!(c.display_lines()[0], "Math ERROR", "expr {}", expr);
        }
    }
}

#[cfg(test)]
mod editor_tests {
    use super::*;
    // Key codes: SHIFT=7 ALPHA=23 MODE=71 AC=66 DEL=50 ==96,
    // ◀=38 ▶=55 ▲=39 ▼=54, fraction=5, x^=53, √=21, sin=52,
    // log_[=86, +=48, hyp=36, Ans=97, ×10^=98, (=35.
    const SHIFT: u32 = 7;
    const ALPHA: u32 = 23;
    const MODE: u32 = 71;
    const AC: u32 = 66;
    const DEL: u32 = 50;
    const EQ: u32 = 96;
    const LEFT: u32 = 38;
    const RIGHT: u32 = 55;
    const UP: u32 = 39;
    const DOWN: u32 = 54;
    const FRAC: u32 = 5;
    const POW: u32 = 53;
    const PLUS: u32 = 48;

    fn d(n: u32) -> u32 {
        match n {
            0 => 100, 1 => 0, 2 => 16, 3 => 32, 4 => 1, 5 => 17,
            6 => 33, 7 => 2, 8 => 18, 9 => 34, _ => panic!(),
        }
    }
    fn press(c: &mut Calc, codes: &[u32]) {
        for &k in codes { c.press(k); }
    }
    fn lineio(c: &mut Calc) {
        press(c, &[SHIFT, MODE, d(2)]); // SHIFT+MODE, 2:LineIO
    }

    #[test]
    fn token_cursor_jumps_and_delete() {
        let mut c = Calc::new();
        press(&mut c, &[52, d(3), d(0)]); // sin(30
        assert_eq!((c.expr.as_str(), c.cursor), ("sin(30", 6));
        press(&mut c, &[LEFT, LEFT]);
        assert_eq!(c.cursor, 4); // argument start
        press(&mut c, &[LEFT]);
        assert_eq!(c.cursor, 0); // whole `sin(` token, not one letter
        press(&mut c, &[RIGHT]);
        assert_eq!(c.cursor, 4);

        press(&mut c, &[AC, 97]); // Ans
        press(&mut c, &[LEFT]);
        assert_eq!(c.cursor, 0);
        press(&mut c, &[RIGHT, DEL]);
        assert_eq!(c.expr, "");

        // Longest token wins: PreAns / sinh⁻¹( / log_[ / ×10^ delete whole.
        press(&mut c, &[ALPHA, 97, DEL]);
        assert_eq!(c.expr, "");
        press(&mut c, &[36, d(4)]); // hyp menu 4:sinh^-1
        assert_eq!(c.expr, "sinh⁻¹(");
        press(&mut c, &[DEL]);
        assert_eq!(c.expr, "");
        press(&mut c, &[86, DEL]); // log_[
        assert_eq!(c.expr, "");
        press(&mut c, &[98, DEL]); // ×10^
        assert_eq!(c.expr, "");
    }

    #[test]
    fn fraction_navigation_and_exit() {
        let mut c = Calc::new();
        press(&mut c, &[d(1), FRAC, d(2)]); // 1/2, cursor in denominator
        press(&mut c, &[UP]);
        assert_eq!(c.cursor, 1); // numerator end
        press(&mut c, &[DOWN]);
        assert_eq!(c.cursor, 2); // denominator start (black-box: ▼ then 9 is 1/92)
        press(&mut c, &[RIGHT, RIGHT]); // past the denominator, exit the fraction
        assert_eq!((c.cursor, c.exited.len()), (3, 1));
        press(&mut c, &[LEFT]); // re-enter the denominator
        assert_eq!((c.cursor, c.exited.len()), (3, 0));
        press(&mut c, &[RIGHT, d(3), EQ]); // digit binds to the fraction
        // Structural grouping markers, not typed brackets: the
        // device draws no parentheses around the exited fraction.
        assert!(c.expr.contains(GROUP_OPEN));
        assert_eq!(display_expr(&c.expr), "(1/2)3");
        assert_eq!(c.result_text(), "3/2");

        // The denominator captures a following sum: no ▶ means
        // 1/(2+1/3), as recorded in arith/021.
        let mut c = Calc::new();
        press(&mut c, &[d(1), FRAC, d(2), PLUS, d(1), FRAC, d(3), EQ]);
        assert_eq!(c.result_text(), "3/7");
        // Exiting then typing an operator needs no grouping either.
        let mut c = Calc::new();
        press(&mut c, &[d(1), FRAC, d(2), RIGHT, PLUS, d(3), EQ]);
        assert_eq!(c.expr, "1/2+3");
        assert_eq!(c.result_text(), "7/2");

        // Boundary numerator <-> denominator, ▶/◀ between boxes:
        // ▲ lands at the numerator end, ▼ at the denominator
        // start (black-box verified).
        let mut c = Calc::new();
        press(&mut c, &[d(1), d(2), FRAC, d(3), d(4)]); // 12/34
        press(&mut c, &[UP]);
        assert_eq!(c.cursor, 2); // numerator end, same column
        press(&mut c, &[RIGHT]);
        assert_eq!(c.cursor, 3); // denominator start
        press(&mut c, &[LEFT]);
        assert_eq!(c.cursor, 2); // numerator end again
        press(&mut c, &[DOWN]);
        assert_eq!(c.cursor, 3); // denominator start
        press(&mut c, &[LEFT, LEFT, LEFT]);
        assert_eq!(c.cursor, 0); // numerator start
        press(&mut c, &[DOWN]);
        assert_eq!(c.cursor, 3); // denominator start again
    }

    #[test]
    fn nested_fractions() {
        // Template in an empty numerator nests; ▶ exits the
        // inner fraction, ▼ drops to the outer denominator.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, FRAC, d(1), DOWN, d(2), RIGHT, DOWN, d(3), EQ]);
        assert_eq!(display_expr(&c.expr), "(1/2)/3");
        assert_eq!(c.result_text(), "1/6");
        // Typed numerator becomes the inner numerator.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, d(1), FRAC, d(2), DOWN, d(3), EQ]);
        assert_eq!(c.result_text(), "1/6", "expr {}", display_expr(&c.expr));
        // Template in an empty denominator nests there.
        let mut c = Calc::new();
        press(&mut c, &[d(1), FRAC, FRAC, d(2), DOWN, d(3), EQ]);
        assert_eq!(c.result_text(), "3/2");
        // Both slots nested.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, FRAC, d(1), DOWN, d(2), RIGHT, DOWN, FRAC, d(3), DOWN, d(4), EQ]);
        assert_eq!(c.result_text(), "2/3");
        // Root in a numerator is its own box; ▼ reaches the
        // denominator after ▶ exits the radicand.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, 21, d(2), RIGHT, DOWN, 21, d(3), RIGHT, EQ]);
        assert_eq!(c.result_text(), "√6/3");
        // Power in a numerator likewise.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, d(2), POW, d(3), RIGHT, DOWN, d(4), EQ]);
        assert_eq!(c.result_text(), "2");
        // Function in a numerator needs `)` before ▼.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, 52, d(3), d(0), 51, DOWN, d(2), EQ]);
        assert_eq!(c.result_text(), "1/4", "expr {}", display_expr(&c.expr));
        // `)` inside a fraction slot is literal, not a close.
        let mut c = Calc::new();
        press(&mut c, &[35, FRAC, d(1), DOWN, d(2), 51, EQ]);
        assert_eq!(c.result_text(), "Syntax ERROR");
        // Sign in an empty slot belongs to the slot; sign
        // before the template belongs outside it.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, d(1), DOWN, 4, d(2), EQ]);
        assert_eq!(c.result_text(), "-1/2");
        assert!(c.expr.contains(GROUP_OPEN));
        let mut c = Calc::new();
        press(&mut c, &[FRAC, 4, d(1), DOWN, d(2), EQ]);
        assert_eq!(c.result_text(), "-1/2");
        // Fraction template in a mixed numerator nests there.
        let mut c = Calc::new();
        press(&mut c, &[SHIFT, FRAC, d(1), RIGHT, FRAC, d(2), DOWN, d(3), RIGHT, DOWN, d(4), EQ]);
        assert_eq!(c.result_text(), "7/6");
        // ◀ walk from the outer denominator: outer numerator
        // end, then inner denominator end.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, FRAC, d(1), DOWN, d(2), RIGHT, DOWN, d(3), LEFT, LEFT, LEFT, d(9), EQ]);
        assert_eq!(c.result_text(), "1/87");
        // DEL in an empty nested denominator steps back, the
        // template stays.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, FRAC, d(1), DOWN, d(2), RIGHT, DOWN, d(3), DEL, DEL]);
        assert_eq!(display_expr(&c.expr), "(1/2)/");
    }

    #[test]
    fn fraction_delete_at_box_start() {
        // DEL at the denominator start moves to the numerator
        // instead of deleting `/` and merging the digits.
        let mut c = Calc::new();
        press(&mut c, &[d(1), FRAC, d(2), LEFT]);
        assert_eq!(c.cursor, 2);
        press(&mut c, &[DEL]);
        assert_eq!((c.expr.as_str(), c.cursor), ("1/2", 1));
        press(&mut c, &[d(3)]);
        assert_eq!(c.expr, "13/2");
        // An empty denominator deletes its operator.
        let mut c = Calc::new();
        press(&mut c, &[d(1), FRAC, DEL]);
        assert_eq!(c.expr, "1");
    }

    #[test]
    fn power_navigation_and_exit() {
        let mut c = Calc::new();
        press(&mut c, &[d(2), POW, d(3), DOWN, d(4), EQ]); // 2^3 ▼ 4
        // ▼ stays in the exponent (black-box): 2^34, not (2^3)4.
        assert_eq!(display_expr(&c.expr), "2^34");

        let mut c = Calc::new();
        press(&mut c, &[d(2), POW, d(3), RIGHT, POW, d(2), EQ]);
        assert_eq!(display_expr(&c.expr), "(2^3)^2");
        assert_eq!(c.result_text(), "64");

        // ▲/▼ in the exponent stay in it (black-box).
        let mut c = Calc::new();
        press(&mut c, &[d(2), POW, d(3), UP, d(4)]);
        assert_eq!(display_expr(&c.expr), "2^34");

        // A factor typed at the exponent end belongs to the exponent.
        let mut c = Calc::new();
        press(&mut c, &[d(2), POW, d(3), ALPHA, 51]); // 2^3X
        assert_eq!(display_expr(&c.expr), "2^(3X)");

        // Nested powers: exiting the inner exponent keeps typed
        // text inside the outer exponent.
        let mut c = Calc::new();
        press(&mut c, &[d(2), POW, d(3), POW, d(2), RIGHT, d(4)]);
        assert_eq!(display_expr(&c.expr), "2^((3^2)4)");

        // DEL at the exponent start deletes the `^`, merging
        // base and exponent (black-box ROM: `2^3` ◀ DEL is
        // `23`, then 4 is `243`).
        let mut c = Calc::new();
        press(&mut c, &[d(2), POW, d(3), LEFT, DEL]);
        assert_eq!((c.expr.as_str(), c.cursor), ("23", 1));
        press(&mut c, &[d(5)]);
        assert_eq!(c.expr, "253");
    }

    #[test]
    fn root_function_and_log_box_exit() {
        let mut c = Calc::new();
        press(&mut c, &[21, d(9), RIGHT]); // √(9 ▶
        assert_eq!(c.expr, "√(9)");
        press(&mut c, &[PLUS, d(7), EQ]);
        assert_eq!(c.result_text(), "10");

        let mut c = Calc::new();
        press(&mut c, &[52, d(3), d(0), RIGHT]); // sin(30 ▶ wraps
        assert_eq!((c.expr.as_str(), c.cursor), ("sin(30", 0));

        // log base box -> argument box materialises `](`.
        let mut c = Calc::new();
        press(&mut c, &[86, d(2), RIGHT]);
        assert_eq!((c.expr.as_str(), c.cursor), ("log_[2](", 8));
        press(&mut c, &[d(8), UP]); // argument -> log base end
        assert_eq!(c.cursor, 6);
        press(&mut c, &[DOWN]); // base -> argument start
        assert_eq!(c.cursor, 8);
        press(&mut c, &[RIGHT, RIGHT, EQ]); // past 8, wrap, = auto-closes
        assert_eq!(c.expr, "log_[2](8)");
        assert_eq!(c.result_text(), "3");
    }

    #[test]
    fn operator_inside_a_box_stays_in_the_box() {
        // Editing inside the denominator: + belongs to it.
        let mut c = Calc::new();
        press(&mut c, &[d(1), FRAC, d(2), d(3), LEFT, PLUS, EQ]);
        assert_eq!(display_expr(&c.expr), "1/(2+3)");
        assert_eq!(c.result_text(), "1/5");
        // Editing inside the numerator likewise.
        let mut c = Calc::new();
        press(&mut c, &[d(1), d(2), FRAC, d(3), LEFT, LEFT, LEFT, PLUS, EQ]);
        assert_eq!(display_expr(&c.expr), "(1+2)/3");
        assert_eq!(c.result_text(), "1");
    }

    #[test]
    fn mixed_fraction_boxes_navigate() {
        let mut c = Calc::new();
        press(&mut c, &[d(1), SHIFT, FRAC, d(1), DOWN, d(2)]); // 1⌊1/2 (▼ to denominator; frac nests, parity framework)
        assert_eq!(c.expr, "1⌊1/2");
        press(&mut c, &[UP]);
        assert_eq!(c.cursor, 5); // numerator end (⌊ is 3 bytes)
        press(&mut c, &[DOWN]);
        assert_eq!(c.cursor, 6); // denominator start, as for a plain fraction
        press(&mut c, &[RIGHT, RIGHT]);
        assert_eq!(c.exited.len(), 1);

        // Template first: SHIFT+fraction opens whole/numerator/
        // denominator boxes and ▶ steps through them (arith/060).
        let mut c = Calc::new();
        press(&mut c, &[SHIFT, FRAC, d(1), RIGHT, d(2), RIGHT, d(3), EQ]);
        assert_eq!(c.expr, "1⌊2/3");
        assert_eq!(c.result_text(), "5/3");

        // Fraction first likewise: numerator, ▶, denominator.
        let mut c = Calc::new();
        press(&mut c, &[FRAC, d(1), RIGHT, d(2), EQ]);
        assert_eq!(c.result_text(), "1/2");
    }

    #[test]
    fn eaten_keys_and_radical_paren() {
        // ALPHA+digit and SHIFT+4 in COMP have no function.
        let mut c = Calc::new();
        press(&mut c, &[d(2), PLUS, ALPHA, d(4), EQ]);
        assert_eq!(c.result_text(), "Syntax ERROR");
        let mut c = Calc::new();
        press(&mut c, &[SHIFT, d(4), d(5)]);
        assert_eq!(c.expr, "5");
        // A non-variable key after STO/RCL is eaten, not typed.
        let mut c = Calc::new();
        press(&mut c, &[d(5), SHIFT, 3, d(1), AC, 3, d(1), EQ]);
        assert_eq!(c.expr, "");
        assert_eq!(c.result_text(), "");
        // `)` in a radicand is a literal: Syntax ERROR (arith/067).
        let mut c = Calc::new();
        press(&mut c, &[21, d(1), 51, EQ]);
        assert_eq!(c.result_text(), "Syntax ERROR");
    }

    #[test]
    fn result_editing_and_history() {
        // ◀ after = edits the expression from its end.
        let mut c = Calc::new();
        press(&mut c, &[d(1), PLUS, d(2), EQ]);
        assert_eq!(c.result_text(), "3");
        press(&mut c, &[LEFT]);
        assert_eq!(c.cursor, 3);
        press(&mut c, &[d(9), EQ]);
        assert_eq!(c.expr, "1+29");
        assert_eq!(c.result_text(), "30");

        // ▶ after = edits from its start.
        let mut c = Calc::new();
        press(&mut c, &[d(1), d(2), PLUS, d(3), EQ, RIGHT]);
        assert_eq!(c.cursor, 0);
        press(&mut c, &[d(9)]);
        assert_eq!(c.expr, "912+3");

        // ▲/▼ with a result showing still recall history, and ◀
        // then edits the recalled expression.
        let mut c = Calc::new();
        press(&mut c, &[d(1), PLUS, d(2), EQ, d(3), PLUS, d(4), EQ, UP]);
        // ▲ on a result recalls the previous calculation
        // (black-box ROM), not the one showing.
        assert_eq!((c.expr.as_str(), c.result_text().as_str()), ("1+2", "3"));
        press(&mut c, &[UP]);
        assert_eq!(c.expr, "1+2");
        press(&mut c, &[DOWN]);
        assert_eq!(c.expr, "3+4");
        press(&mut c, &[LEFT, d(9), EQ]);
        assert_eq!(c.result_text(), "52");
    }

    #[test]
    fn error_goto_returns_to_expression() {
        let mut c = Calc::new();
        press(&mut c, &[d(1), FRAC, d(0), EQ]);
        assert_eq!(c.display_lines()[0], "Math ERROR");
        press(&mut c, &[RIGHT]); // Goto: end of the expression
        assert_eq!(c.cursor, 3);
        press(&mut c, &[DEL, d(2), EQ]);
        assert_eq!(c.result_text(), "1/2");

        let mut c = Calc::new();
        press(&mut c, &[d(1), FRAC, d(0), EQ, LEFT]); // Goto: end too
        assert_eq!(c.cursor, 3);
    }

    #[test]
    fn ins_overwrite_is_lineio_only() {
        let mut c = Calc::new();
        lineio(&mut c);
        press(&mut c, &[d(1), d(2), d(3), LEFT, LEFT]);
        assert_eq!(c.cursor, 1);
        press(&mut c, &[SHIFT, DEL]); // INS on
        assert!(c.overwrite);
        press(&mut c, &[d(9)]);
        assert_eq!((c.expr.as_str(), c.cursor), ("193", 2));
        press(&mut c, &[d(8), d(7)]); // replace, then append at the end
        assert_eq!(c.expr, "1987");
        press(&mut c, &[SHIFT, DEL, LEFT, d(6)]); // INS off: insert again
        assert!(!c.overwrite);
        assert_eq!(c.expr, "19867");
        // AC returns to insert mode.
        press(&mut c, &[SHIFT, DEL, AC]);
        assert!(!c.overwrite);

        // Overwrite replaces a whole token under the cursor.
        let mut c = Calc::new();
        lineio(&mut c);
        press(&mut c, &[d(1), d(2), LEFT, SHIFT, DEL, 52]); // sin( over 2
        assert_eq!(c.expr, "1sin(");
        press(&mut c, &[DEL]);
        assert_eq!(c.expr, "1");

        // MathIO is always insert: SHIFT+DEL does not toggle.
        let mut c = Calc::new();
        press(&mut c, &[SHIFT, DEL]);
        assert!(!c.overwrite);
        press(&mut c, &[d(1), d(2), LEFT, d(9)]);
        assert_eq!(c.expr, "192");
    }

    #[test]
    fn lineio_has_no_template_exit() {
        let mut c = Calc::new();
        lineio(&mut c);
        press(&mut c, &[d(1), FRAC, d(2), RIGHT, d(3)]);
        assert_eq!(c.exited.len(), 0);
        // No template exit in LineIO: ▶ at a denominator end is
        // eaten (no wrap), so the digit extends the denominator
        // (black-box ROM).
        assert_eq!(c.expr, "1/23");
    }


    #[test]
    fn nested_box_exit_leaves_outer_box_next() {
        // sin(1/2: ▶ exits the fraction, ▶ again wraps to
        // the start (unclosed argument, black-box).
        let mut c = Calc::new();
        press(&mut c, &[52, d(1), FRAC, d(2), RIGHT]);
        assert_eq!(c.exited.len(), 1);
        press(&mut c, &[RIGHT]);
        assert_eq!((c.expr.as_str(), c.cursor, c.exited.len()), ("sin(1/2", 0, 0)); // unclosed arg: wraps
        // √(1/2 likewise; log_[1/2 ▶ ▶ enters the argument box.
        let mut c = Calc::new();
        press(&mut c, &[21, d(1), FRAC, d(2), RIGHT, RIGHT]);
        assert_eq!(c.expr, "√(1/2)");
        let mut c = Calc::new();
        press(&mut c, &[86, d(1), FRAC, d(2), RIGHT, RIGHT]);
        assert_eq!(c.expr, "log_[1/2](");
        // A parenthesised exponent is left past its `)`.
        let mut c = Calc::new();
        press(&mut c, &[d(2), POW, 35, d(1), FRAC, d(3), 51, LEFT]);
        assert_eq!(c.cursor, 6); // denominator end, before `)`
        press(&mut c, &[RIGHT, RIGHT]);
        assert_eq!((c.cursor, c.exited.len()), (7, 0));
    }

    #[test]
    fn prompt_delete_removes_whole_token() {
        // Typed into a STAT editor cell, DEL removes the whole
        // `sin(` token from the uncommitted input (it deletes the
        // line only when there is no input).
        let mut c = Calc::new();
        press(&mut c, &[MODE, d(3), d(1)]); // STAT 1-VAR editor
        press(&mut c, &[52]); // sin(
        assert_eq!(c.display_lines()[1], "1 >         sin(");
        press(&mut c, &[DEL]);
        assert_eq!(c.display_lines()[1], "1 >");
    }
}

#[cfg(test)]
mod cmplx_key_tests {
    use super::*;
    // Key codes: SHIFT=7, MODE=71, ENG/i=19, (-)/∠=4, +=48, -=64,
    // ×=49, ÷=65, (=35, )=51, ==96, S⇔D=67, AC=66, down=54, up=39,
    // digits 1..9,0 = 0,16,32,1,17,33,2,18,34,100.
    fn keys(codes: &[u32]) -> Calc {
        let mut c = Calc::new();
        for &k in codes { c.press(k); }
        c
    }
    fn cmplx(codes: &[u32]) -> Calc {
        let mut all = vec![71, 16]; // MODE 2:CMPLX
        all.extend_from_slice(codes);
        keys(&all)
    }

    #[test]
    fn eng_inputs_i_and_exact_rect_result() {
        // (2+6i)÷(2i) =
        let c = cmplx(&[35, 16, 48, 33, 19, 51, 65, 35, 16, 19, 51, 96]);
        assert_eq!(c.result_text(), "3-i");
    }

    #[test]
    fn angle_fraction_operand_and_sd_wrap() {
        // 2∠1/3 (fraction template after ∠): entry, then value.
        let mut c = cmplx(&[16, 7, 4, 5, 0, 54, 32, 55]);
        let _ = c.render();
        c.press(96);
        assert!(c.result_text().starts_with("1.9999"), "{}", c.result_text());
        // 1/2∠1/3
        let mut c = cmplx(&[5, 0, 54, 16, 55, 7, 4, 5, 0, 54, 32, 55, 96]);
        assert!(c.result_text().starts_with("0.4999"), "{}", c.result_text());
        // Mixed template after ∠ must not panic.
        let mut c = cmplx(&[16, 7, 4, 7, 5, 0, 55, 0, 54, 32, 55]);
        let _ = c.render();
        c.press(96);
        assert!(!c.result_text().is_empty(), "{}", c.result_text());
    }

    #[test]
    fn polar_input_exact_then_decimal_via_sd() {
        // 2∠45 =  (SHIFT+(-) is ∠)
        let mut c = cmplx(&[16, 7, 4, 1, 17, 96]);
        assert_eq!(c.result_text(), "√2+√2i");
        c.press(67); // S⇔D
        assert_eq!(c.result_text(), "1.414213562+1.414213562i");
        c.press(67);
        assert_eq!(c.result_text(), "√2+√2i");
        // SHIFT+= is the approximate (decimal) result directly.
        let c = cmplx(&[16, 7, 4, 1, 17, 7, 96]);
        assert_eq!(c.result_text(), "1.414213562+1.414213562i");
    }

    #[test]
    fn conversion_commands_via_cmplx_menu() {
        // 3+4i SHIFT+2 3:▶r∠θ =
        let mut c = cmplx(&[32, 48, 1, 19, 7, 16, 32, 96]);
        assert_eq!(c.result_text(), "5∠53.13010235");
        // After the result, SHIFT+2 4:▶a+bi = converts it back,
        // keeping the exact rectangular form.
        for k in [7, 16, 1, 96] { c.press(k); }
        assert_eq!(c.result_text(), "3+4i");
        // 10∠30▶a+bi = 5√3+5i exactly, decimal on S⇔D.
        let mut c = cmplx(&[0, 100, 7, 4, 32, 100, 7, 16, 1, 96]);
        assert_eq!(c.result_text(), "5√3+5i");
        c.press(67);
        assert_eq!(c.result_text(), "8.660254038+5i");
    }

    #[test]
    fn arg_and_conjg_via_cmplx_menu() {
        // SHIFT+2 1:arg ( 1+i ) =
        let c = cmplx(&[7, 16, 0, 0, 48, 19, 51, 96]);
        assert_eq!(c.result_text(), "45");
        // SHIFT+2 2:Conjg ( 2+3i ) =
        let c = cmplx(&[7, 16, 16, 16, 48, 32, 19, 51, 96]);
        assert_eq!(c.result_text(), "2-3i");
        // Conjg after a result shows Conjg( alone (black-box
        // lane B); Ans ) = then conjugates Ans.
        let mut c = cmplx(&[16, 48, 32, 19, 96]);
        for k in [7, 16, 16, 97, 51, 96] { c.press(k); }
        assert_eq!(c.result_text(), "2-3i");
        // arg(0) is a Math ERROR.
        let c = cmplx(&[7, 16, 0, 100, 51, 96]);
        assert_eq!(c.display_lines()[0], "Math ERROR");
    }

    #[test]
    fn arg_exact_in_radians() {
        // SHIFT+MODE 4:Rad, MODE 2:CMPLX, arg(1+i) =
        let c = keys(&[7, 71, 1, 71, 16, 7, 16, 0, 0, 48, 19, 51, 96]);
        assert_eq!(c.result_text(), "π/4");
    }

    #[test]
    fn setup_cmplx_polar_format() {
        // SHIFT+MODE, down, 3:CMPLX, 2:r∠θ; MODE 2; √2▶+√2▶i =
        // (▶ exits the radical box; `)` would be a literal glyph).
        let mut c = keys(&[7, 71, 54, 32, 16, 71, 16,
                           21, 16, 55, 48, 21, 16, 55, 19, 96]);
        assert_eq!(c.result_text(), "2∠45");
        c.press(67); // S⇔D: decimal polar, same digits here
        assert_eq!(c.result_text(), "2∠45");
        // A non-special angle falls back to decimal polar.
        let c = keys(&[7, 71, 54, 32, 16, 71, 16, 32, 48, 1, 19, 96]);
        assert_eq!(c.result_text(), "5∠53.13010235");
        // arg still displays as a plain angle under polar format.
        let c = keys(&[7, 71, 54, 32, 16, 71, 16, 7, 16, 0, 0, 48, 19, 51, 96]);
        assert_eq!(c.result_text(), "45");
    }

    #[test]
    fn eqn_complex_roots_follow_cmplx_format() {
        // Polar setup, MODE 5:EQN, 3:quadratic, a=1 b=0 c=1.
        let c = keys(&[7, 71, 54, 32, 16, 71, 17, 32,
                       0, 96, 100, 96, 0, 96, 96]);
        let lines = c.display_lines();
        assert!(lines.iter().any(|l| l == "X1=1∠90"), "{:?}", lines);
        assert!(lines.iter().any(|l| l == "X2=1∠-90"), "{:?}", lines);
    }

    #[test]
    fn ran_sequence_ac_reset_and_ans() {
        // SHIFT+. = Ran#, = draws; AC does not reseed, reset does.
        let draw = |c: &mut Calc| -> String {
            for k in [7, 99, 96] { c.press(k); }
            c.result_text()
        };
        let mut a = Calc::new();
        let first = draw(&mut a);
        a.press(66); // AC
        let second = draw(&mut a);
        // A fresh calculator repeats from the first draw...
        let mut b = Calc::new();
        assert_eq!(draw(&mut b), first);
        // ...and its second draw matches a's post-AC draw, so AC
        // advanced nothing and reseeded nothing.
        b.press(66);
        assert_eq!(draw(&mut b), second);
        // Reset (CLR All path) reseeds.
        a.reset();
        assert_eq!(draw(&mut a), first);
        // The draw lands in Ans: Ans = recalls it, STO A stores it.
        let mut c = Calc::new();
        let drawn = draw(&mut c);
        for k in [66, 97, 96] { c.press(k); } // AC Ans =
        assert_eq!(c.result_text(), drawn);
        for k in [7, 3, 4] { c.press(k); } // SHIFT STO A
        for k in [66, 23, 4, 96] { c.press(k); } // AC ALPHA A =
        assert_eq!(c.result_text(), drawn);
    }

    #[test]
    fn verify_assigns_ans_and_rejects_outside_mode() {
        // MODE down 2:VERIFY, 1<2 via SHIFT+6 menu, = -> TRUE, Ans=1.
        let mut c = keys(&[71, 54, 16, 0, 7, 33, 1, 16, 96]);
        assert_eq!(c.result_text(), "TRUE");
        for k in [66, 71, 0, 97, 96] { c.press(k); } // AC MODE 1 Ans =
        assert_eq!(c.result_text(), "1");
        // FALSE assigns 0.
        let mut c = keys(&[71, 54, 16, 16, 7, 33, 1, 0, 96]);
        assert_eq!(c.result_text(), "FALSE");
        for k in [66, 71, 0, 97, 96] { c.press(k); }
        assert_eq!(c.result_text(), "0");
        // No relational operator: Syntax ERROR, not a plain result.
        let c = keys(&[71, 54, 16, 0, 48, 16, 96]);
        assert_eq!(c.result_text(), "Syntax ERROR");
        // Relational input in COMP is a Syntax ERROR too.
        let c = keys(&[0, 23, 6, 0, 96]); // 1 ALPHA+CALC(=) 1 =
        assert_eq!(c.result_text(), "Syntax ERROR");
    }

    #[test]
    fn eqn_editor_ac_and_solution_return() {
        // MODE 5 EQN, 3 quadratic: the coefficient grid, a=1
        // committed, AC clears every coefficient and stays.
        let mut c = keys(&[71, 17, 32]);
        assert_eq!(c.display_lines(), ["a b c", "0 0 0", "               0"]);
        for k in [0, 96, 66] { c.press(k); }
        assert_eq!(c.display_lines(), ["a b c", "0 0 0", "               0"]);
        // Solve x²-3x+2: committing c only arms the solve, the
        // next = runs it. Solutions page one at a time with =
        // (X1, X2, X-Value, Y-Value pages); = after the last page
        // returns to the grid with coefficients kept editable,
        // and AC returns at once.
        for k in [0, 96, 4, 32, 96, 16, 96] { c.press(k); }
        assert_eq!(c.display_lines()[1], "1 -3 2", "armed, not solved");
        c.press(96);
        assert!(c.result_text().contains("X1=2"), "{}", c.result_text());
        c.press(96); // X2 page, still on the solution screen
        assert!(c.result_text().contains("X1=2"), "{}", c.result_text());
        for _ in 0..3 { c.press(96); } // X/Y-Value pages, then back
        assert_eq!(c.display_lines()[1], "1 -3 2");
    }

    #[test]
    fn basen_bin_conversion_refusal() {
        // DEC 40000 does not fit 16-bit BIN: Math ERROR, base kept.
        let mut c = keys(&[71, 1, 1, 100, 100, 100, 100, 96]);
        assert_eq!(c.result_text(), "40000");
        c.press(69); // BIN key (log)
        assert_eq!(c.result_text(), "Math ERROR");
        for k in [38, 96] { c.press(k); } // Goto, = recomputes in DEC
        assert_eq!(c.result_text(), "40000");
        c.press(53); // HEX key (x^) converts
        assert_eq!(c.result_text(), "00009C40");
    }

    #[test]
    fn cmplx_keys_are_inert_in_comp() {
        // SHIFT+2 in COMP inserts nothing; 1+2 still computes.
        let c = keys(&[7, 16, 0, 48, 16, 96]);
        assert_eq!(c.result_text(), "3");
        // SHIFT+(-) in COMP inserts the minus sign (recorded frame
        // shift/039), so this is 1-+2.
        let c = keys(&[0, 7, 4, 48, 16, 96]);
        assert_eq!(c.result_text(), "-1");
    }

    #[test]
    fn history_recall_restores_exact_form() {
        let mut c = cmplx(&[16, 7, 4, 1, 17, 96]); // 2∠45=
        c.press(66); // AC
        c.press(39); // recall: exact form first (black-box ROM)
        assert_eq!(c.result_text(), "√2+√2i");
        c.press(67); // S⇔D to decimal
        assert_eq!(c.result_text(), "1.414213562+1.414213562i");
    }
}

#[cfg(test)]
mod table_key_tests {
    use super::*;
    // MODE=71, SHIFT=7, ALPHA=23, AC=66, DEL=50, down=54, = is 96,
    // '('=35 (ALPHA+) is X), ')'=51, '+'=48, '-'=64, (-)=4, '/'=5,
    // x\u{b2}=37, '.'=99; digits 1..9,0 = 0,16,32,1,17,33,2,18,34,100.
    fn keys(codes: &[u32]) -> Calc {
        let mut c = Calc::new();
        for &k in codes { c.press(k); }
        c
    }
    fn press(c: &mut Calc, codes: &[u32]) {
        for &k in codes { c.press(k); }
    }
    fn lines(c: &Calc) -> Vec<String> { c.display_lines() }
    fn table_lines(c: &Calc) -> Vec<String> {
        match &c.screen {
            Screen::List { lines, .. } => lines.clone(),
            _ => panic!("not a table screen: {:?}", c.display_lines()),
        }
    }
    /// MODE 7 (TABLE), then SHIFT+MODE, down, 5:TABLE, 2:f(x),g(x).
    fn two_function_calc() -> Calc {
        keys(&[71, 2, 7, 71, 54, 17, 16])
    }

    #[test]
    fn single_function_defaults_and_ac_returns_to_f() {
        // Default TABLE setting prompts g(X)= too (recorded
        // frames); leaving it empty tabulates f only.
        // f(X)=X\u{b2}+1/2, then Start/End/Step all default (1/5/1).
        let mut c = keys(&[71, 2]);
        assert_eq!(lines(&c), ["f(X)=", "\u{25a0}"]);
        press(&mut c, &[96]); // empty f(X)= stays on the prompt
        assert_eq!(lines(&c), ["f(X)=", "\u{25a0}"]);
        press(&mut c, &[23, 51, 37, 48, 0, 5, 16, 96]);
        assert_eq!(lines(&c), ["g(X)=", "\u{25a0}"]);
        press(&mut c, &[96]); // g left empty
        assert_eq!(lines(&c), ["Start?", "1\u{25a0}"]);
        press(&mut c, &[96]);
        assert_eq!(lines(&c), ["End?", "5\u{25a0}"]);
        press(&mut c, &[96]);
        assert_eq!(lines(&c), ["Step?", "1\u{25a0}"]);
        press(&mut c, &[96]);
        assert_eq!(lines(&c)[0], "AC Break");
        c.run_ticks(600_000);
        assert_eq!(lines(&c), ["TABLE  X  f(X)", "1  1.5", "2  4.5", "3  9.5"]);
        assert_eq!(table_lines(&c).len(), 5);
        assert_eq!(table_lines(&c)[4], "5  25.5");
        // Generating the table leaves the last X in variable X.
        assert_eq!(c.vars[7].re, 5.0);
        // AC returns to the retained f(X)= input, ready to edit.
        press(&mut c, &[66]);
        assert_eq!(lines(&c), ["f(X)=", "X\u{b2}+1/2\u{25a0}"]);
    }

    #[test]
    fn two_functions_via_setup() {
        // Manual example: f(x)=x\u{b2}+1/2, g(x)=x\u{b2}-1/2, -1..1 step 0.5.
        let mut c = two_function_calc();
        assert_eq!(lines(&c), ["f(X)=", "\u{25a0}"]);
        press(&mut c, &[23, 51, 37, 48, 0, 5, 16, 96]);
        assert_eq!(lines(&c), ["g(X)=", "\u{25a0}"]);
        press(&mut c, &[23, 51, 37, 64, 0, 5, 16, 96]);
        assert_eq!(lines(&c), ["Start?", "1\u{25a0}"]);
        press(&mut c, &[4, 0, 96, 0, 96, 100, 99, 17, 96]); // -1, 1, 0.5
        c.run_ticks(600_000);
        assert_eq!(lines(&c)[0], "X  f(X)  g(X)");
        assert_eq!(table_lines(&c), [
            "-1  1.5  0.5", "-0.5  0.75  -0.25", "0  0.5  -0.5",
            "0.5  0.75  -0.25", "1  1.5  0.5",
        ]);
        assert_eq!(c.vars[7].re, 1.0);
    }

    #[test]
    fn empty_g_is_f_only_but_keeps_20_row_limit() {
        let mut c = two_function_calc();
        press(&mut c, &[23, 51, 96, 96]); // f(X)=X, g(X)= left empty
        assert_eq!(lines(&c), ["Start?", "1\u{25a0}"]);
        press(&mut c, &[96, 16, 0, 96, 96]); // Start 1, End 21, Step 1: 21 rows
        assert_eq!(lines(&c)[0], "Insufficient MEM");
        // AC back to f(X)=, run it again with End 20: exactly 20 rows.
        press(&mut c, &[66, 96, 96, 96, 16, 100, 96, 96]);
        c.run_ticks(600_000);
        assert_eq!(lines(&c)[0], "TABLE  X  f(X)");
        assert_eq!(table_lines(&c).len(), 20);
        assert_eq!(table_lines(&c)[19], "20  20");
    }

    #[test]
    fn thirty_row_limit_single_function() {
        // SETUP TABLE 1:f(x) first (the default f(x),g(x) caps at 20).
        let mut c = keys(&[71, 2, 7, 71, 54, 17, 0, 23, 51, 96]); // f(X)=X
        press(&mut c, &[96, 32, 0, 96, 96]); // 1..31 step 1: 31 rows
        assert_eq!(lines(&c)[0], "Insufficient MEM");
        press(&mut c, &[66, 96, 96, 32, 100, 96, 96]); // 1..30: 30 rows
        assert_eq!(table_lines(&c).len(), 30);
        assert_eq!(table_lines(&c)[29], "30  30");
        assert_eq!(c.vars[7].re, 30.0);
    }

    #[test]
    fn step_landing_exactly_on_end_is_counted() {
        // 0 to 0.3 in steps of 0.1 is four rows despite float drift.
        let mut c = keys(&[71, 2, 23, 51, 96, 96]); // f(X)=X, g empty
        press(&mut c, &[100, 96, 100, 99, 32, 96, 100, 99, 0, 96]);
        assert_eq!(table_lines(&c), ["0  0", "0.1  0.1", "0.2  0.2", "0.3  0.3"]);
    }

    #[test]
    fn invalid_range_or_step_is_math_error() {
        for range in [
            &[17, 96, 0, 96, 96][..],       // Start 5, End 1
            &[96, 96, 100, 96][..],          // Step 0
            &[96, 96, 4, 0, 96][..],         // Step -1
        ] {
            let mut c = keys(&[71, 2, 23, 51, 96, 96]); // g empty
            press(&mut c, range);
            assert_eq!(lines(&c)[0], "Math ERROR");
        }
        // End equal to Start is a single row.
        let mut c = keys(&[71, 2, 23, 51, 96, 96]); // g empty
        press(&mut c, &[32, 96, 32, 96, 96]);
        assert_eq!(table_lines(&c), ["3  3"]);
    }

    #[test]
    fn forbidden_and_undefined_functions() {
        // Pol( cannot be used in a TABLE function. The syntax
        // check lands at generation, not at f(X)= commit
        // (black-box: committing advances to g(X)=).
        let mut c = keys(&[71, 2, 7, 48, 23, 51, 96]);
        assert_eq!(lines(&c)[0], "g(X)=");
        press(&mut c, &[96, 96, 96, 96]); // g empty, Start/End/Step
        assert_eq!(lines(&c)[0], "Syntax ERROR");
        press(&mut c, &[66]);
        assert_eq!(lines(&c), ["f(X)=", "Pol(X\u{25a0}"]);
        // A trailing operator is likewise a generation-time
        // syntax error.
        let mut c = keys(&[71, 2, 23, 51, 48, 96]);
        assert_eq!(lines(&c)[0], "g(X)=");
        press(&mut c, &[96, 96, 96, 96]);
        assert_eq!(lines(&c)[0], "Syntax ERROR");
        // 1/X is fine as a function; the undefined row reads ERROR.
        let mut c = keys(&[71, 2, 0, 5, 23, 51, 96, 96]); // g empty
        press(&mut c, &[4, 0, 96, 0, 96, 96]);
        assert_eq!(table_lines(&c), ["-1  -1", "0  ERROR", "1  1"]);
    }

    #[test]
    fn setup_back_to_single_and_display_switch_clears_function() {
        let mut c = two_function_calc();
        // SHIFT+MODE, down, 5:TABLE, 1:f(x) from the f(X)= prompt.
        press(&mut c, &[7, 71, 54, 17, 0]);
        press(&mut c, &[23, 51, 96]);
        assert_eq!(lines(&c), ["Start?", "1\u{25a0}"]); // no g(X)= prompt
        press(&mut c, &[96, 96, 96, 66]); // generate, AC to f(X)=
        assert_eq!(lines(&c), ["f(X)=", "X\u{25a0}"]);
        // Switching to LineIO in TABLE mode deletes the function.
        press(&mut c, &[7, 71, 16]);
        assert_eq!(lines(&c), ["f(X)=", "\u{25a0}"]);
    }

    #[test]
    fn prompt_vocabulary_and_del_whole_name() {
        let mut c = keys(&[71, 2, 52, 50]); // sin( then DEL
        assert_eq!(lines(&c), ["f(X)=", "\u{25a0}"]);
        // f(X)=Abs(X) is a Syntax ERROR at generation
        // (black-box), while Rnd(X) generates.
        press(&mut c, &[7, 36, 23, 51, 51, 96]);
        assert_eq!(lines(&c)[0], "g(X)=");
        press(&mut c, &[96, 96, 96, 96]); // g empty, Start/End/Step
        assert_eq!(c.result_text(), "Syntax ERROR");
        press(&mut c, &[66, 66]); // AC to f(X)=, AC clears it
        press(&mut c, &[7, 100, 23, 51, 51, 96, 96]); // Rnd(X), g empty
        press(&mut c, &[4, 0, 96, 0, 96, 96]);
        assert_eq!(table_lines(&c), ["-1  -1", "0  0", "1  1"]);
    }
}

#[cfg(test)]
mod matvec_editor_key_tests {
    use super::*;
    // Key codes: SHIFT=7 MODE=71 AC=66 DEL=50 ==96, arrows
    // left=38 right=55 up=39 down=54, digits via d().
    fn d(n: u32) -> u32 {
        match n { 0=>100, 1=>0, 2=>16, 3=>32, 4=>1, 5=>17, 6=>33, 7=>2, 8=>18, 9=>34, _=>panic!() }
    }
    fn press(c: &mut Calc, codes: &[u32]) {
        for &k in codes { c.press(k); }
    }
    fn lines(c: &Calc) -> Vec<String> { c.display_lines() }
    /// MODE 6 MATRIX, 1:MatA, 5:2×2, elements 2,1,1,1 (cursor
    /// stays on the last cell, editor still open).
    fn mat_a_2111() -> Calc {
        let mut c = Calc::new();
        press(&mut c, &[71, d(6), d(1), d(5)]);
        press(&mut c, &[d(2), 96, d(1), 96, d(1), 96, d(1), 96]);
        c
    }

    #[test]
    fn matrix_editor_grid_type_commit_stays_on_last() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(6), d(1), d(5)]); // MODE MATRIX MatA 2×2
        assert_eq!(lines(&c), ["MatA", "[0 0]", "[0 0]"]);
        // Typing shows in the cursor cell but is not stored yet.
        press(&mut c, &[d(2)]);
        assert_eq!(lines(&c), ["MatA", "[2 0]", "[0 0]"]);
        assert_eq!(c.result_text(), "[0 0; 0 0]");
        // = commits and moves right; on the last cell it stays.
        press(&mut c, &[96, d(1), 96, d(1), 96, d(1), 96]);
        assert_eq!(lines(&c), ["MatA", "[2 1]", "[1 1]"]);
        assert_eq!(c.result_text(), "[2 1; 1 1]");
        let (_, row, col, width) = c.editor_layout(EditorKind::Matrix);
        assert_eq!((row, col, width), (2, 3, 1), "cursor on last cell");
        // Overwriting the last cell, then AC exits to the result.
        press(&mut c, &[d(9), 96]);
        assert_eq!(c.result_text(), "[2 1; 1 9]");
        press(&mut c, &[d(1), 96, 38, 38, 38, 66]); // restore 1, ◀◀◀, AC
        // AC leaves a blank expression with Ans (0) on the result
        // line, as recorded; MatA is recalled by name.
        assert_eq!(c.result_text(), "0");
        press(&mut c, &[7, d(4), d(3), 96]); // SHIFT+4 MatA =
        assert_eq!(c.result_text(), "[2 1; 1 1]");
    }

    #[test]
    fn matrix_editor_arrows_commit_clamp_and_render_highlight() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(6), d(2), d(1)]); // MatB 3×3
        assert_eq!(lines(&c), ["MatB", "[0 0 0]", "[0 0 0]", "[0 0 0]"]);
        // ▶ while typing edits the typed input, it does not
        // commit the 5 or move cells (black-box).
        press(&mut c, &[d(5), 55]);
        assert_eq!(c.result_text(), "[0 0 0; 0 0 0; 0 0 0]");
        press(&mut c, &[96]); // commit 5, cursor to next cell
        assert_eq!(c.result_text(), "[5 0 0; 0 0 0; 0 0 0]");
        let before = c.render();
        press(&mut c, &[54]); // ▼ same column: centre cell
        assert_ne!(before, c.render(), "cursor highlight moved");
        press(&mut c, &[d(6), 96]); // centre = 6, cursor right
        press(&mut c, &[39, 38, 38, 38]); // ▲ then ◀◀◀ clamped at first cell
        let (_, row, col, _) = c.editor_layout(EditorKind::Matrix);
        assert_eq!((row, col), (1, 1));
        assert_eq!(c.result_text(), "[5 0 0; 0 6 0; 0 0 0]");
        // ▲/◀ at the first cell stay put; ▼/▶ at the last too.
        press(&mut c, &[39, 38]);
        assert_eq!(c.editor_pos(EditorKind::Matrix), 0);
        press(&mut c, &[54, 54, 55, 55, 54, 55]);
        assert_eq!(c.editor_pos(EditorKind::Matrix), 8);
    }

    #[test]
    fn editor_del_edits_input_then_clears_cell() {
        let mut c = mat_a_2111();
        // Cursor is on the last cell. Typed input: DEL removes
        // one character/token at a time.
        press(&mut c, &[d(1), d(2), 50]);
        assert_eq!(lines(&c), ["MatA", "[2 1]", "[1 1]"]);
        press(&mut c, &[50]);
        assert_eq!(lines(&c), ["MatA", "[2 1]", "[1 1]"], "stored value back");
        // DEL with nothing typed clears the cursor cell to 0.
        press(&mut c, &[50]);
        assert_eq!(c.result_text(), "[2 1; 1 0]");
        // AC discards an uncommitted edit and stays in the grid
        // (black-box); a second AC exits.
        press(&mut c, &[d(7), 66]);
        assert_eq!(c.result_text(), "[2 1; 1 0]");
        press(&mut c, &[66]);
        assert_eq!(c.result_text(), "0");
        press(&mut c, &[7, d(4), d(3), 96]);
        assert_eq!(c.result_text(), "[2 1; 1 0]");
    }

    #[test]
    fn matrix_data_reedit_and_redimension_keeps_overlap() {
        let mut c = mat_a_2111();
        press(&mut c, &[66]); // AC to calculation screen
        press(&mut c, &[7, d(4), d(2), d(1)]); // SHIFT+4 Data MatA
        assert_eq!(lines(&c), ["MatA", "[2 1]", "[1 1]"]);
        press(&mut c, &[55, 54, d(5), 96, 66]); // to last cell, 5, AC
        assert_eq!(c.result_text(), "0");
        press(&mut c, &[7, d(4), d(3), 96]);
        assert_eq!(c.result_text(), "[2 1; 1 5]");
        // Dim 3×3 keeps the 2×2 block, pads with 0.
        press(&mut c, &[7, d(4), d(1), d(1), d(1)]);
        assert_eq!(lines(&c), ["MatA", "[2 1 0]", "[1 5 0]", "[0 0 0]"]);
        press(&mut c, &[66]);
        // Dim 2×3 (menu 4) keeps rows, drops the third.
        press(&mut c, &[7, d(4), d(1), d(1), d(4)]);
        assert_eq!(lines(&c), ["MatA", "[2 1 0]", "[1 5 0]"]);
        // Data on an undefined matrix falls through to Dim.
        press(&mut c, &[7, d(4), d(2), d(3)]); // SHIFT+4 from editor, Data MatC
        assert_eq!(lines(&c)[0], "MatC(m×n) m×n?");
        // 1-row dimensions are on the scrolled page, renumbered
        // 1:1×3, 2:1×2, 3:1×1 (recorded matrix/074); 9 on page 1
        // is eaten.
        press(&mut c, &[d(9)]);
        assert_eq!(lines(&c)[0], "MatC(m×n) m×n?");
        press(&mut c, &[54, d(3)]); // ▼, 3:1×1
        assert_eq!(lines(&c), ["MatC", "[0]"]);
        press(&mut c, &[d(7), 96, 66]);
        assert_eq!(c.result_text(), "0");
        press(&mut c, &[7, d(4), d(5), 96]); // MatC =
        assert_eq!(c.result_text(), "[7]");
    }

    #[test]
    fn editor_expression_cells_and_error_return() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(6), d(1), d(5)]); // MatA 2×2
        press(&mut c, &[d(1), 5, d(2), 96]); // 1/2 =
        press(&mut c, &[21, d(4), 51, 96]); // √(4) =
        assert_eq!(c.result_text(), "[1/2 2; 0 0]");
        // A failing cell expression errors, ▶ returns to the
        // editor with the input kept for fixing.
        press(&mut c, &[d(1), 65, d(0), 96]); // 1÷0 =
        assert_eq!(lines(&c)[0], "Math ERROR");
        press(&mut c, &[55]);
        assert_eq!(lines(&c), ["MatA", "[0.5 2]", "[1÷0 0]"], "columns aligned");
        press(&mut c, &[50, 50, 50, d(3), 96, d(4), 96, 66]);
        assert_eq!(c.result_text(), "0");
        press(&mut c, &[7, d(4), d(3), 96]);
        assert_eq!(c.result_text(), "[1/2 2; 3 4]");
        // AC on the error cancels the typed input, back in editor.
        press(&mut c, &[7, d(4), d(2), d(1), d(1), 65, d(0), 96]);
        assert_eq!(lines(&c)[0], "Math ERROR");
        press(&mut c, &[66]);
        assert_eq!(lines(&c), ["MatA", "[0.5 2]", "[  3 4]"]);
        press(&mut c, &[66]);
        assert_eq!(c.result_text(), "0");
    }

    #[test]
    fn matrix_menu_det_trn_inverse_abs_matans() {
        // MatA = [[-1,2],[-3,4]] via the editor.
        let mut c = Calc::new();
        press(&mut c, &[71, d(6), d(1), d(5)]);
        press(&mut c, &[4, d(1), 96, d(2), 96, 4, d(3), 96, d(4), 96, 66]);
        assert_eq!(c.result_text(), "0", "AC: blank screen, Ans untouched");
        // det(MatA) with the name inserted, as recorded.
        press(&mut c, &[7, d(4), d(7), 7, d(4), d(3), 51, 96]);
        assert_eq!(c.result_text(), "2");
        // From a cleared screen: det(MatA), Trn(MatA),
        // Abs(MatA) (elementwise) with the name inserted.
        press(&mut c, &[66, 7, d(4), d(7), 7, d(4), d(3), 51, 96]);
        assert_eq!(c.result_text(), "2");
        press(&mut c, &[66, 7, d(4), d(8), 7, d(4), d(3), 51, 96]);
        assert_eq!(c.result_text(), "[-1 -3; 2 4]");
        press(&mut c, &[66, 7, 36, 7, d(4), d(3), 51, 96]); // SHIFT+hyp Abs(
        assert_eq!(c.result_text(), "[1 2; 3 4]");
        press(&mut c, &[66, 7, d(4), d(3), 70, 96]); // MatA x^-1 =
        assert_eq!(c.result_text(), "[2 -1; 1.5 -0.5]");
        // That inverse is MatAns; recall it from the menu.
        press(&mut c, &[66, 7, d(4), d(6), 96]);
        assert_eq!(c.result_text(), "[2 -1; 1.5 -0.5]");
        // det/Trn wrap a matrix result: Trn(MatAns) directly.
        press(&mut c, &[7, d(4), d(8), 51, 96]);
        assert_eq!(c.result_text(), "[2 1.5; -1 -0.5]");
    }

    #[test]
    fn vector_editor_grid_dot_cross_abs_angle() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(8), d(1), d(2)]); // MODE VECTOR VctA dim 2
        assert_eq!(lines(&c), ["VctA", "[0 0]"]);
        press(&mut c, &[d(1), 96, d(2), 96]); // (1,2), cursor stays last
        assert_eq!(lines(&c), ["VctA", "[1 2]"]);
        // SHIFT+5 from the editor: Data VctB dim 2 = (3,4).
        press(&mut c, &[7, d(5), d(2), d(2), d(2), d(3), 96, d(4), 96, 66]);
        assert_eq!(c.result_text(), "0");
        press(&mut c, &[7, d(5), d(4), 96]); // VctB =
        assert_eq!(c.result_text(), "(3, 4)");
        // VctA·VctB via Dot, VctA×VctB cross, Abs(VctA).
        press(&mut c, &[66, 7, d(5), d(3), 7, d(5), d(7), 7, d(5), d(4), 96]);
        assert_eq!(c.result_text(), "11");
        press(&mut c, &[66, 7, d(5), d(3), 49, 7, d(5), d(4), 96]);
        assert_eq!(c.result_text(), "(0, 0, -2)");
        press(&mut c, &[66, 7, d(5), d(6), 96]); // VctAns recall
        assert_eq!(c.result_text(), "(0, 0, -2)");
        press(&mut c, &[66, 7, 36, 7, d(5), d(3), 51, 96]);
        assert_eq!(c.result_text(), "2.236067977");
        // Angle(VctA,VctB): Angle( is a documented extension with
        // no VECTOR menu item (strict manual parity), so insert it
        // directly; comma is SHIFT+).
        press(&mut c, &[66]);
        c.insert("Angle(");
        press(&mut c, &[7, d(5), d(3), 7, 51, 7, d(5), d(4), 51, 96]);
        assert_eq!(c.result_text(), "10.30484647");
        // Angle wraps a vector result: VctB on screen, Angle(VctB,VctA).
        press(&mut c, &[66, 7, d(5), d(4), 96]);
        assert_eq!(c.result_text(), "(3, 4)");
        c.insert("Angle(");
        press(&mut c, &[7, 51, 7, d(5), d(3), 51, 96]);
        assert_eq!(c.result_text(), "10.30484647");
        // 3-dimensional VctC = (1,2,2), Abs is 3; VctAns recalls it.
        press(&mut c, &[66, 7, d(5), d(1), d(3), d(1), d(1), 96, d(2), 96, d(2), 96, 66]);
        // AC shows Ans as it stood (the angle), untouched by entry.
        assert_eq!(c.result_text(), "10.30484647");
        press(&mut c, &[7, d(5), d(5), 96]); // VctC =
        assert_eq!(c.result_text(), "(1, 2, 2)");
        press(&mut c, &[66, 7, 36, 7, d(5), d(5), 51, 96]); // Abs(VctC)
        assert_eq!(c.result_text(), "3");
        press(&mut c, &[66, 7, d(5), d(3), 96]); // VctA still (1,2)
        assert_eq!(c.result_text(), "(1, 2)");
    }

    #[test]
    fn vector_redimension_and_data_reedit() {
        let mut c = Calc::new();
        press(&mut c, &[71, d(8), d(1), d(2), d(1), 96, d(2), 96, 66]);
        assert_eq!(c.result_text(), "0");
        // Dim 3 keeps (1,2), pads 0; Data re-edits in place.
        press(&mut c, &[7, d(5), d(1), d(1), d(1)]);
        assert_eq!(lines(&c), ["VctA", "[1 2 0]"]);
        // ▼ in the one-row grid stays in its column
        // (black-box); ▶▶ reaches the padded third cell.
        press(&mut c, &[55, 55, d(2), 96, 66]);
        assert_eq!(c.result_text(), "0");
        press(&mut c, &[7, d(5), d(2), d(1), 50, 66]); // Data, DEL clears cell 1
        assert_eq!(c.result_text(), "0");
        press(&mut c, &[7, d(5), d(3), 96]); // VctA =
        assert_eq!(c.result_text(), "(0, 2, 2)");
    }

    #[test]
    fn matvec_menus_invalid_digit_stays_open() {
        let mut c = Calc::new();
        // SHIFT+4 is the MATRIX menu in MATRIX mode only: enter
        // the mode, open MatA 2x2, AC to the calculation screen.
        press(&mut c, &[71, d(6), d(1), d(5), 66]);
        press(&mut c, &[7, d(4), d(9)]); // SHIFT+4, 9 not offered
        assert!(lines(&c).iter().any(|l| l.contains("1:Dim")), "{:?}", lines(&c));
        press(&mut c, &[d(1), d(9)]); // Dim, 9 not a matrix
        assert!(lines(&c).iter().any(|l| l.contains("1:MatA")));
        press(&mut c, &[d(1), d(0)]); // MatA, 0 not a dimension
        assert_eq!(lines(&c), ["MatA(m×n) m×n?", "1:3×3 2:3×2",
            "3:3×1 4:2×3", "5:2×2 6:2×1"],
            "dimension prompt, two columns");
        // ▼ scrolls to the 1-row dimensions, renumbered
        // (recorded matrix/074); ▲ returns.
        press(&mut c, &[54]);
        assert_eq!(lines(&c), ["MatA(m×n) m×n?", "1:1×3 2:1×2", "3:1×1"]);
        press(&mut c, &[39]);
        press(&mut c, &[d(5)]); // 2×2 editor
        assert_eq!(lines(&c), ["MatA", "[0 0]", "[0 0]"]);
        // VECTOR menu is the manual's seven items: no Angle;
        // 8 and 9 stay in the menu. (SHIFT+5 in VECTOR mode:
        // enter it, open VctA, AC out of the editor first.)
        press(&mut c, &[66, 71, d(8), d(1), d(2), 66, 7, d(5), d(9)]);
        assert!(lines(&c).iter().any(|l| l.contains("7:Dot")), "{:?}", lines(&c));
        assert!(!lines(&c).iter().any(|l| l.contains("Angle")), "{:?}", lines(&c));
        press(&mut c, &[d(8)]);
        assert!(lines(&c).iter().any(|l| l.contains("7:Dot")), "{:?}", lines(&c));
        // Vector dimension menu: 3 is not a dimension choice.
        let mut v = Calc::new();
        press(&mut v, &[71, d(8), d(1), d(2), 66, 7, d(5), d(1), d(1), d(3)]);
        assert_eq!(lines(&v)[0], "VctA(n) n?");
        press(&mut v, &[d(2)]);
        assert_eq!(lines(&v), ["VctA", "[0 0]"]);
    }

    #[test]
    fn result_grid_arrows_move_highlight() {
        let mut c = mat_a_2111();
        press(&mut c, &[66, 7, d(4), d(3), 96]); // AC, MatA =
        assert_eq!(c.result_text(), "[2 1; 1 1]");
        assert_eq!(c.result_pos, 0);
        let before = c.render();
        press(&mut c, &[55, 54]); // ▶ ▼: last element
        assert_eq!(c.result_pos, 3);
        assert_ne!(before, c.render(), "highlight moved");
        press(&mut c, &[55, 54]); // clamped at the last element
        assert_eq!(c.result_pos, 3);
        press(&mut c, &[38, 39]); // ◀ ▲: back to the first
        assert_eq!(c.result_pos, 0);
    }

    #[test]
    fn editor_setup_returns_to_editor() {
        let mut c = mat_a_2111();
        press(&mut c, &[d(5)]); // uncommitted edit of the last cell
        press(&mut c, &[7, 71, d(3)]); // SHIFT+MODE SETUP, 3:Deg
        assert_eq!(lines(&c), ["MatA", "[2 1]", "[1 5]"], "back in editor, input kept");
        press(&mut c, &[96, 66]);
        assert_eq!(c.result_text(), "0");
        // AC in SETUP also returns to the editor.
        press(&mut c, &[7, d(4), d(2), d(1), 7, 71, 66]);
        assert_eq!(lines(&c), ["MatA", "[2 1]", "[1 5]"]);
    }
}

#[cfg(test)]
mod mode_editor_parity_tests {
    use super::*;
    fn d(n: u32) -> u32 {
        match n { 0=>100, 1=>0, 2=>16, 3=>32, 4=>1, 5=>17, 6=>33, 7=>2, 8=>18, 9=>34, _=>panic!() }
    }
    fn press(c: &mut Calc, codes: &[u32]) { for &k in codes { c.press(k); } }
    fn lines(c: &Calc) -> Vec<String> { c.display_lines() }

    #[test]
    fn eqn_grid_all_types_arrows_edit_and_armed_solve() {
        // Type 1: 2 rows x a/b/c, row-numbered, entry line below.
        let mut c = Calc::new();
        press(&mut c, &[71, d(5), d(1)]);
        assert_eq!(lines(&c), ["  a b c", "1 0 0 0", "2 0 0 0", "               0"]);
        // X+Y=3, X-Y=1; typing shows in the cell and entry line.
        press(&mut c, &[d(1)]);
        assert_eq!(lines(&c)[1], "1 1 0 0");
        assert_eq!(lines(&c)[3], "               1");
        press(&mut c, &[96, d(1), 96, d(3), 96, d(1), 96, 4, d(1), 96, d(1), 96]);
        assert_eq!(lines(&c)[1], "1 1  1 3", "armed after last commit");
        press(&mut c, &[96]);
        assert_eq!(c.result_text(), "X=2\nY=1");
        // AC returns to the grid with coefficients kept; arrows
        // revisit and edit a cell in place, then re-solve.
        press(&mut c, &[66, 55, 55, d(5), 96]); // to c1, c1=5, advance
        assert_eq!(lines(&c)[1], "1 1  1 5");
        // Recommit the last cell to arm, then solve (an empty
        // = is an Argument ERROR, black-box).
        press(&mut c, &[55, 55, d(1), 96, 96]);
        assert_eq!(c.result_text(), "X=3\nY=2");
        // Type 2: 3 rows x a/b/c/d fills the LCD (no entry line).
        let mut c = Calc::new();
        press(&mut c, &[71, d(5), d(2)]);
        assert_eq!(lines(&c), ["  a b c d", "1 0 0 0 0", "2 0 0 0 0", "3 0 0 0 0"]);
        // Type 4 cubic: one row, four coefficients.
        let mut c = Calc::new();
        press(&mut c, &[71, d(5), d(4), d(1), 96, 4, d(6), 96, d(1), d(1), 96, 4, d(6), 96]);
        assert_eq!(lines(&c)[1], "1 -6 11 -6");
        press(&mut c, &[96]);
        assert_eq!(c.result_text(), "X1=1\nX2=2\nX3=3");
        // DEL edits typed input, then clears the cursor cell.
        let mut c = Calc::new();
        press(&mut c, &[71, d(5), d(3), d(1), d(2), 50]);
        assert_eq!(lines(&c)[1], "1 0 0");
        press(&mut c, &[96, 38, 50]); // commit 1, back, DEL clears a
        assert_eq!(lines(&c)[1], "0 0 0");
        // A failing coefficient expression errors and Goto returns
        // to the grid with the input kept.
        press(&mut c, &[d(1), 65, d(0), 96]);
        assert_eq!(lines(&c)[0], "Math ERROR");
        press(&mut c, &[55]);
        assert_eq!(lines(&c)[1], "1÷0 0 0");
        assert_ne!(c.render(), Calc::new().render());
    }

    #[test]
    fn cell_format6_measured_cases() {
        // Plain / truncated / fraction-dropped boundaries.
        assert_eq!(cell_format6(123456.0), "123456");
        assert_eq!(cell_format6(999999.0), "999999");
        assert_eq!(cell_format6(12345.678), "12345");
        assert_eq!(cell_format6(123456.7), "123456");
        assert_eq!(cell_format6(0.5), "0.5");
        assert_eq!(cell_format6(0.012345678), "0.0123");
        assert_eq!(cell_format6(0.01), "0.01");
        assert_eq!(cell_format6(-123.0), "-123");
        // Scientific: truncated mantissa, minus costs a position,
        // two-digit exponents leave one mantissa digit.
        assert_eq!(cell_format6(1234567.0), "1.2×10^6");
        assert_eq!(cell_format6(1999999.0), "1.9×10^6");
        assert_eq!(cell_format6(1000000.0), "1×10^6");
        assert_eq!(cell_format6(9999999.0), "9.9×10^6");
        assert_eq!(cell_format6(12345678901.0), "1×10^10");
        assert_eq!(cell_format6(-1234567.0), "-1×10^6");
        assert_eq!(cell_format6(0.0099), "9.9×10^-3");
        assert_eq!(cell_format6(0.000123456), "1.2×10^-4");
        assert_eq!(cell_format6(0.000001), "1×10^-6");
        assert_eq!(cell_format6(1e-10), "1×10^-10");
        assert_eq!(cell_format6(0.0), "0");
    }

    #[test]
    fn matrix_grid_six_glyph_cells_and_render() {
        // 3x3 MatA, first cell 1234567: six-glyph scientific form
        // in the grid, full precision in result_text, and the
        // small-font render differs from the empty grid.
        let mut c = Calc::new();
        press(&mut c, &[71, d(6), d(1), d(1)]);
        let empty = c.render();
        press(&mut c, &[d(1), d(2), d(3), d(4), d(5), d(6), d(7), 96]);
        assert_eq!(lines(&c)[1], "[1.2×10^6 0 0]");
        assert!(c.result_text().starts_with("[1234567 0 0;"), "{}", c.result_text());
        assert_ne!(c.render(), empty);
        // = on the last cell stays there (vector, dim 2).
        let mut v = Calc::new();
        press(&mut v, &[71, d(8), d(1), d(2), d(5), 96, d(6), 96, d(7), 96]);
        assert_eq!(v.result_text(), "(5, 7)");
    }

    #[test]
    fn stat_grid_row_numbers_and_scroll() {
        // 1-VAR: header, row-numbered lines, cursor marked >.
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(1)]);
        assert_eq!(lines(&c)[0], "               x");
        assert_eq!(lines(&c)[1], "1 >");
        press(&mut c, &[d(1), 96, d(2), 96, d(3), 96, d(4), 96]);
        // Past three rows the window scrolls: rows 3,4,5 visible.
        assert!(lines(&c)[1].starts_with("3 "), "{:?}", lines(&c));
        assert!(lines(&c)[2].starts_with("4 "), "{:?}", lines(&c));
        assert!(lines(&c)[3].starts_with("5 >"), "{:?}", lines(&c));
        assert_ne!(c.render(), Calc::new().render());
        // 2-VAR: x and y columns, = steps down the x column first.
        let mut c = Calc::new();
        press(&mut c, &[71, d(3), d(2), d(1), 96, d(2), 96]);
        assert_eq!(lines(&c)[0], "        x      y");
        assert!(lines(&c)[1].starts_with("1       1"), "{:?}", lines(&c));
        assert!(lines(&c)[2].starts_with("2       2"), "{:?}", lines(&c));
    }

    #[test]
    fn table_generated_rows_scroll_to_last_page() {
        // f(X)=X, defaults Start 1 / End 5 / Step 1: five rows.
        let mut c = Calc::new();
        press(&mut c, &[71, d(7), 23, 51, 96, 96, 96, 96, 96]); // f=X, g empty, defaults
        assert_eq!(lines(&c)[0], "AC Break");
        c.run_ticks(600_000);
        assert_eq!(lines(&c), ["TABLE  X  f(X)", "1  1", "2  2", "3  3"]);
        assert_eq!(c.result_text(), "1  1\n2  2\n3  3\n4  4\n5  5");
        // ▼ moves the grid cursor one row at a time; the window
        // follows it to the last full page, then the blank row
        // below the data.
        press(&mut c, &[54, 54, 54, 54]);
        assert_eq!(lines(&c), ["TABLE  X  f(X)", "3  3", "4  4", "5  5"]);
        press(&mut c, &[39, 39, 39]);
        // Cursor is on row 2; the grid window follows it.
        assert_eq!(lines(&c), ["TABLE  X  f(X)", "2  2", "3  3", "4  4"]);
        // AC returns to the retained f(X)= prompt.
        press(&mut c, &[66]);
        assert_eq!(lines(&c), ["f(X)=", "X■"]);
    }
}
