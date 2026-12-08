#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod chunker;
mod db;
mod export;
mod hash;
mod mpv_ipc;
mod subtitle;

use chunker::{build_dialogue_chunks, ChunkerConfig};
use db::{HydratedChunk, LocalStore, MediaRecord};
use export::{build_100ls_json, build_anki_csv, build_markdown_notes};
use hash::{compute_bytes_hash, compute_media_hash};
use mpv_ipc::MpvIpcController;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use subtitle::{parse_subtitle_text, SubtitleSourcePipeline};
use tauri::{Manager, State};

struct AppState {
    store: Mutex<LocalStore>,
    mpv: Mutex<MpvIpcController>,
}

#[derive(Serialize)]
struct LoadedSession {
    source_tag: String,
    media: MediaRecord,
    chunks: Vec<HydratedChunk>,
    mpv_available: bool,
}

#[tauri::command]
fn load_media_file(
    video_path: String,
    whisper_template: Option<String>,
    state: State<'_, AppState>,
) -> Result<LoadedSession, String> {
    let path = PathBuf::from(&video_path);
    if !path.exists() {
        return Err(format!("媒体文件不存在: {}", video_path));
    }
    let (media_hash, file_size) = compute_media_hash(&path).map_err(|e| e.to_string())?;
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "unknown.mp4".to_string());

    let mut store = state.store.lock().map_err(|e| e.to_string())?;

    // Step 1: SQLite 缓存秒级匹配
    if let Some(existing) = store.get_media(&media_hash).map_err(|e| e.to_string())? {
        let chunks = store.list_chunks(&media_hash).map_err(|e| e.to_string())?;
        if !chunks.is_empty() {
            return Ok(LoadedSession {
                source_tag: "sqlite:cache".to_string(),
                media: existing,
                chunks,
                mpv_available: MpvIpcController::is_mpv_available(),
            });
        }
    }

    // Step 2 ~ 4: 外挂清洗 -> FFprobe 内嵌轨 -> Whisper 兜底
    let pipeline = SubtitleSourcePipeline {
        whisper_cli_template: whisper_template,
    };
    let (source_tag, cues) = pipeline.resolve_for_video(&path)?;
    let chunks = build_dialogue_chunks(&cues, &ChunkerConfig::default());
    let duration_ms = chunks.last().map(|c| c.end_time_ms).unwrap_or(0);

    store
        .upsert_media_and_chunks(&media_hash, &file_name, file_size as i64, duration_ms, &chunks)
        .map_err(|e| e.to_string())?;

    let media = store
        .get_media(&media_hash)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "媒体元数据写入失败".to_string())?;
    let hydrated = store.list_chunks(&media_hash).map_err(|e| e.to_string())?;

    Ok(LoadedSession {
        source_tag,
        media,
        chunks: hydrated,
        mpv_available: MpvIpcController::is_mpv_available(),
    })
}

#[tauri::command]
fn load_subtitle_payload(
    file_name: String,
    subtitle_raw: String,
    ext_hint: String,
    state: State<'_, AppState>,
) -> Result<LoadedSession, String> {
    let media_hash = compute_bytes_hash(format!("{}:{}", file_name, subtitle_raw).as_bytes());
    let cues = parse_subtitle_text(&subtitle_raw, &ext_hint);
    if cues.is_empty() {
        return Err("未能从字幕文件中解析出有效对白".to_string());
    }
    let chunks = build_dialogue_chunks(&cues, &ChunkerConfig::default());
    let duration_ms = chunks.last().map(|c| c.end_time_ms).unwrap_or(0);

    let mut store = state.store.lock().map_err(|e| e.to_string())?;
    store
        .upsert_media_and_chunks(
            &media_hash,
            &file_name,
            subtitle_raw.len() as i64,
            duration_ms,
            &chunks,
        )
        .map_err(|e| e.to_string())?;

    let media = store
        .get_media(&media_hash)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "写入媒体记录失败".to_string())?;
    let hydrated = store.list_chunks(&media_hash).map_err(|e| e.to_string())?;

    Ok(LoadedSession {
        source_tag: format!("inline:{}", ext_hint),
        media,
        chunks: hydrated,
        mpv_available: MpvIpcController::is_mpv_available(),
    })
}

#[tauri::command]
fn record_chunk_practice(
    chunk_id: i64,
    add_play: i32,
    backspaces: i32,
    mastered: bool,
    force_flag_hard: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let store = state.store.lock().map_err(|e| e.to_string())?;
    store
        .update_chunk_practice(chunk_id, add_play, backspaces, mastered, force_flag_hard)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn save_training_progress(
    media_hash: String,
    stage: i32,
    last_chunk_id: Option<i64>,
    timeline_offset_ms: f64,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let store = state.store.lock().map_err(|e| e.to_string())?;
    store
        .update_training_progress(&media_hash, stage, last_chunk_id, timeline_offset_ms)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn add_vocab_note(
    chunk_id: i64,
    word: String,
    phonetic: Option<String>,
    definition: Option<String>,
    context_sentence: Option<String>,
    state: State<'_, AppState>,
) -> Result<i64, String> {
    let store = state.store.lock().map_err(|e| e.to_string())?;
    store
        .add_vocabulary(
            chunk_id,
            &word,
            phonetic.as_deref(),
            definition.as_deref(),
            context_sentence.as_deref(),
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn export_bundle(
    media_hash: String,
    format: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let store = state.store.lock().map_err(|e| e.to_string())?;
    let media = store
        .get_media(&media_hash)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "找不到该媒体的训练记录".to_string())?;
    let chunks = store.list_chunks(&media_hash).map_err(|e| e.to_string())?;

    match format.as_str() {
        "100ls.json" => Ok(build_100ls_json(&media, &chunks)),
        "anki.csv" => Ok(build_anki_csv(&media, &chunks, false)),
        "anki-weak.csv" => Ok(build_anki_csv(&media, &chunks, true)),
        "notes.md" => Ok(build_markdown_notes(&media, &chunks)),
        _ => Err(format!("不支持的导出格式: {}", format)),
    }
}

#[tauri::command]
fn mpv_control(
    action: String,
    video_path: Option<String>,
    value_ms: Option<i64>,
    speed: Option<f64>,
    paused: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mut mpv = state.mpv.lock().map_err(|e| e.to_string())?;
    match action.as_str() {
        "launch" => {
            let p = video_path.ok_or_else(|| "缺少视频路径".to_string())?;
            mpv.launch(Path::new(&p))
        }
        "seek" => mpv.seek_ms(value_ms.unwrap_or(0)),
        "pause" => mpv.set_pause(paused.unwrap_or(true)),
        "speed" => mpv.set_speed(speed.unwrap_or(1.0)),
        "quit" => {
            mpv.shutdown();
            Ok(())
        }
        _ => Err(format!("未知 mpv 操作: {}", action)),
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let app_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("100ls-desktop"));
            std::fs::create_dir_all(&app_dir)?;
            let db_path = app_dir.join("100ls_local.sqlite3");
            let store = LocalStore::open(&db_path).expect("初始化 100LS SQLite 数据库失败");
            app.manage(AppState {
                store: Mutex::new(store),
                mpv: Mutex::new(MpvIpcController::new()),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_media_file,
            load_subtitle_payload,
            record_chunk_practice,
            save_training_progress,
            add_vocab_note,
            export_bundle,
            mpv_control
        ])
        .run(tauri::generate_context!())
        .expect("启动 100LS Desktop 失败");
}
