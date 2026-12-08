use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const SAMPLE_WINDOW_BYTES: usize = 64 * 1024;
const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;

fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

/// 读取视频文件头 64KB + 尾 64KB + 文件字节总大小，计算 64-bit FNV-1a 快速媒体指纹
pub fn compute_media_hash(path: &Path) -> std::io::Result<(String, u64)> {
    let mut file = File::open(path)?;
    let file_size = file.metadata()?.len();
    let mut hash = FNV_OFFSET_BASIS;

    hash = fnv1a_update(hash, &file_size.to_le_bytes());

    let head_len = std::cmp::min(file_size as usize, SAMPLE_WINDOW_BYTES);
    let mut head_buf = vec![0u8; head_len];
    file.read_exact(&mut head_buf)?;
    hash = fnv1a_update(hash, &head_buf);

    if file_size > SAMPLE_WINDOW_BYTES as u64 {
        let tail_offset = file_size.saturating_sub(SAMPLE_WINDOW_BYTES as u64);
        file.seek(SeekFrom::Start(tail_offset))?;
        let mut tail_buf = vec![0u8; SAMPLE_WINDOW_BYTES];
        let n = file.read(&mut tail_buf)?;
        hash = fnv1a_update(hash, &tail_buf[..n]);
    }

    Ok((format!("{:016x}", hash), file_size))
}

/// 纯文本或演示数据的确定性 FNV-1a 指纹
pub fn compute_bytes_hash(bytes: &[u8]) -> String {
    let mut hash = FNV_OFFSET_BASIS;
    hash = fnv1a_update(hash, &(bytes.len() as u64).to_le_bytes());
    hash = fnv1a_update(hash, bytes);
    format!("{:016x}", hash)
}
