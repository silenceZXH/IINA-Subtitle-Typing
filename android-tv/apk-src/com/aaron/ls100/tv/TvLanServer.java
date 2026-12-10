package com.aaron.ls100.tv;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Enumeration;

/**
 * 电视端常驻微型局域网 HTTP 推送服务（端口 10086）
 * 手机扫码即可上传视频、.srt/.ass 字幕或桌面端导出的 .100ls.json 同步包
 */
public final class TvLanServer {
    public interface OnUploadListener {
        void onFileUploaded(File savedFile);
    }

    private final int port;
    private final File uploadDir;
    private final OnUploadListener listener;
    private final String pinCode;
    private volatile boolean running = false;
    private ServerSocket serverSocket;

    public TvLanServer(int port, File uploadDir, OnUploadListener listener) {
        this.port = port;
        this.uploadDir = uploadDir;
        this.listener = listener;
        this.pinCode = String.valueOf(1000 + new java.util.Random().nextInt(9000));
        if (!uploadDir.exists()) uploadDir.mkdirs();
    }

    public void start() {
        if (running) return;
        running = true;
        Thread t = new Thread(() -> {
            try {
                serverSocket = new ServerSocket(port);
                while (running) {
                    final Socket client = serverSocket.accept();
                    new Thread(() -> handleClient(client)).start();
                }
            } catch (IOException ignored) {
            }
        }, "100ls-lan-http");
        t.setDaemon(true);
        t.start();
    }

    public void stop() {
        running = false;
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (IOException ignored) {}
    }

    public int getActualPort() {
        return serverSocket != null ? serverSocket.getLocalPort() : port;
    }

    public String resolveLanUrl() {
        String ip = "127.0.0.1";
        try {
            Enumeration<NetworkInterface> ifs = NetworkInterface.getNetworkInterfaces();
            while (ifs != null && ifs.hasMoreElements()) {
                NetworkInterface nif = ifs.nextElement();
                if (!nif.isUp() || nif.isLoopback()) continue;
                Enumeration<InetAddress> addrs = nif.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        ip = addr.getHostAddress();
                        break;
                    }
                }
            }
        } catch (Exception ignored) {}
        return "http://" + ip + ":" + getActualPort() + "/?pin=" + pinCode;
    }

    private void handleClient(Socket socket) {
        try (Socket s = socket;
             InputStream rawIn = new BufferedInputStream(s.getInputStream());
             OutputStream out = s.getOutputStream()) {

            String headerBlock = readHeaders(rawIn);
            if (headerBlock.isEmpty()) return;

            String[] lines = headerBlock.split("\r\n");
            String[] reqParts = lines[0].split(" ");
            if (reqParts.length < 2) return;
            String method = reqParts[0];
            String path = reqParts[1];

            long contentLength = 0L;
            String fileNameHeader = "upload.srt";
            String reqPin = "";
            for (String h : lines) {
                String lower = h.toLowerCase();
                if (lower.startsWith("content-length:")) {
                    contentLength = Long.parseLong(h.substring(15).trim());
                } else if (lower.startsWith("x-file-name:")) {
                    fileNameHeader = java.net.URLDecoder.decode(h.substring(12).trim(), "UTF-8");
                } else if (lower.startsWith("x-pin:")) {
                    reqPin = h.substring(6).trim();
                }
            }

            if ("GET".equalsIgnoreCase(method) && path.startsWith("/api/status")) {
                sendResponse(out, "200 OK", "application/json; charset=utf-8",
                        "{\"ok\":true,\"app\":\"100LS-TV\",\"port\":" + getActualPort() + "}");
                return;
            }

            if ("GET".equalsIgnoreCase(method)) {
                sendResponse(out, "200 OK", "text/html; charset=utf-8", MOBILE_HTML);
                return;
            }

            if ("POST".equalsIgnoreCase(method) && path.startsWith("/upload")) {
                if (!pinCode.equals(reqPin) && !path.contains("pin=" + pinCode)) {
                    sendResponse(out, "403 Forbidden", "application/json; charset=utf-8",
                            "{\"ok\":false,\"error\":\"PIN mismatch\"}");
                    return;
                }
                String safeName = fileNameHeader.replaceAll("[\\\\/:*?\"<>|]", "_");
                File dest = new File(uploadDir, safeName);
                try (FileOutputStream fos = new FileOutputStream(dest)) {
                    byte[] buf = new byte[8192];
                    long remaining = contentLength;
                    while (remaining > 0) {
                        int toRead = (int) Math.min(buf.length, remaining);
                        int n = rawIn.read(buf, 0, toRead);
                        if (n == -1) break;
                        fos.write(buf, 0, n);
                        remaining -= n;
                    }
                }
                if (listener != null) listener.onFileUploaded(dest);
                sendResponse(out, "200 OK", "application/json; charset=utf-8",
                        "{\"ok\":true,\"saved\":\"" + safeName + "\"}");
                return;
            }

            sendResponse(out, "404 Not Found", "text/plain; charset=utf-8", "Not Found");
        } catch (Exception ignored) {}
    }

    private static String readHeaders(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int state = 0;
        int b;
        while ((b = in.read()) != -1) {
            bos.write(b);
            if ((state == 0 || state == 2) && b == '\r') state++;
            else if ((state == 1 || state == 3) && b == '\n') {
                state++;
                if (state == 4) break;
            } else state = 0;
            if (bos.size() > 32768) break;
        }
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    private static void sendResponse(OutputStream out, String status, String mime, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 " + status + "\r\n" +
                "Content-Type: " + mime + "\r\n" +
                "Content-Length: " + bytes.length + "\r\n" +
                "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(bytes);
        out.flush();
    }

    private static final String MOBILE_HTML =
            "<!DOCTYPE html><html lang='zh-CN'><head><meta charset='UTF-8'/>" +
            "<meta name='viewport' content='width=device-width,initial-scale=1.0'/>" +
            "<title>100LS TV 扫码快传</title>" +
            "<style>body{font-family:-apple-system,sans-serif;background:#090c10;color:#f1f5f9;padding:24px;text-align:center}" +
            ".card{max-width:420px;margin:20px auto;background:#11161f;border:1px solid #263042;border-radius:14px;padding:24px}" +
            "h2{color:#38bdf8;margin-bottom:8px}p{color:#94a3b8;font-size:14px;line-height:1.6}" +
            "input{margin:18px 0;width:100%;color:#cbd5e1}button{width:100%;padding:13px;border:0;border-radius:9px;background:#0284c7;color:#fff;font-size:16px;font-weight:600}" +
            "#msg{margin-top:14px;font-size:14px;color:#4ade80}</style></head><body>" +
            "<div class='card'><h2>100LS TV 局域网快传</h2>" +
            "<p>选择视频 (.mp4/.mkv)、外挂字幕 (.srt/.ass) 或电脑导出的 <b>.100ls.json</b> 推送至电视大屏</p>" +
            "<input type='file' id='f' multiple/><button onclick='send()'>立即推送至电视</button><div id='msg'></div></div>" +
            "<script>async function send(){const files=document.getElementById('f').files;const m=document.getElementById('msg');" +
            "const pin=new URLSearchParams(location.search).get('pin')||'';" +
            "if(!files.length)return;m.textContent='传输中...';" +
            "for(const f of files){const r=await fetch('/upload',{method:'POST',headers:{'X-File-Name':encodeURIComponent(f.name),'X-Pin':pin},body:f});" +
            "if(!r.ok){m.textContent='校验失败或上传出错';return;}}" +
            "m.textContent='推送成功！电视端已自动挂载加载。';}</script></body></html>";
}
