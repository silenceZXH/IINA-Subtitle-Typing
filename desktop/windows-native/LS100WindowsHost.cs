#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Threading;

namespace LS100Windows
{
    public sealed class RawCue
    {
        public long StartMs { get; set; }
        public long EndMs { get; set; }
        public string EnText { get; set; } = "";
        public string? CnText { get; set; }
    }

    public sealed class VocabEntry
    {
        [JsonPropertyName("id")] public long Id { get; set; }
        [JsonPropertyName("chunkId")] public long ChunkId { get; set; }
        [JsonPropertyName("word")] public string Word { get; set; } = "";
        [JsonPropertyName("phonetic")] public string? Phonetic { get; set; }
        [JsonPropertyName("definition")] public string? Definition { get; set; }
        [JsonPropertyName("contextSentence")] public string? ContextSentence { get; set; }
    }

    public sealed class ChunkRecord
    {
        [JsonPropertyName("id")] public long Id { get; set; }
        [JsonPropertyName("mediaHash")] public string MediaHash { get; set; } = "";
        [JsonPropertyName("sceneIndex")] public int SceneIndex { get; set; }
        [JsonPropertyName("chunkIndex")] public int ChunkIndex { get; set; }
        [JsonPropertyName("startTimeMs")] public long StartTimeMs { get; set; }
        [JsonPropertyName("endTimeMs")] public long EndTimeMs { get; set; }
        [JsonPropertyName("playStartMs")] public long PlayStartMs { get; set; }
        [JsonPropertyName("playEndMs")] public long PlayEndMs { get; set; }
        [JsonPropertyName("enText")] public string EnText { get; set; } = "";
        [JsonPropertyName("cnText")] public string? CnText { get; set; }
        [JsonPropertyName("isMerged")] public bool IsMerged { get; set; }
        [JsonPropertyName("playCount")] public int PlayCount { get; set; }
        [JsonPropertyName("backspaceCount")] public int BackspaceCount { get; set; }
        [JsonPropertyName("isMastered")] public bool IsMastered { get; set; }
        [JsonPropertyName("isFlaggedHard")] public bool IsFlaggedHard { get; set; }
        [JsonPropertyName("vocabulary")] public List<VocabEntry> Vocabulary { get; set; } = new();
    }

    public sealed class MediaMeta
    {
        [JsonPropertyName("mediaHash")] public string MediaHash { get; set; } = "";
        [JsonPropertyName("fileName")] public string FileName { get; set; } = "";
        [JsonPropertyName("fileSize")] public long FileSize { get; set; }
        [JsonPropertyName("durationMs")] public long DurationMs { get; set; }
        [JsonPropertyName("timelineOffsetMs")] public double TimelineOffsetMs { get; set; }
        [JsonPropertyName("currentStage")] public int CurrentStage { get; set; } = 4;
        [JsonPropertyName("lastPlayedChunkId")] public long? LastPlayedChunkId { get; set; }
        [JsonPropertyName("updatedAt")] public long UpdatedAt { get; set; }
    }

    public sealed class SessionData
    {
        [JsonPropertyName("media")] public MediaMeta Media { get; set; } = new();
        [JsonPropertyName("chunks")] public List<ChunkRecord> Chunks { get; set; } = new();
    }

    public sealed class PersistedDatabase
    {
        public long NextChunkId { get; set; } = 1;
        public long NextVocabId { get; set; } = 1;
        public Dictionary<string, SessionData> Sessions { get; set; } = new();
    }

    public static class Engine
    {
        private const int SampleWindow = 64 * 1024;
        private const ulong FnvOffset = 0xcbf29ce484222325UL;
        private const ulong FnvPrime = 0x100000001b3UL;

        public static string ComputeMediaHash(string filePath)
        {
            var info = new FileInfo(filePath);
            ulong len = (ulong)info.Length;
            ulong hash = FnvOffset;
            ulong sizeBits = len;
            for (int i = 0; i < 8; i++)
            {
                hash = (hash ^ (sizeBits & 0xffUL)) * FnvPrime;
                sizeBits >>= 8;
            }
            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
            int headLen = (int)Math.Min((long)SampleWindow, info.Length);
            byte[] head = new byte[headLen];
            int r1 = fs.Read(head, 0, headLen);
            for (int i = 0; i < r1; i++) hash = (hash ^ head[i]) * FnvPrime;

            if (info.Length > SampleWindow)
            {
                fs.Seek(info.Length - SampleWindow, SeekOrigin.Begin);
                byte[] tail = new byte[SampleWindow];
                int r2 = fs.Read(tail, 0, SampleWindow);
                for (int i = 0; i < r2; i++) hash = (hash ^ tail[i]) * FnvPrime;
            }
            return hash.ToString("x16");
        }

        public static string ComputeStringHash(string text)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(text);
            ulong len = (ulong)bytes.Length;
            ulong hash = FnvOffset;
            for (int i = 0; i < 8; i++)
            {
                hash = (hash ^ (len & 0xffUL)) * FnvPrime;
                len >>= 8;
            }
            foreach (byte b in bytes) hash = (hash ^ b) * FnvPrime;
            return hash.ToString("x16");
        }

        public static long? ParseTimestampMs(string raw)
        {
            string[] parts = raw.Trim().Replace(',', '.').Split(':');
            if (parts.Length < 2 || parts.Length > 3) return null;
            double sec = 0;
            foreach (string p in parts)
            {
                if (!double.TryParse(p, NumberStyles.Float, CultureInfo.InvariantCulture, out double v))
                    return null;
                sec = sec * 60.0 + v;
            }
            return (long)Math.Round(sec * 1000.0);
        }

        public static string CleanLine(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return "";
            string s = raw.Replace("\\h", " ");
            s = Regex.Replace(s, @"\{[^}]*\}", "");
            s = Regex.Replace(s, @"<[^>]+>", "");
            s = Regex.Replace(s, @"(?i)[\[【(（]\s*(?:music|applause|laughter|sighs?|groans?|音效|音乐|掌声)[^\]】)）]*[\]】)）]", "");
            s = Regex.Replace(s, @"[♪♫♬]+", "");
            s = Regex.Replace(s, @"\s+", " ").Trim();
            if (s.Length == 0 || Regex.IsMatch(s, @"^[\[【(（][^\]】)）]{1,32}[\]】)）]$")) return "";
            return s.Any(char.IsLetterOrDigit) ? s : "";
        }

        public static (string en, string? cn)? SplitBilingual(IEnumerable<string> lines)
        {
            var en = new List<string>();
            var cn = new List<string>();
            foreach (string line in lines)
            {
                foreach (string sub in line.Replace("\\N", "\n").Replace("\\n", "\n").Split('\n'))
                {
                    string c = CleanLine(sub);
                    if (c.Length == 0) continue;
                    bool hasCjk = c.Any(ch => ch >= '\u4e00' && ch <= '\u9fff');
                    bool hasLat = c.Any(ch => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'));
                    if (hasCjk && !hasLat) cn.Add(c);
                    else en.Add(c);
                }
            }
            if (en.Count == 0 && cn.Count == 0) return null;
            if (en.Count == 0)
            {
                string fb = string.Join(" ", cn);
                return (fb, fb);
            }
            return (string.Join(" ", en), cn.Count > 0 ? string.Join(" ", cn) : null);
        }

        public static List<RawCue> ParseSubtitle(string raw, string extHint)
        {
            string norm = (raw ?? "").TrimStart('\uFEFF').Replace("\r\n", "\n").Replace('\r', '\n');
            if (string.IsNullOrWhiteSpace(norm)) return new();
            string low = (extHint ?? "srt").ToLowerInvariant();
            List<RawCue> cues = (low.EndsWith("ass") || low.EndsWith("ssa") || norm.Contains("[Events]"))
                ? ParseAss(norm)
                : ParseSrtOrVtt(norm);
            cues.Sort((a, b) => a.StartMs.CompareTo(b.StartMs));
            return cues;
        }

        private static List<RawCue> ParseSrtOrVtt(string content)
        {
            string body = Regex.Replace(content, @"(?i)^WEBVTT[^\n]*\n+", "");
            var timeRe = new Regex(@"(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}|\d{1,2}:\d{2}[,.]\d{1,3})");
            var res = new List<RawCue>();
            foreach (string block in Regex.Split(body, @"\n\s*\n"))
            {
                var lines = block.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0).ToList();
                if (lines.Count < 2) continue;
                int tIdx = lines.Take(3).ToList().FindIndex(l => l.Contains("-->"));
                if (tIdx < 0) continue;
                var m = timeRe.Match(lines[tIdx]);
                if (!m.Success) continue;
                long? s = ParseTimestampMs(m.Groups[1].Value);
                long? e = ParseTimestampMs(m.Groups[2].Value);
                if (s == null || e == null || e <= s) continue;
                var sp = SplitBilingual(lines.Skip(tIdx + 1));
                if (sp != null) res.Add(new RawCue { StartMs = s.Value, EndMs = e.Value, EnText = sp.Value.en, CnText = sp.Value.cn });
            }
            return res;
        }

        private static List<RawCue> ParseAss(string content)
        {
            string[] cols = { "layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text" };
            var res = new List<RawCue>();
            foreach (string rawLine in content.Split('\n'))
            {
                string line = rawLine.Trim();
                if (line.StartsWith("Format:", StringComparison.OrdinalIgnoreCase))
                {
                    cols = line.Substring(7).Split(',').Select(c => c.Trim().ToLowerInvariant()).ToArray();
                    continue;
                }
                if (!line.StartsWith("Dialogue:", StringComparison.OrdinalIgnoreCase)) continue;
                string payload = line.Substring(9).Trim();
                int sIdx = Array.IndexOf(cols, "start");
                int eIdx = Array.IndexOf(cols, "end");
                int tIdx = Array.IndexOf(cols, "text");
                if (sIdx < 0 || eIdx < 0 || tIdx < 0) continue;

                var parts = new List<string>();
                int cur = 0;
                for (int i = 0; i < cols.Length - 1; i++)
                {
                    int comma = payload.IndexOf(',', cur);
                    if (comma < 0) break;
                    parts.Add(payload.Substring(cur, comma - cur));
                    cur = comma + 1;
                }
                parts.Add(payload.Substring(cur));
                if (parts.Count < cols.Length) continue;

                long? s = ParseTimestampMs(parts[sIdx]);
                long? e = ParseTimestampMs(parts[eIdx]);
                if (s == null || e == null || e <= s) continue;
                var sp = SplitBilingual(new[] { parts[tIdx] });
                if (sp != null) res.Add(new RawCue { StartMs = s.Value, EndMs = e.Value, EnText = sp.Value.en, CnText = sp.Value.cn });
            }
            return res;
        }

        public static List<ChunkRecord> BuildChunks(List<RawCue> cues, string mediaHash, ref long idSeq)
        {
            var outList = new List<ChunkRecord>();
            if (cues.Count == 0) return outList;
            int scene = 1;
            int chunkNum = 0;
            int i = 0;
            while (i < cues.Count)
            {
                if (i > 0 && cues[i].StartMs - cues[i - 1].EndMs >= 5000L) scene++;
                long start = Math.Max(0L, cues[i].StartMs);
                long end = cues[i].EndMs;
                var enList = new List<string> { cues[i].EnText };
                var cnList = new List<string>();
                if (cues[i].CnText != null) cnList.Add(cues[i].CnText!);
                int count = 1;

                while (i + 1 < cues.Count)
                {
                    var prev = cues[i];
                    var next = cues[i + 1];
                    long gap = next.StartMs - prev.EndMs;
                    if (gap >= 5000L) break;
                    bool isShort = (prev.EndMs - prev.StartMs) < 800L;
                    if (!isShort && gap > 2200L) break;
                    if (next.EndMs - start > 18000L || count + 1 > 4) break;
                    string tr = prev.EnText.TrimEnd();
                    bool term = tr.EndsWith('.') || tr.EndsWith('?') || tr.EndsWith('!');
                    if (count >= 2 && !isShort && term && gap > 1100L) break;

                    i++;
                    end = Math.Max(end, next.EndMs);
                    enList.Add(next.EnText);
                    if (next.CnText != null) cnList.Add(next.CnText!);
                    count++;
                }

                chunkNum++;
                long prevEnd = outList.Count > 0 ? outList[^1].EndTimeMs : 0L;
                long nextStart = i + 1 < cues.Count ? cues[i + 1].StartMs : long.MaxValue;
                long playStart = Math.Max(0L, Math.Max(Math.Min(start, prevEnd), start - 400L));
                long playEnd = Math.Min(Math.Max(end, nextStart), end + 600L);

                outList.Add(new ChunkRecord
                {
                    Id = idSeq++,
                    MediaHash = mediaHash,
                    SceneIndex = scene,
                    ChunkIndex = chunkNum,
                    StartTimeMs = start,
                    EndTimeMs = end,
                    PlayStartMs = playStart,
                    PlayEndMs = playEnd,
                    EnText = string.Join(" ", enList),
                    CnText = cnList.Count > 0 ? string.Join(" ", cnList) : null,
                    IsMerged = count > 1,
                });
                i++;
            }
            return outList;
        }
    }

    public sealed class LocalStore
    {
        private readonly string _dbFile;
        private readonly object _lock = new();
        private PersistedDatabase _data;
        private readonly Dictionary<long, ChunkRecord> _chunkIndex = new();

        public LocalStore(string dbFile)
        {
            _dbFile = dbFile;
            Directory.CreateDirectory(Path.GetDirectoryName(dbFile)!);
            if (File.Exists(dbFile))
            {
                try
                {
                    _data = JsonSerializer.Deserialize<PersistedDatabase>(File.ReadAllBytes(dbFile)) ?? new PersistedDatabase();
                }
                catch { _data = new PersistedDatabase(); }
            }
            else _data = new PersistedDatabase();
            RebuildIndex();
        }

        private void RebuildIndex()
        {
            _chunkIndex.Clear();
            foreach (var s in _data.Sessions.Values)
                foreach (var c in s.Chunks)
                    _chunkIndex[c.Id] = c;
        }

        private void Flush()
        {
            File.WriteAllBytes(_dbFile, JsonSerializer.SerializeToUtf8Bytes(_data));
        }

        public SessionData LoadOrParse(string fileName, string subRaw, string extHint, long fileSize, string? mediaHashOverride = null)
        {
            lock (_lock)
            {
                string hash = !string.IsNullOrWhiteSpace(mediaHashOverride) ? mediaHashOverride : Engine.ComputeStringHash($"{fileName}:{subRaw}");
                if (_data.Sessions.TryGetValue(hash, out var existing) && existing.Chunks.Count > 0)
                    return existing;

                var cues = Engine.ParseSubtitle(subRaw, extHint);
                long seq = _data.NextChunkId;
                var chunks = Engine.BuildChunks(cues, hash, ref seq);
                _data.NextChunkId = seq;

                var session = new SessionData
                {
                    Media = new MediaMeta
                    {
                        MediaHash = hash,
                        FileName = fileName,
                        FileSize = fileSize,
                        DurationMs = chunks.Count > 0 ? chunks[^1].EndTimeMs : 0,
                        CurrentStage = 4,
                        UpdatedAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds()
                    },
                    Chunks = chunks
                };
                _data.Sessions[hash] = session;
                foreach (var c in chunks) _chunkIndex[c.Id] = c;
                Flush();
                return session;
            }
        }

        public void RecordPractice(long chunkId, int addPlay, int backspaces, bool mastered, bool? forceHard)
        {
            lock (_lock)
            {
                if (!_chunkIndex.TryGetValue(chunkId, out var c)) return;
                c.PlayCount += addPlay;
                c.BackspaceCount = Math.Max(c.BackspaceCount, backspaces);
                if (mastered) c.IsMastered = true;
                if (forceHard.HasValue) c.IsFlaggedHard = forceHard.Value;
                else if (backspaces >= 2 || c.PlayCount > 3) c.IsFlaggedHard = true;
                Flush();
            }
        }

        public void SaveProgress(string mediaHash, int stage, long? lastChunkId, double offsetMs)
        {
            lock (_lock)
            {
                if (_data.Sessions.TryGetValue(mediaHash, out var s))
                {
                    bool changed = s.Media.CurrentStage != stage ||
                                   (lastChunkId.HasValue && s.Media.LastPlayedChunkId != lastChunkId) ||
                                   Math.Abs(s.Media.TimelineOffsetMs - offsetMs) > 0.001;
                    s.Media.CurrentStage = stage;
                    if (lastChunkId.HasValue) s.Media.LastPlayedChunkId = lastChunkId;
                    s.Media.TimelineOffsetMs = offsetMs;
                    s.Media.UpdatedAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                    if (changed) Flush();
                }
            }
        }

        public long AddVocab(long chunkId, string word, string? phonetic, string? definition, string? context)
        {
            lock (_lock)
            {
                if (!_chunkIndex.TryGetValue(chunkId, out var c)) return 0;
                var existing = c.Vocabulary.FirstOrDefault(v => string.Equals(v.Word, word, StringComparison.OrdinalIgnoreCase));
                if (existing != null)
                {
                    if (!string.IsNullOrEmpty(phonetic)) existing.Phonetic = phonetic;
                    if (!string.IsNullOrEmpty(definition)) existing.Definition = definition;
                    if (!string.IsNullOrEmpty(context)) existing.ContextSentence = context;
                    Flush();
                    return existing.Id;
                }
                long id = _data.NextVocabId++;
                c.Vocabulary.Add(new VocabEntry
                {
                    Id = id,
                    ChunkId = chunkId,
                    Word = word,
                    Phonetic = phonetic,
                    Definition = definition,
                    ContextSentence = context
                });
                Flush();
                return id;
            }
        }

        public bool DeleteVocab(long? id, long? chunkId, string? word)
        {
            lock (_lock)
            {
                foreach (var s in _data.Sessions.Values)
                {
                    foreach (var c in s.Chunks)
                    {
                        int removed = 0;
                        if (id.HasValue && id.Value > 0)
                        {
                            removed = c.Vocabulary.RemoveAll(v => v.Id == id.Value);
                        }
                        if (removed == 0 && chunkId.HasValue && c.Id == chunkId.Value && !string.IsNullOrEmpty(word))
                        {
                            removed = c.Vocabulary.RemoveAll(v => string.Equals(v.Word, word, StringComparison.OrdinalIgnoreCase));
                        }
                        if (removed > 0)
                        {
                            Flush();
                            return true;
                        }
                    }
                }
                return false;
            }
        }

        public SessionData Import100lsPackage(string packageJson)
        {
            lock (_lock)
            {
                using var doc = JsonDocument.Parse(packageJson);
                var root = doc.RootElement;
                var meta = root.GetProperty("meta");
                string hash = meta.GetProperty("media_hash").GetString() ?? "";
                string fileName = meta.TryGetProperty("file_name", out var fnEl) ? (fnEl.GetString() ?? "Imported.mp4") : "Imported.mp4";
                double offsetMs = meta.TryGetProperty("timeline_offset_ms", out var offEl) ? offEl.GetDouble() : 0;
                int stage = 4;
                if (root.TryGetProperty("training_state", out var tsEl) && tsEl.TryGetProperty("current_stage", out var stEl))
                {
                    stage = stEl.GetInt32();
                }

                if (_data.Sessions.TryGetValue(hash, out var existing) && existing.Chunks.Count > 0)
                {
                    existing.Media.CurrentStage = stage;
                    existing.Media.TimelineOffsetMs = offsetMs;
                    existing.Media.UpdatedAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                    Flush();
                    return existing;
                }

                var chunks = new List<ChunkRecord>();
                if (root.TryGetProperty("scenes", out var scenesEl))
                {
                    foreach (var sc in scenesEl.EnumerateArray())
                    {
                        int scIdx = sc.TryGetProperty("scene_index", out var si) ? si.GetInt32() : 1;
                        if (!sc.TryGetProperty("chunks", out var chArr)) continue;
                        foreach (var ch in chArr.EnumerateArray())
                        {
                            long cid = _data.NextChunkId++;
                            long st = ch.TryGetProperty("start_ms", out var sm) ? sm.GetInt64() : 0;
                            long et = ch.TryGetProperty("end_ms", out var em) ? em.GetInt64() : 0;
                            string en = ch.TryGetProperty("en", out var enEl) ? (enEl.GetString() ?? "") : "";
                            string? cn = ch.TryGetProperty("cn", out var cnEl) && cnEl.ValueKind != JsonValueKind.Null ? cnEl.GetString() : null;
                            bool hard = ch.TryGetProperty("is_flagged_hard", out var hEl) && hEl.GetBoolean();
                            int backspaces = ch.TryGetProperty("backspace_count", out var bEl) ? bEl.GetInt32() : 0;

                            var vocabs = new List<VocabEntry>();
                            if (ch.TryGetProperty("vocabulary", out var vArr) && vArr.ValueKind == JsonValueKind.Array)
                            {
                                foreach (var v in vArr.EnumerateArray())
                                {
                                    string w = v.TryGetProperty("word", out var wEl) ? (wEl.GetString() ?? "") : "";
                                    if (string.IsNullOrEmpty(w)) continue;
                                    vocabs.Add(new VocabEntry
                                    {
                                        Id = _data.NextVocabId++,
                                        ChunkId = cid,
                                        Word = w,
                                        Phonetic = v.TryGetProperty("phonetic", out var pEl) && pEl.ValueKind != JsonValueKind.Null ? pEl.GetString() : null,
                                        Definition = v.TryGetProperty("definition", out var dEl) && dEl.ValueKind != JsonValueKind.Null ? dEl.GetString() : null,
                                        ContextSentence = en
                                    });
                                }
                            }

                            chunks.Add(new ChunkRecord
                            {
                                Id = cid,
                                MediaHash = hash,
                                SceneIndex = scIdx,
                                ChunkIndex = ch.TryGetProperty("chunk_index", out var ciEl) ? ciEl.GetInt32() : (chunks.Count + 1),
                                StartTimeMs = st,
                                EndTimeMs = et,
                                PlayStartMs = Math.Max(0, st - 400),
                                PlayEndMs = et + 600,
                                EnText = en,
                                CnText = cn,
                                BackspaceCount = backspaces,
                                IsFlaggedHard = hard,
                                Vocabulary = vocabs
                            });
                        }
                    }
                }

                var session = new SessionData
                {
                    Media = new MediaMeta
                    {
                        MediaHash = hash,
                        FileName = fileName,
                        FileSize = chunks.Count,
                        DurationMs = chunks.Count > 0 ? chunks[^1].EndTimeMs : 0,
                        TimelineOffsetMs = offsetMs,
                        CurrentStage = stage,
                        UpdatedAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds()
                    },
                    Chunks = chunks
                };
                _data.Sessions[hash] = session;
                foreach (var c in chunks) _chunkIndex[c.Id] = c;
                Flush();
                return session;
            }
        }

        public List<object> ListAllVocab()
        {
            lock (_lock)
            {
                var list = new List<object>();
                foreach (var s in _data.Sessions.Values.OrderByDescending(x => x.Media.UpdatedAt))
                {
                    foreach (var c in s.Chunks)
                    {
                        foreach (var v in c.Vocabulary)
                        {
                            list.Add(new
                            {
                                id = v.Id,
                                chunkId = c.Id,
                                mediaHash = s.Media.MediaHash,
                                fileName = s.Media.FileName,
                                word = v.Word,
                                phonetic = v.Phonetic ?? "",
                                definition = v.Definition ?? "",
                                contextSentence = v.ContextSentence ?? c.EnText,
                                createdAt = s.Media.UpdatedAt
                            });
                        }
                    }
                }
                return list;
            }
        }

        public List<object> ListRecentSessions()
        {
            lock (_lock)
            {
                return _data.Sessions.Values
                    .Where(s => s.Chunks.Count > 0)
                    .OrderByDescending(s => s.Media.UpdatedAt)
                    .Take(30)
                    .Select(s => (object)new
                    {
                        mediaHash = s.Media.MediaHash,
                        fileName = s.Media.FileName,
                        currentStage = s.Media.CurrentStage,
                        updatedAt = s.Media.UpdatedAt,
                        totalChunks = s.Chunks.Count,
                        masteredCount = s.Chunks.Count(c => c.IsMastered),
                        weakCount = s.Chunks.Count(c => c.IsFlaggedHard),
                        vocabCount = s.Chunks.Sum(c => c.Vocabulary.Count)
                    })
                    .ToList();
            }
        }

        public SessionData? GetSession(string mediaHash)
        {
            lock (_lock)
            {
                return _data.Sessions.TryGetValue(mediaHash, out var s) && s.Chunks.Count > 0 ? s : null;
            }
        }

        public bool DeleteSession(string mediaHash)
        {
            lock (_lock)
            {
                if (_data.Sessions.Remove(mediaHash))
                {
                    RebuildIndex();
                    Flush();
                    return true;
                }
                return false;
            }
        }
    }

    public static class Program
    {
        public static int Main(string[] args)
        {
            string baseDir = AppContext.BaseDirectory;
            string uiDir = Path.Combine(baseDir, "ui");
            if (!Directory.Exists(uiDir))
                uiDir = Path.GetFullPath(Path.Combine(baseDir, "..", "..", "ui"));

            if (args.Contains("--self-test"))
            {
                return RunSelfTest(uiDir);
            }

            string appData = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "100LS",
                "100ls_windows_store.json"
            );
            var store = new LocalStore(appData);
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            string url = $"http://127.0.0.1:{port}";

            Thread serverThread = new(() => ServeLoop(listener, store, uiDir)) { IsBackground = true };
            serverThread.Start();

            using var appProc = LaunchAppWindow(url);
            if (appProc != null)
            {
                appProc.WaitForExit();
            }
            else
            {
                Thread.Sleep(Timeout.Infinite);
            }
            return 0;
        }

        private static int RunSelfTest(string uiDir)
        {
            foreach (string f in new[] { "index.html", "styles.css", "app.js", "engine.mjs" })
            {
                if (!File.Exists(Path.Combine(uiDir, f)))
                {
                    Console.Error.WriteLine($"WIN_SELF_TEST_FAIL: missing UI file {f} in {uiDir}");
                    return 1;
                }
            }

            string tmpVideo = Path.Combine(Path.GetTempPath(), $"100ls_win_hash_{Guid.NewGuid():N}.mkv");
            byte[] buf = new byte[150 * 1024];
            Array.Fill(buf, (byte)0x42);
            File.WriteAllBytes(tmpVideo, buf);
            string hash = Engine.ComputeMediaHash(tmpVideo);
            File.Delete(tmpVideo);
            if (hash != "95e3e215b14d4aef")
            {
                Console.Error.WriteLine($"WIN_SELF_TEST_FAIL: FNV-1a mismatch {hash}");
                return 1;
            }

            string tmpDb = Path.Combine(Path.GetTempPath(), $"100ls_win_db_{Guid.NewGuid():N}.json");
            var store = new LocalStore(tmpDb);
            string srt = "1\n00:00:01,000 --> 00:00:02,000\n[Music]\n\n" +
                         "2\n00:00:03,000 --> 00:00:03,500\n<i>Hey!</i>\n嘿！\n\n" +
                         "3\n00:00:04,100 --> 00:00:06,400\nThere's nothing to tell!\n没什么好说的！\n\n" +
                         "4\n00:00:13,000 --> 00:00:15,500\nC'mon, you're going out with the guy!\n得了吧！\n";
            var session = store.LoadOrParse("Friends.S01E01.mkv", srt, "srt", srt.Length);
            if (session.Chunks.Count != 2 || !session.Chunks[0].IsMerged || session.Chunks[1].SceneIndex != 2)
            {
                Console.Error.WriteLine("WIN_SELF_TEST_FAIL: ChunkRecorder rule mismatch");
                return 1;
            }
            store.RecordPractice(session.Chunks[0].Id, 1, 3, true, null);
            store.AddVocab(session.Chunks[0].Id, "guy", "ɡaɪ", "家伙", "some guy");
            var reloaded = new LocalStore(tmpDb).LoadOrParse("Friends.S01E01.mkv", srt, "srt", srt.Length);
            File.Delete(tmpDb);
            if (!reloaded.Chunks[0].IsFlaggedHard || !reloaded.Chunks[0].IsMastered || reloaded.Chunks[0].Vocabulary.Count != 1)
            {
                Console.Error.WriteLine("WIN_SELF_TEST_FAIL: Persistence / WeakPoint auto-flag failed");
                return 1;
            }

            Console.WriteLine($"WINDOWS_EXE_E2E_OK: PE assembly + hash={hash} + ChunkRecorder + WeakPoint persistence verified");
            return 0;
        }

        private static Process? LaunchAppWindow(string url)
        {
            string userDataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "100LS",
                "EdgeAppProfile"
            );
            string[] edgeCandidates =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
            };
            foreach (string edge in edgeCandidates)
            {
                if (!string.IsNullOrEmpty(edge) && File.Exists(edge))
                {
                    return Process.Start(new ProcessStartInfo
                    {
                        FileName = edge,
                        Arguments = $"--app={url} --window-size=1360,860 --user-data-dir=\"{userDataDir}\"",
                        UseShellExecute = false
                    });
                }
            }
            return Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
        }

        private static void ServeLoop(TcpListener listener, LocalStore store, string uiDir)
        {
            while (true)
            {
                try
                {
                    var client = listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(_ => HandleHttp(client, store, uiDir));
                }
                catch { break; }
            }
        }

        private static void HandleHttp(TcpClient client, LocalStore store, string uiDir)
        {
            using var c = client;
            using var stream = c.GetStream();
            using var ms = new MemoryStream();
            byte[] buf = new byte[4096];
            int headerEnd = -1;
            while (headerEnd < 0)
            {
                int n = stream.Read(buf, 0, buf.Length);
                if (n <= 0) return;
                ms.Write(buf, 0, n);
                headerEnd = FindHeaderEnd(ms.GetBuffer(), (int)ms.Length);
            }

            byte[] all = ms.ToArray();
            string headStr = Encoding.UTF8.GetString(all, 0, headerEnd);
            string[] lines = headStr.Split("\r\n");
            string[] req = lines[0].Split(' ');
            if (req.Length < 2) return;
            string method = req[0];
            string rawPath = req[1].Split('?')[0];

            int contentLen = 0;
            foreach (string h in lines)
            {
                if (h.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase))
                    int.TryParse(h.Substring(15).Trim(), out contentLen);
            }

            int bodyAlready = all.Length - (headerEnd + 4);
            using var bodyStream = new MemoryStream();
            if (bodyAlready > 0) bodyStream.Write(all, headerEnd + 4, bodyAlready);
            while (bodyStream.Length < contentLen)
            {
                int n = stream.Read(buf, 0, Math.Min(buf.Length, contentLen - (int)bodyStream.Length));
                if (n <= 0) break;
                bodyStream.Write(buf, 0, n);
            }

            if (method == "POST" && rawPath.StartsWith("/api/"))
            {
                string bodyJson = Encoding.UTF8.GetString(bodyStream.ToArray());
                using var doc = string.IsNullOrWhiteSpace(bodyJson) ? JsonDocument.Parse("{}") : JsonDocument.Parse(bodyJson);
                var root = doc.RootElement;

                if (rawPath == "/api/load-subtitle")
                {
                    string fn = root.TryGetProperty("fileName", out var p1) ? p1.GetString() ?? "Video.mp4" : "Video.mp4";
                    string sub = root.TryGetProperty("subtitleRaw", out var p2) ? p2.GetString() ?? "" : "";
                    string ext = root.TryGetProperty("extHint", out var p3) ? p3.GetString() ?? "srt" : "srt";
                    long sz = root.TryGetProperty("fileSize", out var p4) && p4.TryGetInt64(out long l) ? l : sub.Length;
                    string? mh = root.TryGetProperty("mediaHash", out var p5) && p5.ValueKind == JsonValueKind.String ? p5.GetString() : null;
                    var s = store.LoadOrParse(fn, sub, ext, sz, mh);
                    WriteHttp(stream, "200 OK", "application/json; charset=utf-8",
                        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { sourceTag = "win:" + ext, media = s.Media, chunks = s.Chunks })));
                    return;
                }
                if (rawPath == "/api/import-100ls")
                {
                    string pkgJson = root.TryGetProperty("packageJson", out var pj)
                        ? (pj.ValueKind == JsonValueKind.String ? (pj.GetString() ?? "{}") : pj.GetRawText())
                        : "{}";
                    var s = store.Import100lsPackage(pkgJson);
                    WriteHttp(stream, "200 OK", "application/json; charset=utf-8",
                        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { sourceTag = "import:100ls.json", media = s.Media, chunks = s.Chunks })));
                    return;
                }
                if (rawPath == "/api/record-practice")
                {
                    long cid = root.GetProperty("chunkId").GetInt64();
                    int ap = root.TryGetProperty("addPlay", out var a1) ? a1.GetInt32() : 0;
                    int bs = root.TryGetProperty("backspaces", out var a2) ? a2.GetInt32() : 0;
                    bool ma = root.TryGetProperty("mastered", out var a3) && a3.GetBoolean();
                    bool? fh = root.TryGetProperty("forceFlagHard", out var a4) && a4.ValueKind != JsonValueKind.Null ? a4.GetBoolean() : null;
                    store.RecordPractice(cid, ap, bs, ma, fh);
                    WriteHttp(stream, "200 OK", "application/json", Encoding.UTF8.GetBytes("{\"ok\":true}"));
                    return;
                }
                if (rawPath == "/api/save-progress")
                {
                    string mh = root.GetProperty("mediaHash").GetString() ?? "";
                    int st = root.TryGetProperty("stage", out var s1) ? s1.GetInt32() : 4;
                    long? lc = root.TryGetProperty("lastChunkId", out var s2) && s2.ValueKind == JsonValueKind.Number ? s2.GetInt64() : null;
                    double off = root.TryGetProperty("timelineOffsetMs", out var s3) ? s3.GetDouble() : 0;
                    store.SaveProgress(mh, st, lc, off);
                    WriteHttp(stream, "200 OK", "application/json", Encoding.UTF8.GetBytes("{\"ok\":true}"));
                    return;
                }
                if (rawPath == "/api/add-vocab")
                {
                    long cid = root.GetProperty("chunkId").GetInt64();
                    string w = root.GetProperty("word").GetString() ?? "";
                    string? ph = root.TryGetProperty("phonetic", out var v1) ? v1.GetString() : null;
                    string? df = root.TryGetProperty("definition", out var v2) ? v2.GetString() : null;
                    string? cx = root.TryGetProperty("contextSentence", out var v3) ? v3.GetString() : null;
                    long vid = store.AddVocab(cid, w, ph, df, cx);
                    WriteHttp(stream, "200 OK", "application/json", Encoding.UTF8.GetBytes($"{{\"ok\":true,\"id\":{vid}}}"));
                    return;
                }
                if (rawPath == "/api/delete-vocab")
                {
                    long? vid = root.TryGetProperty("id", out var v1) && v1.ValueKind == JsonValueKind.Number ? v1.GetInt64() : null;
                    long? cid = root.TryGetProperty("chunkId", out var v2) && v2.ValueKind == JsonValueKind.Number ? v2.GetInt64() : null;
                    string? w = root.TryGetProperty("word", out var v3) ? v3.GetString() : null;
                    bool ok = store.DeleteVocab(vid, cid, w);
                    WriteHttp(stream, "200 OK", "application/json", Encoding.UTF8.GetBytes($"{{\"ok\":{(ok ? "true" : "false")}}}"));
                    return;
                }
                if (rawPath == "/api/lookup-word")
                {
                    string w = root.TryGetProperty("word", out var wp) ? (wp.GetString() ?? "").Trim() : "";
                    string def = "";
                    string phonetic = "";
                    try
                    {
                        using var hc = new HttpClient { Timeout = TimeSpan.FromSeconds(2.5) };
                        string ydJson = hc.GetStringAsync($"https://dict.youdao.com/suggest?num=1&doctype=json&q={Uri.EscapeDataString(w)}").GetAwaiter().GetResult();
                        using var ydDoc = JsonDocument.Parse(ydJson);
                        if (ydDoc.RootElement.TryGetProperty("data", out var ydData) &&
                            ydData.TryGetProperty("entries", out var entries) &&
                            entries.GetArrayLength() > 0 &&
                            entries[0].TryGetProperty("explain", out var exp))
                        {
                            def = exp.GetString() ?? "";
                        }
                    }
                    catch { }
                    try
                    {
                        using var hc = new HttpClient { Timeout = TimeSpan.FromSeconds(2.5) };
                        string dictJson = hc.GetStringAsync($"https://api.dictionaryapi.dev/api/v2/entries/en/{Uri.EscapeDataString(w)}").GetAwaiter().GetResult();
                        using var dictDoc = JsonDocument.Parse(dictJson);
                        if (dictDoc.RootElement.ValueKind == JsonValueKind.Array && dictDoc.RootElement.GetArrayLength() > 0)
                        {
                            var first = dictDoc.RootElement[0];
                            if (first.TryGetProperty("phonetic", out var phEl) && phEl.ValueKind == JsonValueKind.String)
                            {
                                phonetic = (phEl.GetString() ?? "").Trim('/');
                            }
                            else if (first.TryGetProperty("phonetics", out var phArr) && phArr.ValueKind == JsonValueKind.Array)
                            {
                                foreach (var item in phArr.EnumerateArray())
                                {
                                    if (item.TryGetProperty("text", out var tEl) && tEl.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(tEl.GetString()))
                                    {
                                        phonetic = (tEl.GetString() ?? "").Trim('/');
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    catch { }
                    WriteHttp(stream, "200 OK", "application/json; charset=utf-8",
                        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { word = w, phonetic, definition = def })));
                    return;
                }
                if (rawPath == "/api/all-vocab")
                {
                    WriteHttp(stream, "200 OK", "application/json; charset=utf-8",
                        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(store.ListAllVocab())));
                    return;
                }
                if (rawPath == "/api/recent-sessions")
                {
                    WriteHttp(stream, "200 OK", "application/json; charset=utf-8",
                        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(store.ListRecentSessions())));
                    return;
                }
                if (rawPath == "/api/get-session")
                {
                    string mh = root.TryGetProperty("mediaHash", out var mhp) ? (mhp.GetString() ?? "") : "";
                    var s = store.GetSession(mh);
                    if (s == null)
                    {
                        WriteHttp(stream, "404 Not Found", "application/json", Encoding.UTF8.GetBytes("{\"error\":\"not found\"}"));
                        return;
                    }
                    WriteHttp(stream, "200 OK", "application/json; charset=utf-8",
                        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { sourceTag = "win:history", media = s.Media, chunks = s.Chunks })));
                    return;
                }
                if (rawPath == "/api/delete-session")
                {
                    string mh = root.TryGetProperty("mediaHash", out var mhp) ? (mhp.GetString() ?? "") : "";
                    bool ok = store.DeleteSession(mh);
                    WriteHttp(stream, "200 OK", "application/json", Encoding.UTF8.GetBytes($"{{\"ok\":{(ok ? "true" : "false")}}}"));
                    return;
                }
            }

            string rel = rawPath == "/" ? "index.html" : rawPath.TrimStart('/');
            string target = Path.Combine(uiDir, Path.GetFileName(rel));
            if (File.Exists(target))
            {
                string mime = Path.GetExtension(target).ToLowerInvariant() switch
                {
                    ".html" => "text/html; charset=utf-8",
                    ".css" => "text/css; charset=utf-8",
                    ".js" or ".mjs" => "application/javascript; charset=utf-8",
                    ".json" => "application/json; charset=utf-8",
                    ".png" => "image/png",
                    ".svg" => "image/svg+xml",
                    ".ico" => "image/x-icon",
                    _ => "application/octet-stream"
                };
                WriteHttp(stream, "200 OK", mime, File.ReadAllBytes(target));
            }
            else
            {
                WriteHttp(stream, "404 Not Found", "text/plain", Encoding.UTF8.GetBytes("Not Found"));
            }
        }

        private static int FindHeaderEnd(byte[] b, int len)
        {
            for (int i = 0; i <= len - 4; i++)
            {
                if (b[i] == '\r' && b[i + 1] == '\n' && b[i + 2] == '\r' && b[i + 3] == '\n')
                    return i;
            }
            return -1;
        }

        private static void WriteHttp(NetworkStream s, string status, string mime, byte[] body)
        {
            string head = $"HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n";
            byte[] hb = Encoding.UTF8.GetBytes(head);
            s.Write(hb, 0, hb.Length);
            s.Write(body, 0, body.Length);
            s.Flush();
        }
    }
}
