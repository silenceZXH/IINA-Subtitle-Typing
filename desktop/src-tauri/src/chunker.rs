use crate::subtitle::RawCue;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkerConfig {
    /// 连续语音判定阈值（默认 2200ms）
    pub merge_gap_ms: i64,
    /// 短句叹词吸附阈值（默认 800ms）
    pub short_utterance_ms: i64,
    /// 单块最大累计时长熔断上限（默认 18000ms）
    pub max_chunk_duration_ms: i64,
    /// 单块最大句子数熔断上限（默认 4 句）
    pub max_sentences_per_chunk: usize,
    /// 大幕切分静默阈值（默认 5000ms）
    pub scene_gap_ms: i64,
    /// 起点前移呼吸缓冲垫（默认 400ms）
    pub lead_in_ms: i64,
    /// 终点后延呼吸缓冲垫（默认 600ms）
    pub tail_out_ms: i64,
}

impl Default for ChunkerConfig {
    fn default() -> Self {
        Self {
            merge_gap_ms: 2200,
            short_utterance_ms: 800,
            max_chunk_duration_ms: 18_000,
            max_sentences_per_chunk: 4,
            scene_gap_ms: 5000,
            lead_in_ms: 400,
            tail_out_ms: 600,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DialogueChunk {
    pub scene_index: i32,
    pub chunk_index: i32,
    pub start_time_ms: i64,
    pub end_time_ms: i64,
    pub play_start_ms: i64,
    pub play_end_ms: i64,
    pub en_text: String,
    pub cn_text: Option<String>,
    pub is_merged: bool,
    pub sentence_count: usize,
}

fn ends_with_terminal_punct(s: &str) -> bool {
    s.trim_end().ends_with(['.', '?', '!', '"', '”'])
}

/// 智能切分与连续对话合并引擎（Dialogue Chunker）
pub fn build_dialogue_chunks(cues: &[RawCue], cfg: &ChunkerConfig) -> Vec<DialogueChunk> {
    if cues.is_empty() {
        return Vec::new();
    }

    let mut chunks: Vec<DialogueChunk> = Vec::new();
    let mut current_scene: i32 = 1;
    let mut chunk_counter: i32 = 0;

    let mut idx = 0;
    while idx < cues.len() {
        if idx > 0 {
            let prev_end = cues[idx - 1].end_ms;
            if cues[idx].start_ms - prev_end >= cfg.scene_gap_ms {
                current_scene += 1;
            }
        }

        let first = &cues[idx];
        let mut group_start = first.start_ms;
        let mut group_end = first.end_ms;
        let mut en_list = vec![first.en_text.clone()];
        let mut cn_list: Vec<String> = first.cn_text.iter().cloned().collect();
        let mut count = 1usize;

        while idx + 1 < cues.len() {
            let prev = &cues[idx];
            let next = &cues[idx + 1];
            let gap = next.start_ms - prev.end_ms;

            // 大幕切换边界绝对不跨幕合并
            if gap >= cfg.scene_gap_ms {
                break;
            }

            let prev_duration = prev.end_ms - prev.start_ms;
            let is_short_interjection = prev_duration < cfg.short_utterance_ms;
            let within_dialogue_gap = gap <= cfg.merge_gap_ms;

            if !is_short_interjection && !within_dialogue_gap {
                break;
            }

            let projected_duration = next.end_ms - group_start;
            let projected_count = count + 1;

            // 安全熔断：超过 18s 或超过 4 句强制截断
            if projected_duration > cfg.max_chunk_duration_ms
                || projected_count > cfg.max_sentences_per_chunk
            {
                break;
            }

            // 若当前已满 2 句且上一句以完整句末标点结尾、且间隔超过 1.1s，则自然断句避免过长打字负担
            if count >= 2 && !is_short_interjection && ends_with_terminal_punct(&prev.en_text) && gap > 1100 {
                break;
            }

            idx += 1;
            group_end = next.end_ms.max(group_end);
            en_list.push(next.en_text.clone());
            if let Some(cn) = &next.cn_text {
                cn_list.push(cn.clone());
            }
            count += 1;
        }

        if group_start < 0 {
            group_start = 0;
        }
        chunk_counter += 1;

        let prev_chunk_end = chunks.last().map(|c| c.end_time_ms).unwrap_or(0);
        let next_cue_start = cues.get(idx + 1).map(|c| c.start_ms).unwrap_or(i64::MAX);

        // 呼吸缓冲垫：前移 400ms (lead_in)，后延 600ms (tail_out)，且不越过邻句边界产生串音
        let play_start_ms = (group_start - cfg.lead_in_ms)
            .max(0)
            .max(prev_chunk_end.min(group_start));
        let play_end_ms = (group_end + cfg.tail_out_ms).min(next_cue_start.max(group_end));

        chunks.push(DialogueChunk {
            scene_index: current_scene,
            chunk_index: chunk_counter,
            start_time_ms: group_start,
            end_time_ms: group_end,
            play_start_ms,
            play_end_ms,
            en_text: en_list.join(" "),
            cn_text: if cn_list.is_empty() {
                None
            } else {
                Some(cn_list.join(" "))
            },
            is_merged: count > 1,
            sentence_count: count,
        });

        idx += 1;
    }

    chunks
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subtitle::parse_subtitle_text;

    #[test]
    fn test_pipeline_cleaning_bilingual_and_chunker() {
        let sample_srt = r#"
1
00:00:01,000 --> 00:00:02,000
[Music]

2
00:00:03,000 --> 00:00:03,500
<i>Oh!</i>
哦！

3
00:00:04,200 --> 00:00:06,500
There's nothing to tell!
没什么好说的！

4
00:00:07,200 --> 00:00:09,600
He's just some guy I work with!
他不过是个我一起共事的家伙！

5
00:00:16,000 --> 00:00:18,400
C'mon, you're going out with the guy!
得了吧，你都要跟他约会了！
"#;
        let cues = parse_subtitle_text(sample_srt, "srt");
        // [Music] 被过滤，剩余 4 条有效对白
        assert_eq!(cues.len(), 4);
        assert_eq!(cues[0].en_text, "Oh!");
        assert_eq!(cues[0].cn_text.as_deref(), Some("哦！"));

        let chunks = build_dialogue_chunks(&cues, &ChunkerConfig::default());
        // 前 3 句间隔均 <= 2.2s 合并为 Scene 1 Chunk 1；第 4 句间隔 6.4s >= 5.0s 切入 Scene 2 Chunk 2
        assert_eq!(chunks.len(), 2);
        assert!(chunks[0].is_merged);
        assert_eq!(chunks[0].scene_index, 1);
        assert_eq!(chunks[1].scene_index, 2);
        assert_eq!(chunks[0].play_start_ms, 2600); // 3000 - 400ms lead_in
    }
}
