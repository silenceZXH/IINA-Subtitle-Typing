use crate::db::{HydratedChunk, MediaRecord};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ls100Package {
    pub schema_version: String,
    pub meta: Ls100Meta,
    pub training_state: Ls100TrainingState,
    pub scenes: Vec<Ls100Scene>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ls100Meta {
    pub media_hash: String,
    pub file_name: String,
    pub timeline_offset_ms: f64,
    pub total_scenes: usize,
    pub total_chunks: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ls100TrainingState {
    pub current_stage: i32,
    pub last_chunk_index: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ls100Scene {
    pub scene_index: i32,
    pub title: String,
    pub chunks: Vec<Ls100ChunkItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ls100ChunkItem {
    pub chunk_index: i32,
    pub start_ms: i64,
    pub end_ms: i64,
    pub en: String,
    pub cn: Option<String>,
    pub is_flagged_hard: bool,
    pub backspace_count: i32,
    pub vocabulary: Vec<Ls100Vocab>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ls100Vocab {
    pub word: String,
    pub phonetic: Option<String>,
    pub definition: Option<String>,
}

/// 导出跨端 `.100ls.json` v1.0.0 标准包（桌面微调 -> Android TV 直接加载）
pub fn build_100ls_json(media: &MediaRecord, chunks: &[HydratedChunk]) -> String {
    let mut grouped: BTreeMap<i32, Vec<Ls100ChunkItem>> = BTreeMap::new();
    let mut last_chunk_index = 1;

    for c in chunks {
        if Some(c.id) == media.last_played_chunk_id {
            last_chunk_index = c.chunk_index;
        }
        grouped
            .entry(c.scene_index)
            .or_default()
            .push(Ls100ChunkItem {
                chunk_index: c.chunk_index,
                start_ms: c.start_time_ms,
                end_ms: c.end_time_ms,
                en: c.en_text.clone(),
                cn: c.cn_text.clone(),
                is_flagged_hard: c.is_flagged_hard,
                backspace_count: c.backspace_count,
                vocabulary: c
                    .vocabulary
                    .iter()
                    .map(|v| Ls100Vocab {
                        word: v.word.clone(),
                        phonetic: v.phonetic.clone(),
                        definition: v.definition.clone(),
                    })
                    .collect(),
            });
    }

    let scenes: Vec<Ls100Scene> = grouped
        .into_iter()
        .map(|(scene_index, items)| Ls100Scene {
            scene_index,
            title: format!("Scene {}", scene_index),
            chunks: items,
        })
        .collect();

    let pkg = Ls100Package {
        schema_version: "1.0.0".to_string(),
        meta: Ls100Meta {
            media_hash: media.media_hash.clone(),
            file_name: media.file_name.clone(),
            timeline_offset_ms: media.timeline_offset_ms,
            total_scenes: scenes.len(),
            total_chunks: chunks.len(),
        },
        training_state: Ls100TrainingState {
            current_stage: media.current_stage,
            last_chunk_index,
        },
        scenes,
    };

    serde_json::to_string_pretty(&pkg).unwrap_or_else(|_| "{}".to_string())
}

fn csv_escape(s: &str) -> String {
    let escaped = s.replace('"', "\"\"");
    format!("\"{}\"", escaped)
}

fn format_mmss(ms: i64) -> String {
    let total_sec = (ms.max(0)) / 1000;
    let mins = total_sec / 60;
    let secs = total_sec % 60;
    format!("{:02}:{:02}", mins, secs)
}

/// 导出 Anki 记忆卡片 CSV（英文台词、中文释义、相对切片标识、所属大幕与生词注释）
pub fn build_anki_csv(media: &MediaRecord, chunks: &[HydratedChunk], only_weak: bool) -> String {
    let mut lines = vec!["Front_English,Back_Chinese,Timestamp_Clip,Scene_Tag,Vocab_Notes".to_string()];
    for c in chunks {
        if only_weak && !c.is_flagged_hard && c.vocabulary.is_empty() {
            continue;
        }
        let clip_ref = format!(
            "{}#t={}-{}",
            media.file_name,
            format_mmss(c.start_time_ms),
            format_mmss(c.end_time_ms)
        );
        let scene_tag = format!(
            "100LS::Scene_{}{}",
            c.scene_index,
            if c.is_flagged_hard { " WeakPoint" } else { "" }
        );
        let vocab_str = c
            .vocabulary
            .iter()
            .map(|v| {
                format!(
                    "{} [{}] {}",
                    v.word,
                    v.phonetic.as_deref().unwrap_or(""),
                    v.definition.as_deref().unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join(" | ");
        lines.push(format!(
            "{},{},{},{},{}",
            csv_escape(&c.en_text),
            csv_escape(c.cn_text.as_deref().unwrap_or("")),
            csv_escape(&clip_ref),
            csv_escape(&scene_tag),
            csv_escape(&vocab_str),
        ));
    }
    lines.join("\n")
}

/// 导出排版精美的 Markdown 精听复盘笔记
pub fn build_markdown_notes(media: &MediaRecord, chunks: &[HydratedChunk]) -> String {
    let weak_count = chunks.iter().filter(|c| c.is_flagged_hard).count();
    let mastered_count = chunks.iter().filter(|c| c.is_mastered).count();
    let mut out = String::new();
    out.push_str(&format!("# 100LS 精听与跟读笔记 — {}\n\n", media.file_name));
    out.push_str(&format!(
        "- **媒体指纹**：`{}`\n- **总对白块**：{} 块 | **已攻克**：{} 块 | **薄弱句集训营**：{} 块\n- **当前训练阶段**：Stage {}\n\n---\n\n",
        media.media_hash,
        chunks.len(),
        mastered_count,
        weak_count,
        media.current_stage
    ));

    let mut current_scene = -1;
    for c in chunks {
        if !c.is_flagged_hard && c.vocabulary.is_empty() {
            continue;
        }
        if c.scene_index != current_scene {
            current_scene = c.scene_index;
            out.push_str(&format!("## Scene {}\n\n", current_scene));
        }
        let badge = if c.is_flagged_hard { "🔥 **[薄弱句]** " } else { "" };
        out.push_str(&format!(
            "### {}#{} ({} ~ {})\n\n",
            badge,
            c.chunk_index,
            format_mmss(c.start_time_ms),
            format_mmss(c.end_time_ms)
        ));
        out.push_str(&format!("> **EN**: {}\n>\n", c.en_text));
        if let Some(cn) = &c.cn_text {
            out.push_str(&format!("> **CN**: {}\n", cn));
        }
        out.push('\n');
        if !c.vocabulary.is_empty() {
            out.push_str("**重点生词**：\n");
            for v in &c.vocabulary {
                out.push_str(&format!(
                    "- **{}** `/{}/` — {}\n",
                    v.word,
                    v.phonetic.as_deref().unwrap_or("-"),
                    v.definition.as_deref().unwrap_or("")
                ));
            }
            out.push('\n');
        }
    }
    out
}
