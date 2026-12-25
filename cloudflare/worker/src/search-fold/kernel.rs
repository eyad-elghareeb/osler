// Arabic search folding/tokenisation kernel — the batch-indexing WASM path
// behind SEARCH_INDEX_WASM (see ../search-fold-wasm.ts and
// docs/rust-wasm-candidates.md section 4.2). Dependency-free cdylib for
// wasm32-unknown-unknown; rebuild the committed search-fold.wasm beside this
// file with `npm run build:search-fold` in cloudflare/worker (rustc only,
// no cargo project). Input: UTF-8 bytes of an NFKC-normalised string (JS
// keeps normalize(), Rust std has no Unicode normalisation). Mode 0 =
// foldText, mode 1 = indexText. Semantics mirror
// cloudflare/worker/src/search-normalise.ts exactly; the parity suite
// (src/__tests__/search-fold-wasm.test.ts, 20k cases x 2 modes) fails if
// the two ever disagree, so a fold change there must land here in the same
// commit with a rebuilt .wasm.

static mut IN_BUF: Vec<u8> = Vec::new();
static mut OUT_BUF: Vec<u8> = Vec::new();
static mut FOLD_BUF: Vec<u8> = Vec::new();

#[no_mangle]
pub extern "C" fn reserve_in(cap: usize) -> *mut u8 {
    unsafe {
        let buf = &mut *(&raw mut IN_BUF);
        if buf.capacity() < cap {
            buf.reserve(cap); // len is 0; reserve(n) guarantees capacity >= n
        }
        buf.as_mut_ptr()
    }
}

#[no_mangle]
pub extern "C" fn out_ptr() -> *const u8 {
    unsafe { (*(&raw const OUT_BUF)).as_ptr() }
}

fn is_arabic_mark(cp: u32) -> bool {
    (0x0610..=0x061a).contains(&cp)
        || (0x064b..=0x065f).contains(&cp)
        || cp == 0x0670
        || (0x06d6..=0x06ed).contains(&cp)
        || cp == 0x0640
}

fn is_arabic_word_char(cp: u32) -> bool {
    (0x0621..=0x063a).contains(&cp)
        || (0x0641..=0x064a).contains(&cp)
        || (0x066e..=0x06d3).contains(&cp)
        || (0x06fa..=0x06ff).contains(&cp)
        || (0x0750..=0x077f).contains(&cp)
        || (0x08a0..=0x08ff).contains(&cp)
        || (0xfb50..=0xfdff).contains(&cp)
        || (0xfe70..=0xfeff).contains(&cp)
}

fn letter_fold(cp: u32) -> Option<char> {
    Some(match cp {
        0x0622 | 0x0623 | 0x0625 | 0x0671 => '\u{0627}',
        0x0629 | 0x06c1 => '\u{0647}',
        0x0649 | 0x06cc | 0x0626 => '\u{064a}',
        0x0624 => '\u{0648}',
        0x06a9 => '\u{0643}',
        _ => return None,
    })
}

fn latin_fold(cp: u32) -> Option<char> {
    // Generated from the JS rule (NFD, strip U+0300..U+036F, lowercase,
    // keep ^[a-z0-9]$) over U+00C0..U+024F; see gen note in README.
    match cp {
        0xc0 => Some(b"a"[0] as char),
        0xc1 => Some(b"a"[0] as char),
        0xc2 => Some(b"a"[0] as char),
        0xc3 => Some(b"a"[0] as char),
        0xc4 => Some(b"a"[0] as char),
        0xc5 => Some(b"a"[0] as char),
        0xc7 => Some(b"c"[0] as char),
        0xc8 => Some(b"e"[0] as char),
        0xc9 => Some(b"e"[0] as char),
        0xca => Some(b"e"[0] as char),
        0xcb => Some(b"e"[0] as char),
        0xcc => Some(b"i"[0] as char),
        0xcd => Some(b"i"[0] as char),
        0xce => Some(b"i"[0] as char),
        0xcf => Some(b"i"[0] as char),
        0xd1 => Some(b"n"[0] as char),
        0xd2 => Some(b"o"[0] as char),
        0xd3 => Some(b"o"[0] as char),
        0xd4 => Some(b"o"[0] as char),
        0xd5 => Some(b"o"[0] as char),
        0xd6 => Some(b"o"[0] as char),
        0xd9 => Some(b"u"[0] as char),
        0xda => Some(b"u"[0] as char),
        0xdb => Some(b"u"[0] as char),
        0xdc => Some(b"u"[0] as char),
        0xdd => Some(b"y"[0] as char),
        0xe0 => Some(b"a"[0] as char),
        0xe1 => Some(b"a"[0] as char),
        0xe2 => Some(b"a"[0] as char),
        0xe3 => Some(b"a"[0] as char),
        0xe4 => Some(b"a"[0] as char),
        0xe5 => Some(b"a"[0] as char),
        0xe7 => Some(b"c"[0] as char),
        0xe8 => Some(b"e"[0] as char),
        0xe9 => Some(b"e"[0] as char),
        0xea => Some(b"e"[0] as char),
        0xeb => Some(b"e"[0] as char),
        0xec => Some(b"i"[0] as char),
        0xed => Some(b"i"[0] as char),
        0xee => Some(b"i"[0] as char),
        0xef => Some(b"i"[0] as char),
        0xf1 => Some(b"n"[0] as char),
        0xf2 => Some(b"o"[0] as char),
        0xf3 => Some(b"o"[0] as char),
        0xf4 => Some(b"o"[0] as char),
        0xf5 => Some(b"o"[0] as char),
        0xf6 => Some(b"o"[0] as char),
        0xf9 => Some(b"u"[0] as char),
        0xfa => Some(b"u"[0] as char),
        0xfb => Some(b"u"[0] as char),
        0xfc => Some(b"u"[0] as char),
        0xfd => Some(b"y"[0] as char),
        0xff => Some(b"y"[0] as char),
        0x100 => Some(b"a"[0] as char),
        0x101 => Some(b"a"[0] as char),
        0x102 => Some(b"a"[0] as char),
        0x103 => Some(b"a"[0] as char),
        0x104 => Some(b"a"[0] as char),
        0x105 => Some(b"a"[0] as char),
        0x106 => Some(b"c"[0] as char),
        0x107 => Some(b"c"[0] as char),
        0x108 => Some(b"c"[0] as char),
        0x109 => Some(b"c"[0] as char),
        0x10a => Some(b"c"[0] as char),
        0x10b => Some(b"c"[0] as char),
        0x10c => Some(b"c"[0] as char),
        0x10d => Some(b"c"[0] as char),
        0x10e => Some(b"d"[0] as char),
        0x10f => Some(b"d"[0] as char),
        0x112 => Some(b"e"[0] as char),
        0x113 => Some(b"e"[0] as char),
        0x114 => Some(b"e"[0] as char),
        0x115 => Some(b"e"[0] as char),
        0x116 => Some(b"e"[0] as char),
        0x117 => Some(b"e"[0] as char),
        0x118 => Some(b"e"[0] as char),
        0x119 => Some(b"e"[0] as char),
        0x11a => Some(b"e"[0] as char),
        0x11b => Some(b"e"[0] as char),
        0x11c => Some(b"g"[0] as char),
        0x11d => Some(b"g"[0] as char),
        0x11e => Some(b"g"[0] as char),
        0x11f => Some(b"g"[0] as char),
        0x120 => Some(b"g"[0] as char),
        0x121 => Some(b"g"[0] as char),
        0x122 => Some(b"g"[0] as char),
        0x123 => Some(b"g"[0] as char),
        0x124 => Some(b"h"[0] as char),
        0x125 => Some(b"h"[0] as char),
        0x128 => Some(b"i"[0] as char),
        0x129 => Some(b"i"[0] as char),
        0x12a => Some(b"i"[0] as char),
        0x12b => Some(b"i"[0] as char),
        0x12c => Some(b"i"[0] as char),
        0x12d => Some(b"i"[0] as char),
        0x12e => Some(b"i"[0] as char),
        0x12f => Some(b"i"[0] as char),
        0x130 => Some(b"i"[0] as char),
        0x134 => Some(b"j"[0] as char),
        0x135 => Some(b"j"[0] as char),
        0x136 => Some(b"k"[0] as char),
        0x137 => Some(b"k"[0] as char),
        0x139 => Some(b"l"[0] as char),
        0x13a => Some(b"l"[0] as char),
        0x13b => Some(b"l"[0] as char),
        0x13c => Some(b"l"[0] as char),
        0x13d => Some(b"l"[0] as char),
        0x13e => Some(b"l"[0] as char),
        0x143 => Some(b"n"[0] as char),
        0x144 => Some(b"n"[0] as char),
        0x145 => Some(b"n"[0] as char),
        0x146 => Some(b"n"[0] as char),
        0x147 => Some(b"n"[0] as char),
        0x148 => Some(b"n"[0] as char),
        0x14c => Some(b"o"[0] as char),
        0x14d => Some(b"o"[0] as char),
        0x14e => Some(b"o"[0] as char),
        0x14f => Some(b"o"[0] as char),
        0x150 => Some(b"o"[0] as char),
        0x151 => Some(b"o"[0] as char),
        0x154 => Some(b"r"[0] as char),
        0x155 => Some(b"r"[0] as char),
        0x156 => Some(b"r"[0] as char),
        0x157 => Some(b"r"[0] as char),
        0x158 => Some(b"r"[0] as char),
        0x159 => Some(b"r"[0] as char),
        0x15a => Some(b"s"[0] as char),
        0x15b => Some(b"s"[0] as char),
        0x15c => Some(b"s"[0] as char),
        0x15d => Some(b"s"[0] as char),
        0x15e => Some(b"s"[0] as char),
        0x15f => Some(b"s"[0] as char),
        0x160 => Some(b"s"[0] as char),
        0x161 => Some(b"s"[0] as char),
        0x162 => Some(b"t"[0] as char),
        0x163 => Some(b"t"[0] as char),
        0x164 => Some(b"t"[0] as char),
        0x165 => Some(b"t"[0] as char),
        0x168 => Some(b"u"[0] as char),
        0x169 => Some(b"u"[0] as char),
        0x16a => Some(b"u"[0] as char),
        0x16b => Some(b"u"[0] as char),
        0x16c => Some(b"u"[0] as char),
        0x16d => Some(b"u"[0] as char),
        0x16e => Some(b"u"[0] as char),
        0x16f => Some(b"u"[0] as char),
        0x170 => Some(b"u"[0] as char),
        0x171 => Some(b"u"[0] as char),
        0x172 => Some(b"u"[0] as char),
        0x173 => Some(b"u"[0] as char),
        0x174 => Some(b"w"[0] as char),
        0x175 => Some(b"w"[0] as char),
        0x176 => Some(b"y"[0] as char),
        0x177 => Some(b"y"[0] as char),
        0x178 => Some(b"y"[0] as char),
        0x179 => Some(b"z"[0] as char),
        0x17a => Some(b"z"[0] as char),
        0x17b => Some(b"z"[0] as char),
        0x17c => Some(b"z"[0] as char),
        0x17d => Some(b"z"[0] as char),
        0x17e => Some(b"z"[0] as char),
        0x1a0 => Some(b"o"[0] as char),
        0x1a1 => Some(b"o"[0] as char),
        0x1af => Some(b"u"[0] as char),
        0x1b0 => Some(b"u"[0] as char),
        0x1cd => Some(b"a"[0] as char),
        0x1ce => Some(b"a"[0] as char),
        0x1cf => Some(b"i"[0] as char),
        0x1d0 => Some(b"i"[0] as char),
        0x1d1 => Some(b"o"[0] as char),
        0x1d2 => Some(b"o"[0] as char),
        0x1d3 => Some(b"u"[0] as char),
        0x1d4 => Some(b"u"[0] as char),
        0x1d5 => Some(b"u"[0] as char),
        0x1d6 => Some(b"u"[0] as char),
        0x1d7 => Some(b"u"[0] as char),
        0x1d8 => Some(b"u"[0] as char),
        0x1d9 => Some(b"u"[0] as char),
        0x1da => Some(b"u"[0] as char),
        0x1db => Some(b"u"[0] as char),
        0x1dc => Some(b"u"[0] as char),
        0x1de => Some(b"a"[0] as char),
        0x1df => Some(b"a"[0] as char),
        0x1e0 => Some(b"a"[0] as char),
        0x1e1 => Some(b"a"[0] as char),
        0x1e6 => Some(b"g"[0] as char),
        0x1e7 => Some(b"g"[0] as char),
        0x1e8 => Some(b"k"[0] as char),
        0x1e9 => Some(b"k"[0] as char),
        0x1ea => Some(b"o"[0] as char),
        0x1eb => Some(b"o"[0] as char),
        0x1ec => Some(b"o"[0] as char),
        0x1ed => Some(b"o"[0] as char),
        0x1f0 => Some(b"j"[0] as char),
        0x1f4 => Some(b"g"[0] as char),
        0x1f5 => Some(b"g"[0] as char),
        0x1f8 => Some(b"n"[0] as char),
        0x1f9 => Some(b"n"[0] as char),
        0x1fa => Some(b"a"[0] as char),
        0x1fb => Some(b"a"[0] as char),
        0x200 => Some(b"a"[0] as char),
        0x201 => Some(b"a"[0] as char),
        0x202 => Some(b"a"[0] as char),
        0x203 => Some(b"a"[0] as char),
        0x204 => Some(b"e"[0] as char),
        0x205 => Some(b"e"[0] as char),
        0x206 => Some(b"e"[0] as char),
        0x207 => Some(b"e"[0] as char),
        0x208 => Some(b"i"[0] as char),
        0x209 => Some(b"i"[0] as char),
        0x20a => Some(b"i"[0] as char),
        0x20b => Some(b"i"[0] as char),
        0x20c => Some(b"o"[0] as char),
        0x20d => Some(b"o"[0] as char),
        0x20e => Some(b"o"[0] as char),
        0x20f => Some(b"o"[0] as char),
        0x210 => Some(b"r"[0] as char),
        0x211 => Some(b"r"[0] as char),
        0x212 => Some(b"r"[0] as char),
        0x213 => Some(b"r"[0] as char),
        0x214 => Some(b"u"[0] as char),
        0x215 => Some(b"u"[0] as char),
        0x216 => Some(b"u"[0] as char),
        0x217 => Some(b"u"[0] as char),
        0x218 => Some(b"s"[0] as char),
        0x219 => Some(b"s"[0] as char),
        0x21a => Some(b"t"[0] as char),
        0x21b => Some(b"t"[0] as char),
        0x21e => Some(b"h"[0] as char),
        0x21f => Some(b"h"[0] as char),
        0x226 => Some(b"a"[0] as char),
        0x227 => Some(b"a"[0] as char),
        0x228 => Some(b"e"[0] as char),
        0x229 => Some(b"e"[0] as char),
        0x22a => Some(b"o"[0] as char),
        0x22b => Some(b"o"[0] as char),
        0x22c => Some(b"o"[0] as char),
        0x22d => Some(b"o"[0] as char),
        0x22e => Some(b"o"[0] as char),
        0x22f => Some(b"o"[0] as char),
        0x230 => Some(b"o"[0] as char),
        0x231 => Some(b"o"[0] as char),
        0x232 => Some(b"y"[0] as char),
        0x233 => Some(b"y"[0] as char),
        _ => None,
    }
}

/// One emitted unit: None = dropped (mark / bare hamza), Some(c) otherwise.
fn emit_char(ch: char) -> Option<char> {
    let cp = ch as u32;
    if cp >= 0x10000 {
        return Some(' '); // astral: JS pushes one space for the pair
    }
    if cp < 0x80 {
        let c = if (0x41..=0x5a).contains(&cp) { cp + 0x20 } else { cp };
        let ok = (0x61..=0x7a).contains(&c) || (0x30..=0x39).contains(&c);
        return Some(if ok { char::from_u32(c).unwrap() } else { ' ' });
    }
    if (0x00c0..=0x024f).contains(&cp) {
        return Some(latin_fold(cp).unwrap_or(' '));
    }
    if (0x0660..=0x0669).contains(&cp) {
        return Some(char::from_u32(0x30 + cp - 0x0660).unwrap());
    }
    if (0x06f0..=0x06f9).contains(&cp) {
        return Some(char::from_u32(0x30 + cp - 0x06f0).unwrap());
    }
    if cp == 0x0621 || is_arabic_mark(cp) {
        return None;
    }
    if let Some(f) = letter_fold(cp) {
        return Some(f);
    }
    if is_arabic_word_char(cp) {
        return Some(ch);
    }
    Some(' ')
}

fn fold_into(input: &str, out: &mut Vec<u8>) {
    out.clear();
    let mut started = false;
    let mut last_space = true;
    let mut tmp = [0u8; 4];
    for ch in input.chars() {
        let Some(c) = emit_char(ch) else { continue };
        if c == ' ' {
            if last_space {
                continue;
            }
            out.push(b' ');
            last_space = true;
        } else {
            out.extend_from_slice(c.encode_utf8(&mut tmp).as_bytes());
            last_space = false;
            started = true;
        }
    }
    let _ = started;
    if out.last() == Some(&b' ') {
        out.pop();
    }
}

fn char_count(bytes: &[u8]) -> usize {
    bytes.iter().filter(|b| (**b & 0xc0) != 0x80).count()
}

const ARTICLE_PREFIXES: [&str; 6] = ["وال", "فال", "بال", "كال", "ال", "لل"];

fn push_token(out: &mut Vec<u8>, token: &[u8]) {
    if !out.is_empty() {
        out.push(b' ');
    }
    out.extend_from_slice(token);
}

fn index_into(folded: &[u8], out: &mut Vec<u8>) {
    out.clear();
    if folded.is_empty() {
        return;
    }
    for token in folded.split(|b| *b == b' ') {
        if token.is_empty() {
            continue;
        }
        push_token(out, token);
        let token_chars = char_count(token);
        for prefix in ARTICLE_PREFIXES {
            let p = prefix.as_bytes();
            let p_chars = char_count(p);
            if token_chars <= p_chars || !token.starts_with(p) {
                continue;
            }
            let rest = &token[p.len()..];
            // add(rest), then add(ال+rest) when prefix longer than 2 chars.
            // Dedup vs token and each other mirrors tokenVariants().
            let mut added_rest = false;
            if char_count(rest) >= 2 && rest != token {
                push_token(out, rest);
                added_rest = true;
            }
            if p_chars > 2 {
                let mut with_article = Vec::with_capacity(rest.len() + 4);
                with_article.extend_from_slice("ال".as_bytes());
                with_article.extend_from_slice(rest);
                let dup = with_article.as_slice() == token
                    || (added_rest && with_article.as_slice() == rest);
                if char_count(&with_article) >= 2 && !dup {
                    push_token(out, &with_article);
                }
            }
            break;
        }
    }
}

#[no_mangle]
pub extern "C" fn process(len: usize, mode: u32) -> usize {
    unsafe {
        let in_ptr = (*(&raw const IN_BUF)).as_ptr();
        let input = core::str::from_utf8(core::slice::from_raw_parts(in_ptr, len)).unwrap_or("");
        let fold = &mut *(&raw mut FOLD_BUF);
        fold_into(input, fold);
        let out = &mut *(&raw mut OUT_BUF);
        if mode == 1 {
            // index_into reads folded while writing out: distinct buffers.
            let folded_snapshot = &*(&raw const FOLD_BUF);
            index_into(folded_snapshot, out);
        } else {
            out.clear();
            out.extend_from_slice(fold);
        }
        out.len()
    }
}
