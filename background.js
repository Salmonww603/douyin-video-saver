/**
 * DouyinVideoSaver - Background Service Worker (MV3)
 * 负责：接收视频信息、下载 MP4 / M3U8、维护下载历史。
 *
 * 合规边界：
 * - 只下载用户明确点击、且当前页面正在播放的单个视频
 * - 不修改、不去除水印、不绕过鉴权
 * - 不批量抓取
 */

'use strict';

var STORAGE_KEY_HISTORY = 'vc_download_history';
var STORAGE_KEY_CURRENT = 'vc_current_video';

// ---------- 工具函数 ----------

function sanitizeFilename(name) {
  if (!name) return 'video';
  return String(name)
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'video';
}

function platformLabel(platform) {
  return '抖音';
}

/**
 * v1.6.0：根据 downloadId 更新历史记录状态。
 * chrome.downloads.download() 的回调只代表"任务已创建"，不代表文件真的落地。
 * 真实结果由 onChanged 的 state 事件给出：complete / interrupted。
 */
function updateHistoryStatus(downloadId, update) {
  return getHistory().then(function (history) {
    var changed = false;
    history.forEach(function (item) {
      if (item.downloadId === downloadId) {
        Object.keys(update).forEach(function (k) { item[k] = update[k]; });
        changed = true;
      }
    });
    if (!changed) return;
    return new Promise(function (resolve) {
      chrome.storage.local.set({ [STORAGE_KEY_HISTORY]: history }, function () { resolve(); });
    });
  });
}

// 下载状态变化：捕捉被拦截 / 失败的真实结果，修正"假成功"
// 注意时序：onChanged 可能早于 pushHistory 写入，需重试等待对应记录出现。
function applyDownloadState(downloadId, update, attempts) {
  attempts = attempts || 0;
  return getHistory().then(function (history) {
    var found = history.some(function (item) { return item.downloadId === downloadId; });
    if (!found && attempts < 8) {
      return new Promise(function (resolve) { setTimeout(resolve, 150); })
        .then(function () { return applyDownloadState(downloadId, update, attempts + 1); });
    }
    if (!found) return; // 非本插件发起的下载，忽略
    return updateHistoryStatus(downloadId, update);
  });
}

chrome.downloads.onChanged.addListener(function (delta) {
  if (!delta || !delta.id || !delta.state) return;
  var state = delta.state.current;
  if (state !== 'interrupted' && state !== 'complete') return;

  var update = {};
  if (state === 'interrupted') {
    var err = delta.error && delta.error.current ? delta.error.current : '下载被中断';
    update.status = 'failed';
    update.error = err;
  } else {
    // complete 时确认成功（幂等）
    update.status = 'success';
  }
  applyDownloadState(delta.id, update).catch(function () {});
});

function formatDate(ts) {
  var d = new Date(ts || Date.now());
  var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' +
    pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

function buildFilename(video) {
  var author = sanitizeFilename(video.author || 'unknown');
  var title = sanitizeFilename(video.title || 'video');
  var ext = video.format === 'm3u8' ? 'ts' : 'mp4';
  // v1.1.0: 去掉子目录前缀，直接保存到浏览器下载根目录，避免"没有权限"错误
  return platformLabel(video.platform) + '_' + author + '_' + title + '_' + formatDate() + '.' + ext;
}

function getHistory() {
  return new Promise(function (resolve) {
    chrome.storage.local.get([STORAGE_KEY_HISTORY], function (result) {
      resolve(result[STORAGE_KEY_HISTORY] || []);
    });
  });
}

function pushHistory(item) {
  return getHistory().then(function (history) {
    history.unshift(item);
    history = history.slice(0, 50);
    return new Promise(function (resolve) {
      chrome.storage.local.set({ [STORAGE_KEY_HISTORY]: history }, function () { resolve(history); });
    });
  });
}

function setCurrentVideo(video) {
  return new Promise(function (resolve) {
    chrome.storage.local.set({ [STORAGE_KEY_CURRENT]: video }, function () { resolve(); });
  });
}

// ---------- 下载核心 ----------

/**
 * 下载 MP4 直链
 * chrome.downloads.download 会自动携带浏览器 Cookie，保留原始请求行为。
 */
function downloadMp4(video) {
  return new Promise(function (resolve, reject) {
    var filename = buildFilename(video);
    chrome.downloads.download({
      url: video.videoUrl,
      filename: filename,
      conflictAction: 'uniquify',
      saveAs: false
    }, function (downloadId) {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve({ downloadId: downloadId, filename: filename });
    });
  });
}

/**
 * 下载 M3U8 流并拼接为 TS 文件
 * 步骤：
 * 1. fetch m3u8 播放列表（带 Referer）
 * 2. 若为主播放列表（master），选择带宽最高的子列表
 * 3. 解析所有分片 URL（处理相对路径）
 * 4. 依次 fetch 分片并拼接为 ArrayBuffer
 * 5. 创建 Blob 并用 downloads.download 保存
 *
 * 注意：TS 文件主流播放器（VLC/PotPlayer/QuickTime）均可直接播放。
 */
async function downloadM3u8(video) {
  var playlistUrl = video.videoUrl;
  var referer = video.pageUrl || new URL(playlistUrl).origin + '/';

  async function fetchText(url) {
    var resp = await fetch(url, {
      headers: {
        'Referer': referer,
        'Origin': new URL(url).origin
      },
      credentials: 'include'
    });
    if (!resp.ok) throw new Error('获取播放列表失败: HTTP ' + resp.status);
    return resp.text();
  }

  function resolveUrl(base, relative) {
    try { return new URL(relative, base).href; }
    catch (e) { return relative; }
  }

  // 获取播放列表
  var text = await fetchText(playlistUrl);
  var lines = text.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);

  // 判断是否为 master playlist
  if (lines.some(function (l) { return l.indexOf('#EXT-X-STREAM-INF') === 0; })) {
    var variants = [];
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf('#EXT-X-STREAM-INF') === 0) {
        var bandwidth = 0;
        var bwMatch = lines[i].match(/BANDWIDTH=(\d+)/);
        if (bwMatch) bandwidth = parseInt(bwMatch[1], 10);
        var nextUrlLine = lines[i + 1];
        if (nextUrlLine && nextUrlLine.charAt(0) !== '#') {
          variants.push({ url: resolveUrl(playlistUrl, nextUrlLine), bandwidth: bandwidth });
        }
      }
    }
    if (variants.length) {
      variants.sort(function (a, b) { return b.bandwidth - a.bandwidth; });
      playlistUrl = variants[0].url;
      text = await fetchText(playlistUrl);
      lines = text.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    }
  }

  // 提取分片 URL
  var segments = [];
  for (var j = 0; j < lines.length; j++) {
    var line = lines[j];
    if (line.charAt(0) === '#' || line.indexOf('#') === 0) continue;
    // 处理 EXT-X-BYTERANGE（这里简单跳过，抖音/微博一般不常用）
    var segUrl = resolveUrl(playlistUrl, line);
    // 去掉分片 URL 中可能导致重复的参数
    segments.push(segUrl);
  }

  if (!segments.length) throw new Error('未找到视频分片');

  // 下载并拼接分片
  var total = segments.length;
  var chunks = [];
  for (var k = 0; k < total; k++) {
    try {
      var resp = await fetch(segments[k], {
        headers: { 'Referer': referer, 'Origin': new URL(segments[k]).origin },
        credentials: 'include'
      });
      if (!resp.ok) continue; // 跳过失败分片
      var buf = await resp.arrayBuffer();
      if (buf.byteLength > 0) chunks.push(buf);
    } catch (e) {
      // 单个分片失败则跳过，继续下一个
    }
    // 通知进度
    chrome.runtime.sendMessage({
      action: 'downloadProgress',
      progress: { current: k + 1, total: total, videoTitle: video.title }
    }).catch(function () {});
  }

  if (!chunks.length) throw new Error('所有分片下载失败');

  // 拼接
  var totalLength = chunks.reduce(function (sum, b) { return sum + b.byteLength; }, 0);
  var merged = new Uint8Array(totalLength);
  var offset = 0;
  for (var m = 0; m < chunks.length; m++) {
    merged.set(new Uint8Array(chunks[m]), offset);
    offset += chunks[m].byteLength;
  }

  var blob = new Blob([merged], { type: 'video/mp2t' });
  var blobUrl = URL.createObjectURL(blob);
  var filename = buildFilename(video);

  return new Promise(function (resolve, reject) {
    chrome.downloads.download({
      url: blobUrl,
      filename: filename,
      conflictAction: 'uniquify',
      saveAs: false
    }, function (downloadId) {
      URL.revokeObjectURL(blobUrl);
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve({ downloadId: downloadId, filename: filename, segments: chunks.length, totalSegments: total });
    });
  });
}

// ---------- 消息处理 ----------

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  // 页面检测到视频 → 缓存起来
  if (msg.action === 'videoDetected' && msg.payload) {
    setCurrentVideo(msg.payload).then(function () {
      sendResponse({ ok: true });
    });
    return true;
  }

  // popup 请求开始下载
  if (msg.action === 'startDownload') {
    var video = msg.video;
    if (!video || !video.videoUrl) {
      sendResponse({ success: false, error: '没有检测到可下载的视频地址' });
      return false;
    }

    var task = video.format === 'm3u8' ? downloadM3u8(video) : downloadMp4(video);

    task.then(function (result) {
      return pushHistory({
        id: Date.now(),
        title: video.title,
        author: video.author,
        platform: video.platform,
        format: video.format,
        filename: result.filename,
        pageUrl: video.pageUrl,
        downloadId: result.downloadId,
        downloadedAt: Date.now(),
        status: 'success',
        segments: result.segments || null,
        totalSegments: result.totalSegments || null
      }).then(function () { return result; });
    }).then(function (result) {
      sendResponse({ success: true, result: result });
    }).catch(function (err) {
      pushHistory({
        id: Date.now(),
        title: video.title,
        author: video.author,
        platform: video.platform,
        format: video.format,
        pageUrl: video.pageUrl,
        downloadedAt: Date.now(),
        status: 'failed',
        error: String(err && err.message ? err.message : err)
      }).then(function () {
        sendResponse({ success: false, error: String(err && err.message ? err.message : err) });
      });
    });

    return true; // 异步响应
  }

  // popup 请求当前缓存的视频（fallback 路径）
  if (msg.action === 'getCachedVideo') {
    chrome.storage.local.get([STORAGE_KEY_CURRENT], function (result) {
      sendResponse({ success: true, video: result[STORAGE_KEY_CURRENT] || null });
    });
    return true;
  }

  // popup 请求历史记录
  if (msg.action === 'getHistory') {
    getHistory().then(function (history) {
      sendResponse({ success: true, history: history });
    });
    return true;
  }

  // 清空历史
  if (msg.action === 'clearHistory') {
    chrome.storage.local.set({ [STORAGE_KEY_HISTORY]: [] }, function () {
      sendResponse({ success: true });
    });
    return true;
  }
});

// 安装/更新提示
chrome.runtime.onInstalled.addListener(function (details) {
  console.log('[DouyinVideoSaver] 已安装/更新:', details.reason);
});
