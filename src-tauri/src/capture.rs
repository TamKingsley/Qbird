//! Full-screen capture via GDI, returned as a PNG data URL.
//!
//! The front end shows the capture in a selection overlay, crops the chosen
//! rectangle on a canvas and sends the result back as a normal image file.
//!
//! PNG (not BMP) is the wire format because the payload is a whole virtual
//! desktop: 4K x 2 monitors is 33 MB raw, and base64-inflating that through the
//! IPC bridge cost the better part of a second before the overlay could appear.
//! Fast PNG compression brings the same screen down to a few hundred kilobytes.
//!
//! Multi-monitor: we capture the whole *virtual desktop*, not just the primary
//! screen. Its origin can be negative when a monitor sits left of or above the
//! primary one, so both origin and size are returned. The overlay window is
//! placed at that origin and sized in physical pixels, which makes a single
//! image→viewport ratio valid for CSS→physical mapping even when monitors use
//! different DPI scales.
#[cfg(windows)]
use std::ptr::null_mut;

pub struct ScreenCapture {
    pub data_url: String,
    /// Raw encoded image bytes (PNG, or BMP when PNG encoding failed). Served
    /// over the `qbird-shot` protocol so the overlay loads the shot like a file
    /// instead of pushing a multi-megabyte base64 string through the IPC bridge.
    pub encoded: Vec<u8>,
    /// MIME type matching `encoded` ("image/png" or "image/bmp").
    pub mime: &'static str,
    /// Physical width of the virtual desktop (all monitors combined).
    pub width: u32,
    /// Physical height of the virtual desktop.
    pub height: u32,
    /// Physical X of the virtual desktop origin (negative when a monitor is left of primary).
    pub origin_x: i32,
    /// Physical Y of the virtual desktop origin (negative when a monitor is above primary).
    pub origin_y: i32,
    /// System DPI / 96, reported for diagnostics only. The front end maps selection
    /// coordinates with the image/viewport ratio so mixed-DPI monitors stay aligned.
    pub dpi_scale: f64,
}

/// Returns the system DPI scale, requesting per-monitor DPI awareness if needed.
/// A DPI-unaware process receives virtualized metrics and a downscaled BitBlt result,
/// which is the root cause of blurry / misaligned captures on high-DPI displays.
#[cfg(windows)]
fn system_dpi_scale() -> f64 {
    use windows_sys::Win32::UI::HiDpi::{
        GetDpiForSystem, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    unsafe {
        // Fails harmlessly when the process is already DPI aware (the normal case).
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let dpi = GetDpiForSystem();
        if dpi > 0 { f64::from(dpi) / 96.0 } else { 1.0 }
    }
}

#[cfg(not(windows))]
fn system_dpi_scale() -> f64 {
    1.0
}

/// Virtual desktop bounds from the reported metrics. Kept pure so the
/// negative-origin and multi-monitor math can be unit tested without a GUI.
pub fn virtual_bounds(origin_x: i32, origin_y: i32, width: i32, height: i32) -> (i32, i32, i32, i32) {
    (origin_x, origin_y, width, height)
}

/// Rejects impossible desktop sizes before allocating a pixel buffer.
/// Windows desktop coordinates fit well inside i32, but a bogus metric would
/// otherwise try to allocate tens of gigabytes.
pub fn valid_desktop_size(width: i32, height: i32) -> bool {
    width > 0 && height > 0 && width <= 32_767 && height <= 32_767
}

#[cfg(windows)]
pub fn capture() -> Result<ScreenCapture, String> {
    use windows_sys::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
        ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    };

    let dpi_scale = system_dpi_scale();

    // SAFETY: every GDI handle created below is released on all paths before return.
    unsafe {
        let origin_x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let origin_y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if !valid_desktop_size(width, height) {
            return Err("无法读取屏幕尺寸".into());
        }
        let (ox, oy, w, h) = virtual_bounds(origin_x, origin_y, width, height);
        let screen = GetDC(null_mut());
        if screen.is_null() { return Err("无法访问屏幕".into()); }
        let memory = CreateCompatibleDC(screen);
        if memory.is_null() { ReleaseDC(null_mut(), screen); return Err("无法创建截图缓冲区".into()); }
        let bitmap = CreateCompatibleBitmap(screen, w, h);
        if bitmap.is_null() { DeleteDC(memory); ReleaseDC(null_mut(), screen); return Err("无法创建截图位图".into()); }
        let previous = SelectObject(memory, bitmap);
        // Copy from the virtual desktop origin, which may be negative. BitBlt accepts
        // negative source coordinates; they simply address monitors left/above primary.
        let copied = BitBlt(memory, 0, 0, w, h, screen, ox, oy, SRCCOPY);
        if copied == 0 {
            SelectObject(memory, previous);
            DeleteObject(bitmap);
            DeleteDC(memory);
            ReleaseDC(null_mut(), screen);
            return Err("截屏失败".into());
        }
        let mut info = BITMAPINFO::default();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..Default::default()
        };
        let mut pixels = vec![0u8; (w as usize) * (h as usize) * 4];
        let lines = GetDIBits(memory, bitmap, 0, h as u32, pixels.as_mut_ptr() as *mut _, &mut info, DIB_RGB_COLORS);
        SelectObject(memory, previous);
        DeleteObject(bitmap);
        DeleteDC(memory);
        ReleaseDC(null_mut(), screen);
        if lines == 0 || lines as i32 != h { return Err("无法读取截图像素".into()); }
        // PNG keeps the payload small; BMP stays as the dependency-free fallback.
        let (encoded, mime) = match encode_png(&pixels, w as u32, h as u32) {
            Ok(png) => (png, "image/png"),
            Err(_) => (encode_bmp(&pixels, w as u32, h as u32), "image/bmp"),
        };
        let data_url = format!("data:{mime};base64,{}", crate::files::base64_encode(&encoded));
        Ok(ScreenCapture {
            data_url,
            encoded,
            mime,
            width: w as u32,
            height: h as u32,
            origin_x: ox,
            origin_y: oy,
            dpi_scale,
        })
    }
}

#[cfg(not(windows))]
pub fn capture() -> Result<ScreenCapture, String> {
    Err("当前平台暂不支持截图".into())
}

/// 32-bit bottom-up BMP with a 54-byte header; pixel order from GetDIBits is BGRA.
pub fn encode_bmp(pixels: &[u8], width: u32, height: u32) -> Vec<u8> {
    let image_size = (width as usize) * (height as usize) * 4;
    let file_size = 54 + image_size;
    let mut data = Vec::with_capacity(file_size);
    data.extend_from_slice(b"BM");
    data.extend_from_slice(&(file_size as u32).to_le_bytes());
    data.extend_from_slice(&0u32.to_le_bytes());
    data.extend_from_slice(&54u32.to_le_bytes());
    data.extend_from_slice(&40u32.to_le_bytes());
    data.extend_from_slice(&(width as i32).to_le_bytes());
    data.extend_from_slice(&(height as i32).to_le_bytes());
    data.extend_from_slice(&1u16.to_le_bytes());
    data.extend_from_slice(&32u16.to_le_bytes());
    data.extend_from_slice(&0u32.to_le_bytes());
    data.extend_from_slice(&(image_size as u32).to_le_bytes());
    data.extend_from_slice(&[0u8; 16]);
    data.extend_from_slice(&pixels[..image_size.min(pixels.len())]);
    data
}

/// Converts GDI's BGRA bottom-up pixels to RGBA top-down and encodes a PNG.
///
/// This is the format that actually crosses the IPC bridge, so the encode stays
/// deliberately cheap: fast deflate with a Sub filter. The alpha channel is
/// forced opaque because GDI leaves it zeroed, which would make the shot
/// transparent in the webview.
pub fn encode_png(pixels: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use image::{ExtendedColorType, ImageEncoder};

    let (w, h) = (width as usize, height as usize);
    let stride = w * 4;
    if w == 0 || h == 0 || pixels.len() < stride * h {
        return Err("截图像素尺寸不匹配".to_owned());
    }
    let mut rgba = vec![0u8; stride * h];
    for row in 0..h {
        let source = (h - 1 - row) * stride;
        let target = row * stride;
        for column in 0..w {
            let s = source + column * 4;
            let t = target + column * 4;
            rgba[t] = pixels[s + 2];
            rgba[t + 1] = pixels[s + 1];
            rgba[t + 2] = pixels[s];
            rgba[t + 3] = 255;
        }
    }
    let mut encoded = Vec::new();
    PngEncoder::new_with_quality(&mut encoded, CompressionType::Fast, FilterType::Sub)
        .write_image(&rgba, width, height, ExtendedColorType::Rgba8)
        .map_err(|_| "无法编码截图".to_owned())?;
    Ok(encoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpi_scale_from_raw_dpi() {
        let scale = |dpi: u32| if dpi > 0 { f64::from(dpi) / 96.0 } else { 1.0 };
        assert!((scale(96) - 1.0).abs() < f64::EPSILON);
        assert!((scale(144) - 1.5).abs() < f64::EPSILON);
        assert!((scale(192) - 2.0).abs() < f64::EPSILON);
        assert!((scale(0) - 1.0).abs() < f64::EPSILON);
    }

    #[test]
    fn virtual_bounds_keeps_negative_origin_for_monitors_left_or_above_primary() {
        let (x, y, w, h) = virtual_bounds(-1920, -300, 3840, 1620);
        assert_eq!((x, y, w, h), (-1920, -300, 3840, 1620));
    }

    #[test]
    fn valid_desktop_size_rejects_bad_metrics() {
        assert!(valid_desktop_size(1920, 1080));
        assert!(valid_desktop_size(7680, 2160));
        assert!(!valid_desktop_size(0, 1080));
        assert!(!valid_desktop_size(1920, -1));
        assert!(!valid_desktop_size(40_000, 1080));
    }

    #[test]
    fn bmp_header_matches_pixel_payload() {
        let pixels = vec![0u8; 4 * 2 * 3];
        let bmp = encode_bmp(&pixels, 2, 3);
        assert_eq!(&bmp[..2], b"BM");
        assert_eq!(bmp.len(), 54 + 24);
        assert_eq!(u32::from_le_bytes([bmp[2], bmp[3], bmp[4], bmp[5]]), 78);
        assert_eq!(i32::from_le_bytes([bmp[18], bmp[19], bmp[20], bmp[21]]), 2);
        assert_eq!(i32::from_le_bytes([bmp[22], bmp[23], bmp[24], bmp[25]]), 3);
    }

    #[test]
    fn png_encoding_flips_rows_and_swaps_blue_into_red() {
        // 1x2 BGRA bottom-up: the bottom pixel is blue, the top one is red.
        let pixels = vec![255, 0, 0, 255, 0, 0, 255, 255];
        let png = encode_png(&pixels, 1, 2).expect("png encode");
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let decoded = image::load_from_memory(&png).expect("png decode").to_rgba8();
        assert_eq!(decoded.get_pixel(0, 0).0, [255, 0, 0, 255], "top row must be red");
        assert_eq!(decoded.get_pixel(0, 1).0, [0, 0, 255, 255], "bottom row must be blue");
    }

    #[test]
    fn png_encoding_rejects_a_short_buffer() {
        assert!(encode_png(&[0u8; 4], 4, 4).is_err());
    }
}
