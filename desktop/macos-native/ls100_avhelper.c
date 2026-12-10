#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/*
 * ls100-avhelper: 100LS Studio 原生高速媒体转封装与内嵌多语种字幕全量抽取器
 * 依赖动态库: libavformat.61, libavcodec.61, libavutil.59 (自动检索 IINA.app Frameworks 或 Homebrew)
 *
 * 用法:
 *   ls100-avhelper <input_media_path> <output_mp4_path_or_NONE> <output_subs_tsv_path>
 */

typedef struct AVFormatContext AVFormatContext;
typedef struct AVCodec AVCodec;
typedef struct AVPacket AVPacket;
typedef struct AVDictionary AVDictionary;
typedef struct AVRational { int num; int den; } AVRational;

int avformat_open_input(AVFormatContext **ps, const char *url, void *fmt, AVDictionary **options);
void avformat_close_input(AVFormatContext **s);
int avformat_find_stream_info(AVFormatContext *ic, AVDictionary **options);
int av_find_best_stream(AVFormatContext *ic, int type, int wanted, int related, const AVCodec **decoder_ret, int flags);
int avformat_alloc_output_context2(AVFormatContext **ctx, void *oformat, const char *format_name, const char *filename);
void avformat_free_context(AVFormatContext *s);
void *avformat_new_stream(AVFormatContext *s, const AVCodec *c);
int avcodec_parameters_copy(void *dst, const void *src);
int avio_open(void **s, const char *url, int flags);
int avio_closep(void **s);
int avformat_write_header(AVFormatContext *s, AVDictionary **options);
int av_dict_set(AVDictionary **pm, const char *key, const char *value, int flags);
void av_dict_free(AVDictionary **m);
AVPacket *av_packet_alloc(void);
void av_packet_free(AVPacket **pkt);
int av_read_frame(AVFormatContext *s, AVPacket *pkt);
void av_packet_rescale_ts(AVPacket *pkt, AVRational tb_src, AVRational tb_dst);
int av_interleaved_write_frame(AVFormatContext *s, AVPacket *pkt);
void av_packet_unref(AVPacket *pkt);
int av_write_trailer(AVFormatContext *s);

static int is_mp4_compatible_audio(int codec_id) {
    // MP3=86017, AAC=86018, AC3=86019, ALAC=86032, EAC3(DDP5.1)=86056, FLAC=86028, OPUS=86076
    return (codec_id == 86017 || codec_id == 86018 || codec_id == 86019 ||
            codec_id == 86032 || codec_id == 86056 || codec_id == 86028 || codec_id == 86076);
}

static int is_text_subtitle_codec(int codec_id) {
    // DVD_SUBTITLE=94208, DVB=94209, HDMV_PGS=94214 (bitmap -> skip)
    // TEXT=94210, SSA=94212, MOV_TEXT=94213, SUBRIP=94216, WEBVTT=94221, ASS=94225
    if (codec_id == 94208 || codec_id == 94209 || codec_id == 94214) return 0;
    return codec_id >= 94210 && codec_id <= 94235;
}

int main(int argc, char **argv) {
    if (argc < 4) {
        fprintf(stderr, "Usage: %s <input_media> <output_mp4|NONE> <output_subs_tsv>\n", argv[0]);
        return 1;
    }
    const char *in_path = argv[1];
    const char *out_mp4 = argv[2];
    const char *out_tsv = argv[3];
    int do_remux = (strcmp(out_mp4, "NONE") != 0);

    AVFormatContext *ic = NULL;
    if (avformat_open_input(&ic, in_path, NULL, NULL) < 0) {
        fprintf(stderr, "OPEN_INPUT_FAILED: %s\n", in_path);
        return 2;
    }
    avformat_find_stream_info(ic, NULL);

    uint32_t nb_streams = *(uint32_t*)((char*)ic + 44);
    void **in_streams = *(void***)((char*)ic + 48);

    const AVCodec *vdec = NULL, *adec = NULL;
    int best_v = av_find_best_stream(ic, 0, -1, -1, &vdec, 0);
    int best_a = av_find_best_stream(ic, 1, -1, best_v, &adec, 0);

    AVFormatContext *oc = NULL;
    int out_v_idx = -1, out_a_idx = -1;

    if (do_remux) {
        if (avformat_alloc_output_context2(&oc, NULL, "mp4", out_mp4) < 0 || !oc) {
            fprintf(stderr, "ALLOC_OUTPUT_FAILED\n");
            avformat_close_input(&ic);
            return 3;
        }
        int next_out = 0;
        if (best_v >= 0 && (uint32_t)best_v < nb_streams) {
            void *ist = in_streams[best_v];
            void *icp = *(void**)((char*)ist + 16);
            void *ost = avformat_new_stream(oc, NULL);
            void *ocp = *(void**)((char*)ost + 16);
            avcodec_parameters_copy(ocp, icp);
            *(uint32_t*)((char*)ocp + 8) = 0; // reset codec_tag for MP4 muxer
            out_v_idx = next_out++;
        }
        if (best_a >= 0 && (uint32_t)best_a < nb_streams) {
            void *ist = in_streams[best_a];
            void *icp = *(void**)((char*)ist + 16);
            int a_cid = *(int*)((char*)icp + 4);
            if (is_mp4_compatible_audio(a_cid)) {
                void *ost = avformat_new_stream(oc, NULL);
                void *ocp = *(void**)((char*)ost + 16);
                avcodec_parameters_copy(ocp, icp);
                *(uint32_t*)((char*)ocp + 8) = 0;
                out_a_idx = next_out++;
            }
        }
        if (avio_open((void**)((char*)oc + 32), out_mp4, 2 /* AVIO_FLAG_WRITE */) < 0) {
            fprintf(stderr, "AVIO_OPEN_FAILED: %s\n", out_mp4);
            avformat_free_context(oc);
            avformat_close_input(&ic);
            return 4;
        }
        AVDictionary *mux_opts = NULL;
        av_dict_set(&mux_opts, "movflags", "faststart", 0);
        if (avformat_write_header(oc, &mux_opts) < 0) {
            av_dict_free(&mux_opts);
            fprintf(stderr, "WRITE_HEADER_FAILED\n");
            avio_closep((void**)((char*)oc + 32));
            avformat_free_context(oc);
            avformat_close_input(&ic);
            return 5;
        }
        av_dict_free(&mux_opts);
    }

    FILE *tsv_fp = fopen(out_tsv, "w");
    void **out_streams = oc ? *(void***)((char*)oc + 48) : NULL;
    AVPacket *pkt = av_packet_alloc();
    int64_t max_end_ms = 0;
    int sub_count = 0;
    int pkt_written = 0;
    int64_t last_dts[8] = {-1000000, -1000000, -1000000, -1000000, -1000000, -1000000, -1000000, -1000000};

    while (av_read_frame(ic, pkt) >= 0) {
        int sidx = *(int*)((char*)pkt + 36);
        int64_t pts = *(int64_t*)((char*)pkt + 8);
        int64_t dts = *(int64_t*)((char*)pkt + 16);
        int64_t dur = *(int64_t*)((char*)pkt + 64);
        uint8_t *pdata = *(uint8_t**)((char*)pkt + 24);
        int psize = *(int*)((char*)pkt + 32);

        if (sidx >= 0 && (uint32_t)sidx < nb_streams) {
            void *ist = in_streams[sidx];
            void *icp = *(void**)((char*)ist + 16);
            int ctype = *(int*)icp;
            int cid = *(int*)((char*)icp + 4);
            AVRational tb_in = *(AVRational*)((char*)ist + 32);

            int64_t ts = (pts != (int64_t)0x8000000000000000ULL) ? pts : dts;
            int64_t start_ms = (tb_in.den > 0 && ts >= 0) ? (ts * 1000LL * tb_in.num / tb_in.den) : 0;
            int64_t dur_ms = (tb_in.den > 0 && dur > 0) ? (dur * 1000LL * tb_in.num / tb_in.den) : 2200;
            int64_t end_ms = start_ms + (dur_ms > 0 ? dur_ms : 2200);
            if (end_ms > max_end_ms) max_end_ms = end_ms;

            // 抽取内嵌文本字幕包
            if (ctype == 3 && is_text_subtitle_codec(cid) && tsv_fp && pdata && psize > 0) {
                fprintf(tsv_fp, "%d\t%d\t%lld\t%lld\t", sidx, cid, (long long)start_ms, (long long)end_ms);
                for (int k = 0; k < psize; k++) {
                    unsigned char ch = pdata[k];
                    if (ch == '\0') break;
                    if (ch == '\t' || ch == '\r') fputc(' ', tsv_fp);
                    else if (ch == '\n') fputs("\\N", tsv_fp);
                    else if (ch >= 32 || ch >= 0x80) fputc(ch, tsv_fp);
                }
                fputc('\n', tsv_fp);
                sub_count++;
            }

            // 高速零损拷贝音视频包至 MP4
            if (do_remux && (sidx == best_v || sidx == best_a)) {
                int target_out = (sidx == best_v) ? out_v_idx : out_a_idx;
                if (target_out >= 0 && target_out < 8) {
                    int64_t nopts = (int64_t)0x8000000000000000ULL;
                    if (pts == nopts && dts == nopts) {
                        av_packet_unref(pkt);
                        continue;
                    }
                    if (dts == nopts) *(int64_t*)((char*)pkt + 16) = pts;
                    if (pts == nopts) *(int64_t*)((char*)pkt + 8) = dts;

                    void *ost = out_streams[target_out];
                    AVRational tb_out = *(AVRational*)((char*)ost + 32);
                    *(int*)((char*)pkt + 36) = target_out;
                    *(int64_t*)((char*)pkt + 72) = -1;
                    av_packet_rescale_ts(pkt, tb_in, tb_out);

                    int64_t new_dts = *(int64_t*)((char*)pkt + 16);
                    int64_t new_pts = *(int64_t*)((char*)pkt + 8);
                    if (new_dts <= last_dts[target_out]) {
                        new_dts = last_dts[target_out] + 1;
                        *(int64_t*)((char*)pkt + 16) = new_dts;
                        if (new_pts < new_dts) *(int64_t*)((char*)pkt + 8) = new_dts;
                    }
                    last_dts[target_out] = new_dts;

                    av_interleaved_write_frame(oc, pkt);
                    pkt_written++;
                    continue; // av_interleaved_write_frame consumes packet ref
                }
            }
        }
        av_packet_unref(pkt);
    }

    if (tsv_fp) fclose(tsv_fp);
    if (do_remux && oc) {
        av_write_trailer(oc);
        avio_closep((void**)((char*)oc + 32));
        avformat_free_context(oc);
    }
    av_packet_free(&pkt);
    avformat_close_input(&ic);

    printf("AVHELPER_OK duration_ms=%lld sub_packets=%d av_packets=%d\n",
           (long long)max_end_ms, sub_count, pkt_written);
    return 0;
}
