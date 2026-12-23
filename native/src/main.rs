//! cua-halo overlay: draws an animated halo around the window an agent is driving.
//!
//! Rust port of `opencode-rune-cua/overlay/HaloOverlay.cs` (WinForms + GDI+), with no
//! runtime dependency and no .NET: a layered window painted straight into a top-down
//! DIB section. The plugin that owns it lives in `../init.js`.
//!
//! Commands arrive on stdin, one per line, tab separated:
//!   T <hwnd> <pid> <app> <window>   set the target window (0 / empty when unknown)
//!   A                               activity: keep the halo awake and pulse it
//!   C <screenX> <screenY> <kind>    click ripple at a screen point (Skydive style)
//!   H                               hide now
//!   Y                               the proxy waits for the user's mouse: write PAUSE lines
//!   Q                               quit
//! An unknown command is ignored, so an older plugin or proxy and a newer overlay (or the other
//! way round) keep working together.
//!
//! It answers on stdout, one word per line: `shown` when the halo appears, `idle` when it lets go
//! of its target after the idle time, `stopped` after Esc twice.
//!
//! Exits when stdin closes, so it never outlives the plugin that started it.
//!
//! The window is click-through, never takes focus, stays directly above its target in
//! z-order (a window that covers the target covers the halo) and is excluded from
//! screen capture, so the agent never sees it in its own screenshots.

#![windows_subsystem = "windows"]

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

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
    pub type HOOKPROC = unsafe extern "system" fn(i32, WPARAM, LPARAM) -> LRESULT;
    pub type HHOOK = *mut c_void;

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
    pub struct UPDATELAYEREDWINDOWINFO {
        pub cb_size: u32,
        pub hdc_dst: HDC,
        pub dst: *const POINT,
        pub size: *const SIZE,
        pub hdc_src: HDC,
        pub src: *const POINT,
        pub key: u32,
        pub blend: *const BLENDFUNCTION,
        pub flags: u32,
        pub dirty: *const RECT,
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
    #[derive(Default)]
    pub struct KBDLLHOOKSTRUCT {
        pub vk_code: u32,
        pub scan_code: u32,
        pub flags: u32,
        pub time: u32,
        pub dw_extra_info: usize,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct MSLLHOOKSTRUCT {
        pub pt: POINT,
        pub mouse_data: u32,
        pub flags: u32,
        pub time: u32,
        pub dw_extra_info: usize,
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

    pub const WH_KEYBOARD_LL: i32 = 13;
    pub const WH_MOUSE_LL: i32 = 14;
    pub const HC_ACTION: i32 = 0;
    pub const WM_KEYDOWN: u32 = 0x0100;
    pub const WM_KEYUP: u32 = 0x0101;
    pub const WM_SYSKEYDOWN: u32 = 0x0104;
    pub const WM_SYSKEYUP: u32 = 0x0105;
    pub const WM_MOUSEMOVE: u32 = 0x0200;
    pub const LLKHF_INJECTED: u32 = 0x10;
    pub const LLMHF_INJECTED: u32 = 0x1;
    pub const VK_ESCAPE: u32 = 0x1B;
    pub const WM_APP: u32 = 0x8000;
    pub const OBJID_WINDOW: i32 = 0;

    pub const INFINITE: u32 = 0xffff_ffff;
    pub const INVALID_HANDLE_VALUE: isize = -1;
    pub const QS_ALLINPUT: u32 = 0x04ff;
    pub const MWMO_INPUTAVAILABLE: u32 = 0x0004;
    pub const CREATE_WAITABLE_TIMER_HIGH_RESOLUTION: u32 = 0x0002;
    pub const TIMER_ALL_ACCESS: u32 = 0x001f_0003;
    pub const FILE_NOTIFY_CHANGE_FILE_NAME: u32 = 0x0001;
    pub const FILE_NOTIFY_CHANGE_SIZE: u32 = 0x0008;
    pub const FILE_NOTIFY_CHANGE_LAST_WRITE: u32 = 0x0010;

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
        pub fn UpdateLayeredWindowIndirect(
            hwnd: HWND,
            info: *const UPDATELAYEREDWINDOWINFO,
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
        pub fn UnhookWinEvent(hook: HWINEVENTHOOK) -> BOOL;
        pub fn MsgWaitForMultipleObjectsEx(
            count: u32,
            handles: *const HANDLE,
            millis: u32,
            wake_mask: u32,
            flags: u32,
        ) -> u32;
        pub fn PostThreadMessageW(
            thread: u32,
            message: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> BOOL;
        pub fn TranslateMessage(msg: *const MSG) -> BOOL;
        pub fn DispatchMessageW(msg: *const MSG) -> LRESULT;
        pub fn SetWindowsHookExW(
            id_hook: i32,
            lpfn: Option<HOOKPROC>,
            hmod: HINSTANCE,
            thread_id: u32,
        ) -> HHOOK;
        pub fn CallNextHookEx(hook: HHOOK, code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT;
        pub fn UnhookWindowsHookEx(hook: HHOOK) -> BOOL;
        pub fn GetMessageW(msg: *mut MSG, hwnd: HWND, min: u32, max: u32) -> i32;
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
        pub fn GetTickCount64() -> u64;
        pub fn GetCurrentThreadId() -> u32;
        pub fn CreateEventW(
            security: *const c_void,
            manual_reset: BOOL,
            initial: BOOL,
            name: *const u16,
        ) -> HANDLE;
        pub fn SetEvent(event: HANDLE) -> BOOL;
        pub fn WaitForSingleObject(handle: HANDLE, millis: u32) -> u32;
        pub fn CreateWaitableTimerExW(
            security: *const c_void,
            name: *const u16,
            flags: u32,
            access: u32,
        ) -> HANDLE;
        pub fn SetWaitableTimer(
            timer: HANDLE,
            due: *const i64,
            period: i32,
            completion: *const c_void,
            arg: *const c_void,
            resume: BOOL,
        ) -> BOOL;
        pub fn FindFirstChangeNotificationW(path: *const u16, subtree: BOOL, filter: u32)
            -> HANDLE;
        pub fn FindNextChangeNotification(handle: HANDLE) -> BOOL;
        pub fn FindCloseChangeNotification(handle: HANDLE) -> BOOL;
    }
}

// ---------------------------------------------------------------------------------------------
// Look

const GLOW_OUT: f32 = 26.0; // the glow reaches this far outside the window edge
const INNER: f32 = 5.0; // and this far inside
const RADIUS: f32 = 10.0; // corner radius of the window edge

/// Logical-to-physical scale for a target window's DPI; 96 dpi is the unscaled baseline.
fn scale_for_dpi(dpi: u32) -> f32 {
    if dpi == 0 {
        1.0
    } else {
        (dpi as f32 / 96.0).clamp(0.5, 4.0)
    }
}

fn dpi_scale(hwnd: isize) -> f32 {
    if hwnd == 0 {
        1.0
    } else {
        scale_for_dpi(unsafe { ffi::GetDpiForWindow(hwnd as ffi::HWND) })
    }
}

/// The tag drawn near the top edge of the halo unless `--no-label` or an empty `CUA_HALO_TEXT`
/// turns it off.
const DEFAULT_LABEL: &str = "opencode is using this window";

#[derive(Clone, Copy, Debug, PartialEq)]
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

/// Paints the halo into an empty (all zero) top-down 32-bit premultiplied BGRA bitmap.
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
    scale: f32,
}

fn paint(bits: *mut u32, bw: i32, bh: i32, frame: Frame, c1: Rgb, c2: Rgb) {
    let scale = frame.scale.max(0.5);
    let glow = GLOW_OUT * scale;
    let inner = INNER * scale;
    let core = 2.0 * scale;
    let hw = (frame.width as f32 * 0.5).max(1.0);
    let hh = (frame.height as f32 * 0.5).max(1.0);
    let cx = glow + hw;
    let cy = glow + hh;
    let rad = if frame.maximized {
        0.0
    } else {
        (RADIUS * scale).min(hw).min(hh)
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

    // Deeper inside the window than the inner line and the corner radius every pixel is empty, and
    // the bitmap starts empty: only the band along the edge is worth visiting.
    let inset = inner.max(rad) + 1.0;
    let hole_x = (
        (cx - hw + inset).ceil().max(0.0) as i32,
        (cx + hw - inset).floor().min(bw as f32) as i32,
    );
    let hole_y = (
        (cy - hh + inset).ceil().max(0.0) as i32,
        (cy + hh - inset).floor().min(bh as f32) as i32,
    );

    for y in 0..bh {
        let py = y as f32 + 0.5;
        let qy = (py - cy).abs() - ey;
        let oy = qy.max(0.0);
        let row = unsafe { bits.add((y * bw) as usize) };
        let hollow = hole_x.0 < hole_x.1 && y >= hole_y.0 && y < hole_y.1;
        let (left, right) = if hollow {
            (0..hole_x.0, hole_x.1..bw)
        } else {
            (0..bw, bw..bw)
        };
        for x in left.chain(right) {
            let px = x as f32 + 0.5;
            let qx = (px - cx).abs() - ex;
            let ox = qx.max(0.0);
            // Signed distance to the window's rounded edge: negative inside. The interior
            // (the bulk of a large window) needs no square root: both offsets are zero there.
            let d = if ox == 0.0 && oy == 0.0 {
                qx.max(qy).min(0.0) - rad
            } else {
                (ox * ox + oy * oy).sqrt() + qx.max(qy).min(0.0) - rad
            };

            let (alpha, color) = if d < -inner {
                (0.0, c1)
            } else if d < -core {
                let k = (1.0 - -d / (inner + core * 0.5)).clamp(0.0, 1.0);
                (120.0 * k / 255.0, inner_color)
            } else if d <= core {
                let t = ((px * dx + py * dy) - lo) / span;
                (1.0, mix(c1, c2, t))
            } else if d <= glow {
                let k = (1.0 - d / glow).clamp(0.0, 1.0);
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
// Click marks (Skydive style)
//
// A `C x y kind` feed line asks for a ripple at a screen point. The ripple is drawn into the
// halo's own bitmap, which covers the whole target window plus its glow, so a click inside the
// viewed window is always on the surface; points outside that bitmap are simply not drawn.

#[derive(Clone, Copy)]
struct Ripple {
    x: i32,
    y: i32,
    at: Instant,
}

/// (radius in px, alpha 0..1) for a ripple of this age, or None once it has faded.
/// Reduced motion gets one fixed ring instead of an expanding one.
fn ripple_shape(age: Duration, motion: bool, scale: f32) -> Option<(f32, f32)> {
    let scale = scale.max(0.5);
    let millis = age.as_millis() as f32;
    if motion {
        if millis >= 600.0 {
            return None;
        }
        let p = millis / 600.0;
        Some(((6.0 + 26.0 * p) * scale, (1.0 - p) * 0.9))
    } else if millis >= 400.0 {
        None
    } else {
        Some((14.0 * scale, 0.9))
    }
}

/// A rectangle of the halo bitmap; right and bottom are exclusive.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Area {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl Area {
    fn overlaps(&self, other: &Area) -> bool {
        self.left < other.right
            && other.left < self.right
            && self.top < other.bottom
            && other.top < self.bottom
    }

    fn union(&self, other: &Area) -> Area {
        Area {
            left: self.left.min(other.left),
            top: self.top.min(other.top),
            right: self.right.max(other.right),
            bottom: self.bottom.max(other.bottom),
        }
    }
}

/// Joins overlapping areas, so a pixel is uploaded once.
fn merge_areas(areas: impl IntoIterator<Item = Area>) -> Vec<Area> {
    let mut merged: Vec<Area> = Vec::new();
    for mut area in areas {
        while let Some(at) = merged.iter().position(|other| other.overlaps(&area)) {
            area = area.union(&merged.swap_remove(at));
        }
        merged.push(area);
    }
    merged
}

/// The halo's pixels from under one ripple, to put back before the next frame draws it again.
struct Stamp {
    area: Area,
    under: Vec<u32>,
}

/// How the ripples of one frame are drawn: where the bitmap sits on screen and with what look.
#[derive(Clone, Copy)]
struct Marks {
    origin: (i32, i32),
    scale: f32,
    motion: bool,
    color: Rgb,
    now: Instant,
}

impl Marks {
    fn thickness(&self) -> f32 {
        (2.0 * self.scale.max(0.5)).max(1.0)
    }

    /// The part of the bitmap this ripple touches now, or None when it faded or lies outside.
    fn area(&self, ripple: &Ripple, bw: i32, bh: i32) -> Option<Area> {
        let (radius, _) =
            ripple_shape(self.now.duration_since(ripple.at), self.motion, self.scale)?;
        let cx = (ripple.x - self.origin.0) as f32;
        let cy = (ripple.y - self.origin.1) as f32;
        let reach = radius + self.thickness() + 1.0;
        let area = Area {
            left: ((cx - reach).floor() as i32).max(0),
            top: ((cy - reach).floor() as i32).max(0),
            right: ((cx + reach).ceil() as i32 + 1).min(bw),
            bottom: ((cy + reach).ceil() as i32 + 1).min(bh),
        };
        (area.left < area.right && area.top < area.bottom).then_some(area)
    }
}

/// Draws the ripples over the halo and returns the pixels they covered.
fn stamp_ripples(bits: *mut u32, bw: i32, bh: i32, ripples: &[Ripple], marks: Marks) -> Vec<Stamp> {
    // Every copy is taken before anything is drawn, so overlapping ripples each keep clean pixels.
    let drawn: Vec<(&Ripple, Area)> = ripples
        .iter()
        .filter_map(|ripple| marks.area(ripple, bw, bh).map(|area| (ripple, area)))
        .collect();
    let stamps = drawn
        .iter()
        .map(|(_, area)| {
            let width = (area.right - area.left) as usize;
            let mut under = Vec::with_capacity(width * (area.bottom - area.top) as usize);
            for y in area.top..area.bottom {
                let row = unsafe { bits.add(y as usize * bw as usize + area.left as usize) };
                under.extend_from_slice(unsafe { std::slice::from_raw_parts(row, width) });
            }
            Stamp { area: *area, under }
        })
        .collect();
    for (ripple, area) in drawn {
        paint_ripple(bits, bw, ripple, area, marks);
    }
    stamps
}

/// Puts back what the ripples covered and says which parts of the bitmap changed.
fn unstamp(bits: *mut u32, bw: i32, stamps: &mut Vec<Stamp>) -> Vec<Area> {
    stamps
        .drain(..)
        .map(|stamp| {
            let area = stamp.area;
            let width = (area.right - area.left) as usize;
            for (line, y) in stamp.under.chunks_exact(width).zip(area.top..area.bottom) {
                let row = unsafe { bits.add(y as usize * bw as usize + area.left as usize) };
                unsafe { std::ptr::copy_nonoverlapping(line.as_ptr(), row, width) };
            }
            area
        })
        .collect()
}

fn paint_ripple(bits: *mut u32, bw: i32, ripple: &Ripple, area: Area, marks: Marks) {
    let Some((radius, alpha)) = ripple_shape(
        marks.now.duration_since(ripple.at),
        marks.motion,
        marks.scale,
    ) else {
        return;
    };
    let color = marks.color;
    let cx = (ripple.x - marks.origin.0) as f32;
    let cy = (ripple.y - marks.origin.1) as f32;
    let band = marks.thickness() * 0.5 + 0.5;
    for y in area.top..area.bottom {
        let dy = y as f32 + 0.5 - cy;
        let row = unsafe { bits.add(y as usize * bw as usize) };
        for x in area.left..area.right {
            let dx = x as f32 + 0.5 - cx;
            let off = (dx.hypot(dy) - radius).abs();
            if off > band {
                continue;
            }
            let a = alpha * (1.0 - off / band).clamp(0.0, 1.0);
            if a <= 0.0 {
                continue;
            }
            // Source-over onto the halo pixel (both premultiplied BGRA).
            let dst = unsafe { row.add(x as usize).read() };
            let keep = 1.0 - a;
            let channel = |value: u8, shift: u32| {
                let back = ((dst >> shift) & 0xff) as f32;
                ((value as f32 * a + back * keep).round().clamp(0.0, 255.0)) as u32
            };
            let new_alpha =
                ((a * 255.0 + ((dst >> 24) & 0xff) as f32 * keep).round()).clamp(0.0, 255.0) as u32;
            unsafe {
                row.add(x as usize).write(
                    (new_alpha << 24)
                        | (channel(color.r, 16) << 16)
                        | (channel(color.g, 8) << 8)
                        | channel(color.b, 0),
                );
            }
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
            let glow = (GLOW_OUT * scale).round() as i32;
            let x0 = (bw - pw) / 2;
            let y0 = glow + (8.0 * scale).round() as i32;
            if x0 < glow + (8.0 * scale).round() as i32 || y0 + ph > bh {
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
    /// `control.txt` next to the `--feed` file: where the Esc/mouse hooks append STOP/PAUSE.
    control_path: Option<String>,
    /// Esc-twice-to-stop hook (off with `--no-esc-stop` or `CUA_HALO_ESC_STOP=0`).
    esc_stop: bool,
    /// Real-mouse-move PAUSE hook. Off unless `CUA_HALO_YIELD=1` or the proxy asks for it (`Y`).
    yield_enabled: bool,
    /// `CUA_HALO_YIELD=0`: off even when the proxy asks.
    yield_refused: bool,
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
    bits: *mut u32,
    bmp_w: i32,
    bmp_h: i32,
    maximized: bool,
    uploaded: bool,
    last_alpha: u8,
    last_pos: (i32, i32),
    last_rect: ffi::RECT,
    proc_names: HashMap<u32, String>,
    // Click ripples waiting to fade, drawn into the halo bitmap while they live.
    ripples: Vec<Ripple>,
    stamps: Vec<Stamp>,
    // The hooks that report the target window's moves, limited to its process.
    win_hooks: Vec<ffi::HWINEVENTHOOK>,
    // The scaled glow (px) and scale the current bitmap was rendered with.
    glow: i32,
    scale: f32,
    // Z-order cache for place_above: the `after` HWND last handed to SetWindowPos.
    last_z_after: isize,
    z_placed: bool,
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
            bits: std::ptr::null_mut(),
            bmp_w: 0,
            bmp_h: 0,
            maximized: false,
            uploaded: false,
            last_alpha: 255,
            last_pos: (i32::MIN, i32::MIN),
            last_rect: ffi::RECT::default(),
            proc_names: HashMap::new(),
            ripples: Vec::new(),
            stamps: Vec::new(),
            win_hooks: Vec::new(),
            glow: GLOW_OUT as i32,
            scale: 1.0,
            last_z_after: 0,
            z_placed: false,
        };
        overlay.log(&format!(
            "started: dpi-awareness={} dpi={} motion={}",
            aware,
            unsafe { ffi::GetDpiForWindow(hwnd) },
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

    /// Follows another window (0 for none). Its moves arrive as events instead of being guessed at
    /// 30 fps: the callback only sets a flag and the loop re-places the halo on its next frame.
    fn follow(&mut self, hwnd: isize) {
        if hwnd == self.resolved {
            return;
        }
        self.resolved = hwnd;
        self.z_placed = false;
        RESOLVED_HWND.store(hwnd, Ordering::Relaxed);
        for hook in self.win_hooks.drain(..) {
            unsafe { ffi::UnhookWinEvent(hook) };
        }
        if hwnd == 0 {
            return;
        }
        let mut pid = 0u32;
        unsafe { ffi::GetWindowThreadProcessId(hwnd as ffi::HWND, &mut pid) };
        if pid == 0 {
            return;
        }
        for (first, last) in [
            (ffi::EVENT_OBJECT_SHOW, ffi::EVENT_OBJECT_HIDE),
            (
                ffi::EVENT_OBJECT_LOCATIONCHANGE,
                ffi::EVENT_OBJECT_LOCATIONCHANGE,
            ),
        ] {
            let hook = unsafe {
                ffi::SetWinEventHook(
                    first,
                    last,
                    std::ptr::null_mut(),
                    Some(window_event),
                    pid,
                    0,
                    ffi::WINEVENT_OUTOFCONTEXT | ffi::WINEVENT_SKIPOWNPROCESS,
                )
            };
            if !hook.is_null() {
                self.win_hooks.push(hook);
            }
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
                // The plugin and the proxy both repeat the target of every call; only a new one
                // moves the halo.
                if self.target.as_ref() != Some(&target) {
                    self.target = (!target.is_empty()).then_some(target);
                    self.follow(0);
                    self.last_resolve = None;
                    self.proc_names.clear();
                }
                self.touch();
            }
            "A" => self.touch(),
            "C" => {
                // `C <screenX> <screenY> <kind>`: a click ripple (Skydive style).
                let kind = fields.get(3).copied().unwrap_or("");
                let x = fields.get(1).and_then(|v| v.trim().parse::<i32>().ok());
                let y = fields.get(2).and_then(|v| v.trim().parse::<i32>().ok());
                if let (Some(x), Some(y)) = (x, y) {
                    if [
                        "click", "double", "right", "type", "hover", "scroll", "drag",
                    ]
                    .contains(&kind)
                    {
                        if self.ripples.len() >= 16 {
                            self.ripples.remove(0);
                        }
                        self.ripples.push(Ripple {
                            x,
                            y,
                            at: Instant::now(),
                        });
                        self.touch();
                    }
                }
            }
            "H" => {
                self.target = None;
                self.follow(0);
                self.ripples.clear();
                self.last_activity = None;
            }
            "Y" => self.cfg.yield_enabled = !self.cfg.yield_refused,
            _ => {}
        }
    }

    fn touch(&mut self) {
        let now = Instant::now();
        self.last_activity = Some(now);
        self.last_pulse = now;
    }

    /// One frame: resolve the target, decide visibility, paint or move. Returns how long the
    /// caller may sleep before the next one, or None while nothing changes until a command comes.
    fn tick(&mut self) -> Option<Duration> {
        let now = Instant::now();
        let idle = Duration::from_millis(self.cfg.idle_ms);
        let idle_ms = self.cfg.idle_ms as f32;
        let active = match self.last_activity {
            Some(at) => now.duration_since(at) < idle,
            None => false,
        };

        // Fade click ripples out on the same clock the painter uses for them.
        let motion = self.cfg.motion;
        self.ripples
            .retain(|r| ripple_shape(now.duration_since(r.at), motion, 1.0).is_some());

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
                let resolved = self.resolve();
                self.follow(resolved);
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
                if !active {
                    // The idle fade is a goodbye, not a pause: forget the target, so a bare
                    // activity line never resurrects it. The next `T` brings the halo back.
                    if self.target.take().is_some() {
                        say("idle");
                    }
                    self.follow(0);
                    self.ripples.clear();
                    return None;
                }
                // The target is minimised, cloaked or not there yet: look again shortly.
                return Some(Duration::from_millis(120));
            }
            Phase::Shown { alpha } => alpha,
        };

        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 {
            return Some(Duration::from_millis(120));
        }

        let maximized = is_zoomed(self.resolved);
        let scale = dpi_scale(self.resolved);
        let glow = (GLOW_OUT * scale).round() as i32;
        let mut fresh = false;
        if w + 2 * glow != self.bmp_w
            || h + 2 * glow != self.bmp_h
            || maximized != self.maximized
            || (scale - self.scale).abs() > 0.01
        {
            self.render(w, h, maximized, scale);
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
            x: rect.left - self.glow,
            y: rect.top - self.glow,
        };
        let dirty = self.draw_ripples((dst.x, dst.y), now);
        if fresh && !self.bits.is_null() {
            if let Some(path) = self.cfg.dump.take() {
                dump_bitmap(self.bits, self.bmp_w, self.bmp_h, &path);
            }
        }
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
            } else if !dirty.is_empty() {
                let ok = self.upload(&dst, &blend, &dirty);
                // A host that refuses a partial update gets the whole bitmap next frame.
                self.uploaded = ok;
                ok as i32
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
            say("shown");
        }

        Some(Duration::from_millis(if self.cfg.motion {
            33
        } else {
            120
        }))
    }

    /// Redraws the click ripples over the finished halo and returns the parts that changed, the
    /// last frame's among them, so a ripple that ended leaves nothing behind.
    fn draw_ripples(&mut self, origin: (i32, i32), now: Instant) -> Vec<Area> {
        if self.bits.is_null() || (self.ripples.is_empty() && self.stamps.is_empty()) {
            return Vec::new();
        }
        let marks = Marks {
            origin,
            scale: self.scale,
            motion: self.cfg.motion,
            color: mix(self.cfg.color, self.cfg.color2, 0.5),
            now,
        };
        // A fixed ring (reduced motion) that has not moved is already on screen.
        if !marks.motion
            && self.ripples.len() == self.stamps.len()
            && self
                .ripples
                .iter()
                .zip(&self.stamps)
                .all(|(r, s)| marks.area(r, self.bmp_w, self.bmp_h) == Some(s.area))
        {
            return Vec::new();
        }
        let before = unstamp(self.bits, self.bmp_w, &mut self.stamps);
        self.stamps = stamp_ripples(self.bits, self.bmp_w, self.bmp_h, &self.ripples, marks);
        merge_areas(before.into_iter().chain(self.stamps.iter().map(|s| s.area)))
    }

    /// Sends only `dirty` to the screen.
    fn upload(&self, dst: &ffi::POINT, blend: &ffi::BLENDFUNCTION, dirty: &[Area]) -> bool {
        let size = ffi::SIZE {
            cx: self.bmp_w,
            cy: self.bmp_h,
        };
        let src = ffi::POINT::default();
        dirty.iter().all(|area| {
            let rect = ffi::RECT {
                left: area.left,
                top: area.top,
                right: area.right,
                bottom: area.bottom,
            };
            let info = ffi::UPDATELAYEREDWINDOWINFO {
                cb_size: std::mem::size_of::<ffi::UPDATELAYEREDWINDOWINFO>() as u32,
                hdc_dst: std::ptr::null_mut(),
                dst,
                size: &size,
                hdc_src: self.mem_dc,
                src: &src,
                key: 0,
                blend,
                flags: ffi::ULW_ALPHA,
                dirty: &rect,
            };
            unsafe { ffi::UpdateLayeredWindowIndirect(self.hwnd, &info) != 0 }
        })
    }

    fn render(&mut self, w: i32, h: i32, maximized: bool, scale: f32) {
        self.free_bitmap();
        self.uploaded = false;
        self.maximized = maximized;
        self.scale = scale;
        self.glow = (GLOW_OUT * scale).round() as i32;
        self.bmp_w = w + 2 * self.glow;
        self.bmp_h = h + 2 * self.glow;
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
            self.bits = bits as *mut u32;
            paint(
                bits as *mut u32,
                self.bmp_w,
                self.bmp_h,
                Frame {
                    width: w,
                    height: h,
                    maximized,
                    scale,
                },
                self.cfg.color,
                self.cfg.color2,
            );
            if let Some(text) = self.cfg.label.as_deref() {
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
        self.bits = std::ptr::null_mut();
        self.stamps.clear();
        self.bmp_w = 0;
        self.bmp_h = 0;
    }

    /// Keeps the halo directly above its window in z-order, so windows that cover the
    /// target also cover the halo (the original's `PlaceAbove`). The last `after` handed to
    /// SetWindowPos is remembered, so a steady frame does not re-place the window every tick.
    fn place_above(&mut self) {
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
                self.last_z_after = prev as isize;
                self.z_placed = true;
                return;
            }
            let after = if topmost {
                (-1isize) as ffi::HWND
            } else {
                prev
            };
            if self.z_placed && self.last_z_after == after as isize {
                return;
            }
            ffi::SetWindowPos(self.hwnd, after, 0, 0, 0, 0, flags);
            self.last_z_after = after as isize;
            self.z_placed = true;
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

/// The target window the overlay currently follows (0 when none). The window hooks report every
/// window of its process; only this one's events may hurry the loop.
static RESOLVED_HWND: AtomicIsize = AtomicIsize::new(0);

unsafe extern "system" fn window_event(
    hwnd: ffi::HWND,
    _event: u32,
    object: i32,
    _child: i32,
    _thread: u32,
    _time: u32,
) {
    let resolved = RESOLVED_HWND.load(Ordering::Relaxed);
    if resolved != 0 && hwnd as isize == resolved && object == ffi::OBJID_WINDOW {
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

/// The event the main loop sleeps on (0 before main creates it).
static WAKE: AtomicIsize = AtomicIsize::new(0);

fn wake() {
    let event = WAKE.load(Ordering::Relaxed);
    if event != 0 {
        unsafe { ffi::SetEvent(event as ffi::HANDLE) };
    }
}

/// Hands one line to the main loop and wakes it. False once the loop is gone.
fn post(tx: &mpsc::Sender<String>, line: String) -> bool {
    let sent = tx.send(line).is_ok();
    wake();
    sent
}

/// Tells the plugin what became of the halo. Nobody has to be listening.
fn say(word: &str) {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{word}");
    let _ = out.flush();
}

/// Sleeps until a frame is due, a command arrives or a window message does.
struct Pacer {
    wake: ffi::HANDLE,
    /// The system tick is 15.6 ms, too coarse for a steady 33 ms frame. Null on a Windows without
    /// high-resolution timers, where the wait falls back to that tick.
    timer: ffi::HANDLE,
}

impl Pacer {
    fn new() -> Pacer {
        unsafe {
            let wake = ffi::CreateEventW(std::ptr::null(), 0, 0, std::ptr::null());
            WAKE.store(wake as isize, Ordering::Relaxed);
            Pacer {
                wake,
                timer: ffi::CreateWaitableTimerExW(
                    std::ptr::null(),
                    std::ptr::null(),
                    ffi::CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                    ffi::TIMER_ALL_ACCESS,
                ),
            }
        }
    }

    fn wait(&self, due: Option<Instant>) {
        let handles = [self.wake, self.timer];
        let mut count = 1;
        let mut millis = ffi::INFINITE;
        if let Some(due) = due {
            let left = due.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return;
            }
            // Negative: relative, in units of 100 ns.
            let ticks = -((left.as_nanos() / 100).max(1) as i64);
            let armed = !self.timer.is_null()
                && unsafe {
                    ffi::SetWaitableTimer(
                        self.timer,
                        &ticks,
                        0,
                        std::ptr::null(),
                        std::ptr::null(),
                        0,
                    )
                } != 0;
            if armed {
                count = 2;
            } else {
                millis = left.as_millis().max(1) as u32;
            }
        }
        unsafe {
            ffi::MsgWaitForMultipleObjectsEx(
                count,
                handles.as_ptr(),
                millis,
                ffi::QS_ALLINPUT,
                ffi::MWMO_INPUTAVAILABLE,
            );
        }
    }
}

/// Waits for changes to the files of one folder.
struct FolderWatch(ffi::HANDLE);

impl FolderWatch {
    fn new(file: &str) -> FolderWatch {
        let folder = std::path::Path::new(file)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| ".".to_string());
        FolderWatch(unsafe {
            ffi::FindFirstChangeNotificationW(
                wide(&folder).as_ptr(),
                0,
                ffi::FILE_NOTIFY_CHANGE_FILE_NAME
                    | ffi::FILE_NOTIFY_CHANGE_SIZE
                    | ffi::FILE_NOTIFY_CHANGE_LAST_WRITE,
            )
        })
    }

    /// Returns after a change. A folder that cannot be watched is read every 80 ms instead.
    fn wait(&mut self) {
        if self.0 as isize == ffi::INVALID_HANDLE_VALUE || self.0.is_null() {
            std::thread::sleep(Duration::from_millis(80));
            return;
        }
        unsafe {
            // Armed again before the caller reads, so a write during that read is not missed.
            if ffi::WaitForSingleObject(self.0, ffi::INFINITE) != 0
                || ffi::FindNextChangeNotification(self.0) == 0
            {
                ffi::FindCloseChangeNotification(self.0);
                self.0 = std::ptr::null_mut();
            }
        }
    }
}

/// Drains every complete line from `buffer`, leaving any partial tail (including half a
/// multi-byte character, whose bytes never contain '\n') buffered for the next chunk. The feed
/// never quits the sidecar, so empty lines and "Q" are dropped here.
fn pop_lines(buffer: &mut Vec<u8>) -> Vec<String> {
    let mut lines = Vec::new();
    while let Some(at) = buffer.iter().position(|b| *b == b'\n') {
        let raw: Vec<u8> = buffer.drain(..=at).collect();
        let text = String::from_utf8_lossy(&raw);
        let text = text.trim_start_matches(['\u{feff}', '\u{fffe}']).trim_end();
        if !text.is_empty() && text != "Q" {
            lines.push(text.to_string());
        }
    }
    lines
}

/// The last state line (`T`/`H`) in `text`. When `truncated_head` is set the first segment is
/// the middle of a line (the 8 KiB replay window started mid-line) and is skipped.
fn last_state_line(text: &str, truncated_head: bool) -> Option<String> {
    let mut found: Option<String> = None;
    for (index, raw) in text.split('\n').enumerate() {
        if truncated_head && index == 0 {
            continue;
        }
        let line = raw.trim_start_matches(['\u{feff}', '\u{fffe}']).trim_end();
        if line == "H" || line == "T" || line.starts_with("T\t") {
            found = Some(line.to_string());
        }
    }
    found
}

/// A feed modified moments ago may hold a `T` written while this sidecar was still starting;
/// an older one is stale history and must not resurrect a target.
fn should_replay(len: u64, age: Option<Duration>) -> bool {
    len > 0 && age.is_some_and(|a| a < Duration::from_secs(2))
}

/// The last `T`/`H` line of a freshly modified feed file, if there is one to replay.
fn recent_state_line(path: &str) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let meta = std::fs::metadata(path).ok()?;
    let age = meta.modified().ok().and_then(|t| t.elapsed().ok());
    if !should_replay(meta.len(), age) {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let start = meta.len().saturating_sub(8192);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    last_state_line(&String::from_utf8_lossy(&buf), start > 0)
}

/// `--feed <file>`: a second command source. The MCP proxy sees the real `tools/call` arguments,
/// including the ones an agent builds in code, and appends `T`/`A`/`H`/`C` lines here. A shorter
/// file means it was truncated (the proxy bounds it at 512 KiB) and reading restarts at 0. At
/// startup the last state line of a just-modified feed is replayed once, closing the race where
/// the proxy's `T` lands while this process is still coming up.
fn tail_feed(tx: mpsc::Sender<String>, path: String) {
    use std::io::{Read, Seek, SeekFrom};
    std::thread::spawn(move || {
        let mut watch = FolderWatch::new(&path);
        let replay = recent_state_line(&path);
        let mut offset = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if let Some(line) = replay {
            if !post(&tx, line) {
                return;
            }
        }
        let mut pending: Vec<u8> = Vec::new();
        loop {
            watch.wait();
            let Ok(len) = std::fs::metadata(&path).map(|m| m.len()) else {
                continue;
            };
            if len < offset {
                offset = 0;
                pending.clear();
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
            pending.extend_from_slice(&chunk);
            for line in pop_lines(&mut pending) {
                if !post(&tx, line) {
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
                    if !post(&tx, text.to_string()) {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        post(&tx, "Q".to_string());
    });
    rx
}

// ---------------------------------------------------------------------------------------------
// Skydive hooks: Esc twice stops, real mouse movement pauses
//
// A WH_KEYBOARD_LL / WH_MOUSE_LL pair on its own thread with a message loop, installed only while
// the halo is on screen: every key and mouse event of the system waits for them. Injected events
// (the agent's own synthetic input) are ignored. STOP asks the main loop to hide; PAUSE only tells
// the proxy to wait a beat. The callbacks never touch the disk: another thread writes the lines.

/// True while the halo is drawn over a target; the hooks stay silent otherwise.
static HALO_VISIBLE: AtomicBool = AtomicBool::new(false);
/// Set by the keyboard hook on a double Esc; consumed by the main loop, which hides the halo.
static ESC_STOP_REQUESTED: AtomicBool = AtomicBool::new(false);
/// Where the hooks hand their lines over, set once by `start_control`.
static CONTROL: OnceLock<mpsc::Sender<(&'static str, u128)>> = OnceLock::new();

/// Which hooks should be installed, sent to the hook thread as the message's wparam.
const WM_HOOKS: u32 = ffi::WM_APP + 1;
const HOOK_ESC: usize = 1;
const HOOK_MOUSE: usize = 2;

/// The proxy reads recent lines only; past this size the file keeps its last ones.
const CONTROL_LIMIT: u64 = 8 * 1024;
const CONTROL_LINES: usize = 32;

thread_local! {
    // Only the hook thread runs the callbacks.
    static ESC: RefCell<EscKey> = const { RefCell::new(EscKey { held: false, last: 0 }) };
    static LAST_PAUSE: RefCell<u64> = const { RefCell::new(0) };
}

fn unix_ms_now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn control_line(kind: &str, unix_ms: u128) -> String {
    format!("{kind}\t{unix_ms}")
}

fn append_control(path: &str, line: &str) {
    use std::io::Write;
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    else {
        return;
    };
    let _ = writeln!(file, "{line}");
    let long = file.metadata().is_ok_and(|m| m.len() > CONTROL_LIMIT);
    drop(file);
    if !long {
        return;
    }
    // Swapped in whole, so the proxy never reads half a file.
    if let Ok(text) = std::fs::read_to_string(path) {
        let next = format!("{path}.new");
        if std::fs::write(&next, last_lines(&text, CONTROL_LINES)).is_ok()
            && std::fs::rename(&next, path).is_err()
        {
            let _ = std::fs::remove_file(&next);
        }
    }
}

fn last_lines(text: &str, count: usize) -> String {
    let lines: Vec<&str> = text.lines().filter(|l| !l.is_empty()).collect();
    let mut out = lines[lines.len().saturating_sub(count)..].join("\n");
    out.push('\n');
    out
}

/// Starts the thread that writes the hooks' lines to `path`.
fn start_control(path: String) {
    let (tx, rx) = mpsc::channel::<(&'static str, u128)>();
    if CONTROL.set(tx).is_ok() {
        std::thread::spawn(move || {
            for (kind, at) in rx {
                append_control(&path, &control_line(kind, at));
            }
        });
    }
}

fn record(kind: &'static str) {
    if let Some(tx) = CONTROL.get() {
        let _ = tx.send((kind, unix_ms_now()));
    }
}

/// The Esc key as the hook sees it.
struct EscKey {
    held: bool,
    /// Tick of the last real press (0 = none).
    last: u64,
}

impl EscKey {
    /// True on the second real press less than a second after the first. A held key repeats its
    /// key-down, so a press only counts once the key has come up.
    fn event(&mut self, down: bool, now: u64) -> bool {
        if !down {
            self.held = false;
            return false;
        }
        if std::mem::replace(&mut self.held, true) {
            return false;
        }
        let double = esc_is_double(self.last, now);
        self.last = if double { 0 } else { now };
        double
    }
}

/// Two presses less than a second apart (monotonic tick stamps).
fn esc_is_double(previous: u64, now: u64) -> bool {
    previous != 0 && now >= previous && now - previous < 1000
}

/// PAUSE lines are written at most once every 250 ms while the user keeps moving the mouse.
fn pause_due(last: u64, now: u64) -> bool {
    last == 0 || (now >= last && now - last >= 250)
}

unsafe extern "system" fn keyboard_hook(
    code: i32,
    wparam: ffi::WPARAM,
    lparam: ffi::LPARAM,
) -> ffi::LRESULT {
    if code == ffi::HC_ACTION {
        let info = &*(lparam as *const ffi::KBDLLHOOKSTRUCT);
        let down = match wparam as u32 {
            ffi::WM_KEYDOWN | ffi::WM_SYSKEYDOWN => Some(true),
            ffi::WM_KEYUP | ffi::WM_SYSKEYUP => Some(false),
            _ => None,
        };
        if let Some(down) =
            down.filter(|_| info.flags & ffi::LLKHF_INJECTED == 0 && info.vk_code == ffi::VK_ESCAPE)
        {
            let now = ffi::GetTickCount64();
            if ESC.with_borrow_mut(|esc| esc.event(down, now))
                && HALO_VISIBLE.swap(false, Ordering::Relaxed)
            {
                record("STOP");
                ESC_STOP_REQUESTED.store(true, Ordering::Relaxed);
                wake();
            }
        }
    }
    ffi::CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

unsafe extern "system" fn mouse_hook(
    code: i32,
    wparam: ffi::WPARAM,
    lparam: ffi::LPARAM,
) -> ffi::LRESULT {
    if code == ffi::HC_ACTION
        && wparam as u32 == ffi::WM_MOUSEMOVE
        && HALO_VISIBLE.load(Ordering::Relaxed)
    {
        let info = &*(lparam as *const ffi::MSLLHOOKSTRUCT);
        if info.flags & ffi::LLMHF_INJECTED == 0 {
            let now = ffi::GetTickCount64();
            LAST_PAUSE.with_borrow_mut(|last| {
                if pause_due(*last, now) {
                    *last = now;
                    record("PAUSE");
                }
            });
        }
    }
    ffi::CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

/// Installs and removes the hooks on the thread that runs them.
fn hook_thread(ready: mpsc::Sender<u32>) {
    unsafe {
        let mut message: ffi::MSG = std::mem::zeroed();
        // The first look creates this thread's message queue, so nothing posted to it is lost.
        ffi::PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, 0);
        if ready.send(ffi::GetCurrentThreadId()).is_err() {
            return;
        }
        let module = ffi::GetModuleHandleW(std::ptr::null());
        let mut keyboard: ffi::HHOOK = std::ptr::null_mut();
        let mut mouse: ffi::HHOOK = std::ptr::null_mut();
        // Low-level hooks are dispatched by this thread's message loop; the process exit on
        // quit takes the thread and its hooks with it.
        while ffi::GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
            if message.message == WM_HOOKS {
                if keyboard.is_null() && message.wparam & HOOK_ESC != 0 {
                    ESC.replace(EscKey {
                        held: false,
                        last: 0,
                    });
                }
                set_hook(
                    &mut keyboard,
                    message.wparam & HOOK_ESC != 0,
                    ffi::WH_KEYBOARD_LL,
                    keyboard_hook,
                    module,
                );
                set_hook(
                    &mut mouse,
                    message.wparam & HOOK_MOUSE != 0,
                    ffi::WH_MOUSE_LL,
                    mouse_hook,
                    module,
                );
                continue;
            }
            ffi::TranslateMessage(&message);
            ffi::DispatchMessageW(&message);
        }
    }
}

unsafe fn set_hook(
    hook: &mut ffi::HHOOK,
    wanted: bool,
    id: i32,
    callback: ffi::HOOKPROC,
    module: ffi::HINSTANCE,
) {
    if wanted && hook.is_null() {
        *hook = ffi::SetWindowsHookExW(id, Some(callback), module, 0);
    } else if !wanted && !hook.is_null() {
        ffi::UnhookWindowsHookEx(*hook);
        *hook = std::ptr::null_mut();
    }
}

/// Which hooks the halo needs right now.
fn wanted_hooks(visible: bool, esc_stop: bool, yield_enabled: bool) -> usize {
    if !visible {
        return 0;
    }
    (if esc_stop { HOOK_ESC } else { 0 }) | (if yield_enabled { HOOK_MOUSE } else { 0 })
}

/// The main loop's side of the hook thread, which starts with the first hook.
#[derive(Default)]
struct Hooks {
    thread: u32,
    installed: usize,
}

impl Hooks {
    fn set(&mut self, wanted: usize) {
        if wanted == self.installed {
            return;
        }
        if self.thread == 0 {
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || hook_thread(tx));
            self.thread = rx.recv().unwrap_or(0);
        }
        if unsafe { ffi::PostThreadMessageW(self.thread, WM_HOOKS, wanted, 0) } != 0 {
            self.installed = wanted;
        }
    }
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
    let esc_stop = !args.iter().any(|a| a == "--no-esc-stop")
        && !env("CUA_HALO_ESC_STOP").is_some_and(|v| v.trim() == "0");
    let yield_mode = env("CUA_HALO_YIELD").unwrap_or_default();

    Config {
        idle_ms,
        color,
        color2,
        capture,
        motion,
        log,
        label,
        dump,
        // Filled in by main() from the --feed path: same folder, named control.txt.
        control_path: None,
        esc_stop,
        yield_enabled: yield_mode.trim() == "1",
        yield_refused: yield_mode.trim() == "0",
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let feed_path = arg_value(&args, "--feed");
    let pacer = Pacer::new();
    let commands = read_commands(feed_path.clone());
    let mut cfg = config();
    cfg.control_path = feed_path.as_deref().and_then(|path| {
        std::path::Path::new(path)
            .parent()
            .map(|dir| dir.join("control.txt").to_string_lossy().into_owned())
    });
    let controlled = cfg.control_path.clone().map(start_control).is_some();
    let Some(mut overlay) = Overlay::new(cfg) else {
        return;
    };
    overlay.log("started");
    let mut hooks = Hooks::default();
    let mut last_frame: Option<Instant> = None;
    let mut due: Option<Instant> = None;

    loop {
        let mut changed = false;
        loop {
            match commands.try_recv() {
                Ok(command) => {
                    if command.trim() == "Q" {
                        overlay.log("quit");
                        overlay.free_bitmap();
                        return;
                    }
                    overlay.command(&command);
                    changed = true;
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

        if ESC_STOP_REQUESTED.swap(false, Ordering::Relaxed) {
            // Esc twice: the hook already told the proxy (STOP); hide here as well.
            overlay.command("H");
            say("stopped");
            changed = true;
        }
        changed |= MOVED.swap(false, Ordering::Relaxed);

        let now = Instant::now();
        if changed {
            // Draw at once, but keep 16 ms between frames so a burst of events cannot spin the loop.
            let soonest = last_frame.map_or(now, |at| at + Duration::from_millis(16));
            due = Some(due.map_or(soonest, |at| at.min(soonest)));
        }
        if due.is_some_and(|at| at <= now) {
            let wait = overlay.tick();
            let done = Instant::now();
            last_frame = Some(done);
            due = wait.map(|wait| done + wait);
            let visible = matches!(overlay.phase, Phase::Shown { .. }) && overlay.target.is_some();
            HALO_VISIBLE.store(visible, Ordering::Relaxed);
            if controlled {
                hooks.set(wanted_hooks(
                    visible,
                    overlay.cfg.esc_stop,
                    overlay.cfg.yield_enabled,
                ));
            }
        }
        pacer.wait(due);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_parse_trims_and_lowercases() {
        let target = Target::parse(&["T", " 42 ", "7", " Notepad ", " Untitled\t"]);
        assert_eq!(target.hwnd, 42);
        assert_eq!(target.pid, 7);
        assert_eq!(target.app, "notepad");
        assert_eq!(target.window, "untitled");
        assert!(!target.is_empty());
        assert!(Target::parse(&["T"]).is_empty());
        assert!(Target::parse(&["T", "x", "y"]).is_empty());
    }

    #[test]
    fn advance_transitions() {
        // Still (reduced motion): appears at the fixed strength in one step.
        let (phase, transition) = advance(Phase::Hidden, 1.0, false);
        assert!(matches!(transition, Some(Transition::Show)));
        assert!(matches!(phase, Phase::Shown { alpha } if (alpha - 0.9).abs() < 0.001));
        // Still fading out: an almost-gone halo hides at once.
        let (phase, transition) = advance(Phase::Shown { alpha: 0.01 }, 0.0, false);
        assert!(matches!(phase, Phase::Hidden));
        assert!(matches!(transition, Some(Transition::Hide)));
        // Hidden stays hidden at goal 0, with no transition to announce.
        let (phase, transition) = advance(Phase::Hidden, 0.0, true);
        assert!(matches!(phase, Phase::Hidden));
        assert!(transition.is_none());
        // Motion ramps: a fresh halo rises but is not there in one step.
        let (phase, transition) = advance(Phase::Hidden, 1.0, true);
        assert!(matches!(transition, Some(Transition::Show)));
        assert!(matches!(phase, Phase::Shown { alpha } if alpha > 0.4 && alpha < 0.5));
    }

    #[test]
    fn pop_lines_keeps_split_utf8_and_drops_q() {
        let mut buffer: Vec<u8> = Vec::new();
        buffer.extend_from_slice(b"T\t1\t2\tCaf");
        buffer.push(0xc3); // first half of 'é': no newline yet, nothing decoded
        assert!(pop_lines(&mut buffer).is_empty());
        buffer.push(0xa9);
        buffer.extend_from_slice(b"\nQ\nH\npartial");
        assert_eq!(pop_lines(&mut buffer), vec!["T\t1\t2\tCafé", "H"]);
        assert_eq!(buffer.as_slice(), b"partial".as_slice());
    }

    #[test]
    fn last_state_line_picks_the_last_t_or_h() {
        assert_eq!(
            last_state_line("T\t1\t2\nA\nH\n", false).as_deref(),
            Some("H")
        );
        assert_eq!(
            last_state_line("T\t1\t2\nA\nC\t5\t6\tclick\n", false).as_deref(),
            Some("T\t1\t2")
        );
        // A replay window that started mid-line skips that first fragment.
        assert_eq!(
            last_state_line("2\t3\tApp\nT\t9\t9\n", true).as_deref(),
            Some("T\t9\t9")
        );
        assert_eq!(last_state_line("A\nC\t1\t2\tclick\n", false), None);
    }

    #[test]
    fn should_replay_only_for_a_fresh_nonempty_feed() {
        assert!(should_replay(10, Some(Duration::from_millis(100))));
        assert!(!should_replay(10, Some(Duration::from_secs(3))));
        assert!(!should_replay(0, Some(Duration::from_millis(1))));
        assert!(!should_replay(10, None));
    }

    #[test]
    fn recent_state_line_reads_a_fresh_temp_feed() {
        let path = std::env::temp_dir().join(format!(
            "cua-halo-feed-test-{}-{}.txt",
            std::process::id(),
            unix_ms_now()
        ));
        let path_text = path.to_string_lossy().into_owned();
        std::fs::write(&path, "T\t1\t2\tApp\tWin\nA\nH\n").unwrap();
        assert_eq!(recent_state_line(&path_text).as_deref(), Some("H"));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn dpi_scale_is_relative_to_96() {
        assert_eq!(scale_for_dpi(0), 1.0);
        assert_eq!(scale_for_dpi(96), 1.0);
        assert_eq!(scale_for_dpi(144), 1.5);
        assert_eq!(scale_for_dpi(192), 2.0);
    }

    #[test]
    fn ripple_shape_expands_or_stays_fixed() {
        let (radius, alpha) = ripple_shape(Duration::from_millis(300), true, 1.0).unwrap();
        assert!((radius - 19.0).abs() < 0.01);
        assert!((alpha - 0.45).abs() < 0.01);
        assert!(ripple_shape(Duration::from_millis(600), true, 1.0).is_none());
        // Reduced motion: same ring at 0 ms and at 399 ms, gone at 400 ms.
        assert_eq!(
            ripple_shape(Duration::ZERO, false, 2.0),
            ripple_shape(Duration::from_millis(399), false, 2.0)
        );
        assert!(ripple_shape(Duration::from_millis(400), false, 1.0).is_none());
    }

    #[test]
    fn esc_and_pause_timing_rules() {
        assert!(esc_is_double(1000, 1999));
        assert!(!esc_is_double(1000, 2000));
        assert!(!esc_is_double(0, 10));
        assert!(pause_due(0, 0));
        assert!(!pause_due(1000, 1249));
        assert!(pause_due(1000, 1250));
        assert_eq!(control_line("STOP", 42), "STOP\t42");
    }

    #[test]
    fn a_held_esc_is_one_press() {
        let mut esc = EscKey {
            held: false,
            last: 0,
        };
        assert!(!esc.event(true, 1000));
        // Auto-repeat: more key-downs without a key-up.
        assert!(!esc.event(true, 1500));
        assert!(!esc.event(true, 1530));
        assert!(!esc.event(false, 1600));
        // The second press counts from the first one, not from its repeats.
        assert!(esc.event(true, 1900));
        // And that pair is used up.
        assert!(!esc.event(false, 1950));
        assert!(!esc.event(true, 2000));
    }

    #[test]
    fn hooks_only_run_while_visible_and_the_mouse_one_when_asked() {
        assert_eq!(wanted_hooks(false, true, true), 0);
        assert_eq!(wanted_hooks(true, true, false), HOOK_ESC);
        assert_eq!(wanted_hooks(true, true, true), HOOK_ESC | HOOK_MOUSE);
        assert_eq!(wanted_hooks(true, false, false), 0);
    }

    #[test]
    fn the_control_file_stays_small() {
        let path = std::env::temp_dir().join(format!(
            "cua-halo-control-test-{}-{}.txt",
            std::process::id(),
            unix_ms_now()
        ));
        let text = path.to_string_lossy().into_owned();
        for index in 0..2000 {
            append_control(&text, &control_line("PAUSE", 1_000_000_000_000 + index));
        }
        append_control(&text, "STOP\t7");
        let kept = std::fs::read_to_string(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert!(kept.len() as u64 <= CONTROL_LIMIT + 32);
        assert!(kept.ends_with("STOP\t7\n"));
        assert_eq!(last_lines("a\n\nb\nc\n", 2), "b\nc\n");
    }

    const C1: Rgb = Rgb {
        r: 0x7c,
        g: 0x5c,
        b: 0xff,
    };
    const C2: Rgb = Rgb {
        r: 0x22,
        g: 0xd3,
        b: 0xee,
    };

    fn halo(width: i32, height: i32, scale: f32, maximized: bool, fill: u32) -> (Vec<u32>, i32) {
        let glow = (GLOW_OUT * scale).round() as i32;
        let (bw, bh) = (width + 2 * glow, height + 2 * glow);
        let mut bits = vec![fill; (bw * bh) as usize];
        let frame = Frame {
            width,
            height,
            maximized,
            scale,
        };
        paint(bits.as_mut_ptr(), bw, bh, frame, C1, C2);
        (bits, bw)
    }

    #[test]
    fn the_skipped_middle_of_the_window_is_empty() {
        for (w, h, scale, maximized) in [
            (800, 600, 1.0, false),
            (801, 333, 1.25, false),
            (640, 480, 1.5, true),
            (121, 121, 2.0, false),
            (12, 9, 1.0, false),
            (1, 1, 4.0, false),
        ] {
            let glow = GLOW_OUT * scale;
            let mark = 0x0102_0304;
            // What paint leaves alone keeps the marker: it must all be deeper than the inner line,
            // where the shape is empty.
            let (bits, bw) = halo(w, h, scale, maximized, mark);
            let deep = INNER * scale;
            for (index, _) in bits.iter().enumerate().filter(|(_, v)| **v == mark) {
                let x = (index as i32 % bw) as f32 + 0.5 - glow;
                let y = (index as i32 / bw) as f32 + 0.5 - glow;
                let edge = x.min(y).min(w as f32 - x).min(h as f32 - y);
                let radius = if maximized { 0.0 } else { RADIUS * scale };
                assert!(edge >= deep.max(radius), "{w}x{h}@{scale}: {x},{y}");
            }
        }
        let (bits, _) = halo(800, 600, 1.0, false, 1);
        let skipped = bits.iter().filter(|v| **v == 1).count();
        assert!(skipped > 700 * 500, "only the band is visited: {skipped}");
    }

    #[test]
    fn a_ripple_that_ends_leaves_the_halo_as_it_was() {
        let (clean, bw) = halo(400, 300, 1.0, false, 0);
        let bh = clean.len() as i32 / bw;
        let mut bits = clean.clone();
        let start = Instant::now();
        let ripple = |x, y| Ripple { x, y, at: start };
        // Two overlapping, one on the edge, one outside.
        let ripples = [
            ripple(60, 60),
            ripple(70, 64),
            ripple(26, 100),
            ripple(5000, 5000),
        ];
        let marks = |millis| Marks {
            origin: (0, 0),
            scale: 1.0,
            motion: true,
            color: mix(C1, C2, 0.5),
            now: start + Duration::from_millis(millis),
        };
        let ptr = bits.as_mut_ptr();
        let mut stamps = Vec::new();
        for millis in [0, 200, 400] {
            unstamp(ptr, bw, &mut stamps);
            stamps = stamp_ripples(ptr, bw, bh, &ripples, marks(millis));
            assert_eq!(stamps.len(), 3);
        }
        assert!(bits != clean);
        let ptr = bits.as_mut_ptr();
        let dirty = unstamp(ptr, bw, &mut stamps);
        assert_eq!(dirty.len(), 3);
        assert!(stamp_ripples(ptr, bw, bh, &ripples, marks(600)).is_empty());
        assert!(bits == clean);
    }

    #[test]
    fn dirty_areas_join_only_when_they_overlap() {
        let area = |left, right| Area {
            left,
            top: 0,
            right,
            bottom: 10,
        };
        assert_eq!(
            merge_areas([area(0, 10), area(20, 30)]),
            [area(0, 10), area(20, 30)]
        );
        // The third joins the first two.
        assert_eq!(
            merge_areas([area(0, 10), area(20, 30), area(5, 25)]),
            [area(0, 30)]
        );
    }

    #[test]
    fn parse_color_accepts_hex_only() {
        assert_eq!(
            parse_color("#7C5CFF"),
            Some(Rgb {
                r: 0x7c,
                g: 0x5c,
                b: 0xff
            })
        );
        assert_eq!(parse_color("red"), None);
    }
}
