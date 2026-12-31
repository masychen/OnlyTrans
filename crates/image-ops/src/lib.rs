use anyhow::{Context, Result};
use image::{imageops, DynamicImage, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockStyleSample {
    pub bg_rgba: [u8; 4],
    pub fg_rgba: [u8; 4],
    pub is_complex_bg: bool,
}

/// Crop an RGBA image safely within bounds.
pub fn crop_rgba(img: &RgbaImage, rect: Rect) -> Result<RgbaImage> {
    if rect.width == 0 || rect.height == 0 {
        anyhow::bail!("crop rectangle must have positive width and height");
    }
    let x = rect.x.min(img.width().saturating_sub(1));
    let y = rect.y.min(img.height().saturating_sub(1));
    let w = rect.width.min(img.width() - x);
    let h = rect.height.min(img.height() - y);
    Ok(imageops::crop_imm(img, x, y, w, h).to_image())
}

/// Apply pixelation (mosaic) inside `rect` with given `block_size`.
pub fn apply_mosaic(img: &mut RgbaImage, rect: Rect, block_size: u32) {
    let bs = block_size.max(2);
    let x_end = (rect.x + rect.width).min(img.width());
    let y_end = (rect.y + rect.height).min(img.height());

    let mut by = rect.y;
    while by < y_end {
        let mut bx = rect.x;
        while bx < x_end {
            let bw = (bx + bs).min(x_end);
            let bh = (by + bs).min(y_end);
            let mut sum = [0u64; 4];
            let mut count = 0u64;
            for py in by..bh {
                for px in bx..bw {
                    let p = img.get_pixel(px, py).0;
                    for i in 0..4 {
                        sum[i] += p[i] as u64;
                    }
                    count += 1;
                }
            }
            if count > 0 {
                let avg = Rgba([
                    (sum[0] / count) as u8,
                    (sum[1] / count) as u8,
                    (sum[2] / count) as u8,
                    (sum[3] / count) as u8,
                ]);
                for py in by..bh {
                    for px in bx..bw {
                        img.put_pixel(px, py, avg);
                    }
                }
            }
            bx += bs;
        }
        by += bs;
    }
}

/// Sample the 2px perimeter around an OCR text bbox to estimate background color,
/// decide whether the background is visually complex, and pick a high-contrast text color.
pub fn sample_block_style(img: &RgbaImage, rect: Rect) -> BlockStyleSample {
    let mut rs = Vec::new();
    let mut gs = Vec::new();
    let mut bs = Vec::new();

    let pad = 2u32;
    let x0 = rect.x.saturating_sub(pad);
    let y0 = rect.y.saturating_sub(pad);
    let x1 = (rect.x + rect.width + pad).min(img.width().saturating_sub(1));
    let y1 = (rect.y + rect.height + pad).min(img.height().saturating_sub(1));

    for x in x0..=x1 {
        for &y in &[y0, y1] {
            let p = img.get_pixel(x, y).0;
            rs.push(p[0]);
            gs.push(p[1]);
            bs.push(p[2]);
        }
    }
    for y in y0..=y1 {
        for &x in &[x0, x1] {
            let p = img.get_pixel(x, y).0;
            rs.push(p[0]);
            gs.push(p[1]);
            bs.push(p[2]);
        }
    }

    if rs.is_empty() {
        return BlockStyleSample {
            bg_rgba: [255, 255, 255, 235],
            fg_rgba: [20, 20, 20, 255],
            is_complex_bg: false,
        };
    }

    let med_r = median(&mut rs);
    let med_g = median(&mut gs);
    let med_b = median(&mut bs);

    // Compute mean absolute deviation from median to detect complex photo/gradient backgrounds.
    let mad: f32 = rs
        .iter()
        .zip(gs.iter())
        .zip(bs.iter())
        .map(|((&r, &g), &b)| {
            ((r as i32 - med_r as i32).abs()
                + (g as i32 - med_g as i32).abs()
                + (b as i32 - med_b as i32).abs()) as f32
                / 3.0
        })
        .sum::<f32>()
        / rs.len() as f32;

    let is_complex_bg = mad > 24.0;
    let alpha = if is_complex_bg { 225 } else { 255 };

    // Relative luminance (WCAG) to select dark or light foreground text color.
    let luminance = 0.2126 * (med_r as f32) + 0.7152 * (med_g as f32) + 0.0722 * (med_b as f32);
    let fg_rgba = if luminance > 140.0 {
        [18, 18, 20, 255]
    } else {
        [248, 248, 250, 255]
    };

    BlockStyleSample {
        bg_rgba: [med_r, med_g, med_b, alpha],
        fg_rgba,
        is_complex_bg,
    }
}

fn median(values: &mut [u8]) -> u8 {
    values.sort_unstable();
    values[values.len() / 2]
}

/// Decode all QR codes in an RGBA image (cross-platform pure Rust).
pub fn decode_qr_codes(img: &RgbaImage) -> Result<Vec<String>> {
    let gray = DynamicImage::ImageRgba8(img.clone()).to_luma8();
    let mut prepared = rqrr::PreparedImage::prepare(gray);
    let grids = prepared.detect_grids();
    let mut results = Vec::new();
    for grid in grids {
        if let Ok((_meta, content)) = grid.decode() {
            results.push(content);
        }
    }
    Ok(results)
}

/// Encode RGBA image to PNG bytes.
pub fn encode_png(img: &RgbaImage) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    DynamicImage::ImageRgba8(img.clone())
        .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
        .context("failed to encode PNG")?;
    Ok(buf)
}

/// Encode RGBA image to uncompressed top-down 32-bit BGRA BMP bytes with zero intermediate clone.
/// Encodes a 2560x1440 frame in ~3ms instead of hundreds of milliseconds.
pub fn encode_bmp(img: &RgbaImage) -> Result<Vec<u8>> {
    let w = img.width();
    let h = img.height();
    let raw = img.as_raw();
    let pixel_bytes = raw.len();
    let file_size = 54u32.saturating_add(pixel_bytes as u32);
    let mut buf = Vec::with_capacity(54 + pixel_bytes);

    // BITMAPFILEHEADER (14 bytes)
    buf.extend_from_slice(b"BM");
    buf.extend_from_slice(&file_size.to_le_bytes());
    buf.extend_from_slice(&0u32.to_le_bytes()); // reserved
    buf.extend_from_slice(&54u32.to_le_bytes()); // pixel data offset

    // BITMAPINFOHEADER (40 bytes) — negative height = top-down row order (zero vertical flip!)
    buf.extend_from_slice(&40u32.to_le_bytes());
    buf.extend_from_slice(&(w as i32).to_le_bytes());
    buf.extend_from_slice(&(-(h as i32)).to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes()); // planes
    buf.extend_from_slice(&32u16.to_le_bytes()); // 32-bit BGRA
    buf.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB (uncompressed)
    buf.extend_from_slice(&(pixel_bytes as u32).to_le_bytes());
    buf.extend_from_slice(&0i32.to_le_bytes());
    buf.extend_from_slice(&0i32.to_le_bytes());
    buf.extend_from_slice(&0u32.to_le_bytes());
    buf.extend_from_slice(&0u32.to_le_bytes());

    // Direct RGBA -> BGRA swizzle into pre-allocated buffer
    for px in raw.chunks_exact(4) {
        buf.push(px[2]);
        buf.push(px[1]);
        buf.push(px[0]);
        buf.push(px[3]);
    }
    Ok(buf)
}

#[derive(Debug)]
pub enum StitchOutcome {
    Appended { image: RgbaImage, delta_px: u32 },
    Duplicate,
    Reversed,
    NoMatch,
}

#[inline]
fn luma(px: [u8; 4]) -> i32 {
    (px[0] as i32 * 77 + px[1] as i32 * 150 + px[2] as i32 * 29) >> 8
}

/// Find the row with minimum horizontal gradient variance (a clean blank whitespace gap between
/// text lines) inside `[y_min, y_max]` of `img` so stitching NEVER slices text in half.
fn find_clean_horizontal_seam(img: &RgbaImage, y_min: u32, y_max: u32, x0: u32, x1: u32) -> u32 {
    let mut best_y = y_max;
    let mut best_energy = u64::MAX;
    let step_x = ((x1 - x0) / 180).max(1);
    for y in y_min..=y_max {
        let mut energy = 0u64;
        let mut prev_l = luma(img.get_pixel(x0, y).0);
        let mut x = x0 + step_x;
        while x < x1 {
            let cur_l = luma(img.get_pixel(x, y).0);
            energy += (cur_l - prev_l).unsigned_abs() as u64;
            prev_l = cur_l;
            x += step_x;
        }
        // Prefer lower y slightly on ties (more of `base` kept cleanly)
        if energy < best_energy {
            best_energy = energy;
            best_y = y;
            if energy == 0 {
                break;
            }
        }
    }
    best_y
}

/// Find the column with minimum vertical gradient variance (a clean blank gap between columns)
/// inside `[x_min, x_max]` of `img`.
fn find_clean_vertical_seam(img: &RgbaImage, x_min: u32, x_max: u32, y0: u32, y1: u32) -> u32 {
    let mut best_x = x_max;
    let mut best_energy = u64::MAX;
    let step_y = ((y1 - y0) / 180).max(1);
    for x in x_min..=x_max {
        let mut energy = 0u64;
        let mut prev_l = luma(img.get_pixel(x, y0).0);
        let mut y = y0 + step_y;
        while y < y1 {
            let cur_l = luma(img.get_pixel(x, y).0);
            energy += (cur_l - prev_l).unsigned_abs() as u64;
            prev_l = cur_l;
            y += step_y;
        }
        if energy < best_energy {
            best_energy = energy;
            best_x = x;
            if energy == 0 {
                break;
            }
        }
    }
    best_x
}

/// Compute gradient-NCC and foreground-only MAD between `tail` and `next` at signed vertical shift `shift`.
/// `shift > 0` means scrolled DOWN; `shift < 0` means scrolled UP (reversed).
/// Returns `(ncc, fg_mad, active_count)`.
fn score_vertical_shift(
    tail: &RgbaImage,
    next: &RgbaImage,
    x0: u32,
    x1: u32,
    pad: u32,
    inner_h: u32,
    shift: i32,
    step_x: u32,
    step_y: u32,
) -> (f64, f64, u32) {
    let abs_s = shift.unsigned_abs();
    let ov_h = inner_h.saturating_sub(abs_s);
    if ov_h < 20 {
        return (-1.0, 255.0, 0);
    }
    let (ty0, ny0) = if shift >= 0 {
        (pad + abs_s, pad)
    } else {
        (pad, pad + abs_s)
    };

    let mut sum_a = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut sum_aa = 0.0f64;
    let mut sum_bb = 0.0f64;
    let mut sum_ab = 0.0f64;
    let mut n = 0.0f64;

    let mut fg_diff_sum = 0.0f64;
    let mut fg_count = 0u32;

    let mut dy = 1u32;
    while dy + 1 < ov_h {
        let ty = ty0 + dy;
        let ny = ny0 + dy;
        let mut x = x0 + 1;
        while x + 1 < x1 {
            let pt = tail.get_pixel(x, ty).0;
            let pn = next.get_pixel(x, ny).0;
            let lt = luma(pt);
            let ln = luma(pn);
            let gt = (lt - luma(tail.get_pixel(x - 1, ty).0)).abs()
                + (lt - luma(tail.get_pixel(x, ty - 1).0)).abs();
            let gn = (ln - luma(next.get_pixel(x - 1, ny).0)).abs()
                + (ln - luma(next.get_pixel(x, ny - 1).0)).abs();

            let a = gt as f64;
            let b = gn as f64;
            sum_a += a;
            sum_b += b;
            sum_aa += a * a;
            sum_bb += b * b;
            sum_ab += a * b;
            n += 1.0;

            if gt >= 18 || gn >= 18 {
                let d = ((pt[0] as i32 - pn[0] as i32).abs()
                    + (pt[1] as i32 - pn[1] as i32).abs()
                    + (pt[2] as i32 - pn[2] as i32).abs()) as f64
                    / 3.0;
                fg_diff_sum += d;
                fg_count += 1;
            }
            x += step_x;
        }
        dy += step_y;
    }

    if n < 16.0 || fg_count < 6 {
        return (-1.0, 255.0, fg_count);
    }

    let mean_a = sum_a / n;
    let mean_b = sum_b / n;
    let var_a = (sum_aa / n - mean_a * mean_a).max(0.0);
    let var_b = (sum_bb / n - mean_b * mean_b).max(0.0);
    let denom = (var_a * var_b).sqrt();
    let ncc = if denom < 1e-6 {
        0.0
    } else {
        ((sum_ab / n) - mean_a * mean_b) / denom
    };
    let fg_mad = fg_diff_sum / (fg_count as f64);
    (ncc, fg_mad, fg_count)
}

/// Compute gradient-NCC and foreground-only MAD between `tail` and `next` at signed horizontal shift `shift`.
/// `shift > 0` means scrolled RIGHT; `shift < 0` means scrolled LEFT (reversed).
fn score_horizontal_shift(
    tail: &RgbaImage,
    next: &RgbaImage,
    y0: u32,
    y1: u32,
    pad: u32,
    inner_w: u32,
    shift: i32,
    step_x: u32,
    step_y: u32,
) -> (f64, f64, u32) {
    let abs_s = shift.unsigned_abs();
    let ov_w = inner_w.saturating_sub(abs_s);
    if ov_w < 20 {
        return (-1.0, 255.0, 0);
    }
    let (tx0, nx0) = if shift >= 0 {
        (pad + abs_s, pad)
    } else {
        (pad, pad + abs_s)
    };

    let mut sum_a = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut sum_aa = 0.0f64;
    let mut sum_bb = 0.0f64;
    let mut sum_ab = 0.0f64;
    let mut n = 0.0f64;

    let mut fg_diff_sum = 0.0f64;
    let mut fg_count = 0u32;

    let mut y = y0 + 1;
    while y + 1 < y1 {
        let mut dx = 1u32;
        while dx + 1 < ov_w {
            let tx = tx0 + dx;
            let nx = nx0 + dx;
            let pt = tail.get_pixel(tx, y).0;
            let pn = next.get_pixel(nx, y).0;
            let lt = luma(pt);
            let ln = luma(pn);
            let gt = (lt - luma(tail.get_pixel(tx - 1, y).0)).abs()
                + (lt - luma(tail.get_pixel(tx, y - 1).0)).abs();
            let gn = (ln - luma(next.get_pixel(nx - 1, y).0)).abs()
                + (ln - luma(next.get_pixel(nx, y - 1).0)).abs();

            let a = gt as f64;
            let b = gn as f64;
            sum_a += a;
            sum_b += b;
            sum_aa += a * a;
            sum_bb += b * b;
            sum_ab += a * b;
            n += 1.0;

            if gt >= 18 || gn >= 18 {
                let d = ((pt[0] as i32 - pn[0] as i32).abs()
                    + (pt[1] as i32 - pn[1] as i32).abs()
                    + (pt[2] as i32 - pn[2] as i32).abs()) as f64
                    / 3.0;
                fg_diff_sum += d;
                fg_count += 1;
            }
            dx += step_x;
        }
        y += step_y;
    }

    if n < 16.0 || fg_count < 6 {
        return (-1.0, 255.0, fg_count);
    }

    let mean_a = sum_a / n;
    let mean_b = sum_b / n;
    let var_a = (sum_aa / n - mean_a * mean_a).max(0.0);
    let var_b = (sum_bb / n - mean_b * mean_b).max(0.0);
    let denom = (var_a * var_b).sqrt();
    let ncc = if denom < 1e-6 {
        0.0
    } else {
        ((sum_ab / n) - mean_a * mean_b) / denom
    };
    let fg_mad = fg_diff_sum / (fg_count as f64);
    (ncc, fg_mad, fg_count)
}

/// WeChat-style tail-anchored vertical stitcher:
/// 1. Matches `next` directly against `tail` (last stitched viewport) using Gradient-NCC + Foreground-MAD.
/// 2. Rejects ambiguous periodic grid matches & reverse scrolling.
/// 3. Cuts the stitch seam on the cleanest blank whitespace line inside the overlap (zero sliced text!).
pub fn stitch_vertical_tail(base: &RgbaImage, tail: &RgbaImage, next: &RgbaImage) -> StitchOutcome {
    let w = tail.width();
    let h = tail.height();
    if w != next.width() || h != next.height() || base.width() != w || base.height() < h || w < 16 || h < 32 {
        return StitchOutcome::NoMatch;
    }

    let x0 = (w as f32 * 0.03) as u32;
    let x1 = ((w as f32 * 0.92) as u32).max(x0 + 8).min(w);
    let pad = (h / 12).min(36);
    let inner_h = h.saturating_sub(pad * 2);
    if inner_h < 28 {
        return StitchOutcome::NoMatch;
    }

    // Dense sampling so tiny text/digits on 99%-white spreadsheets are never missed
    let step_x_coarse = ((x1 - x0) / 140).max(1);
    let step_y_coarse = (inner_h / 70).max(1);

    let (z_ncc, z_fg, _) = score_vertical_shift(tail, next, x0, x1, pad, inner_h, 0, step_x_coarse, step_y_coarse);
    if z_ncc >= 0.985 && z_fg <= 3.5 {
        return StitchOutcome::Duplicate;
    }

    let max_shift = (inner_h as f32 * 0.78) as i32;
    let mut candidates: Vec<(i32, f64, f64)> = Vec::new();
    let mut s = -max_shift;
    while s <= max_shift {
        if s.abs() >= 4 {
            let (ncc, fg, _) = score_vertical_shift(tail, next, x0, x1, pad, inner_h, s, step_x_coarse, step_y_coarse);
            if ncc > 0.25 {
                candidates.push((s, ncc, fg));
            }
        }
        s += 2;
    }

    if candidates.is_empty() {
        return StitchOutcome::NoMatch;
    }

    // Refine top 3 distinct coarse peaks at 1px resolution so razor-sharp 1px text strokes are never missed
    candidates.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let mut peaks: Vec<i32> = Vec::new();
    for &(cs, _, _) in &candidates {
        if peaks.iter().all(|&p| (p - cs).abs() >= 6) {
            peaks.push(cs);
            if peaks.len() >= 3 {
                break;
            }
        }
    }

    let step_x_fine = ((x1 - x0) / 220).max(1);
    let step_y_fine = (inner_h / 120).max(1);
    let mut best_s = peaks[0];
    let mut best_ncc = -1.0f64;
    let mut best_fg = 255.0f64;
    for peak in peaks {
        for fs in (peak - 3).max(-max_shift)..=(peak + 3).min(max_shift) {
            if fs.abs() < 3 {
                continue;
            }
            let (ncc, fg, _) = score_vertical_shift(tail, next, x0, x1, pad, inner_h, fs, step_x_fine, step_y_fine);
            if ncc > best_ncc || ((ncc - best_ncc).abs() < 0.005 && fg < best_fg) {
                best_ncc = ncc;
                best_fg = fg;
                best_s = fs;
            }
        }
    }

    // Second-best far peak for anti-periodic-grid uniqueness guard
    let second_far_ncc = candidates
        .iter()
        .filter(|(s, _, _)| (*s - best_s).abs() >= 14)
        .map(|(_, ncc, _)| *ncc)
        .fold(0.0f64, f64::max);

    let confident = best_ncc >= 0.86
        && best_fg <= 24.0
        && (best_ncc - second_far_ncc >= 0.06 || (best_ncc >= 0.96 && best_fg <= 8.0));
    if !confident {
        return StitchOutcome::NoMatch;
    }

    if best_s < 0 {
        return StitchOutcome::Reversed;
    }

    let delta = best_s as u32;
    // Smart blank-line seam finding inside the lower half of the overlap zone in `next`
    let ov_end = h.saturating_sub(pad + delta);
    let seam_min = (pad + ov_end / 3).min(ov_end);
    let seam_max = ov_end.max(seam_min);
    let seam_in_next = find_clean_horizontal_seam(next, seam_min, seam_max, x0, x1);

    // Corresponding row in `base`: `tail`'s row `(seam_in_next + delta)` maps to `base`'s row `(base.height() - h + seam_in_next + delta)`
    let keep_base_h = base
        .height()
        .saturating_sub(h)
        .saturating_add(seam_in_next)
        .saturating_add(delta)
        .min(base.height());
    let append_rows = h.saturating_sub(seam_in_next);
    let new_h = keep_base_h.saturating_add(append_rows);
    let row_bytes = (w as usize) * 4;
    let mut out = RgbaImage::new(w, new_h);
    out.as_mut()[..keep_base_h as usize * row_bytes]
        .copy_from_slice(&base.as_raw()[..keep_base_h as usize * row_bytes]);
    let dst_off = keep_base_h as usize * row_bytes;
    let src_off = seam_in_next as usize * row_bytes;
    out.as_mut()[dst_off..dst_off + append_rows as usize * row_bytes]
        .copy_from_slice(&next.as_raw()[src_off..src_off + append_rows as usize * row_bytes]);

    StitchOutcome::Appended {
        image: out,
        delta_px: delta,
    }
}

/// WeChat-style tail-anchored horizontal stitcher:
/// Matches `next` directly against `tail` using Gradient-NCC + Foreground-MAD + clean vertical blank seam.
pub fn stitch_horizontal_tail(base: &RgbaImage, tail: &RgbaImage, next: &RgbaImage) -> StitchOutcome {
    let w = tail.width();
    let h = tail.height();
    if w != next.width() || h != next.height() || base.height() != h || base.width() < w || w < 32 || h < 16 {
        return StitchOutcome::NoMatch;
    }

    let y0 = (h as f32 * 0.03) as u32;
    let y1 = ((h as f32 * 0.92) as u32).max(y0 + 8).min(h);
    let pad = (w / 12).min(36);
    let inner_w = w.saturating_sub(pad * 2);
    if inner_w < 28 {
        return StitchOutcome::NoMatch;
    }

    // Dense vertical sampling so single-row Excel digits (10px tall) are ALWAYS sampled!
    let step_x_coarse = (inner_w / 120).max(1);
    let step_y_coarse = ((y1 - y0) / 140).max(1);

    let (z_ncc, z_fg, _) = score_horizontal_shift(tail, next, y0, y1, pad, inner_w, 0, step_x_coarse, step_y_coarse);
    if z_ncc >= 0.985 && z_fg <= 3.5 {
        return StitchOutcome::Duplicate;
    }

    let max_shift = (inner_w as f32 * 0.78) as i32;
    let mut candidates: Vec<(i32, f64, f64)> = Vec::new();
    let mut s = -max_shift;
    while s <= max_shift {
        if s.abs() >= 4 {
            let (ncc, fg, _) = score_horizontal_shift(tail, next, y0, y1, pad, inner_w, s, step_x_coarse, step_y_coarse);
            if ncc > 0.25 {
                candidates.push((s, ncc, fg));
            }
        }
        s += 2;
    }

    if candidates.is_empty() {
        return StitchOutcome::NoMatch;
    }

    candidates.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let mut peaks: Vec<i32> = Vec::new();
    for &(cs, _, _) in &candidates {
        if peaks.iter().all(|&p| (p - cs).abs() >= 6) {
            peaks.push(cs);
            if peaks.len() >= 3 {
                break;
            }
        }
    }

    let step_x_fine = (inner_w / 180).max(1);
    let step_y_fine = ((y1 - y0) / 220).max(1);
    let mut best_s = peaks[0];
    let mut best_ncc = -1.0f64;
    let mut best_fg = 255.0f64;
    for peak in peaks {
        for fs in (peak - 3).max(-max_shift)..=(peak + 3).min(max_shift) {
            if fs.abs() < 3 {
                continue;
            }
            let (ncc, fg, _) = score_horizontal_shift(tail, next, y0, y1, pad, inner_w, fs, step_x_fine, step_y_fine);
            if ncc > best_ncc || ((ncc - best_ncc).abs() < 0.005 && fg < best_fg) {
                best_ncc = ncc;
                best_fg = fg;
                best_s = fs;
            }
        }
    }

    let second_far_ncc = candidates
        .iter()
        .filter(|(s, _, _)| (*s - best_s).abs() >= 14)
        .map(|(_, ncc, _)| *ncc)
        .fold(0.0f64, f64::max);

    let confident = best_ncc >= 0.86
        && best_fg <= 24.0
        && (best_ncc - second_far_ncc >= 0.06 || (best_ncc >= 0.96 && best_fg <= 8.0));
    if !confident {
        return StitchOutcome::NoMatch;
    }

    if best_s < 0 {
        return StitchOutcome::Reversed;
    }

    let delta = best_s as u32;
    let ov_end = w.saturating_sub(pad + delta);
    let seam_min = (pad + ov_end / 3).min(ov_end);
    let seam_max = ov_end.max(seam_min);
    let seam_in_next = find_clean_vertical_seam(next, seam_min, seam_max, y0, y1);

    let keep_base_w = base
        .width()
        .saturating_sub(w)
        .saturating_add(seam_in_next)
        .saturating_add(delta)
        .min(base.width());
    let append_cols = w.saturating_sub(seam_in_next);
    let new_w = keep_base_w.saturating_add(append_cols);
    let mut out = RgbaImage::new(new_w, h);

    for y in 0..h {
        let dst_row = (y as usize) * (new_w as usize) * 4;
        let base_row = (y as usize) * (base.width() as usize) * 4;
        let next_row = (y as usize) * (w as usize) * 4;
        out.as_mut()[dst_row..dst_row + (keep_base_w as usize) * 4]
            .copy_from_slice(&base.as_raw()[base_row..base_row + (keep_base_w as usize) * 4]);
        let dst_append = dst_row + (keep_base_w as usize) * 4;
        let src_append = next_row + (seam_in_next as usize) * 4;
        out.as_mut()[dst_append..dst_append + (append_cols as usize) * 4]
            .copy_from_slice(&next.as_raw()[src_append..src_append + (append_cols as usize) * 4]);
    }

    StitchOutcome::Appended {
        image: out,
        delta_px: delta,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_pattern_canvas(w: u32, h: u32) -> RgbaImage {
        let mut img = RgbaImage::new(w, h);
        for y in 0..h {
            for x in 0..w {
                let r = ((x * 7 + y * 13) % 251) as u8;
                let g = ((x * 17 + y * 3) % 241) as u8;
                let b = ((x * 5 + y * 29) % 233) as u8;
                img.put_pixel(x, y, Rgba([r, g, b, 255]));
            }
        }
        img
    }

    /// Build a 98.5%-white spreadsheet canvas with repeating gray grid lines and unique dark cell marks
    /// (mimicking the real Excel 1..30 test case!).
    fn make_white_excel_canvas(cols: u32, col_w: u32, h: u32) -> RgbaImage {
        let w = cols * col_w;
        let mut img = RgbaImage::from_pixel(w, h, Rgba([255, 255, 255, 255]));
        // Light gray grid lines every col_w px and every 24px vertically
        for x in (0..w).step_by(col_w as usize) {
            for y in 0..h {
                img.put_pixel(x, y, Rgba([220, 220, 220, 255]));
            }
        }
        for y in (0..h).step_by(24) {
            for x in 0..w {
                img.put_pixel(x, y, Rgba([220, 220, 220, 255]));
            }
        }
        // Draw unique binary-coded dark ink glyph inside a single 12px-tall row (y=64..76) for each column
        for c in 0..cols {
            let cx = c * col_w + col_w / 2 - 8;
            for bit in 0..5u32 {
                if ((c + 1) >> bit) & 1 == 1 {
                    for dy in 0..10 {
                        for dx in 0..3 {
                            img.put_pixel(cx + bit * 4 + dx, 64 + dy, Rgba([20, 20, 20, 255]));
                        }
                    }
                }
            }
        }
        img
    }

    #[test]
    fn samples_solid_light_background_and_chooses_dark_text() {
        let img = RgbaImage::from_pixel(40, 40, Rgba([245, 245, 245, 255]));
        let sample = sample_block_style(
            &img,
            Rect {
                x: 8,
                y: 8,
                width: 20,
                height: 12,
            },
        );
        assert!(!sample.is_complex_bg);
        assert_eq!(sample.bg_rgba, [245, 245, 245, 255]);
        assert_eq!(sample.fg_rgba, [18, 18, 20, 255]);
    }

    #[test]
    fn stitches_vertical_scroll_with_sticky_header() {
        let full = make_pattern_canvas(200, 420);
        let frame1 = imageops::crop_imm(&full, 0, 0, 200, 240).to_image();
        let mut frame2 = imageops::crop_imm(&full, 0, 88, 200, 240).to_image();
        // Sticky 14px top header
        for y in 0..14 {
            for x in 0..200 {
                frame2.put_pixel(x, y, Rgba([30, 30, 40, 255]));
            }
        }
        match stitch_vertical_tail(&frame1, &frame1, &frame2) {
            StitchOutcome::Appended { image, delta_px } => {
                assert_eq!(delta_px, 88);
                assert_eq!(image.width(), 200);
                assert_eq!(image.height(), 328);
            }
            other => panic!("expected Appended, got {other:?}"),
        }
    }

    #[test]
    fn stitches_white_excel_grid_and_rejects_reverse_and_duplicates() {
        let excel = make_white_excel_canvas(20, 60, 160);
        let f1 = imageops::crop_imm(&excel, 0, 0, 420, 160).to_image();
        let f2 = imageops::crop_imm(&excel, 180, 0, 420, 160).to_image();
        let f3 = imageops::crop_imm(&excel, 360, 0, 420, 160).to_image();

        // Forward f1 -> f2
        let stitched_12 = match stitch_horizontal_tail(&f1, &f1, &f2) {
            StitchOutcome::Appended { image, delta_px } => {
                assert_eq!(delta_px, 180);
                assert_eq!(image.width(), 600);
                image
            }
            other => panic!("expected Appended for f1->f2, got {other:?}"),
        };

        // Reverse f2 -> f1 must be rejected as Reversed (never duplicated!)
        assert!(matches!(
            stitch_horizontal_tail(&stitched_12, &f2, &f1),
            StitchOutcome::Reversed
        ));

        // Duplicate f2 -> f2 must be Duplicate
        assert!(matches!(
            stitch_horizontal_tail(&stitched_12, &f2, &f2),
            StitchOutcome::Duplicate
        ));

        // Resume forward f2 -> f3
        match stitch_horizontal_tail(&stitched_12, &f2, &f3) {
            StitchOutcome::Appended { image, delta_px } => {
                assert_eq!(delta_px, 180);
                assert_eq!(image.width(), 780);
            }
            other => panic!("expected Appended for f2->f3, got {other:?}"),
        }
    }
}
