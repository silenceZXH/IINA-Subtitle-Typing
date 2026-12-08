use regex::Regex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RawCue {
    pub start_ms: i64,
    pub end_ms: i64,
    pub en_text: String,
    pub cn_text: Option<String>,
}

/// 解析时间字符串 "00:01:12,500" / "0:01:12.50" -> 毫秒
pub fn parse_timestamp_ms(raw: &str) -> Option<i64> {
    let cleaned = raw.trim().replace(',', ".");
    let parts: Vec<&str> = cleaned.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return None;
    }
    let mut total_sec = 0.0f64;
    for p in parts {
        let v: f64 = p.parse().ok()?;
        total_sec = total_sec * 60.0 + v;
    }
    Some((total_sec * 1000.0).round() as i64)
}

/// 剥离 ASS 标签、HTML 标签以及非对白音效提示（[Music], [Applause], ♪ 等）
pub fn clean_dialogue_line(line: &str) -> String {
    let re_ass = Regex::new(r"\{[^}]*\}").unwrap();
    let re_html = Regex::new(r"<[^>]+>").unwrap();
    let re_sfx_bracket = Regex::new(r"(?i)[\[【(（]\s*(?:music|applause|laughter|sighs?|groans?|cheering|gasps?|音效|音乐|掌声|笑声|叹气)[^\]】)）]*[\]】)）]").unwrap();
    let re_pure_bracket = Regex::new(r"^[\[【(（][^\]】)）]{1,32}[\]】)）]$").unwrap();
    let re_notes = Regex::new(r"[♪♫♬]+").unwrap();
    let re_spaces = Regex::new(r"\s+").unwrap();

    let s = line.replace("\\h", " ");
    let s = re_ass.replace_all(&s, "");
    let s = re_html.replace_all(&s, "");
    let s = re_sfx_bracket.replace_all(&s, "");
    let s = re_notes.replace_all(&s, "");
    let s = re_spaces.replace_all(s.trim(), " ").trim().to_string();

    if s.is_empty() || re_pure_bracket.is_match(&s) {
        return String::new();
    }
    if !s.chars().any(|c| c.is_alphanumeric()) {
        return String::new();
    }
    s
}

fn contains_cjk(s: &str) -> bool {
    s.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
}

fn contains_latin(s: &str) -> bool {
    s.chars().any(|c| c.is_ascii_alphabetic())
}

/// 自动分离中英双语对白行：保证 Stage 2 仅显示中文、Stage 3/4 仅校验纯净英文
pub fn split_bilingual_lines(raw_lines: &[String]) -> Option<(String, Option<String>)> {
    let mut en_parts: Vec<String> = Vec::new();
    let mut cn_parts: Vec<String> = Vec::new();

    for raw in raw_lines {
        for sub in raw.replace("\\N", "\n").replace("\\n", "\n").lines() {
            let cleaned = clean_dialogue_line(sub);
            if cleaned.is_empty() {
                continue;
            }
            if contains_cjk(&cleaned) && !contains_latin(&cleaned) {
                cn_parts.push(cleaned);
            } else if contains_cjk(&cleaned) && contains_latin(&cleaned) {
                // 同一行混排中英文：若中文占比高归入中文，否则保留在英文
                let cjk_count = cleaned.chars().filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c)).count();
                let latin_count = cleaned.chars().filter(|c| c.is_ascii_alphabetic()).count();
                if cjk_count * 2 >= latin_count {
                    cn_parts.push(cleaned);
                } else {
                    en_parts.push(cleaned);
                }
            } else {
                en_parts.push(cleaned);
            }
        }
    }

    if en_parts.is_empty() && cn_parts.is_empty() {
        return None;
    }
    if en_parts.is_empty() {
        // 纯中文字幕兜底
        let fallback = cn_parts.join(" ");
        return Some((fallback.clone(), Some(fallback)));
    }
    let en = en_parts.join(" ");
    let cn = if cn_parts.is_empty() {
        None
    } else {
        Some(cn_parts.join(" "))
    };
    Some((en, cn))
}

pub fn parse_subtitle_text(raw: &str, ext_hint: &str) -> Vec<RawCue> {
    let content = raw.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    if content.trim().is_empty() {
        return Vec::new();
    }
    let lower_ext = ext_hint.to_lowercase();
    let mut cues = if lower_ext.ends_with("ass") || lower_ext.ends_with("ssa") || content.contains("[Events]") {
        parse_ass(&content)
    } else {
        parse_srt_or_vtt(&content)
    };
    cues.sort_by_key(|c| c.start_ms);
    cues
}

fn parse_srt_or_vtt(content: &str) -> Vec<RawCue> {
    let re_header = Regex::new(r"(?i)^WEBVTT[^\n]*\n+").unwrap();
    let re_time = Regex::new(
        r"(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})",
    )
    .unwrap();
    let body = re_header.replace(content, "");
    let re_split = Regex::new(r"\n\s*\n").unwrap();

    let mut result = Vec::new();
    for block in re_split.split(&body) {
        let lines: Vec<&str> = block.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        if lines.len() < 2 {
            continue;
        }
        let mut time_idx = None;
        for (idx, line) in lines.iter().enumerate().take(3) {
            if line.contains("-->") {
                time_idx = Some(idx);
                break;
            }
        }
        let Some(t_idx) = time_idx else { continue };
        let Some(caps) = re_time.captures(lines[t_idx]) else { continue };
        let (Some(start_ms), Some(end_ms)) = (parse_timestamp_ms(&caps[1]), parse_timestamp_ms(&caps[2])) else {
            continue;
        };
        if end_ms <= start_ms {
            continue;
        }
        let text_lines: Vec<String> = lines[t_idx + 1..].iter().map(|s| s.to_string()).collect();
        if let Some((en_text, cn_text)) = split_bilingual_lines(&text_lines) {
            result.push(RawCue {
                start_ms,
                end_ms,
                en_text,
                cn_text,
            });
        }
    }
    result
}

fn parse_ass(content: &str) -> Vec<RawCue> {
    let mut cols: Vec<String> = vec![
        "layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    let mut result = Vec::new();

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.to_lowercase().starts_with("format:") {
            cols = line[7..]
                .split(',')
                .map(|c| c.trim().to_lowercase())
                .collect();
            continue;
        }
        if !line.to_lowercase().starts_with("dialogue:") {
            continue;
        }
        let payload = line[9..].trim();
        let Some(start_idx) = cols.iter().position(|c| c == "start") else { continue };
        let Some(end_idx) = cols.iter().position(|c| c == "end") else { continue };
        let Some(text_idx) = cols.iter().position(|c| c == "text") else { continue };

        let mut parts: Vec<&str> = Vec::with_capacity(cols.len());
        let mut rest = payload;
        for _ in 0..cols.len().saturating_sub(1) {
            if let Some(pos) = rest.find(',') {
                parts.push(&rest[..pos]);
                rest = &rest[pos + 1..];
            } else {
                break;
            }
        }
        parts.push(rest);
        if parts.len() < cols.len() {
            continue;
        }

        let (Some(start_ms), Some(end_ms)) = (
            parse_timestamp_ms(parts[start_idx]),
            parse_timestamp_ms(parts[end_idx]),
        ) else {
            continue;
        };
        if end_ms <= start_ms {
            continue;
        }
        if let Some((en_text, cn_text)) = split_bilingual_lines(&[parts[text_idx].to_string()]) {
            result.push(RawCue {
                start_ms,
                end_ms,
                en_text,
                cn_text,
            });
        }
    }
    result
}

/// SubtitleSourcePipeline 责任链（Step 2 ~ Step 4，Step 1 SQLite 缓存由上层协调）
pub struct SubtitleSourcePipeline {
    pub whisper_cli_template: Option<String>,
}

impl SubtitleSourcePipeline {
    pub fn resolve_for_video(&self, video_path: &Path) -> Result<(String, Vec<RawCue>), String> {
        // Priority 2: 扫描同目录同名外挂字幕 (.srt -> .ass -> .ssa -> .vtt)
        for ext in ["srt", "ass", "ssa", "vtt"] {
            let candidate = video_path.with_extension(ext);
            if candidate.exists() {
                if let Ok(raw) = fs::read_to_string(&candidate) {
                    let cues = parse_subtitle_text(&raw, ext);
                    if !cues.is_empty() {
                        return Ok((format!("external:{}", ext), cues));
                    }
                }
            }
        }

        // Priority 3: FFprobe 探测内嵌软字幕轨 (subrip / ass / mov_text / webvtt) 并用 FFmpeg 抽取为 SRT
        if let Some(cues) = Self::extract_embedded_via_ffmpeg(video_path) {
            if !cues.is_empty() {
                return Ok(("embedded:ffmpeg".to_string(), cues));
            }
        }

        // Priority 4: 外部 Whisper CLI 模板自动转录兜底
        if let Some(tpl) = &self.whisper_cli_template {
            if let Some(cues) = Self::run_external_whisper(video_path, tpl) {
                if !cues.is_empty() {
                    return Ok(("whisper:cli".to_string(), cues));
                }
            }
        }

        Err("未找到外挂字幕 (.srt/.ass/.vtt)，且未探测到可抽取的内嵌软字幕轨".to_string())
    }

    fn extract_embedded_via_ffmpeg(video_path: &Path) -> Option<Vec<RawCue>> {
        let probe = Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "s",
                "-show_entries",
                "stream=index,codec_name",
                "-of",
                "csv=p=0",
            ])
            .arg(video_path)
            .output()
            .ok()?;

        if !probe.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&probe.stdout);
        let mut target_stream_index: Option<String> = None;
        for line in stdout.lines() {
            let cols: Vec<&str> = line.trim().split(',').collect();
            if cols.len() >= 2 {
                let codec = cols[1].to_lowercase();
                if ["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"].contains(&codec.as_str()) {
                    target_stream_index = Some(cols[0].to_string());
                    break;
                }
            }
        }

        let stream_idx = target_stream_index?;
        let extract = Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(video_path)
            .args(["-map", &format!("0:{}", stream_idx), "-f", "srt", "-"])
            .output()
            .ok()?;

        if !extract.status.success() {
            return None;
        }
        let srt_text = String::from_utf8_lossy(&extract.stdout);
        Some(parse_subtitle_text(&srt_text, "srt"))
    }

    fn run_external_whisper(video_path: &Path, template: &str) -> Option<Vec<RawCue>> {
        let out_dir: PathBuf = video_path.parent()?.to_path_buf();
        let cmd_line = template
            .replace("{video_path}", &format!("\"{}\"", video_path.display()))
            .replace("{output_dir}", &format!("\"{}\"", out_dir.display()));

        let status = if cfg!(target_os = "windows") {
            Command::new("cmd").args(["/C", &cmd_line]).status().ok()?
        } else {
            Command::new("sh").args(["-c", &cmd_line]).status().ok()?
        };
        if !status.success() {
            return None;
        }
        let generated_srt = video_path.with_extension("srt");
        let raw = fs::read_to_string(generated_srt).ok()?;
        Some(parse_subtitle_text(&raw, "srt"))
    }
}
