use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use uuid::Uuid;

/// Normalized pixel bounding box: [x, y, width, height].
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct BBox {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrBlock {
    pub id: String,
    pub text: String,
    pub bbox: BBox,
    pub confidence: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrResult {
    pub full_text: String,
    pub blocks: Vec<OcrBlock>,
    pub merged_blocks: Vec<OcrBlock>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct WorkerRequest {
    pub id: String,
    pub image_path: String,
    pub languages: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct WorkerResponse {
    pub id: String,
    pub ok: bool,
    pub error: Option<String>,
    pub blocks: Vec<OcrBlock>,
}

/// Merge adjacent OCR lines into coherent paragraph blocks for both
/// smart line-break removal and Original Image Translation.
pub fn merge_text_blocks(mut lines: Vec<OcrBlock>) -> Vec<OcrBlock> {
    if lines.is_empty() {
        return Vec::new();
    }
    lines.sort_by(|a, b| {
        a.bbox
            .y
            .partial_cmp(&b.bbox.y)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a.bbox
                    .x
                    .partial_cmp(&b.bbox.x)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });

    let mut merged: Vec<OcrBlock> = Vec::new();
    for line in lines {
        if let Some(prev) = merged.last_mut() {
            let line_h = prev.bbox.height.max(line.bbox.height).max(1.0);
            let vertical_gap = line.bbox.y - (prev.bbox.y + prev.bbox.height);
            let horiz_overlap = (prev.bbox.x + prev.bbox.width).min(line.bbox.x + line.bbox.width)
                - prev.bbox.x.max(line.bbox.x);
            let min_w = prev.bbox.width.min(line.bbox.width).max(1.0);
            let aligned_left = (prev.bbox.x - line.bbox.x).abs() <= line_h * 1.5;

            if vertical_gap >= -line_h * 0.3
                && vertical_gap <= line_h * 0.85
                && (horiz_overlap / min_w > 0.35 || aligned_left)
            {
                let joiner = if ends_with_cjk(&prev.text) && starts_with_cjk(&line.text) {
                    ""
                } else {
                    " "
                };
                prev.text = format!("{}{}{}", prev.text.trim_end(), joiner, line.text.trim_start());
                let x0 = prev.bbox.x.min(line.bbox.x);
                let y0 = prev.bbox.y.min(line.bbox.y);
                let x1 = (prev.bbox.x + prev.bbox.width).max(line.bbox.x + line.bbox.width);
                let y1 = (prev.bbox.y + prev.bbox.height).max(line.bbox.y + line.bbox.height);
                prev.bbox = BBox {
                    x: x0,
                    y: y0,
                    width: x1 - x0,
                    height: y1 - y0,
                };
                prev.confidence = (prev.confidence + line.confidence) / 2.0;
                continue;
            }
        }
        merged.push(line);
    }

    merged
}

fn ends_with_cjk(s: &str) -> bool {
    s.trim_end().chars().last().map(is_cjk).unwrap_or(false)
}

fn starts_with_cjk(s: &str) -> bool {
    s.trim_start().chars().next().map(is_cjk).unwrap_or(false)
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF)
}

/// Persistent sidecar client communicating over newline-delimited JSON.
pub struct OcrWorkerClient {
    bin_path: PathBuf,
    child: Option<(Child, ChildStdin, BufReader<ChildStdout>)>,
}

impl OcrWorkerClient {
    pub fn new(bin_path: impl AsRef<Path>) -> Self {
        Self {
            bin_path: bin_path.as_ref().to_path_buf(),
            child: None,
        }
    }

    fn ensure_started(&mut self) -> Result<()> {
        if let Some((child, _, _)) = &mut self.child {
            if child.try_wait()?.is_none() {
                return Ok(());
            }
            self.child = None;
        }

        let mut cmd = Command::new(&self.bin_path);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to spawn ocr-worker at {}", self.bin_path.display()))?;

        let stdin = child.stdin.take().context("missing ocr-worker stdin")?;
        let stdout = child.stdout.take().context("missing ocr-worker stdout")?;
        self.child = Some((child, stdin, BufReader::new(stdout)));
        Ok(())
    }

    pub fn recognize(&mut self, image_path: &Path, languages: Vec<String>) -> Result<OcrResult> {
        self.ensure_started()?;
        let (_, stdin, stdout) = self.child.as_mut().context("ocr-worker not started")?;

        let req = WorkerRequest {
            id: Uuid::new_v4().to_string(),
            image_path: image_path.to_string_lossy().to_string(),
            languages,
        };
        let mut line = serde_json::to_string(&req)?;
        line.push('\n');
        stdin.write_all(line.as_bytes())?;
        stdin.flush()?;

        let mut resp_line = String::new();
        stdout.read_line(&mut resp_line)?;
        if resp_line.trim().is_empty() {
            self.child = None;
            anyhow::bail!("ocr-worker exited unexpectedly");
        }

        let resp: WorkerResponse =
            serde_json::from_str(&resp_line).context("invalid JSON response from ocr-worker")?;
        if !resp.ok {
            anyhow::bail!(
                "ocr-worker failed: {}",
                resp.error.unwrap_or_else(|| "unknown error".into())
            );
        }

        let merged_blocks = merge_text_blocks(resp.blocks.clone());
        let full_text = merged_blocks
            .iter()
            .map(|b| b.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");

        Ok(OcrResult {
            full_text,
            blocks: resp.blocks,
            merged_blocks,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_adjacent_english_and_cjk_lines() {
        let lines = vec![
            OcrBlock {
                id: "1".into(),
                text: "Hello".into(),
                bbox: BBox { x: 10.0, y: 10.0, width: 80.0, height: 20.0 },
                confidence: 0.99,
            },
            OcrBlock {
                id: "2".into(),
                text: "world".into(),
                bbox: BBox { x: 10.0, y: 34.0, width: 75.0, height: 20.0 },
                confidence: 0.95,
            },
        ];
        let merged = merge_text_blocks(lines);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].text, "Hello world");
        assert_eq!(merged[0].bbox.height, 44.0);
    }
}
