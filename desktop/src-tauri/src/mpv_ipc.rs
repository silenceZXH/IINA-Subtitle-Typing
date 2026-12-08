use serde_json::json;
use std::io::Write;
use std::path::Path;
use std::process::{Child, Command, Stdio};

/// 跨平台 mpv JSON-IPC 控制器（支持 macOS Unix Socket 与 Windows Named Pipe）
/// 启用硬件解码 (--hwdec=auto) 与 scaletempo2 不变调变速滤镜
pub struct MpvIpcController {
    child: Option<Child>,
    ipc_path: String,
}

impl MpvIpcController {
    pub fn new() -> Self {
        let ipc_path = if cfg!(target_os = "windows") {
            r"\\.\pipe\100ls-mpv-ipc".to_string()
        } else {
            format!("/tmp/100ls-mpv-{}.sock", std::process::id())
        };
        Self {
            child: None,
            ipc_path,
        }
    }

    pub fn is_mpv_available() -> bool {
        Command::new("mpv")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    pub fn launch(&mut self, video_path: &Path) -> Result<(), String> {
        self.shutdown();
        let child = Command::new("mpv")
            .arg(format!("--input-ipc-server={}", self.ipc_path))
            .args([
                "--hwdec=auto",
                "--af=scaletempo2",
                "--keep-open=yes",
                "--sub-visibility=no",
                "--osc=no",
                "--title=100LS Native Decoder Viewport",
            ])
            .arg(video_path)
            .spawn()
            .map_err(|e| format!("无法启动 mpv 硬解内核: {}", e))?;
        self.child = Some(child);
        Ok(())
    }

    pub fn send_command(&self, args: serde_json::Value) -> Result<(), String> {
        let payload = format!("{}\n", json!({ "command": args }));
        #[cfg(unix)]
        {
            use std::os::unix::net::UnixStream;
            let mut stream = UnixStream::connect(&self.ipc_path)
                .map_err(|e| format!("连接 mpv IPC 失败: {}", e))?;
            stream
                .write_all(payload.as_bytes())
                .map_err(|e| format!("发送 mpv 指令失败: {}", e))?;
            Ok(())
        }
        #[cfg(windows)]
        {
            use std::fs::OpenOptions;
            let mut pipe = OpenOptions::new()
                .write(true)
                .open(&self.ipc_path)
                .map_err(|e| format!("连接 Windows mpv Named Pipe 失败: {}", e))?;
            pipe.write_all(payload.as_bytes())
                .map_err(|e| format!("发送 mpv 指令失败: {}", e))?;
            Ok(())
        }
    }

    pub fn seek_ms(&self, ms: i64) -> Result<(), String> {
        let secs = (ms.max(0) as f64) / 1000.0;
        self.send_command(json!(["seek", secs, "absolute+exact"]))
    }

    pub fn set_pause(&self, paused: bool) -> Result<(), String> {
        self.send_command(json!(["set_property", "pause", paused]))
    }

    pub fn set_speed(&self, speed: f64) -> Result<(), String> {
        let clamped = speed.clamp(0.5, 1.5);
        self.send_command(json!(["set_property", "speed", clamped]))
    }

    pub fn shutdown(&mut self) {
        let _ = self.send_command(json!(["quit"]));
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
        }
        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(&self.ipc_path);
        }
    }
}

impl Drop for MpvIpcController {
    fn drop(&mut self) {
        self.shutdown();
    }
}
