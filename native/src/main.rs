//! cua-halo overlay: draws an animated halo around the window an agent is driving.
//!
//! Rust port of `opencode-rune-cua/overlay/HaloOverlay.cs` (WinForms + GDI+), with no
//! runtime dependency and no .NET: a layered window painted straight into a top-down
//! DIB section. The plugin that owns it lives in `../init.js`.
//!
//! Commands arrive on stdin, one per line, tab separated:
//!   T <hwnd> <pid> <app> <window>   set the target window (0 / empty when unknown)
//!   A                               activity: keep the halo awake and pulse it
//!   H                               hide now
//!   Q                               quit
//! Exits when stdin closes, so it never outlives the plugin that started it.
//!
//! The window is click-through, never takes focus, stays directly above its target in
//! z-order (a window that covers the target covers the halo) and is excluded from
//! screen capture, so the agent never sees it in its own screenshots.

#![windows_subsystem = "windows"]

use std::collections::HashMap;
use std::ffi::c_void;
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

// ---------------------------------------------------------------------------------------------
// Win32

mod ffi {
    #![allow(non_snake_case, non_camel_case_types, clippy::upper_case_acronyms)]

    use std::ffi::c_void;

    pub type BOOL = i32;
    pub type HWND = *mut c_void;
    pub type HANDLE = *mut c_void;
    pub type HINSTANCE = *mut c_void;
    pub type HICON = *mut c_void;
    pub type HCURSOR = *mut c_void;
    pub type HBRUSH = *mut c_void;
    pub type HDC = *mut c_void;
    pub type HBITMAP = *mut c_void;
    pub type HFONT = *mut c_void;
    pub type HGDIOBJ = *mut c_void;
    pub type ATOM = u16;
    pub type WPARAM = usize;
    pub type LPARAM = isize;
    pub type LRESULT = isize;
    pub type WNDPROC = unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT;
    pub type ENUMPROC = unsafe extern "system" fn(HWND, LPARAM) -> BOOL;
    pub type HWINEVENTHOOK = *mut c_void;
    pub type WINEVENTPROC = unsafe extern "system" fn(HWND, u32, i32, i32, u32, u32);

    #[repr(C)]
    #[derive(Default)]
    pub struct POINT {
        pub x: i32,
        pub y: i32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct SIZE {
        pub cx: i32,
        pub cy: i32,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub struct RECT {
        pub left: i32,
        pub top: i32,
        pub right: i32,
        pub bottom: i32,
    }

    #[repr(C, packed(1))]
    pub struct BLENDFUNCTION {
        pub blend_op: u8,
        pub blend_flags: u8,
        pub source_constant_alpha: u8,
        pub alpha_format: u8,
    }

    #[repr(C)]
    pub struct RGBQUAD {
        pub rgb_blue: u8,
        pub rgb_green: u8,
        pub rgb_red: u8,
        pub rgb_reserved: u8,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct BITMAPINFOHEADER {
        pub bi_size: u32,
        pub bi_width: i32,
        pub bi_height: i32,
        pub bi_planes: u16,
        pub bi_bit_count: u16,
        pub bi_compression: u32,
        pub bi_size_image: u32,
        pub bi_xpels_per_meter: i32,
        pub bi_ypels_per_meter: i32,
        pub bi_clr_used: u32,
        pub bi_clr_important: u32,
    }

    #[repr(C)]
    pub struct BITMAPINFO {
        pub bmi_header: BITMAPINFOHEADER,
        pub bmi_colors: [RGBQUAD; 1],
    }

    #[repr(C)]
    pub struct WNDCLASSW {
        pub style: u32,
        pub lpfn_wnd_proc: Option<WNDPROC>,
        pub cb_cls_extra: i32,
        pub cb_wnd_extra: i32,
        pub h_instance: HINSTANCE,
        pub h_icon: HICON,
        pub h_cursor: HCURSOR,
        pub hbr_background: HBRUSH,
        pub lpsz_menu_name: *const u16,
        pub lpsz_class_name: *const u16,
    }

    #[repr(C)]
    pub struct MSG {
        pub hwnd: HWND,
        pub message: u32,
        pub wparam: WPARAM,
        pub lparam: LPARAM,
        pub time: u32,
        pub pt: POINT,
        pub l_private: u32,
    }

    pub const WS_POPUP: u32 = 0x8000_0000;
    pub const WS_EX_LAYERED: u32 = 0x0008_0000;
    pub const WS_EX_TRANSPARENT: u32 = 0x0000_0020;
    pub const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    pub const WS_EX_NOACTIVATE: u32 = 0x0800_0000;
    pub const WS_EX_TOPMOST: i32 = 0x0000_0008;

    pub const GWL_EXSTYLE: i32 = -20;
    pub const GW_HWNDPREV: u32 = 3;
    pub const GA_ROOT: u32 = 2;

    pub const SW_HIDE: i32 = 0;
    pub const SW_SHOWNOACTIVATE: i32 = 4;

    pub const SWP_NOSIZE: u32 = 0x0001;
    pub const SWP_NOMOVE: u32 = 0x0002;
    pub const SWP_NOACTIVATE: u32 = 0x0010;
    pub const SWP_NOOWNERZORDER: u32 = 0x0200;

    pub const ULW_ALPHA: u32 = 2;
    pub const AC_SRC_ALPHA: u8 = 1;
    pub const DIB_RGB_COLORS: u32 = 0;
    pub const BI_RGB: u32 = 0;
    pub const PM_REMOVE: u32 = 1;
    pub const WDA_EXCLUDEFROMCAPTURE: u32 = 0x0011;
    pub const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2: isize = -4;
    pub const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
    pub const DWMWA_CLOAKED: u32 = 14;
    pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    pub const EVENT_OBJECT_SHOW: u32 = 0x8002;
    pub const EVENT_OBJECT_HIDE: u32 = 0x8003;
    pub const EVENT_OBJECT_LOCATIONCHANGE: u32 = 0x800B;
    pub const WINEVENT_OUTOFCONTEXT: u32 = 0x0000;
    pub const WINEVENT_SKIPOWNPROCESS: u32 = 0x0002;

    #[link(name = "user32")]
    extern "system" {
        pub fn SetProcessDpiAwarenessContext(value: isize) -> BOOL;
        pub fn SetWindowDisplayAffinity(hwnd: HWND, affinity: u32) -> BOOL;
        pub fn UpdateLayeredWindow(
            hwnd: HWND,
            hdc_dst: HDC,
            dst: *const POINT,
            size: *const SIZE,
            hdc_src: HDC,
            src: *const POINT,
            key: u32,
            blend: *const BLENDFUNCTION,
            flags: u32,
        ) -> BOOL;
        pub fn GetDC(hwnd: HWND) -> HDC;
        pub fn ReleaseDC(hwnd: HWND, hdc: HDC) -> i32;
        pub fn ShowWindow(hwnd: HWND, cmd: i32) -> BOOL;
        pub fn SetWindowPos(
            hwnd: HWND,
            after: HWND,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> BOOL;
        pub fn GetWindow(hwnd: HWND, cmd: u32) -> HWND;
        pub fn GetWindowLongW(hwnd: HWND, index: i32) -> i32;
        pub fn IsWindow(hwnd: HWND) -> BOOL;
        pub fn IsWindowVisible(hwnd: HWND) -> BOOL;
        pub fn IsIconic(hwnd: HWND) -> BOOL;
        pub fn IsZoomed(hwnd: HWND) -> BOOL;
        pub fn GetAncestor(hwnd: HWND, flags: u32) -> HWND;
        pub fn GetWindowRect(hwnd: HWND, rect: *mut RECT) -> BOOL;
        pub fn EnumWindows(callback: Option<ENUMPROC>, lparam: LPARAM) -> BOOL;
        pub fn GetWindowThreadProcessId(hwnd: HWND, pid: *mut u32) -> u32;
        pub fn GetWindowTextW(hwnd: HWND, text: *mut u16, max: i32) -> i32;
        pub fn RegisterClassW(class: *const WNDCLASSW) -> ATOM;
        pub fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            parent: HWND,
            menu: HANDLE,
            instance: HINSTANCE,
            param: *mut c_void,
        ) -> HWND;
        pub fn DefWindowProcW(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT;
        pub fn PeekMessageW(
            msg: *mut MSG,
            hwnd: HWND,
            filter_min: u32,
            filter_max: u32,
            remove: u32,
        ) -> BOOL;
        pub fn GetDpiForWindow(hwnd: HWND) -> u32;
        pub fn SetWinEventHook(
            event_min: u32,
            event_max: u32,
            module: HINSTANCE,
            callback: Option<WINEVENTPROC>,
            pid: u32,
            thread: u32,
            flags: u32,
        ) -> HWINEVENTHOOK;
        pub fn TranslateMessage(msg: *const MSG) -> BOOL;
        pub fn DispatchMessageW(msg: *const MSG) -> LRESULT;
    }

    #[link(name = "gdi32")]
    extern "system" {
        pub fn CreateCompatibleDC(hdc: HDC) -> HDC;
        pub fn DeleteDC(hdc: HDC) -> BOOL;
        pub fn SelectObject(hdc: HDC, object: HGDIOBJ) -> HGDIOBJ;
        pub fn DeleteObject(object: HGDIOBJ) -> BOOL;
        pub fn CreateDIBSection(
            hdc: HDC,
            info: *const BITMAPINFO,
            usage: u32,
            bits: *mut *mut c_void,
            section: HANDLE,
            offset: u32,
        ) -> HBITMAP;
        pub fn CreateFontW(
            height: i32,
            width: i32,
            escapement: i32,
            orientation: i32,
            weight: i32,
            italic: u32,
            underline: u32,
            strike_out: u32,
            charset: u32,
            out_precision: u32,
            clip_precision: u32,
            quality: u32,
            pitch_and_family: u32,
            face: *const u16,
        ) -> HFONT;
        pub fn GetTextExtentPoint32W(
            hdc: HDC,
            text: *const u16,
            count: i32,
            size: *mut SIZE,
        ) -> BOOL;
        pub fn TextOutW(hdc: HDC, x: i32, y: i32, text: *const u16, count: i32) -> BOOL;
        pub fn SetBkMode(hdc: HDC, mode: i32) -> i32;
        pub fn SetTextColor(hdc: HDC, color: u32) -> u32;
        pub fn GdiFlush() -> BOOL;
    }

    #[link(name = "dwmapi")]
    extern "system" {
        pub fn DwmGetWindowAttribute(
            hwnd: HWND,
            attribute: u32,
            value: *mut c_void,
            size: u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetModuleHandleW(name: *const u16) -> HINSTANCE;
        pub fn OpenProcess(access: u32, inherit: BOOL, pid: u32) -> HANDLE;
        pub fn QueryFullProcessImageNameW(
            process: HANDLE,
            flags: u32,
            name: *mut u16,
            size: *mut u32,
        ) -> BOOL;
        pub fn CloseHandle(handle: HANDLE) -> BOOL;
    }
}

// ---------------------------------------------------------------------------------------------
// Look

const GLOW_OUT: f32 = 26.0; // the glow reaches this far outside the window edge
const INNER: f32 = 5.0; // and this far inside
const RADIUS: f32 = 10.0; // corner radius of the window edge

/// The tag drawn near the top edge of the halo unless `--no-label` or an empty `CUA_HALO_TEXT`
/// turns it off.
const DEFAULT_LABEL: &str = "opencode is using this window";

#[derive(Clone, Copy)]
struct Rgb {
    r: u8,
    g: u8,
    b: u8,
}

fn mix(a: Rgb, b: Rgb, k: f32) -> Rgb {
    let k = k.clamp(0.0, 1.0);
    let f = |x: u8, y: u8| {
        (x as f32 + (y as f32 - x as f32) * k)
            .round()
            .clamp(0.0, 255.0) as u8
    };
    Rgb {
        r: f(a.r, b.r),
        g: f(a.g, b.g),
        b: f(a.b, b.b),
    }
}

fn parse_color(text: &str) -> Option<Rgb> {
    let s = text.trim().trim_start_matches('#');
    if s.len() != 6 {
        return None;
    }
    let v = u32::from_str_radix(s, 16).ok()?;
    Some(Rgb {
        r: (v >> 16) as u8,
        g: (v >> 8) as u8,
        b: v as u8,
    })
}

/// Paints the halo into a top-down 32-bit premultiplied BGRA bitmap.
///
/// The original draws nested `DrawPath` pens with GDI+. The same shape comes out of one
/// analytic distance-to-rounded-rect per pixel: a crisp gradient core on the edge, a
/// glow fading outward and a faint inner line, which is what the pen loops add up to.
/// The window's frame inside a bitmap that is `GLOW_OUT` larger on every side. Its own type so
/// the painter takes one shape rather than four loose numbers.
#[derive(Clone, Copy)]
struct Frame {
    width: i32,
    height: i32,
    maximized: bool,
}

fn paint(bits: *mut u32, bw: i32, bh: i32, frame: Frame, c1: Rgb, c2: Rgb) {
    let hw = (frame.width as f32 * 0.5).max(1.0);
    let hh = (frame.height as f32 * 0.5).max(1.0);
    let cx = GLOW_OUT + hw;
    let cy = GLOW_OUT + hh;
    let rad = if frame.maximized {
        0.0
    } else {
        RADIUS.min(hw).min(hh)
    };
    let ex = (hw - rad).max(0.0);
    let ey = (hh - rad).max(0.0);

    // LinearGradientBrush(bounds, color, color2, 35f): project each pixel on a 35° line.
    let angle = 35.0f32.to_radians();
    let (dx, dy) = (angle.cos(), angle.sin());
    let (cw, ch) = (bw as f32, bh as f32);
    let corners = [0.0, dx * cw, dy * ch, dx * cw + dy * ch];
    let lo = corners.iter().copied().fold(f32::INFINITY, f32::min);
    let hi = corners.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let span = (hi - lo).max(1.0);

    let inner_color = mix(c2, c1, 0.3);

    for y in 0..bh {
        let py = y as f32 + 0.5;
        let qy = (py - cy).abs() - ey;
        let oy = qy.max(0.0);
        let row = unsafe { bits.add((y * bw) as usize) };
        for x in 0..bw {
            let px = x as f32 + 0.5;
            let qx = (px - cx).abs() - ex;
            let ox = qx.max(0.0);
            // Signed distance to the window's rounded edge: negative inside.
            let d = (ox * ox + oy * oy).sqrt() + qx.max(qy).min(0.0) - rad;

            let (alpha, color) = if d < -INNER {
                (0.0, c1)
            } else if d < -2.0 {
                let k = (1.0 - -d / (INNER + 1.0)).clamp(0.0, 1.0);
                (120.0 * k / 255.0, inner_color)
            } else if d <= 2.0 {
                let t = ((px * dx + py * dy) - lo) / span;
                (1.0, mix(c1, c2, t))
            } else if d <= GLOW_OUT {
                let k = (1.0 - d / GLOW_OUT).clamp(0.0, 1.0);
                (175.0 * k.powf(1.7) / 255.0, mix(c1, c2, k))
            } else {
                (0.0, c1)
            };

            let value = if alpha <= 0.0 {
                0
            } else {
                let a = alpha.min(1.0);
                let a8 = (a * 255.0).round() as u32;
                let r = (color.r as f32 * a).round().clamp(0.0, 255.0) as u32;
                let g = (color.g as f32 * a).round().clamp(0.0, 255.0) as u32;
                let b = (color.b as f32 * a).round().clamp(0.0, 255.0) as u32;
                (a8 << 24) | (r << 16) | (g << 8) | b
            };
            unsafe { row.add(x as usize).write(value) };
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Label

/// Draws a small tag near the top edge, inside the window, over the halo bitmap: a dark capsule
/// with a gradient rim and the text in white, so it reads on any window.
///
/// The glyphs come from GDI (Segoe UI, grayscale antialiasing) into a scratch bitmap that is used
/// as a coverage mask, so the capsule keeps its per-pixel alpha. A window too narrow to hold the
/// tag gets none.
fn paint_label(bits: *mut u32, bw: i32, bh: i32, text: &str, scale: f32, c1: Rgb, c2: Rgb) {
    let chars: Vec<u16> = text.encode_utf16().collect();
    if chars.is_empty() {
        return;
    }
    unsafe {
        let dc = ffi::CreateCompatibleDC(std::ptr::null_mut());
        if dc.is_null() {
            return;
        }
        let face = wide("Segoe UI");
        let font = ffi::CreateFontW(
            -((13.0 * scale).round() as i32),
            0,
            0,
            0,
            600, // semibold
            0,
            0,
            0,
            1, // DEFAULT_CHARSET
            0,
            0,
            4, // ANTIALIASED_QUALITY: grayscale, so the mask is a plain coverage value
            0,
            face.as_ptr(),
        );
        let old_font = ffi::SelectObject(dc, font);
        let mut mask_bitmap: ffi::HBITMAP = std::ptr::null_mut();
        let mut old_bitmap: ffi::HGDIOBJ = std::ptr::null_mut();

        'work: {
            let mut extent = ffi::SIZE::default();
            ffi::GetTextExtentPoint32W(dc, chars.as_ptr(), chars.len() as i32, &mut extent);
            let (tw, th) = (extent.cx.max(1), extent.cy.max(1));
            let pad_x = (12.0 * scale).round() as i32;
            let pad_y = (5.0 * scale).round() as i32;
            let (pw, ph) = (tw + 2 * pad_x, th + 2 * pad_y);
            let x0 = (bw - pw) / 2;
            let y0 = GLOW_OUT as i32 + (8.0 * scale).round() as i32;
            if x0 < GLOW_OUT as i32 + 8 || y0 + ph > bh {
                break 'work;
            }

            let mut info: ffi::BITMAPINFO = std::mem::zeroed();
            info.bmi_header.bi_size = std::mem::size_of::<ffi::BITMAPINFOHEADER>() as u32;
            info.bmi_header.bi_width = tw;
            info.bmi_header.bi_height = -th; // top-down rows
            info.bmi_header.bi_planes = 1;
            info.bmi_header.bi_bit_count = 32;
            info.bmi_header.bi_compression = ffi::BI_RGB;
            let mut mask_bits: *mut c_void = std::ptr::null_mut();
            mask_bitmap = ffi::CreateDIBSection(
                dc,
                &info,
                ffi::DIB_RGB_COLORS,
                &mut mask_bits,
                std::ptr::null_mut(),
                0,
            );
            if mask_bitmap.is_null() || mask_bits.is_null() {
                break 'work;
            }
            old_bitmap = ffi::SelectObject(dc, mask_bitmap);
            // A fresh DIB section is black: white text on it leaves the glyph coverage.
            ffi::SetBkMode(dc, 1); // TRANSPARENT
            ffi::SetTextColor(dc, 0x00ff_ffff);
            ffi::TextOutW(dc, 0, 0, chars.as_ptr(), chars.len() as i32);
            ffi::GdiFlush();
            let mask = mask_bits as *const u32;

            let radius = ph as f32 * 0.5;
            let half_run = (pw as f32 * 0.5 - radius).max(0.0);
            let dark = Rgb {
                r: 0x14,
                g: 0x14,
                b: 0x1c,
            };
            for y in 0..ph {
                let row = bits.add(((y0 + y) * bw + x0) as usize);
                for x in 0..pw {
                    let dx = ((x as f32 + 0.5) - pw as f32 * 0.5).abs() - half_run;
                    let dy = (y as f32 + 0.5) - ph as f32 * 0.5;
                    let d = (dx.max(0.0).hypot(dy)) - radius;
                    let cover = (0.5 - d).clamp(0.0, 1.0);
                    if cover <= 0.0 {
                        continue;
                    }
                    let rim = mix(c1, c2, x as f32 / pw as f32);
                    let mut base = if d > -1.6 { rim } else { dark };
                    let (mx, my) = (x - pad_x, y - pad_y);
                    if mx >= 0 && mx < tw && my >= 0 && my < th {
                        let ink = (mask.add((my * tw + mx) as usize).read() & 0xff) as f32 / 255.0;
                        base = mix(
                            base,
                            Rgb {
                                r: 255,
                                g: 255,
                                b: 255,
                            },
                            ink,
                        );
                    }

                    // Source-over onto the halo pixel (both premultiplied BGRA).
                    let a = 0.9 * cover;
                    let dst = row.add(x as usize).read();
                    let keep = 1.0 - a;
                    let channel = |value: u8, shift: u32| {
                        let back = ((dst >> shift) & 0xff) as f32;
                        ((value as f32 * a + back * keep).round().clamp(0.0, 255.0)) as u32
                    };
                    let alpha = ((a * 255.0 + ((dst >> 24) & 0xff) as f32 * keep).round())
                        .clamp(0.0, 255.0) as u32;
                    row.add(x as usize).write(
                        (alpha << 24)
                            | (channel(base.r, 16) << 16)
                            | (channel(base.g, 8) << 8)
                            | channel(base.b, 0),
                    );
                }
            }
        }

        if !old_bitmap.is_null() {
            ffi::SelectObject(dc, old_bitmap);
        }
        if !mask_bitmap.is_null() {
            ffi::DeleteObject(mask_bitmap);
        }
        ffi::SelectObject(dc, old_font);
        ffi::DeleteObject(font);
        ffi::DeleteDC(dc);
    }
}

// ---------------------------------------------------------------------------------------------
// Target

#[derive(Default, Clone, PartialEq)]
struct Target {
    hwnd: isize,
    pid: u32,
    app: String,
    window: String,
}

impl Target {
    fn parse(fields: &[&str]) -> Target {
        Target {
            hwnd: fields
                .get(1)
                .and_then(|v| v.trim().parse::<isize>().ok())
                .unwrap_or(0),
            pid: fields
                .get(2)
                .and_then(|v| v.trim().parse::<u32>().ok())
                .unwrap_or(0),
            app: fields
                .get(3)
                .map(|v| v.trim().to_lowercase())
                .unwrap_or_default(),
            window: fields
                .get(4)
                .map(|v| v.trim().to_lowercase())
                .unwrap_or_default(),
        }
    }

    fn is_empty(&self) -> bool {
        self.hwnd == 0 && self.pid == 0 && self.app.is_empty() && self.window.is_empty()
    }
}

// ---------------------------------------------------------------------------------------------
// Overlay

struct Config {
    idle_ms: u64,
    color: Rgb,
    color2: Rgb,
    capture: bool,
    /// `--still`: no breathing and no pulse, a steady edge. The plugin passes it when the app
    /// reports reduced motion (App:ReducedMotion), so the halo never animates for someone who
    /// asked for calm.
    motion: bool,
    log: Option<String>,
    /// The tag drawn near the top edge of the halo. `--label <text>` or `CUA_HALO_TEXT` change it,
    /// `--no-label` or an empty `CUA_HALO_TEXT` remove it.
    label: Option<String>,
    /// `--dump <path>`: write the first rendered halo as a BMP over a dark backdrop, so the
    /// artwork can be checked in isolation (the window itself is excluded from capture).
    dump: Option<String>,
}

/// What the halo is doing. Visibility and opacity are one value, so "shown at 0" and
/// "hidden at 40%" cannot be represented; `advance` is the only writer.
#[derive(Clone, Copy)]
enum Phase {
    Hidden,
    Shown { alpha: f32 },
}

/// The one thing a phase change can ask the caller to do, so the transition stays pure.
#[derive(Clone, Copy)]
enum Transition {
    Show,
    Hide,
}

/// The whole visibility rule: how opaque the halo wants to be this frame, and whether that
/// means showing or hiding the layered window yet.
fn advance(phase: Phase, goal: f32, motion: bool) -> (Phase, Option<Transition>) {
    let current = match phase {
        Phase::Hidden => 0.0,
        Phase::Shown { alpha } => alpha,
    };
    // Reduced motion has no ramp either: the edge appears and disappears at a fixed strength.
    let target_alpha = if motion { goal } else { goal.min(0.9) };
    let next = if motion {
        current + (target_alpha - current) * if target_alpha > current { 0.45 } else { 0.18 }
    } else {
        target_alpha
    };
    if next < 0.02 && target_alpha <= 0.0 {
        let transition = matches!(phase, Phase::Shown { .. }).then_some(Transition::Hide);
        return (Phase::Hidden, transition);
    }
    let transition = matches!(phase, Phase::Hidden).then_some(Transition::Show);
    (
        Phase::Shown {
            alpha: next.clamp(0.0, 1.0),
        },
        transition,
    )
}

struct Overlay {
    hwnd: ffi::HWND,
    self_pid: u32,
    cfg: Config,
    target: Option<Target>,
    resolved: isize,
    last_activity: Option<Instant>,
    last_pulse: Instant,
    last_resolve: Option<Instant>,
    phase: Phase,
    // The layered surface, rebuilt only when its shape changes.
    mem_dc: ffi::HDC,
    bitmap: ffi::HBITMAP,
    old_bitmap: ffi::HGDIOBJ,
    bmp_w: i32,
    bmp_h: i32,
    maximized: bool,
    uploaded: bool,
    last_alpha: u8,
    last_pos: (i32, i32),
    last_rect: ffi::RECT,
    proc_names: HashMap<u32, String>,
}

impl Overlay {
    fn new(cfg: Config) -> Option<Overlay> {
        let aware = unsafe {
            ffi::SetProcessDpiAwarenessContext(ffi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
        };
        let hwnd = create_window()?;
        if !cfg.capture {
            // WDA_EXCLUDEFROMCAPTURE: the agent's own screenshots never show the halo.
            // Older builds answer E_INVALIDARG; nothing else to do about it.
            unsafe { ffi::SetWindowDisplayAffinity(hwnd, ffi::WDA_EXCLUDEFROMCAPTURE) };
        }

        // Window moves arrive as events instead of being guessed at 30 fps: the callback only
        // sets a flag and the loop re-places the halo on its next iteration.
        let mut hooks = 0;
        unsafe {
            for event in [
                ffi::EVENT_OBJECT_LOCATIONCHANGE,
                ffi::EVENT_OBJECT_SHOW,
                ffi::EVENT_OBJECT_HIDE,
            ] {
                let hook = ffi::SetWinEventHook(
                    event,
                    event,
                    std::ptr::null_mut(),
                    Some(window_event),
                    0,
                    0,
                    ffi::WINEVENT_OUTOFCONTEXT | ffi::WINEVENT_SKIPOWNPROCESS,
                );
                if !hook.is_null() {
                    hooks += 1;
                }
            }
        }
        let overlay = Overlay {
            hwnd,
            self_pid: std::process::id(),
            cfg,
            target: None,
            resolved: 0,
            last_activity: None,
            last_pulse: Instant::now(),
            last_resolve: None,
            phase: Phase::Hidden,
            mem_dc: std::ptr::null_mut(),
            bitmap: std::ptr::null_mut(),
            old_bitmap: std::ptr::null_mut(),
            bmp_w: 0,
            bmp_h: 0,
            maximized: false,
            uploaded: false,
            last_alpha: 255,
            last_pos: (i32::MIN, i32::MIN),
            last_rect: ffi::RECT::default(),
            proc_names: HashMap::new(),
        };
        overlay.log(&format!(
            "started: dpi-awareness={} dpi={} hooks={} motion={}",
            aware,
            unsafe { ffi::GetDpiForWindow(hwnd) },
            hooks,
            overlay.cfg.motion
        ));
        Some(overlay)
    }

    fn log(&self, message: &str) {
        let Some(path) = self.cfg.log.as_ref() else {
            return;
        };
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(file, "{message}");
        }
    }

    fn command(&mut self, line: &str) {
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        let fields: Vec<&str> = line.split('\t').collect();
        match fields[0] {
            "T" => {
                let target = Target::parse(&fields);
                self.log(&format!(
                    "target hwnd={} pid={} app={:?} window={:?}",
                    target.hwnd, target.pid, target.app, target.window
                ));
                self.target = if target.is_empty() {
                    None
                } else {
                    Some(target)
                };
                self.resolved = 0;
                self.last_resolve = None;
                self.touch();
            }
            "A" => self.touch(),
            "H" => {
                self.target = None;
                self.last_activity = None;
            }
            _ => {}
        }
    }

    fn touch(&mut self) {
        let now = Instant::now();
        self.last_activity = Some(now);
        self.last_pulse = now;
    }

    /// One frame: resolve the target, decide visibility, paint or move. Returns how long the
    /// caller may sleep before the next one, longer while there is nothing to draw.
    fn tick(&mut self) -> Duration {
        let now = Instant::now();
        let idle = Duration::from_millis(self.cfg.idle_ms);
        let idle_ms = self.cfg.idle_ms as f32;
        let active = match self.last_activity {
            Some(at) => now.duration_since(at) < idle,
            None => false,
        };

        // Re-resolve an app/pid target now and then: the window it means can change.
        if active {
            let stale = self.resolved == 0
                || !is_window(self.resolved)
                || (self.target.as_ref().is_some_and(|t| t.hwnd == 0)
                    && now
                        .duration_since(self.last_resolve.unwrap_or(now - idle))
                        .as_millis()
                        > 500);
            if stale {
                let before = self.resolved;
                self.resolved = self.resolve();
                self.last_resolve = Some(now);
                if self.resolved != before {
                    self.log(&format!("resolved -> hwnd {}", self.resolved));
                }
            }
        }

        let mut rect = self.last_rect;
        let visible = active
            && self.resolved != 0
            && self.usable(self.resolved)
            && frame(self.resolved).map(|r| rect = r).is_some();

        // Breathe while active and pulse on a tool call; reduced motion gets a steady edge.
        let mut goal = 0.0f32;
        if visible {
            let t = self
                .last_activity
                .map(|at| now.duration_since(at).as_millis() as f32)
                .unwrap_or(0.0);
            let left = idle_ms - t;
            let fade = if left < 1500.0 {
                (left / 1500.0).max(0.0)
            } else {
                1.0
            };
            goal = if self.cfg.motion {
                let since_pulse = now.duration_since(self.last_pulse).as_millis() as f32;
                let breathe = 0.80 + 0.20 * (t / 1000.0 * std::f32::consts::PI).sin();
                let pulse = if since_pulse < 450.0 {
                    0.25 * (1.0 - since_pulse / 450.0)
                } else {
                    0.0
                };
                ((breathe + pulse) * fade).min(1.0)
            } else {
                fade.min(1.0)
            };
        }

        let (phase, transition) = advance(self.phase, goal, self.cfg.motion);
        self.phase = phase;
        if let Some(change) = transition {
            let what = match change {
                Transition::Show => "show",
                Transition::Hide => "hide",
            };
            let alpha = match phase {
                Phase::Hidden => 0.0,
                Phase::Shown { alpha } => alpha,
            };
            self.log(&format!("phase {what} alpha={alpha:.2}"));
        }
        let alpha = match phase {
            Phase::Hidden => {
                if matches!(transition, Some(Transition::Hide)) {
                    unsafe { ffi::ShowWindow(self.hwnd, ffi::SW_HIDE) };
                }
                // Idle is cheap: poll rarely, the window hook says when to hurry.
                return if self.target.is_some() {
                    Duration::from_millis(120)
                } else {
                    Duration::from_millis(250)
                };
            }
            Phase::Shown { alpha } => alpha,
        };

        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 {
            return Duration::from_millis(120);
        }

        let maximized = is_zoomed(self.resolved);
        let mut fresh = false;
        if w + 2 * GLOW_OUT as i32 != self.bmp_w
            || h + 2 * GLOW_OUT as i32 != self.bmp_h
            || maximized != self.maximized
        {
            self.render(w, h, maximized);
            fresh = true;
            self.log(&format!(
                "frame {}x{} at {},{} target dpi={}",
                w,
                h,
                rect.left,
                rect.top,
                unsafe { ffi::GetDpiForWindow(self.resolved as ffi::HWND) }
            ));
        }
        self.last_rect = rect;

        let dst = ffi::POINT {
            x: rect.left - GLOW_OUT as i32,
            y: rect.top - GLOW_OUT as i32,
        };
        let a8 = (alpha * 255.0).round().clamp(0.0, 255.0) as u8;
        let blend = ffi::BLENDFUNCTION {
            blend_op: 0,
            blend_flags: 0,
            source_constant_alpha: a8,
            alpha_format: ffi::AC_SRC_ALPHA,
        };
        let ok = unsafe {
            if fresh || !self.uploaded {
                // Full upload only when the bitmap's shape changed.
                let size = ffi::SIZE {
                    cx: self.bmp_w,
                    cy: self.bmp_h,
                };
                let src = ffi::POINT::default();
                let screen = ffi::GetDC(std::ptr::null_mut());
                let ok = ffi::UpdateLayeredWindow(
                    self.hwnd,
                    screen,
                    &dst,
                    &size,
                    self.mem_dc,
                    &src,
                    0,
                    &blend,
                    ffi::ULW_ALPHA,
                );
                ffi::ReleaseDC(std::ptr::null_mut(), screen);
                self.uploaded = ok != 0;
                ok
            } else if a8 != self.last_alpha || self.last_pos != (dst.x, dst.y) {
                // Cheap path: move or change opacity without re-sending pixels.
                ffi::UpdateLayeredWindow(
                    self.hwnd,
                    std::ptr::null_mut(),
                    &dst,
                    std::ptr::null(),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    0,
                    &blend,
                    ffi::ULW_ALPHA,
                )
            } else {
                1
            }
        };
        if ok == 0 && self.last_pos != (dst.x, dst.y) {
            self.log(&format!(
                "upload {}x{} at {},{} failed",
                self.bmp_w, self.bmp_h, dst.x, dst.y
            ));
        }
        if fresh {
            let mut own = ffi::RECT::default();
            if unsafe { ffi::GetWindowRect(self.hwnd, &mut own) } != 0 {
                self.log(&format!(
                    "self {}x{} at {},{}",
                    own.right - own.left,
                    own.bottom - own.top,
                    own.left,
                    own.top
                ));
            }
        }
        self.last_alpha = a8;
        self.last_pos = (dst.x, dst.y);

        self.place_above();
        if matches!(transition, Some(Transition::Show)) {
            unsafe { ffi::ShowWindow(self.hwnd, ffi::SW_SHOWNOACTIVATE) };
        }

        if self.cfg.motion {
            Duration::from_millis(33)
        } else {
            Duration::from_millis(120)
        }
    }

    fn render(&mut self, w: i32, h: i32, maximized: bool) {
        self.free_bitmap();
        self.uploaded = false;
        self.maximized = maximized;
        self.bmp_w = w + 2 * GLOW_OUT as i32;
        self.bmp_h = h + 2 * GLOW_OUT as i32;
        if self.bmp_w <= 0 || self.bmp_h <= 0 {
            return;
        }
        unsafe {
            let screen = ffi::GetDC(std::ptr::null_mut());
            self.mem_dc = ffi::CreateCompatibleDC(screen);
            ffi::ReleaseDC(std::ptr::null_mut(), screen);

            let mut info: ffi::BITMAPINFO = std::mem::zeroed();
            info.bmi_header.bi_size = std::mem::size_of::<ffi::BITMAPINFOHEADER>() as u32;
            info.bmi_header.bi_width = self.bmp_w;
            info.bmi_header.bi_height = -self.bmp_h; // top-down rows
            info.bmi_header.bi_planes = 1;
            info.bmi_header.bi_bit_count = 32;
            info.bmi_header.bi_compression = ffi::BI_RGB;

            let mut bits: *mut c_void = std::ptr::null_mut();
            self.bitmap = ffi::CreateDIBSection(
                self.mem_dc,
                &info,
                ffi::DIB_RGB_COLORS,
                &mut bits,
                std::ptr::null_mut(),
                0,
            );
            if self.bitmap.is_null() || bits.is_null() {
                self.log("CreateDIBSection failed");
                return;
            }
            self.old_bitmap = ffi::SelectObject(self.mem_dc, self.bitmap);
            paint(
                bits as *mut u32,
                self.bmp_w,
                self.bmp_h,
                Frame {
                    width: w,
                    height: h,
                    maximized,
                },
                self.cfg.color,
                self.cfg.color2,
            );
            if let Some(text) = self.cfg.label.as_deref() {
                let dpi = ffi::GetDpiForWindow(self.resolved as ffi::HWND);
                let scale = if dpi == 0 {
                    1.0
                } else {
                    (dpi as f32 / 96.0).clamp(1.0, 3.0)
                };
                paint_label(
                    bits as *mut u32,
                    self.bmp_w,
                    self.bmp_h,
                    text,
                    scale,
                    self.cfg.color,
                    self.cfg.color2,
                );
            }
            if let Some(path) = self.cfg.dump.take() {
                dump_bitmap(bits as *const u32, self.bmp_w, self.bmp_h, &path);
            }
        }
    }

    fn free_bitmap(&mut self) {
        unsafe {
            if !self.mem_dc.is_null() {
                ffi::SelectObject(self.mem_dc, self.old_bitmap);
                ffi::DeleteDC(self.mem_dc);
                self.mem_dc = std::ptr::null_mut();
            }
            if !self.bitmap.is_null() {
                ffi::DeleteObject(self.bitmap);
                self.bitmap = std::ptr::null_mut();
            }
        }
        self.bmp_w = 0;
        self.bmp_h = 0;
    }

    /// Keeps the halo directly above its window in z-order, so windows that cover the
    /// target also cover the halo (the original's `PlaceAbove`).
    fn place_above(&self) {
        if self.resolved == 0 {
            return;
        }
        let win = self.resolved as ffi::HWND;
        let flags =
            ffi::SWP_NOSIZE | ffi::SWP_NOMOVE | ffi::SWP_NOACTIVATE | ffi::SWP_NOOWNERZORDER;
        unsafe {
            let topmost = ffi::GetWindowLongW(win, ffi::GWL_EXSTYLE) & ffi::WS_EX_TOPMOST != 0;
            let prev = ffi::GetWindow(win, ffi::GW_HWNDPREV);
            if prev == self.hwnd {
                return;
            }
            let after = if topmost {
                (-1isize) as ffi::HWND
            } else {
                prev
            };
            ffi::SetWindowPos(self.hwnd, after, 0, 0, 0, 0, flags);
        }
    }

    fn usable(&self, hwnd: isize) -> bool {
        let win = hwnd as ffi::HWND;
        if !is_window(hwnd)
            || unsafe { ffi::IsWindowVisible(win) } == 0
            || unsafe { ffi::IsIconic(win) } != 0
        {
            return false;
        }
        let mut cloaked: u32 = 0;
        let ok = unsafe {
            ffi::DwmGetWindowAttribute(
                win,
                ffi::DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                std::mem::size_of::<u32>() as u32,
            )
        };
        !(ok == 0 && cloaked != 0)
    }

    fn resolve(&mut self) -> isize {
        let Some(target) = self.target.clone() else {
            return 0;
        };
        if target.hwnd != 0 && is_window(target.hwnd) {
            let root = unsafe { ffi::GetAncestor(target.hwnd as ffi::HWND, ffi::GA_ROOT) } as isize;
            return if root != 0 { root } else { target.hwnd };
        }
        if target.pid == 0 && target.app.is_empty() && target.window.is_empty() {
            return 0;
        }

        let mut found: isize = 0;
        let mut ctx = Search {
            overlay: self,
            target,
            found: &mut found as *mut isize,
        };
        unsafe {
            ffi::EnumWindows(Some(search_window), &mut ctx as *mut Search as ffi::LPARAM);
        }
        found
    }

    fn proc_name(&mut self, pid: u32) -> String {
        if let Some(name) = self.proc_names.get(&pid) {
            return name.clone();
        }
        let name = process_image(pid);
        self.proc_names.insert(pid, name.clone());
        name
    }
}

struct Search<'a> {
    overlay: &'a mut Overlay,
    target: Target,
    found: *mut isize,
}

unsafe extern "system" fn search_window(hwnd: ffi::HWND, lparam: ffi::LPARAM) -> ffi::BOOL {
    let ctx = &mut *(lparam as *mut Search);
    let me = hwnd as isize;
    if me == 0 || me == ctx.overlay.hwnd as isize || !ctx.overlay.usable(me) {
        return 1;
    }
    let Some(rect) = frame(me) else { return 1 };
    if rect.right - rect.left < 120 || rect.bottom - rect.top < 120 {
        return 1;
    }
    let mut pid = 0u32;
    ffi::GetWindowThreadProcessId(hwnd, &mut pid);
    if pid == ctx.overlay.self_pid {
        return 1;
    }
    if ctx.target.pid != 0 && pid != ctx.target.pid {
        return 1;
    }
    let title = window_title(hwnd);
    let title_lower = title.to_lowercase();
    if !ctx.target.window.is_empty() && !title_lower.contains(&ctx.target.window) {
        return 1;
    }
    if !ctx.target.app.is_empty() && ctx.target.pid == 0 {
        let app = &ctx.target.app;
        let by_process = ctx.overlay.proc_name(pid).contains(app.as_str());
        if !by_process && !title_lower.contains(app.as_str()) {
            return 1;
        }
    }
    // EnumWindows walks front to back, so the first match is the frontmost window.
    *ctx.found = me;
    0
}

fn window_title(hwnd: ffi::HWND) -> String {
    let mut buffer = [0u16; 512];
    let len = unsafe { ffi::GetWindowTextW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32) };
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..len as usize])
}

fn process_image(pid: u32) -> String {
    unsafe {
        let handle = ffi::OpenProcess(ffi::PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return String::new();
        }
        let mut buffer = [0u16; 1024];
        let mut size = buffer.len() as u32;
        let ok = ffi::QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size);
        ffi::CloseHandle(handle);
        if ok == 0 {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buffer[..size as usize]);
        let file = full.rsplit(['\\', '/']).next().unwrap_or(&full);
        file.trim_end_matches(".exe").to_lowercase()
    }
}

fn is_window(hwnd: isize) -> bool {
    hwnd != 0 && unsafe { ffi::IsWindow(hwnd as ffi::HWND) } != 0
}

fn is_zoomed(hwnd: isize) -> bool {
    hwnd != 0 && unsafe { ffi::IsZoomed(hwnd as ffi::HWND) } != 0
}

/// The window's visible frame, DWM's bounds when it answers: the same rect the user sees,
/// without the invisible resize border `GetWindowRect` includes.
fn frame(hwnd: isize) -> Option<ffi::RECT> {
    let win = hwnd as ffi::HWND;
    let mut rect = ffi::RECT::default();
    let ok = unsafe {
        ffi::DwmGetWindowAttribute(
            win,
            ffi::DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut ffi::RECT as *mut c_void,
            std::mem::size_of::<ffi::RECT>() as u32,
        )
    };
    if ok == 0 {
        return Some(rect);
    }
    if unsafe { ffi::GetWindowRect(win, &mut rect) } != 0 {
        return Some(rect);
    }
    None
}

/// Writes the rendered halo as a 32-bit BMP composited over a dark backdrop. The window
/// itself never shows up in screen captures, so this is how the artwork is checked by eye.
fn dump_bitmap(bits: *const u32, width: i32, height: i32, path: &str) {
    let pixels = (width * height) as usize;
    let mut body = Vec::with_capacity(pixels * 4);
    for index in 0..pixels {
        let value = unsafe { bits.add(index).read() };
        let a = (value >> 24) & 0xff;
        let r = (value >> 16) & 0xff;
        let g = (value >> 8) & 0xff;
        let b = value & 0xff;
        // Over #202024, so a viewer that ignores alpha still shows the shape.
        let over = |channel: u32, back: u32| ((channel + back * (255 - a) / 255).min(255)) as u8;
        body.push(over(b, 0x24));
        body.push(over(g, 0x20));
        body.push(over(r, 0x20));
        body.push(255u8);
    }

    let mut file = Vec::with_capacity(54 + body.len());
    let size = 54 + body.len() as u32;
    file.extend_from_slice(b"BM");
    file.extend_from_slice(&size.to_le_bytes());
    file.extend_from_slice(&[0, 0, 0, 0]);
    file.extend_from_slice(&54u32.to_le_bytes());
    file.extend_from_slice(&40u32.to_le_bytes());
    file.extend_from_slice(&width.to_le_bytes());
    file.extend_from_slice(&(-height).to_le_bytes()); // top-down, like the source
    file.extend_from_slice(&1u16.to_le_bytes());
    file.extend_from_slice(&32u16.to_le_bytes());
    file.extend_from_slice(&0u32.to_le_bytes());
    file.extend_from_slice(&(body.len() as u32).to_le_bytes());
    file.extend_from_slice(&2835i32.to_le_bytes());
    file.extend_from_slice(&2835i32.to_le_bytes());
    file.extend_from_slice(&0u32.to_le_bytes());
    file.extend_from_slice(&0u32.to_le_bytes());
    file.extend_from_slice(&body);
    let _ = std::fs::write(path, file);
}

// ---------------------------------------------------------------------------------------------
// Window

unsafe extern "system" fn window_proc(
    hwnd: ffi::HWND,
    message: u32,
    wparam: ffi::WPARAM,
    lparam: ffi::LPARAM,
) -> ffi::LRESULT {
    ffi::DefWindowProcW(hwnd, message, wparam, lparam)
}

/// Set by the window hooks whenever a window moves, appears or hides. Only ever read and
/// cleared by the loop, so one burst of events costs one extra frame, not one per event.
static MOVED: AtomicBool = AtomicBool::new(false);

unsafe extern "system" fn window_event(
    _hwnd: ffi::HWND,
    event: u32,
    _object: i32,
    _child: i32,
    _thread: u32,
    _time: u32,
) {
    if event == ffi::EVENT_OBJECT_LOCATIONCHANGE
        || event == ffi::EVENT_OBJECT_SHOW
        || event == ffi::EVENT_OBJECT_HIDE
    {
        MOVED.store(true, Ordering::Relaxed);
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn create_window() -> Option<ffi::HWND> {
    let class = wide("CuaHaloOverlay");
    unsafe {
        let instance = ffi::GetModuleHandleW(std::ptr::null());
        let window_class = ffi::WNDCLASSW {
            style: 0,
            lpfn_wnd_proc: Some(window_proc),
            cb_cls_extra: 0,
            cb_wnd_extra: 0,
            h_instance: instance,
            h_icon: std::ptr::null_mut(),
            h_cursor: std::ptr::null_mut(),
            hbr_background: std::ptr::null_mut(),
            lpsz_menu_name: std::ptr::null(),
            lpsz_class_name: class.as_ptr(),
        };
        ffi::RegisterClassW(&window_class);
        let hwnd = ffi::CreateWindowExW(
            ffi::WS_EX_LAYERED
                | ffi::WS_EX_TRANSPARENT
                | ffi::WS_EX_TOOLWINDOW
                | ffi::WS_EX_NOACTIVATE,
            class.as_ptr(),
            wide("").as_ptr(),
            ffi::WS_POPUP,
            -32000,
            -32000,
            1,
            1,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            instance,
            std::ptr::null_mut(),
        );
        if hwnd.is_null() {
            None
        } else {
            Some(hwnd)
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Main

/// `--feed <file>`: a second command source. The MCP proxy sees the real `tools/call` arguments,
/// including the ones an agent builds in code, and appends `T`/`A`/`H` lines here. Only what is
/// written after the sidecar starts counts, and a shorter file means it was truncated.
fn tail_feed(tx: mpsc::Sender<String>, path: String) {
    use std::io::{Read, Seek, SeekFrom};
    std::thread::spawn(move || {
        let mut offset = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let mut partial = String::new();
        loop {
            std::thread::sleep(Duration::from_millis(80));
            let Ok(len) = std::fs::metadata(&path).map(|m| m.len()) else {
                continue;
            };
            if len < offset {
                offset = 0;
                partial.clear();
            }
            if len == offset {
                continue;
            }
            let Ok(mut file) = std::fs::File::open(&path) else {
                continue;
            };
            if file.seek(SeekFrom::Start(offset)).is_err() {
                continue;
            }
            let mut chunk = Vec::new();
            if file.take(len - offset).read_to_end(&mut chunk).is_err() {
                continue;
            }
            offset += chunk.len() as u64;
            partial.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(at) = partial.find('\n') {
                let line: String = partial.drain(..=at).collect();
                let text = line.trim_start_matches(['\u{feff}', '\u{fffe}']).trim_end();
                // The feed never quits the sidecar: only its owner may.
                if !text.is_empty() && text != "Q" && tx.send(text.to_string()).is_err() {
                    return;
                }
            }
        }
    });
}

fn read_commands(feed: Option<String>) -> Receiver<String> {
    let (tx, rx) = mpsc::channel::<String>();
    if let Some(path) = feed {
        tail_feed(tx.clone(), path);
    }
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut reader = BufReader::new(stdin.lock());
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let text = line.trim_start_matches(['\u{feff}', '\u{fffe}']).trim_end();
                    if tx.send(text.to_string()).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = tx.send("Q".to_string());
    });
    rx
}

fn arg_value(args: &[String], flag: &str) -> Option<String> {
    let at = args.iter().position(|a| a == flag)?;
    args.get(at + 1).cloned()
}

fn config() -> Config {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let env = |name: &str| std::env::var(name).ok();
    let pick = |flag: &str, key: &str| arg_value(&args, flag).or_else(|| env(key));

    let idle_ms = pick("--idle", "CUA_HALO_IDLE_MS")
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(20_000);
    let color = pick("--color", "CUA_HALO_COLOR")
        .and_then(|v| parse_color(&v))
        .unwrap_or(Rgb {
            r: 0x7c,
            g: 0x5c,
            b: 0xff,
        });
    let color2 = pick("--color2", "CUA_HALO_COLOR2")
        .and_then(|v| parse_color(&v))
        .unwrap_or(Rgb {
            r: 0x22,
            g: 0xd3,
            b: 0xee,
        });
    let capture = pick("--capture", "CUA_HALO_CAPTURE").is_some_and(|v| v == "1");
    let motion = !args.iter().any(|a| a == "--still");
    let log = pick("--log", "CUA_HALO_LOG");
    let dump = arg_value(&args, "--dump");
    let label = if args.iter().any(|a| a == "--no-label") {
        None
    } else {
        pick("--label", "CUA_HALO_TEXT")
            .or_else(|| Some(DEFAULT_LABEL.to_string()))
            .filter(|v| !v.trim().is_empty())
    };

    Config {
        idle_ms,
        color,
        color2,
        capture,
        motion,
        log,
        label,
        dump,
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let commands = read_commands(arg_value(&args, "--feed"));
    let Some(mut overlay) = Overlay::new(config()) else {
        return;
    };
    overlay.log("started");

    loop {
        loop {
            match commands.try_recv() {
                Ok(command) => {
                    if command.trim() == "Q" {
                        overlay.log("quit");
                        overlay.free_bitmap();
                        return;
                    }
                    overlay.command(&command);
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    overlay.free_bitmap();
                    return;
                }
            }
        }

        unsafe {
            let mut message: ffi::MSG = std::mem::zeroed();
            while ffi::PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, ffi::PM_REMOVE) != 0 {
                ffi::TranslateMessage(&message);
                ffi::DispatchMessageW(&message);
            }
        }

        let moved = MOVED.swap(false, Ordering::Relaxed);
        let wait = overlay.tick();
        // A window moved while we were asleep: follow it now, not on the next frame.
        let wait = if moved { Duration::ZERO } else { wait };
        if !wait.is_zero() {
            std::thread::sleep(wait);
        }
    }
}
